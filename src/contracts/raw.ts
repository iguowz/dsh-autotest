import type {
  Affine2D,
  CapabilityName,
  ElementLocator,
  Epoch,
  FramePath,
  Locator,
  Rect,
  SessionId,
  TargetDescriptor,
  TargetId,
  TargetKind,
  TargetScope,
  Transport,
} from './types.js';
import type { SafeError } from './errors.js';

export interface CaptureSpace {
  space_id: string;
  unit: 'px';
  origin: 'top_left';
  width: number;
  height: number;
  device_pixel_ratio: number;
  rotation: 0 | 90 | 180 | 270;
  epoch: Epoch;
  geometry_digest: string;
}

export interface CoordinateModel {
  model_id: string;
  epoch: Epoch;
  frame_path: FramePath;
  capture_space: CaptureSpace;
  local_space: { space_id: string; unit: 'px'; frame_path: FramePath };
  local_to_capture: Affine2D;
  capture_to_local: Affine2D;
  action_spaces: Array<{
    name: 'adb.touch' | 'pw.mouse' | 'pw.keyboard' | 'cdp.input' | 'wda.pointer' | 'iphone.points';
    space_id: string;
    capture_to_action: Affine2D;
    bounds?: { width: number; height: number };
  }>;
  geometry_digest: string;
}

export interface RawImage {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  capture_seq: number;
  captured_at_mono_ms: number;
  space: CaptureSpace;
  sha256: string;
}

export interface RawNode {
  node_id: string;
  parent_id?: string;
  frame_path: FramePath;
  role: string;
  text?: string;
  name?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  css_path?: string;
  xpath?: string;
  bounds: Rect;
  bounds_local?: Rect;
  enabled: boolean;
  visible: boolean;
  clickable: boolean;
  inputable: boolean;
  sensitive: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  attributes?: Record<string, string>;
  locator?: ElementLocator;
}

export interface RawStructure {
  backend: 'uiautomator' | 'dom-aria' | 'cdp-dom' | 'wda' | 'iphone-control';
  structure_schema_version: '1';
  nodes: RawNode[];
  frames: Array<{ frame_path: FramePath; url?: string; title?: string; name?: string; bounds: Rect }>;
  facts: {
    foreground_app?: string;
    url?: string;
    orientation?: 0 | 90 | 180 | 270;
    device_pixel_ratio?: number;
    [key: string]: unknown;
  };
  capture_seq: number;
  raw_sha256: string;
  truncated?: { nodes?: boolean };
}

export interface SnapshotNode extends RawNode {
  locator: ElementLocator;
}

export type CapturePairProof =
  | { kind: 'atomic'; snapshot_token: string; captured_at_mono_ms: number; span_ms: number }
  | {
      kind: 'verified';
      pre_token: string;
      post_token: string;
      pre_raw_fingerprint: string;
      post_raw_fingerprint: string;
      delivered_raw_fingerprint: string;
      captured_at_mono_ms: number;
      span_ms: number;
      verifier:
        | 'dom-recheck'
        | 'uiautomator-redump'
        | 'cdp-dom-recheck'
        | 'wda-source-redump'
        | 'iphone-control-redump';
    }
  | { kind: 'unverified'; reason: 'token_changed' | 'hash_changed' | 'span_exceeded' | 'unsupported' };

export interface RawCapture {
  session_id: SessionId;
  epoch: Epoch;
  seq: number;
  image: RawImage | null;
  structure: RawStructure | null;
  pair: CapturePairProof;
  coordinate_model: CoordinateModel;
  captured_at_mono_ms: number;
  normalized?: NormalizedStructure;
  diagnostics?: { adapter_ms: number; attempts: number; pair_retries: number };
}

export interface NormalizedStructure {
  backend: RawStructure['backend'];
  structure_schema_version: '1';
  nodes: SnapshotNode[];
  frames: RawStructure['frames'];
  facts: RawStructure['facts'];
  capture_seq: number;
  raw_fingerprint: string;
  truncated: boolean;
}

export interface CaptureRequest {
  session_id: SessionId;
  epoch: Epoch;
  seq: number;
  need: { image: boolean; structure: boolean; pair: boolean };
  quiet_ms: number;
  started_at_mono_ms?: number;
  /** 本次采集是否由动作后立即补采（requestLiveObservation）触发的快速样本。 */
  fast_live?: boolean;
}

export interface OpenSessionRequest {
  target: TargetDescriptor;
  session_id: SessionId;
  expected_scope: TargetScope;
}

export interface AdapterSession {
  readonly adapter_id: string;
  readonly target_id: TargetId;
  readonly session_id: SessionId;
  readonly kind: TargetKind;
  readonly opaque: unknown;
}

export interface AdapterProbe {
  adapter_id: string;
  kind: TargetKind;
  adapter_version: string;
  available: boolean;
  unavailable_reason?: SafeError;
  capabilities: CapabilityName[];
  probed_at_ms: number;
  declared_limits?: { serialized_ops?: boolean; max_image_pixels?: number };
}

export interface AdapterQueryRequest {
  session_id: SessionId;
  epoch: Epoch;
  seq: number;
  snapshot: RawStructure | SnapshotNode[];
  by: Locator;
  frame_path?: FramePath;
  within?: string;
  limit: number;
}

export interface AdapterQueryHit {
  node_id: string;
  locator: Locator;
  bounds: Rect;
  role: string;
  text_masked: string;
  sensitive: boolean;
  enabled: boolean;
  visible: boolean;
}

export interface AdapterMetricsBatch {
  captured_at_ms: number;
  items: Array<{
    name: string;
    value: number | null;
    unit: 'count' | 'ms' | 'pct' | 'bytes' | 'fps' | 'ratio';
    source: 'adapter' | 'os' | 'cdp' | 'playwright';
  }>;
  unavailable?: string[];
}

export interface AdapterHealth {
  available: boolean;
  connected: boolean;
  degraded_capabilities?: CapabilityName[];
  consecutive_errors?: number;
  owned_processes?: Array<{ pid: number; name: string; state: 'running' | 'exited' }>;
  detail?: string;
  sampled_at_ms: number;
}

export interface OperationContext {
  readonly signal: AbortSignal;
  readonly deadline: { readonly mono_deadline_ms: number };
  readonly trace: {
    readonly principal_id: string;
    readonly target_id?: string;
    readonly session_id?: string;
    readonly epoch?: string;
    readonly cmd_id?: string;
    readonly case_id?: string;
    readonly request_id: string;
  };
}

export type ActionCommandDispatch = {
  cmd_id: string;
  target_id: TargetId;
  session_id: string;
  epoch: string;
  lease_id: string;
  fence: number;
  action: import('./types.js').ActionName;
  target: import('./types.js').ResolvedTarget;
  params: Record<string, unknown>;
  wait: { stable: boolean; quiet_ms: number; timeout_ms: number };
  dispatch: { attempt: number; dispatched_at_mono_ms: number };
  expected_geometry_digest: string;
  /**
   * 租约绑定的手动设备控制（Explorer 的手势/Home/返回/按键/坐标点击）。
   * 为 true 时动作不引用任何静止帧或旧引用：核心不等待静止帧，适配器用
   * 实时几何校验坐标范围与屏幕方向，不要求 expected_geometry_digest 命中。
   * 元素定位、文本替换等仍走原有帧绑定路径，保持引用失效即拒绝的安全语义。
   */
  frame_independent?: boolean;
};

export interface SafeActionDetail {
  [key: string]: string | number | boolean | null | string[];
}

export type AdapterActOutcome =
  | {
      outcome: 'applied';
      detail?: SafeActionDetail;
      /**
       * 滑动手势实际派发的捕获空间坐标点（含首尾；仅内存回传，不直接落账）。
       * ActionService 用它把证据叠加层从直线升级为真实轨迹，并映射到截图 image_px。
       */
      swipe_path_capture?: Array<{ x: number; y: number }>;
    }
  | { outcome: 'not_applied'; error: SafeError }
  | { outcome: 'unknown'; error: SafeError };

export interface AdapterPort {
  readonly adapter_id: string;
  readonly kind: TargetKind;
  readonly transport?: Transport;
  probe(ctx: OperationContext): Promise<AdapterProbe>;
  listTargets(ctx: OperationContext): Promise<TargetDescriptor[]>;
  openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession>;
  closeSession(
    session: AdapterSession,
    reason: 'idle_timeout' | 'dispose' | 'gone' | 'error',
    ctx: OperationContext,
  ): Promise<void>;
  /**
   * 可选：运行时进入 idle（无附件/租约/用例）时调用，用于释放传输层的
   * 独占占用（如 uiautodev control presence）同时保留可恢复的适配器会话。
   */
  suspend?(session: AdapterSession, ctx: OperationContext): Promise<void>;
  getCapabilities(session: AdapterSession, ctx: OperationContext): Promise<CapabilityName[]>;
  getCoordinateModel(
    session: AdapterSession,
    frame_path: FramePath,
    ctx: OperationContext,
  ): Promise<CoordinateModel>;
  capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture>;
  queryAssist?(req: AdapterQueryRequest, ctx: OperationContext): Promise<AdapterQueryHit[]>;
  act(cmd: ActionCommandDispatch, ctx: OperationContext): Promise<AdapterActOutcome>;
  metrics(req: import('./types.js').MetricsRequest, ctx: OperationContext): Promise<AdapterMetricsBatch>;
  health(session: AdapterSession, ctx: OperationContext): Promise<AdapterHealth>;
  dispose?(): Promise<void>;
}
