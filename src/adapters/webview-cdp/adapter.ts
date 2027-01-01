import { Buffer } from 'node:buffer';
import { runtimeSafetyFor } from '../../core/runtime-safety.js';
import {
  DISCOVERY_CACHE_TTL_MS,
  MAX_CAPTURE_PIXELS,
  PLUGIN_VERSION,
  VALID_PACKAGE,
} from '../../contracts/constants.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import {
  AutomationError,
  isAutomationError,
  type ErrorCode,
  type SafeDetail,
  type SafeError,
} from '../../contracts/errors.js';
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
  CoordinateModel,
  OpenSessionRequest,
  OperationContext,
  RawCapture,
  RawImage,
  RawNode,
  RawStructure,
} from '../../contracts/raw.js';
import type {
  CapabilityName,
  FramePath,
  MetricsRequest,
  Rect,
  TargetDescriptor,
} from '../../contracts/types.js';
import { sha256Hex } from '../../core/canonical.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { imageDimensions } from '../../core/image-codec.js';
import { humanizeClickPoint, humanizeSeed, humanizeSwipePath } from '../../core/humanize.js';
import { Redactor } from '../../core/redactor.js';
import type { HostPorts } from '../../ports/core.js';
import {
  mapCapturePointToScreen,
  parseAdbDevices,
  parseForwardListForSocket,
  parseForwardPort,
  parsePidOf,
  parsePsForPackage,
  parsePsProcesses,
  parseUnixSockets,
  parseWebViewWindows,
  runAdb,
  runAdbCleanup,
  runAdbSerial,
  webviewSocketCandidates,
  webviewSocketPids,
} from './adb.js';
import {
  buildCdpPageUrl,
  CdpClient,
  webSocketTransportFactory,
  type CdpEvent,
  type CdpTransport,
  type CdpTransportFactory,
} from './cdp-client.js';
import {
  CARET_TO_END_SOURCE,
  LIGHTWEIGHT_PROBE_SOURCE,
  parseScriptJson,
  STATIC_SERIALIZER_SOURCE,
} from './serializer.js';
import {
  buildCoordinateModel,
  buildRawStructure,
  centerDistance,
  computeFrameOffsets,
  computeGeometryDigest,
  computeSnapshotToken,
  findFrameIndex,
  flattenFrameTree,
  FrameTreeError,
  liveBoundsTolerance,
  matchLocatorInFrame,
  normalizeProbePayload,
  type FrameTreeInfo,
  type Offset,
  type ProbeSample,
  type ViewportSample,
} from './structure.js';

export const WEBVIEW_CDP_ADAPTER_ID = 'android-webview-cdp';
export const WEBVIEW_CDP_KIND = 'webview' as const;
export const WEBVIEW_CDP_TRANSPORT = 'cdp' as const;
export const WEBVIEW_CDP_ADAPTER_VERSION = PLUGIN_VERSION;

/** Adapter-wide capability declaration. launch/install/uninstall/home/back are never declared. */
export const WEBVIEW_CDP_CAPABILITIES: readonly CapabilityName[] = sortedCapabilities([
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'frame_tree',
  'navigate',
  'url',
  'with_origin',
  'foreground_app',
  'coordinate_transform',
  'metrics',
  'perf_metrics',
  'webview_cdp',
  'aria',
]);

function sortedCapabilities(capabilities: readonly CapabilityName[]): CapabilityName[] {
  return [...new Set(capabilities)].sort();
}

const JSON_LIST_TIMEOUT_MS = 1_500;
const DISCOVERY_TTL_MS = Math.min(5_000, DISCOVERY_CACHE_TTL_MS);
const UIAUTOMATOR_DUMP_PATH = '/data/local/tmp/dsh-auto-webview-window.xml';
const DEVTOOLS_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const CAPTURE_CONTEXT_LIMIT = 16;
const UTF8_DECODER = new TextDecoder();

export interface WebViewCdpAdapterOptions {
  config: ResolvedConfig;
  host: HostPorts;
  transportFactory?: CdpTransportFactory;
}

/** Pure target-id helpers (exported for tests and diagnostics). */
export function buildWebViewTargetId(
  serial: string,
  pid: number,
  socket: string,
  devtoolsId: string,
): string {
  return `webview-${sha256Hex(`${serial}:${pid}:${socket}:${devtoolsId}`).slice(0, 12)}`;
}

export function buildWebViewUnavailableTargetId(serial: string, packageName: string): string {
  return `webview-unavailable-${sha256Hex(`${serial}:${packageName}`).slice(0, 12)}`;
}

export interface UrlClassification {
  allowed: boolean;
  origin?: string;
  reason?: 'invalid_url' | 'scheme_not_allowed' | 'url_credentials_not_allowed' | 'origin_not_allowed';
}

function classifyHttpUrl(
  rawUrl: string,
  config: ResolvedConfig,
  allowAboutBlank: boolean,
): UrlClassification {
  if (allowAboutBlank && rawUrl === 'about:blank') return { allowed: true };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { allowed: false, reason: 'scheme_not_allowed' };
  const origin = url.origin;
  if (url.username !== '' || url.password !== '') {
    return { allowed: false, origin, reason: 'url_credentials_not_allowed' };
  }
  if (!runtimeSafetyFor(config).isOriginAllowed(rawUrl)) {
    return { allowed: false, origin, reason: 'origin_not_allowed' };
  }
  return { allowed: true, origin };
}

/** Discovery classification for a WebView page: http(s) allowed origins plus about:blank. */
export function classifyWebViewUrl(rawUrl: string, config: ResolvedConfig): UrlClassification {
  return classifyHttpUrl(rawUrl, config, true);
}

/** Navigate classification: only http/https, no userinfo, origin in allowed_origins. */
export function classifyNavigationUrl(rawUrl: string, config: ResolvedConfig): UrlClassification {
  return classifyHttpUrl(rawUrl, config, false);
}

/** Fetch document-request guard: allowed origins plus about:blank / about:srcdoc frames. */
export function classifyDocumentRequest(rawUrl: string, config: ResolvedConfig): UrlClassification {
  if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') return { allowed: true };
  return classifyHttpUrl(rawUrl, config, false);
}

export interface DevToolsEntry {
  devtoolsId: string;
  type: 'page' | 'webview';
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

/**
 * Parses /json/list strictly. Only page/webview entries with a safe id and a
 * string URL are kept. webSocketDebuggerUrl is retained as inert metadata and
 * is never used to open a connection.
 */
export function parseDevToolsEntries(body: string): DevToolsEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: DevToolsEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type !== 'page' && obj.type !== 'webview') continue;
    const id = obj.id;
    const url = obj.url;
    if (typeof id !== 'string' || !DEVTOOLS_ID_PATTERN.test(id)) continue;
    if (typeof url !== 'string') continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const entry: DevToolsEntry = { devtoolsId: id, type: obj.type, url: url.slice(0, 8192) };
    if (typeof obj.title === 'string') entry.title = obj.title.slice(0, 256);
    if (typeof obj.webSocketDebuggerUrl === 'string')
      entry.webSocketDebuggerUrl = obj.webSocketDebuggerUrl.slice(0, 2048);
    entries.push(entry);
  }
  return entries;
}

/** True for a secure loopback endpoint (`ws://127.0.0.1:<port>/devtools/page/<id>`). */
export function isLoopbackCdpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'ws:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

interface DiscoveredTarget {
  descriptor: TargetDescriptor;
  serial: string;
  packageName: string;
  pid: number;
  socket: string;
  devtoolsId: string;
  webSocketDebuggerUrl?: string;
  discoveredAtMonoMs: number;
  expiresAtMonoMs: number;
}

interface DiscoveryCacheEntry {
  expiresAtMonoMs: number;
  descriptors: TargetDescriptor[];
}

interface OwnedForward {
  port: number;
  serial: string;
  socket: string;
  kind: 'discovery' | 'session';
  sessionId?: string;
  createdAtMonoMs: number;
  released: boolean;
  releasePromise?: Promise<void>;
}

interface CaptureContext {
  digest: string;
  epoch: string;
  captureWidth: number;
  captureHeight: number;
  scaleX: number;
  scaleY: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  actionAvailable: boolean;
  frames: FrameTreeInfo[];
  offsets: Array<Offset | null>;
  viewports: Array<ViewportSample | null>;
}

interface InternalSession {
  adapter_id: string;
  target_id: string;
  session_id: string;
  kind: 'webview';
  serial: string;
  packageName: string;
  pid: number;
  socket: string;
  devtoolsId: string;
  target: TargetDescriptor;
  localPort: number;
  client: CdpClient;
  transport: CdpTransport;
  forward: OwnedForward;
  closed: boolean;
  attachComplete: boolean;
  disconnectReason?: string;
  generation: number;
  frameWorlds: Map<string, number>;
  capabilities: CapabilityName[];
  degradedCapabilities: CapabilityName[];
  fetchEnabled: boolean;
  performanceAvailable: boolean;
  lastEpoch?: string;
  lastCaptureContext: CaptureContext | undefined;
  captureContexts: Map<string, CaptureContext>;
  consecutiveErrors: number;
  blockedNavigations: number;
  openedAtMonoMs: number;
  lastAdbInputLatencyMs?: number;
}

interface LiveState {
  frames: FrameTreeInfo[];
  samples: Array<ProbeSample | null>;
  offsets: Array<Offset | null>;
  generation: number;
}

interface Screenshot {
  bytes: Uint8Array;
  width: number;
  height: number;
}

interface BuiltCaptureArtifacts {
  structure: RawStructure;
  geometryDigest: string;
  coordinateModel: CoordinateModel;
  scaleX: number;
  scaleY: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
}

interface DispatchState {
  sent: boolean;
  succeeded: number;
}

type AttemptFailureReason = 'token_changed' | 'hash_changed' | 'span_exceeded' | 'unsupported';

const KEY_TABLE: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
};

const PAGE_METRIC_DEFS: ReadonlyArray<{
  cdp: string;
  name: string;
  unit: 'count' | 'ms' | 'pct' | 'bytes' | 'fps' | 'ratio';
  scale: number;
}> = [
  { cdp: 'JSHeapUsedSize', name: 'page.js_heap_used_bytes', unit: 'bytes', scale: 1 },
  { cdp: 'LayoutCount', name: 'page.layout_count', unit: 'count', scale: 1 },
  { cdp: 'LayoutDuration', name: 'page.layout_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'RecalcStyleCount', name: 'page.recalc_style_count', unit: 'count', scale: 1 },
  { cdp: 'RecalcStyleDuration', name: 'page.recalc_style_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'ScriptDuration', name: 'page.script_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'TaskDuration', name: 'page.task_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'Nodes', name: 'page.nodes', unit: 'count', scale: 1 },
  { cdp: 'Documents', name: 'page.documents', unit: 'count', scale: 1 },
  { cdp: 'JSEventListeners', name: 'page.js_event_listeners', unit: 'count', scale: 1 },
];

const ALL_METRIC_NAMES = PAGE_METRIC_DEFS.map((def) => def.name);

function cloneDescriptor(descriptor: TargetDescriptor): TargetDescriptor {
  const clone: TargetDescriptor = {
    target_id: descriptor.target_id,
    kind: descriptor.kind,
    transport: descriptor.transport,
    status: descriptor.status,
    capabilities: [...descriptor.capabilities],
    scope: { ...descriptor.scope },
  };
  if (descriptor.display_name !== undefined) clone.display_name = descriptor.display_name;
  if (descriptor.endpoint_hint !== undefined) clone.endpoint_hint = descriptor.endpoint_hint;
  if (descriptor.metadata !== undefined) clone.metadata = { ...descriptor.metadata };
  if (descriptor.unavailable_reason !== undefined)
    clone.unavailable_reason = structuredClone(descriptor.unavailable_reason);
  return clone;
}

function errorReason(error: AutomationError): string {
  const reason = error.safe.details?.reason;
  return typeof reason === 'string' ? reason : error.safe.code;
}

/**
 * Android WebView CDP adapter. Real CDP over a loopback-only adb forward, with
 * DOM/ARIA serialization in per-frame isolated worlds, verified capture pairing
 * (cdp-dom-recheck), live geometry/locator re-checks before input, Fetch-based
 * navigation origin enforcement, optional ADB touch fallback, and strict
 * ownership/cleanup of forwards and WebSocket connections.
 */
export class WebViewCdpAdapter implements AdapterPort {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = WEBVIEW_CDP_ADAPTER_ID;
  readonly kind = WEBVIEW_CDP_KIND;
  readonly transport = WEBVIEW_CDP_TRANSPORT;

  private readonly config: ResolvedConfig;
  private readonly host: HostPorts;
  private readonly transportFactory: CdpTransportFactory;
  private readonly redactor: Redactor;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly targets = new Map<string, DiscoveredTarget>();
  private readonly discoveryCache = new Map<string, DiscoveryCacheEntry>();
  private readonly devtoolsCache = new Map<
    string,
    { expiresAtMonoMs: number; entries: DevToolsEntry[]; port: number }
  >();
  private readonly ownedForwards = new Map<number, OwnedForward>();
  private readonly discoveryForwards = new Map<number, OwnedForward>();

  constructor(options: WebViewCdpAdapterOptions) {
    this.config = options.config;
    this.host = options.host;
    this.transportFactory = options.transportFactory ?? webSocketTransportFactory;
    this.redactor = new Redactor({
      policyVersion: options.config.derived.redaction_policy_version,
      patterns: options.config.safety.sensitive_patterns.map((entry) => ({ ...entry })),
    });
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  private nowMono(): number {
    return this.host.clock.mono_now_ms();
  }

  private nowWall(): number {
    return this.host.clock.wall_now_ms();
  }

  private remainingMs(ctx: OperationContext): number {
    return Math.max(0, ctx.deadline.mono_deadline_ms - this.host.clock.mono_now_ms());
  }

  /** 等待到指定单调时刻；取消信号触发时提前结束，由调用方按取消语义收尾。 */
  private waitUntilMono(targetMono: number, ctx: OperationContext): Promise<void> {
    const delay = targetMono - this.host.clock.mono_now_ms();
    if (delay <= 0 || ctx.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer: { cancel: () => void } | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        ctx.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        timer?.cancel();
        finish();
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      timer = this.host.clock.setTimeout(() => finish(), delay);
    });
  }

  private throwIfAborted(ctx: OperationContext): void {
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '操作已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined>,
  ): void {
    try {
      this.host.logger.log(level, event, fields);
    } catch {
      // Logging is observational only; a logger failure must not break adapter semantics.
    }
  }

  private notApplied(
    code: ErrorCode,
    message: string,
    details: Record<string, SafeDetail> = {},
  ): AdapterActOutcome {
    return {
      outcome: 'not_applied',
      error: new AutomationError(code, message, { retryable: false, details }).safe,
    };
  }

  private notAppliedError(error: SafeError): AdapterActOutcome {
    return { outcome: 'not_applied', error: error };
  }

  private unknownFrom(error: SafeError): AdapterActOutcome {
    return { outcome: 'unknown', error: error };
  }

  // -------------------------------------------------------------------------
  // probe / discovery
  // -------------------------------------------------------------------------

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const capabilities = sortedCapabilities(WEBVIEW_CDP_CAPABILITIES);
    const base = {
      adapter_id: this.adapter_id,
      kind: this.kind,
      adapter_version: WEBVIEW_CDP_ADAPTER_VERSION,
      capabilities,
      probed_at_ms: this.nowWall(),
      declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
    };
    if (!this.config.targets.android.webview_cdp) {
      return {
        ...base,
        available: false,
        unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', 'WebView CDP 目标通道未启用', {
          retryable: false,
          details: { reason: 'webview_disabled' },
        }).safe,
      };
    }
    let adbOk: boolean;
    try {
      adbOk = await this.checkAdb(ctx);
    } catch (error) {
      // Cancellation is not an availability verdict: propagate it so callers stop.
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      adbOk = false;
    }
    if (!adbOk) {
      return {
        ...base,
        available: false,
        unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 不可用，无法探测 WebView', {
          retryable: true,
          details: { reason: 'adb_unavailable' },
        }).safe,
      };
    }
    return { ...base, available: true };
  }

  private async checkAdb(ctx: OperationContext): Promise<boolean> {
    try {
      const timeout = Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1));
      const result = await runAdb(this.host, this.config, ['version'], {
        signal: ctx.signal,
        timeoutMs: timeout,
        maxBytes: 16 * 1024,
      });
      return result.code === 0 && /Android Debug Bridge|adb/i.test(`${result.stdout}\n${result.stderr}`);
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      return false;
    }
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (!this.config.targets.android.webview_cdp) return [];
    this.throwIfAborted(ctx);
    this.sweepExpiredDiscoveryForwards();
    let devices;
    try {
      devices = await this.listDevices(ctx);
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 不可用，无法发现 WebView', {
        retryable: true,
        details: { reason: 'adb_unavailable' },
      });
    }
    const serials = devices.filter((device) => device.state === 'device').map((device) => device.serial);
    if (serials.length === 0) return [];
    const safety = runtimeSafetyFor(this.config);
    const whitelistConfigured = safety.hasPackageWhitelist('android');
    const packages = safety.allowedAndroidPackages();
    // 显式白名单存在但全部被黑名单覆盖时仍无可用包；白名单为空表示无限制，
    // 走下面的 socket/ps 发现路径，而不是误判为“没有允许的包”。
    if (whitelistConfigured && packages.length === 0) return [];
    const descriptors: TargetDescriptor[] = [];
    const seen = new Set<string>();
    const addFound = (found: readonly TargetDescriptor[]): void => {
      for (const descriptor of found) {
        if (seen.has(descriptor.target_id)) continue;
        seen.add(descriptor.target_id);
        descriptors.push(cloneDescriptor(descriptor));
      }
    };
    for (const serial of serials) {
      if (whitelistConfigured) {
        // 同一轮白名单发现按 serial 复用 `/proc/net/unix` 与 `ps -A`：
        // pidof 不可用或大量包需要时，避免每个包重复执行相同的设备命令。
        let socketsPromise: Promise<string[]> | undefined;
        let psPromise: Promise<Array<{ pid: number; name: string }> | null> | undefined;
        const loadSockets = (): Promise<string[]> =>
          (socketsPromise ??= this.readUnixSockets(serial, ctx).then((value) => value ?? []));
        const loadPsProcesses = (): Promise<Array<{ pid: number; name: string }> | null> =>
          (psPromise ??= this.readPsProcesses(serial, ctx));
        for (const packageName of packages) {
          this.throwIfAborted(ctx);
          addFound(
            await this.discoverPackage(serial, packageName, ctx, {
              loadSockets,
              loadPsProcesses,
            }),
          );
        }
        continue;
      }
      // 无限制发现的 socket/ps 结果也按 serial 缓存一个短 TTL：重复的
      // auto_targets / 工作台刷新在 TTL 内不再额外执行 cat /proc/net/unix 与
      // ps -A。若缓存里的包已被新黑名单拒绝，则跳过缓存重新发现以立即收敛。
      const cacheKey = `${serial}\u0000*`;
      const now = this.nowMono();
      const cached = this.discoveryCache.get(cacheKey);
      if (cached && cached.expiresAtMonoMs > now) {
        const allowedCached = cached.descriptors.filter((descriptor) => {
          const packageName = descriptor.scope.package ?? descriptor.metadata?.package;
          return (
            typeof packageName === 'string' &&
            safety.isPackageAllowed('android', packageName) &&
            this.cachedDescriptorPolicyValid(descriptor)
          );
        });
        const complete = allowedCached.every(
          (descriptor) => descriptor.status !== 'ready' || this.targets.has(descriptor.target_id),
        );
        if (allowedCached.length === cached.descriptors.length && complete) {
          for (const descriptor of allowedCached) {
            const record = this.targets.get(descriptor.target_id);
            if (record) record.expiresAtMonoMs = cached.expiresAtMonoMs;
          }
          addFound(allowedCached);
          continue;
        }
      }
      // 无限制发现不枚举全部已安装包：先读取抽象 socket，仅对实际持有
      // webview_devtools_remote_<pid> 的运行进程查询其包名并建立候选。
      const sockets = await this.readUnixSockets(serial, ctx);
      if (sockets === null) continue;
      const socketPids = webviewSocketPids(sockets);
      let processes: Array<{ pid: number; name: string }> = [];
      if (socketPids.length > 0) {
        const parsed = await this.readPsProcesses(serial, ctx);
        if (parsed === null) continue;
        processes = parsed;
      }
      const nameByPid = new Map(processes.map((entry) => [entry.pid, entry.name]));
      const candidates = new Map<string, number[]>();
      for (const pid of socketPids) {
        const rawName = nameByPid.get(pid);
        if (rawName === undefined) continue;
        // 次级进程名形如 `pkg:remote`/`pkg:sandboxed_process`，归属宿主包名
        // 后再做包名校验与黑名单判断，避免无限制发现漏掉多进程 WebView。
        const packageName = this.packageNameOfProcess(rawName);
        if (!VALID_PACKAGE.test(packageName)) continue;
        // 无限制模式下仍遵守黑名单优先与显式白名单为空的前置条件。
        if (!safety.isPackageAllowed('android', packageName)) continue;
        const list = candidates.get(packageName) ?? [];
        list.push(pid);
        candidates.set(packageName, list);
      }
      const serialDescriptors: TargetDescriptor[] = [];
      for (const packageName of [...candidates.keys()].sort((a, b) => a.localeCompare(b))) {
        this.throwIfAborted(ctx);
        const found = await this.discoverPackage(serial, packageName, ctx, {
          sockets,
          knownPids: candidates.get(packageName)!,
        });
        serialDescriptors.push(...found);
      }
      // socket 与进程表均成功读取时，该 serial 的候选集合是完整的；移除已经
      // 消失的旧记录，避免无限制模式下已关闭的 WebView 仍作为 ready 目标残留。
      const currentIds = new Set(serialDescriptors.map((descriptor) => descriptor.target_id));
      for (const [targetId, entry] of [...this.targets]) {
        if (entry.serial === serial && !currentIds.has(targetId)) this.targets.delete(targetId);
      }
      const expiresAtMonoMs = this.nowMono() + DISCOVERY_TTL_MS;
      for (const descriptor of serialDescriptors) {
        const record = this.targets.get(descriptor.target_id);
        if (record) record.expiresAtMonoMs = expiresAtMonoMs;
      }
      this.discoveryCache.set(cacheKey, {
        expiresAtMonoMs,
        descriptors: serialDescriptors.map(cloneDescriptor),
      });
      addFound(serialDescriptors);
    }
    return descriptors;
  }

  private async listDevices(ctx: OperationContext) {
    const timeout = Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1));
    const result = await runAdb(this.host, this.config, ['devices'], {
      signal: ctx.signal,
      timeoutMs: timeout,
      maxBytes: 64 * 1024,
    });
    if (result.code !== 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 设备列表不可用', {
        details: { reason: 'adb_unavailable' },
      });
    }
    return parseAdbDevices(result.stdout);
  }

  private async discoverPackage(
    serial: string,
    packageName: string,
    ctx: OperationContext,
    options: {
      bypassPackageCache?: boolean;
      sockets?: string[];
      knownPids?: number[];
      loadSockets?: () => Promise<string[]>;
      loadPsProcesses?: () => Promise<Array<{ pid: number; name: string }> | null>;
    } = {},
  ): Promise<TargetDescriptor[]> {
    const cacheKey = `${serial}\u0000${packageName}`;
    const now = this.nowMono();
    const cached = this.discoveryCache.get(cacheKey);
    if (!options.bypassPackageCache && cached && cached.expiresAtMonoMs > now) {
      // The package cache is only reusable while every ready entry still has its internal target record.
      const complete = cached.descriptors.every(
        (d) => (d.status !== 'ready' || this.targets.has(d.target_id)) && this.cachedDescriptorPolicyValid(d),
      );
      if (complete) {
        for (const d of cached.descriptors) {
          const record = this.targets.get(d.target_id);
          if (record) record.expiresAtMonoMs = cached.expiresAtMonoMs;
        }
        return cached.descriptors.map(cloneDescriptor);
      }
    }
    // Records for this device/package that predate this discovery round become stale if the
    // target is no longer listed; a later attach must re-discover instead of trusting them.
    const previousIds = [...this.targets.values()]
      .filter((entry) => entry.serial === serial && entry.packageName === packageName)
      .map((entry) => entry.descriptor.target_id);
    const pids =
      options.knownPids ?? (await this.findPids(serial, packageName, ctx, options.loadPsProcesses));
    let descriptors: TargetDescriptor[] = [];
    if (pids.length > 0) {
      const sockets =
        options.sockets ??
        (options.loadSockets
          ? await options.loadSockets()
          : ((await this.readUnixSockets(serial, ctx)) ?? []));
      const byPid = pids.map((pid) => ({ pid, sockets: webviewSocketCandidates(sockets, pid) }));
      const anySocket = byPid.some((entry) => entry.sockets.length > 0);
      if (!anySocket) {
        descriptors = [this.unavailableDescriptor(serial, packageName, pids[0]!, 'socket_not_found')];
      } else {
        for (const entry of byPid) {
          for (const socket of entry.sockets) {
            this.throwIfAborted(ctx);
            const queried = await this.queryDevTools(serial, packageName, entry.pid, socket, ctx);
            if (!queried) continue;
            for (const devtools of queried.entries) {
              const built = this.buildDiscoveredTarget(
                serial,
                packageName,
                entry.pid,
                socket,
                devtools,
                queried.port,
              );
              descriptors.push(built.descriptor);
              this.targets.set(built.descriptor.target_id, built);
            }
          }
        }
        // A socket exists but lists no page/webview (or every /json/list call failed):
        // surface one stable unavailable candidate so attach can return a dedicated error.
        if (!descriptors.some((d) => d.status !== 'unavailable')) {
          descriptors = [this.unavailableDescriptor(serial, packageName, pids[0]!, 'debug_not_enabled')];
        }
      }
    }
    const expiresAtMonoMs = this.nowMono() + DISCOVERY_TTL_MS;
    const currentIds = new Set(descriptors.map((d) => d.target_id));
    for (const previousId of previousIds) {
      if (!currentIds.has(previousId)) this.targets.delete(previousId);
    }
    for (const d of descriptors) {
      const record = this.targets.get(d.target_id);
      if (record) record.expiresAtMonoMs = expiresAtMonoMs;
      d.capabilities = sortedCapabilities(d.capabilities);
    }
    this.discoveryCache.set(cacheKey, { expiresAtMonoMs, descriptors: descriptors.map(cloneDescriptor) });
    return descriptors.map(cloneDescriptor);
  }

  private async findPids(
    serial: string,
    packageName: string,
    ctx: OperationContext,
    loadPsProcesses?: () => Promise<Array<{ pid: number; name: string }> | null>,
  ): Promise<number[]> {
    const timeout = Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1));
    let pidOfError: AutomationError | null = null;
    try {
      const result = await runAdbSerial(this.host, this.config, serial, ['shell', 'pidof', packageName], {
        signal: ctx.signal,
        timeoutMs: timeout,
        maxBytes: 32 * 1024,
      });
      if (result.code === 0) {
        const pids = parsePidOf(result.stdout);
        if (pids.length > 0) return pids;
      }
    } catch (error) {
      if (isAutomationError(error)) {
        if (error.safe.code === 'CANCELLED') throw error;
        pidOfError = error;
      }
    }
    // ps -A fallback with exact package-name whitelist matching (no substring matches).
    try {
      if (loadPsProcesses !== undefined) {
        const processes = await loadPsProcesses();
        if (processes !== null) {
          return processes
            .filter((entry) => entry.name === packageName)
            .map((entry) => entry.pid)
            .sort((a, b) => a - b);
        }
      } else {
        const ps = await runAdbSerial(this.host, this.config, serial, ['shell', 'ps', '-A'], {
          signal: ctx.signal,
          timeoutMs: Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1)),
          maxBytes: 256 * 1024,
        });
        if (ps.code === 0) return parsePsForPackage(ps.stdout, packageName);
      }
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      if (isAutomationError(error) && error.safe.code === 'ADAPTER_UNAVAILABLE') throw error;
    }
    if (pidOfError && pidOfError.safe.code === 'ADAPTER_UNAVAILABLE') throw pidOfError;
    return [];
  }

  private async readUnixSockets(serial: string, ctx: OperationContext): Promise<string[] | null> {
    try {
      const result = await runAdbSerial(this.host, this.config, serial, ['shell', 'cat', '/proc/net/unix'], {
        signal: ctx.signal,
        timeoutMs: Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1)),
        maxBytes: 256 * 1024,
      });
      if (result.code !== 0) {
        this.log('debug', 'webview_cdp.unix_sockets_unavailable', { reason: 'nonzero_exit' });
        return null;
      }
      return parseUnixSockets(result.stdout);
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      this.log('debug', 'webview_cdp.unix_sockets_unavailable', { reason: 'adb_error' });
      return null;
    }
  }

  /**
   * Unrestricted discovery helper: one `ps -A` read maps WebView socket PIDs to
   * running package names. Returns null when the device command fails so the
   * caller can retain existing records until a later successful round.
   */
  private async readPsProcesses(
    serial: string,
    ctx: OperationContext,
  ): Promise<Array<{ pid: number; name: string }> | null> {
    try {
      const result = await runAdbSerial(this.host, this.config, serial, ['shell', 'ps', '-A'], {
        signal: ctx.signal,
        timeoutMs: Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1)),
        maxBytes: 256 * 1024,
      });
      if (result.code !== 0) {
        this.log('debug', 'webview_cdp.ps_unavailable', { reason: 'nonzero_exit' });
        return null;
      }
      return parsePsProcesses(result.stdout);
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      this.log('debug', 'webview_cdp.ps_unavailable', { reason: 'adb_error' });
      return null;
    }
  }

  /** `pkg:remote`/`pkg:sandboxed_process` 归属宿主包名；普通包名原样返回。 */
  private packageNameOfProcess(rawName: string): string {
    const separator = rawName.indexOf(':');
    return separator > 0 ? rawName.slice(0, separator) : rawName;
  }

  /**
   * 缓存项必须与当前 allowed_origins 策略一致：已允许来源变被拒绝、或被拒绝
   * 来源重新允许时都让缓存立即失效，避免白名单热更新后目标状态滞后一个 TTL。
   */
  private cachedDescriptorPolicyValid(descriptor: TargetDescriptor): boolean {
    if (descriptor.status !== 'ready' && descriptor.status !== 'unauthorized') return true;
    const origin = descriptor.metadata?.url_origin;
    if (typeof origin !== 'string' || origin.length === 0) return true;
    const allowed = runtimeSafetyFor(this.config).isOriginAllowed(origin);
    return descriptor.status === 'ready' ? allowed : !allowed;
  }

  /**
   * 无限制模式下重新定位过期目标时，用 socket→PID→ps 进程名核对 PID 确实
   * 属于目标包（不能直接信任调用方描述符中的 metadata.pid，避免 PID 复用
   * 或伪造线索把其他包的 WebView 归到已允许包名下）。返回 null 表示 ADB
   * 进程表读取失败，由调用方退回常规 pidof 路径。
   */
  private async findUnrestrictedPackagePids(
    serial: string,
    packageName: string,
    ctx: OperationContext,
  ): Promise<number[] | null> {
    const sockets = await this.readUnixSockets(serial, ctx);
    if (sockets === null) return null;
    const socketPids = webviewSocketPids(sockets);
    if (socketPids.length === 0) return [];
    const processes = await this.readPsProcesses(serial, ctx);
    if (processes === null) return null;
    const nameByPid = new Map(processes.map((entry) => [entry.pid, entry.name]));
    return socketPids
      .filter((pid) => {
        const rawName = nameByPid.get(pid);
        return rawName !== undefined && this.packageNameOfProcess(rawName) === packageName;
      })
      .sort((a, b) => a - b);
  }

  private unavailableDescriptor(
    serial: string,
    packageName: string,
    pid: number,
    reason: 'socket_not_found' | 'debug_not_enabled',
  ): TargetDescriptor {
    const targetId = buildWebViewUnavailableTargetId(serial, packageName);
    const message = reason === 'socket_not_found' ? 'WebView 调试 socket 不可用' : 'WebView 未提供可调试页面';
    const descriptor: TargetDescriptor = {
      target_id: targetId,
      kind: 'webview',
      transport: 'cdp',
      display_name: `${packageName} WebView`,
      status: 'unavailable',
      capabilities: [],
      scope: { package: packageName, serial },
      metadata: { package: packageName, pid },
      unavailable_reason: new AutomationError('WEBVIEW_CDP_UNAVAILABLE', message, {
        retryable: true,
        details: { reason },
      }).safe,
    };
    return descriptor;
  }

  /**
   * One /json/list query for a socket. A fresh forward is opened for the query
   * and removed in every path (finally); successful results are cached for at
   * most 5s so repeat discovery does not open forwards at all.
   */
  private async queryDevTools(
    serial: string,
    packageName: string,
    pid: number,
    socket: string,
    ctx: OperationContext,
  ): Promise<{ entries: DevToolsEntry[]; port: number } | null> {
    const key = `${serial}\u0000${pid}\u0000${socket}`;
    const now = this.nowMono();
    const cached = this.devtoolsCache.get(key);
    if (cached && cached.expiresAtMonoMs > now) return { entries: cached.entries, port: cached.port };
    let forward: OwnedForward | null = null;
    try {
      forward = await this.openForward(serial, socket, 'discovery', ctx);
      const bodyText = await this.fetchJsonList(forward.port, ctx);
      const entries = parseDevToolsEntries(bodyText);
      this.devtoolsCache.set(key, {
        expiresAtMonoMs: this.nowMono() + DISCOVERY_TTL_MS,
        entries,
        port: forward.port,
      });
      return { entries, port: forward.port };
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      this.log('warn', 'webview_cdp.json_list_failed', {
        pid,
        package: packageName,
        reason: 'fetch_or_parse_failed',
      });
      return null;
    } finally {
      if (forward) await this.releaseForward(forward);
    }
  }

  private async fetchJsonList(port: number, ctx: OperationContext): Promise<string> {
    const timeout = Math.max(1, Math.min(JSON_LIST_TIMEOUT_MS, this.remainingMs(ctx) || 1));
    const response = await this.host.process.httpFetch({
      url: `http://127.0.0.1:${port}/json/list`,
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: ctx.signal,
      timeout_ms: timeout,
    });
    if (response.status !== 200) throw new Error('json_list_http_status');
    if (response.body.length > 4 * 1024 * 1024) throw new Error('json_list_too_large');
    return UTF8_DECODER.decode(response.body);
  }

  private buildDiscoveredTarget(
    serial: string,
    packageName: string,
    pid: number,
    socket: string,
    entry: DevToolsEntry,
    port: number,
  ): DiscoveredTarget {
    const targetId = buildWebViewTargetId(serial, pid, socket, entry.devtoolsId);
    const classification = classifyWebViewUrl(entry.url, this.config);
    const metadata: NonNullable<TargetDescriptor['metadata']> = { package: packageName, pid, socket };
    if (classification.origin !== undefined) metadata.url_origin = classification.origin;
    const displayOrigin = classification.origin ?? (entry.url === 'about:blank' ? 'about:blank' : undefined);
    const descriptor: TargetDescriptor = {
      target_id: targetId,
      kind: 'webview',
      transport: 'cdp',
      display_name:
        displayOrigin !== undefined ? `${packageName} WebView · ${displayOrigin}` : `${packageName} WebView`,
      status: classification.allowed ? 'ready' : 'unauthorized',
      capabilities: classification.allowed ? sortedCapabilities(WEBVIEW_CDP_CAPABILITIES) : [],
      scope: { package: packageName, serial },
      endpoint_hint: `cdp@127.0.0.1:${port}`,
      metadata,
    };
    if (!classification.allowed) {
      // Discovery reports every non-attachable page uniformly as origin_not_allowed;
      // finer scheme/userinfo reasons are reserved for navigate/document requests.
      descriptor.unavailable_reason = new AutomationError('PERMISSION_DENIED', 'WebView 页面来源未授权', {
        retryable: false,
        details: { reason: 'origin_not_allowed' },
      }).safe;
    }
    const record: DiscoveredTarget = {
      descriptor: cloneDescriptor(descriptor),
      serial,
      packageName,
      pid,
      socket,
      devtoolsId: entry.devtoolsId,
      discoveredAtMonoMs: this.nowMono(),
      expiresAtMonoMs: this.nowMono() + DISCOVERY_TTL_MS,
    };
    // Stored only as inert metadata; connections are always built from 127.0.0.1 + forward port + id.
    if (entry.webSocketDebuggerUrl !== undefined) record.webSocketDebuggerUrl = entry.webSocketDebuggerUrl;
    return record;
  }

  private async openForward(
    serial: string,
    socket: string,
    kind: 'discovery' | 'session',
    ctx: OperationContext,
    sessionId?: string,
  ): Promise<OwnedForward> {
    this.throwIfAborted(ctx);
    const timeout = Math.max(1, Math.min(3_000, this.remainingMs(ctx) || 1));
    const result = await runAdbSerial(
      this.host,
      this.config,
      serial,
      ['forward', 'tcp:0', `localabstract:${socket}`],
      {
        signal: ctx.signal,
        timeoutMs: timeout,
        maxBytes: 16 * 1024,
      },
    );
    if (result.code !== 0) throw new Error('forward_failed');
    let port = parseForwardPort(result.stdout);
    if (port === null) {
      // Some older adb builds do not print the allocated port. Ask the forward list
      // and adopt the first unowned tcp port for this exact serial/socket pair.
      const listed = await runAdbSerial(this.host, this.config, serial, ['forward', '--list'], {
        signal: ctx.signal,
        timeoutMs: Math.max(1, Math.min(2_000, this.remainingMs(ctx) || 1)),
        maxBytes: 64 * 1024,
      });
      if (listed.code === 0) {
        const candidates = parseForwardListForSocket(listed.stdout, serial, socket).filter((candidate) => {
          const owned = this.ownedForwards.get(candidate);
          return !owned || owned.released;
        });
        port = candidates[0] ?? null;
      }
    }
    if (port === null) throw new Error('forward_port_unparseable');
    const entry: OwnedForward = {
      port,
      serial,
      socket,
      kind,
      createdAtMonoMs: this.nowMono(),
      released: false,
    };
    if (sessionId !== undefined) entry.sessionId = sessionId;
    const previous = this.ownedForwards.get(port);
    if (previous && !previous.released) {
      // adb should never hand out a port we still own; release the stale registration rather than leak it.
      void this.releaseForward(previous);
    }
    this.ownedForwards.set(port, entry);
    if (kind === 'discovery') this.discoveryForwards.set(port, entry);
    this.log('debug', 'webview_cdp.forward_opened', { pid: undefined, port, kind });
    return entry;
  }

  /**
   * Removes one owned forward via ADB with a fresh timeout independent of the
   * caller context (so aborted operations and dispose still clean up). Safe to
   * call repeatedly: the first call's promise is shared.
   */
  private releaseForward(entry: OwnedForward): Promise<void> {
    if (entry.released) return entry.releasePromise ?? Promise.resolve();
    entry.released = true;
    const run = (async (): Promise<void> => {
      try {
        const ok = await runAdbCleanup(this.host, this.config, [
          '-s',
          entry.serial,
          'forward',
          '--remove',
          `tcp:${entry.port}`,
        ]);
        if (!ok) {
          this.log('warn', 'webview_cdp.forward_remove_failed', { port: entry.port, kind: entry.kind });
        } else {
          this.log('debug', 'webview_cdp.forward_removed', { port: entry.port, kind: entry.kind });
        }
      } catch {
        this.log('warn', 'webview_cdp.forward_remove_failed', { port: entry.port, kind: entry.kind });
      } finally {
        if (this.ownedForwards.get(entry.port) === entry) this.ownedForwards.delete(entry.port);
        if (this.discoveryForwards.get(entry.port) === entry) this.discoveryForwards.delete(entry.port);
      }
    })();
    entry.releasePromise = run;
    return run;
  }

  /** Safety net for discovery forwards that outlived their TTL (normal discovery always releases in finally). */
  private sweepExpiredDiscoveryForwards(): void {
    const now = this.nowMono();
    for (const entry of [...this.discoveryForwards.values()]) {
      if (now - entry.createdAtMonoMs > DISCOVERY_TTL_MS) {
        this.log('warn', 'webview_cdp.discovery_forward_expired', { port: entry.port });
        void this.releaseForward(entry);
      }
    }
  }

  // -------------------------------------------------------------------------
  // session lifecycle
  // -------------------------------------------------------------------------

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    this.throwIfAborted(ctx);
    if (!this.config.targets.android.webview_cdp) {
      throw new AutomationError('CAPABILITY_UNSUPPORTED', 'WebView CDP 目标通道未启用', {
        retryable: false,
        details: { reason: 'webview_disabled' },
      });
    }
    const target = req.target;
    if (target.kind !== 'webview' || target.transport !== 'cdp') {
      throw new AutomationError('INVALID_ARGUMENT', 'WebView CDP 适配器只能打开 webview/cdp 目标', {
        retryable: false,
        details: { reason: 'invalid_target' },
      });
    }
    if (target.status === 'unauthorized') {
      const reason = target.unavailable_reason?.details?.reason;
      throw new AutomationError('PERMISSION_DENIED', 'WebView 页面来源未授权', {
        retryable: false,
        details: { reason: typeof reason === 'string' ? reason : 'origin_not_allowed' },
      });
    }
    if (target.status !== 'ready') {
      const reason = target.status === 'unavailable' ? target.unavailable_reason?.details?.reason : undefined;
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 目标不可用', {
        retryable: true,
        details: { reason: typeof reason === 'string' ? reason : 'attach_failed' },
      });
    }
    const packageName = target.scope.package ?? target.metadata?.package ?? target.scope.app;
    if (
      typeof packageName !== 'string' ||
      !runtimeSafetyFor(this.config).isPackageAllowed('android', packageName)
    ) {
      throw new AutomationError('PERMISSION_DENIED', 'WebView 宿主包未授权', {
        retryable: false,
        details: { reason: 'package_not_allowed' },
      });
    }
    const serial = target.scope.serial;
    if (typeof serial !== 'string' || serial.length === 0) {
      throw new AutomationError('INVALID_ARGUMENT', 'WebView 目标缺少设备 serial', {
        retryable: false,
        details: { reason: 'invalid_target' },
      });
    }
    const expected = req.expected_scope;
    if (
      (expected.package !== undefined && expected.package !== packageName) ||
      (expected.app !== undefined && expected.app !== packageName) ||
      (expected.serial !== undefined && expected.serial !== serial) ||
      (expected.origin !== undefined &&
        target.metadata?.url_origin !== undefined &&
        expected.origin !== target.metadata.url_origin)
    ) {
      throw new AutomationError('PERMISSION_DENIED', 'WebView 目标作用域与预期不一致', {
        retryable: false,
        details: { reason: 'scope_mismatch' },
      });
    }
    let record = this.targets.get(target.target_id);
    if (!record || this.nowMono() >= record.expiresAtMonoMs) {
      let refreshed: TargetDescriptor[];
      try {
        // 无限制发现可能来自 `pkg:remote` 等次级进程，`pidof <package>` 不会
        // 返回该 PID；重新定位时通过 socket→PID→ps 进程名核对归属后传入，
        // 不直接信任描述符 metadata.pid，避免 PID 复用或伪造线索越权归属。
        let knownPids: number[] | undefined;
        if (!runtimeSafetyFor(this.config).hasPackageWhitelist('android')) {
          const verified = await this.findUnrestrictedPackagePids(serial, packageName, ctx);
          if (verified !== null) knownPids = verified;
        }
        refreshed = await this.discoverPackage(serial, packageName, ctx, {
          bypassPackageCache: true,
          ...(knownPids !== undefined ? { knownPids } : {}),
        });
      } catch (error) {
        if (
          isAutomationError(error) &&
          (error.safe.code === 'CANCELLED' || error.safe.code === 'PERMISSION_DENIED')
        )
          throw error;
        throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', '无法重新定位 WebView 目标', {
          retryable: true,
          details: { reason: 'attach_failed' },
        });
      }
      record = this.targets.get(target.target_id);
      if (record && record.descriptor.status === 'unauthorized') {
        throw new AutomationError('PERMISSION_DENIED', 'WebView 页面来源未授权', {
          retryable: false,
          details: { reason: 'origin_not_allowed' },
        });
      }
      if (!record || record.descriptor.status !== 'ready') {
        const unavailable = refreshed.find((d) => d.status === 'unavailable');
        const reason = unavailable?.unavailable_reason?.details?.reason;
        throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 目标已不可发现', {
          retryable: true,
          details: { reason: typeof reason === 'string' ? reason : 'attach_failed' },
        });
      }
    }
    const discovered = record;
    if (discovered.descriptor.status !== 'ready') {
      // Fail closed if the fresh internal record says the page is unauthorized (a forged/mismatched
      // caller descriptor must never turn an unauthorized WebView into an attachable one).
      if (discovered.descriptor.status === 'unauthorized') {
        throw new AutomationError('PERMISSION_DENIED', 'WebView 页面来源未授权', {
          retryable: false,
          details: { reason: 'origin_not_allowed' },
        });
      }
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 目标不可用', {
        retryable: true,
        details: { reason: 'attach_failed' },
      });
    }
    if (discovered.packageName !== packageName || discovered.serial !== serial) {
      throw new AutomationError('PERMISSION_DENIED', 'WebView 目标记录与作用域不一致', {
        retryable: false,
        details: { reason: 'scope_mismatch' },
      });
    }

    let forward: OwnedForward | null = null;
    let client: CdpClient | null = null;
    let transport: CdpTransport | null = null;
    let session: InternalSession | null = null;
    const attachController = new AbortController();
    const onOuterAbort = (): void => {
      try {
        attachController.abort();
      } catch {
        // Already aborted.
      }
    };
    ctx.signal.addEventListener('abort', onOuterAbort, { once: true });
    let earlyClose: { code?: number; reason?: string } | null = null;
    try {
      forward = await this.openForward(serial, discovered.socket, 'session', ctx, req.session_id);
      const localPort = forward.port;
      const wsUrl = buildCdpPageUrl(localPort, discovered.devtoolsId);
      if (!isLoopbackCdpUrl(wsUrl)) throw new Error('non_loopback_cdp_url');
      const createdForward = forward;
      let sessionRef: InternalSession | null = null;
      transport = this.transportFactory({
        url: wsUrl,
        signal: attachController.signal,
        onEvent: (message) => {
          client?.handleMessage(message);
        },
        onClose: (info) => {
          if (sessionRef) this.handleTransportClosed(sessionRef, info);
          else earlyClose = info;
        },
      });
      const openedTransport = transport;
      client = new CdpClient({
        transport: openedTransport,
        clock: this.host.clock,
        onEvent: (event) => {
          if (sessionRef) this.handleCdpEvent(sessionRef, event);
        },
        defaultTimeoutMs: 10_000,
      });
      const openedClient = client;
      session = {
        adapter_id: this.adapter_id,
        target_id: target.target_id,
        session_id: req.session_id,
        kind: 'webview',
        serial,
        packageName,
        pid: discovered.pid,
        socket: discovered.socket,
        devtoolsId: discovered.devtoolsId,
        target: cloneDescriptor(target),
        localPort,
        client: openedClient,
        transport: openedTransport,
        forward: createdForward,
        closed: false,
        attachComplete: false,
        generation: 0,
        frameWorlds: new Map(),
        capabilities: sortedCapabilities(WEBVIEW_CDP_CAPABILITIES),
        degradedCapabilities: [],
        fetchEnabled: false,
        performanceAvailable: false,
        lastCaptureContext: undefined,
        captureContexts: new Map(),
        consecutiveErrors: 0,
        blockedNavigations: 0,
        openedAtMonoMs: this.nowMono(),
      };
      sessionRef = session;
      if (earlyClose) {
        const info: { code?: number; reason?: string } = earlyClose;
        session.closed = true;
        session.disconnectReason = info.reason ?? 'connection_closed';
        openedClient.handleTransportClose(session.disconnectReason);
      }
      await this.enableSessionDomains(session, ctx);
      session.attachComplete = true;
      this.sessions.set(session.session_id, session);
      this.log('info', 'webview_cdp.session_opened', {
        session_id: session.session_id,
        target_id: session.target_id,
        pid: session.pid,
        port: session.localPort,
        navigate: session.fetchEnabled,
        perf: session.performanceAvailable,
      });
      return {
        adapter_id: this.adapter_id,
        target_id: target.target_id,
        session_id: req.session_id,
        kind: 'webview',
        opaque: session,
      };
    } catch (error) {
      if (session) {
        const s: InternalSession = session;
        s.closed = true;
        s.attachComplete = false;
        s.frameWorlds.clear();
        try {
          s.client.close();
        } catch {
          // Already closed by a transport event.
        }
        if (this.sessions.get(s.session_id) === s) this.sessions.delete(s.session_id);
      } else if (transport) {
        try {
          (transport as CdpTransport).close();
        } catch {
          // Nothing to close.
        }
      }
      if (forward) await this.releaseForward(forward);
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '操作已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      if (isAutomationError(error)) {
        const code = error.safe.code;
        const reason = errorReason(error);
        if (
          code === 'PERMISSION_DENIED' ||
          code === 'INVALID_ARGUMENT' ||
          code === 'CANCELLED' ||
          (code === 'WEBVIEW_CDP_UNAVAILABLE' &&
            (reason === 'socket_not_found' || reason === 'debug_not_enabled' || reason === 'attach_failed'))
        ) {
          throw error;
        }
        throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 会话建立失败', {
          retryable: true,
          details: { reason: 'attach_failed', cause: reason },
          cause_code: code,
        });
      }
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 会话建立失败', {
        retryable: true,
        details: { reason: 'attach_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    } finally {
      ctx.signal.removeEventListener('abort', onOuterAbort);
    }
  }

  /** Sends a CDP command bounded by the operation's remaining deadline. */
  private cdp<T = Record<string, unknown>>(
    session: InternalSession,
    method: string,
    params: Record<string, unknown>,
    ctx: OperationContext,
    timeoutMs?: number,
  ): Promise<T> {
    if (session.closed || session.client.isClosed) {
      return Promise.reject(
        new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 连接已断开', {
          retryable: true,
          details: { reason: 'connection_closed' },
        }),
      );
    }
    const remaining = this.remainingMs(ctx);
    if (remaining <= 0) {
      return Promise.reject(
        new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 命令超时', {
          retryable: true,
          details: { reason: 'cdp_timeout', method },
        }),
      );
    }
    const timeout = Math.max(1, Math.min(remaining, timeoutMs ?? remaining));
    return session.client.send<T>(method, params, ctx.signal, timeout);
  }

  private async enableSessionDomains(session: InternalSession, ctx: OperationContext): Promise<void> {
    // Page/Runtime/DOM are mandatory: without them no snapshot or input is possible.
    await this.cdp(session, 'Page.enable', {}, ctx);
    await this.cdp(session, 'Runtime.enable', {}, ctx);
    await this.cdp(session, 'DOM.enable', {}, ctx);
    // Network is optional (event source only); a protocol rejection degrades silently.
    try {
      await this.cdp(session, 'Network.enable', {}, ctx, 2_500);
    } catch (error) {
      if (!(
        isAutomationError(error) &&
        error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' &&
        errorReason(error) === 'cdp_error'
      ))
        throw error;
    }
    try {
      await this.cdp(session, 'Performance.enable', {}, ctx, 2_500);
      session.performanceAvailable = true;
    } catch (error) {
      if (!(
        isAutomationError(error) &&
        error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' &&
        errorReason(error) === 'cdp_error'
      ))
        throw error;
      session.performanceAvailable = false;
      session.degradedCapabilities.push('metrics', 'perf_metrics');
    }
    // Fetch document interception is a prerequisite for declaring `navigate`: if the
    // runtime rejects it, navigate is removed from the session capabilities.
    try {
      await this.cdp(
        session,
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] },
        ctx,
        2_500,
      );
      session.fetchEnabled = true;
    } catch (error) {
      if (!(
        isAutomationError(error) &&
        error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' &&
        errorReason(error) === 'cdp_error'
      ))
        throw error;
      session.fetchEnabled = false;
      session.degradedCapabilities.push('navigate');
    }
    session.capabilities = sortedCapabilities(
      WEBVIEW_CDP_CAPABILITIES.filter((name) => !session.degradedCapabilities.includes(name)),
    );
    // Validate the live main-frame origin before handing out a session.
    const tree = await this.cdp(session, 'Page.getFrameTree', {}, ctx);
    let frames: FrameTreeInfo[];
    try {
      frames = flattenFrameTree(tree);
    } catch {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView frame 树不可读取', {
        retryable: true,
        details: { reason: 'attach_failed' },
      });
    }
    const mainUrl = frames[0]?.url ?? '';
    const classification = classifyWebViewUrl(mainUrl, this.config);
    if (!classification.allowed) {
      throw new AutomationError('PERMISSION_DENIED', 'WebView 页面来源未授权', {
        retryable: false,
        details: { reason: classification.reason ?? 'origin_not_allowed' },
      });
    }
    if (session.degradedCapabilities.length > 0) {
      this.log('warn', 'webview_cdp.session_degraded', {
        session_id: session.session_id,
        degraded: [...new Set(session.degradedCapabilities)].sort().join(','),
      });
    }
  }

  private handleTransportClosed(session: InternalSession, info: { code?: number; reason?: string }): void {
    if (session.closed) return;
    session.closed = true;
    session.disconnectReason = info.reason ?? 'connection_closed';
    try {
      session.client.handleTransportClose(session.disconnectReason);
    } catch {
      // Pending rejections are best-effort during teardown.
    }
    session.frameWorlds.clear();
    if (session.attachComplete) {
      this.log('warn', 'webview_cdp.connection_lost', {
        session_id: session.session_id,
        target_id: session.target_id,
        reason: session.disconnectReason,
      });
      // No in-place recovery: release this session's forward now; core will close/recreate the session.
      void this.releaseForward(session.forward);
    }
  }

  private async closeInternal(session: InternalSession, reason: string): Promise<void> {
    session.closed = true;
    session.frameWorlds.clear();
    try {
      session.client.close();
    } catch {
      // Client already closed.
    }
    try {
      session.client.handleTransportClose(reason);
    } catch {
      // Pending rejections already handled by close().
    }
    await this.releaseForward(session.forward);
    this.log('debug', 'webview_cdp.session_closed', {
      session_id: session.session_id,
      target_id: session.target_id,
      reason,
    });
  }

  async closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const internal = this.sessions.get(session.session_id);
    if (!internal) return;
    // Keep the closed record briefly so health() can still report available=true/connected=false
    // for the adapter handle the core just closed; old closed records are pruned below.
    await this.closeInternal(internal, reason);
    let closedCount = 0;
    for (const candidate of this.sessions.values()) if (candidate.closed) closedCount += 1;
    if (closedCount > 64) {
      for (const [sessionId, candidate] of this.sessions) {
        if (!candidate.closed) continue;
        this.sessions.delete(sessionId);
        closedCount -= 1;
        if (closedCount <= 32) break;
      }
    }
  }

  async dispose(): Promise<void> {
    const openSessions = [...this.sessions.values()];
    this.sessions.clear();
    // 多会话 CDP 关闭与 owned forward 移除互不依赖：并行执行减少多目标
    // 卸载时的串行延迟；closeInternal/releaseForward 各自有错误保护，
    // allSettled 仍会收敛全部清理且 dispose 保持幂等。
    await Promise.allSettled(
      openSessions.map(async (session) => {
        try {
          await this.closeInternal(session, 'dispose');
        } catch {
          // Continue releasing remaining sessions and forwards.
        }
      }),
    );
    await Promise.allSettled(
      [...this.ownedForwards.values()].map(async (forward) => {
        try {
          await this.releaseForward(forward);
        } catch {
          // Best-effort cleanup only; dispose must remain idempotent.
        }
      }),
    );
    this.discoveryForwards.clear();
    this.discoveryCache.clear();
    this.devtoolsCache.clear();
    this.targets.clear();
  }

  async getCapabilities(session: AdapterSession, _ctx: OperationContext): Promise<CapabilityName[]> {
    const internal = this.sessions.get(session.session_id);
    if (!internal || internal.closed || internal.client.isClosed) return [];
    return [...internal.capabilities];
  }

  // -------------------------------------------------------------------------
  // CDP events (navigation generation, Fetch origin guard)
  // -------------------------------------------------------------------------

  private handleCdpEvent(session: InternalSession, event: CdpEvent): void {
    switch (event.method) {
      case 'Page.frameNavigated':
      case 'Runtime.executionContextsCleared':
      case 'Page.frameDetached':
        // Any navigation/document/context/frame-topology event invalidates the token generation.
        session.generation += 1;
        session.frameWorlds.clear();
        if (event.method === 'Page.frameNavigated') {
          this.log('debug', 'webview_cdp.frame_navigated', {
            session_id: session.session_id,
            generation: session.generation,
          });
        }
        break;
      case 'Runtime.executionContextDestroyed': {
        const contextId = event.params.executionContextId;
        if (typeof contextId === 'number') {
          for (const [frameId, cached] of [...session.frameWorlds.entries()]) {
            if (cached === contextId) session.frameWorlds.delete(frameId);
          }
        }
        break;
      }
      case 'Inspector.targetCrashed':
        this.markSessionBroken(session, 'target_crashed');
        break;
      case 'Fetch.requestPaused':
        if (session.fetchEnabled) void this.handleFetchPaused(session, event.params);
        break;
      default:
        break;
    }
  }

  private markSessionBroken(session: InternalSession, reason: string): void {
    if (session.closed) return;
    this.handleTransportClosed(session, { reason });
    try {
      session.transport.close();
    } catch {
      // Already closed.
    }
  }

  private async handleFetchPaused(session: InternalSession, params: Record<string, unknown>): Promise<void> {
    const requestId = params.requestId;
    if (typeof requestId !== 'string' || requestId.length === 0) return;
    const request =
      params.request !== null && typeof params.request === 'object'
        ? (params.request as Record<string, unknown>)
        : {};
    const url = typeof request.url === 'string' ? request.url : '';
    const classification = classifyDocumentRequest(url, this.config);
    if (classification.allowed) {
      try {
        await session.client.send('Fetch.continueRequest', { requestId }, undefined, 3_000);
      } catch {
        this.log('warn', 'webview_cdp.fetch_continue_failed', { session_id: session.session_id });
      }
      return;
    }
    // Disallowed document/redirect request: fail it closed before it reaches the network.
    session.blockedNavigations += 1;
    try {
      await session.client.send(
        'Fetch.failRequest',
        { requestId, errorReason: 'BlockedByClient' },
        undefined,
        3_000,
      );
    } catch {
      this.log('warn', 'webview_cdp.fetch_fail_failed', { session_id: session.session_id });
    }
    this.log('warn', 'webview_cdp.navigation_blocked', {
      session_id: session.session_id,
      reason: classification.reason ?? 'origin_not_allowed',
    });
  }

  // -------------------------------------------------------------------------
  // Frame evaluation helpers
  // -------------------------------------------------------------------------

  private async evaluateJsonInFrame(
    session: InternalSession,
    frameId: string,
    expression: string,
    ctx: OperationContext,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let contextId = session.frameWorlds.get(frameId);
      if (contextId === undefined) {
        const created = await this.cdp<{ executionContextId?: unknown }>(
          session,
          'Page.createIsolatedWorld',
          { frameId, worldName: 'dsh-auto' },
          ctx,
        );
        const id = created.executionContextId;
        if (typeof id !== 'number' || !Number.isInteger(id)) throw new FrameTreeError('world_failed');
        contextId = id;
        session.frameWorlds.set(frameId, contextId);
      }
      let response: { result?: unknown; exceptionDetails?: unknown };
      try {
        response = await this.cdp(
          session,
          'Runtime.evaluate',
          {
            expression,
            contextId,
            returnByValue: true,
            awaitPromise: false,
          },
          ctx,
        );
      } catch (error) {
        // A cached world can disappear between events (frame replacement); recreate once.
        if (attempt === 0 && isAutomationError(error) && errorReason(error) === 'cdp_error') {
          session.frameWorlds.delete(frameId);
          continue;
        }
        throw error;
      }
      if (response.exceptionDetails !== undefined && response.exceptionDetails !== null) {
        throw new FrameTreeError('evaluate_exception');
      }
      const result = response.result;
      if (result === null || typeof result !== 'object') throw new FrameTreeError('evaluate_failed');
      const remote = result as { type?: unknown; value?: unknown };
      if (remote.type !== 'string' || typeof remote.value !== 'string')
        throw new FrameTreeError('evaluate_failed');
      const parsed = parseScriptJson(remote.value);
      if (!parsed) throw new FrameTreeError('evaluate_failed');
      return parsed;
    }
    throw new FrameTreeError('evaluate_failed');
  }

  private async probeFrame(
    session: InternalSession,
    frameId: string,
    full: boolean,
    ctx: OperationContext,
  ): Promise<ProbeSample> {
    const expression = full ? STATIC_SERIALIZER_SOURCE : LIGHTWEIGHT_PROBE_SOURCE;
    const payload = await this.evaluateJsonInFrame(session, frameId, expression, ctx);
    try {
      return normalizeProbePayload(payload, full);
    } catch (error) {
      if (error instanceof FrameTreeError) throw error;
      throw new FrameTreeError('evaluate_failed');
    }
  }

  /**
   * Reads the frame tree and evaluates the probe/serializer in every frame.
   * `fullFrames === 'all'` serializes DOM in every frame; otherwise only frames
   * in the supplied set are serialized and the rest receive the light probe.
   */
  private async readLiveState(
    session: InternalSession,
    ctx: OperationContext,
    fullFrames: 'all' | ReadonlySet<number>,
  ): Promise<LiveState> {
    const tree = await this.cdp(session, 'Page.getFrameTree', {}, ctx);
    let frames: FrameTreeInfo[];
    try {
      frames = flattenFrameTree(tree);
    } catch {
      throw new FrameTreeError('invalid_frame_tree');
    }
    // 各 frame 的 Runtime.evaluate 相互独立；并行发起可把多 iframe 页面的
    // 读取耗时从逐帧往返之和降到最慢一帧的往返。帧顺序由 Promise.all 的输入
    // 数组顺序保持，后续 offsets 计算仍按源树顺序进行。
    const samples: Array<ProbeSample | null> = await Promise.all(
      frames.map(async (frame) => {
        this.throwIfAborted(ctx);
        const full = fullFrames === 'all' || fullFrames.has(frame.index);
        return this.probeFrame(session, frame.frameId, full, ctx);
      }),
    );
    const offsets = computeFrameOffsets(frames, (index) => samples[index]?.iframes ?? null);
    return { frames, samples, offsets, generation: session.generation };
  }

  // -------------------------------------------------------------------------
  // capture
  // -------------------------------------------------------------------------

  private requireLiveSession(sessionId: string, reason = 'session_not_found'): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 会话不存在', {
        retryable: true,
        details: { reason },
      });
    }
    if (session.closed || session.client.isClosed) {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 连接已断开', {
        retryable: true,
        details: { reason: session.closed ? 'session_closed' : 'connection_closed' },
      });
    }
    return session;
  }

  /** Converts a frame-tree/evaluation failure into a WebView-specific error; other errors pass through. */
  private asFrameTreeError(error: unknown): unknown {
    if (error instanceof FrameTreeError) {
      return new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 结构读取失败', {
        retryable: true,
        details: { reason: 'evaluate_failed' },
      });
    }
    return error;
  }

  private buildCaptureArtifacts(
    session: InternalSession,
    state: LiveState,
    args: {
      epoch: string;
      seq: number;
      captureWidth: number;
      captureHeight: number;
      actionAvailable: boolean;
    },
  ): BuiltCaptureArtifacts {
    const main = state.samples[0];
    if (!main) throw new FrameTreeError('missing_main_frame');
    const cssWidth = main.viewport.innerWidth;
    const cssHeight = main.viewport.innerHeight;
    const dpr = main.viewport.dpr;
    if (!(cssWidth > 0) || !(cssHeight > 0) || !(args.captureWidth > 0) || !(args.captureHeight > 0)) {
      throw new FrameTreeError('invalid_viewport');
    }
    const scaleX = args.captureWidth / cssWidth;
    const scaleY = args.captureHeight / cssHeight;
    const viewports = state.samples.map((sample) => sample?.viewport ?? null);
    const geometryDigest = computeGeometryDigest({
      epoch: args.epoch,
      captureWidth: args.captureWidth,
      captureHeight: args.captureHeight,
      scaleX,
      scaleY,
      frames: state.frames,
      samples: viewports,
      offsets: state.offsets,
    });
    const structure = buildRawStructure({
      epoch: args.epoch,
      captureSeq: args.seq,
      frames: state.frames,
      samples: state.samples,
      offsets: state.offsets,
      captureWidth: args.captureWidth,
      captureHeight: args.captureHeight,
      scaleX,
      scaleY,
      dpr,
      topUrl: main.href,
      foregroundApp: session.packageName,
    });
    structure.raw_sha256 = this.redactor.rawFingerprint(structure);
    const coordinateModel = buildCoordinateModel({
      epoch: args.epoch,
      framePath: ['main'],
      frameIndex: 0,
      offsets: state.offsets,
      captureWidth: args.captureWidth,
      captureHeight: args.captureHeight,
      cssWidth,
      cssHeight,
      dpr,
      geometryDigest,
      actionAvailable: args.actionAvailable,
    });
    return { structure, geometryDigest, coordinateModel, scaleX, scaleY, cssWidth, cssHeight, dpr };
  }

  private registerCaptureContext(
    session: InternalSession,
    state: LiveState,
    built: BuiltCaptureArtifacts,
    epoch: string,
    actionAvailable: boolean,
  ): void {
    const context: CaptureContext = {
      digest: built.geometryDigest,
      epoch,
      captureWidth: built.coordinateModel.capture_space.width,
      captureHeight: built.coordinateModel.capture_space.height,
      scaleX: built.scaleX,
      scaleY: built.scaleY,
      cssWidth: built.cssWidth,
      cssHeight: built.cssHeight,
      dpr: built.dpr,
      actionAvailable,
      frames: state.frames,
      offsets: state.offsets,
      viewports: state.samples.map((sample) => sample?.viewport ?? null),
    };
    session.captureContexts.set(context.digest, context);
    while (session.captureContexts.size > CAPTURE_CONTEXT_LIMIT) {
      const oldest = session.captureContexts.keys().next().value;
      if (oldest === undefined) break;
      session.captureContexts.delete(oldest);
    }
    session.lastCaptureContext = context;
  }

  private async takeScreenshot(session: InternalSession, ctx: OperationContext): Promise<Screenshot> {
    const response = await this.cdp<{ data?: unknown }>(
      session,
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false, fromSurface: true },
      ctx,
    );
    const data = response.data;
    if (typeof data !== 'string' || data.length === 0) {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 截图结果为空', {
        retryable: true,
        details: { reason: 'screenshot_failed' },
      });
    }
    let bytes: Uint8Array;
    try {
      // Node Buffer is already a Uint8Array; avoid a second full-image copy.
      bytes = asUint8ArrayView(Buffer.from(data, 'base64'));
    } catch {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 截图解码失败', {
        retryable: true,
        details: { reason: 'screenshot_failed' },
      });
    }
    if (bytes.length === 0) {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 截图结果为空', {
        retryable: true,
        details: { reason: 'screenshot_failed' },
      });
    }
    const dims = imageDimensions(bytes);
    if (!dims || dims.mime !== 'image/png' || dims.width <= 0 || dims.height <= 0) {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 截图不是有效 PNG', {
        retryable: true,
        details: { reason: 'screenshot_failed' },
      });
    }
    if (bytes.length > this.config.frame.max_image_bytes) {
      throw new AutomationError('RESOURCE_LIMIT', 'WebView 截图超过大小上限', {
        retryable: false,
        details: { reason: 'image_too_large' },
      });
    }
    if (dims.width * dims.height > MAX_CAPTURE_PIXELS) {
      throw new AutomationError('RESOURCE_LIMIT', 'WebView 截图超过像素上限', {
        retryable: false,
        details: { reason: 'image_pixels_exceeded' },
      });
    }
    return { bytes, width: dims.width, height: dims.height };
  }

  private makeRawImage(
    shot: Screenshot,
    coordinateModel: CoordinateModel,
    req: CaptureRequest,
    shotMono: number,
  ): RawImage {
    return {
      bytes: shot.bytes,
      mime: 'image/png',
      width: shot.width,
      height: shot.height,
      capture_seq: req.seq,
      captured_at_mono_ms: shotMono,
      space: coordinateModel.capture_space,
      sha256: `sha256:${sha256Hex(shot.bytes)}`,
    };
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    const startedMono = this.nowMono();
    const session = this.requireLiveSession(req.session_id);
    if (session.lastEpoch !== undefined && session.lastEpoch !== req.epoch) {
      // A new epoch invalidates every coordinate context captured under the previous epoch.
      session.captureContexts.clear();
      session.lastCaptureContext = undefined;
    }
    session.lastEpoch = req.epoch;
    const need = req.need;
    if (!need.image && !need.structure) {
      throw new AutomationError('INVALID_ARGUMENT', '采集请求未指定任何介质', {
        retryable: false,
        details: { reason: 'empty_capture_need' },
      });
    }

    // Structure-only observation: no screenshot can exist, so no verified pair is claimed.
    if (!need.image) {
      let state: LiveState;
      try {
        state = await this.readLiveState(session, ctx, 'all');
      } catch (error) {
        throw this.asFrameTreeError(error);
      }
      const main = state.samples[0];
      if (!main)
        throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', '主 frame 不可读取', {
          details: { reason: 'evaluate_failed' },
        });
      const captureWidth = Math.max(1, Math.round(main.viewport.innerWidth * main.viewport.dpr));
      const captureHeight = Math.max(1, Math.round(main.viewport.innerHeight * main.viewport.dpr));
      let built: BuiltCaptureArtifacts;
      try {
        built = this.buildCaptureArtifacts(session, state, {
          epoch: req.epoch,
          seq: req.seq,
          captureWidth,
          captureHeight,
          actionAvailable: true,
        });
      } catch (error) {
        throw this.asFrameTreeError(error);
      }
      this.registerCaptureContext(session, state, built, req.epoch, true);
      const capturedMono = this.nowMono();
      return {
        session_id: req.session_id,
        epoch: req.epoch,
        seq: req.seq,
        image: null,
        structure: built.structure,
        pair: { kind: 'unverified', reason: 'unsupported' },
        coordinate_model: built.coordinateModel,
        captured_at_mono_ms: capturedMono,
        diagnostics: { adapter_ms: Math.max(0, capturedMono - startedMono), attempts: 1, pair_retries: 0 },
      };
    }

    // Image-only observation: one screenshot and a light geometry probe; never claims a verified pair.
    if (!need.structure) {
      let state: LiveState;
      try {
        state = await this.readLiveState(session, ctx, new Set<number>());
      } catch (error) {
        throw this.asFrameTreeError(error);
      }
      const shot = await this.takeScreenshot(session, ctx);
      const shotMono = this.nowMono();
      const main = state.samples[0];
      if (!main)
        throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', '主 frame 不可读取', {
          details: { reason: 'evaluate_failed' },
        });
      const actionAvailable =
        Math.abs(shot.width - main.viewport.innerWidth * main.viewport.dpr) <= 1 &&
        Math.abs(shot.height - main.viewport.innerHeight * main.viewport.dpr) <= 1;
      let built: BuiltCaptureArtifacts;
      try {
        built = this.buildCaptureArtifacts(session, state, {
          epoch: req.epoch,
          seq: req.seq,
          captureWidth: shot.width,
          captureHeight: shot.height,
          actionAvailable,
        });
      } catch (error) {
        throw this.asFrameTreeError(error);
      }
      this.registerCaptureContext(session, state, built, req.epoch, actionAvailable);
      const image = this.makeRawImage(shot, built.coordinateModel, req, shotMono);
      const capturedMono = this.nowMono();
      return {
        session_id: req.session_id,
        epoch: req.epoch,
        seq: req.seq,
        image,
        structure: null,
        pair: { kind: 'unverified', reason: 'unsupported' },
        coordinate_model: built.coordinateModel,
        captured_at_mono_ms: shotMono,
        diagnostics: { adapter_ms: Math.max(0, capturedMono - startedMono), attempts: 1, pair_retries: 0 },
      };
    }

    // Both media: up to two verified pairing attempts (cdp-dom-recheck).
    let attempts = 0;
    let lastReason: AttemptFailureReason = 'token_changed';
    let sawFrameError = false;
    let delivered: {
      state: LiveState;
      structure: RawStructure;
      built: BuiltCaptureArtifacts;
      shot: Screenshot;
      shotMono: number;
      actionAvailable: boolean;
    } | null = null;
    let verified: Extract<CapturePairProof, { kind: 'verified' }> | null = null;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      this.throwIfAborted(ctx);
      attempts = attempt;
      const attemptStart = this.nowMono();
      let preState: LiveState;
      try {
        preState = await this.readLiveState(session, ctx, 'all');
      } catch (error) {
        if (error instanceof FrameTreeError) {
          sawFrameError = true;
          lastReason = 'token_changed';
          continue;
        }
        throw error;
      }
      const tokenPre = computeSnapshotToken({
        generation: preState.generation,
        frames: preState.frames,
        samples: preState.samples,
        offsets: preState.offsets,
      });
      const shot = await this.takeScreenshot(session, ctx);
      const shotMono = this.nowMono();
      let deliveredState: LiveState;
      try {
        deliveredState = await this.readLiveState(session, ctx, 'all');
      } catch (error) {
        if (error instanceof FrameTreeError) {
          sawFrameError = true;
          lastReason = 'token_changed';
          continue;
        }
        throw error;
      }
      const mainSample = deliveredState.samples[0];
      if (!mainSample) {
        lastReason = 'token_changed';
        continue;
      }
      const actionAvailable =
        Math.abs(shot.width - mainSample.viewport.innerWidth * mainSample.viewport.dpr) <= 1 &&
        Math.abs(shot.height - mainSample.viewport.innerHeight * mainSample.viewport.dpr) <= 1;
      let deliveredBuilt: BuiltCaptureArtifacts;
      try {
        deliveredBuilt = this.buildCaptureArtifacts(session, deliveredState, {
          epoch: req.epoch,
          seq: req.seq,
          captureWidth: shot.width,
          captureHeight: shot.height,
          actionAvailable,
        });
      } catch (error) {
        if (error instanceof FrameTreeError) {
          lastReason = 'unsupported';
          continue;
        }
        throw error;
      }
      const fpDelivered = this.redactor.rawFingerprint(deliveredBuilt.structure);
      delivered = {
        state: deliveredState,
        structure: deliveredBuilt.structure,
        built: deliveredBuilt,
        shot,
        shotMono,
        actionAvailable,
      };
      verified = null;
      if (deliveredBuilt.structure.truncated) {
        // A truncated node set can never back a static frame.
        lastReason = 'unsupported';
        break;
      }
      if (!actionAvailable) {
        // Screenshot dimensions contradict CSS×DPR: no unique coordinate mapping, so the
        // sample stays dynamic and carries an empty action_spaces list.
        lastReason = 'unsupported';
        break;
      }
      // Pre structure is built from the pre-screenshot DOM with the capture's actual
      // scales (known after the screenshot) so fingerprints are comparable.
      let preBuilt: BuiltCaptureArtifacts;
      try {
        preBuilt = this.buildCaptureArtifacts(session, preState, {
          epoch: req.epoch,
          seq: req.seq,
          captureWidth: shot.width,
          captureHeight: shot.height,
          actionAvailable,
        });
      } catch (error) {
        if (error instanceof FrameTreeError) {
          lastReason = 'token_changed';
          continue;
        }
        throw error;
      }
      const fpPre = this.redactor.rawFingerprint(preBuilt.structure);
      let postState: LiveState;
      try {
        postState = await this.readLiveState(session, ctx, 'all');
      } catch (error) {
        if (error instanceof FrameTreeError) {
          sawFrameError = true;
          lastReason = 'token_changed';
          continue;
        }
        throw error;
      }
      let postBuilt: BuiltCaptureArtifacts;
      try {
        postBuilt = this.buildCaptureArtifacts(session, postState, {
          epoch: req.epoch,
          seq: req.seq,
          captureWidth: shot.width,
          captureHeight: shot.height,
          actionAvailable,
        });
      } catch (error) {
        if (error instanceof FrameTreeError) {
          lastReason = 'token_changed';
          continue;
        }
        throw error;
      }
      const fpPost = this.redactor.rawFingerprint(postBuilt.structure);
      const tokenPost = computeSnapshotToken({
        generation: postState.generation,
        frames: postState.frames,
        samples: postState.samples,
        offsets: postState.offsets,
      });
      const endMono = this.nowMono();
      const span = Math.max(0, endMono - attemptStart);
      if (tokenPre !== tokenPost) {
        lastReason = 'token_changed';
        continue;
      }
      if (fpPre !== fpDelivered || fpPost !== fpDelivered) {
        lastReason = 'hash_changed';
        continue;
      }
      if (span > this.config.frame.pair_max_span_ms) {
        lastReason = 'span_exceeded';
        continue;
      }
      verified = {
        kind: 'verified',
        pre_token: tokenPre,
        post_token: tokenPost,
        pre_raw_fingerprint: fpPre,
        post_raw_fingerprint: fpPost,
        delivered_raw_fingerprint: fpDelivered,
        captured_at_mono_ms: shotMono,
        span_ms: span,
        verifier: 'cdp-dom-recheck',
      };
      break;
    }

    if (!delivered) {
      throw new AutomationError(
        'WEBVIEW_CDP_UNAVAILABLE',
        sawFrameError ? 'WebView 结构采集失败' : 'WebView 配对采集失败',
        {
          retryable: true,
          details: {
            reason: sawFrameError || lastReason === 'unsupported' ? 'evaluate_failed' : 'capture_failed',
          },
        },
      );
    }
    const finalShot = delivered.shot;
    const image = this.makeRawImage(finalShot, delivered.built.coordinateModel, req, delivered.shotMono);
    const pair: CapturePairProof = verified ?? { kind: 'unverified', reason: lastReason };
    this.registerCaptureContext(
      session,
      delivered.state,
      delivered.built,
      req.epoch,
      delivered.actionAvailable,
    );
    const capturedMono = this.nowMono();
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image,
      structure: delivered.structure,
      pair,
      coordinate_model: delivered.built.coordinateModel,
      captured_at_mono_ms: delivered.shotMono,
      diagnostics: {
        adapter_ms: Math.max(0, capturedMono - startedMono),
        attempts,
        pair_retries: Math.max(0, attempts - 1),
      },
    };
  }

  // -------------------------------------------------------------------------
  // coordinate model
  // -------------------------------------------------------------------------

  async getCoordinateModel(
    session: AdapterSession,
    framePath: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    const internal = this.requireLiveSession(session.session_id);
    const epoch = internal.lastEpoch ?? ctx.trace.epoch ?? '';
    const context = internal.lastCaptureContext;
    if (context) {
      const frameIndex = findFrameIndex(context.frames, framePath);
      if (frameIndex === undefined) {
        throw new AutomationError('COORDINATE_UNAVAILABLE', 'frame_path 不存在于当前捕获几何', {
          retryable: false,
          details: { reason: 'frame_not_found' },
        });
      }
      return buildCoordinateModel({
        epoch: context.epoch,
        framePath,
        frameIndex,
        offsets: context.offsets,
        captureWidth: context.captureWidth,
        captureHeight: context.captureHeight,
        cssWidth: context.cssWidth,
        cssHeight: context.cssHeight,
        dpr: context.dpr,
        geometryDigest: context.digest,
        actionAvailable: context.actionAvailable,
      });
    }
    // No capture yet: derive a provisional model from the live light probe (DPR scale).
    try {
      const live = await this.readLiveState(internal, ctx, new Set<number>());
      const main = live.samples[0];
      if (!main)
        throw new AutomationError('COORDINATE_UNAVAILABLE', '主 frame 不可读取', {
          details: { reason: 'frame_unavailable' },
        });
      const frameIndex = findFrameIndex(live.frames, framePath);
      if (frameIndex === undefined) {
        throw new AutomationError('COORDINATE_UNAVAILABLE', 'frame_path 不存在', {
          retryable: false,
          details: { reason: 'frame_not_found' },
        });
      }
      const dpr = main.viewport.dpr > 0 ? main.viewport.dpr : 1;
      const cssWidth = main.viewport.innerWidth;
      const cssHeight = main.viewport.innerHeight;
      const captureWidth = Math.max(1, Math.round(cssWidth * dpr));
      const captureHeight = Math.max(1, Math.round(cssHeight * dpr));
      const scaleX = captureWidth / Math.max(1, cssWidth);
      const scaleY = captureHeight / Math.max(1, cssHeight);
      const viewports = live.samples.map((sample) => sample?.viewport ?? null);
      const digest = computeGeometryDigest({
        epoch,
        captureWidth,
        captureHeight,
        scaleX,
        scaleY,
        frames: live.frames,
        samples: viewports,
        offsets: live.offsets,
      });
      return buildCoordinateModel({
        epoch,
        framePath,
        frameIndex,
        offsets: live.offsets,
        captureWidth,
        captureHeight,
        cssWidth,
        cssHeight,
        dpr,
        geometryDigest: digest,
        actionAvailable: true,
      });
    } catch (error) {
      throw this.asFrameTreeError(error);
    }
  }

  // -------------------------------------------------------------------------
  // act: live geometry / element re-validation and input dispatch
  // -------------------------------------------------------------------------

  private async liveGeometry(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    fullFrames: ReadonlySet<number>,
  ): Promise<
    | { ok: true; context: CaptureContext; live: LiveState; digest: string }
    | { ok: false; outcome: AdapterActOutcome }
  > {
    // 帧绑定动作必须命中发布帧对应的坐标上下文；租约绑定的手动控制可以使用
    // 本会话最近一次已捕获的坐标上下文，并在下方读取实时状态来换算输入坐标。
    // 旧上下文只提供缩放/帧树基准，实时 DOM 状态与边界仍由 readLiveState 校验。
    const context =
      session.captureContexts.get(cmd.expected_geometry_digest) ??
      (cmd.frame_independent ? session.lastCaptureContext : undefined);
    if (!context) {
      return {
        ok: false,
        outcome: this.notApplied('COORDINATE_UNAVAILABLE', '缺少该几何摘要对应的坐标模型', {
          reason: 'coordinate_model_missing',
        }),
      };
    }
    let live: LiveState;
    try {
      live = await this.readLiveState(session, ctx, fullFrames);
    } catch (error) {
      if (error instanceof FrameTreeError) {
        return {
          ok: false,
          outcome: this.notApplied('STALE_REF', '无法读取当前界面几何', { reason: 'live_probe_failed' }),
        };
      }
      if (isAutomationError(error)) {
        if (error.safe.code === 'CANCELLED') return { ok: false, outcome: this.notAppliedError(error.safe) };
        return { ok: false, outcome: this.notAppliedError(error.safe) };
      }
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '无法读取当前界面几何', { reason: 'live_probe_failed' }),
      };
    }
    const viewports = live.samples.map((sample) => sample?.viewport ?? null);
    let digest: string;
    try {
      digest = computeGeometryDigest({
        epoch: context.epoch,
        captureWidth: context.captureWidth,
        captureHeight: context.captureHeight,
        scaleX: context.scaleX,
        scaleY: context.scaleY,
        frames: live.frames,
        samples: viewports,
        offsets: live.offsets,
      });
    } catch {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '无法校验当前界面几何', { reason: 'live_probe_failed' }),
      };
    }
    if (!cmd.frame_independent && digest !== cmd.expected_geometry_digest) {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '界面几何已变化，旧坐标/引用不可用', {
          reason: 'geometry_changed',
        }),
      };
    }
    return { ok: true, context, live, digest };
  }

  private resolveLiveElement(
    session: InternalSession,
    live: LiveState,
    context: CaptureContext,
    cmd: ActionCommandDispatch,
    requirement: 'click' | 'input',
  ):
    | { ok: true; node: RawNode; frameIndex: number; framePath: string[] }
    | { ok: false; outcome: AdapterActOutcome } {
    if (cmd.target.kind !== 'element') {
      return {
        ok: false,
        outcome: this.notApplied('INVALID_ARGUMENT', '该动作需要元素目标', { reason: 'invalid_target' }),
      };
    }
    const locator = cmd.target.locator;
    if (!locator || locator.type === 'point' || locator.type === 'ref') {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '动作目标缺少可复核的定位器', { reason: 'locator_missing' }),
      };
    }
    const framePath =
      cmd.target.frame_path && cmd.target.frame_path.length > 0 ? [...cmd.target.frame_path] : ['main'];
    const frameIndex = findFrameIndex(live.frames, framePath);
    if (frameIndex === undefined) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', 'frame_path 不存在于当前界面', {
          reason: 'frame_not_found',
        }),
      };
    }
    const main = live.samples[0];
    let liveStructure: RawStructure;
    try {
      liveStructure = buildRawStructure({
        epoch: context.epoch,
        captureSeq: 0,
        frames: live.frames,
        samples: live.samples,
        offsets: live.offsets,
        captureWidth: context.captureWidth,
        captureHeight: context.captureHeight,
        scaleX: context.scaleX,
        scaleY: context.scaleY,
        dpr: context.dpr,
        topUrl: main?.href ?? '',
        foregroundApp: session.packageName,
      });
    } catch {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '无法构建实时结构用于复核', { reason: 'live_probe_failed' }),
      };
    }
    const matches = matchLocatorInFrame(liveStructure.nodes, framePath, locator);
    if (matches.length === 0) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', '定位器在当前界面没有匹配元素', {
          reason: 'not_found',
        }),
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', '定位器在当前界面匹配到多个元素', {
          reason: 'ambiguous_match',
          match_count: matches.length,
        }),
      };
    }
    const node = matches[0]!;
    if (!node.visible) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', '目标元素当前不可见', { reason: 'not_visible' }),
      };
    }
    if (requirement === 'click' && !(node.clickable && node.enabled)) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', '目标元素当前不可点击', { reason: 'not_interactive' }),
      };
    }
    if (requirement === 'input' && !(node.inputable && node.enabled)) {
      return {
        ok: false,
        outcome: this.notApplied('ELEMENT_NOT_FOUND', '目标元素当前不可输入', { reason: 'not_interactive' }),
      };
    }
    const snapshotBounds = cmd.target.bounds_capture;
    if (!snapshotBounds) {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '动作目标缺少快照边界', { reason: 'missing_bounds' }),
      };
    }
    if (!(node.bounds.w > 0) || !(node.bounds.h > 0)) {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '目标元素当前没有可点击区域', { reason: 'bounds_changed' }),
      };
    }
    const tolerance = liveBoundsTolerance(snapshotBounds);
    if (centerDistance(snapshotBounds, node.bounds) > tolerance) {
      return {
        ok: false,
        outcome: this.notApplied('STALE_REF', '目标元素位置已变化', { reason: 'bounds_changed' }),
      };
    }
    return { ok: true, node, frameIndex, framePath };
  }

  private async dispatchCdp(
    session: InternalSession,
    method: string,
    params: Record<string, unknown>,
    ctx: OperationContext,
    state: DispatchState,
  ): Promise<{ ok: true } | { ok: false; error: AutomationError }> {
    state.sent = true;
    try {
      await this.cdp(session, method, params, ctx);
      state.succeeded += 1;
      return { ok: true };
    } catch (error) {
      if (isAutomationError(error)) return { ok: false, error };
      return {
        ok: false,
        error: new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 输入派发失败', {
          retryable: true,
          details: { reason: 'dispatch_failed', method },
        }),
      };
    }
  }

  /**
   * Converts a failed input dispatch into an outcome: a protocol rejection
   * before any command succeeded is confirmed not applied; anything after a
   * possible delivery is reported unknown (the core maps it to ACTION_UNCERTAIN).
   */
  private dispatchFailure(error: AutomationError, state: DispatchState): AdapterActOutcome {
    const reason = errorReason(error);
    if (state.succeeded === 0) {
      if (error.safe.code === 'CANCELLED') return this.notAppliedError(error.safe);
      if (error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' && reason === 'cdp_error')
        return this.notAppliedError(error.safe);
    }
    const details: Record<string, SafeDetail> = {
      ...(error.safe.details ?? {}),
      dispatch_state: state.succeeded > 0 || state.sent ? 'possibly_delivered' : 'not_sent',
    };
    return this.unknownFrom({ ...error.safe, details });
  }

  /** 元素点击/输入聚焦的 CSS 坐标：按配置在元素范围内随机落点，并校验在视口内。 */
  private captureClickCss(
    context: CaptureContext,
    bounds: Rect,
    seed: string,
  ): { x: number; y: number } | null {
    if (!(bounds.w > 0) || !(bounds.h > 0)) return null;
    const point = this.humanizeEnabled()
      ? humanizeClickPoint(bounds, {
          seed,
          screen: { width: context.captureWidth, height: context.captureHeight },
        })
      : { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
    const x = point.x / context.scaleX;
    const y = point.y / context.scaleY;
    if (!(x >= 0) || !(y >= 0) || x >= context.cssWidth || y >= context.cssHeight) return null;
    return { x, y };
  }

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    const session = this.sessions.get(cmd.session_id);
    if (!session) {
      return this.notApplied('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 会话不存在', {
        reason: 'session_not_found',
      });
    }
    if (session.closed || session.client.isClosed) {
      return this.notApplied('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 连接已断开', {
        reason: 'connection_closed',
      });
    }
    try {
      switch (cmd.action) {
        case 'click':
          return await this.actClick(session, cmd, ctx);
        case 'swipe':
          return await this.actSwipe(session, cmd, ctx);
        case 'input':
          return await this.actInput(session, cmd, ctx);
        case 'set_text':
          return await this.actSetText(session, cmd, ctx);
        case 'key':
          return await this.actKey(session, cmd, ctx);
        case 'navigate':
          return await this.actNavigate(session, cmd, ctx);
        default:
          return this.notApplied('CAPABILITY_UNSUPPORTED', 'WebView CDP 不支持该动作', {
            reason: 'action_not_supported',
            action: cmd.action,
          });
      }
    } catch (error) {
      // Helpers convert failures after dispatch to `unknown`; reaching here means the
      // failure happened before any input was sent, so it is safe to report not_applied.
      if (isAutomationError(error)) {
        if (error.safe.code === 'CANCELLED') return this.notAppliedError(error.safe);
        return this.notAppliedError(error.safe);
      }
      return this.notApplied('WEBVIEW_CDP_UNAVAILABLE', 'WebView CDP 动作执行失败', {
        reason: 'action_failed',
      });
    }
  }

  private expectedFrameIndexHint(context: CaptureContext, cmd: ActionCommandDispatch): number | undefined {
    if (cmd.target.kind !== 'element') return undefined;
    const framePath =
      cmd.target.frame_path && cmd.target.frame_path.length > 0 ? cmd.target.frame_path : ['main'];
    return findFrameIndex(context.frames, framePath);
  }

  private async actClick(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const rawButton = cmd.params.button ?? 'left';
    const rawCount = cmd.params.count ?? 1;
    if (rawButton !== 'left' && rawButton !== 'right' && rawButton !== 'middle') {
      return this.notApplied('INVALID_ARGUMENT', 'click.button 非法', { reason: 'invalid_button' });
    }
    if (rawCount !== 1 && rawCount !== 2) {
      return this.notApplied('INVALID_ARGUMENT', 'click.count 非法', { reason: 'invalid_count' });
    }
    const button: 'left' | 'right' | 'middle' = rawButton;
    const count: 1 | 2 = rawCount;
    const contextHint = session.captureContexts.get(cmd.expected_geometry_digest);
    const fullFrames = new Set<number>();
    const hint = contextHint ? this.expectedFrameIndexHint(contextHint, cmd) : undefined;
    if (hint !== undefined) fullFrames.add(hint);

    if (cmd.target.kind === 'element') {
      const geo = await this.liveGeometry(session, cmd, ctx, fullFrames);
      if (!geo.ok) return geo.outcome;
      const resolved = this.resolveLiveElement(session, geo.live, geo.context, cmd, 'click');
      if (!resolved.ok) return resolved.outcome;
      const capturePoint = this.humanizeEnabled()
        ? humanizeClickPoint(resolved.node.bounds, {
            seed: humanizeSeed(cmd.cmd_id, 'click', cmd.target.node_id ?? ''),
            screen: { width: geo.context.captureWidth, height: geo.context.captureHeight },
          })
        : {
            x: resolved.node.bounds.x + resolved.node.bounds.w / 2,
            y: resolved.node.bounds.y + resolved.node.bounds.h / 2,
          };
      const center = {
        x: capturePoint.x / geo.context.scaleX,
        y: capturePoint.y / geo.context.scaleY,
      };
      if (
        !(resolved.node.bounds.w > 0) ||
        !(resolved.node.bounds.h > 0) ||
        !(center.x >= 0) ||
        !(center.y >= 0) ||
        center.x >= geo.context.cssWidth ||
        center.y >= geo.context.cssHeight
      ) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '目标元素当前不在可点击范围内', {
          reason: 'point_out_of_bounds',
        });
      }
      if (!geo.context.actionAvailable) {
        const fallback = await this.tryAdbClickFallback(
          session,
          geo.context,
          capturePoint,
          button,
          count,
          ctx,
        );
        if (fallback) return fallback;
        return this.notApplied('COORDINATE_UNAVAILABLE', '截图尺寸与 DPR 不一致，CDP 坐标映射不可用', {
          reason: 'capture_scale_mismatch',
        });
      }
      return this.dispatchClick(session, center, button, count, ctx);
    }

    if (cmd.target.kind === 'point') {
      const locator = cmd.target.locator;
      if (!locator || locator.type !== 'point') {
        return this.notApplied('INVALID_ARGUMENT', '点点击目标缺少 point 定位器', {
          reason: 'point_missing',
        });
      }
      const px = locator.x;
      const py = locator.y;
      if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0) {
        return this.notApplied('INVALID_ARGUMENT', '点坐标非法', { reason: 'point_out_of_bounds' });
      }
      const geo = await this.liveGeometry(session, cmd, ctx, new Set<number>());
      if (!geo.ok) return geo.outcome;
      if (px >= geo.context.captureWidth || py >= geo.context.captureHeight) {
        return this.notApplied('INVALID_ARGUMENT', '点坐标超出当前捕获空间', {
          reason: 'point_out_of_bounds',
        });
      }
      if (!geo.context.actionAvailable) {
        const fallback = await this.tryAdbClickFallback(
          session,
          geo.context,
          { x: px, y: py },
          button,
          count,
          ctx,
        );
        if (fallback) return fallback;
        return this.notApplied('COORDINATE_UNAVAILABLE', '截图尺寸与 DPR 不一致，CDP 坐标映射不可用', {
          reason: 'capture_scale_mismatch',
        });
      }
      const x = px / geo.context.scaleX;
      const y = py / geo.context.scaleY;
      if (!(x >= 0) || !(y >= 0) || x >= geo.context.cssWidth || y >= geo.context.cssHeight) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '点坐标不在动作空间内', {
          reason: 'point_out_of_bounds',
        });
      }
      return this.dispatchClick(session, { x, y }, button, count, ctx);
    }

    return this.notApplied('INVALID_ARGUMENT', 'click 需要元素或点目标', { reason: 'invalid_target' });
  }

  private async dispatchClick(
    session: InternalSession,
    point: { x: number; y: number },
    button: 'left' | 'right' | 'middle',
    count: 1 | 2,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const buttonsBit = button === 'left' ? 1 : button === 'right' ? 2 : 4;
    const state: DispatchState = { sent: false, succeeded: 0 };
    for (let clickIndex = 1; clickIndex <= count; clickIndex += 1) {
      const pressed = await this.dispatchCdp(
        session,
        'Input.dispatchMouseEvent',
        {
          type: 'mousePressed',
          x: point.x,
          y: point.y,
          button,
          buttons: buttonsBit,
          clickCount: clickIndex,
        },
        ctx,
        state,
      );
      if (!pressed.ok) return this.dispatchFailure(pressed.error, state);
      const released = await this.dispatchCdp(
        session,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseReleased',
          x: point.x,
          y: point.y,
          button,
          buttons: 0,
          clickCount: clickIndex,
        },
        ctx,
        state,
      );
      if (!released.ok) return this.dispatchFailure(released.error, state);
    }
    return { outcome: 'applied', detail: { button, count, space: 'cdp.input' } };
  }

  private async actSwipe(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const from = cmd.params.from as { x?: unknown; y?: unknown } | undefined;
    const to = cmd.params.to as { x?: unknown; y?: unknown } | undefined;
    const durationRaw = cmd.params.duration_ms ?? 300;
    if (
      !from ||
      typeof from !== 'object' ||
      typeof from.x !== 'number' ||
      typeof from.y !== 'number' ||
      !to ||
      typeof to !== 'object' ||
      typeof to.x !== 'number' ||
      typeof to.y !== 'number' ||
      !Number.isFinite(from.x) ||
      !Number.isFinite(from.y) ||
      !Number.isFinite(to.x) ||
      !Number.isFinite(to.y) ||
      typeof durationRaw !== 'number' ||
      !Number.isInteger(durationRaw) ||
      durationRaw < 50 ||
      durationRaw > 5000
    ) {
      return this.notApplied('INVALID_ARGUMENT', 'swipe 参数非法', { reason: 'invalid_swipe_params' });
    }
    const fromX = from.x;
    const fromY = from.y;
    const toX = to.x;
    const toY = to.y;
    const durationMs = durationRaw;
    // 滑动依赖实时视口与坐标比例；租约绑定模式由 liveGeometry 回退到最近
    // 已捕获的坐标上下文，再按实时状态计算各步鼠标/触摸事件的位置。
    const geo = await this.liveGeometry(session, cmd, ctx, new Set<number>());
    if (!geo.ok) return geo.outcome;
    const context = geo.context;
    const inCapture = (x: number, y: number): boolean =>
      x >= 0 && y >= 0 && x < context.captureWidth && y < context.captureHeight;
    if (!inCapture(fromX, fromY) || !inCapture(toX, toY)) {
      return this.notApplied('INVALID_ARGUMENT', 'swipe 起终点超出捕获空间', {
        reason: 'point_out_of_bounds',
      });
    }
    if (!context.actionAvailable) {
      const fallback = await this.tryAdbSwipeFallback(
        session,
        context,
        { x: fromX, y: fromY },
        { x: toX, y: toY },
        durationMs,
        ctx,
      );
      if (fallback) return fallback;
      return this.notApplied('COORDINATE_UNAVAILABLE', '截图尺寸与 DPR 不一致，CDP 坐标映射不可用', {
        reason: 'capture_scale_mismatch',
      });
    }
    const swipePath = this.humanizeEnabled()
      ? humanizeSwipePath(
          { x: fromX, y: fromY },
          { x: toX, y: toY },
          {
            seed: humanizeSeed(cmd.cmd_id, 'swipe', cmd.target?.node_id ?? ''),
            screen: { width: context.captureWidth, height: context.captureHeight },
          },
        )
      : [
          { x: fromX, y: fromY },
          { x: toX, y: toY },
        ];
    const pathCss = swipePath.map((point) => ({
      x: Math.min(Math.max(0, point.x / context.scaleX), Math.max(0, context.cssWidth - 0.001)),
      y: Math.min(Math.max(0, point.y / context.scaleY), Math.max(0, context.cssHeight - 0.001)),
    }));
    const start = pathCss[0]!;
    const end = pathCss[pathCss.length - 1]!;
    const inside = (p: { x: number; y: number }): boolean =>
      p.x >= 0 && p.y >= 0 && p.x < context.cssWidth && p.y < context.cssHeight;
    if (!inside(start) || !inside(end)) {
      return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标不在动作空间内', {
        reason: 'point_out_of_bounds',
      });
    }
    const state: DispatchState = { sent: false, succeeded: 0 };
    const steps = 10;
    const first = await this.dispatchCdp(
      session,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: start.x,
        y: start.y,
        button: 'none',
        buttons: 0,
      },
      ctx,
      state,
    );
    if (!first.ok) return this.dispatchFailure(first.error, state);
    const down = await this.dispatchCdp(
      session,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: start.x,
        y: start.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      },
      ctx,
      state,
    );
    if (!down.ok) return this.dispatchFailure(down.error, state);
    if (pathCss.length > 2) {
      // 人工化弧线：按采样出的曲线点依次派发 mouseMoved，并按绝对目标时刻节拍
      // 等待，避免旧实现瞬间派发完（总耗时远短于 duration_ms），也避免多点累积超时。
      const gestureStartMono = this.nowMono();
      const moves = pathCss.length - 1;
      for (let index = 1; index < pathCss.length; index += 1) {
        const due = gestureStartMono + Math.round((durationMs * index) / moves);
        await this.waitUntilMono(due, ctx);
        const point = pathCss[index]!;
        const move = await this.dispatchCdp(
          session,
          'Input.dispatchMouseEvent',
          {
            type: 'mouseMoved',
            x: point.x,
            y: point.y,
            button: 'left',
            buttons: 1,
          },
          ctx,
          state,
        );
        if (!move.ok) return this.dispatchFailure(move.error, state);
      }
    } else {
      for (let step = 1; step <= steps; step += 1) {
        const fraction = step / steps;
        const move = await this.dispatchCdp(
          session,
          'Input.dispatchMouseEvent',
          {
            type: 'mouseMoved',
            x: start.x + (end.x - start.x) * fraction,
            y: start.y + (end.y - start.y) * fraction,
            button: 'left',
            buttons: 1,
          },
          ctx,
          state,
        );
        if (!move.ok) return this.dispatchFailure(move.error, state);
      }
    }
    const up = await this.dispatchCdp(
      session,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: end.x,
        y: end.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      },
      ctx,
      state,
    );
    if (!up.ok) return this.dispatchFailure(up.error, state);
    return {
      outcome: 'applied',
      detail: { steps, duration_ms: durationMs, space: 'cdp.input' },
      // 人工化多点滑动回传实际捕获空间轨迹；直线回退不带 points 保持旧叠加行为。
      ...(pathCss.length > 2 ? { swipe_path_capture: swipePath } : {}),
    };
  }

  private async focusByClick(
    session: InternalSession,
    point: { x: number; y: number },
    ctx: OperationContext,
  ): Promise<{ ok: true } | { ok: false; outcome: AdapterActOutcome }> {
    const result = await this.dispatchClick(session, point, 'left', 1, ctx);
    if (result.outcome !== 'applied') return { ok: false, outcome: result };
    return { ok: true };
  }

  private async actInput(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const text = cmd.params.text;
    if (typeof text !== 'string' || text.length < 1 || text.length > 4096) {
      return this.notApplied('INVALID_ARGUMENT', 'input.text 长度必须为 1..4096', { reason: 'invalid_text' });
    }
    if (cmd.target.kind === 'element') {
      const contextHint = session.captureContexts.get(cmd.expected_geometry_digest);
      const fullFrames = new Set<number>();
      const hint = contextHint ? this.expectedFrameIndexHint(contextHint, cmd) : undefined;
      if (hint !== undefined) fullFrames.add(hint);
      const geo = await this.liveGeometry(session, cmd, ctx, fullFrames);
      if (!geo.ok) return geo.outcome;
      const resolved = this.resolveLiveElement(session, geo.live, geo.context, cmd, 'input');
      if (!resolved.ok) return resolved.outcome;
      const center = this.captureClickCss(
        geo.context,
        resolved.node.bounds,
        humanizeSeed(cmd.cmd_id, 'input-focus', cmd.target.node_id ?? ''),
      );
      if (!center)
        return this.notApplied('COORDINATE_UNAVAILABLE', '目标输入框当前不在可点击范围内', {
          reason: 'point_out_of_bounds',
        });
      if (!geo.context.actionAvailable) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '截图尺寸与 DPR 不一致，无法聚焦输入框', {
          reason: 'capture_scale_mismatch',
        });
      }
      // Click only focuses the field; text is inserted exclusively through Input.insertText.
      const focused = await this.focusByClick(session, center, ctx);
      if (!focused.ok) return focused.outcome;
      const frameId = geo.live.frames[resolved.frameIndex]?.frameId;
      if (!frameId)
        return this.notApplied('STALE_REF', '目标 frame 已不存在', { reason: 'geometry_changed' });
      let caret: Record<string, unknown>;
      try {
        caret = await this.evaluateJsonInFrame(session, frameId, CARET_TO_END_SOURCE, ctx);
      } catch (error) {
        if (isAutomationError(error) && error.safe.code === 'CANCELLED')
          return this.notAppliedError(error.safe);
        return this.notApplied('INPUT_UNSUPPORTED', '无法聚焦目标输入框，尚未输入任何文本', {
          reason: 'focus_failed',
        });
      }
      if (caret.ok !== true) {
        return this.notApplied('INPUT_UNSUPPORTED', '目标元素无法接受文本输入，尚未输入任何文本', {
          reason: 'focus_failed',
        });
      }
      const state: DispatchState = { sent: false, succeeded: 0 };
      const inserted = await this.dispatchCdp(session, 'Input.insertText', { text }, ctx, state);
      if (!inserted.ok) {
        const reason = errorReason(inserted.error);
        if (inserted.error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' && reason === 'cdp_error') {
          return this.notApplied('INPUT_UNSUPPORTED', 'WebView 拒绝文本输入，未写入文本', {
            reason: 'insert_failed',
          });
        }
        return this.dispatchFailure(inserted.error, { ...state, succeeded: 1 });
      }
      return { outcome: 'applied', detail: { text_length: text.length } };
    }
    if (cmd.target.kind === 'focus' || cmd.target.kind === 'none') {
      const geo = await this.liveGeometry(session, cmd, ctx, new Set<number>());
      if (!geo.ok) return geo.outcome;
      const state: DispatchState = { sent: false, succeeded: 0 };
      const inserted = await this.dispatchCdp(session, 'Input.insertText', { text }, ctx, state);
      if (!inserted.ok) {
        const reason = errorReason(inserted.error);
        if (inserted.error.safe.code === 'WEBVIEW_CDP_UNAVAILABLE' && reason === 'cdp_error') {
          return this.notApplied('INPUT_UNSUPPORTED', 'WebView 拒绝文本输入，未写入文本', {
            reason: 'insert_failed',
          });
        }
        return this.dispatchFailure(inserted.error, state);
      }
      return { outcome: 'applied', detail: { text_length: text.length } };
    }
    return this.notApplied('INVALID_ARGUMENT', 'input 目标类型非法', { reason: 'invalid_target' });
  }

  private keyEventParams(
    key: { key: string; code: string; vk: number; text?: string },
    type: 'keyDown' | 'keyUp' | 'rawKeyDown',
    modifiers?: number,
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {
      type,
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.vk,
      nativeVirtualKeyCode: key.vk,
    };
    if (modifiers !== undefined) params.modifiers = modifiers;
    if (type === 'keyDown' && key.text !== undefined) params.text = key.text;
    return params;
  }

  private async actSetText(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const text = cmd.params.text;
    if (typeof text !== 'string' || text.length > 4096) {
      return this.notApplied('INVALID_ARGUMENT', 'set_text.text 长度必须为 0..4096', {
        reason: 'invalid_text',
      });
    }
    if (cmd.target.kind !== 'element') {
      return this.notApplied('INVALID_ARGUMENT', 'set_text 需要元素目标', {
        reason: 'set_text_requires_element',
      });
    }
    const contextHint = session.captureContexts.get(cmd.expected_geometry_digest);
    const fullFrames = new Set<number>();
    const hint = contextHint ? this.expectedFrameIndexHint(contextHint, cmd) : undefined;
    if (hint !== undefined) fullFrames.add(hint);
    const geo = await this.liveGeometry(session, cmd, ctx, fullFrames);
    if (!geo.ok) return geo.outcome;
    const resolved = this.resolveLiveElement(session, geo.live, geo.context, cmd, 'input');
    if (!resolved.ok) return resolved.outcome;
    const center = this.captureClickCss(
      geo.context,
      resolved.node.bounds,
      humanizeSeed(cmd.cmd_id, 'input-focus', cmd.target.node_id ?? ''),
    );
    if (!center)
      return this.notApplied('COORDINATE_UNAVAILABLE', '目标输入框当前不在可点击范围内', {
        reason: 'point_out_of_bounds',
      });
    if (!geo.context.actionAvailable) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '截图尺寸与 DPR 不一致，无法聚焦输入框', {
        reason: 'capture_scale_mismatch',
      });
    }
    // Dedicated dispatch state spans focus click, select-all, clear and insertion:
    // a failure after the focus click is conservatively reported as unknown.
    const state: DispatchState = { sent: false, succeeded: 0 };
    const press = await this.dispatchCdp(
      session,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: center.x,
        y: center.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      },
      ctx,
      state,
    );
    if (!press.ok) return this.dispatchFailure(press.error, state);
    const release = await this.dispatchCdp(
      session,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: center.x,
        y: center.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      },
      ctx,
      state,
    );
    if (!release.ok) return this.dispatchFailure(release.error, state);
    // Select all with Ctrl+A (modifiers bit 2 = Ctrl), then replace via insertText or clear with Delete.
    const selectAllDown = await this.dispatchCdp(
      session,
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: 2,
      },
      ctx,
      state,
    );
    if (!selectAllDown.ok) return this.dispatchFailure(selectAllDown.error, state);
    const selectAllUp = await this.dispatchCdp(
      session,
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: 2,
      },
      ctx,
      state,
    );
    if (!selectAllUp.ok) return this.dispatchFailure(selectAllUp.error, state);
    if (text.length === 0) {
      const delDown = await this.dispatchCdp(
        session,
        'Input.dispatchKeyEvent',
        this.keyEventParams(KEY_TABLE.delete!, 'rawKeyDown'),
        ctx,
        state,
      );
      if (!delDown.ok) return this.dispatchFailure(delDown.error, state);
      const delUp = await this.dispatchCdp(
        session,
        'Input.dispatchKeyEvent',
        this.keyEventParams(KEY_TABLE.delete!, 'keyUp'),
        ctx,
        state,
      );
      if (!delUp.ok) return this.dispatchFailure(delUp.error, state);
      return { outcome: 'applied', detail: { text_length: 0, cleared: true } };
    }
    const inserted = await this.dispatchCdp(session, 'Input.insertText', { text }, ctx, state);
    if (!inserted.ok) return this.dispatchFailure(inserted.error, state);
    return { outcome: 'applied', detail: { text_length: text.length } };
  }

  private async actKey(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const keyName = cmd.params.key;
    if (typeof keyName !== 'string' || !(keyName in KEY_TABLE)) {
      // volume_up/volume_down and any other key are outside this adapter's declared key set.
      return this.notApplied('CAPABILITY_UNSUPPORTED', 'WebView CDP 仅支持 enter/tab/escape/delete 按键', {
        reason: 'key_not_supported',
      });
    }
    // 实时读取共享运行时策略：工作台或经用户确认的授权流程可热启用系统键，
    // 不能被启动时的静态 config 快照继续拒绝。
    if (!runtimeSafetyFor(this.config).allowSystemKeys()) {
      return this.notApplied('PERMISSION_DENIED', '未允许系统按键', { reason: 'system_keys_not_allowed' });
    }
    // 按键只走 CDP 键盘事件，不需要任何捕获几何；租约绑定的手动按键即使
    // 预览帧失效、坐标模型不可用也仍按实时 WebView 连接派发。
    if (!cmd.frame_independent) {
      const geo = await this.liveGeometry(session, cmd, ctx, new Set<number>());
      if (!geo.ok) return geo.outcome;
    }
    const key = KEY_TABLE[keyName]!;
    const state: DispatchState = { sent: false, succeeded: 0 };
    const down = await this.dispatchCdp(
      session,
      'Input.dispatchKeyEvent',
      this.keyEventParams(key, 'keyDown'),
      ctx,
      state,
    );
    if (!down.ok) return this.dispatchFailure(down.error, state);
    const up = await this.dispatchCdp(
      session,
      'Input.dispatchKeyEvent',
      this.keyEventParams(key, 'keyUp'),
      ctx,
      state,
    );
    if (!up.ok) return this.dispatchFailure(up.error, state);
    return { outcome: 'applied', detail: { key: keyName } };
  }

  private async actNavigate(
    session: InternalSession,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    if (!session.fetchEnabled || !session.capabilities.includes('navigate')) {
      return this.notApplied('CAPABILITY_UNSUPPORTED', 'WebView 当前不具备已启用 Fetch 拦截的导航能力', {
        reason: 'navigate_unavailable',
      });
    }
    const rawUrl = cmd.params.url;
    if (typeof rawUrl !== 'string' || rawUrl.length < 1 || rawUrl.length > 4096) {
      return this.notApplied('INVALID_ARGUMENT', 'navigate.url 非法', { reason: 'invalid_url' });
    }
    const classification = classifyNavigationUrl(rawUrl, this.config);
    if (!classification.allowed) {
      return this.notApplied('PERMISSION_DENIED', '导航目标来源或协议未授权', {
        reason: classification.reason ?? 'origin_not_allowed',
      });
    }
    const geo = await this.liveGeometry(session, cmd, ctx, new Set<number>());
    if (!geo.ok) return geo.outcome;
    const beforeBlocked = session.blockedNavigations;
    let result: { frameId?: unknown; errorText?: unknown; isDownload?: unknown };
    try {
      result = await this.cdp<{ frameId?: unknown; errorText?: unknown; isDownload?: unknown }>(
        session,
        'Page.navigate',
        { url: rawUrl },
        ctx,
      );
    } catch (error) {
      if (!isAutomationError(error)) {
        return this.unknownFrom(
          new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 导航结果不确定', {
            retryable: true,
            details: { reason: 'dispatch_uncertain' },
          }).safe,
        );
      }
      // A protocol rejection means the navigation command was refused before it started.
      if (errorReason(error) === 'cdp_error') return this.notAppliedError(error.safe);
      // Timeout/abort/disconnect after sending a navigation can leave it in flight.
      return this.unknownFrom(error.safe);
    }
    if (typeof result.errorText === 'string' && result.errorText.length > 0) {
      if (result.errorText === 'net::ERR_BLOCKED_BY_CLIENT') {
        return this.notApplied('PERMISSION_DENIED', '导航被来源拦截规则阻止', {
          reason: 'navigation_blocked',
        });
      }
      const netError = /^net::[A-Z0-9_]+$/.test(result.errorText) ? result.errorText : 'net::ERR_FAILED';
      return this.notApplied('ADAPTER_UNAVAILABLE', 'WebView 导航失败', {
        reason: 'navigate_failed',
        net_error: netError,
      });
    }
    if (result.isDownload === true) {
      return this.notApplied('CAPABILITY_UNSUPPORTED', '导航触发了下载而非页面跳转', {
        reason: 'navigate_download',
      });
    }
    if (session.blockedNavigations > beforeBlocked && typeof result.frameId !== 'string') {
      // Fetch blocked the navigation and the runtime reported no frame: fail closed.
      return this.notApplied('PERMISSION_DENIED', '导航被来源拦截规则阻止', { reason: 'navigation_blocked' });
    }
    const parsed = new URL(rawUrl);
    return { outcome: 'applied', detail: { origin: parsed.origin, path: parsed.pathname } };
  }

  // -------------------------------------------------------------------------
  // ADB touch fallback (only when explicitly allowed and uniquely mappable)
  // -------------------------------------------------------------------------

  private async findUniqueWebViewWindow(
    session: InternalSession,
    ctx: OperationContext,
  ): Promise<{ x: number; y: number; w: number; h: number } | null> {
    let rect: { x: number; y: number; w: number; h: number } | null = null;
    try {
      const remaining = Math.max(1, this.remainingMs(ctx) || 1);
      const dump = await runAdbSerial(
        this.host,
        this.config,
        session.serial,
        ['shell', 'uiautomator', 'dump', UIAUTOMATOR_DUMP_PATH],
        {
          signal: ctx.signal,
          timeoutMs: Math.max(1, Math.min(5_000, remaining)),
          maxBytes: 64 * 1024,
        },
      );
      if (dump.code !== 0) return null;
      const cat = await runAdbSerial(
        this.host,
        this.config,
        session.serial,
        ['exec-out', 'cat', UIAUTOMATOR_DUMP_PATH],
        {
          signal: ctx.signal,
          timeoutMs: Math.max(1, Math.min(5_000, this.remainingMs(ctx) || 1)),
          maxBytes: 512 * 1024,
        },
      );
      if (cat.code !== 0) return null;
      const windows = parseWebViewWindows(cat.stdout, session.packageName);
      if (windows.length === 1) rect = windows[0]!;
      if (windows.length !== 1) {
        this.log('warn', 'webview_cdp.adb_fallback_unavailable', {
          session_id: session.session_id,
          reason: windows.length === 0 ? 'webview_window_not_found' : 'webview_window_ambiguous',
        });
      }
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      this.log('warn', 'webview_cdp.adb_fallback_unavailable', {
        session_id: session.session_id,
        reason: 'window_dump_failed',
      });
      return null;
    } finally {
      // Remove our own temporary dump file even when the caller context was aborted.
      await runAdbCleanup(this.host, this.config, [
        '-s',
        session.serial,
        'shell',
        'rm',
        '-f',
        UIAUTOMATOR_DUMP_PATH,
      ]);
    }
    return rect;
  }

  private async tryAdbClickFallback(
    session: InternalSession,
    context: CaptureContext,
    capturePoint: { x: number; y: number },
    button: 'left' | 'right' | 'middle',
    count: 1 | 2,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome | null> {
    if (!this.config.safety.allow_adb_webview_fallback) return null;
    if (button !== 'left') return null; // `input tap` can only express a left click; no silent button downgrade.
    const windowRect = await this.findUniqueWebViewWindow(session, ctx);
    if (!windowRect) return null;
    const screen = mapCapturePointToScreen(
      capturePoint,
      { width: context.captureWidth, height: context.captureHeight },
      windowRect,
    );
    if (!screen) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '点不在唯一 WebView 窗口映射范围内', {
        reason: 'fallback_point_out_of_bounds',
      });
    }
    this.log('warn', 'webview_cdp.adb_fallback', {
      session_id: session.session_id,
      fallback: 'adb_touch',
      reason: 'cdp_action_space_unavailable',
    });
    for (let tap = 0; tap < count; tap += 1) {
      const outcome = await this.runAdbInput(
        session,
        ['shell', 'input', 'tap', String(screen.x), String(screen.y)],
        ctx,
      );
      if (outcome) {
        // A second tap failing after the first was delivered cannot be classified as not applied.
        if (tap > 0 && outcome.outcome === 'not_applied') return { outcome: 'unknown', error: outcome.error };
        return outcome;
      }
    }
    return { outcome: 'applied', detail: { fallback: 'adb_touch', button, count, x: screen.x, y: screen.y } };
  }

  private async tryAdbSwipeFallback(
    session: InternalSession,
    context: CaptureContext,
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs: number,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome | null> {
    if (!this.config.safety.allow_adb_webview_fallback) return null;
    const windowRect = await this.findUniqueWebViewWindow(session, ctx);
    if (!windowRect) return null;
    const size = { width: context.captureWidth, height: context.captureHeight };
    const start = mapCapturePointToScreen(from, size, windowRect);
    const end = mapCapturePointToScreen(to, size, windowRect);
    if (!start || !end) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '滑动起终点不在唯一 WebView 窗口映射范围内', {
        reason: 'fallback_point_out_of_bounds',
      });
    }
    this.log('warn', 'webview_cdp.adb_fallback', {
      session_id: session.session_id,
      fallback: 'adb_touch',
      reason: 'cdp_action_space_unavailable',
    });
    const outcome = await this.runAdbInput(
      session,
      [
        'shell',
        'input',
        'swipe',
        String(start.x),
        String(start.y),
        String(end.x),
        String(end.y),
        String(durationMs),
      ],
      ctx,
    );
    if (outcome) return outcome;
    return {
      outcome: 'applied',
      detail: {
        fallback: 'adb_touch',
        duration_ms: durationMs,
        x: start.x,
        y: start.y,
        x2: end.x,
        y2: end.y,
      },
    };
  }

  /** Runs one ADB `input` command. Returns an outcome only on failure; null means the command exited 0. */
  private async runAdbInput(
    session: InternalSession,
    args: readonly string[],
    ctx: OperationContext,
  ): Promise<AdapterActOutcome | null> {
    const started = this.nowMono();
    try {
      const result = await runAdbSerial(this.host, this.config, session.serial, args, {
        signal: ctx.signal,
        timeoutMs: Math.max(1, Math.min(5_000, this.remainingMs(ctx) || 1)),
        maxBytes: 16 * 1024,
      });
      session.lastAdbInputLatencyMs = Math.max(0, this.nowMono() - started);
      if (result.code === 0) return null;
      return this.notApplied('ADAPTER_UNAVAILABLE', 'ADB 触摸回退命令失败', { reason: 'fallback_failed' });
    } catch (error) {
      if (isAutomationError(error)) {
        const reason = errorReason(error);
        if (error.safe.code === 'CANCELLED') return this.unknownFrom(error.safe);
        if (reason === 'adb_timeout') {
          // The tap/swipe may have reached the device before the command timed out.
          return this.unknownFrom(error.safe);
        }
        return this.notAppliedError(error.safe);
      }
      return this.unknownFrom(
        new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'ADB 触摸回退结果不确定', {
          retryable: true,
          details: { reason: 'fallback_uncertain' },
        }).safe,
      );
    }
  }

  // -------------------------------------------------------------------------
  // metrics / health
  // -------------------------------------------------------------------------

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    const capturedAt = this.nowWall();
    const unavailable = [...ALL_METRIC_NAMES];
    const base: AdapterMetricsBatch = { captured_at_ms: capturedAt, items: [], unavailable };
    const session = this.sessions.get(req.session_id);
    if (!session || session.closed || session.client.isClosed || !session.performanceAvailable) return base;
    if (req.signal?.aborted === true || ctx.signal.aborted) return base;
    // Link the optional request-level signal with the operation signal without leaking listeners.
    const controller = new AbortController();
    const onCtxAbort = (): void => controller.abort();
    const onReqAbort = (): void => controller.abort();
    ctx.signal.addEventListener('abort', onCtxAbort, { once: true });
    req.signal?.addEventListener('abort', onReqAbort, { once: true });
    try {
      const timeout = Math.max(1, Math.min(this.remainingMs(ctx) || 1, 2_000));
      const response = await session.client.send<{ metrics?: unknown }>(
        'Performance.getMetrics',
        {},
        controller.signal,
        timeout,
      );
      const rawMetrics = Array.isArray(response.metrics) ? response.metrics : [];
      const values = new Map<string, number>();
      for (const metric of rawMetrics) {
        if (metric === null || typeof metric !== 'object') continue;
        const m = metric as { name?: unknown; value?: unknown };
        if (typeof m.name === 'string' && typeof m.value === 'number' && Number.isFinite(m.value))
          values.set(m.name, m.value);
      }
      const items: AdapterMetricsBatch['items'] = [];
      const missing: string[] = [];
      for (const def of PAGE_METRIC_DEFS) {
        const value = values.get(def.cdp);
        if (value === undefined) {
          missing.push(def.name);
          items.push({ name: def.name, value: null, unit: def.unit, source: 'cdp' });
        } else {
          items.push({ name: def.name, value: value * def.scale, unit: def.unit, source: 'cdp' });
        }
      }
      return { captured_at_ms: this.nowWall(), items, unavailable: missing };
    } catch {
      // Metrics are observational only: protocol/timeout failures yield unavailable items, never throw.
      return base;
    } finally {
      ctx.signal.removeEventListener('abort', onCtxAbort);
      req.signal?.removeEventListener('abort', onReqAbort);
    }
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.nowWall();
    const internal = this.sessions.get(session.session_id);
    const allDependent = sortedCapabilities([...WEBVIEW_CDP_CAPABILITIES, 'webview_cdp']);
    if (!internal) {
      return { available: false, connected: false, detail: 'session_not_found', sampled_at_ms: sampledAt };
    }
    if (internal.closed || internal.client.isClosed) {
      return {
        available: true,
        connected: false,
        degraded_capabilities: sortedCapabilities([
          ...internal.degradedCapabilities,
          ...internal.capabilities,
          'webview_cdp',
          ...allDependent,
        ]),
        consecutive_errors: internal.consecutiveErrors,
        owned_processes: [],
        detail: internal.disconnectReason ?? (internal.closed ? 'session_closed' : 'connection_closed'),
        sampled_at_ms: sampledAt,
      };
    }
    try {
      const timeout = Math.max(1, Math.min(1_000, this.remainingMs(ctx) || 1));
      const response = await internal.client.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        { expression: '1', returnByValue: true },
        ctx.signal,
        timeout,
      );
      const ok = response !== null && typeof response === 'object' && response.result?.value === 1;
      if (ok) {
        const result: AdapterHealth = {
          available: true,
          connected: true,
          consecutive_errors: internal.consecutiveErrors,
          owned_processes: [],
          detail: internal.degradedCapabilities.length > 0 ? 'degraded' : 'ok',
          sampled_at_ms: this.nowWall(),
        };
        if (internal.degradedCapabilities.length > 0) {
          result.degraded_capabilities = sortedCapabilities(internal.degradedCapabilities);
        }
        return result;
      }
      internal.consecutiveErrors += 1;
      return {
        available: true,
        connected: false,
        degraded_capabilities: sortedCapabilities([
          ...internal.degradedCapabilities,
          ...internal.capabilities,
          'webview_cdp',
          ...allDependent,
        ]),
        consecutive_errors: internal.consecutiveErrors,
        owned_processes: [],
        detail: internal.degradedCapabilities.length > 0 ? 'degraded' : 'health_probe_failed',
        sampled_at_ms: this.nowWall(),
      };
    } catch {
      internal.consecutiveErrors += 1;
      return {
        available: true,
        connected: false,
        degraded_capabilities: sortedCapabilities([
          ...internal.degradedCapabilities,
          ...internal.capabilities,
          'webview_cdp',
          ...allDependent,
        ]),
        consecutive_errors: internal.consecutiveErrors,
        owned_processes: [],
        detail: internal.degradedCapabilities.length > 0 ? 'degraded' : 'health_probe_failed',
        sampled_at_ms: this.nowWall(),
      };
    }
  }
}

/** Factory used by the composition root and tests. */
export function createWebViewCdpAdapter(options: WebViewCdpAdapterOptions): WebViewCdpAdapter {
  return new WebViewCdpAdapter(options);
}
