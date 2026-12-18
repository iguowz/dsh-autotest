import type { ResolvedConfig } from '../../contracts/config.js';
import { AutomationError, isAutomationError } from '../../contracts/errors.js';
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
  TargetDescriptor,
  TargetKind,
  Transport,
} from '../../contracts/types.js';
import type { HostPorts } from '../../ports/core.js';
import { sha256, sha256Hex } from '../../core/canonical.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { Redactor } from '../../core/redactor.js';
import { MAX_CAPTURE_PIXELS } from '../../contracts/constants.js';
import { imageDimensions } from '../../core/image-codec.js';
import { UIAUTOMATOR_DEFAULT_MAX_NODES, buildUiAutomatorStructure } from '../adb/ui-xml.js';
import { uiautodevTreeToXml } from './tree.js';
import { collectCompanionAdbMetrics } from './adb-metrics.js';

export const UIAUTODEV_ADAPTER_ID = 'uiautodev-http';
export const UIAUTODEV_ADAPTER_VERSION = 'uiautodev-http-0.1.0';
const CAPTURE_SPACE = 'uiautodev.device_px';
const LOCAL_SPACE = 'uiautodev.local_px';
const TOUCH_SPACE = 'uiautodev.touch';
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const IDENTITY_AFFINE = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } as const;

const UIAUTODEV_CAPABILITIES: readonly CapabilityName[] = [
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

const SUPPORTED_KEY_NAMES = new Set(['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down']);
const VALID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

interface Geometry {
  width: number;
  height: number;
}

interface UiautodevDevice {
  id?: unknown;
  platform?: unknown;
  props?: Record<string, unknown>;
  disabled?: unknown;
  occupancy?: unknown;
}

type TreeBackend = 'a11y' | 'uiautomator' | 'yadb';
/** uiautodev 服务端按 platform 区分 Android / iOS / HarmonyOS 驱动；三者的操作与采集 API 一致。 */
type UiautodevPlatform = 'android' | 'ios' | 'harmony';
const UIAUTODEV_PLATFORMS: readonly UiautodevPlatform[] = ['android', 'ios', 'harmony'];

function targetKindForPlatform(platform: UiautodevPlatform): TargetKind {
  if (platform === 'ios') return 'ios';
  if (platform === 'harmony') return 'harmony';
  return 'android';
}

function platformLabel(platform: UiautodevPlatform): string {
  if (platform === 'ios') return 'iOS';
  if (platform === 'harmony') return 'HarmonyOS';
  return 'Android';
}

interface SessionState {
  session: AdapterSession;
  deviceId: string;
  platform: UiautodevPlatform;
  /** 同机 ADB 补充只读指标时使用的真实序列号；缺失时退回 deviceId，命令失败仅标 unavailable。 */
  serial: string;
  targetId: string;
  geometry: Geometry;
  foregroundPackage: string | null;
  lastEpoch: string | null;
  /** 当前会话使用的 Android 树后端；auto 首选 yadb，失败后固定回退 a11y。 */
  treeBackend: TreeBackend;
  closed: boolean;
}

function endpointLabel(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'uiautodev';
  }
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

export class UIAutodevAdapter {
  readonly adapter_id = UIAUTODEV_ADAPTER_ID;
  readonly kind: TargetKind = 'android';
  readonly transport: Transport = 'uiautodev';

  private readonly config: ResolvedConfig;
  private readonly host: HostPorts;
  private readonly clock;
  private baseUrl: string;
  private readonly redactor = new Redactor({ policyVersion: 'raw-v1' });
  private readonly sessions = new Map<string, SessionState>();
  private readonly closedSessionIds = new Set<string>();
  private disposed = false;
  private tokenPromise: Promise<string | null> | null = null;
  private cookie: string | null = null;
  private readonly presence = new Map<string, boolean>();

  constructor(options: { config: ResolvedConfig; host: HostPorts }) {
    this.config = options.config;
    this.host = options.host;
    this.clock = options.host.clock;
    this.baseUrl = `${options.config.targets.uiautodev.endpoint.replace(/\/+$/, '')}/api/v1`;
  }
  /** 环境配置热更新：切换 endpoint 并清理旧 cookie/占用缓存，下一次探测重新校验目标。 */
  updateEndpointSettings(settings: { uiautodev_endpoint: string }): void {
    this.baseUrl = `${settings.uiautodev_endpoint.replace(/\/+$/, '')}/api/v1`;
    this.cookie = null;
    this.presence.clear();
    this.tokenPromise = null;
  }

  private timeoutMs(ctx: OperationContext): number {
    const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
    if (remaining <= 0) {
      throw new AutomationError('ACTION_TIMEOUT', 'uiautodev 请求超过截止时间', {
        retryable: true,
        details: { reason: 'deadline_exceeded' },
      });
    }
    return Math.max(1, Math.min(this.config.targets.uiautodev.default_timeout_ms, remaining));
  }

  private async authHeaders(): Promise<Record<string, string>> {
    // Cache the in-flight promise, not a boolean flag: concurrent first
    // requests (discovery platforms, openSession preflight) must all await the
    // same secret resolution instead of sending unauthenticated requests.
    this.tokenPromise ??= this.host.secrets
      .get('uiautodev.token')
      .then((token) => (typeof token === 'string' && token.length > 0 ? token : null))
      .catch(() => null);
    const token = await this.tokenPromise;
    return token !== null ? { authorization: `Bearer ${token}` } : {};
  }

  private async requestData<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    apiPath: string,
    body: Record<string, unknown> | undefined,
    ctx: OperationContext,
  ): Promise<T> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', 'uiautodev 请求已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    const timeout = this.timeoutMs(ctx);
    let response;
    try {
      response = await this.host.process.httpFetch({
        url: `${this.baseUrl}${apiPath}`,
        method,
        headers: {
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(await this.authHeaders()),
          ...(this.cookie !== null ? { cookie: this.cookie } : {}),
        },
        ...(body !== undefined ? { body: UTF8_ENCODER.encode(JSON.stringify(body)) } : {}),
        signal: ctx.signal,
        timeout_ms: timeout,
      });
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', 'uiautodev 请求已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const name = error instanceof Error ? error.name : 'unknown';
      const timeoutLike = name === 'AbortError' || name === 'TimeoutError';
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 服务不可达', {
        retryable: true,
        details: { reason: timeoutLike ? 'uiautodev_timeout' : 'uiautodev_unreachable' },
        cause_code: name,
      });
    }
    // uiautodev uses an anonymous `ua_sid` cookie to tie presence/session
    // ownership to the caller when no API token is configured. Keep the first
    // cookie and send it on every later request; otherwise each request would
    // look like a different anonymous user and could not hold control.
    for (const [key, value] of Object.entries(response.headers)) {
      if (key.toLowerCase() !== 'set-cookie') continue;
      const match = /ua_sid=[^;,\s]+/.exec(value);
      if (match) this.cookie = match[0];
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 请求失败', {
        retryable: true,
        details: { reason: 'uiautodev_http_status', status: response.status },
        cause_code: `http_${response.status}`,
      });
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(UTF8_DECODER.decode(response.body));
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 返回无法解析的响应', {
        retryable: true,
        details: { reason: 'uiautodev_invalid_response' },
      });
    }
    if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 返回格式非法', {
        retryable: true,
        details: { reason: 'uiautodev_invalid_response' },
      });
    }
    const record = envelope as Record<string, unknown>;
    if (typeof record.code === 'number' && record.code !== 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 返回错误状态', {
        retryable: true,
        details: { reason: 'uiautodev_error', code: record.code },
      });
    }
    return record.data as T;
  }

  private unavailableProbe(reason: string, probedAt: number, cause?: string): AdapterProbe {
    return {
      adapter_id: UIAUTODEV_ADAPTER_ID,
      kind: 'android',
      adapter_version: UIAUTODEV_ADAPTER_VERSION,
      available: false,
      unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 服务不可用', {
        retryable: true,
        details: { reason },
        ...(cause !== undefined ? { cause_code: cause } : {}),
      }).safe,
      capabilities: [],
      probed_at_ms: probedAt,
    };
  }

  async probe(ctx: OperationContext): Promise<AdapterProbe> {
    const probedAt = this.clock.wall_now_ms();
    if (this.disposed) return this.unavailableProbe('disposed', probedAt);
    try {
      await this.requestData('GET', '/config', undefined, ctx);
      return {
        adapter_id: UIAUTODEV_ADAPTER_ID,
        kind: 'android',
        adapter_version: UIAUTODEV_ADAPTER_VERSION,
        available: true,
        capabilities: [...UIAUTODEV_CAPABILITIES],
        probed_at_ms: probedAt,
        declared_limits: { serialized_ops: true, max_image_pixels: MAX_CAPTURE_PIXELS },
      };
    } catch (error) {
      const auto = isAutomationError(error) ? error : null;
      const reason =
        auto !== null && typeof auto.safe.details?.reason === 'string'
          ? auto.safe.details.reason
          : 'uiautodev_unreachable';
      return this.unavailableProbe(
        reason,
        probedAt,
        auto !== null ? auto.safe.code : error instanceof Error ? error.name : undefined,
      );
    }
  }

  private async listPlatformDevices(
    platform: UiautodevPlatform,
    ctx: OperationContext,
  ): Promise<UiautodevDevice[]> {
    const data = await this.requestData<unknown>('GET', `/devices?platform=${platform}`, undefined, ctx);
    return Array.isArray(data) ? (data as UiautodevDevice[]) : [];
  }

  async listTargets(ctx: OperationContext): Promise<TargetDescriptor[]> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    const found: Array<{ platform: UiautodevPlatform; device: UiautodevDevice }> = [];
    const failures: unknown[] = [];
    // 三个平台设备列表互不依赖，并行请求减少完整 API 往返；旧版 uiautodev
    // 不支持 harmony 过滤时会返回错误，按单平台不可用跳过，不影响其它渠道。
    const platformResults = await Promise.all(
      UIAUTODEV_PLATFORMS.map(async (platform) => {
        try {
          return { platform, devices: await this.listPlatformDevices(platform, ctx) };
        } catch (error) {
          failures.push(error);
          return { platform, devices: [] as UiautodevDevice[] };
        }
      }),
    );
    for (const { platform, devices } of platformResults) {
      for (const device of devices) found.push({ platform, device });
    }
    if (failures.length === UIAUTODEV_PLATFORMS.length) {
      throw failures[1] instanceof AutomationError
        ? failures[1]
        : new AutomationError('ADAPTER_UNAVAILABLE', '无法枚举 uiautodev 设备', {
            retryable: true,
            details: { reason: 'uiautodev_list_failed' },
          });
    }
    const targets = await Promise.all(
      found.map(async ({ platform, device }): Promise<TargetDescriptor | null> => {
        const deviceId = typeof device.id === 'string' ? device.id : '';
        if (deviceId.length === 0) return null;
        const kind = targetKindForPlatform(platform);
        const props =
          device.props !== null && typeof device.props === 'object' && !Array.isArray(device.props)
            ? (device.props as Record<string, unknown>)
            : {};
        const serial =
          typeof props.serial === 'string' && props.serial.length > 0
            ? props.serial
            : typeof props.udid === 'string' && props.udid.length > 0
              ? props.udid
              : deviceId;
        const disabled = device.disabled === true;
        // uiautodev 的 props.model 是设备上报的型号；只保留安全字符串，
        // 供工作台卡片显示，不用于定位/授权。
        const model =
          typeof props.model === 'string' && props.model.length > 0 && props.model.length <= 128
            ? props.model
            : typeof props.product === 'string' && props.product.length > 0 && props.product.length <= 128
              ? props.product
              : undefined;
        const descriptor: TargetDescriptor = {
          target_id: `uiautodev-${deviceId}`,
          kind,
          transport: 'uiautodev',
          display_name: `uiautodev ${platformLabel(platform)} 设备`,
          status: disabled ? 'unavailable' : 'ready',
          capabilities: disabled ? [] : [...UIAUTODEV_CAPABILITIES],
          scope: { serial },
          endpoint_hint: endpointLabel(this.config.targets.uiautodev.endpoint),
          metadata: model !== undefined ? { model } : {},
        };
        if (disabled) {
          descriptor.unavailable_reason = new AutomationError(
            'ADAPTER_UNAVAILABLE',
            'uiautodev 设备已被禁用',
            {
              retryable: false,
              details: { reason: 'uiautodev_device_disabled' },
            },
          ).safe;
        } else {
          // Attach policy reads the current foreground package from scope; never
          // fabricate a package when uiautodev cannot report it.
          // 列表接口通常只带 serial；并行读取设备详情补型号供卡片展示，
          // 详情失败不影响发现/前台包读取。
          const detailPromise =
            model === undefined
              ? this.requestData<Record<string, unknown>>(
                  'GET',
                  `/devices/${encodeURIComponent(deviceId)}`,
                  undefined,
                  ctx,
                ).catch(() => null)
              : Promise.resolve(null);
          try {
            const [current, detail] = await Promise.all([
              this.requestData<Record<string, unknown>>(
                'GET',
                `/devices/${encodeURIComponent(deviceId)}/apps/current`,
                undefined,
                ctx,
              ),
              detailPromise,
            ]);
            const appId = typeof current?.app_id === 'string' ? current.app_id : '';
            const metadata: NonNullable<TargetDescriptor['metadata']> = {
              ...(descriptor.metadata ?? {}),
            };
            if (appId.length > 0) {
              descriptor.scope.package = appId;
              descriptor.scope.app = appId;
              metadata.package = appId;
            }
            if (model === undefined && detail !== null) {
              const detailProps =
                detail.props !== null && typeof detail.props === 'object' && !Array.isArray(detail.props)
                  ? (detail.props as Record<string, unknown>)
                  : {};
              const detailModel =
                typeof detailProps.model === 'string' && detailProps.model.length > 0
                  ? detailProps.model
                  : typeof detailProps.product === 'string' && detailProps.product.length > 0
                    ? detailProps.product
                    : undefined;
              if (detailModel !== undefined && detailModel.length <= 128) {
                metadata.model = detailModel;
              }
            }
            descriptor.metadata = metadata;
          } catch (error) {
            if (ctx.signal.aborted) {
              throw error instanceof AutomationError
                ? error
                : new AutomationError('CANCELLED', '设备枚举已取消', { retryable: false });
            }
          }
        }
        return descriptor;
      }),
    );
    return targets.filter((descriptor): descriptor is TargetDescriptor => descriptor !== null);
  }

  private requireSession(session: AdapterSession): SessionState {
    const state = this.sessions.get(session.session_id);
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (!state || state.closed || state.session.session_id !== session.session_id) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 会话不存在或已关闭', {
        retryable: true,
        details: { reason: 'session_not_found' },
      });
    }
    return state;
  }

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 适配器已释放', {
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
    if (
      req.target.transport !== 'uiautodev' ||
      (req.target.kind !== 'android' && req.target.kind !== 'ios' && req.target.kind !== 'harmony')
    ) {
      throw new AutomationError(
        'INVALID_ARGUMENT',
        'UIAutodevAdapter 只接受 uiautodev android/ios/harmony 目标',
        {
          retryable: false,
          details: { reason: 'target_kind_mismatch' },
        },
      );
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
    const deviceId = req.target.target_id.startsWith('uiautodev-')
      ? req.target.target_id.slice('uiautodev-'.length)
      : '';
    if (deviceId.length === 0) {
      throw new AutomationError('TARGET_NOT_FOUND', 'uiautodev 目标 ID 非法', {
        retryable: false,
        details: { reason: 'invalid_target_id' },
      });
    }
    // 设备元数据校验与几何/前台读取是三个互不依赖的只读 GET：提前并行
    // 启动后两者，减少 openSession 一次服务端 HTTP 往返（真机约 45ms）。
    const geometryResultPromise = this.fetchGeometry(deviceId, ctx).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const currentPromise = this.requestData<Record<string, unknown>>(
      'GET',
      `/devices/${encodeURIComponent(deviceId)}/apps/current`,
      undefined,
      ctx,
    ).catch(() => null);
    let device: UiautodevDevice;
    try {
      device = await this.requestData<UiautodevDevice>(
        'GET',
        `/devices/${encodeURIComponent(deviceId)}`,
        undefined,
        ctx,
      );
    } catch (error) {
      throw error instanceof AutomationError
        ? error
        : new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 设备不可用', {
            retryable: true,
            details: { reason: 'uiautodev_device_unavailable' },
          });
    }
    if (device.disabled === true) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 设备已被禁用', {
        retryable: false,
        details: { reason: 'uiautodev_device_disabled' },
      });
    }
    const platform: UiautodevPlatform =
      req.target.kind === 'ios' ? 'ios' : req.target.kind === 'harmony' ? 'harmony' : 'android';
    // 几何失败仍向上抛出（与原 try/catch 一致）；前台失败已在启动时降级为 null。
    const [geometryResult, current] = await Promise.all([geometryResultPromise, currentPromise]);
    if (!geometryResult.ok) throw geometryResult.error;
    const geometry = geometryResult.value;
    let foregroundPackage: string | null = null;
    if (typeof current?.app_id === 'string' && current.app_id.length > 0) {
      foregroundPackage = current.app_id;
    }
    const session: AdapterSession = {
      adapter_id: UIAUTODEV_ADAPTER_ID,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: req.target.kind,
      opaque: { device_id: deviceId, platform },
    };
    this.sessions.set(req.session_id, {
      session,
      deviceId,
      platform,
      serial:
        typeof req.target.scope.serial === 'string' && req.target.scope.serial.length > 0
          ? req.target.scope.serial
          : deviceId,
      targetId: req.target.target_id,
      geometry,
      foregroundPackage,
      lastEpoch: null,
      treeBackend:
        this.config.targets.uiautodev.backend === 'auto' ? 'yadb' : this.config.targets.uiautodev.backend,
      closed: false,
    });
    return session;
  }

  async closeSession(
    session: AdapterSession,
    _reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    ctx: OperationContext,
  ): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (!state || state.session.session_id !== session.session_id) return;
    state.closed = true;
    this.sessions.delete(session.session_id);
    this.closedSessionIds.add(session.session_id);
    if (this.presence.get(session.session_id) === true) {
      this.presence.delete(session.session_id);
      if (!ctx.signal.aborted) {
        try {
          await this.requestData(
            'DELETE',
            `/devices/${encodeURIComponent(state.deviceId)}/presence`,
            undefined,
            ctx,
          );
        } catch {
          // Best effort: the server also reaps stale presence after idle_timeout.
        }
      }
    }
  }

  async getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]> {
    if (ctx.signal.aborted || this.disposed) return [];
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || state.session.session_id !== session.session_id) return [];
    return [...UIAUTODEV_CAPABILITIES];
  }

  private async fetchGeometry(deviceId: string, ctx: OperationContext): Promise<Geometry> {
    const data = await this.requestData<Record<string, unknown>>(
      'GET',
      `/devices/${encodeURIComponent(deviceId)}/window/size`,
      undefined,
      ctx,
    );
    const width = positiveInt(data?.width);
    const height = positiveInt(data?.height);
    if (width === null || height === null) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 返回的屏幕尺寸非法', {
        retryable: true,
        details: { reason: 'uiautodev_invalid_geometry' },
      });
    }
    return { width, height };
  }

  private buildCoordinateModel(epoch: string, framePath: FramePath, geometry: Geometry): CoordinateModel {
    const digest = sha256(
      JSON.stringify({
        space: CAPTURE_SPACE,
        width: geometry.width,
        height: geometry.height,
        rotation: 0,
        dpr: 1,
      }),
    );
    return {
      model_id: `uiautodev-cm-${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
      epoch,
      frame_path: [...framePath],
      capture_space: {
        space_id: CAPTURE_SPACE,
        unit: 'px',
        origin: 'top_left',
        width: geometry.width,
        height: geometry.height,
        device_pixel_ratio: 1,
        rotation: 0,
        epoch,
        geometry_digest: digest,
      },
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
      throw new AutomationError('ELEMENT_NOT_FOUND', 'uiautodev 仅支持主 frame', {
        retryable: false,
        details: { reason: 'frame_not_found' },
      });
    }
    try {
      state.geometry = await this.fetchGeometry(state.deviceId, ctx);
    } catch (error) {
      if (ctx.signal.aborted || isAutomationError(error)) {
        if (isAutomationError(error) && error.safe.code === 'CANCELLED') throw error;
      }
      // Fall back to the last captured geometry when the metadata endpoint is
      // temporarily unavailable; capture itself will refresh it again.
    }
    const epoch = state.lastEpoch ?? session.session_id;
    return this.buildCoordinateModel(epoch, ['main'], state.geometry);
  }

  private async fetchTree(
    state: SessionState,
    ctx: OperationContext,
  ): Promise<{ tree: unknown; token: string }> {
    const fetchWith = async (backend: TreeBackend | null): Promise<unknown> =>
      this.requestData<unknown>(
        'GET',
        `/devices/${encodeURIComponent(state.deviceId)}/uitree${backend !== null ? `?backend=${encodeURIComponent(backend)}` : ''}`,
        undefined,
        ctx,
      );
    let tree: unknown;
    if (state.platform !== 'android') {
      // iOS 的 uiautodev 接口不接受 backend 查询参数。
      tree = await fetchWith(null);
    } else {
      try {
        tree = await fetchWith(state.treeBackend);
      } catch (error) {
        const configured = this.config.targets.uiautodev.backend;
        // auto 模式下本次会话首次使用 yadb；设备/服务不支持时只回退一次到
        // a11y 并固定，避免每次采集重复失败或重复尝试造成额外延迟。
        // 显式配置 a11y/uiautomator/yadb 时严格保留用户指定后端，不静默切换。
        if (configured !== 'auto' || state.treeBackend !== 'yadb') throw error;
        state.treeBackend = 'a11y';
        tree = await fetchWith('a11y');
      }
    }
    return { tree, token: sha256Hex(JSON.stringify(tree ?? null)) };
  }

  private buildStructure(
    state: SessionState,
    tree: unknown,
    seq: number,
    geometry: Geometry,
    foregroundApp: string,
  ): RawStructure {
    // HarmonyOS 的 uitree 使用 description/visible 等属性名，按平台归一化为共享
    // UiAutomator 结构；Android/iOS 保持既有字段不变。
    const xml = uiautodevTreeToXml(tree, state.platform);
    return buildUiAutomatorStructure(xml, {
      capture_seq: seq,
      foreground_app: foregroundApp,
      orientation: 0,
      width: geometry.width,
      height: geometry.height,
      max_nodes: UIAUTOMATOR_DEFAULT_MAX_NODES,
    });
  }

  private async foregroundApp(state: SessionState, ctx: OperationContext): Promise<string> {
    try {
      const current = await this.requestData<Record<string, unknown>>(
        'GET',
        `/devices/${encodeURIComponent(state.deviceId)}/apps/current`,
        undefined,
        ctx,
      );
      if (typeof current?.app_id === 'string' && current.app_id.length > 0) {
        state.foregroundPackage = current.app_id;
        return current.app_id;
      }
    } catch {
      // Fall through to a fail-closed sentinel; never reuse a stale package.
    }
    return 'unknown:uiautodev_foreground_unavailable';
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    const state = this.sessions.get(req.session_id);
    if (this.disposed || !state || state.closed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 会话不存在或已关闭', {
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
    // 屏幕元数据、前台应用与第一份树互不依赖，并行请求可减少慢速 a11y
    // 设备上的固定串行延迟（真机实测单个接口 0.15~2.5s）。
    const geometryPromise = (async () => {
      try {
        state.geometry = await this.fetchGeometry(state.deviceId, ctx);
      } catch (error) {
        if (state.geometry.width <= 0 || state.geometry.height <= 0) {
          throw error instanceof AutomationError
            ? error
            : new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 屏幕几何不可用', {
                retryable: true,
                details: { reason: 'geometry_unavailable' },
              });
        }
      }
      return state.geometry;
    })();
    const foregroundPromise = this.foregroundApp(state, ctx);
    const preTreePromise: Promise<{ tree: unknown; token: string } | null> = req.need.structure
      ? this.fetchTree(state, ctx)
      : Promise.resolve(null);
    const [geometry, preTree, foreground] = await Promise.all([
      geometryPromise,
      preTreePromise,
      foregroundPromise,
    ]);
    let preFp: string | null = null;
    let structure: RawStructure | null = null;
    if (preTree !== null) {
      structure = this.buildStructure(state, preTree.tree, req.seq, geometry, foreground);
      preFp = this.redactor.rawFingerprint(structure);
    }

    const takeImage = async (): Promise<RawCapture['image']> => {
      const base64 = await this.requestData<string>(
        'GET',
        `/devices/${encodeURIComponent(state.deviceId)}/screenshot`,
        undefined,
        ctx,
      );
      if (typeof base64 !== 'string' || base64.length === 0) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 截图为空', {
          retryable: true,
          details: { reason: 'screenshot_empty' },
        });
      }
      // Node Buffer is already a Uint8Array; use it directly instead of copying.
      const bytes = asUint8ArrayView(Buffer.from(base64, 'base64'));
      const dims = imageDimensions(bytes);
      if (!dims) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 截图格式非法', {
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
        capture_seq: req.seq,
        captured_at_mono_ms: this.clock.mono_now_ms(),
        space: this.buildCoordinateModel(req.epoch, ['main'], geometry).capture_space,
        sha256: sha256(bytes),
      };
    };

    let image = null as RawCapture['image'];
    let post: { tree: unknown; token: string } | null = null;
    let pair: CapturePairProof = { kind: 'unverified', reason: 'unsupported' };
    if (req.need.pair && preTree !== null) {
      // 先完成 pre 树再启动截图与 post 树；两者并行只缩短收尾等待，图标仍
      // 由 pre/post 两个相同 token 的树夹住。任何一方变化都会使证明失效。
      const [shot, postResult] = await Promise.all([
        req.need.image ? takeImage() : Promise.resolve(null),
        this.fetchTree(state, ctx),
      ]);
      image = shot;
      post = postResult;
    } else if (req.need.image) {
      image = await takeImage();
    }
    if (req.need.pair && preTree !== null && preFp !== null && post !== null) {
      const span = Math.max(0, this.clock.mono_now_ms() - startedMono);
      // fetchTree.token 是完整树 JSON 的 sha256；token 相同即树字节相同，
      // buildStructure(seq/geometry/foreground 均相同) 与 rawFingerprint
      // 必然相同。直接复用 preFp，跳过第二次 XML/结构解析与指纹计算。
      if (preTree.token !== post.token) {
        pair = { kind: 'unverified', reason: 'token_changed' };
      } else if (span > this.config.frame.pair_max_span_ms) {
        pair = { kind: 'unverified', reason: 'span_exceeded' };
      } else {
        pair = {
          kind: 'verified',
          pre_token: preTree.token,
          post_token: post.token,
          pre_raw_fingerprint: preFp,
          post_raw_fingerprint: preFp,
          delivered_raw_fingerprint: preFp,
          captured_at_mono_ms: this.clock.mono_now_ms(),
          span_ms: span,
          verifier: 'uiautomator-redump',
        };
      }
    }
    const model = this.buildCoordinateModel(req.epoch, ['main'], geometry);
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image,
      structure,
      pair,
      coordinate_model: model,
      captured_at_mono_ms: this.clock.mono_now_ms(),
      diagnostics: {
        adapter_ms: Math.max(0, this.clock.mono_now_ms() - startedMono),
        attempts: 1,
        pair_retries: 0,
      },
    };
  }

  private notApplied(
    code: import('../../contracts/errors.js').ErrorCode,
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

  private async performAction(
    action: string,
    apiPath: string,
    body: Record<string, unknown> | undefined,
    ctx: OperationContext,
    hadSideEffect: boolean,
  ): Promise<AdapterActOutcome | null> {
    if (ctx.signal.aborted) {
      return hadSideEffect
        ? this.uncertain(action, 'cancelled_mid_dispatch')
        : this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    try {
      await this.requestData('POST', apiPath, body, ctx);
      return null;
    } catch (error) {
      const auto = isAutomationError(error) ? error : null;
      const status = typeof auto?.safe.details?.status === 'number' ? auto.safe.details.status : 0;
      const reason = typeof auto?.safe.details?.reason === 'string' ? auto.safe.details.reason : '';
      const remoteCode = typeof auto?.safe.details?.code === 'number' ? auto.safe.details.code : 0;
      if (hadSideEffect) return this.uncertain(action, 'uiautodev_request_failed');
      // 4xx HTTP 与 HTTP 200 里的业务错误 envelope 都表示服务端明确拒绝、
      // 动作未落盘；无前置副作用时应判 not_applied，而网络超时/5xx 仍不确定。
      if ((status >= 400 && status < 500) || reason === 'uiautodev_error') {
        return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautodev 拒绝了动作', {
          reason: 'uiautodev_rejected',
          ...(status !== 0 ? { status } : {}),
          ...(remoteCode !== 0 ? { remote_code: remoteCode } : {}),
        });
      }
      if (auto?.safe.code === 'CANCELLED')
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      return this.uncertain(action, 'uiautodev_request_failed');
    }
  }

  private centerOfTarget(cmd: ActionCommandDispatch): { x: number; y: number } | null {
    if (cmd.target.kind === 'point') {
      const locator = cmd.target.locator;
      if (locator && locator.type === 'point' && Number.isFinite(locator.x) && Number.isFinite(locator.y)) {
        return { x: Math.floor(locator.x), y: Math.floor(locator.y) };
      }
      return null;
    }
    const bounds = cmd.target.bounds_capture;
    if (!bounds || bounds.w <= 0 || bounds.h <= 0) return null;
    return {
      x: Math.floor(bounds.x + bounds.w / 2),
      y: Math.floor(bounds.y + bounds.h / 2),
    };
  }

  private inBounds(point: { x: number; y: number }, geometry: Geometry): boolean {
    return point.x >= 0 && point.y >= 0 && point.x < geometry.width && point.y < geometry.height;
  }

  private async tap(
    state: SessionState,
    point: { x: number; y: number },
    count: number,
    geometry: Geometry,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome | null> {
    if (!this.inBounds(point, geometry)) {
      return this.notApplied('COORDINATE_UNAVAILABLE', '点击坐标超出当前捕获空间', {
        reason: 'point_out_of_bounds',
      });
    }
    for (let index = 0; index < count; index += 1) {
      const outcome = await this.performAction(
        'click',
        `/devices/${encodeURIComponent(state.deviceId)}/actions/tap`,
        { x: point.x, y: point.y, screenWidth: geometry.width, screenHeight: geometry.height },
        ctx,
        index > 0,
      );
      if (outcome !== null) return outcome;
    }
    return null;
  }

  private async ensureControl(state: SessionState, ctx: OperationContext): Promise<AdapterActOutcome | null> {
    if (ctx.signal.aborted) {
      return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
    }
    try {
      const occupancy = await this.requestData<Record<string, unknown>>(
        'PUT',
        `/devices/${encodeURIComponent(state.deviceId)}/presence`,
        { mode: 'control', takeover: true },
        ctx,
      );
      if (
        occupancy !== null &&
        typeof occupancy === 'object' &&
        (occupancy.mine === false || (typeof occupancy.state === 'string' && occupancy.state !== 'mine'))
      ) {
        return this.notApplied('PERMISSION_DENIED', 'uiautodev 设备控制占用被拒绝', {
          reason: 'uiautodev_presence_denied',
        });
      }
      this.presence.set(state.session.session_id, true);
      return null;
    } catch (error) {
      const auto = isAutomationError(error) ? error : null;
      const status = typeof auto?.safe.details?.status === 'number' ? auto.safe.details.status : 0;
      const remoteCode = typeof auto?.safe.details?.code === 'number' ? auto.safe.details.code : 0;
      if (status === 403 || status === 409 || remoteCode === 403 || remoteCode === 409) {
        return this.notApplied('PERMISSION_DENIED', 'uiautodev 设备控制占用被拒绝', {
          reason: 'uiautodev_presence_denied',
          ...(status !== 0 ? { status } : {}),
          ...(remoteCode !== 0 ? { remote_code: remoteCode } : {}),
        });
      }
      if (auto?.safe.code === 'CANCELLED') {
        return this.notApplied('CANCELLED', '动作在派发前已取消', { reason: 'cancelled_before_dispatch' });
      }
      return this.notApplied(
        'ADAPTER_UNAVAILABLE',
        '无法取得 uiautodev 设备控制占用',
        { reason: 'uiautodev_presence_unavailable' },
        true,
      );
    }
  }

  async act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome> {
    if (this.disposed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautodev 适配器已释放', { reason: 'disposed' });
    }
    const state = this.sessions.get(cmd.session_id);
    if (!state || state.closed) {
      return this.notApplied('ADAPTER_UNAVAILABLE', 'uiautodev 会话不存在或已关闭', {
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
      return this.notApplied('CAPABILITY_UNSUPPORTED', 'uiautodev 通道不支持该动作', {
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
      if (typeof key !== 'string' || !SUPPORTED_KEY_NAMES.has(key)) {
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

    // 几何与前台可用性是动作派发前两项独立只读校验，先并行启动；
    // 几何失败/摘要失配/取消仍按原错误返回，不派发任何写请求。
    const foregroundPromise = this.requestData<Record<string, unknown>>(
      'GET',
      `/devices/${encodeURIComponent(state.deviceId)}/apps/current`,
      undefined,
      ctx,
    ).catch(() => null);
    let geometry: Geometry;
    try {
      geometry = await this.fetchGeometry(state.deviceId, ctx);
      state.geometry = geometry;
    } catch (error) {
      await foregroundPromise;
      return this.notApplied(
        'ADAPTER_UNAVAILABLE',
        'uiautodev 屏幕几何不可用',
        { reason: 'geometry_unavailable' },
        true,
      );
    }
    const expected = this.buildCoordinateModel(cmd.epoch, ['main'], geometry);
    // 帧绑定动作仍要求与发布帧几何一致；租约绑定的手动控制只依赖上面的
    // 实时几何，不因预览帧失效或同时有新帧发布而拒绝，但坐标仍按实时宽高校验。
    if (!cmd.frame_independent && expected.geometry_digest !== cmd.expected_geometry_digest) {
      return this.notApplied('STALE_REF', '屏幕几何已变化，旧坐标不可继续使用', {
        reason: 'geometry_changed',
      });
    }
    const current = await foregroundPromise;
    const observedForeground: string | null =
      typeof current?.app_id === 'string' && current.app_id.length > 0 ? current.app_id : null;
    const foregroundUnavailable = observedForeground === null || observedForeground.startsWith('unknown:');
    const foreground = foregroundUnavailable ? null : observedForeground;
    // iOS bundle id 使用 ios 终端策略；Android 与 HarmonyOS 的包名共用 android 终端策略。
    const safetyTerminal = state.session.kind === 'ios' ? 'ios' : 'android';
    if (cmd.frame_independent) {
      // 租约直控不要求与旧帧的前台包相等，但仍对会操作应用内容的动作
      // 校验实时前台包是否在 allowed_packages 中；Home/返回作为系统导航
      // 保留逃逸能力，让用户能从其他应用返回已授权应用。
      if (action !== 'home' && action !== 'back') {
        if (foreground === null) {
          return this.notApplied(
            'ADAPTER_UNAVAILABLE',
            '无法确认 uiautodev 当前前台应用，已拒绝无帧直控',
            { reason: 'foreground_unavailable' },
            true,
          );
        }
        if (!runtimeSafetyFor(this.config).isPackageAllowed(safetyTerminal, foreground)) {
          return this.notApplied(
            'PERMISSION_DENIED',
            `当前前台包 ${foreground} 不在 allowed_packages 白名单内`,
            { reason: 'package_not_allowed', package: foreground },
            false,
          );
        }
      }
    } else {
      if (foreground === null) {
        return this.notApplied('ADAPTER_UNAVAILABLE', '无法确认 uiautodev 前台应用', {
          reason: 'foreground_unavailable',
        });
      }
      // 帧绑定动作仍要求实时前台与发布帧时的前台一致，避免旧引用误用。
      if (state.foregroundPackage !== null && state.foregroundPackage !== foreground) {
        return this.notApplied('STALE_REF', '前台应用已变化，旧帧不再有效', { reason: 'foreground_changed' });
      }
    }
    if (foreground !== null) state.foregroundPackage = foreground;

    const controlError = await this.ensureControl(state, ctx);
    if (controlError !== null) return controlError;

    switch (action) {
      case 'click': {
        const point = this.centerOfTarget(cmd);
        if (!point) {
          return this.notApplied('COORDINATE_UNAVAILABLE', '缺少有效的点击目标', { reason: 'point_missing' });
        }
        const error = await this.tap(state, point, clickCount, geometry, ctx);
        return error ?? { outcome: 'applied', detail: { count: clickCount } };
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
        const error = await this.performAction(
          'swipe',
          `/devices/${encodeURIComponent(state.deviceId)}/actions/swipe`,
          {
            x1: p1.x,
            y1: p1.y,
            x2: p2.x,
            y2: p2.y,
            durationMs: duration,
            screenWidth: geometry.width,
            screenHeight: geometry.height,
          },
          ctx,
          false,
        );
        return error ?? { outcome: 'applied', detail: {} };
      }
      case 'key':
      case 'home':
      case 'back': {
        const key = action === 'home' ? 'home' : action === 'back' ? 'back' : String(cmd.params.key);
        const error = await this.performAction(
          action,
          `/devices/${encodeURIComponent(state.deviceId)}/actions/press_key`,
          { key },
          ctx,
          false,
        );
        return error ?? { outcome: 'applied', detail: action === 'key' ? { key } : {} };
      }
      case 'launch': {
        const pkg = String(cmd.params.package);
        const rawActivity = typeof cmd.params.activity === 'string' ? cmd.params.activity : undefined;
        // ActionService normalizes Android activity names to `pkg/.Activity`;
        // uiautodev's /apps/:app_id/start expects just `.Activity` for the same package.
        const activity =
          rawActivity !== undefined && rawActivity.startsWith(`${pkg}/`)
            ? rawActivity.slice(pkg.length + 1)
            : rawActivity;
        const error = await this.performAction(
          'launch',
          `/devices/${encodeURIComponent(state.deviceId)}/apps/${encodeURIComponent(pkg)}/start`,
          activity !== undefined ? { activity } : {},
          ctx,
          false,
        );
        return error ?? { outcome: 'applied', detail: { package: pkg } };
      }
      case 'input':
      case 'set_text': {
        const text = String(cmd.params.text);
        const elementTarget = cmd.target.kind === 'element';
        const point = elementTarget ? this.centerOfTarget(cmd) : null;
        if (elementTarget && !point) {
          return this.notApplied('COORDINATE_UNAVAILABLE', '缺少有效的输入目标坐标', {
            reason: 'point_missing',
          });
        }
        let hadSideEffect = false;
        if (point !== null) {
          const error = await this.tap(state, point, 1, geometry, ctx);
          if (error !== null) return error;
          hadSideEffect = true;
        }
        if (action === 'set_text') {
          const clearError = await this.performAction(
            action,
            `/devices/${encodeURIComponent(state.deviceId)}/actions/clear_text`,
            undefined,
            ctx,
            hadSideEffect,
          );
          if (clearError !== null) return clearError;
          hadSideEffect = true;
        }
        if (action === 'input' || text.length > 0) {
          const error = await this.performAction(
            action,
            `/devices/${encodeURIComponent(state.deviceId)}/actions/input_text`,
            { text },
            ctx,
            hadSideEffect,
          );
          if (error !== null) return error;
        }
        return { outcome: 'applied', detail: { text_length: [...text].length } };
      }
      default:
        return this.notApplied('CAPABILITY_UNSUPPORTED', 'uiautodev 通道不支持该动作', {
          reason: 'action_not_supported',
          action: String(action),
        });
    }
  }

  async metrics(req: MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch> {
    const state = this.sessions.get(req.session_id);
    if (this.disposed || state === undefined || state.closed || state.platform !== 'android') {
      return { captured_at_ms: this.clock.wall_now_ms(), items: [], unavailable: ['uiautodev_metrics'] };
    }
    let foreground = state.foregroundPackage;
    if (foreground === null) {
      // 不额外发起设备写操作；只读当前前台应用包，用于 meminfo/cpuinfo 采样定位。
      const current = await this.requestData<Record<string, unknown>>(
        'GET',
        `/devices/${encodeURIComponent(state.deviceId)}/apps/current`,
        undefined,
        ctx,
      ).catch(() => null);
      if (typeof current?.app_id === 'string' && VALID_PACKAGE.test(current.app_id)) {
        foreground = current.app_id;
        state.foregroundPackage = foreground;
      }
    }
    return collectCompanionAdbMetrics(
      {
        host: this.host,
        config: this.config,
        clock: this.clock,
        serial: state.serial,
        foregroundPackage: foreground,
      },
      ctx,
    );
  }

  async health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth> {
    const sampledAt = this.clock.wall_now_ms();
    const state = this.sessions.get(session.session_id);
    if (!state || state.closed || this.disposed) {
      return { available: false, connected: false, sampled_at_ms: sampledAt, detail: 'session_unavailable' };
    }
    try {
      const device = await this.requestData<UiautodevDevice>(
        'GET',
        `/devices/${encodeURIComponent(state.deviceId)}`,
        undefined,
        ctx,
      );
      const ok = device?.disabled !== true;
      return {
        available: ok,
        connected: ok,
        sampled_at_ms: sampledAt,
        ...(ok ? {} : { detail: 'uiautodev_device_disabled' }),
      };
    } catch {
      return {
        available: false,
        connected: false,
        sampled_at_ms: sampledAt,
        detail: 'uiautodev_unreachable',
      };
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // 主动释放仍然持有的 control presence，避免插件卸载/适配器释放后设备
    // 在 uiautodev 的 take-over TTL 内一直对人工操作显示只读；失败由服务端
    // 空闲过期兜底，不阻断 dispose。
    const devicesToRelease = new Set<string>();
    for (const state of this.sessions.values()) {
      if (this.presence.get(state.session.session_id) === true) {
        devicesToRelease.add(state.deviceId);
      }
    }
    if (devicesToRelease.size > 0) {
      const ctx: OperationContext = {
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: this.clock.mono_now_ms() + 1_500 },
        trace: { principal_id: 'uiautodev-adapter', request_id: 'dispose' },
      };
      // 多设备 presence 释放互不依赖，并行减少插件卸载/释放延迟；每个
      // DELETE 仍是 best-effort，失败由服务端空闲过期兜底，不阻断 dispose。
      await Promise.all(
        [...devicesToRelease].map(async (deviceId) => {
          try {
            await this.requestData(
              'DELETE',
              `/devices/${encodeURIComponent(deviceId)}/presence`,
              undefined,
              ctx,
            );
          } catch {
            // best effort; server reaps stale presence after its idle timeout.
          }
        }),
      );
    }
    this.disposed = true;
    for (const state of this.sessions.values()) {
      state.closed = true;
      this.closedSessionIds.add(state.session.session_id);
    }
    this.sessions.clear();
    this.presence.clear();
  }
}
