import { describe, expect, it } from 'vitest';
import type { RawNode } from '../../src/contracts/raw.js';
import { defaultNodes } from '../support/fakes.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

function lateButton(): RawNode {
  const base = defaultNodes()[0]!;
  return {
    ...base,
    node_id: 'n-late',
    name: '稍后出现的按钮',
    text: '稍后出现',
    resource_id: 'btn_late',
    bounds: { x: 8, y: 32, w: 40, h: 16 },
    locator: { type: 'id', value: 'btn_late' },
  };
}

async function settleWithClock<T>(
  h: Harness,
  promise: Promise<T>,
  maxTicks = 30,
  beforeTick?: (tick: number) => Promise<void> | void,
): Promise<T> {
  let settled = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      settled = true;
    },
    (error) => {
      failure = error;
      settled = true;
    },
  );
  for (let tick = 0; tick < maxTicks && !settled; tick += 1) {
    // 与其它集成测试相同：先让采集/发布链经过真实事件循环，再推进 FakeClock。
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (tick > 0) await beforeTick?.(tick);
    if (!settled) h.clock.advance(100);
  }
  expect(settled, '等待操作未在预期时钟刻度内结束').toBe(true);
  if (failure !== undefined) throw failure;
  return value as T;
}

describe('bounded intelligent wait', () => {
  it('waits for a missing query element to appear on a later frame', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);

      const result = await settleWithClock(
        h,
        h.engine.observation.query(
          'p1',
          { target_id: targetId, by: { type: 'id', value: 'btn_late' }, timeout_ms: 2000 },
          signal,
        ),
        30,
        async (tick) => {
          if (tick === 2) {
            h.adapter.emitChange({ nodes: [...h.adapter.screen.nodes, lateButton()] });
          }
        },
      );
      expect(result).toMatchObject({ total: 1, returned: 1, timed_out: false });
      expect(Number(result.attempts)).toBeGreaterThan(1);
      expect(Number(result.waited_ms)).toBeGreaterThan(0);
      expect(((result.elements as Array<Record<string, unknown>>)[0] ?? {}).ref).toEqual(expect.any(String));
    } finally {
      await h.close();
    }
  });

  it('waits for a missing action locator before dispatch and reports attempts', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 60_000 },
        signal,
      );

      const result = await settleWithClock(
        h,
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: String(lease.lease_id),
            cmd_id: 'late-click',
            action: 'click',
            by: { type: 'id', value: 'btn_late' },
            timeout_ms: 2000,
            wait: { stable: false },
          },
          signal,
        ),
        30,
        async (tick) => {
          if (tick === 2) {
            h.adapter.emitChange({ nodes: [...h.adapter.screen.nodes, lateButton()] });
          }
        },
      );
      expect(result.status).toBe('applied');
      expect(result.resolution).toMatchObject({ source: 'locator' });
      expect(Number((result.resolution as Record<string, unknown>).attempts)).toBeGreaterThan(1);
      expect(h.adapter.actCalls).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('returns an empty timed-out query after the deadline instead of hanging forever', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const result = await settleWithClock(
        h,
        h.engine.observation.query(
          'p1',
          { target_id: targetId, by: { type: 'id', value: 'never' }, timeout_ms: 300 },
          signal,
        ),
      );
      expect(result).toMatchObject({ total: 0, returned: 0, timed_out: true });
      expect(Number(result.waited_ms)).toBeGreaterThanOrEqual(300);
    } finally {
      await h.close();
    }
  });
});
