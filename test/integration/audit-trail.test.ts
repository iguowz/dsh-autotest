import { describe, expect, it, vi } from 'vitest';
import type { CaseResult } from '../../src/contracts/types.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

const SIGNAL = new AbortController().signal;

async function attachReady(h: Harness): Promise<{ targetId: string; leaseId: string }> {
  const targetId = 'android-fake-1';
  await h.engine.sessions.attach('p1', { target_id: targetId }, SIGNAL);
  const runtime = h.engine.core.runtimes.get(targetId)!;
  await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
  const lease = await h.engine.leases.lease(
    'p1',
    { action: 'acquire', target_id: targetId, ttl_ms: 600_000 },
    SIGNAL,
  );
  return { targetId, leaseId: String(lease.lease_id) };
}

async function driveCase(
  h: Harness,
  promise: Promise<CaseResult>,
  targetId = 'android-fake-1',
  maxSteps = 800,
): Promise<CaseResult> {
  let done = false;
  let value: CaseResult | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(6);
    await new Promise<void>((resolve) => setTimeout(resolve, 3));
    if (done) break;
    const runtime = h.engine.core.runtimes.get(targetId);
    if (runtime?.state === 'active') h.clock.advance(100);
  }
  if (!done) throw new Error('case drive did not settle in fake-clock steps');
  if (failure !== undefined) throw failure;
  return value as CaseResult;
}

describe('automatic audit trail for actions and cases', () => {
  it('writes accepted/applied audit rows for MCP/plugin actions with only safe projections', async () => {
    const h = await createTestHarness({
      adapter: {
        capabilities: [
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
          'navigate',
          'with_origin',
          'frame_tree',
        ],
      },
    });
    try {
      const { targetId, leaseId } = await attachReady(h);
      const secret = 's3cr3t-input-value';
      const cmdId = 'audit-input-1';
      const result = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: cmdId,
          action: 'input',
          by: { type: 'id', value: 'input_user' },
          params: { text: secret },
          wait: { stable: false },
        },
        SIGNAL,
      );
      expect(result.status).toBe('applied');
      const rows = await h.stateStore.queryAudit({ cmd_id: cmdId });
      expect(rows.map((row) => row.event_type)).toEqual(['command.accepted', 'command.applied']);
      for (const row of rows) {
        expect(row.kind).toBe('action');
        expect(row.principal_id).toBe('p1');
        expect(row.target_id).toBe(targetId);
        expect(row.action).toBe('input');
        expect(row.lease_id).toBe(leaseId);
      }
      expect(rows[1]).toMatchObject({ outcome: 'ok' });
      expect(rows[1]?.error_code ?? null).toBeNull();
      expect(rows[1]?.duration_ms).toBeGreaterThanOrEqual(0);
      // 输入原文与定位器值（敏感选择器）绝不进入审计；只保留安全长度与类型。
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('input_user');
      expect(rows[1]?.details_safe).toMatchObject({ by_type: 'id', text_length: secret.length });

      const navCmd = 'audit-nav-1';
      const nav = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: navCmd,
          action: 'navigate',
          params: { url: 'https://example.com/private/path?token=secret-value' },
          wait: { stable: false },
        },
        SIGNAL,
      );
      expect(nav.status).toBe('applied');
      const navRows = await h.stateStore.queryAudit({ cmd_id: navCmd });
      expect(navRows[1]?.details_safe.origin).toBe('https://example.com');
      expect(JSON.stringify(navRows)).not.toContain('secret-value');
      expect(JSON.stringify(navRows)).not.toContain('/private/path');
    } finally {
      await h.close();
    }
  });

  it('records denied actions as failed audit events with principal/target/action correlation', async () => {
    const h = await createTestHarness();
    try {
      const { targetId, leaseId } = await attachReady(h);
      const cmdId = 'audit-denied-1';
      await expect(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: cmdId,
            action: 'install',
            params: { package: 'com.example.app', apk_path: '/tmp/not-allowed.apk' },
            wait: { stable: false },
          },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ safe: { code: 'PERMISSION_DENIED' } });
      const rows = await h.stateStore.queryAudit({ cmd_id: cmdId });
      expect(rows.map((row) => row.event_type)).toEqual(['command.accepted', 'command.failed']);
      expect(rows[1]).toMatchObject({
        kind: 'action',
        principal_id: 'p1',
        target_id: targetId,
        action: 'install',
        outcome: 'denied',
        error_code: 'PERMISSION_DENIED',
      });
      expect(rows[1]?.duration_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await h.close();
    }
  });

  it('audits case.started/finished and evidence events and links each action audit row to case_id', async () => {
    const h = await createTestHarness();
    try {
      const secret = 'case-secret-value';
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'p1',
          {
            case: {
              dsl_version: 1,
              name: '审计留痕用例',
              target: 'android-fake-1',
              timeout_ms: 12_000,
              evidence: { screenshots: 'none', structures: 'none', metrics: false },
              steps: [
                { action: 'wait_stable', quiet_ms: 100, timeout_ms: 3_000 },
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                {
                  action: 'input',
                  by: { type: 'id', value: 'input_user' },
                  text: secret,
                  wait: { stable: false },
                },
                {
                  action: 'click',
                  by: { type: 'id', value: 'btn_login' },
                  wait: { stable: false },
                },
              ],
            },
          },
          SIGNAL,
        ),
      );
      expect(result.status).toBe('passed');
      const rows = await h.stateStore.queryAudit({ case_id: result.case_id });
      const types = rows.map((row) => row.event_type);
      expect(types).toContain('case.started');
      expect(types).toContain('case.finished');
      expect(types).toContain('evidence.completed');
      expect(types.filter((type) => type === 'command.accepted')).toHaveLength(2);
      expect(types.filter((type) => type === 'command.applied')).toHaveLength(2);

      const started = rows.find((row) => row.event_type === 'case.started')!;
      expect(started).toMatchObject({
        kind: 'case',
        principal_id: 'p1',
        target_id: 'android-fake-1',
        outcome: 'ok',
      });
      expect(started.details_safe).toMatchObject({ status: 'running', steps_total: 4 });

      const evidence = rows.find((row) => row.event_type === 'evidence.completed')!;
      expect(evidence).toMatchObject({ kind: 'evidence', outcome: 'ok' });
      expect(evidence.error_code ?? null).toBeNull();
      expect(evidence.details_safe).toMatchObject({ evidence_status: 'complete' });

      const finished = rows.find((row) => row.event_type === 'case.finished')!;
      expect(finished).toMatchObject({ kind: 'case', outcome: 'ok' });
      expect(finished.error_code ?? null).toBeNull();
      expect(finished.details_safe).toMatchObject({
        status: 'passed',
        finish_reason: 'completed',
        evidence_status: 'complete',
        steps_total: 4,
        steps_passed: 4,
        steps_failed: 0,
        steps_not_run: 0,
      });

      const actionRows = rows.filter((row) => row.kind === 'action');
      expect(actionRows.length).toBe(4);
      for (const row of actionRows) {
        expect(row.principal_id).toBe(`case:${result.case_id}`);
        expect(row.case_id).toBe(result.case_id);
        expect(row.cmd_id).toBeTruthy();
      }
      expect(JSON.stringify(rows)).not.toContain(secret);
      expect(JSON.stringify(rows)).not.toContain('input_user');
    } finally {
      await h.close();
    }
  });

  it('degrades audit health on append failure without rolling back a successful action', async () => {
    const h = await createTestHarness();
    try {
      const { targetId, leaseId } = await attachReady(h);
      const append = vi.spyOn(h.stateStore, 'appendAudit').mockRejectedValue(new Error('audit disk full'));
      const result = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'audit-failure-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
        },
        SIGNAL,
      );
      expect(result.status).toBe('applied');
      expect(h.engine.core.storageState.audit).toBe('degraded');
      expect(h.engine.core.pluginReasons.has('AUDIT_DEGRADED')).toBe(true);
      expect(h.adapter.actCalls.some((call) => call.action === 'click')).toBe(true);
      append.mockRestore();
    } finally {
      await h.close();
    }
  });

  const CHANNELS = [
    { kind: 'android', transport: 'adb' },
    { kind: 'android', transport: 'uiautodev' },
    { kind: 'android', transport: 'uiautomator2' },
    { kind: 'ios', transport: 'appium' },
    { kind: 'ios', transport: 'uiautodev' },
    { kind: 'harmony', transport: 'uiautodev' },
    { kind: 'web', transport: 'playwright' },
    { kind: 'webview', transport: 'cdp' },
  ] as const;

  it.each(CHANNELS)(
    'auto-traces actions and cases on $kind/$transport through the shared core',
    async ({ kind, transport }) => {
      const targetId = `${kind}-fake-1`;
      const h = await createTestHarness({
        adapter: {
          kind,
          transport,
          target_ids: [targetId],
          capabilities: [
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
            'navigate',
            'with_origin',
            'frame_tree',
          ],
          screen: { url: 'https://example.com/page', foreground: 'com.example.app' },
        },
      });
      try {
        await h.engine.sessions.attach('p1', { target_id: targetId }, SIGNAL);
        const runtime = h.engine.core.runtimes.get(targetId)!;
        await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
        const lease = await h.engine.leases.lease(
          'p1',
          { action: 'acquire', target_id: targetId, ttl_ms: 600_000 },
          SIGNAL,
        );
        const cmdId = `audit-${kind}-${transport}-click`;
        const acted = await h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: String(lease.lease_id),
            cmd_id: cmdId,
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          },
          SIGNAL,
        );
        expect(acted.status).toBe('applied');
        const actionAudit = await h.stateStore.queryAudit({ cmd_id: cmdId });
        expect(actionAudit.map((row) => row.event_type)).toEqual(['command.accepted', 'command.applied']);
        expect(actionAudit[1]).toMatchObject({
          kind: 'action',
          target_id: targetId,
          action: 'click',
          outcome: 'ok',
        });
        // 用例需要独占租约；先释放上一步动作持有的租约，再验证通道无关的用例审计。
        await h.engine.leases.lease(
          'p1',
          { action: 'release', target_id: targetId, lease_id: String(lease.lease_id) },
          SIGNAL,
        );

        const result = await driveCase(
          h,
          h.engine.cases.run(
            'p1',
            {
              case: {
                dsl_version: 1,
                name: `${kind}/${transport} 通道审计`,
                target: targetId,
                timeout_ms: 8_000,
                evidence: { screenshots: 'none', structures: 'none' },
                steps: [{ action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } }],
              },
            },
            SIGNAL,
          ),
          targetId,
        );
        expect(result.status).toBe('passed');
        const caseAudit = await h.stateStore.queryAudit({ case_id: result.case_id });
        expect(caseAudit.map((row) => row.event_type)).toEqual(
          expect.arrayContaining(['case.started', 'evidence.completed', 'case.finished']),
        );
        const stored = await h.stateStore.getCase(result.case_id);
        expect(stored?.target_id).toBe(targetId);
        expect(stored?.target_kind).toBe(kind);
      } finally {
        await h.close();
      }
    },
  );
});
