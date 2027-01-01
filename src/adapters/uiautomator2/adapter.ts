import type { ResolvedConfig } from '../../contracts/config.js';
import { AutomationError, isAutomationError, type ErrorCode } from '../../contracts/errors.js';
import { runtimeSafetyFor } from '../../core/runtime-safety.js';
import type {
  ActionCommandDispatch,
  AdapterActOutcome,
  AdapterHealth,
  AdapterMetricsBatch,
  AdapterProbe,
  AdapterSession,
  CapturePairProof,
  CaptureRequest,
  CoordinateModel,
  OpenSessionRequest,
  OperationContext,
  RawCapture,
  RawStructure,
} from '../../contracts/raw.js';
import type {
  CapabilityName,
  FramePath,
  MetricsRequest,
  Rect,
  TargetDescriptor,
  TargetKind,
  Transport,
} from '../../contracts/types.js';
import type { HostPorts, ProcessHandle } from '../../ports/core.js';
import { sha256, sha256Hex } from '../../core/canonical.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import {
  humanizeClickPoint,
  humanizeSeed,
  humanizeSwipeSegmentCount,
  humanizeSwipePath,
  planU2Swipe,
  u2SwipeSegmentSteps,
} from '../../core/humanize.js';
import { Redactor } from '../../core/redactor.js';
import { MAX_CAPTURE_PIXELS } from '../../contracts/constants.js';
import { imageDimensions } from '../../core/image-codec.js';
import { parseAdbDevices } from '../adb/adb-adapter.js';
import { UIAUTOMATOR_DEFAULT_MAX_NODES, buildUiAutomatorStructure } from '../adb/ui-xml.js';

export const UIAUTOMATOR2_ADAPTER_ID = 'uiautomator2-http';
export const UIAUTOMATOR2_ADAPTER_VERSION = 'uiautomator2-http-0.1.0';
const CAPTURE_SPACE = 'uiautomator2.device_px';
const LOCAL_SPACE = 'uiautomator2.local_px';
const TOUCH_SPACE = 'uiautomator2.touch';
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const IDENTITY_AFFINE = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } as const;
const KEY_CODES: Readonly<Record<string, number>> = {
  enter: 66,
  delete: 67,
  tab: 61,
  escape: 111,
  volume_up: 24,
  volume_down: 25,
};
const HOME_KEYCODE = 3;
const BACK_KEYCODE = 4;
const VALID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;
const MAX_ADB_OUTPUT = 512 * 1024;

const U2_CAPABILITIES: readonly CapabilityName[] = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'launch',
  'foreground_app',
  'coordinate_transform',
  'metrics',
  'system_resources',
];

type Rotation = 0 | 90 | 180 | 270;

interface Geometry {
  width: number;
  height: number;
  rotation: Rotation;
}

interface DeviceInfo {
  width: number;
  height: number;
  rotation: Rotation;
  foreground: string | null;
}

interface SessionState {
  session: AdapterSession;
  serial: string;
  port: number;
  targetId: string;
  geometry: Geometry;
  foregroundPackage: string | null;
  lastEpoch: string | null;
  closed: boolean;
}

interface AdbResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

export class UIAutomator2Adapter {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = UIAUTOMATOR2_ADAPTER_ID;
  readonly kind: TargetKind = 'android';
  readonly transport: Transport = 'uiautomator2';

  private readonly config: ResolvedConfig;
  private readonly host: HostPorts;
  private readonly clock;
  private readonly adbPath: string;
  private readonly devicePort: number;
  private readonly redactor = new Redactor({ policyVersion: 'raw-v1' });
  private readonly sessions = new Map<string, SessionState>();
  private readonly closedSessionIds = new Set<string>();
  private readonly forwardPorts = new Map<string, number>();
  private readonly serialByTargetId = new Map<string, string>();
  private disposed = false;
  private nextRpcId = 0;

  constructor(options: { config: ResolvedConfig; host: HostPorts }) {
    this.config = options.config;
    this.host = options.host;
    this.clock = options.host.clock;
    this.adbPath = options.config.targets.android.adb_path;
    this.devicePort = options.config.targets.uiautomator2.device_port;
  }

  private timeoutMs(ctx: OperationContext): number {
    const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
    if (remaining <= 0) {
      throw new AutomationError('ACTION_TIMEOUT', 'uiautomator2 请求超过截止时间', {
        retryable: true,
        details: { reason: 'deadline_exceeded' },
      });
    }
    return Math.max(1, Math.min(this.config.targets.uiautomator2.default_timeout_ms, remaining));
  }

  private syntheticCtx(): OperationContext {
    return {
      signal: new AbortController().signal,
      deadline: { mono_deadline_ms: this.clock.mono_now_ms() + 2_000 },
      trace: { principal_id: 'uiautomator2-adapter', request_id: 'cleanup' },
    };
  }

  private async runAdb(args: string[], ctx: OperationContext, timeoutOverride?: number): Promise<AdbResult> {
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', 'ADB 命令已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    const timeout =
      timeoutOverride !== undefined
        ? Math.max(1, Math.min(timeoutOverride, this.timeoutMs(ctx)))
        : this.timeoutMs(ctx);
    let handle: ProcessHandle;
    try {
      handle = await this.host.process.spawnOwned({
        command: this.adbPath,
        args,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 不可用', {
        retryable: true,
        details: { reason: 'adb_unavailable' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void handle.killTree('SIGKILL');
    }, timeout);
    timer.unref?.();
    const onAbort = (): void => {
      void handle.killTree('SIGKILL');
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const collected = handle.collect
        ? await handle.collect(MAX_ADB_OUTPUT)
        : { stdout: '', stderr: '', truncated: false };
      const exit = await handle.waitExit(1_000);
      if (!exit.exited) {
        await handle.killTree('SIGKILL');
        await handle.waitExit(1_000);
      }
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', 'ADB 命令已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      if (timedOut) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 命令超时', {
          retryable: true,
          details: { reason: 'adb_timeout' },
        });
      }
      return { code: exit.code, stdout: collected.stdout, stderr: collected.stderr };
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  private async ensureForward(serial: string, ctx: OperationContext): Promise<number> {
    const existing = this.forwardPorts.get(serial);
    if (existing !== undefined) return existing;
    const result = await this.runAdb(
      ['-s', serial, 'forward', 'tcp:0', `tcp:${this.devicePort}`],
      ctx,
      10_000,
    );
    if (result.code !== 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法建立 uiautomator2 转发的本地端口', {
        retryable: true,
        details: { reason: 'uiautomator2_forward_failed' },
      });
    }
    const match = /(?:^|\s)(\d{2,5})\s*$/.exec(result.stdout.trim());
    const port = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'ADB 返回了非法的本地转发端口', {
        retryable: true,
        details: { reason: 'uiautomator2_forward_failed' },
      });
    }
    this.forwardPorts.set(serial, port);
    return port;
  }

  private async recreateForward(serial: string, ctx: OperationContext): Promise<number> {
    const old = this.forwardPorts.get(serial);
    this.forwardPorts.delete(serial);
    if (old !== undefined) await this.removeForward(serial, old);
    const port = await this.ensureForward(serial, ctx);
    // 同一设备可能有多个活动会话；ADB server 重启后旧转发失效，所有会话
    // 都必须切到新端口，否则 capture 会一直连接已关闭的本地端口。
    for (const state of this.sessions.values()) {
      if (state.serial === serial) state.port = port;
    }
    return port;
  }

  /**
   * 只读 deviceInfo 遇到“连接不上本地转发端口”时，重建 adb forward 并重试
   * 一次，修复 adb server 重启或陈旧端口映射导致目标永久 unavailable 的问题。
   * JSON-RPC error/参数错误不属于转发断开，直接抛出，避免掩盖真实错误。
   */
  private async deviceInfoWithRecovery(
    serial: string,
    ctx: OperationContext,
  ): Promise<{ port: number; info: DeviceInfo }> {
    let port = await this.ensureForward(serial, ctx);
    try {
      return { port, info: await this.deviceInfo(port, ctx) };
    } catch (error) {
      const reason =
        isAutomationError(error) && typeof error.safe.details?.reason === 'string'
          ? error.safe.details.reason
          : '';
      if (ctx.signal.aborted || reason !== 'uiautomator2_unreachable') throw error;
      port = await this.recreateForward(serial, ctx);
      return { port, info: await this.deviceInfo(port, ctx) };
    }
  }

  private async removeForward(serial: string, port: number): Promise<void> {
    try {
      await this.runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`], this.syntheticCtx(), 1_500);
    } catch {
      // 清理是 best effort；ADB server 也会在 adb server 退出时清除转发。
    }
  }

  private async rpc<T = unknown>(
    port: number,
    method: string,
    params: unknown[],
    ctx: OperationContext,
  ): Promise<T> {
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', 'uiautomator2 请求已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    const timeout = this.timeoutMs(ctx);
    this.nextRpcId += 1;
    let response;
    try {
      response = await this.host.process.httpFetch({
        url: `http://127.0.0.1:${port}/jsonrpc/0`,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          connection: 'close',
        },
        body: UTF8_ENCODER.encode(
          JSON.stringify({
            jsonrpc: '2.0',
            id: `dsh-${this.nextRpcId}`,
            method,
            params,
          }),
        ),
        signal: ctx.signal,
        timeout_ms: timeout,
      });
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', 'uiautomator2 请求已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const name = error instanceof Error ? error.name : 'unknown';
      const timeoutLike = name === 'AbortError' || name === 'TimeoutError';
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 服务不可达', {
        retryable: true,
        details: { reason: timeoutLike ? 'uiautomator2_timeout' : 'uiautomator2_unreachable' },
        cause_code: name,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 HTTP 请求失败', {
        retryable: true,
        details: { reason: 'uiautomator2_http_status', status: response.status },
        cause_code: `http_${response.status}`,
      });
    }
    let message: unknown;
    try {
      message = JSON.parse(UTF8_DECODER.decode(response.body));
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 返回无法解析的响应', {
        retryable: true,
        details: { reason: 'uiautomator2_invalid_response' },
      });
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 返回格式非法', {
        retryable: true,
        details: { reason: 'uiautomator2_invalid_response' },
      });
    }
    const record = message as Record<string, unknown>;
    if (record.error !== undefined && record.error !== null) {
      const errorRecord =
        typeof record.error === 'object' && record.error !== null
          ? (record.error as Record<string, unknown>)
          : {};
      const rpcCode = typeof errorRecord.code === 'number' ? errorRecord.code : -1;
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 方法调用失败', {
        retryable: true,
        details: { reason: 'uiautomator2_rpc_error', rpc_code: rpcCode },
      });
    }
    return record.result as T;
  }

  private async deviceInfo(port: number, ctx: OperationContext): Promise<DeviceInfo> {
    const result = await this.rpc<Record<string, unknown>>(port, 'deviceInfo', [], ctx);
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 deviceInfo 响应非法', {
        retryable: true,
        details: { reason: 'uiautomator2_invalid_device_info' },
      });
    }
    const width = positiveInt(result.displayWidth);
    const height = positiveInt(result.displayHeight);
    const rotationSteps =
      typeof result.displayRotation === 'number' && Number.isFinite(result.displayRotation)
        ? ((Math.round(result.displayRotation) % 4) + 4) % 4
        : 0;
    if (width === null || height === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 返回的屏幕尺寸非法', {
        retryable: true,
        details: { reason: 'uiautomator2_invalid_geometry' },
      });
    }
    return {
      width,
      height,
      rotation: (rotationSteps * 90) as Rotation,
      foreground:
        typeof result.currentPackageName === 'string' && result.currentPackageName.length > 0
          ? result.currentPackageName
          : null,
    };
  }

  private async dumpHierarchy(port: number, ctx: OperationContext): Promise<string> {
    // Python 客户端把 max_depth=None 转成 50 再传给服务端；若直接传 null，
    // 当前服务端会按深度 0 只返回窗口根节点而不含任何控件。这里明确传 50。
    const result = await this.rpc<unknown>(port, 'dumpWindowHierarchy', [false, 50], ctx);
    if (typeof result !== 'string' || result.length === 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 未返回 UI 层级', {
        retryable: true,
        details: { reason: 'uiautomator2_empty_hierarchy' },
      });
    }
    return result;
  }

  private async screenshot(port: number, ctx: OperationContext): Promise<RawCapture['image']> {
    const base64 = await this.rpc<unknown>(port, 'takeScreenshot', [1, 80], ctx);
    if (typeof base64 !== 'string' || base64.length === 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 截图为空', {
        retryable: true,
        details: { reason: 'screenshot_empty' },
      });
    }
    // Node Buffer is already a Uint8Array; use it directly instead of copying.
    const bytes = asUint8ArrayView(Buffer.from(base64, 'base64'));
    const dims = imageDimensions(bytes);
    if (!dims) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 截图格式非法', {
        retryable: true,
        details: { reason: 'screenshot_protocol_error' },
      });
    }
    if (dims.width * dims.height > MAX_CAPTURE_PIXELS) {
      throw new AutomationError('RESOURCE_LIMIT', '截图像素数超过上限', {
        retryable: false,
        details: { reason: 'image_pixel_limit', max_pixels: MAX_CAPTURE_PIXELS },
      });
    }
    return {
      bytes,
      mime: dims.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png',
      width: dims.width,
      height: dims.height,
      capture_seq: 0,
      captured_at_mono_ms: this.clock.mono_now_ms(),
      space: {
        space_id: CAPTURE_SPACE,
        unit: 'px',
        origin: 'top_left',
        width: dims.width,
        height: dims.height,
        device_pixel_ratio: 1,
        rotation: 0,
        epoch: '',
        geometry_digest: '',
      },
      sha256: sha256(bytes),
    };
  }

  private unavailableProbe(reason: string, probedAt: number): AdapterProbe {
    return {
      adapter_id: UIAUTOMATOR2_ADAPTER_ID,
      kind: 'android',
      adapter_version: UIAUTOMATOR2_ADAPTER_VERSION,
      available: false,
      unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 适配器不可用', {
        retryable: true,
        details: { reason },
      }).safe,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const probedAt = this.clock.wall_now_ms();
    if (this.disposed) return this.unavailableProbe('disposed', probedAt);
    try {
      const result = await this.runAdb(['version'], ctx);
      if (result.code !== 0) return this.unavailableProbe('uiautomator2_adb_unavailable', probedAt);
      return {
        adapter_id: UIAUTOMATOR2_ADAPTER_ID,
        kind: 'android',
        adapter_version: UIAUTOMATOR2_ADAPTER_VERSION,
        available: true,
        capabilities: [...U2_CAPABILITIES],
        probed_at_ms: probedAt,
        declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
      };
    } catch {
      return this.unavailableProbe('uiautomator2_adb_unavailable', probedAt);
    }
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    let listed: AdbResult;
    try {
      listed = await this.runAdb(['devices', '-l'], ctx);
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法枚举 ADB 设备', {
        retryable: true,
        details: { reason: 'uiautomator2_adb_list_failed' },
      });
    }
    if (listed.code !== 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法枚举 ADB 设备', {
        retryable: true,
        details: { reason: 'uiautomator2_adb_list_failed' },
      });
    }
    // 多设备时每台设备的 forward + deviceInfo 互不依赖，并行探测避免串行
    // 累加 0.1~0.5s 的 ADB/RPC 延迟；结果保持 adb 列表顺序。
    return Promise.all(
      parseAdbDevices(listed.stdout).map(async (device): Promise<TargetDescriptor> => {
        const targetId = `uiautomator2-${sha256Hex(device.serial).slice(0, 12)}`;
        this.serialByTargetId.set(targetId, device.serial);
        const base: TargetDescriptor = {
          target_id: targetId,
          kind: 'android',
          transport: 'uiautomator2',
          display_name: 'Android uiautomator2 设备',
          status: 'unavailable',
          capabilities: [],
          scope: { serial: device.serial },
          endpoint_hint: `uiautomator2:${this.devicePort}`,
          // 保留 adb devices -l 的型号，后续写前台包名时必须合并而不是覆盖。
          metadata: device.model !== undefined ? { model: device.model } : {},
        };
        if (device.state === 'unauthorized') {
          base.status = 'unauthorized';
          base.unavailable_reason = new AutomationError('PERMISSION_DENIED', 'Android 设备未授权 USB 调试', {
            retryable: false,
            details: { reason: 'device_unauthorized' },
          }).safe;
          return base;
        }
        if (device.state !== 'device') {
          base.unavailable_reason = new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备当前不可用', {
            retryable: true,
            details: { reason: 'device_unavailable' },
          }).safe;
          return base;
        }
        try {
          const { info } = await this.deviceInfoWithRecovery(device.serial, ctx);
          base.status = 'ready';
          base.capabilities = [...U2_CAPABILITIES];
          if (info.foreground !== null) {
            base.scope.package = info.foreground;
            base.scope.app = info.foreground;
            base.metadata = { ...(base.metadata ?? {}), package: info.foreground };
          }
        } catch (error) {
          if (ctx.signal.aborted) {
            throw error instanceof AutomationError
              ? error
              : new AutomationError('CANCELLED', '设备枚举已取消', { retryable: false });
          }
          base.unavailable_reason = new AutomationError(
            'ADAPTER_UNAVAILABLE',
            '设备上的 uiautomator2 服务不可用',
            { retryable: true, details: { reason: 'uiautomator2_server_unavailable' } },
          ).safe;
        }
        return base;
      }),
    );
  }

  private requireSession(session: AdapterSession): SessionState {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session.session_id !== session.session_id) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 会话不存在或已关闭', {
        retryable: true,
        details: { reason: 'session_not_found' },
      });
    }
    return state;
  }

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 适配器已释放', {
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
    if (req.target.transport !== 'uiautomator2' || req.target.kind !== 'android') {
      throw new AutomationError('INVALID_ARGUMENT', 'UIAutomator2Adapter 只接受 android/uiautomator2 目标', {
        retryable: false,
        details: { reason: 'target_kind_mismatch' },
      });
    }
    const serialFromTarget = this.serialByTargetId.get(req.target.target_id);
    const serial = serialFromTarget ?? req.target.scope.serial;
    if (serial === undefined || `uiautomator2-${sha256Hex(serial).slice(0, 12)}` !== req.target.target_id) {
      throw new AutomationError('TARGET_NOT_FOUND', '无法解析 uiautomator2 目标串口', {
        retryable: false,
        details: { reason: 'invalid_target_id' },
      });
    }
    if (
      req.target.scope.serial !== undefined &&
      req.expected_scope.serial !== undefined &&
      req.target.scope.serial !== req.expected_scope.serial
    ) {
      throw new AutomationError('INVALID_ARGUMENT', '目标 serial 与期望作用域不一致', {
        retryable: false,
        details: { reason: 'serial_scope_mismatch' },
      });
    }
    const { port, info } = await this.deviceInfoWithRecovery(serial, ctx);
    const geometry: Geometry = { width: info.width, height: info.height, rotation: info.rotation };
    const session: AdapterSession = {
      adapter_id: UIAUTOMATOR2_ADAPTER_ID,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: 'android',
      opaque: { serial, port },
    };
    this.sessions.set(req.session_id, {
      session,
      serial,
      port,
      targetId: req.target.target_id,
      geometry,
      foregroundPackage: info.foreground,
      lastEpoch: null,
      closed: false,
    });
    return session;
  }

  async closeSession(
    session: AdapterSession,
    _reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (!state || state.session.session_id !== session.session_id) return;
    state.closed = true;
    this.sessions.delete(session.session_id);
    this.closedSessionIds.add(session.session_id);
  }

  async getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]> {
    if (ctx.signal.aborted || this.disposed) return [];
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session.session_id !== session.session_id) return [];
    return [...U2_CAPABILITIES];
  }

  private buildCoordinateModel(epoch: string, framePath: FramePath, geometry: Geometry): CoordinateModel {
    const digest = sha256(
      JSON.stringify({
        space: CAPTURE_SPACE,
        width: geometry.width,
        height: geometry.height,
        rotation: geometry.rotation,
        dpr: 1,
      }),
    );
    const space = {
      space_id: CAPTURE_SPACE,
      unit: 'px' as const,
      origin: 'top_left' as const,
      width: geometry.width,
      height: geometry.height,
      device_pixel_ratio: 1,
      rotation: geometry.rotation,
      epoch,
      geometry_digest: digest,
    };
    return {
      model_id: `u2-cm-${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
      epoch,
      frame_path: [...framePath],
      capture_space: space,
      local_space: { space_id: LOCAL_SPACE, unit: 'px', frame_path: [...framePath] },
      local_to_capture: { ...IDENTITY_AFFINE },
      capture_to_local: { ...IDENTITY_AFFINE },
      action_spaces: [
        {
          name: 'adb.touch',
          space_id: TOUCH_SPACE,
          capture_to_action: { ...IDENTITY_AFFINE },
          bounds: { width: geometry.width, height: geometry.height },
        },
      ],
      geometry_digest: digest,
    };
  }

  async getCoordinateModel(
    session: AdapterSession,
    framePath: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    const state = this.requireSession(session);
    if (framePath.length !== 1 || framePath[0] !== 'main') {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'uiautomator2 仅支持主 frame', {
        retryable: false,
        details: { reason: 'frame_not_found' },
      });
    }
    try {
      const { info } = await this.deviceInfoWithRecovery(state.serial, ctx);
      state.geometry = { width: info.width, height: info.height, rotation: info.rotation };
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
    }
    const epoch = state.lastEpoch ?? session.session_id;
    return this.buildCoordinateModel(epoch, ['main'], state.geometry);
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    const state = this.sessions.get(req.session_id);
    if (this.disposed || !state || state.closed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 会话不存在或已关闭', {
        retryable: true,
        details: { reason: 'session_not_found' },
      });
    }
    if (req.need.pair && !(req.need.image && req.need.structure)) {
      throw new AutomationError('INVALID_ARGUMENT', '配对采集必须同时请求 image 与 structure', {
        retryable: false,
        details: { reason: 'pair_requires_both_media' },
      });
    }
    state.lastEpoch = req.epoch;
    const startedMono = this.clock.mono_now_ms();
    // deviceInfo 与 pre 树互不依赖；并行发出减少一次串行 RPC 往返。
    // 若 ADB server 重启导致本地转发端口失效，两项并行读取都可能报
    // unreachable；此时只重建一次转发并重试整对只读请求（act 不重试）。
    let info: DeviceInfo;
    let xml: string | null;
    let parallelShot: RawCapture['image'];
    for (let attempt = 0; ; attempt += 1) {
      try {
        // 非配对快速采样（智能等待/预览）没有截图被前后树夹取的约束：
        // 截图与 deviceInfo、UI 树互不依赖，三路并行可省去截图串行耗时。
        const [nextInfo, nextXml, nextShot] = await Promise.all([
          this.deviceInfo(state.port, ctx),
          req.need.structure ? this.dumpHierarchy(state.port, ctx) : Promise.resolve(null),
          !req.need.pair && req.need.image ? this.screenshot(state.port, ctx) : Promise.resolve(null),
        ]);
        info = nextInfo;
        xml = nextXml;
        parallelShot = nextShot;
        break;
      } catch (error) {
        const reason =
          isAutomationError(error) && typeof error.safe.details?.reason === 'string'
            ? error.safe.details.reason
            : '';
        if (attempt === 0 && !ctx.signal.aborted && reason === 'uiautomator2_unreachable') {
          await this.recreateForward(state.serial, ctx);
          continue;
        }
        throw error;
      }
    }
    state.geometry = { width: info.width, height: info.height, rotation: info.rotation };
    const geometry = state.geometry;
    const foreground = info.foreground ?? 'unknown:uiautomator2_foreground_unavailable';
    state.foregroundPackage = info.foreground;

    let preTree: { xml: string; token: string } | null = null;
    let preFp: string | null = null;
    let structure: RawStructure | null = null;
    if (xml !== null) {
      // 与 uiautodev 一致：先构造 RawStructure，再取指纹，让配对阶段比较的是
      // 归一化后的真实结构（包含可见性、role、bounds），而不是服务端的原始字符串。
      const built = buildUiAutomatorStructure(xml, {
        capture_seq: req.seq,
        foreground_app: foreground,
        orientation: geometry.rotation,
        width: geometry.width,
        height: geometry.height,
        max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES,
      });
      structure = built;
      preTree = { xml, token: sha256Hex(xml) };
      preFp = this.redactor.rawFingerprint(structure);
    }
    const takeImage = async (): Promise<RawCapture['image']> => {
      const shot = await this.screenshot(state.port, ctx);
      if (shot === null) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautomator2 截图为空', {
          retryable: true,
          details: { reason: 'screenshot_empty' },
        });
      }
      return {
        ...shot,
        capture_seq: req.seq,
        captured_at_mono_ms: this.clock.mono_now_ms(),
        space: this.buildCoordinateModel(req.epoch, ['main'], geometry).capture_space,
      };
    };
    let image: RawCapture['image'] = null;
    let xmlPost: string | null = null;
    if (req.need.pair && preTree !== null) {
      // pre 树完成后才启动截图与 post 树；两者并行只缩短收尾等待，配对仍由
      // 相同 token 的 pre/post 两棵树夹住，任何变化都会使证明失效。
      const [shot, postResult] = await Promise.all([
        req.need.image ? takeImage() : Promise.resolve(null),
        this.dumpHierarchy(state.port, ctx),
      ]);
      image = shot;
      xmlPost = postResult;
    } else if (req.need.image) {
      if (parallelShot !== null) {
        // 截图已在采样开始时并行取回；几何确定后再写入捕获空间与序号。
        image = {
          ...parallelShot,
          capture_seq: req.seq,
          captured_at_mono_ms: this.clock.mono_now_ms(),
          space: this.buildCoordinateModel(req.epoch, ['main'], geometry).capture_space,
        };
      } else {
        image = await takeImage();
      }
    }
    let pair: CapturePairProof = { kind: 'unverified', reason: 'unsupported' };
    if (req.need.pair && preTree !== null && preFp !== null && xmlPost !== null) {
      const postStructure = buildUiAutomatorStructure(xmlPost, {
        capture_seq: req.seq,
        foreground_app: foreground,
        orientation: geometry.rotation,
        width: geometry.width,
        height: geometry.height,
        max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES,
      });
      const postToken = sha256Hex(xmlPost);
      const postFp = this.redactor.rawFingerprint(postStructure);
      const span = Math.max(0, this.clock.mono_now_ms() - startedMono);
      if (preTree.token !== postToken) {
        pair = { kind: 'unverified', reason: 'token_changed' };
      } else if (preFp !== postFp) {
        pair = { kind: 'unverified', reason: 'hash_changed' };
      } else if (span > this.config.frame.pair_max_span_ms) {
        pair = { kind: 'unverified', reason: 'span_exceeded' };
      } else {
        pair = {
          kind: 'verified',
          pre_token: preTree.token,
          post_token: postToken,
          pre_raw_fingerprint: preFp,
          post_raw_fingerprint: postFp,
          delivered_raw_fingerprint: preFp,
          captured_at_mono_ms: this.clock.mono_now_ms(),
          span_ms: span,
          verifier: 'uiautomator-redump',
        };
      }
    }
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image,
      structure,
      pair,
      coordinate_model: this.buildCoordinateModel(req.epoch, ['main'], geometry),
      captured_at_mono_ms: this.clock.mono_now_ms(),
      diagnostics: {
        adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedMono),
        attempts: 1,
        pair_retries: 0,
      },
    };
  }

  private notApplied(
    code: ErrorCode,
    message: string,
    details?: Record<string, string | number | boolean | null | string[]>,
    retryable?: boolean,
  ): AdapterActOutcome {
    return {
      outcome: 'not_applied',
      error: new AutomationError(code, message, {
        ...(retryable !== undefined ? { retryable } : {}),
        ...(details !== undefined ? { details } : {}),
      }).safe,
    };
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

  /**
   * 执行一个 JSON-RPC 写动作。uiautomator2 的点击/滑动/按键/剪贴板写入都是
   * 服务端一次 RPC；网络超时后无法判断注入是否落盘，因此已发生副作用时返回
   * unknown，服务端明确返回 JSON-RPC error/false 时未发生副作用可判 not_applied。
   */
  private async rpcStep(
    action: string,
    port: number,
    method: string,
    params: unknown[],
    ctx: OperationContext,
    hadSideEffect: boolean,
  ): Promise<AdapterActOutcome | null> {
    if (ctx.signal.aborted) {
      return hadSideEffect
        ? this.uncertain(action, 'cancelled_mid_dispatch')
        : this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    try {
      const result = await this.rpc<unknown>(port, method, params, ctx);
      if (result === false) {
        // 多步动作（count=2 点击、tap→粘贴）中前一步已落盘时，后一步被
        // 服务端明确拒绝属于部分生效，不能误报为 not_applied；返回 unknown
        // 让上层保持 ACTION_UNCERTAIN 且不自动重放。
        if (hadSideEffect) return this.uncertain(action, 'uiautomator2_action_rejected_partial');
        return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautomator2 拒绝了动作', {
          reason: 'uiautomator2_action_rejected',
        });
      }
      return null;
    } catch (error) {
      const auto = isAutomationError(error) ? error : null;
      if (hadSideEffect) return this.uncertain(action, 'uiautomator2_request_failed');
      if (auto?.safe.code === 'CANCELLED') {
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      const reason = typeof auto?.safe.details?.reason === 'string' ? auto.safe.details.reason : '';
      const status = typeof auto?.safe.details?.status === 'number' ? auto.safe.details.status : 0;
      // 服务端返回 HTTP 4xx 是明确的拒绝（请求参数/能力/权限等），无前置
      // 副作用时应判 not_applied；只有网络超时或 5xx 才是不确定结果。
      if (reason === 'uiautomator2_http_status' && status >= 400 && status < 500) {
        return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautomator2 拒绝了动作', {
          reason: 'uiautomator2_action_rejected',
          status,
        });
      }
      if (reason === 'uiautomator2_rpc_error') {
        return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautomator2 拒绝了动作', {
          reason: 'uiautomator2_action_rejected',
        });
      }
      return this.uncertain(action, 'uiautomator2_request_failed');
    }
  }

  private centerOfTarget(
    cmd: ActionCommandDispatch,
    geometry: { width: number; height: number },
    purpose: 'click' | 'input-focus' = 'click',
  ): { x: number; y: number } | null {
    if (cmd.target.kind === 'point') {
      const locator = cmd.target.locator;
      if (locator && locator.type === 'point' && Number.isFinite(locator.x) && Number.isFinite(locator.y)) {
        return { x: Math.floor(locator.x), y: Math.floor(locator.y) };
      }
      return null;
    }
    const bounds = cmd.target.bounds_capture as Rect | undefined;
    if (!bounds || bounds.w <= 0 || bounds.h <= 0) return null;
    if (this.humanizeEnabled()) {
      // 人工化点击：在元素范围内随机落点，保留内边距避免点到边缘。
      return humanizeClickPoint(bounds, {
        seed: humanizeSeed(cmd.cmd_id, purpose, cmd.target.node_id ?? ''),
        screen: geometry,
      });
    }
    return {
      x: Math.floor(bounds.x + bounds.w / 2),
      y: Math.floor(bounds.y + bounds.h / 2),
    };
  }

  private inBounds(point: { x: number; y: number }, geometry: Geometry): boolean {
    return point.x >= 0 && point.y >= 0 && point.x < geometry.width && point.y < geometry.height;
  }

  /**
   * pasteClipboard 只等注入事件入队，不等输入框消费剪贴板。若立刻恢复旧剪贴板，
   * 控件可能粘贴到恢复后的旧值（甚至空值）。这里像 Python 客户端一样在 1s 内
   * 轮询当前焦点文本，确认包含本次输入后再恢复，同时尊重动作的取消/截止时间。
   */
  private async waitForPastedText(port: number, text: string, ctx: OperationContext): Promise<void> {
    const deadline = Math.min(this.clock.mono_now_ms() + 1_000, ctx.deadline.mono_deadline_ms);
    const selector = {
      focused: true,
      mask: 0x020000,
      childOrSibling: [],
      childOrSiblingSelector: [],
    };
    while (this.clock.mono_now_ms() < deadline && !ctx.signal.aborted) {
      try {
        const value = await this.rpc<unknown>(port, 'getText', [selector], ctx);
        if (typeof value === 'string' && value.includes(text)) return;
      } catch (error) {
        if (isAutomationError(error) && error.safe.code === 'CANCELLED') return;
      }
      const wait = Math.min(50, Math.max(0, deadline - this.clock.mono_now_ms()));
      if (wait <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        timer.unref?.();
      });
    }
  }

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    if (this.disposed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautomator2 适配器已释放', { reason: 'disposed' });
    }
    const state = this.sessions.get(cmd.session_id);
    if (!state || state.closed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautomator2 会话不存在或已关闭', {
        reason: 'session_not_found',
      });
    }
    if (state.targetId !== cmd.target_id) {
      return this.notApplied('STALE_REF', '动作目标与当前会话不一致', { reason: 'target_mismatch' });
    }
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    const action = cmd.action;
    if (
      action === 'navigate' ||
      action === 'switch_context' ||
      action === 'install' ||
      action === 'uninstall'
    ) {
      return this.notApplied('CAPABILITY_UNSUPPORTED', 'uiautomator2 通道不支持该动作', {
        reason: 'action_not_supported',
        action,
      });
    }

    let clickCount = 1;
    if (action === 'click') {
      const button = cmd.params.button ?? 'left';
      if (button !== 'left') {
        return this.notApplied('CAPABILITY_UNSUPPORTED', '仅支持左键点击', {
          reason: 'button_not_supported',
        });
      }
      const count = cmd.params.count ?? 1;
      if (count !== 1 && count !== 2) {
        return this.notApplied('INVALID_ARGUMENT', 'click.count 仅允许 1 或 2', { reason: 'invalid_count' });
      }
      clickCount = count;
    }
    if (action === 'input' || action === 'set_text') {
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
      if (action === 'input' && cmd.target.kind === 'point') {
        return this.notApplied('INVALID_ARGUMENT', 'input 不接受点目标', {
          reason: 'point_input_unsupported',
        });
      }
      if (action === 'set_text' && cmd.target.kind !== 'element') {
        return this.notApplied('INVALID_ARGUMENT', 'set_text 需要元素目标', {
          reason: 'set_text_requires_element',
        });
      }
    }
    if (action === 'key') {
      const key = cmd.params.key;
      if (typeof key !== 'string' || KEY_CODES[key] === undefined) {
        return this.notApplied('INVALID_ARGUMENT', 'key 参数非法', { reason: 'invalid_key' });
      }
    }
    if (action === 'launch') {
      const pkg = cmd.params.package;
      if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg)) {
        return this.notApplied('INVALID_ARGUMENT', 'launch.package 非法', { reason: 'invalid_package' });
      }
      if (cmd.params.activity !== undefined) {
        const activity = cmd.params.activity;
        if (typeof activity !== 'string' || activity.length > 300 || !activity.startsWith(`${pkg}/`)) {
          return this.notApplied('INVALID_ARGUMENT', 'launch.activity 非法', { reason: 'invalid_activity' });
        }
        const suffix = activity.slice(pkg.length + 1);
        const className = suffix.startsWith('.') ? `${pkg}${suffix}` : suffix;
        if (suffix.length === 0 || (className !== pkg && !className.startsWith(`${pkg}.`))) {
          return this.notApplied('INVALID_ARGUMENT', 'launch.activity 必须属于同一包', {
            reason: 'invalid_activity',
          });
        }
      }
    }
    if (action === 'swipe') {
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
        return this.notApplied('INVALID_ARGUMENT', 'swipe 需要有效的 from/to 坐标', {
          reason: 'invalid_swipe_points',
        });
      }
      if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 50 || duration > 5000) {
        return this.notApplied('INVALID_ARGUMENT', 'swipe.duration_ms 必须为 50..5000', {
          reason: 'invalid_duration',
        });
      }
    }

    let info: DeviceInfo;
    try {
      const recovered = await this.deviceInfoWithRecovery(state.serial, ctx);
      info = recovered.info;
      state.port = recovered.port;
    } catch {
      return this.notApplied(
        'ADAPTER_UNAVAILABLE',
        'uiautomator2 屏幕几何不可用',
        { reason: 'geometry_unavailable' },
        true,
      );
    }
    const geometry: Geometry = { width: info.width, height: info.height, rotation: info.rotation };
    state.geometry = geometry;
    const expected = this.buildCoordinateModel(cmd.epoch, ['main'], geometry);
    // 帧绑定动作保持几何摘要精确匹配；手动控制只依赖实时几何，不引用旧帧。
    if (!cmd.frame_independent && expected.geometry_digest !== cmd.expected_geometry_digest) {
      return this.notApplied('STALE_REF', '屏幕几何已变化，旧坐标不可继续使用', {
        reason: 'geometry_changed',
      });
    }
    if (cmd.frame_independent) {
      // 租约直控允许旧帧失效，但点击/滑动/按键必须命中实时白名单；
      // Home/返回仅做系统导航，保留从其他应用返回已授权应用的通道。
      if (action !== 'home' && action !== 'back') {
        if (info.foreground === null) {
          return this.notApplied(
            'ADAPTER_UNAVAILABLE',
            '无法确认 uiautomator2 当前前台应用，已拒绝无帧直控',
            { reason: 'foreground_unavailable' },
            true,
          );
        }
        if (!runtimeSafetyFor(this.config).isPackageAllowed('android', info.foreground)) {
          return this.notApplied(
            'PERMISSION_DENIED',
            `当前前台包 ${info.foreground} 不在 allowed_packages 白名单内`,
            { reason: 'package_not_allowed', package: info.foreground },
            false,
          );
        }
      }
    } else {
      if (info.foreground === null) {
        return this.notApplied('ADAPTER_UNAVAILABLE', '无法确认 uiautomator2 前台应用', {
          reason: 'foreground_unavailable',
        });
      }
      // 帧绑定动作仍要求实时前台与发布帧时的前台一致，避免旧引用误用。
      if (state.foregroundPackage !== null && state.foregroundPackage !== info.foreground) {
        return this.notApplied('STALE_REF', '前台应用已变化，旧帧不再有效', { reason: 'foreground_changed' });
      }
    }
    if (info.foreground !== null) state.foregroundPackage = info.foreground;

    switch (action) {
      case 'click': {
        const point = this.centerOfTarget(cmd, geometry, 'click');
        if (!point) {
          return this.notApplied('COORDINATE_UNAVAILABLE', '缺少有效的点击目标', { reason: 'point_missing' });
        }
        if (!this.inBounds(point, geometry)) {
          return this.notApplied('COORDINATE_UNAVAILABLE', '点击坐标超出当前捕获空间', {
            reason: 'point_out_of_bounds',
          });
        }
        for (let index = 0; index < clickCount; index += 1) {
          const step = await this.rpcStep('click', state.port, 'click', [point.x, point.y], ctx, index > 0);
          if (step !== null) return step;
        }
        return { outcome: 'applied', detail: { count: clickCount } };
      }
      case 'swipe': {
        const from = cmd.params.from as { x: number; y: number };
        const to = cmd.params.to as { x: number; y: number };
        const duration = (cmd.params.duration_ms ?? 300) as number;
        const p1 = { x: Math.floor(from.x), y: Math.floor(from.y) };
        const p2 = { x: Math.floor(to.x), y: Math.floor(to.y) };
        if (!this.inBounds(p1, geometry) || !this.inBounds(p2, geometry)) {
          return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标超出当前捕获空间', {
            reason: 'coordinate_out_of_bounds',
          });
        }
        if (this.humanizeEnabled()) {
          // 人工化滑动：用服务端 swipePoints 多点手势注入带弧度的路径；
          // 旧版服务不支持/拒绝该 RPC 时回退原直线 swipe，保证动作不丢失。
          const screen = { width: geometry.width, height: geometry.height };
          // 按目标时长与距离选择分段数/每段步数，增加实际派发点的同时保持
          // 总耗时接近 duration_ms（设备端每步实际耗时高于 5ms 标称值）。
          const denseSegments = humanizeSwipeSegmentCount(from, to, { screen });
          const plan = planU2Swipe(duration, denseSegments);
          const path = humanizeSwipePath(from, to, {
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
            const segmentSteps =
              rounded.length === plan.segments + 1
                ? plan.segmentSteps
                : u2SwipeSegmentSteps(duration, rounded.length);
            const humanized = await this.rpcStep(
              'swipe',
              state.port,
              'swipePoints',
              [flat, segmentSteps],
              ctx,
              false,
            );
            if (humanized === null) {
              return {
                outcome: 'applied',
                detail: { humanized: true, points: rounded.length, duration_ms: duration },
                // 回传实际注入的捕获空间轨迹点，供证据叠加层按真实路径绘制。
                swipe_path_capture: rounded,
              };
            }
            if (humanized.outcome !== 'not_applied' || humanized.error.code !== 'ADAPTER_UNAVAILABLE') {
              return humanized;
            }
          }
        }
        const steps = Math.max(2, Math.floor(duration / 5));
        const step = await this.rpcStep(
          'swipe',
          state.port,
          'swipe',
          [p1.x, p1.y, p2.x, p2.y, steps],
          ctx,
          false,
        );
        return step ?? { outcome: 'applied', detail: {} };
      }
      case 'key':
      case 'home':
      case 'back': {
        const code =
          action === 'home'
            ? HOME_KEYCODE
            : action === 'back'
              ? BACK_KEYCODE
              : KEY_CODES[String(cmd.params.key)]!;
        const step = await this.rpcStep('key', state.port, 'pressKeyCode', [code], ctx, false);
        if (step !== null) return step;
        return {
          outcome: 'applied',
          detail: action === 'key' ? { key: String(cmd.params.key) } : {},
        };
      }
      case 'launch': {
        const pkg = String(cmd.params.package);
        const activity = typeof cmd.params.activity === 'string' ? cmd.params.activity : null;
        const args =
          activity !== null
            ? ['-s', state.serial, 'shell', 'am', 'start', '-n', activity]
            : [
                '-s',
                state.serial,
                'shell',
                'monkey',
                '-p',
                pkg,
                '-c',
                'android.intent.category.LAUNCHER',
                '1',
              ];
        let result: AdbResult;
        try {
          result = await this.runAdb(args, ctx, 20_000);
        } catch (error) {
          if (isAutomationError(error) && error.safe.code === 'CANCELLED') {
            return this.notApplied('CANCELLED', '动作在派发前已取消', {
              reason: 'cancelled_before_dispatch',
            });
          }
          return this.uncertain('launch', 'adb_command_failed');
        }
        const output = result.stdout;
        const failedText =
          /\bError\b|\bException\b|No activities found|monkey aborted|Permission Denial|SecurityException|does not exist|unable to resolve/i.test(
            output,
          );
        if (failedText) {
          if (/Permission Denial|SecurityException/i.test(output)) {
            return this.notApplied('PERMISSION_DENIED', '系统拒绝启动该组件', { reason: 'launch_denied' });
          }
          return this.notApplied('ADAPTER_UNAVAILABLE', '应用启动命令未成功', {
            reason: 'launch_failed',
            package: pkg,
          });
        }
        if (result.code !== 0) return this.uncertain('launch', 'adb_command_failed');
        state.foregroundPackage = pkg;
        return {
          outcome: 'applied',
          detail: activity !== null ? { package: pkg, activity } : { package: pkg },
        };
      }
      case 'input':
      case 'set_text': {
        const text = String(cmd.params.text);
        const elementTarget = cmd.target.kind === 'element';
        const point = elementTarget ? this.centerOfTarget(cmd, geometry, 'input-focus') : null;
        if (elementTarget && !point) {
          return this.notApplied('COORDINATE_UNAVAILABLE', '缺少有效的输入目标坐标', {
            reason: 'point_missing',
          });
        }
        let hadSideEffect = false;
        if (point !== null) {
          if (!this.inBounds(point, geometry)) {
            return this.notApplied('COORDINATE_UNAVAILABLE', '输入目标超出当前捕获空间', {
              reason: 'point_out_of_bounds',
            });
          }
          const tapStep = await this.rpcStep('input', state.port, 'click', [point.x, point.y], ctx, false);
          if (tapStep !== null) return tapStep;
          hadSideEffect = true;
        }
        if (action === 'set_text') {
          const clearStep = await this.rpcStep(action, state.port, 'clearInputText', [], ctx, hadSideEffect);
          if (clearStep !== null) return clearStep;
          hadSideEffect = true;
        }
        if (action === 'input' || text.length > 0) {
          let previousClipboard: string | null = null;
          try {
            const previous = await this.rpc<unknown>(state.port, 'getClipboard', [], ctx);
            if (typeof previous === 'string') previousClipboard = previous;
          } catch {
            // 读剪贴板失败不影响继续输入；恢复阶段会尝试写回空文本。
          }
          const setStep = await this.rpcStep(
            action,
            state.port,
            'setClipboard',
            ['dsh-autotest', text],
            ctx,
            hadSideEffect,
          );
          if (setStep !== null) return setStep;
          const pasteStep = await this.rpcStep(action, state.port, 'pasteClipboard', [], ctx, true);
          if (pasteStep !== null) {
            try {
              await this.rpc(state.port, 'setClipboard', ['dsh-autotest', previousClipboard ?? ''], ctx);
            } catch {
              // best effort
            }
            return pasteStep;
          }
          await this.waitForPastedText(state.port, text, ctx);
          if (previousClipboard !== text) {
            try {
              await this.rpc(state.port, 'setClipboard', ['dsh-autotest', previousClipboard ?? ''], ctx);
            } catch {
              // 已成功输入，剪贴板恢复失败不回滚已生效动作。
            }
          }
        }
        return { outcome: 'applied', detail: { text_length: [...text].length } };
      }
      default:
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'uiautomator2 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }
  }

  async metrics(_req: MetricsRequest, _ctx: OperationContext): Promise<AdapterMetricsBatch> {
    return {
      captured_at_ms: this.clock.wall_now_ms(),
      items: [],
      unavailable: ['uiautomator2_metrics'],
    };
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.clock.wall_now_ms();
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || this.disposed) {
      return { available: false, connected: false, sampled_at_ms: sampledAt, detail: 'session_unavailable' };
    }
    try {
      await this.deviceInfoWithRecovery(state.serial, ctx);
      return { available: true, connected: true, sampled_at_ms: sampledAt };
    } catch {
      return {
        available: false,
        connected: false,
        sampled_at_ms: sampledAt,
        detail: 'uiautomator2_unreachable',
      };
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const state of this.sessions.values()) {
      state.closed = true;
      this.closedSessionIds.add(state.session.session_id);
    }
    this.sessions.clear();
    const forwards = [...this.forwardPorts.entries()];
    this.forwardPorts.clear();
    // 各设备 adb forward 的移除互不依赖，并行清理减少多设备 dispose 延迟；
    // removeForward 自带 best-effort 错误处理，不会阻断剩余清理。
    await Promise.all(forwards.map(async ([serial, port]) => this.removeForward(serial, port)));
  }
}
