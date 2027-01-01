import { MAX_CAPTURE_PIXELS, PLUGIN_VERSION, VALID_PACKAGE } from '../../contracts/constants.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import { AutomationError, type ErrorCode, type SafeDetail } from '../../contracts/errors.js';
import type {
  ActionCommandDispatch,
  AdapterActOutcome,
  AdapterHealth,
  AdapterMetricsBatch,
  AdapterPort,
  AdapterProbe,
  AdapterSession,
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
  CapabilityName,
  FramePath,
  Locator,
  MetricsRequest,
  TargetDescriptor,
  TargetKind,
  Transport,
} from '../../contracts/types.js';
import type { HostPorts, LoggerPort } from '../../ports/core.js';
import { sha256, sha256Hex } from '../../core/canonical.js';
import { decodeImage } from '../../core/image-codec.js';
import { humanizeClickPoint, humanizeSeed } from '../../core/humanize.js';
import { Redactor } from '../../core/redactor.js';
import {
  buildIphoneCoordinateModel,
  deriveIphoneGeometry,
  iphoneGeometryDigest,
  mapIphoneCapturePointToPoint,
  roundIphoneGeometryNumber,
  type IphoneCaptureGeometry,
} from './geometry.js';
import { IphoneControlMcpClient } from './mcp-client.js';
import { evaluateIphonePairProof, maxIphonePairAttempts, iphoneUnverifiedProof } from './pair.js';
import {
  IPHONE_CONTROL_MAX_NODES,
  buildIphoneStructure,
  findIphoneNodes,
  parseIphoneElementsResult,
  type ParsedIphoneElements,
} from './structure.js';

/**
 * iOS iphone-control 渠道（CoreDevice / remoteAXService）。
 *
 * - 通过本机 `iphone-control mcp` 子进程访问 daemon，不直接拥抱私有 CoreDevice 协议；
 *   适配器只关闭自己 spawn 的 MCP 客户端，绝不终止外部 daemon。
 * - 截图与 UI 元素来自不同 MCP 工具，因此配对证明采用 pre elements → screenshot →
 *   post elements 的 redump 校验；任何传输/解析失败都不伪造静态帧。
 * - 所有坐标都以实际截图 capture 空间为基准，经截图结构化几何换算到 point 空间，
 *   结构 bounds 与动作坐标共用同一几何，避免 Retina 缩放错位。
 */
export const IPHONE_CONTROL_ADAPTER_ID = 'iphone-control-mcp';
export const IPHONE_CONTROL_ADAPTER_VERSION = PLUGIN_VERSION;

const IPHONE_CONTROL_BASE_CAPABILITIES: readonly CapabilityName[] = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'launch',
  'coordinate_transform',
];

const PROBE_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 5_000;
const SESSION_SELECT_TIMEOUT_MS = 5_000;
const MAX_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** iphone-control type_text 支持 submit；delete/tab/escape 无对应工具，明确拒绝。 */
const SUPPORTED_KEYS: ReadonlySet<string> = new Set(['enter', 'volume_up', 'volume_down']);
const ALL_KEYS: ReadonlySet<string> = new Set([
  'enter',
  'delete',
  'tab',
  'escape',
  'volume_up',
  'volume_down',
]);

export interface IphoneControlAdapterInit {
  config: ResolvedConfig;
  host: HostPorts;
}

interface IphoneControlDevice {
  udid: string;
  name: string;
}

interface ScreenshotData {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  geometry: IphoneCaptureGeometry;
  captured_at_mono_ms: number;
}

interface SessionState {
  session: AdapterSession;
  coreSessionId: string;
  targetId: string;
  udid: string;
  capabilities: CapabilityName[];
  closed: boolean;
  lastEpoch: string | null;
  lastGeometry: IphoneCaptureGeometry | null;
}

type LiveResolveResult = { ok: true; node: RawNode } | { ok: false; outcome: AdapterActOutcome };

type DeliveryState = 'sent' | 'not_sent' | 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCancelledError(error: unknown): boolean {
  return error instanceof AutomationError && error.safe.code === 'CANCELLED';
}

function errorReason(error: unknown, fallback: string): string {
  if (!(error instanceof AutomationError)) return fallback;
  const reason = error.safe.details?.reason;
  return typeof reason === 'string' ? reason : error.safe.code.toLowerCase();
}

function finitePoint(value: unknown): value is { x: number; y: number } {
  if (!isRecord(value)) return false;
  return (
    typeof value.x === 'number' &&
    typeof value.y === 'number' &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y)
  );
}

function isFiniteRect(value: unknown): value is { x: number; y: number; w: number; h: number } {
  if (!isRecord(value)) return false;
  return (
    typeof value.x === 'number' &&
    typeof value.y === 'number' &&
    typeof value.w === 'number' &&
    typeof value.h === 'number' &&
    [value.x, value.y, value.w, value.h].every((item) => Number.isFinite(item)) &&
    value.w > 0 &&
    value.h > 0
  );
}

function textLengthOf(text: string): number {
  return Array.from(text).length;
}

function detectImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

function deliveryState(result: {
  isError?: boolean | undefined;
  structuredContent?: unknown;
}): DeliveryState | null {
  const sc = result.structuredContent;
  if (!isRecord(sc)) return null;
  const delivery = sc.delivery;
  return delivery === 'sent' || delivery === 'not_sent' || delivery === 'unknown' ? delivery : null;
}

function safeStageToken(result: { structuredContent?: unknown }): string | null {
  const sc = result.structuredContent;
  if (!isRecord(sc)) return null;
  const stage = sc.stage;
  if (typeof stage !== 'string') return null;
  const cleaned = stage.replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 32);
  return cleaned.length > 0 ? cleaned : null;
}

function parseDeviceList(result: {
  isError?: boolean | undefined;
  structuredContent?: unknown;
}): IphoneControlDevice[] {
  if (result.isError === true) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 设备列表读取失败', {
      retryable: true,
      details: { reason: 'devices_tool_error' },
    });
  }
  const sc = result.structuredContent;
  if (!isRecord(sc) || !Array.isArray(sc.devices)) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 设备列表响应无效', {
      retryable: true,
      details: { reason: 'invalid_devices_response' },
    });
  }
  const devices: IphoneControlDevice[] = [];
  const seen = new Set<string>();
  for (const raw of sc.devices) {
    if (!isRecord(raw) || typeof raw.udid !== 'string') continue;
    const udid = raw.udid.trim().slice(0, 255);
    if (udid.length === 0 || seen.has(udid)) continue;
    seen.add(udid);
    const name =
      typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim().slice(0, 128) : 'iPhone';
    devices.push({ udid, name });
  }
  return devices;
}

export class IphoneControlAdapter implements AdapterPort {
  private humanizeOverride: boolean | null = null;

  /** 环境配置页切换模拟人工输入后热更新；未设置时沿用启动配置。 */
  updateHumanizeSettings(settings: { humanize: boolean }): void {
    this.humanizeOverride = settings.humanize;
  }

  private humanizeEnabled(): boolean {
    return this.humanizeOverride ?? this.config.humanize;
  }
  readonly adapter_id = IPHONE_CONTROL_ADAPTER_ID;
  readonly kind: TargetKind = 'ios';
  readonly transport: Transport = 'iphone-control';

  private readonly config: ResolvedConfig;
  private readonly logger: LoggerPort;
  private readonly clock: HostPorts['clock'];
  private readonly mcp: IphoneControlMcpClient;
  private readonly redactor = new Redactor({ policyVersion: 'raw-v1' });
  private readonly sessions = new Map<string, SessionState>();
  private readonly closedSessionIds = new Set<string>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private sessionCounter = 0;

  constructor(init: IphoneControlAdapterInit) {
    this.config = init.config;
    this.logger = init.host.logger;
    this.clock = init.host.clock;
    const ic = init.config.targets.iphone_control;
    this.mcp = new IphoneControlMcpClient({
      command: ic.command,
      args: ic.args,
      timeout_ms: ic.default_timeout_ms,
      clock: this.clock,
    });
  }

  private get enabled(): boolean {
    return this.config.targets.iphone_control.enabled;
  }

  private unavailableProbe(
    reason: string,
    probedAt: number,
    message: string,
    retryable = true,
    causeCode?: string,
  ): AdapterProbe {
    // 探测失败也返回结构化 SafeError，确保 auto_targets 能说明渠道为何不可用。
    return {
      adapter_id: IPHONE_CONTROL_ADAPTER_ID,
      kind: 'ios',
      adapter_version: IPHONE_CONTROL_ADAPTER_VERSION,
      available: false,
      unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', message, {
        retryable,
        details: { reason },
        ...(causeCode !== undefined ? { cause_code: causeCode } : {}),
      }).safe,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  private async fetchDevices(ctx: OperationContext, timeoutMs = 0): Promise<IphoneControlDevice[]> {
    // 设备列表是后续目标绑定与健康检查的共同依据；工具错误/畸形结构必须显式失败。
    const result = await this.mcp.callTool(
      'iphone_list_devices',
      {},
      ctx,
      timeoutMs > 0 ? { timeout_ms: timeoutMs } : {},
    );
    return parseDeviceList(result);
  }

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const probedAt = this.clock.wall_now_ms();
    if (this.disposed) {
      return this.unavailableProbe('disposed', probedAt, 'iphone-control 适配器已释放', false);
    }
    if (!this.enabled) {
      // 未启用时不 spawn 任何子进程，保持与其它可选渠道一致的惰性语义。
      return this.unavailableProbe(
        'iphone_control_disabled',
        probedAt,
        'iphone-control 适配器未启用（targets.iphone_control.enabled=false）',
        false,
      );
    }
    if (ctx.signal.aborted) {
      return this.unavailableProbe(
        'probe_cancelled',
        probedAt,
        'iphone-control 探测已取消',
        true,
        'CANCELLED',
      );
    }
    try {
      await this.fetchDevices(ctx, PROBE_TIMEOUT_MS);
      if (ctx.signal.aborted) {
        return this.unavailableProbe(
          'probe_cancelled',
          probedAt,
          'iphone-control 探测已取消',
          true,
          'CANCELLED',
        );
      }
      return {
        adapter_id: IPHONE_CONTROL_ADAPTER_ID,
        kind: 'ios',
        adapter_version: IPHONE_CONTROL_ADAPTER_VERSION,
        available: true,
        capabilities: [...IPHONE_CONTROL_BASE_CAPABILITIES],
        probed_at_ms: probedAt,
        declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
      };
    } catch (error) {
      if (isCancelledError(error) || ctx.signal.aborted) {
        return this.unavailableProbe(
          'probe_cancelled',
          probedAt,
          'iphone-control 探测已取消',
          true,
          'CANCELLED',
        );
      }
      const reason = errorReason(error, 'devices_unavailable');
      this.logger.log('debug', 'iphone_control.probe_unavailable', {
        adapter_id: IPHONE_CONTROL_ADAPTER_ID,
        reason,
      });
      return this.unavailableProbe(
        'devices_unavailable',
        probedAt,
        'iphone-control MCP 服务或当前 Mac daemon 不可用',
        true,
        reason === 'devices_unavailable' ? undefined : reason,
      );
    }
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (!this.enabled || ctx.signal.aborted) return [];
    let devices: IphoneControlDevice[];
    try {
      devices = await this.fetchDevices(ctx);
    } catch (error) {
      // 发现阶段服务不可用按“目标为空”处理，具体原因由 probe/auto_targets 呈现。
      if (!isCancelledError(error)) {
        this.logger.log('debug', 'iphone_control.list_targets_unavailable', {
          adapter_id: IPHONE_CONTROL_ADAPTER_ID,
          reason: errorReason(error, 'devices_unavailable'),
        });
      }
      return [];
    }
    if (ctx.signal.aborted) return [];
    return devices.map((device) => ({
      target_id: `iphone-control-${sha256Hex(device.udid).slice(0, 12)}`,
      kind: 'ios',
      transport: 'iphone-control',
      display_name: `${device.name}（iphone-control）`,
      status: 'ready',
      capabilities: [...IPHONE_CONTROL_BASE_CAPABILITIES],
      scope: { serial: device.udid },
      metadata: {},
    }));
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (!this.enabled) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器未启用', {
        retryable: false,
        details: { reason: 'iphone_control_disabled' },
      });
    }
    if (req.target.kind !== 'ios' || req.target.transport !== 'iphone-control') {
      throw new AutomationError('TARGET_NOT_FOUND', '目标不是 iphone-control iOS 目标', {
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
    // daemon 同一时刻只控制一台设备：不同设备已有会话时拒绝新建，避免设备切换产生串扰。
    for (const existing of this.sessions.values()) {
      if (existing.targetId !== req.target.target_id) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 同时仅支持一个设备会话', {
          retryable: false,
          details: { reason: 'single_device_channel' },
        });
      }
    }
    let devices: IphoneControlDevice[];
    try {
      devices = await this.fetchDevices(ctx);
    } catch (error) {
      if (isCancelledError(error) || ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '会话创建已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 服务不可用，无法创建会话', {
        retryable: true,
        details: { reason: errorReason(error, 'devices_unavailable') },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '会话创建已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    const serial = req.target.scope.serial;
    const requested = typeof serial === 'string' && serial.trim().length > 0 ? serial.trim() : null;
    const selected =
      requested !== null
        ? devices.find((device) => device.udid === requested)
        : devices.length === 1
          ? devices[0]
          : undefined;
    if (selected === undefined) {
      throw new AutomationError('TARGET_NOT_FOUND', 'iphone-control 未发现绑定的 iOS 设备', {
        retryable: false,
        details: { reason: 'device_not_found' },
      });
    }
    if (devices.length > 1) {
      // 多设备时显式选中目标 UDID；选择失败不会建立会话，避免误操作另一台设备。
      let selection: { isError?: boolean | undefined };
      try {
        selection = await this.mcp.callTool('iphone_select_device', { device: selected.udid }, ctx, {
          timeout_ms: SESSION_SELECT_TIMEOUT_MS,
          // 选择设备会改变 daemon 当前设备；传输超时后禁止自动重试，
          // 避免重连后把选中态切到另一台设备导致后续动作落到错误目标。
          mutating: true,
        });
      } catch (error) {
        if (isCancelledError(error) || ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '会话创建已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 选择设备失败', {
          retryable: true,
          details: { reason: errorReason(error, 'device_select_failed') },
        });
      }
      if (selection.isError === true) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 选择设备失败', {
          retryable: true,
          details: { reason: 'device_select_failed' },
        });
      }
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '会话创建已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    this.sessionCounter += 1;
    const token = `${this.clock.mono_now_ms()}:${this.sessionCounter}`;
    const session: AdapterSession = {
      adapter_id: IPHONE_CONTROL_ADAPTER_ID,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: 'ios',
      // 不透明句柄不携带外部 daemon 信息；只有摘要引用用于日志/证据关联。
      opaque: Object.freeze({
        adapter: IPHONE_CONTROL_ADAPTER_ID,
        session_ref: sha256Hex(`${req.session_id}:${selected.udid}`).slice(0, 16),
        token,
      }),
    };
    const state: SessionState = {
      session,
      coreSessionId: req.session_id,
      targetId: req.target.target_id,
      udid: selected.udid,
      capabilities: [...IPHONE_CONTROL_BASE_CAPABILITIES],
      closed: false,
      lastEpoch: null,
      lastGeometry: null,
    };
    this.sessions.set(req.session_id, state);
    this.logger.log('info', 'iphone_control.session_opened', {
      adapter_id: IPHONE_CONTROL_ADAPTER_ID,
      target_id: state.targetId,
      session_id: state.coreSessionId,
    });
    return session;
  }

  async closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    _ctx: OperationContext,
  ): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.session !== session) return;
    state.closed = true;
    this.sessions.delete(session.session_id);
    this.closedSessionIds.add(session.session_id);
    if (this.closedSessionIds.size > 10_000) {
      const first = this.closedSessionIds.values().next().value;
      if (first !== undefined) this.closedSessionIds.delete(first);
    }
    this.logger.log('debug', 'iphone_control.session_closed', {
      adapter_id: IPHONE_CONTROL_ADAPTER_ID,
      target_id: state.targetId,
      session_id: state.coreSessionId,
      reason,
    });
    // iphone-control 的 MCP 会话无服务端会话可销毁；保留共享客户端供其它目标探测复用。
  }

  dispose(): Promise<void> {
    if (this.disposePromise === null) this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const state of this.sessions.values()) {
      state.closed = true;
      this.closedSessionIds.add(state.coreSessionId);
    }
    this.sessions.clear();
    // dispose 只结束本适配器 spawn 的 MCP 子进程，外部 daemon 与设备连接保持原样。
    await this.mcp.dispose();
  }

  private requireSession(session: AdapterSession): SessionState {
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.closed || state.session !== session || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 会话不存在或已关闭', {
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
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 会话不存在或已关闭', {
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
  // Raw observation helpers
  // -------------------------------------------------------------------------

  private async fetchElementsRaw(state: SessionState, ctx: OperationContext): Promise<ParsedIphoneElements> {
    // 传入节点上限，避免默认 150 截断长列表；服务端仍可能标记 truncated，配对时按不完整处理。
    const result = await this.mcp.callTool(
      'iphone_list_elements',
      { filter: '', limit: IPHONE_CONTROL_MAX_NODES },
      ctx,
    );
    if (result.isError !== true && isRecord(result.structuredContent)) {
      const sc = result.structuredContent;
      // result.rs 仅对 elements/scroll/devices 附结构化内容，elements 可能被 then 结果包裹。
      if (sc.type !== undefined && sc.type !== 'elements' && Array.isArray(sc.then)) {
        const nested = sc.then.find((item) => isRecord(item) && item.type === 'elements');
        if (isRecord(nested)) {
          // 仅用于诊断提示；正常 list_elements 不使用 then 包装。
          void nested;
        }
      }
    }
    return parseIphoneElementsResult(result);
  }

  private async fetchScreenshot(state: SessionState, ctx: OperationContext): Promise<ScreenshotData> {
    const result = await this.mcp.callTool('iphone_screenshot', {}, ctx);
    if (result.isError === true) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏失败', {
        retryable: true,
        details: { reason: 'screenshot_tool_error' },
      });
    }
    const content: unknown[] = Array.isArray(result.content) ? result.content : [];
    let encodedRaw: string | null = null;
    for (const block of content) {
      if (isRecord(block) && block['type'] === 'image' && typeof block['data'] === 'string') {
        encodedRaw = block['data'];
        break;
      }
    }
    if (encodedRaw === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏响应缺少图像', {
        retryable: true,
        details: { reason: 'screenshot_image_missing' },
      });
    }
    const encoded = encodedRaw.replace(/\s+/g, '');
    if (
      encoded.length === 0 ||
      encoded.length > MAX_IMAGE_BASE64_CHARS ||
      encoded.length % 4 === 1 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
    ) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏 base64 无效或过大', {
        retryable: true,
        details: {
          reason:
            encoded.length > MAX_IMAGE_BASE64_CHARS ? 'screenshot_too_large' : 'screenshot_base64_invalid',
        },
      });
    }
    const bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏字节无效或过大', {
        retryable: true,
        details: {
          reason: bytes.length > MAX_IMAGE_BYTES ? 'screenshot_too_large' : 'screenshot_bytes_empty',
        },
      });
    }
    const detected = detectImageMime(bytes);
    if (detected === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏图像格式无法识别', {
        retryable: true,
        details: { reason: 'image_format_unsupported' },
      });
    }
    let decoded: { width: number; height: number };
    try {
      decoded = decodeImage(bytes, { maxPixels: MAX_CAPTURE_PIXELS, maxBytes: MAX_IMAGE_BYTES });
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏图像无法解码', {
        retryable: true,
        details: { reason: 'image_invalid' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
    if (decoded.width <= 0 || decoded.height <= 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 截屏尺寸无效', {
        retryable: true,
        details: { reason: 'image_invalid' },
      });
    }
    const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
    let geometry = deriveIphoneGeometry({
      pixels: { width: decoded.width, height: decoded.height },
      structured,
    });
    // 全屏截图理论上不带 region；若服务端返回裁剪区域，拒绝用裁剪图建立动作坐标映射。
    const region = structured.region;
    if (isRecord(region)) {
      const rx = typeof region.x === 'number' ? region.x : 0;
      const ry = typeof region.y === 'number' ? region.y : 0;
      const rw = typeof region.width === 'number' ? region.width : null;
      const rh = typeof region.height === 'number' ? region.height : null;
      const fullScreen =
        rx === 0 &&
        ry === 0 &&
        (rw === null || Math.abs(rw - geometry.point_width) <= 0.5) &&
        (rh === null || Math.abs(rh - geometry.point_height) <= 0.5);
      if (!fullScreen) {
        geometry = { ...geometry, usable: false, action_affine: null, action_bounds: null };
      }
    }
    return {
      bytes,
      mime: detected,
      width: decoded.width,
      height: decoded.height,
      geometry,
      captured_at_mono_ms: this.clock.mono_now_ms(),
    };
  }

  private buildStructure(
    state: SessionState,
    parsed: ParsedIphoneElements,
    geometry: IphoneCaptureGeometry,
    seq: number,
  ): RawStructure {
    void state;
    return buildIphoneStructure({ capture_seq: seq, geometry, parsed });
  }

  private async ensureGeometry(state: SessionState, ctx: OperationContext): Promise<IphoneCaptureGeometry> {
    if (state.lastGeometry !== null) return state.lastGeometry;
    const shot = await this.fetchScreenshot(state, ctx);
    state.lastGeometry = shot.geometry;
    return shot.geometry;
  }

  async getCoordinateModel(
    session: AdapterSession,
    framePath: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel> {
    const state = this.requireSession(session);
    if (framePath.length !== 1 || framePath[0] !== 'main') {
      throw new AutomationError('ELEMENT_NOT_FOUND', 'iphone-control 仅支持主 frame', {
        retryable: false,
        details: { reason: 'frame_not_found' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', '坐标模型读取已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    try {
      const geometry = await this.ensureGeometry(state, ctx);
      const epoch = state.lastEpoch ?? session.session_id;
      return buildIphoneCoordinateModel({ epoch, framePath: ['main'], geometry });
    } catch (error) {
      if (isCancelledError(error)) throw error;
      // 首次读取几何失败时向上返回结构化错误，不能伪造一个空的坐标模型。
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法读取 iphone-control 屏幕几何', {
        retryable: true,
        details: { reason: 'geometry_unavailable' },
      });
    }
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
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
      // 非配对快速采样用于智能等待/预览：截图与元素列表并行发起，减少串行 MCP 往返。
      const [shot, parsed] = await Promise.all([
        req.need.image ? this.fetchScreenshot(state, ctx) : Promise.resolve(null),
        req.need.structure ? this.fetchElementsRaw(state, ctx) : Promise.resolve(null),
      ]);
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const geometry = shot !== null ? shot.geometry : await this.ensureGeometry(state, ctx);
      state.lastGeometry = geometry;
      const capturedAt = Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms());
      const structure = parsed !== null ? this.buildStructure(state, parsed, geometry, req.seq) : null;
      const model = buildIphoneCoordinateModel({ epoch: req.epoch, framePath: ['main'], geometry });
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
        pair: iphoneUnverifiedProof('unsupported'),
        coordinate_model: model,
        captured_at_mono_ms: capturedAt,
        diagnostics: {
          adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedAtMono),
          attempts: 1,
          pair_retries: 0,
        },
      };
    }

    // 配对前先确保有几何，使 pre 指纹使用截图前的几何状态，几何变化才能由 token 检出。
    await this.ensureGeometry(state, ctx);
    const maxSpanMs = this.config.frame.pair_max_span_ms;
    const maxAttempts = maxIphonePairAttempts(true);
    let attempts = 0;
    let lastImage: RawImage | null = null;
    let lastStructure: RawStructure | null = null;
    let lastModel: CoordinateModel | null = null;
    let lastPair = iphoneUnverifiedProof('unsupported');
    let lastCapturedAtMono = startedAtMono;
    let failureReason: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      if (attempt > 1 && ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', '采集已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const preGeometry = state.lastGeometry!;
      const preToken = iphoneGeometryDigest(preGeometry);
      let preFingerprint: string | null;
      let deliveredFingerprint: string | null;
      let postFingerprint: string | null;
      let shot: ScreenshotData | null;
      let geometry: IphoneCaptureGeometry;
      let structure: RawStructure | null;
      const pairStartedAt = this.clock.mono_now_ms();
      try {
        // 1) pre 元素树：使用截图前的几何，任何旋转/尺寸变化都会体现在 post 几何 token。
        const preParsed = await this.fetchElementsRaw(state, ctx);
        const preStructure = this.buildStructure(state, preParsed, preGeometry, req.seq);
        preFingerprint = this.redactor.rawFingerprint(preStructure);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        // 2) 截图：更新当前几何，delivered 结构必须与图像使用同一 capture space。
        shot = await this.fetchScreenshot(state, ctx);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        geometry = shot.geometry;
        state.lastGeometry = geometry;
        // 3) delivered 元素树：失败时不交付半成品配对。
        const deliveredParsed = await this.fetchElementsRaw(state, ctx);
        structure = this.buildStructure(state, deliveredParsed, geometry, req.seq);
        deliveredFingerprint = this.redactor.rawFingerprint(structure);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        // 4) post 元素树：只有 pre/delivered/post 指纹与几何 token 均一致才允许 verified。
        const postParsed = await this.fetchElementsRaw(state, ctx);
        const postStructure = this.buildStructure(state, postParsed, geometry, req.seq);
        postFingerprint = this.redactor.rawFingerprint(postStructure);
      } catch (error) {
        if (isCancelledError(error) || ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', '采集已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        // 单次配对被中断/失败时保留诊断原因并交给下一 attempt；两次都失败则在末尾抛出。
        failureReason = errorReason(error, 'pair_capture_failed');
        if (error instanceof AutomationError) {
          this.logger.log('debug', 'iphone_control.capture_attempt_failed', {
            adapter_id: IPHONE_CONTROL_ADAPTER_ID,
            target_id: state.targetId,
            attempt,
            reason: failureReason,
          });
        }
        if (attempt === maxAttempts) {
          if (lastImage === null && lastStructure === null) {
            if (error instanceof AutomationError && error.safe.code !== 'ADAPTER_UNAVAILABLE') throw error;
            throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 配对采集失败', {
              retryable: true,
              details: { reason: failureReason },
            });
          }
          break;
        }
        continue;
      }
      const capturedAt = Math.max(req.started_at_mono_ms ?? 0, this.clock.mono_now_ms());
      const postToken = iphoneGeometryDigest(geometry);
      const pair = evaluateIphonePairProof(
        {
          pre_token: preToken,
          post_token: postToken,
          pre_raw_fingerprint: preFingerprint,
          post_raw_fingerprint: postFingerprint,
          delivered_raw_fingerprint: deliveredFingerprint,
          span_ms: Math.max(0, capturedAt - pairStartedAt),
        },
        {
          max_span_ms: maxSpanMs,
          captured_at_mono_ms: capturedAt,
          incomplete:
            shot === null ||
            structure === null ||
            deliveredFingerprint === null ||
            preFingerprint === null ||
            postFingerprint === null ||
            structure.truncated !== undefined,
        },
      );
      const model = buildIphoneCoordinateModel({ epoch: req.epoch, framePath: ['main'], geometry });
      const image: RawImage = {
        bytes: shot.bytes,
        mime: shot.mime,
        width: shot.width,
        height: shot.height,
        capture_seq: req.seq,
        captured_at_mono_ms: capturedAt,
        space: model.capture_space,
        sha256: sha256(shot.bytes),
      };
      lastImage = image;
      lastStructure = structure;
      lastModel = model;
      lastPair = pair;
      lastCapturedAtMono = capturedAt;
      if (pair.kind === 'verified') break;
      // 配对未通过（token/hash/span）时继续下一轮；下一轮会重新做完整三次读取。
      if (attempt === maxAttempts) break;
    }
    if (lastImage === null || lastStructure === null || lastModel === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 配对采集失败', {
        retryable: true,
        details: { reason: failureReason ?? 'capture_failed' },
      });
    }
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image: lastImage,
      structure: lastStructure,
      pair: lastPair,
      coordinate_model: lastModel,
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

  /** 调用写工具：只在确定未派发的显式工具拒绝时返回 not_applied，其余不确定情况返回 unknown。 */
  private async invokeMutation(
    tool: string,
    args: Record<string, unknown>,
    ctx: OperationContext,
    detail: SafeActionDetail,
    options: { rejectCode?: ErrorCode; rejectMessage?: string; rejectReason?: string } = {},
  ): Promise<AdapterActOutcome> {
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    let result: Awaited<ReturnType<IphoneControlMcpClient['callTool']>>;
    try {
      result = await this.mcp.callTool(tool, args, ctx, { mutating: true });
    } catch (error) {
      // 写调用没有自动重试；传输超时/取消后可能已到达设备，只有确定未派发才是 not_applied。
      return this.uncertainOutcome(
        '动作派发结果不确定',
        isCancelledError(error) || ctx.signal.aborted ? 'dispatch_cancelled' : 'dispatch_uncertain',
      );
    }
    const delivery = deliveryState(result);
    if (result.isError === true) {
      // 工具报告已发送或未知投递时绝不能当作未执行重放；只有 not_sent/无标记才视为拒绝。
      if (delivery === 'sent' || delivery === 'unknown') {
        return this.uncertainOutcome('设备动作结果不确定', `delivery_${delivery}`);
      }
      const stage = safeStageToken(result);
      return this.notApplied(
        options.rejectCode ?? 'ADAPTER_UNAVAILABLE',
        options.rejectMessage ?? '设备拒绝了动作',
        {
          reason: options.rejectReason ?? 'tool_rejected',
          ...(stage !== null ? { stage } : {}),
        },
      );
    }
    if (delivery === 'not_sent') {
      // 工具虽无 isError 但明确告知未派发（如输入预检失败），不能记为 applied。
      return this.notApplied(
        options.rejectCode ?? 'ADAPTER_UNAVAILABLE',
        options.rejectMessage ?? '设备拒绝了动作',
        { reason: options.rejectReason ?? 'tool_not_sent' },
      );
    }
    return { outcome: 'applied', detail };
  }

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    try {
      return await this.actInner(cmd, ctx);
    } catch (error) {
      if (error instanceof AutomationError) {
        // actInner 只会在派发任何输入前抛出 AutomationError。
        return { outcome: 'not_applied', error: error.safe };
      }
      this.logger.log('debug', 'iphone_control.act_failed', {
        adapter_id: IPHONE_CONTROL_ADAPTER_ID,
        action: cmd.action,
        reason: 'internal_error',
      });
      return this.uncertainOutcome('动作执行结果不确定', 'adapter_internal_error');
    }
  }

  private async actInner(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    if (this.disposed) {
      return this.notApplied(
        'ADAPTER_UNAVAILABLE',
        'iphone-control 适配器已释放',
        { reason: 'disposed' },
        false,
      );
    }
    const state = this.sessions.get(cmd.session_id);
    if (state === undefined || state.closed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'iphone-control 会话不存在或已关闭', {
        reason: 'session_not_found',
      });
    }
    if (state.targetId !== cmd.target_id) {
      return this.notApplied('STALE_REF', '动作目标与当前会话不一致', { reason: 'target_mismatch' });
    }
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    state.lastEpoch = cmd.epoch ?? state.lastEpoch;
    const action = cmd.action;
    const caps = state.capabilities;

    // ---- 无副作用预检（在任何 MCP/截图调用前完成）----
    switch (action) {
      case 'install':
      case 'uninstall':
      case 'navigate':
      case 'switch_context':
      case 'back':
        // iphone-control 无安装/卸载/导航/返回工具；不声明这些能力也不伪造支持。
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
      case 'home':
        if (!caps.includes('key_events')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iphone-control 会话未声明 key_events 能力', {
            reason: 'capability_not_supported',
            capability: 'key_events',
          });
        }
        break;
      case 'click': {
        if (!caps.includes('input')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iphone-control 会话未声明 input 能力', {
            reason: 'capability_not_supported',
            capability: 'input',
          });
        }
        const button = cmd.params.button ?? 'left';
        if (button !== 'left') {
          return this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 仅支持左键点击', {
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
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iphone-control 会话未声明 gesture 能力', {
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
          return this.notApplied('INPUT_UNSUPPORTED', '当前 iphone-control 会话未声明文本输入能力', {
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
        if (action === 'set_text' && cmd.target.kind !== 'element') {
          return this.notApplied('INVALID_ARGUMENT', 'set_text 需要元素目标', {
            reason: 'set_text_requires_element',
          });
        }
        if (action === 'input' && cmd.target.kind !== 'element' && cmd.target.kind !== 'focus') {
          return this.notApplied('INVALID_ARGUMENT', 'input 需要元素目标或已有焦点', {
            reason: 'input_target_invalid',
          });
        }
        break;
      }
      case 'key': {
        if (!caps.includes('key_events')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iphone-control 会话未声明 key_events 能力', {
            reason: 'key_events_not_supported',
          });
        }
        const key = cmd.params.key;
        if (typeof key !== 'string' || !ALL_KEYS.has(key) || !SUPPORTED_KEYS.has(key)) {
          // iphone-control 仅提供 submit(enter) 与 volume 按钮；delete/tab/escape 等明确拒绝。
          return typeof key === 'string' && ALL_KEYS.has(key)
            ? this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持该按键', {
                reason: 'key_not_supported',
                key,
              })
            : this.notApplied('INVALID_ARGUMENT', 'key 参数非法', { reason: 'invalid_key' });
        }
        break;
      }
      case 'launch': {
        if (!caps.includes('launch')) {
          return this.notApplied('CAPABILITY_UNSUPPORTED', '当前 iphone-control 会话未声明 launch 能力', {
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
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }

    // 坐标/元素类动作必须重新截图确认当前几何，防止旋转后继续使用旧 capture 坐标。
    const needsGeometry =
      action === 'click' ||
      action === 'swipe' ||
      ((action === 'input' || action === 'set_text') && cmd.target.kind === 'element');
    let geometry: IphoneCaptureGeometry | null = state.lastGeometry;
    if (needsGeometry) {
      let fresh: ScreenshotData;
      try {
        fresh = await this.fetchScreenshot(state, ctx);
      } catch (error) {
        if (isCancelledError(error)) {
          return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
        }
        if (error instanceof AutomationError) {
          return { outcome: 'not_applied', error: error.safe };
        }
        throw error;
      }
      if (ctx.signal.aborted) {
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      geometry = fresh.geometry;
      state.lastGeometry = geometry;
      const candidateModel = buildIphoneCoordinateModel({
        epoch: cmd.epoch,
        framePath: ['main'],
        geometry,
      });
      if (!cmd.frame_independent && candidateModel.geometry_digest !== cmd.expected_geometry_digest) {
        this.logger.log('debug', 'iphone_control.act_stale_geometry', {
          adapter_id: IPHONE_CONTROL_ADAPTER_ID,
          action,
          reason: 'geometry_changed',
        });
        return this.notApplied('STALE_REF', '屏幕几何已变化，旧坐标不可继续使用', {
          reason: 'geometry_changed',
        });
      }
      if (
        (action === 'click' || action === 'swipe') &&
        (!geometry.usable || geometry.action_affine === null || geometry.action_bounds === null)
      ) {
        return this.notApplied(
          'COORDINATE_UNAVAILABLE',
          '当前 iphone-control 坐标系无法唯一映射到 point 坐标',
          {
            reason: 'coordinate_mapping_unavailable',
          },
        );
      }
    }

    switch (action) {
      case 'click':
        return this.actClick(state, cmd, ctx, geometry!);
      case 'swipe':
        return this.actSwipe(state, cmd, ctx, geometry!);
      case 'input':
      case 'set_text':
        return this.actText(state, cmd, ctx, geometry, action);
      case 'key':
        return this.actKey(cmd, ctx);
      case 'home':
        return this.invokeMutation(
          'iphone_press_button',
          { button: 'home' },
          ctx,
          { button: 'home' },
          { rejectReason: 'home_rejected', rejectMessage: '设备拒绝了 Home 按键' },
        );
      case 'launch':
        return this.actLaunch(cmd, ctx);
      default:
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }
  }

  private async liveResolve(
    state: SessionState,
    ctx: OperationContext,
    target: ActionCommandDispatch['target'],
    requirement: 'click' | 'input' | 'set_text',
    geometry: IphoneCaptureGeometry | null,
  ): Promise<LiveResolveResult> {
    const fail = (
      code: ErrorCode,
      message: string,
      details?: Record<string, SafeDetail>,
    ): LiveResolveResult => ({ ok: false, outcome: this.notApplied(code, message, details) });
    if (geometry === null) {
      return fail('COORDINATE_UNAVAILABLE', '屏幕几何不可用，无法复核元素位置', {
        reason: 'geometry_unavailable',
      });
    }
    const locator: Locator | undefined = target.locator;
    if (locator === undefined) {
      return fail('STALE_REF', '元素目标缺少 locator', { reason: 'locator_missing' });
    }
    if (locator.type === 'ref') {
      return fail('STALE_REF', 'ref 不能直接用于 iphone-control 实时复核', {
        reason: 'ref_not_live_resolvable',
      });
    }
    if (locator.type === 'point') {
      return fail('STALE_REF', '元素目标不能是点定位器', { reason: 'locator_invalid' });
    }
    if (locator.type === 'css') {
      return fail('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持 CSS 定位器', {
        reason: 'locator_not_supported',
      });
    }
    const framePath = target.frame_path;
    if (framePath !== undefined && (framePath.length !== 1 || framePath[0] !== 'main')) {
      return fail('ELEMENT_NOT_FOUND', 'iphone-control 仅有主 frame', { reason: 'frame_not_found' });
    }
    const captured = target.bounds_capture;
    if (!isFiniteRect(captured)) {
      return fail('STALE_REF', '元素目标缺少有效 bounds_capture', { reason: 'bounds_missing' });
    }
    if (ctx.signal.aborted) {
      return fail('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    let structure: RawStructure;
    try {
      const parsed = await this.fetchElementsRaw(state, ctx);
      if (ctx.signal.aborted) {
        return fail('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      structure = this.buildStructure(state, parsed, geometry, 0);
    } catch (error) {
      if (isCancelledError(error)) {
        return fail('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      return fail('ADAPTER_UNAVAILABLE', '实时界面元素读取失败', {
        reason: errorReason(error, 'live_elements_failed'),
      });
    }
    const matches = findIphoneNodes(structure.nodes, locator);
    if (matches.length === 0) {
      return fail('ELEMENT_NOT_FOUND', '当前界面未找到匹配元素', { reason: 'not_found' });
    }
    const visible = matches.filter((node) => node.visible);
    if (visible.length === 0) {
      return fail('ELEMENT_NOT_FOUND', '匹配元素当前不可见', { reason: 'not_visible' });
    }
    const interactive = visible.filter((node) => (requirement === 'click' ? node.clickable : node.inputable));
    if (interactive.length === 0) {
      return fail('ELEMENT_NOT_FOUND', '匹配元素当前不可交互', { reason: 'not_interactive' });
    }
    if (interactive.length > 1) {
      return fail('ELEMENT_NOT_FOUND', '定位器在当前界面匹配到多个可交互元素', {
        reason: 'ambiguous_match',
        match_count: interactive.length,
      });
    }
    const node = interactive[0]!;
    // 与 WDA 相同的容差策略：max(1px, 10% 快照短边)，超出即拒绝旧引用，防止点到移动后的控件。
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

  private async actClick(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: IphoneCaptureGeometry,
  ): Promise<AdapterActOutcome> {
    const target = cmd.target;
    const count = cmd.params.count === 2 ? 2 : 1;
    let capturePoint: { x: number; y: number };
    if (target.kind === 'point') {
      const locator = target.locator;
      if (!locator || locator.type !== 'point' || !finitePoint(locator)) {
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
    const mapped = mapIphoneCapturePointToPoint(geometry, capturePoint);
    if (mapped === null) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '动作坐标超出可映射范围', {
        reason: 'action_point_out_of_bounds',
      });
    }
    return this.invokeMutation(
      'iphone_tap',
      { x: mapped.x, y: mapped.y, count },
      ctx,
      { count, pointer: 'touch' },
      { rejectReason: 'action_rejected', rejectMessage: '设备拒绝了点击动作' },
    );
  }

  private async actSwipe(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: IphoneCaptureGeometry,
  ): Promise<AdapterActOutcome> {
    void state;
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
    const mappedFrom = mapIphoneCapturePointToPoint(geometry, from);
    const mappedTo = mapIphoneCapturePointToPoint(geometry, to);
    if (mappedFrom === null || mappedTo === null) {
      return this.notApplied('COORDINATE_UNAVAILABLE', 'swipe 坐标超出可映射范围', {
        reason: 'action_point_out_of_bounds',
      });
    }
    return this.invokeMutation(
      'iphone_swipe',
      {
        from_x: mappedFrom.x,
        from_y: mappedFrom.y,
        to_x: mappedTo.x,
        to_y: mappedTo.y,
        // 核心 duration_ms 限制 50..5000，换算为 iphone_swipe 的 seconds 并保留毫秒精度。
        seconds: roundIphoneGeometryNumber(durationMs / 1000, 3),
      },
      ctx,
      { duration_ms: durationMs, pointer: 'touch' },
      { rejectReason: 'action_rejected', rejectMessage: '设备拒绝了滑动手势' },
    );
  }

  private async actText(
    state: SessionState,
    cmd: ActionCommandDispatch,
    ctx: OperationContext,
    geometry: IphoneCaptureGeometry | null,
    mode: 'input' | 'set_text',
  ): Promise<AdapterActOutcome> {
    const text = cmd.params.text as string;
    const textLength = textLengthOf(text);
    let mappedTarget: { x: number; y: number } | null = null;
    if (cmd.target.kind === 'element') {
      const live = await this.liveResolve(state, ctx, cmd.target, mode, geometry);
      if (!live.ok) return live.outcome;
      if (geometry === null) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '屏幕几何不可用，无法聚焦输入元素', {
          reason: 'geometry_unavailable',
        });
      }
      const center = this.humanizeEnabled()
        ? humanizeClickPoint(live.node.bounds, {
            seed: humanizeSeed(cmd.cmd_id, 'input-focus', cmd.target.node_id ?? ''),
            screen: { width: geometry.width, height: geometry.height },
          })
        : {
            x: live.node.bounds.x + live.node.bounds.w / 2,
            y: live.node.bounds.y + live.node.bounds.h / 2,
          };
      mappedTarget = mapIphoneCapturePointToPoint(geometry, center);
      if (mappedTarget === null) {
        return this.notApplied('COORDINATE_UNAVAILABLE', '输入元素中心超出可映射范围', {
          reason: 'action_point_out_of_bounds',
        });
      }
    } else if (mode === 'set_text' || cmd.target.kind !== 'focus') {
      return this.notApplied(
        'INVALID_ARGUMENT',
        mode === 'set_text' ? 'set_text 需要元素目标' : 'input 需要元素目标或已有焦点',
        { reason: mode === 'set_text' ? 'set_text_requires_element' : 'input_target_invalid' },
      );
    }
    // iphone_type_text 只能输入当前焦点控件：元素目标先点击聚焦，失败或不确定时绝不继续输入。
    if (mappedTarget !== null) {
      const tap = await this.invokeMutation(
        'iphone_tap',
        { x: mappedTarget.x, y: mappedTarget.y, count: 1 },
        ctx,
        { count: 1, pointer: 'touch' },
        { rejectReason: 'focus_rejected', rejectMessage: '设备拒绝了输入聚焦点击' },
      );
      if (tap.outcome !== 'applied') return tap;
    }
    const outcome = await this.invokeMutation(
      'iphone_type_text',
      // 输入内容一律按敏感处理：iphone-control 会照常输入，但不在其任务记录/控制台回显。
      { text, replace: mode === 'set_text', submit: false, secret: true },
      ctx,
      { text_length: textLength },
      {
        rejectCode: 'INPUT_UNSUPPORTED',
        rejectMessage: '设备拒绝了文本输入',
        rejectReason: 'text_input_rejected',
      },
    );
    // 已点击聚焦后 type_text 返回明确拒绝：UI 已发生聚焦副作用，不应伪装成完全未执行。
    if (outcome.outcome === 'not_applied' && mappedTarget !== null) {
      return this.uncertainOutcome('元素聚焦后文本输入未确认', 'text_input_not_confirmed_after_focus');
    }
    return outcome;
  }

  private async actKey(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    const key = cmd.params.key as string;
    if (key === 'enter') {
      // press Enter = submit 当前焦点控件，不发送任何文本内容。
      return this.invokeMutation(
        'iphone_type_text',
        { text: '', replace: false, submit: true, secret: true },
        ctx,
        { key: 'enter' },
        {
          rejectCode: 'INPUT_UNSUPPORTED',
          rejectMessage: '设备拒绝了回车键',
          rejectReason: 'enter_rejected',
        },
      );
    }
    if (key === 'volume_up' || key === 'volume_down') {
      return this.invokeMutation(
        'iphone_press_button',
        { button: key },
        ctx,
        { key },
        { rejectReason: 'key_rejected', rejectMessage: '设备拒绝了音量键' },
      );
    }
    return this.notApplied('CAPABILITY_UNSUPPORTED', 'iphone-control 通道不支持该按键', {
      reason: 'key_not_supported',
      key,
    });
  }

  private async actLaunch(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    const pkg = cmd.params.package as string;
    return this.invokeMutation(
      'iphone_launch_app',
      { app: pkg },
      ctx,
      { package: pkg },
      { rejectReason: 'launch_failed', rejectMessage: '设备未接受 launch_app' },
    );
  }

  // -------------------------------------------------------------------------
  // Metrics / health
  // -------------------------------------------------------------------------

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    const state = this.sessions.get(req.session_id);
    if (state === undefined || state.closed || this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 会话不存在或已关闭', {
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
    // iphone-control MCP 当前未暴露电池/进程指标接口；明确返回 unavailable，不伪造数值。
    return { captured_at_ms: capturedAt, items: [], unavailable };
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.clock.wall_now_ms();
    const base = (available: boolean, connected: boolean, detail: string): AdapterHealth => ({
      available,
      connected,
      detail,
      sampled_at_ms: sampledAt,
    });
    if (this.disposed) return base(false, false, 'disposed');
    if (!this.enabled) return base(false, false, 'iphone_control_disabled');
    const state = this.sessions.get(session.session_id);
    if (state === undefined || state.session !== session || state.closed) {
      const closed = state?.closed === true || this.closedSessionIds.has(session.session_id);
      return base(true, false, closed ? 'session_closed' : 'session_not_found');
    }
    if (ctx.signal.aborted) return base(true, false, 'cancelled');
    try {
      const devices = await this.fetchDevices(ctx, HEALTH_TIMEOUT_MS);
      return devices.some((device) => device.udid === state.udid)
        ? base(true, true, 'ready')
        : base(true, false, 'device_not_found');
    } catch (error) {
      // 健康检查绝不抛出；只返回短安全 reason token，避免泄漏服务端原始文本。
      return base(true, false, `status_failed:${errorReason(error, 'devices_unavailable')}`);
    }
  }
}

export function createIphoneControlAdapter(config: ResolvedConfig, host: HostPorts): IphoneControlAdapter {
  return new IphoneControlAdapter({ config, host });
}
