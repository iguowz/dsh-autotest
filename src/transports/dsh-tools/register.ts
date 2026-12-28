import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  AutomationError,
  isAutomationError,
  toAutomationError,
  type ErrorCode,
  type SafeError,
} from '../../contracts/errors.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import type {
  ActionName,
  MetricsScope,
  TargetKind,
  TargetSelector,
  Transport,
} from '../../contracts/types.js';
import type { Engine } from '../../core/engine.js';
import {
  validateLocatorRuntime,
  validateFramePathInput,
  normalizeWaitOptions,
} from '../../core/action-params.js';
import { validateAssertionInput, validateEvidenceRuntimeOverride } from '../../core/case-dsl.js';
import { validateLocatorRuntime as validateBy } from '../../core/action-params.js';
import { validateMemoryKey } from '../../core/element-memory.js';
import { collectDependencyReport } from '../../core/dependency-doctor.js';
import { AUTHORIZATION_SCOPES, DEPENDENCY_IDS } from '../../core/authorization-service.js';
import type {
  AuthorizationInput,
  AuthorizationPlatform,
  AuthorizationQuestion,
  AuthorizationScope,
  DependencyApprovalInput,
  DependencyApprovalIntent,
} from '../../core/authorization-service.js';

export interface DshToolContext {
  tools: { register(tool: unknown): () => void };
  /** DSH 宿主可选服务读取；用于在原生工具调用中弹出真正的用户审批对话框。 */
  get?(name: string): unknown;
}

/** Error shape presented by DSH's tool failure envelope. The JSON message is the SafeError contract. */
class ToolTransportError extends Error {
  readonly code: ErrorCode;
  readonly safe: SafeError;
  constructor(safe: SafeError) {
    super(JSON.stringify(safe));
    this.name = 'AutomationToolError';
    this.code = safe.code;
    this.safe = safe;
  }
}

function invalid(message: string, pointer?: string, reason?: string): never {
  const details: Record<string, string> = {};
  if (pointer) details.pointer = pointer;
  if (reason) details.reason = reason;
  throw new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details });
}

function asObject(value: unknown, pointer = ''): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid('参数必须是对象', pointer);
  }
  return value as Record<string, unknown>;
}

function allowOnly(obj: Record<string, unknown>, allowed: readonly string[], base = ''): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      const escaped = key.replaceAll('~', '~0').replaceAll('/', '~1');
      invalid(`未知参数 ${key}`, `${base}/${escaped}`);
    }
  }
}

function optString(
  value: unknown,
  pointer: string,
  opts: { min?: number; max: number; pattern?: RegExp } = { max: 4096 },
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid('必须是字符串', pointer);
  if (value.length < (opts.min ?? 0) || value.length > opts.max)
    invalid(`字符串长度必须为 ${opts.min ?? 0}..${opts.max}`, pointer);
  if (opts.pattern && !opts.pattern.test(value)) invalid('字符串格式非法', pointer);
  return value;
}

function reqString(
  value: unknown,
  pointer: string,
  opts: { min?: number; max: number; pattern?: RegExp } = { max: 4096 },
): string {
  if (value === undefined) invalid('缺少必填字段', pointer);
  return optString(value, pointer, opts)!;
}

function optInt(value: unknown, pointer: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`必须是 ${min}..${max} 的整数`, pointer);
  }
  return value;
}

function optBool(value: unknown, pointer: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid('必须是布尔值', pointer);
  return value;
}

function enumValue<T extends string>(value: unknown, pointer: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid('枚举值非法', pointer);
  return value as T;
}

function optObject(value: unknown, pointer: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return asObject(value, pointer);
}

function validateSelector(raw: unknown): TargetSelector {
  const obj = asObject(raw, '/selector');
  allowOnly(obj, ['kind', 'transport', 'app', 'package', 'serial', 'origin'], '/selector');
  if (Object.keys(obj).length === 0) invalid('selector 至少需要一个字段', '/selector');
  const result: TargetSelector = {};
  const kind = enumValue(obj.kind, '/selector/kind', [
    'android',
    'ios',
    'harmony',
    'web',
    'webview',
  ] as const);
  const transport = enumValue(obj.transport, '/selector/transport', [
    'adb',
    'playwright',
    'cdp',
    'appium',
    'uiautodev',
    'uiautomator2',
    'iphone-control',
  ] as const);
  if (kind !== undefined) result.kind = kind as TargetKind;
  if (transport !== undefined) result.transport = transport as Transport;
  for (const key of ['app', 'package', 'serial'] as const) {
    const value = optString(obj[key], `/selector/${key}`, { min: 1, max: 128 });
    if (value !== undefined) result[key] = value;
  }
  const origin = optString(obj.origin, '/selector/origin', { min: 1, max: 256 });
  if (origin !== undefined) result.origin = origin;
  return result;
}

function validateWaitInput(
  raw: unknown,
  config: ResolvedConfig,
): { stable?: boolean; quiet_ms?: number; timeout_ms?: number } | undefined {
  const obj = optObject(raw, '/wait');
  if (!obj) return undefined;
  allowOnly(obj, ['stable', 'quiet_ms', 'timeout_ms'], '/wait');
  const normalized = normalizeWaitOptions(obj, config);
  return normalized;
}

function safeErrorFrom(error: unknown): SafeError {
  return toAutomationError(error, 'INTERNAL_ERROR').safe;
}

async function guarded<T extends Record<string, unknown>>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new ToolTransportError(safeErrorFrom(error));
  }
}

function principalOf(exec: {
  agent?: { readonly id?: string };
  principal_kind?: 'dsh-agent' | 'mcp';
}): string {
  const id = exec.agent?.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new AutomationError('PERMISSION_DENIED', '无法取得稳定的调用主体身份', {
      retryable: false,
      details: { reason: 'principal_unavailable' },
    });
  }
  // Derived solely from the host-bound agent identity; never from tool arguments.
  return `${exec.principal_kind ?? 'dsh-agent'}:${id}`;
}

interface UserQuestionsLike {
  ask(request: {
    questions: AuthorizationQuestion[];
    agent?: unknown;
    signal?: AbortSignal;
  }): Promise<{ answers?: Array<{ id?: string; selected?: string[]; custom?: string }> }>;
}

/**
 * DSH 原生审批通道。只有宿主提供 userQuestions 且当前是真实 DSH agent
 * （非 MCP HTTP 桥接的伪主体）时才可用；外部 MCP 客户端走 pending/confirm
 * 两步确认，不能用这个辅助函数假装已经问过用户。
 */
function dshUserQuestionsFrom(ctx: DshToolContext): UserQuestionsLike | null {
  if (typeof ctx.get !== 'function') return null;
  try {
    const service = ctx.get('userQuestions');
    if (
      service !== null &&
      typeof service === 'object' &&
      typeof (service as { ask?: unknown }).ask === 'function'
    ) {
      return service as UserQuestionsLike;
    }
  } catch {
    // 宿主没有 userQuestions 或服务尚未就绪：退化为两步确认，不阻断工具。
  }
  return null;
}

type ApprovalAskResult = 'approved' | 'denied' | 'unavailable';

async function askDshApproval(
  service: UserQuestionsLike | null,
  ctx: DshToolContext,
  exec: {
    signal: AbortSignal;
    agent?: { readonly id?: string };
    principal_kind?: 'dsh-agent' | 'mcp';
  },
  question: AuthorizationQuestion | undefined,
): Promise<ApprovalAskResult> {
  if (service === null || question === undefined || exec.principal_kind === 'mcp') return 'unavailable';
  const agent = exec.agent;
  if (agent === null || typeof agent !== 'object') return 'unavailable';
  // ctx 参数保留给调用方一致的可读性；真实宿主只使用注入的 userQuestions 服务。
  void ctx;
  try {
    const answer = await service.ask({ questions: [question], agent, signal: exec.signal });
    const item = answer.answers?.[0];
    const selected = Array.isArray(item?.selected) ? item.selected : [];
    // DSH 0.4 的 approval UI 以选项 label 回传（固定卡片也可能提交本地化
    // display.approve 文本）。同时接受问题声明的 approve/reject 与中文选项，
    // 但忽略 custom 文本，只有明确选中的授权标签才算同意。
    const approveLabels = new Set([
      question.intent.approve,
      question.intent.display.approve.zh,
      question.intent.display.approve.en,
      '允许',
    ]);
    const rejectLabels = new Set([question.intent.reject, '拒绝']);
    if (selected.some((label) => approveLabels.has(label))) return 'approved';
    if (selected.some((label) => rejectLabels.has(label))) return 'denied';
    // 跳过、空选择或自定义未选择“允许”都视为未取得明确同意。
    return 'unavailable';
  } catch {
    // 子代理（DELEGATED_CALLER）、无回答器（NO_PROVIDER）或调用已取消：
    // 保留 pending 请求并返回给上层，由主代理/用户继续显式确认。
    return 'unavailable';
  }
}

/** Compact author-facing schema helpers; runtime validators above enforce the numeric/regex rules. */
const s = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'string',
  description,
  ...extra,
});
const i = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'integer',
  description,
  ...extra,
});
const b = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'boolean',
  description,
  ...extra,
});
const e = (description: string, values: readonly string[], extra: Record<string, unknown> = {}) => ({
  type: 'string',
  enum: values,
  description,
  ...extra,
});
const a = (description: string, items: Record<string, unknown> = { type: 'json' }) => ({
  type: 'array',
  description,
  items,
});
const o = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  additionalProperties: true,
  description,
  ...extra,
});

const outString = { type: 'string' };
const outInt = { type: 'integer' };
const outBool = { type: 'boolean' };
const outArr = { type: 'array', items: { type: 'json' } };
const outObj = { type: 'object', additionalProperties: true };
// DSH's tool output validator only supports single type strings, so nullable
// fields use oneOf (§JSON schema subset supported by dsh-tools). These are
// fields our services legitimately return as null (e.g. no post-wait yet,
// a successful case has no error/failed_step, dynamic state has no frame age).
const outNullableObj = { oneOf: [outObj, { type: 'null' }] };
const outNullableInt = { oneOf: [outInt, { type: 'null' }] };
const outNullableString = { oneOf: [outString, { type: 'null' }] };

function output(properties: Record<string, unknown>): {
  schema: Record<string, unknown>;
  render: (_args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>;
} {
  return {
    schema: { type: 'object', additionalProperties: true, properties },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  };
}

export interface AutomationToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ReturnType<typeof output>;
  execute: (
    args: Record<string, unknown>,
    exec: {
      signal: AbortSignal;
      agent?: { readonly id?: string };
      principal_kind?: 'dsh-agent' | 'mcp';
    },
    engine: Engine,
    /** 仅 DSH 原生工具注册传入；外部 MCP stdio/HTTP 调用没有宿主审批 UI。 */
    host?: { ctx: DshToolContext },
  ) => Promise<Record<string, unknown>>;
}

const TOOL_LIST: AutomationToolSpec[] = [];

function tool(def: (typeof TOOL_LIST)[number]): void {
  TOOL_LIST.push(def);
}

/** Transport-agnostic tool descriptors reused by the optional MCP stdio bridge. */
export function listAutomationTools(options: { local_ai: boolean }): readonly AutomationToolSpec[] {
  const optionalNames = new Set(['local_ai_status', 'summarize']);
  return TOOL_LIST.filter((spec) => options.local_ai || !optionalNames.has(spec.name));
}

// 1. auto_targets
tool({
  name: 'targets',
  description:
    '发现 Android/iOS/HarmonyOS/Web/WebView 目标与能力/授权/安全范围。HarmonyOS 经 uiautodev harmony 暴露；iOS 经 Appium/WDA、iphone-control 或 uiautodev。include_preview=true 生成脱敏缩略图；空结果不是错误，全部适配器不可用才返回 ADAPTER_UNAVAILABLE。',
  parameters: {
    platform: e('过滤目标平台', ['android', 'ios', 'harmony', 'web', 'webview']),
    transport: e('过滤传输通道', [
      'adb',
      'playwright',
      'cdp',
      'appium',
      'uiautodev',
      'uiautomator2',
      'iphone-control',
    ]),
    include_preview: b('是否包含脱敏缩略图引用'),
    limit: i('返回目标上限（1..200）'),
    timeout_ms: i('发现/探测总截止毫秒（100..60000）'),
  },
  output: output({
    targets: outArr,
    total: outInt,
    returned: outInt,
    truncated: outBool,
    probed_at_ms: outInt,
    adapters: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['platform', 'transport', 'include_preview', 'limit', 'timeout_ms']);
      const platform = enumValue(args.platform, '/platform', ['android', 'ios', 'harmony', 'web', 'webview']);
      const transport = enumValue(args.transport, '/transport', [
        'adb',
        'playwright',
        'cdp',
        'appium',
        'uiautodev',
        'uiautomator2',
        'iphone-control',
      ]);
      const includePreview = optBool(args.include_preview, '/include_preview') ?? false;
      const limit = optInt(args.limit, '/limit', 1, 200) ?? 50;
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 60_000) ?? 10_000;
      return (await engine.discovery.listTargets(
        {
          ...(platform ? { platform: platform as TargetKind } : {}),
          ...(transport ? { transport: transport as Transport } : {}),
          include_preview: includePreview,
          limit,
          timeout_ms: timeout,
        },
        principal,
        exec.signal,
      )) as unknown as Record<string, unknown>;
    }),
});

// 2. auto_attach
tool({
  name: 'attach',
  description:
    '为调用方建立或释放目标的活动附件。attach 必须且只能提供 target_id 或 selector 之一；每个调用方对每目标至多一个附件，重复 attach 幂等。detach 仅释放本人附件、LIVE 订阅与本人租约，不影响其他调用方。普通读/写工具需要先 attach；白名单为空视为无限制（黑名单优先），配置白名单后清单外包/来源返回 PERMISSION_DENIED。',
  parameters: {
    action: e('attach 或 detach，默认 attach', ['attach', 'detach']),
    target_id: s('目标 ID（与 selector 二选一）'),
    selector: o(
      '目标选择器 {kind?,transport?,app?,package?,serial?,origin?}，至少一个字段，与 target_id 二选一',
    ),
    timeout_ms: i('连接/解析/关闭等待上限毫秒（100..60000）'),
  },
  output: output({
    action: outString,
    target_id: outString,
    session_id: outString,
    epoch: outString,
    state: outString,
    already_attached: outBool,
    resumed_from_idle: outBool,
    capabilities: outArr,
    scope: outObj,
    attachments_count: outInt,
    session_idle_timeout_ms: outInt,
    health_summary: outObj,
    detached: outBool,
    already_detached: outBool,
    session_state: outString,
    released_leases: outInt,
    cancelled_pending_commands: outInt,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['action', 'target_id', 'selector', 'timeout_ms']);
      const action = enumValue(args.action, '/action', ['attach', 'detach'] as const) ?? 'attach';
      const targetId = optString(args.target_id, '/target_id', { min: 1, max: 128 });
      const selector = args.selector === undefined ? undefined : validateSelector(args.selector);
      if ((targetId === undefined) === (selector === undefined)) {
        invalid(
          'target_id 与 selector 必须恰好提供一个',
          targetId === undefined ? '/target_id' : '/selector',
        );
      }
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 60_000) ?? 10_000;
      if (action === 'detach') {
        let resolvedId = targetId;
        if (!resolvedId && selector) {
          const target = await engine.core.resolveTarget(selector, principal, exec.signal, timeout);
          resolvedId = target.target_id;
        }
        return engine.sessions.detach(
          principal,
          { target_id: resolvedId!, timeout_ms: timeout },
          exec.signal,
        );
      }
      return engine.sessions.attach(
        principal,
        {
          ...(targetId !== undefined ? { target_id: targetId } : {}),
          ...(selector !== undefined ? { selector } : {}),
          timeout_ms: timeout,
        },
        exec.signal,
      );
    }),
});

// 2b. auto_doctor
tool({
  name: 'doctor',
  description:
    '只读检查运行依赖：Node 版本、内置 SQLite、MCP SDK、可选 peer（dsh-tools/playwright）、ADB 可执行文件、已启用/禁用的可选功能、生效安全策略与实际数据目录可写性（含 DSH profile/环境变量来源）。probe=false 跳过外部命令；不安装、不改配置、不访问设备。输出紧凑 pass/warn/fail 检查表，ok=false 表示存在必需依赖失败。',
  parameters: {
    probe: b('是否探测外部命令（ADB，默认 true）；false 仅做本地静态检查'),
  },
  output: output({
    plugin: outString,
    version: outString,
    ok: outBool,
    status: outString,
    runtime: outObj,
    summary: outObj,
    checks: outArr,
  }),
  execute: (args, _exec, engine) =>
    guarded(async () => {
      allowOnly(args, ['probe']);
      return collectDependencyReport({
        config: engine.config,
        probe: optBool(args.probe, '/probe') ?? true,
      }) as unknown as Record<string, unknown>;
    }),
});

// 2c. auto_setup_dependency：依赖安装/启用的显式用户授权；插件不安装、不启动服务。
tool({
  name: 'setup_dependency',
  description:
    '外部依赖安装/启用的显式用户授权（不下载、不安装、不启动服务、不改配置）。status 仅只读检测与官方指引，安装建议不等于授权：action=consent(dependency+mode=ai|self) 或 enable 在原生 DSH 调用中弹出审批对话框，用户允许才记录对应许可；MCP/无 UI 返回 pending request_id+question，必须展示并经用户明确同意后 action=confirm(decision=approve,user_confirmed=true)，不得自行确认。request 仅建 pending；cancel 取消；decline/clear 仍需 user_confirmed=true 且不授权安装。',
  parameters: {
    action: e('操作', ['status', 'consent', 'enable', 'request', 'confirm', 'cancel', 'decline', 'clear'], {
      required: true,
    }),
    dependency: e('依赖', DEPENDENCY_IDS),
    intent: e('request 时指定 install 或 enable', ['install', 'enable']),
    mode: e('安装方式：ai=AI 在插件外协助安装，self=用户自行安装', ['ai', 'self']),
    reason: s('给用户看的申请原因（≤200 字）'),
    request_id: s('confirm/cancel 的待确认请求 ID'),
    decision: e('confirm 的决定', ['approve', 'deny']),
    user_confirmed: b('decline/clear 或 MCP confirm 时用户明确同意后传 true；不得自行假设'),
  },
  output: output({
    dependencies: outArr,
    consent: outObj,
    enable_consent: outObj,
    status: outString,
    authorized: outBool,
    changed: outBool,
    dependency: outString,
    intent: outString,
    mode: outString,
    request_id: outString,
    expires_at: outInt,
    requires_user_confirmation: outBool,
    approval_channel: outString,
    summary: outString,
    detail: outString,
    question: outObj,
    removed: outBool,
    message: outString,
  }),
  execute: (args, exec, engine, host) =>
    guarded(async () => {
      const principal = principalOf(exec);
      const action = enumValue(args.action, '/action', [
        'status',
        'consent',
        'enable',
        'request',
        'confirm',
        'cancel',
        'decline',
        'clear',
      ] as const);
      if (action === undefined) invalid('缺少必填字段', '/action');
      const hostCtx = host?.ctx;
      const questionsService = hostCtx === undefined ? null : dshUserQuestionsFrom(hostCtx);
      const nativeUiAvailable =
        exec.principal_kind !== 'mcp' && questionsService !== null && exec.agent !== undefined;
      const approvalChannel = nativeUiAvailable
        ? 'dsh_user_questions'
        : exec.principal_kind === 'mcp'
          ? 'mcp_two_step'
          : 'unavailable';
      if (action === 'status') {
        allowOnly(args, ['action']);
        return { ...(await engine.dependencies.status()), approval_channel: approvalChannel };
      }
      if (action === 'cancel') {
        allowOnly(args, ['action', 'request_id']);
        const requestId = reqString(args.request_id, '/request_id', { min: 1, max: 128 });
        const outcome = await engine.authorization.cancelDependency({ request_id: requestId, principal });
        return { ...outcome, approval_channel: approvalChannel };
      }
      if (action === 'confirm') {
        allowOnly(args, ['action', 'request_id', 'decision', 'user_confirmed']);
        const requestId = reqString(args.request_id, '/request_id', { min: 1, max: 128 });
        const decision = enumValue(args.decision, '/decision', ['approve', 'deny'] as const);
        if (decision === undefined) invalid('缺少必填字段', '/decision');
        let userConfirmed = optBool(args.user_confirmed, '/user_confirmed') ?? false;
        let finalDecision: 'approve' | 'deny' = decision;
        if (decision === 'approve' && !userConfirmed && nativeUiAvailable) {
          const pending = engine.authorization.getPendingDependency(requestId);
          if (pending !== null) {
            const asked = await askDshApproval(questionsService, hostCtx!, exec, pending.question);
            if (asked === 'approved') userConfirmed = true;
            else if (asked === 'denied') finalDecision = 'deny';
          }
        }
        const outcome = await engine.authorization.confirmDependency({
          request_id: requestId,
          decision: finalDecision,
          user_confirmed: userConfirmed,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      if (action === 'decline' || action === 'clear') {
        allowOnly(args, ['action', 'dependency', 'user_confirmed']);
        if (args.user_confirmed !== true) {
          throw new AutomationError(
            'INVALID_ARGUMENT',
            '必须先向用户明确说明并取得同意；仅用户确认后传 user_confirmed=true',
            { retryable: false, details: { reason: 'dependency_user_confirmation_required' } },
          );
        }
        const dependency = enumValue(args.dependency, '/dependency', DEPENDENCY_IDS);
        if (dependency === undefined) invalid('缺少必填字段', '/dependency');
        await engine.dependencies.setConsent(
          dependency,
          action === 'decline' ? 'declined' : 'pending',
          null,
          principal,
        );
        return { ...(await engine.dependencies.status()), approval_channel: approvalChannel };
      }
      // request / consent(install) / enable：创建 pending，只有用户明确允许才记录许可。
      allowOnly(args, ['action', 'dependency', 'intent', 'mode', 'reason', 'user_confirmed']);
      const dependency = enumValue(args.dependency, '/dependency', DEPENDENCY_IDS);
      if (dependency === undefined) invalid('缺少必填字段', '/dependency');
      const intent: DependencyApprovalIntent | undefined =
        action === 'enable'
          ? 'enable'
          : action === 'consent'
            ? 'install'
            : enumValue(args.intent, '/intent', ['install', 'enable'] as const);
      if (intent === undefined) invalid('缺少必填字段', '/intent');
      const mode = enumValue(args.mode, '/mode', ['ai', 'self'] as const);
      if (intent === 'install' && mode === undefined) invalid('缺少必填字段', '/mode');
      const reason = optString(args.reason, '/reason', { max: 200 });
      const input: DependencyApprovalInput = {
        dependency,
        intent,
        ...(mode !== undefined ? { mode } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      const requested = await engine.authorization.requestDependency(principal, input);
      if (
        action === 'request' ||
        requested.status !== 'pending_user_confirmation' ||
        requested.request_id === undefined
      ) {
        return { ...requested, approval_channel: approvalChannel };
      }
      if (!nativeUiAvailable) {
        return {
          ...requested,
          approval_channel: approvalChannel,
          message:
            '已创建待确认请求，许可尚未记录。必须先向用户展示 question 并取得明确允许，然后调用 auto_setup_dependency(action:"confirm", request_id, decision:"approve", user_confirmed:true)。',
        };
      }
      const asked = await askDshApproval(questionsService, hostCtx!, exec, requested.question);
      if (asked === 'approved') {
        const outcome = await engine.authorization.confirmDependency({
          request_id: requested.request_id,
          decision: 'approve',
          user_confirmed: true,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      if (asked === 'denied') {
        const outcome = await engine.authorization.confirmDependency({
          request_id: requested.request_id,
          decision: 'deny',
          user_confirmed: false,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      return {
        ...requested,
        approval_channel: 'unavailable',
        message:
          '未取得用户明确确认（审批 UI 不可用或被取消），许可尚未记录。请把 question 交给用户并显式询问；取得明确允许后再调用 confirm 且 user_confirmed=true。',
      };
    }),
});

// 3. auto_lease
tool({
  name: 'lease',
  description:
    '管理目标写租约：acquire 获取 exclusive/shared 租约（需要活动附件；shared 需配置允许），renew 续租，release 释放，inspect 查看当前活动租约（他人租约不返回 lease_id/主体 ID）。TTL 默认 30s，到期后按失效处理；acquire 会等待在途写屏障。',
  parameters: {
    action: e('租约动作', ['acquire', 'renew', 'release', 'inspect'], { required: true }),
    target_id: s('目标 ID', { required: true }),
    lease_id: s('租约 ID（renew/release 必填，inspect 可选）'),
    mode: e('租约模式（仅 acquire），默认 exclusive', ['exclusive', 'shared']),
    ttl_ms: i('TTL 毫秒（1000..600000）'),
    wait_inflight_ms: i('等待在途写的上界毫秒（0..60000，仅 acquire）'),
    timeout_ms: i('整体截止毫秒（100..60000）'),
  },
  output: output({
    action: outString,
    target_id: outString,
    session_id: outString,
    epoch: outString,
    lease_id: outString,
    owner_principal_id: outString,
    owner_label: outString,
    mine: outBool,
    mode: outString,
    state: outString,
    fence: outInt,
    ttl_ms: outInt,
    acquired_at: outInt,
    renewed_at: outInt,
    expires_at: outInt,
    ended_at: outInt,
    end_reason: outString,
    remaining_ttl_ms: outInt,
    released: outBool,
    already_inactive: outBool,
    leases: outArr,
    total: outInt,
    returned: outInt,
    truncated: outBool,
    fence_high_water: outInt,
    warnings: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, [
        'action',
        'target_id',
        'lease_id',
        'mode',
        'ttl_ms',
        'wait_inflight_ms',
        'timeout_ms',
      ]);
      const action = enumValue(args.action, '/action', ['acquire', 'renew', 'release', 'inspect'] as const);
      if (!action) invalid('action 必填', '/action');
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const leaseId = optString(args.lease_id, '/lease_id', { min: 1, max: 128 });
      const mode = enumValue(args.mode, '/mode', ['exclusive', 'shared'] as const);
      const ttl = optInt(args.ttl_ms, '/ttl_ms', 1000, 600_000);
      const waitInflight = optInt(args.wait_inflight_ms, '/wait_inflight_ms', 0, 60_000);
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 60_000);
      if (action === 'renew' || action === 'release') {
        if (!leaseId) invalid(`${action} 需要 lease_id`, '/lease_id');
        if (mode !== undefined) invalid('mode 仅允许用于 acquire', '/mode');
        if (waitInflight !== undefined) invalid('wait_inflight_ms 仅允许用于 acquire', '/wait_inflight_ms');
      }
      if (action === 'acquire') {
        if (leaseId !== undefined) invalid('acquire 不接受 lease_id', '/lease_id');
      }
      if (action === 'inspect' && ttl !== undefined) invalid('inspect 不接受 ttl_ms', '/ttl_ms');
      return engine.leases.lease(
        principal,
        {
          action,
          target_id: targetId,
          ...(leaseId !== undefined ? { lease_id: leaseId } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(ttl !== undefined ? { ttl_ms: ttl } : {}),
          ...(waitInflight !== undefined ? { wait_inflight_ms: waitInflight } : {}),
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 4. auto_state
tool({
  name: 'state',
  description:
    '读取界面摘要。static 等待有效静止帧并签发 ref；dynamic 为只读观察（无 ref/图）；auto 优先静止帧。默认 compact=true：仅返回紧凑元素与短 selector，include_tree 默认 tree_filter=actionable（可见可操作节点，无 xpath/css）。找控件优先 auto_find_element；调试才用 compact=false/tree_filter=all。include_image 仅 static 可用。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    mode: e('观察模式，默认 static', ['static', 'dynamic', 'auto']),
    include_image: b('仅 static 可物化内联安全图'),
    include_tree: b('返回有界脱敏安全树'),
    max_elements: i('元素摘要上限（1..100，默认 20）'),
    max_tree_nodes: i('安全树节点上限（1..2000，默认 500）'),
    compact: b(
      'AI 精简投影，默认 true：仅 ref/角色/标签/边界/交互标记/短候选 selector；false 返回完整调试字段',
    ),
    tree_filter: e('include_tree 时的节点过滤，默认 actionable（compact=false 时默认 all）', [
      'all',
      'visible',
      'actionable',
      'editable',
    ]),
    timeout_ms: i('等待截止毫秒（100..600000）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    mode: outString,
    observation: outString,
    observation_only: outBool,
    projection: outString,
    valid: outBool,
    refs_executable: outBool,
    seq: outInt,
    capture_seq: outInt,
    published_at_ms: outInt,
    frame_age_ms: outNullableInt,
    tree_hash: outString,
    image_artifact: outNullableString,
    tree_summary: outString,
    tree_summary_truncated: outBool,
    elements: outArr,
    elements_total: outInt,
    elements_truncated: outBool,
    image: outObj,
    tree: outObj,
    health: outObj,
    warnings: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, [
        'target_id',
        'mode',
        'include_image',
        'include_tree',
        'max_elements',
        'max_tree_nodes',
        'compact',
        'tree_filter',
        'timeout_ms',
      ]);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const mode = enumValue(args.mode, '/mode', ['static', 'dynamic', 'auto'] as const) ?? 'static';
      const compact = optBool(args.compact, '/compact') ?? true;
      const treeFilter =
        enumValue(args.tree_filter, '/tree_filter', ['all', 'visible', 'actionable', 'editable'] as const) ??
        (compact ? 'actionable' : 'all');
      return engine.observation.state(
        principal,
        {
          target_id: targetId,
          mode,
          include_image: optBool(args.include_image, '/include_image') ?? false,
          include_tree: optBool(args.include_tree, '/include_tree') ?? false,
          compact,
          tree_filter: treeFilter,
          ...(optInt(args.max_elements, '/max_elements', 1, 100) !== undefined
            ? { max_elements: args.max_elements as number }
            : {}),
          ...(optInt(args.max_tree_nodes, '/max_tree_nodes', 1, 2000) !== undefined
            ? { max_tree_nodes: args.max_tree_nodes as number }
            : {}),
          ...(optInt(args.timeout_ms, '/timeout_ms', 100, 600_000) !== undefined
            ? { timeout_ms: args.timeout_ms as number }
            : {}),
        },
        exec.signal,
      );
    }),
});

// 5. auto_wait_stable
tool({
  name: 'wait_stable',
  description:
    '等待当前 epoch 存在有效静止帧，并确认距最后一次变化已持续静默至少 quiet_ms。quiet_ms 必须不大于 timeout_ms；中止/超时返回 STABILITY_TIMEOUT，Idle/关闭返回 SESSION_NOT_FOUND。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    quiet_ms: i('额外静默要求毫秒（0..10000，默认配置值）'),
    timeout_ms: i('等待截止毫秒（100..600000，默认 10000）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    stable: outBool,
    seq: outInt,
    capture_seq: outInt,
    tree_hash: outString,
    published_at_ms: outInt,
    frame_age_ms: outInt,
    quiet_ms: outInt,
    elapsed_ms: outInt,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id', 'quiet_ms', 'timeout_ms']);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const quiet = optInt(args.quiet_ms, '/quiet_ms', 0, 10_000);
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 600_000);
      if (quiet !== undefined && timeout !== undefined && quiet > timeout)
        invalid('quiet_ms 必须不大于 timeout_ms', '/quiet_ms');
      return engine.observation.waitStable(
        principal,
        {
          target_id: targetId,
          ...(quiet !== undefined ? { quiet_ms: quiet } : {}),
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 6. auto_query
tool({
  name: 'query',
  description:
    '在有效静止帧按精确条件查询并签发 ref。by 支持 ref/text/id/role/test_id/css/xpath/accessibility_id（禁 point），text 默认精确。未命中等待至 timeout_ms，到期 timed_out=true；ref/within 失效立即 STALE_REF。默认 compact=true 仅返回 ref/语义字段/短 selector；compact=false 才返回完整 ElementRef 调试字段。自然语言找候选优先 auto_find_element。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    by: o('定位器 {type,value,...}；type 不含 point', { required: true }),
    frame_path: a('frame 路径，例如 ["main"] 或 ["main","iframe-0"]', { type: 'string' }),
    within: s('容器 ref（仅在其后代中匹配）'),
    limit: i('返回上限（1..100，默认 20）'),
    compact: b('AI 精简投影，默认 true；false 返回完整 ElementRef 调试字段'),
    timeout_ms: i('等待有效静止帧的截止毫秒（100..600000）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    projection: outString,
    frame_seq: outInt,
    tree_hash: outString,
    frame_path: outArr,
    elements: outArr,
    total: outInt,
    returned: outInt,
    truncated: outBool,
    omitted: outInt,
    elapsed_ms: outInt,
    waited_ms: outInt,
    attempts: outInt,
    timed_out: outBool,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id', 'by', 'frame_path', 'within', 'limit', 'compact', 'timeout_ms']);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const by = validateLocatorRuntime(args.by, '/by');
      if (by.type === 'point') invalid('auto_query 不接受 point 定位器', '/by/type');
      const framePath = validateFramePathInput(args.frame_path);
      const within = optString(args.within, '/within', { min: 1, max: 64 });
      const limit = optInt(args.limit, '/limit', 1, 100);
      const compact = optBool(args.compact, '/compact') ?? true;
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 600_000);
      return engine.observation.query(
        principal,
        {
          target_id: targetId,
          by,
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          ...(within !== undefined ? { within } : {}),
          ...(limit !== undefined ? { limit } : {}),
          compact,
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 6a2. auto_find_element
tool({
  name: 'find_element',
  description:
    '在完整脱敏安全树中按自然语言/关键词查找可操作元素，优先于全树 auto_state。支持多词、中文模糊、role/actionable_only/include_hidden；默认排除隐藏和零面积节点，返回至多 limit 个紧凑候选（ref、角色/文案、边界、交互标记、短 selector、score、why），无 xpath/css。默认沿用 switch_context 后的当前 frame 上下文，显式 frame_path 可覆盖。当前可复用记忆会附加只读 memory_keys（不计 hits/misses）；教学用 auto_memory(remember)。ref 仅当前帧有效；持久化用 selector 并先 auto_query 验证唯一。无结果可用 auto_summarize 作语义兜底后复核；超时有界等待。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    query: s('要找的元素描述或关键词，例如“搜索按钮”“登录”“Python 视频标题”；支持多词与中文模糊匹配'),
    role: s('可选角色过滤，如 button、text、textbox、image、viewgroup'),
    actionable_only: b('仅返回 clickable 或 inputable 的候选，适合准备 click/input'),
    include_hidden: b('同时包含不可见/零面积节点，默认 false（AI 查找应保持 false）'),
    include_memory_hints: b('为当前可复用记忆附 memory_keys 只读提示，默认 true；关闭可省去记忆读取/解析'),
    frame_path: a('限定 frame 路径，例如 ["main"] 或 ["main","iframe-0"]', { type: 'string' }),
    limit: i('返回候选上限（1..50，默认 10）'),
    timeout_ms: i('等待有效静止帧/候选的截止毫秒（100..600000，默认 10000）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    projection: outString,
    frame_path: outArr,
    frame_seq: outInt,
    tree_hash: outString,
    elements: outArr,
    total: outInt,
    eligible: outInt,
    returned: outInt,
    truncated: outBool,
    omitted: outInt,
    elapsed_ms: outInt,
    waited_ms: outInt,
    attempts: outInt,
    timed_out: outBool,
    source: outString,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, [
        'target_id',
        'query',
        'role',
        'actionable_only',
        'include_hidden',
        'include_memory_hints',
        'frame_path',
        'limit',
        'timeout_ms',
      ]);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const query = optString(args.query, '/query', { min: 1, max: 256 });
      const role = optString(args.role, '/role', { min: 1, max: 64 });
      const actionableOnly = optBool(args.actionable_only, '/actionable_only');
      const includeHidden = optBool(args.include_hidden, '/include_hidden');
      const includeMemoryHints = optBool(args.include_memory_hints, '/include_memory_hints');
      if (query === undefined && role === undefined && actionableOnly !== true) {
        invalid('至少提供 query、role 或 actionable_only=true 之一', '/query');
      }
      const framePath = validateFramePathInput(args.frame_path);
      const limit = optInt(args.limit, '/limit', 1, 50);
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 600_000);
      return engine.observation.findElements(
        principal,
        {
          target_id: targetId,
          ...(query !== undefined ? { query } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(actionableOnly !== undefined ? { actionable_only: actionableOnly } : {}),
          ...(includeHidden !== undefined ? { include_hidden: includeHidden } : {}),
          ...(includeMemoryHints !== undefined ? { include_memory_hints: includeMemoryHints } : {}),
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 6b. auto_memory
tool({
  name: 'memory',
  description:
    '管理元素记忆。list/forget/remember 需 attach 目标与 target_id；search 为跨终端/跨渠道只读查询（无需 target_id，可按 kind=android/ios/harmony/web/webview、transport=adb/uiautodev/uiautomator2/appium/playwright/cdp/iphone-control、terminal、query 过滤并分页），返回各渠道记忆与 facets。list 返回 memory_key/role/label/hits/misses/quarantined 等（不含 locator/原始文本）；remember 用当前静止帧的 by（selector/ref，禁 point）保存唯一可操作非敏感元素，只写本地、不发设备、无需租约；forget 删除指定键。稳定 ASCII 语义键；连续 3 次 miss 软隔离，remember 或显式 by 成功会恢复。',
  parameters: {
    action: e('list（默认）、forget、remember 或 search（跨渠道查询）', [
      'list',
      'forget',
      'remember',
      'search',
    ]),
    target_id: s('已 attach 的目标 ID；list/forget/remember 必填，search 不需要'),
    memory_key: s('forget/remember 时必填；1..96 位字母数字和 _.:-'),
    by: o('remember 时的元素定位器（不含 point），如 auto_find_element 返回的 selector 或当前有效 ref', {
      additionalProperties: true,
    }),
    frame_path: a('查看/删除/保存记忆所用 frame 路径，默认当前附件 frame', { type: 'string' }),
    limit: i('list 返回上限（1..100，默认 20）'),
    kind: e('search 的渠道平台过滤', ['android', 'ios', 'harmony', 'web', 'webview']),
    transport: e('search 的传输通道过滤', [
      'adb',
      'playwright',
      'cdp',
      'appium',
      'uiautodev',
      'uiautomator2',
      'iphone-control',
    ]),
    terminal: s('search 的稳定终端过滤（如 serial:xxx / origin:https://... / target:xxx）'),
    query: s('search 的关键字过滤（键/角色/标签/应用/页面/frame/终端，最多 200 字符）'),
    offset: i('search 的分页偏移（0..1000000，默认 0）'),
    timeout_ms: i('等待当前静止帧的截止毫秒（100..60000，默认 5000）'),
  },
  output: output({
    action: outString,
    scope: outString,
    target_id: outString,
    session_id: outString,
    context: outObj,
    facets: outArr,
    items: outArr,
    total: outInt,
    returned: outInt,
    truncated: outBool,
    memory_key: outNullableString,
    context_hash: outNullableString,
    removed: outNullableInt,
    status: outNullableString,
    reason: outNullableString,
    role: outString,
    label: outNullableString,
    hits: outInt,
    misses: outInt,
    quarantined: outBool,
    last_failure_at: outNullableInt,
    last_failure_reason: outNullableString,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      const action =
        enumValue(args.action, '/action', ['list', 'forget', 'remember', 'search'] as const) ?? 'list';
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 60_000) ?? 5_000;
      const framePath = validateFramePathInput(args.frame_path);
      if (action === 'search') {
        allowOnly(args, [
          'action',
          'kind',
          'transport',
          'terminal',
          'query',
          'limit',
          'offset',
          'timeout_ms',
        ]);
        const kind = enumValue(args.kind, '/kind', ['android', 'ios', 'harmony', 'web', 'webview'] as const);
        const transport = enumValue(args.transport, '/transport', [
          'adb',
          'playwright',
          'cdp',
          'appium',
          'uiautodev',
          'uiautomator2',
          'iphone-control',
        ] as const);
        const terminal = optString(args.terminal, '/terminal', { min: 1, max: 256 });
        const query = optString(args.query, '/query', { max: 200 });
        const limit = optInt(args.limit, '/limit', 1, 100) ?? 20;
        const offset = optInt(args.offset, '/offset', 0, 1_000_000) ?? 0;
        const found = await engine.memory.searchStored({
          ...(kind !== undefined ? { kind } : {}),
          ...(transport !== undefined ? { transport } : {}),
          ...(terminal !== undefined ? { terminal } : {}),
          ...(query !== undefined ? { query } : {}),
          limit,
          offset,
        });
        return { action: 'search', scope: 'all', ...found };
      }
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      if (action === 'remember') {
        allowOnly(args, ['action', 'target_id', 'memory_key', 'by', 'frame_path', 'timeout_ms']);
        const memoryKey = validateMemoryKey(args.memory_key, '/memory_key');
        const by = validateBy(args.by, '/by');
        return engine.memory.rememberForAttachment(
          principal,
          {
            target_id: targetId,
            memory_key: memoryKey,
            by,
            ...(framePath !== undefined ? { frame_path: framePath } : {}),
            timeout_ms: timeout,
          },
          exec.signal,
        );
      }
      if (action === 'forget') {
        allowOnly(args, ['action', 'target_id', 'memory_key', 'frame_path', 'timeout_ms']);
        const memoryKey = validateMemoryKey(args.memory_key, '/memory_key');
        return engine.memory.forgetForAttachment(
          principal,
          {
            target_id: targetId,
            memory_key: memoryKey,
            ...(framePath !== undefined ? { frame_path: framePath } : {}),
            timeout_ms: timeout,
          },
          exec.signal,
        );
      }
      allowOnly(args, ['action', 'target_id', 'frame_path', 'limit', 'timeout_ms']);
      const limit = optInt(args.limit, '/limit', 1, 100) ?? 20;
      return engine.memory.listForAttachment(
        principal,
        {
          target_id: targetId,
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          limit,
          timeout_ms: timeout,
        },
        exec.signal,
      );
    }),
});

// 6b2. auto_authorize
tool({
  name: 'authorize',
  description:
    '安全策略授权（需用户明确同意）：scope=allow_package(package+platform=android|ios|harmony)、allow_origin(origin，具体 http(s) 来源) 或 enable_system_keys。原生 DSH 调用 action=authorize（默认）会弹出审批对话框，用户允许后才持久化并热生效；MCP/无 UI 客户端得到 pending 的 request_id 与 question，必须展示给用户并取得明确同意，再 action=confirm、decision=approve、user_confirmed=true，不得自行假设同意。status 只读策略，request 只建 pending，cancel 取消。黑名单、脱敏与通道能力不可授权绕过。',
  parameters: {
    action: e('默认 authorize；request 仅建待确认；confirm 确认/拒绝 pending；cancel；status', [
      'authorize',
      'request',
      'confirm',
      'cancel',
      'status',
    ]),
    scope: e('授权范围', AUTHORIZATION_SCOPES),
    package: s('allow_package 的应用包名，例如 tv.danmaku.bili'),
    platform: e('allow_package 的平台；HarmonyOS 沿用 Android 包策略', ['android', 'ios', 'harmony']),
    origin: s('allow_origin 的具体 http(s) 来源，如 https://example.com'),
    reason: s('给用户看的申请原因（≤200 字）'),
    request_id: s('confirm/cancel 的 pending 请求 ID'),
    decision: e('confirm 的决定', ['approve', 'deny']),
    user_confirmed: b('confirm 时必须为 true 才表示用户已明确同意；MCP 不得未询问用户就传入'),
  },
  output: output({
    status: outString,
    authorized: outBool,
    changed: outBool,
    scope: outString,
    request_id: outString,
    expires_at: outInt,
    requires_user_confirmation: outBool,
    approval_channel: outString,
    summary: outString,
    detail: outString,
    preview: outObj,
    question: outObj,
    message: outString,
    removed: outBool,
    policy: outObj,
    scopes: outArr,
    pending_count: outInt,
  }),
  execute: (args, exec, engine, host) =>
    guarded(async () => {
      const principal = principalOf(exec);
      const action =
        enumValue(args.action, '/action', ['status', 'request', 'authorize', 'confirm', 'cancel'] as const) ??
        'authorize';
      const hostCtx = host?.ctx;
      const questionsService = hostCtx === undefined ? null : dshUserQuestionsFrom(hostCtx);
      const nativeUiAvailable =
        exec.principal_kind !== 'mcp' && questionsService !== null && exec.agent !== undefined;
      const approvalChannel = nativeUiAvailable
        ? 'dsh_user_questions'
        : exec.principal_kind === 'mcp'
          ? 'mcp_two_step'
          : 'unavailable';
      if (action === 'status') {
        allowOnly(args, ['action']);
        return { ...engine.authorization.status(), approval_channel: approvalChannel };
      }
      if (action === 'cancel') {
        allowOnly(args, ['action', 'request_id']);
        const requestId = reqString(args.request_id, '/request_id', { min: 1, max: 128 });
        const outcome = await engine.authorization.cancel({ request_id: requestId, principal });
        return { ...outcome, approval_channel: approvalChannel };
      }
      if (action === 'confirm') {
        allowOnly(args, ['action', 'request_id', 'decision', 'user_confirmed']);
        const requestId = reqString(args.request_id, '/request_id', { min: 1, max: 128 });
        const decision = enumValue(args.decision, '/decision', ['approve', 'deny'] as const);
        if (decision === undefined) invalid('缺少必填字段', '/decision');
        let userConfirmed = optBool(args.user_confirmed, '/user_confirmed') ?? false;
        let finalDecision: 'approve' | 'deny' = decision;
        if (decision === 'approve' && !userConfirmed && nativeUiAvailable) {
          const pending = engine.authorization.getPending(requestId);
          if (pending !== null) {
            const asked = await askDshApproval(questionsService, hostCtx!, exec, pending.question);
            if (asked === 'approved') userConfirmed = true;
            else if (asked === 'denied') finalDecision = 'deny';
          }
        }
        const outcome = await engine.authorization.confirm({
          request_id: requestId,
          decision: finalDecision,
          user_confirmed: userConfirmed,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      // request / authorize：先校验并创建 pending，只有用户同意才应用。
      allowOnly(args, ['action', 'scope', 'package', 'platform', 'origin', 'reason']);
      const scope = enumValue(args.scope, '/scope', AUTHORIZATION_SCOPES);
      if (scope === undefined) invalid('缺少必填字段', '/scope');
      const packageName = optString(args.package, '/package', { min: 1, max: 128 });
      const platform = enumValue(args.platform, '/platform', ['android', 'ios', 'harmony'] as const);
      const origin = optString(args.origin, '/origin', { min: 1, max: 512 });
      const reason = optString(args.reason, '/reason', { max: 200 });
      const input: AuthorizationInput = {
        scope: scope as AuthorizationScope,
        ...(packageName !== undefined ? { package: packageName } : {}),
        ...(platform !== undefined ? { platform: platform as AuthorizationPlatform } : {}),
        ...(origin !== undefined ? { origin } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      const requested = await engine.authorization.request(principal, input);
      if (
        action === 'request' ||
        requested.status !== 'pending_user_confirmation' ||
        requested.request_id === undefined
      ) {
        return { ...requested, approval_channel: approvalChannel };
      }
      if (!nativeUiAvailable) {
        return {
          ...requested,
          approval_channel: approvalChannel,
          message:
            '已创建待确认请求，策略尚未改变。必须先向用户展示 question 并取得明确允许，然后调用 auto_authorize(action:"confirm", request_id, decision:"approve", user_confirmed:true)。',
        };
      }
      const asked = await askDshApproval(questionsService, hostCtx!, exec, requested.question);
      if (asked === 'approved') {
        const outcome = await engine.authorization.confirm({
          request_id: requested.request_id,
          decision: 'approve',
          user_confirmed: true,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      if (asked === 'denied') {
        const outcome = await engine.authorization.confirm({
          request_id: requested.request_id,
          decision: 'deny',
          user_confirmed: false,
          principal,
        });
        return { ...outcome, approval_channel: approvalChannel };
      }
      return {
        ...requested,
        approval_channel: 'unavailable',
        message:
          '未取得用户明确确认（审批 UI 不可用或被取消），策略尚未改变。请把 question 交给用户并显式询问；取得明确允许后再调用 confirm 且 user_confirmed=true。',
      };
    }),
});

// 6c. auto_schedule
tool({
  name: 'schedule',
  description:
    '管理定时计划（需 features.target_explorer_ui=true）：list 返回紧凑计划摘要；save 创建/更新（新建需 name、rule、source，更新给 schedule_id 可局部修改）；enable/disable 切换；run_now 立即触发一次并返回计划与新任务摘要；delete 删除（可带 expected_revision 防覆盖）。只写本机计划与队列，不直接操作设备；实际设备写入由任务内用例的租约/安全策略约束。',
  parameters: {
    action: e('操作：list/save/enable/disable/run_now/delete，默认 list', [
      'list',
      'save',
      'enable',
      'disable',
      'run_now',
      'delete',
    ]),
    schedule_id: s('save 更新、enable/disable/run_now/delete 时必填'),
    name: s('计划名称（新建必填）'),
    description: s('可选说明'),
    enabled: b('save 时是否启用'),
    rule: o('执行规则 {frequency:"daily"|"weekdays",hour:0-23,minute:0-59}'),
    source: o('任务来源 {type:"preset",preset:"smoke"} 或 {type:"definition",definition_id:"..."}'),
    expected_revision: i('删除时的乐观并发版本（可选）'),
  },
  output: output({
    action: outString,
    schedule: outObj,
    schedule_id: outNullableString,
    items: outArr,
    total: outInt,
    now_ms: outInt,
    removed: outBool,
    run: outObj,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      const action =
        enumValue(args.action, '/action', [
          'list',
          'save',
          'enable',
          'disable',
          'run_now',
          'delete',
        ] as const) ?? 'list';
      allowOnly(args, [
        'action',
        'schedule_id',
        'name',
        'description',
        'enabled',
        'rule',
        'source',
        'expected_revision',
      ]);
      // expected_revision 只用于 delete；若对所有 action 放行，save/enable 等
      // 带该字段会被静默忽略，调用方误以为并发保护生效。
      if (args.expected_revision !== undefined && action !== 'delete') {
        invalid('expected_revision 仅用于 delete', '/expected_revision');
      }
      const explorer = engine.explorer;
      if (explorer === null) {
        throw new AutomationError(
          'CAPABILITY_UNSUPPORTED',
          '定时计划服务未启用（features.target_explorer_ui=false）',
          {
            retryable: false,
            details: { reason: 'task_service_disabled', feature: 'target_explorer_ui' },
          },
        );
      }
      const ctx = { principal: { id: principal }, connection_id: `tools:${principal}` } as never;
      const scheduleId = optString(args.schedule_id, '/schedule_id', { min: 1, max: 64 });
      if (action === 'list') return { action, ...(await explorer.listSchedules(ctx)) };
      if (action === 'save') {
        const body: Record<string, unknown> = {};
        if (scheduleId !== undefined) body.schedule_id = scheduleId;
        if (args.name !== undefined) body.name = reqString(args.name, '/name', { min: 1, max: 200 });
        if (args.description !== undefined)
          body.description = reqString(args.description, '/description', { min: 0, max: 500 });
        if (args.enabled !== undefined) body.enabled = optBool(args.enabled, '/enabled');
        if (args.rule !== undefined) body.rule = asObject(args.rule, '/rule');
        if (args.source !== undefined) body.source = asObject(args.source, '/source');
        return { action, schedule: await explorer.saveSchedule(body, ctx) };
      }
      if (scheduleId === undefined) invalid(`${action} 需要 schedule_id`, '/schedule_id');
      if (action === 'enable' || action === 'disable') {
        return {
          action,
          schedule: await explorer.saveSchedule(
            { schedule_id: scheduleId, enabled: action === 'enable' },
            ctx,
          ),
        };
      }
      if (action === 'run_now') {
        const result = await explorer.runScheduleNow({ schedule_id: scheduleId }, ctx);
        const run = result.run as unknown as Record<string, unknown>;
        return {
          action,
          schedule: result.schedule,
          run:
            run !== null && typeof run === 'object' && !Array.isArray(run)
              ? {
                  run_id: run.run_id,
                  status: run.status,
                  progress: run.progress,
                  summary: run.summary,
                }
              : {},
        };
      }
      const expected = optInt(args.expected_revision, '/expected_revision', 1, 1_000_000_000);
      return {
        action,
        ...(await explorer.deleteSchedule(
          { schedule_id: scheduleId, ...(expected !== undefined ? { expected_revision: expected } : {}) },
          ctx,
        )),
      };
    }),
});

// 7. auto_act
tool({
  name: 'act',
  description:
    '执行受控写动作；须本人有效租约与 cmd_id，同 (target,principal,cmd_id) 同指纹幂等且至多派发一次（不同指纹 IDEMPOTENCY_CONFLICT）。动作可用性由目标能力矩阵与 transport 协商：click/swipe/input/set_text 覆盖 Android/iOS/HarmonyOS/Web/WebView 的支持通道；install/uninstall 仅 Android ADB；navigate/switch_context 仅 Web/WebView；home/back/launch 视目标能力（iOS 不支持 home/back，HarmonyOS 经 uiautodev 支持 home/back/launch）。元素未就绪时等待至 timeout_ms。memory_key 优先复用当前上下文记忆，未命中可回退 by；纯记忆失败返回 element_memory_miss，连续 3 次软隔离为 element_memory_stale 且不派发。仅 applied 终态落账成功后更新 hits/候选；显式 by 成功可恢复隔离并清零失败；适配失败/不确定不计命中或 miss。结果不确定（ACTION_UNCERTAIN）永不自动重放，输入不回显。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    lease_id: s('本人有效租约 ID', { required: true }),
    cmd_id: s('幂等命令 ID，匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', { required: true }),
    action: e(
      '动作名',
      [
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
      ],
      { required: true },
    ),
    by: o(
      '定位器 {type,value,...}；click 必填；input 可选；set_text 必填；其余动作禁止。坐标点击用 {type:"point",x,y}（capture_px 数值，不是 value 字符串）',
    ),
    memory_key: s(
      '元素记忆键（1..96 位字母数字和 _.:-，仅 click/input/set_text）。优先复用当前上下文记住的元素；首次可同时给 by，成功后记录；无命中且未给 by 返回 ELEMENT_NOT_FOUND/element_memory_miss，需回退 auto_memory/auto_state/auto_query 流程',
    ),
    frame_path: a('元素定位器可用 frame 路径', { type: 'string' }),
    within: s('容器 ref（仅元素定位器可用）'),
    params: o(
      '动作专属参数；未知键拒绝。例如 click {button,count}、swipe {from:{x,y},to:{x,y},duration_ms}、input/set_text {text}、key {key}、launch {package,activity?}、install {package,apk_path}、uninstall {package,keep_data?}、navigate {url}、switch_context {frame_path}',
    ),
    wait: o('动作步骤内智能等待 {stable?,quiet_ms?,timeout_ms?}：默认快速采样并在变化后静默收敛'),
    timeout_ms: i('整命令截止毫秒（1000..600000，默认 30000）'),
  },
  output: output({
    status: outString,
    cmd_id: outString,
    action: outString,
    target_id: outString,
    session_id: outString,
    epoch: outString,
    lease_id: outString,
    fence: outInt,
    idempotent_replay: outBool,
    dispatched: outBool,
    before: outNullableObj,
    after: outNullableObj,
    diff: outNullableObj,
    post_wait: outNullableObj,
    result: outObj,
    warnings: outArr,
    memory: outNullableObj,
    resolution: outNullableObj,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, [
        'target_id',
        'lease_id',
        'cmd_id',
        'action',
        'by',
        'memory_key',
        'frame_path',
        'within',
        'params',
        'wait',
        'timeout_ms',
      ]);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const leaseId = reqString(args.lease_id, '/lease_id', { min: 1, max: 128 });
      const cmdId = reqString(args.cmd_id, '/cmd_id', {
        min: 1,
        max: 64,
        pattern: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/,
      });
      const action = enumValue(args.action, '/action', [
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
      ] as const);
      if (!action) invalid('action 必填', '/action');
      const by = args.by === undefined ? undefined : validateBy(args.by, '/by');
      const memoryKey =
        args.memory_key === undefined ? undefined : validateMemoryKey(args.memory_key, '/memory_key');
      const framePath = validateFramePathInput(args.frame_path);
      const within = optString(args.within, '/within', { min: 1, max: 64 });
      const params = optObject(args.params, '/params');
      const wait = validateWaitInput(args.wait, engine.config);
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 1000, 600_000);
      return engine.interaction.act(
        principal,
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: cmdId,
          action: action as ActionName,
          ...(by !== undefined ? { by } : {}),
          ...(memoryKey !== undefined ? { memory_key: memoryKey } : {}),
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          ...(within !== undefined ? { within } : {}),
          ...(params !== undefined ? { params } : {}),
          ...(wait !== undefined ? { wait } : {}),
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 8. auto_assert
tool({
  name: 'assert',
  description:
    '对当前有效静止帧的同一不可变快照顺序评估 1..100 条确定性断言（element_exists/element_not_exists/element_visible/element_enabled/text_equals/text_contains/count/foreground_app/url_matches）。断言不通过是正常结构化结果 passed=false，不是工具异常；评估期间帧失效会整批重试/返回 FRAME_STALE。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    assertions: a('断言数组（1..100）', { type: 'json' }),
    frame_path: a('批量默认 frame 路径', { type: 'string' }),
    continue_on_failure: b('单项失败后是否继续（默认 true）；false 时后续项为 not_run'),
    timeout_ms: i('取快照与整批提交截止毫秒（100..600000）'),
  },
  output: output({
    passed: outBool,
    total: outInt,
    passed_count: outInt,
    failed_count: outInt,
    error_count: outInt,
    not_run_count: outInt,
    results: outArr,
    frame: outObj,
    eval_attempts: outInt,
    elapsed_ms: outInt,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id', 'assertions', 'frame_path', 'continue_on_failure', 'timeout_ms']);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      if (!Array.isArray(args.assertions)) invalid('assertions 必须是数组', '/assertions');
      if (args.assertions.length < 1 || args.assertions.length > 100)
        invalid('assertions 数量必须为 1..100', '/assertions');
      const assertions = args.assertions.map((item, index) => {
        try {
          return validateAssertionInput(item, `/assertions/${index}`);
        } catch (error) {
          if (isAutomationError(error) && error.safe.code === 'CASE_INVALID') {
            invalid(
              error.safe.message,
              typeof error.safe.details?.pointer === 'string'
                ? error.safe.details.pointer
                : `/assertions/${index}`,
            );
          }
          throw error;
        }
      });
      const framePath = validateFramePathInput(args.frame_path);
      const continueOnFailure = optBool(args.continue_on_failure, '/continue_on_failure') ?? true;
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 600_000);
      return engine.assertions.assert(
        principal,
        {
          target_id: targetId,
          assertions,
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          continue_on_failure: continueOnFailure,
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 9. auto_metrics
tool({
  name: 'metrics',
  description:
    '只读聚合已有指标环/快照，不注册 holder、不触发新采样。scope=target 需要 target_id；app 需要 target_id；transport 的 target_id 可选；plugin 禁止 target_id。窗口按 metrics.max_window_ms 截断并标记 window_clamped；无样本返回 null/insufficient_data，不伪造 0。分位为最近秩。',
  parameters: {
    scope: e('聚合口径，默认 target', ['target', 'app', 'transport', 'plugin']),
    target_id: s('目标 ID（target/app 必填；plugin 禁止）'),
    window_ms: i('时间窗毫秒（1000..86400000，默认 60000）'),
  },
  output: output({
    scope: outString,
    target_id: outString,
    window_ms: outInt,
    effective_window_ms: outInt,
    window_clamped: outBool,
    window_start_ms: outInt,
    window_end_ms: outInt,
    generated_at_ms: outInt,
    sample_counts: outObj,
    insufficient_data: outBool,
    unavailable_metrics: outArr,
    frame: outObj,
    actions: outObj,
    queue: outObj,
    adapter: outObj,
    plugin: outObj,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['scope', 'target_id', 'window_ms']);
      const scope =
        enumValue(args.scope, '/scope', ['target', 'app', 'transport', 'plugin'] as const) ?? 'target';
      const targetId = optString(args.target_id, '/target_id', { min: 1, max: 128 });
      const window = optInt(args.window_ms, '/window_ms', 1000, 86_400_000);
      if (scope === 'plugin' && targetId !== undefined) invalid('plugin scope 禁止 target_id', '/target_id');
      if ((scope === 'target' || scope === 'app') && targetId === undefined)
        invalid(`${scope} scope 需要 target_id`, '/target_id');
      return engine.observability.metrics(
        principal,
        {
          scope: scope as MetricsScope,
          ...(targetId !== undefined ? { target_id: targetId } : {}),
          ...(window !== undefined ? { window_ms: window } : {}),
        },
        exec.signal,
      );
    }),
});

// 10. auto_health
tool({
  name: 'health',
  description:
    '只读缓存状态与轻量 gauge，返回插件与目标健康摘要，不触发重连/重探测/昂贵恢复。无目标时仍返回插件级健康；未知 target_id 返回 TARGET_NOT_FOUND。最多列出 50 个目标并标明截断。',
  parameters: { target_id: s('可选目标 ID；指定时只返回该目标详细健康') },
  output: output({
    status: outString,
    generated_at_ms: outInt,
    targets_total: outInt,
    targets_returned: outInt,
    targets_truncated: outBool,
    plugin: outObj,
    targets: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id']);
      const targetId = optString(args.target_id, '/target_id', { min: 1, max: 128 });
      return engine.observability.health(
        principal,
        { ...(targetId !== undefined ? { target_id: targetId } : {}) },
        exec.signal,
      );
    }),
});

// 11. auto_case
tool({
  name: 'case',
  description:
    '执行线性 JSON 用例 DSL v1（≤200步/256KiB，无变量/循环），自动 attach 并持独占租约，产出脱敏可校验证据。click/input/set_text 可带 memory_key；步骤 memory 与顶层 memory_summary 记录 saved/refreshed/hit/not_saved/miss/stale/save_failed 及问题键。hits 仅指动作 applied 复用成功，不等于用例通过；后续断言失败不回滚成功，纯记忆定位失败才计 miss/隔离。校验失败 CASE_INVALID；运行失败返回结构化 CaseResult。',
  parameters: {
    case: o(
      '用例 DSL v1 对象（必填），包含 dsl_version:1,name,target,steps 等；未知字段/脚本/循环/变量均被拒绝',
      { required: true },
    ),
    evidence: o('可选证据模式覆盖 {screenshots?,structures?,metrics?}；不影响 case_hash'),
  },
  output: output({
    case_id: outString,
    dsl_version: outInt,
    name: outString,
    status: outString,
    exit_code: outInt,
    finish_reason: outString,
    error: outNullableObj,
    started_at_ms: outInt,
    finished_at_ms: outInt,
    duration_ms: outInt,
    step_count: outInt,
    passed_steps: outInt,
    failed_steps: outInt,
    not_run_steps: outInt,
    steps: outArr,
    failed_step: outNullableInt,
    evidence: outObj,
    lease: outObj,
    warnings: outArr,
    case_hash: outString,
    memory_summary: outObj,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['case', 'evidence']);
      if (args.case === undefined) invalid('case 必填', '/case');
      asObject(args.case, '/case');
      const evidence = args.evidence === undefined ? undefined : asObject(args.evidence, '/evidence');
      if (evidence !== undefined) {
        try {
          validateEvidenceRuntimeOverride(evidence);
        } catch (error) {
          const auto = toAutomationError(error, 'INVALID_ARGUMENT');
          throw new AutomationError('INVALID_ARGUMENT', auto.safe.message, {
            retryable: false,
            details: auto.safe.details ?? {},
          });
        }
      }
      return (await engine.cases.run(
        principal,
        { case: args.case, ...(evidence !== undefined ? { evidence } : {}) },
        exec.signal,
      )) as unknown as Record<string, unknown>;
    }),
});

// 12. auto_evidence
tool({
  name: 'evidence',
  description:
    '按服务端生成的 case_id 只读返回完整且通过完整性校验的脱敏证据摘要、URI 与附件清单；不接受路径/URI。运行中/不完整/不存在/过期返回 EVIDENCE_NOT_FOUND；篡改/缺失/哈希不符返回 EVIDENCE_INTEGRITY_FAILED。',
  parameters: {
    case_id: s('用例 ID（case-...）', { required: true }),
    limit: i('附件清单返回上限（1..200，默认 50）'),
  },
  output: output({
    case_id: outString,
    status: outString,
    complete: outBool,
    memory_summary: outObj,
    evidence_status: outString,
    error: outObj,
    case_hash: outString,
    dsl_version: outInt,
    name: outString,
    started_at_ms: outInt,
    finished_at_ms: outInt,
    summary: outObj,
    uris: outObj,
    artifacts: outObj,
    integrity: outObj,
    retention_expires_at_ms: outInt,
    created_at_ms: outInt,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['case_id', 'limit']);
      const caseId = reqString(args.case_id, '/case_id', { min: 1, max: 128 });
      const limit = optInt(args.limit, '/limit', 1, 200);
      return (await engine.evidence.getEvidence(
        principal,
        { case_id: caseId, ...(limit !== undefined ? { limit } : {}) },
        exec.signal,
      )) as unknown as Record<string, unknown>;
    }),
});

// 13. auto_preview
tool({
  name: 'preview',
  description:
    '脱敏预览（thumb 长边 ≤512px 或 full 安全全图），无需附件/租约。当前有效静止帧仍为 live 时，元素可携带该帧的 frame-scoped ref（之后仍须 auto_attach、auto_lease 与策略校验才能执行）；超时或降级旧帧时返回 valid=false、stale=true，元素标记 read_only 且绝不签发 ref。可恢复 Idle 或开启预览会话，预览 holder 在返回时释放；无可用帧时返回 STABILITY_TIMEOUT。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    mode: e('预览模式，默认 thumb', ['thumb', 'full']),
    include_tree: b('返回有界脱敏安全树'),
    frame_path: a('仅影响安全树/元素摘要的 frame 范围', { type: 'string' }),
    max_elements: i('元素摘要上限（1..100，默认 20）'),
    timeout_ms: i('等待截止毫秒（100..60000）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    mode: outString,
    observation_only: outBool,
    valid: outBool,
    stale: outBool,
    stale_reason: outString,
    seq: outInt,
    tree_hash: outString,
    frame_age_ms: outInt,
    published_at_ms: outInt,
    image: outObj,
    tree_summary: outString,
    elements: outArr,
    elements_total: outInt,
    tree: outObj,
    health: outObj,
    warnings: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id', 'mode', 'include_tree', 'frame_path', 'max_elements', 'timeout_ms']);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const mode = enumValue(args.mode, '/mode', ['thumb', 'full'] as const) ?? 'thumb';
      const includeTree = optBool(args.include_tree, '/include_tree') ?? false;
      const framePath = validateFramePathInput(args.frame_path);
      const maxElements = optInt(args.max_elements, '/max_elements', 1, 100);
      const timeout = optInt(args.timeout_ms, '/timeout_ms', 100, 60_000);
      return engine.observation.preview(
        principal,
        {
          target_id: targetId,
          mode,
          include_tree: includeTree,
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          ...(maxElements !== undefined ? { max_elements: maxElements } : {}),
          ...(timeout !== undefined ? { timeout_ms: timeout } : {}),
        },
        exec.signal,
      );
    }),
});

// 14/15. Optional LocalAI tools, registered only when features.local_ai=true.
tool({
  name: 'local_ai_status',
  description:
    '仅在 features.local_ai=true 时注册：返回 LocalAI 开关、轻量状态探测（5 秒缓存，不推理不加载模型）、缓存与并发限流状态、以及非回环端点的数据出境风险标记。不可用作为状态字段返回，不抛错。',
  parameters: {},
  output: output({
    enabled: outBool,
    available: outBool,
    provider: outString,
    endpoint_label: outString,
    text_model: outString,
    vision_model: outString,
    degraded: outBool,
    last_error: outObj,
    last_ok_at_ms: outInt,
    cache: outObj,
    limiter: outObj,
    data_egress_risk: outBool,
    schema_version: outInt,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, []);
      if (!engine.localAI) {
        throw new AutomationError('INTERNAL_ERROR', 'LocalAI 服务未装配', {
          retryable: false,
          details: { reason: 'local_ai_not_initialized' },
        });
      }
      return engine.localAI.status(principal, exec.signal);
    }),
});

tool({
  name: 'summarize',
  description:
    '仅在 features.local_ai=true 时注册：对当前有效静止帧生成规则摘要，并在本地模型可用时按安全模板增强；模型输出仅经 schema/candidate_key/置信度校验后作为辅助摘要返回，永不进入控制/授权路径。适合作为 auto_find_element 确定性查找无结果/描述抽象时的语义兜底：返回的 candidates 只是建议，需按标签再用 auto_query 或 auto_find_element 确认，不能绕过 ref/租约/安全策略。失败/非法输出降级为规则摘要并标 degraded；无安全结构且 OCR/VLM 不可用时返回 LOCAL_AI_UNAVAILABLE。',
  parameters: {
    target_id: s('目标 ID', { required: true }),
    max_tokens: i('输出摘要预算（64..max_output_tokens，默认 512）'),
  },
  output: output({
    target_id: outString,
    session_id: outString,
    epoch: outString,
    seq: outInt,
    tree_hash: outString,
    source: outString,
    degraded: outNullableString,
    confidence: { type: 'number' },
    truncated: outBool,
    max_tokens: outInt,
    summary: outString,
    candidates: outArr,
    provenance: outObj,
    cache_hit: outBool,
    elapsed_ms: outInt,
    warnings: outArr,
  }),
  execute: (args, exec, engine) =>
    guarded(async () => {
      const principal = principalOf(exec);
      allowOnly(args, ['target_id', 'max_tokens']);
      const targetId = reqString(args.target_id, '/target_id', { min: 1, max: 128 });
      const maxTokens = optInt(args.max_tokens, '/max_tokens', 64, 2048) ?? 512;
      if (maxTokens > engine.config.local_ai.max_output_tokens)
        invalid(
          `max_tokens 不得超过 local_ai.max_output_tokens=${engine.config.local_ai.max_output_tokens}`,
          '/max_tokens',
        );
      if (!engine.localAI) {
        throw new AutomationError('INTERNAL_ERROR', 'LocalAI 服务未装配', {
          retryable: false,
          details: { reason: 'local_ai_not_initialized' },
        });
      }
      return engine.localAI.summarize(principal, { target_id: targetId, max_tokens: maxTokens }, exec.signal);
    }),
});

/**
 * Register the 19 core tools (+2 optional LocalAI tools when enabled). Any
 * registration failure rolls back all tools registered by this call; no partial
 * surface is left behind.
 */
export function registerAutomationTools(
  ctx: DshToolContext,
  engine: Engine,
  config: ResolvedConfig,
): () => void {
  const disposers: Array<() => void> = [];
  const optionalNames = new Set(['local_ai_status', 'summarize']);
  const prefix = config.tool_prefix;
  try {
    for (const spec of TOOL_LIST) {
      if (optionalNames.has(spec.name) && !config.features.local_ai) continue;
      const fullName = `${prefix}${spec.name}`;
      const tool = defineTool({
        name: fullName,
        description: spec.description,
        parameters: spec.parameters,
        output: spec.output,
        execute: async (args: unknown, exec: { signal: AbortSignal; agent?: { readonly id?: string } }) =>
          spec.execute(args as Record<string, unknown>, exec, engine, { ctx }),
      } as never);
      const dispose = ctx.tools.register(tool);
      disposers.push(dispose);
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // rollback continues so no partial tool set survives
      }
    }
    throw error;
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // tool unregister is best-effort; host unloads registrations with the scope
      }
    }
  };
}

export { ToolTransportError };
