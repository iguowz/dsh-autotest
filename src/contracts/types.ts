import type { ErrorCode, SafeDetail, SafeError } from './errors.js';
export type { ErrorCode, SafeError } from './errors.js';

export type TargetId = string;
export type SessionId = string;
export type Epoch = string;
export type LeaseId = string;
export type CmdId = string;
export type CaseId = string;
export type ArtifactUri = string;
export type PrincipalId = string;
export type FramePath = readonly string[];
export type JsonObject = Record<string, unknown>;
export type SafeScalar = string | number | boolean | null;
export type SafeRecord = Record<string, SafeScalar>;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Deadline {
  readonly mono_deadline_ms: number;
}

export interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export type TargetKind = 'android' | 'ios' | 'harmony' | 'web' | 'webview';
export type Transport =
  'adb' | 'playwright' | 'cdp' | 'appium' | 'uiautodev' | 'uiautomator2' | 'iphone-control';
export type FrameKind = 'static' | 'dynamic';

export type CapabilityName =
  | 'screenshot'
  | 'ui_tree'
  | 'input'
  | 'gesture'
  | 'text_input'
  | 'set_text'
  | 'key_events'
  | 'launch'
  | 'install'
  | 'uninstall'
  | 'frame_tree'
  | 'navigate'
  | 'url'
  | 'foreground_app'
  | 'coordinate_transform'
  | 'metrics'
  | 'perf_metrics'
  | 'webview_cdp'
  | 'with_origin'
  | 'aria'
  | 'screenrecord'
  | 'system_resources';

export const ALL_CAPABILITIES: readonly CapabilityName[] = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'launch',
  'install',
  'uninstall',
  'frame_tree',
  'navigate',
  'url',
  'foreground_app',
  'coordinate_transform',
  'metrics',
  'perf_metrics',
  'webview_cdp',
  'with_origin',
  'aria',
  'screenrecord',
  'system_resources',
];

export interface TargetSelector {
  kind?: TargetKind;
  transport?: Transport;
  app?: string;
  package?: string;
  serial?: string;
  origin?: string;
}

export interface TargetScope {
  app?: string;
  package?: string;
  serial?: string;
  origin?: string;
  url_pattern?: string;
}

export interface TargetDescriptor {
  target_id: TargetId;
  kind: TargetKind;
  transport: Transport;
  display_name?: string;
  status: 'ready' | 'unauthorized' | 'unavailable' | 'busy';
  capabilities: CapabilityName[];
  scope: TargetScope;
  endpoint_hint?: string;
  metadata?: {
    package?: string;
    pid?: number;
    socket?: string;
    browser?: string;
    url_origin?: string;
    /** 设备型号，由发现适配器从可信的 ADB/uiautodev 设备信息读取。 */
    model?: string;
    /** Playwright 移动设备仿真名；桌面或外部 CDP 上下文不设置。 */
    device?: string;
    /** 上下文支持真实触摸输入时标记，供目标说明与手工操作提示使用。 */
    has_touch?: boolean;
  };
  unavailable_reason?: SafeError;
  preview?: { artifact: ArtifactUri; captured_at_ms: number; stale: boolean };
}

export interface TargetPreview {
  artifact: ArtifactUri;
  captured_at_ms: number;
  stale: boolean;
}

export interface TargetSummary {
  target_id: TargetId;
  kind: TargetKind;
  transport: Transport;
  status: TargetDescriptor['status'];
  display_name?: string;
  capabilities: CapabilityName[];
  scope: TargetScope;
  endpoint_hint?: string;
  preview?: TargetPreview | null;
  unavailable_reason?: SafeError;
  /** Other channels reaching the same physical device; explicit transport filters exclude them. */
  alternate_transports?: Transport[];
  /** Addressable alternate target ids for capabilities the preferred channel may not offer. */
  alternate_targets?: Array<{
    target_id: TargetId;
    transport: Transport;
    status: TargetDescriptor['status'];
    capabilities: CapabilityName[];
  }>;
}

export type LocatorType =
  'ref' | 'text' | 'id' | 'role' | 'test_id' | 'css' | 'xpath' | 'accessibility_id' | 'point';

export type Locator =
  | { type: 'ref'; value: string }
  | { type: 'text'; value: string; exact?: boolean }
  | { type: 'id'; value: string }
  | { type: 'role'; value: string; name?: string }
  | { type: 'test_id'; value: string }
  | { type: 'css'; value: string }
  | { type: 'xpath'; value: string }
  | { type: 'accessibility_id'; value: string }
  | { type: 'point'; x: number; y: number; space?: 'capture_px' };

export type ElementLocator = Exclude<Locator, { type: 'point' }>;

export interface FrameDiff {
  changed: boolean;
  local_only: boolean;
  ratio: number;
  regions: Rect[];
  algorithm: 'block_luma_abs_v1';
  threshold: number;
  visual_changed: boolean;
  structural_changed: boolean;
  geometry_changed: boolean;
  regions_truncated: boolean;
  region_area_ratio: number;
  full_screen: boolean;
  pixel_count: number;
  constants: typeof import('./constants.js').DIFF_CONSTANTS;
}

export interface FrameMark {
  epoch: Epoch;
  seq: number;
  tree_hash: string;
  capture_seq: number;
  published_at_ms: number;
  stable_since_mono_ms: number;
  capture_ts: number;
}

export interface ElementSummary {
  ref: string;
  role: string;
  name?: string;
  text?: string;
  bounds: Rect;
  enabled?: boolean;
  visible?: boolean;
  /** 当前平台声明的可点击语义；精简输出用于让 AI 区分可操作候选与纯文本。 */
  clickable?: boolean;
  inputable?: boolean;
  sensitive?: boolean;
  // AutoTest 界面元素需要可复制的定位元数据；这些字段只从脱敏后的安全树节点复制，
  // 敏感节点的标识符已在 Redactor 中变为 [REDACTED]，绝不回读原始节点。
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  /** 仅结构选择器（不含属性值/文本/引号）的安全 XPath；缺失时省略，不伪造。 */
  xpath?: string;
  /** 仅结构选择器（不含属性值/文本/引号）的安全 CSS 路径；缺失时省略，不伪造。 */
  css_path?: string;
}

export interface ElementRef {
  schema_version: 1;
  ref: string;
  target_id: TargetId;
  session_id: SessionId;
  epoch: Epoch;
  frame_seq: number;
  tree_hash: string;
  frame_path: FramePath;
  backend: 'uiautomator' | 'dom-aria' | 'cdp-dom' | 'wda' | 'iphone-control';
  locator: Exclude<Locator, { type: 'point' }>;
  role: string;
  name?: string;
  text?: string;
  bounds: Rect;
  coordinate_space: 'capture_px';
  local_bounds?: Rect;
  enabled: boolean;
  visible: boolean;
  clickable?: boolean;
  inputable?: boolean;
  checked?: boolean;
  selected?: boolean;
  sensitive?: boolean;
  // AutoTest 可复制定位元数据：与 ElementSummary/安全树一致，仅来自脱敏后的
  // 安全节点；敏感节点的标识符保持 [REDACTED]，不从这里恢复原始值。
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
}

/** 可复用元素候选：仅保存安全树中的稳定定位信息，不保存坐标与原始文本。 */
export interface ElementMemoryCandidate {
  locator: Exclude<Locator, { type: 'point' | 'ref' | 'css' | 'xpath' }>;
  role: string;
}

export interface ElementMemoryContext {
  terminal: string;
  kind: string;
  /** 写入记忆时使用的真实通道（adb/uiautodev/uiautomator2/appium/playwright/cdp）；旧记录可缺省。 */
  transport?: string;
  app: string | null;
  page: string | null;
  frame_path: string[];
}

/**
 * 按“终端 + 应用 + 页面 + frame”保存的元素记忆。
 * 复用前会在当前静止帧中重新匹配并校验角色/可交互性；坐标从不进入记忆。
 */
export interface ElementMemoryRecord {
  memory_key: string;
  context_hash: string;
  context: ElementMemoryContext;
  role: string;
  label: string | null;
  candidates: ElementMemoryCandidate[];
  created_at: number;
  last_used_at: number;
  hits: number;
  /** 连续记忆解析失败次数；达到隔离阈值后不再用于无 by 回退的隐式命中。 */
  misses?: number;
  /** 最近一次记忆解析失败时间与稳定原因码；成功保存/命中后清空。 */
  last_failure_at?: number | null;
  last_failure_reason?: string | null;
}

export type ElementMemoryOutcomeStatus =
  'saved' | 'refreshed' | 'hit' | 'not_saved' | 'save_failed' | 'miss' | 'stale';

/** 动作/用例步骤实际发生的元素记忆结果，不含候选定位器或原始设备文本。 */
export interface ElementMemoryOutcome {
  key: string;
  status: ElementMemoryOutcomeStatus;
  reason?: string;
  context_hash?: string;
  hits?: number;
  misses?: number;
  quarantined?: boolean;
}

export interface CaseMemoryIssue {
  step: number;
  memory_key: string;
  status: 'not_saved' | 'save_failed' | 'miss' | 'stale';
  reason?: string;
  misses?: number;
}

/** 用例级元素记忆回执：hits 代表动作 applied 的复用成功，不等同于整条用例通过。 */
export interface CaseMemorySummary {
  actions: number;
  hits: number;
  saved: number;
  refreshed: number;
  not_saved: number;
  save_failed: number;
  misses: number;
  stale: number;
  keys: string[];
  issues: CaseMemoryIssue[];
}

/** 用户维护的用例定义；与一次具体执行产生的 CaseRun 分离，可反复编辑和执行。 */
export interface CaseDefinitionRecord {
  definition_id: string;
  name: string;
  /** 经过 DSL 校验的原始定义 JSON，不包含规范化时临时附加的 case_hash。 */
  dsl_json: string;
  case_hash: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

/** 工作台可变设置（例如本地模型绑定）；仅保存非秘密、可安全展示的 JSON。 */
export interface WorkbenchSettingRecord {
  setting_key: string;
  value_json: string;
  revision: number;
  updated_at: number;
  updated_by: string;
}

export type ActionName =
  | 'click'
  | 'swipe'
  | 'input'
  | 'key'
  | 'home'
  | 'back'
  | 'launch'
  | 'install'
  | 'uninstall'
  | 'navigate'
  | 'switch_context'
  | 'set_text';

export const ACTION_NAMES: readonly ActionName[] = [
  'click',
  'swipe',
  'input',
  'key',
  'home',
  'back',
  'launch',
  'install',
  'uninstall',
  'navigate',
  'switch_context',
  'set_text',
];

export type KeyName = 'enter' | 'delete' | 'tab' | 'escape' | 'volume_up' | 'volume_down';
export const KEY_NAMES: readonly KeyName[] = ['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down'];

export interface WaitOptions {
  stable: boolean;
  quiet_ms: number;
  timeout_ms: number;
}

export type ActionParams =
  | { button: 'left' | 'right' | 'middle'; count: 1 | 2 }
  | { from: Point; to: Point; duration_ms: number }
  | { text: string }
  | { key: KeyName }
  | Record<string, never>
  | { package: string; activity?: string }
  | { package: string; apk_path: string }
  | { package: string; keep_data: boolean }
  | { url: string }
  | { frame_path: string[] };

export interface ResolvedTarget {
  kind: 'element' | 'point' | 'focus' | 'none';
  node_id?: string;
  binding?: RefBinding;
  locator?: Locator;
  frame_path?: FramePath;
  bounds_capture?: Rect;
  local_bounds?: Rect;
  coordinate_model_id?: string;
  geometry_digest?: string;
  name?: string;
}

export interface RefBinding {
  ref: string;
  target_id: TargetId;
  session_id: SessionId;
  epoch: Epoch;
  frame_seq: number;
  tree_hash: string;
}

export interface FrameEnvelope {
  schema_version: 1;
  target_id: TargetId;
  session_id: SessionId;
  epoch: Epoch;
  seq: number;
  capture_ts: number;
  kind: FrameKind;
  status: 'valid' | 'stale' | 'observation_only';
  valid: boolean;
  observation_only: boolean;
  refs_executable: boolean;
  image: {
    mime: string;
    width: number;
    height: number;
    artifact: ArtifactUri | null;
    capture_seq: number | null;
    artifact_seq: number | null;
    reused: boolean;
    sha256: string | null;
  };
  structure: {
    parsed_artifact: ArtifactUri | null;
    tree_hash: string | null;
    capture_seq: number | null;
    frame_path: FramePath;
  };
  coordinate: Record<string, unknown>;
  diff: FrameDiff | null;
  redaction: RedactionMeta;
}

export interface RedactionMeta {
  applied: true;
  policy_version: string;
  text_masks: number;
  image_masks: number;
  degraded?: 'full_frame_mask';
  full_frame_mask?: boolean;
}

export interface SafeTreeNode {
  frame_path: FramePath;
  role: string;
  name?: string;
  text_masked?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  /**
   * AutoTest 结构树层级：父节点在本 SafeTree.nodes 平面数组中的索引。
   * 仅父节点确实位于当前节点之前时给出；root、父不可解析或指向 frame 时省略，
   * 因此天然满足 0 <= parent_index < 当前索引，不可能形成自环/后向环。
   */
  parent_index?: number;
  /** 结构树深度：根为 0，子节点 = 父节点 depth + 1；不依赖递归，深度有界。 */
  depth?: number;
  /** 经结构白名单校验的 XPath（<=2048 字符，不含属性值/文本/引号/@/= 等）。 */
  xpath?: string;
  /** 经结构白名单校验的 CSS 路径（<=2048 字符，不含属性值/文本/引号/@/= 等）。 */
  css_path?: string;
  bounds_rounded: Rect;
  enabled: boolean;
  visible: boolean;
  clickable: boolean;
  inputable: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  sensitive: boolean;
}

export interface SafeTree {
  schema_version: 1;
  backend: string;
  structure_schema_version: '1';
  nodes: SafeTreeNode[];
  frames: Array<{ frame_path: FramePath; url_safe?: string; title?: string; name?: string; bounds: Rect }>;
  facts: {
    foreground_app?: string;
    url_safe?: string;
    orientation?: 0 | 90 | 180 | 270;
    device_pixel_ratio?: number;
  };
  tree_hash: string;
  redaction: RedactionMeta;
  truncated?: boolean;
}

export interface SafeFrameView {
  target_id: TargetId;
  epoch: Epoch;
  seq: number;
  tree_hash: string;
  safe_tree: SafeTree;
  image_uri?: ArtifactUri;
}

export interface Lease {
  lease_id: LeaseId;
  target_id: TargetId;
  session_id: SessionId;
  epoch: Epoch;
  owner_principal_id: PrincipalId;
  mode: 'exclusive' | 'shared';
  state: 'active' | 'released' | 'expired' | 'revoked';
  fence: number;
  ttl_ms: number;
  acquired_at: number;
  expires_at: number;
  renewed_at?: number;
  ended_at?: number;
  end_reason?:
    | 'released'
    | 'ttl_expired'
    | 'principal_detached'
    | 'session_closed'
    | 'epoch_changed'
    | 'epoch_retired'
    | 'dispose'
    | 'policy_revoked';
}

export interface LeaseView {
  lease_id?: LeaseId;
  owner_principal_id?: PrincipalId;
  owner_label?: string;
  mine?: boolean;
  mode: 'exclusive' | 'shared';
  state: 'active';
  fence: number;
  ttl_ms?: number;
  acquired_at?: number;
  renewed_at?: number;
  expires_at: number;
  remaining_ttl_ms: number;
}

export type CommandStatus =
  'accepted' | 'prepared' | 'dispatching' | 'applied' | 'failed' | 'uncertain' | 'cancelled_before_dispatch';

export interface CommandRecord {
  target_id: TargetId;
  principal_id: PrincipalId;
  cmd_id: CmdId;
  fingerprint: string;
  fingerprint_version: 1;
  status: CommandStatus;
  action: ActionName;
  lease_id: LeaseId;
  epoch: Epoch | null;
  fence: number | null;
  case_id: CaseId | null;
  request_safe_json: string;
  result_safe_json: string | null;
  error_code: ErrorCode | null;
  error_message_safe: string | null;
  error_details_safe_json: string | null;
  created_at: number;
  prepared_at: number | null;
  dispatching_at: number | null;
  completed_at: number | null;
  recovered_at: number | null;
}

export interface CommandScope {
  target_id: TargetId;
  principal_id: PrincipalId;
  cmd_id: CmdId;
}

export interface AuditRecord {
  audit_id?: string;
  schema_version?: 1;
  occurred_at: number;
  at_ms?: number;
  principal_id: PrincipalId;
  target_id?: TargetId;
  session_id?: SessionId;
  epoch?: Epoch;
  lease_id?: LeaseId;
  cmd_id?: CmdId;
  case_id?: CaseId;
  event_type: string;
  kind?: 'action' | 'lease' | 'case' | 'evidence' | 'session';
  outcome: 'ok' | 'denied' | 'error' | 'failed' | 'uncertain' | 'cancelled';
  action?: string;
  error_code?: string | null;
  duration_ms?: number | null;
  details_safe: Record<string, SafeDetail>;
}

export interface CaseRun {
  case_id: CaseId;
  case_hash: string;
  case_name_safe: string;
  dsl_version: 1;
  status: 'running' | 'passed' | 'failed' | 'cancelled';
  finish_reason: string | null;
  error_safe_json: string | null;
  principal_id: PrincipalId;
  target_id: TargetId | null;
  target_kind: TargetKind | null;
  epoch: Epoch | null;
  lease_id: LeaseId | null;
  plugin_version: string;
  dsh_version: string | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  evidence_status: 'in_progress' | 'complete' | 'incomplete';
  evidence_root: string;
  evidence_rel_dir: string;
  evidence_uri: string;
  report_uri: string | null;
  steps_total: number;
  steps_passed: number;
  steps_failed: number;
  steps_not_run: number;
  steps_cancelled: number;
}

export interface Assertion {
  id?: string;
  that:
    | 'element_exists'
    | 'element_not_exists'
    | 'element_visible'
    | 'element_enabled'
    | 'text_equals'
    | 'text_contains'
    | 'count'
    | 'foreground_app'
    | 'url_matches';
  by?: ElementLocator;
  within?: string;
  frame_path?: string[];
  expected?: string | number;
  op?: 'eq' | 'gte' | 'lte' | 'gt' | 'lt';
  case_sensitive?: boolean;
}

export interface AssertionResult {
  index: number;
  id?: string;
  that: Assertion['that'];
  passed: boolean;
  reason:
    | 'ok'
    | 'element_not_found'
    | 'match_count_not_one'
    | 'value_mismatch'
    | 'count_mismatch'
    | 'app_mismatch'
    | 'url_mismatch'
    | 'capability_unsupported'
    | 'stale_ref'
    | 'sensitive_value_redacted'
    | 'frame_not_found'
    | 'url_too_long'
    | 'not_run';
  error_code?: ErrorCode;
  matched_count?: number;
  actual_summary?: string | number | null;
  expected_digest?: string;
  frame_seq: number;
  tree_hash: string;
}

export type EvidenceModeValue = 'on_failure' | 'each_step' | 'none';
export interface EvidencePolicy {
  screenshots: EvidenceModeValue;
  structures: EvidenceModeValue;
  metrics: boolean;
}

export interface WaitSpec {
  stable?: boolean;
  quiet_ms?: number;
  timeout_ms?: number;
}

export interface RetrySpec {
  max_attempts: number;
  backoff_ms: number;
}

export interface CaseStep {
  id?: string;
  action:
    | 'wait_stable'
    | 'click'
    | 'swipe'
    | 'input'
    | 'set_text'
    | 'key'
    | 'home'
    | 'back'
    | 'launch'
    | 'install'
    | 'uninstall'
    | 'navigate'
    | 'switch_context'
    | 'assert'
    | 'metrics';
  timeout_ms?: number;
  retry?: { max_attempts?: number; backoff_ms?: number };
  by?: Locator;
  /** 仅 click/input/set_text：当前上下文已记住元素的稳定语义键。 */
  memory_key?: string;
  frame_path?: string[];
  within?: string;
  wait?: WaitSpec;
  button?: 'left' | 'right' | 'middle';
  count?: 1 | 2;
  from?: Point;
  to?: Point;
  duration_ms?: number;
  text?: string;
  key?: KeyName;
  app?: string;
  activity?: string;
  apk_path?: string;
  keep_data?: boolean;
  url?: string;
  quiet_ms?: number;
  that?: Assertion['that'];
  expected?: string | number;
  op?: Assertion['op'];
  case_sensitive?: boolean;
  assertions?: Assertion[];
  continue_on_failure?: boolean;
  scope?: MetricsScope;
  [key: string]: unknown;
}

export interface CaseDefinition {
  dsl_version: 1;
  name: string;
  description?: string;
  target: string | TargetSelector;
  timeout_ms?: number;
  evidence?: Partial<EvidencePolicy>;
  steps: CaseStep[];
}

export interface NormalizedCaseDefinition {
  dsl_version: 1;
  name: string;
  description?: string;
  target: string | TargetSelector;
  timeout_ms: number;
  evidence: EvidencePolicy;
  steps: CaseStep[];
  case_hash: string;
}

export interface CaseStepResult {
  index: number;
  id: string | null;
  action: CaseStep['action'];
  status: 'passed' | 'failed' | 'not_run' | 'cancelled';
  attempts: number;
  duration_ms: number;
  /** 真实步骤起止墙钟毫秒；旧报告没有该字段时由证据时间线回退到动作链。 */
  started_at_ms?: number | null;
  finished_at_ms?: number | null;
  cmd_id: string | null;
  error_code: ErrorCode | null;
  error?: SafeError | null;
  frame_seq_before: number | null;
  frame_seq_after: number | null;
  input_summary?: { text_length: number; redacted: true };
  assertions?: AssertionResult[];
  post_wait?: Record<string, unknown>;
  memory?: ElementMemoryOutcome;
  /** 成功派发的点击/滑动在操作前截图上的几何叠加信息（图片像素坐标）。 */
  action_overlay?: ActionOverlay;
  artifacts?: string[];
  metrics?: unknown;
  tree_truncated?: boolean;
}

/**
 * Evidence overlay for a confirmed click/swipe step. Coordinates are already
 * mapped into the stored safe screenshot's pixel space, so the browser can
 * paint the marker without knowing capture-space transforms or device DPR.
 */
export interface ActionOverlayPoint {
  x: number;
  y: number;
}

export interface ActionOverlay {
  schema_version: 1;
  action: 'click' | 'swipe';
  coordinate_space: 'image_px';
  image_width: number;
  image_height: number;
  click?: ActionOverlayPoint & { count?: number };
  swipe?: {
    from: ActionOverlayPoint;
    to: ActionOverlayPoint;
    duration_ms?: number;
    /**
     * 实际派发的多点滑动路径（已映射到截图 image_px）；旧数据缺省时前端按
     * from→to 画直线，存在时按真实轨迹点绘制曲线。
     */
    points?: ActionOverlayPoint[];
  };
}

export interface CaseResult {
  case_id: CaseId;
  dsl_version: 1;
  name: string;
  status: 'passed' | 'failed' | 'cancelled';
  exit_code: number;
  finish_reason:
    | 'completed'
    | 'step_error'
    | 'assertion_failed'
    | 'startup_failed'
    | 'lease_lost'
    | 'timeout'
    | 'cancelled'
    | 'evidence_failed'
    | 'redaction_failed';
  error?: SafeError | null;
  started_at_ms: number;
  finished_at_ms: number;
  duration_ms: number;
  step_count: number;
  passed_steps: number;
  failed_steps: number;
  not_run_steps: number;
  steps: CaseStepResult[];
  failed_step: number | null;
  evidence: {
    evidence_status: 'complete' | 'incomplete';
    complete: boolean;
    dir_uri?: string;
    report_uri?: string | null;
    manifest_uri?: string | null;
    summary_uri?: string | null;
    artifact_count?: number;
  };
  lease?: { lease_id: string | null; released: boolean };
  warnings: string[];
  case_hash?: string;
  target_id?: TargetId;
  session_id?: SessionId;
  epoch?: Epoch;
  memory_summary?: CaseMemorySummary;
}

export interface EvidenceArtifactRecord {
  path: string;
  kind: string;
  mime: string;
  bytes: number;
  sha256: string;
  redacted: true;
  stale?: boolean;
  step?: number;
  phase?: 'before' | 'after' | 'failure';
  uri: string;
  source_seq?: number;
  artifact_seq?: number;
  tree_hash?: string;
  /** 仅操作前截图会携带：已确认点击点或滑动路径，按 image_px 存储。 */
  action_overlay?: ActionOverlay;
}

export interface EvidenceFileDigest {
  path: string;
  bytes: number;
  sha256: string;
  mime: string;
  kind: string;
  redacted: true;
  stale?: boolean;
  step?: number;
  phase?: 'before' | 'after' | 'failure';
  tree_hash?: string;
  action_overlay?: ActionOverlay;
}

export interface EvidenceManifest {
  schema_version: 1;
  complete: true;
  case_id: CaseId;
  case_status: 'passed' | 'failed' | 'cancelled';
  generated_at: number;
  generator: { name: string; version: string };
  redaction: RedactionMeta;
  files: EvidenceArtifactRecord[];
  totals: { files: number; bytes: number };
  omitted: Array<{ reason: string; path_or_pattern?: string; step?: number }>;
  truncated: Array<{ path: string; reason: string }>;
}

export interface FailureContext {
  schema_version: 1;
  failed_step: number | null;
  error: SafeError | null;
  last_static: {
    epoch: Epoch;
    seq: number;
    tree_hash: string;
    artifact_seq: number;
    reused: boolean;
    stale: boolean;
    stale_reason?: string;
    image_path: string | null;
    tree_path: string | null;
    available: boolean;
  } | null;
  latest_dynamic_seq: number | null;
  action_chain: Array<{
    step: number;
    cmd_id?: string;
    action: string;
    outcome: string;
    error_code?: string;
    at: number;
  }>;
  action_chain_truncated: boolean;
  diff: FrameDiff | null;
  health: { overall: 'healthy' | 'degraded' | 'unavailable'; reasons: string[]; health_path: 'health.json' };
  artifact_paths: { last_static_image: string | null; last_static_tree: string | null };
}

export interface EvidenceReport {
  schema_version: 1;
  complete: true;
  case_id: CaseId;
  case_name: string;
  case_hash: string;
  dsl_version: 1;
  plugin_version: string;
  dsh_version?: string;
  status: 'passed' | 'failed' | 'cancelled';
  finish_reason: string;
  started_at: number;
  finished_at: number;
  duration_ms: number;
  principal_id: string;
  target?: { target_id: TargetId; kind: TargetKind; transport: Transport };
  epoch?: string;
  lease_id?: string;
  summary: {
    steps_total: number;
    steps_passed: number;
    steps_failed: number;
    steps_not_run: number;
    steps_cancelled: number;
  };
  steps: CaseStepResult[];
  action_chain: FailureContext['action_chain'];
  action_chain_truncated: boolean;
  failure_context: FailureContext | null;
  health_path: 'health.json';
  evidence: { status: 'complete'; manifest_uri: ArtifactUri; report_path: 'report.json' };
  redaction: RedactionMeta;
  evidence_override?: Partial<EvidencePolicy>;
  error?: SafeError | null;
  memory_summary?: CaseMemorySummary;
}

/** 时间线条目只携带脱敏元数据；图片/日志内容按选中项单独读取。 */
export interface EvidenceTimelineItem {
  id: string;
  kind: 'image' | 'log';
  at_ms: number;
  step: number | null;
  phase: 'before' | 'after' | 'failure' | null;
  title: string;
  summary: string | null;
  status: string | null;
  artifact_path: string | null;
  media_type: string | null;
  bytes: number | null;
  /** 操作前截图上的点击位置/滑动路径；旧证据或无几何动作时省略。 */
  action_overlay?: ActionOverlay;
}

export interface EvidenceView {
  case_id: CaseId;
  status: 'passed' | 'failed' | 'cancelled';
  complete: boolean;
  evidence_status: 'complete';
  error?: SafeError;
  case_hash: string;
  dsl_version: 1;
  name?: string;
  started_at_ms: number;
  finished_at_ms: number;
  summary: {
    total_steps: number;
    passed_steps: number;
    failed_steps: number;
    not_run_steps: number;
    failed_step?: number | null;
    text: string;
  };
  /** 供报告中心展示的结构化步骤明细；旧调用方可不读取该字段。 */
  steps?: CaseStepResult[];
  finish_reason?: string;
  duration_ms?: number;
  target?: { target_id: TargetId; kind: TargetKind; transport: Transport };
  failed_step?: number | null;
  action_chain?: FailureContext['action_chain'];
  action_chain_truncated?: boolean;
  memory_summary?: CaseMemorySummary;
  uris: {
    dir: ArtifactUri;
    report: ArtifactUri;
    summary: ArtifactUri;
    manifest: ArtifactUri;
    run: ArtifactUri;
    health: ArtifactUri;
  };
  artifacts: {
    items: Array<{
      path: string;
      uri: ArtifactUri;
      kind: string;
      media_type: string;
      bytes: number;
      sha256: string;
      redacted: true;
      stale?: boolean;
      step?: number;
      phase?: 'before' | 'after' | 'failure';
      action_overlay?: ActionOverlay;
    }>;
    total: number;
    returned: number;
    truncated: boolean;
  };
  integrity: { verified: boolean; checked: number };
  /** 按真实步骤时间排序的截图/日志时间线；旧证据读取兼容仍可只使用 steps/artifacts。 */
  timeline?: EvidenceTimelineItem[];
  timeline_total?: number;
  /** 兼容旧 /evidence+artifact_path 调用；新客户端改用 /evidence/artifact 仅读取内容。 */
  artifact?: {
    path: string;
    media_type: string;
    bytes: number;
    sha256: string;
    data_base64: string;
  };
  retention_expires_at_ms?: number;
  created_at_ms: number;
}

export type MetricsScope = 'target' | 'app' | 'transport' | 'plugin';

export interface MetricsWindowResult {
  scope: MetricsScope;
  target_id?: string;
  window_ms: number;
  effective_window_ms: number;
  window_clamped: boolean;
  window_start_ms: number;
  window_end_ms: number;
  generated_at_ms: number;
  sample_counts: { frame_samples: number; action_samples: number; metric_samples: number };
  insufficient_data: boolean;
  unavailable_metrics: string[];
  frame?: Record<string, unknown>;
  actions?: Record<string, unknown>;
  queue?: Record<string, unknown>;
  adapter?: Record<string, unknown>;
  plugin?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Explorer 「设备性能」只读视图：仅聚合既有 MetricsRing 快照，不触发新采样。
 * 字段全部 snake_case；无样本的项保持 null/空数组并带 insufficient/unavailable 标记，
 * 绝不伪造 0。battery_pct 取窗口内最近一次有效 battery_pct 读数。
 */
export interface DevicePerformanceView {
  target_id: string;
  generated_at_ms: number;
  window_ms: number;
  effective_window_ms: number;
  window_clamped: boolean;
  battery_pct: number | null;
  adapter_metrics: Array<{
    name: string;
    unit: string;
    source: string;
    samples: number;
    last: number;
    min: number;
    max: number;
    avg: number;
  }>;
  unavailable_metrics: string[];
  insufficient_data: boolean;
  frame: Record<string, unknown> | null;
  actions: Record<string, unknown> | null;
  queue: Record<string, unknown>;
  session: Record<string, unknown>;
  /**
   * 有界真实时间序列：适配器原始指标（app.cpu_pct、app.mem_bytes、battery_pct
   * 等）与按 capture_ok 事件派生的 frame.rate_hz。空数组表示尚无样本；每个点
   * 的时间为墙钟毫秒，样本超出预算时按时间桶聚合并在 points[].samples 标注。
   */
  series: PerformanceSeriesView[];
  /** 请求的窗口内序列是否因样本预算被按时间桶聚合。 */
  series_aggregated: boolean;
}

export interface PerformanceSeriesPoint {
  t_ms: number;
  value: number;
  min?: number;
  max?: number;
  /** 聚合桶内真实样本数；未聚合的原始点为 1 或缺省。 */
  samples?: number;
}

export interface PerformanceSeriesView {
  name: string;
  unit: string;
  points: PerformanceSeriesPoint[];
  sample_count: number;
  aggregated: boolean;
}

export interface TargetHealth {
  target_id: string;
  kind: TargetKind;
  transport: Transport;
  status: 'healthy' | 'degraded' | 'unavailable';
  reasons: string[];
  advice?: string;
  adapter: {
    available: boolean;
    connected: boolean;
    degraded_capabilities: CapabilityName[];
    consecutive_errors: number;
    owned_processes: Array<{ pid: number; name: string; state: 'running' | 'exited' }>;
  };
  session: {
    session_id?: string;
    epoch?: string;
    state: 'active' | 'idle' | 'closed' | 'none';
    attached_principals: number;
    active_leases: number;
    in_flight_writes: number;
    queue_depth: number;
    pending_commands: number;
  };
  frame: {
    current_seq: number | null;
    valid: boolean;
    stale?: boolean;
    stale_reason?: string;
    frame_age_ms: number | null;
    latest_dynamic_seq: number | null;
    dropped_frames: number;
    pair_rejected: number;
    capture_active: boolean;
  };
  last_error?: { code: ErrorCode; at_ms: number };
  resources?: { battery_pct?: number | null; mem_bytes?: number | null; cpu_pct?: number | null };
}

export interface HealthSnapshot {
  status: 'healthy' | 'degraded' | 'unavailable';
  generated_at_ms: number;
  plugin: {
    status: 'healthy' | 'degraded' | 'unavailable';
    version: string;
    engine_state: string;
    active_sessions: number;
    idle_sessions: number;
    owned_processes: number;
    target_count: number;
    reasons: string[];
    storage?: { state_store: string; evidence: string };
    audit?: 'ok' | 'degraded' | 'unavailable';
    optional?: {
      local_ai?: { enabled: boolean; available: boolean; degraded: boolean };
      explorer?: { enabled: boolean; available?: boolean; reason?: string; detail?: string };
      mcp_bridge?: { enabled: boolean; available?: boolean; reason?: string; detail?: string };
      mcp_mount?: { enabled: boolean; available?: boolean; detail?: string };
    };
  };
  targets: TargetHealth[];
  targets_total: number;
  targets_returned: number;
  targets_truncated: boolean;
}

export interface LocalAIProviderStatus {
  available: boolean;
  provider: string;
  endpoint_label: string;
  text_model: string;
  vision_model?: string;
  degraded: boolean;
  last_error?: SafeError;
  last_ok_at_ms?: number;
}

export interface LocalAICacheEntry {
  key: string;
  target_id: TargetId;
  tree_hash: string;
  task: 'ui_summary' | 'summarize';
  model_version: string;
  prompt_version: 'ui-summary-v1';
  output_schema_version: 'summary-v1';
  redaction_policy_version: string;
  schema_version: 1;
  value_safe_json: string;
  bytes: number;
  created_at_mono_ms: number;
  expires_at_mono_ms: number;
  last_used_mono_ms: number;
}

export interface MetricsRequest {
  session_id: SessionId;
  epoch: Epoch;
  scope: 'target' | 'app' | 'transport';
  window_ms: number;
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// AutoTest 真实任务运行与定时计划契约（migration v4）。
// 任务与计划都以 SQLite 为权威来源，客户端只读取/提交这里的 snake_case 字段。
// ---------------------------------------------------------------------------

/** 任务用例来源：内置快速巡检或用户用例库条目。 */
export type TaskSource = { type: 'preset'; preset: 'smoke' } | { type: 'definition'; definition_id: string };

export type TaskRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type TaskRunTrigger = 'manual' | 'schedule';
export type TaskRunItemStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped';
export type ScheduleFrequency = 'daily' | 'weekdays';

export interface ScheduleRule {
  frequency: ScheduleFrequency;
  hour: number;
  minute: number;
}

/** 对外任务明细；running 时只有已得到的真实阶段信息，不按时间伪造百分比。 */
export interface TaskRunItem {
  item_index: number;
  target_id: string;
  target_name: string;
  target_kind: string | null;
  target_transport: string | null;
  status: TaskRunItemStatus;
  progress: number;
  step_index: number;
  step_total: number;
  case_id: string | null;
  finish_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
}

export interface TaskRunSummary {
  run_id: string;
  name: string;
  status: TaskRunStatus;
  trigger: TaskRunTrigger;
  schedule_id: string | null;
  source: TaskSource;
  source_name: string;
  total_items: number;
  passed_items: number;
  failed_items: number;
  cancelled_items: number;
  running_items: number;
  queued_items: number;
  progress: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
}

export interface TaskRunDetail extends TaskRunSummary {
  items: TaskRunItem[];
}

export interface TaskConfig {
  concurrency: number;
  max_concurrency: 8;
  running_items: number;
  queued_items: number;
}

export interface ScheduleView {
  schedule_id: string;
  name: string;
  description: string;
  enabled: boolean;
  rule: ScheduleRule;
  source: TaskSource;
  source_name: string | null;
  revision: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_status: string | null;
  created_at: number;
  updated_at: number;
}

/** SQLite task_runs 行的内部投影；HTTP 层只输出 TaskRunSummary/TaskRunDetail。 */
export interface TaskRunRecord {
  run_id: string;
  name: string;
  source: TaskSource;
  source_name: string;
  trigger: TaskRunTrigger;
  schedule_id: string | null;
  status: TaskRunStatus;
  total_items: number;
  passed_items: number;
  failed_items: number;
  cancelled_items: number;
  running_items: number;
  queued_items: number;
  progress: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
  cancel_requested: boolean;
  principal_id: string;
}

/** SQLite task_run_items 行的内部投影（含 run_id）。 */
export interface TaskRunItemRecord extends TaskRunItem {
  run_id: string;
  created_at: number;
}

/** SQLite workbench_schedules 行的内部结构。 */
export interface ScheduleRecord {
  schedule_id: string;
  name: string;
  description: string;
  enabled: boolean;
  rule: ScheduleRule;
  source: TaskSource;
  revision: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_status: string | null;
  created_at: number;
  updated_at: number;
}
