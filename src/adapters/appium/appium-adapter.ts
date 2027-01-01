import { AutomationError, type ErrorCode, type SafeDetail } from '../../contracts/errors.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import { MAX_CAPTURE_PIXELS, PLUGIN_VERSION, VALID_PACKAGE } from '../../contracts/constants.js';
import type {
  ActionCommandDispatch,
  AdapterActOutcome,
  AdapterHealth,
  AdapterMetricsBatch,
  AdapterPort,
  AdapterProbe,
  AdapterSession,
  CapturePairProof,
  CaptureRequest,
  CaptureSpace,
  CoordinateModel,
  OpenSessionRequest,
  OperationContext,
  RawCapture,
  RawImage,
  RawNode,
  RawStructure,
  SafeActionDetail,
} from '../../contracts/raw.js';
import type {
  CapabilityName,
  FramePath,
  Locator,
  MetricsRequest,
  TargetDescriptor,
  TargetKind,
  Transport,
} from '../../contracts/types.js';
import type { Clock, HostPorts, LoggerPort } from '../../ports/core.js';
import { sha256, sha256Hex, sha256Jcs } from '../../core/canonical.js';
import { decodeImage } from '../../core/image-codec.js';
import { humanizeClickPoint, humanizeSeed, humanizeSwipePath } from '../../core/humanize.js';
import { Redactor } from '../../core/redactor.js';
import {
  WebDriverHttp,
  isWebDriverRejected,
  webDriverHttpStatus,
  webDriverValue,
  type AppiumHttpTransport,
} from './http.js';
import {
  buildWdaCoordinateModel,
  deriveWdaGeometry,
  mapWdaCapturePointToAction,
  type WdaCaptureGeometry,
  type WdaRotation,
  type WdaWindowRect,
} from './geometry.js';
import {
  buildAppiumTargets,
  buildNewSessionPayload,
  capabilitiesFromStatus,
  decodeScreenshotValue,
  parseAppiumStatus,
  parseElementIdResponse,
  parseNewSessionResponse,
  parseOrientationResponse,
  parseWindowRectResponse,
  type AppiumSource,
  type AppiumStatusInfo,
  type ScreenshotData,
} from './status.js';
import { evaluateWdaSourcePairProof, maxWdaPairAttempts, wdaUnverifiedProof } from './pair.js';
import {
  WDA_DEFAULT_MAX_NODES,
  buildWdaStructure,
  findWdaNodes,
  type WdaStructureContext,
} from './wda-xml.js';

/**
 * Optional iOS Appium/WDA adapter (M4, P2).
 *
 * - Disabled by default (`targets.ios.enabled=false`); when disabled, probe/listTargets/openSession
 *   never touch the network and report ADAPTER_UNAVAILABLE with details.reason='ios_disabled'.
 * - All WebDriver I/O goes through `host.process.httpFetch`; no third-party runtime dependency.
 * - Appium/WDA services are external and never owned: closeSession/dispose delete only the
 *   WebDriver sessions this adapter created and never terminate or restart the service.
 * - Capabilities are negotiated from a real `/status` probe; install/uninstall are never declared.
 */

export const APPIUM_ADAPTER_ID = 'ios-appium';
export const APPIUM_ADAPTER_VERSION = PLUGIN_VERSION;

const PROBE_TIMEOUT_MS = 3_000;
const HEALTH_TIMEOUT_MS = 2_000;
const CLEANUP_TIMEOUT_MS = 2_000;
const WINDOW_QUERY_TIMEOUT_MS = 3_000;
const METRICS_TIMEOUT_MS = 2_000;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_STATUS_RESPONSE_BYTES = 1 * 1024 * 1024;
const MAX_SMALL_RESPONSE_BYTES = 512 * 1024;

/** W3C keyboard key values for the four navigation/editing keys the adapter may dispatch. */
const KEY_ACTION_VALUES: Readonly<Record<string, string>> = {
  enter: '\uE007',
  delete: '\uE003',
  tab: '\uE004',
  escape: '\uE00C',
};
/** volume_up/volume_down/home/back are deliberately never dispatched on iOS. */
const UNSUPPORTED_KEYS: ReadonlySet<string> = new Set(['volume_up', 'volume_down']);

export interface AppiumAdapterInit {
  config: ResolvedConfig;
  host: HostPorts;
  /** Optional HTTP transport override; defaults to host.process (the HostPorts ProcessPort). */
  transport?: AppiumHttpTransport;
}

interface SessionState {
  session: AdapterSession;
  coreSessionId: string;
  targetId: string;
  webdriverSessionId: string;
  baseUrl: string;
  source: AppiumSource;
  capabilities: CapabilityName[];
  bundleId: string | null;
  closed: boolean;
  deleteDone: boolean;
  remoteAlive: boolean;
  lastEpoch: string | null;
  lastGeometry: WdaCaptureGeometry | null;
}

interface ProbeReadyState {
  info: AppiumStatusInfo;
  source: AppiumSource;
  baseUrl: string;
  capabilities: CapabilityName[];
}

interface StatusProbeOutcome {
  probe: AdapterProbe;
  ready: ProbeReadyState | null;
}

interface WindowInfo {
  window: WdaWindowRect | null;
  rotation: WdaRotation | null;
}

interface LiveResolveOk {
  ok: true;
  node: RawNode;
}
interface LiveResolveFail {
  ok: false;
  outcome: AdapterActOutcome;
}

function isCancelledError(error: unknown): boolean {
  return error instanceof AutomationError && error.safe.code === 'CANCELLED';
}

/** Read abort state through a function so control-flow narrowing does not hide post-await aborts. */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Extract a safe reason token from an AutomationError for details/logs. */
function errorReason(error: unknown, fallback: string): string {
  if (!(error instanceof AutomationError)) return fallback;
  const reason = error.safe.details?.reason;
  return typeof reason === 'string' ? reason : error.safe.code.toLowerCase();
}

/** Combine reason + http status into a short safe token (e.g. "http_status:503"). */
function describeTransportFailure(error: unknown, fallback: string): string {
  if (!(error instanceof AutomationError)) return fallback;
  const reason = errorReason(error, fallback);
  const status = error.safe.details?.http_status;
  return typeof status === 'number' ? `${reason}:${status}` : reason;
}

function finitePoint(value: unknown): value is { x: number; y: number } {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.x === 'number' &&
    typeof record.y === 'number' &&
    Number.isFinite(record.x) &&
    Number.isFinite(record.y)
  );
}

function isFiniteRect(rect: unknown): rect is { x: number; y: number; w: number; h: number } {
  if (typeof rect !== 'object' || rect === null) return false;
  const record = rect as Record<string, unknown>;
  return (
    typeof record.x === 'number' &&
    typeof record.y === 'number' &&
    typeof record.w === 'number' &&
    typeof record.h === 'number' &&
    [record.x, record.y, record.w, record.h].every((v) => Number.isFinite(v)) &&
    record.w > 0 &&
    record.h > 0
  );
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

function textLengthOf(text: string): number {
  // Count user-perceived code points so emoji are not double-counted; never expose the text itself.
  return Array.from(text).length;
}

/** Round to 2 decimals for W3C Actions coordinates. */
function actionCoordinate(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Extract the XML string from a `/source` response envelope. */
function parseSourceValue(json: unknown): string | null {
  const value = webDriverValue(json);
  return typeof value === 'string' ? value : null;
}

export class AppiumAdapter implements AdapterPort {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = APPIUM_ADAPTER_ID;
  readonly kind: TargetKind = 'ios';
  readonly transport: Transport = 'appium';

  private readonly config: ResolvedConfig;
  private readonly clock: Clock;
  private readonly logger: LoggerPort;
  private readonly http: WebDriverHttp;
  private readonly redactor = new Redactor({ policyVersion: 'raw-v1' });
  private readonly sessions = new Map<string, SessionState>();
  private readonly closedSessionIds = new Set<string>();
  private readonly endpoints: { appium_url: string; wda_url: string };
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private sessionCounter = 0;

  constructor(init: AppiumAdapterInit) {
    this.config = init.config;
    this.clock = init.host.clock;
    this.logger = init.host.logger;
    const transport = init.transport ?? init.host.process;
    this.http = new WebDriverHttp({
      transport,
      clock: this.clock,
      default_timeout_ms: this.config.targets.ios.default_timeout_ms,
    });
    this.endpoints = {
      appium_url: this.config.targets.ios.appium_url.replace(/\/+$/, ''),
      wda_url: this.config.targets.ios.wda_url.replace(/\/+$/, ''),
    };
  }
  /** 环境配置热更新：后续探活/会话使用新 URL，不终止已经建立的外部服务进程。 */
  updateEndpointSettings(settings: { appium_url: string; wda_url: string }): void {
    this.endpoints.appium_url = settings.appium_url.replace(/\/+$/, '');
    this.endpoints.wda_url = settings.wda_url.replace(/\/+$/, '');
  }

  // -------------------------------------------------------------------------
  // Probe / discovery
  // -------------------------------------------------------------------------

  private unavailableProbe(
    reason: string,
    probedAt: number,
    message: string,
    extra?: Record<string, SafeDetail>,
    retryable = true,
    cause_code?: string,
  ): AdapterProbe {
    return {
      adapter_id: APPIUM_ADAPTER_ID,
      kind: 'ios',
      adapter_version: APPIUM_ADAPTER_VERSION,
      available: false,
      unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', message, {
        retryable,
        details: { reason, ...(extra ?? {}) },
        ...(cause_code !== undefined ? { cause_code } : {}),
      }).safe,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  private async statusProbe(ctx: OperationContext): Promise<StatusProbeOutcome> {
    const probedAt = this.clock.wall_now_ms();
    if (this.disposed) {
      return {
        probe: this.unavailableProbe('disposed', probedAt, 'iOS Appium 适配器已释放', undefined, false),
        ready: null,
      };
    }
    const ios = this.config.targets.ios;
    if (!ios.enabled) {
      // Disabled adapters are inert: no HTTP request, no timer, no fallback to another endpoint.
      return {
        probe: this.unavailableProbe(
          'ios_disabled',
          probedAt,
          'iOS Appium/WDA 适配器未启用（targets.ios.enabled=false）',
          undefined,
          false,
        ),
        ready: null,
      };
    }
    if (ctx.signal.aborted) {
      return {
        probe: this.unavailableProbe(
          'probe_cancelled',
          probedAt,
          'iOS Appium/WDA 探测已取消',
          undefined,
          true,
          'CANCELLED',
        ),
        ready: null,
      };
    }
    const candidates: Array<{ source: AppiumSource; baseUrl: string }> = [
      { source: 'appium', baseUrl: this.endpoints.appium_url },
      { source: 'wda', baseUrl: this.endpoints.wda_url },
    ];
    const failures: Record<string, string> = {};
    for (const candidate of candidates) {
      try {
        const json = await this.http.requestJson(candidate.baseUrl, 'GET', '/status', {
          ctx,
          timeout_ms: PROBE_TIMEOUT_MS,
          max_bytes: MAX_STATUS_RESPONSE_BYTES,
        });
        if (signalAborted(ctx.signal)) {
          // The response arrived after the caller cancelled: never report a usable probe.
          failures[candidate.source] = 'cancelled';
          break;
        }
        const info = parseAppiumStatus(json, candidate.source);
        if (info === null) {
          failures[candidate.source] = 'invalid_status';
          continue;
        }
        if (!info.ready) {
          failures[candidate.source] = 'not_ready';
          continue;
        }
        const capabilities = capabilitiesFromStatus(info);
        const probe: AdapterProbe = {
          adapter_id: APPIUM_ADAPTER_ID,
          kind: 'ios',
          adapter_version: APPIUM_ADAPTER_VERSION,
          available: true,
          capabilities,
          probed_at_ms: probedAt,
          // WDA source dumps are serialized; no atomic-capture ability is ever claimed.
          declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
        };
        this.logger.log('info', 'appium.probe', {
          adapter_id: APPIUM_ADAPTER_ID,
          source: candidate.source,
          version: info.version ?? 'unknown',
          os_version: info.os_version ?? 'unknown',
          ready: true,
          capability_count: capabilities.length,
        });
        return {
          probe,
          ready: { info, source: candidate.source, baseUrl: candidate.baseUrl, capabilities },
        };
      } catch (error) {
        failures[candidate.source] = describeTransportFailure(error, 'status_failed');
        this.logger.log('debug', 'appium.probe_endpoint_unavailable', {
          adapter_id: APPIUM_ADAPTER_ID,
          source: candidate.source,
          reason: failures[candidate.source],
        });
        // Once the caller aborted, do not start a second endpoint request.
        if (ctx.signal.aborted) break;
      }
    }
    const aborted = signalAborted(ctx.signal);
    return {
      probe: this.unavailableProbe(
        aborted ? 'probe_cancelled' : 'status_unavailable',
        probedAt,
        aborted ? 'iOS Appium/WDA 探测已取消' : 'iOS Appium/WDA 服务不可用（/status 探测失败）',
        failures,
        true,
        aborted ? 'CANCELLED' : undefined,
      ),
      ready: null,
    };
  }

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const outcome = await this.statusProbe(ctx);
    return outcome.probe;
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (!this.config.targets.ios.enabled) return [];
    const { probe, ready } = await this.statusProbe(ctx);
    if (ready === null || !probe.available) return [];
    return buildAppiumTargets(ready.info, ready.capabilities, {
      appium_url: this.endpoints.appium_url,
      wda_url: this.endpoints.wda_url,
      source: ready.source,
      baseUrl: ready.baseUrl,
    });
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  private boundBundleId(req: OpenSessionRequest): string | null {
    const candidates: unknown[] = [
      req.expected_scope.app,
      req.expected_scope.package,
      req.target.scope.app,
      req.target.scope.package,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim().slice(0, 255);
    }
    return null;
  }

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (!this.config.targets.ios.enabled) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium/WDA 适配器未启用', {
        retryable: false,
        details: { reason: 'ios_disabled' },
      });
    }
    if (req.target.kind !== 'ios') {
      throw new AutomationError('TARGET_NOT_FOUND', '目标不是 iOS 目标', {
        retryable: false,
        details: { reason: 'target_kind_mismatch' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '会话创建已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    if (this.sessions.has(req.session_id)) {
      throw new AutomationError('INVALID_ARGUMENT', '会话 ID 已被占用', {
        retryable: false,
        details: { reason: 'duplicate_session_id' },
      });
    }
    // A real status call gates session creation; capabilities come from that same probe evidence.
    const { probe, ready } = await this.statusProbe(ctx);
    if (signalAborted(ctx.signal)) {
      throw new AutomationError('CANCELLED', '会话创建已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    if (ready === null || !probe.available) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium/WDA 服务不可用，无法创建会话', {
        retryable: true,
        details: probe.unavailable_reason?.details ?? { reason: 'status_unavailable' },
      });
    }
    const bundleId = this.boundBundleId(req);
    const serial = req.target.scope.serial;
    const deviceId =
      typeof serial === 'string' && serial.trim().length > 0 ? serial.trim().slice(0, 255) : null;
    const payload = buildNewSessionPayload(ready.source, { bundleId, deviceId });
    let json: unknown;
    try {
      json = await this.http.requestJson(ready.baseUrl, 'POST', '/session', {
        ctx,
        body: payload,
        timeout_ms: this.config.targets.ios.default_timeout_ms,
      });
    } catch (error) {
      if (isCancelledError(error) || ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '会话创建已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 创建 iOS 会话失败', {
        retryable: true,
        details: { reason: errorReason(error, 'session_create_failed') },
      });
    }
    const parsed = parseNewSessionResponse(json);
    if (parsed === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 创建会话响应无效', {
        retryable: true,
        details: { reason: 'invalid_session_response' },
      });
    }
    // If cancellation raced with session creation, remove exactly the session we just created.
    if (ctx.signal.aborted) {
      await this.deleteRemoteSession(ready.baseUrl, parsed.sessionId);
      throw new AutomationError('CANCELLED', '会话创建已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    this.sessionCounter += 1;
    const token = `${this.clock.mono_now_ms()}:${this.sessionCounter}`;
    const session: AdapterSession = {
      adapter_id: APPIUM_ADAPTER_ID,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: 'ios',
      // Opaque handle only: a hashed session reference, never the raw WebDriver session id.
      opaque: Object.freeze({
        adapter: APPIUM_ADAPTER_ID,
        session_ref: sha256Hex(`${req.session_id}:${parsed.sessionId}`).slice(0, 16),
        token,
      }),
    };
    const state: SessionState = {
      session,
      coreSessionId: req.session_id,
      targetId: req.target.target_id,
      webdriverSessionId: parsed.sessionId,
      baseUrl: ready.baseUrl,
      source: ready.source,
      capabilities: [...ready.capabilities],
      bundleId,
      closed: false,
      deleteDone: false,
      remoteAlive: true,
      lastEpoch: null,
      lastGeometry: null,
    };
    this.sessions.set(req.session_id, state);
    this.logger.log('info', 'appium.session_opened', {
      adapter_id: APPIUM_ADAPTER_ID,
      target_id: state.targetId,
      session_id: state.coreSessionId,
      source: state.source,
      bundle_bound: bundleId !== null,
    });
    return session;
  }

  private async closeState(state: SessionState, reason: string): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    this.sessions.delete(state.coreSessionId);
    this.closedSessionIds.add(state.coreSessionId);
    if (this.closedSessionIds.size > 10_000) {
      const first = this.closedSessionIds.values().next().value;
      if (first !== undefined) this.closedSessionIds.delete(first);
    }
    this.logger.log('debug', 'appium.session_closed', {
      adapter_id: APPIUM_ADAPTER_ID,
      target_id: state.targetId,
      session_id: state.coreSessionId,
      reason,
    });
    // Cleanup uses its own short-timeout request so a cancelled caller context cannot strand the remote session.
    await this.deleteRemoteSession(state.baseUrl, state.webdriverSessionId, state);
  }

  /** Delete one WebDriver session created by this adapter. Never throws; 404 is treated as already gone. */
  private async deleteRemoteSession(
    baseUrl: string,
    webdriverSessionId: string,
    state?: SessionState,
  ): Promise<void> {
    if (state !== undefined) {
      if (state.deleteDone) return;
      state.deleteDone = true;
    }
    try {
      await this.http.request(baseUrl, 'DELETE', `/session/${encodePathSegment(webdriverSessionId)}`, {
        timeout_ms: CLEANUP_TIMEOUT_MS,
        allow_empty: true,
        max_bytes: 64 * 1024,
      });
      this.logger.log('debug', 'appium.session_deleted', {
        adapter_id: APPIUM_ADAPTER_ID,
        session_id: state?.coreSessionId ?? null,
      });
    } catch (error) {
      // 404 means the driver already discarded the session; any failure is logged as a safe reason only.
      const status = error instanceof AutomationError ? error.safe.details?.http_status : undefined;
      this.logger.log('debug', 'appium.session_delete_ignored', {
        adapter_id: APPIUM_ADAPTER_ID,
        session_id: state?.coreSessionId ?? null,
        reason: errorReason(error, 'delete_failed'),
        http_status: typeof status === 'number' ? status : null,
      });
    }
  }

  async closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (state === undefined) return;
    // Only the exact Session object we issued may close its state (prevents forged/duplicate closes).
    if (state.session !== session) return;
    await this.closeState(state, reason);
  }

  dispose(): Promise<void> {
    if (this.disposePromise === null) this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const states = [...this.sessions.values()];
    this.sessions.clear();
    for (const state of states) {
      state.closed = true;
      this.closedSessionIds.add(state.coreSessionId);
    }
    // Delete every still-open self-created session; never spawn, signal or kill the external Appium/WDA service.
    await Promise.allSettled(
      states.map((state) => this.deleteRemoteSession(state.baseUrl, state.webdriverSessionId, state)),
    );
  }

  private requireSession(session: AdapterSession): SessionState {
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.closed || state.session !== session || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium 会话不存在或已关闭', {
        retryable: false,
        details: {
          reason: this.disposed
            ? 'disposed'
            : state?.closed === true
              ? 'session_closed'
              : 'session_not_found',
        },
      });
    }
    return state;
  }

  private requireSessionById(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId);
    if (state === undefined || state.closed || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium 会话不存在或已关闭', {
        retryable: false,
        details: {
          reason: this.disposed
            ? 'disposed'
            : state?.closed === true
              ? 'session_closed'
              : 'session_not_found',
        },
      });
    }
    return state;
  }

  async getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]> {
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.closed || state.session !== session || this.disposed) return [];
    if (ctx.signal.aborted) return [];
    return [...state.capabilities];
  }

  // -------------------------------------------------------------------------
  // Window geometry helpers
  // -------------------------------------------------------------------------

  /** Tolerant window/orientation read for capture/getCoordinateModel; only cancellation propagates. */
  private async readWindowInfo(state: SessionState, ctx: OperationContext): Promise<WindowInfo> {
    const sessionPath = `/session/${encodePathSegment(state.webdriverSessionId)}`;
    // window/rect 与 orientation 互不依赖：并行请求把每次采集的几何查询
    // 从两次串行 HTTP 往返降为一次；取消仍统一向上抛出，其它失败保持
    // 原有的容错（回退到上次几何/0 方向）。
    const readWindow = async (): Promise<WdaWindowRect | null> => {
      try {
        const json = await this.http.requestJson(state.baseUrl, 'GET', `${sessionPath}/window/rect`, {
          ctx,
          timeout_ms: WINDOW_QUERY_TIMEOUT_MS,
          max_bytes: MAX_SMALL_RESPONSE_BYTES,
        });
        const window = parseWindowRectResponse(json);
        if (window !== null) state.remoteAlive = true;
        return window;
      } catch (error) {
        if (isCancelledError(error)) throw error;
        // Geometry query failures fall back to the last known geometry in capture/getCoordinateModel.
        return null;
      }
    };
    const readRotation = async (): Promise<WdaRotation | null> => {
      try {
        const json = await this.http.requestJson(state.baseUrl, 'GET', `${sessionPath}/orientation`, {
          ctx,
          timeout_ms: WINDOW_QUERY_TIMEOUT_MS,
          max_bytes: 64 * 1024,
        });
        const rotation = parseOrientationResponse(json);
        if (rotation !== null) state.remoteAlive = true;
        return rotation;
      } catch (error) {
        if (isCancelledError(error)) throw error;
        // Orientation unavailable: caller falls back to the cached rotation or 0.
        return null;
      }
    };
    const [window, rotation] = await Promise.all([readWindow(), readRotation()]);
    return { window, rotation };
  }

  /** Strict window/orientation read used before dispatching an action; never falls back to stale data. */
  private async readStrictWindowInfo(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<{ window: WdaWindowRect; rotation: WdaRotation }> {
    const sessionPath = `/session/${encodePathSegment(state.webdriverSessionId)}`;
    const rectJson = await this.http.requestJson(state.baseUrl, 'GET', `${sessionPath}/window/rect`, {
      ctx,
      timeout_ms: WINDOW_QUERY_TIMEOUT_MS,
      max_bytes: MAX_SMALL_RESPONSE_BYTES,
    });
    const window = parseWindowRectResponse(rectJson);
    if (window === null) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '无法读取当前窗口几何', {
        retryable: true,
        details: { reason: 'window_rect_unavailable' },
      });
    }
    const orientationJson = await this.http.requestJson(state.baseUrl, 'GET', `${sessionPath}/orientation`, {
      ctx,
      timeout_ms: WINDOW_QUERY_TIMEOUT_MS,
      max_bytes: 64 * 1024,
    });
    const rotation = parseOrientationResponse(orientationJson);
    if (rotation === null) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '无法读取当前屏幕方向', {
        retryable: true,
        details: { reason: 'orientation_unavailable' },
      });
    }
    return { window, rotation };
  }

  private geometryFor(
    state: SessionState,
    info: WindowInfo,
    shotPixels: { width: number; height: number } | null,
  ): WdaCaptureGeometry {
    const cached = state.lastGeometry;
    // Missing window/orientation/pixels fall back to the most recent known values; never to invented sizes.
    return deriveWdaGeometry({
      window: info.window ?? cached?.window ?? null,
      rotation: info.rotation ?? cached?.rotation ?? 0,
      pixels: shotPixels ?? cached?.pixels ?? null,
    });
  }

  async getCoordinateModel(
    session: AdapterSession,
    frame_path: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    const state = this.requireSession(session);
    if (frame_path.length !== 1 || frame_path[0] !== 'main') {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'WDA 仅支持主 frame', {
        retryable: false,
        details: { reason: 'frame_not_found' },
      });
    }
    const info = await this.readWindowInfo(state, ctx);
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '坐标模型读取已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    let geometry: WdaCaptureGeometry;
    if (info.window !== null) {
      // Prefer freshly queried window/orientation, reusing the last screenshot pixel size for the capture scale.
      geometry = this.geometryFor(state, info, null);
      state.lastGeometry = geometry;
    } else if (state.lastGeometry !== null) {
      geometry = state.lastGeometry;
    } else {
      geometry = deriveWdaGeometry({ window: null, rotation: info.rotation ?? 0, pixels: null });
    }
    const epoch = state.lastEpoch ?? session.session_id;
    return buildWdaCoordinateModel({ epoch, framePath: ['main'], geometry });
  }

  // -------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------

  private windowToken(window: WdaWindowRect, rotation: WdaRotation, bundleId: string | null): string {
    return sha256Jcs({
      ver: 'wda-source-redump/1',
      bundle: bundleId,
      window: { x: window.x, y: window.y, width: window.width, height: window.height },
      rotation,
    });
  }

  private async fetchSourceXml(state: SessionState, ctx: OperationContext): Promise<string> {
    const json = await this.http.requestJson(
      state.baseUrl,
      'GET',
      `/session/${encodePathSegment(state.webdriverSessionId)}/source`,
      { ctx, max_bytes: Math.min(MAX_SOURCE_BYTES * 2 + 32 * 1024, 16 * 1024 * 1024) },
    );
    const xml = parseSourceValue(json);
    if (xml === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Page source 响应无效', {
        retryable: true,
        details: { reason: 'invalid_source_response' },
      });
    }
    if (Buffer.byteLength(xml, 'utf8') > MAX_SOURCE_BYTES) {
      throw new AutomationError('RESOURCE_LIMIT', 'Page source 超过大小上限', {
        retryable: false,
        details: { reason: 'source_too_large', limit_bytes: MAX_SOURCE_BYTES },
      });
    }
    return xml;
  }

  private async fetchScreenshot(state: SessionState, ctx: OperationContext): Promise<ScreenshotData> {
    const maxBytes = this.config.frame.max_image_bytes;
    const json = await this.http.requestJson(
      state.baseUrl,
      'GET',
      `/session/${encodePathSegment(state.webdriverSessionId)}/screenshot`,
      // Allow base64 overhead plus a margin so decodeScreenshotValue can classify an oversized image
      // as image_too_large (its own byte estimate) instead of a generic HTTP response-too-large error.
      { ctx, max_bytes: Math.ceil((maxBytes * 4) / 3) + 64 * 1024 },
    );
    // decodeScreenshotValue rejects oversized base64/bytes and pixel counts before decoding the image body.
    const shot = decodeScreenshotValue(json, { max_bytes: maxBytes, max_pixels: MAX_CAPTURE_PIXELS });
    try {
      // Full decode verifies the PNG/JPEG payload is well-formed before it can be paired with structure.
      decodeImage(shot.bytes, { maxPixels: MAX_CAPTURE_PIXELS, maxBytes });
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '截屏图像无法解码', {
        retryable: true,
        details: { reason: 'image_invalid' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
    return shot;
  }

  private buildStructureFromXml(
    xml: string,
    seq: number,
    geometry: WdaCaptureGeometry,
    state: SessionState,
  ): RawStructure | null {
    if (geometry.window === null || geometry.width <= 0 || geometry.height <= 0) return null;
    const context: WdaStructureContext = {
      capture_seq: seq,
      width: geometry.width,
      height: geometry.height,
      window: geometry.window,
      rotation: geometry.rotation,
      device_pixel_ratio: geometry.device_pixel_ratio,
      max_nodes: WDA_DEFAULT_MAX_NODES,
      ...(state.bundleId !== null ? { foreground_app: state.bundleId } : {}),
    };
    try {
      return buildWdaStructure(xml, context);
    } catch {
      // Malformed or over-deep XML becomes an absent structure (dynamic-only sample), never a partial tree.
      return null;
    }
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    const state = this.requireSessionById(req.session_id);
    const startedAtMono = this.clock.mono_now_ms();
    if (req.need.pair && !(req.need.image && req.need.structure)) {
      throw new AutomationError('INVALID_ARGUMENT', 'pair 采集必须同时请求 image 与 structure', {
        retryable: false,
        details: { reason: 'pair_requires_both_media' },
      });
    }
    if (!req.need.image && !req.need.structure) {
      throw new AutomationError('INVALID_ARGUMENT', '采集至少需要 image 或 structure', {
        retryable: false,
        details: { reason: 'capture_requires_media' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '采集已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    state.lastEpoch = req.epoch;
    if (!req.need.pair) {
      // 非配对快速采样（智能等待/实时预览）：窗口与方向、截图、页面源码
      // 互不依赖，三路并行发起；原实现按 window → screenshot → source
      // 串行三次 HTTP 往返，是 iOS 智能等待秒级延迟的主要来源。
      const [preInfo, shot, xml] = await Promise.all([
        this.readWindowInfo(state, ctx),
        req.need.image ? this.fetchScreenshot(state, ctx) : Promise.resolve(null),
        req.need.structure ? this.fetchSourceXml(state, ctx) : Promise.resolve(null),
      ]);
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const pixels = shot !== null ? { width: shot.width, height: shot.height } : null;
      const geometry = this.geometryFor(state, preInfo, pixels);
      state.lastGeometry = geometry;
      state.remoteAlive = true;
      let structure: RawStructure | null = null;
      let failureReason: string | null = null;
      if (req.need.structure) {
        if (geometry.window === null || geometry.width <= 0 || geometry.height <= 0) {
          failureReason = 'geometry_unavailable';
        } else if (xml !== null) {
          structure = this.buildStructureFromXml(xml, req.seq, geometry, state);
          if (structure === null) failureReason = 'structure_parse_failed';
        }
      }
      // 保留更早、更具体的失败原因（例如结构解析失败），仅在尚无归因时
      // 才回落到 screenshot_failed，避免双失败时诊断信息被覆盖。
      if (failureReason === null && req.need.image && shot === null) failureReason = 'screenshot_failed';
      if (shot === null && structure === null) {
        const reason = failureReason ?? 'capture_failed';
        this.logger.log('debug', 'appium.capture_failed', {
          adapter_id: APPIUM_ADAPTER_ID,
          target_id: state.targetId,
          reason,
        });
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS 采集失败：图像与结构均不可用', {
          retryable: true,
          details: { reason },
        });
      }
      const capturedAt = Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms());
      const model = buildWdaCoordinateModel({ epoch: req.epoch, framePath: ['main'], geometry });
      const image: RawImage | null =
        shot !== null
          ? {
              bytes: shot.bytes,
              mime: shot.mime,
              width: shot.width,
              height: shot.height,
              capture_seq: req.seq,
              captured_at_mono_ms: capturedAt,
              space: model.capture_space,
              sha256: sha256(shot.bytes),
            }
          : null;
      return {
        session_id: req.session_id,
        epoch: req.epoch,
        seq: req.seq,
        image,
        structure,
        pair: wdaUnverifiedProof('unsupported'),
        coordinate_model: model,
        captured_at_mono_ms: capturedAt,
        diagnostics: {
          adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedAtMono),
          attempts: 1,
          pair_retries: 0,
        },
      };
    }
    const maxSpanMs = this.config.frame.pair_max_span_ms;
    const maxAttempts = maxWdaPairAttempts(req.need.pair);
    let attempts = 0;
    let pair: CapturePairProof = wdaUnverifiedProof('unsupported');
    let lastImage: RawImage | null = null;
    let lastStructure: RawStructure | null = null;
    let lastModel: CoordinateModel | null = null;
    let lastCapturedAtMono = startedAtMono;
    let failureReason: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      const attemptStartMono = this.clock.mono_now_ms();
      if (attempt > 1 && ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      // 1) Window/bundle token + first source fingerprint (pre).
      const preInfo = await this.readWindowInfo(state, ctx);
      const preToken =
        req.need.pair && preInfo.window !== null && preInfo.rotation !== null
          ? this.windowToken(preInfo.window, preInfo.rotation, state.bundleId)
          : null;
      let preFingerprint: string | null = null;
      if (req.need.pair) {
        const preXml = await this.fetchSourceXml(state, ctx);
        const preGeometry = this.geometryFor(state, preInfo, null);
        const preStructure = this.buildStructureFromXml(preXml, req.seq, preGeometry, state);
        preFingerprint = preStructure !== null ? this.redactor.rawFingerprint(preStructure) : null;
      }

      // 2) Screenshot (W3C base64 PNG/JPEG).
      let shot: ScreenshotData | null = null;
      if (req.need.image) {
        shot = await this.fetchScreenshot(state, ctx);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
      }
      const pixels = shot !== null ? { width: shot.width, height: shot.height } : null;
      const geometry = this.geometryFor(state, preInfo, pixels);
      state.lastGeometry = geometry;
      state.remoteAlive = true;

      // 3) Delivered structure (same capture space as the image, so masking rects align with pixels).
      let structure: RawStructure | null = null;
      let deliveredFingerprint: string | null = null;
      if (req.need.structure) {
        if (geometry.window === null || geometry.width <= 0 || geometry.height <= 0) {
          failureReason = 'geometry_unavailable';
        } else {
          const xml = await this.fetchSourceXml(state, ctx);
          if (ctx.signal.aborted) {
            throw new AutomationError('CANCELLED', '采集已取消', {
              retryable: false,
              details: { reason: 'cancelled' },
            });
          }
          structure = this.buildStructureFromXml(xml, req.seq, geometry, state);
          if (structure === null) failureReason = 'structure_parse_failed';
          else deliveredFingerprint = this.redactor.rawFingerprint(structure);
        }
      }
      if (failureReason === null && req.need.image && shot === null) failureReason = 'screenshot_failed';

      // 4) Post source fingerprint + post token, only for pairing requests.
      if (req.need.pair) {
        let postFingerprint: string | null = null;
        if (geometry.window !== null && geometry.width > 0 && geometry.height > 0) {
          try {
            const postXml = await this.fetchSourceXml(state, ctx);
            const postStructure = this.buildStructureFromXml(postXml, req.seq, geometry, state);
            postFingerprint = postStructure !== null ? this.redactor.rawFingerprint(postStructure) : null;
          } catch (error) {
            // 取消必须立即向上传播；单次 post /source 的 5xx/超时只是这一轮
            // 配对失败，置空指纹交给 evaluateWdaSourcePairProof 判
            // unverified 并继续后续 attempt，不应中断整个重试循环。
            if (isCancelledError(error) || ctx.signal.aborted) throw error;
            postFingerprint = null;
          }
        }
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        const postInfo = await this.readWindowInfo(state, ctx);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        const postToken =
          postInfo.window !== null && postInfo.rotation !== null
            ? this.windowToken(postInfo.window, postInfo.rotation, state.bundleId)
            : null;
        const capturedAt = Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms());
        pair = evaluateWdaSourcePairProof(
          {
            pre_token: preToken,
            post_token: postToken,
            pre_raw_fingerprint: preFingerprint,
            post_raw_fingerprint: postFingerprint,
            delivered_raw_fingerprint: deliveredFingerprint,
            span_ms: Math.max(0, capturedAt - attemptStartMono),
          },
          {
            max_span_ms: maxSpanMs,
            captured_at_mono_ms: capturedAt,
            incomplete:
              !req.need.image ||
              !req.need.structure ||
              shot === null ||
              structure === null ||
              deliveredFingerprint === null ||
              structure.truncated !== undefined,
          },
        );
      }

      const capturedAt = Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms());
      const model = buildWdaCoordinateModel({ epoch: req.epoch, framePath: ['main'], geometry });
      const captureSpace: CaptureSpace = model.capture_space;
      const image: RawImage | null =
        shot !== null
          ? {
              bytes: shot.bytes,
              mime: shot.mime,
              width: shot.width,
              height: shot.height,
              capture_seq: req.seq,
              captured_at_mono_ms: capturedAt,
              space: captureSpace,
              sha256: sha256(shot.bytes),
            }
          : null;
      lastImage = image;
      lastStructure = structure;
      lastModel = model;
      lastCapturedAtMono = capturedAt;

      // Without pairing only one attempt is made. With pairing, stop at the first verified proof.
      if (!req.need.pair) break;
      if (pair.kind === 'verified') break;
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
    }

    if (lastImage === null && lastStructure === null) {
      const reason = failureReason ?? 'capture_failed';
      this.logger.log('debug', 'appium.capture_failed', {
        adapter_id: APPIUM_ADAPTER_ID,
        target_id: state.targetId,
        reason,
      });
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS 采集失败：图像与结构均不可用', {
        retryable: true,
        details: { reason },
      });
    }
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image: lastImage,
      structure: lastStructure,
      pair: req.need.pair ? pair : wdaUnverifiedProof('unsupported'),
      coordinate_model: lastModel!,
      captured_at_mono_ms: lastCapturedAtMono,
      diagnostics: {
        adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedAtMono),
        attempts,
        pair_retries: Math.max(0, attempts - 1),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  private notApplied(
    code: ErrorCode,
    message: string,
    details?: Record<string, SafeDetail>,
    retryable?: boolean,
  ): AdapterActOutcome {
    return {
      outcome: 'not_applied',
      error: new AutomationError(code, message, {
        ...(details !== undefined ? { details } : {}),
        ...(retryable !== undefined ? { retryable } : {}),
      }).safe,
    };
  }

  private uncertainOutcome(message: string, reason: string): AdapterActOutcome {
    return {
      outcome: 'unknown',
      error: new AutomationError('ADAPTER_UNAVAILABLE', message, {
        retryable: true,
        details: { reason },
      }).safe,
    };
  }

  /** Dispatch an already-validated WebDriver command and classify its outcome safely. */
  private async dispatchOutcome(
    op: () => Promise<void>,
    detail: SafeActionDetail,
    rejected: { reason: string; message: string; code?: ErrorCode },
  ): Promise<AdapterActOutcome> {
    try {
      await op();
      return { outcome: 'applied', detail };
    } catch (error) {
      if (isWebDriverRejected(error)) {
        // The driver answered with an explicit HTTP/W3C error: nothing was applied.
        const status = webDriverHttpStatus(error);
        return this.notApplied(rejected.code ?? 'ADAPTER_UNAVAILABLE', rejected.message, {
          reason: rejected.reason,
          ...(status !== null ? { http_status: status } : {}),
        });
      }
      // Timeout, connection loss or cancellation after dispatch: the input may have reached the device.
      const cancelled = isCancelledError(error);
      return this.uncertainOutcome(
        '动作派发结果不确定',
        cancelled ? 'dispatch_cancelled' : 'dispatch_uncertain',
      );
    }
  }

  private sessionPath(state: SessionState): string {
    return `/session/${encodePathSegment(state.webdriverSessionId)}`;
  }

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    try {
      return await this.actInner(cmd, ctx);
    } catch (error) {
      if (error instanceof AutomationError) {
        // actInner only throws before any input has been dispatched.
        return { outcome: 'not_applied', error: error.safe };
      }
      this.logger.log('debug', 'appium.act_failed', {
        adapter_id: APPIUM_ADAPTER_ID,
        action: cmd.action,
        reason: 'internal_error',
      });
      return this.uncertainOutcome('动作执行结果不确定', 'adapter_internal_error');
    }
  }

  private async actInner(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    if (this.disposed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'iOS Appium 适配器已释放', { reason: 'disposed' }, false);
    }
    const state = this.sessions.get(cmd.session_id);
    if (state === undefined || state.closed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'iOS Appium 会话不存在或已关闭', {
        reason: 'session_not_found',
      });
    }
    if (state.targetId !== cmd.target_id) {
      return this.notApplied('STALE_REF', '动作目标与当前会话不一致', { reason: 'target_mismatch' });
    }
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    if (!state.remoteAlive) {
      // Connection state is refreshed by health(); never dispatch on a known-dead session.
      return this.notApplied('ADAPTER_UNAVAILABLE', 'iOS 会话连接已断开', { reason: 'session_disconnected' });
    }
    state.lastEpoch = cmd.epoch ?? state.lastEpoch;
    const action = cmd.action;
    const caps = state.capabilities;

    // ---- Side-effect-free preflight (no network, before any geometry query) -------------------
    switch (action) {
      case 'install':
      case 'uninstall':
      case 'navigate':
      case 'switch_context':
      case 'home':
      case 'back':
        // This adapter never implements these actions on iOS and never declares their capabilities.
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iOS Appium 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
      case 'click': {
        if (!caps.includes('input')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iOS 会话未声明 input 能力', {
            reason: 'capability_not_supported',
            capability: 'input',
          });
        }
        const button = cmd.params.button ?? 'left';
        if (button !== 'left') {
          return this.notApplied('CAPABILITY_UNSUPPORTED', 'iOS 通道仅支持左键点击', {
            reason: 'button_not_supported',
          });
        }
        const count = cmd.params.count ?? 1;
        if (count !== 1 && count !== 2) {
          return this.notApplied('INVALID_ARGUMENT', 'click.count 仅允许 1 或 2', {
            reason: 'invalid_count',
          });
        }
        if (cmd.target.kind !== 'element' && cmd.target.kind !== 'point') {
          return this.notApplied('INVALID_ARGUMENT', 'click 需要元素或点目标', {
            reason: 'click_target_invalid',
          });
        }
        break;
      }
      case 'swipe': {
        if (!caps.includes('gesture')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iOS 会话未声明 gesture 能力', {
            reason: 'capability_not_supported',
            capability: 'gesture',
          });
        }
        const from = cmd.params.from;
        const to = cmd.params.to;
        const duration = cmd.params.duration_ms ?? 300;
        if (!finitePoint(from) || !finitePoint(to)) {
          return this.notApplied('INVALID_ARGUMENT', 'swipe 需要有效的 from/to 坐标', {
            reason: 'invalid_swipe_points',
          });
        }
        if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 50 || duration > 5000) {
          return this.notApplied('INVALID_ARGUMENT', 'swipe.duration_ms 必须为 50..5000 的整数', {
            reason: 'invalid_duration',
          });
        }
        break;
      }
      case 'input':
      case 'set_text': {
        const capability = action === 'input' ? 'text_input' : 'set_text';
        if (!caps.includes(capability)) {
          return this.notApplied('INPUT_UNSUPPORTED', '当前 iOS 会话未声明文本输入能力', {
            reason: 'capability_not_supported',
            capability,
          });
        }
        const text = cmd.params.text;
        if (typeof text !== 'string') {
          return this.notApplied('INVALID_ARGUMENT', '文本参数必须是字符串', { reason: 'invalid_text' });
        }
        if (action === 'input' && text.length === 0) {
          return this.notApplied('INVALID_ARGUMENT', 'input.text 不能为空', { reason: 'empty_text' });
        }
        if (text.length > 4096) {
          return this.notApplied('INVALID_ARGUMENT', '文本长度超过上限', { reason: 'text_too_long' });
        }
        if (action === 'set_text') {
          if (cmd.target.kind !== 'element') {
            return this.notApplied('INVALID_ARGUMENT', 'set_text 需要元素目标', {
              reason: 'set_text_requires_element',
            });
          }
        } else if (cmd.target.kind !== 'element' && cmd.target.kind !== 'focus') {
          return this.notApplied('INVALID_ARGUMENT', 'input 需要元素目标或已有焦点', {
            reason: 'input_target_invalid',
          });
        }
        break;
      }
      case 'key': {
        if (!caps.includes('key_events')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iOS 会话未声明 key_events 能力', {
            reason: 'key_events_not_supported',
          });
        }
        const key = cmd.params.key;
        if (typeof key !== 'string') {
          return this.notApplied('INVALID_ARGUMENT', 'key 参数非法', { reason: 'invalid_key' });
        }
        if (UNSUPPORTED_KEYS.has(key)) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', 'iOS 通道不支持该按键', {
            reason: 'key_not_supported',
            key,
          });
        }
        if (KEY_ACTION_VALUES[key] === undefined) {
          return this.notApplied('INVALID_ARGUMENT', 'key 参数非法', { reason: 'invalid_key' });
        }
        break;
      }
      case 'launch': {
        if (!caps.includes('launch')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iOS 会话未声明 launch 能力', {
            reason: 'launch_not_supported',
          });
        }
        const pkg = cmd.params.package;
        if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg)) {
          return this.notApplied('INVALID_ARGUMENT', 'launch.package 必须是合法的 bundle id', {
            reason: 'invalid_package',
          });
        }
        break;
      }
      default:
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iOS Appium 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }

    // ---- Live geometry check: expected digest must equal the freshly derived current model ----
    let fresh: { window: WdaWindowRect; rotation: WdaRotation };
    try {
      fresh = await this.readStrictWindowInfo(state, ctx);
    } catch (error) {
      if (isCancelledError(error)) {
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      if (error instanceof AutomationError) return { outcome: 'not_applied', error: error.safe };
      throw error;
    }
    const candidate = deriveWdaGeometry({
      window: fresh.window,
      rotation: fresh.rotation,
      pixels: state.lastGeometry?.pixels ?? null,
    });
    const candidateModel = buildWdaCoordinateModel({
      epoch: cmd.epoch,
      framePath: ['main'],
      geometry: candidate,
    });
    // 帧绑定动作必须命中发布帧几何；租约绑定手动控制只依赖刚读取的实时窗口
    // 几何，不因预览帧失效而拒绝按键或坐标动作。
    if (!cmd.frame_independent && candidateModel.geometry_digest !== cmd.expected_geometry_digest) {
      // The screen geometry changed after the static frame was published: never fall back to old bounds.
      this.logger.log('debug', 'appium.act_stale_geometry', {
        adapter_id: APPIUM_ADAPTER_ID,
        action,
        reason: 'geometry_changed',
      });
      return this.notApplied('STALE_REF', '屏幕几何已变化，旧坐标不可继续使用', {
        reason: 'geometry_changed',
      });
    }
    if (
      (action === 'click' || action === 'swipe') &&
      (!candidate.usable || candidate.action_affine === null || candidate.action_bounds === null)
    ) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '当前 iOS 坐标系无法唯一映射到 Actions 坐标', {
        reason: 'coordinate_mapping_unavailable',
      });
    }
    state.lastGeometry = candidate;
    state.remoteAlive = true;

    switch (action) {
      case 'click':
        return this.actClick(state, cmd, ctx, candidate);
      case 'swipe':
        return this.actSwipe(state, cmd, ctx, candidate);
      case 'input':
        return this.actText(state, cmd, ctx, candidate, 'input');
      case 'set_text':
        return this.actText(state, cmd, ctx, candidate, 'set_text');
      case 'key':
        return this.actKey(state, cmd, ctx);
      case 'launch':
        return this.actLaunch(state, cmd, ctx);
      default:
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iOS Appium 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }
  }

  private async actClick(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: WdaCaptureGeometry,
  ): Promise<AdapterActOutcome> {
    const target = cmd.target;
    const count = cmd.params.count === 2 ? 2 : 1;
    let capturePoint: { x: number; y: number };
    if (target.kind === 'point') {
      const locator = target.locator;
      if (
        !locator ||
        locator.type !== 'point' ||
        !Number.isFinite(locator.x) ||
        !Number.isFinite(locator.y)
      ) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '缺少有效的点坐标', { reason: 'point_missing' });
      }
      if (locator.x < 0 || locator.y < 0 || locator.x >= geometry.width || locator.y >= geometry.height) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '点击坐标超出当前捕获空间', {
          reason: 'point_out_of_bounds',
        });
      }
      capturePoint = { x: locator.x, y: locator.y };
    } else {
      const live = await this.liveResolve(state, ctx, target, 'click', geometry);
      if (!live.ok) return live.outcome;
      // Click a point inside the freshly re-read element bounds (humanized random point
      // within the control when enabled), never the stale snapshot bounds directly.
      capturePoint = this.humanizeEnabled()
        ? humanizeClickPoint(live.node.bounds, {
            seed: humanizeSeed(cmd.cmd_id, 'click', target.node_id ?? ''),
            screen: { width: geometry.width, height: geometry.height },
          })
        : {
            x: live.node.bounds.x + live.node.bounds.w / 2,
            y: live.node.bounds.y + live.node.bounds.h / 2,
          };
      if (
        capturePoint.x < 0 ||
        capturePoint.y < 0 ||
        capturePoint.x >= geometry.width ||
        capturePoint.y >= geometry.height
      ) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '目标中心超出当前捕获空间', {
          reason: 'target_out_of_screen',
        });
      }
    }
    const mapped = mapWdaCapturePointToAction(geometry, capturePoint);
    if (mapped === null) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '动作坐标超出可映射范围', {
        reason: 'action_point_out_of_bounds',
      });
    }
    const pointerActions: Array<Record<string, unknown>> = [
      {
        type: 'pointerMove',
        duration: 0,
        origin: 'viewport',
        x: actionCoordinate(mapped.x),
        y: actionCoordinate(mapped.y),
      },
    ];
    for (let i = 0; i < count; i += 1) {
      pointerActions.push({ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 });
    }
    const body = {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: pointerActions,
        },
      ],
    };
    return this.dispatchOutcome(
      async () => {
        await this.http.requestJson(state.baseUrl, 'POST', `${this.sessionPath(state)}/actions`, {
          ctx,
          body,
        });
      },
      { count, pointer: 'touch' },
      { reason: 'action_rejected', message: '设备拒绝了点击动作' },
    );
  }

  private async actSwipe(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: WdaCaptureGeometry,
  ): Promise<AdapterActOutcome> {
    const from = cmd.params.from as { x: number; y: number };
    const to = cmd.params.to as { x: number; y: number };
    const durationMs = (cmd.params.duration_ms ?? 300) as number;
    for (const point of [from, to]) {
      if (point.x < 0 || point.y < 0 || point.x >= geometry.width || point.y >= geometry.height) {
        return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标超出当前捕获空间', {
          reason: 'coordinate_out_of_bounds',
        });
      }
    }
    const mappedFrom = mapWdaCapturePointToAction(geometry, from);
    const mappedTo = mapWdaCapturePointToAction(geometry, to);
    if (mappedFrom === null || mappedTo === null) {
      return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标超出可映射范围', {
        reason: 'action_point_out_of_bounds',
      });
    }
    let pointerActions: Array<Record<string, unknown>>;
    let humanizedPoints: Array<{ x: number; y: number }> | undefined;
    if (this.humanizeEnabled()) {
      // 人工化滑动：W3C 多段 pointerMove 沿贝塞尔弧线移动，替代单次直线 pointerMove。
      const points = humanizeSwipePath(from, to, {
        seed: humanizeSeed(cmd.cmd_id, 'swipe', cmd.target?.node_id ?? ''),
        screen: { width: geometry.width, height: geometry.height },
      });
      humanizedPoints = points;
      const mappedPoints: Array<{ x: number; y: number }> = [];
      for (const point of points) {
        const mapped = mapWdaCapturePointToAction(geometry, point);
        if (mapped === null) {
          return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标超出可映射范围', {
            reason: 'action_point_out_of_bounds',
          });
        }
        mappedPoints.push(mapped);
      }
      const start = mappedPoints[0]!;
      pointerActions = [
        {
          type: 'pointerMove',
          duration: 0,
          origin: 'viewport',
          x: actionCoordinate(start.x),
          y: actionCoordinate(start.y),
        },
        { type: 'pointerDown', button: 0 },
      ];
      const moves = Math.max(1, mappedPoints.length - 1);
      const baseDuration = Math.floor(durationMs / moves);
      let remainingDuration = durationMs;
      for (let index = 1; index <= moves; index += 1) {
        const point = mappedPoints[index]!;
        const duration = index === moves ? remainingDuration : baseDuration;
        remainingDuration -= duration;
        pointerActions.push({
          type: 'pointerMove',
          duration,
          origin: 'viewport',
          x: actionCoordinate(point.x),
          y: actionCoordinate(point.y),
        });
      }
      pointerActions.push({ type: 'pointerUp', button: 0 });
    } else {
      pointerActions = [
        {
          type: 'pointerMove',
          duration: 0,
          origin: 'viewport',
          x: actionCoordinate(mappedFrom.x),
          y: actionCoordinate(mappedFrom.y),
        },
        { type: 'pointerDown', button: 0 },
        {
          type: 'pointerMove',
          duration: durationMs,
          origin: 'viewport',
          x: actionCoordinate(mappedTo.x),
          y: actionCoordinate(mappedTo.y),
        },
        { type: 'pointerUp', button: 0 },
      ];
    }
    const body = {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: pointerActions,
        },
      ],
    };
    const outcome = await this.dispatchOutcome(
      async () => {
        await this.http.requestJson(state.baseUrl, 'POST', `${this.sessionPath(state)}/actions`, {
          ctx,
          body,
        });
      },
      { duration_ms: durationMs, pointer: 'touch' },
      { reason: 'action_rejected', message: '设备拒绝了滑动手势' },
    );
    // 人工化多点手势成功时回传捕获空间轨迹；仅两点或旧通道保持原结果结构。
    if (outcome.outcome === 'applied' && humanizedPoints !== undefined && humanizedPoints.length > 2) {
      return { ...outcome, swipe_path_capture: humanizedPoints };
    }
    return outcome;
  }

  /**
   * Re-read the live source, locate the element by the snapshot locator, require a unique
   * visible interactive match and verify that live bounds still match the bound snapshot
   * within tolerance. Any failure returns not_applied without sending any input.
   */
  private async liveResolve(
    state: SessionState,
    ctx: OperationContext,
    target: ActionCommandDispatch['target'],
    requirement: 'click' | 'input' | 'set_text',
    geometry: WdaCaptureGeometry,
  ): Promise<LiveResolveOk | LiveResolveFail> {
    const fail = (
      code: ErrorCode,
      message: string,
      details?: Record<string, SafeDetail>,
    ): LiveResolveFail => ({ ok: false, outcome: this.notApplied(code, message, details) });
    const locator: Locator | undefined = target.locator;
    if (locator === undefined)
      return fail('STALE_REF', '元素目标缺少 locator', { reason: 'locator_missing' });
    if (locator.type === 'ref')
      return fail('STALE_REF', 'ref 不能直接用于 WDA 实时复核', { reason: 'ref_not_live_resolvable' });
    if (locator.type === 'point')
      return fail('STALE_REF', '元素目标不能是点定位器', { reason: 'locator_invalid' });
    if (locator.type === 'css')
      return fail('CAPABILITY_UNSUPPORTED', 'iOS Appium 通道不支持 CSS 定位器', {
        reason: 'locator_not_supported',
      });
    const framePath = target.frame_path;
    if (framePath !== undefined && (framePath.length !== 1 || framePath[0] !== 'main')) {
      return fail('ELEMENT_NOT_FOUND', 'WDA 仅有主 frame', { reason: 'frame_not_found' });
    }
    const captured = target.bounds_capture;
    if (!isFiniteRect(captured))
      return fail('STALE_REF', '元素目标缺少有效 bounds_capture', { reason: 'bounds_missing' });
    if (geometry.window === null || geometry.width <= 0 || geometry.height <= 0) {
      return fail('COORDINATE_UNAVAILABLE', '窗口几何不可用，无法复核元素位置', {
        reason: 'window_rect_unavailable',
      });
    }
    let xml: string;
    try {
      const json = await this.http.requestJson(state.baseUrl, 'GET', `${this.sessionPath(state)}/source`, {
        ctx,
        max_bytes: Math.min(MAX_SOURCE_BYTES * 2 + 32 * 1024, 16 * 1024 * 1024),
      });
      const value = parseSourceValue(json);
      if (value === null) return fail('STALE_REF', '实时界面结构读取失败', { reason: 'live_redump_failed' });
      if (Buffer.byteLength(value, 'utf8') > MAX_SOURCE_BYTES) {
        return fail('ADAPTER_UNAVAILABLE', '实时界面结构超过大小上限', { reason: 'source_too_large' });
      }
      xml = value;
    } catch (error) {
      if (isCancelledError(error)) {
        return fail('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      const status = webDriverHttpStatus(error);
      return fail('ADAPTER_UNAVAILABLE', '实时界面结构读取失败', {
        reason: errorReason(error, 'live_source_failed'),
        ...(status !== null ? { http_status: status } : {}),
      });
    }
    if (ctx.signal.aborted) {
      return fail('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    let structure: RawStructure;
    try {
      structure = buildWdaStructure(xml, {
        capture_seq: 0,
        width: geometry.width,
        height: geometry.height,
        window: geometry.window,
        rotation: geometry.rotation,
        device_pixel_ratio: geometry.device_pixel_ratio,
        max_nodes: WDA_DEFAULT_MAX_NODES,
        ...(state.bundleId !== null ? { foreground_app: state.bundleId } : {}),
      });
    } catch {
      return fail('STALE_REF', '实时界面结构无法解析', { reason: 'live_redump_failed' });
    }
    const matches = findWdaNodes(structure.nodes, locator);
    if (matches.length === 0)
      return fail('ELEMENT_NOT_FOUND', '当前界面未找到匹配元素', { reason: 'not_found' });
    const visible = matches.filter((node) => node.visible);
    if (visible.length === 0)
      return fail('ELEMENT_NOT_FOUND', '匹配元素当前不可见', { reason: 'not_visible' });
    const interactive = visible.filter((node) => (requirement === 'click' ? node.clickable : node.inputable));
    if (interactive.length === 0)
      return fail('ELEMENT_NOT_FOUND', '匹配元素当前不可交互', { reason: 'not_interactive' });
    if (interactive.length > 1) {
      return fail('ELEMENT_NOT_FOUND', '定位器在当前界面匹配到多个可交互元素', {
        reason: 'ambiguous_match',
        match_count: interactive.length,
      });
    }
    const node = interactive[0]!;
    // §2.4.2 tolerance: max(1px, 10% of the snapshot's short side); bound to live center/size before dispatch.
    const tolerance = Math.max(1, 0.1 * Math.min(captured.w, captured.h));
    const capturedCx = captured.x + captured.w / 2;
    const capturedCy = captured.y + captured.h / 2;
    const liveCx = node.bounds.x + node.bounds.w / 2;
    const liveCy = node.bounds.y + node.bounds.h / 2;
    if (
      Math.abs(liveCx - capturedCx) > tolerance ||
      Math.abs(liveCy - capturedCy) > tolerance ||
      Math.abs(node.bounds.w - captured.w) > tolerance ||
      Math.abs(node.bounds.h - captured.h) > tolerance
    ) {
      return fail('STALE_REF', '匹配元素位置或尺寸已变化，超出容差', { reason: 'bounds_changed' });
    }
    return { ok: true, node };
  }

  private async actText(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: WdaCaptureGeometry,
    mode: 'input' | 'set_text',
  ): Promise<AdapterActOutcome> {
    const text = cmd.params.text as string;
    const textLength = textLengthOf(text);
    let liveNode: RawNode | null = null;
    if (cmd.target.kind === 'element') {
      const live = await this.liveResolve(state, ctx, cmd.target, mode, geometry);
      if (!live.ok) return live.outcome;
      liveNode = live.node;
    } else if (mode === 'set_text' || cmd.target.kind !== 'focus') {
      return this.notApplied(
        'INVALID_ARGUMENT',
        mode === 'set_text' ? 'set_text 需要元素目标' : 'input 需要元素目标或已有焦点',
        {
          reason: mode === 'set_text' ? 'set_text_requires_element' : 'input_target_invalid',
        },
      );
    }

    // W3C find element / active element only resolves the id; nothing has been typed yet.
    let elementId: string | null;
    try {
      const json =
        liveNode !== null
          ? await this.http.requestJson(state.baseUrl, 'POST', `${this.sessionPath(state)}/element`, {
              ctx,
              body: { using: 'xpath', value: liveNode.xpath },
            })
          : await this.http.requestJson(state.baseUrl, 'GET', `${this.sessionPath(state)}/element/active`, {
              ctx,
            });
      elementId = parseElementIdResponse(json);
    } catch (error) {
      if (isCancelledError(error)) {
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      return this.notApplied('INPUT_UNSUPPORTED', '当前会话无法定位可输入元素', {
        reason: 'wda_input_unavailable',
        text_length: textLength,
      });
    }
    if (elementId === null) {
      return this.notApplied('INPUT_UNSUPPORTED', '当前会话无法定位可输入元素', {
        reason: 'wda_input_unavailable',
        text_length: textLength,
      });
    }
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    const elementPath = `${this.sessionPath(state)}/element/${encodePathSegment(elementId)}`;
    const sendKeys = async (): Promise<void> => {
      await this.http.requestJson(state.baseUrl, 'POST', `${elementPath}/value`, {
        ctx,
        // W3C array of code points plus the legacy `text` field accepted by Appium/WDA.
        body: { text, value: Array.from(text) },
      });
    };

    if (mode === 'set_text') {
      try {
        await this.http.requestJson(state.baseUrl, 'POST', `${elementPath}/clear`, { ctx, body: {} });
      } catch (error) {
        if (isWebDriverRejected(error)) {
          // Clear was explicitly rejected: the field was not modified, so nothing was applied.
          return this.notApplied('INPUT_UNSUPPORTED', '设备拒绝了清空文本操作', {
            reason: 'wda_input_unavailable',
            text_length: textLength,
          });
        }
        // Transport uncertainty on clear: the field may or may not have been emptied.
        return this.uncertainOutcome('清空文本的结果不确定', 'dispatch_uncertain');
      }
      if (text.length === 0) return { outcome: 'applied', detail: { text_length: 0 } };
      // After a successful clear, any failure leaves the field partially modified and must be reported as uncertain.
      try {
        await sendKeys();
      } catch (error) {
        return this.uncertainOutcome(
          '文本输入结果不确定',
          isCancelledError(error) ? 'dispatch_cancelled' : 'dispatch_uncertain',
        );
      }
      return { outcome: 'applied', detail: { text_length: textLength } };
    }

    try {
      await sendKeys();
    } catch (error) {
      // sendKeys was already dispatched: even an error response cannot prove that zero characters
      // were typed (the driver may fail halfway), so the outcome is always uncertain, never "not_applied".
      return this.uncertainOutcome(
        '文本输入结果不确定',
        isCancelledError(error) ? 'dispatch_cancelled' : 'dispatch_uncertain',
      );
    }
    return { outcome: 'applied', detail: { text_length: textLength } };
  }

  private async actKey(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const key = cmd.params.key as string;
    const value = KEY_ACTION_VALUES[key]!;
    const body = {
      actions: [
        {
          type: 'key',
          id: 'keyboard',
          actions: [
            { type: 'keyDown', value },
            { type: 'keyUp', value },
          ],
        },
      ],
    };
    return this.dispatchOutcome(
      async () => {
        await this.http.requestJson(state.baseUrl, 'POST', `${this.sessionPath(state)}/actions`, {
          ctx,
          body,
        });
      },
      { key },
      { reason: 'action_rejected', message: '设备拒绝了按键动作' },
    );
  }

  private async actLaunch(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const pkg = cmd.params.package as string;
    return this.dispatchOutcome(
      async () => {
        await this.http.requestJson(state.baseUrl, 'POST', `${this.sessionPath(state)}/execute/sync`, {
          ctx,
          body: { script: 'mobile: activateApp', args: [{ bundleId: pkg }] },
        });
      },
      { package: pkg },
      { reason: 'launch_failed', message: '设备未接受 activateApp' },
    );
  }

  // -------------------------------------------------------------------------
  // Metrics / health
  // -------------------------------------------------------------------------

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    const state = this.sessions.get(req.session_id);
    if (state === undefined || state.closed || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS Appium 会话不存在或已关闭', {
        retryable: false,
        details: {
          reason: this.disposed
            ? 'disposed'
            : state?.closed === true
              ? 'session_closed'
              : 'session_not_found',
        },
      });
    }
    const capturedAt = this.clock.wall_now_ms();
    const unavailable = ['battery_pct', 'app.mem_bytes', 'app.cpu_pct'];
    if (ctx.signal.aborted || req.signal?.aborted === true) {
      throw new AutomationError('CANCELLED', '指标采集已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    if (!state.capabilities.includes('metrics'))
      return { captured_at_ms: capturedAt, items: [], unavailable };
    const combinedSignal =
      req.signal !== undefined && req.signal !== ctx.signal
        ? AbortSignal.any([ctx.signal, req.signal])
        : ctx.signal;
    try {
      // Limited metrics: only battery level is commonly exposed by the XCUITest driver.
      const json = await this.http.requestJson(
        state.baseUrl,
        'POST',
        `${this.sessionPath(state)}/execute/sync`,
        {
          ctx,
          signal: combinedSignal,
          timeout_ms: METRICS_TIMEOUT_MS,
          body: { script: 'mobile: batteryInfo', args: [] },
        },
      );
      if (signalAborted(ctx.signal) || signalAborted(req.signal)) {
        throw new AutomationError('CANCELLED', '指标采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const value = webDriverValue(json);
      let level: number | null = null;
      if (typeof value === 'object' && value !== null) {
        const record = value as Record<string, unknown>;
        if (typeof record.level === 'number' && Number.isFinite(record.level)) level = record.level;
      }
      if (level === null) return { captured_at_ms: capturedAt, items: [], unavailable };
      const pct = level <= 1 ? level * 100 : level;
      if (!(pct >= 0 && pct <= 100)) return { captured_at_ms: capturedAt, items: [], unavailable };
      return {
        captured_at_ms: capturedAt,
        items: [
          {
            name: 'battery_pct',
            value: Math.round(pct * 100) / 100,
            unit: 'pct',
            source: 'adapter',
          },
        ],
        unavailable: ['app.mem_bytes', 'app.cpu_pct'],
      };
    } catch (error) {
      if (isCancelledError(error)) throw error;
      if (isWebDriverRejected(error)) {
        // Driver does not implement `mobile: batteryInfo`: degrade to "unavailable" instead of failing capture.
        return { captured_at_ms: capturedAt, items: [], unavailable };
      }
      // Transport-level failure indicates the session/service is unreachable.
      state.remoteAlive = false;
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iOS 指标查询失败：会话连接不可用', {
        retryable: true,
        details: { reason: 'metrics_connection_failed' },
      });
    }
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.clock.wall_now_ms();
    const base = (available: boolean, connected: boolean, detail: string): AdapterHealth => ({
      available,
      connected,
      // Appium/WDA is an external service: this adapter never owns a process for it.
      owned_processes: [],
      detail,
      sampled_at_ms: sampledAt,
    });
    if (this.disposed) return base(false, false, 'disposed');
    if (!this.config.targets.ios.enabled) return base(false, false, 'ios_disabled');
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.session !== session || state.closed) {
      const closed = state?.closed === true || this.closedSessionIds.has(session.session_id);
      return base(true, false, closed ? 'session_closed' : 'session_not_found');
    }
    if (ctx.signal.aborted) return base(true, false, 'cancelled');
    try {
      const json = await this.http.requestJson(state.baseUrl, 'GET', '/status', {
        ctx,
        timeout_ms: HEALTH_TIMEOUT_MS,
        max_bytes: MAX_STATUS_RESPONSE_BYTES,
      });
      const info = parseAppiumStatus(json, state.source);
      if (info !== null && info.ready) {
        state.remoteAlive = true;
        return base(true, true, 'ready');
      }
      state.remoteAlive = false;
      return base(true, false, 'not_ready');
    } catch (error) {
      state.remoteAlive = false;
      // Health never throws; only a short safe reason token is surfaced.
      const reason = errorReason(error, 'status_failed');
      return base(true, false, `status_failed:${reason}`);
    }
  }
}

/** Factory used by the composition root: disabled by default, no third-party dependency. */
export function createAppiumAdapter(
  config: ResolvedConfig,
  host: HostPorts,
  transport?: AppiumHttpTransport,
): AppiumAdapter {
  return new AppiumAdapter({ config, host, ...(transport !== undefined ? { transport } : {}) });
}
