import { describe, expect, it } from 'vitest';
import type { CaseResult } from '../../src/contracts/types.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

async function driveCase(h: Harness, promise: Promise<CaseResult>, maxSteps = 1200): Promise<CaseResult> {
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
    const runtime = h.engine.core.runtimes.get('android-fake-1');
    if (runtime?.state === 'active') h.clock.advance(100);
  }
  if (!done) throw new Error('case drive did not settle');
  if (failure !== undefined) throw failure;
  return value as CaseResult;
}

describe('case execution element-memory outcomes', () => {
  it('reports saved then hit and keeps successful memory tags when a later assertion fails', async () => {
    const h = await createTestHarness();
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run('author', {
          case: {
            dsl_version: 1,
            name: '记忆成功但后续断言失败',
            target: 'android-fake-1',
            evidence: { screenshots: 'none', structures: 'none', metrics: false },
            steps: [
              {
                id: 'teach',
                action: 'click',
                memory_key: 'case.submit',
                by: { type: 'id', value: 'btn_login' },
                wait: { stable: false },
              },
              { id: 'reuse', action: 'click', memory_key: 'case.submit', wait: { stable: false } },
              {
                id: 'unrelated-assert',
                action: 'assert',
                assertions: [{ that: 'element_exists', by: { type: 'id', value: 'not-on-this-screen' } }],
              },
            ],
          },
        }),
      );
      expect(result.status).toBe('failed');
      expect(result.finish_reason).toBe('assertion_failed');
      expect(result.steps[0]?.memory).toMatchObject({
        key: 'case.submit',
        status: 'saved',
        hits: 0,
        misses: 0,
        quarantined: false,
      });
      expect(result.steps[1]?.memory).toMatchObject({
        key: 'case.submit',
        status: 'hit',
        hits: 1,
        misses: 0,
        quarantined: false,
      });
      expect(result.steps[2]?.memory).toBeUndefined();
      expect(result.memory_summary).toMatchObject({
        actions: 2,
        saved: 1,
        hits: 1,
        refreshed: 0,
        not_saved: 0,
        save_failed: 0,
        misses: 0,
        stale: 0,
        keys: ['case.submit'],
        issues: [],
      });
      const view = await h.engine.cases.getEvidence(
        'reader',
        { case_id: result.case_id, limit: 200 },
        new AbortController().signal,
      );
      expect(view.memory_summary).toMatchObject({ hits: 1, saved: 1, misses: 0 });
      expect(view.steps?.[1]?.memory).toMatchObject({ status: 'hit', hits: 1 });
      const summaryArtifact = await h.engine.cases.getEvidenceArtifact(
        'reader',
        { case_id: result.case_id, path: 'summary.md' },
        new AbortController().signal,
      );
      const summaryText = Buffer.from(summaryArtifact.artifact.data_base64, 'base64').toString('utf8');
      expect(summaryText).toContain('## 元素记忆');
      expect(summaryText).toContain('命中 1，保存 1');
      const reportArtifact = await h.engine.cases.getEvidenceArtifact(
        'reader',
        { case_id: result.case_id, path: 'report.json' },
        new AbortController().signal,
      );
      const report = JSON.parse(
        Buffer.from(reportArtifact.artifact.data_base64, 'base64').toString('utf8'),
      ) as Record<string, unknown>;
      expect(report.memory_summary).toMatchObject({ hits: 1, saved: 1 });
      expect(result.warnings).not.toContain('STABILITY_TIMEOUT');
    } finally {
      await h.close();
    }
  });

  it('marks a memory-only case step as miss without dispatching when the element disappeared', async () => {
    const h = await createTestHarness();
    try {
      const first = await driveCase(
        h,
        h.engine.cases.run('author', {
          case: {
            dsl_version: 1,
            name: '先建立记忆',
            target: 'android-fake-1',
            evidence: { screenshots: 'none', structures: 'none', metrics: false },
            steps: [
              {
                id: 'teach',
                action: 'click',
                memory_key: 'case.vanish',
                by: { type: 'id', value: 'btn_login' },
                wait: { stable: false },
              },
            ],
          },
        }),
      );
      expect(first.status).toBe('passed');
      const callsAfterFirst = h.adapter.actCalls.length;
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      // Case 释放后 runtime 可能已回到 idle；重连前修改页面以便新用例进入同一上下文。
      await h.engine.sessions.attach(
        'setup-reader',
        { target_id: 'android-fake-1' },
        new AbortController().signal,
      );
      await waitUntil(
        () => runtime.state === 'active' && runtime.gate.currentStatic() !== null,
        h.clock,
        100,
        120,
      );
      const seq = runtime.gate.currentStatic()!.seq;
      const remaining = [...h.adapter.screen.nodes]
        .filter((node) => node.node_id !== 'n-button')
        .map((node) => ({ ...node }));
      h.adapter.emitChange({ nodes: remaining, color: [41, 42, 43] });
      await waitUntil(
        () => {
          const current = runtime.gate.currentStatic();
          return current !== null && current.seq > seq;
        },
        h.clock,
        100,
        120,
      );
      const missing = await driveCase(
        h,
        h.engine.cases.run('author', {
          case: {
            dsl_version: 1,
            name: '记忆元素消失',
            target: 'android-fake-1',
            evidence: { screenshots: 'none', structures: 'none', metrics: false },
            steps: [{ id: 'reuse', action: 'click', memory_key: 'case.vanish', wait: { stable: false } }],
          },
        }),
      );
      expect(missing.status).toBe('failed');
      expect(missing.steps[0]?.error?.details).toMatchObject({
        reason: 'element_memory_miss',
        memory_found: true,
        memory_misses: 1,
        memory_quarantined: false,
      });
      expect(missing.steps[0]?.memory).toMatchObject({
        key: 'case.vanish',
        status: 'miss',
        reason: 'element_memory_miss',
        misses: 1,
        quarantined: false,
      });
      expect(missing.memory_summary).toMatchObject({
        actions: 1,
        hits: 0,
        misses: 1,
        keys: ['case.vanish'],
        issues: [
          { step: 1, memory_key: 'case.vanish', status: 'miss', reason: 'element_memory_miss', misses: 1 },
        ],
      });
      expect(h.adapter.actCalls.length).toBe(callsAfterFirst);
    } finally {
      await h.close();
    }
  });
});
