import {
  IDLE_HEALTH_PROBE_INTERVAL_MS,
  MAX_CAPTURE_INTERVAL_MS,
  MIN_CAPTURE_INTERVAL_MS,
  PLUGIN_VERSION,
} from '../contracts/constants.js';
import {
  AutomationError,
  isAutomationError,
  toAutomationError,
  type SafeError,
} from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type {
  AdapterHealth,
  AdapterPort,
  AdapterProbe,
  AdapterSession,
  OperationContext,
} from '../contracts/raw.js';
import type {
  AuditRecord,
  CapabilityName,
  LeaseView,
  MetricsRequest,
  MetricsScope,
  TargetDescriptor,
  TargetHealth,
  TargetKind,
  TargetSelector,
  TargetSummary,
  Transport,
} from '../contracts/types.js';
import type { StateStorePort } from '../ports/state-store.js';
import type { ArtifactPort } from '../ports/artifact.js';
import type { Clock, HostPorts, IdPort, LoggerPort, TimerHandle } from '../ports/core.js';
import type { LocalAIPort } from '../ports/local-ai.js';
import { clamp } from './canonical.js';
import { createOperationContext, linkSignals, remainingMs, sleep, throwIfAborted } from './async.js';
import { FrameGate } from './frame-gate.js';
import { LeaseManager, type LeaseGrant, type LeaseInspectResult } from './lease-manager.js';
import { InputValueRegistry } from './input-registry.js';
import { Redactor } from './redactor.js';
import { SafetyPolicy, assertPolicyAllowed } from './safety-policy.js';
import { runtimeSafetyFor } from './runtime-safety.js';
import { SummaryBuilder } from './summary-builder.js';
import { ElementResolver } from './element-resolver.js';
import { AssertionEngine } from './assertion-engine.js';
import { MetricsRing } from './metrics-ring.js';
import { originOf, sha256 } from './canonical.js';
import { applyEndpointSettings, type EndpointSettings } from './endpoint-settings.js';
import { applyHumanizeSettings, type HumanizeSettings } from './humanize-settings.js';

export const NEED = {
  LIVE: 1 << 0,
  STATIC: 1 << 1,
  DYNAMIC: 1 << 2,
  PREVIEW: 1 << 3,
  METRICS: 1 << 4,
  PERF: 1 << 5,
  SCREENRECORD: 1 << 6,
} as const;
const OBSERVATION_MASK = NEED.LIVE | NEED.STATIC | NEED.DYNAMIC | NEED.PREVIEW;
const PUBLISH_MASK = NEED.LIVE | NEED.STATIC | NEED.PREVIEW;

/**
 * 采集错误是否必须立即关闭会话。超时/瞬时服务错误/非法响应虽然按
 * ADAPTER_UNAVAILABLE 上报，但可重试，不应一次就把会话连同租约和附件全部
 * 关闭；明确的设备离线/目标已关闭/不可恢复错误仍立即关闭，保持故障语义。
 */
export function isFatalCaptureFailure(safe: SafeError): boolean {
  if (safe.code === 'WEBVIEW_CDP_UNAVAILABLE') return true;
  // 设备授权被撤销（例如 USB 调试关闭）后会话无法恢复；与设备离线同样按
  // 致命采集失败处理，避免每秒重试并向健康/指标持续累积错误。
  if (safe.code === 'PERMISSION_DENIED') return true;
  if (safe.code !== 'ADAPTER_UNAVAILABLE') return false;
  if (safe.retryable !== true) return true;
  const reason = typeof safe.details?.reason === 'string' ? safe.details.reason : '';
  return (
    reason === 'disposed' ||
    reason === 'session_not_found' ||
    reason === 'session_closed' ||
    reason === 'target_closed' ||
    reason === 'page_closed' ||
    reason === 'browser_closed' ||
    reason === 'screenshot_failed' ||
    reason === 'device_offline' ||
    reason === 'device_not_found' ||
    reason === 'device_unavailable' ||
    reason === 'device_unauthorized'
  );
}

/**
 * 计算某个适配器操作使用的默认超时。此前只按 adapter.kind 判断，导致
 * targets.uiautodev.default_timeout_ms / targets.uiautomator2.default_timeout_ms
 * 两个已校验的配置字段被静默忽略；按 transport 优先选择让慢树通道（yadb/a11y、
 * HarmonyOS）能使用各自预算，同时保持 Android ADB 与 Appium 的既有超时语义。
 */
export function adapterOperationTimeoutMs(
  config: ResolvedConfig,
  kind: TargetKind,
  transport?: Transport,
): number {
  if (kind === 'web' || transport === 'playwright') return config.targets.web.default_timeout_ms;
  if (transport === 'uiautodev') return config.targets.uiautodev.default_timeout_ms;
  if (transport === 'uiautomator2') return config.targets.uiautomator2.default_timeout_ms;
  if (transport === 'iphone-control') return config.targets.iphone_control.default_timeout_ms;
  if (kind === 'ios' || transport === 'appium') return config.targets.ios.default_timeout_ms;
  return config.targets.android.default_timeout_ms;
}

/**
 * 同一台物理设备可能同时被 ADB、uiautodev、uiautomator2 以及 WebView 发现。
 * 默认列表按 serial 合并为一个设备，优先选择已就绪、已建立运行时且专用
 * 自动化通道优先的目标；显式按 transport 筛选时仍返回指定通道，保留
 * `auto_targets(transport=...)` 的调试/指定路径能力。
 */
const DEVICE_TRANSPORT_PREFERENCE: Record<TargetDescriptor['transport'], number> = {
  uiautodev: 5,
  uiautomator2: 4,
  'iphone-control': 2,
  adb: 3,
  appium: 2,
  cdp: 1,
  playwright: 1,
};

export function dedupeDeviceTargets(
  targets: readonly TargetDescriptor[],
  opts: {
    platform?: TargetDescriptor['kind'];
    transport?: TargetDescriptor['transport'];
    activeTargetIds?: ReadonlySet<string>;
  } = {},
): TargetDescriptor[] {
  const eligible = targets.filter(
    (target) =>
      (opts.platform === undefined || target.kind === opts.platform) &&
      (opts.transport === undefined || target.transport === opts.transport),
  );
  // 显式 transport 或只看 Web/WebView 页时，不同 transport 可能是不同
  // 调试面，不是同一设备通道，不能合并。
  if (opts.transport !== undefined || opts.platform === 'web' || opts.platform === 'webview') {
    return [...eligible];
  }
  const groups = new Map<string, TargetDescriptor[]>();
  for (const target of eligible) {
    const serial = target.scope.serial;
    const key =
      typeof serial === 'string' && serial.length > 0 && target.kind !== 'web'
        ? `serial:${serial}`
        : `target:${target.target_id}`;
    const list = groups.get(key);
    if (list) list.push(target);
    else groups.set(key, [target]);
  }
  const score = (target: TargetDescriptor): number => {
    let value = 0;
    // 就绪状态优先；其次优先物理设备主目标而非同一 serial 下的 WebView 子面。
    if (target.status === 'ready') value += 1_000_000;
    if (target.kind !== 'webview') value += 100_000;
    // 已经 attach/持有运行的通道优先，避免用户正在操作的目标突然换 id。
    if (opts.activeTargetIds?.has(target.target_id)) value += 10_000;
    value += (DEVICE_TRANSPORT_PREFERENCE[target.transport] ?? 0) * 100;
    value += Math.min(99, target.capabilities.length);
    return value;
  };
  const picked: TargetDescriptor[] = [];
  for (const list of groups.values()) {
    const best = [...list].sort((a, b) => {
      const delta = score(b) - score(a);
      return delta !== 0 ? delta : a.target_id.localeCompare(b.target_id);
    })[0];
    if (best) picked.push(best);
  }
  return picked;
}

export type HolderKind = 'attachment' | 'transient' | 'preview' | 'case';

export interface HolderRecord {
  holder_id: string;
  kind: HolderKind;
  principal_id: string;
  need: number;
  expires_at_mono_ms?: number;
  timer?: TimerHandle;
}

export interface AttachmentRecord {
  principal_id: string;
  target_id: string;
  session_id: string;
  epoch: string;
  attached_at_mono_ms: number;
  last_used_mono_ms: number;
  holder_id: string;
  frame_path: string[];
}

export interface TargetRuntime {
  target: TargetDescriptor;
  adapter: AdapterPort;
  adapterId: string;
  sessionId: string;
  epoch: string;
  adapterSession: AdapterSession;
  state: 'active' | 'idle' | 'closed';
  gate: FrameGate;
  capabilities: CapabilityName[];
  attachments: Map<string, AttachmentRecord>;
  holders: Map<string, HolderRecord>;
  need: number;
  nextSeq: number;
  captureGeneration: number;
  inFlight?: { generation: number; controller: AbortController } | undefined;
  captureTimer?: TimerHandle | undefined;
  /** 动作后补证等场景请求的立即采集次数；每次 runCapture 启动时消费一个。 */
  immediateCaptures?: number | undefined;
  /** 智能等待/补证请求的快速样本数：跳过配对复核以减少一次 UI dump。 */
  fastCaptures?: number | undefined;
  /** 最近一次被 FrameGate 处理的样本对应采集开始时刻（在 bump 前写入）。 */
  lastObservedCaptureStartedMonoMs?: number | undefined;
  /** 最近一次结束（成功或失败）的采集开始时刻，用于失败后自动补采重试。 */
  lastCompletedCaptureStartedMonoMs?: number | undefined;
  /** 动作排队/派发期间暂停后台配对采集，避免与动作实时 UI dump 争抢通道。 */
  captureDeferredForAction?: boolean | undefined;
  /** 当前在途采集是否因动作独占而被主动抢占取消（不记为设备错误）。 */
  preemptInFlight?: boolean | undefined;
  /** 最近一次完整配对采集的起始时刻；预览模式据此控制校验频率。 */
  lastPairCaptureMonoMs: number;
  metricsRing: MetricsRing;
  metricsTimer?: TimerHandle | undefined;
  metricsGeneration: number;
  idleTimer?: TimerHandle | undefined;
  healthTimer?: TimerHandle | undefined;
  idleGeneration: number;
  idleDeadlineMonoMs?: number | undefined;
  idleHealthFailures: number;
  idleHealthInFlight: boolean;
  lastActivityMonoMs: number;
  lastHealth?: AdapterHealth | undefined;
  consecutiveErrors: number;
  degradedCapabilities: CapabilityName[];
  lastError?: { code: string; at_ms: number } | undefined;
  lastUnstableSinceMonoMs?: number | undefined;
  queueDepth: number;
  inFlightWrites: number;
  pendingCommands: number;
  runningCases: Set<string>;
  mediaType?: string | undefined;
  frameWidth?: number | undefined;
  frameHeight?: number | undefined;
  createdAtMonoMs: number;
}

export interface CoreDeps {
  config: ResolvedConfig;
  clock: Clock;
  ids: IdPort;
  logger: LoggerPort;
  host: HostPorts;
  adapters: AdapterPort[];
  stateStore: StateStorePort;
  artifacts: ArtifactPort;
  localAI?: LocalAIPort;
}

export interface AcquiredRuntime {
  runtime: TargetRuntime;
  resumed_from_idle: boolean;
  created: boolean;
}

export interface DiscoveredAdapterInfo {
  adapter_id: string;
  kind: TargetDescriptor['kind'];
  available: boolean;
  unavailable_reason?: SafeError | undefined;
  target_count?: number | undefined;
}

export interface DiscoveryRefreshResult {
  descriptors: TargetDescriptor[];
  adapters: DiscoveredAdapterInfo[];
  probed_at_ms: number;
}

export interface DiscoveryResult {
  targets: TargetSummary[];
  total: number;
  returned: number;
  truncated: boolean;
  probed_at_ms: number;
  adapters: DiscoveredAdapterInfo[];
}

export type DetachHook = (target_id: string, principal_id: string) => number;
export type CloseHook = (target_id: string, session_id: string, epoch: string) => void;

function epochKey(target_id: string, epoch: string): string {
  return `${target_id}\u0000${epoch}`;
}

function pathKey(path: readonly string[]): string {
  return path.join('\u0000');
}

/**
 * Owns hot runtime state: discovered targets, sessions, attachments, holders,
 * capture loops and FrameGates. All externally observable behavior flows
 * through this object so tools and the CaseRunner share one execution path.
 */
export class RuntimeCore {
  /** Engine 注入的 ADB/依赖许可总门禁；只约束自动化，不阻止 doctor/status/文档。 */
  dependencyGuard?: (kind?: TargetKind | 'browser', transport?: Transport) => Promise<void>;
  applyEndpointSettings(settings: EndpointSettings): void {
    applyEndpointSettings(this.config, this.adapters, settings);
  }
  applyHumanizeSettings(settings: HumanizeSettings): void {
    applyHumanizeSettings(this.adapters, settings);
  }
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly ids: IdPort;
  readonly logger: LoggerPort;
  readonly host: HostPorts;
  readonly adapters: AdapterPort[];
  readonly adaptersById = new Map<string, AdapterPort>();
  readonly stateStore: StateStorePort;
  readonly artifacts: ArtifactPort;
  readonly localAI: LocalAIPort | undefined;
  readonly leaseManager: LeaseManager;
  readonly policy: SafetyPolicy;
  readonly redactor: Redactor;
  readonly inputRegistry = new InputValueRegistry();
  readonly resolver = new ElementResolver();
  readonly assertions = new AssertionEngine(this.resolver);
  readonly summaryBuilder = new SummaryBuilder();
  readonly probes = new Map<string, AdapterProbe>();
  readonly targets = new Map<string, TargetDescriptor>();
  readonly targetAdapterIds = new Map<string, string>();
  readonly runtimes = new Map<string, TargetRuntime>();
  readonly establishing = new Map<string, Promise<AcquiredRuntime>>();
  readonly detachHooks = new Set<DetachHook>();
  readonly closeHooks = new Set<CloseHook>();
  readonly pluginReasons = new Set<string>();
  readonly storageState = {
    state_store: 'ok',
    evidence: 'ok',
    audit: 'ok' as 'ok' | 'degraded' | 'unavailable',
  };
  readonly optionalHealth: Record<string, unknown> = {};
  readonly probesAtMono = new Map<string, number>();
  lastDiscoveryMonoMs = -Infinity;
  activeCases = new Map<string, Set<string>>();
  stopping = false;
  disposed = false;
  previewResolver?: (
    target: TargetDescriptor,
    principal_id: string,
    signal: AbortSignal,
    timeout_ms: number,
  ) => Promise<{ artifact: string; captured_at_ms: number; stale: boolean } | null>;

  constructor(deps: CoreDeps) {
    this.config = deps.config;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.host = deps.host;
    this.adapters = deps.adapters;
    this.stateStore = deps.stateStore;
    this.artifacts = deps.artifacts;
    this.localAI = deps.localAI;
    for (const adapter of deps.adapters) this.adaptersById.set(adapter.adapter_id, adapter);
    this.leaseManager = new LeaseManager({
      clock: this.clock,
      ids: this.ids,
      allowSharedWrites: this.config.safety.allow_shared_writes,
      onEvent: (event, fields) => {
        this.logger.log('info', event, fields);
      },
    });
    this.policy = new SafetyPolicy(this.config);
    this.redactor = new Redactor({
      policyVersion: this.config.derived.redaction_policy_version,
      patterns: this.config.safety.sensitive_patterns,
    });
  }

  /**
   * 追加一条安全审计事件。审计与业务账本分离：写入失败不回滚已经发生的
   * 外部动作，但必须把存储健康标成 degraded 并记录原因，避免静默丢失留痕。
   */
  async audit(rec: AuditRecord): Promise<void> {
    try {
      await this.stateStore.appendAudit(rec);
    } catch (error) {
      this.storageState.audit = 'degraded';
      this.pluginReasons.add('AUDIT_DEGRADED');
      this.logger.log('warn', 'audit.write_failed', {
        event_type: rec.event_type,
        code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
      });
    }
  }

  adapterFor(adapterId: string): AdapterPort {
    const adapter = this.adaptersById.get(adapterId);
    if (!adapter) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '适配器不存在', {
        details: { reason: 'adapter_not_registered' },
      });
    }
    return adapter;
  }

  adapterForTarget(target: TargetDescriptor): AdapterPort {
    const adapterId = this.targetAdapterIds.get(target.target_id);
    if (adapterId) {
      const adapter = this.adaptersById.get(adapterId);
      if (adapter) return adapter;
    }
    const fallback = this.adapters.find(
      (adapter) =>
        adapter.kind === target.kind &&
        (adapter.transport === undefined || adapter.transport === target.transport),
    );
    if (!fallback) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '未找到目标的适配器', {
        details: { reason: 'adapter_not_registered' },
      });
    }
    return fallback;
  }

  private timeoutForAdapter(adapter: AdapterPort): number {
    return adapterOperationTimeoutMs(this.config, adapter.kind, adapter.transport);
  }

  opCtx(
    principal_id: string,
    timeout_ms: number,
    signal?: AbortSignal,
    extra: {
      target_id?: string;
      session_id?: string;
      epoch?: string;
      cmd_id?: string;
      case_id?: string;
    } = {},
  ): { ctx: OperationContext; dispose: () => void } {
    const built = createOperationContext({
      clock: this.clock,
      ids: { next: (prefix) => this.ids.next(prefix) },
      principal_id,
      signal,
      timeout_ms,
      ...extra,
    });
    return { ctx: built.ctx, dispose: built.dispose };
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.disposed = false;
    const { ctx, dispose } = this.opCtx('system', 10_000);
    try {
      await this.probeAll(ctx);
    } finally {
      dispose();
    }
  }

  async probeAll(ctx: OperationContext): Promise<AdapterProbe[]> {
    const result: AdapterProbe[] = [];
    for (const adapter of this.adapters) {
      const timeout = Math.min(this.timeoutForAdapter(adapter), remainingMs(this.clock, ctx.deadline) || 1);
      const sub = this.opCtx(ctx.trace.principal_id, Math.max(1, timeout), ctx.signal);
      try {
        const probe = await adapter.probe(sub.ctx);
        this.probes.set(adapter.adapter_id, probe);
        this.probesAtMono.set(adapter.adapter_id, this.clock.mono_now_ms());
        result.push(probe);
      } catch (error) {
        const safe = toAutomationError(error, 'ADAPTER_UNAVAILABLE').safe;
        const probe: AdapterProbe = {
          adapter_id: adapter.adapter_id,
          kind: adapter.kind,
          adapter_version: 'unknown',
          available: false,
          unavailable_reason: safe,
          capabilities: [],
          probed_at_ms: this.clock.wall_now_ms(),
        };
        this.probes.set(adapter.adapter_id, probe);
        this.probesAtMono.set(adapter.adapter_id, this.clock.mono_now_ms());
        result.push(probe);
      } finally {
        sub.dispose();
      }
    }
    return result;
  }

  /** Refresh probe + listTargets for every adapter within one overall deadline. */
  async refreshDiscovery(
    principal_id: string,
    timeout_ms: number,
    signal?: AbortSignal,
  ): Promise<DiscoveryRefreshResult> {
    throwIfAborted(signal);
    // 目标发现是跨通道只读操作：不能因某个通道（例如 Android ADB）缺失而
    // 阻断 Web/iOS/HarmonyOS 的发现。具体通道的依赖门禁在 attach 时按
    // target.kind/transport 精确执行，避免推荐依赖被错误地当成全局硬依赖。
    const deadline = this.clock.mono_now_ms() + timeout_ms;
    const discovered = new Map<string, TargetDescriptor>();
    const targetAdapters = new Map<string, string>();
    const adapterInfos: DiscoveredAdapterInfo[] = [];
    let availableAdapters = 0;
    for (const adapter of this.adapters) {
      const remaining = deadline - this.clock.mono_now_ms();
      if (remaining <= 0) {
        adapterInfos.push({
          adapter_id: adapter.adapter_id,
          kind: adapter.kind,
          available: false,
          unavailable_reason: new AutomationError('ACTION_TIMEOUT', '目标发现总截止已到').safe,
        });
        continue;
      }
      const perAdapterTimeout = Math.min(remaining, this.timeoutForAdapter(adapter));
      const { ctx, dispose } = this.opCtx(principal_id, perAdapterTimeout, signal);
      try {
        const probe = await adapter.probe(ctx);
        this.probes.set(adapter.adapter_id, probe);
        this.probesAtMono.set(adapter.adapter_id, this.clock.mono_now_ms());
        if (!probe.available) {
          adapterInfos.push({
            adapter_id: adapter.adapter_id,
            kind: adapter.kind,
            available: false,
            unavailable_reason: probe.unavailable_reason,
          });
          continue;
        }
        availableAdapters += 1;
        const list = await adapter.listTargets(ctx);
        for (const target of list) {
          if (!target || typeof target.target_id !== 'string' || target.target_id.length === 0) continue;
          const normalized: TargetDescriptor = {
            ...target,
            capabilities: [...new Set(target.capabilities)].sort(),
            scope: { ...target.scope },
          };
          discovered.set(normalized.target_id, normalized);
          targetAdapters.set(normalized.target_id, adapter.adapter_id);
        }
        adapterInfos.push({
          adapter_id: adapter.adapter_id,
          kind: adapter.kind,
          available: true,
          target_count: list.length,
        });
      } catch (error) {
        const safe = isAutomationError(error)
          ? error.safe
          : toAutomationError(error, 'ADAPTER_UNAVAILABLE').safe;
        adapterInfos.push({
          adapter_id: adapter.adapter_id,
          kind: adapter.kind,
          available: false,
          unavailable_reason: safe,
        });
      } finally {
        dispose();
      }
    }
    throwIfAborted(signal);
    if (this.adapters.length > 0 && availableAdapters === 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '所有适配器均不可用', {
        retryable: true,
        details: {
          available_adapters: 0,
          total_adapters: this.adapters.length,
          adapters: adapterInfos.map((info) => ({
            adapter_id: info.adapter_id,
            kind: info.kind,
            available: false,
            reason_code: info.unavailable_reason?.code ?? 'ADAPTER_UNAVAILABLE',
            reason:
              typeof info.unavailable_reason?.details?.reason === 'string'
                ? info.unavailable_reason.details.reason
                : 'adapter_unavailable',
          })),
        },
        hint: '按 details.adapters 逐项修复：安装并授权 ADB、安装 Playwright 与浏览器、启动已启用的 uiautodev/uiautomator2 服务，或启动 Appium/WDA；dsh-autotest doctor 可做基础探测',
      });
    }
    this.targets.clear();
    this.targetAdapterIds.clear();
    for (const [id, target] of discovered) this.targets.set(id, target);
    for (const [id, adapterId] of targetAdapters) this.targetAdapterIds.set(id, adapterId);
    // 仅当对应适配器本轮发现失败时才保留旧描述符（例如浏览器页面跳转中的
    // 瞬态缺失）；适配器已成功枚举却不再报告该目标，说明设备/页面真的断开了，
    // 不能把已拔出的设备继续留在列表里伪装成“故障”设备。
    const adapterListed = new Map(adapterInfos.map((info) => [info.adapter_id, info.available]));
    for (const runtime of this.runtimes.values()) {
      if (runtime.state === 'closed') continue;
      if (discovered.has(runtime.target.target_id)) continue;
      if (adapterListed.get(runtime.adapterId) !== true) {
        // 适配器本轮发现失败（瞬态故障）：保留旧描述符与运行时，等待下一轮探测。
        this.targets.set(runtime.target.target_id, runtime.target);
        this.targetAdapterIds.set(runtime.target.target_id, runtime.adapterId);
        continue;
      }
      // 适配器成功枚举却不再报告该目标：设备拔出/页面关闭已确认。立即关闭
      // 运行时（state 同步置 closed，停止采集循环、撤销租约、释放附件与预览
      // 持有者），再异步收尾适配器会话，避免列表请求等待设备超时；否则已
      // 消失目标会以 active 状态每秒重试失败采集并持续污染健康与指标。
      void this.closeRuntime(runtime, 'gone').catch(() => undefined);
    }
    this.lastDiscoveryMonoMs = this.clock.mono_now_ms();
    return {
      descriptors: [...discovered.values()],
      adapters: adapterInfos,
      probed_at_ms: this.clock.wall_now_ms(),
    };
  }

  summarizeTarget(
    target: TargetDescriptor,
    preview?: TargetSummary['preview'],
    alternateTargets: readonly TargetDescriptor[] = [],
  ): TargetSummary {
    const summary: TargetSummary = {
      target_id: target.target_id,
      kind: target.kind,
      transport: target.transport,
      status: target.status,
      capabilities: [...new Set(target.capabilities)].sort(),
      scope: { ...target.scope },
    };
    if (target.display_name !== undefined) summary.display_name = target.display_name;
    if (target.endpoint_hint !== undefined) summary.endpoint_hint = target.endpoint_hint;
    if (target.unavailable_reason !== undefined) summary.unavailable_reason = target.unavailable_reason;
    if (preview !== undefined) summary.preview = preview;
    if (alternateTargets.length > 0) {
      // Preserve addressable ids instead of hiding channels behind one
      // representative: uiautodev may be faster for reads while ADB remains
      // the only channel exposing install/uninstall/screenrecord for the device.
      summary.alternate_transports = [...new Set(alternateTargets.map((item) => item.transport))].sort();
      summary.alternate_targets = alternateTargets
        .map((item) => ({
          target_id: item.target_id,
          transport: item.transport,
          status: item.status,
          capabilities: [...new Set(item.capabilities)].sort(),
        }))
        .sort((a, b) => a.transport.localeCompare(b.transport) || a.target_id.localeCompare(b.target_id));
    }
    return summary;
  }

  async listTargets(
    req: {
      platform?: TargetDescriptor['kind'];
      transport?: TargetDescriptor['transport'];
      include_preview?: boolean;
      limit?: number;
      timeout_ms?: number;
    },
    principal_id: string,
    signal?: AbortSignal,
  ): Promise<DiscoveryResult> {
    const timeout = req.timeout_ms ?? 10_000;
    const limit = req.limit ?? 50;
    const deadline = this.clock.mono_now_ms() + timeout;
    const refreshed = await this.refreshDiscovery(principal_id, timeout, signal);
    const activeTargetIds = new Set(
      [...this.runtimes.values()]
        .filter((runtime) => runtime.state !== 'closed')
        .map((runtime) => runtime.target.target_id),
    );
    let filtered = dedupeDeviceTargets(
      refreshed.descriptors.filter((target) => {
        if (req.platform && target.kind !== req.platform) return false;
        if (req.transport && target.transport !== req.transport) return false;
        return true;
      }),
      {
        ...(req.platform !== undefined ? { platform: req.platform } : {}),
        ...(req.transport !== undefined ? { transport: req.transport } : {}),
        activeTargetIds,
      },
    );
    filtered.sort((a, b) => a.target_id.localeCompare(b.target_id));
    const total = filtered.length;
    filtered = filtered.slice(0, limit);
    const previews = new Map<string, TargetSummary['preview']>();
    if (req.include_preview && this.previewResolver) {
      for (const target of filtered) {
        if (target.status !== 'ready') continue;
        throwIfAborted(signal);
        const remaining = deadline - this.clock.mono_now_ms();
        if (remaining < 100) break;
        try {
          const preview = await this.previewResolver(
            target,
            principal_id,
            signal ?? new AbortController().signal,
            Math.min(remaining, Math.max(100, Math.floor(remaining / Math.max(1, filtered.length)))),
          );
          if (preview) previews.set(target.target_id, preview);
        } catch {
          // A preview failure must not hide the discovered target; it simply has no thumbnail.
        }
      }
    }
    const targets = filtered.map((target) => {
      const preview = previews.get(target.target_id);
      const serial = target.scope.serial;
      // Only expose alternate ids for the same kind of surface. A WebView CDP
      // page sharing an Android serial is not a substitute for native ADB
      // capabilities, and explicit transport filters intentionally see one
      // channel at a time.
      const alternates =
        req.transport === undefined && typeof serial === 'string' && serial.length > 0
          ? refreshed.descriptors.filter(
              (candidate) =>
                candidate.kind === target.kind &&
                candidate.scope.serial === serial &&
                candidate.target_id !== target.target_id,
            )
          : [];
      return this.summarizeTarget(target, preview === undefined ? undefined : preview, alternates);
    });
    return {
      targets,
      total,
      returned: targets.length,
      truncated: total > targets.length,
      probed_at_ms: refreshed.probed_at_ms,
      adapters: refreshed.adapters,
    };
  }

  async resolveTarget(
    target_ref: string | TargetSelector,
    principal_id: string,
    signal?: AbortSignal,
    timeout_ms = 10_000,
  ): Promise<TargetDescriptor> {
    if (typeof target_ref === 'string') {
      const known = this.targets.get(target_ref);
      if (known) return this.bindUnambiguousIosBundle(known);
      throwIfAborted(signal);
      await this.refreshDiscovery(principal_id, timeout_ms, signal);
      const refreshed = this.targets.get(target_ref);
      if (!refreshed) {
        throw new AutomationError('TARGET_NOT_FOUND', '未发现指定目标', {
          details: { reason: 'not_found' },
        });
      }
      return this.bindUnambiguousIosBundle(refreshed);
    }
    if (typeof target_ref !== 'object' || target_ref === null || Array.isArray(target_ref)) {
      throw new AutomationError('INVALID_ARGUMENT', 'target 选择器非法', { details: { pointer: '/target' } });
    }
    const allowed = new Set(['kind', 'transport', 'app', 'package', 'serial', 'origin']);
    const keys = Object.keys(target_ref);
    if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
      throw new AutomationError('INVALID_ARGUMENT', 'targetSelector 至少一个合法字段且不得包含未知键', {
        details: { pointer: '/selector' },
      });
    }
    throwIfAborted(signal);
    await this.refreshDiscovery(principal_id, timeout_ms, signal);
    // selector 的 app/package 可在 iOS Appium 目标缺少 bundle scope 时作为
    // 显式绑定（后续 checkAttach 仍按 iOS 白/黑名单校验）。
    const requestedBundle = this.requestedIosBundle(target_ref);
    const matches: TargetDescriptor[] = [];
    for (const target of this.targets.values()) {
      if (this.matchesTarget(target, target_ref)) {
        matches.push(this.bindUnambiguousIosBundle(target));
        continue;
      }
      // 仅无 bundle 的 iOS 目标接受选择器绑定；已有 bundle 的目标必须精确匹配。
      if (target.kind === 'ios' && requestedBundle !== null && this.targetBundle(target) === null) {
        // exactOptionalPropertyTypes 下不能用 undefined 覆盖可选字段，先剔除
        // app/package 再匹配其它条件（kind/transport/serial/origin）。
        const { app: _app, package: _package, ...baseSelector } = target_ref;
        if (this.matchesTarget(target, baseSelector)) {
          matches.push(this.bindIosBundle(target, requestedBundle));
        }
      }
    }
    if (matches.length === 0) {
      throw new AutomationError('TARGET_NOT_FOUND', '没有目标匹配选择器', {
        retryable: true,
        details: { reason: 'selector_no_match' },
      });
    }
    const activeTargetIds = new Set(
      [...this.runtimes.values()]
        .filter((runtime) => runtime.state !== 'closed')
        .map((runtime) => runtime.target.target_id),
    );
    // Selectors without an explicit transport use the same preferred-channel
    // disambiguation as auto_targets, so a target shown in the list is
    // actually attachable by its natural selector. Explicit transport still
    // opts into any ambiguity across physical devices.
    const resolved =
      target_ref.transport === undefined
        ? dedupeDeviceTargets(matches, {
            ...(target_ref.kind !== undefined ? { platform: target_ref.kind } : {}),
            activeTargetIds,
          })
        : matches;
    if (resolved.length > 1) {
      throw new AutomationError('TARGET_AMBIGUOUS', '选择器匹配到多个目标', {
        retryable: false,
        details: { match_count: resolved.length },
      });
    }
    const chosen = resolved[0]!;
    // Appium iOS 会话在 openSession 时把 bundle 写入 WebDriver capabilities，
    // 同一 target_id 的活跃会话不能被重新绑定到另一个 bundle。
    if (chosen.kind === 'ios' && chosen.transport === 'appium') {
      const active = this.runtimes.get(chosen.target_id);
      if (active && active.state !== 'closed') {
        const activeBundle = this.targetBundle(active.target);
        const chosenBundle = this.targetBundle(chosen);
        if ((activeBundle !== null || chosenBundle !== null) && activeBundle !== chosenBundle) {
          throw new AutomationError('TARGET_AMBIGUOUS', '该 iOS 目标会话已绑定其它 Bundle ID', {
            retryable: false,
            details: { reason: 'bundle_scope_mismatch' },
          });
        }
      }
    }
    return chosen;
  }

  private targetBundle(target: TargetDescriptor): string | null {
    const bundle = target.scope.package ?? target.scope.app ?? target.metadata?.package;
    return typeof bundle === 'string' && bundle.length > 0 ? bundle : null;
  }

  /**
   * 解析 selector 中显式指定的 iOS Bundle ID：app 与 package 同时给出且
   * 不一致时视为冲突参数，避免静默选择其中一个造成授权歧义。
   */
  private requestedIosBundle(selector: TargetSelector): string | null {
    const app = typeof selector.app === 'string' ? selector.app.trim() : '';
    const pkg = typeof selector.package === 'string' ? selector.package.trim() : '';
    if (app.length > 0 && pkg.length > 0 && app !== pkg) {
      throw new AutomationError('INVALID_ARGUMENT', 'selector 的 app 与 package 冲突', {
        retryable: false,
        details: { pointer: '/selector', reason: 'bundle_conflict' },
      });
    }
    const value = app.length > 0 ? app : pkg;
    return value.length > 0 ? value : null;
  }

  private bindIosBundle(target: TargetDescriptor, bundle: string): TargetDescriptor {
    // 仅生成用于本次解析的绑定副本，不改写全局发现缓存中的原始目标。
    return {
      ...target,
      scope: { ...target.scope, package: bundle, app: bundle },
      metadata: { ...(target.metadata ?? {}), package: bundle },
    };
  }

  private bindUnambiguousIosBundle(target: TargetDescriptor): TargetDescriptor {
    if (target.kind !== 'ios' || this.targetBundle(target) !== null) return target;
    const allowed = runtimeSafetyFor(this.config).allowedIosPackages();
    // 只有白名单唯一且未命中黑名单时才自动绑定；多白名单或无白名单时保留
    // 未绑定状态，由 attach 策略决定是否要求显式 selector 绑定。
    return allowed.length === 1 ? this.bindIosBundle(target, allowed[0]!) : target;
  }

  private matchesTarget(target: TargetDescriptor, selector: TargetSelector): boolean {
    if (selector.kind !== undefined && target.kind !== selector.kind) return false;
    if (selector.transport !== undefined && target.transport !== selector.transport) return false;
    if (selector.serial !== undefined && target.scope.serial !== selector.serial) return false;
    const packages = [target.scope.package, target.scope.app, target.metadata?.package].filter(
      (v): v is string => typeof v === 'string',
    );
    if (selector.package !== undefined && !packages.includes(selector.package)) return false;
    if (selector.app !== undefined && !packages.includes(selector.app)) return false;
    if (selector.origin !== undefined) {
      const candidates = [target.scope.origin, target.metadata?.url_origin].filter(
        (v): v is string => typeof v === 'string',
      );
      let wanted = selector.origin;
      try {
        const u = new URL(wanted);
        if (u.protocol === 'http:' || u.protocol === 'https:') wanted = u.origin;
      } catch {
        // Pattern selectors such as https://*.example.com stay as literal strings.
      }
      const hit = candidates.some((candidate) => {
        if (candidate === selector.origin) return true;
        const origin = originOf(candidate);
        if (origin !== null && origin === wanted) return true;
        if (wanted.includes('*') && candidate.includes(wanted.replace('*', ''))) return true;
        return false;
      });
      if (!hit) return false;
    }
    return true;
  }

  private newRuntime(
    target: TargetDescriptor,
    adapter: AdapterPort,
    sessionId: string,
    epoch: string,
    adapterSession: AdapterSession,
    capabilities: CapabilityName[],
  ): TargetRuntime {
    const gate = new FrameGate({
      clock: this.clock,
      config: this.config,
      ids: this.ids,
      artifacts: this.artifacts,
      redactor: this.redactor,
      registry: this.inputRegistry,
      secretsFor: (session_id) => this.inputRegistry.valuesFor(session_id),
      targetId: target.target_id,
      sessionId,
      epoch,
    });
    return {
      target,
      adapter,
      adapterId: adapter.adapter_id,
      sessionId,
      epoch,
      adapterSession,
      state: 'active',
      gate,
      capabilities: [...new Set(capabilities)].sort(),
      attachments: new Map(),
      holders: new Map(),
      need: 0,
      nextSeq: 1,
      captureGeneration: 0,
      lastPairCaptureMonoMs: Number.NEGATIVE_INFINITY,
      metricsRing: new MetricsRing(this.config.metrics.ring_capacity, this.config.metrics.perf_ring_capacity),
      metricsGeneration: 0,
      idleGeneration: 0,
      idleHealthFailures: 0,
      idleHealthInFlight: false,
      lastActivityMonoMs: this.clock.mono_now_ms(),
      consecutiveErrors: 0,
      degradedCapabilities: [],
      queueDepth: 0,
      inFlightWrites: 0,
      pendingCommands: 0,
      runningCases: new Set(),
      createdAtMonoMs: this.clock.mono_now_ms(),
    };
  }

  /**
   * Returns an active runtime, serializing concurrent attach/openSession calls
   * per target. An idle runtime is reused with the same epoch only if a cheap
   * health check confirms the connection is still alive.
   */
  async getOrCreateRuntime(target: TargetDescriptor, ctx: OperationContext): Promise<AcquiredRuntime> {
    for (;;) {
      if (this.stopping || this.disposed) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', '引擎正在关闭', {
          retryable: false,
          details: { reason: 'disposing' },
        });
      }
      throwIfAborted(ctx.signal);
      const existing = this.runtimes.get(target.target_id);
      if (existing && existing.state === 'active') {
        existing.lastActivityMonoMs = this.clock.mono_now_ms();
        return { runtime: existing, resumed_from_idle: false, created: false };
      }
      const pending = this.establishing.get(target.target_id);
      if (pending) {
        await pending;
        continue;
      }
      const work = (async (): Promise<AcquiredRuntime> => {
        const cur = this.runtimes.get(target.target_id);
        if (cur && cur.state === 'active') {
          return { runtime: cur, resumed_from_idle: false, created: false };
        }
        if (cur && cur.state === 'idle') {
          if (await this.reactivateIdle(cur, ctx)) {
            return { runtime: cur, resumed_from_idle: true, created: false };
          }
          await this.closeRuntime(cur, 'error');
        }
        const runtime = await this.createRuntime(target, ctx);
        this.runtimes.set(target.target_id, runtime);
        return { runtime, resumed_from_idle: false, created: true };
      })();
      this.establishing.set(target.target_id, work);
      try {
        return await work;
      } finally {
        if (this.establishing.get(target.target_id) === work) this.establishing.delete(target.target_id);
      }
    }
  }

  private async createRuntime(target: TargetDescriptor, ctx: OperationContext): Promise<TargetRuntime> {
    const adapter = this.adapterForTarget(target);
    const sessionId = this.ids.next('s');
    const epoch = this.ids.next('ep');
    const { ctx: openCtx, dispose } = this.opCtx(
      ctx.trace.principal_id,
      remainingMs(this.clock, ctx.deadline) || 1,
      ctx.signal,
      {
        target_id: target.target_id,
        session_id: sessionId,
        epoch,
      },
    );
    try {
      const adapterSession = await adapter.openSession(
        { target, session_id: sessionId, expected_scope: target.scope },
        openCtx,
      );
      let capabilities: CapabilityName[];
      try {
        capabilities = await adapter.getCapabilities(adapterSession, openCtx);
      } catch {
        capabilities = target.capabilities;
      }
      const runtime = this.newRuntime(target, adapter, sessionId, epoch, adapterSession, capabilities);
      this.logger.log('info', 'session.created', {
        target_id: target.target_id,
        session_id: sessionId,
        epoch,
        adapter_id: adapter.adapter_id,
      });
      return runtime;
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法建立目标会话', {
        retryable: true,
        cause_code: error instanceof Error ? error.name : 'unknown',
        details: { reason: 'open_session_failed' },
      });
    } finally {
      dispose();
    }
  }

  private async reactivateIdle(runtime: TargetRuntime, ctx: OperationContext): Promise<boolean> {
    const { ctx: healthCtx, dispose } = this.opCtx(
      ctx.trace.principal_id,
      Math.min(2_000, remainingMs(this.clock, ctx.deadline) || 1),
      ctx.signal,
      {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
      },
    );
    try {
      const health = await runtime.adapter.health(runtime.adapterSession, healthCtx);
      runtime.lastHealth = health;
      if (!health.available || !health.connected) return false;
      if (runtime.idleTimer) runtime.idleTimer.cancel();
      runtime.idleTimer = undefined;
      if (runtime.healthTimer) runtime.healthTimer.cancel();
      runtime.healthTimer = undefined;
      runtime.idleGeneration += 1;
      runtime.idleDeadlineMonoMs = undefined;
      runtime.state = 'active';
      runtime.idleHealthFailures = 0;
      runtime.lastActivityMonoMs = this.clock.mono_now_ms();
      runtime.gate.reactivate();
      this.logger.log('info', 'session.activated', {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        resumed_from_idle: true,
      });
      return true;
    } catch {
      return false;
    } finally {
      dispose();
    }
  }

  async attach(
    principal_id: string,
    req: { target_id?: string; selector?: TargetSelector; timeout_ms?: number },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const timeout = req.timeout_ms ?? 10_000;
    const deadline = this.clock.mono_now_ms() + timeout;
    if ((req.target_id === undefined) === (req.selector === undefined)) {
      throw new AutomationError('INVALID_ARGUMENT', 'target_id 与 selector 必须恰好提供一个', {
        details: { pointer: req.target_id !== undefined ? '/selector' : '/target_id' },
      });
    }
    const target = await this.resolveTarget(
      (req.target_id ?? req.selector)!,
      principal_id,
      signal,
      Math.max(100, remainingMs(this.clock, { mono_deadline_ms: deadline })),
    );
    const decision = this.policy.checkAttach(target);
    assertPolicyAllowed(decision);
    // 依赖门禁随目标通道执行：Web 只检查 Playwright、iOS 只检查对应驱动，
    // Android/WebView CDP 才要求 ADB，避免缺失 ADB 时连其它平台目标也无法连接。
    if (this.dependencyGuard !== undefined) {
      await this.dependencyGuard(target.kind, target.transport);
    }
    const { ctx, dispose } = this.opCtx(
      principal_id,
      Math.max(100, remainingMs(this.clock, { mono_deadline_ms: deadline })),
      signal,
      {
        target_id: target.target_id,
      },
    );
    try {
      const acquired = await this.getOrCreateRuntime(target, ctx);
      const runtime = acquired.runtime;
      runtime.lastActivityMonoMs = this.clock.mono_now_ms();
      const existing = runtime.attachments.get(principal_id);
      if (existing) {
        existing.last_used_mono_ms = this.clock.mono_now_ms();
        const failures = this.healthFailureReasons(runtime);
        return {
          action: 'attach',
          target_id: target.target_id,
          session_id: runtime.sessionId,
          epoch: runtime.epoch,
          state: 'active',
          already_attached: true,
          resumed_from_idle: acquired.resumed_from_idle,
          capabilities: [...runtime.capabilities],
          scope: { ...target.scope },
          attachments_count: runtime.attachments.size,
          session_idle_timeout_ms: this.config.session.idle_timeout_ms,
          health_summary: { status: failures.length === 0 ? 'healthy' : 'degraded', reasons: failures },
        };
      }
      if (runtime.attachments.size >= this.config.session.max_attach_per_target) {
        throw new AutomationError('RESOURCE_LIMIT', '目标活动附件数量已达上限', {
          retryable: true,
          details: { reason: 'max_attach_per_target', limit: this.config.session.max_attach_per_target },
        });
      }
      const holder = this.addHolder(runtime, {
        kind: 'attachment',
        principal_id,
        need: NEED.LIVE | (this.config.targets.android.screenrecord ? NEED.SCREENRECORD : 0),
      });
      const now = this.clock.mono_now_ms();
      runtime.attachments.set(principal_id, {
        principal_id,
        target_id: target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        attached_at_mono_ms: now,
        last_used_mono_ms: now,
        holder_id: holder.holder_id,
        frame_path: ['main'],
      });
      this.recomputeNeed(runtime, true);
      this.logger.log('info', 'session.attached', {
        target_id: target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        attachments_count: runtime.attachments.size,
      });
      const failures = this.healthFailureReasons(runtime);
      return {
        action: 'attach',
        target_id: target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        state: 'active',
        already_attached: false,
        resumed_from_idle: acquired.resumed_from_idle,
        capabilities: [...runtime.capabilities],
        scope: { ...target.scope },
        attachments_count: runtime.attachments.size,
        session_idle_timeout_ms: this.config.session.idle_timeout_ms,
        health_summary: { status: failures.length === 0 ? 'healthy' : 'degraded', reasons: failures },
      };
    } finally {
      dispose();
    }
  }

  async detach(
    principal_id: string,
    req: { target_id: string; timeout_ms?: number },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const runtime = this.runtimes.get(req.target_id);
    if (!runtime) {
      // Validate that the target is real before reporting an idempotent no-op.
      await this.resolveTarget(req.target_id, principal_id, signal, req.timeout_ms ?? 10_000);
      return {
        action: 'detach',
        target_id: req.target_id,
        session_id: null,
        detached: false,
        already_detached: true,
        session_state: 'none',
        released_leases: 0,
        cancelled_pending_commands: 0,
      };
    }
    if (runtime.state === 'closed') {
      return {
        action: 'detach',
        target_id: req.target_id,
        session_id: runtime.sessionId,
        detached: false,
        already_detached: true,
        session_state: 'closed',
        released_leases: 0,
        cancelled_pending_commands: 0,
      };
    }
    if (runtime.state === 'idle') {
      return {
        action: 'detach',
        target_id: req.target_id,
        session_id: runtime.sessionId,
        detached: false,
        already_detached: true,
        session_state: 'idle',
        released_leases: 0,
        cancelled_pending_commands: 0,
      };
    }
    const attachment = runtime.attachments.get(principal_id);
    if (!attachment) {
      return {
        action: 'detach',
        target_id: req.target_id,
        session_id: runtime.sessionId,
        detached: false,
        already_detached: true,
        session_state: runtime.state,
        released_leases: 0,
        cancelled_pending_commands: 0,
      };
    }
    runtime.attachments.delete(principal_id);
    this.removeHolder(runtime, attachment.holder_id, false);
    // Detach also removes this caller's transient holds; an already-dispatched
    // write keeps running and settles through its own queue entry.
    for (const holder of [...runtime.holders.values()]) {
      if (holder.kind === 'transient' && holder.principal_id === principal_id)
        this.removeHolder(runtime, holder.holder_id, false);
    }
    const releasedLeases = this.leaseManager.revokeForPrincipal(
      runtime.target.target_id,
      principal_id,
      'principal_detached',
    );
    let cancelled = 0;
    for (const hook of this.detachHooks) {
      try {
        cancelled += hook(runtime.target.target_id, principal_id);
      } catch {
        // Hooks are best-effort notifications; lease revocation is already authoritative.
      }
    }
    this.recomputeNeed(runtime, false);
    await this.maybeEnterIdle(runtime);
    runtime.lastActivityMonoMs = this.clock.mono_now_ms();
    return {
      action: 'detach',
      target_id: req.target_id,
      session_id: runtime.sessionId,
      detached: true,
      already_detached: false,
      session_state: runtime.state,
      released_leases: releasedLeases,
      cancelled_pending_commands: cancelled,
    };
  }

  addHolder(
    runtime: TargetRuntime,
    input: { kind: HolderKind; principal_id: string; need: number; ttl_ms?: number },
  ): HolderRecord {
    const holder: HolderRecord = {
      holder_id: this.ids.next('sub'),
      kind: input.kind,
      principal_id: input.principal_id,
      need: input.need,
    };
    if (input.ttl_ms !== undefined) {
      const now = this.clock.mono_now_ms();
      holder.expires_at_mono_ms = now + input.ttl_ms;
      holder.timer = this.clock.setTimeout(() => {
        if (runtime.holders.has(holder.holder_id)) {
          this.removeHolder(runtime, holder.holder_id, true);
        }
      }, input.ttl_ms);
    }
    runtime.holders.set(holder.holder_id, holder);
    runtime.lastActivityMonoMs = this.clock.mono_now_ms();
    return holder;
  }

  /** Adds a transient hold for one operation and always releases it in finally. */
  acquireTransientHolder(runtime: TargetRuntime, principal_id: string, need: number): string {
    const holder = this.addHolder(runtime, { kind: 'transient', principal_id, need });
    this.recomputeNeed(runtime, true);
    return holder.holder_id;
  }

  releaseHolder(runtime: TargetRuntime, holder_id: string, recompute = true): boolean {
    if (!this.removeHolder(runtime, holder_id, recompute)) return false;
    void this.maybeEnterIdle(runtime);
    return true;
  }

  private removeHolder(runtime: TargetRuntime, holder_id: string, recompute = true): boolean {
    const holder = runtime.holders.get(holder_id);
    if (!holder) return false;
    holder.timer?.cancel();
    runtime.holders.delete(holder_id);
    if (recompute) {
      this.recomputeNeed(runtime, false);
    } else {
      // Callers that batch removals must eventually call recomputeNeed; make
      // sure need never stays stale in the meantime.
      const need = this.aggregateNeed(runtime);
      if (need === 0 && runtime.need !== 0) {
        runtime.need = 0;
        this.stopCaptureLoop(runtime);
        this.stopMetricsLoop(runtime);
        if (runtime.state === 'active') runtime.gate.suspendForIdle();
      } else {
        runtime.need = need;
      }
    }
    return true;
  }

  private aggregateNeed(runtime: TargetRuntime): number {
    let need = 0;
    for (const holder of runtime.holders.values()) need |= holder.need;
    return need;
  }

  recomputeNeed(runtime: TargetRuntime, startImmediately: boolean): void {
    if (runtime.state !== 'active') return;
    const previous = runtime.need;
    const need = this.aggregateNeed(runtime);
    runtime.need = need;
    const hadObs = (previous & OBSERVATION_MASK) !== 0;
    const hasObs = (need & OBSERVATION_MASK) !== 0;
    if (hasObs) {
      if (!hadObs || startImmediately) this.ensureCaptureLoop(runtime, true);
      else if (!runtime.inFlight && !runtime.captureTimer) this.scheduleNext(runtime);
    } else {
      this.stopCaptureLoop(runtime);
      if (runtime.state === 'active') runtime.gate.suspendForIdle();
    }
    this.syncMetricsLoop(runtime);
  }

  private previewIntervalMs(): number {
    // Explorer 现在允许最多 15 fps；默认 8 fps 比原来的 5 fps 更跟手，同时
    // 仍把截图+树采集限制在按帧串行的单目标预算内。
    return Math.round(1000 / clamp(this.config.ui.explorer.thumbnail_fps, 0.2, 15));
  }

  captureIntervalMs(runtime: TargetRuntime): number {
    // 预览订阅由服务端主动推送安全图；目标是按预览节奏尽快取下一帧，
    // 不再被完整的 pre/post 配对证明拖到几秒一帧。非预览场景保持旧值。
    if ((runtime.need & NEED.PREVIEW) !== 0) {
      return clamp(this.previewIntervalMs(), MIN_CAPTURE_INTERVAL_MS, MAX_CAPTURE_INTERVAL_MS);
    }
    if ((runtime.need & PUBLISH_MASK) !== 0) {
      if (runtime.gate.phase() === 'valid') {
        let interval = this.config.frame.static_poll_interval_ms;
        if ((runtime.need & NEED.LIVE) !== 0)
          interval = Math.min(interval, this.config.frame.static_poll_interval_ms);
        return clamp(interval, MIN_CAPTURE_INTERVAL_MS, MAX_CAPTURE_INTERVAL_MS);
      }
      return clamp(
        Math.min(this.config.frame.dynamic_interval_ms, Math.max(100, this.config.frame.static_quiet_ms)),
        MIN_CAPTURE_INTERVAL_MS,
        5_000,
      );
    }
    if ((runtime.need & NEED.DYNAMIC) !== 0) {
      return clamp(this.config.frame.dynamic_interval_ms, MIN_CAPTURE_INTERVAL_MS, 5_000);
    }
    return this.config.frame.static_poll_interval_ms;
  }

  private scheduleNext(runtime: TargetRuntime, elapsedMs = 0): void {
    if (runtime.state !== 'active' || this.stopping) return;
    if ((runtime.need & OBSERVATION_MASK) === 0) return;
    if (runtime.inFlight || runtime.captureTimer) return;
    if (runtime.captureDeferredForAction && (runtime.immediateCaptures ?? 0) === 0) return;
    const generation = runtime.captureGeneration;
    const interval = this.captureIntervalMs(runtime);
    // 预览模式按“开始到开始”的节奏计时，扣除本次抓帧耗时；抓帧比目标
    // 间隔更慢时立即进行下一帧，避免再额外睡一个完整周期。
    const delay =
      (runtime.need & NEED.PREVIEW) !== 0 ? Math.max(0, interval - Math.max(0, elapsedMs)) : interval;
    runtime.captureTimer = this.clock.setTimeout(() => {
      runtime.captureTimer = undefined;
      if (runtime.captureGeneration !== generation) return;
      void this.runCapture(runtime, generation);
    }, delay);
  }

  /**
   * 预览订阅下的快速图像只做一次 image+structure 采样（不要求配对证明），
   * 仍经过 Redactor 得到安全图和 diff。以下情形才补完整配对：
   * - 尚无视觉基线：必须由配对样本建立可信基线；
   * - 静默窗口已达到：需要配对确认并发布可执行 static；
   * - 已有静止帧：每 preview_pair_interval_ms 做一次结构校验。
   * 其余时刻保持非配对快速采样，不能发布或恢复 static。
   */
  private shouldPairForPreview(runtime: TargetRuntime): boolean {
    const gate = runtime.gate;
    const now = this.clock.mono_now_ms();
    // 尚无基线时按配对间隔周期性尝试而非每帧都要求配对：动画页上配对证明
    // 往往持续失败（hash/span 变化），若每帧都强制配对，预览会卡在昂贵且
    // 常不完整的重采集上，既看不到流畅帧，也攒不出连续完整样本来签发 ref。
    // 首个样本仍立即配对；之后快速样本建立视觉基线并推进元素稳定性。
    if (!gate.hasBaseline()) {
      // 首个完整样本（即使未配对）即可建立视觉/结构基线，无需先付一次配对
      // 重采集；基线建立后只在静默窗口满足、需要发布 static 时才配对。
      return false;
    }
    if (gate.needsPairToPublish(now)) return true;
    if (!gate.currentStatic()) return false;
    return now - runtime.lastPairCaptureMonoMs >= this.config.frame.preview_pair_interval_ms;
  }

  private ensureCaptureLoop(runtime: TargetRuntime, startImmediately: boolean): void {
    if (runtime.state !== 'active' || this.stopping) return;
    if ((runtime.need & OBSERVATION_MASK) === 0) return;
    if (runtime.captureTimer) {
      runtime.captureTimer.cancel();
      runtime.captureTimer = undefined;
    }
    if (runtime.inFlight) return;
    if (startImmediately) {
      void this.runCapture(runtime, runtime.captureGeneration);
    } else {
      this.scheduleNext(runtime);
    }
  }

  private stopCaptureLoop(runtime: TargetRuntime): void {
    runtime.captureGeneration += 1;
    runtime.immediateCaptures = 0;
    runtime.fastCaptures = 0;
    if (runtime.captureTimer) {
      runtime.captureTimer.cancel();
      runtime.captureTimer = undefined;
    }
    if (runtime.inFlight) {
      runtime.inFlight.controller.abort(new Error('capture observation stopped'));
      runtime.inFlight = undefined;
    }
  }

  private async runCapture(runtime: TargetRuntime, generation: number): Promise<void> {
    if (runtime.state !== 'active' || this.stopping) return;
    if (runtime.captureGeneration !== generation) return;
    if ((runtime.need & OBSERVATION_MASK) === 0) return;
    if (runtime.inFlight) return;
    const fastCapture = (runtime.fastCaptures ?? 0) > 0;
    if (fastCapture) runtime.fastCaptures = (runtime.fastCaptures ?? 0) - 1;
    if ((runtime.immediateCaptures ?? 0) > 0) {
      runtime.immediateCaptures = (runtime.immediateCaptures ?? 0) - 1;
    }
    const controller = new AbortController();
    runtime.inFlight = { generation, controller };
    const captureStartedMono = this.clock.mono_now_ms();
    const seq = runtime.nextSeq;
    runtime.nextSeq += 1;
    const wantsPreview = (runtime.need & NEED.PREVIEW) !== 0;
    // 智能等待/动作后补证只消费当前安全样本，不发布 static；跳过配对复核
    // 可省掉慢速 ADB 设备上第二次约 1.9 秒的 UI dump。
    // 配对证明只用于发布 static 前的复核；实时可执行快照由连续完整样本的
    // 元素稳定性决定。非预览路径也仅在静默窗口满足时才配对，避免动画页
    // 每帧都做两次 UI dump（真机一次 2~3s，会把等待拖到 STABILITY_TIMEOUT）。
    const pair = fastCapture
      ? false
      : wantsPreview
        ? this.shouldPairForPreview(runtime)
        : runtime.gate.needsPairToPublish(this.clock.mono_now_ms());
    if (pair) runtime.lastPairCaptureMonoMs = captureStartedMono;
    const req = {
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      seq,
      need: { image: true, structure: true, pair },
      quiet_ms: this.config.frame.static_quiet_ms,
      started_at_mono_ms: this.clock.mono_now_ms(),
      fast_live: fastCapture,
    };
    const { ctx, dispose } = this.opCtx(
      'system',
      Math.max(5_000, this.timeoutForAdapter(runtime.adapter)),
      controller.signal,
      {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
      },
    );
    try {
      const statsBefore = runtime.gate.stats();
      const raw = await runtime.adapter.capture(req, ctx);
      if (runtime.state !== 'active' || runtime.captureGeneration !== generation || this.stopping) return;
      const mono = this.clock.mono_now_ms();
      runtime.metricsRing.recordFrame({ mono_ms: mono, kind: 'capture_attempt' });
      if (!raw || raw.seq !== seq || raw.session_id !== runtime.sessionId || raw.epoch !== runtime.epoch) {
        runtime.metricsRing.recordFrame({ mono_ms: mono, kind: 'dropped', reason: 'protocol' });
        runtime.lastError = { code: 'ADAPTER_UNAVAILABLE', at_ms: this.clock.wall_now_ms() };
        return;
      }
      // 先登记“即将被 FrameGate 处理”的样本开始时刻，再调用 onSample；
      // 这样 onSample 内部 bump 唤醒等待方时能立即识别这是动作后的新样本。
      runtime.lastObservedCaptureStartedMonoMs = captureStartedMono;
      const result = await runtime.gate.onSample(raw, { pairRequested: pair });
      const statsAfter = runtime.gate.stats();
      const afterMono = this.clock.mono_now_ms();
      runtime.metricsRing.recordFrame({ mono_ms: afterMono, kind: 'capture_ok' });
      if (result.droppedReason) {
        runtime.metricsRing.recordFrame({
          mono_ms: afterMono,
          kind: 'dropped',
          reason: result.droppedReason,
        });
      }
      const pairDelta = Math.max(0, statsAfter.pairRejected - statsBefore.pairRejected);
      for (let i = 0; i < pairDelta; i += 1)
        runtime.metricsRing.recordFrame({ mono_ms: afterMono, kind: 'pair_rejected' });
      if (result.published && result.static) {
        runtime.metricsRing.recordFrame({ mono_ms: afterMono, kind: 'published' });
        runtime.frameWidth = result.static.imageWidth;
        runtime.frameHeight = result.static.imageHeight;
        runtime.mediaType = result.static.imageMime;
        runtime.lastUnstableSinceMonoMs = undefined;
      }
      if (result.invalidated) {
        runtime.metricsRing.recordFrame({ mono_ms: afterMono, kind: 'invalidated' });
        if (runtime.lastUnstableSinceMonoMs === undefined) runtime.lastUnstableSinceMonoMs = afterMono;
      }
      if (result.accepted) {
        runtime.consecutiveErrors = 0;
        if (result.droppedReason !== 'redaction_failed') runtime.lastError = undefined;
      }
    } catch (error) {
      // 动作抢占故意取消后台采集：不累计设备错误，只等 finally 启动动作后的
      // 快速样本或恢复常规采集。
      if (runtime.preemptInFlight) {
        runtime.preemptInFlight = false;
        return;
      }
      if (runtime.captureGeneration !== generation || runtime.state !== 'active' || this.stopping) return;
      // 未预期的内部异常（例如解析/脱敏管线的 TypeError）不是设备连接故障：
      // 按可重试采集错误记录，绝不让一次内部异常把整个会话关闭、令预览变成
      // SESSION_NOT_FOUND；只有适配器明确给出的致命安全错误才关闭会话。
      const explicitError = isAutomationError(error);
      const safe = explicitError
        ? error.safe
        : new AutomationError('ADAPTER_UNAVAILABLE', '采集样本处理异常', {
            retryable: true,
            details: { reason: 'capture_internal_error' },
            cause_code: error instanceof Error ? error.name : typeof error,
          }).safe;
      const mono = this.clock.mono_now_ms();
      runtime.consecutiveErrors += 1;
      runtime.lastError = { code: safe.code, at_ms: this.clock.wall_now_ms() };
      runtime.metricsRing.recordFrame({ mono_ms: mono, kind: 'capture_attempt' });
      runtime.metricsRing.recordFrame({
        mono_ms: mono,
        kind: 'dropped',
        reason: safe.code === 'CANCELLED' ? 'cancelled' : 'adapter_error',
      });
      if (explicitError && isFatalCaptureFailure(safe)) {
        // 明确连接丢失/目标关闭才关闭会话；可重试超时保留会话由调度器继续
        // 重试，避免重页面一次慢响应就令 lease/附件意外失效。
        queueMicrotask(() => {
          if (runtime.state === 'active') {
            void this.closeRuntime(runtime, 'error').catch(() => undefined);
          }
        });
      }
    } finally {
      dispose();
      if (runtime.inFlight?.generation === generation && runtime.inFlight.controller === controller) {
        runtime.inFlight = undefined;
      }
      runtime.preemptInFlight = false;
      runtime.lastCompletedCaptureStartedMonoMs = captureStartedMono;
      if (
        runtime.state === 'active' &&
        !this.stopping &&
        runtime.captureGeneration === generation &&
        (runtime.need & OBSERVATION_MASK) !== 0 &&
        (runtime.immediateCaptures ?? 0) > 0 &&
        !runtime.captureTimer &&
        !runtime.inFlight
      ) {
        // 动作后补证：若请求时已有采集在途，在它结束后立即再采一帧，
        // 不等待常规轮询间隔，确保 after 证据来自动作之后的新样本。
        this.ensureCaptureLoop(runtime, true);
      } else if (
        !runtime.captureDeferredForAction &&
        runtime.state === 'active' &&
        !this.stopping &&
        runtime.captureGeneration === generation &&
        (runtime.need & OBSERVATION_MASK) !== 0 &&
        !runtime.captureTimer &&
        !runtime.inFlight
      ) {
        this.scheduleNext(runtime, Math.max(0, this.clock.mono_now_ms() - captureStartedMono));
      }
    }
  }

  /**
   * 为已执行的动作立即请求并等待一次完整脱敏采集，返回最新安全实时帧。
   * 不改变租约/附件，也不把实时帧发布成 static；调用方只用于补写 after
   * 证据，避免稳定等待超时导致成功动作没有操作后截图。
   */
  async captureLiveNow(
    runtime: TargetRuntime,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<import('./frame-gate.js').LivePreviewFrame | null> {
    if (runtime.state !== 'active' || this.stopping) return null;
    if ((runtime.need & OBSERVATION_MASK) === 0) return runtime.gate.latestLive();
    const requestedAt = this.clock.mono_now_ms();
    const deadline = requestedAt + Math.max(50, Math.min(10_000, Math.floor(timeoutMs)));
    let lastRequestedCompletion: number | undefined;
    this.requestLiveObservation(runtime);
    for (;;) {
      const live = runtime.gate.latestLive();
      const dynamic = runtime.gate.latestDynamic();
      const observedStart = runtime.lastObservedCaptureStartedMonoMs;
      const completedStart = runtime.lastCompletedCaptureStartedMonoMs;
      if (
        live !== null &&
        dynamic !== null &&
        observedStart !== undefined &&
        observedStart >= requestedAt &&
        dynamic.observedAtMonoMs >= observedStart &&
        dynamic.imagePresent &&
        dynamic.structurePresent &&
        !dynamic.structureTruncated
      ) {
        return live;
      }
      if (
        completedStart !== undefined &&
        completedStart >= requestedAt &&
        completedStart !== observedStart &&
        lastRequestedCompletion !== completedStart
      ) {
        // 本次快速采集失败/不完整或仍未产出实时帧：继续请求下一次快速样本，
        // 而不是等待常规配对采集或直接放弃补证。
        lastRequestedCompletion = completedStart;
        this.requestLiveObservation(runtime);
      }
      if (signal.aborted) return null;
      const now = this.clock.mono_now_ms();
      if (now >= deadline) return null;
      try {
        await runtime.gate.waitForChange(
          runtime.gate.version(),
          { mono_deadline_ms: Math.min(deadline, now + 50) },
          signal,
        );
      } catch {
        // 取消/超时只放弃补拍 after 截图，不回滚已经 applied 的动作。
        return null;
      }
    }
  }

  /**
   * 触发一次立即的非配对快速采集，供动作后智能等待使用。
   * 不等待静止、不发布 static；只更新安全实时帧与动态观察。
   */
  requestLiveObservation(runtime: TargetRuntime): void {
    if (runtime.state !== 'active' || this.stopping) return;
    if ((runtime.need & OBSERVATION_MASK) === 0) return;
    runtime.immediateCaptures = (runtime.immediateCaptures ?? 0) + 1;
    runtime.fastCaptures = (runtime.fastCaptures ?? 0) + 1;
    if (runtime.captureTimer) {
      runtime.captureTimer.cancel();
      runtime.captureTimer = undefined;
    }
    if (!runtime.inFlight) void this.runCapture(runtime, runtime.captureGeneration);
  }

  /** 动作进入队列/派发前抢占在途采集并暂停后台配对，避免占用慢速 UI dump 通道。 */
  preemptCaptureForAction(runtime: TargetRuntime): void {
    if (runtime.state !== 'active' || this.stopping) return;
    // 尚无可用快照时不能停采集，否则等待可执行帧的动作会无帧可用而死锁。
    if (runtime.gate.currentExecutableFrame() === null) return;
    runtime.captureDeferredForAction = true;
    if (runtime.captureTimer) {
      runtime.captureTimer.cancel();
      runtime.captureTimer = undefined;
    }
    if (runtime.inFlight) {
      runtime.preemptInFlight = true;
      runtime.inFlight.controller.abort(new Error('capture preempted for action'));
    }
  }

  /** 动作终态后恢复常规帧采集；已有在途采集会在 finally 自然接续。 */
  resumeCaptureAfterAction(runtime: TargetRuntime): void {
    if (!runtime.captureDeferredForAction) return;
    runtime.captureDeferredForAction = false;
    if (runtime.state !== 'active' || this.stopping) return;
    if ((runtime.need & OBSERVATION_MASK) === 0) return;
    if (!runtime.captureTimer && !runtime.inFlight) this.ensureCaptureLoop(runtime, true);
  }

  private syncMetricsLoop(runtime: TargetRuntime): void {
    const wantPerf = (runtime.need & NEED.PERF) !== 0;
    const wantDefault = (runtime.need & OBSERVATION_MASK) !== 0;
    const wanted = wantPerf ? 'perf' : wantDefault ? 'default' : null;
    const currentMode = (runtime as TargetRuntime & { _metricsMode?: string | null })._metricsMode ?? null;
    if (wanted === currentMode) return;
    this.stopMetricsLoop(runtime);
    (runtime as TargetRuntime & { _metricsMode?: string | null })._metricsMode = wanted;
    if (wanted === null || runtime.state !== 'active' || this.stopping) return;
    const interval =
      wanted === 'perf' ? this.config.metrics.perf_interval_ms : this.config.metrics.default_interval_ms;
    const generation = runtime.metricsGeneration;
    const tick = async (): Promise<void> => {
      runtime.metricsTimer = undefined;
      if (runtime.metricsGeneration !== generation || runtime.state !== 'active') return;
      const needPerfNow = (runtime.need & NEED.PERF) !== 0;
      const needDefaultNow = (runtime.need & OBSERVATION_MASK) !== 0;
      if (!needPerfNow && !needDefaultNow) return;
      const req: MetricsRequest = {
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        scope: 'target',
        window_ms: interval,
      };
      const { ctx, dispose } = this.opCtx(
        'system',
        Math.min(3_000, this.timeoutForAdapter(runtime.adapter)),
        undefined,
        {
          target_id: runtime.target.target_id,
          session_id: runtime.sessionId,
          epoch: runtime.epoch,
        },
      );
      try {
        const batch = await runtime.adapter.metrics(req, ctx);
        if (runtime.metricsGeneration !== generation || runtime.state !== 'active') return;
        for (const item of batch.items) {
          runtime.metricsRing.recordMetric({
            mono_ms: this.clock.mono_now_ms(),
            name: item.name,
            value: item.value,
            unit: item.unit,
            source: item.source,
            perf: needPerfNow && !needDefaultNow ? true : false,
          });
        }
      } catch {
        // Metrics sampling failures degrade data availability, never the main loop.
      } finally {
        dispose();
      }
      if (
        runtime.metricsGeneration === generation &&
        runtime.state === 'active' &&
        runtime.metricsTimer === undefined
      ) {
        runtime.metricsTimer = this.clock.setTimeout(() => {
          void tick();
        }, interval);
      }
    };
    runtime.metricsTimer = this.clock.setTimeout(() => {
      void tick();
    }, interval);
  }

  private stopMetricsLoop(runtime: TargetRuntime): void {
    runtime.metricsGeneration += 1;
    if (runtime.metricsTimer) {
      runtime.metricsTimer.cancel();
      runtime.metricsTimer = undefined;
    }
    (runtime as TargetRuntime & { _metricsMode?: string | null })._metricsMode = null;
  }

  activeLeaseCount(target_id: string): number {
    return this.leaseManager.activeCount(target_id);
  }

  private activeCaseCount(target_id: string): number {
    return this.activeCases.get(target_id)?.size ?? 0;
  }

  caseStarted(runtime: TargetRuntime, case_id: string): void {
    runtime.runningCases.add(case_id);
    let set = this.activeCases.get(runtime.target.target_id);
    if (!set) {
      set = new Set();
      this.activeCases.set(runtime.target.target_id, set);
    }
    set.add(case_id);
  }

  caseFinished(runtime: TargetRuntime, case_id: string): void {
    runtime.runningCases.delete(case_id);
    this.activeCases.get(runtime.target.target_id)?.delete(case_id);
    void this.maybeEnterIdle(runtime);
  }

  async maybeEnterIdle(runtime: TargetRuntime): Promise<void> {
    if (runtime.state !== 'active') return;
    if (runtime.attachments.size > 0 || runtime.holders.size > 0) return;
    if (
      this.leaseManager.hasInFlight(runtime.target.target_id) ||
      this.leaseManager.activeCount(runtime.target.target_id) > 0
    )
      return;
    if (this.activeCaseCount(runtime.target.target_id) > 0) return;
    if (runtime.runningCases.size > 0) return;
    this.enterIdle(runtime);
  }

  private enterIdle(runtime: TargetRuntime): void {
    if (runtime.state !== 'active') return;
    runtime.state = 'idle';
    runtime.idleGeneration += 1;
    runtime.idleHealthFailures = 0;
    runtime.idleDeadlineMonoMs = this.clock.mono_now_ms() + this.config.session.idle_timeout_ms;
    this.stopCaptureLoop(runtime);
    this.stopMetricsLoop(runtime);
    runtime.gate.suspendForIdle();
    if (typeof runtime.adapter.suspend === 'function') {
      // 适配器可通过 suspend 释放设备侧独占占用（如 uiautodev presence），
      // 但不关闭会话；失败不影响进入 idle，后续恢复时按需重新建立。
      const { ctx, dispose } = this.opCtx('system', 2_000, undefined, {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
      });
      void runtime.adapter
        .suspend(runtime.adapterSession, ctx)
        .catch(() => undefined)
        .finally(dispose);
    }
    const generation = runtime.idleGeneration;
    runtime.idleTimer = this.clock.setTimeout(() => {
      runtime.idleTimer = undefined;
      if (runtime.state !== 'idle' || runtime.idleGeneration !== generation) return;
      if (runtime.holders.size > 0 || runtime.attachments.size > 0) return;
      void this.closeRuntime(runtime, 'idle_timeout');
    }, this.config.session.idle_timeout_ms);
    if (runtime.healthTimer) runtime.healthTimer.cancel();
    runtime.healthTimer = this.clock.setTimeout(() => {
      runtime.healthTimer = undefined;
      void this.idleHealthTick(runtime, generation);
    }, IDLE_HEALTH_PROBE_INTERVAL_MS);
    this.logger.log('info', 'session.idle', {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      idle_timeout_ms: this.config.session.idle_timeout_ms,
    });
  }

  private async idleHealthTick(runtime: TargetRuntime, generation: number): Promise<void> {
    if (runtime.state !== 'idle' || runtime.idleGeneration !== generation) return;
    if (runtime.idleHealthInFlight) return;
    runtime.idleHealthInFlight = true;
    const { ctx, dispose } = this.opCtx('system', 2_000, undefined, {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
    });
    try {
      const health = await runtime.adapter.health(runtime.adapterSession, ctx);
      if (runtime.state !== 'idle' || runtime.idleGeneration !== generation) return;
      runtime.lastHealth = health;
      if (!health.available || !health.connected) {
        runtime.idleHealthFailures += 1;
      } else {
        runtime.idleHealthFailures = 0;
      }
      if (runtime.idleHealthFailures >= 2) {
        await this.closeRuntime(runtime, 'gone');
        return;
      }
    } catch {
      runtime.idleHealthFailures += 1;
      if (runtime.state === 'idle' && runtime.idleHealthFailures >= 2) {
        await this.closeRuntime(runtime, 'gone');
        return;
      }
    } finally {
      runtime.idleHealthInFlight = false;
      dispose();
    }
    if (runtime.state === 'idle' && runtime.idleGeneration === generation) {
      runtime.healthTimer = this.clock.setTimeout(() => {
        runtime.healthTimer = undefined;
        void this.idleHealthTick(runtime, generation);
      }, IDLE_HEALTH_PROBE_INTERVAL_MS);
    }
  }

  async closeRuntime(
    runtime: TargetRuntime,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
  ): Promise<void> {
    if (runtime.state === 'closed') return;
    runtime.state = 'closed';
    runtime.idleGeneration += 1;
    this.stopCaptureLoop(runtime);
    this.stopMetricsLoop(runtime);
    if (runtime.idleTimer) runtime.idleTimer.cancel();
    if (runtime.healthTimer) runtime.healthTimer.cancel();
    runtime.idleTimer = undefined;
    runtime.healthTimer = undefined;
    runtime.idleDeadlineMonoMs = undefined;
    if (reason === 'dispose') runtime.gate.dispose();
    else runtime.gate.retireEpoch('session_closed');
    const leaseReason =
      reason === 'dispose' ? 'dispose' : reason === 'error' ? 'policy_revoked' : 'session_closed';
    this.leaseManager.revokeForTarget(runtime.target.target_id, leaseReason);
    for (const holder of runtime.holders.values()) holder.timer?.cancel();
    runtime.holders.clear();
    runtime.attachments.clear();
    runtime.need = 0;
    this.inputRegistry.clear(runtime.sessionId);
    for (const hook of this.closeHooks) {
      try {
        hook(runtime.target.target_id, runtime.sessionId, runtime.epoch);
      } catch {
        // Close hooks must not prevent adapter cleanup.
      }
    }
    const { ctx, dispose } = this.opCtx('system', 2_000, undefined, {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
    });
    try {
      await runtime.adapter.closeSession(runtime.adapterSession, reason, ctx);
    } catch (error) {
      this.logger.log('warn', 'session.close_failed', {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        code: isAutomationError(error) ? error.safe.code : 'INTERNAL_ERROR',
      });
    } finally {
      dispose();
    }
    this.logger.log('info', 'session.closed', {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      reason,
    });
  }

  /** Cancel queued writes for a principal without touching its in-flight write. */
  cancelPendingForPrincipal(target_id: string, principal_id: string): number {
    let count = 0;
    for (const hook of this.detachHooks) {
      try {
        count += hook(target_id, principal_id);
      } catch {
        // already counted elsewhere
      }
    }
    return count;
  }

  healthFailureReasons(runtime: TargetRuntime): string[] {
    const reasons: string[] = [];
    const health = runtime.lastHealth;
    if (!health || !health.available || !health.connected) {
      if (health && (!health.available || !health.connected)) reasons.push('ADAPTER_UNAVAILABLE');
    }
    if (runtime.degradedCapabilities.length > 0 || (health?.degraded_capabilities?.length ?? 0) > 0) {
      reasons.push('CAPABILITIES_DEGRADED');
    }
    if (runtime.consecutiveErrors >= 3 || (health?.consecutive_errors ?? 0) >= 3)
      reasons.push('CONSECUTIVE_ERRORS');
    const stats = runtime.gate.stats();
    if (stats.healthReasons.includes('REDACTION_FAILED')) reasons.push('REDACTION_FAILED');
    if (
      runtime.state === 'active' &&
      runtime.lastUnstableSinceMonoMs !== undefined &&
      this.clock.mono_now_ms() - runtime.lastUnstableSinceMonoMs > 5000
    ) {
      reasons.push('FRAME_UNSTABLE');
    }
    if (health?.owned_processes?.some((p) => p.state === 'exited')) reasons.push('OWNED_PROCESS_EXITED');
    return [...new Set(reasons)];
  }

  requireRuntime(target_id: string): TargetRuntime | undefined {
    return this.runtimes.get(target_id);
  }

  requireAttachment(target_id: string, principal_id: string): TargetRuntime {
    const runtime = this.runtimes.get(target_id);
    if (!runtime) {
      throw new AutomationError('SESSION_NOT_FOUND', '调用方尚未 attach 该目标', {
        retryable: true,
        details: { reason: 'not_attached' },
      });
    }
    if (runtime.state === 'closed') {
      throw new AutomationError('SESSION_NOT_FOUND', '会话已关闭，请重新 attach', {
        retryable: true,
        details: { reason: 'session_closed' },
      });
    }
    if (runtime.state === 'idle') {
      throw new AutomationError('SESSION_NOT_FOUND', '会话已进入 Idle，请先重新 attach', {
        retryable: true,
        details: { reason: 'session_idle' },
      });
    }
    const attachment = runtime.attachments.get(principal_id);
    if (!attachment) {
      throw new AutomationError('SESSION_NOT_FOUND', '调用方没有该目标的活动附件', {
        retryable: true,
        details: { reason: 'not_attached' },
      });
    }
    attachment.last_used_mono_ms = this.clock.mono_now_ms();
    runtime.lastActivityMonoMs = this.clock.mono_now_ms();
    return runtime;
  }

  /** Return an active preview-capable runtime, opening/restoring a session if needed. */
  async acquirePreviewRuntime(
    target: TargetDescriptor,
    principal_id: string,
    ctx: OperationContext,
  ): Promise<AcquiredRuntime> {
    const decision = this.policy.checkAttach(target);
    assertPolicyAllowed(decision);
    return this.getOrCreateRuntime(target, ctx);
  }

  async lease(
    principal_id: string,
    req: {
      action: 'acquire' | 'renew' | 'release' | 'inspect';
      target_id: string;
      lease_id?: string;
      mode?: 'exclusive' | 'shared';
      ttl_ms?: number;
      wait_inflight_ms?: number;
      timeout_ms?: number;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const runtime = this.requireAttachment(req.target_id, principal_id);
    if (req.action === 'acquire') {
      const mode = req.mode ?? 'exclusive';
      const grant = await this.leaseManager.acquire({
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        principal_id,
        mode,
        ttl_ms: req.ttl_ms ?? 30_000,
        wait_inflight_ms: req.wait_inflight_ms ?? 5_000,
        timeout_ms: req.timeout_ms ?? 10_000,
        ...(signal ? { signal } : {}),
      });
      const result: Record<string, unknown> = {
        action: 'acquire',
        target_id: grant.target_id,
        session_id: grant.session_id,
        epoch: grant.epoch,
        lease_id: grant.lease_id,
        owner_principal_id: grant.owner_principal_id,
        mode: grant.mode,
        state: grant.state,
        fence: grant.fence,
        ttl_ms: grant.ttl_ms,
        acquired_at: grant.acquired_at,
        expires_at: grant.expires_at,
        remaining_ttl_ms: grant.remaining_ttl_ms,
      };
      if (mode === 'shared') result.warnings = ['shared_writes_enabled'];
      return result;
    }
    if (req.action === 'renew') {
      if (!req.lease_id)
        throw new AutomationError('INVALID_ARGUMENT', 'renew 需要 lease_id', {
          details: { pointer: '/lease_id' },
        });
      return this.leaseManager.renew({
        target_id: req.target_id,
        lease_id: req.lease_id,
        principal_id,
        ...(req.ttl_ms !== undefined ? { ttl_ms: req.ttl_ms } : {}),
      }) as unknown as Record<string, unknown>;
    }
    if (req.action === 'release') {
      if (!req.lease_id)
        throw new AutomationError('INVALID_ARGUMENT', 'release 需要 lease_id', {
          details: { pointer: '/lease_id' },
        });
      return this.leaseManager.release({
        target_id: req.target_id,
        lease_id: req.lease_id,
        principal_id,
      }) as unknown as Record<string, unknown>;
    }
    if (req.action === 'inspect') {
      const inspect: LeaseInspectResult = this.leaseManager.inspect({
        target_id: runtime.target.target_id,
        epoch: runtime.epoch,
        principal_id,
        ...(req.lease_id !== undefined ? { lease_id: req.lease_id } : {}),
      });
      return { action: 'inspect', ...inspect };
    }
    throw new AutomationError('INVALID_ARGUMENT', '未知的租约动作', { details: { pointer: '/action' } });
  }

  /** Wait for a currently valid static frame, ensuring it is still current on return. */
  async waitCurrentStatic(
    runtime: TargetRuntime,
    timeout_ms: number,
    signal: AbortSignal,
    quiet_ms = 0,
  ): Promise<import('./element-resolver.js').StaticFrameRecord> {
    const deadline = this.clock.mono_now_ms() + timeout_ms;
    for (;;) {
      const remaining = Math.max(1, deadline - this.clock.mono_now_ms());
      try {
        const frame = await runtime.gate.waitForStatic({
          quiet_ms,
          timeout_ms: remaining,
          signal,
        });
        if (runtime.gate.currentStatic() === frame) return frame;
      } catch (error) {
        if (
          isAutomationError(error) &&
          error.safe.code === 'STABILITY_TIMEOUT' &&
          this.clock.mono_now_ms() >= deadline
        ) {
          if (runtime.gate.lastStatic()) {
            throw new AutomationError('FRAME_STALE', '静止帧在提交前失效', {
              retryable: true,
              details: { reason: 'invalidated_before_commit' },
            });
          }
        }
        throw error;
      }
      if (this.clock.mono_now_ms() >= deadline) {
        throw new AutomationError('FRAME_STALE', '静止帧在提交前失效', {
          retryable: true,
          details: { reason: 'invalidated_before_commit' },
        });
      }
    }
  }

  /**
   * 等待可用于元素动作的当前可执行快照：有效 static 或元素结构在连续完整
   * 样本间稳定的实时快照（视频/游戏画面运动但控件结构不变）。返回时必须是
   * 当前权威快照，避免绑定旧元素。
   */
  async waitExecutableFrame(
    runtime: TargetRuntime,
    timeout_ms: number,
    signal: AbortSignal,
  ): Promise<import('./element-resolver.js').StaticFrameRecord> {
    const deadline = this.clock.mono_now_ms() + timeout_ms;
    for (;;) {
      const frame = runtime.gate.currentExecutableFrame();
      if (frame !== null) return frame;
      if (signal.aborted) {
        throw new AutomationError('CANCELLED', '操作已取消', { retryable: false });
      }
      const remaining = deadline - this.clock.mono_now_ms();
      if (remaining <= 0) {
        if (runtime.gate.lastStatic()) {
          throw new AutomationError('FRAME_STALE', '静止帧在提交前失效', {
            retryable: true,
            details: { reason: 'invalidated_before_commit' },
          });
        }
        throw new AutomationError('STABILITY_TIMEOUT', '在截止前未出现元素稳定的可执行界面', {
          retryable: true,
          details: { reason: 'no_executable_elements' },
        });
      }
      await runtime.gate.waitForChange(runtime.gate.version(), { mono_deadline_ms: deadline }, signal);
    }
  }

  async stopForDispose(): Promise<void> {
    this.stopping = true;
    const active = [...this.runtimes.values()].filter((runtime) => runtime.state !== 'closed');
    for (const runtime of active) {
      // Fire close in parallel; adapter close is bounded internally by its ctx.
      await this.closeRuntime(runtime, 'dispose');
    }
    this.leaseManager.dispose();
    this.inputRegistry.clearAll();
    this.disposed = true;
  }

  async disposeAdapters(): Promise<void> {
    for (const adapter of this.adapters) {
      try {
        await adapter.dispose?.();
      } catch {
        // best-effort cleanup
      }
    }
  }
}

export { epochKey, pathKey, sleep, linkSignals, PLUGIN_VERSION, sha256 };

export type { MetricsScope, LeaseView, LeaseGrant, LeaseInspectResult, TargetHealth };
