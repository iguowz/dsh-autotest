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
  probeIphoneControl?: () => boolean;
  /** 测试或宿主可注入命令报告，避免直接执行外部命令；默认走 collectDependencyReport。 */
  probeReport?: () => ReturnType<typeof collectDependencyReport>;
}
const ALL: DependencyId[] = [
  'adb',
  'uiautodev',
  'uiautomator2',
  'appium',
  'wda',
  'playwright',
  'iphone-control',
];
export class DependencyService {
  private readonly lastReady = new Set<DependencyId>();
  /** 外部命令探测含 spawnSync 超时；按短 TTL 缓存，避免每个目标发现/状态查询重复阻塞。 */
  private commandReport: { at: number; report: ReturnType<typeof collectDependencyReport> } | null = null;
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
  private async detect(probeServices = true, forceProbe = false): Promise<Record<DependencyId, boolean>> {
    // 只有在调用方没有注入全部探针时才执行外部命令探测；同一进程内短时间
    // 复用结果，避免发现/解析/状态查询反复 spawnSync 猜测可用性导致秒级延迟。
    let report: ReturnType<typeof collectDependencyReport> | null = null;
    const getReport = (): ReturnType<typeof collectDependencyReport> => {
      if (report !== null) return report;
      const now = this.clock.wall_now_ms();
      if (
        !forceProbe &&
        this.commandReport !== null &&
        now >= this.commandReport.at &&
        now - this.commandReport.at < 30_000
      ) {
        report = this.commandReport.report;
        return report;
      }
      report = this.options.probeReport
        ? this.options.probeReport()
        : collectDependencyReport({ config: this.config, probe: true });
      this.commandReport = { at: now, report };
      return report;
    };
    const adb = this.options.probeAdb
      ? this.options.probeAdb()
      : getReport().checks.find((check) => check.id === 'tool.adb')?.status === 'pass';
    const resolve =
      this.options.probeModule ??
      ((name: string) =>
        getReport().checks.find((check) => check.id === `dependency.${name}`)?.status === 'pass');
    const result: Record<DependencyId, boolean> = {
      adb,
      uiautodev: false,
      uiautomator2: false,
      appium: false,
      wda: false,
      playwright: resolve('playwright'),
      // iphone-control 是 stdio MCP CLI，不是 HTTP 服务：以受控 CLI 探测结果
      // 作为已安装依据，避免把本机缺失的工具误判为可启用通道。
      'iphone-control': this.options.probeIphoneControl
        ? this.options.probeIphoneControl()
        : getReport().checks.find((check) => check.id === 'tool.iphone_control')?.status === 'pass',
    };
    const endpoints = (await readEndpointSettings(this.stateStore, this.config)).settings;
    // 推荐服务只读探活：曾成功过、当前不可达则判定为“已安装未启动”，绝不代启动。
    const probe =
      this.options.probeService ??
      (async (id: DependencyId): Promise<boolean> => {
        if (id === 'uiautomator2') {
          // uiautomator2 通过 ADB forward 暴露本地 JSON-RPC 端口；端口无响应
          // 说明服务未启动或尚未 forward，只作为可恢复状态，不伪造 ready。
          const port = this.config.targets.uiautomator2.device_port;
          try {
            const response = await fetch(`http://127.0.0.1:${port}/jsonrpc/0`, {
              signal: AbortSignal.timeout(450),
              redirect: 'error',
            });
            return response.status < 500;
          } catch {
            return false;
          }
        }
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
    for (const id of ['uiautodev', 'uiautomator2', 'appium', 'wda'] as const) {
      if (probeServices && this.configured(id)) result[id] = await probe(id);
      if (result[id]) this.lastReady.add(id);
    }
    return result;
  }
  private configured(id: DependencyId): boolean {
    if (id === 'uiautodev') return this.config.targets.uiautodev.enabled;
    if (id === 'uiautomator2') return this.config.targets.uiautomator2.enabled;
    if (id === 'iphone-control') return this.config.targets.iphone_control.enabled;
    if (id === 'appium' || id === 'wda')
      return (
        this.config.targets.ios.enabled ||
        this.config.targets.android.non_ascii_input === 'appium_uiautomator2'
      );
    return true;
  }
  async status(
    probeServices = true,
    forceProbe = probeServices,
  ): Promise<{
    dependencies: DependencyStateView[];
    consent: Record<string, DependencyConsent>;
    enable_consent: Record<string, DependencyEnableConsent>;
  }> {
    const consents = await this.readConsents();
    const enableConsents = await this.readEnableConsents();
    const detected = await this.detect(probeServices, forceProbe);
    const requirements = new Map<DependencyId, Array<TargetKind | 'browser'>>();
    for (const id of ALL) requirements.set(id, []);
    for (const kind of ['android', 'ios', 'harmony', 'web', 'webview'] as const) {
      for (const id of recommendedFor(kind)) {
        const list = requirements.get(id)!;
        if (!list.includes(kind)) list.push(kind);
      }
    }
    // ADB 只属于 Android 与 WebView CDP 通道；Web Playwright/iOS/HarmonyOS
    // 不能因为主机未安装 ADB 就在依赖列表中误显示为需要 ADB。
    requirements.get('adb')!.unshift('android', 'webview');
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
    // 但当前通道本身是服务型通道时必须探测该服务，否则已就绪的 uiautodev/
    // uiautomator2 会因跳过探针被误判为 awaiting_consent 而无法 attach。
    const relevant = kind === undefined ? [] : recommendedFor(kind, transport);
    const serviceIds: readonly DependencyId[] = ['uiautodev', 'uiautomator2', 'appium', 'wda'];
    const needsServiceProbe = relevant.some((id) => serviceIds.includes(id));
    const snapshot = await this.status(needsServiceProbe, false);
    // ADB 是平台通道依赖而非全局依赖：仅 Android 与 WebView CDP 路径要求。
    const requiresAdb = kind === 'android' || (kind === 'webview' && transport === 'cdp');
    if (requiresAdb) {
      const adb = snapshot.dependencies.find((item) => item.id === 'adb')!;
      if (!adb.detected) throw this.failure(adb);
    }
    if (kind === undefined) return;
    for (const id of relevant) {
      const state = snapshot.dependencies.find((item) => item.id === id)!;
      if (state.status === 'declined' || state.status === 'awaiting_consent') throw this.failure(state);
    }
  }
}
