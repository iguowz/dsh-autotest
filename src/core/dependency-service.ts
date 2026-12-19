import { AutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { StateStorePort } from '../ports/state-store.js';
import type { Clock } from '../ports/core.js';
import { collectDependencyReport } from './dependency-doctor.js';
import { readEndpointSettings } from './endpoint-settings.js';
import {
  DEPENDENCY_CONSENT_KEY,
  DEPENDENCY_ENABLE_CONSENT_KEY,
  DEPENDENCY_GUIDES,
  DEPENDENCY_LABELS,
  recommendedFor,
  type DependencyConsent,
  type DependencyDecision,
  type DependencyEnableConsent,
  type DependencyId,
  type InstallMode,
} from './dependency-policy.js';
import type { TargetKind, Transport } from '../contracts/types.js';
export interface DependencyStateView {
  id: DependencyId;
  label: string;
  requirement: 'required' | 'recommended';
  recommendedFor: Array<TargetKind | 'browser'>;
  status:
    | 'ready'
    | 'awaiting_consent'
    | 'granted_unverified'
    | 'declined'
    | 'not_configured'
    | 'installed_not_running';
  detected: boolean;
  consent: DependencyConsent;
  /** 启用/启动该依赖的显式用户授权；与安装许可分开记录，互不替代。 */
  enable_consent: DependencyEnableConsent;
  enable_approved: boolean;
  guide: string;
  actions: string[];
}
export interface DependencyServiceOptions {
  probeAdb?: () => boolean;
  probeModule?: (name: string) => boolean;
  probeService?: (id: DependencyId) => Promise<boolean>;
}
const ALL: DependencyId[] = ['adb', 'uiautodev', 'uiautomator2', 'appium', 'wda', 'playwright'];
export class DependencyService {
  private readonly lastReady = new Set<DependencyId>();
  constructor(
    private readonly config: ResolvedConfig,
    private readonly stateStore: StateStorePort,
    private readonly clock: Pick<Clock, 'wall_now_ms'>,
    private readonly options: DependencyServiceOptions = {},
  ) {}
  private async readConsents(): Promise<Record<string, DependencyConsent>> {
    const record = await this.stateStore.transaction((tx) =>
      tx.workbenchSettings.get(DEPENDENCY_CONSENT_KEY),
    );
    if (record === null) return {};
    try {
      const parsed: unknown = JSON.parse(record.value_json);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, DependencyConsent>;
    } catch {
      // 损坏记录按未同意处理，不放行安装或自动化。
    }
    return {};
  }
  private pending(id: DependencyId): DependencyConsent {
    return { dependency: id, decision: 'pending', mode: null, at: 0, actor: 'system' };
  }
  private pendingEnable(id: DependencyId): DependencyEnableConsent {
    return { dependency: id, decision: 'pending', at: 0, actor: 'system' };
  }
  private async readEnableConsents(): Promise<Record<string, DependencyEnableConsent>> {
    const record = await this.stateStore.transaction((tx) =>
      tx.workbenchSettings.get(DEPENDENCY_ENABLE_CONSENT_KEY),
    );
    if (record === null) return {};
    try {
      const parsed: unknown = JSON.parse(record.value_json);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, DependencyEnableConsent>;
      }
    } catch {
      // 损坏记录按未授权处理，不自动启动或启用外部软件。
    }
    return {};
  }
  /**
   * 持久化启用/启动可选依赖的显式用户授权（仅记录许可，不启动服务、不改
   * DSH 配置）。授权与安装许可独立：已同意安装不等于允许启用/启动。
   */
  async setEnableConsent(
    dependency: DependencyId,
    decision: DependencyDecision,
    actor: string,
  ): Promise<DependencyEnableConsent> {
    const consents = await this.readEnableConsents();
    const existing = await this.stateStore.transaction((tx) =>
      tx.workbenchSettings.get(DEPENDENCY_ENABLE_CONSENT_KEY),
    );
    const consent: DependencyEnableConsent = {
      dependency,
      decision,
      at: this.clock.wall_now_ms(),
      actor: actor.slice(0, 128) || 'unknown',
    };
    consents[dependency] = consent;
    await this.stateStore.transaction((tx) => {
      tx.workbenchSettings.put({
        setting_key: DEPENDENCY_ENABLE_CONSENT_KEY,
        value_json: JSON.stringify(consents),
        revision: existing === null ? 1 : existing.revision + 1,
        updated_at: consent.at,
        updated_by: consent.actor,
      });
    });
    return consent;
  }
  async setConsent(
    dependency: DependencyId,
    decision: Exclude<DependencyDecision, 'pending'> | 'pending',
    mode: InstallMode | null,
    actor: string,
  ): Promise<DependencyConsent> {
    if (decision === 'granted' && mode !== 'ai' && mode !== 'self') {
      throw new AutomationError('INVALID_ARGUMENT', '同意安装必须指定 mode=ai 或 mode=self', {
        retryable: false,
      });
    }
    const consents = await this.readConsents();
    const existing = await this.stateStore.transaction((tx) =>
      tx.workbenchSettings.get(DEPENDENCY_CONSENT_KEY),
    );
    const consent: DependencyConsent = {
      dependency,
      decision,
      mode: decision === 'granted' ? mode : null,
      at: this.clock.wall_now_ms(),
      actor: actor.slice(0, 128) || 'unknown',
    };
    consents[dependency] = consent;
    await this.stateStore.transaction((tx) => {
      tx.workbenchSettings.put({
        setting_key: DEPENDENCY_CONSENT_KEY,
        value_json: JSON.stringify(consents),
        revision: existing === null ? 1 : existing.revision + 1,
        updated_at: consent.at,
        updated_by: consent.actor,
      });
    });
    return consent;
  }
  private async detect(probeServices = true): Promise<Record<DependencyId, boolean>> {
    const report = collectDependencyReport({ config: this.config, probe: true });
    const adb = this.options.probeAdb
      ? this.options.probeAdb()
      : report.checks.find((check) => check.id === 'tool.adb')?.status === 'pass';
    const resolve =
      this.options.probeModule ??
      ((name: string) => report.checks.find((check) => check.id === `dependency.${name}`)?.status === 'pass');
    const result: Record<DependencyId, boolean> = {
      adb,
      uiautodev: false,
      uiautomator2: false,
      appium: false,
      wda: false,
      playwright: resolve('playwright'),
    };
    const endpoints = (await readEndpointSettings(this.stateStore, this.config)).settings;
    // 推荐服务只读探活：曾成功过、当前不可达则判定为“已安装未启动”，绝不代启动。
    const probe =
      this.options.probeService ??
      (async (id: DependencyId): Promise<boolean> => {
        const url =
          id === 'uiautodev'
            ? `${endpoints.uiautodev_endpoint.replace(/\/+$/, '')}/api/v1/config`
            : id === 'appium'
              ? `${endpoints.appium_url.replace(/\/+$/, '')}/status`
              : id === 'wda'
                ? `${endpoints.wda_url.replace(/\/+$/, '')}/status`
                : '';
        if (url === '') return false;
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(450), redirect: 'error' });
          return response.ok;
        } catch {
          return false;
        }
      });
    for (const id of ['uiautodev', 'appium', 'wda'] as const) {
      if (probeServices && this.configured(id)) result[id] = await probe(id);
      if (result[id]) this.lastReady.add(id);
    }
    return result;
  }
  private configured(id: DependencyId): boolean {
    if (id === 'uiautodev') return this.config.targets.uiautodev.enabled;
    if (id === 'uiautomator2') return this.config.targets.uiautomator2.enabled;
    if (id === 'appium' || id === 'wda')
      return (
        this.config.targets.ios.enabled ||
        this.config.targets.android.non_ascii_input === 'appium_uiautomator2'
      );
    return true;
  }
  async status(probeServices = true): Promise<{
    dependencies: DependencyStateView[];
    consent: Record<string, DependencyConsent>;
    enable_consent: Record<string, DependencyEnableConsent>;
  }> {
    const consents = await this.readConsents();
    const enableConsents = await this.readEnableConsents();
    const detected = await this.detect(probeServices);
    const requirements = new Map<DependencyId, Array<TargetKind | 'browser'>>();
    for (const id of ALL) requirements.set(id, []);
    for (const kind of ['android', 'ios', 'harmony', 'web', 'webview'] as const) {
      for (const id of recommendedFor(kind)) {
        const list = requirements.get(id)!;
        if (!list.includes(kind)) list.push(kind);
      }
    }
    requirements.get('adb')!.unshift('android', 'ios', 'browser');
    const dependencies: DependencyStateView[] = ALL.map((id) => {
      const consent = { ...this.pending(id), ...(consents[id] ?? {}) };
      const enableConsent = { ...this.pendingEnable(id), ...(enableConsents[id] ?? {}) };
      const enableApproved = enableConsent.decision === 'granted';
      const configured = this.configured(id);
      const ready = detected[id] && configured;
      const status: DependencyStateView['status'] = ready
        ? 'ready'
        : !configured
          ? 'not_configured'
          : consent.decision === 'declined'
            ? 'declined'
            : this.lastReady.has(id)
              ? 'installed_not_running'
              : consent.decision === 'granted'
                ? 'granted_unverified'
                : 'awaiting_consent';
      return {
        id,
        label: DEPENDENCY_LABELS[id],
        requirement: id === 'adb' ? 'required' : 'recommended',
        recommendedFor: requirements.get(id)!,
        status,
        detected: ready,
        consent,
        enable_consent: enableConsent,
        enable_approved: enableApproved,
        guide: DEPENDENCY_GUIDES[id],
        actions: ready
          ? []
          : status === 'installed_not_running'
            ? enableApproved
              ? ['notify_ai_start', 'self_start']
              : ['authorize_enable']
            : [
                ...(consent.decision === 'declined' ? ['clear', 'self', 'ai'] : ['ai', 'self', 'decline']),
                ...(enableApproved ? [] : ['authorize_enable']),
              ],
      };
    });
    return { dependencies, consent: consents, enable_consent: enableConsents };
  }
  private failure(state: DependencyStateView): AutomationError {
    const reasons: Record<string, [string, string]> = {
      awaiting_consent: ['dependency_consent_required', '检测到缺少必需/推荐依赖，必须先征得用户明确同意'],
      granted_unverified: [
        'dependency_install_required',
        '用户已同意安装，但插件不会代装；AI 或用户需要在插件外安装后重新检测',
      ],
      declined: ['dependency_declined', '用户已拒绝该依赖，相关能力不可用'],
      installed_not_running: [
        'dependency_service_not_running',
        '依赖已安装但服务未运行；请通知用户或 AI 启动服务，启动前该通道不可用',
      ],
    };
    const [reason, message] = reasons[state.status] ?? ['dependency_unavailable', '依赖不可用'];
    return new AutomationError('ADAPTER_UNAVAILABLE', message, {
      retryable: state.status !== 'declined',
      details: {
        reason,
        dependency: state.id,
        required: state.requirement === 'required',
        status: state.status,
        consent: state.consent.decision,
        mode: state.consent.mode,
        guide: state.guide,
        actions: state.actions,
      },
      hint: state.guide,
    });
  }
  /** 自动化总门禁：ADB 必须 ready；随后按平台/transport 检查推荐依赖的拒绝/未许可。 */
  async ensure(kind?: TargetKind | 'browser', transport?: Transport): Promise<void> {
    // 自动化门禁用轻量探测（只查 ADB/模块），避免每个发现请求额外访问推荐服务；
    // 完整服务探活只在显式 status/doctor 调用时执行，不产生未带凭据的 HTTP 请求。
    const snapshot = await this.status(false);
    const adb = snapshot.dependencies.find((item) => item.id === 'adb')!;
    if (!adb.detected) throw this.failure(adb);
    if (kind === undefined) return;
    for (const id of recommendedFor(kind, transport)) {
      const state = snapshot.dependencies.find((item) => item.id === id)!;
      if (state.status === 'declined' || state.status === 'awaiting_consent') throw this.failure(state);
    }
  }
}
