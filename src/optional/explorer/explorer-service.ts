import { AutomationError } from '../../contracts/errors.js';
import { MAX_PREVIEW_ELEMENTS, MAX_PREVIEW_TREE_NODES } from '../../contracts/constants.js';
import type {
  ArtifactUri,
  CapabilityName,
  CaseId,
  Epoch,
  LeaseId,
  LeaseView,
  MetricsScope,
  ScheduleView,
  TargetId,
  TargetKind,
  Transport,
  FrameDiff,
  DevicePerformanceView,
  TaskConfig,
  TaskRunDetail,
} from '../../contracts/types.js';
import type { RuntimeCore, TargetRuntime } from '../../core/runtime-core.js';
import { NEED, dedupeDeviceTargets } from '../../core/runtime-core.js';
import { readEndpointSettings, saveEndpointSettings } from '../../core/endpoint-settings.js';
import { readHumanizeSettings, saveHumanizeSettings } from '../../core/humanize-settings.js';
import {
  normalizeSafetyPolicy,
  persistSafetyPolicy,
  runtimeSafetyFor,
  SAFETY_POLICY_SETTING_KEY,
  type SafetyPolicyView,
} from '../../core/runtime-safety.js';
import type { ObservationService } from '../../core/observation-service.js';
import type { ObservabilityService } from '../../core/observability-service.js';
import type { ActionService, ActRequest } from '../../core/action-service.js';
import type { CaseService } from '../../core/case-service.js';
import type { ArtifactPort } from '../../ports/artifact.js';
import { isAutomationError } from '../../contracts/errors.js';
import type { LivePreviewFrame, PreviewTier } from '../../core/frame-gate.js';
import { WorkbenchService } from './workbench-service.js';
import { RemoteDeviceService } from './remote-device-service.js';
import { BrowserDebugService } from './browser-debug-service.js';
import {
  dedupePreviewElements,
  inferActionableLabels,
  previewElementPriority,
  type DedupePreviewElement,
} from '../../core/element-preview.js';
import type { DshLocalModelCatalog } from '../local-ai/dsh-model-catalog.js';
import {
  TaskService,
  type RunScheduleNowResult,
  type TaskRunListResult,
  type TaskScheduleListResult,
} from './task-service.js';

export interface ExplorerPrincipal {
  readonly id: string;
}

export interface ExplorerConnContext {
  readonly signal: AbortSignal;
  readonly principal: ExplorerPrincipal | string;
  readonly connection_id: string;
}

export interface TargetCard {
  target_id: TargetId;
  kind: TargetKind;
  transport: Transport;
  status: string;
  display_name?: string;
  capabilities: CapabilityName[];
  scope: Record<string, unknown>;
  preview?: { artifact: string; captured_at_ms: number; stale: boolean } | null;
  frame_age_ms?: number | null;
  queue_depth?: number;
  dropped_frames?: number;
  active_leases?: number;
  readonly?: boolean;
  /** 设备型号（来自可信的 ADB/uiautodev 发现元数据，不参与授权）。 */
  model?: string;
  /** 当前预览捕获空间尺寸；尚未预览时为 null。 */
  resolution?: { width: number; height: number } | null;
  battery_pct?: number | null;
  health?: 'healthy' | 'degraded' | 'unavailable';
  runtime_state?: 'active' | 'idle' | 'closed' | 'none';
  frame_tier?: PreviewTier | null;
  /** 同一 serial 被自动合并的其他通道，仅用于说明选路结果。 */
  alternate_transports?: string[];
}

export interface PreviewView {
  target_id: TargetId;
  session_id: string;
  epoch: Epoch;
  seq: number;
  tree_hash?: string;
  valid: boolean;
  stale: boolean;
  stale_reason?: string;
  image: {
    uri: ArtifactUri;
    mime: string;
    width: number;
    height: number;
    bytes: number;
    variant: 'thumb' | 'full';
  };
  elements?: Array<Record<string, unknown>>;
  /** 当前 frame_path 下元素总数与是否因展示上限被截断（UI 用于提示缺失数量）。 */
  elements_total?: number;
  elements_truncated?: boolean;
  tree?: Record<string, unknown>;
  health: Record<string, unknown>;
  captured_at_ms: number;
  /** Age of the captured static frame when this view was materialized. */
  frame_age_ms?: number;
  /** Capture-space pixel size used to project element bounds onto preview images. */
  capture_width?: number;
  capture_height?: number;
  /** 当前连接的预览订阅标识；客户端用它建立并重连 MJPEG 图片流。 */
  subscription_id?: string;
  /**
   * 最新实时预览帧的分层与差异摘要。image.uri 仍指向最近的静止帧安全图，
   * 实时画面通过 /preview/stream 连续推送；live 提供分层、diff 与元素可执行性
   * 摘要（refs_executable 由元素结构稳定性决定），不包含原始像素。
   */
  live?: PreviewLiveInfo;
}

export interface PreviewLiveInfo {
  version: number;
  tier: PreviewTier;
  seq: number;
  capture_seq: number;
  static_seq: number | null;
  tree_hash?: string;
  captured_at_ms: number;
  frame_age_ms: number;
  mime: string;
  width: number;
  height: number;
  byte_length: number;
  sha256: string;
  diff: FrameDiff | null;
  refs_executable: boolean;
}

/**
 * The Host allocates cmd_id per accepted UI action. Clients cannot supply one:
 * command identity is scoped by (target, principal, cmd_id), so accepting a
 * client-chosen value would let one connection collide with another
 * principal's ledger entry. A UI retry is a fresh, serialized interaction
 * request; the client disables duplicate submissions while one is in flight.
 */
export type ExplorerActRequest = Omit<ActRequest, 'cmd_id'> & {
  element?: ExplorerElementHint;
  /** UI 预览处于采集过渡帧时，允许在派发前等待新的可执行静止帧（毫秒，0..10000）。 */
  wait_static_ms?: number;
};

export interface ExplorerElementHint {
  role?: string;
  name?: string;
  text?: string;
  bounds?: { x: number; y: number; w: number; h: number };
}

export type ExplorerActBody = Omit<ActRequest, 'cmd_id' | 'by'> & {
  by?: ActRequest['by'];
  /**
   * Stable element descriptor from a PreviewView. The Host resolves it
   * against the current static frame into a fresh ref inside the same action
   * request, because refs are seq-scoped and a live capture loop publishes a
   * new seq (and therefore new refs) every static poll interval even when the
   * screen content is unchanged. The action still runs through ActionService
   * with full lease/safety/fingerprint checks.
   */
  element?: ExplorerElementHint;
  wait_static_ms?: number;
};

export interface PreviewRefreshItem {
  subscription_id: string;
  /** True when the cached view moved to a new frame/validity transition. */
  changed: boolean;
  version: number;
  ttl_ms: number;
  expires_at_mono_ms: number;
  view: PreviewView;
}

export type PreviewStreamEvent =
  | {
      kind: 'frame';
      frame: LivePreviewFrame;
      subscription_id: string;
      ttl_ms: number;
      expires_at_mono_ms: number;
    }
  | {
      kind: 'heartbeat';
      subscription_id: string;
      ttl_ms: number;
      expires_at_mono_ms: number;
    };

export interface CaseSummary {
  case_id: CaseId;
  case_name_safe: string;
  status: 'running' | 'passed' | 'failed' | 'cancelled';
  finish_reason: string | null;
  started_at: number;
  finished_at: number | null;
  evidence_status: 'in_progress' | 'complete' | 'incomplete';
}

export interface ExplorerEvent {
  type: string;
  target_id?: string;
  subscription_id?: string;
  lease_id?: string;
  case_id?: string;
  at_ms: number;
}

export type LeaseState = 'active' | 'released' | 'expired' | 'revoked';

interface PreviewSubscription {
  subscription_id: string;
  owner_connection_id: string;
  principal_id: string;
  target_id: string;
  runtime: TargetRuntime;
  holder_id: string;
  mode: 'thumb' | 'full';
  ttl_ms: number;
  expires_at_mono_ms: number;
  timer: import('../../ports/core.js').TimerHandle;
  /** Last materialized view; unchanged polls reuse it without re-encoding. */
  view: PreviewView | null;
  frame_key: string | null;
  /** 最近一次返回给客户端的 live 版本/层级签名，用于只在实际变化时 bump version。 */
  live_key: string | null;
  include_tree: boolean;
  include_elements: boolean;
  frame_path?: string[] | undefined;
  version: number;
  /** Monotonic time the current image artifact was last (re)written. */
  image_at_mono: number;
  /** 实时预览投影缓存：同一实时帧/可执行快照重复轮询不再重算元素排序与去重。 */
  live_cache?: { key: string; view: PreviewView } | null;
}

/** How long a successful target discovery may serve list polls without re-probing. */
// Adapter probing can spawn processes/HTTP calls (and logs an unavailable
// adapter every time). A five-second cache keeps a 1 fps UI responsive while
// avoiding repeated probes that no user can observe at that cadence.
// 客户端后台轮询为 5s；发现缓存必须明显长于轮询周期，否则每次轮询都恰好过期，
// 会把完整 ADB/uiautodev/Playwright 探测变成每 5s 一次。手动刷新仍绕过缓存。
// 设备插拔需要尽快反映到列表：缓存仅用于合并同一轮并发的发现请求，客户端
// 按 3s 轮询且 TTL 2s 小于轮询间隔，因此每次轮询都会重新探测（数秒内看到
// 接入/断开变化）；手动刷新始终绕过缓存。
const EXPLORER_DISCOVERY_TTL_MS = 2_000;
/** Poll refreshes use a short wait so an unstable frame never blocks a UI tick. */
const PREVIEW_REFRESH_TIMEOUT_MS = 1_500;
/** Re-materialize a stable preview before the active-artifact TTL can evict it (5 min default). */
const PREVIEW_ARTIFACT_REFRESH_MS = 60_000;

interface ControlConnection {
  connection_id: string;
  principal_id: string;
  target_ids: Set<string>;
}

function principalIdOf(ctx: ExplorerConnContext): string {
  const p = ctx.principal;
  const id = typeof p === 'string' ? p : p?.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new AutomationError('PERMISSION_DENIED', 'Explorer 连接缺少认证身份', {
      retryable: false,
      details: { reason: 'principal_unavailable' },
    });
  }
  return `explorer:${id}`;
}

/**
 * Optional Explorer application service. It shares the same Engine services,
 * ActionExecutor, LeaseManager, SafetyPolicy, Redactor and EvidenceService as
 * DSH tools; no UI/Remote transport assumptions live in this module.
 */
export class ExplorerService {
  private readonly subscriptions = new Map<string, PreviewSubscription>();
  private readonly controls = new Map<string, ControlConnection>();
  private readonly listeners = new Set<{ connection_id: string; fn: (event: ExplorerEvent) => void }>();
  /** Last successful full discovery; list polls within the TTL reuse cached descriptors. */
  private lastDiscoveryMono = Number.NEGATIVE_INFINITY;
  private discoveryInFlight: Promise<unknown> | null = null;
  private disposed = false;
  /** 工作台用户数据（元素记忆、用例库、环境设置）的校验与持久化服务。 */
  readonly workbench: WorkbenchService;
  /** AutoTest 真实任务运行、定时计划与并发配置服务（与工作台共享同一状态库）。 */
  readonly tasks: TaskService;
  private readonly remoteDevices: RemoteDeviceService;
  private readonly browserDebug: BrowserDebugService;

  constructor(
    private readonly core: RuntimeCore,
    private readonly observation: ObservationService,
    private readonly actions: ActionService,
    private readonly cases: CaseService,
    private readonly artifacts: ArtifactPort,
    modelCatalog: DshLocalModelCatalog | null = null,
    // AutoTest 设备性能只读入口复用 Engine 的观测服务；不在这里新建采样器或指标环。
    private readonly observability?: ObservabilityService,
  ) {
    this.workbench = new WorkbenchService(core, modelCatalog);
    this.remoteDevices = new RemoteDeviceService(core);
    this.browserDebug = new BrowserDebugService(core);
    // 任务服务复用同一个 RuntimeCore（clock/ids/stateStore）与 CaseService，不另建引擎或存储。
    this.tasks = new TaskService(core, cases);
  }

  private emit(event: Omit<ExplorerEvent, 'at_ms'>, connection_id?: string): void {
    const full: ExplorerEvent = { ...event, at_ms: this.core.clock.wall_now_ms() };
    for (const listener of [...this.listeners]) {
      if (connection_id && listener.connection_id !== connection_id) continue;
      try {
        listener.fn(full);
      } catch {
        // A slow/broken UI subscriber must never break control operations.
      }
    }
  }

  async listTargets(
    query: {
      platform?: TargetKind;
      transport?: Transport;
      cursor?: string;
      limit?: number;
      /** Bypass the short discovery cache (manual refresh). */
      refresh?: boolean;
    },
    ctx: ExplorerConnContext,
  ): Promise<{ items: TargetCard[]; next_cursor?: string; total: number }> {
    const principal = principalIdOf(ctx);
    const limit = query.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AutomationError('INVALID_ARGUMENT', 'limit 必须为 1..100', {
        details: { pointer: '/limit' },
      });
    }
    let offset = 0;
    if (query.cursor !== undefined) {
      const parsed = Number(query.cursor);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new AutomationError('INVALID_ARGUMENT', 'cursor 非法', { details: { pointer: '/cursor' } });
      }
      offset = parsed;
    }
    // Explorer polls at the thumbnail cadence. Re-running adapter probe and
    // listTargets on every poll would repeatedly spawn ADB/CDP/HTTP work just
    // to render an unchanged list, so one successful discovery serves a short
    // window and concurrent callers share the in-flight probe.
    const nowMono = this.core.clock.mono_now_ms();
    const cacheFresh = query.refresh !== true && nowMono - this.lastDiscoveryMono < EXPLORER_DISCOVERY_TTL_MS;
    if (!cacheFresh) {
      if (!this.discoveryInFlight) {
        this.discoveryInFlight = this.core
          .listTargets(
            {
              ...(query.platform !== undefined ? { platform: query.platform } : {}),
              ...(query.transport !== undefined ? { transport: query.transport } : {}),
              include_preview: false,
              limit: 1_000,
              timeout_ms: 10_000,
            },
            principal,
            ctx.signal,
          )
          .then(() => {
            this.lastDiscoveryMono = this.core.clock.mono_now_ms();
          })
          .finally(() => {
            this.discoveryInFlight = null;
          });
      }
      await this.discoveryInFlight;
    }
    const allDescriptors = [...this.core.targets.values()];
    const activeTargetIds = new Set(
      [...this.core.runtimes.values()]
        .filter((runtime) => runtime.state !== 'closed')
        .map((runtime) => runtime.target.target_id),
    );
    // 同一物理设备的 ADB/uiautodev/uiautomator2/WebView 只展示一个主目标；
    // 只有显式 transport 过滤时保留通道级列表供调试选择。
    const descriptors = dedupeDeviceTargets(
      allDescriptors.filter((target) => {
        if (query.platform !== undefined && target.kind !== query.platform) return false;
        if (query.transport !== undefined && target.transport !== query.transport) return false;
        return true;
      }),
      {
        ...(query.platform !== undefined ? { platform: query.platform } : {}),
        ...(query.transport !== undefined ? { transport: query.transport } : {}),
        activeTargetIds,
      },
    ).sort((a, b) => a.target_id.localeCompare(b.target_id));
    const total = descriptors.length;
    const slice = descriptors.slice(offset, offset + limit);
    const transportsBySerial = new Map<string, Set<string>>();
    for (const candidate of allDescriptors) {
      const serial = candidate.scope.serial;
      if (typeof serial !== 'string' || serial.length === 0) continue;
      const set = transportsBySerial.get(serial) ?? new Set<string>();
      set.add(candidate.transport);
      transportsBySerial.set(serial, set);
    }
    const items: TargetCard[] = slice.map((target) => {
      const runtime = this.core.runtimes.get(target.target_id);
      const stats = runtime?.gate.stats();
      const cached = this.cachedThumbnail(target.target_id) ?? null;
      const live = runtime?.gate.latestLive();
      const currentStatic = runtime?.gate.currentStatic();
      let resolution: { width: number; height: number } | null = null;
      if (live && live.image.width > 0 && live.image.height > 0) {
        resolution = { width: live.image.width, height: live.image.height };
      } else if (currentStatic && currentStatic.imageWidth > 0 && currentStatic.imageHeight > 0) {
        resolution = { width: currentStatic.imageWidth, height: currentStatic.imageHeight };
      } else {
        for (const sub of this.subscriptions.values()) {
          if (sub.target_id !== target.target_id || !sub.view) continue;
          const width = sub.view.capture_width ?? sub.view.image.width;
          const height = sub.view.capture_height ?? sub.view.image.height;
          if (width > 0 && height > 0) {
            resolution = { width, height };
            break;
          }
        }
      }
      // 资源字段来自运行中会话的指标环（真实采样）；未采样时不伪造 0。
      const metrics = runtime?.metricsRing.snapshot(nowMono, 3_600_000).metrics ?? [];
      let batteryPct: number | null = null;
      for (let i = metrics.length - 1; i >= 0; i -= 1) {
        const entry = metrics[i]!;
        if (entry.name === 'battery_pct' && entry.value !== null) {
          batteryPct = entry.value;
          break;
        }
      }
      // 卡片健康与 Engine 的降级口径保持一致：单次瞬态采集失败不立即把
      // 已加载设备标为故障；只有持续性错误/不可用或真正的健康原因才降级。
      const failureReasons = runtime ? this.core.healthFailureReasons(runtime) : [];
      const health: TargetCard['health'] =
        target.status !== 'ready'
          ? 'unavailable'
          : runtime &&
              (runtime.consecutiveErrors >= 3 ||
                failureReasons.some((reason) =>
                  [
                    'ADAPTER_UNAVAILABLE',
                    'CONSECUTIVE_ERRORS',
                    'CAPABILITIES_DEGRADED',
                    'REDACTION_FAILED',
                    'OWNED_PROCESS_EXITED',
                  ].includes(reason),
                ))
            ? 'degraded'
            : 'healthy';
      const serial = target.scope.serial;
      const alternativeTransports =
        typeof serial === 'string'
          ? [...(transportsBySerial.get(serial) ?? new Set<string>())].filter(
              (transport) => transport !== target.transport,
            )
          : [];
      const card: TargetCard = {
        target_id: target.target_id,
        kind: target.kind,
        transport: target.transport,
        status: target.status,
        capabilities: target.capabilities,
        scope: target.scope as unknown as Record<string, unknown>,
        ...(target.display_name !== undefined ? { display_name: target.display_name } : {}),
        preview: cached,
        frame_age_ms:
          runtime && stats?.currentPublishedAtMonoMs != null
            ? Math.max(0, this.core.clock.mono_now_ms() - stats.currentPublishedAtMonoMs)
            : null,
        queue_depth: runtime?.queueDepth ?? 0,
        dropped_frames: stats?.dropped ?? 0,
        active_leases: this.core.leaseManager.activeCount(target.target_id),
        readonly: false,
        ...(typeof target.metadata?.model === 'string' ? { model: target.metadata.model } : {}),
        resolution,
        battery_pct: batteryPct,
        health,
        runtime_state: runtime?.state ?? 'none',
        frame_tier: live?.tier ?? null,
        ...(alternativeTransports.length > 0 ? { alternate_transports: alternativeTransports } : {}),
      };
      return card;
    });
    const next = offset + slice.length < total ? String(offset + slice.length) : undefined;
    return { items, ...(next !== undefined ? { next_cursor: next } : {}), total };
  }

  /** A list thumbnail only reads an already-materialized thumb subscription. */
  private cachedThumbnail(targetId: string): TargetCard['preview'] {
    for (const sub of this.subscriptions.values()) {
      if (sub.target_id !== targetId || sub.mode !== 'thumb' || !sub.view) continue;
      if (sub.view.image.variant !== 'thumb') continue;
      return {
        artifact: sub.view.image.uri,
        captured_at_ms: sub.view.captured_at_ms,
        stale: sub.view.stale,
      };
    }
    return null;
  }

  /**
   * AutoTest 设备电量/性能只读视图：对同一目标并行取 target + app 两次
   * MetricsRing 快照后组合。全流程不注册 holder、不调用 adapter.metrics、
   * 不写状态，因此不会触发新采样；未知目标由 ObservabilityService 抛
   * TARGET_NOT_FOUND。无样本时保持 null/空数组并带 unavailable/insufficient 标记。
   */
  async getDevicePerformance(
    req: { target_id: string; window_ms?: number },
    ctx: ExplorerConnContext,
  ): Promise<DevicePerformanceView> {
    const principal = principalIdOf(ctx);
    if (typeof req.target_id !== 'string' || req.target_id.length < 1 || req.target_id.length > 512) {
      throw new AutomationError('INVALID_ARGUMENT', 'target_id 必须为 1..512 字符的字符串', {
        retryable: false,
        details: { pointer: '/target_id' },
      });
    }
    const windowMs = req.window_ms ?? 60_000;
    if (!Number.isInteger(windowMs) || windowMs < 100 || windowMs > 86_400_000) {
      throw new AutomationError('INVALID_ARGUMENT', 'window_ms 必须为 100..86400000 的整数', {
        retryable: false,
        details: { pointer: '/window_ms' },
      });
    }
    if (!this.observability) {
      // 装配缺失应显式失败，不能返回伪造的 0 或空性能数据。
      throw new AutomationError('ADAPTER_UNAVAILABLE', '性能指标服务不可用', {
        retryable: true,
        details: { reason: 'observability_unavailable' },
      });
    }
    const [target, app] = await Promise.all([
      this.observability.metrics(
        principal,
        { scope: 'target', target_id: req.target_id, window_ms: windowMs },
        ctx.signal,
      ),
      this.observability.metrics(
        principal,
        { scope: 'app', target_id: req.target_id, window_ms: windowMs },
        ctx.signal,
      ),
    ]);
    // 只读同一指标环的有界真实时间序列；与上面的聚合并行无关、没有任何新采样。
    // 序列大小由内核固定上限约束，供每 3 秒页面轮询与导出复用。
    const series = this.observability.performanceSeries(
      { target_id: req.target_id, window_ms: windowMs },
      ctx.signal,
    );
    const adapter = (app.adapter ?? {}) as { items?: unknown; unavailable?: unknown };
    const adapterMetrics: DevicePerformanceView['adapter_metrics'] = [];
    for (const raw of Array.isArray(adapter.items) ? adapter.items : []) {
      // 观测服务返回内部结构化条目；再次校验形状与有限数值，异常条目直接跳过，
      // 不补 0、不编造样本，保证只读视图里只有真实统计值。
      if (typeof raw !== 'object' || raw === null) continue;
      const item = raw as Record<string, unknown>;
      if (
        typeof item.name !== 'string' ||
        typeof item.unit !== 'string' ||
        typeof item.source !== 'string' ||
        typeof item.samples !== 'number' ||
        typeof item.last !== 'number' ||
        typeof item.min !== 'number' ||
        typeof item.max !== 'number' ||
        typeof item.avg !== 'number' ||
        !Number.isFinite(item.last) ||
        !Number.isFinite(item.min) ||
        !Number.isFinite(item.max) ||
        !Number.isFinite(item.avg)
      ) {
        continue;
      }
      adapterMetrics.push({
        name: item.name,
        unit: item.unit,
        source: item.source,
        samples: item.samples,
        last: item.last,
        min: item.min,
        max: item.max,
        avg: item.avg,
      });
    }
    // 最近一次有效 battery_pct 读数；无该指标时保持 null，不伪造 0。
    const battery = adapterMetrics.find((item) => item.name === 'battery_pct');
    const unavailable = new Set<string>();
    for (const name of target.unavailable_metrics ?? []) {
      if (typeof name === 'string') unavailable.add(name);
    }
    // app 的 adapter.unavailable 是完整的“已知但缺失”清单（items 非空时也列出
    // 缺失项），同时并入其顶层 unavailable_metrics 保留原有口径。
    if (Array.isArray(adapter.unavailable)) {
      for (const name of adapter.unavailable) {
        if (typeof name === 'string') unavailable.add(name);
      }
    }
    for (const name of app.unavailable_metrics ?? []) {
      if (typeof name === 'string') unavailable.add(name);
    }
    if (!series.some((entry) => entry.name === 'frame.rate_hz' && entry.points.length > 0)) {
      unavailable.add('frame.rate_hz');
    }
    return {
      target_id: typeof target.target_id === 'string' ? target.target_id : req.target_id,
      generated_at_ms: target.generated_at_ms,
      window_ms: target.window_ms,
      effective_window_ms: target.effective_window_ms,
      window_clamped: target.window_clamped === true,
      battery_pct: battery ? battery.last : null,
      adapter_metrics: adapterMetrics,
      unavailable_metrics: [...unavailable],
      insufficient_data: target.insufficient_data === true || app.insufficient_data === true,
      frame: (target.frame as Record<string, unknown> | undefined) ?? null,
      actions: (target.actions as Record<string, unknown> | undefined) ?? null,
      queue: (target.queue as Record<string, unknown> | undefined) ?? {},
      session: (target.session as Record<string, unknown> | undefined) ?? {},
      series,
      series_aggregated: series.some((entry) => entry.aggregated),
    };
  }

  /**
   * Open a preview subscription without requiring a static frame up front.
   * The holder is installed immediately (so capture starts), but the call only
   * waits `wait_ms` for the first frame. A dynamic screen therefore yields a
   * pending subscription (view=null) instead of blocking a UI tick for the
   * full 10 s observation timeout; refreshPreview later materializes the first
   * stable frame. Non-recoverable failures release the subscription again.
   */
  async openPreview(
    req: {
      target_id: TargetId;
      mode: 'thumb' | 'full';
      include_tree?: boolean;
      frame_path?: string[];
      wait_ms?: number;
    },
    ctx: ExplorerConnContext,
  ): Promise<{
    subscription_id: string;
    ttl_ms: number;
    expires_at_mono_ms: number;
    version: number;
    changed: boolean;
    view: PreviewView | null;
  }> {
    const principal = principalIdOf(ctx);
    if (req.mode !== 'thumb' && req.mode !== 'full') {
      throw new AutomationError('INVALID_ARGUMENT', 'mode 非法', { details: { pointer: '/mode' } });
    }
    const waitMs = req.wait_ms ?? 1_500;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 10_000) {
      throw new AutomationError('INVALID_ARGUMENT', 'wait_ms 越界', {
        details: { pointer: '/wait_ms' },
      });
    }
    const target = await this.core.resolveTarget(req.target_id, principal, ctx.signal, 10_000);
    const ttl = this.core.config.session.preview_ttl_ms;
    const open = this.core.opCtx(principal, 10_000, ctx.signal, { target_id: target.target_id });
    let runtime: TargetRuntime;
    try {
      runtime = (await this.core.acquirePreviewRuntime(target, principal, open.ctx)).runtime;
    } finally {
      open.dispose();
    }
    const holder = this.core.addHolder(runtime, {
      kind: 'preview',
      principal_id: principal,
      need: NEED.PREVIEW | NEED.STATIC,
      ttl_ms: ttl,
    });
    this.core.recomputeNeed(runtime, true);
    const subscription_id = this.core.ids.next('sub');
    const nowMono = this.core.clock.mono_now_ms();
    const timer = this.core.clock.setTimeout(() => this.expireSubscription(subscription_id), ttl);
    // The holder's timer in SubscriptionManager is replaced by our subscription
    // timer so TTL cleanup is observable by Explorer subscribers as well.
    holder.timer?.cancel();
    delete holder.timer;
    const sub: PreviewSubscription = {
      subscription_id,
      owner_connection_id: ctx.connection_id,
      principal_id: principal,
      target_id: target.target_id,
      runtime,
      holder_id: holder.holder_id,
      mode: req.mode,
      ttl_ms: ttl,
      expires_at_mono_ms: nowMono + ttl,
      timer,
      view: null,
      frame_key: null,
      live_cache: null,
      live_key: null,
      include_tree: req.include_tree === true,
      include_elements: true,
      ...(req.frame_path !== undefined ? { frame_path: req.frame_path } : {}),
      version: 0,
      image_at_mono: nowMono,
    };
    this.subscriptions.set(subscription_id, sub);
    if (waitMs > 0) {
      try {
        const view = await this.observation.preview(
          principal,
          {
            target_id: target.target_id,
            mode: req.mode,
            ...(req.include_tree !== undefined ? { include_tree: req.include_tree } : {}),
            ...(req.frame_path !== undefined ? { frame_path: req.frame_path } : {}),
            // The panel lists selectable elements (not just the first screenful
            // of layout containers) and allows more than the 100-item MCP cap.
            max_elements: MAX_PREVIEW_ELEMENTS,
            full_element_list: true,
            timeout_ms: waitMs,
          },
          ctx.signal,
        );
        const materialized = this.materializePreview(view, req.mode);
        const live = this.liveInfo(runtime, this.core.clock.mono_now_ms());
        const preview = this.withLiveAndSubscription(materialized, live, subscription_id);
        sub.view = preview;
        sub.frame_key = `${preview.epoch}:${preview.seq}:${preview.tree_hash ?? ''}`;
        sub.live_key = live ? this.liveStateKey(runtime, live) : null;
        sub.version += 1;
        sub.image_at_mono = this.core.clock.mono_now_ms();
        this.emit(
          { type: 'preview.subscribed', target_id: target.target_id, subscription_id },
          ctx.connection_id,
        );
        return {
          subscription_id,
          ttl_ms: ttl,
          expires_at_mono_ms: sub.expires_at_mono_ms,
          version: sub.version,
          changed: true,
          view: preview,
        };
      } catch (error) {
        const recoverable =
          isAutomationError(error) &&
          (error.safe.code === 'STABILITY_TIMEOUT' || error.safe.code === 'FRAME_STALE');
        if (!recoverable || waitMs >= 10_000) {
          this.releaseSubscription(subscription_id);
          throw error;
        }
        // A dynamic screen is not an error: keep the holder and report a
        // pending subscription; refreshPreview picks up the first static frame.
      }
    }
    return {
      subscription_id,
      ttl_ms: ttl,
      expires_at_mono_ms: sub.expires_at_mono_ms,
      version: 0,
      changed: false,
      view: null,
    };
  }

  /** Backwards-compatible "subscription with a ready view" API. */
  async subscribePreview(
    req: { target_id: TargetId; mode: 'thumb' | 'full'; include_tree?: boolean; frame_path?: string[] },
    ctx: ExplorerConnContext,
  ): Promise<PreviewView & { subscription_id: string; ttl_ms: number }> {
    const opened = await this.openPreview({ ...req, wait_ms: 10_000 }, ctx);
    if (opened.view === null) {
      this.releaseSubscription(opened.subscription_id);
      throw new AutomationError('STABILITY_TIMEOUT', '在截止前未出现有效静止帧', {
        retryable: true,
      });
    }
    return { ...opened.view, subscription_id: opened.subscription_id, ttl_ms: opened.ttl_ms };
  }

  private expireSubscription(subscription_id: string): void {
    const sub = this.subscriptions.get(subscription_id);
    if (!sub) return;
    this.releaseSubscription(subscription_id);
    this.emit(
      { type: 'preview.expired', target_id: sub.target_id, subscription_id },
      sub.owner_connection_id,
    );
  }

  private releaseSubscription(subscription_id: string): void {
    const sub = this.subscriptions.get(subscription_id);
    if (!sub) return;
    this.subscriptions.delete(subscription_id);
    sub.timer.cancel();
    this.core.releaseHolder(sub.runtime, sub.holder_id);
  }

  private materializePreview(view: Record<string, unknown>, mode: 'thumb' | 'full'): PreviewView {
    const image = view.image as {
      uri: string;
      media_type: string;
      width: number;
      height: number;
      bytes: number;
    };
    const preview: PreviewView = {
      target_id: String(view.target_id),
      session_id: String(view.session_id),
      epoch: String(view.epoch),
      seq: Number(view.seq),
      valid: view.valid === true,
      stale: view.stale === true,
      image: {
        uri: image.uri,
        mime: image.media_type,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
        variant: mode,
      },
      health: (view.health as Record<string, unknown>) ?? {},
      captured_at_ms: this.core.clock.wall_now_ms(),
    };
    if (typeof view.tree_hash === 'string') preview.tree_hash = view.tree_hash;
    if (typeof view.stale_reason === 'string') preview.stale_reason = view.stale_reason;
    if (Array.isArray(view.elements)) preview.elements = view.elements as Array<Record<string, unknown>>;
    if (typeof view.elements_total === 'number' && Number.isFinite(view.elements_total)) {
      preview.elements_total = Math.max(0, Math.round(view.elements_total));
    }
    if (view.elements_truncated === true) preview.elements_truncated = true;
    if (view.tree && typeof view.tree === 'object') preview.tree = view.tree as Record<string, unknown>;
    if (typeof view.frame_age_ms === 'number' && Number.isFinite(view.frame_age_ms)) {
      preview.frame_age_ms = Math.max(0, Math.round(view.frame_age_ms));
    }
    if (typeof view.capture_width === 'number' && Number.isFinite(view.capture_width)) {
      preview.capture_width = view.capture_width;
    }
    if (typeof view.capture_height === 'number' && Number.isFinite(view.capture_height)) {
      preview.capture_height = view.capture_height;
    }
    // 防御性门禁：无论观察层未来如何构造 stale 视图，非当前有效静止帧
    // 到 Explorer 边界时必须剥离全部 ref 并标记 read_only。
    return preview.valid === true && preview.stale !== true ? preview : this.withoutExecutableRefs(preview);
  }

  /**
   * 非可执行预览统一只读投影：移除 frame-scoped ref，保留安全标签、角色、
   * 坐标（仅用于只读选择/复制，不绑定元素动作）并显式标记 read_only。
   */
  private withoutExecutableRefs(view: PreviewView): PreviewView {
    const elements = view.elements;
    if (!Array.isArray(elements)) return view;
    if (elements.every((element) => element.ref === undefined && element.read_only === true)) {
      return view;
    }
    return {
      ...view,
      elements: elements.map((element) => {
        const { ref: _ref, ...rest } = element;
        return { ...rest, read_only: true };
      }),
    };
  }

  /**
   * 把 FrameGate 的最新安全预览帧转换为可安全序列化的只读摘要。
   * 图片字节绝不进入 JSON；客户端只通过订阅鉴权的 MJPEG 端点取图。
   */
  private liveInfo(runtime: TargetRuntime, nowMono: number): PreviewLiveInfo | null {
    if (runtime.state !== 'active') return null;
    const live = runtime.gate.latestLive();
    if (!live) return null;
    const age = Math.max(0, nowMono - live.observedAtMonoMs);
    const executable = runtime.gate.currentExecutableFrame();
    const liveTreeHash = live.treeHash ?? live.safeTree.tree_hash;
    const elementStableExecutable = executable !== null && executable.treeHash === liveTreeHash;
    const info: PreviewLiveInfo = {
      version: live.version,
      tier: live.tier,
      seq: live.seq,
      capture_seq: live.captureSeq,
      static_seq: live.staticSeq,
      captured_at_ms: this.core.clock.wall_now_ms() - age,
      frame_age_ms: age,
      mime: live.image.mime,
      width: live.image.width,
      height: live.image.height,
      byte_length: live.image.byteLength,
      sha256: live.image.sha256,
      diff: live.diff,
      // static 帧可执行；视频/游戏等帧 diff 持续变化但界面元素结构稳定的
      // 实时帧同样可签发元素级 ref 与可执行坐标框。静态帧被 invalidate 后
      // latestLive 仍是旧的 static 档，必须同时校验 currentStatic 仍有效。
      refs_executable:
        (runtime.gate.currentStatic() !== null && live.tier === 'static' && live.staticSeq !== null) ||
        elementStableExecutable,
    };
    if (live.treeHash !== undefined) info.tree_hash = live.treeHash;
    return info;
  }

  /** 只把会改变展示语义的字段纳入版本签名，frame_age 变化不触发重渲染。 */
  private liveSignature(live: PreviewLiveInfo): string {
    return `${live.version}:${live.tier}:${live.static_seq ?? ''}:${live.tree_hash ?? ''}:${live.sha256}:${live.refs_executable === true ? '1' : '0'}`;
  }

  /** 实时签名 + 当前可执行快照身份：ref 可执行性/元素稳定性变化也要触发客户端更新。 */
  private liveStateKey(runtime: TargetRuntime, live: PreviewLiveInfo): string {
    const executable = runtime.gate.currentExecutableFrame();
    return `${this.liveSignature(live)}:${executable?.seq ?? -1}:${executable?.treeHash ?? ''}`;
  }

  private withLiveAndSubscription(
    view: PreviewView,
    live: PreviewLiveInfo | null,
    subscription_id: string,
  ): PreviewView {
    const next: PreviewView = { ...view, subscription_id };
    if (live !== null) next.live = live;
    else delete next.live;
    // 实时帧的可执行性由元素稳定性决定（live.refs_executable）；没有 live
    // 信息时退回有效 static 帧语义。非可执行视图统一剥离 ref。
    const executable =
      live !== null ? live.refs_executable === true : next.valid === true && next.stale !== true;
    return executable ? next : this.withoutExecutableRefs(next);
  }

  /**
   * 尚无有效静止帧时的实时预览视图：不伪造静止帧有效性，图片由订阅 MJPEG
   * 流提供；元素结构连续稳定时按稳定元素签发 ref，否则只读展示元素/结构。
   */
  private livePreviewView(sub: PreviewSubscription, live: PreviewLiveInfo): PreviewView {
    const last = sub.runtime.gate.lastStatic();
    const stats = sub.runtime.gate.stats();
    // 实时元素视图从界面元素稳定性出发：连续完整样本树哈希/几何不变时，
    // 使用元素级可执行快照签发 ref 与可执行坐标框（视频/游戏画面可继续运动）；
    // 元素结构尚未稳定或刚变化时只读展示，不签发 ref。
    const currentLive = sub.runtime.gate.latestLive();
    const executable = sub.runtime.gate.currentExecutableFrame();
    const liveTreeHash = live.tree_hash ?? currentLive?.safeTree.tree_hash;
    const executableLive =
      executable !== null && currentLive !== null && executable.treeHash === liveTreeHash;
    const safeTree = executableLive ? executable.safeTree : currentLive?.safeTree;
    const cacheKey = [
      live.version,
      live.seq,
      live.tree_hash ?? '',
      live.refs_executable === true ? '1' : '0',
      sub.mode,
      (sub.frame_path ?? []).join('/'),
      sub.include_tree ? '1' : '0',
      executable?.seq ?? -1,
      executable?.treeHash ?? '',
    ].join('|');
    if (sub.live_cache != null && sub.live_cache.key === cacheKey) {
      const cached = sub.live_cache.view;
      return {
        ...cached,
        captured_at_ms: live.captured_at_ms,
        frame_age_ms: live.frame_age_ms,
        health: { ...cached.health, frame_age_ms: live.frame_age_ms },
        live,
      };
    }
    const view: PreviewView = {
      target_id: sub.target_id,
      session_id: sub.runtime.sessionId,
      epoch: sub.runtime.epoch,
      seq: live.seq,
      valid: false,
      stale: true,
      stale_reason: last?.stale_reason ?? 'awaiting_static',
      image: {
        uri: '',
        mime: live.mime,
        width: live.width,
        height: live.height,
        bytes: live.byte_length,
        variant: sub.mode,
      },
      health: {
        status: 'healthy',
        frame_age_ms: live.frame_age_ms,
        queue_depth: sub.runtime.queueDepth,
        dropped_frames: stats.dropped,
        reasons: stats.healthReasons,
      },
      captured_at_ms: live.captured_at_ms,
      frame_age_ms: live.frame_age_ms,
      capture_width: live.width,
      capture_height: live.height,
      live,
      subscription_id: sub.subscription_id,
    };
    if (live.tree_hash !== undefined) view.tree_hash = live.tree_hash;
    if (safeTree !== undefined) {
      const framePath = sub.frame_path !== undefined && sub.frame_path.length > 0 ? sub.frame_path : ['main'];
      const frameKey = framePath.join('\u0000');
      const indices: number[] = [];
      for (let index = 0; index < safeTree.nodes.length; index += 1) {
        if (safeTree.nodes[index]!.frame_path.join('\u0000') === frameKey) indices.push(index);
      }
      // 可点击容器没有自身标签时，从子节点文字合成展示标签，避免列表中一片空白；
      // 必须在排序前计算，才能让带文案的可点击容器进入最优先展示层级。
      // 直接复用安全树节点（text_masked 由 inferActionableLabels 读取），
      // 避免每次实时预览投影都为全部节点重建一份中间数组。
      const inferredLabels = inferActionableLabels(safeTree.nodes);
      const priorityOf = (index: number): number => {
        const node = safeTree.nodes[index]!;
        const labeled =
          (node.name !== undefined && node.name.length > 0 && node.name !== '—') ||
          (node.text_masked !== undefined &&
            node.text_masked.length > 0 &&
            node.text_masked !== '[REDACTED]') ||
          inferredLabels.has(index);
        // 可执行实时快照带有未取整的当前 bounds；只读/失效视图退回安全树
        // 四舍五入 bounds。两种来源都参与“可见正面积优先”排序。
        const liveGeometry = executableLive ? executable.nodes[index] : undefined;
        const bounds = liveGeometry?.bounds ?? node.bounds_rounded;
        return previewElementPriority({
          visible: liveGeometry?.visible ?? node.visible,
          hasArea: bounds.w > 0 && bounds.h > 0,
          clickable: node.clickable,
          inputable: node.inputable,
          labeled,
          sensitive: node.sensitive,
        });
      };
      // 排序前为每个候选只计算一次展示优先级（与静态预览路径一致），
      // 避免比较器内 O(n log n) 次重复读取节点/标签集合与分配对象。
      const priorities = new Uint8Array(safeTree.nodes.length);
      for (const index of indices) priorities[index] = priorityOf(index);
      const ordered = [...indices].sort(
        (left, right) => priorities[left]! - priorities[right]! || left - right,
      );
      // 同位置大小的嵌套节点/重复控件只保留一个代表（有标签优先，其次更具体/更深），
      // 避免容器与子控件占满展示列表导致真实控件缺失。
      const descriptors: Array<DedupePreviewElement & { index: number }> = ordered.map((index) => {
        const node = safeTree.nodes[index]!;
        const liveNode = executableLive ? executable.nodes[index] : undefined;
        const bounds = liveNode?.bounds ?? node.bounds_rounded;
        const descriptor: DedupePreviewElement & { index: number } = {
          index,
          bounds,
          role: liveNode?.role ?? node.role,
          clickable: liveNode?.clickable ?? node.clickable,
          inputable: liveNode?.inputable ?? node.inputable,
          sensitive: node.sensitive,
        };
        if (node.name !== undefined) descriptor.name = node.name;
        if (node.text_masked !== undefined) descriptor.text = node.text_masked;
        const inferred = inferredLabels.get(index);
        if (node.name === undefined && node.text_masked === undefined && inferred !== undefined) {
          descriptor.name = inferred;
        }
        if (node.depth !== undefined) descriptor.depth = node.depth;
        if (node.xpath !== undefined) descriptor.xpath = node.xpath;
        if (node.css_path !== undefined) descriptor.css_path = node.css_path;
        if (node.resource_id !== undefined) descriptor.resource_id = node.resource_id;
        if (node.accessibility_id !== undefined) descriptor.accessibility_id = node.accessibility_id;
        if (node.test_id !== undefined) descriptor.test_id = node.test_id;
        if (executableLive && liveNode !== undefined) {
          const ref = executable.refByNodeId.get(liveNode.node_id);
          if (ref !== undefined) descriptor.ref = ref;
        }
        return descriptor;
      });
      const deduped = dedupePreviewElements(descriptors);
      view.elements = deduped.slice(0, MAX_PREVIEW_ELEMENTS).map((descriptor) => {
        const index = descriptor.index;
        const node = safeTree.nodes[index]!;
        const liveNode = executableLive ? executable.nodes[index] : undefined;
        const item: Record<string, unknown> = liveNode
          ? {
              role: liveNode.role,
              bounds: { ...liveNode.bounds },
              enabled: liveNode.enabled,
              visible: liveNode.visible,
              inputable: liveNode.inputable,
              clickable: liveNode.clickable,
              sensitive: node.sensitive,
            }
          : {
              role: node.role,
              bounds: { ...node.bounds_rounded },
              enabled: node.enabled,
              visible: node.visible,
              inputable: node.inputable,
              clickable: node.clickable,
              sensitive: node.sensitive,
              read_only: true,
            };
        if (executableLive && liveNode !== undefined) {
          const ref = executable.refByNodeId.get(liveNode.node_id);
          if (ref !== undefined) item.ref = ref;
          else item.read_only = true;
        }
        if (node.name !== undefined) item.name = node.name;
        if (node.text_masked !== undefined) item.text = node.text_masked;
        if (node.name === undefined && node.text_masked === undefined) {
          const inferred = inferredLabels.get(index);
          if (inferred !== undefined) item.name = inferred;
        }
        for (const key of [
          'resource_id',
          'accessibility_id',
          'dom_id',
          'test_id',
          'xpath',
          'css_path',
        ] as const) {
          const value = node[key];
          if (value !== undefined) item[key] = value;
        }
        return item;
      });
      view.elements_total = deduped.length;
      if (deduped.length > view.elements.length) view.elements_truncated = true;
      if (sub.include_tree) {
        const includeIndices = indices.slice(0, MAX_PREVIEW_TREE_NODES);
        view.tree = {
          nodes: includeIndices.map((index) => safeTree.nodes[index]!),
          total_nodes: indices.length,
          truncated: indices.length > includeIndices.length || safeTree.truncated === true,
          tree_hash: live.tree_hash ?? safeTree.tree_hash,
        };
      }
    }
    sub.live_cache = { key: cacheKey, view };
    return view;
  }

  /**
   * Refresh one preview subscription at the caller's cadence. When the gate
   * still publishes the same static frame, the cached view (including its
   * already-encoded thumbnail) is returned with no artifact-store write and
   * no image decode/encode. A new frame, or a validity transition, refreshes
   * through the shared ObservationService path and bumps `version`.
   */
  async refreshPreview(subscription_id: string, ctx: ExplorerConnContext): Promise<PreviewRefreshItem> {
    const sub = this.findOwnedSubscription(subscription_id, ctx);
    const runtime = sub.runtime;
    const nowMono = this.core.clock.mono_now_ms();
    // 当前活跃预览轮询视为订阅保活：临近 TTL 一半时顺手续期，避免长开的面板
    // 只轮询 /preview/refresh 却因 img 流断开而让订阅过期、运行时进入 Idle。
    if (sub.expires_at_mono_ms - nowMono < sub.ttl_ms / 2) {
      const ttl = this.core.config.session.preview_ttl_ms;
      sub.ttl_ms = ttl;
      sub.expires_at_mono_ms = nowMono + ttl;
      sub.timer.cancel();
      sub.timer = this.core.clock.setTimeout(() => this.expireSubscription(subscription_id), ttl);
    }
    // 会话被关闭/进入 Idle 后旧订阅持有的 runtime 已不可用：主动以 STALE_REF
    // 结束该订阅，客户端按既有协议重新订阅并创建/恢复新会话，而不是持续返回
    // “会话当前不可用”卡死预览。
    if (runtime.state !== 'active') {
      throw new AutomationError('STALE_REF', '预览会话不可用，请重新订阅', {
        retryable: true,
        details: { reason: runtime.state === 'idle' ? 'preview_session_idle' : 'preview_session_closed' },
      });
    }
    const current = runtime.state === 'active' ? runtime.gate.currentStatic() : null;
    let currentKey = current ? `${current.epoch}:${current.seq}:${current.treeHash ?? ''}` : null;
    let live = this.liveInfo(runtime, nowMono);
    let changed = false;
    let nextView = sub.view;
    const artifactStillFresh = nowMono - sub.image_at_mono < PREVIEW_ARTIFACT_REFRESH_MS;
    if (
      nextView &&
      currentKey !== null &&
      sub.frame_key === currentKey &&
      nextView.valid &&
      artifactStillFresh &&
      nextView.image.uri.length > 0
    ) {
      // Same published static frame and still valid: reuse the cached artifact.
    } else if (currentKey === null && (live !== null || nextView !== null)) {
      if (live !== null) {
        // 静止帧已失效但高速采样仍有实时安全图：切换到实时视图。实时视图从
        // 最新样本的安全树投影元素；只有元素结构连续稳定时才带 ref，旧缓存
        // 摘要绝不冒充新界面。
        nextView = this.livePreviewView(sub, live);
      } else if (nextView) {
        // 既无静止帧也无实时图（例如会话已 idle/关闭）时，保留上一帧作为
        // 失败诊断，但明确标记 stale，绝不将其当作可执行帧。
        const reason = runtime.gate.lastStatic()?.stale_reason ?? 'visual_changed';
        nextView = {
          ...nextView,
          valid: false,
          stale: true,
          stale_reason: reason,
          ...(nextView.frame_age_ms !== undefined
            ? {
                frame_age_ms: Math.max(
                  0,
                  nowMono -
                    (runtime.gate.lastStatic()?.frame.publishedAtMonoMs ?? nowMono - nextView.frame_age_ms),
                ),
              }
            : {}),
        };
      }
    } else {
      try {
        const observed = await this.observation.preview(
          sub.principal_id,
          {
            target_id: sub.target_id,
            mode: sub.mode,
            ...(sub.include_tree ? { include_tree: true } : {}),
            ...(sub.frame_path !== undefined ? { frame_path: sub.frame_path } : {}),
            max_elements: MAX_PREVIEW_ELEMENTS,
            full_element_list: true,
            timeout_ms: Math.max(100, Math.min(PREVIEW_REFRESH_TIMEOUT_MS, sub.ttl_ms)),
            // Explorer polls every few hundred ms; a pending/unstable target
            // must return its cached stale view immediately instead of making
            // the whole UI tick wait up to PREVIEW_REFRESH_TIMEOUT_MS.
            // A brand-new pending subscription waits briefly for its first
            // frame; once a (possibly stale) view exists, refreshes return
            // immediately so one unstable target cannot stall all previews.
            // 已经有实时安全图时同样不再等待静默帧，避免预览轮询被拖住。
            wait_for_static: sub.view === null && live === null,
          },
          ctx.signal,
        );
        nextView = this.materializePreview(observed, sub.mode);
        sub.image_at_mono = this.core.clock.mono_now_ms();
        const currentAfter = runtime.state === 'active' ? runtime.gate.currentStatic() : null;
        currentKey = currentAfter
          ? `${currentAfter.epoch}:${currentAfter.seq}:${currentAfter.treeHash ?? ''}`
          : null;
        const nextKey = `${nextView.epoch}:${nextView.seq}:${nextView.tree_hash ?? ''}`;
        // The capture loop may publish or invalidate a frame while preview
        // materialization is awaiting disk/encoding work. A view of an
        // already-superseded frame is diagnostic only; never leave it marked
        // valid under the newer frame key or it would be served from cache.
        if (nextView.valid && (currentKey === null || nextKey !== currentKey)) {
          nextView = {
            ...nextView,
            valid: false,
            stale: true,
            stale_reason:
              currentAfter === null
                ? (runtime.gate.lastStatic()?.stale_reason ?? 'visual_changed')
                : 'frame_superseded',
          };
        }
        if (
          sub.view === null ||
          nextView.valid !== sub.view.valid ||
          nextView.stale !== sub.view.stale ||
          nextKey !== sub.frame_key
        ) {
          changed = true;
        }
        sub.frame_key = nextKey;
      } catch (error) {
        // A frame that never stabilized within the short poll budget is not a
        // terminal subscription failure: serve the cached stale view when one
        // exists and let the next tick retry.
        const recoverable =
          isAutomationError(error) &&
          (error.safe.code === 'STABILITY_TIMEOUT' ||
            error.safe.code === 'FRAME_STALE' ||
            error.safe.code === 'STALE_REF');
        live = this.liveInfo(runtime, this.core.clock.mono_now_ms());
        if (!recoverable || (nextView === null && live === null)) throw error;
        if (nextView !== null) {
          if (nextView.valid || nextView.stale !== true) {
            nextView = {
              ...nextView,
              valid: false,
              stale: true,
              stale_reason: runtime.gate.lastStatic()?.stale_reason ?? 'visual_changed',
            };
            changed = true;
          }
        } else if (live !== null) {
          nextView = this.livePreviewView(sub, live);
          changed = true;
        }
      }
    }
    // 等待 observation 期间可能已有新的预览帧进入；用最新值判断是否 bump。
    live = this.liveInfo(runtime, this.core.clock.mono_now_ms());
    const liveSig = live ? this.liveStateKey(runtime, live) : null;
    if (nextView) {
      const previous = sub.view;
      if (previous === null) changed = true;
      else {
        // 只比较展示语义；frame_age/timestamp 变化不重复 bump version。
        if (
          nextView.valid !== previous.valid ||
          nextView.stale !== previous.stale ||
          (nextView.stale_reason ?? '') !== (previous.stale_reason ?? '') ||
          nextView.seq !== previous.seq ||
          (nextView.tree_hash ?? '') !== (previous.tree_hash ?? '')
        ) {
          changed = true;
        }
      }
      if (liveSig !== sub.live_key) changed = true;
      nextView = this.withLiveAndSubscription(nextView, live, subscription_id);
      sub.frame_key = currentKey;
      sub.live_key = liveSig;
    }
    if (nextView && changed) {
      sub.view = nextView;
      sub.version += 1;
      this.emit(
        { type: 'preview.updated', target_id: sub.target_id, subscription_id },
        sub.owner_connection_id,
      );
    } else if (nextView && sub.view !== nextView) {
      // Same frame but a freshly re-materialized artifact: keep the cache
      // current without bumping the change version or emitting an update.
      sub.view = nextView;
    }
    if (!nextView) {
      throw new AutomationError('STALE_REF', '预览尚无可用帧', {
        retryable: true,
        details: { reason: 'preview_unavailable' },
      });
    }
    return {
      subscription_id,
      changed,
      version: sub.version,
      ttl_ms: sub.ttl_ms,
      expires_at_mono_ms: sub.expires_at_mono_ms,
      view: nextView,
    };
  }

  /**
   * Refresh a batch of subscriptions in one call. Ownership and TTL are
   * validated per item so one expired subscription never hides the others.
   */
  async refreshPreviews(
    subscription_ids: string[],
    ctx: ExplorerConnContext,
    options: { compact?: boolean } = {},
  ): Promise<{
    items: PreviewRefreshItem[];
    errors: Array<{ subscription_id: string; error: Record<string, unknown> }>;
  }> {
    if (!Array.isArray(subscription_ids) || subscription_ids.length > 64) {
      throw new AutomationError('INVALID_ARGUMENT', 'subscription_ids 必须为不超过 64 项的数组', {
        details: { pointer: '/subscription_ids' },
      });
    }
    const items: PreviewRefreshItem[] = [];
    const errors: Array<{ subscription_id: string; error: Record<string, unknown> }> = [];
    for (const id of subscription_ids) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new AutomationError('INVALID_ARGUMENT', 'subscription_id 非法', {
          details: { pointer: '/subscription_ids' },
        });
      }
    }
    // Refresh independent targets concurrently: a pending/dynamic target can
    // spend its short wait budget without delaying every other thumbnail in
    // the same UI tick. Results keep the caller's subscription order.
    const settled = await Promise.all(
      subscription_ids.map(async (id) => {
        try {
          return { ok: true as const, item: await this.refreshPreview(id, ctx) };
        } catch (error) {
          const safe = isAutomationError(error)
            ? error.safe
            : { code: 'INTERNAL_ERROR' as const, message: '预览刷新失败', retryable: true };
          return {
            ok: false as const,
            subscription_id: id,
            error: safe as unknown as Record<string, unknown>,
          };
        }
      }),
    );
    for (const entry of settled) {
      if (!entry.ok) {
        errors.push({ subscription_id: entry.subscription_id, error: entry.error });
        continue;
      }
      if (options.compact === true && entry.item.changed === false) {
        // Unchanged polls keep the cached client view; omit the large
        // elements/tree arrays so a 10 fps poll stays a tiny response. The
        // client skips re-rendering for version-matched, unchanged items.
        const view: PreviewView = { ...entry.item.view };
        delete view.elements;
        delete view.tree;
        items.push({ ...entry.item, view });
      } else {
        items.push(entry.item);
      }
    }
    return { items, errors };
  }

  /**
   * 订阅存活期间持续产出最新安全帧/心跳的只读流。帧按 version 合并：
   * 慢消费者只会看到最新一帧，不会堆积无界队列；心跳同时续期订阅读写
   * 所需的 TTL，客户端断开时由 ctx.signal 收敛并停止读取。
   */
  validatePreviewStream(
    subscription_id: string,
    ctx: ExplorerConnContext,
  ): { ttl_ms: number; expires_at_mono_ms: number } {
    const sub = this.findOwnedSubscription(subscription_id, ctx);
    return { ttl_ms: sub.ttl_ms, expires_at_mono_ms: sub.expires_at_mono_ms };
  }

  async *streamPreview(
    subscription_id: string,
    ctx: ExplorerConnContext,
    signal: AbortSignal = ctx.signal,
  ): AsyncGenerator<PreviewStreamEvent> {
    let seen = -1;
    const nowStart = this.core.clock.mono_now_ms();
    let lastActivityMono = nowStart;
    let lastRenewMono = nowStart;
    let lastFrameSentMono = Number.NEGATIVE_INFINITY;
    const heartbeatMs = 5_000;
    // 订阅存活时即使画面没有新变化也按 2 fps 重推最新安全帧；浏览器
    // multipart 图片解码依赖后续 part 边界才会完成绘制，同时这也让长时间
    // 静止的界面持续作为“有订阅就刷新”的图片流存在。
    const idleFrameRefreshMs = 500;
    while (!signal.aborted) {
      const sub = this.findOwnedSubscription(subscription_id, ctx);
      const runtime = sub.runtime;
      const live = runtime.state === 'active' ? runtime.gate.latestLive() : null;
      const now = this.core.clock.mono_now_ms();
      if (live && (live.version !== seen || now - lastFrameSentMono >= idleFrameRefreshMs)) {
        seen = live.version;
        lastFrameSentMono = now;
        const renewEvery = Math.min(10_000, Math.max(1_000, Math.floor(sub.ttl_ms / 3)));
        let ttl = sub.ttl_ms;
        let expires = sub.expires_at_mono_ms;
        if (now - lastRenewMono >= renewEvery) {
          const renewed = await this.renewPreview(subscription_id, ctx);
          lastRenewMono = now;
          ttl = renewed.ttl_ms;
          expires = renewed.expires_at_mono_ms;
        }
        lastActivityMono = now;
        yield {
          kind: 'frame',
          frame: live,
          subscription_id,
          ttl_ms: ttl,
          expires_at_mono_ms: expires,
        };
        continue;
      }
      if (runtime.state !== 'active') {
        // 运行时已经关闭/Idle：流不再可能拿到新帧，关闭连接让客户端按
        // 现有预览刷新协议重新订阅，避免空摘要长连接或无限心跳。
        return;
      }
      const renewEvery = Math.min(10_000, Math.max(1_000, Math.floor(sub.ttl_ms / 3)));
      if (now - lastRenewMono >= renewEvery) {
        const renewed = await this.renewPreview(subscription_id, ctx);
        lastRenewMono = now;
        lastActivityMono = now;
        yield {
          kind: 'heartbeat',
          subscription_id,
          ttl_ms: renewed.ttl_ms,
          expires_at_mono_ms: renewed.expires_at_mono_ms,
        };
        continue;
      }
      if (now - lastActivityMono >= heartbeatMs) {
        lastActivityMono = now;
        yield {
          kind: 'heartbeat',
          subscription_id,
          ttl_ms: sub.ttl_ms,
          expires_at_mono_ms: sub.expires_at_mono_ms,
        };
        continue;
      }
      const nextIdleFrame = Number.isFinite(lastFrameSentMono)
        ? lastFrameSentMono + idleFrameRefreshMs
        : now + heartbeatMs;
      const waitUntil = Math.max(
        now + 1,
        Math.min(now + heartbeatMs, lastRenewMono + renewEvery, nextIdleFrame),
      );
      try {
        await runtime.gate.waitForChange(runtime.gate.version(), { mono_deadline_ms: waitUntil }, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    }
  }

  /**
   * Read the safe image of a currently live preview owned by this connection.
   * Only URIs present in the connection's own subscription views are readable,
   * so the binary endpoint cannot be used as a general artifact oracle.
   */
  async readPreviewImage(
    uri: string,
    ctx: ExplorerConnContext,
  ): Promise<{ bytes: Uint8Array; media_type: string }> {
    const principal = principalIdOf(ctx);
    let owned = false;
    for (const sub of this.subscriptions.values()) {
      if (
        sub.owner_connection_id === ctx.connection_id &&
        sub.principal_id === principal &&
        sub.view?.image.uri === uri
      ) {
        owned = true;
        break;
      }
    }
    if (!owned) {
      throw new AutomationError('ARTIFACT_NOT_FOUND', '预览图像不存在、已过期或不属于当前连接', {
        retryable: false,
        details: { reason: 'preview_image_not_owned' },
      });
    }
    const read = await this.artifacts.read(uri as ArtifactUri, {
      max_bytes: 32 * 1024 * 1024,
    });
    return { bytes: read.bytes, media_type: read.meta.media_type };
  }

  private findOwnedSubscription(subscription_id: string, ctx: ExplorerConnContext): PreviewSubscription {
    const principal = principalIdOf(ctx);
    const sub = this.subscriptions.get(subscription_id);
    if (!sub || sub.owner_connection_id !== ctx.connection_id || sub.principal_id !== principal) {
      throw new AutomationError('STALE_REF', '预览订阅不存在、已过期或不属于当前连接', {
        retryable: true,
        details: { reason: 'subscription_not_found' },
      });
    }
    return sub;
  }

  async renewPreview(
    subscription_id: string,
    ctx: ExplorerConnContext,
  ): Promise<{ ttl_ms: number; expires_at_mono_ms: number }> {
    const sub = this.findOwnedSubscription(subscription_id, ctx);
    const ttl = this.core.config.session.preview_ttl_ms;
    const now = this.core.clock.mono_now_ms();
    sub.ttl_ms = ttl;
    sub.expires_at_mono_ms = now + ttl;
    sub.timer.cancel();
    sub.timer = this.core.clock.setTimeout(() => this.expireSubscription(subscription_id), ttl);
    return { ttl_ms: ttl, expires_at_mono_ms: sub.expires_at_mono_ms };
  }

  async unsubscribePreview(subscription_id: string, ctx: ExplorerConnContext): Promise<void> {
    const sub = this.subscriptions.get(subscription_id);
    if (!sub) return;
    this.findOwnedSubscription(subscription_id, ctx);
    this.releaseSubscription(subscription_id);
    this.emit({ type: 'preview.unsubscribed', target_id: sub.target_id, subscription_id }, ctx.connection_id);
  }

  async inspectLeases(
    target_id: TargetId,
    ctx: ExplorerConnContext,
  ): Promise<{ epoch: string; leases: LeaseView[]; fence_high_water: number }> {
    const principal = principalIdOf(ctx);
    const runtime = this.core.runtimes.get(target_id);
    if (!runtime || runtime.state === 'closed') {
      return { epoch: '', leases: [], fence_high_water: 0 };
    }
    const result = this.core.leaseManager.inspect({
      target_id,
      epoch: runtime.epoch,
      principal_id: principal,
    });
    return {
      epoch: runtime.epoch,
      leases: result.leases as unknown as LeaseView[],
      fence_high_water: result.fence_high_water,
    };
  }

  private async ensureControlAttachment(
    principal: string,
    target_id: string,
    ctx: ExplorerConnContext,
  ): Promise<string> {
    let runtime = this.core.runtimes.get(target_id);
    if (!runtime || runtime.state !== 'active' || !runtime.attachments.has(principal)) {
      await this.core.attach(principal, { target_id, timeout_ms: 10_000 }, ctx.signal);
      runtime = this.core.runtimes.get(target_id);
    }
    if (!runtime) {
      throw new AutomationError('SESSION_NOT_FOUND', '无法建立控制附件', {
        details: { reason: 'not_attached' },
      });
    }
    let control = this.controls.get(ctx.connection_id);
    if (!control) {
      control = { connection_id: ctx.connection_id, principal_id: principal, target_ids: new Set() };
      this.controls.set(ctx.connection_id, control);
    }
    control.target_ids.add(target_id);
    return principal;
  }

  async acquireLease(
    req: { target_id: TargetId; mode: 'exclusive' | 'shared'; ttl_ms?: number },
    ctx: ExplorerConnContext,
  ): Promise<LeaseView> {
    const principal = await this.ensureControlAttachment(principalIdOf(ctx), req.target_id, ctx);
    const result = await this.core.lease(
      principal,
      {
        action: 'acquire',
        target_id: req.target_id,
        mode: req.mode,
        ...(req.ttl_ms !== undefined ? { ttl_ms: req.ttl_ms } : {}),
      },
      ctx.signal,
    );
    this.emit(
      { type: 'lease.acquired', target_id: req.target_id, lease_id: String(result.lease_id) },
      ctx.connection_id,
    );
    return result as unknown as LeaseView;
  }

  async renewLease(lease_id: LeaseId, ttl_ms: number, ctx: ExplorerConnContext): Promise<LeaseView> {
    const principal = principalIdOf(ctx);
    const lease = this.core.leaseManager.getLease(lease_id);
    if (!lease) {
      throw new AutomationError('LEASE_EXPIRED', '租约不存在或已过期', {
        details: { reason: 'unknown_or_expired' },
      });
    }
    return (await this.core.lease(
      principal,
      { action: 'renew', target_id: lease.target_id, lease_id, ttl_ms, timeout_ms: 2000 },
      ctx.signal,
    )) as unknown as LeaseView;
  }

  async releaseLease(
    lease_id: LeaseId,
    ctx: ExplorerConnContext,
  ): Promise<{ released: boolean; state: LeaseState }> {
    const principal = principalIdOf(ctx);
    const lease = this.core.leaseManager.getLease(lease_id);
    if (!lease) {
      throw new AutomationError('LEASE_EXPIRED', '租约不存在或已过期', {
        details: { reason: 'unknown_or_expired' },
      });
    }
    const result = await this.core.lease(
      principal,
      { action: 'release', target_id: lease.target_id, lease_id, timeout_ms: 2000 },
      ctx.signal,
    );
    this.emit({ type: 'lease.released', target_id: lease.target_id, lease_id }, ctx.connection_id);
    return { released: result.released === true, state: result.state as LeaseState };
  }

  async releaseControl(target_id: TargetId, ctx: ExplorerConnContext): Promise<{ detached: boolean }> {
    const principal = principalIdOf(ctx);
    const runtime = this.core.runtimes.get(target_id);
    if (!runtime) return { detached: false };
    if (this.core.leaseManager.activeCountForPrincipal(target_id, principal) > 0) {
      throw new AutomationError('LEASE_CONFLICT', '仍有活动租约，不能释放控制附件', {
        retryable: true,
        details: { reason: 'active_leases_remain' },
      });
    }
    if (runtime.inFlightWrites > 0) {
      throw new AutomationError('LEASE_CONFLICT', '仍有在途写，不能释放控制附件', {
        retryable: true,
        details: { reason: 'in_flight_write_remains' },
      });
    }
    const result = await this.core.detach(principal, { target_id, timeout_ms: 5000 }, ctx.signal);
    this.controls.get(ctx.connection_id)?.target_ids.delete(target_id);
    return { detached: result.detached === true };
  }

  async act(req: ExplorerActRequest, ctx: ExplorerConnContext): Promise<Record<string, unknown>> {
    const principal = principalIdOf(ctx);
    // Never trust a wire-supplied cmd_id: strip it even when a caller sends
    // extra JSON fields, then allocate a fresh id under the Host's IdPort so
    // the command ledger entry is scoped unambiguously to this UI action.
    const {
      cmd_id: _ignored,
      element,
      wait_static_ms: waitRaw,
      ...rest
    } = req as ExplorerActBody & { cmd_id?: unknown };
    let waitStaticMs = 0;
    if (waitRaw !== undefined) {
      if (typeof waitRaw !== 'number' || !Number.isInteger(waitRaw) || waitRaw < 0 || waitRaw > 10_000) {
        throw new AutomationError('INVALID_ARGUMENT', 'wait_static_ms 必须为 0..10000 的整数', {
          retryable: false,
          details: { pointer: '/wait_static_ms' },
        });
      }
      waitStaticMs = waitRaw;
    }
    // AutoTest 手动控制：物理按键/导航键、滑动和预览坐标点击只要求当前连接
    // 持有有效租约。实时几何与前景校验仍由适配器完成，但不能因为预览正在变化、
    // 已失效或暂时无法发布静止帧而把这些基础操作整体禁用。元素定位动作（带
    // element 的输入/点击、元素输入/替换）按当前可执行元素快照解析（static 或
    // 元素结构稳定的实时快照），避免旧引用命中错误控件。
    const frameIndependent =
      rest.action === 'key' ||
      rest.action === 'home' ||
      rest.action === 'back' ||
      rest.action === 'swipe' ||
      (rest.action === 'click' && element === undefined && rest.by?.type === 'point');
    if (frameIndependent) {
      const cmd_id = this.core.ids.next('req');
      return await this.actions.act(
        principal,
        {
          ...(rest as Omit<ActRequest, 'cmd_id'>),
          // 手动控制是即时设备输入，不能开启以“新静止帧”为完成条件的等待。
          wait: { ...(rest.wait ?? {}), stable: false },
          frame_independent: true,
          cmd_id,
        },
        ctx.signal,
      );
    }
    const maxAttempts = waitStaticMs > 0 ? 3 : 1;
    const waitForStatic = async (): Promise<void> => {
      if (waitStaticMs <= 0) return;
      try {
        const runtime = this.core.requireAttachment(rest.target_id, principal);
        await this.core.waitExecutableFrame(runtime, waitStaticMs, ctx.signal);
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        // 超时不在这里伪造成功；交给后面的解析/ActionService 返回标准安全错误。
      }
    };
    let lastError: unknown;
    // 预览在真实采集循环下会让静止帧序号前进；UI 的元素描述符不是旧 ref，
    // ActionService 在落账/派发前的 frame_invalidated_before_dispatch 保证设备动作尚未派发。
    // 仅当调用方显式给出 wait_static_ms，才等待新静止帧并对该安全拒绝重试；
    // 未授权的即时 ref 调用方（旧 API/测试）保持原有快速 fail-closed 语义。
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await waitForStatic();
      let by = rest.by;
      if (element !== undefined) {
        by = {
          type: 'ref',
          value: this.resolveFreshElementRef(principal, rest.target_id, element),
        };
      }
      const cmd_id = this.core.ids.next('req');
      try {
        return await this.actions.act(
          principal,
          { ...(rest as Omit<ActRequest, 'cmd_id'>), ...(by !== undefined ? { by } : {}), cmd_id },
          ctx.signal,
        );
      } catch (error) {
        lastError = error;
        const retryableRace =
          isAutomationError(error) &&
          error.safe.details?.reason === 'frame_invalidated_before_dispatch' &&
          (error.safe.code === 'STALE_REF' || error.safe.code === 'FRAME_STALE') &&
          waitStaticMs > 0 &&
          !ctx.signal.aborted;
        if (!retryableRace || attempt >= maxAttempts) throw error;
        // 旧帧刚在落账期间失效，下一次循环会先在 waitForStatic 中等待
        // 运行时重新发布可执行静止帧，再按描述符重新解析。
      }
    }
    throw lastError;
  }

  /**
   * Re-resolve a preview element descriptor against the current static frame.
   * Bounds plus any supplied role/name/text must match exactly one node; an
   * ambiguous or changed screen fails closed with STALE_REF so the client
   * waits for a fresh preview instead of typing into a different element.
   */
  private resolveFreshElementRef(principal_id: string, target_id: string, hint: ExplorerElementHint): string {
    const runtime = this.core.requireAttachment(target_id, principal_id);
    const frame = runtime.gate.currentExecutableFrame();
    if (!frame) {
      throw new AutomationError('STALE_REF', '当前没有稳定的可执行界面元素，无法解析元素', {
        retryable: true,
        details: { reason: 'no_valid_frame' },
      });
    }
    const matches: number[] = [];
    for (let index = 0; index < frame.nodes.length; index += 1) {
      const node = frame.nodes[index]!;
      const safe = frame.safeTree.nodes[index]!;
      if (hint.bounds !== undefined) {
        const b = hint.bounds;
        if (
          node.bounds.x !== b.x ||
          node.bounds.y !== b.y ||
          node.bounds.w !== b.w ||
          node.bounds.h !== b.h
        ) {
          continue;
        }
      }
      if (hint.role !== undefined && node.role !== hint.role) continue;
      if (hint.name !== undefined && hint.name.length > 0 && safe.name !== hint.name) continue;
      if (hint.text !== undefined && hint.text.length > 0 && safe.text_masked !== hint.text) continue;
      matches.push(index);
    }
    if (matches.length !== 1) {
      throw new AutomationError('STALE_REF', '预览元素已变化或无法唯一匹配，请等待新帧后重试', {
        retryable: true,
        details: {
          reason: matches.length === 0 ? 'element_changed' : 'element_ambiguous',
          candidates: matches.length,
        },
      });
    }
    const node = frame.nodes[matches[0]!]!;
    const ref = frame.refByNodeId.get(node.node_id);
    if (ref === undefined) {
      throw new AutomationError('STALE_REF', '当前帧缺少元素引用', {
        retryable: true,
        details: { reason: 'ref_unavailable' },
      });
    }
    return ref;
  }

  async getEvidence(
    req: { case_id: CaseId; artifact_path?: string },
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    const principal = principalIdOf(ctx);
    const evidence = await this.cases.getEvidence(principal, { case_id: req.case_id }, ctx.signal);
    if (req.artifact_path === undefined) return { ...evidence };
    // Only paths actually listed in the verified manifest are readable; the
    // ArtifactStore revalidates the manifest binding and hash.
    const listed = evidence.artifacts.items.find((item) => item.path === req.artifact_path);
    if (!listed) {
      // A path may exist beyond the first list page; verify via manifest readCase.
      const read = await this.artifacts.readCase(req.case_id);
      const record = read.manifest.files.find((file) => file.path === req.artifact_path);
      if (!record) {
        throw new AutomationError('ARTIFACT_NOT_FOUND', '证据附件不存在', {
          retryable: false,
          details: { reason: 'not_listed_in_manifest' },
        });
      }
      const data = await this.artifacts.read(record.uri);
      return {
        ...evidence,
        artifact: {
          path: record.path,
          media_type: record.mime,
          bytes: record.bytes,
          sha256: record.sha256,
          data_base64: Buffer.from(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength).toString(
            'base64',
          ),
        },
      };
    }
    const data = await this.artifacts.read(listed.uri);
    return {
      ...evidence,
      artifact: {
        path: listed.path,
        media_type: listed.media_type,
        bytes: listed.bytes,
        sha256: listed.sha256,
        data_base64: Buffer.from(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength).toString(
          'base64',
        ),
      },
    };
  }

  /** 单个证据附件读取：沿用同一 owner 连接鉴权与 manifest 校验，不重复返回完整报告元数据。 */
  async getEvidenceArtifact(
    req: { case_id: CaseId; path: string },
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<CaseService['getEvidenceArtifact']>>> {
    const principal = principalIdOf(ctx);
    return this.cases.getEvidenceArtifact(principal, req, ctx.signal);
  }

  async listCases(
    query: { limit?: number; cursor?: string },
    _ctx: ExplorerConnContext,
  ): Promise<{ items: CaseSummary[]; next_cursor?: string }> {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AutomationError('INVALID_ARGUMENT', 'limit 必须为 1..200', {
        details: { pointer: '/limit' },
      });
    }
    if (!this.core.stateStore.listCases) return { items: [] };
    const res = await this.core.stateStore.listCases({
      limit,
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    return {
      items: res.items.map((item) => ({
        case_id: item.case_id,
        case_name_safe: item.case_name_safe,
        status: item.status,
        finish_reason: item.finish_reason,
        started_at: item.started_at,
        finished_at: item.finished_at,
        evidence_status: item.evidence_status,
      })),
      ...(res.next_cursor !== undefined ? { next_cursor: res.next_cursor } : {}),
    };
  }

  // AutoTest 工作台数据入口：所有方法先验证 Explorer 连接身份（HTTP 层已完成
  // 连接校验，这里再次通过 principalIdOf 统一拒绝缺少身份的调用方），再交给
  // WorkbenchService 做参数校验、风险检查与事务持久化。
  async listMemory(
    req: Parameters<WorkbenchService['listMemory']>[0],
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['listMemory']>>> {
    principalIdOf(ctx);
    return this.workbench.listMemory(req);
  }

  async saveMemory(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['saveMemory']>>> {
    principalIdOf(ctx);
    return this.workbench.saveMemory(req);
  }

  async deleteMemory(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.workbench.deleteMemory(req);
  }

  async listCaseDefinitions(
    req: { limit?: number; query?: string },
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['listCaseDefinitions']>>> {
    principalIdOf(ctx);
    return this.workbench.listCaseDefinitions(req);
  }

  async getCaseDefinition(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['getCaseDefinition']>>> {
    principalIdOf(ctx);
    return this.workbench.getCaseDefinition(req);
  }

  async saveCaseDefinition(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['saveCaseDefinition']>>> {
    principalIdOf(ctx);
    return this.workbench.saveCaseDefinition(req);
  }

  async deleteCaseDefinition(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.workbench.deleteCaseDefinition(req);
  }

  /** 受控设备终端：调用方必须持有本连接在该目标上的活动租约。 */
  async executeTerminal(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<RemoteDeviceService['runTerminal']>>> {
    const principal = principalIdOf(ctx);
    return this.remoteDevices.runTerminal(principal, req, ctx.signal);
  }

  /** 通过本机 adb server 连接远程 TCP 设备；成功后立即失效目标发现缓存。 */
  async connectRemoteDevice(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<RemoteDeviceService['connectRemote']>>> {
    principalIdOf(ctx);
    const result = await this.remoteDevices.connectRemote(req, ctx.signal);
    if (result.connected) {
      // 下一次 /targets 必须重新发现新接入设备，不能复用连接前缓存。
      this.lastDiscoveryMono = Number.NEGATIVE_INFINITY;
    }
    return result;
  }

  /** Web 远程调试浏览器：仅认证连接，不需要写租约；只用于人工调试与投屏。 */
  async listBrowserDebugDevices(ctx: ExplorerConnContext): Promise<unknown> {
    principalIdOf(ctx);
    return { devices: await this.browserDebug.listDevices() };
  }
  async openBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    return this.browserDebug.open(principalIdOf(ctx), req);
  }
  async getBrowserDebugStatus(ctx: ExplorerConnContext): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.status();
  }
  async screenshotBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.screenshot(req);
  }
  async inspectBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.inspect(req);
  }
  async actBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.act(req);
  }
  async navigateBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.navigate(req);
  }
  async closeBrowserDebug(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    return this.browserDebug.close(req);
  }

  async getLocalModelSettings(
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['getLocalModelSettings']>>> {
    principalIdOf(ctx);
    return this.workbench.getLocalModelSettings();
  }

  async saveLocalModelSettings(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Awaited<ReturnType<WorkbenchService['saveLocalModelSettings']>>> {
    principalIdOf(ctx);
    return this.workbench.saveLocalModelSettings(req, ctx.connection_id);
  }

  // 环境配置中的终端安全策略：白/黑名单与系统键开关持久化在 workbench_settings，
  // 保存/重置后立即更新共享 RuntimeSafety（SafetyPolicy 与各适配器同步读取）。
  async getSafetyPolicy(ctx: ExplorerConnContext): Promise<SafetyPolicyView> {
    principalIdOf(ctx);
    return runtimeSafetyFor(this.core.config).snapshot();
  }

  async saveSafetyPolicy(req: Record<string, unknown>, ctx: ExplorerConnContext): Promise<SafetyPolicyView> {
    const principal = principalIdOf(ctx);
    const normalized = normalizeSafetyPolicy(req);
    const now = this.core.clock.wall_now_ms();
    const view = await persistSafetyPolicy({
      stateStore: this.core.stateStore,
      config: this.core.config,
      policy: normalized,
      now_ms: now,
      principal,
    });
    this.core.logger.log('info', 'workbench.safety_policy_saved', {
      allow_system_keys: view.allow_system_keys,
      android_whitelist: view.terminals.android.whitelist.length,
      android_blacklist: view.terminals.android.blacklist.length,
      web_whitelist: view.terminals.web.whitelist.length,
      web_blacklist: view.terminals.web.blacklist.length,
      ios_whitelist: view.terminals.ios.whitelist.length,
      ios_blacklist: view.terminals.ios.blacklist.length,
    });
    return view;
  }

  /** 环境配置：uiautodev / Appium / WDA 端点读取（持久化覆盖优先）。 */
  async getEndpointSettings(ctx: ExplorerConnContext): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    const current = await readEndpointSettings(this.core.stateStore, this.core.config);
    return { ...current.settings, revision: current.revision };
  }

  /** 校验并持久化端点；热更新正在使用的适配器，失败不修改旧端点。 */
  async saveEndpointSettings(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    const principal = principalIdOf(ctx);
    const saved = await saveEndpointSettings(
      this.core.stateStore,
      this.core.config,
      req,
      this.core.clock.wall_now_ms(),
      principal,
    );
    this.core.applyEndpointSettings(saved.settings);
    this.core.logger.log('info', 'workbench.endpoint_settings_saved', {
      revision: saved.revision,
      uiautodev_endpoint: saved.settings.uiautodev_endpoint,
      appium_url: saved.settings.appium_url,
      wda_url: saved.settings.wda_url,
    });
    return { ...saved.settings, revision: saved.revision };
  }

  /** 环境配置：模拟人工输入开关读取（持久化覆盖优先，否则取启动配置）。 */
  async getHumanizeSettings(ctx: ExplorerConnContext): Promise<Record<string, unknown>> {
    principalIdOf(ctx);
    const current = await readHumanizeSettings(this.core.stateStore, this.core.config);
    return { ...current.settings, revision: current.revision };
  }

  /** 校验并持久化模拟人工输入开关；保存后热更新全部已注册适配器。 */
  async saveHumanizeSettings(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<Record<string, unknown>> {
    const principal = principalIdOf(ctx);
    const saved = await saveHumanizeSettings(
      this.core.stateStore,
      this.core.config,
      req,
      this.core.clock.wall_now_ms(),
      principal,
    );
    this.core.applyHumanizeSettings(saved.settings);
    this.core.logger.log('info', 'workbench.humanize_settings_saved', {
      revision: saved.revision,
      humanize: saved.settings.humanize,
    });
    return { ...saved.settings, revision: saved.revision };
  }

  async resetSafetyPolicy(ctx: ExplorerConnContext): Promise<SafetyPolicyView> {
    const principal = principalIdOf(ctx);
    const now = this.core.clock.wall_now_ms();
    await this.core.stateStore.transaction((tx) => {
      const existing = tx.workbenchSettings.get(SAFETY_POLICY_SETTING_KEY);
      tx.workbenchSettings.put({
        setting_key: SAFETY_POLICY_SETTING_KEY,
        value_json: 'null',
        revision: existing === null ? 1 : existing.revision + 1,
        updated_at: now,
        updated_by: principal.slice(0, 256),
      });
    });
    const view = runtimeSafetyFor(this.core.config).reset();
    this.core.logger.log('info', 'workbench.safety_policy_reset', { updated_by: principal.slice(0, 96) });
    return view;
  }

  // -------------------------------------------------------------------------
  // AutoTest 真实任务/定时计划入口：与工作台数据一致，所有方法先通过 principalIdOf
  // 验证 Explorer 连接身份，再把校验与持久化交给 TaskService。
  // -------------------------------------------------------------------------

  async listTasks(
    req: { limit?: number; cursor?: string },
    ctx: ExplorerConnContext,
  ): Promise<TaskRunListResult> {
    principalIdOf(ctx);
    return this.tasks.listRuns(req);
  }

  async getTask(req: { run_id: string }, ctx: ExplorerConnContext): Promise<TaskRunDetail> {
    principalIdOf(ctx);
    return this.tasks.getRun(req.run_id);
  }

  async runTask(req: Record<string, unknown>, ctx: ExplorerConnContext): Promise<TaskRunDetail> {
    const principal = principalIdOf(ctx);
    return this.tasks.run(principal, req);
  }

  async cancelTask(req: { run_id: string }, ctx: ExplorerConnContext): Promise<TaskRunDetail> {
    principalIdOf(ctx);
    return this.tasks.cancelRun(req.run_id);
  }

  async getTaskConfig(ctx: ExplorerConnContext): Promise<TaskConfig> {
    principalIdOf(ctx);
    return this.tasks.getConfig();
  }

  async saveTaskConfig(req: { concurrency: unknown }, ctx: ExplorerConnContext): Promise<TaskConfig> {
    const principal = principalIdOf(ctx);
    return this.tasks.updateConcurrency(principal, req.concurrency);
  }

  async listSchedules(ctx: ExplorerConnContext): Promise<TaskScheduleListResult> {
    principalIdOf(ctx);
    return this.tasks.listSchedules();
  }

  async saveSchedule(req: Record<string, unknown>, ctx: ExplorerConnContext): Promise<ScheduleView> {
    const principal = principalIdOf(ctx);
    return this.tasks.saveSchedule(principal, req);
  }

  async deleteSchedule(
    req: Record<string, unknown>,
    ctx: ExplorerConnContext,
  ): Promise<{ schedule_id: string; removed: boolean }> {
    const principal = principalIdOf(ctx);
    return this.tasks.deleteSchedule(principal, req);
  }

  async runScheduleNow(
    req: { schedule_id: string },
    ctx: ExplorerConnContext,
  ): Promise<RunScheduleNowResult> {
    principalIdOf(ctx);
    return this.tasks.runScheduleNow(req.schedule_id);
  }

  onEvent(listener: (event: ExplorerEvent) => void, ctx: ExplorerConnContext): () => void {
    const entry = { connection_id: ctx.connection_id, fn: listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** Host-side connection teardown: release all TTL subscriptions and control attachments. */
  async disconnectConnection(connection_id: string): Promise<void> {
    for (const [id, sub] of [...this.subscriptions]) {
      if (sub.owner_connection_id !== connection_id) continue;
      this.releaseSubscription(id);
    }
    const control = this.controls.get(connection_id);
    if (control) {
      this.controls.delete(connection_id);
      for (const target_id of control.target_ids) {
        try {
          // Host-side teardown is authoritative: unlike the explicit
          // releaseControl call (which requires no active lease), a closed
          // connection must revoke its own leases and drop its attachment so
          // an abandoned browser tab cannot pin capture or block other users.
          await this.core.detach(control.principal_id, { target_id, timeout_ms: 2000 });
        } catch {
          // Teardown is best-effort; host unload also disposes the engine.
        }
      }
    }
    for (const listener of [...this.listeners]) {
      if (listener.connection_id === connection_id) this.listeners.delete(listener);
    }
  }

  async dispose(): Promise<void> {
    for (const sub of this.subscriptions.values()) {
      sub.timer.cancel();
      this.core.releaseHolder(sub.runtime, sub.holder_id);
    }
    this.subscriptions.clear();
    for (const connection_id of [...this.controls.keys()]) {
      await this.disconnectConnection(connection_id);
    }
    this.listeners.clear();
    // 任务服务持有计划 ticker 与活跃 worker，直接调用 explorer.dispose 时也必须收尾。
    await this.tasks.dispose();
    await this.browserDebug.dispose();
  }
}

export type { MetricsScope, CaseId, ArtifactUri };
