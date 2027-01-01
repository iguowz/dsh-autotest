import { randomBytes } from 'node:crypto';
import type { ResolvedConfig } from '../../contracts/config.js';
import { AutomationError, isAutomationError } from '../../contracts/errors.js';
import type { SafeError } from '../../contracts/errors.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import type {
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
  SafeActionDetail,
} from '../../contracts/raw.js';
import type {
  Affine2D,
  CapabilityName,
  ElementLocator,
  FramePath,
  MetricsRequest,
  Rect,
  TargetDescriptor,
  TargetScope,
} from '../../contracts/types.js';
import type { HostPorts, TimerHandle } from '../../ports/core.js';
import { originOf, sha256, sha256Jcs } from '../../core/canonical.js';
import { humanizeClickPoint, humanizeSeed, humanizeSwipePath } from '../../core/humanize.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { imageDimensions } from '../../core/image-codec.js';
import { Redactor } from '../../core/redactor.js';
import { loadPlaywrightModule } from '../../core/playwright-loader.js';
import {
  applyAffine,
  boundsWithinTolerance,
  buildCoordinateModelForFrame,
  buildUnavailableCoordinateModel,
  clipRect,
  deriveCaptureMetrics,
  sameFramePath,
  type CaptureMetrics,
  type FrameGeometry,
  type GeometryState,
  type Point2D,
  type Size,
} from './affine.js';
import {
  buildFrameNodes,
  FRAME_STATE_SCRIPT,
  normalizeFrameGeometryPayload,
  normalizeFramePayload,
  STATIC_SERIALIZER_SOURCE,
  type NormalizedFramePayload,
} from './dom.js';
import {
  classifyDocumentRequest,
  classifyNavigateUrl,
  classifyTargetUrl,
  isCdpEndpointAllowed,
  safeCdpEndpointHint,
  safeDisplayLabel,
  safeSchemeOf,
} from './guard.js';
import { evaluatePairProof, maxPairAttempts, unverifiedProof } from './pair.js';

export const PLAYWRIGHT_ADAPTER_ID = 'playwright-web';
export const PLAYWRIGHT_ADAPTER_VERSION = PLUGIN_VERSION;

/** v1 capability matrix for the Chromium baseline (detailed design §9.1 / §9.3). */
export const PW_BASE_CAPABILITIES: readonly CapabilityName[] = Object.freeze([
  'aria',
  'coordinate_transform',
  'frame_tree',
  'gesture',
  'input',
  'key_events',
  'navigate',
  'screenshot',
  'set_text',
  'text_input',
  'ui_tree',
  'url',
  'with_origin',
]);

export const PW_CDP_CAPABILITIES: readonly CapabilityName[] = Object.freeze(['metrics', 'perf_metrics']);

export function capabilitiesForPlaywright(cdpAvailable: boolean): CapabilityName[] {
  const caps = [...PW_BASE_CAPABILITIES];
  if (cdpAvailable) caps.push(...PW_CDP_CAPABILITIES);
  return [...new Set(caps)].sort() as CapabilityName[];
}

interface PerfMetricMapping {
  cdp: string;
  name: string;
  unit: AdapterMetricsBatch['items'][number]['unit'];
  scale: number;
}

/** CDP Performance.getMetrics names mapped to page.* metrics from §9.3. */
export const PW_PERF_METRICS: readonly PerfMetricMapping[] = Object.freeze([
  { cdp: 'TaskDuration', name: 'page.task_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'ScriptDuration', name: 'page.script_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'LayoutDuration', name: 'page.layout_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'RecalcStyleDuration', name: 'page.recalc_style_duration_ms', unit: 'ms', scale: 1000 },
  { cdp: 'LayoutCount', name: 'page.layout_count', unit: 'count', scale: 1 },
  { cdp: 'RecalcStyleCount', name: 'page.recalc_style_count', unit: 'count', scale: 1 },
  { cdp: 'JSHeapUsedSize', name: 'page.js_heap_used_bytes', unit: 'bytes', scale: 1 },
  { cdp: 'JSHeapTotalSize', name: 'page.js_heap_total_bytes', unit: 'bytes', scale: 1 },
  { cdp: 'Nodes', name: 'page.dom_nodes', unit: 'count', scale: 1 },
  { cdp: 'Documents', name: 'page.documents', unit: 'count', scale: 1 },
  { cdp: 'JSEventListeners', name: 'page.js_event_listeners', unit: 'count', scale: 1 },
]);

export const PW_CDP_METRIC_NAMES: readonly string[] = Object.freeze(PW_PERF_METRICS.map((item) => item.name));

const RAW_FINGERPRINTER = new Redactor({ policyVersion: 'playwright-adapter-raw-v1' });
const ROUTE_PATTERN = '**/*';
const ALLOWED_BUTTONS = new Set(['left', 'right', 'middle']);
/** CDP 触摸事件沿整个手势复用同一个触点 id，避免浏览器把滑动拆成多个触点。 */
const PLAYWRIGHT_TOUCH_POINT_ID = 1;
const KEY_PRESS_MAP: Record<string, string> = {
  enter: 'Enter',
  tab: 'Tab',
  escape: 'Escape',
  delete: 'Delete',
};
const UNSUPPORTED_ACTIONS = new Set(['home', 'back', 'launch', 'install', 'uninstall', 'switch_context']);

export interface PlaywrightAdapterOptions {
  config: ResolvedConfig;
  host: HostPorts;
  /** Optional injection point for tests / alternative Playwright installations. */
  playwrightLoader?: () => Promise<any>;
}

interface FrameEntry {
  frame: any;
  frame_path: string[];
  parentIndex: number;
}

interface FrameElementInfo {
  x: number;
  y: number;
  name: string;
  title: string;
}

interface LiveFrame {
  frame: any;
  frame_path: string[];
  url: string;
  title: string;
  name: string;
  offset: Point2D;
  scroll: Point2D;
  viewport: Size;
  dpr: number;
}

interface LiveGeometry {
  frames: LiveFrame[];
  main: LiveFrame;
  /** Cache key for screenshot-derived dimensions: only the main viewport/DPR matter. */
  key: string;
}

interface SnapshotFrame {
  frame: any;
  frame_path: string[];
  parentIndex: number;
  payload: NormalizedFramePayload;
  offset: Point2D;
  name: string;
  elementTitle: string;
}

interface SnapshotResult {
  frames: SnapshotFrame[];
  incomplete: boolean;
  truncated: boolean;
}

interface TokenFrame {
  frame: any;
  frame_path: string[];
  url: string;
  scroll: Point2D;
  viewport: Size;
  dpr: number;
  offset: Point2D;
}

interface CaptureDimensionCache extends CaptureMetrics {
  key: string;
}

type ListenerRecord = { event: string; handler: (...args: any[]) => void };

interface InternalSession {
  adapterSession: AdapterSession;
  target_id: string;
  session_id: string;
  page: any;
  closed: boolean;
  navGeneration: number;
  docTokens: WeakMap<object, string>;
  listeners: ListenerRecord[];
  routePattern: string;
  routeHandler: ((route: any, requestArg?: any) => Promise<void>) | null;
  blockedCount: number;
  cdpSession: any | null;
  cdpLost: boolean;
  perfEnabled: boolean;
  cdpFetchEnabled: boolean;
  cdpFetchHandler: ((event: any) => Promise<void>) | null;
  /** 当前会话是否具有触摸上下文：owned 取设备描述符 hasTouch，external 取页面运行时探测。 */
  hasTouch: boolean;
  /** Capabilities advertised at probe/open time; degraded = probeCapabilities - effective. */
  probeCapabilities: CapabilityName[];
  capabilities: CapabilityName[];
  lastEpoch: string | undefined;
  lastCaptureSpace: CaptureDimensionCache | undefined;
  coordinateDegraded: boolean;
  consecutiveErrors: number;
}

interface CaptureAttemptResult {
  pair: CapturePairProof;
  image: RawImage | null;
  structure: RawStructure | null;
  model: CoordinateModel;
  capture: CaptureMetrics;
  transformOk: boolean;
  captureKey: string;
  capturedAtMonoMs: number;
}

type PreparedAction =
  | { kind: 'click_element'; cssX: number; cssY: number; button: 'left' | 'right' | 'middle'; count: 1 | 2 }
  | { kind: 'click_point'; cssX: number; cssY: number; button: 'left' | 'right' | 'middle'; count: 1 | 2 }
  | {
      kind: 'swipe';
      fromCss: Point2D;
      toCss: Point2D;
      pointsCss: Point2D[];
      capturePoints: Point2D[];
      durationMs: number;
      steps: number;
    }
  | { kind: 'key'; keyName: string; pressKey: string }
  | { kind: 'input_element'; locator: any; text: string }
  | { kind: 'input_focus'; text: string }
  | { kind: 'set_text'; locator: any; text: string }
  | { kind: 'navigate'; url: string };

// ---------------------------------------------------------------------------
// Error helpers (safe errors only; raw Playwright messages never cross the boundary)
// ---------------------------------------------------------------------------

function cancelledError(): AutomationError {
  return new AutomationError('CANCELLED', '操作已取消', { details: { reason: 'aborted' } });
}

function actionTimeoutError(): AutomationError {
  return new AutomationError('ACTION_TIMEOUT', '适配器操作超时', {
    details: { reason: 'deadline_exceeded' },
  });
}

function assertNotCancelled(ctx: OperationContext): void {
  if (ctx.signal.aborted) throw cancelledError();
}

function adapterUnavailableError(reason: string, cause?: unknown): AutomationError {
  const opts: { retryable: boolean; cause_code?: string; details: Record<string, string> } = {
    retryable: true,
    details: { reason },
  };
  if (cause instanceof Error && cause.name.length > 0 && cause.name.length <= 64)
    opts.cause_code = cause.name;
  return new AutomationError('ADAPTER_UNAVAILABLE', 'Playwright 适配器不可用', opts);
}

function toAdapterUnavailable(error: unknown, reason: string): AutomationError {
  // AutomationErrors already carry safe, structured details; keep them untouched.
  if (isAutomationError(error)) return error;
  return adapterUnavailableError(reason, error);
}

function notApplied(error: AutomationError | SafeError): AdapterActOutcome {
  return { outcome: 'not_applied', error: isAutomationError(error) ? error.safe : error };
}

function uncertainOutcome(reason: string): AdapterActOutcome {
  return {
    outcome: 'unknown',
    error: new AutomationError('ACTION_UNCERTAIN', '动作已派发但结果不确定', {
      retryable: false,
      details: { reason },
    }).safe,
  };
}

function adapterUnavailableSafe(reason: string): SafeError {
  return adapterUnavailableError(reason).safe;
}

/**
 * 从已加载 Playwright 的 devices 表取出设备描述符。只接受自有属性且值必须是对象：
 * 不存在的名称、继承属性（如 constructor/__proto__）、数组或标量一律视为不可用，
 * 交由调用方转成 device_unavailable 的 probe 结果，而不是在启动阶段抛未捕获异常。
 */
function resolvePlaywrightDevice(playwright: any, name: string): Record<string, unknown> | null {
  try {
    const devices = playwright?.devices;
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return null;
    if (!Object.prototype.hasOwnProperty.call(devices, name)) return null;
    const descriptor = devices[name];
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return null;
    return descriptor as Record<string, unknown>;
  } catch {
    // 自定义 loader 的 devices 可能有抛错的 getter；探测失败只应表现为设备不可用。
    return null;
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPageClosed(page: any): boolean {
  try {
    return typeof page?.isClosed === 'function' ? page.isClosed() === true : false;
  } catch {
    return true;
  }
}

function isBrowserConnected(browser: any): boolean {
  try {
    return typeof browser?.isConnected === 'function' ? browser.isConnected() === true : Boolean(browser);
  } catch {
    return false;
  }
}

function pageUrl(page: any): string {
  try {
    return typeof page?.url === 'function' ? String(page.url()) : '';
  } catch {
    return '';
  }
}

function frameUrl(frame: any): string {
  try {
    return typeof frame?.url === 'function' ? String(frame.url()) : '';
  } catch {
    return '';
  }
}

function newDocToken(): string {
  return randomBytes(12).toString('base64url');
}

function cssAttributeValue(value: string): string {
  // CSS string escapes: backslash, double quote and newlines/control characters.
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\a ')
    .replace(/\r/g, '\\d ')
    .replace(/\f/g, '\\c ');
}

function geometryCacheKey(main: { viewport: Size; dpr: number }): string {
  return sha256Jcs({ viewport: { width: main.viewport.width, height: main.viewport.height }, dpr: main.dpr });
}

// ---------------------------------------------------------------------------
// Frame-tree helpers (DFS order: main, iframe-0 subtree, iframe-1 subtree, ...)
// ---------------------------------------------------------------------------

function collectFrameEntries(page: any): FrameEntry[] {
  let frames: any[] = [];
  try {
    frames = typeof page?.frames === 'function' ? page.frames() : [];
  } catch {
    frames = [];
  }
  if (!Array.isArray(frames)) frames = [];
  let main: any;
  try {
    main = typeof page?.mainFrame === 'function' ? page.mainFrame() : null;
  } catch {
    main = null;
  }
  if (!main)
    main =
      frames.find((frame) => frame && typeof frame.parentFrame === 'function' && !frame.parentFrame()) ??
      frames[0] ??
      null;
  if (!main) return [];
  const entries: FrameEntry[] = [];
  const visit = (frame: any, path: string[], parentIndex: number): void => {
    const index = entries.length;
    entries.push({ frame, frame_path: path, parentIndex });
    let children: any[];
    try {
      children = typeof frame?.childFrames === 'function' ? frame.childFrames() : [];
    } catch {
      children = [];
    }
    if ((!Array.isArray(children) || children.length === 0) && frames.length > 1) {
      // Fallback for implementations exposing only parentFrame(): derive children in frames() order.
      children = frames.filter((candidate) => {
        if (!candidate || candidate === frame || typeof candidate.parentFrame !== 'function') return false;
        try {
          return candidate.parentFrame() === frame;
        } catch {
          return false;
        }
      });
    }
    if (!Array.isArray(children)) children = [];
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i], [...path, `iframe-${i}`], index);
    }
  };
  visit(main, ['main'], -1);
  return entries;
}

async function readFrameElementInfo(frame: any): Promise<FrameElementInfo> {
  let handle: any;
  try {
    handle = await frame.frameElement();
  } catch (error) {
    throw adapterUnavailableError('frame_element_unavailable', error);
  }
  if (!handle || typeof handle.evaluate !== 'function') {
    throw adapterUnavailableError('frame_element_unavailable');
  }
  let raw: any;
  try {
    raw = await handle.evaluate((el: any) => {
      const rect = el.getBoundingClientRect();
      let paddingLeft = 0;
      let paddingTop = 0;
      try {
        const style = getComputedStyle(el);
        paddingLeft = parseFloat(style.paddingLeft) || 0;
        paddingTop = parseFloat(style.paddingTop) || 0;
      } catch {
        // Older engines without getComputedStyle still expose border/content offsets.
      }
      return {
        x: (Number(rect.left) || 0) + (Number(el.clientLeft) || 0) + paddingLeft,
        y: (Number(rect.top) || 0) + (Number(el.clientTop) || 0) + paddingTop,
        name: String(el.getAttribute('name') || ''),
        title: String(el.getAttribute('title') || ''),
      };
    });
  } catch (error) {
    throw adapterUnavailableError('frame_element_unavailable', error);
  }
  const info = raw && typeof raw === 'object' ? raw : {};
  const x = Number(info.x);
  const y = Number(info.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw adapterUnavailableError('frame_element_unavailable');
  return {
    x,
    y,
    name: typeof info.name === 'string' ? info.name.slice(0, 256) : '',
    title: typeof info.title === 'string' ? info.title.slice(0, 512) : '',
  };
}

// ---------------------------------------------------------------------------
// Geometry / structure conversion helpers
// ---------------------------------------------------------------------------

function liveGeometryToState(epoch: string, live: LiveGeometry, capture: CaptureMetrics): GeometryState {
  const frames: FrameGeometry[] = live.frames.map((frame) => {
    const item: FrameGeometry = {
      frame_path: [...frame.frame_path],
      url: frame.url,
      offset: { ...frame.offset },
      scroll: { ...frame.scroll },
      viewport: { ...frame.viewport },
      dpr: frame.dpr,
    };
    if (frame.title.length > 0) item.title = frame.title;
    if (frame.name.length > 0) item.name = frame.name;
    return item;
  });
  return { epoch, frames, capture };
}

function snapshotsToGeometry(epoch: string, snaps: SnapshotFrame[], capture: CaptureMetrics): GeometryState {
  const frames: FrameGeometry[] = snaps.map((snap) => {
    const item: FrameGeometry = {
      frame_path: [...snap.frame_path],
      url: snap.payload.url,
      offset: { ...snap.offset },
      scroll: { ...snap.payload.scroll },
      viewport: { ...snap.payload.viewport },
      dpr: snap.payload.dpr,
    };
    if (snap.payload.title.length > 0) item.title = snap.payload.title;
    if (snap.name.length > 0) item.name = snap.name;
    return item;
  });
  return { epoch, frames, capture };
}

function snapshotTokenFrames(snaps: SnapshotFrame[]): TokenFrame[] {
  return snaps.map((snap) => ({
    frame: snap.frame,
    frame_path: snap.frame_path,
    url: snap.payload.url,
    scroll: snap.payload.scroll,
    viewport: snap.payload.viewport,
    dpr: snap.payload.dpr,
    offset: snap.offset,
  }));
}

function buildStructureFromSnapshots(
  snaps: SnapshotFrame[],
  capture: CaptureMetrics,
  seq: number,
): { structure: RawStructure; fingerprint: string } {
  const main = snaps[0];
  if (!main) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', '主 frame 不可用', {
      details: { reason: 'frames_unavailable' },
    });
  }
  const nodes: RawNode[] = [];
  const frames: RawStructure['frames'] = [];
  let truncated = false;
  for (let fi = 0; fi < snaps.length; fi += 1) {
    const snap = snaps[fi]!;
    if (snap.payload.truncated) truncated = true;
    const frameNodes = buildFrameNodes({
      frameIndex: fi,
      framePath: snap.frame_path,
      records: snap.payload.elements,
      offset: snap.offset,
      capture,
      frameViewport: snap.payload.viewport,
    });
    nodes.push(...frameNodes);
    const rawBounds: Rect = {
      x: snap.offset.x * capture.scaleX,
      y: snap.offset.y * capture.scaleY,
      w: snap.payload.viewport.width * capture.scaleX,
      h: snap.payload.viewport.height * capture.scaleY,
    };
    const clipped = clipRect(rawBounds, capture.width, capture.height);
    const bounds: Rect = clipped ?? { x: 0, y: 0, w: 0, h: 0 };
    const frameEntry: RawStructure['frames'][number] = { frame_path: [...snap.frame_path], bounds };
    if (snap.payload.url.length > 0) frameEntry.url = snap.payload.url;
    if (snap.payload.title.length > 0) frameEntry.title = snap.payload.title;
    if (snap.name.length > 0) frameEntry.name = snap.name;
    frames.push(frameEntry);
  }
  const facts: RawStructure['facts'] = {
    orientation: 0,
    device_pixel_ratio: main.payload.dpr,
    viewport_css: { width: main.payload.viewport.width, height: main.payload.viewport.height },
    scroll: { x: main.payload.scroll.x, y: main.payload.scroll.y },
  };
  if (main.payload.url.length > 0) facts.url = main.payload.url;
  const structure: RawStructure = {
    backend: 'dom-aria',
    structure_schema_version: '1',
    nodes,
    frames,
    facts,
    capture_seq: seq,
    raw_sha256: '',
  };
  if (truncated) structure.truncated = { nodes: true };
  const fingerprint = RAW_FINGERPRINTER.rawFingerprint(structure);
  structure.raw_sha256 = fingerprint;
  return { structure, fingerprint };
}

async function readLiveElementFlags(locator: any): Promise<{ inputable: boolean; disabled: boolean } | null> {
  if (!locator || typeof locator.evaluate !== 'function') return null;
  try {
    const raw = await locator.evaluate((el: any) => {
      const tag = String(el.tagName || '').toLowerCase();
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      const nonText = new Set([
        'button',
        'submit',
        'reset',
        'image',
        'checkbox',
        'radio',
        'range',
        'hidden',
        'file',
        'color',
      ]);
      let inputable: boolean;
      if (tag === 'textarea') inputable = true;
      else if (tag === 'input') inputable = !nonText.has(type);
      else {
        try {
          inputable = el.isContentEditable === true;
        } catch {
          inputable = false;
        }
      }
      const disabled =
        (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) ||
        (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true');
      return { inputable, disabled };
    });
    if (!raw || typeof raw !== 'object') return null;
    return { inputable: raw.inputable === true, disabled: raw.disabled === true };
  } catch {
    // The element may have detached between count/bounds checks; callers still check bounds first.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class PlaywrightAdapter implements AdapterPort {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = PLAYWRIGHT_ADAPTER_ID;
  readonly kind = 'web' as const;
  readonly transport = 'playwright' as const;

  private readonly config: ResolvedConfig;
  private readonly browserName: ResolvedConfig['targets']['web']['playwright']['browser'];
  private readonly host: HostPorts;
  private readonly playwrightLoader: () => Promise<any>;
  private readonly instancePrefix: string;

  private browser: any | null = null;
  private context: any | null = null;
  private ownedBrowser = false;
  /** 当前 owned 上下文实际应用的设备名；桌面或外部 CDP 为 null。 */
  private deviceName: string | null = null;
  /** owned 设备描述符的 hasTouch；决定会话是否走真实触摸派发。 */
  private deviceHasTouch = false;
  private acquirePromise: Promise<void> | null = null;
  private unavailableReason: SafeError | undefined;
  private adapterCapabilities: CapabilityName[] = [];
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private sessions = new Map<string, InternalSession>();
  private targetIds = new WeakMap<object, string>();
  private byTargetId = new Map<string, any>();
  private nextPageNumber = 1;

  constructor(options: PlaywrightAdapterOptions) {
    if (!options || !options.config || !options.host) {
      throw new TypeError('PlaywrightAdapter requires { config, host }');
    }
    this.config = options.config;
    this.browserName = options.config.targets.web.playwright.browser;
    this.host = options.host;
    // Dynamic loading only: playwright is an optional peer and must never load statically.
    // 共用多锚点加载器，使 DSH 安装副本也能找到工作区/profile/全局已安装的 Playwright。
    this.playwrightLoader = options.playwrightLoader ?? (async () => await loadPlaywrightModule());
    let prefixSource: string;
    try {
      prefixSource = String(this.host.ids.next('s'));
    } catch {
      // A host without a usable id generator still gets an opaque, collision-resistant prefix.
      prefixSource = `pw-${randomBytes(4).toString('hex')}`;
    }
    const rawPrefix = prefixSource.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    this.instancePrefix = rawPrefix.length > 0 ? rawPrefix : 'pw';
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined>,
  ): void {
    try {
      this.host.logger.log(level, event, fields);
    } catch {
      // A logger failure must never break adapter operations or leak data.
    }
  }

  // ----------------------------- probe ------------------------------------

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    assertNotCancelled(ctx);
    const probedAt = this.host.clock.wall_now_ms();
    if (this.disposed) return this.unavailableProbe(probedAt);
    if (this.browser && !isBrowserConnected(this.browser)) {
      await this.resetDisconnectedBrowser();
    }
    if (!this.browser) {
      let pending = this.acquirePromise;
      if (!pending) {
        pending = this.acquireBrowserInternal();
        this.acquirePromise = pending;
        void pending.finally(() => {
          if (this.acquirePromise === pending) this.acquirePromise = null;
        });
      }
      try {
        await this.waitForOperation(pending, ctx);
      } catch (error) {
        if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
        // A probe timeout is reported as unavailable rather than hanging the caller.
      }
    }
    if (this.browser && isBrowserConnected(this.browser)) {
      return {
        adapter_id: this.adapter_id,
        kind: this.kind,
        adapter_version: PLAYWRIGHT_ADAPTER_VERSION,
        available: true,
        capabilities: [...this.adapterCapabilities],
        probed_at_ms: probedAt,
        declared_limits: { serialized_ops: true },
      };
    }
    return this.unavailableProbe(probedAt);
  }

  private unavailableProbe(probedAt: number): AdapterProbe {
    const reason: SafeError =
      this.unavailableReason && this.unavailableReason.code === 'ADAPTER_UNAVAILABLE'
        ? { ...this.unavailableReason }
        : adapterUnavailableSafe(this.disposed ? 'disposed' : 'playwright_unavailable');
    return {
      adapter_id: this.adapter_id,
      kind: this.kind,
      adapter_version: PLAYWRIGHT_ADAPTER_VERSION,
      available: false,
      unavailable_reason: reason,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  private async acquireBrowserInternal(): Promise<void> {
    if (this.disposed) return;
    let browser: any = null;
    const endpoint = this.config.targets.web.cdp.endpoint;
    const external = typeof endpoint === 'string' && endpoint.length > 0;
    const configuredDevice = this.config.targets.web.playwright.device;
    // 设备仿真只在自启动上下文中生效；外部 CDP 的上下文由外部浏览器拥有，device 被显式忽略
    // （配置校验已禁止二者组合，这里仍防御性忽略，避免绕过校验时静默失效）。
    const deviceName =
      !external && typeof configuredDevice === 'string' && configuredDevice.length > 0
        ? configuredDevice
        : null;
    let appliedDevice: string | null = null;
    let appliedTouch = false;
    try {
      const playwright = await this.playwrightLoader();
      const browserName = this.browserName;
      const chromiumFamily =
        browserName === 'chromium' || browserName === 'chrome' || browserName === 'msedge';
      const browserApi =
        browserName === 'firefox'
          ? playwright?.firefox
          : browserName === 'webkit'
            ? playwright?.webkit
            : playwright?.chromium;
      if (!browserApi || typeof browserApi !== 'object') throw new Error('browser_unavailable');
      // 设备名在启动浏览器前解析：未知/非对象描述符直接进入 unavailable（device_unavailable），
      // 不启动一个注定无法仿真的 Chromium，也不把异常抛给 probe 调用方。
      let deviceDescriptor: Record<string, unknown> | null = null;
      if (deviceName !== null) {
        deviceDescriptor = resolvePlaywrightDevice(playwright, deviceName);
        if (!deviceDescriptor) {
          throw new AutomationError('ADAPTER_UNAVAILABLE', 'Playwright 设备仿真不可用', {
            retryable: true,
            details: { reason: 'device_unavailable', device: deviceName },
          });
        }
      }
      let context: any;
      if (external) {
        if (!chromiumFamily || typeof browserApi.connectOverCDP !== 'function')
          throw new Error('cdp_unavailable');
        if (!isCdpEndpointAllowed(endpoint)) throw new Error('invalid_cdp_endpoint');
        // connectOverCDP(endpoint): external browser is never killed; browser.close() at dispose
        // is Playwright's documented "disconnect from connected browser" operation.
        browser = await browserApi.connectOverCDP(endpoint);
        if (this.disposed) {
          try {
            await browser.close?.();
          } catch {
            // Best-effort disconnect during a concurrent dispose.
          }
          return;
        }
        const contexts = typeof browser?.contexts === 'function' ? browser.contexts() : [];
        context = Array.isArray(contexts) && contexts.length > 0 ? contexts[0] : await browser.newContext();
        if (!context) throw new Error('context_unavailable');
        if (
          typeof context.pages === 'function' &&
          context.pages().length === 0 &&
          typeof context.newPage === 'function'
        ) {
          await context.newPage();
        }
        this.ownedBrowser = false;
      } else {
        if (typeof browserApi.launch !== 'function') throw new Error('browser_unavailable');
        const headless = this.config.targets.web.playwright.headless;
        // 默认 Chromium；Chrome/Edge 使用官方 channel，Firefox/WebKit 使用各自 Playwright 引擎。
        const launchOptions =
          browserName === 'chromium'
            ? { headless, browser: 'chromium' }
            : browserName === 'chrome' || browserName === 'msedge'
              ? { headless, channel: browserName }
              : { headless };
        browser = await browserApi.launch(launchOptions);
        if (this.disposed) {
          try {
            await browser.close?.();
          } catch {
            // Best-effort close during a concurrent dispose.
          }
          return;
        }
        // Blocking service workers keeps document navigation under route() interception.
        // 桌面保持原有 { serviceWorkers: 'block' }；移动设备展开描述符（viewport/userAgent/
        // isMobile/hasTouch/deviceScaleFactor...）并强制 serviceWorkers: 'block' 覆盖描述符中的同名字段。
        const contextOptions: Record<string, unknown> =
          deviceDescriptor === null
            ? { serviceWorkers: 'block' }
            : { ...deviceDescriptor, serviceWorkers: 'block' };
        context = await browser.newContext(contextOptions);
        if (!context) throw new Error('context_unavailable');
        if (deviceDescriptor !== null) {
          appliedDevice = deviceName;
          // 与展开后的 newContext 选项保持一致：只认描述符自有属性 hasTouch。
          appliedTouch =
            Object.prototype.hasOwnProperty.call(deviceDescriptor, 'hasTouch') &&
            deviceDescriptor.hasTouch === true;
        }
        // A fresh Playwright context has no page; open about:blank so the browser is usable as a target.
        if (
          typeof context.pages === 'function' &&
          context.pages().length === 0 &&
          typeof context.newPage === 'function'
        ) {
          await context.newPage();
        }
        this.ownedBrowser = true;
      }
      if (this.disposed) {
        try {
          await browser.close?.();
        } catch {
          // Best-effort close during a concurrent dispose.
        }
        return;
      }
      this.browser = browser;
      this.context = context;
      this.deviceName = appliedDevice;
      this.deviceHasTouch = appliedTouch;
      this.unavailableReason = undefined;
      this.adapterCapabilities = capabilitiesForPlaywright(typeof context.newCDPSession === 'function');
      this.log('info', 'adapter.playwright.ready', {
        adapter_id: this.adapter_id,
        mode: this.ownedBrowser ? 'launch' : 'cdp',
        browser: browserName,
        device: appliedDevice,
      });
    } catch (error) {
      if (browser) {
        try {
          await browser.close?.();
        } catch {
          // Launch/connect failure cleanup is best-effort; the safe probe result is what matters.
        }
      }
      this.browser = null;
      this.context = null;
      this.ownedBrowser = false;
      this.deviceName = null;
      this.deviceHasTouch = false;
      this.adapterCapabilities = [];
      let reason = external ? 'cdp_connect_failed' : 'playwright_unavailable';
      // 设备不可用等已结构化的 ADAPTER_UNAVAILABLE 保留自身 reason 与 details（如 device_unavailable）；
      // 其余启动/连接异常仍按原口径映射为 playwright_unavailable / cdp_connect_failed。
      let unavailable: SafeError;
      if (isAutomationError(error) && error.safe.code === 'ADAPTER_UNAVAILABLE') {
        unavailable = { ...error.safe };
        const detailed = unavailable.details?.reason;
        if (typeof detailed === 'string' && detailed.length > 0) reason = detailed;
      } else {
        unavailable = adapterUnavailableError(reason, error).safe;
      }
      this.unavailableReason = unavailable;
      this.log('warn', 'adapter.playwright.unavailable', {
        adapter_id: this.adapter_id,
        mode: external ? 'cdp' : 'launch',
        device: deviceName,
        reason,
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private async resetDisconnectedBrowser(): Promise<void> {
    for (const state of [...this.sessions.values()]) {
      await this.cleanupSessionState(state);
    }
    const old = this.browser;
    this.browser = null;
    this.context = null;
    this.ownedBrowser = false;
    this.deviceName = null;
    this.deviceHasTouch = false;
    this.adapterCapabilities = [];
    this.byTargetId.clear();
    this.targetIds = new WeakMap();
    if (old) {
      try {
        await old.close?.();
      } catch {
        // The browser is already disconnected; cleanup failure must not block reprobe.
      }
    }
  }

  private async ensureBrowserForCall(ctx: OperationContext): Promise<void> {
    assertNotCancelled(ctx);
    if (this.disposed) throw adapterUnavailableError('disposed');
    if (!this.browser) {
      const probed = await this.probe(ctx);
      if (!probed.available) {
        // 保留 probe 记录的具体不可用原因（例如 device_unavailable 及其 device 详情），
        // 让 listTargets/openSession 的调用方与 probe 看到同一结论。
        if (this.disposed) throw adapterUnavailableError('disposed');
        const reason = this.unavailableReason;
        if (reason && reason.code === 'ADAPTER_UNAVAILABLE') {
          throw new AutomationError('ADAPTER_UNAVAILABLE', reason.message, {
            retryable: reason.retryable,
            ...(reason.cause_code !== undefined ? { cause_code: reason.cause_code } : {}),
            ...(reason.details !== undefined ? { details: { ...reason.details } } : {}),
          });
        }
        throw adapterUnavailableError('playwright_unavailable');
      }
    }
    if (!this.browser || !this.context || !isBrowserConnected(this.browser)) {
      throw adapterUnavailableError('browser_unavailable');
    }
  }

  /**
   * Race a promise against the operation deadline and abort signal. The timer uses the
   * injected clock, so tests with a fake clock remain deterministic.
   */
  private waitForOperation<T>(promise: Promise<T>, ctx: OperationContext): Promise<T> {
    try {
      assertNotCancelled(ctx);
    } catch (error) {
      return Promise.reject(error);
    }
    const remaining = ctx.deadline.mono_deadline_ms - this.host.clock.mono_now_ms();
    if (!Number.isFinite(remaining) || remaining <= 0) return Promise.reject(actionTimeoutError());
    const observed = promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const onAbort = (): void => finish(() => reject(cancelledError()));
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        try {
          ctx.signal.removeEventListener('abort', onAbort);
        } catch {
          // Signal implementations without removeEventListener are still safe: done guards callbacks.
        }
        try {
          timer.cancel();
        } catch {
          // Ignore timer cancellation errors during cleanup.
        }
        fn();
      };
      try {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        // If the signal cannot be observed, the pre-check above already handled aborted state.
      }
      const timer: TimerHandle = this.host.clock.setTimeout(
        () => finish(() => reject(actionTimeoutError())),
        Math.max(1, Math.ceil(remaining)),
      );
      void observed.then((outcome) => {
        if (done) return;
        finish(() => {
          if (outcome.ok) resolve(outcome.value);
          else reject(outcome.error);
        });
      });
    });
  }

  // ----------------------------- targets ----------------------------------

  private contextPages(): any[] {
    try {
      const pages = this.context && typeof this.context.pages === 'function' ? this.context.pages() : [];
      return Array.isArray(pages) ? pages : [];
    } catch {
      return [];
    }
  }

  /**
   * 外部 CDP 上下文没有设备描述符可读，只能询问页面自身是否具备触摸能力。
   * 读取失败（页面正在导航、evaluate 不可用等）保持鼠标语义，不阻塞会话/动作。
   */
  private async detectPageTouch(page: any): Promise<boolean> {
    try {
      if (!page || typeof page.evaluate !== 'function') return false;
      const raw = await page.evaluate(() => {
        try {
          return navigator.maxTouchPoints > 0 || 'ontouchstart' in window;
        } catch {
          return false;
        }
      });
      return raw === true;
    } catch {
      return false;
    }
  }

  /** 真实触摸滑动依赖该 page 的 CDP session；缺失时不能退回普通鼠标事件冒充触摸。 */
  private touchSwipeAvailable(state: InternalSession): boolean {
    const cdp = state.cdpSession;
    return Boolean(cdp) && typeof cdp.send === 'function';
  }

  private getTargetId(page: any): string {
    let id = this.targetIds.get(page);
    if (!id) {
      id = `web-${this.instancePrefix}-${this.nextPageNumber}`;
      this.nextPageNumber += 1;
      this.targetIds.set(page, id);
    }
    this.byTargetId.set(id, page);
    return id;
  }

  private dropPage(page: any): void {
    const id = this.targetIds.get(page);
    if (id) this.byTargetId.delete(id);
    this.targetIds.delete(page);
  }

  private effectiveProbeCapabilities(): CapabilityName[] {
    if (this.adapterCapabilities.length > 0) return [...this.adapterCapabilities];
    return capabilitiesForPlaywright(this.context ? typeof this.context.newCDPSession === 'function' : false);
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    assertNotCancelled(ctx);
    await this.ensureBrowserForCall(ctx);
    const targets: TargetDescriptor[] = [];
    for (const page of this.contextPages()) {
      assertNotCancelled(ctx);
      if (isPageClosed(page)) {
        this.dropPage(page);
        continue;
      }
      const targetId = this.getTargetId(page);
      const url = pageUrl(page);
      const classification = classifyTargetUrl(this.config, url);
      const scope: TargetScope = {};
      const metadata: NonNullable<TargetDescriptor['metadata']> = { browser: this.browserName };
      // 设备名只在 owned 设备仿真时出现；桌面保持原有 { browser, url_origin } 结构不变。
      if (this.deviceName !== null) metadata.device = this.deviceName;
      // 触摸标记：owned 取设备描述符 hasTouch；external 读取页面运行时能力，失败按无触摸处理。
      if (this.ownedBrowser) {
        if (this.deviceHasTouch) metadata.has_touch = true;
      } else if (await this.detectPageTouch(page)) {
        metadata.has_touch = true;
      }
      if (classification.origin !== undefined) {
        scope.origin = classification.origin;
        metadata.url_origin = classification.origin;
      }
      // about:blank 不是 HTTP origin，不放入 scope.origin；仅在安全元数据保留伪来源，
      // 供策略层识别 attach/租约/动作绑定的是已授权空白页而非未知页面。
      if (classification.is_blank) metadata.url_origin = 'about:blank';
      if (classification.url_pattern !== undefined) scope.url_pattern = classification.url_pattern;
      const descriptor: TargetDescriptor = {
        target_id: targetId,
        kind: 'web',
        transport: 'playwright',
        display_name: classification.safe_label || safeDisplayLabel(url),
        status: classification.allowed ? 'ready' : 'unauthorized',
        capabilities: this.effectiveProbeCapabilities(),
        scope,
        endpoint_hint: safeCdpEndpointHint(this.config.targets.web.cdp.endpoint),
        metadata,
      };
      if (!classification.allowed) {
        descriptor.unavailable_reason = new AutomationError('PERMISSION_DENIED', '页面来源未被允许', {
          retryable: false,
          details: { reason: 'origin_not_allowed' },
        }).safe;
      }
      targets.push(descriptor);
    }
    return targets;
  }

  // ----------------------------- sessions ---------------------------------

  private stateOf(session: AdapterSession): InternalSession | null {
    if (!session || typeof session !== 'object' || session.adapter_id !== this.adapter_id) return null;
    const state = session.opaque as InternalSession | null;
    if (!state || typeof state !== 'object' || state.adapterSession !== session) return null;
    return state;
  }

  private requireSessionState(session: AdapterSession): InternalSession {
    const state = this.stateOf(session);
    if (!state || state.closed) {
      throw new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
        details: { reason: 'session_not_found' },
      });
    }
    return state;
  }

  private requireUsableSession(state: InternalSession): void {
    if (state.closed)
      throw new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
        details: { reason: 'session_not_found' },
      });
    if (!this.browser || !isBrowserConnected(this.browser))
      throw adapterUnavailableError('browser_unavailable');
    if (isPageClosed(state.page)) throw adapterUnavailableError('page_closed');
  }

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    assertNotCancelled(ctx);
    const existing = this.sessions.get(req.session_id);
    if (existing) {
      if (existing.target_id !== req.target.target_id) {
        throw new AutomationError('INVALID_ARGUMENT', '同一 session_id 不能绑定到不同目标', {
          retryable: false,
          details: { reason: 'session_target_mismatch' },
        });
      }
      return existing.adapterSession;
    }
    await this.ensureBrowserForCall(ctx);
    const page = this.byTargetId.get(req.target.target_id);
    if (!page || isPageClosed(page)) {
      if (page) this.dropPage(page);
      throw new AutomationError('TARGET_NOT_FOUND', '目标页面不存在或已关闭', {
        retryable: true,
        details: { reason: 'target_not_found' },
      });
    }
    const currentUrl = pageUrl(page);
    const classification = classifyTargetUrl(this.config, currentUrl);
    if (!classification.allowed) {
      throw new AutomationError('PERMISSION_DENIED', '页面来源未被允许', {
        retryable: false,
        details: { reason: 'origin_not_allowed' },
      });
    }
    if (!this.context) throw adapterUnavailableError('context_unavailable');
    // 触摸语义：owned 上下文取设备描述符 hasTouch（桌面设备恒为 false）；外部 CDP 上下文
    // 没有描述符，询问页面自身能力，读取失败保持鼠标语义。
    let hasTouch = this.ownedBrowser && this.deviceHasTouch === true;
    if (!this.ownedBrowser) {
      hasTouch = await this.detectPageTouch(page);
      assertNotCancelled(ctx);
    }
    const probeCapabilities = this.effectiveProbeCapabilities();
    let state: InternalSession | null = null;
    const adapterSession = {
      adapter_id: this.adapter_id,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: 'web' as const,
      opaque: null as unknown,
    } as AdapterSession;
    state = {
      adapterSession,
      target_id: req.target.target_id,
      session_id: req.session_id,
      page,
      closed: false,
      navGeneration: 0,
      docTokens: new WeakMap(),
      listeners: [],
      routePattern: ROUTE_PATTERN,
      routeHandler: null,
      blockedCount: 0,
      cdpSession: null,
      cdpLost: false,
      perfEnabled: false,
      cdpFetchEnabled: false,
      cdpFetchHandler: null,
      hasTouch,
      probeCapabilities: [...probeCapabilities],
      capabilities: [...probeCapabilities],
      lastEpoch: undefined,
      lastCaptureSpace: undefined,
      coordinateDegraded: false,
      consecutiveErrors: 0,
    };
    (adapterSession as { opaque: unknown }).opaque = state;

    try {
      // Document-level navigation guard: only document requests are inspected; redirects and
      // iframe documents pass through the same handler. Non-document resources continue untouched.
      const routeHandler = async (route: any, requestArg?: any): Promise<void> => {
        let request: any = requestArg;
        if (!request && typeof route?.request === 'function') {
          try {
            request = route.request();
          } catch {
            request = null;
          }
        }
        let resourceType: string;
        try {
          resourceType =
            request && typeof request.resourceType === 'function' ? String(request.resourceType()) : '';
        } catch {
          resourceType = '';
        }
        if (resourceType !== 'document') {
          try {
            await route.continue();
          } catch (error) {
            this.log('debug', 'adapter.playwright.route_continue_error', {
              adapter_id: this.adapter_id,
              session_id: req.session_id,
              cause_code: error instanceof Error ? error.name : 'unknown',
            });
          }
          return;
        }
        let documentUrl: string;
        try {
          documentUrl = request && typeof request.url === 'function' ? String(request.url()) : '';
        } catch {
          documentUrl = '';
        }
        // Empty request URLs occur for srcdoc documents; treat them like about:blank.
        if (documentUrl === '') documentUrl = 'about:blank';
        const decision = classifyDocumentRequest(this.config, documentUrl);
        if (decision.allowed) {
          try {
            await route.continue();
          } catch (error) {
            this.log('debug', 'adapter.playwright.route_continue_error', {
              adapter_id: this.adapter_id,
              session_id: req.session_id,
              cause_code: error instanceof Error ? error.name : 'unknown',
            });
          }
          return;
        }
        state!.blockedCount += 1;
        this.log('info', 'adapter.playwright.document_blocked', {
          adapter_id: this.adapter_id,
          session_id: req.session_id,
          target_id: req.target.target_id,
          scheme: safeSchemeOf(documentUrl),
          reason: decision.reason ?? 'origin_not_allowed',
        });
        try {
          await route.abort('blockedbyclient');
        } catch (error) {
          // Route may already be handled by another handler/page teardown; never continue a blocked document.
          this.log('debug', 'adapter.playwright.route_abort_error', {
            adapter_id: this.adapter_id,
            session_id: req.session_id,
            cause_code: error instanceof Error ? error.name : 'unknown',
          });
        }
      };
      if (typeof page.route !== 'function') throw adapterUnavailableError('route_unavailable');
      await page.route(ROUTE_PATTERN, routeHandler);
      state.routeHandler = routeHandler;

      // Adapter-side navigation/document generation: page scripts cannot alter these counters.
      const onFrameNavigated = (frame: any): void => {
        state!.navGeneration += 1;
        if (frame && typeof frame === 'object') state!.docTokens.set(frame, newDocToken());
      };
      const onFrameAttached = (): void => {
        state!.navGeneration += 1;
      };
      const onFrameDetached = (frame: any): void => {
        state!.navGeneration += 1;
        if (frame && typeof frame === 'object') state!.docTokens.delete(frame);
      };
      const onPageClose = (): void => {
        state!.navGeneration += 1;
      };
      const listenerRecords: ListenerRecord[] = [
        { event: 'framenavigated', handler: onFrameNavigated },
        { event: 'frameattached', handler: onFrameAttached },
        { event: 'framedetached', handler: onFrameDetached },
        { event: 'close', handler: onPageClose },
      ];
      if (typeof page.on !== 'function') throw adapterUnavailableError('listener_unavailable');
      for (const record of listenerRecords) {
        page.on(record.event, record.handler);
        state.listeners.push(record);
      }

      // Per-session CDP session for Performance metrics; absence/inability degrades only metrics.
      if (typeof this.context.newCDPSession === 'function') {
        try {
          state.cdpSession = await this.context.newCDPSession(page);
          if (!state.cdpSession || typeof state.cdpSession.send !== 'function') {
            state.cdpSession = null;
            this.degradeCdp(state, 'cdp_session_unavailable');
          }
        } catch (error) {
          this.degradeCdp(state, 'cdp_session_unavailable', error);
        }
      } else {
        this.degradeCdp(state, 'cdp_session_unavailable');
      }
      // Playwright page.route() does not observe server-side redirect hops; a CDP Fetch
      // Document guard on the same page closes that gap. It shares the session's CDP
      // connection but is independent of Performance metrics.
      await this.enableCdpDocumentGuard(state);
      this.sessions.set(req.session_id, state);
      this.log('info', 'adapter.playwright.session_opened', {
        adapter_id: this.adapter_id,
        target_id: req.target.target_id,
        session_id: req.session_id,
        device: this.deviceName,
        has_touch: hasTouch,
      });
      return adapterSession;
    } catch (error) {
      await this.cleanupSessionState(state);
      if (isAutomationError(error)) throw error;
      throw adapterUnavailableError('open_session_failed', error);
    }
  }

  private degradeCdp(state: InternalSession, reason: string, cause?: unknown): void {
    state.cdpLost = true;
    state.perfEnabled = false;
    state.capabilities = state.capabilities.filter((cap) => cap !== 'metrics' && cap !== 'perf_metrics');
    this.log('debug', 'adapter.playwright.cdp_degraded', {
      adapter_id: this.adapter_id,
      session_id: state.session_id,
      reason,
      cause_code: cause instanceof Error ? cause.name : 'none',
    });
  }

  /**
   * Network-level Document guard (CDP Fetch). page.route() only sees the first URL of a
   * server redirect in Chromium, so redirect targets must be checked here; every paused
   * Document is continued only after the same origin policy permits it.
   */
  private async enableCdpDocumentGuard(state: InternalSession): Promise<void> {
    const cdp = state.cdpSession;
    if (!cdp || typeof cdp.on !== 'function' || typeof cdp.send !== 'function') return;
    const handler = async (event: any): Promise<void> => {
      const requestId = event && typeof event.requestId === 'string' ? event.requestId : '';
      if (!requestId) return;
      const url = event && event.request && typeof event.request.url === 'string' ? event.request.url : '';
      const resourceType = event && typeof event.resourceType === 'string' ? event.resourceType : '';
      try {
        if (resourceType === 'Document') {
          const decision = classifyDocumentRequest(this.config, url === '' ? 'about:blank' : url);
          if (!decision.allowed) {
            state.blockedCount += 1;
            this.log('info', 'adapter.playwright.document_blocked', {
              adapter_id: this.adapter_id,
              session_id: state.session_id,
              target_id: state.target_id,
              scheme: safeSchemeOf(url),
              reason: decision.reason ?? 'origin_not_allowed',
              channel: 'cdp',
            });
            await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
            return;
          }
        }
        await cdp.send('Fetch.continueRequest', { requestId });
      } catch (error) {
        // The target may be closing or another handler may have resolved the interception.
        this.log('debug', 'adapter.playwright.cdp_fetch_handler_error', {
          adapter_id: this.adapter_id,
          session_id: state.session_id,
          cause_code: error instanceof Error ? error.name : 'unknown',
        });
      }
    };
    state.cdpFetchHandler = handler;
    try {
      cdp.on('Fetch.requestPaused', handler);
      await cdp.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
      });
      state.cdpFetchEnabled = true;
    } catch (error) {
      // Without CDP Fetch the page.route guard still covers initial documents; redirect hops
      // are re-checked after goto and reported as unknown rather than applied.
      try {
        if (typeof cdp.off === 'function') cdp.off('Fetch.requestPaused', handler);
      } catch {
        // Listener cleanup is best-effort.
      }
      state.cdpFetchHandler = null;
      state.cdpFetchEnabled = false;
      try {
        await cdp.send('Fetch.disable');
      } catch {
        // The domain may never have been enabled.
      }
      this.log('debug', 'adapter.playwright.cdp_document_guard_unavailable', {
        adapter_id: this.adapter_id,
        session_id: state.session_id,
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private effectiveCapabilities(state: InternalSession): CapabilityName[] {
    return state.capabilities.filter((cap) => {
      // A failed coordinate derivation temporarily removes point-transform capability.
      if (state.coordinateDegraded && cap === 'coordinate_transform') return false;
      // 触摸上下文缺少 CDP session 时无法派发真实触摸滑动；此时不声明 gesture，
      // 让上层按能力矩阵拒绝，而不是退化成普通鼠标拖动冒充触摸。
      if (state.hasTouch && cap === 'gesture' && !this.touchSwipeAvailable(state)) return false;
      return true;
    });
  }

  private degradedCapabilities(state: InternalSession): CapabilityName[] {
    const effective = new Set(this.effectiveCapabilities(state));
    return state.probeCapabilities.filter((cap) => !effective.has(cap));
  }

  async getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]> {
    assertNotCancelled(ctx);
    const state = this.requireSessionState(session);
    return this.effectiveCapabilities(state);
  }

  private async cleanupSessionState(state: InternalSession): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    if (this.sessions.get(state.session_id) === state) this.sessions.delete(state.session_id);
    const page = state.page;
    if (state.routeHandler && page && typeof page.unroute === 'function') {
      try {
        await page.unroute(state.routePattern, state.routeHandler);
      } catch {
        // Page teardown may already have dropped routes; closing a session must stay idempotent.
      }
    }
    state.routeHandler = null;
    for (const record of state.listeners) {
      try {
        if (typeof page.off === 'function') page.off(record.event, record.handler);
        else if (typeof page.removeListener === 'function') page.removeListener(record.event, record.handler);
      } catch {
        // Listener removal is best-effort when the page is already gone.
      }
    }
    state.listeners = [];
    if (state.cdpSession) {
      if (state.cdpFetchEnabled) {
        try {
          await state.cdpSession.send('Fetch.disable');
        } catch {
          // Fetch may already be gone with the target.
        }
      }
      if (state.cdpFetchHandler && typeof state.cdpSession.off === 'function') {
        try {
          state.cdpSession.off('Fetch.requestPaused', state.cdpFetchHandler);
        } catch {
          // Event emitter teardown is best-effort.
        }
      }
      state.cdpFetchHandler = null;
      state.cdpFetchEnabled = false;
      try {
        if (typeof state.cdpSession.detach === 'function') await state.cdpSession.detach();
      } catch {
        // CDP detach failures do not block unbinding the page.
      }
      state.cdpSession = null;
    }
  }

  async closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const state = this.stateOf(session);
    if (!state) return;
    await this.cleanupSessionState(state);
    // Only route/listener/CDP bindings are removed; the page itself is never closed.
    this.log('debug', 'adapter.playwright.session_closed', {
      adapter_id: this.adapter_id,
      target_id: state.target_id,
      session_id: state.session_id,
      reason,
    });
  }

  // ----------------------------- geometry ---------------------------------

  private async readLiveGeometry(state: InternalSession): Promise<LiveGeometry> {
    if (state.closed)
      throw new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
        details: { reason: 'session_not_found' },
      });
    if (isPageClosed(state.page)) throw adapterUnavailableError('page_closed');
    const entries = collectFrameEntries(state.page);
    if (entries.length === 0) throw adapterUnavailableError('frames_unavailable');
    const partial: Array<{
      frame: any;
      frame_path: string[];
      parentIndex: number;
      url: string;
      title: string;
      scroll: Point2D;
      viewport: Size;
      dpr: number;
    }> = [];
    for (const entry of entries) {
      let raw: unknown;
      try {
        raw = await entry.frame.evaluate(FRAME_STATE_SCRIPT);
      } catch (error) {
        throw adapterUnavailableError('geometry_read_failed', error);
      }
      const payload = normalizeFrameGeometryPayload(raw);
      partial.push({
        frame: entry.frame,
        frame_path: entry.frame_path,
        parentIndex: entry.parentIndex,
        url: payload.url || frameUrl(entry.frame),
        title: payload.title,
        scroll: payload.scroll,
        viewport: payload.viewport,
        dpr: payload.dpr,
      });
    }
    const frames: LiveFrame[] = [];
    for (let i = 0; i < partial.length; i += 1) {
      const item = partial[i]!;
      let offset: Point2D = { x: 0, y: 0 };
      let name = '';
      if (item.parentIndex >= 0) {
        const parent = frames[item.parentIndex];
        if (!parent) throw adapterUnavailableError('geometry_read_failed');
        const info = await readFrameElementInfo(item.frame);
        offset = { x: parent.offset.x + info.x, y: parent.offset.y + info.y };
        name = info.name;
      }
      frames.push({
        frame: item.frame,
        frame_path: item.frame_path,
        url: item.url,
        title: item.title,
        name,
        offset,
        scroll: item.scroll,
        viewport: item.viewport,
        dpr: item.dpr,
      });
    }
    const main = frames[0];
    if (!main) throw adapterUnavailableError('frames_unavailable');
    return { frames, main, key: geometryCacheKey(main) };
  }

  private resolveDimsForLive(state: InternalSession, live: LiveGeometry): CaptureMetrics {
    const cached = state.lastCaptureSpace;
    if (cached && cached.key === live.key) {
      return {
        ok: cached.ok,
        width: cached.width,
        height: cached.height,
        scaleX: cached.scaleX,
        scaleY: cached.scaleY,
        dpr: live.main.dpr,
        source: cached.source,
      };
    }
    return deriveCaptureMetrics(live.main.viewport, live.main.dpr);
  }

  async getCoordinateModel(
    session: AdapterSession,
    framePath: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    assertNotCancelled(ctx);
    const state = this.requireSessionState(session);
    this.requireUsableSession(state);
    if (!Array.isArray(framePath) || framePath.length === 0 || framePath[0] !== 'main') {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'frame_path 不存在', {
        details: { reason: 'frame_not_found' },
      });
    }
    let live: LiveGeometry;
    try {
      live = await this.readLiveGeometry(state);
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw toAdapterUnavailable(error, 'geometry_read_failed');
    }
    if (!live.frames.some((frame) => sameFramePath(frame.frame_path, framePath))) {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'frame_path 不存在', {
        details: { reason: 'frame_not_found' },
      });
    }
    const capture = this.resolveDimsForLive(state, live);
    const epoch = ctx.trace.epoch ?? state.lastEpoch ?? '';
    const geometry = liveGeometryToState(epoch, live, capture);
    const model = buildCoordinateModelForFrame(geometry, framePath);
    if (!model) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '无法建立唯一坐标变换', {
        retryable: true,
        details: { reason: 'coordinate_transform_unavailable' },
      });
    }
    return model;
  }

  private computeToken(session: InternalSession, frames: TokenFrame[]): string {
    return sha256Jcs({
      version: 1,
      navigation_generation: session.navGeneration,
      frames: frames.map((frame) => ({
        frame_path: [...frame.frame_path],
        url: frame.url,
        document_token: this.docTokenFor(session, frame.frame),
        scroll: [frame.scroll.x, frame.scroll.y],
        viewport: [frame.viewport.width, frame.viewport.height],
        dpr: frame.dpr,
        offset: [frame.offset.x, frame.offset.y],
      })),
    });
  }

  private docTokenFor(session: InternalSession, frame: any): string {
    if (!frame || typeof frame !== 'object') return 'missing-frame';
    let token = session.docTokens.get(frame);
    if (!token) {
      token = newDocToken();
      session.docTokens.set(frame, token);
    }
    return token;
  }

  private async snapshotAllFrames(state: InternalSession): Promise<SnapshotResult> {
    const entries = collectFrameEntries(state.page);
    if (entries.length === 0) throw adapterUnavailableError('frames_unavailable');
    const included: boolean[] = new Array(entries.length).fill(false);
    const offsets: Array<Point2D | undefined> = new Array(entries.length).fill(undefined);
    const snapshots: SnapshotFrame[] = [];
    let failed = false;
    let truncated = false;
    // Frame serializers and child-frame element geometry are independent
    // read-only evaluations. Start them together instead of paying one
    // browser round trip per frame sequentially; assembly below still walks
    // frames in tree order so parent-exclusion semantics stay unchanged.
    const rawResults = await Promise.all(
      entries.map(async (entry) => {
        try {
          return { ok: true as const, raw: await entry.frame.evaluate(STATIC_SERIALIZER_SOURCE) };
        } catch (error) {
          return { ok: false as const, error };
        }
      }),
    );
    const childInfoResults = await Promise.all(
      entries.map(async (entry) => {
        if (entry.parentIndex < 0) return { ok: true as const, info: null };
        try {
          return { ok: true as const, info: await readFrameElementInfo(entry.frame) };
        } catch {
          return { ok: false as const, info: null };
        }
      }),
    );
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (i > 0) {
        const parentIncluded = entry.parentIndex >= 0 ? included[entry.parentIndex] === true : true;
        if (!parentIncluded) {
          included[i] = false;
          continue;
        }
      }
      const rawResult = rawResults[i]!;
      if (!rawResult.ok) {
        if (i === 0) throw adapterUnavailableError('main_frame_serialize_failed', rawResult.error);
        // A detached/failed iframe is skipped and forces the pair proof to be unverified.
        failed = true;
        included[i] = false;
        continue;
      }
      const payload = normalizeFramePayload(rawResult.raw);
      if (payload.url.length === 0) payload.url = frameUrl(entry.frame);
      if (payload.truncated) truncated = true;
      let offset: Point2D = { x: 0, y: 0 };
      let name = '';
      let elementTitle = '';
      if (entry.parentIndex >= 0) {
        const parentOffset = offsets[entry.parentIndex];
        if (!parentOffset) {
          failed = true;
          included[i] = false;
          continue;
        }
        const childInfo = childInfoResults[i]!;
        if (!childInfo.ok || childInfo.info === null) {
          failed = true;
          included[i] = false;
          continue;
        }
        const info = childInfo.info;
        offset = { x: parentOffset.x + info.x, y: parentOffset.y + info.y };
        name = info.name;
        elementTitle = info.title;
      }
      offsets[i] = offset;
      included[i] = true;
      snapshots.push({
        frame: entry.frame,
        frame_path: entry.frame_path,
        parentIndex: entry.parentIndex,
        payload,
        offset,
        name,
        elementTitle,
      });
    }
    return { frames: snapshots, incomplete: failed || truncated, truncated };
  }

  // ----------------------------- capture ----------------------------------

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    assertNotCancelled(ctx);
    const state = this.sessions.get(req.session_id);
    if (!state || state.closed) {
      throw new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
        details: { reason: 'session_not_found' },
      });
    }
    this.requireUsableSession(state);
    const startedAt = this.host.clock.mono_now_ms();
    const maxAttempts = maxPairAttempts(req.need.pair);
    let attempts = 0;
    let result: CaptureAttemptResult | null = null;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      assertNotCancelled(ctx);
      try {
        const candidate = await this.captureAttempt(state, req, ctx);
        result = candidate;
        lastError = null;
        if (candidate.pair.kind === 'verified') break;
      } catch (error) {
        if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
        if (isAutomationError(error) && error.safe.code === 'RESOURCE_LIMIT') throw error;
        lastError = error;
        if (attempt >= maxAttempts) break;
        this.log('debug', 'adapter.playwright.capture_retry', {
          adapter_id: this.adapter_id,
          session_id: state.session_id,
          attempt,
          cause_code: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    if (!result) {
      state.consecutiveErrors += 1;
      if (isAutomationError(lastError)) throw lastError;
      throw toAdapterUnavailable(lastError, 'capture_failed');
    }
    if (result.capture.ok && result.transformOk) {
      state.lastCaptureSpace = {
        key: result.captureKey,
        ok: true,
        width: result.capture.width,
        height: result.capture.height,
        scaleX: result.capture.scaleX,
        scaleY: result.capture.scaleY,
        dpr: result.capture.dpr,
        source: result.capture.source,
      };
      state.coordinateDegraded = false;
    } else {
      state.lastCaptureSpace = undefined;
      state.coordinateDegraded = true;
    }
    state.lastEpoch = req.epoch;
    state.consecutiveErrors = 0;
    const adapterMs = Math.max(0, this.host.clock.mono_now_ms() - startedAt);
    const raw: RawCapture = {
      session_id: state.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image: result.image,
      structure: result.structure,
      pair: result.pair,
      coordinate_model: result.model,
      captured_at_mono_ms: result.capturedAtMonoMs,
      diagnostics: { adapter_ms: adapterMs, attempts, pair_retries: Math.max(0, attempts - 1) },
    };
    return raw;
  }

  private async captureAttempt(
    state: InternalSession,
    req: CaptureRequest,
    ctx: OperationContext,
  ): Promise<CaptureAttemptResult> {
    const attemptStart = this.host.clock.mono_now_ms();
    const preGeom = await this.readLiveGeometry(state);
    assertNotCancelled(ctx);
    const preToken = this.computeToken(state, preGeom.frames);
    let imageBytes: Uint8Array | null = null;
    let imageDims: Size | null = null;
    let capturedAt: number | null = null;

    if (req.need.image) {
      let rawShot: unknown;
      try {
        rawShot = await state.page.screenshot({
          type: 'png',
          fullPage: false,
          timeout: this.timeoutMs(ctx),
        });
      } catch (error) {
        throw adapterUnavailableError('screenshot_failed', error);
      }
      if (ctx.signal.aborted) throw cancelledError();
      if (!(rawShot instanceof Uint8Array)) throw adapterUnavailableError('screenshot_invalid');
      // Playwright already hands back a fresh Buffer/Uint8Array screenshot;
      // copying it here doubles the per-frame PNG allocation.
      const bytes = asUint8ArrayView(rawShot);
      if (bytes.length > this.config.frame.max_image_bytes) {
        throw new AutomationError('RESOURCE_LIMIT', '截图超过大小上限', {
          retryable: false,
          details: { reason: 'image_too_large', limit_bytes: this.config.frame.max_image_bytes },
        });
      }
      const dims = imageDimensions(bytes);
      if (!dims || dims.mime !== 'image/png') throw adapterUnavailableError('screenshot_invalid');
      imageBytes = bytes;
      imageDims = { width: dims.width, height: dims.height };
      capturedAt = this.host.clock.mono_now_ms();
    }

    let snap1: SnapshotResult | null = null;
    let snap2: SnapshotResult | null = null;
    if (req.need.structure) {
      // Viewport-only structure/Screenshot pairing: snapshot once for delivery and once for
      // the dom-recheck fingerprint; both must match the token at the end of the attempt.
      snap1 = await this.snapshotAllFrames(state);
      if (ctx.signal.aborted) throw cancelledError();
      snap2 = await this.snapshotAllFrames(state);
      if (ctx.signal.aborted) throw cancelledError();
    }
    const postGeom = await this.readLiveGeometry(state);
    const postToken = this.computeToken(state, postGeom.frames);
    const end = this.host.clock.mono_now_ms();
    const spanMs = Math.max(0, end - attemptStart);
    const capturedAtMono = capturedAt ?? end;

    const mainSnap = snap1?.frames[0];
    const mainViewport = mainSnap ? mainSnap.payload.viewport : preGeom.main.viewport;
    const mainDpr = mainSnap ? mainSnap.payload.dpr : preGeom.main.dpr;
    const capture = deriveCaptureMetrics(mainViewport, mainDpr, req.need.image ? imageDims : null);

    let structure1: RawStructure | null = null;
    let fp1 = '';
    let fp2 = '';
    let snapIncomplete = false;
    let snapshotTokenMismatch = false;
    if (req.need.structure && snap1 && snap2) {
      snapIncomplete = snap1.incomplete || snap2.incomplete;
      const built1 = buildStructureFromSnapshots(snap1.frames, capture, req.seq);
      structure1 = built1.structure;
      fp1 = built1.fingerprint;
      // The recheck structure is reduced to its raw fingerprint immediately to bound memory.
      const built2 = buildStructureFromSnapshots(snap2.frames, capture, req.seq);
      fp2 = built2.fingerprint;
      try {
        const token1 = this.computeToken(state, snapshotTokenFrames(snap1.frames));
        const token2 = this.computeToken(state, snapshotTokenFrames(snap2.frames));
        // Geometry observed inside the snapshots must match the pre-token, not only each other.
        if (token1 !== preToken || token2 !== preToken) snapshotTokenMismatch = true;
      } catch {
        snapshotTokenMismatch = true;
      }
    }

    const geometry: GeometryState =
      snap1 && snap1.frames.length > 0
        ? snapshotsToGeometry(req.epoch, snap1.frames, capture)
        : liveGeometryToState(req.epoch, preGeom, capture);
    let model: CoordinateModel | null = buildCoordinateModelForFrame(geometry, ['main']);
    const transformOk = capture.ok && model !== null;
    if (!model) {
      model = buildUnavailableCoordinateModel(req.epoch, ['main'], {
        width: imageDims?.width ?? capture.width,
        height: imageDims?.height ?? capture.height,
        dpr: mainDpr,
      });
    }
    const incomplete = snapIncomplete || !transformOk;
    let pair: CapturePairProof;
    if (req.need.structure && structure1) {
      // A geometry change observed inside a snapshot is a token change (not a missing structure);
      // appending a marker makes the opaque tokens differ so the proof reports token_changed.
      const postTokenForProof = snapshotTokenMismatch ? `${postToken}#snapshot-token-mismatch` : postToken;
      pair = evaluatePairProof(
        {
          pre_token: preToken,
          post_token: postTokenForProof,
          pre_raw_fingerprint: fp1,
          post_raw_fingerprint: fp2,
          delivered_raw_fingerprint: fp1,
          span_ms: spanMs,
        },
        {
          max_span_ms: this.config.frame.pair_max_span_ms,
          captured_at_mono_ms: capturedAtMono,
          incomplete,
        },
      );
    } else {
      // A pair proof requires both media (screenshot + structure); without structure it stays unverified.
      pair = unverifiedProof('unsupported');
    }
    const image: RawImage | null =
      imageBytes && imageDims
        ? {
            bytes: imageBytes,
            mime: 'image/png',
            width: imageDims.width,
            height: imageDims.height,
            capture_seq: req.seq,
            captured_at_mono_ms: capturedAtMono,
            space: model.capture_space,
            sha256: sha256(imageBytes),
          }
        : null;
    const captureKey = geometry.frames[0] ? geometryCacheKey(geometry.frames[0]) : preGeom.key;
    return {
      pair,
      image,
      structure: structure1,
      model,
      capture,
      transformOk,
      captureKey,
      capturedAtMonoMs: capturedAtMono,
    };
  }

  private timeoutMs(ctx: OperationContext, cap?: number): number {
    const defaultTimeout = this.config.targets.web.default_timeout_ms;
    const upper = cap ?? defaultTimeout;
    const remaining = ctx.deadline.mono_deadline_ms - this.host.clock.mono_now_ms();
    if (!Number.isFinite(remaining)) return Math.max(1, upper);
    return Math.max(1, Math.min(upper, Math.floor(remaining)));
  }

  // ----------------------------- act --------------------------------------

  private makeLocator(frame: any, locator: ElementLocator): any {
    switch (locator.type) {
      case 'test_id':
        return typeof frame.getByTestId === 'function'
          ? frame.getByTestId(locator.value)
          : frame.locator(`[data-testid="${cssAttributeValue(locator.value)}"]`);
      case 'id':
        return frame.locator(`[id="${cssAttributeValue(locator.value)}"]`);
      case 'role':
        if (typeof frame.getByRole !== 'function') {
          throw new AutomationError('ELEMENT_NOT_FOUND', '角色定位器不可用', {
            details: { reason: 'locator_unsupported' },
          });
        }
        return locator.name !== undefined
          ? frame.getByRole(locator.value, { name: locator.name, exact: true })
          : frame.getByRole(locator.value);
      case 'text':
        if (typeof frame.getByText !== 'function') {
          throw new AutomationError('ELEMENT_NOT_FOUND', '文本定位器不可用', {
            details: { reason: 'locator_unsupported' },
          });
        }
        return frame.getByText(locator.value, { exact: locator.exact !== false });
      case 'css':
        return frame.locator(locator.value);
      case 'xpath':
        return frame.locator(`xpath=${locator.value}`);
      case 'accessibility_id':
        return frame.locator(`[aria-label="${cssAttributeValue(locator.value)}"]`);
      default:
        throw new AutomationError('STALE_REF', '不支持的定位器类型', {
          details: { reason: 'locator_unsupported' },
        });
    }
  }

  private async validateLiveElement(
    state: InternalSession,
    cmd: Parameters<AdapterPort['act']>[0],
    live: LiveGeometry,
    capture: CaptureMetrics,
    ctx: OperationContext,
  ): Promise<{ locator: any; clipped: Rect; boxCss: { x: number; y: number; w: number; h: number } }> {
    const framePath = cmd.target.frame_path ?? ['main'];
    const frame = live.frames.find((candidate) => sameFramePath(candidate.frame_path, framePath))?.frame;
    if (!frame) {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'frame_path 不存在', {
        details: { reason: 'frame_not_found' },
      });
    }
    const locatorSpec = cmd.target.locator;
    if (!locatorSpec || locatorSpec.type === 'ref' || locatorSpec.type === 'point') {
      throw new AutomationError('STALE_REF', '缺少可复核的定位器', {
        details: { reason: 'missing_locator' },
      });
    }
    const locator = this.makeLocator(frame, locatorSpec);
    const count = await locator.count();
    if (!Number.isFinite(count) || count !== 1) {
      throw new AutomationError(
        'ELEMENT_NOT_FOUND',
        count === 0 ? '未找到匹配元素' : '定位器匹配到多个元素',
        {
          retryable: true,
          details: {
            reason: count === 0 ? 'not_found' : 'ambiguous_match',
            match_count: Number.isFinite(count) ? count : 0,
          },
        },
      );
    }
    let visible = true;
    if (typeof locator.isVisible === 'function') visible = await locator.isVisible();
    if (!visible) {
      throw new AutomationError('ELEMENT_NOT_FOUND', '元素当前不可见', {
        details: { reason: 'not_visible' },
      });
    }
    const box = await locator.boundingBox({ timeout: this.timeoutMs(ctx) });
    if (
      !box ||
      !finiteNumber(box.x) ||
      !finiteNumber(box.y) ||
      !finiteNumber(box.width) ||
      !finiteNumber(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      throw new AutomationError('ELEMENT_NOT_FOUND', '元素当前不可见', {
        details: { reason: 'not_visible' },
      });
    }
    // Playwright locator.boundingBox() is relative to the main frame viewport, even for iframes.
    const liveCaptureRaw: Rect = {
      x: box.x * capture.scaleX,
      y: box.y * capture.scaleY,
      w: box.width * capture.scaleX,
      h: box.height * capture.scaleY,
    };
    const clipped = clipRect(liveCaptureRaw, capture.width, capture.height);
    if (!clipped) {
      throw new AutomationError('STALE_REF', '元素已不在视口内', { details: { reason: 'outside_viewport' } });
    }
    if (!cmd.target.bounds_capture) {
      throw new AutomationError('STALE_REF', '缺少快照边界，无法复核', {
        details: { reason: 'bounds_unavailable' },
      });
    }
    const tolerance = boundsWithinTolerance(cmd.target.bounds_capture, clipped);
    if (!tolerance.ok) {
      throw new AutomationError('STALE_REF', '元素位置或尺寸已变化', {
        details: { reason: 'bounds_changed', tolerance: tolerance.tolerance },
      });
    }
    return { locator, clipped, boxCss: { x: box.x, y: box.y, w: box.width, h: box.height } };
  }

  private static parseButton(value: unknown): 'left' | 'right' | 'middle' {
    if (value === undefined) return 'left';
    if (typeof value === 'string' && ALLOWED_BUTTONS.has(value)) return value as 'left' | 'right' | 'middle';
    throw new AutomationError('CAPABILITY_UNSUPPORTED', '鼠标按键不受支持', {
      retryable: false,
      details: { reason: 'button_not_supported' },
    });
  }

  private static parseCount(value: unknown): 1 | 2 {
    if (value === undefined) return 1;
    if (value === 1 || value === 2) return value;
    throw new AutomationError('INVALID_ARGUMENT', '点击次数必须为 1 或 2', {
      retryable: false,
      details: { reason: 'invalid_count' },
    });
  }

  private static insideViewport(point: Point2D, bounds?: { width: number; height: number }): boolean {
    if (!finiteNumber(point.x) || !finiteNumber(point.y)) return false;
    if (point.x < 0 || point.y < 0) return false;
    if (!bounds) return true;
    return point.x < bounds.width && point.y < bounds.height;
  }

  private async prepareAction(
    state: InternalSession,
    cmd: Parameters<AdapterPort['act']>[0],
    ctx: OperationContext,
  ): Promise<PreparedAction> {
    // 键盘事件直接作用于当前页面焦点，不依赖截图、视口几何或坐标模型。
    // 提前返回后，即使采集变换暂时降级或预览帧失效，租约内的按键与普通
    // 自动化按键一样都能继续派发，不会被帧状态连带禁用。
    if (cmd.action === 'key') {
      const keyName = typeof cmd.params.key === 'string' ? cmd.params.key : '';
      const pressKey = KEY_PRESS_MAP[keyName];
      if (!pressKey) {
        throw new AutomationError('CAPABILITY_UNSUPPORTED', '按键不受 Playwright 通道支持', {
          retryable: false,
          details: { reason: 'key_not_supported', key: keyName.slice(0, 32) },
        });
      }
      return { kind: 'key', keyName, pressKey };
    }
    // A previous capture that could not derive a unique transform keeps transform-dependent actions blocked.
    if (state.coordinateDegraded) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '坐标变换不可用', {
        retryable: true,
        details: { reason: 'coordinate_transform_unavailable' },
      });
    }
    const live = await this.readLiveGeometry(state);
    const capture = this.resolveDimsForLive(state, live);
    const geometryState = liveGeometryToState(cmd.epoch, live, capture);
    const mainModel = buildCoordinateModelForFrame(geometryState, ['main']);
    if (!capture.ok || !mainModel) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '坐标变换不可用', {
        retryable: true,
        details: { reason: 'coordinate_transform_unavailable' },
      });
    }
    const targetFramePath =
      cmd.target.frame_path && cmd.target.frame_path.length > 0 ? cmd.target.frame_path : ['main'];
    const targetFrame = live.frames.find((candidate) => sameFramePath(candidate.frame_path, targetFramePath));
    if (!targetFrame) {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'frame_path 不存在', {
        details: { reason: 'frame_not_found' },
      });
    }
    const targetModel = buildCoordinateModelForFrame(geometryState, targetFramePath);
    const acceptedDigests = new Set<string>([mainModel.geometry_digest]);
    if (targetModel) acceptedDigests.add(targetModel.geometry_digest);
    // Core binds actions to the main coordinate model digest; accept the per-frame digest as well
    // for direct users of getCoordinateModel(frame_path).
    // 手动滑动/坐标点击使用刚读取到的实时视口几何换算并校验边界，不再要求
    // 命中某个旧静止帧的摘要；元素定位动作仍严格命中，避免旧引用位移误点。
    if (!cmd.frame_independent && !acceptedDigests.has(cmd.expected_geometry_digest)) {
      throw new AutomationError('STALE_REF', '几何已变化或旧帧已失效', {
        details: { reason: 'geometry_changed' },
      });
    }
    const mouseSpace = mainModel.action_spaces.find((space) => space.name === 'pw.mouse');
    if (!mouseSpace) {
      throw new AutomationError('COORDINATE_UNAVAILABLE', '鼠标动作空间不可用', {
        details: { reason: 'coordinate_transform_unavailable' },
      });
    }
    const mouseCaptureToAction: Affine2D = mouseSpace.capture_to_action;
    const action = cmd.action;
    const params = cmd.params && typeof cmd.params === 'object' ? cmd.params : {};

    switch (action) {
      case 'click': {
        const button = PlaywrightAdapter.parseButton(params.button);
        const count = PlaywrightAdapter.parseCount(params.count);
        if (cmd.target.kind === 'point') {
          const pointSpec = cmd.target.locator;
          if (
            !pointSpec ||
            pointSpec.type !== 'point' ||
            !finiteNumber(pointSpec.x) ||
            !finiteNumber(pointSpec.y)
          ) {
            throw new AutomationError('COORDINATE_UNAVAILABLE', '点坐标不可用', {
              details: { reason: 'point_out_of_bounds' },
            });
          }
          if (
            pointSpec.x < 0 ||
            pointSpec.y < 0 ||
            pointSpec.x >= capture.width ||
            pointSpec.y >= capture.height
          ) {
            throw new AutomationError('COORDINATE_UNAVAILABLE', '点坐标超出捕获空间', {
              details: { reason: 'point_out_of_bounds' },
            });
          }
          const pointCss = applyAffine(mouseCaptureToAction, { x: pointSpec.x, y: pointSpec.y });
          if (!PlaywrightAdapter.insideViewport(pointCss, mouseSpace.bounds)) {
            throw new AutomationError('COORDINATE_UNAVAILABLE', '点坐标超出动作空间', {
              details: { reason: 'point_out_of_bounds' },
            });
          }
          return { kind: 'click_point', cssX: pointCss.x, cssY: pointCss.y, button, count };
        }
        if (cmd.target.kind !== 'element') {
          throw new AutomationError('INVALID_ARGUMENT', 'click 需要元素或点目标', {
            details: { reason: 'invalid_target' },
          });
        }
        const element = await this.validateLiveElement(state, cmd, live, capture, ctx);
        const clickCapture = this.humanizeEnabled()
          ? humanizeClickPoint(element.clipped, {
              seed: humanizeSeed(cmd.cmd_id, 'click', cmd.target.node_id ?? ''),
              screen: { width: capture.width, height: capture.height },
            })
          : {
              x: element.clipped.x + element.clipped.w / 2,
              y: element.clipped.y + element.clipped.h / 2,
            };
        const cssX = clickCapture.x / capture.scaleX;
        const cssY = clickCapture.y / capture.scaleY;
        if (!PlaywrightAdapter.insideViewport({ x: cssX, y: cssY }, mouseSpace.bounds)) {
          throw new AutomationError('COORDINATE_UNAVAILABLE', '点击点超出视口', {
            details: { reason: 'point_out_of_bounds' },
          });
        }
        return { kind: 'click_element', cssX, cssY, button, count };
      }
      case 'swipe': {
        const from = params.from as { x?: unknown; y?: unknown } | undefined;
        const to = params.to as { x?: unknown; y?: unknown } | undefined;
        if (
          !from ||
          !to ||
          !finiteNumber(from.x) ||
          !finiteNumber(from.y) ||
          !finiteNumber(to.x) ||
          !finiteNumber(to.y)
        ) {
          throw new AutomationError('INVALID_ARGUMENT', 'swipe 坐标非法', {
            details: { reason: 'invalid_swipe_coordinates' },
          });
        }
        const swipePoints: Point2D[] = this.humanizeEnabled()
          ? humanizeSwipePath(
              { x: from.x as number, y: from.y as number },
              { x: to.x as number, y: to.y as number },
              {
                seed: humanizeSeed(cmd.cmd_id, 'swipe', cmd.target?.node_id ?? ''),
                screen: { width: capture.width, height: capture.height },
              },
            )
          : [
              { x: from.x as number, y: from.y as number },
              { x: to.x as number, y: to.y as number },
            ];
        for (const point of swipePoints) {
          if (point.x < 0 || point.y < 0 || point.x >= capture.width || point.y >= capture.height) {
            throw new AutomationError('COORDINATE_UNAVAILABLE', 'swipe 坐标超出捕获空间', {
              details: { reason: 'point_out_of_bounds' },
            });
          }
        }
        const rawDuration = params.duration_ms;
        const durationMs = rawDuration === undefined ? 300 : rawDuration;
        if (!finiteNumber(durationMs) || durationMs < 0 || durationMs > 60_000) {
          throw new AutomationError('INVALID_ARGUMENT', 'swipe 时长非法', {
            details: { reason: 'invalid_duration' },
          });
        }
        const pointsCss = swipePoints.map((point) => {
          const mapped = applyAffine(mouseCaptureToAction, point);
          if (mouseSpace.bounds === undefined) return mapped;
          // 曲线中间点可能贴近屏幕边缘：限制在动作视口内，端点本身已通过越界校验。
          return {
            x: Math.min(Math.max(0, mapped.x), Math.max(0, mouseSpace.bounds.width - 0.001)),
            y: Math.min(Math.max(0, mapped.y), Math.max(0, mouseSpace.bounds.height - 0.001)),
          };
        });
        const fromCss = pointsCss[0]!;
        const toCss = pointsCss[pointsCss.length - 1]!;
        if (
          !PlaywrightAdapter.insideViewport(fromCss, mouseSpace.bounds) ||
          !PlaywrightAdapter.insideViewport(toCss, mouseSpace.bounds)
        ) {
          throw new AutomationError('COORDINATE_UNAVAILABLE', 'swipe 坐标超出视口', {
            details: { reason: 'point_out_of_bounds' },
          });
        }
        const steps = Math.max(1, Math.min(60, Math.ceil(durationMs / 16)));
        // 触摸滑动的坐标与时长校验通过后，再确认真实触摸通道可用；缺少 CDP 时不退回
        // 鼠标拖动（那会产生 mouse 事件而非 touch 事件），直接以 not_applied 拒绝。
        if (state.hasTouch && !this.touchSwipeAvailable(state)) {
          throw new AutomationError(
            'CAPABILITY_UNSUPPORTED',
            '当前触摸上下文缺少 CDP，无法派发真实触摸滑动',
            {
              retryable: false,
              details: { reason: 'touch_swipe_unavailable' },
            },
          );
        }
        return { kind: 'swipe', fromCss, toCss, pointsCss, capturePoints: swipePoints, durationMs, steps };
      }
      case 'input': {
        const text = params.text;
        if (typeof text !== 'string' || text.length === 0 || text.length > 4096) {
          throw new AutomationError('INVALID_ARGUMENT', '输入文本长度非法', {
            details: { reason: 'text_length_invalid' },
          });
        }
        if (cmd.target.kind === 'focus') return { kind: 'input_focus', text };
        if (cmd.target.kind !== 'element') {
          throw new AutomationError('INVALID_ARGUMENT', 'input 目标非法', {
            details: { reason: 'invalid_target' },
          });
        }
        const element = await this.validateLiveElement(state, cmd, live, capture, ctx);
        const flags = await readLiveElementFlags(element.locator);
        if (flags) {
          if (flags.disabled) {
            throw new AutomationError('ELEMENT_NOT_FOUND', '目标元素已禁用', {
              details: { reason: 'disabled' },
            });
          }
          if (!flags.inputable) {
            throw new AutomationError('INPUT_UNSUPPORTED', '目标元素不是可输入控件', {
              retryable: false,
              details: { reason: 'not_inputable' },
            });
          }
        }
        return { kind: 'input_element', locator: element.locator, text };
      }
      case 'set_text': {
        const text = params.text;
        if (typeof text !== 'string' || text.length > 4096) {
          throw new AutomationError('INVALID_ARGUMENT', '替换文本长度非法', {
            details: { reason: 'text_length_invalid' },
          });
        }
        if (cmd.target.kind !== 'element') {
          throw new AutomationError('INVALID_ARGUMENT', 'set_text 需要元素目标', {
            details: { reason: 'invalid_target' },
          });
        }
        const element = await this.validateLiveElement(state, cmd, live, capture, ctx);
        const flags = await readLiveElementFlags(element.locator);
        if (flags) {
          if (flags.disabled) {
            throw new AutomationError('ELEMENT_NOT_FOUND', '目标元素已禁用', {
              details: { reason: 'disabled' },
            });
          }
          if (!flags.inputable) {
            throw new AutomationError('INPUT_UNSUPPORTED', '目标元素不是可输入控件', {
              retryable: false,
              details: { reason: 'not_inputable' },
            });
          }
        }
        return { kind: 'set_text', locator: element.locator, text };
      }
      case 'navigate': {
        const url = params.url;
        if (typeof url !== 'string' || url.length === 0 || url.length > 4096) {
          throw new AutomationError('INVALID_ARGUMENT', '导航 URL 非法', {
            details: { reason: 'url_invalid' },
          });
        }
        const decision = classifyNavigateUrl(this.config, url);
        if (!decision.allowed) {
          throw new AutomationError('PERMISSION_DENIED', '导航目标未被允许', {
            retryable: false,
            details: { reason: decision.reason ?? 'origin_not_allowed' },
          });
        }
        return { kind: 'navigate', url };
      }
      default:
        throw new AutomationError('CAPABILITY_UNSUPPORTED', '动作不受 Playwright 通道支持', {
          retryable: false,
          details: { reason: 'action_not_supported', action: String(action) },
        });
    }
  }

  async act(cmd: Parameters<AdapterPort['act']>[0], ctx: OperationContext): Promise<AdapterActOutcome> {
    if (ctx.signal.aborted) return notApplied(cancelledError());
    const state = this.sessions.get(cmd.session_id);
    if (!state || state.closed) {
      return notApplied(
        new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
          details: { reason: 'session_not_found' },
        }),
      );
    }
    if (state.target_id !== cmd.target_id) {
      return notApplied(
        new AutomationError('SESSION_NOT_FOUND', '会话与目标不匹配', {
          details: { reason: 'target_mismatch' },
        }),
      );
    }
    if (!this.browser || !isBrowserConnected(this.browser))
      return notApplied(adapterUnavailableSafe('browser_unavailable'));
    if (isPageClosed(state.page)) return notApplied(adapterUnavailableSafe('page_closed'));
    if (UNSUPPORTED_ACTIONS.has(cmd.action)) {
      return notApplied(
        new AutomationError('CAPABILITY_UNSUPPORTED', '该动作在 Playwright 通道不受支持', {
          retryable: false,
          details: { reason: 'action_not_supported', action: String(cmd.action) },
        }),
      );
    }
    let prepared: PreparedAction;
    try {
      prepared = await this.prepareAction(state, cmd, ctx);
    } catch (error) {
      if (isAutomationError(error)) return notApplied(error);
      return notApplied(adapterUnavailableError('action_validation_failed', error));
    }
    if (ctx.signal.aborted) return notApplied(cancelledError());
    let dispatched = false;
    const markDispatched = (): void => {
      dispatched = true;
    };
    try {
      return await this.executePreparedAction(state, prepared, ctx, markDispatched);
    } catch (error) {
      if (!dispatched) {
        if (isAutomationError(error)) return notApplied(error);
        return notApplied(adapterUnavailableError('action_dispatch_failed', error));
      }
      // Input may already have reached the page; only an unknown outcome is honest.
      state.consecutiveErrors += 1;
      this.log('warn', 'adapter.playwright.action_dispatch_error', {
        adapter_id: this.adapter_id,
        session_id: state.session_id,
        action: String(cmd.action),
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
      return uncertainOutcome('dispatch_exception');
    }
  }

  private async executePreparedAction(
    state: InternalSession,
    prepared: PreparedAction,
    ctx: OperationContext,
    markDispatched: () => void,
  ): Promise<AdapterActOutcome> {
    if (ctx.signal.aborted) return notApplied(cancelledError());
    const page = state.page;
    switch (prepared.kind) {
      case 'click_element':
      case 'click_point': {
        // 触摸上下文的主键单击必须走真实触摸 tap（指针/几何复核与安全策略已在 prepareAction 完成）。
        // 右键/中键/双击属于桌面鼠标语义，不能伪装成一次普通触摸，继续走原有 mouse 路径。
        if (state.hasTouch && prepared.button === 'left' && prepared.count === 1) {
          const touchscreen = page.touchscreen;
          if (!touchscreen || typeof touchscreen.tap !== 'function') {
            return notApplied(
              new AutomationError('CAPABILITY_UNSUPPORTED', '当前触摸上下文不支持触摸点击', {
                retryable: false,
                details: { reason: 'touchscreen_unavailable' },
              }),
            );
          }
          markDispatched();
          await touchscreen.tap(prepared.cssX, prepared.cssY);
          return { outcome: 'applied', detail: { button: 'left', count: 1 } };
        }
        markDispatched();
        await page.mouse.click(prepared.cssX, prepared.cssY, {
          button: prepared.button,
          clickCount: prepared.count,
        });
        return { outcome: 'applied', detail: { button: prepared.button, count: prepared.count } };
      }
      case 'swipe': {
        // 触摸上下文用 CDP 触摸事件派发完整手势；桌面鼠标 swipe 逻辑保持不变。
        if (state.hasTouch) {
          return await this.executeTouchSwipe(state, prepared, ctx, markDispatched);
        }
        const mouse = page.mouse;
        const waitForTimeout =
          typeof page.waitForTimeout === 'function' ? page.waitForTimeout.bind(page) : null;
        await mouse.move(prepared.fromCss.x, prepared.fromCss.y);
        if (ctx.signal.aborted) return notApplied(cancelledError());
        markDispatched();
        const gestureStartMono = this.host.clock.mono_now_ms();
        await mouse.down();
        let moveError: unknown = null;
        try {
          if (prepared.pointsCss.length > 2) {
            // 人工化弧线：逐点发送已采样的曲线路径。
            const moves = prepared.pointsCss.length - 1;
            for (let index = 1; index < prepared.pointsCss.length; index += 1) {
              const point = prepared.pointsCss[index]!;
              await mouse.move(point.x, point.y, { steps: 1 });
              // 按目标时刻节拍等待而不是每次固定 sleep：增加采样点后，前面各步
              // 的协议耗时会被自动扣除，整段手势总时长仍贴近 duration_ms。
              if (waitForTimeout && prepared.durationMs > 0) {
                const due = gestureStartMono + Math.round((prepared.durationMs * index) / moves);
                const remaining = due - this.host.clock.mono_now_ms();
                if (remaining > 0) await waitForTimeout(remaining);
              }
            }
          } else {
            const delayMs = prepared.durationMs > 0 ? Math.floor(prepared.durationMs / prepared.steps) : 0;
            for (let step = 1; step <= prepared.steps; step += 1) {
              const t = step / prepared.steps;
              const x = prepared.fromCss.x + (prepared.toCss.x - prepared.fromCss.x) * t;
              const y = prepared.fromCss.y + (prepared.toCss.y - prepared.fromCss.y) * t;
              await mouse.move(x, y, { steps: 1 });
              if (step < prepared.steps && delayMs > 0 && waitForTimeout) await waitForTimeout(delayMs);
            }
          }
        } catch (error) {
          moveError = error;
        }
        try {
          await mouse.up();
        } catch (error) {
          if (!moveError) moveError = error;
        }
        if (moveError) throw moveError;
        return {
          outcome: 'applied',
          detail: { duration_ms: prepared.durationMs, steps: prepared.steps },
          // 人工化多点轨迹回传实际派发的捕获空间坐标，供证据按真实曲线绘制。
          ...(prepared.capturePoints.length > 2 ? { swipe_path_capture: prepared.capturePoints } : {}),
        };
      }
      case 'key': {
        markDispatched();
        await page.keyboard.press(prepared.pressKey);
        return { outcome: 'applied', detail: { key: prepared.keyName } };
      }
      case 'input_element': {
        // Focus + insertText are one dispatch: insertText uses the focused element at the caret.
        if (typeof prepared.locator.focus === 'function') {
          await prepared.locator.focus({ timeout: this.timeoutMs(ctx) });
        } else {
          throw new AutomationError('INPUT_UNSUPPORTED', '定位器不支持聚焦', {
            retryable: false,
            details: { reason: 'focus_unsupported' },
          });
        }
        // 焦点成功之前尚未输入任何字符；聚焦超时/元素丢失应保持
        // not_applied 以便安全重试，只有 insertText 真正派发后才记不确定。
        markDispatched();
        await page.keyboard.insertText(prepared.text);
        return { outcome: 'applied', detail: { text_length: [...prepared.text].length } };
      }
      case 'input_focus': {
        markDispatched();
        await page.keyboard.insertText(prepared.text);
        return { outcome: 'applied', detail: { text_length: [...prepared.text].length } };
      }
      case 'set_text': {
        // fill 前先确认元素可见，避免定位/可见性超时被误判为已派发；
        // 兼容不含 waitFor 的测试替身，真实 Playwright Locator 始终提供。
        if (typeof prepared.locator.waitFor === 'function') {
          await prepared.locator.waitFor({ state: 'visible', timeout: this.timeoutMs(ctx) });
        }
        markDispatched();
        await prepared.locator.fill(prepared.text, { timeout: this.timeoutMs(ctx) });
        return { outcome: 'applied', detail: { text_length: [...prepared.text].length } };
      }
      case 'navigate': {
        const beforeUrl = pageUrl(page);
        const blockedBefore = state.blockedCount;
        markDispatched();
        let failure: unknown = null;
        try {
          await page.goto(prepared.url, { waitUntil: 'commit', timeout: this.timeoutMs(ctx) });
        } catch (error) {
          failure = error;
        }
        const afterUrl = pageUrl(page);
        if (failure) {
          if (state.blockedCount > blockedBefore) {
            this.log('info', 'adapter.playwright.navigation_blocked', {
              adapter_id: this.adapter_id,
              session_id: state.session_id,
              reason: 'navigation_blocked',
            });
            // If the page already left the original URL, the side effect cannot be bounded to
            // "not applied" even though a blocked request was observed: report uncertainty.
            if (afterUrl === beforeUrl) {
              return notApplied(
                new AutomationError('PERMISSION_DENIED', '导航被来源守卫拦截', {
                  retryable: false,
                  details: { reason: 'navigation_blocked' },
                }),
              );
            }
            return uncertainOutcome('navigation_uncertain_after_block');
          }
          if (afterUrl !== beforeUrl) return uncertainOutcome('navigation_uncertain');
          const name = failure instanceof Error ? failure.name : '';
          if (/timeout/i.test(name)) {
            return notApplied(
              new AutomationError('ACTION_TIMEOUT', '导航超时，页面未离开原地址', {
                details: { reason: 'navigation_timeout' },
              }),
            );
          }
          return notApplied(
            new AutomationError('ADAPTER_UNAVAILABLE', '导航请求未能提交', {
              cause_code: name.length > 0 && name.length <= 64 ? name : 'unknown',
              details: { reason: 'navigation_failed' },
            }),
          );
        }
        // A committed page must still be an allowed credential-free http(s) document.
        if (!classifyDocumentRequest(this.config, afterUrl).allowed) {
          return uncertainOutcome('navigation_origin_mismatch');
        }
        const detail: SafeActionDetail = { origin: originOf(afterUrl) };
        try {
          const parsed = new URL(afterUrl);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') detail.path = parsed.pathname;
        } catch {
          // Keep origin-only detail when URL parsing fails after commit.
        }
        return { outcome: 'applied', detail };
      }
      default:
        return notApplied(
          new AutomationError('CAPABILITY_UNSUPPORTED', '动作不受支持', {
            retryable: false,
            details: { reason: 'action_not_supported' },
          }),
        );
    }
  }

  /**
   * 通过该 page 的 CDP session 派发真实触摸滑动（touchStart -> touchMove* -> touchEnd）。
   * 坐标沿用 prepareAction 换算后的视口 CSS 像素；一旦 touchStart 已派发，后续取消/异常
   * 都尽力释放触点，并按"已部分派发"的语义返回 unknown 或抛出由 act 转成 unknown。
   */
  private async executeTouchSwipe(
    state: InternalSession,
    prepared: Extract<PreparedAction, { kind: 'swipe' }>,
    ctx: OperationContext,
    markDispatched: () => void,
  ): Promise<AdapterActOutcome> {
    const cdp = state.cdpSession;
    if (!cdp || typeof cdp.send !== 'function') {
      return notApplied(
        new AutomationError('CAPABILITY_UNSUPPORTED', '当前触摸上下文缺少 CDP，无法派发真实触摸滑动', {
          retryable: false,
          details: { reason: 'touch_swipe_unavailable' },
        }),
      );
    }
    if (ctx.signal.aborted) return notApplied(cancelledError());
    const page = state.page;
    const waitForTimeout = typeof page.waitForTimeout === 'function' ? page.waitForTimeout.bind(page) : null;
    const touchPoint = (x: number, y: number): Record<string, number> => ({
      x,
      y,
      id: PLAYWRIGHT_TOUCH_POINT_ID,
    });
    // touchStart 是第一个真实副作用；之后任何失败都可能已经让页面收到部分手势，故先标记已派发。
    markDispatched();
    const gestureStartMono = this.host.clock.mono_now_ms();
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [touchPoint(prepared.fromCss.x, prepared.fromCss.y)],
    });
    let gestureError: unknown = null;
    let aborted = false;
    try {
      const delayMs = prepared.durationMs > 0 ? Math.floor(prepared.durationMs / prepared.steps) : 0;
      if (prepared.pointsCss.length > 2) {
        // 人工化弧线：沿多点路径发送 touchMove。
        const moves = prepared.pointsCss.length - 1;
        for (let index = 1; index < prepared.pointsCss.length; index += 1) {
          if (ctx.signal.aborted) {
            aborted = true;
            break;
          }
          // 按绝对目标时刻等待，CDP 往返耗时计入节拍，保持总手势时长接近目标。
          if (waitForTimeout && prepared.durationMs > 0) {
            const due = gestureStartMono + Math.round((prepared.durationMs * index) / moves);
            const remaining = due - this.host.clock.mono_now_ms();
            if (remaining > 0) await waitForTimeout(remaining);
          }
          if (ctx.signal.aborted) {
            aborted = true;
            break;
          }
          const point = prepared.pointsCss[index]!;
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [touchPoint(point.x, point.y)],
          });
        }
      } else {
        for (let step = 1; step <= prepared.steps; step += 1) {
          // 每步发送前检查取消，避免取消后继续产生 touchMove。
          if (ctx.signal.aborted) {
            aborted = true;
            break;
          }
          const t = step / prepared.steps;
          const x = prepared.fromCss.x + (prepared.toCss.x - prepared.fromCss.x) * t;
          const y = prepared.fromCss.y + (prepared.toCss.y - prepared.fromCss.y) * t;
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [touchPoint(x, y)],
          });
          if (step < prepared.steps && delayMs > 0 && waitForTimeout) await waitForTimeout(delayMs);
        }
      }
    } catch (error) {
      gestureError = error;
    }
    // 无论成功、取消还是中途异常，都尽力发送 touchEnd 释放触点，避免页面卡在按下状态。
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } catch (error) {
      if (!gestureError) gestureError = error;
    }
    if (gestureError) throw gestureError;
    // 已派发 touchStart 后才被取消：手势只完成一部分，既不能声称 applied 也不能声称 not_applied。
    if (aborted) return uncertainOutcome('touch_swipe_aborted');
    return {
      outcome: 'applied',
      detail: { duration_ms: prepared.durationMs, steps: prepared.steps },
      // 触摸人工化多点路径同样回传实际捕获坐标，证据叠加层按真实曲线绘制。
      ...(prepared.capturePoints.length > 2 ? { swipe_path_capture: prepared.capturePoints } : {}),
    };
  }

  // ----------------------------- metrics ----------------------------------

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    assertNotCancelled(ctx);
    if (req.signal?.aborted) throw cancelledError();
    const state = this.sessions.get(req.session_id);
    if (!state || state.closed) {
      throw new AutomationError('SESSION_NOT_FOUND', '会话不存在或已关闭', {
        details: { reason: 'session_not_found' },
      });
    }
    if (!this.browser || !isBrowserConnected(this.browser) || isPageClosed(state.page)) {
      throw adapterUnavailableError('page_unavailable');
    }
    const capturedAt = this.host.clock.wall_now_ms();
    const items: AdapterMetricsBatch['items'] = [];
    const unavailable: string[] = [];
    let frameCount: number | null = null;
    try {
      const frames = typeof state.page.frames === 'function' ? state.page.frames() : [];
      if (Array.isArray(frames)) frameCount = frames.length;
    } catch {
      frameCount = null;
    }
    if (frameCount !== null) {
      items.push({ name: 'page.frame_count', value: frameCount, unit: 'count', source: 'playwright' });
    } else {
      unavailable.push('page.frame_count');
    }
    if (state.cdpSession && !state.cdpLost) {
      try {
        if (!state.perfEnabled) {
          await state.cdpSession.send('Performance.enable');
          state.perfEnabled = true;
        }
        const result = await state.cdpSession.send('Performance.getMetrics');
        const rawMetrics = result && Array.isArray(result.metrics) ? result.metrics : [];
        const byName = new Map<string, number>();
        for (const item of rawMetrics) {
          if (
            item &&
            typeof item.name === 'string' &&
            typeof item.value === 'number' &&
            Number.isFinite(item.value)
          ) {
            byName.set(item.name, item.value);
          }
        }
        for (const mapping of PW_PERF_METRICS) {
          const value = byName.get(mapping.cdp);
          if (value === undefined) {
            unavailable.push(mapping.name);
            continue;
          }
          items.push({
            name: mapping.name,
            value: value * mapping.scale,
            unit: mapping.unit,
            source: 'cdp',
          });
        }
      } catch (error) {
        // A failed Performance domain only degrades metrics; it never fails the metrics call with raw text.
        this.degradeCdp(state, 'performance_failed', error);
        for (const mapping of PW_PERF_METRICS) {
          if (!items.some((item) => item.name === mapping.name)) unavailable.push(mapping.name);
        }
      }
    } else {
      for (const mapping of PW_PERF_METRICS) unavailable.push(mapping.name);
    }
    const uniqueUnavailable = [...new Set(unavailable)];
    const batch: AdapterMetricsBatch = { captured_at_ms: capturedAt, items };
    if (uniqueUnavailable.length > 0) batch.unavailable = uniqueUnavailable;
    return batch;
  }

  // ----------------------------- health -----------------------------------

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    assertNotCancelled(ctx);
    const sampledAt = this.host.clock.wall_now_ms();
    const state = this.stateOf(session);
    if (!state) {
      return { available: false, connected: false, detail: 'session_not_found', sampled_at_ms: sampledAt };
    }
    const browserConnected = Boolean(this.browser) && isBrowserConnected(this.browser);
    const pageClosed = isPageClosed(state.page);
    const available = !state.closed && browserConnected;
    const connected = available && !pageClosed;
    const result: AdapterHealth = { available, connected, sampled_at_ms: sampledAt };
    if (state.closed) result.detail = 'session_closed';
    else if (!browserConnected) result.detail = 'browser_disconnected';
    else if (pageClosed) result.detail = 'page_closed';
    const degraded = this.degradedCapabilities(state);
    if (degraded.length > 0) result.degraded_capabilities = degraded;
    result.consecutive_errors = state.consecutiveErrors;
    if (this.ownedBrowser && this.browser) {
      try {
        if (typeof this.browser.process === 'function') {
          const proc = this.browser.process();
          const pid = proc && Number.isInteger(proc.pid) ? proc.pid : null;
          if (pid !== null) {
            result.owned_processes = [
              { pid, name: this.browserName, state: connected ? 'running' : 'exited' },
            ];
          }
        }
      } catch {
        // Process introspection is optional; Playwright manages owned browser lifetime itself.
      }
    }
    return result;
  }

  // ----------------------------- dispose ----------------------------------

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      this.disposed = true;
      const pending = this.acquirePromise;
      if (pending) {
        try {
          await pending;
        } catch {
          // Acquisition failures already recorded safe state; dispose still releases whatever exists.
        }
      }
      // 各 session 的路由/listener/CDP 解绑只操作自身绑定且不关闭共享 page：
      // 并行收敛缩短多 session 卸载延迟，失败仍由 allSettled 隔离，随后再关 browser。
      await Promise.allSettled([...this.sessions.values()].map((state) => this.cleanupSessionState(state)));
      const browser = this.browser;
      const owned = this.ownedBrowser;
      this.browser = null;
      this.context = null;
      this.ownedBrowser = false;
      this.deviceName = null;
      this.deviceHasTouch = false;
      this.adapterCapabilities = [];
      this.byTargetId.clear();
      this.targetIds = new WeakMap();
      this.unavailableReason = adapterUnavailableSafe('disposed');
      if (browser) {
        try {
          // Owned: Playwright terminates the Chromium process. External connectOverCDP:
          // Playwright's close() only disconnects the CDP transport and never kills the browser.
          await browser.close?.();
        } catch (error) {
          this.log('warn', 'adapter.playwright.dispose_error', {
            adapter_id: this.adapter_id,
            cause_code: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      this.log('info', 'adapter.playwright.disposed', { adapter_id: this.adapter_id, owned });
    })();
    return this.disposePromise;
  }
}

/** Construct a Playwright Web adapter with the frozen config and host ports. */
export function createPlaywrightAdapter(options: PlaywrightAdapterOptions): PlaywrightAdapter {
  return new PlaywrightAdapter(options);
}
