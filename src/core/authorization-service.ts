import crypto from 'node:crypto';
import { VALID_PACKAGE } from '../contracts/constants.js';
import { AutomationError, isAutomationError } from '../contracts/errors.js';
import type { AuditRecord } from '../contracts/types.js';
import { originMatchesPatterns, parseOrigins } from '../config/validate-config.js';
import {
  persistSafetyPolicy,
  runtimeSafetyFor,
  type PersistedSafetyPolicy,
  type SafetyPolicyView,
} from './runtime-safety.js';
import type { RuntimeCore } from './runtime-core.js';

/** 可经用户显式确认后放宽的运行时安全策略范围。黑名单/脱敏等不可放宽项不在其中。 */
export const AUTHORIZATION_SCOPES = ['allow_package', 'allow_origin', 'enable_system_keys'] as const;
export type AuthorizationScope = (typeof AUTHORIZATION_SCOPES)[number];

export type AuthorizationPlatform = 'android' | 'ios' | 'harmony';

export interface AuthorizationInput {
  scope: AuthorizationScope;
  package?: string;
  platform?: AuthorizationPlatform;
  origin?: string;
  reason?: string;
}

export interface AuthorizationQuestionOption {
  label: string;
  description?: string;
}

/** 与 DSH userQuestions 的 AskUserQuestionItem 结构兼容的审批问题。 */
export interface AuthorizationQuestion {
  id: string;
  header: string;
  question: string;
  detail: string;
  options: AuthorizationQuestionOption[];
  intent: {
    kind: 'approval';
    approve: string;
    reject: string;
    subject: { name: string };
    display: {
      question: { en: string; zh: string };
      detail: { en: string; zh: string };
      approve: { en: string; zh: string };
      reject: { en: string; zh: string };
    };
  };
}

export interface PendingAuthorizationView {
  status: 'pending_user_confirmation';
  authorized: false;
  changed: false;
  requires_user_confirmation: true;
  request_id: string;
  expires_at: number;
  scope: AuthorizationScope;
  summary: string;
  detail: string;
  preview: Record<string, string | boolean | null>;
  question: AuthorizationQuestion;
}

export interface AuthorizationOutcome {
  status:
    | 'already_allowed'
    | 'pending_user_confirmation'
    | 'authorized'
    | 'denied_by_user'
    | 'cancelled'
    | 'policy';
  authorized: boolean;
  changed: boolean;
  scope?: AuthorizationScope;
  request_id?: string;
  expires_at?: number;
  requires_user_confirmation?: boolean;
  summary?: string;
  detail?: string;
  preview?: Record<string, string | boolean | null>;
  question?: AuthorizationQuestion;
  removed?: boolean;
  policy?: SafetyPolicyView;
  scopes?: readonly AuthorizationScope[];
  pending_count?: number;
  message?: string;
}

interface PreparedChange {
  already: boolean;
  scope: AuthorizationScope;
  summary: string;
  detail: string;
  preview: Record<string, string | boolean | null>;
  build(snapshot: SafetyPolicyView): PersistedSafetyPolicy;
}

interface PendingAuthorization {
  view: PendingAuthorizationView;
  input: AuthorizationInput;
  requested_by: string;
}

/** 待确认授权请求的有效期；过期后必须重新发起，不能复用旧授权。 */
export const AUTHORIZATION_TTL_MS = 5 * 60_000;
const AUTHORIZATION_MAX_PENDING = 64;
const APPROVE_LABEL = '允许';
const REJECT_LABEL = '拒绝';

function invalid(pointer: string, message: string, reason: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer, reason },
  });
}

function denied(reason: string, message: string, hint: string, extra: Record<string, string> = {}): never {
  throw new AutomationError('PERMISSION_DENIED', message, {
    retryable: false,
    hint,
    details: { reason, ...extra },
  });
}

function toPersisted(snapshot: SafetyPolicyView): PersistedSafetyPolicy {
  return {
    version: 1,
    allow_system_keys: snapshot.allow_system_keys,
    terminals: {
      android: {
        whitelist: [...snapshot.terminals.android.whitelist],
        blacklist: [...snapshot.terminals.android.blacklist],
      },
      web: {
        whitelist: [...snapshot.terminals.web.whitelist],
        blacklist: [...snapshot.terminals.web.blacklist],
      },
      ios: {
        whitelist: [...snapshot.terminals.ios.whitelist],
        blacklist: [...snapshot.terminals.ios.blacklist],
      },
    },
  };
}

/**
 * 管理需要用户明确同意的运行时安全策略变更。
 *
 * 只有可放宽且非黑名单的条目可申请：应用包白名单、Web 来源白名单、系统键开关。
 * 申请本身不修改策略；必须由用户确认（DSH 审批 UI 或显式 user_confirmed=true
 * 的两步确认）后，才经 persistSafetyPolicy 持久化并立即热更新共享 RuntimeSafety。
 * 审批请求仅保存在内存、绑定不可预测 request_id、5 分钟过期且一次性消费。
 */
export class AuthorizationService {
  private readonly pending = new Map<string, PendingAuthorization>();

  constructor(private readonly core: RuntimeCore) {}

  status(): AuthorizationOutcome {
    this.prune();
    return {
      status: 'policy',
      authorized: true,
      changed: false,
      policy: runtimeSafetyFor(this.core.config).snapshot(),
      scopes: AUTHORIZATION_SCOPES,
      pending_count: this.pending.size,
      message:
        '使用 auto_authorize 申请 allow_package / allow_origin / enable_system_keys；需用户显式同意后才会生效。黑名单与脱敏不可授权放宽。',
    };
  }

  private prepare(input: AuthorizationInput): PreparedChange {
    const scope = input.scope;
    if (!AUTHORIZATION_SCOPES.includes(scope))
      invalid('/scope', 'scope 必须是受支持的授权范围', 'scope_invalid');
    const snapshot = runtimeSafetyFor(this.core.config).snapshot();
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 200) : '';

    if (scope === 'enable_system_keys') {
      const already = snapshot.allow_system_keys;
      return {
        already,
        scope,
        summary: '允许系统按键与导航键（key / home / back）',
        detail:
          '启用后，符合通道能力声明的系统按键与导航动作（含 Android/HarmonyOS 的 key、home、back）将按正常策略执行；仍受应用包白名单、Web 来源白名单与通道能力约束。' +
          (reason.length > 0 ? ` 申请原因：${reason}` : ''),
        preview: { allow_system_keys: true },
        build: (current) => {
          const next = toPersisted(current);
          next.allow_system_keys = true;
          return next;
        },
      };
    }

    if (scope === 'allow_package') {
      const pkg = typeof input.package === 'string' ? input.package.trim() : '';
      if (pkg.length === 0 || pkg.length > 128 || !VALID_PACKAGE.test(pkg)) {
        invalid('/package', 'package 必须是合法的应用包名', 'package_invalid');
      }
      const rawPlatform = input.platform ?? 'android';
      if (rawPlatform !== 'android' && rawPlatform !== 'ios' && rawPlatform !== 'harmony') {
        invalid('/platform', 'platform 必须是 android、ios 或 harmony', 'platform_invalid');
      }
      // HarmonyOS 沿用 Android 包策略（uiautodev harmony 通道与工作台安全策略一致）。
      const terminal = rawPlatform === 'ios' ? 'ios' : 'android';
      const table = snapshot.terminals[terminal];
      if (table.blacklist.includes(pkg)) {
        denied(
          'package_blacklisted',
          `应用包 ${pkg} 在 ${terminal} 终端黑名单中，不能通过授权加入白名单`,
          '黑名单优先且不可经 auto_authorize 绕过；请在工作台安全策略中显式移除黑名单或切换到已允许的应用。',
          { package: pkg, terminal },
        );
      }
      const already = table.whitelist.includes(pkg);
      const platformLabel = terminal === 'ios' ? 'iOS' : rawPlatform === 'harmony' ? 'HarmonyOS' : 'Android';
      return {
        already,
        scope,
        summary: `允许 ${platformLabel} 应用包 ${pkg}`,
        detail:
          `将应用包 ${pkg} 加入 ${terminal} 终端的 allowed_packages 白名单。授权仅影响该平台的应用包范围，不修改黑名单、Web 来源或系统键开关；` +
          `黑名单优先规则与脱敏仍生效。` +
          (reason.length > 0 ? ` 申请原因：${reason}` : ''),
        preview: { package: pkg, platform: terminal },
        build: (current) => {
          const next = toPersisted(current);
          next.terminals[terminal].whitelist = [
            ...new Set([...next.terminals[terminal].whitelist, pkg]),
          ].sort();
          return next;
        },
      };
    }

    // scope === allow_origin
    const rawOrigin = typeof input.origin === 'string' ? input.origin.trim() : '';
    if (rawOrigin.length === 0 || rawOrigin.length > 512) {
      invalid('/origin', 'origin 必须是 http(s) 来源，例如 https://example.com', 'origin_invalid');
    }
    let normalized: string;
    try {
      // 用户常粘贴带单个尾斜杠的来源（如 http://127.0.0.1:43179/）；按来源规范化
      // 接受它，但含 path/query/hash 的完整 URL 仍被 parseOrigins 拒绝。
      const candidate = rawOrigin.endsWith('/') ? rawOrigin.slice(0, -1) : rawOrigin;
      const parsed = parseOrigins([candidate], ['/origin']);
      normalized = parsed.normalized[0] ?? '';
    } catch (error) {
      throw new AutomationError('INVALID_ARGUMENT', 'origin 必须是 scheme://host[:port] 来源', {
        retryable: false,
        details: {
          pointer: '/origin',
          reason: isAutomationError(error) ? 'origin_invalid' : 'origin_invalid',
        },
      });
    }
    if (normalized.length === 0 || normalized.includes('*')) {
      invalid('/origin', '只允许申请具体来源，不能授权通配来源', 'origin_wildcard_not_allowed');
    }
    const web = snapshot.terminals.web;
    // 运行时快照里的终端列表仍是原始字符串；按与 RuntimeSafety 相同的
    // 解析规则编译为 OriginPattern 后做黑名单优先、白名单匹配。
    const blacklistPatterns = parseOrigins(web.blacklist, ['policy', 'blacklist']).parsed;
    const whitelistPatterns = parseOrigins(web.whitelist, ['policy', 'whitelist']).parsed;
    if (originMatchesPatterns(blacklistPatterns, normalized)) {
      denied(
        'origin_blacklisted',
        `来源 ${normalized} 在 Web 黑名单中，不能通过授权加入白名单`,
        '黑名单优先且不可经 auto_authorize 绕过；请在工作台安全策略中显式移除黑名单或切换页面。',
        { origin: normalized },
      );
    }
    const already = originMatchesPatterns(whitelistPatterns, normalized);
    return {
      already,
      scope,
      summary: `允许 Web 来源 ${normalized}`,
      detail:
        `将来源 ${normalized} 加入 Web allowed_origins 白名单。授权仅影响该具体来源，不修改其他来源、黑名单或系统键开关；敏感输入脱敏与黑名单优先仍生效。` +
        (reason.length > 0 ? ` 申请原因：${reason}` : ''),
      preview: { origin: normalized },
      build: (current) => {
        const next = toPersisted(current);
        next.terminals.web.whitelist = [...new Set([...next.terminals.web.whitelist, normalized])].sort();
        return next;
      },
    };
  }

  private questionFor(prepared: PreparedChange): AuthorizationQuestion {
    return {
      id: 'safety_authorization',
      header: 'AutoTest 安全授权',
      question: `允许以下安全策略变更吗？\n${prepared.summary}`,
      detail: prepared.detail,
      options: [
        { label: APPROVE_LABEL, description: '允许此次变更并立即生效' },
        { label: REJECT_LABEL, description: '拒绝，保持当前安全策略不变' },
      ],
      intent: {
        kind: 'approval',
        approve: APPROVE_LABEL,
        reject: REJECT_LABEL,
        subject: { name: 'AutoTest 安全策略' },
        display: {
          question: {
            en: 'Allow this AutoTest safety policy change?',
            zh: '允许此次 AutoTest 安全策略变更吗？',
          },
          detail: { en: prepared.detail, zh: prepared.detail },
          approve: { en: 'Allow', zh: APPROVE_LABEL },
          reject: { en: 'Reject', zh: REJECT_LABEL },
        },
      },
    };
  }

  private prune(): void {
    const now = this.core.clock.wall_now_ms();
    for (const [id, pending] of this.pending) {
      if (pending.view.expires_at <= now) this.pending.delete(id);
    }
  }

  private async audit(
    event_type: string,
    outcome: AuditRecord['outcome'],
    principal: string,
    input: AuthorizationInput | null,
    details: Record<string, string | number | boolean | null | string[]>,
  ): Promise<void> {
    await this.core.audit({
      occurred_at: this.core.clock.wall_now_ms(),
      principal_id: principal as AuditRecord['principal_id'],
      event_type,
      kind: 'action',
      outcome,
      action: input?.scope !== undefined ? `authorize:${input.scope}` : 'authorize',
      error_code: outcome === 'ok' ? null : 'PERMISSION_DENIED',
      duration_ms: null,
      details_safe: details,
    });
  }

  /**
   * 创建一次性待确认请求。此方法绝不修改策略；返回的问题可直接交给 DSH
   * userQuestions（intent=approval）或由外部 MCP 客户端展示给用户。
   */
  async request(principal: string, input: AuthorizationInput): Promise<AuthorizationOutcome> {
    this.prune();
    let prepared: PreparedChange;
    try {
      prepared = this.prepare(input);
    } catch (error) {
      await this.audit('safety.authorization_requested', 'denied', principal, input, {
        reason:
          isAutomationError(error) && typeof error.safe.details?.reason === 'string'
            ? error.safe.details.reason
            : 'authorization_invalid',
      });
      throw error;
    }
    if (prepared.already) {
      await this.audit('safety.authorization_requested', 'ok', principal, input, {
        already_allowed: true,
        scope: prepared.scope,
      });
      return {
        status: 'already_allowed',
        authorized: true,
        changed: false,
        scope: prepared.scope,
        summary: prepared.summary,
        detail: prepared.detail,
        preview: prepared.preview,
        policy: runtimeSafetyFor(this.core.config).snapshot(),
      };
    }
    while (this.pending.size >= AUTHORIZATION_MAX_PENDING) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const now = this.core.clock.wall_now_ms();
    const requestId = `auth-${crypto.randomUUID()}`;
    const view: PendingAuthorizationView = {
      status: 'pending_user_confirmation',
      authorized: false,
      changed: false,
      requires_user_confirmation: true,
      request_id: requestId,
      expires_at: now + AUTHORIZATION_TTL_MS,
      scope: prepared.scope,
      summary: prepared.summary,
      detail: prepared.detail,
      preview: prepared.preview,
      question: this.questionFor(prepared),
    };
    this.pending.set(requestId, { view, input, requested_by: principal });
    await this.audit('safety.authorization_requested', 'ok', principal, input, {
      request_id: requestId,
      scope: prepared.scope,
      requires_user_confirmation: true,
    });
    return { ...view };
  }

  /** 读取仍有效的待确认请求；不会消费或修改状态。 */
  getPending(requestId: string): PendingAuthorizationView | null {
    this.prune();
    const pending = this.pending.get(requestId);
    return pending === undefined ? null : { ...pending.view, preview: { ...pending.view.preview } };
  }

  /**
   * 确认或拒绝待确认请求。approve 必须携带用户明确同意（DSH 审批 UI 的结果或
   * 外部 MCP 客户端在真实询问用户后传入 user_confirmed=true），否则保持 pending。
   */
  async confirm(input: {
    request_id: string;
    decision: 'approve' | 'deny';
    user_confirmed: boolean;
    principal: string;
  }): Promise<AuthorizationOutcome> {
    this.prune();
    const pending = this.pending.get(input.request_id);
    if (pending === undefined) {
      throw new AutomationError('INVALID_ARGUMENT', '授权请求不存在、已过期或已被处理', {
        retryable: false,
        details: { pointer: '/request_id', reason: 'authorization_request_not_found' },
      });
    }
    if (input.decision !== 'approve' && input.decision !== 'deny') {
      invalid('/decision', 'decision 必须是 approve 或 deny', 'decision_invalid');
    }
    if (input.decision === 'deny') {
      this.pending.delete(input.request_id);
      await this.audit('safety.authorization_denied', 'denied', input.principal, pending.input, {
        request_id: input.request_id,
        scope: pending.input.scope,
      });
      return {
        status: 'denied_by_user',
        authorized: false,
        changed: false,
        scope: pending.input.scope,
        request_id: input.request_id,
        removed: true,
      };
    }
    if (input.user_confirmed !== true) {
      await this.audit('safety.authorization_confirmed', 'denied', input.principal, pending.input, {
        request_id: input.request_id,
        scope: pending.input.scope,
        reason: 'user_confirmation_required',
      });
      denied(
        'user_confirmation_required',
        '该安全策略变更需要用户明确同意后才能应用',
        '在 DSH 中直接调用原生 auto_authorize（会弹出审批对话框），或先把 question 展示给用户并用 ask_user_question 取得明确允许，再带 user_confirmed=true 确认；不要自行假设用户已同意。',
        { request_id: input.request_id, scope: pending.input.scope },
      );
    }
    let prepared: PreparedChange;
    try {
      prepared = this.prepare(pending.input);
    } catch (error) {
      this.pending.delete(input.request_id);
      await this.audit('safety.authorization_applied', 'denied', input.principal, pending.input, {
        request_id: input.request_id,
        scope: pending.input.scope,
        reason: 'policy_recheck_failed',
      });
      throw error;
    }
    if (prepared.already) {
      this.pending.delete(input.request_id);
      return {
        status: 'already_allowed',
        authorized: true,
        changed: false,
        scope: prepared.scope,
        request_id: input.request_id,
        removed: true,
        summary: prepared.summary,
        policy: runtimeSafetyFor(this.core.config).snapshot(),
      };
    }
    const snapshot = runtimeSafetyFor(this.core.config).snapshot();
    const next = prepared.build(snapshot);
    try {
      const view = await persistSafetyPolicy({
        stateStore: this.core.stateStore,
        config: this.core.config,
        policy: next,
        now_ms: this.core.clock.wall_now_ms(),
        principal: `authorization:${input.principal}`.slice(0, 256),
      });
      this.pending.delete(input.request_id);
      await this.audit('safety.authorization_applied', 'ok', input.principal, pending.input, {
        request_id: input.request_id,
        scope: prepared.scope,
        ...prepared.preview,
      });
      this.core.logger.log('info', 'safety.authorization_applied', {
        scope: prepared.scope,
        requested_by: pending.requested_by.slice(0, 96),
        confirmed_by: input.principal.slice(0, 96),
      });
      return {
        status: 'authorized',
        authorized: true,
        changed: true,
        scope: prepared.scope,
        request_id: input.request_id,
        removed: true,
        summary: prepared.summary,
        detail: prepared.detail,
        preview: prepared.preview,
        policy: view,
      };
    } catch (error) {
      await this.audit('safety.authorization_applied', 'error', input.principal, pending.input, {
        request_id: input.request_id,
        scope: prepared.scope,
        reason: 'policy_persist_failed',
      });
      throw error;
    }
  }

  async cancel(input: { request_id: string; principal: string }): Promise<AuthorizationOutcome> {
    this.prune();
    const pending = this.pending.get(input.request_id);
    const removed = pending !== undefined && this.pending.delete(input.request_id);
    if (pending !== undefined) {
      await this.audit('safety.authorization_cancelled', 'cancelled', input.principal, pending.input, {
        request_id: input.request_id,
        scope: pending.input.scope,
      });
    }
    return {
      status: 'cancelled',
      authorized: false,
      changed: false,
      request_id: input.request_id,
      removed,
    };
  }
}
