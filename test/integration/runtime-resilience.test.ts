import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { createTestHarness, settle, waitUntil } from '../support/engine-harness.js';

describe('capture resilience and health consistency', () => {
  it('keeps an active session after retryable capture timeouts and recovers on the next sample', async () => {
    const h = await createTestHarness({
      config: {
        frame: {
          static_quiet_ms: 50,
          static_poll_interval_ms: 100,
          dynamic_interval_ms: 100,
        },
      },
    });
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      h.adapter.captureError = new AutomationError('ADAPTER_UNAVAILABLE', 'uiautodev 请求超时', {
        retryable: true,
        details: { reason: 'uiautodev_timeout' },
      });
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.consecutiveErrors >= 1, h.clock, 100, 80);
      // 等过 queueMicrotask 中的关闭判断：瞬时超时不应把附件/租约全部销毁。
      await settle(20);
      expect(runtime.state).toBe('active');
      expect(runtime.lastError?.code).toBe('ADAPTER_UNAVAILABLE');
      expect(runtime.attachments.has('p1')).toBe(true);
      h.adapter.captureError = null;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 160);
      expect(runtime.state).toBe('active');
      expect(runtime.consecutiveErrors).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('still closes the session immediately on a fatal adapter connection loss', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      h.adapter.captureError = new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备离线', {
        retryable: true,
        details: { reason: 'device_offline' },
      });
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.state === 'closed', h.clock, 100, 80);
      expect(runtime.attachments.size).toBe(0);
      expect(runtime.gate.currentStatic()).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('closes the session when capture reports device authorization revoked', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      h.adapter.captureError = new AutomationError('PERMISSION_DENIED', 'Android 设备未授权 USB 调试', {
        retryable: false,
        details: { reason: 'device_unauthorized' },
      });
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.state === 'closed', h.clock, 100, 80);
      expect(runtime.attachments.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('reports a still-discovered target as healthy with no session after its runtime closes', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      h.adapter.captureError = new AutomationError('ADAPTER_UNAVAILABLE', 'Android 设备离线', {
        retryable: true,
        details: { reason: 'device_offline' },
      });
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.state === 'closed', h.clock, 100, 80);
      const health = await h.engine.observability.health('p1', {}, signal);
      expect(health.targets_total).toBe(1);
      const target = (health.targets as Array<Record<string, unknown>>)[0]!;
      expect(target.status).toBe('healthy');
      expect(target.session).toMatchObject({ state: 'none', attached_principals: 0 });
      expect(target.last_error).toBeUndefined();
      expect(health.status).toBe('healthy');
    } finally {
      await h.close();
    }
  });

  it('degrades plugin health for partially unavailable targets and only marks unavailable when none are usable', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      const ready = await h.adapter.listTargets({} as never);
      const unavailable = {
        ...ready[0]!,
        target_id: 'android-fake-unavailable',
        status: 'unavailable' as const,
      };
      // 一个可用 + 一个不可用：插件是局部降级，而不是整体不可用。
      h.adapter.listTargets = async () => [ready[0]!, unavailable];
      await h.engine.discovery.listTargets({}, 'p1', signal);
      const partial = await h.engine.observability.health('p1', {}, signal);
      expect(partial.targets_total).toBe(2);
      expect((partial.plugin as { status: string }).status).toBe('degraded');
      expect(partial.status).toBe('degraded');

      // 所有已发现目标都不可用：插件才判定为不可用。
      h.adapter.listTargets = async () => [unavailable];
      await h.engine.discovery.listTargets({}, 'p1', signal);
      const none = await h.engine.observability.health('p1', {}, signal);
      expect((none.plugin as { status: string }).status).toBe('unavailable');
      expect(none.status).toBe('unavailable');
      expect(targetId).toBeTruthy();
    } finally {
      await h.close();
    }
  });

  it('reports a fresh valid static frame without stale fields after recovery', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const firstSeq = runtime.gate.currentStatic()!.seq;
      runtime.gate.invalidateFor('structure_changed');
      const staleHealth = await h.engine.observability.health('p1', { target_id: targetId }, signal);
      expect((staleHealth.targets as Array<Record<string, unknown>>)[0]).toMatchObject({
        frame: { current_seq: null, valid: false, stale: true, stale_reason: 'structure_changed' },
      });
      await waitUntil(() => (runtime.gate.currentStatic()?.seq ?? 0) > firstSeq, h.clock, 100, 160);
      const fresh = await h.engine.observability.health('p1', { target_id: targetId }, signal);
      const frame = (fresh.targets as Array<Record<string, unknown>>)[0]!.frame as Record<string, unknown>;
      expect(frame.valid).toBe(true);
      expect(frame.current_seq).toBe(runtime.gate.currentStatic()!.seq);
      expect(frame).not.toHaveProperty('stale');
      expect(frame).not.toHaveProperty('stale_reason');
      expect(runtime.gate.lastStatic()).toBeNull();
    } finally {
      await h.close();
    }
  });
});
