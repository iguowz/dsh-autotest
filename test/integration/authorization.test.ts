import { describe, expect, it } from 'vitest';
import { runtimeSafetyFor } from '../../src/core/runtime-safety.js';
import type { SafetyPolicyView } from '../../src/core/runtime-safety.js';
import { registerAutomationTools } from '../../src/transports/dsh-tools/register.js';
import { createTestHarness, type Harness } from '../support/engine-harness.js';

type Tool = {
  execute: (
    args: Record<string, unknown>,
    exec: { signal: AbortSignal; agent?: { readonly id?: string }; principal_kind?: 'dsh-agent' | 'mcp' },
    engine: Harness['engine'],
    host?: { ctx: unknown },
  ) => Promise<Record<string, unknown>>;
};

interface QuestionCall {
  questions: Array<{
    id: string;
    question: string;
    options?: Array<{ label: string }>;
    intent?: {
      kind: string;
      approve?: string;
      reject?: string;
      display?: { approve?: { en?: string; zh?: string } };
    };
    detail?: string;
  }>;
  agent?: unknown;
}

function register(
  harness: Harness,
  options: {
    ask?: (request: QuestionCall) => Promise<{ answers: Array<{ id: string; selected: string[] }> }>;
  } = {},
): { tools: Map<string, Tool>; ctx: unknown } {
  const tools = new Map<string, Tool>();
  const ctx = {
    tools: {
      register(tool: unknown) {
        const entry = tool as Tool & { name: string };
        tools.set(entry.name, entry);
        return () => {
          tools.delete(entry.name);
        };
      },
    },
    get(name: string) {
      if (name === 'userQuestions' && options.ask !== undefined) return { ask: options.ask };
      return undefined;
    },
  };
  registerAutomationTools(ctx as never, harness.engine, harness.engine.config);
  return { tools, ctx };
}

function execFor(
  id = 'auth-session',
  principal_kind?: 'dsh-agent' | 'mcp',
): {
  signal: AbortSignal;
  agent: { id: string };
  principal_kind?: 'dsh-agent' | 'mcp';
} {
  return {
    signal: new AbortController().signal,
    agent: { id },
    ...(principal_kind !== undefined ? { principal_kind } : {}),
  };
}

async function persistedPolicy(h: Harness): Promise<SafetyPolicyView | null> {
  const record = await h.stateStore.transaction((tx) => tx.workbenchSettings.get('safety_policy'));
  return record === null ? null : (JSON.parse(record.value_json) as SafetyPolicyView);
}

describe('explicit user authorization for runtime safety policy', () => {
  it('creates a pending request, requires explicit confirmation, persists and hot-applies package/origin/system-key changes', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.allowed'], allow_system_keys: false } },
    });
    try {
      const auth = h.engine.authorization;
      const principal = 'dsh-agent:auth-direct';
      const policy = runtimeSafetyFor(h.engine.config);

      const status = auth.status();
      expect(status).toMatchObject({ status: 'policy', changed: false });
      expect(status.message).toContain('白名单为空时视为无限制');
      expect(status.scopes).toEqual(['allow_package', 'allow_origin', 'enable_system_keys']);

      // Allow-listing a package: request changes nothing, confirmation applies immediately.
      const pending = await auth.request(principal, {
        scope: 'allow_package',
        package: 'tv.danmaku.bili',
        platform: 'android',
        reason: '执行电视端登录用例',
      });
      expect(pending).toMatchObject({
        status: 'pending_user_confirmation',
        authorized: false,
        changed: false,
        requires_user_confirmation: true,
        scope: 'allow_package',
      });
      expect(pending.question?.intent.kind).toBe('approval');
      expect(pending.question?.intent.approve).toBe('允许');
      expect(pending.question?.intent.reject).toBe('拒绝');
      expect(pending.question?.detail).toContain('tv.danmaku.bili');
      expect(policy.isPackageAllowed('android', 'tv.danmaku.bili')).toBe(false);
      expect(await persistedPolicy(h)).toBeNull();

      await expect(
        auth.confirm({
          request_id: pending.request_id!,
          decision: 'approve',
          user_confirmed: false,
          principal,
        }),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'user_confirmation_required' } },
      });
      // The pending request survives a missing consent and the policy is still untouched.
      expect(auth.getPending(pending.request_id!)).not.toBeNull();
      expect(policy.isPackageAllowed('android', 'tv.danmaku.bili')).toBe(false);

      const applied = await auth.confirm({
        request_id: pending.request_id!,
        decision: 'approve',
        user_confirmed: true,
        principal,
      });
      expect(applied).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        scope: 'allow_package',
        removed: true,
      });
      expect(applied.policy?.terminals.android.whitelist).toContain('tv.danmaku.bili');
      expect(policy.isPackageAllowed('android', 'tv.danmaku.bili')).toBe(true);
      const saved = await persistedPolicy(h);
      expect(saved?.terminals.android.whitelist).toContain('tv.danmaku.bili');
      // 黑名单/旧策略其他条目保持不变，授权只做增量。
      expect(saved?.allow_system_keys).toBe(false);
      expect(auth.getPending(pending.request_id!)).toBeNull();
      // One-time request IDs cannot be replayed.
      await expect(
        auth.confirm({
          request_id: pending.request_id!,
          decision: 'approve',
          user_confirmed: true,
          principal,
        }),
      ).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT', details: { reason: 'authorization_request_not_found' } },
      });

      // Already-allowed values are idempotent and do not create a prompt.
      const already = await auth.request(principal, {
        scope: 'allow_package',
        package: 'com.example.allowed',
      });
      expect(already).toMatchObject({ status: 'already_allowed', authorized: true, changed: false });
      expect(already.detail).toContain('已在 android 终端的 allowed_packages 白名单中');
      expect(already.detail).toContain('无需修改策略');

      // Web origin: normalized to exact origin, wildcard/path inputs rejected.
      const webPending = await auth.request(principal, {
        scope: 'allow_origin',
        origin: 'http://127.0.0.1:44556/',
      });
      expect(webPending.preview).toEqual({ origin: 'http://127.0.0.1:44556' });
      expect(policy.isOriginAllowed('http://127.0.0.1:44556/form')).toBe(false);
      const webApplied = await auth.confirm({
        request_id: webPending.request_id!,
        decision: 'approve',
        user_confirmed: true,
        principal,
      });
      expect(webApplied.status).toBe('authorized');
      expect(policy.isOriginAllowed('http://127.0.0.1:44556/form')).toBe(true);
      await expect(
        auth.request(principal, { scope: 'allow_origin', origin: 'https://*.example.com' }),
      ).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT', details: { reason: 'origin_wildcard_not_allowed' } },
      });
      await expect(
        auth.request(principal, { scope: 'allow_origin', origin: 'http://127.0.0.1:44556/path' }),
      ).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT', details: { reason: 'origin_invalid' } },
      });

      // System keys: denied by explicit config, requested then approved -> hot-enabled.
      const keysPending = await auth.request(principal, { scope: 'enable_system_keys' });
      expect(keysPending.status).toBe('pending_user_confirmation');
      expect(policy.allowSystemKeys()).toBe(false);
      const keysApplied = await auth.confirm({
        request_id: keysPending.request_id!,
        decision: 'approve',
        user_confirmed: true,
        principal,
      });
      expect(keysApplied.status).toBe('authorized');
      expect(policy.allowSystemKeys()).toBe(true);
      expect((await persistedPolicy(h))?.allow_system_keys).toBe(true);

      // Deny and cancel paths never change the policy.
      const cancelled = await auth.request(principal, {
        scope: 'allow_package',
        package: 'com.example.cancel',
      });
      expect(await auth.cancel({ request_id: cancelled.request_id!, principal })).toMatchObject({
        status: 'cancelled',
        removed: true,
        changed: false,
      });
      expect(policy.isPackageAllowed('android', 'com.example.cancel')).toBe(false);
      await expect(
        auth.confirm({
          request_id: cancelled.request_id!,
          decision: 'approve',
          user_confirmed: true,
          principal,
        }),
      ).rejects.toMatchObject({
        safe: { details: { reason: 'authorization_request_not_found' } },
      });

      // Audited with safe fields only (no secret/input).
      const audits = await h.stateStore.transaction((tx) =>
        tx.audit.query({ limit: 50 }).filter((entry) => entry.event_type.startsWith('safety.authorization')),
      );
      expect(audits.map((entry) => entry.event_type)).toEqual(
        expect.arrayContaining([
          'safety.authorization_requested',
          'safety.authorization_applied',
          'safety.authorization_cancelled',
        ]),
      );
      expect(JSON.stringify(audits)).not.toContain('执行电视端登录用例');
    } finally {
      await h.close();
    }
  });

  it('refuses blacklist bypass and rechecks policy changes between request and confirmation', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.allowed'] } },
    });
    try {
      const auth = h.engine.authorization;
      const policy = runtimeSafetyFor(h.engine.config);
      const principal = 'dsh-agent:auth-policy';
      const snapshot = auth.status().policy!;
      const blocked = {
        ...snapshot,
        terminals: {
          ...snapshot.terminals,
          android: {
            ...snapshot.terminals.android,
            blacklist: ['com.evil.blocked'],
          },
        },
      };
      policy.applyNormalized(blocked);
      await expect(
        auth.request(principal, { scope: 'allow_package', package: 'com.evil.blocked' }),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'package_blacklisted' } },
      });
      expect(policy.isPackageAllowed('android', 'com.evil.blocked')).toBe(false);

      // A pending request is invalidated if the policy later blacklists the target.
      const pending = await auth.request(principal, { scope: 'allow_package', package: 'com.example.race' });
      const after = auth.status().policy!;
      policy.applyNormalized({
        ...after,
        terminals: {
          ...after.terminals,
          android: {
            ...after.terminals.android,
            blacklist: ['com.example.race'],
          },
        },
      });
      await expect(
        auth.confirm({
          request_id: pending.request_id!,
          decision: 'approve',
          user_confirmed: true,
          principal,
        }),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'package_blacklisted' } },
      });
      expect(auth.getPending(pending.request_id!)).toBeNull();
      expect(policy.isPackageAllowed('android', 'com.example.race')).toBe(false);

      // Deny removes the pending request without changing policy.
      const denied = await auth.request(principal, { scope: 'allow_package', package: 'com.example.deny' });
      const deniedOutcome = await auth.confirm({
        request_id: denied.request_id!,
        decision: 'deny',
        user_confirmed: false,
        principal,
      });
      expect(deniedOutcome).toMatchObject({ status: 'denied_by_user', changed: false, removed: true });
      expect(policy.isPackageAllowed('android', 'com.example.deny')).toBe(false);
      expect(auth.getPending(denied.request_id!)).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('asks the real DSH userQuestions approval UI for native calls, and falls back to two-step for MCP/subagents', async () => {
    const h = await createTestHarness({
      config: { safety: { allow_system_keys: false } },
    });
    try {
      const calls: QuestionCall[] = [];
      let reply: string[] = ['允许'];
      let mode: 'answer' | 'throw' = 'answer';
      const ask = async (request: QuestionCall) => {
        calls.push(request);
        if (mode === 'throw') throw new Error('DELEGATED_CALLER');
        return { answers: [{ id: request.questions[0]!.id, selected: reply }] };
      };
      const { tools, ctx } = register(h, { ask });
      const tool = tools.get('auto_authorize')!;
      expect(tool).toBeDefined();
      const agent = { id: 'native-session-auth' };
      const nativeExec = { signal: new AbortController().signal, agent };
      const runNative = (args: Record<string, unknown>) => tool.execute(args, nativeExec, h.engine, { ctx });

      // Native DSH: a direct authorize opens the approval UI and applies on Allow.
      const approved = await runNative({ scope: 'enable_system_keys', reason: '导航返回键' });
      expect(approved).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        approval_channel: 'dsh_user_questions',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.agent).toBe(agent);
      expect(calls[0]!.questions[0]!.intent).toMatchObject({
        kind: 'approval',
        approve: '允许',
        reject: '拒绝',
      });
      expect(calls[0]!.questions[0]!.options?.map((option) => option.label)).toEqual(['允许', '拒绝']);
      expect(runtimeSafetyFor(h.engine.config).allowSystemKeys()).toBe(true);

      // Native DSH: choosing Reject returns denied_by_user and leaves policy unchanged.
      runtimeSafetyFor(h.engine.config).applyNormalized({
        ...runtimeSafetyFor(h.engine.config).snapshot(),
        allow_system_keys: false,
      });
      reply = ['拒绝'];
      const rejected = await runNative({ scope: 'enable_system_keys' });
      expect(rejected).toMatchObject({
        status: 'denied_by_user',
        authorized: false,
        changed: false,
        approval_channel: 'dsh_user_questions',
      });
      expect(runtimeSafetyFor(h.engine.config).allowSystemKeys()).toBe(false);
      expect(calls).toHaveLength(2);

      // Subagent / no answerer: ask throws, pending is returned and parent can confirm later.
      mode = 'throw';
      const fallback = await runNative({ scope: 'allow_package', package: 'com.example.sub' });
      expect(fallback).toMatchObject({
        status: 'pending_user_confirmation',
        authorized: false,
        changed: false,
        requires_user_confirmation: true,
        approval_channel: 'unavailable',
      });
      expect(calls).toHaveLength(3);
      expect(runtimeSafetyFor(h.engine.config).isPackageAllowed('android', 'com.example.sub')).toBe(false);
      reply = ['允许'];
      mode = 'answer';
      // Native confirm without user_confirmed asks the UI again for the pending request.
      const confirmed = await runNative({
        action: 'confirm',
        request_id: fallback.request_id,
        decision: 'approve',
      });
      expect(confirmed).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        approval_channel: 'dsh_user_questions',
      });
      expect(calls).toHaveLength(4);
      expect(runtimeSafetyFor(h.engine.config).isPackageAllowed('android', 'com.example.sub')).toBe(true);

      // MCP path: even if a host has userQuestions, principal_kind=mcp must never auto-approve.
      const mcpExec = execFor('mcp-client', 'mcp');
      const pending = await tool.execute(
        { scope: 'allow_package', package: 'com.example.mcp' },
        mcpExec,
        h.engine,
        { ctx },
      );
      expect(pending).toMatchObject({
        status: 'pending_user_confirmation',
        authorized: false,
        changed: false,
        requires_user_confirmation: true,
        approval_channel: 'mcp_two_step',
      });
      expect(calls).toHaveLength(4);
      expect(runtimeSafetyFor(h.engine.config).isPackageAllowed('android', 'com.example.mcp')).toBe(false);
      await expect(
        tool.execute(
          { action: 'confirm', request_id: pending.request_id, decision: 'approve' },
          mcpExec,
          h.engine,
          { ctx },
        ),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'user_confirmation_required' } },
      });
      const mcpConfirmed = await tool.execute(
        {
          action: 'confirm',
          request_id: pending.request_id,
          decision: 'approve',
          user_confirmed: true,
        },
        mcpExec,
        h.engine,
        { ctx },
      );
      expect(mcpConfirmed).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        approval_channel: 'mcp_two_step',
      });
      expect(runtimeSafetyFor(h.engine.config).isPackageAllowed('android', 'com.example.mcp')).toBe(true);

      const status = await tool.execute({ action: 'status' }, mcpExec, h.engine);
      expect(status).toMatchObject({ status: 'policy', approval_channel: 'mcp_two_step' });
      // 本用例前面为验证 Reject 显式把系统键关回 false；状态接口返回真实生效策略。
      expect(status.policy).toMatchObject({ allow_system_keys: false });
      expect((status.scopes as string[]).includes('allow_origin')).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('accepts the localized approval labels exposed by the DSH 0.4 question card', async () => {
    const h = await createTestHarness({
      config: { safety: { allow_system_keys: false } },
    });
    try {
      const calls: QuestionCall[] = [];
      const { tools, ctx } = register(h, {
        ask: async (request) => {
          calls.push(request);
          const question = request.questions[0]!;
          // DSH 0.4 的 approval 卡片通过 intent.display.approve 展示本地化动作，
          // 某些客户端会直接回传该展示文本；仍必须被视为用户明确允许。
          expect(question.intent?.display?.approve?.en).toBe('Allow');
          expect(question.intent?.display).not.toHaveProperty('reject');
          expect(question.detail).toBeTruthy();
          return {
            answers: [{ id: question.id, selected: [question.intent?.display?.approve?.en ?? ''] }],
          };
        },
      });
      const result = await tools
        .get('auto_authorize')!
        .execute(
          { scope: 'enable_system_keys', reason: 'DSH 0.4 审批卡片回归' },
          { signal: new AbortController().signal, agent: { id: 'dsh-04-approval' } },
          h.engine,
          { ctx },
        );
      expect(result).toMatchObject({
        status: 'authorized',
        authorized: true,
        approval_channel: 'dsh_user_questions',
      });
      expect(calls).toHaveLength(1);
      expect(runtimeSafetyFor(h.engine.config).allowSystemKeys()).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('explicitly rejects unsupported params and malformed scope/platform/package', async () => {
    const h = await createTestHarness();
    try {
      const { tools, ctx } = register(h);
      const tool = tools.get('auto_authorize')!;
      const exec = execFor('auth-validation');
      await expect(tool.execute({ scope: 'disable_redaction' }, exec, h.engine, { ctx })).rejects.toThrow(
        /must be one of|枚举值非法/,
      );
      await expect(
        tool.execute({ scope: 'allow_package', package: 'not a package' }, exec, h.engine, { ctx }),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT', details: { reason: 'package_invalid' } } });
      await expect(
        tool.execute({ scope: 'allow_package', package: 'com.example.ok', platform: 'web' }, exec, h.engine, {
          ctx,
        }),
      ).rejects.toThrow(/must be one of|枚举值非法/);
      await expect(
        tool.execute(
          { action: 'request', scope: 'allow_origin', origin: 'ftp://example.com' },
          exec,
          h.engine,
          { ctx },
        ),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT', details: { reason: 'origin_invalid' } } });
      await expect(
        tool.execute(
          { action: 'confirm', request_id: 'auth-missing', decision: 'approve', user_confirmed: true },
          exec,
          h.engine,
          { ctx },
        ),
      ).rejects.toMatchObject({ safe: { details: { reason: 'authorization_request_not_found' } } });
    } finally {
      await h.close();
    }
  });
});

describe('explicit user authorization for dependency installation and enabling software', () => {
  it('requires native DSH approval for install consent and enable/start consent, persisting each separately', async () => {
    const h = await createTestHarness();
    try {
      const calls: QuestionCall[] = [];
      let reply: string[] = ['允许'];
      const ask = async (request: QuestionCall) => {
        calls.push(request);
        return { answers: [{ id: request.questions[0]!.id, selected: reply }] };
      };
      const { tools, ctx } = register(h, { ask });
      const tool = tools.get('auto_setup_dependency')!;
      expect(tool).toBeDefined();
      const agent = { id: 'dependency-native-session' };
      const exec = { signal: new AbortController().signal, agent };
      const run = (args: Record<string, unknown>) => tool.execute(args, exec, h.engine, { ctx });

      // status is read-only: shows official guidance and approval channel, never asks the user.
      const initial = await run({ action: 'status' });
      expect(initial.approval_channel).toBe('dsh_user_questions');
      expect(calls).toHaveLength(0);
      const list = initial.dependencies as Array<Record<string, unknown>>;
      const uiAuto = list.find((item) => item.id === 'uiautodev')!;
      expect(uiAuto).toMatchObject({ status: 'not_configured', enable_approved: false });
      expect(uiAuto.consent).toMatchObject({ decision: 'pending' });
      expect(uiAuto.enable_consent).toMatchObject({ decision: 'pending' });
      expect(uiAuto.actions).toContain('authorize_enable');
      expect(uiAuto.actions).toContain('ai');
      expect(typeof uiAuto.guide).toBe('string');
      const iphoneControl = list.find((item) => item.id === 'iphone-control')!;
      expect(iphoneControl).toMatchObject({ status: 'not_configured', enable_approved: false });
      expect(iphoneControl.recommendedFor).toContain('ios');
      expect(typeof iphoneControl.guide).toBe('string');

      // Install consent: a real DSH approval dialog is opened; only Allow records the consent.
      const granted = await run({
        action: 'consent',
        dependency: 'uiautodev',
        mode: 'ai',
        reason: '需要 yadb 快速采集',
      });
      expect(granted).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        dependency: 'uiautodev',
        intent: 'install',
        mode: 'ai',
        approval_channel: 'dsh_user_questions',
      });
      expect(granted.consent).toMatchObject({ dependency: 'uiautodev', decision: 'granted', mode: 'ai' });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.agent).toBe(agent);
      expect(calls[0]!.questions[0]!.intent).toMatchObject({
        kind: 'approval',
        approve: '允许',
        reject: '拒绝',
      });
      expect(calls[0]!.questions[0]!.question).toContain('uiautodev');
      expect(calls[0]!.questions[0]!.detail ?? '').toContain('需要 yadb 快速采集');

      const afterInstall = await run({ action: 'status' });
      const afterInstallUi = (afterInstall.dependencies as Array<Record<string, unknown>>).find(
        (item) => item.id === 'uiautodev',
      )!;
      expect(afterInstallUi.consent).toMatchObject({ decision: 'granted', mode: 'ai' });
      expect(afterInstallUi.enable_approved).toBe(false);
      expect(afterInstallUi.actions).toContain('authorize_enable');
      const consentRecord = await h.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('dependency_consent_v1'),
      );
      expect(JSON.parse(consentRecord!.value_json).uiautodev).toMatchObject({
        decision: 'granted',
        mode: 'ai',
      });

      // Re-requesting the same install consent is idempotent and does not prompt again.
      const again = await run({ action: 'consent', dependency: 'uiautodev', mode: 'ai' });
      expect(again).toMatchObject({ status: 'already_authorized', authorized: true, changed: false });
      expect(calls).toHaveLength(1);

      // Enable/start consent is separate: even with install consent, a fresh approval is required.
      const enabled = await run({ action: 'enable', dependency: 'uiautodev' });
      expect(calls).toHaveLength(2);
      expect(enabled).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        dependency: 'uiautodev',
        intent: 'enable',
        approval_channel: 'dsh_user_questions',
      });
      expect(enabled.enable_consent).toMatchObject({ dependency: 'uiautodev', decision: 'granted' });
      expect(calls[1]!.questions[0]!.question).toContain('启用');
      expect(calls[1]!.questions[0]!.question).toContain('uiautodev');
      const enableRecord = await h.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('dependency_enable_consent_v1'),
      );
      expect(JSON.parse(enableRecord!.value_json).uiautodev).toMatchObject({ decision: 'granted' });
      const afterEnable = await run({ action: 'status' });
      const afterEnableUi = (afterEnable.dependencies as Array<Record<string, unknown>>).find(
        (item) => item.id === 'uiautodev',
      )!;
      expect(afterEnableUi.enable_approved).toBe(true);
      expect(afterEnableUi.actions).not.toContain('authorize_enable');
      const enabledAgain = await run({ action: 'enable', dependency: 'uiautodev' });
      expect(enabledAgain).toMatchObject({ status: 'already_authorized', changed: false });
      expect(calls).toHaveLength(2);

      // Rejecting the approval dialog never grants enable consent or install consent.
      reply = ['拒绝'];
      const rejected = await run({ action: 'enable', dependency: 'uiautomator2' });
      expect(rejected).toMatchObject({
        status: 'denied_by_user',
        authorized: false,
        changed: false,
        dependency: 'uiautomator2',
        intent: 'enable',
        approval_channel: 'dsh_user_questions',
      });
      expect(calls).toHaveLength(3);
      const afterReject = await run({ action: 'status' });
      const u2 = (afterReject.dependencies as Array<Record<string, unknown>>).find(
        (item) => item.id === 'uiautomator2',
      )!;
      expect(u2.enable_approved).toBe(false);
      expect(u2.enable_consent).toMatchObject({ decision: 'pending' });

      const audits = await h.stateStore.transaction((tx) =>
        tx.audit
          .query({ limit: 50 })
          .filter((entry) => entry.event_type.startsWith('dependency.authorization')),
      );
      expect(audits.map((entry) => entry.event_type)).toEqual(
        expect.arrayContaining([
          'dependency.authorization_requested',
          'dependency.authorization_applied',
          'dependency.authorization_denied',
        ]),
      );
      expect(JSON.stringify(audits)).not.toContain('需要 yadb 快速采集');
    } finally {
      await h.close();
    }
  });

  it('uses pending two-step confirmation for MCP and rejects self-confirmation without explicit consent', async () => {
    const h = await createTestHarness();
    try {
      const calls: QuestionCall[] = [];
      const ask = async (request: QuestionCall) => {
        calls.push(request);
        return { answers: [{ id: request.questions[0]!.id, selected: ['允许'] }] };
      };
      const { tools, ctx } = register(h, { ask });
      const tool = tools.get('auto_setup_dependency')!;
      const mcpExec = execFor('mcp-dependency-client', 'mcp');
      const run = (args: Record<string, unknown>) => tool.execute(args, mcpExec, h.engine, { ctx });

      const pending = await run({
        action: 'consent',
        dependency: 'wda',
        mode: 'self',
        reason: 'iOS 设备签名构建',
      });
      expect(pending).toMatchObject({
        status: 'pending_user_confirmation',
        authorized: false,
        changed: false,
        requires_user_confirmation: true,
        dependency: 'wda',
        intent: 'install',
        mode: 'self',
        approval_channel: 'mcp_two_step',
      });
      expect(typeof pending.request_id).toBe('string');
      expect(pending.question).toMatchObject({
        intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
      });
      expect(String((pending.question as { question?: string }).question)).toContain('WebDriverAgent');
      expect(String((pending.question as { detail?: string }).detail)).toContain('iOS 设备签名构建');
      // MCP must never auto-ask the host UI.
      expect(calls).toHaveLength(0);
      const pendingState = await h.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('dependency_consent_v1'),
      );
      expect(pendingState).toBeNull();

      // confirm without user_confirmed is rejected and leaves the pending request available.
      await expect(
        run({ action: 'confirm', request_id: pending.request_id, decision: 'approve' }),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'user_confirmation_required' } },
      });
      expect(calls).toHaveLength(0);
      expect(h.engine.authorization.getPendingDependency(pending.request_id as string)).not.toBeNull();

      const confirmed = await run({
        action: 'confirm',
        request_id: pending.request_id,
        decision: 'approve',
        user_confirmed: true,
      });
      expect(confirmed).toMatchObject({
        status: 'authorized',
        authorized: true,
        changed: true,
        dependency: 'wda',
        intent: 'install',
        mode: 'self',
        approval_channel: 'mcp_two_step',
      });
      expect(calls).toHaveLength(0);
      const persisted = await h.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('dependency_consent_v1'),
      );
      expect(JSON.parse(persisted!.value_json).wda).toMatchObject({ decision: 'granted', mode: 'self' });

      // pending replay fails; pending enable uses the same two-step protocol.
      await expect(
        run({ action: 'confirm', request_id: pending.request_id, decision: 'approve', user_confirmed: true }),
      ).rejects.toMatchObject({
        safe: { details: { reason: 'dependency_authorization_request_not_found' } },
      });

      const enablePending = await run({
        action: 'request',
        dependency: 'appium',
        intent: 'enable',
        reason: '启动 Appium 服务',
      });
      expect(enablePending).toMatchObject({
        status: 'pending_user_confirmation',
        dependency: 'appium',
        intent: 'enable',
        approval_channel: 'mcp_two_step',
      });
      const enableConfirmed = await run({
        action: 'confirm',
        request_id: enablePending.request_id,
        decision: 'approve',
        user_confirmed: true,
      });
      expect(enableConfirmed).toMatchObject({ status: 'authorized', changed: true, intent: 'enable' });
      expect(enableConfirmed.enable_consent).toMatchObject({ dependency: 'appium', decision: 'granted' });
      expect(calls).toHaveLength(0);

      // Cancel discards pending without recording any consent.
      const cancelledPending = await run({ action: 'consent', dependency: 'playwright', mode: 'ai' });
      // playwright is already detected in this harness; already_authorized is returned instead of pending.
      expect(cancelledPending.status).toBe('already_authorized');
      const pendingCancel = await run({
        action: 'request',
        dependency: 'uiautomator2',
        intent: 'enable',
      });
      const cancelled = await run({ action: 'cancel', request_id: pendingCancel.request_id });
      expect(cancelled).toMatchObject({
        status: 'cancelled',
        authorized: false,
        changed: false,
        removed: true,
      });
      await expect(
        run({
          action: 'confirm',
          request_id: pendingCancel.request_id,
          decision: 'approve',
          user_confirmed: true,
        }),
      ).rejects.toMatchObject({
        safe: { details: { reason: 'dependency_authorization_request_not_found' } },
      });
    } finally {
      await h.close();
    }
  });

  it('keeps decline/clear explicit, validates required fields, and never auto-installs or starts software', async () => {
    const h = await createTestHarness();
    try {
      const { tools, ctx } = register(h);
      const tool = tools.get('auto_setup_dependency')!;
      const exec = execFor('dependency-direct');
      const run = (args: Record<string, unknown>) => tool.execute(args, exec, h.engine, { ctx });

      // Without the native userQuestions UI, consent returns pending instead of applying silently.
      const noUi = await run({ action: 'consent', dependency: 'adb', mode: 'ai' });
      // adb is detected by the fake harness probes, so it is already ready.
      expect(noUi.status).toBe('already_authorized');
      const noUiPending = await run({ action: 'consent', dependency: 'uiautodev', mode: 'self' });
      expect(noUiPending).toMatchObject({
        status: 'pending_user_confirmation',
        approval_channel: 'unavailable',
      });
      expect(
        (await h.stateStore.transaction((tx) => tx.workbenchSettings.get('dependency_consent_v1'))) ?? null,
      ).toBeNull();

      // Missing/unsupported parameters are rejected before creating any pending request.
      await expect(run({ action: 'consent', dependency: 'uiautodev' })).rejects.toMatchObject({
        safe: { details: { pointer: '/mode' } },
      });
      await expect(run({ action: 'enable' })).rejects.toMatchObject({
        safe: { details: { pointer: '/dependency' } },
      });
      await expect(run({ action: 'request', dependency: 'uiautodev' })).rejects.toMatchObject({
        safe: { details: { pointer: '/intent' } },
      });
      await expect(run({ action: 'consent', dependency: 'unknown', mode: 'ai' })).rejects.toThrow(
        /must be one of|枚举值非法/,
      );
      await expect(
        run({ action: 'confirm', request_id: 'dep-missing', decision: 'approve', user_confirmed: true }),
      ).rejects.toMatchObject({
        safe: { details: { reason: 'dependency_authorization_request_not_found' } },
      });

      // decline/clear remain explicit and do not require a UI prompt; they never grant installation.
      await expect(run({ action: 'decline', dependency: 'uiautodev' })).rejects.toMatchObject({
        safe: { details: { reason: 'dependency_user_confirmation_required' } },
      });
      const declined = await run({ action: 'decline', dependency: 'uiautodev', user_confirmed: true });
      const declinedUi = (declined.dependencies as Array<Record<string, unknown>>).find(
        (item) => item.id === 'uiautodev',
      )!;
      expect(declinedUi.consent).toMatchObject({ decision: 'declined' });
      const cleared = await run({ action: 'clear', dependency: 'uiautodev', user_confirmed: true });
      const clearedUi = (cleared.dependencies as Array<Record<string, unknown>>).find(
        (item) => item.id === 'uiautodev',
      )!;
      expect(clearedUi.consent).toMatchObject({ decision: 'pending' });

      // The plugin never actually installs or starts external software; no files/process side effects.
      expect(h.engine.dependencies.status).toBeTypeOf('function');
      expect(
        await h.stateStore.transaction((tx) => tx.workbenchSettings.get('dependency_enable_consent_v1')),
      ).toBeNull();
    } finally {
      await h.close();
    }
  });
});

describe('empty-list unrestricted authorization', () => {
  it('returns already_allowed for packages and origins when both lists are empty without narrowing or persisting', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: [], allowed_origins: [], allow_system_keys: true } },
    });
    try {
      const auth = h.engine.authorization;
      const policy = runtimeSafetyFor(h.engine.config);
      expect(policy.isPackageAllowed('android', 'tv.danmaku.bili')).toBe(true);
      expect(policy.isOriginAllowed('https://any.test/path')).toBe(true);
      const pkg = await auth.request('dsh-agent:open-list', {
        scope: 'allow_package',
        package: 'tv.danmaku.bili',
        platform: 'android',
      });
      expect(pkg).toMatchObject({ status: 'already_allowed', authorized: true, changed: false });
      expect(pkg.detail).toContain('未设置白名单（无限制');
      expect(pkg.detail).toContain('无需修改策略');
      const origin = await auth.request('dsh-agent:open-list', {
        scope: 'allow_origin',
        origin: 'https://any.test',
      });
      expect(origin).toMatchObject({ status: 'already_allowed', authorized: true, changed: false });
      expect(origin.detail).toContain('未设置白名单（无限制');
      expect(origin.detail).toContain('无需修改策略');
      // already_allowed 不得把“无限制”收紧为只允许刚申请的单项。
      const snapshot = policy.snapshot();
      expect(snapshot.customized).toBe(false);
      expect(snapshot.terminals.android.whitelist).toEqual([]);
      expect(snapshot.terminals.android.blacklist).toEqual([]);
      expect(snapshot.terminals.web.whitelist).toEqual([]);
      expect(policy.isPackageAllowed('android', 'com.other.app')).toBe(true);
      expect(policy.isOriginAllowed('https://other.test/path')).toBe(true);
    } finally {
      await h.close();
    }
  });
});
