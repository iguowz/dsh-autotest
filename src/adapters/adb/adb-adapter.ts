import path from 'node:path';
import { AutomationError, type ErrorCode, type SafeDetail, type SafeError } from '../../contracts/errors.js';
import { runtimeSafetyFor } from '../../core/runtime-safety.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import {
  MAX_CAPTURE_PIXELS,
  MAX_RAW_TREE_BYTES,
  PLUGIN_VERSION,
  VALID_PACKAGE,
} from '../../contracts/constants.js';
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
  TargetScope,
  Transport,
} from '../../contracts/types.js';
import type {
  Clock,
  HostPorts,
  IdPort,
  LoggerPort,
  ProcessHandle,
  ProcessPort,
  SecretsPort,
  TimerHandle,
} from '../../ports/core.js';
import { jcs, sha256, sha256Hex, sha256Jcs } from '../../core/canonical.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { imageDimensions } from '../../core/image-codec.js';
import {
  humanizeClickPoint,
  humanizeSeed,
  humanizeSwipeSegmentCount,
  humanizeSwipePath,
  planU2Swipe,
  u2SwipeSegmentSteps,
} from '../../core/humanize.js';
import { Redactor } from '../../core/redactor.js';
import { ApkMetadataError, readApkPackageName } from './apk.js';
import {
  UIAUTOMATOR_DEFAULT_MAX_NODES,
  buildUiAutomatorStructure,
  matchLocatorNodes,
  parseUiAutomatorXml,
} from './ui-xml.js';

export const ADB_ADAPTER_ID = 'android-adb';
export const ADB_ADAPTER_VERSION = PLUGIN_VERSION;
export const ADB_CAPTURE_SPACE = 'adb.screen_px';
export const ADB_LOCAL_SPACE = 'adb.local_px';
export const ADB_TOUCH_SPACE = 'adb.touch';

const MAX_TEXT_OUTPUT_BYTES = 256 * 1024;
const MAX_METRICS_OUTPUT_BYTES = 512 * 1024;
const MAX_FOREGROUND_OUTPUT_BYTES = 512 * 1024;
const MAX_STDERR_CLASSIFY_BYTES = 8 * 1024;
const METRICS_TIMEOUT_MS = 2_000;
const HEALTH_TIMEOUT_MS = 3_000;
const CLEANUP_TIMEOUT_MS = 1_000;
const APPIUM_TIMEOUT_MS = 10_000;
// 设备端 uiautomator2 常驻服务：启动一次后 JSON-RPC 取树/截图免去每次拉起
// Instrumentation 的固定开销（真机实测 dump 从 ~1.7s 降到 ~0.2~0.4s，
// takeScreenshot JPEG 从 screencap PNG 的 ~2.1s 降到 ~0.2s）。
const RESIDENT_U2_APK_PATH = '/data/local/tmp/u2.apk';
const RESIDENT_U2_PACKAGE = 'com.github.uiautomator2';
const RESIDENT_U2_CONSOLE_CLASS = 'com.github.uiautomator2.Console';
const RESIDENT_U2_PING_TIMEOUT_MS = 800;
const RESIDENT_U2_START_TIMEOUT_MS = 8_000;
const RESIDENT_U2_POLL_INTERVAL_MS = 75;
const RESIDENT_U2_SCREENSHOT_SCALE = 1;
const RESIDENT_U2_SCREENSHOT_QUALITY = 80;
// 主 accessibility 取树（uiautomator dump / 常驻 RPC）在动画页面可能卡在
// waitForIdle；单次预算为 6s（真机完整 dump 约 2.5s，留出滚动/动画余量），
// 只有确实失败/超时才进入 dumpsys 视图层级回退，绝不在动画页主动切换。
const STRUCTURE_DUMP_TIMEOUT_MS = 6_000;
// 回退到 dumpsys 视图层级后，同一前台组件在此窗口内直接复用回退路径，
// 避免动画页面每一帧都重新等待 uiautomator dump 超时。
const STRUCTURE_FALLBACK_TTL_MS = 8_000;
const STRUCTURE_FALLBACK_MAX_NODES = 2_000;
const STRUCTURE_FALLBACK_MAX_STDOUT = 2 * 1024 * 1024;
const STRUCTURE_FALLBACK_TIMEOUT_MS = 2_000;
// 常驻服务启动就绪后关闭 UiAutomator 的等待空闲（waitForIdleTimeout=0）：
// 动画/视频页面上 dumpWindowHierarchy 会等界面空闲数秒（真机实测约 7s→2.7s）。
// 该配置 RPC 仅首次取树前尝试一次，老版本服务不支持时静默忽略。
const RESIDENT_CONFIG_TIMEOUT_MS = 800;
/**
 * meminfo/cpuinfo 是设备端较重的 dumpsys 查询（每次百毫秒级且与 UI dump
 * 争用 CPU/系统服务）。默认指标循环 1s 一次，若每次都执行会把动画页上
 * 的 uiautomator 取树拖慢近一倍；这两个重指标按 5s 缓存，其余轻量指标
 * （get-state/battery）维持原节奏。
 */
const METRICS_HEAVY_INTERVAL_MS = 5_000;
/** 常驻读通道失败后的重试冷却：避免每帧都重新拉起，又能在短暂故障后自愈。 */
const RESIDENT_RETRY_DELAY_MS = 5_000;
const KEY_EVENT_CODES: Readonly<Record<string, number>> = {
  enter: 66,
  delete: 67,
  tab: 61,
  escape: 111,
  volume_up: 24,
  volume_down: 25,
};
const HOME_KEYCODE = 3;
const BACK_KEYCODE = 4;
/** §5.9 纯 ADB 安全 ASCII 子集；空格单独编码为 %s。 */
const SAFE_ASCII_INPUT = /^[A-Za-z0-9 ._@,-]+$/;
const ADB_KEYBOARD_PACKAGE = 'com.android.adbkeyboard';
const ADB_KEYBOARD_IME = 'com.android.adbkeyboard/.AdbIME';
const IDENTITY_AFFINE = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } as const;
const UTF8_ENCODER = new TextEncoder();

// ---------------------------------------------------------------------------
// Internal process runner types
// ---------------------------------------------------------------------------

type AdbFailureReason = 'cancelled' | 'timeout' | 'spawn_failed' | 'stream_unavailable' | 'protocol';
type LinkError = 'offline' | 'unauthorized' | 'not_found' | 'adb_unreachable';

/** 仅携带安全枚举原因；绝不携带 stderr/stdout 原文。 */
class AdbRunFailure extends Error {
  readonly reason: AdbFailureReason;

  constructor(reason: AdbFailureReason) {
    super('adb command failed');
    this.name = 'AdbRunFailure';
    this.reason = reason;
  }
}

interface AdbRunOptions {
  timeout_ms?: number;
  max_stdout?: number;
  binary?: boolean;
  /** 仅解码 stdout 前缀为文本，供二进制截图等只需要 linkError 分类的场景使用。 */
  stdout_text_limit?: number;
}

interface AdbRunResult {
  stdout: Uint8Array;
  stdoutText: string;
  truncated: boolean;
  totalStdoutBytes: number;
  exitCode: number | null;
  exited: boolean;
  linkError: LinkError | null;
}

interface CommandTarget {
  serial: string;
}

interface TrackedProcess {
  pid: number;
  name: string;
  state: 'running' | 'exited';
  handle: ProcessHandle;
  kill: () => Promise<void>;
}

interface DisplayGeometry {
  baseWidth: number;
  baseHeight: number;
  width: number;
  height: number;
  rotation: 0 | 90 | 180 | 270;
}

interface ForegroundInfo {
  package: string;
  component: string;
}

type ForegroundPrefetch = Promise<{ ok: true; info: ForegroundInfo | null } | { ok: false; error: unknown }>;

interface AppiumState {
  baseUrl: string;
  sessionId: string;
}

interface SessionState extends CommandTarget {
  session: AdapterSession;
  sessionId: string;
  targetId: string;
  remoteDumpPath: string;
  closed: boolean;
  geometry: DisplayGeometry | null;
  foregroundPackage: string | null;
  lastEpoch: string | null;
  processes: Set<TrackedProcess>;
  appium: AppiumState | null;
  consecutiveErrors: number;
  /** 会话空闲挂起标志（适配器 suspend）：挂起时释放常驻读通道，下次操作按需重建。 */
  suspended: boolean;
  /** 结构树回退缓存：同一前台包/组件在截止时刻前直接使用 dumpsys 视图层次。 */
  treeFallback: { package: string | null; component: string | null; untilMono: number } | null;
  /** 最近一次 uiautomator dump 失败类型，供上层决定是否缓存回退路径。 */
  structureDumpFailure: 'timeout' | 'idle' | 'other' | null;
  /**
   * 最近一次完整 UI 层级（非 dumpsys 回退）里带文案的非输入控件标签。
   * 动画页面走 dumpsys 快路径时其 XML 不含文本，用该缓存按 id/几何补齐
   * 展示标签，避免元素列表在视频页上突然失去「收藏」「简介」等文案。
   */
  lastStructureLabels: CachedLabelEntry[] | null;
  /** 最近一次成功/完成的重指标（app 内存、CPU%）缓存，避免每秒查 dumpsys meminfo/cpuinfo。 */
  metricsHeavyCache: { package: string; atMono: number; mem: number | null; cpu: number | null } | null;
}

interface CachedLabelEntry {
  resourceId?: string;
  role: string;
  bounds: { x: number; y: number; w: number; h: number };
  text?: string;
  name?: string;
}

interface UiXmlFetchOptions {
  /** 供调用方获知本次 XML 的实际来源（回退树用于补齐展示标签）。 */
  meta?: { source?: 'resident' | 'adb' | 'dumpsys' };
}

/**
 * 设备端 uiautomator2 常驻读通道状态（按 serial 共享，多会话复用同一服务）。
 * status=failed/closed 的条目不会再被读取；外部已在运行的服务只借用不终止。
 */
interface ResidentU2Channel {
  serial: string;
  devicePort: number;
  forwardPort: number | null;
  handle: ProcessHandle | null;
  /** 是否由本适配器启动设备端服务；为 false 时关闭会话只移除本适配器的端口转发。 */
  ownedProcess: boolean;
  status: 'starting' | 'ready' | 'failed' | 'closed';
  /** 取树/截图失败次数分别计数：两条 RPC 并发时互不清零，连续失败才停用通道。 */
  treeFailures: number;
  screenshotFailures: number;
  /** 通道被标记失败的时间点（单调时钟）；冷却后允许重新拉起常驻服务。 */
  failedAtMono: number;
  rpcCounter: number;
  /** 是否已尝试下发 setConfigurator 关闭 waitForIdle（每通道一次）。 */
  configuratorApplied: boolean;
  ready: Promise<boolean>;
  resolveReady: (ready: boolean) => void;
}

interface AdbScreenshotResult {
  pngBytes: Uint8Array | null;
  imageDims: { width: number; height: number; mime: 'image/png' | 'image/jpeg' } | null;
  imageFailure: string | null;
}

/** 公开测试与纯函数用途的设备记录。 */
export interface AdbDeviceRecord {
  serial: string;
  state: string;
  model?: string;
}

export interface AdbAdapterInit {
  config: ResolvedConfig;
  hostPorts?: Partial<HostPorts>;
  process?: ProcessPort;
  clock?: Clock;
  ids?: IdPort;
  secrets?: SecretsPort;
  logger?: LoggerPort;
}

export interface AdbAdapterHostOverrides {
  process?: ProcessPort;
  clock?: Clock;
  ids?: IdPort;
  secrets?: SecretsPort;
  logger?: LoggerPort;
}

export type AdbAdapterOptions = AdbAdapterInit;

const FALLBACK_CLOCK: Clock = {
  wall_now_ms: () => Date.now(),
  mono_now_ms: () => Date.now(),
  setTimeout(callback: () => void, delay_ms: number): TimerHandle {
    const timer = setTimeout(callback, Math.max(0, delay_ms));
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
};

const NOOP_LOGGER: LoggerPort = {
  log: () => undefined,
};

interface DumpsysViewNodeLine {
  depth: number;
  className: string;
  flags: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  resourceId?: string;
  /** 节点自身及所有祖先均可见（dumpsys 子节点可能仍标记 V 但父节点是 GONE）。 */
  visible: boolean;
}

interface DumpsysViewBlock {
  component: string | null;
  nodes: DumpsysViewNodeLine[];
}

function xmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * 动画页面会让 `uiautomator dump` 一直等待 Accessibility idle 并最终失败。
 * `dumpsys activity top` 的 View Hierarchy 不依赖 idle 等待，可在约百毫秒内
 * 返回当前前台 Activity 的视图层级（类名、bounds、resource-id、可见/可点击
 * 标志）。dumpsys 打印的 bounds 是相对父节点的局部坐标，需沿祖先累加为屏幕
 * 绝对坐标，并按祖先可见性过滤（GONE/INVISIBLE 容器下的子节点仍可能标记 V）。
 * 这里把它转成与 ui-automator dump 同结构的 XML 供统一解析管线使用。
 * 回退树不含文本/内容描述（dumpsys 不提供），仅作为防采集失败与预览保活。
 */
function buildDumpsysViewXml(
  dumpText: string,
  foreground: { package: string; component: string } | null,
  screen: { width: number; height: number } | null,
  rotation: number,
): string | null {
  const lines = dumpText.split(/\r?\n/);
  const blocks: DumpsysViewBlock[] = [];
  let currentComponent: string | null = null;
  let current: DumpsysViewBlock | null = null;
  let hierarchyIndent = 0;
  const nodeLinePattern = /^(\s*)([A-Za-z_$][\w.$]*)\{[0-9a-f]+\s+([^}]*)\}/;
  const boundsPattern = /(-?\d+),(-?\d+)-(-?\d+),(-?\d+)/;
  for (const line of lines) {
    const activityMatch = /^\s*ACTIVITY\s+(\S+)/.exec(line);
    if (activityMatch !== null) {
      currentComponent = activityMatch[1] ?? null;
      current = null;
      continue;
    }
    if (/^\s*View Hierarchy:\s*$/.test(line)) {
      current = { component: currentComponent, nodes: [] };
      hierarchyIndent = line.length - line.trimStart().length;
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    const nodeMatch = nodeLinePattern.exec(line);
    if (nodeMatch === null) {
      // 层级内部会出现没有 bounds 的节点行（如 SimpleDraweeView{holder=...}）。
      // 跳过它们继续解析后续兄弟/子节点，只有缩进回到层级标题及以上的新段落
      // 才结束当前块；旧实现遇到第一条非节点行就整段中止，导致后续控件全部丢失。
      if (line.trim().length > 0) {
        const indent = line.length - line.trimStart().length;
        if (indent <= hierarchyIndent) current = null;
      }
      continue;
    }
    const content = nodeMatch[3] ?? '';
    const boundsMatch = boundsPattern.exec(content);
    if (boundsMatch === null) continue;
    const flagsToken = content.trim().split(/\s+/)[0] ?? '';
    if (!/^[A-Za-z.]+$/.test(flagsToken)) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
    const resourceMatch = /#[0-9a-f]+\s+([A-Za-z0-9_.]+:id\/[A-Za-z0-9_.$]+)/.exec(content);
    const rawResourceId = resourceMatch?.[1];
    const packageName = current.component?.split('/')[0] ?? foreground?.package ?? null;
    let resourceId: string | undefined;
    if (rawResourceId !== undefined) {
      resourceId = rawResourceId.startsWith('app:id/')
        ? `${packageName ?? 'app'}:id/${rawResourceId.slice('app:id/'.length)}`
        : rawResourceId;
    }
    current.nodes.push({
      depth: nodeMatch[1]?.length ?? 0,
      className: nodeMatch[2] ?? '',
      flags: flagsToken,
      x1,
      y1,
      x2,
      y2,
      visible: false,
      ...(resourceId !== undefined ? { resourceId } : {}),
    });
  }
  // 把所有节点（含不可见/零面积占位）的局部 bounds 累加为屏幕绝对坐标，
  // 并沿祖先链传播可见性，避免 GONE 容器下的 V 标记子节点混入结果。
  for (const block of blocks) {
    const geometryStack: Array<{
      depth: number;
      originX: number;
      originY: number;
      visible: boolean;
    }> = [];
    for (const node of block.nodes) {
      while (geometryStack.length > 0 && geometryStack[geometryStack.length - 1]!.depth >= node.depth) {
        geometryStack.pop();
      }
      const parent = geometryStack[geometryStack.length - 1];
      const originX = parent?.originX ?? 0;
      const originY = parent?.originY ?? 0;
      node.x1 += originX;
      node.y1 += originY;
      node.x2 += originX;
      node.y2 += originY;
      node.visible = node.flags[0] === 'V' && (parent?.visible ?? true);
      geometryStack.push({
        depth: node.depth,
        originX: node.x1,
        originY: node.y1,
        visible: node.visible,
      });
    }
  }
  const isEmitNode = (node: DumpsysViewNodeLine): boolean =>
    node.visible && node.x2 > node.x1 && node.y2 > node.y1;
  const candidates = blocks.filter((block) => block.nodes.some(isEmitNode));
  if (candidates.length === 0) return null;
  const packageOf = (component: string | null): string | null =>
    component === null ? null : (component.split('/')[0] ?? null);
  let selected: DumpsysViewBlock | undefined;
  if (foreground?.component !== undefined) {
    selected = candidates.find((block) => block.component === foreground.component);
  }
  if (selected === undefined && foreground?.package !== undefined) {
    const matching = candidates.filter((block) => packageOf(block.component) === foreground.package);
    selected = matching[matching.length - 1];
  }
  // 已知前台应用时绝不退而取其它 Activity 的视图层级：dumpsys activity top 会包含
  // 任务栈里较早的 Activity（甚至桌面），前台层级超时/缺失时取它们会把桌面控件
  // 当成当前界面展示。只有完全无法确定前台时才保留旧的兜底选择。
  const selectedBlock = foreground !== null ? selected : (selected ?? candidates[candidates.length - 1]);
  if (selectedBlock === undefined) return null;
  const maxWidth = screen?.width ?? Number.POSITIVE_INFINITY;
  const maxHeight = screen?.height ?? Number.POSITIVE_INFINITY;
  const parts: string[] = [`<hierarchy rotation="${rotation}">`];
  const stack: number[] = [];
  let count = 0;
  for (const node of selectedBlock.nodes) {
    // 只输出真正可见且正面积的节点：动画页面的 View Hierarchy 可达数千行，
    // 过滤不可见节点与零面积占位后可控制在预览/解析预算内。
    if (!isEmitNode(node)) continue;
    while (stack.length > 0 && stack[stack.length - 1]! >= node.depth) {
      parts.push('</node>');
      stack.pop();
    }
    const x1 = Math.max(0, Math.min(node.x1, maxWidth));
    const y1 = Math.max(0, Math.min(node.y1, maxHeight));
    const x2 = Math.max(0, Math.min(node.x2, maxWidth));
    const y2 = Math.max(0, Math.min(node.y2, maxHeight));
    if (x2 <= x1 || y2 <= y1) continue;
    const attrs = [
      `class="${xmlAttr(node.className)}"`,
      ...(node.resourceId !== undefined ? [`resource-id="${xmlAttr(node.resourceId)}"`] : []),
      'text=""',
      'content-desc=""',
      `clickable="${node.flags.includes('C') ? 'true' : 'false'}"`,
      `enabled="${node.flags.includes('E') ? 'true' : 'false'}"`,
      'focusable="false"',
      'focused="false"',
      'scrollable="false"',
      'long-clickable="false"',
      'password="false"',
      'selected="false"',
      `bounds="[${x1},${y1}][${x2},${y2}]"`,
      'visible-to-user="true"',
    ];
    parts.push(`<node ${attrs.join(' ')}>`);
    stack.push(node.depth);
    count += 1;
    if (count >= STRUCTURE_FALLBACK_MAX_NODES) break;
  }
  while (stack.length > 0) {
    parts.push('</node>');
    stack.pop();
  }
  parts.push('</hierarchy>');
  return count > 0 ? parts.join('') : null;
}

function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

function isAbortError(error: unknown): boolean {
  if (error instanceof AdbRunFailure) return error.reason === 'cancelled';
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function classifyLinkError(text: string): LinkError | null {
  if (text.length === 0) return null;
  if (/device unauthorized|unauthorized/i.test(text)) return 'unauthorized';
  if (/device offline|device is offline|\boffline\b/i.test(text)) return 'offline';
  if (/device .+ not found|not found.*device|no devices\/emulators found|no devices found/i.test(text))
    return 'not_found';
  if (
    /cannot connect to daemon|adb server.*(?:didn't ack|version)|failed to start daemon|daemon.*not running|connection refused|error: closed|could not install.*closed/i.test(
      text,
    )
  ) {
    return 'adb_unreachable';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/** 解析 `adb devices -l`；只返回 serial/state/model，忽略守护进程提示行。 */
export function parseAdbDevices(output: string): AdbDeviceRecord[] {
  const lines = output.split(/\r?\n/);
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*List of devices attached\s*$/.test(lines[i] ?? '')) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex === -1) return [];
  const devices: AdbDeviceRecord[] = [];
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('*')) continue;
    const tokens = line.split(/\s+/);
    const serial = tokens[0];
    const state = tokens[1];
    if (!serial || !state) continue;
    // serial 只接受可打印非空白字符，避免把异常提示行当作设备。
    if (!/^[A-Za-z0-9._:?-]+$/.test(serial)) continue;
    const record: AdbDeviceRecord = { serial, state };
    for (const token of tokens.slice(2)) {
      const modelMatch = /^model:(.+)$/.exec(token);
      const model = modelMatch?.[1];
      // Device-reported metadata is untrusted display-only input; bound it to
      // the same 128-char limit as uiautodev so a malformed devices line cannot
      // bloat target summaries, logs, or Explorer cards.
      if (model !== undefined && model.length > 0 && model.length <= 128) record.model = model;
    }
    devices.push(record);
  }
  return devices;
}

function parseWmSize(text: string): { width: number; height: number } | null {
  const override = /Override size:\s*(\d+)x(\d+)/i.exec(text);
  const physical = /Physical size:\s*(\d+)x(\d+)/i.exec(text);
  const match = override ?? physical;
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 30_000 ||
    height > 30_000
  ) {
    return null;
  }
  return { width, height };
}

function parseDisplayRotation(text: string): 0 | 90 | 180 | 270 | null {
  const match =
    /SurfaceOrientation:\s*([0-3])\b/.exec(text) ??
    /\b(?:mRotation|mCurrentRotation|rotation)\s*[=:]\s*(?:ROTATION_)?([0-3])\b/i.exec(text) ??
    /\borientation\s*[=:]\s*([0-3])\b/i.exec(text);
  if (!match) return null;
  const quarter = Number(match[1]);
  return ((quarter % 4) * 90) as 0 | 90 | 180 | 270;
}

/** 从 dumpsys activity activities 文本提取当前 resumed/top activity 组件。 */
export function parseResumedActivity(output: string): ForegroundInfo | null {
  for (const line of output.split(/\r?\n/)) {
    if (!/(mResumedActivity|topResumedActivity|ResumedActivity)/.test(line)) continue;
    const match = /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)/.exec(line);
    if (match) {
      const info = makeForegroundInfo(match[1]!, match[2]!);
      if (info) return info;
    }
  }
  return null;
}

/** 从 dumpsys window 文本提取 focused window/app 组件（dumpsys activity 解析失败时的降级）。 */
export function parseFocusedWindow(output: string): ForegroundInfo | null {
  for (const line of output.split(/\r?\n/)) {
    if (!/(mCurrentFocus|mFocusedApp)/.test(line)) continue;
    const match = /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)/.exec(line);
    if (match) {
      const info = makeForegroundInfo(match[1]!, match[2]!);
      if (info) return info;
    }
  }
  return null;
}

function makeForegroundInfo(pkg: string, rawActivity: string): ForegroundInfo | null {
  if (!VALID_PACKAGE.test(pkg)) return null;
  if (rawActivity.length === 0 || rawActivity.length > 300 || !/^[A-Za-z0-9_.$]+$/.test(rawActivity))
    return null;
  return { package: pkg, component: `${pkg}/${rawActivity}` };
}

function endpointHintForSerial(serial: string): string {
  if (serial.startsWith('emulator-')) return 'emulator';
  if (/^[^:]+:\d+$/.test(serial) || serial.includes('_adb-tls-')) return 'tcp';
  return 'USB';
}

function safeDeviceState(state: string): string {
  const allowed = new Set([
    'device',
    'unauthorized',
    'offline',
    'bootloader',
    'recovery',
    'sideload',
    'host',
    'authorizing',
    'connecting',
    'unknown',
  ]);
  return allowed.has(state) ? state : 'unknown';
}

export function parseBatteryLevel(text: string): number | null {
  const match = /^\s*level:\s*(\d{1,3})\s*$/m.exec(text);
  if (!match) return null;
  const level = Number(match[1]);
  if (!Number.isInteger(level) || level < 0 || level > 100) return null;
  return level;
}

export function parseMeminfoBytes(text: string): number | null {
  const pss = /TOTAL PSS:\s*(\d+)/.exec(text);
  let kb: number | null = pss ? Number(pss[1]) : null;
  if (kb === null) {
    const total = /^\s*TOTAL\s+(\d+)\s+/m.exec(text);
    if (total) kb = Number(total[1]);
  }
  if (kb === null || !Number.isFinite(kb) || kb < 0) return null;
  return Math.round(kb * 1024);
}

export function parseCpuPercent(text: string, packageName: string): number | null {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 仅匹配 "PCT PID/pkg..." 行首百分比，避免误取 user/kernel 子项或其它进程。
  const regex = new RegExp(`^\\s*([0-9]+(?:\\.[0-9]+)?)%\\s+\\d+\\/[^\\r\\n]*?${escaped}(?=[:/\\s]|$)`, 'm');
  const match = regex.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** 解析 APK manifest package（从已读取的 APK 文件），供安装前校验与测试使用。 */
export async function readApkManifestPackage(apkPath: string): Promise<string> {
  return readApkPackageName(apkPath);
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class AdbAdapter implements AdapterPort {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = ADB_ADAPTER_ID;
  readonly kind: TargetKind = 'android';
  readonly transport: Transport = 'adb';

  private readonly config: ResolvedConfig;
  private readonly process: ProcessPort;
  private readonly clock: Clock;
  private readonly logger: LoggerPort;
  private readonly redactor = new Redactor({ policyVersion: 'raw-v1' });
  private readonly sessions = new Map<string, SessionState>();
  private readonly closedSessionIds = new Set<string>();
  private readonly globalProcesses = new Set<TrackedProcess>();
  private disposed = false;
  private sessionCounter = 0;
  /** Serializes uiautomator dump/cat/rm sequences between capture and live act re-resolution. */
  private dumpTail: Promise<void> = Promise.resolve();
  /** 按设备 serial 共享的 uiautomator2 常驻读通道（就绪后取树/截图走 JSON-RPC）。 */
  private readonly residents = new Map<string, ResidentU2Channel>();
  /** 已确认缺少 u2.apk/安装包的设备：本适配器生命周期内不再周期性探测启动。 */
  private readonly residentUnsupported = new Set<string>();

  constructor(init: AdbAdapterInit, host?: Partial<HostPorts>) {
    this.config = init.config;
    // 同时兼容 new AdbAdapter({config, process})、new AdbAdapter({config, hostPorts}, host) 与两参数简写。
    const hostOverrides = init.hostPorts ?? host ?? {};
    const processPort = init.process ?? hostOverrides.process;
    if (!processPort) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'AdbAdapter 需要注入 ProcessPort', {
        retryable: false,
        details: { reason: 'process_port_missing' },
      });
    }
    this.process = processPort;
    this.clock = init.clock ?? hostOverrides.clock ?? FALLBACK_CLOCK;
    this.logger = init.logger ?? hostOverrides.logger ?? NOOP_LOGGER;
  }

  // -------------------------------------------------------------------------
  // Capabilities / discovery
  // -------------------------------------------------------------------------

  private currentCapabilities(): CapabilityName[] {
    const cfg = this.config.targets.android;
    const caps: CapabilityName[] = [
      'screenshot',
      'ui_tree',
      'input',
      'gesture',
      // 纯 ADB 的 input 走 §5.9 的 ASCII 安全子集，因此 text_input 始终声明；
      // 只有 set_text 依赖增强通道（none 时核心也会以 set_text_requires_enhancement 拒绝）。
      'text_input',
      'key_events',
      'launch',
      'install',
      'uninstall',
      'foreground_app',
      'coordinate_transform',
      'metrics',
      'system_resources',
    ];
    if (cfg.non_ascii_input !== 'none') caps.push('set_text');
    if (cfg.screenrecord) caps.push('screenrecord');
    return caps;
  }

  private unavailableProbe(reason: string, probedAt: number): AdapterProbe {
    return {
      adapter_id: ADB_ADAPTER_ID,
      kind: 'android',
      adapter_version: ADB_ADAPTER_VERSION,
      available: false,
      unavailable_reason: new AutomationError(
        'ADAPTER_UNAVAILABLE',
        'ADB 不可用：请确认已安装 adb 且可执行',
        {
          retryable: true,
          details: { reason },
        },
      ).safe,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const probedAt = this.clock.wall_now_ms();
    if (this.disposed) return this.unavailableProbe('disposed', probedAt);
    try {
      // version 与 devices -l 是互不依赖的只读 adb 查询：并行执行可减少一次
      // adb 启动往返；任一失败仍按原语义返回 unavailable 及 reason。
      const [version, devices] = await Promise.all([
        this.runAdb(null, ['version'], ctx, { max_stdout: 64 * 1024 }),
        this.runAdb(null, ['devices', '-l'], ctx, { max_stdout: 256 * 1024 }),
      ]);
      if (version.exitCode !== 0 || version.linkError === 'adb_unreachable')
        throw new AdbRunFailure('protocol');
      if (devices.exitCode !== 0) throw new AdbRunFailure('protocol');
      return {
        adapter_id: ADB_ADAPTER_ID,
        kind: 'android',
        adapter_version: ADB_ADAPTER_VERSION,
        available: true,
        capabilities: this.currentCapabilities(),
        probed_at_ms: probedAt,
        declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
      };
    } catch (error) {
      const reason =
        error instanceof AdbRunFailure
          ? error.reason === 'timeout'
            ? 'adb_timeout'
            : error.reason === 'cancelled'
              ? 'cancelled'
              : 'adb_unavailable'
          : 'adb_unavailable';
      this.logger.log('debug', 'adb.probe_unavailable', { adapter_id: ADB_ADAPTER_ID, reason });
      return this.unavailableProbe(reason, probedAt);
    }
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    let listed: AdbRunResult;
    try {
      listed = await this.runAdb(null, ['devices', '-l'], ctx, { max_stdout: 512 * 1024 });
    } catch (error) {
      throw this.toAutomationError(error, 'list_targets_failed');
    }
    if (listed.exitCode !== 0 || listed.linkError === 'adb_unreachable') {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法枚举 ADB 设备', {
        retryable: true,
        details: { reason: 'devices_failed' },
      });
    }
    const caps = this.currentCapabilities();
    // 每台 ready 设备的 foreground 探测互不依赖；并行避免多设备时串行
    // 累加 dumpsys activity 延迟，同时 Promise.all 保持 adb 列表顺序。
    const targets: TargetDescriptor[] = await Promise.all(
      parseAdbDevices(listed.stdoutText).map(async (device): Promise<TargetDescriptor> => {
        const targetId = `android-${sha256Hex(device.serial).slice(0, 12)}`;
        const scope: TargetScope = { serial: device.serial };
        let status: TargetDescriptor['status'];
        let unavailableReason: SafeError | undefined;
        if (device.state === 'device') {
          status = 'ready';
        } else if (device.state === 'unauthorized') {
          status = 'unauthorized';
          unavailableReason = new AutomationError('PERMISSION_DENIED', 'Android 设备未授权 USB 调试', {
            retryable: false,
            details: { reason: 'device_unauthorized' },
          }).safe;
        } else {
          status = 'unavailable';
          unavailableReason = new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备当前不可用', {
            retryable: true,
            details: { reason: 'device_unavailable', state: safeDeviceState(device.state) },
          }).safe;
        }
        const descriptor: TargetDescriptor = {
          target_id: targetId,
          kind: 'android',
          transport: 'adb',
          display_name: 'Android 设备',
          status,
          capabilities: status === 'ready' ? [...caps] : [],
          scope,
          endpoint_hint: endpointHintForSerial(device.serial),
          // 型号来自 `adb devices -l` 的 model 字段；仅作为安全展示元数据，
          // 不参与授权/选择逻辑，避免把显示名当设备身份。
          ...(device.model !== undefined ? { metadata: { model: device.model } } : {}),
        };
        if (status === 'ready') {
          // attach 策略依赖 scope.package 作为前台包；解析失败时保持为空，绝不臆造包名。
          let foreground: ForegroundInfo | null;
          try {
            foreground = await this.queryForeground({ serial: device.serial }, ctx);
          } catch (error) {
            if (isAbortError(error)) throw this.toAutomationError(error, 'list_targets_cancelled');
            foreground = null;
          }
          if (foreground) {
            scope.package = foreground.package;
            scope.app = foreground.package;
            descriptor.metadata = { package: foreground.package };
          }
        }
        if (unavailableReason !== undefined) descriptor.unavailable_reason = unavailableReason;
        return descriptor;
      }),
    );
    return targets;
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    const existing = this.sessions.get(req.session_id);
    if (existing !== undefined) {
      if (existing.targetId !== req.target.target_id) {
        throw new AutomationError('SESSION_NOT_FOUND', '会话已绑定到其它目标', {
          retryable: false,
          details: { reason: 'session_target_mismatch' },
        });
      }
      return existing.session;
    }
    if (this.closedSessionIds.has(req.session_id)) {
      throw new AutomationError('SESSION_NOT_FOUND', '会话已关闭，不能复用同一 session_id', {
        retryable: false,
        details: { reason: 'session_closed' },
      });
    }
    if (req.target.kind !== 'android' || req.target.transport !== 'adb') {
      throw new AutomationError('INVALID_ARGUMENT', 'AdbAdapter 只接受 android/adb 目标', {
        retryable: false,
        details: { reason: 'target_kind_mismatch' },
      });
    }
    const targetSerial = req.target.scope.serial;
    const expectedSerial = req.expected_scope.serial;
    if (targetSerial !== undefined && expectedSerial !== undefined && targetSerial !== expectedSerial) {
      throw new AutomationError('INVALID_ARGUMENT', '目标 serial 与期望作用域不一致', {
        retryable: false,
        details: { reason: 'serial_scope_mismatch' },
      });
    }
    const serial = targetSerial ?? expectedSerial;
    if (typeof serial !== 'string' || serial.length === 0 || serial.length > 256 || /[\s\0]/.test(serial)) {
      throw new AutomationError('TARGET_NOT_FOUND', '目标缺少合法的设备 serial', {
        retryable: false,
        details: { reason: 'serial_missing' },
      });
    }

    // 打开前必须确认设备处于 device（已授权）状态；禁止连接 unauthorized/offline 设备。
    let stateResult: AdbRunResult;
    try {
      stateResult = await this.runAdb({ serial }, ['-s', serial, 'get-state'], ctx, { max_stdout: 1024 });
    } catch (error) {
      throw this.toAutomationError(error, 'device_state_unavailable');
    }
    if (stateResult.linkError === 'unauthorized') {
      throw new AutomationError('PERMISSION_DENIED', 'Android 设备未授权 USB 调试', {
        retryable: false,
        details: { reason: 'device_unauthorized' },
      });
    }
    if (stateResult.linkError === 'offline') {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备离线', {
        retryable: true,
        details: { reason: 'device_offline' },
      });
    }
    if (stateResult.linkError === 'not_found') {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备不存在', {
        retryable: true,
        details: { reason: 'device_not_found' },
      });
    }
    if (stateResult.exitCode !== 0 || stateResult.stdoutText.trim() !== 'device') {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备未处于已授权可用状态', {
        retryable: true,
        details: { reason: 'device_unavailable' },
      });
    }

    this.sessionCounter += 1;
    const sessionId = req.session_id;
    const targetId = req.target.target_id;
    const state: SessionState = {
      serial,
      session: undefined as unknown as AdapterSession,
      sessionId,
      targetId,
      remoteDumpPath: `/sdcard/dsh_autotest_${sha256Hex(sessionId).slice(0, 10)}_${this.sessionCounter % 1000}.xml`,
      closed: false,
      geometry: null,
      foregroundPackage: req.target.scope.package ?? req.target.metadata?.package ?? null,
      lastEpoch: null,
      processes: new Set(),
      appium: null,
      consecutiveErrors: 0,
      suspended: false,
      treeFallback: null,
      structureDumpFailure: null,
      lastStructureLabels: null,
      metricsHeavyCache: null,
    };
    const adapterSession: AdapterSession = {
      adapter_id: ADB_ADAPTER_ID,
      target_id: targetId,
      session_id: sessionId,
      kind: 'android',
      opaque: Object.freeze({
        adapter: ADB_ADAPTER_ID,
        session_ref: sha256Hex(`${sessionId}:${serial}`).slice(0, 16),
      }),
    };
    state.session = adapterSession;
    this.sessions.set(sessionId, state);

    // 初始化显示/前台信息；单项失败不阻断 open（后续 capture/act 会重新读取并降级）。
    // 初始几何与前台查询互不依赖，并行启动减少一次 adb 往返；两项各自
    // 失败都不阻断 open（与原先一致），仅取消时释放资源并抛出取消错误。
    const [geometryResult, foregroundResult] = await Promise.all([
      this.queryDisplay(state, ctx).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      this.queryForeground(state, ctx).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
    if (geometryResult.ok) {
      state.geometry = geometryResult.value;
    } else if (isAbortError(geometryResult.error)) {
      await this.releaseStateResources(state);
      throw this.toAutomationError(geometryResult.error, 'open_session_cancelled');
    }
    if (foregroundResult.ok) {
      if (foregroundResult.value) {
        state.foregroundPackage = foregroundResult.value.package;
      }
    } else if (isAbortError(foregroundResult.error)) {
      await this.releaseStateResources(state);
      throw this.toAutomationError(foregroundResult.error, 'open_session_cancelled');
    }
    // 会话基础信息就绪后尝试启用常驻读通道：设备上没有 u2.apk 或服务启动失败时
    // 只记录不可用并回退纯 ADB 流程，绝不阻断 attach；启动成功则首个采集即受益。
    const resident = this.startResidentChannel(state);
    if (resident !== null) await this.awaitResidentReady(resident, ctx);
    return adapterSession;
  }

  async closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (!state) return;
    if (state.session !== session) return;
    await this.closeState(state, reason);
  }

  /** 空闲挂起：释放本会话共享的常驻 uiautomator2 读通道，避免空闲期间占用设备 UiAutomation。 */
  async suspend(session: AdapterSession, _ctx: OperationContext): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session !== session) return;
    state.suspended = true;
    // 同设备仍有其它活动会话时保留共享通道；全部会话都挂起/关闭后才终止服务并移除转发。
    await this.releaseResidentIfUnused(state.serial);
  }

  private async closeState(state: SessionState, reason: string): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    this.sessions.delete(state.sessionId);
    this.closedSessionIds.add(state.sessionId);
    if (this.closedSessionIds.size > 10_000) {
      const first = this.closedSessionIds.values().next().value;
      if (first !== undefined) this.closedSessionIds.delete(first);
    }
    this.logger.log('debug', 'adb.session_closed', {
      adapter_id: ADB_ADAPTER_ID,
      target_id: state.targetId,
      session_id: state.sessionId,
      reason,
    });
    await this.releaseStateResources(state);
  }

  /** 清理本会话登记的瞬态进程、Appium 会话与设备临时文件；不终止 adb server / 外部 Appium。 */
  private async releaseStateResources(state: SessionState): Promise<void> {
    const kills: Array<Promise<void>> = [];
    for (const tracked of [...state.processes]) {
      tracked.state = 'exited';
      kills.push(
        tracked.kill().catch(() => {
          // 已退出或不可达的进程无需重试；dispose/close 不得因此失败。
        }),
      );
    }
    if (kills.length > 0) {
      await Promise.race([Promise.allSettled(kills).then(() => undefined), realDelay(500)]);
    }
    // Appium 会话删除与设备临时 dump 清理互不依赖且均为 best-effort：
    // 并行收敛减少关闭会话/空闲回收的延迟，任一路失败仍不影响另一路。
    await Promise.all([
      this.deleteAppiumSession(state),
      (async () => {
        try {
          const scratch = this.scratchContext(CLEANUP_TIMEOUT_MS);
          await this.runAdbText(state, ['shell', 'rm', '-f', state.remoteDumpPath], scratch, {
            timeout_ms: CLEANUP_TIMEOUT_MS,
          });
        } catch {
          // 忽略清理失败：临时文件不含可执行内容，且下次 capture 会覆盖同名命名空间文件。
        }
      })(),
    ]);
    // 同一设备可能还有其它活动会话共享常驻读通道；最后一个会话关闭时才终止
    // 本适配器启动的设备端服务并移除 adb forward，外部启动的服务保持原样。
    await this.releaseResidentIfUnused(state.serial);
  }

  async getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]> {
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session !== session || this.disposed) return [];
    if (ctx.signal.aborted) return [];
    return this.currentCapabilities();
  }

  async getCoordinateModel(
    session: AdapterSession,
    frame_path: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    const state = this.requireSession(session);
    if (frame_path.length !== 1 || frame_path[0] !== 'main') {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'ADB 仅支持主 frame', {
        retryable: false,
        details: { reason: 'frame_not_found' },
      });
    }
    let geometry: DisplayGeometry;
    try {
      geometry = await this.refreshGeometry(state, ctx);
    } catch (error) {
      if (!isAbortError(error) && state.geometry !== null) {
        geometry = state.geometry;
      } else {
        throw this.toAutomationError(error, 'geometry_unavailable');
      }
    }
    const epoch = state.lastEpoch ?? session.session_id;
    return this.buildCoordinateModel(epoch, ['main'], geometry);
  }

  // -------------------------------------------------------------------------
  // Coordinate model
  // -------------------------------------------------------------------------

  private buildCoordinateModel(
    epoch: string,
    framePath: FramePath,
    geometry: DisplayGeometry,
  ): CoordinateModel {
    // geometry_digest 只由捕获空间几何决定（不含 epoch/时间），确保旧 ref 在旋转/尺寸变化时失效。
    const geometryDigest = sha256(
      jcs({
        space: ADB_CAPTURE_SPACE,
        width: geometry.width,
        height: geometry.height,
        rotation: geometry.rotation,
        dpr: 1,
      }),
    );
    const captureSpace: CaptureSpace = {
      space_id: ADB_CAPTURE_SPACE,
      unit: 'px',
      origin: 'top_left',
      width: geometry.width,
      height: geometry.height,
      device_pixel_ratio: 1,
      rotation: geometry.rotation,
      epoch,
      geometry_digest: geometryDigest,
    };
    return {
      model_id: `adb-cm-${geometryDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
      epoch,
      frame_path: [...framePath],
      capture_space: captureSpace,
      local_space: { space_id: ADB_LOCAL_SPACE, unit: 'px', frame_path: [...framePath] },
      local_to_capture: { ...IDENTITY_AFFINE },
      capture_to_local: { ...IDENTITY_AFFINE },
      action_spaces: [
        {
          name: 'adb.touch',
          space_id: ADB_TOUCH_SPACE,
          capture_to_action: { ...IDENTITY_AFFINE },
          bounds: { width: geometry.width, height: geometry.height },
        },
      ],
      geometry_digest: geometryDigest,
    };
  }

  // -------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------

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
    state.lastEpoch = req.epoch;
    const maxImageBytes = this.config.frame.max_image_bytes;
    // 无论页面是否在动画，都先走主 accessibility 树；dumpsys 只作失败兜底，
    // 避免原始 View 层级的自定义/混淆类名与缺失文案污染界面元素列表。
    const structureXmlMeta: { source?: 'resident' | 'adb' | 'dumpsys' } = {};
    const structureFetchOptions: UiXmlFetchOptions = {
      meta: structureXmlMeta,
    };
    const captureScreenshot = async (): Promise<AdbScreenshotResult> => {
      // 新方案：设备端 uiautomator2 常驻服务通过 JSON-RPC 返回设备侧压缩的 JPEG，
      // 免去每次 screencap PNG 编码与整图传输（真机约 2.1s → 0.2s）。只有常驻
      // 通道就绪时才尝试；任何失败都回退原方案（exec-out screencap -p），保持兼容。
      const resident = await this.residentChannelForRead(state, ctx);
      if (resident !== null) {
        try {
          return await this.captureScreenshotResident(resident, ctx, maxImageBytes);
        } catch (error) {
          if (isAbortError(error) || ctx.signal.aborted) {
            throw error instanceof AutomationError
              ? error
              : this.toAutomationError(error, 'capture_cancelled');
          }
          if (error instanceof AutomationError && error.safe.code === 'CANCELLED') throw error;
          if (error instanceof AutomationError && error.safe.code === 'RESOURCE_LIMIT') throw error;
          // RPC/协议失败只影响本次截图：标记常驻通道劣化后继续走原 screencap 路径。
          const reason =
            error instanceof AutomationError && typeof error.safe.details?.reason === 'string'
              ? error.safe.details.reason
              : 'screenshot_rpc_failed';
          this.noteResidentFailure(resident, 'screenshot', reason);
        }
      }
      try {
        const shot = await this.runAdbText(state, ['exec-out', 'screencap', '-p'], ctx, {
          max_stdout: maxImageBytes + 1,
          binary: true,
          stdout_text_limit: 4096,
        });
        if (
          shot.truncated ||
          shot.totalStdoutBytes > maxImageBytes ||
          shot.stdout.byteLength > maxImageBytes
        ) {
          throw new AutomationError('RESOURCE_LIMIT', '截图输出超过 frame.max_image_bytes 上限', {
            retryable: false,
            details: { reason: 'image_too_large', limit_bytes: maxImageBytes },
          });
        }
        if (shot.exitCode !== 0 || shot.linkError !== null) {
          // 设备链路错误（离线/不存在/未授权）不是瞬时截图失败：把具体原因
          // 带出，最终采集失败时由 isFatalCaptureFailure 关闭失效会话，避免
          // 对已拔出的设备每秒重试并持续累积错误。
          const deviceReason = this.linkErrorReason(shot.linkError);
          return {
            pngBytes: null,
            imageDims: null,
            imageFailure: deviceReason ?? 'screenshot_failed',
          };
        }
        const dims = imageDimensions(shot.stdout);
        if (!dims) {
          return { pngBytes: null, imageDims: null, imageFailure: 'image_protocol_error' };
        }
        if (dims.width * dims.height > MAX_CAPTURE_PIXELS) {
          throw new AutomationError('RESOURCE_LIMIT', '截图像素数超过上限', {
            retryable: false,
            details: { reason: 'image_pixel_limit', max_pixels: MAX_CAPTURE_PIXELS },
          });
        }
        return {
          pngBytes: shot.stdout,
          imageDims: {
            width: dims.width,
            height: dims.height,
            mime: dims.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          },
          imageFailure: null,
        };
      } catch (error) {
        if (error instanceof AutomationError) throw error;
        if (isAbortError(error)) throw this.toAutomationError(error, 'capture_cancelled');
        // 截图命令超时/启动失败：先记为图像失败，仍尝试结构（若两者都失败再整体报错）。
        return {
          pngBytes: null,
          imageDims: null,
          imageFailure: error instanceof AdbRunFailure ? `screenshot_${error.reason}` : 'screenshot_failed',
        };
      }
    };
    // 非配对快速采样（智能等待/实时预览）没有截图被前后两次 token 夹取的
    // 约束：截图与 UI dump 可以和几何、前台查询同时启动，关键路径由
    // “几何/前台 + max(截图, 树)”变为 max(全部)，真机约省 0.1~0.4s。
    // 所有提前启动的 Promise 都立即挂上 ok/err 处理器，避免提前抛错时
    // 留下未处理 rejection。
    const earlyShotPromise =
      !req.need.pair && req.need.image
        ? captureScreenshot().then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : null;
    const earlyStructureFetch =
      !req.need.pair && req.need.structure
        ? this.fetchUiXml(state, ctx, structureFetchOptions).then(
            (xml) => ({ ok: true as const, xml }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : null;

    // 显示几何与前台查询是互不依赖的只读 adb 查询：并行启动可减少一次
    // 设备往返延迟，同时保留原先的单路失败/取消语义。
    const geometryPromise = this.refreshGeometry(state, ctx);
    const foregroundPromise = (async (): Promise<ForegroundInfo | null> => {
      try {
        return await this.queryForeground(state, ctx);
      } catch (error) {
        if (isAbortError(error)) throw error;
        return null;
      }
    })();
    let geometry: DisplayGeometry;
    try {
      geometry = await geometryPromise;
    } catch (error) {
      // 几何失败时先收敛仍在进行的前台查询，避免留下未处理 rejection。
      await foregroundPromise.catch(() => null);
      throw this.toAutomationError(error, 'capture_geometry_unavailable');
    }

    // 配对前 token：前台 activity 组件 + 当前显示几何的摘要。
    let preToken: string | null = null;
    let preActivity: ForegroundInfo | null = null;
    // 仅用本次采集实际观测到的前台包写入 facts；读取失败时宁缺勿用旧缓存，避免给出过期授权依据。
    let captureForeground: string | null = null;
    let tokenStartMono = 0;
    try {
      preActivity = await foregroundPromise;
    } catch (error) {
      if (isAbortError(error)) throw this.toAutomationError(error, 'capture_cancelled');
    }
    if (req.need.pair) {
      if (preActivity) {
        state.foregroundPackage = preActivity.package;
        captureForeground = preActivity.package;
      }
      preToken = preActivity ? this.windowToken(preActivity, geometry) : null;
      tokenStartMono = this.clock.mono_now_ms();
    } else if (preActivity) {
      state.foregroundPackage = preActivity.package;
      captureForeground = preActivity.package;
    }

    let pngBytes: Uint8Array | null = null;
    let imageDims: { width: number; height: number; mime: 'image/png' | 'image/jpeg' } | null = null;
    let imageFailure: string | null = null;
    // 截图与首次 UI dump 都从 preToken 之后开始且互不依赖，并行发起可把两次
    // 设备往返的关键路径从“相加”压到“取较大者”；XML 结果暂存后在几何校准
    // 完成时再解析，保证结构仍使用截图确认后的最终坐标模型。Promise 已用
    // then(ok/err) 收敛，截图致命错误提前返回时不会留下未处理 rejection。
    const structureFetch = req.need.structure
      ? (earlyStructureFetch ??
        this.fetchUiXml(state, ctx, structureFetchOptions).then(
          (xml) => ({ ok: true as const, xml }),
          (error: unknown) => ({ ok: false as const, error }),
        ))
      : null;
    if (req.need.image) {
      const shotResult =
        earlyShotPromise ??
        captureScreenshot().then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      const settledShot = await shotResult;
      if (!settledShot.ok) throw settledShot.error;
      pngBytes = settledShot.value.pngBytes;
      imageDims = settledShot.value.imageDims;
      imageFailure = settledShot.value.imageFailure;
    }

    // 截图实际像素是捕获空间的最终依据：与显示查询不一致时刷新一次显示；仍不一致则以图像像素更新几何缓存。
    if (imageDims !== null && (imageDims.width !== geometry.width || imageDims.height !== geometry.height)) {
      try {
        geometry = await this.refreshGeometry(state, ctx);
      } catch (error) {
        if (isAbortError(error)) throw this.toAutomationError(error, 'capture_cancelled');
      }
      if (imageDims.width !== geometry.width || imageDims.height !== geometry.height) {
        geometry = { ...geometry, width: imageDims.width, height: imageDims.height };
        state.geometry = geometry;
      }
    }

    let structure: RawStructure | null = null;
    let deliveredFingerprint: string | null = null;
    let structureFailure: string | null = null;
    if (req.need.structure) {
      const fetched = await structureFetch!;
      const structureSource = structureXmlMeta.source;
      if (!fetched.ok) {
        if (isAbortError(fetched.error)) {
          throw this.toAutomationError(fetched.error, 'capture_cancelled');
        }
        structureFailure =
          fetched.error instanceof AdbRunFailure
            ? `structure_${fetched.error.reason}`
            : 'structure_dump_failed';
      } else if (fetched.xml === null) {
        structureFailure = 'structure_dump_failed';
      } else {
        try {
          structure = buildUiAutomatorStructure(fetched.xml, {
            capture_seq: req.seq,
            ...(captureForeground !== null ? { foreground_app: captureForeground } : {}),
            orientation: geometry.rotation,
            width: geometry.width,
            height: geometry.height,
            max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES,
          });
          if (structureSource === 'dumpsys') {
            // dumpsys 回退 XML 不含文本：用最近一份完整层级缓存补齐展示标签；
            // 仅在非输入控件上补齐，避免把旧输入值带进当前帧。
            this.mergeCachedStructureLabels(state, structure);
          } else {
            this.cacheStructureLabels(state, structure);
          }
          deliveredFingerprint = this.redactor.rawFingerprint(structure);
        } catch {
          structure = null;
          structureFailure = 'structure_parse_failed';
        }
      }
    }

    let postFingerprint: string | null = null;
    let postToken: string | null = null;
    // 仅在 req.need.pair 分支内赋值并在配对校验中读取；用明确赋值断言避免无意义初始化。
    let postActivity!: ForegroundInfo | null;
    let postGeometry!: DisplayGeometry | null;
    let tokenEndMono = tokenStartMono;
    if (req.need.pair) {
      // 配对复核的第二次 UI dump 与前后台/几何查询互不依赖：并行执行并全部
      // settle，既缩短一次 capture 的关键路径，也只在整个配对窗口结束时取
      // tokenEndMono；任一路取消仍统一收敛为 capture_cancelled。
      const postFingerprintPromise = (async (): Promise<string | null> => {
        if (structure === null || deliveredFingerprint === null || pngBytes === null) return null;
        try {
          const xml2 = await this.fetchUiXml(state, ctx);
          if (xml2 === null) return null;
          try {
            const postXmlSha = sha256(xml2);
            // 字节级相同的 XML 必然产生与交付结构相同的节点与指纹；
            // 稳态配对复核直接复用 deliveredFingerprint，跳过第二次 XML
            // 解析与 rawFingerprint 计算，只有变化时才重新解析并报 hash_changed。
            if (postXmlSha === structure.raw_sha256) return deliveredFingerprint;
            const parsed2 = parseUiAutomatorXml(xml2, { max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES });
            // 第二次 dump 仅用于同口径指纹：facts/frames 必须沿用交付结构，否则必然误报 hash_changed。
            const postStructure: RawStructure = {
              ...structure,
              nodes: parsed2.nodes,
              raw_sha256: postXmlSha,
            };
            if (parsed2.truncated) postStructure.truncated = { nodes: true };
            else delete postStructure.truncated;
            return this.redactor.rawFingerprint(postStructure);
          } catch {
            return null;
          }
        } catch (error) {
          if (isAbortError(error)) throw this.toAutomationError(error, 'capture_cancelled');
          return null;
        }
      })();
      const [fingerprintResult, foregroundResult, geometryResult] = await Promise.all([
        Promise.allSettled([postFingerprintPromise]).then((results) => results[0]!),
        Promise.allSettled([this.queryForeground(state, ctx)]).then((results) => results[0]!),
        Promise.allSettled([this.refreshGeometry(state, ctx)]).then((results) => results[0]!),
      ]);
      for (const result of [fingerprintResult, foregroundResult, geometryResult]) {
        if (result.status === 'rejected' && isAbortError(result.reason)) {
          throw this.toAutomationError(result.reason, 'capture_cancelled');
        }
      }
      postFingerprint = fingerprintResult.status === 'fulfilled' ? fingerprintResult.value : null;
      if (foregroundResult.status === 'fulfilled' && geometryResult.status === 'fulfilled') {
        postActivity = foregroundResult.value;
        postGeometry = geometryResult.value;
      } else {
        postActivity = null;
        postGeometry = null;
      }
      if (postActivity !== null && postGeometry !== null) {
        postToken = this.windowToken(postActivity, postGeometry);
      }
      tokenEndMono = this.clock.mono_now_ms();
    }

    if (pngBytes === null && structure === null) {
      const reason = imageFailure ?? structureFailure ?? 'capture_failed';
      this.logger.log('debug', 'adb.capture_failed', {
        adapter_id: ADB_ADAPTER_ID,
        target_id: state.targetId,
        reason,
      });
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 采集失败：图像与结构均不可用', {
        retryable: true,
        details: { reason },
      });
    }

    let pair: CapturePairProof = { kind: 'unverified', reason: 'unsupported' };
    if (req.need.pair) {
      const span = Math.max(0, tokenEndMono - tokenStartMono);
      if (pngBytes === null || structure === null || deliveredFingerprint === null) {
        pair = { kind: 'unverified', reason: 'unsupported' };
      } else if (preToken === null || postToken === null || preActivity === null || postActivity === null) {
        // 无法读取活动窗口 token 时不能证明前台未变，按不可验证处理。
        pair = { kind: 'unverified', reason: 'unsupported' };
      } else if (preToken !== postToken) {
        pair = { kind: 'unverified', reason: 'token_changed' };
      } else if (postFingerprint === null || deliveredFingerprint !== postFingerprint) {
        pair = { kind: 'unverified', reason: 'hash_changed' };
      } else if (span > this.config.frame.pair_max_span_ms) {
        pair = { kind: 'unverified', reason: 'span_exceeded' };
      } else {
        pair = {
          kind: 'verified',
          pre_token: preToken,
          post_token: postToken,
          pre_raw_fingerprint: deliveredFingerprint,
          post_raw_fingerprint: postFingerprint,
          delivered_raw_fingerprint: deliveredFingerprint,
          captured_at_mono_ms: Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms()),
          span_ms: span,
          verifier: 'uiautomator-redump',
        };
      }
    }

    const capturedAtMono = Math.max(req.started_at_mono_ms ?? 0, tokenEndMono, this.clock.mono_now_ms());
    const model = this.buildCoordinateModel(req.epoch, ['main'], geometry);
    let image: RawImage | null = null;
    if (pngBytes !== null && imageDims !== null) {
      image = {
        bytes: pngBytes,
        mime: imageDims.mime,
        width: imageDims.width,
        height: imageDims.height,
        capture_seq: req.seq,
        captured_at_mono_ms: capturedAtMono,
        space: model.capture_space,
        sha256: sha256(pngBytes),
      };
    }
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image,
      structure,
      pair,
      coordinate_model: model,
      captured_at_mono_ms: capturedAtMono,
      diagnostics: {
        adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedAtMono),
        attempts: 1,
        pair_retries: 0,
      },
    };
  }

  private windowToken(info: ForegroundInfo, geometry: DisplayGeometry): string {
    return sha256Jcs({
      activity: info.component,
      width: geometry.width,
      height: geometry.height,
      rotation: geometry.rotation,
    });
  }

  // -------------------------------------------------------------------------
  // 设备端 uiautomator2 常驻读通道（新方案；不支持/失败时回退原 ADB 路径）
  // -------------------------------------------------------------------------

  /** 按 serial 复用已有通道；首次访问时后台启动设备端常驻服务。 */
  private startResidentChannel(state: SessionState): ResidentU2Channel | null {
    // 配置关闭或适配器已释放时不尝试新方案，调用方直接走原 uiautomator dump/screencap。
    if (!this.config.targets.android.uiautomator2_resident || this.disposed) return null;
    if (this.residentUnsupported.has(state.serial)) return null;
    const existing = this.residents.get(state.serial);
    // 同一设备已有活动通道（启动中/已就绪）：多会话共享，避免重复 forward 或重复注册 UiAutomation。
    if (existing !== undefined) return existing;
    let resolveReady!: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const entry: ResidentU2Channel = {
      serial: state.serial,
      devicePort: this.config.targets.uiautomator2.device_port,
      forwardPort: null,
      handle: null,
      ownedProcess: false,
      status: 'starting',
      treeFailures: 0,
      screenshotFailures: 0,
      failedAtMono: 0,
      rpcCounter: 0,
      configuratorApplied: false,
      ready,
      resolveReady,
    };
    this.residents.set(state.serial, entry);
    // 启动为后台任务：attach 阶段只在有界时间内等待，失败不抛错也不阻断会话。
    void this.initResidentChannel(entry).catch(() => {
      // init 内部已按失败分支清理；这里兜底防止未处理 rejection（例如 teardown 竞态）。
      this.failResidentChannel(entry, 'init_failed');
    });
    return entry;
  }

  /** 等待常驻通道启动结果；调用方取消时只停止等待，后台启动仍可被后续会话复用。 */
  private async awaitResidentReady(entry: ResidentU2Channel, ctx: OperationContext): Promise<boolean> {
    if (entry.status === 'ready') return true;
    if (entry.status !== 'starting') return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const onAbort = (): void => {
        // 调用方取消时停止等待但保留后台启动任务：其它会话或下一次 attach 仍可复用。
        if (settled) return;
        settled = true;
        resolve(false);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      void entry.ready.then((ok) => {
        if (settled) return;
        settled = true;
        ctx.signal.removeEventListener('abort', onAbort);
        resolve(ok);
      });
    });
  }

  /** 读取路径获取常驻通道：仍在启动时可短暂等待，失败/关闭返回 null 走原方案。 */
  private async residentChannelForRead(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<ResidentU2Channel | null> {
    let entry = this.residents.get(state.serial);
    // 传输/连续失败会暂时停用常驻通道；冷却结束后允许重新拉起，
    // 避免一次页面切换抖动把整个会话永久降级到不完整的采集路径。
    if (
      entry !== undefined &&
      entry.status === 'failed' &&
      this.clock.mono_now_ms() - entry.failedAtMono >= RESIDENT_RETRY_DELAY_MS
    ) {
      this.residents.delete(state.serial);
      entry = undefined;
    }
    if (entry === undefined) {
      // 空闲挂起释放后首次恢复操作（或 attach 时未启动）：按需重新启动常驻通道。
      // 已失败的通道会保留 failed 标记，本会话内不再重复启动，直接回退原方案。
      if (this.disposed || state.closed || !this.config.targets.android.uiautomator2_resident) {
        return null;
      }
      state.suspended = false;
      const started = this.startResidentChannel(state);
      if (started === null) return null;
      entry = started;
    } else if (state.suspended) {
      // 会话恢复活动：清除挂起标记，后续同设备其它会话关闭时按最近活动状态复用通道。
      state.suspended = false;
    }
    if (entry.status === 'starting') {
      // 正常情况下 openSession 已等待启动完成；这里兜底覆盖启动慢于 attach 的场景，
      // 等待预算受调用方剩余时限约束，超时即返回 null 回退原 ADB 路径（不抛错）。
      const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
      if (remaining > 200) {
        await this.waitPromiseWithBudget(entry.ready, Math.min(remaining - 100, 4_000), ctx.signal);
        entry = this.residents.get(state.serial);
        if (entry === undefined) return null;
      }
    }
    if (entry === undefined) return null;
    if (entry.status === 'ready' && entry.forwardPort !== null) return entry;
    return null;
  }

  /** 在给定预算内等待 Promise 收敛（用于启动等待兜底，超时/取消只结束等待不抛错）。 */
  private async waitPromiseWithBudget(
    promise: Promise<unknown>,
    budgetMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, budgetMs));
      timer.unref?.();
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener('abort', finish, { once: true });
      void promise.then(finish, finish);
    });
  }

  /** 后台启动常驻服务：定位 u2.apk → 建立转发 → 复用/启动 app_process → 等待 /ping 就绪。 */
  private async initResidentChannel(entry: ResidentU2Channel): Promise<void> {
    const target: CommandTarget = { serial: entry.serial };
    const scratch = this.scratchContext(3_000);
    // 1) 定位可在 app_process CLASSPATH 中加载的 u2.apk：优先 uiautomator2 推送路径，
    //    其次使用已安装包的 base.apk；两者都不存在时不具备条件，回退原方案。
    let apkPath: string | null = null;
    try {
      const probe = await this.runAdbText(target, ['shell', 'test', '-f', RESIDENT_U2_APK_PATH], scratch, {
        max_stdout: 512,
      });
      if (probe.exitCode === 0 && probe.linkError === null) apkPath = RESIDENT_U2_APK_PATH;
    } catch {
      // 探测命令失败（设备断开/超时等）：按没有 u2.apk 处理，继续尝试已安装包路径。
    }
    if (apkPath === null) {
      try {
        const pkg = await this.runAdbText(target, ['shell', 'pm', 'path', RESIDENT_U2_PACKAGE], scratch, {
          max_stdout: 4_096,
        });
        if (pkg.exitCode === 0 && pkg.linkError === null) {
          const line = pkg.stdoutText.split(/\r?\n/).find((item) => item.startsWith('package:'));
          const candidate = line?.slice('package:'.length).trim() ?? '';
          // 只接受设备上的绝对 APK 路径，绝不把设备输出直接拼进后续 shell 命令。
          if (/^\/[A-Za-z0-9._/-]+\.apk$/.test(candidate)) apkPath = candidate;
        }
      } catch {
        // 已安装包查询失败与不存在等价：下面统一按不可用回退。
      }
    }
    if (this.disposed || entry.status !== 'starting') return;
    if (apkPath === null) {
      this.residentUnsupported.add(entry.serial);
      this.failResidentChannel(entry, 'apk_unavailable');
      return;
    }
    // 2) 建立本地到设备端口（targets.uiautomator2.device_port，默认 9008）的转发。
    let forwardPort: number | null = null;
    try {
      const fwd = await this.runAdbText(target, ['forward', 'tcp:0', `tcp:${entry.devicePort}`], scratch, {
        max_stdout: 4_096,
      });
      if (fwd.exitCode === 0 && fwd.linkError === null) {
        const match = /(?:^|\s)(\d{2,5})\s*$/.exec(fwd.stdoutText.trim());
        const port = match ? Number(match[1]) : NaN;
        if (Number.isInteger(port) && port > 0 && port <= 65_535) forwardPort = port;
      }
    } catch {
      // forward 失败（adb 不可用/超时）：按不可用处理并回退原方案。
    }
    if (this.disposed || entry.status !== 'starting') {
      // 启动期间被 dispose/关闭：清理刚建立的 forward，避免残留端口映射。
      if (forwardPort !== null) await this.removeResidentForward(entry.serial, forwardPort);
      return;
    }
    if (forwardPort === null) {
      this.failResidentChannel(entry, 'forward_failed');
      return;
    }
    entry.forwardPort = forwardPort;
    // 3) 先探测是否已有外部启动的 uiautomator2 服务：有则直接复用，不重复注册 UiAutomation。
    if (await this.pingResidentChannel(entry)) {
      this.markResidentReady(entry);
      return;
    }
    // 4) 用 app_process 加载 u2.apk 启动设备端服务；stdout/stderr 是常驻日志流，
    //    必须持续消费，避免管道写满阻塞设备端服务。
    let handle: ProcessHandle;
    try {
      const command = `CLASSPATH='${apkPath}' app_process / ${RESIDENT_U2_CONSOLE_CLASS} -p ${entry.devicePort}`;
      handle = await this.process.spawnOwned({
        command: this.config.targets.android.adb_path,
        args: ['-s', entry.serial, 'shell', command],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch {
      this.failResidentChannel(entry, 'launch_failed');
      return;
    }
    if (this.disposed || entry.status !== 'starting') {
      // 启动期间通道被关闭：就地终止刚启动的子进程，防止遗留常驻进程。
      try {
        await handle.killTree('SIGKILL');
      } catch {
        // 已退出或不可终止。
      }
      return;
    }
    entry.handle = handle;
    entry.ownedProcess = true;
    const tracked: TrackedProcess = {
      pid: handle.pid,
      name: 'adb-uiautomator2',
      state: 'running',
      handle,
      kill: async () => {
        try {
          await handle.killTree('SIGKILL');
        } catch {
          // 进程可能已退出。
        }
      },
    };
    this.globalProcesses.add(tracked);
    let processExited = false;
    const drain = async (stream: AsyncIterable<Uint8Array> | undefined): Promise<void> => {
      if (stream === undefined) return;
      try {
        for await (const _chunk of stream) {
          // 设备端服务日志直接丢弃：诊断内容不进入输出/证据，只用于避免管道阻塞。
        }
      } catch {
        // 流异常关闭与进程退出同义，由下方标记触发失败回退。
      }
    };
    void Promise.all([drain(handle.stdout), drain(handle.stderr)]).then(() => {
      processExited = true;
      // 常驻服务在等待就绪期间或就绪后退出：立即标记不可用，后续读取回退原方案。
      if (entry.handle === handle) this.failResidentChannel(entry, 'server_exited');
    });
    // 5) 轮询 /ping 直到就绪或超时；服务进程提前退出时立即失败回退。
    const deadline = Date.now() + RESIDENT_U2_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.disposed || entry.status !== 'starting') return;
      if (processExited) break;
      if (await this.pingResidentChannel(entry)) {
        this.markResidentReady(entry);
        return;
      }
      await realDelay(RESIDENT_U2_POLL_INTERVAL_MS);
    }
    if (entry.status === 'starting') {
      this.failResidentChannel(entry, processExited ? 'server_exited' : 'start_timeout');
    }
  }

  /** 探测常驻服务 /ping；任何网络/协议异常都只返回 false，由调用方决定回退。 */
  private async pingResidentChannel(entry: ResidentU2Channel): Promise<boolean> {
    if (entry.forwardPort === null) return false;
    try {
      const response = await this.process.httpFetch({
        url: `http://127.0.0.1:${entry.forwardPort}/ping`,
        method: 'GET',
        headers: { accept: '*/*', connection: 'close' },
        signal: new AbortController().signal,
        timeout_ms: RESIDENT_U2_PING_TIMEOUT_MS,
      });
      return response.status === 200 && decodeUtf8(response.body).trim() === 'pong';
    } catch {
      return false;
    }
  }

  /** 启动成功：标记通道可读并唤醒等待者；若启动期间已释放则直接清理。 */
  private markResidentReady(entry: ResidentU2Channel): void {
    if (entry.status !== 'starting') return;
    if (this.disposed) {
      this.failResidentChannel(entry, 'disposed');
      return;
    }
    entry.status = 'ready';
    entry.resolveReady(true);
    this.logger.log('debug', 'adb.resident_ready', {
      adapter_id: ADB_ADAPTER_ID,
      owned_process: entry.ownedProcess,
    });
  }

  /** 标记常驻通道不可用：唤醒等待者、移出共享表，并异步清理进程与端口转发。 */
  private failResidentChannel(entry: ResidentU2Channel, reason: string): void {
    if (entry.status !== 'starting' && entry.status !== 'ready') return;
    entry.status = 'failed';
    entry.failedAtMono = this.clock.mono_now_ms();
    entry.resolveReady(false);
    // 保留 failed 条目作为会话级墓碑：后续读取直接回退原方案，不在同一会话内反复重试启动；
    // 会话全部关闭/挂起时由 releaseResidentIfUnused 清理并移出表。
    this.logger.log('debug', 'adb.resident_unavailable', {
      adapter_id: ADB_ADAPTER_ID,
      reason,
    });
    // 只清理进程/转发，保留 failed 墓碑供本会话后续读取快速回退。
    void this.cleanupResidentResources(entry);
  }

  /** 一次 RPC 调用失败后累计失败次数；传输断开或连续失败则停用常驻通道。 */
  private noteResidentFailure(entry: ResidentU2Channel, kind: 'tree' | 'screenshot', reason: string): void {
    if (entry.status !== 'ready') return;
    const failures = kind === 'tree' ? (entry.treeFailures += 1) : (entry.screenshotFailures += 1);
    this.logger.log('debug', 'adb.resident_failure', {
      adapter_id: ADB_ADAPTER_ID,
      kind,
      reason,
      failures,
    });
    // 传输不可达或连续失败：放弃常驻通道并清理，后续采集直接走原 uiautomator dump/screencap，
    // 避免每帧重复等待失效的转发端口。
    if (reason === 'resident_unreachable' || failures >= 2) {
      this.failResidentChannel(entry, reason);
    }
  }

  /** 调用常驻服务 JSON-RPC；错误统一映射为可安全回退的 AutomationError。 */
  private async residentRpc(
    entry: ResidentU2Channel,
    method: string,
    params: unknown[],
    ctx: OperationContext,
    timeoutOverrideMs?: number,
  ): Promise<unknown> {
    if (entry.forwardPort === null || entry.status !== 'ready') {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道未就绪', {
        retryable: true,
        details: { reason: 'resident_not_ready' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '常驻读通道请求已取消', { retryable: false });
    }
    const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      throw new AutomationError('ACTION_TIMEOUT', '常驻读通道请求超过截止时间', {
        retryable: true,
        details: { reason: 'resident_deadline_exceeded' },
      });
    }
    // 取树等对等待空闲敏感的 RPC 可传入更紧的专用预算；其余 RPC 仍沿用
    // 适配器默认超时，且任何情况下都不超过调用方剩余时限。
    const timeout = Math.max(
      1,
      Math.min(timeoutOverrideMs ?? this.config.targets.android.default_timeout_ms, remaining),
    );
    entry.rpcCounter += 1;
    let response;
    try {
      response = await this.process.httpFetch({
        url: `http://127.0.0.1:${entry.forwardPort}/jsonrpc/0`,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          connection: 'close',
        },
        body: UTF8_ENCODER.encode(
          JSON.stringify({
            jsonrpc: '2.0',
            id: `dsh-adb-${entry.rpcCounter}`,
            method,
            params,
          }),
        ),
        signal: ctx.signal,
        timeout_ms: timeout,
      });
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '常驻读通道请求已取消', { retryable: false });
      }
      const name = error instanceof Error ? error.name : 'unknown';
      // 宿主 httpFetch 以 `new Error('http timeout')` 中止请求，错误名是普通 Error，
      // 需结合 name 与 message 判断为超时，避免把慢取树误报成通道不可达。
      const timeoutLike =
        name === 'AbortError' ||
        name === 'TimeoutError' ||
        (error instanceof Error && /timeout/i.test(error.message));
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道请求失败', {
        retryable: true,
        details: { reason: timeoutLike ? 'resident_timeout' : 'resident_unreachable' },
        cause_code: name,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道 HTTP 状态异常', {
        retryable: true,
        details: { reason: 'resident_http_status', status: response.status },
      });
    }
    let message: unknown;
    try {
      message = JSON.parse(decodeUtf8(response.body));
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道响应无法解析', {
        retryable: true,
        details: { reason: 'resident_invalid_response' },
      });
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道响应格式非法', {
        retryable: true,
        details: { reason: 'resident_invalid_response' },
      });
    }
    const record = message as Record<string, unknown>;
    if (record.error !== undefined && record.error !== null) {
      const errorRecord =
        typeof record.error === 'object' && record.error !== null
          ? (record.error as Record<string, unknown>)
          : {};
      const rpcCode = typeof errorRecord.code === 'number' ? errorRecord.code : -1;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道 RPC 返回错误', {
        retryable: true,
        details: { reason: 'resident_rpc_error', rpc_code: rpcCode },
      });
    }
    if (!('result' in record)) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道响应缺少 result', {
        retryable: true,
        details: { reason: 'resident_invalid_response' },
      });
    }
    return record.result;
  }

  /**
   * 通过常驻服务取 UI 层级 XML：与 uiautomator dump 输出同格式，解析与配对指纹口径
   * 不变。调用失败返回 null 让调用方回退原 uiautomator dump；取消继续向上抛出。
   */
  private async fetchResidentUiXml(
    entry: ResidentU2Channel,
    ctx: OperationContext,
  ): Promise<{ xml: string | null; timedOut: boolean }> {
    // 首次取树前关闭 UiAutomator 的 waitForIdle：动画页面上等空闲会让单次
    // dumpWindowHierarchy 多耗数秒。失败（老版本服务不支持/通道问题）静默忽略，
    // 不影响后续取树；每次通道只尝试一次。
    if (!entry.configuratorApplied) {
      entry.configuratorApplied = true;
      try {
        await this.residentRpc(
          entry,
          'setConfigurator',
          [{ waitForIdleTimeout: 0 }],
          ctx,
          RESIDENT_CONFIG_TIMEOUT_MS,
        );
      } catch {
        // 仅性能优化：旧版服务没有该 RPC 时继续走默认配置。
      }
    }
    try {
      const result = await this.residentRpc(entry, 'dumpWindowHierarchy', [false, 50], ctx);
      // 与旧路径一致：空/非 XML 结果视为本次读取失败，由调用方回退原 uiautomator dump。
      if (
        typeof result !== 'string' ||
        result.trimStart().length === 0 ||
        !result.trimStart().startsWith('<')
      ) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道返回空层级', {
          retryable: true,
          details: { reason: 'resident_empty_hierarchy' },
        });
      }
      if (Buffer.byteLength(result, 'utf8') > MAX_RAW_TREE_BYTES) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道层级超过输出上限', {
          retryable: true,
          details: { reason: 'resident_tree_too_large' },
        });
      }
      entry.treeFailures = 0;
      return { xml: result, timedOut: false };
    } catch (error) {
      if (error instanceof AutomationError && error.safe.code === 'CANCELLED') throw error;
      if (isAbortError(error) || ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '常驻读通道取树已取消', { retryable: false });
      }
      const timedOut =
        error instanceof AutomationError &&
        (error.safe.details?.reason === 'resident_timeout' ||
          error.safe.details?.reason === 'resident_deadline_exceeded');
      const reason =
        error instanceof AutomationError && typeof error.safe.details?.reason === 'string'
          ? error.safe.details.reason
          : 'resident_dump_failed';
      // 超时属于“页面等空闲太慢”而非通道坏了：不累计通道失败次数、不因此
      // 关掉常驻服务（真机上被关掉后只能回退更慢且可能失败的 UI dump）。
      if (!timedOut) this.noteResidentFailure(entry, 'tree', reason);
      return { xml: null, timedOut };
    }
  }

  /** 通过常驻服务 takeScreenshot(scale,quality) 取回设备侧压缩的 JPEG 截图。 */
  private async captureScreenshotResident(
    entry: ResidentU2Channel,
    ctx: OperationContext,
    maxImageBytes: number,
  ): Promise<AdbScreenshotResult> {
    const result = await this.residentRpc(
      entry,
      'takeScreenshot',
      [RESIDENT_U2_SCREENSHOT_SCALE, RESIDENT_U2_SCREENSHOT_QUALITY],
      ctx,
    );
    if (typeof result !== 'string' || result.length === 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道截图为空', {
        retryable: true,
        details: { reason: 'resident_empty_screenshot' },
      });
    }
    // 先按 base64 长度做粗略上限保护，避免异常响应在解码前就占用过多内存。
    if (result.length > Math.ceil((maxImageBytes * 4) / 3) + 16) {
      throw new AutomationError('RESOURCE_LIMIT', '截图输出超过 frame.max_image_bytes 上限', {
        retryable: false,
        details: { reason: 'image_too_large', limit_bytes: maxImageBytes },
      });
    }
    const bytes = asUint8ArrayView(Buffer.from(result, 'base64'));
    if (bytes.byteLength === 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道截图为空', {
        retryable: true,
        details: { reason: 'resident_empty_screenshot' },
      });
    }
    if (bytes.byteLength > maxImageBytes) {
      throw new AutomationError('RESOURCE_LIMIT', '截图输出超过 frame.max_image_bytes 上限', {
        retryable: false,
        details: { reason: 'image_too_large', limit_bytes: maxImageBytes },
      });
    }
    const dims = imageDimensions(bytes);
    if (dims === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '常驻读通道截图格式非法', {
        retryable: true,
        details: { reason: 'resident_screenshot_protocol_error' },
      });
    }
    if (dims.width * dims.height > MAX_CAPTURE_PIXELS) {
      throw new AutomationError('RESOURCE_LIMIT', '截图像素数超过上限', {
        retryable: false,
        details: { reason: 'image_pixel_limit', max_pixels: MAX_CAPTURE_PIXELS },
      });
    }
    entry.screenshotFailures = 0;
    return {
      pngBytes: bytes,
      imageDims: {
        width: dims.width,
        height: dims.height,
        mime: dims.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png',
      },
      imageFailure: null,
    };
  }

  /** 关闭单个常驻通道：终止本适配器启动的进程（外部服务不终止）并移除端口转发。 */
  private async closeResidentEntry(entry: ResidentU2Channel): Promise<void> {
    entry.status = 'closed';
    entry.resolveReady(false);
    if (this.residents.get(entry.serial) === entry) this.residents.delete(entry.serial);
    await this.cleanupResidentResources(entry);
  }

  /** 释放常驻通道占用的进程与端口转发；不修改通道状态，供失败标记与关闭流程共用。 */
  private async cleanupResidentResources(entry: ResidentU2Channel): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    const handle = entry.handle;
    entry.handle = null;
    // 仅终止本适配器启动的设备端服务；外部已在运行的服务只移除本适配器的端口转发。
    if (handle !== null && entry.ownedProcess) {
      for (const tracked of [...this.globalProcesses]) {
        if (tracked.handle === handle) {
          tracked.state = 'exited';
          this.globalProcesses.delete(tracked);
          tasks.push(
            tracked.kill().catch(() => {
              // 进程可能已退出。
            }),
          );
        }
      }
    }
    const forwardPort = entry.forwardPort;
    entry.forwardPort = null;
    if (forwardPort !== null) tasks.push(this.removeResidentForward(entry.serial, forwardPort));
    if (tasks.length > 0) {
      await Promise.race([Promise.allSettled(tasks).then(() => undefined), realDelay(500)]);
    }
  }

  /** 移除 adb forward 端口映射；失败不抛出（adb server 退出时会自行清理）。 */
  private async removeResidentForward(serial: string, port: number): Promise<void> {
    try {
      const scratch = this.scratchContext(CLEANUP_TIMEOUT_MS);
      await this.runAdbText({ serial }, ['forward', '--remove', `tcp:${port}`], scratch, {
        timeout_ms: CLEANUP_TIMEOUT_MS,
      });
    } catch {
      // 转发清理为 best effort。
    }
  }

  /** 会话释放时检查同设备是否还有活动会话；最后一个会话关闭后才回收常驻服务。 */
  private async releaseResidentIfUnused(serial: string): Promise<void> {
    const entry = this.residents.get(serial);
    if (entry === undefined) return;
    for (const state of this.sessions.values()) {
      // 同一设备仍有活动会话（多会话共享同一常驻服务）时不关闭。
      if (!state.closed && !state.suspended && state.serial === serial) return;
    }
    await this.closeResidentEntry(entry);
  }

  /** 执行 uiautomator dump → exec-out cat → 清理；任何内容/格式失败返回 null。 */
  private async fetchUiXml(
    state: SessionState,
    ctx: OperationContext,
    options: UiXmlFetchOptions = {},
  ): Promise<string | null> {
    const previous = this.dumpTail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.dumpTail = previous.then(() => mine);
    await previous;
    try {
      const meta = options.meta;
      // 注意：dumpsys View Hierarchy 只作为主 accessibility 树失败后的兜底，
      // 绝不能因为“页面在动画”就主动优先使用——它包含应用自定义/混淆 View 且
      // 没有文本语义，会把元素列表替换成与真实界面不一致的类名节点。
      // 同一前台组件刚发生过动画页 idle/超时失败：在短时窗口内直接走 dumpsys
      // 视图层级回退，避免每帧都再次等待常驻 RPC 或 uiautomator dump 的 idle 超时。
      // 该判断必须在尝试常驻取树之前，否则回退窗口形同虚设（仍会先卡 7s）。
      const fallback = state.treeFallback;
      if (
        fallback !== null &&
        this.clock.mono_now_ms() < fallback.untilMono &&
        (state.foregroundPackage === null ||
          fallback.package === null ||
          fallback.package === state.foregroundPackage)
      ) {
        const cached = await this.fetchDumpsysViewXml(state, ctx);
        if (cached.xml !== null) {
          if (meta) meta.source = 'dumpsys';
          return cached.xml;
        }
        state.treeFallback = null;
      }
      // 新方案：常驻 uiautomator2 服务的 dumpWindowHierarchy RPC 免去每次拉起
      // Instrumentation 的固定启动开销；返回的是同一 Accessibility XML 格式，
      // 解析与配对指纹口径不变。服务不可用/调用失败时回退原 uiautomator dump。
      const resident = await this.residentChannelForRead(state, ctx);
      if (resident !== null) {
        const result = await this.fetchResidentUiXml(resident, ctx);
        if (result.xml !== null) {
          // 慢取树成功时仍返回完整层级保留文案标签；不记回退窗口。
          if (meta) meta.source = 'resident';
          return result.xml;
        }
        if (ctx.signal.aborted) {
          throw this.toAutomationError(new AdbRunFailure('cancelled'), 'capture_cancelled');
        }
        if (result.timedOut) {
          // 常驻取树超时：尝试 dumpsys 快路径；只有取到层级才记住回退窗口，
          // 回退失败时保持原通道，不能把唯一可用的取树路径关掉。
          const fast = await this.fetchDumpsysViewXml(state, ctx);
          if (fast.xml !== null) {
            this.rememberViewHierarchyFallback(
              state,
              fast.foreground?.package ?? state.foregroundPackage,
              fast.foreground?.component ?? null,
            );
            if (meta) meta.source = 'dumpsys';
            return fast.xml;
          }
        }
      }
      const xml = await this.fetchUiXmlUnlocked(state, ctx);
      if (xml !== null) {
        if (meta) meta.source = 'adb';
        return xml;
      }
      if (ctx.signal.aborted) return null;
      const failure = state.structureDumpFailure;
      state.structureDumpFailure = null;
      const viaViewHierarchy = await this.fetchDumpsysViewXml(state, ctx);
      if (viaViewHierarchy.xml !== null) {
        if (failure === 'timeout' || failure === 'idle') {
          this.rememberViewHierarchyFallback(
            state,
            viaViewHierarchy.foreground?.package ?? state.foregroundPackage,
            viaViewHierarchy.foreground?.component ?? null,
          );
        }
        if (meta) meta.source = 'dumpsys';
        return viaViewHierarchy.xml;
      }
      return null;
    } finally {
      release();
    }
  }

  /** 记录当前前台切换为 dumpsys 快速结构回退（短时窗口内不再尝试慢取树）。 */
  private rememberViewHierarchyFallback(
    state: SessionState,
    packageName: string | null = state.foregroundPackage,
    component: string | null = null,
  ): void {
    state.treeFallback = {
      package: packageName,
      component,
      untilMono: this.clock.mono_now_ms() + STRUCTURE_FALLBACK_TTL_MS,
    };
  }

  /**
   * 缓存完整 UI 层级中非输入控件的展示标签（仅非敏感节点），用于动画页
   * dumpsys 回退帧补齐文案，避免元素列表丢失「收藏」「简介」等文案。
   */
  private cacheStructureLabels(state: SessionState, structure: RawStructure): void {
    const entries: CachedLabelEntry[] = [];
    for (const node of structure.nodes) {
      if (node.sensitive || !node.visible || node.inputable) continue;
      const text = typeof node.text === 'string' && node.text.length > 0 ? node.text : undefined;
      const name = typeof node.name === 'string' && node.name.length > 0 ? node.name : undefined;
      if (text === undefined && name === undefined) continue;
      entries.push({
        role: node.role,
        bounds: { ...node.bounds },
        ...(node.resource_id !== undefined ? { resourceId: node.resource_id } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(name !== undefined ? { name } : {}),
      });
    }
    state.lastStructureLabels = entries.length > 0 ? entries : null;
  }

  /**
   * 用缓存的完整层级标签补齐 dumpsys 回退结构：先按「角色+资源 id」匹配，
   * 再按「角色+可见 bounds」匹配；只补缺失文案的非输入节点，不覆盖当前值。
   */
  private mergeCachedStructureLabels(state: SessionState, structure: RawStructure): void {
    const entries = state.lastStructureLabels;
    if (entries === null || entries.length === 0) return;
    const byId = new Map<string, CachedLabelEntry[]>();
    const byGeometry = new Map<string, CachedLabelEntry[]>();
    const byGeometryOnly = new Map<string, CachedLabelEntry[]>();
    const push = (map: Map<string, CachedLabelEntry[]>, key: string, entry: CachedLabelEntry): void => {
      const queue = map.get(key);
      if (queue === undefined) map.set(key, [entry]);
      else queue.push(entry);
    };
    for (const entry of entries) {
      if (entry.resourceId !== undefined) push(byId, `${entry.role}|${entry.resourceId}`, entry);
      push(
        byGeometry,
        `${entry.role}|${entry.bounds.x},${entry.bounds.y},${entry.bounds.w},${entry.bounds.h}`,
        entry,
      );
      push(byGeometryOnly, `${entry.bounds.x},${entry.bounds.y},${entry.bounds.w},${entry.bounds.h}`, entry);
    }
    for (const node of structure.nodes) {
      if (node.sensitive || node.inputable) continue;
      const hasText = typeof node.text === 'string' && node.text.length > 0;
      const hasName = typeof node.name === 'string' && node.name.length > 0;
      if (hasText || hasName) continue;
      let matched: CachedLabelEntry | undefined;
      if (node.resource_id !== undefined) {
        const queue = byId.get(`${node.role}|${node.resource_id}`);
        matched = queue?.shift();
      }
      if (matched === undefined) {
        const queue = byGeometry.get(
          `${node.role}|${node.bounds.x},${node.bounds.y},${node.bounds.w},${node.bounds.h}`,
        );
        matched = queue?.shift();
      }
      if (matched === undefined) {
        // 回退树/自定义控件的 role 可能不同（如自定义 TextView 归一化为 text），
        // 按 bounds 唯一标签兜底补齐；同 bounds 有多个候选时不猜。
        const queue = byGeometryOnly.get(
          `${node.bounds.x},${node.bounds.y},${node.bounds.w},${node.bounds.h}`,
        );
        if (queue !== undefined && queue.length === 1) matched = queue[0];
      }
      if (matched === undefined) continue;
      if (matched.text !== undefined && !hasText) node.text = matched.text;
      if (matched.name !== undefined && !hasName) node.name = matched.name;
    }
  }

  /**
   * 回退结构树：用 dumpsys activity top 的 View Hierarchy 生成等价 XML。
   * 动画页面（视频/游戏）无法通过 uiautomator dump 的 waitForIdle 时保住
   * 采集链路与实时预览；不含文本节点，仅兜底不可用时的可读结构。
   */
  private async fetchDumpsysViewXml(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<{ xml: string | null; foreground: ForegroundInfo | null }> {
    // 前台查询与 dumpsys activity top 互不依赖：并行执行把关键路径从相加压到
    // 取较大者；两路失败都只降级为 null，取消继续向上抛出。
    const foregroundPromise = (async (): Promise<ForegroundInfo | null> => {
      try {
        return await this.queryForeground(state, ctx);
      } catch (error) {
        if (isAbortError(error)) throw error;
        return null;
      }
    })();
    const dumpPromise = (async (): Promise<AdbRunResult | null> => {
      try {
        return await this.runAdbText(state, ['shell', 'dumpsys', 'activity', 'top'], ctx, {
          max_stdout: STRUCTURE_FALLBACK_MAX_STDOUT,
          timeout_ms: STRUCTURE_FALLBACK_TIMEOUT_MS,
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        return null;
      }
    })();
    let foreground: ForegroundInfo | null;
    let dump: AdbRunResult | null;
    try {
      [foreground, dump] = await Promise.all([foregroundPromise, dumpPromise]);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return { xml: null, foreground: null };
    }
    if (dump === null || dump.exitCode !== 0 || dump.linkError !== null || dump.truncated) {
      return { xml: null, foreground };
    }
    const xml = buildDumpsysViewXml(
      dump.stdoutText,
      foreground,
      state.geometry !== null ? { width: state.geometry.width, height: state.geometry.height } : null,
      state.geometry?.rotation ?? 0,
    );
    return { xml, foreground };
  }

  private async fetchUiXmlUnlocked(state: SessionState, ctx: OperationContext): Promise<string | null> {
    let needsCleanup = true;
    try {
      // Fast path: one adb shell round-trip performs cleanup → dump → cat →
      // cleanup for the validated /sdcard/dsh_autotest_*.xml path. Output is
      // only the XML document (dump diagnostics are suppressed), so a failed
      // dump yields non-XML/empty stdout and falls back to the legacy sequence
      // below, preserving diagnostics and compatibility with older devices.
      const remote = state.remoteDumpPath;
      let fastTimedOut = false;
      try {
        const combined = await this.runAdbText(
          state,
          [
            'shell',
            'sh',
            '-c',
            `rm -f ${remote}; uiautomator dump ${remote} >/dev/null 2>&1; cat ${remote} 2>/dev/null; rm -f ${remote}`,
          ],
          ctx,
          {
            max_stdout: MAX_RAW_TREE_BYTES + 64 * 1024,
            binary: true,
            timeout_ms: STRUCTURE_DUMP_TIMEOUT_MS,
          },
        );
        if (
          combined.exitCode === 0 &&
          combined.linkError === null &&
          !combined.truncated &&
          combined.totalStdoutBytes <= MAX_RAW_TREE_BYTES &&
          combined.stdoutText.trimStart().startsWith('<')
        ) {
          // 快速路径命令末尾已执行 rm -f，exitCode=0 说明清理成功；避免
          // finally 再付一次 adb shell rm 往返（旧序列/失败路径仍需清理）。
          needsCleanup = false;
          return combined.stdoutText;
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (error instanceof AdbRunFailure && error.reason === 'timeout') {
          // 动画页面的 uiautomator dump 会在 waitForIdle 卡满超时；不再重复
          // 执行第二条 legacy dump（否则单次采集被放大到两倍超时），直接交给
          // dumpsys 视图层级回退。
          state.structureDumpFailure = 'timeout';
          fastTimedOut = true;
        }
        // Probe failed on this device/toolchain: retain the detailed legacy path.
      }
      if (fastTimedOut) return null;
      let dump: AdbRunResult;
      try {
        dump = await this.runAdbText(state, ['shell', 'uiautomator', 'dump', state.remoteDumpPath], ctx, {
          max_stdout: 64 * 1024,
          timeout_ms: STRUCTURE_DUMP_TIMEOUT_MS,
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (error instanceof AdbRunFailure && error.reason === 'timeout') {
          state.structureDumpFailure = 'timeout';
        } else {
          state.structureDumpFailure = 'other';
        }
        return null;
      }
      // 某些系统在 dump 失败时仍以 0 退出，只输出 ERROR/Exception 文本。
      if (/could not get idle state/i.test(dump.stdoutText)) {
        state.structureDumpFailure = 'idle';
        return null;
      }
      if (dump.exitCode !== 0 || dump.linkError !== null) return null;
      if (/ERROR:|Exception|null root node|not connected|UiAutomation/i.test(dump.stdoutText)) {
        state.structureDumpFailure = 'other';
        return null;
      }
      const cat = await this.runAdbText(state, ['exec-out', 'cat', state.remoteDumpPath], ctx, {
        max_stdout: MAX_RAW_TREE_BYTES + 1,
        binary: true,
      });
      if (cat.exitCode !== 0 || cat.linkError !== null) return null;
      if (
        cat.truncated ||
        cat.totalStdoutBytes > MAX_RAW_TREE_BYTES ||
        cat.stdout.byteLength > MAX_RAW_TREE_BYTES
      )
        return null;
      if (cat.stdout.byteLength === 0) return null;
      return cat.stdoutText;
    } catch (error) {
      if (isAbortError(error)) throw error;
      return null;
    } finally {
      // 取消/失败也清理设备临时文件，使用独立 scratch ctx 避免外层 signal 已中止导致跳过。
      if (needsCleanup) {
        try {
          const scratch = this.scratchContext(CLEANUP_TIMEOUT_MS);
          await this.runAdbText(state, ['shell', 'rm', '-f', state.remoteDumpPath], scratch, {
            timeout_ms: CLEANUP_TIMEOUT_MS,
          });
        } catch {
          // best effort
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Act
  // -------------------------------------------------------------------------

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    try {
      return await this.actInner(cmd, ctx);
    } catch (error) {
      if (error instanceof AutomationError) {
        // 只有派发前辅助函数会抛 AutomationError；此时可安全判定未派发。
        return { outcome: 'not_applied', error: error.safe };
      }
      this.logger.log('debug', 'adb.act_failed', {
        adapter_id: ADB_ADAPTER_ID,
        action: cmd.action,
        reason: error instanceof AdbRunFailure ? error.reason : 'internal',
      });
      return this.uncertain(cmd.action, 'adapter_internal_error');
    }
  }

  private async actInner(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    if (this.disposed)
      return this.notAppliedError('ADAPTER_UNAVAILABLE', 'ADB 适配器已释放', { reason: 'disposed' });
    const state = this.sessions.get(cmd.session_id);
    if (!state || state.closed) {
      return this.notAppliedError('ADAPTER_UNAVAILABLE', 'Android 会话不存在或已关闭', {
        reason: 'session_not_found',
      });
    }
    if (state.targetId !== cmd.target_id) {
      return this.notAppliedError('STALE_REF', '动作目标与当前会话不一致', { reason: 'target_mismatch' });
    }
    if (ctx.signal.aborted) {
      return this.notAppliedError('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    state.lastEpoch = cmd.epoch ?? state.lastEpoch;
    const action = cmd.action;
    if (action === 'navigate' || action === 'switch_context') {
      return this.notAppliedError('CAPABILITY_UNSUPPORTED', 'ADB 通道不支持该动作', {
        reason: 'action_not_supported',
        action,
      });
    }

    // 无副作用参数预检（在触碰设备前完成）。
    let clickCount = 1;
    if (action === 'click') {
      const button = cmd.params.button ?? 'left';
      if (button !== 'left') {
        return this.notAppliedError('CAPABILITY_UNSUPPORTED', 'ADB 仅支持左键点击', {
          reason: 'button_not_supported',
        });
      }
      const count = cmd.params.count ?? 1;
      if (count !== 1 && count !== 2) {
        return this.notAppliedError('INVALID_ARGUMENT', 'click.count 仅允许 1 或 2', {
          reason: 'invalid_count',
        });
      }
      clickCount = count;
    }

    if (action === 'input' || action === 'set_text') {
      const text = cmd.params.text;
      if (typeof text !== 'string') {
        return this.notAppliedError('INVALID_ARGUMENT', '文本参数必须是字符串', { reason: 'invalid_text' });
      }
      if (action === 'input' && text.length === 0) {
        return this.notAppliedError('INVALID_ARGUMENT', 'input.text 不能为空', { reason: 'empty_text' });
      }
      if (text.length > 4096) {
        return this.notAppliedError('INVALID_ARGUMENT', '文本长度超过上限', { reason: 'text_too_long' });
      }
      const mode = this.config.targets.android.non_ascii_input;
      if (action === 'set_text') {
        if (cmd.target.kind !== 'element') {
          return this.notAppliedError('INVALID_ARGUMENT', 'set_text 需要元素目标', {
            reason: 'set_text_requires_element',
          });
        }
        if (mode === 'none') {
          return this.notAppliedError('INPUT_UNSUPPORTED', '纯 ADB 输入通道不支持替换语义', {
            reason: 'set_text_requires_enhancement',
            text_length: [...text].length,
          });
        }
      } else {
        if (cmd.target.kind === 'point') {
          return this.notAppliedError('INVALID_ARGUMENT', 'input 不接受点目标', {
            reason: 'point_input_unsupported',
          });
        }
        if (mode === 'none' && !SAFE_ASCII_INPUT.test(text)) {
          // 绝不降级为丢字符：原样拒绝并提示非 ASCII 输入需配置增强通道。
          return this.notAppliedError('INPUT_UNSUPPORTED', '纯 ADB 输入仅支持 ASCII 安全字符集', {
            reason: 'non_ascii_input_disabled',
            text_length: [...text].length,
          });
        }
      }
    }

    // 交互类动作还需要前台新鲜度校验；该只读查询与几何刷新互不依赖，
    // 提前并行启动可在慢 ADB 设备上把两次 ~120ms 往返压到一次。
    // 租约绑定手动控制（Explorer 的 Home/返回/按键/滑动/坐标点击）以最近一次
    // 实时查到的前台与显示几何为准，不要求与旧预览帧完全一致；否则按 Home
    // 离开已授权应用后，旧的 foregroundPackage 会让后续返回键永远被拒绝。
    const interactive =
      action === 'click' ||
      action === 'swipe' ||
      action === 'input' ||
      action === 'set_text' ||
      action === 'key' ||
      action === 'home' ||
      action === 'back';
    // 租约内直控仍不引用旧帧/旧几何，但点击、滑动、按键、输入必须在实时
    // 前台包上重新执行 allowed_packages 校验，否则切到未授权应用后仍能操作。
    // Home/返回只做系统导航，保留为从其他应用回到已授权应用的逃逸通道。
    const needsForegroundFreshness =
      interactive && (!cmd.frame_independent || (action !== 'home' && action !== 'back'));
    const foregroundPrefetch: ForegroundPrefetch | undefined = needsForegroundFreshness
      ? this.queryForeground(state, ctx).then(
          (info) => ({ ok: true as const, info }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : undefined;

    // 所有动作入口都校验 expected_geometry_digest：先实时读取显示几何，再比较摘要。
    let geometry: DisplayGeometry;
    try {
      geometry = await this.refreshGeometry(state, ctx);
    } catch (error) {
      return this.preflightFailure(error, 'geometry_unavailable');
    }
    const expectedModel = this.buildCoordinateModel(cmd.epoch, ['main'], geometry);
    // 帧绑定动作仍必须与发布帧几何完全一致；手动控制不引用旧帧，但上面已经
    // 读到实时几何，后续点击/滑动边界仍按实时宽高校验，绝不使用过期坐标范围。
    if (!cmd.frame_independent && expectedModel.geometry_digest !== cmd.expected_geometry_digest) {
      return this.notAppliedError('STALE_REF', '屏幕几何已变化，旧坐标不可继续使用', {
        reason: 'geometry_changed',
      });
    }

    switch (action) {
      case 'click':
        return this.actClick(state, cmd, ctx, geometry, clickCount, foregroundPrefetch);
      case 'swipe':
        return this.actSwipe(state, cmd, ctx, geometry, foregroundPrefetch);
      case 'input':
        return this.actText(state, cmd, ctx, geometry, 'input', foregroundPrefetch);
      case 'set_text':
        return this.actText(state, cmd, ctx, geometry, 'set_text', foregroundPrefetch);
      case 'key':
      case 'home':
      case 'back':
        return this.actKey(state, cmd, ctx, geometry, foregroundPrefetch);
      case 'launch':
        return this.actLaunch(state, cmd, ctx);
      case 'install':
        return this.actInstall(state, cmd, ctx);
      case 'uninstall':
        return this.actUninstall(state, cmd, ctx);
      default:
        return this.notAppliedError('CAPABILITY_UNSUPPORTED', 'ADB 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }
  }

  private async actClick(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: DisplayGeometry,
    count: number,
    foregroundPrefetch?: ForegroundPrefetch,
  ): Promise<AdapterActOutcome> {
    const target = cmd.target;
    if (target.kind === 'point') {
      const locator = target.locator;
      if (
        !locator ||
        locator.type !== 'point' ||
        !Number.isFinite(locator.x) ||
        !Number.isFinite(locator.y)
      ) {
        return this.notAppliedError('COORDINATE_UNAVAILABLE', '缺少有效的点坐标', {
          reason: 'point_missing',
        });
      }
      if (cmd.frame_independent) {
        const allowed = await this.checkLiveForegroundAllowed(state, ctx, foregroundPrefetch);
        if (!allowed.ok) return allowed.outcome;
      } else {
        const fresh = await this.checkForegroundFreshness(state, ctx, foregroundPrefetch);
        if (!fresh.ok) return fresh.outcome;
      }
      const x = Math.floor(locator.x);
      const y = Math.floor(locator.y);
      if (x < 0 || y < 0 || x >= geometry.width || y >= geometry.height) {
        return this.notAppliedError('COORDINATE_UNAVAILABLE', '点击坐标超出当前捕获空间', {
          reason: 'point_out_of_bounds',
        });
      }
      return this.tapTimes(state, ctx, x, y, count);
    }
    if (target.kind !== 'element') {
      return this.notAppliedError('INVALID_ARGUMENT', 'click 需要元素或点目标', {
        reason: 'click_target_invalid',
      });
    }
    if (cmd.frame_independent) {
      const allowed = await this.checkLiveForegroundAllowed(state, ctx, foregroundPrefetch);
      if (!allowed.ok) return allowed.outcome;
    } else {
      const fresh = await this.checkForegroundFreshness(state, ctx, foregroundPrefetch);
      if (!fresh.ok) return fresh.outcome;
    }
    const live = await this.liveResolve(state, ctx, target, 'click');
    if (!live.ok) return live.outcome;
    const bounds = live.node.bounds;
    // 人工化点击：在元素范围内随机落点（保留边距），避免每次都点正中心。
    const point = this.humanizeEnabled()
      ? humanizeClickPoint(bounds, {
          seed: humanizeSeed(cmd.cmd_id, 'click', target.node_id ?? ''),
          screen: { width: geometry.width, height: geometry.height },
        })
      : { x: Math.floor(bounds.x + bounds.w / 2), y: Math.floor(bounds.y + bounds.h / 2) };
    const x = point.x;
    const y = point.y;
    if (x < 0 || y < 0 || x >= geometry.width || y >= geometry.height) {
      return this.notAppliedError('COORDINATE_UNAVAILABLE', '目标中心超出当前捕获空间', {
        reason: 'target_out_of_screen',
      });
    }
    return this.tapTimes(state, ctx, x, y, count);
  }

  private async tapTimes(
    state: SessionState,
    ctx: OperationContext,
    x: number,
    y: number,
    count: number,
  ): Promise<AdapterActOutcome> {
    for (let i = 0; i < count; i += 1) {
      let result: AdbRunResult;
      try {
        result = await this.runAdbText(state, ['shell', 'input', 'tap', String(x), String(y)], ctx, {
          max_stdout: 16 * 1024,
        });
      } catch (error) {
        return this.dispatchFailure('click', error);
      }
      if (result.linkError !== null) return this.uncertain('click', 'device_disconnected');
      if (result.exitCode !== 0) return this.uncertain('click', 'adb_command_failed');
    }
    return { outcome: 'applied', detail: { count } };
  }

  private async actSwipe(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: DisplayGeometry,
    foregroundPrefetch?: ForegroundPrefetch,
  ): Promise<AdapterActOutcome> {
    const from = cmd.params.from as { x?: unknown; y?: unknown } | undefined;
    const to = cmd.params.to as { x?: unknown; y?: unknown } | undefined;
    const duration = cmd.params.duration_ms ?? 300;
    if (
      !from ||
      !to ||
      typeof from.x !== 'number' ||
      typeof from.y !== 'number' ||
      typeof to.x !== 'number' ||
      typeof to.y !== 'number' ||
      ![from.x, from.y, to.x, to.y].every((value) => Number.isFinite(value))
    ) {
      return this.notAppliedError('INVALID_ARGUMENT', 'swipe 需要有效的 from/to 坐标', {
        reason: 'invalid_swipe_points',
      });
    }
    if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 50 || duration > 5000) {
      return this.notAppliedError('INVALID_ARGUMENT', 'swipe.duration_ms 必须为 50..5000', {
        reason: 'invalid_duration',
      });
    }
    for (const point of [from, to]) {
      const px = point.x as number;
      const py = point.y as number;
      if (px < 0 || py < 0 || px >= geometry.width || py >= geometry.height) {
        return this.notAppliedError('COORDINATE_UNAVAILABLE', 'swipe 坐标超出当前捕获空间', {
          reason: 'coordinate_out_of_bounds',
        });
      }
    }
    if (cmd.frame_independent) {
      const allowed = await this.checkLiveForegroundAllowed(state, ctx, foregroundPrefetch);
      if (!allowed.ok) return allowed.outcome;
    } else {
      const fresh = await this.checkForegroundFreshness(state, ctx, foregroundPrefetch);
      if (!fresh.ok) return fresh.outcome;
    }
    const screen = { width: geometry.width, height: geometry.height };
    if (this.humanizeEnabled()) {
      // 常驻 uiautomator2 服务的 swipePoints 支持多段折线手势：把人工化弧线采样为
      // 一列坐标交给设备端按段注入触摸事件，实现非直线滑动。不可用/被拒绝时
      // 落到下方原 `input swipe` 直线路径，保证动作仍可执行。
      const resident = await this.residentChannelForRead(state, ctx);
      if (resident !== null) {
        try {
          const fromPoint = { x: from.x as number, y: from.y as number };
          const toPoint = { x: to.x as number, y: to.y as number };
          // 按目标时长与距离选择分段数/每段步数：既增加实际派发点，又让设备端
          // 手势总耗时贴近 duration_ms（旧公式按 5ms/步会把手势拉长数倍）。
          const denseSegments = humanizeSwipeSegmentCount(fromPoint, toPoint, { screen });
          const plan = planU2Swipe(duration, denseSegments);
          const path = humanizeSwipePath(fromPoint, toPoint, {
            seed: humanizeSeed(cmd.cmd_id, 'swipe', cmd.target?.node_id ?? ''),
            screen,
            segments: plan.segments,
          });
          const rounded: Array<{ x: number; y: number }> = [];
          for (const point of path) {
            const x = Math.min(geometry.width - 1, Math.max(0, Math.round(point.x)));
            const y = Math.min(geometry.height - 1, Math.max(0, Math.round(point.y)));
            const previous = rounded[rounded.length - 1];
            if (previous === undefined || previous.x !== x || previous.y !== y) rounded.push({ x, y });
          }
          if (rounded.length >= 2) {
            const flat: number[] = [];
            for (const point of rounded) flat.push(point.x, point.y);
            // 去重后点数变化时重新选择步数，避免仍用旧分段方案导致时长偏差。
            const steps =
              rounded.length === plan.segments + 1
                ? plan.segmentSteps
                : u2SwipeSegmentSteps(duration, rounded.length);
            const result = await this.residentRpc(resident, 'swipePoints', [flat, steps], ctx);
            if (result === true) {
              return {
                outcome: 'applied',
                detail: { humanized: true, points: rounded.length, duration_ms: duration },
                // 回传实际注入的捕获空间轨迹点，供证据叠加层按真实路径绘制。
                swipe_path_capture: rounded,
              };
            }
          }
        } catch (error) {
          // 取消/超时沿用原错误语义。
          if (
            isAbortError(error) ||
            ctx.signal.aborted ||
            (error instanceof AutomationError && error.safe.code === 'CANCELLED')
          ) {
            return error instanceof AutomationError
              ? { outcome: 'not_applied', error: error.safe }
              : this.preflightFailure(error, 'swipe_cancelled');
          }
          const reason =
            error instanceof AutomationError && typeof error.safe.details?.reason === 'string'
              ? error.safe.details.reason
              : '';
          // 旧版常驻服务不认识 swipePoints（resident_rpc_error）属于明确拒绝且未注入手势，
          // 回退下方原直线 swipe；网络/超时/响应异常可能发生在手势已派发之后，保守记为不确定。
          if (reason !== 'resident_rpc_error') {
            return this.uncertain('swipe', 'resident_swipe_uncertain');
          }
        }
      }
      // 纯 ADB 的 input 命令仅支持直线 swipe，无多点能力时保持原方案。
    }
    const args = [
      'shell',
      'input',
      'swipe',
      String(Math.floor(from.x as number)),
      String(Math.floor(from.y as number)),
      String(Math.floor(to.x as number)),
      String(Math.floor(to.y as number)),
      String(duration),
    ];
    try {
      const result = await this.runAdbText(state, args, ctx, { max_stdout: 16 * 1024 });
      if (result.linkError !== null) return this.uncertain('swipe', 'device_disconnected');
      if (result.exitCode !== 0) return this.uncertain('swipe', 'adb_command_failed');
      return { outcome: 'applied', detail: {} };
    } catch (error) {
      return this.dispatchFailure('swipe', error);
    }
  }

  private async actKey(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: DisplayGeometry,
    foregroundPrefetch?: ForegroundPrefetch,
  ): Promise<AdapterActOutcome> {
    let keyName: string;
    let keyCode: number;
    if (cmd.action === 'key') {
      const key = cmd.params.key;
      if (typeof key !== 'string' || KEY_EVENT_CODES[key] === undefined) {
        return this.notAppliedError('INVALID_ARGUMENT', 'key 参数非法', { reason: 'invalid_key' });
      }
      keyName = key;
      keyCode = KEY_EVENT_CODES[key]!;
    } else if (cmd.action === 'home') {
      keyName = 'home';
      keyCode = HOME_KEYCODE;
    } else {
      keyName = 'back';
      keyCode = BACK_KEYCODE;
    }
    void geometry;
    if (cmd.frame_independent) {
      // Home/返回是全局系统导航，不因当前前台应用不在白名单而堵死返回路径；
      // 其余按键仍由实时前台包校验，防止向未授权应用输入。
      if (cmd.action !== 'home' && cmd.action !== 'back') {
        const allowed = await this.checkLiveForegroundAllowed(state, ctx, foregroundPrefetch);
        if (!allowed.ok) return allowed.outcome;
      }
    } else {
      const fresh = await this.checkForegroundFreshness(state, ctx, foregroundPrefetch);
      if (!fresh.ok) return fresh.outcome;
    }
    try {
      const result = await this.runAdbText(state, ['shell', 'input', 'keyevent', String(keyCode)], ctx, {
        max_stdout: 16 * 1024,
      });
      if (result.linkError !== null) return this.uncertain(cmd.action, 'device_disconnected');
      if (result.exitCode !== 0) return this.uncertain(cmd.action, 'adb_command_failed');
      return { outcome: 'applied', detail: cmd.action === 'key' ? { key: keyName } : {} };
    } catch (error) {
      return this.dispatchFailure(cmd.action, error);
    }
  }

  private async actText(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: DisplayGeometry,
    action: 'input' | 'set_text',
    foregroundPrefetch?: ForegroundPrefetch,
  ): Promise<AdapterActOutcome> {
    const text = cmd.params.text as string;
    const target = cmd.target;
    const mode = this.config.targets.android.non_ascii_input;
    if (!cmd.frame_independent) {
      const fresh = await this.checkForegroundFreshness(state, ctx, foregroundPrefetch);
      if (!fresh.ok) return fresh.outcome;
    }

    // 元素目标先做实时复核；未通过前不 tap、不输入任何内容。
    let liveNode: RawNode | null = null;
    let liveCenter: { x: number; y: number } | null = null;
    if (target.kind === 'element') {
      const live = await this.liveResolve(state, ctx, target, 'input');
      if (!live.ok) return live.outcome;
      liveNode = live.node;
      // 输入聚焦点击同样在输入框范围内随机落点，避免固定点中心。
      liveCenter = this.humanizeEnabled()
        ? humanizeClickPoint(live.node.bounds, {
            seed: humanizeSeed(cmd.cmd_id, 'input-focus', target.node_id ?? ''),
            screen: { width: geometry.width, height: geometry.height },
          })
        : {
            x: Math.floor(live.node.bounds.x + live.node.bounds.w / 2),
            y: Math.floor(live.node.bounds.y + live.node.bounds.h / 2),
          };
      if (
        liveCenter.x < 0 ||
        liveCenter.y < 0 ||
        liveCenter.x >= geometry.width ||
        liveCenter.y >= geometry.height
      ) {
        return this.notAppliedError('COORDINATE_UNAVAILABLE', '输入目标中心超出当前捕获空间', {
          reason: 'target_out_of_screen',
        });
      }
    }
    void liveNode;

    // 纯 ADB / ADBKeyboard 下的 ASCII 子集 input 共用同一条安全编码通道。
    const plainAsciiAllowed = action === 'input' && SAFE_ASCII_INPUT.test(text);
    if (mode === 'none' || (mode === 'adb_keyboard' && plainAsciiAllowed)) {
      return this.dispatchPlainText(state, ctx, action, text, liveCenter);
    }
    if (mode === 'adb_keyboard') {
      return this.dispatchAdbKeyboardText(state, ctx, action, text, liveCenter);
    }
    if (mode === 'appium_uiautomator2') {
      return this.dispatchAppiumText(state, ctx, action, text, target);
    }
    return this.notAppliedError('INPUT_UNSUPPORTED', '未知的输入通道配置', {
      reason: 'input_channel_unavailable',
    });
  }

  /** 通过 argv 传递 input text（空格 → %s），绝不拼接本地 shell 字符串。 */
  private async dispatchPlainText(
    state: SessionState,
    ctx: OperationContext,
    action: 'input' | 'set_text',
    text: string,
    liveCenter: { x: number; y: number } | null,
  ): Promise<AdapterActOutcome> {
    if (!SAFE_ASCII_INPUT.test(text)) {
      return this.notAppliedError('INPUT_UNSUPPORTED', '纯 ADB 输入仅支持 ASCII 安全字符集', {
        reason: 'non_ascii_input_disabled',
        text_length: [...text].length,
      });
    }
    if (liveCenter !== null) {
      // 元素目标先以 live bounds 中心 tap 聚焦；若失败，文本尚未发送但可能已聚焦，保守记为 unknown。
      try {
        const tap = await this.runAdbText(
          state,
          ['shell', 'input', 'tap', String(liveCenter.x), String(liveCenter.y)],
          ctx,
          { max_stdout: 16 * 1024 },
        );
        if (tap.linkError !== null) return this.uncertain(action, 'device_disconnected');
        if (tap.exitCode !== 0) return this.uncertain(action, 'adb_command_failed');
      } catch (error) {
        return this.dispatchFailure(action, error);
      }
    }
    const encoded = text.replace(/ /g, '%s');
    try {
      const result = await this.runAdbText(state, ['shell', 'input', 'text', encoded], ctx, {
        max_stdout: 16 * 1024,
      });
      if (result.linkError !== null) return this.uncertain(action, 'device_disconnected');
      if (result.exitCode !== 0) return this.uncertain(action, 'adb_command_failed');
      return { outcome: 'applied', detail: { text_length: [...text].length } };
    } catch (error) {
      return this.dispatchFailure(action, error);
    }
  }

  private async imeList(state: SessionState, ctx: OperationContext): Promise<string[] | null> {
    try {
      const result = await this.runAdbText(state, ['shell', 'ime', 'list', '-s'], ctx, {
        max_stdout: 64 * 1024,
      });
      if (result.exitCode !== 0 || result.linkError !== null) return null;
      return result.stdoutText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return null;
    }
  }

  /**
   * ADBKeyboard 通道：先确认 IME 已安装/启用并可切换、原 IME 可恢复，再聚焦/清空/广播；
   * 任何超时/取消都按 unknown 返回，finally 恢复原 IME（不记录文本）。
   */
  private async dispatchAdbKeyboardText(
    state: SessionState,
    ctx: OperationContext,
    action: 'input' | 'set_text',
    text: string,
    liveCenter: { x: number; y: number } | null,
  ): Promise<AdapterActOutcome> {
    let imes: string[] | null;
    try {
      imes = await this.imeList(state, ctx);
    } catch (error) {
      return this.preflightFailure(error, 'adb_keyboard_unavailable');
    }
    if (imes === null) {
      return this.notAppliedError('INPUT_UNSUPPORTED', 'ADBKeyboard 输入通道不可用', {
        reason: 'adb_keyboard_unavailable',
      });
    }
    const targetIme =
      imes.find((line) => line === ADB_KEYBOARD_IME) ??
      imes.find((line) => line.startsWith(`${ADB_KEYBOARD_PACKAGE}/`));
    if (targetIme === undefined) {
      return this.notAppliedError('INPUT_UNSUPPORTED', '设备未启用 ADBKeyboard 输入法', {
        reason: 'adb_keyboard_unavailable',
      });
    }

    let originalIme: string | null = null;
    try {
      const current = await this.runAdbText(
        state,
        ['shell', 'settings', 'get', 'secure', 'default_input_method'],
        ctx,
        {
          max_stdout: 8 * 1024,
        },
      );
      if (current.exitCode !== 0 || current.linkError !== null) {
        return this.notAppliedError('INPUT_UNSUPPORTED', '无法读取当前输入法，避免无法恢复', {
          reason: 'adb_keyboard_unavailable',
        });
      }
      const rawCurrent = current.stdoutText.trim();
      if (/^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(rawCurrent)) originalIme = rawCurrent;
    } catch (error) {
      return this.preflightFailure(error, 'adb_keyboard_unavailable');
    }

    const needSwitch = originalIme !== targetIme;
    try {
      if (needSwitch) {
        try {
          const switched = await this.runAdbText(state, ['shell', 'ime', 'set', targetIme], ctx, {
            max_stdout: 16 * 1024,
          });
          if (
            switched.exitCode !== 0 ||
            switched.linkError !== null ||
            /error|exception|unknown/i.test(switched.stdoutText)
          ) {
            return this.notAppliedError('INPUT_UNSUPPORTED', 'ADBKeyboard 输入法切换失败', {
              reason: 'adb_keyboard_unavailable',
            });
          }
        } catch (error) {
          // ime set 超时可能已实际切换：finally 会以原 IME 尝试恢复，再按派发前失败返回。
          return this.preflightFailure(error, 'adb_keyboard_unavailable');
        }
      }
      if (liveCenter !== null) {
        try {
          const tap = await this.runAdbText(
            state,
            ['shell', 'input', 'tap', String(liveCenter.x), String(liveCenter.y)],
            ctx,
            { max_stdout: 16 * 1024 },
          );
          if (tap.linkError !== null) return this.uncertain(action, 'device_disconnected');
          if (tap.exitCode !== 0) return this.uncertain(action, 'adb_command_failed');
        } catch (error) {
          return this.dispatchFailure(action, error);
        }
      }
      if (action === 'set_text') {
        const cleared = await this.adbKeyboardBroadcast(state, ctx, [
          'am',
          'broadcast',
          '-a',
          'ADB_CLEAR_TEXT',
        ]);
        if (cleared !== 'ok') {
          if (cleared === 'failed') {
            return this.notAppliedError('INPUT_UNSUPPORTED', 'ADBKeyboard 清空指令未被设备确认', {
              reason: 'adb_keyboard_unavailable',
            });
          }
          return this.uncertain(action, 'adb_keyboard_command_unconfirmed');
        }
      }
      if (text.length > 0) {
        const payload = Buffer.from(text, 'utf8').toString('base64');
        const sent = await this.adbKeyboardBroadcast(state, ctx, [
          'am',
          'broadcast',
          '-a',
          'ADB_INPUT_B64',
          '--es',
          'msg',
          payload,
        ]);
        if (sent !== 'ok') {
          if (action === 'set_text') {
            // set_text 在输入前已成功执行清空：即使随后 B64 广播明确失败，元素内容也已改变，不能谎称 not_applied。
            return this.uncertain(
              action,
              sent === 'failed'
                ? 'adb_keyboard_input_failed_after_clear'
                : 'adb_keyboard_command_unconfirmed',
            );
          }
          if (sent === 'failed') {
            return this.notAppliedError('INPUT_UNSUPPORTED', 'ADBKeyboard 输入广播未被设备确认', {
              reason: 'adb_keyboard_unavailable',
            });
          }
          return this.uncertain(action, 'adb_keyboard_command_unconfirmed');
        }
      }
      return { outcome: 'applied', detail: { text_length: [...text].length } };
    } finally {
      if (needSwitch && originalIme !== null) {
        try {
          const scratch = this.scratchContext(CLEANUP_TIMEOUT_MS);
          await this.runAdbText(state, ['shell', 'ime', 'set', originalIme], scratch, {
            timeout_ms: CLEANUP_TIMEOUT_MS,
            max_stdout: 16 * 1024,
          });
        } catch {
          // 恢复失败不撤销已送达的文本；best effort，且不把 IME 标识写入日志。
        }
      }
    }
  }

  private async adbKeyboardBroadcast(
    state: SessionState,
    ctx: OperationContext,
    shellArgs: string[],
  ): Promise<'ok' | 'failed' | 'uncertain'> {
    try {
      const result = await this.runAdbText(state, ['shell', ...shellArgs], ctx, { max_stdout: 32 * 1024 });
      if (result.linkError !== null) return 'uncertain';
      const text = result.stdoutText;
      if (result.exitCode !== 0) {
        return /error|exception|failure/i.test(text) ? 'failed' : 'uncertain';
      }
      if (/error|exception|failure|could not|unable to|not found|does not exist/i.test(text)) return 'failed';
      return 'ok';
    } catch (error) {
      if (error instanceof AdbRunFailure && error.reason === 'spawn_failed') return 'failed';
      return 'uncertain';
    }
  }

  // -------------------------------------------------------------------------
  // Appium UiAutomator2 text channel (owned HTTP sessions; never kills external Appium)
  // -------------------------------------------------------------------------

  private appiumBaseUrl(): string {
    return this.config.targets.android.appium_url.replace(/\/+$/, '');
  }

  private async appiumCall(
    state: SessionState,
    ctx: OperationContext,
    method: string,
    pathSuffix: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<
    | { ok: true; status: number; json: unknown }
    | { ok: false; reason: 'cancelled' | 'timeout' | 'transport' | 'http'; status?: number; json?: unknown }
  > {
    const base = state.appium?.baseUrl ?? this.appiumBaseUrl();
    const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
    if (remaining <= 0) return { ok: false, reason: 'timeout' };
    const timeout = Math.max(
      1,
      Math.min(timeoutMs, this.config.targets.android.default_timeout_ms, remaining),
    );
    const encoder = new TextEncoder();
    try {
      const response = await this.process.httpFetch({
        url: `${base}${pathSuffix}`,
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        ...(body !== undefined ? { body: encoder.encode(JSON.stringify(body)) } : {}),
        signal: ctx.signal,
        timeout_ms: timeout,
      });
      let json: unknown = null;
      if (response.body && response.body.byteLength > 0) {
        if (response.body.byteLength > 2 * 1024 * 1024)
          return { ok: false, reason: 'http', status: response.status };
        try {
          json = JSON.parse(
            Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength).toString(
              'utf8',
            ),
          );
        } catch {
          json = null;
        }
      }
      if (response.status < 200 || response.status >= 300) {
        return { ok: false, reason: 'http', status: response.status, json };
      }
      return { ok: true, status: response.status, json };
    } catch (error) {
      if (ctx.signal.aborted) return { ok: false, reason: 'cancelled' };
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
        return { ok: false, reason: 'timeout' };
      return { ok: false, reason: 'transport' };
    }
  }

  private appiumErrorCode(json: unknown): string | null {
    if (typeof json !== 'object' || json === null) return null;
    const value = (json as { value?: unknown }).value;
    if (typeof value === 'object' && value !== null) {
      const err = (value as { error?: unknown }).error;
      if (typeof err === 'string') return err;
    }
    return null;
  }

  private appiumElementId(json: unknown): string | null {
    if (typeof json !== 'object' || json === null) return null;
    const value = (json as { value?: unknown }).value;
    if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>;
      const w3c = record['element-6066-11e4-a52e-4f735466cecf'];
      if (typeof w3c === 'string' && w3c.length > 0) return w3c;
      const legacy = record.ELEMENT;
      if (typeof legacy === 'string' && legacy.length > 0) return legacy;
    }
    return null;
  }

  private async deleteAppiumSession(state: SessionState, timeoutMs = CLEANUP_TIMEOUT_MS): Promise<void> {
    const appium = state.appium;
    if (!appium) return;
    state.appium = null;
    try {
      const scratch = this.scratchContext(timeoutMs);
      await this.process.httpFetch({
        url: `${appium.baseUrl}/session/${encodeURIComponent(appium.sessionId)}`,
        method: 'DELETE',
        headers: { accept: 'application/json' },
        signal: scratch.signal,
        timeout_ms: timeoutMs,
      });
    } catch {
      // 外部 Appium 可能已退出；释放自己的会话记录即可，绝不因此失败或杀外部进程。
    }
  }

  private async ensureAppiumSession(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<{ ok: true; sessionId: string } | { ok: false }> {
    if (state.appium !== null) return { ok: true, sessionId: state.appium.sessionId };
    const baseUrl = this.appiumBaseUrl();
    const capabilities = {
      capabilities: {
        alwaysMatch: {
          platformName: 'Android',
          'appium:automationName': 'UiAutomator2',
          'appium:udid': state.serial,
          'appium:noReset': true,
          'appium:newCommandTimeout': 120,
        },
      },
    };
    const created = await this.appiumCall(state, ctx, 'POST', '/session', capabilities, APPIUM_TIMEOUT_MS);
    if (!created.ok) return { ok: false };
    const value =
      typeof created.json === 'object' && created.json !== null
        ? (created.json as { value?: unknown }).value
        : undefined;
    const nestedSid =
      typeof value === 'object' && value !== null ? (value as { sessionId?: unknown }).sessionId : undefined;
    const topSid =
      typeof created.json === 'object' && created.json !== null
        ? (created.json as { sessionId?: unknown }).sessionId
        : undefined;
    const sessionId =
      typeof nestedSid === 'string' && nestedSid.length > 0
        ? nestedSid
        : typeof topSid === 'string' && topSid.length > 0
          ? topSid
          : null;
    if (sessionId === null) return { ok: false };
    state.appium = { baseUrl, sessionId };
    return { ok: true, sessionId };
  }

  private appiumSelectorFor(locator: Locator | undefined): { using: string; value: string } | null {
    if (!locator) return null;
    switch (locator.type) {
      case 'id':
        return {
          using: '-android uiautomator',
          value: `new UiSelector().resourceId(${JSON.stringify(locator.value)})`,
        };
      case 'accessibility_id':
        return { using: 'accessibility id', value: locator.value };
      case 'xpath':
        return { using: 'xpath', value: locator.value };
      case 'text': {
        const method = locator.exact === false ? 'textContains' : 'text';
        return {
          using: '-android uiautomator',
          value: `new UiSelector().${method}(${JSON.stringify(locator.value)})`,
        };
      }
      default:
        // role/test_id/css/ref 没有可靠且唯一的 Appium 等价映射，宁可拒绝也不误输入。
        return null;
    }
  }

  private async appiumLocateElement(
    state: SessionState,
    ctx: OperationContext,
    locator: Locator | undefined,
  ): Promise<{ ok: true; sessionId: string; elementId: string } | { ok: false }> {
    if (locator === undefined) return { ok: false };
    const selector = this.appiumSelectorFor(locator);
    if (selector === null) return { ok: false };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await this.ensureAppiumSession(state, ctx);
      if (!session.ok) return { ok: false };
      const found = await this.appiumCall(
        state,
        ctx,
        'POST',
        `/session/${encodeURIComponent(session.sessionId)}/element`,
        { using: selector.using, value: selector.value },
        APPIUM_TIMEOUT_MS,
      );
      if (found.ok) {
        const elementId = this.appiumElementId(found.json);
        if (elementId === null) return { ok: false };
        return { ok: true, sessionId: session.sessionId, elementId };
      }
      // 仅在 Appium 明确报告会话失效时重建一次；其余失败保留已登记的会话，closeSession/dispose 仍可清理。
      const invalidSession =
        found.reason === 'http' && this.appiumErrorCode(found.json) === 'invalid session id';
      if (!invalidSession) return { ok: false };
      state.appium = null;
    }
    return { ok: false };
  }

  private async appiumActiveElement(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<{ ok: true; sessionId: string; elementId: string } | { ok: false }> {
    const session = await this.ensureAppiumSession(state, ctx);
    if (!session.ok) return { ok: false };
    const active = await this.appiumCall(
      state,
      ctx,
      'GET',
      `/session/${encodeURIComponent(session.sessionId)}/element/active`,
      undefined,
      APPIUM_TIMEOUT_MS,
    );
    if (!active.ok) return { ok: false };
    const elementId = this.appiumElementId(active.json);
    if (elementId === null) return { ok: false };
    return { ok: true, sessionId: session.sessionId, elementId };
  }

  private async dispatchAppiumText(
    state: SessionState,
    ctx: OperationContext,
    action: 'input' | 'set_text',
    text: string,
    target: ActionCommandDispatch['target'],
  ): Promise<AdapterActOutcome> {
    // 元素目标必须能在 Appium 侧映射为唯一选择器；live 复核已在入口完成。
    let located: { ok: true; sessionId: string; elementId: string } | { ok: false };
    if (target.kind === 'element') {
      if (this.appiumSelectorFor(target.locator) === null) {
        return this.notAppliedError('CAPABILITY_UNSUPPORTED', 'Appium 输入通道不支持该定位器类型', {
          reason: 'locator_not_supported',
          locator_type: target.locator?.type ?? 'none',
        });
      }
      located = await this.appiumLocateElement(state, ctx, target.locator);
    } else if (action === 'input') {
      located = await this.appiumActiveElement(state, ctx);
    } else {
      return this.notAppliedError('INVALID_ARGUMENT', 'set_text 需要元素目标', {
        reason: 'set_text_requires_element',
      });
    }
    if (!located.ok) {
      return this.notAppliedError('INPUT_UNSUPPORTED', 'Appium UiAutomator2 输入通道不可用', {
        reason: 'appium_input_unavailable',
      });
    }
    const basePath = `/session/${encodeURIComponent(located.sessionId)}/element/${encodeURIComponent(located.elementId)}`;

    if (action === 'set_text') {
      // 先 clear：该命令被 Appium 明确拒绝时文本尚未改动，可判 not_applied；超时/网络失败可能已生效 → unknown。
      const cleared = await this.appiumCall(state, ctx, 'POST', `${basePath}/clear`, {}, APPIUM_TIMEOUT_MS);
      if (!cleared.ok) {
        if (cleared.reason === 'http') return this.appiumUnavailableOutcome(cleared.status);
        return this.uncertain('set_text', 'appium_command_unconfirmed');
      }
      if (text.length === 0) return { outcome: 'applied', detail: { text_length: 0 } };
      const typed = await this.appiumCall(
        state,
        ctx,
        'POST',
        `${basePath}/value`,
        { text, value: Array.from(text) },
        APPIUM_TIMEOUT_MS,
      );
      if (!typed.ok) {
        // clear 已生效后 set value 失败：文本可能已被清空/部分写入，必须按 unknown 而非 not_applied 返回。
        return this.uncertain('set_text', 'appium_command_unconfirmed');
      }
      return { outcome: 'applied', detail: { text_length: [...text].length } };
    }

    const typed = await this.appiumCall(
      state,
      ctx,
      'POST',
      `${basePath}/value`,
      { text, value: Array.from(text) },
      APPIUM_TIMEOUT_MS,
    );
    if (!typed.ok) {
      if (typed.reason === 'http') return this.appiumUnavailableOutcome(typed.status);
      return this.uncertain('input', 'appium_command_unconfirmed');
    }
    return { outcome: 'applied', detail: { text_length: [...text].length } };
  }

  private appiumUnavailableOutcome(status: number | undefined): AdapterActOutcome {
    return this.notAppliedError('INPUT_UNSUPPORTED', 'Appium UiAutomator2 输入通道不可用', {
      reason: 'appium_input_unavailable',
      ...(status !== undefined ? { http_status: status } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // launch / install / uninstall
  // -------------------------------------------------------------------------

  private async actLaunch(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const pkg = cmd.params.package;
    if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg)) {
      return this.notAppliedError('INVALID_ARGUMENT', 'launch.package 非法', { reason: 'invalid_package' });
    }
    let activity: string | null = null;
    if (cmd.params.activity !== undefined) {
      if (typeof cmd.params.activity !== 'string' || cmd.params.activity.length > 300) {
        return this.notAppliedError('INVALID_ARGUMENT', 'launch.activity 非法', {
          reason: 'invalid_activity',
        });
      }
      const component = cmd.params.activity;
      if (!component.startsWith(`${pkg}/`) || component.length <= pkg.length + 1) {
        return this.notAppliedError('INVALID_ARGUMENT', 'launch.activity 必须属于同一包', {
          reason: 'invalid_activity',
        });
      }
      const suffix = component.slice(pkg.length + 1);
      const className = suffix.startsWith('.') ? `${pkg}${suffix}` : suffix;
      if (className !== pkg && !className.startsWith(`${pkg}.`)) {
        return this.notAppliedError('INVALID_ARGUMENT', 'launch.activity 必须属于同一包', {
          reason: 'invalid_activity',
        });
      }
      activity = component;
    }
    const args =
      activity !== null
        ? ['shell', 'am', 'start', '-n', activity]
        : ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'];
    let result: AdbRunResult;
    try {
      result = await this.runAdbText(state, args, ctx, { max_stdout: 128 * 1024 });
    } catch (error) {
      return this.dispatchFailure('launch', error);
    }
    if (result.linkError !== null) return this.uncertain('launch', 'device_disconnected');
    const output = result.stdoutText;
    const failedText =
      /\bError\b|\bException\b|No activities found|monkey aborted|Permission Denial|SecurityException|does not exist|unable to resolve/i.test(
        output,
      );
    if (failedText) {
      if (/Permission Denial|SecurityException/i.test(output)) {
        return this.notAppliedError('PERMISSION_DENIED', '系统拒绝启动该组件', { reason: 'launch_denied' });
      }
      return this.notAppliedError('ADAPTER_UNAVAILABLE', '应用启动命令未成功', {
        reason: 'launch_failed',
        package: pkg,
      });
    }
    if (result.exitCode !== 0) return this.uncertain('launch', 'adb_command_failed');
    // 启动成功：序列化状态记录目标包，后续 capture 会重新读取真实前台包。
    state.foregroundPackage = pkg;
    const detail: SafeActionDetail = { package: pkg };
    if (activity !== null) detail.activity = activity;
    return { outcome: 'applied', detail };
  }

  private async actInstall(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const pkg = cmd.params.package;
    if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg)) {
      return this.notAppliedError('INVALID_ARGUMENT', 'install.package 非法', { reason: 'invalid_package' });
    }
    const apkPath = cmd.params.apk_path;
    if (
      typeof apkPath !== 'string' ||
      apkPath.length === 0 ||
      apkPath.length > 4096 ||
      apkPath.includes('\0') ||
      !path.isAbsolute(apkPath) ||
      !apkPath.toLowerCase().endsWith('.apk')
    ) {
      return this.notAppliedError('INVALID_ARGUMENT', 'install.apk_path 必须是绝对 .apk 文件路径', {
        reason: 'apk_path_invalid',
      });
    }
    if (ctx.signal.aborted) {
      return this.notAppliedError('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    let manifestPackage: string;
    try {
      manifestPackage = await readApkPackageName(apkPath);
    } catch (error) {
      if (error instanceof ApkMetadataError) {
        return this.notAppliedError('INPUT_UNSUPPORTED', '无法解析 APK manifest 包名', {
          reason: 'apk_metadata_unavailable',
        });
      }
      return this.notAppliedError('INPUT_UNSUPPORTED', '无法读取 APK 文件', {
        reason: 'apk_metadata_unavailable',
      });
    }
    if (!VALID_PACKAGE.test(manifestPackage)) {
      return this.notAppliedError('INPUT_UNSUPPORTED', 'APK manifest 包名非法', {
        reason: 'apk_metadata_unavailable',
      });
    }
    if (manifestPackage !== pkg) {
      // 包名不一致属于安装前校验失败，绝不能把未核验的 APK 交给设备安装。
      return this.notAppliedError('PERMISSION_DENIED', 'APK manifest 包名与 package 不一致', {
        reason: 'apk_package_mismatch',
      });
    }
    if (ctx.signal.aborted) {
      return this.notAppliedError('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    let result: AdbRunResult;
    try {
      result = await this.runAdbText(state, ['install', '-r', apkPath], ctx, {
        max_stdout: MAX_TEXT_OUTPUT_BYTES,
      });
    } catch (error) {
      return this.dispatchFailure('install', error);
    }
    if (result.linkError !== null) return this.uncertain('install', 'device_disconnected');
    if (/(^|\r?\n)\s*Success\s*(\r?\n|$)/.test(result.stdoutText)) {
      return { outcome: 'applied', detail: { package: pkg, completed: true } };
    }
    const token = /\b(INSTALL_[A-Z0-9_]+)\b/.exec(result.stdoutText)?.[1];
    const explicitFailure =
      /Failure|INSTALL_FAILED_|INSTALL_PARSE_FAILED_|INSTALL_CANCELED_BY_USER|failed to install/i.test(
        result.stdoutText,
      );
    if (explicitFailure) {
      const details: Record<string, SafeDetail> = { reason: 'install_failed' };
      if (token !== undefined) details.failure = token;
      return this.notAppliedError('ADAPTER_UNAVAILABLE', 'APK 安装被设备拒绝', details);
    }
    if (result.exitCode !== 0) return this.uncertain('install', 'adb_command_failed');
    return this.uncertain('install', 'install_unconfirmed');
  }

  private async actUninstall(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    const pkg = cmd.params.package;
    if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg)) {
      return this.notAppliedError('INVALID_ARGUMENT', 'uninstall.package 非法', {
        reason: 'invalid_package',
      });
    }
    const keep = cmd.params.keep_data ?? false;
    if (typeof keep !== 'boolean') {
      return this.notAppliedError('INVALID_ARGUMENT', 'uninstall.keep_data 必须是布尔值', {
        reason: 'invalid_keep_data',
      });
    }
    const args = ['uninstall', ...(keep ? ['-k'] : []), pkg];
    let result: AdbRunResult;
    try {
      result = await this.runAdbText(state, args, ctx, { max_stdout: MAX_TEXT_OUTPUT_BYTES });
    } catch (error) {
      return this.dispatchFailure('uninstall', error);
    }
    if (result.linkError !== null) return this.uncertain('uninstall', 'device_disconnected');
    if (/(^|\r?\n)\s*Success\s*(\r?\n|$)/.test(result.stdoutText)) {
      return { outcome: 'applied', detail: { package: pkg, completed: true } };
    }
    const token = /\b((?:DELETE|UNINSTALL)_[A-Z0-9_]+)\b/.exec(result.stdoutText)?.[1];
    const explicitFailure = /Failure|DELETE_FAILED_|failed to uninstall|not installed/i.test(
      result.stdoutText,
    );
    if (explicitFailure) {
      const details: Record<string, SafeDetail> = { reason: 'uninstall_failed' };
      if (token !== undefined) details.failure = token;
      return this.notAppliedError('ADAPTER_UNAVAILABLE', '应用卸载被设备拒绝', details);
    }
    if (result.exitCode !== 0) return this.uncertain('uninstall', 'adb_command_failed');
    return this.uncertain('uninstall', 'uninstall_unconfirmed');
  }

  // -------------------------------------------------------------------------
  // Live element re-resolution
  // -------------------------------------------------------------------------

  private async liveResolve(
    state: SessionState,
    ctx: OperationContext,
    target: ActionCommandDispatch['target'],
    requirement: 'click' | 'input',
  ): Promise<{ ok: true; node: RawNode } | { ok: false; outcome: AdapterActOutcome }> {
    const locator = target.locator;
    if (!locator) {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '元素目标缺少 locator', { reason: 'locator_missing' }),
      };
    }
    if (locator.type === 'ref') {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', 'ref 不能直接用于 ADB 实时复核', {
          reason: 'ref_not_live_resolvable',
        }),
      };
    }
    if (locator.type === 'point') {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '元素目标不能是点定位器', { reason: 'locator_invalid' }),
      };
    }
    if (locator.type === 'css') {
      return {
        ok: false,
        outcome: this.notAppliedError('CAPABILITY_UNSUPPORTED', 'ADB 不支持 CSS 定位器', {
          reason: 'locator_not_supported',
        }),
      };
    }
    const framePath = target.frame_path;
    if (framePath !== undefined && (framePath.length !== 1 || framePath[0] !== 'main')) {
      return {
        ok: false,
        outcome: this.notAppliedError('ELEMENT_NOT_FOUND', 'ADB 仅有主 frame', { reason: 'frame_not_found' }),
      };
    }
    const captured = target.bounds_capture;
    if (
      !captured ||
      !Number.isFinite(captured.x) ||
      !Number.isFinite(captured.y) ||
      !Number.isFinite(captured.w) ||
      !Number.isFinite(captured.h) ||
      captured.w <= 0 ||
      captured.h <= 0
    ) {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '元素目标缺少有效 bounds_capture', {
          reason: 'bounds_missing',
        }),
      };
    }
    let xml: string | null;
    try {
      xml = await this.fetchUiXml(state, ctx);
    } catch (error) {
      if (isAbortError(error))
        return { ok: false, outcome: this.preflightFailure(error, 'live_redump_failed') };
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '实时界面结构读取失败', { reason: 'live_redump_failed' }),
      };
    }
    if (xml === null) {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '实时界面结构读取失败', { reason: 'live_redump_failed' }),
      };
    }
    let nodes: RawNode[];
    try {
      nodes = parseUiAutomatorXml(xml, { max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES }).nodes;
    } catch {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '实时界面结构无法解析', { reason: 'live_redump_failed' }),
      };
    }
    if (ctx.signal.aborted) {
      return {
        ok: false,
        outcome: this.notAppliedError('CANCELLED', '动作在派发前已取消', {
          reason: 'cancelled_before_dispatch',
        }),
      };
    }
    const matches = matchLocatorNodes(nodes, locator);
    if (matches.length === 0) {
      return {
        ok: false,
        outcome: this.notAppliedError('ELEMENT_NOT_FOUND', '当前界面未找到匹配元素', { reason: 'not_found' }),
      };
    }
    const visible = matches.filter((node) => node.visible);
    if (visible.length === 0) {
      return {
        ok: false,
        outcome: this.notAppliedError('ELEMENT_NOT_FOUND', '匹配元素当前不可见', { reason: 'not_visible' }),
      };
    }
    const interactive = visible.filter((node) => (requirement === 'click' ? node.clickable : node.inputable));
    if (interactive.length === 0) {
      return {
        ok: false,
        outcome: this.notAppliedError('ELEMENT_NOT_FOUND', '匹配元素当前不可交互', {
          reason: 'not_interactive',
        }),
      };
    }
    if (interactive.length > 1) {
      return {
        ok: false,
        outcome: this.notAppliedError('ELEMENT_NOT_FOUND', '定位器在当前界面匹配到多个可交互元素', {
          reason: 'ambiguous_match',
          match_count: interactive.length,
        }),
      };
    }
    const node = interactive[0]!;
    // §9.2：中心偏差 ≤ max(1px, 0.1 × min(w,h))，超过即视为界面已变，禁止点击旧件位置。
    const tolerance = Math.max(1, 0.1 * Math.min(captured.w, captured.h));
    const capturedCx = captured.x + captured.w / 2;
    const capturedCy = captured.y + captured.h / 2;
    const liveCx = node.bounds.x + node.bounds.w / 2;
    const liveCy = node.bounds.y + node.bounds.h / 2;
    if (Math.abs(liveCx - capturedCx) > tolerance || Math.abs(liveCy - capturedCy) > tolerance) {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '匹配元素位置已变化，超出容差', {
          reason: 'bounds_changed',
        }),
      };
    }
    return { ok: true, node };
  }

  // -------------------------------------------------------------------------
  // Metrics / health / dispose
  // -------------------------------------------------------------------------

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    const state = this.sessions.get(req.session_id);
    if (!state || state.closed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 会话不存在或已关闭', {
        retryable: false,
        details: { reason: 'session_not_found' },
      });
    }
    type MetricItem = AdapterMetricsBatch['items'][number];
    const items: MetricItem[] = [];
    const unavailable: string[] = [];
    const unavailableItem = (name: string, unit: MetricItem['unit'], source: MetricItem['source']): void => {
      items.push({ name, value: null, unit, source });
      unavailable.push(name);
    };

    // adb.cmd_latency_ms：一次轻量 get-state 往返，同时探测设备是否仍为 device。
    let latency: number | null = null;
    let deviceResponsive = false;
    if (!ctx.signal.aborted) {
      const started = this.clock.mono_now_ms();
      try {
        const probe = await this.runAdbText(state, ['get-state'], ctx, {
          timeout_ms: METRICS_TIMEOUT_MS,
          max_stdout: 1024,
        });
        if (probe.exitCode === 0 && probe.linkError === null && probe.stdoutText.trim() === 'device') {
          latency = Math.max(0, this.clock.mono_now_ms() - started);
          deviceResponsive = true;
        }
      } catch {
        latency = null;
      }
    }
    if (latency !== null)
      items.push({ name: 'adb.cmd_latency_ms', value: latency, unit: 'ms', source: 'adapter' });
    else unavailableItem('adb.cmd_latency_ms', 'ms', 'adapter');

    // 电源与（缓存缺失时的）前台解析互不依赖，先并行启动；失败只影响
    // 各自指标，不改变既有 items/unavailable 顺序。
    const batteryPromise: Promise<number | null> = !ctx.signal.aborted
      ? this.runAdbText(state, ['shell', 'dumpsys', 'battery'], ctx, {
          timeout_ms: METRICS_TIMEOUT_MS,
          max_stdout: 64 * 1024,
        }).then(
          (battery) =>
            battery.exitCode === 0 && battery.linkError === null
              ? parseBatteryLevel(battery.stdoutText)
              : null,
          () => null,
        )
      : Promise.resolve(null);
    let foregroundPackage = state.foregroundPackage;
    const canSample = deviceResponsive && !ctx.signal.aborted;
    const readMemoryAndCpu = (pkg: string): Promise<{ mem: number | null; cpu: number | null }> =>
      Promise.all([
        this.runAdbText(state, ['shell', 'dumpsys', 'meminfo', pkg], ctx, {
          timeout_ms: METRICS_TIMEOUT_MS,
          max_stdout: MAX_METRICS_OUTPUT_BYTES,
        }).then(
          (result) =>
            result.exitCode === 0 && result.linkError === null ? parseMeminfoBytes(result.stdoutText) : null,
          () => null,
        ),
        this.runAdbText(state, ['shell', 'dumpsys', 'cpuinfo'], ctx, {
          timeout_ms: METRICS_TIMEOUT_MS,
          max_stdout: MAX_METRICS_OUTPUT_BYTES,
        }).then(
          (result) =>
            result.exitCode === 0 && result.linkError === null
              ? parseCpuPercent(result.stdoutText, pkg)
              : null,
          () => null,
        ),
      ]).then(([mem, cpu]) => ({ mem, cpu }));
    // 重指标缓存：同一前台包 5s 内复用上次 meminfo/cpuinfo 结果，避免每秒
    // 与 UI 层级 dump 争抢设备 CPU（动画/视频页上取树耗时对系统负载敏感）。
    const resolveMemoryAndCpu = (pkg: string): Promise<{ mem: number | null; cpu: number | null }> => {
      const nowMono = this.clock.mono_now_ms();
      const cached = state.metricsHeavyCache;
      if (cached !== null && cached.package === pkg && nowMono - cached.atMono < METRICS_HEAVY_INTERVAL_MS) {
        return Promise.resolve({ mem: cached.mem, cpu: cached.cpu });
      }
      return readMemoryAndCpu(pkg).then(({ mem, cpu }) => {
        state.metricsHeavyCache = {
          package: pkg,
          atMono: this.clock.mono_now_ms(),
          mem,
          cpu,
        };
        return { mem, cpu };
      });
    };
    // 前台包已缓存（观察期间通常如此）时，battery 可与 meminfo/cpuinfo 全部
    // 并行；只在前台缺失时才先等前台，再并行 mem/cpu。实测 meminfo 是
    // 串行瓶颈（~360ms），重叠后 metrics 一轮不再多等 battery(~110ms)。
    let memCpuPromise: Promise<{ mem: number | null; cpu: number | null }> | null =
      foregroundPackage !== null && canSample ? resolveMemoryAndCpu(foregroundPackage) : null;
    let batteryLevel: number | null;
    if (foregroundPackage === null && canSample) {
      const [battery, foregroundResult] = await Promise.all([
        batteryPromise,
        this.queryForeground(state, ctx).catch(() => null),
      ]);
      batteryLevel = battery;
      if (batteryLevel !== null)
        items.push({ name: 'battery_pct', value: batteryLevel, unit: 'pct', source: 'os' });
      else unavailableItem('battery_pct', 'pct', 'os');
      if (foregroundResult !== null) {
        foregroundPackage = foregroundResult.package;
        state.foregroundPackage = foregroundResult.package;
        memCpuPromise = resolveMemoryAndCpu(foregroundPackage);
      }
    } else {
      batteryLevel = await batteryPromise;
      if (batteryLevel !== null)
        items.push({ name: 'battery_pct', value: batteryLevel, unit: 'pct', source: 'os' });
      else unavailableItem('battery_pct', 'pct', 'os');
    }

    let memBytes: number | null = null;
    let cpuPct: number | null = null;
    if (memCpuPromise !== null) {
      const { mem, cpu } = await memCpuPromise;
      memBytes = mem;
      cpuPct = cpu;
    }
    if (memBytes !== null)
      items.push({ name: 'app.mem_bytes', value: memBytes, unit: 'bytes', source: 'adapter' });
    else unavailableItem('app.mem_bytes', 'bytes', 'adapter');
    if (cpuPct !== null) items.push({ name: 'app.cpu_pct', value: cpuPct, unit: 'pct', source: 'adapter' });
    else unavailableItem('app.cpu_pct', 'pct', 'adapter');

    return { captured_at_ms: this.clock.wall_now_ms(), items, unavailable };
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.clock.wall_now_ms();
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session !== session || this.disposed) {
      return {
        available: false,
        connected: false,
        consecutive_errors: state?.consecutiveErrors ?? 0,
        owned_processes: [],
        detail: this.disposed ? 'disposed' : 'session_closed',
        sampled_at_ms: sampledAt,
      };
    }
    let available: boolean;
    let connected = false;
    let detail: string | undefined;
    try {
      const result = await this.runAdbText(state, ['get-state'], ctx, {
        timeout_ms: HEALTH_TIMEOUT_MS,
        max_stdout: 1024,
      });
      // adb 进程有响应即说明通道可用；只有 get-state 输出 device 才算已连接设备。
      available = true;
      if (result.exitCode === 0 && result.linkError === null && result.stdoutText.trim() === 'device') {
        connected = true;
      } else if (result.linkError === 'unauthorized') detail = 'device_unauthorized';
      else if (result.linkError === 'offline') detail = 'device_offline';
      else if (result.linkError === 'not_found') detail = 'device_not_found';
      else detail = 'device_unavailable';
    } catch (error) {
      available = false;
      connected = false;
      detail =
        error instanceof AdbRunFailure
          ? error.reason === 'timeout'
            ? 'adb_timeout'
            : error.reason
          : 'adb_unavailable';
    }
    const owned = [...state.processes]
      .filter((tracked) => tracked.state === 'running')
      .map((tracked) => ({ pid: tracked.pid, name: tracked.name, state: tracked.state }));
    const health: AdapterHealth = {
      available,
      connected,
      consecutive_errors: state.consecutiveErrors,
      owned_processes: owned,
      sampled_at_ms: sampledAt,
    };
    if (detail !== undefined) health.detail = detail;
    return health;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const states = [...this.sessions.values()];
    this.sessions.clear();
    for (const state of states) {
      state.closed = true;
      this.closedSessionIds.add(state.sessionId);
    }
    // 常驻读通道跨会话共享：dispose 时统一终止本适配器启动的设备端服务并移除
    // 端口转发，外部已有的 uiautomator2 服务不在此处终止。
    const residentCleanup = Promise.allSettled(
      [...this.residents.values()].map((entry) => this.closeResidentEntry(entry)),
    );
    this.residents.clear();
    const kills: Array<Promise<void>> = [];
    for (const tracked of [...this.globalProcesses]) {
      tracked.state = 'exited';
      kills.push(
        tracked.kill().catch(() => {
          // dispose 幂等且不得挂起；已退出/不可杀进程直接忽略。
        }),
      );
    }
    // 关闭本适配器创建的 Appium 会话并清理设备临时 XML（均 best effort），
    // 绝不终止外部 Appium 或 adb server；各 state/各清理项并行收敛。
    // dispose 绕过 closeState，因此这里必须补上 closeState 原本负责的临时文件清理。
    // 先启动 cleanup 再等待 kill：两者互不依赖，挂起子进程最多等待 1s 的
    // 期间仍可并行完成 DELETE/rm，缩短卸载延迟。
    const cleanupPromise = Promise.allSettled(
      states.map(async (state) => {
        await Promise.all([
          this.deleteAppiumSession(state, CLEANUP_TIMEOUT_MS),
          (async () => {
            try {
              const scratch = this.scratchContext(CLEANUP_TIMEOUT_MS);
              await this.runAdbText(state, ['shell', 'rm', '-f', state.remoteDumpPath], scratch, {
                timeout_ms: CLEANUP_TIMEOUT_MS,
              });
            } catch {
              // 临时文件清理失败不阻断 dispose；后续命名空间不会复用同一路径。
            }
          })(),
        ]);
      }),
    );
    if (kills.length > 0) {
      await Promise.race([Promise.allSettled(kills).then(() => undefined), realDelay(1_000)]);
    }
    await cleanupPromise;
    await residentCleanup;
    this.globalProcesses.clear();
  }

  // -------------------------------------------------------------------------
  // Low-level ADB helpers
  // -------------------------------------------------------------------------

  private requireSession(session: AdapterSession): SessionState {
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session !== session || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 会话不存在或已关闭', {
        retryable: false,
        details: { reason: state?.closed ? 'session_closed' : 'session_not_found' },
      });
    }
    return state;
  }

  private requireSessionById(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Android 会话不存在或已关闭', {
        retryable: false,
        details: { reason: state?.closed ? 'session_closed' : 'session_not_found' },
      });
    }
    return state;
  }

  private async runAdbText(
    target: CommandTarget,
    args: string[],
    ctx: OperationContext,
    opts: AdbRunOptions = {},
  ): Promise<AdbRunResult> {
    return this.runAdb(target, ['-s', target.serial, ...args], ctx, opts);
  }

  /**
   * 通过 ProcessPort.spawnOwned 运行一个 owned adb 瞬态进程。
   * 二进制 stdout 从 handle.stdout 流读取（不能用 collect 的 UTF-8 解码）；输出有界，超时/取消会 killTree。
   */
  private async runAdb(
    target: CommandTarget | null,
    args: string[],
    ctx: OperationContext,
    opts: AdbRunOptions = {},
  ): Promise<AdbRunResult> {
    if (ctx.signal.aborted) throw new AdbRunFailure('cancelled');
    const nowMono = this.clock.mono_now_ms();
    const remaining = ctx.deadline.mono_deadline_ms - nowMono;
    if (!Number.isFinite(remaining) || remaining <= 0) throw new AdbRunFailure('timeout');
    const configTimeout = this.config.targets.android.default_timeout_ms;
    const effectiveTimeout = Math.max(
      1,
      Math.min(opts.timeout_ms ?? configTimeout, configTimeout, remaining),
    );
    const maxStdout = Math.max(1, opts.max_stdout ?? MAX_TEXT_OUTPUT_BYTES);
    const maxStderr = MAX_STDERR_CLASSIFY_BYTES;
    const state = target !== null && 'processes' in target ? (target as SessionState) : null;

    let handle: ProcessHandle | null = null;
    let tracked: TrackedProcess | null = null;
    let abortReason: 'cancelled' | 'timeout' | null = null;
    let rejectAbort: ((error: unknown) => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    // 避免 abort 在 work 已失败后触发导致未处理的 rejection：始终附加空处理器，race 仍会抢先返回错误。
    abortPromise.catch(() => undefined);

    const killHandle = (): void => {
      const current = handle;
      if (current === null) return;
      try {
        void current.killTree('SIGKILL').catch(() => undefined);
      } catch {
        // 已退出或不可终止：忽略。
      }
    };
    const triggerAbort = (reason: 'cancelled' | 'timeout'): void => {
      if (abortReason !== null) return;
      abortReason = reason;
      killHandle();
      rejectAbort?.(new AdbRunFailure(reason));
    };
    const onSignalAbort = (): void => triggerAbort('cancelled');
    ctx.signal.addEventListener('abort', onSignalAbort, { once: true });
    const timer = setTimeout(() => triggerAbort('timeout'), effectiveTimeout);
    timer.unref?.();

    const readStream = async (
      stream: AsyncIterable<Uint8Array>,
      limit: number,
    ): Promise<{ bytes: Uint8Array; total: number; truncated: boolean }> => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      let kept = 0;
      let truncated = false;
      for await (const chunk of stream) {
        const part =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as unknown as ArrayBufferLike);
        total += part.length;
        if (kept < limit) {
          const take = Math.min(part.length, limit - kept);
          // Store a view into the stream chunk instead of copying it; when the
          // stream yields a single complete chunk the result stays zero-copy.
          chunks.push(take === part.length ? part : part.subarray(0, take));
          kept += take;
        }
        if (total > limit) {
          truncated = true;
          // 超出上限立即终止 owned 子进程，不再读取剩余输出。
          killHandle();
          break;
        }
      }
      const rawBytes =
        chunks.length === 0
          ? new Uint8Array(0)
          : chunks.length === 1
            ? chunks[0]!
            : Buffer.concat(chunks, kept);
      const bytes = asUint8ArrayView(rawBytes);
      return { bytes, total, truncated };
    };

    const work = (async (): Promise<AdbRunResult> => {
      let spawned: ProcessHandle;
      try {
        spawned = await this.process.spawnOwned({
          command: this.config.targets.android.adb_path,
          args: [...args],
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
      } catch {
        throw new AdbRunFailure('spawn_failed');
      }
      handle = spawned;
      tracked = {
        pid: spawned.pid,
        name: 'adb',
        state: 'running',
        handle: spawned,
        kill: async () => {
          try {
            await spawned.killTree('SIGKILL');
          } catch {
            // 进程可能已退出。
          }
        },
      };
      this.globalProcesses.add(tracked);
      state?.processes.add(tracked);
      if (abortReason !== null) {
        // 取消/超时可能发生在 spawnOwned 尚未 resolve 时：此后才登记的子进程必须就地清理，避免泄漏到挂起进程集合。
        killHandle();
        tracked.state = 'exited';
        this.globalProcesses.delete(tracked);
        state?.processes.delete(tracked);
        throw new AdbRunFailure(abortReason);
      }

      let stdoutBytes: Uint8Array;
      let stdoutTotal: number;
      let stdoutTruncated: boolean;
      let stdoutText: string;
      let stderrText: string;

      if (spawned.stdout !== undefined) {
        // 并发读取 stdout/stderr，防止任一管道写满阻塞子进程（stderr 仅用于分类，永不外泄）。
        const [out, err] = await Promise.all([
          readStream(spawned.stdout!, maxStdout),
          spawned.stderr !== undefined
            ? readStream(spawned.stderr, maxStderr)
            : Promise.resolve({ bytes: new Uint8Array(0), total: 0, truncated: false }),
        ]);
        stdoutBytes = out.bytes;
        stdoutTotal = out.total;
        stdoutTruncated = out.truncated;
        // 截图是二进制产物：只为 linkError 分类解码前 4096 字节文本，避免
        // 每帧把整张 PNG/JPEG 额外解码成巨型 UTF-8 字符串。
        stdoutText =
          opts.stdout_text_limit !== undefined
            ? decodeUtf8(out.bytes.subarray(0, Math.min(out.bytes.length, opts.stdout_text_limit)))
            : decodeUtf8(out.bytes);
        stderrText = decodeUtf8(err.bytes);
      } else if (spawned.collect !== undefined) {
        // 仅当 ProcessHandle 未暴露 stdout 流时才退回 collect（UTF-8 文本命令可用；二进制由调用方拒绝）。
        if (opts.binary === true) throw new AdbRunFailure('stream_unavailable');
        try {
          const collected = await spawned.collect(maxStdout);
          stdoutBytes = new TextEncoder().encode(collected.stdout);
          stdoutTotal = collected.stdout_bytes;
          stdoutTruncated = collected.truncated || collected.stdout_bytes > maxStdout;
          stdoutText = collected.stdout;
          stderrText = collected.stderr.slice(0, maxStderr);
        } catch {
          throw new AdbRunFailure('stream_unavailable');
        }
      } else if (spawned.stdout === undefined && opts.binary !== true) {
        throw new AdbRunFailure('stream_unavailable');
      } else {
        throw new AdbRunFailure('stream_unavailable');
      }

      if (abortReason !== null) throw new AdbRunFailure(abortReason);

      let exitInfo: { exited: boolean; code: number | null; signal: string | null };
      try {
        exitInfo = await spawned.waitExit(Math.max(1, Math.ceil(effectiveTimeout)));
      } catch {
        throw new AdbRunFailure('stream_unavailable');
      }
      if (abortReason !== null) throw new AdbRunFailure(abortReason);
      if (!exitInfo.exited) {
        triggerAbort('timeout');
        throw new AdbRunFailure('timeout');
      }
      const linkError = classifyLinkError(`${stderrText}\n${stdoutText.slice(0, 4096)}`);
      return {
        stdout: stdoutBytes,
        stdoutText,
        truncated: stdoutTruncated,
        totalStdoutBytes: stdoutTotal,
        exitCode: exitInfo.code,
        exited: true,
        linkError,
      };
    })();

    try {
      const result = await Promise.race([work, abortPromise]);
      if (state) state.consecutiveErrors = 0;
      return result;
    } catch (error) {
      const failure = error instanceof AdbRunFailure ? error : new AdbRunFailure('stream_unavailable');
      if (abortReason !== null && failure.reason !== abortReason) throw new AdbRunFailure(abortReason);
      if (state) state.consecutiveErrors += 1;
      throw failure;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onSignalAbort);
      if (tracked !== null) {
        const entry: TrackedProcess = tracked;
        entry.state = 'exited';
        this.globalProcesses.delete(entry);
        state?.processes.delete(entry);
      }
      if (abortReason !== null) killHandle();
      // work 可能仍在 settle；它已通过 race 挂有处理器，这里不再吞掉其后续错误。
    }
  }

  private async queryDisplay(target: CommandTarget, ctx: OperationContext): Promise<DisplayGeometry> {
    // wm size 与 dumpsys input 是互不依赖的只读查询：并行启动可让每帧
    // 几何刷新少等一次 adb 往返；取消/超时仍共享 ctx.signal 收敛两路。
    const [size, input] = await Promise.all([
      this.runAdbText(target, ['shell', 'wm', 'size'], ctx, { max_stdout: 8 * 1024 }),
      this.runAdbText(target, ['shell', 'dumpsys', 'input'], ctx, { max_stdout: 512 * 1024 }),
    ]);
    if (size.exitCode !== 0 || size.linkError !== null) {
      // 设备被拔出/离线时 `wm size` 会带 linkError 返回；直接抛出带具体设备
      // 原因的会话级错误，使采集失败能被识别为不可恢复并关闭会话，而不是
      // 降级成 protocol 错误无限重试。
      const linkError = this.linkErrorAutomation(size.linkError);
      if (linkError !== null) throw linkError;
      throw new AdbRunFailure('protocol');
    }
    const base = parseWmSize(size.stdoutText);
    if (base === null) throw new AdbRunFailure('protocol');
    if (input.exitCode !== 0 || input.linkError !== null) {
      const linkError = this.linkErrorAutomation(input.linkError);
      if (linkError !== null) throw linkError;
      throw new AdbRunFailure('protocol');
    }
    let rotation = parseDisplayRotation(input.stdoutText);
    if (rotation === null) {
      // 部分 Android 版本的 dumpsys input 不再打印 SurfaceOrientation：降级读取 window displays 的旋转。
      try {
        const windowDump = await this.runAdbText(target, ['shell', 'dumpsys', 'window', 'displays'], ctx, {
          max_stdout: 512 * 1024,
        });
        if (windowDump.exitCode === 0 && windowDump.linkError === null)
          rotation = parseDisplayRotation(windowDump.stdoutText);
      } catch (error) {
        if (isAbortError(error)) throw error;
        rotation = null;
      }
    }
    if (rotation === null) rotation = 0;
    const swapped = rotation === 90 || rotation === 270;
    return {
      baseWidth: base.width,
      baseHeight: base.height,
      width: swapped ? base.height : base.width,
      height: swapped ? base.width : base.height,
      rotation,
    };
  }

  private async refreshGeometry(state: SessionState, ctx: OperationContext): Promise<DisplayGeometry> {
    const geometry = await this.queryDisplay(state, ctx);
    state.geometry = geometry;
    return geometry;
  }

  private async queryForeground(
    target: CommandTarget,
    ctx: OperationContext,
  ): Promise<ForegroundInfo | null> {
    try {
      const primary = await this.runAdbText(target, ['shell', 'dumpsys', 'activity', 'activities'], ctx, {
        max_stdout: MAX_FOREGROUND_OUTPUT_BYTES,
      });
      if (primary.exitCode === 0 && primary.linkError === null) {
        const parsed = parseResumedActivity(primary.stdoutText);
        if (parsed !== null) return parsed;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // 主通道失败时尝试 dumpsys window 降级。
    }
    try {
      const fallback = await this.runAdbText(target, ['shell', 'dumpsys', 'window'], ctx, {
        max_stdout: MAX_FOREGROUND_OUTPUT_BYTES,
      });
      if (fallback.exitCode === 0 && fallback.linkError === null) {
        return parseFocusedWindow(fallback.stdoutText);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      return null;
    }
    return null;
  }

  /** 动作/采集前置校验：前台包若与最后一次确认值不同，说明冻结帧已过期（不派发）。 */
  private async checkForegroundFreshness(
    state: SessionState,
    ctx: OperationContext,
    prefetched?: ForegroundPrefetch,
  ): Promise<{ ok: true } | { ok: false; outcome: AdapterActOutcome }> {
    let info: ForegroundInfo | null;
    if (prefetched !== undefined) {
      const result = await prefetched;
      if (!result.ok) {
        return { ok: false, outcome: this.preflightFailure(result.error, 'foreground_unavailable') };
      }
      info = result.info;
    } else {
      try {
        info = await this.queryForeground(state, ctx);
      } catch (error) {
        return { ok: false, outcome: this.preflightFailure(error, 'foreground_unavailable') };
      }
    }
    if (info === null) return { ok: true };
    if (state.foregroundPackage !== null && state.foregroundPackage !== info.package) {
      return {
        ok: false,
        outcome: this.notAppliedError('STALE_REF', '前台应用已变化，旧帧不再有效', {
          reason: 'foreground_changed',
        }),
      };
    }
    if (state.foregroundPackage === null) state.foregroundPackage = info.package;
    return { ok: true };
  }

  /**
   * 租约绑定无帧直控的实时前台校验：不要求与旧帧一致，但必须拿到当前
   * 前台包并命中 allowed_packages。无法确认前台时失败关闭，绝不拿 attach
   * 时的旧包名替代；Home/返回在调用侧跳过此校验以保留系统导航。
   */
  private async checkLiveForegroundAllowed(
    state: SessionState,
    ctx: OperationContext,
    prefetched?: ForegroundPrefetch,
  ): Promise<{ ok: true } | { ok: false; outcome: AdapterActOutcome }> {
    let info: ForegroundInfo | null;
    if (prefetched !== undefined) {
      const result = await prefetched;
      if (!result.ok) {
        return { ok: false, outcome: this.preflightFailure(result.error, 'foreground_unavailable') };
      }
      info = result.info;
    } else {
      try {
        info = await this.queryForeground(state, ctx);
      } catch (error) {
        return { ok: false, outcome: this.preflightFailure(error, 'foreground_unavailable') };
      }
    }
    if (info === null) {
      return {
        ok: false,
        outcome: this.notAppliedError(
          'ADAPTER_UNAVAILABLE',
          '无法确认当前前台应用，已拒绝无帧直控',
          { reason: 'foreground_unavailable' },
          true,
        ),
      };
    }
    if (!runtimeSafetyFor(this.config).isPackageAllowed('android', info.package)) {
      return {
        ok: false,
        outcome: this.notAppliedError(
          'PERMISSION_DENIED',
          `当前前台包 ${info.package} 不在 allowed_packages 白名单内`,
          { reason: 'package_not_allowed', package: info.package },
          false,
        ),
      };
    }
    state.foregroundPackage = info.package;
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Outcome helpers
  // -------------------------------------------------------------------------

  private notAppliedError(
    code: ErrorCode,
    message: string,
    details?: Record<string, SafeDetail>,
    retryable?: boolean,
  ): AdapterActOutcome {
    const error = new AutomationError(code, message, {
      ...(retryable !== undefined ? { retryable } : {}),
      ...(details !== undefined ? { details } : {}),
    });
    return { outcome: 'not_applied', error: error.safe };
  }

  private uncertain(action: string, reason: string): AdapterActOutcome {
    return {
      outcome: 'unknown',
      error: new AutomationError('ACTION_UNCERTAIN', '动作已派发但结果无法确认', {
        retryable: false,
        details: { reason, action, state: 'uncertain' },
      }).safe,
    };
  }

  private preflightFailure(error: unknown, fallbackReason: string): AdapterActOutcome {
    if (error instanceof AutomationError) {
      return { outcome: 'not_applied', error: error.safe };
    }
    if (error instanceof AdbRunFailure) {
      if (error.reason === 'cancelled') {
        return this.notAppliedError('CANCELLED', '动作在派发前已取消', {
          reason: 'cancelled_before_dispatch',
        });
      }
      if (error.reason === 'spawn_failed') {
        return this.notAppliedError('ADAPTER_UNAVAILABLE', '无法启动 adb 进程', {
          reason: 'adb_spawn_failed',
        });
      }
      return this.notAppliedError('ADAPTER_UNAVAILABLE', '设备在动作派发前不可用', {
        reason: error.reason === 'timeout' ? 'adb_timeout' : error.reason,
      });
    }
    return this.notAppliedError('ADAPTER_UNAVAILABLE', '动作在派发前无法完成前置校验', {
      reason: fallbackReason,
    });
  }

  /** 已发送输入命令后的失败：除明确未启动进程/设备明确拒绝外，一律保守判 unknown。 */
  private dispatchFailure(action: string, error: unknown): AdapterActOutcome {
    if (error instanceof AdbRunFailure) {
      if (error.reason === 'spawn_failed') {
        return this.notAppliedError('ADAPTER_UNAVAILABLE', '无法启动 adb 进程，动作未派发', {
          reason: 'adb_spawn_failed',
        });
      }
      if (error.reason === 'cancelled') return this.uncertain(action, 'cancelled_after_dispatch');
      if (error.reason === 'timeout') return this.uncertain(action, 'adb_timeout');
      return this.uncertain(action, error.reason);
    }
    return this.uncertain(action, 'adb_command_failed');
  }

  private toAutomationError(error: unknown, fallbackReason: string): AutomationError {
    if (error instanceof AutomationError) return error;
    if (error instanceof AdbRunFailure) {
      if (error.reason === 'cancelled') {
        return new AutomationError('CANCELLED', 'ADB 操作已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      if (error.reason === 'spawn_failed') {
        return new AutomationError('ADAPTER_UNAVAILABLE', '无法启动 adb 进程', {
          retryable: true,
          details: { reason: 'adb_spawn_failed' },
        });
      }
      if (error.reason === 'timeout') {
        return new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 命令超时', {
          retryable: true,
          details: { reason: 'adb_timeout' },
        });
      }
      return new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 命令未能完成', {
        retryable: true,
        details: {
          reason: error.reason === 'stream_unavailable' ? 'adb_output_unavailable' : fallbackReason,
        },
      });
    }
    return new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 操作失败', {
      retryable: true,
      details: { reason: fallbackReason },
    });
  }

  /** 把 adb 输出里的链路错误归一为会话级设备原因（用于采集失败分类）。 */
  private linkErrorReason(linkError: LinkError | null): string | null {
    if (linkError === null) return null;
    if (linkError === 'unauthorized') return 'device_unauthorized';
    if (linkError === 'offline') return 'device_offline';
    if (linkError === 'not_found') return 'device_not_found';
    return 'device_unavailable';
  }

  /** 将 linkError 转成带稳定原因的安全错误；非设备链路错误返回 null。 */
  private linkErrorAutomation(linkError: LinkError | null): AutomationError | null {
    const reason = this.linkErrorReason(linkError);
    if (reason === null) return null;
    if (reason === 'device_unauthorized') {
      return new AutomationError('PERMISSION_DENIED', 'Android 设备未授权 USB 调试', {
        retryable: false,
        details: { reason },
      });
    }
    return new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备当前不可用', {
      retryable: true,
      details: { reason },
    });
  }

  private scratchContext(timeoutMs: number): OperationContext {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      deadline: { mono_deadline_ms: this.clock.mono_now_ms() + Math.max(1, timeoutMs) },
      trace: { principal_id: 'system', request_id: 'adb-scratch' },
    };
  }
}

/**
 * 组合根便捷工厂：`createAdbAdapter(config, hostPorts)`；也接受仅含 process/clock 等的覆盖对象。
 * 绝不在这里创建真实 NodeProcessPort —— 进程能力始终由调用方注入。
 */
export function createAdbAdapter(config: ResolvedConfig, host?: Partial<HostPorts> | HostPorts): AdbAdapter {
  return new AdbAdapter({ config, ...(host ? { hostPorts: host } : {}) });
}
