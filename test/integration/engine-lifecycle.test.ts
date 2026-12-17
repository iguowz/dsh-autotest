import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { createTestHarness, settle, waitUntil } from '../support/engine-harness.js';
import { sleep } from '../../src/core/async.js';

async function waitForSeq(h: Awaited<ReturnType<typeof createTestHarness>>, minSeq: number): Promise<void> {
  const runtime = h.engine.core.runtimes.get('android-fake-1')!;
  await waitUntil(() => (runtime.gate.currentStatic()?.seq ?? 0) > minSeq, h.clock, 100, 80);
}

/** FakeClock 不会自动推进；在有界等待期间推进时间，确保缺失元素的动作按超时收口。 */
async function failActWithClock(
  h: Awaited<ReturnType<typeof createTestHarness>>,
  request: Record<string, unknown>,
  signal: AbortSignal,
  waitMs = 1000,
): Promise<AutomationError | null> {
  let error: AutomationError | null = null;
  const pending = h.engine.interaction.act('p1', request as never, signal).then(
    () => undefined,
    (caught: AutomationError) => {
      error = caught;
    },
  );
  for (let elapsed = 0; elapsed <= waitMs && error === null; elapsed += 100) {
    await h.clock.advanceAsync(100);
  }
  await pending;
  return error;
}

describe('Engine lifecycle and command semantics', () => {
  it('keeps same session/epoch across idle, invalidates old refs, stops capture, then closes on idle timeout and rotates epoch', async () => {
    const h = await createTestHarness({ config: { session: { idle_timeout_ms: 10000 } } });
    try {
      const signal = new AbortController().signal;
      const targetId = 'android-fake-1';
      const first = await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const oldRef = runtime.gate.currentStatic()!.nodeIdByRef.keys().next().value as string;
      const query1 = await h.engine.observation.query(
        'p1',
        { target_id: targetId, by: { type: 'id', value: 'btn_login' } },
        signal,
      );
      expect(query1.total).toBe(1);
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 60000 },
        signal,
      );
      const detach = await h.engine.sessions.detach('p1', { target_id: targetId }, signal);
      expect(detach.detached).toBe(true);
      expect(detach.released_leases).toBe(1);
      expect(runtime.state).toBe('idle');
      expect(runtime.gate.currentStatic()).toBeNull();
      const capturesAtIdle = h.adapter.captureRequests.length;
      await h.clock.advanceAsync(500);
      await settle();
      expect(h.adapter.captureRequests.length).toBe(capturesAtIdle);
      await expect(h.engine.observation.state('p1', { target_id: targetId }, signal)).rejects.toMatchObject({
        safe: { code: 'SESSION_NOT_FOUND', details: { reason: 'session_idle' } },
      });
      const reattach = await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      expect(reattach.session_id).toBe(first.session_id);
      expect(reattach.epoch).toBe(first.epoch);
      expect(reattach.resumed_from_idle).toBe(true);
      const staleQuery = h.engine.observation.query(
        'p1',
        { target_id: targetId, by: { type: 'ref', value: oldRef } },
        signal,
      );
      await expect(staleQuery).rejects.toMatchObject({ safe: { code: 'STALE_REF' } });
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const newFrame = runtime.gate.currentStatic()!;
      expect(newFrame.seq).toBeGreaterThan(1);
      expect(newFrame.nodeIdByRef.has(oldRef)).toBe(false);
      await expect(
        h.engine.observation.query('p1', { target_id: targetId, by: { type: 'ref', value: oldRef } }, signal),
      ).rejects.toMatchObject({ safe: { code: 'STALE_REF' } });
      // Release the sole attachment and let the same-epoch idle session expire.
      await h.engine.sessions.detach('p1', { target_id: targetId }, signal);
      expect(runtime.state).toBe('idle');
      await h.clock.advanceAsync(10_000, 200);
      await settle(200);
      expect(runtime.state).toBe('closed');
      const fresh = await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      expect(fresh.session_id).not.toBe(first.session_id);
      expect(fresh.epoch).not.toBe(first.epoch);
      expect(fresh.resumed_from_idle).toBe(false);
      const freshRuntime = h.engine.core.runtimes.get(targetId)!;
      expect(freshRuntime).not.toBe(runtime);
      await waitUntil(() => freshRuntime.gate.currentStatic() !== null, h.clock, 100, 80);
      expect(freshRuntime.gate.currentStatic()!.seq).toBeLessThan(newFrame.seq);
      expect(lease.lease_id).toBeTruthy();
    } finally {
      await h.close();
    }
  });

  it('enforces exclusive lease conflicts, revokes on detach, expires at exact TTL boundary and fences per epoch', async () => {
    const h = await createTestHarness();
    try {
      const signal = new AbortController().signal;
      const targetId = 'android-fake-1';
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      await h.engine.sessions.attach('p2', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const l1 = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 1000 },
        signal,
      );
      expect(l1.fence).toBe(1);
      await expect(
        h.engine.leases.lease('p2', { action: 'acquire', target_id: targetId, ttl_ms: 1000 }, signal),
      ).rejects.toMatchObject({ safe: { code: 'LEASE_CONFLICT' } });
      const inspectP2 = await h.engine.leases.lease('p2', { action: 'inspect', target_id: targetId }, signal);
      const hidden = (
        inspectP2.leases as Array<{
          lease_id: string | null;
          owner_principal_id: string | null;
          owner_label: string;
          mine: boolean;
        }>
      )[0]!;
      expect(hidden.lease_id).toBeNull();
      expect(hidden.owner_principal_id).toBeNull();
      expect(hidden.mine).toBe(false);
      expect(hidden.owner_label).toMatch(/^p-[0-9a-f]{8}$/);
      const detach = await h.engine.sessions.detach('p1', { target_id: targetId }, signal);
      expect(detach.released_leases).toBe(1);
      const l2 = await h.engine.leases.lease(
        'p2',
        { action: 'acquire', target_id: targetId, ttl_ms: 1000 },
        signal,
      );
      expect(l2.fence).toBe(2);
      await expect(
        h.engine.leases.lease(
          'p1',
          { action: 'renew', target_id: targetId, lease_id: l1.lease_id as string },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'SESSION_NOT_FOUND' } });
      h.clock.advance(1000); // now == expires_at -> expired
      await expect(
        h.engine.leases.lease(
          'p2',
          { action: 'renew', target_id: targetId, lease_id: l2.lease_id as string },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'LEASE_EXPIRED' } });
      const l2release = await h.engine.leases.lease(
        'p2',
        { action: 'release', target_id: targetId, lease_id: l2.lease_id as string },
        signal,
      );
      expect(l2release.already_inactive).toBe(true);
      const l3 = await h.engine.leases.lease(
        'p2',
        { action: 'acquire', target_id: targetId, ttl_ms: 5000 },
        signal,
      );
      expect(l3.fence).toBe(3);
      await h.engine.sessions.detach('p2', { target_id: targetId }, signal);
    } finally {
      await h.close();
    }
  });

  it('caches preparation failures by cmd_id, does not replay uncertain outcomes, and allows reusing cmd_id only when no ledger row was written', async () => {
    const h = await createTestHarness();
    try {
      const signal = new AbortController().signal;
      const targetId = 'android-fake-1';
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 60000 },
        signal,
      );
      // Unledgered schema failure does not produce a row; same cmd_id can be fixed.
      await expect(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: lease.lease_id as string,
            cmd_id: 'fixable-1',
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            params: { bogus: 1 },
          },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
      expect(h.adapter.actCalls).toHaveLength(0);
      // Preparation failure is cached (no adapter call) and replay returns the original error.
      const failed = await failActWithClock(
        h,
        {
          target_id: targetId,
          lease_id: lease.lease_id as string,
          cmd_id: 'fail-1',
          action: 'click',
          by: { type: 'id', value: 'missing' },
          timeout_ms: 1000,
        },
        signal,
      );
      expect(failed?.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(failed?.safe.details?.reason).toBe('not_found');
      expect(Number(failed?.safe.details?.resolution_attempts)).toBeGreaterThan(0);
      expect(h.adapter.actCalls).toHaveLength(0);
      const record = await h.stateStore.getCommand?.({
        target_id: targetId,
        principal_id: 'p1',
        cmd_id: 'fail-1',
      });
      expect(record?.status).toBe('failed');
      const cached = await h.engine.interaction
        .act(
          'p1',
          {
            target_id: targetId,
            lease_id: lease.lease_id as string,
            cmd_id: 'fail-1',
            action: 'click',
            by: { type: 'id', value: 'missing' },
          },
          signal,
        )
        .then(
          () => null,
          (error: AutomationError) => error,
        );
      expect(cached?.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(cached?.safe.details?.cached).toBe(true);
      expect(h.adapter.actCalls).toHaveLength(0);
      // Uncertain outcome is never replayed; same cmd returns ACTION_UNCERTAIN; new cmd uses adapter again.
      h.adapter.actOutcomes.push({
        outcome: 'unknown',
        error: {
          code: 'ACTION_UNCERTAIN',
          message: 'unknown',
          retryable: false,
          details: { state: 'uncertain' },
        },
      });
      await expect(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: lease.lease_id as string,
            cmd_id: 'uncertain-1',
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'ACTION_UNCERTAIN' } });
      expect(h.adapter.actCalls).toHaveLength(1);
      await expect(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: lease.lease_id as string,
            cmd_id: 'uncertain-1',
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'ACTION_UNCERTAIN' } });
      expect(h.adapter.actCalls).toHaveLength(1);
      const uncRecord = await h.stateStore.getCommand?.({
        target_id: targetId,
        principal_id: 'p1',
        cmd_id: 'uncertain-1',
      });
      expect(uncRecord?.status).toBe('uncertain');
      const applied = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: lease.lease_id as string,
          cmd_id: 'new-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
        },
        signal,
      );
      expect(applied.status).toBe('applied');
      expect(h.adapter.actCalls).toHaveLength(2);
      // Unknown params on existing cmd still conflict before anything else.
      await expect(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: lease.lease_id as string,
            cmd_id: 'new-1',
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: true },
          },
          signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'IDEMPOTENCY_CONFLICT' } });
    } finally {
      await h.close();
    }
  });

  it('keeps an applied action successful when post-wait times out, with stable=false and timed_out=true', async () => {
    const h = await createTestHarness({
      config: { frame: { static_poll_interval_ms: 1000, dynamic_interval_ms: 1000 } },
    });
    try {
      const signal = new AbortController().signal;
      const targetId = 'android-fake-1';
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 60000 },
        signal,
      );
      const promise = h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: lease.lease_id as string,
          cmd_id: 'timeout-wait-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: true, quiet_ms: 10_000, timeout_ms: 100 },
        },
        signal,
      );
      // Drive the fake clock past the post-wait deadline.
      for (let i = 0; i < 4; i += 1) {
        await settle();
        // 点击派发与帧发布经过真实异步 I/O；慢 CI 上先等待 poll 阶段再推进假时钟。
        await new Promise<void>((resolve) => setTimeout(resolve, 12));
        h.clock.advance(60);
      }
      const result = await promise;
      expect(result.status).toBe('applied');
      expect(result.dispatched).toBe(true);
      expect(result.after).toBeNull();
      expect((result.post_wait as { stable: boolean; timed_out: boolean }).stable).toBe(false);
      expect((result.post_wait as { timed_out: boolean }).timed_out).toBe(true);
      expect(result.warnings).toContain('STABILITY_TIMEOUT');
      const record = await h.stateStore.getCommand?.({
        target_id: targetId,
        principal_id: 'p1',
        cmd_id: 'timeout-wait-1',
      });
      expect(record?.status).toBe('applied');
      expect(JSON.parse(record!.result_safe_json!).post_wait.timed_out).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('exposes addressable alternate device channels and resolves natural selectors to the listed target', async () => {
    const h = await createTestHarness();
    try {
      const signal = new AbortController().signal;
      const originalRefresh = h.engine.core.refreshDiscovery.bind(h.engine.core);
      const discovered = await originalRefresh('p1', 5_000, signal);
      const base = discovered.descriptors.find((item) => item.target_id === 'android-fake-1')!;
      const scoped = {
        ...base.scope,
        serial: 'SERIAL-ROUTING',
        package: 'com.example.app',
        app: 'com.example.app',
      };
      const adb = {
        ...base,
        target_id: 'android-fake-1',
        transport: 'adb' as const,
        status: 'ready' as const,
        scope: scoped,
        capabilities: [...new Set([...base.capabilities, 'install' as const, 'uninstall' as const])],
      };
      const dedicated = {
        ...base,
        target_id: 'uiautodev-routing',
        transport: 'uiautodev' as const,
        status: 'ready' as const,
        scope: scoped,
        capabilities: base.capabilities.filter((cap) => cap !== 'install' && cap !== 'uninstall'),
      };
      // A WebView debugging surface on the same serial is a different kind of
      // target and must not be suggested as a native capability fallback.
      const webview = {
        ...base,
        target_id: 'webview-routing',
        kind: 'webview' as const,
        transport: 'cdp' as const,
        status: 'ready' as const,
        scope: scoped,
        capabilities: [...base.capabilities],
      };
      const descriptors = [adb, dedicated, webview];
      h.engine.core.refreshDiscovery = async () => {
        h.engine.core.targets.clear();
        for (const descriptor of descriptors) h.engine.core.targets.set(descriptor.target_id, descriptor);
        return { descriptors, adapters: [], probed_at_ms: h.clock.wall_now_ms() };
      };

      const listed = await h.engine.discovery.listTargets({ platform: 'android' }, 'p1', signal);
      expect(listed.targets).toHaveLength(1);
      expect(listed.targets[0]).toMatchObject({
        target_id: 'uiautodev-routing',
        transport: 'uiautodev',
        alternate_transports: ['adb'],
        alternate_targets: [
          {
            target_id: 'android-fake-1',
            transport: 'adb',
            status: 'ready',
          },
        ],
      });
      expect(listed.targets[0]!.alternate_targets![0]!.capabilities).toEqual(
        expect.arrayContaining(['install', 'uninstall']),
      );
      // Explicit transport still shows the ADB channel itself with its full
      // capability set and no cross-channel dedupe.
      const adbOnly = await h.engine.discovery.listTargets(
        { platform: 'android', transport: 'adb' },
        'p1',
        signal,
      );
      expect(adbOnly.targets.map((item) => item.target_id)).toEqual(['android-fake-1']);

      const natural = await h.engine.core.resolveTarget(
        { kind: 'android', serial: 'SERIAL-ROUTING' },
        'p1',
        signal,
      );
      expect(natural.target_id).toBe('uiautodev-routing');
      const explicit = await h.engine.core.resolveTarget(
        { kind: 'android', transport: 'adb', serial: 'SERIAL-ROUTING' },
        'p1',
        signal,
      );
      expect(explicit.target_id).toBe('android-fake-1');
    } finally {
      await h.close();
    }
  });
});
