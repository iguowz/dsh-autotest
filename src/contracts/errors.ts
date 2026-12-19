export const ERROR_CODES = [
  'TARGET_NOT_FOUND',
  'CAPABILITY_UNSUPPORTED',
  'LEASE_CONFLICT',
  'LEASE_EXPIRED',
  'FRAME_STALE',
  'ELEMENT_NOT_FOUND',
  'STALE_REF',
  'ACTION_TIMEOUT',
  'ADAPTER_UNAVAILABLE',
  'PERMISSION_DENIED',
  'INPUT_UNSUPPORTED',
  'CASE_FAILED',
  'LOCAL_AI_UNAVAILABLE',
  'WEBVIEW_CDP_UNAVAILABLE',
  'INVALID_ARGUMENT',
  'CONFIG_INVALID',
  'TARGET_AMBIGUOUS',
  'SESSION_NOT_FOUND',
  'STABILITY_TIMEOUT',
  'ACTION_UNCERTAIN',
  'IDEMPOTENCY_CONFLICT',
  'COORDINATE_UNAVAILABLE',
  'CASE_INVALID',
  'CASE_CANCELLED',
  'CANCELLED',
  'CASE_TIMEOUT',
  'EVIDENCE_NOT_FOUND',
  'ARTIFACT_NOT_FOUND',
  'EVIDENCE_INTEGRITY_FAILED',
  'REDACTION_FAILED',
  'INTERNAL_ERROR',
  'RESOURCE_LIMIT',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
export type SafeDetail = string | number | boolean | null | SafeDetail[] | { [key: string]: SafeDetail };

export interface SafeError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  hint?: string;
  details?: Record<string, SafeDetail>;
  cause_code?: string;
}

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  hint?: string;
  details?: Record<string, SafeDetail>;
  cause_code?: string;
  correlation?: {
    request_id: string;
    target_id?: string;
    session_id?: string;
    epoch?: string;
    cmd_id?: string;
    case_id?: string;
  };
}

export interface ErrorEnvelope {
  schema_version: 1;
  ok: false;
  error: ErrorInfo;
}

const RETRYABLE = new Set<ErrorCode>([
  'TARGET_NOT_FOUND',
  'LEASE_CONFLICT',
  'LEASE_EXPIRED',
  'FRAME_STALE',
  'ELEMENT_NOT_FOUND',
  'STALE_REF',
  'ACTION_TIMEOUT',
  'ADAPTER_UNAVAILABLE',
  'LOCAL_AI_UNAVAILABLE',
  'SESSION_NOT_FOUND',
  'STABILITY_TIMEOUT',
  'CANCELLED',
  'RESOURCE_LIMIT',
]);

const HINTS: Partial<Record<ErrorCode, string>> = {
  TARGET_NOT_FOUND: 'auto_targets 刷新后确认目标或选择器，再 auto_attach',
  CAPABILITY_UNSUPPORTED: '读取能力矩阵，改用受支持通道或动作',
  LEASE_CONFLICT: 'auto_lease inspect 查看占用者，等待释放后重试；勿抢占',
  LEASE_EXPIRED: '重新 auto_lease acquire 并使用新 cmd_id',
  FRAME_STALE: 'auto_wait_stable 或重新 auto_state，不得继续用旧 ref',
  ELEMENT_NOT_FOUND: '重新 auto_query 取唯一候选；缩小 frame_path/within',
  STALE_REF: '丢弃旧 ref，auto_query 重新取 ref',
  ACTION_TIMEOUT: '查看 details.state；非终态时用同一 cmd_id 取回结果，不重复派发',
  ADAPTER_UNAVAILABLE: 'auto_health 查看原因；必要时重新 auto_attach',
  PERMISSION_DENIED:
    'package_not_allowed / origin_not_allowed / system_keys_disabled 可调用 auto_authorize 向用户显式申请授权（需用户确认）；其他权限按提示调整安全策略；不要更换参数试探绕过',
  INPUT_UNSUPPORTED: '配置支持的输入通道或改用受支持文本',
  CASE_FAILED: '查看失败步骤、断言结果与证据报告后新运行',
  LOCAL_AI_UNAVAILABLE: '查看 auto_local_ai_status；核心能力不依赖本地模型',
  WEBVIEW_CDP_UNAVAILABLE: '让应用开启 WebView 调试并确认调试 socket 可发现',
  INVALID_ARGUMENT: '按 details.pointer 或错误信息修正参数',
  CONFIG_INVALID: '修正插件配置并重启/重载插件',
  TARGET_AMBIGUOUS: '用 serial/package/origin/transport 缩小选择器，或直接传 target_id',
  SESSION_NOT_FOUND: '先 auto_attach；旧 ref 已失效时重新 auto_query',
  STABILITY_TIMEOUT: 'auto_state dynamic 观察变化并延长 timeout_ms',
  ACTION_UNCERTAIN: '先重新观察界面，以新 lease_id 与新 cmd_id 决定后续动作；不可重放原命令',
  IDEMPOTENCY_CONFLICT: '保持原请求取回原结果；新动作必须使用新 cmd_id',
  COORDINATE_UNAVAILABLE: '重新取帧并重新查询，确认坐标变换唯一且点在范围内',
  CASE_INVALID: '按 details.pointer 修正 DSL v1 用例',
  CASE_CANCELLED: '读取已收尾证据；重新运行会生成新 case_id',
  CANCELLED: '如仍需执行，用新 cmd_id 重新发起',
  CASE_TIMEOUT: '提高用例或步骤超时，或修复持续不稳定的界面',
  EVIDENCE_NOT_FOUND: '核对 case_id 与证据保留期；in_progress 可稍后重查',
  ARTIFACT_NOT_FOUND: '重新取帧或查询；只使用保留期内的 automation:// URI',
  EVIDENCE_INTEGRITY_FAILED: '不要信任被改证据；恢复备份或重新运行用例',
  REDACTION_FAILED: '停止输出该数据并修复脱敏链路；不得回退原文',
  INTERNAL_ERROR: '保留关联 ID/证据并按缺陷报告；写路径已熔断，重启恢复',
  RESOURCE_LIMIT: '释放租约/附件/队列或清理证据后重试',
};

// 同一错误码下不同策略原因的可恢复动作不同：包白名单拒绝可通过切回
// 已允许应用自动恢复，不能只提示“重启插件/不要试探”，否则用户无法判断
// 进入详情页后自动租约失败应该怎么处理。
const DETAIL_HINTS: Readonly<Record<string, string>> = {
  package_not_allowed:
    '将当前前台应用包名加入 allowed_packages（可调用 auto_authorize(scope="allow_package", package="<包名>", platform="android|ios|harmony") 向用户显式申请，确认后热生效），或切换到已允许的应用后重试；不要绕过策略',
  origin_not_allowed:
    '将来源加入 allowed_origins（可调用 auto_authorize(scope="allow_origin", origin="<具体来源>") 向用户显式申请，确认后热生效），或切换到已允许的来源后重试',
  system_keys_disabled:
    '默认已启用系统按键/导航键；若被显式关闭，可调用 auto_authorize(scope="enable_system_keys") 向用户申请重新启用（用户确认后热生效）',
  target_unavailable: '确认目标在线、已授权且状态就绪后重试',
  device_unauthorized: '请先在设备上确认 USB 调试授权后重试',
};

export class AutomationError extends Error {
  readonly safe: SafeError;

  constructor(
    code: ErrorCode,
    message: string,
    opts: {
      retryable?: boolean;
      hint?: string;
      details?: Record<string, SafeDetail>;
      cause_code?: string;
    } = {},
  ) {
    super(message);
    this.name = 'AutomationError';
    const safe: SafeError = {
      code,
      message,
      retryable: opts.retryable ?? RETRYABLE.has(code),
    };
    const detailReason = typeof opts.details?.reason === 'string' ? opts.details.reason : undefined;
    if (opts.hint !== undefined) safe.hint = opts.hint;
    else if (detailReason !== undefined && DETAIL_HINTS[detailReason] !== undefined) {
      safe.hint = DETAIL_HINTS[detailReason];
    } else if (HINTS[code] !== undefined) safe.hint = HINTS[code];
    if (opts.details !== undefined) safe.details = opts.details;
    if (opts.cause_code !== undefined) safe.cause_code = opts.cause_code;
    this.safe = safe;
  }
}

export function isAutomationError(value: unknown): value is AutomationError {
  return value instanceof AutomationError;
}

/** Normalizes an unknown thrown value without ever copying an arbitrary error message. */
export function toAutomationError(
  value: unknown,
  fallbackCode: ErrorCode = 'INTERNAL_ERROR',
): AutomationError {
  if (isAutomationError(value)) return value;
  const err = new AutomationError(fallbackCode, '操作未能完成', {
    retryable: false,
    cause_code: value instanceof Error ? value.name : typeof value,
  });
  return err;
}

export function safeErrorOf(value: unknown, fallbackCode: ErrorCode = 'INTERNAL_ERROR'): SafeError {
  return toAutomationError(value, fallbackCode).safe;
}

export function errorInfoOf(error: SafeError, requestId?: string): ErrorInfo {
  const info: ErrorInfo = { ...error };
  if (requestId !== undefined) info.correlation = { request_id: requestId };
  return info;
}

/** CLI exit-code contract shared by `auto_case` and the command line. */
export function exitCodeForError(code: ErrorCode, startup = false): 0 | 1 | 2 | 3 | 4 | 5 {
  if (startup) {
    if (
      code === 'CONFIG_INVALID' ||
      code === 'CASE_INVALID' ||
      code === 'INVALID_ARGUMENT' ||
      code === 'TARGET_NOT_FOUND' ||
      code === 'TARGET_AMBIGUOUS'
    ) {
      return 2;
    }
    if (code === 'CANCELLED' || code === 'CASE_CANCELLED') return 5;
    if (code === 'INTERNAL_ERROR') return 1;
    return 4;
  }
  if (code === 'INTERNAL_ERROR') return 1;
  if (
    code === 'CASE_FAILED' ||
    code === 'CASE_TIMEOUT' ||
    code === 'ELEMENT_NOT_FOUND' ||
    code === 'STALE_REF' ||
    code === 'FRAME_STALE' ||
    code === 'STABILITY_TIMEOUT' ||
    code === 'CAPABILITY_UNSUPPORTED' ||
    code === 'INPUT_UNSUPPORTED' ||
    code === 'PERMISSION_DENIED' ||
    code === 'COORDINATE_UNAVAILABLE'
  ) {
    return 3;
  }
  if (code === 'CASE_CANCELLED' || code === 'CANCELLED') return 5;
  return 4;
}
