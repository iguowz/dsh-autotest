import { describe, expect, it } from 'vitest';
import type { ExplorerConnContext } from '../../src/optional/explorer/explorer-service.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

async function drive<T>(harness: Harness, promise: Promise<T>, maxSteps = 120): Promise<T> {
  let done = false;
  let value: T | undefined;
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
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

function conn(): ExplorerConnContext {
  return {
    signal: new AbortController().signal,
    principal: { id: 'manual-control-user' },
    connection_id: 'conn-manual',
  };
}

describe('lease-bound manual controls independent of static frame state', () => {
  it('dispatches keys, navigation, swipe and point click with a lease but no published static frame', async () => {
    const h = await createTestHarness({ config: { features: { target_explorer_ui: true } } });
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    try {
      const explorer = h.engine.explorer!;
      await drive(h, explorer.listTargets({}, conn()));
      // 让采集一直悬而未决：租约已获得，但绝不可能发布静止帧。
      h.adapter.captureDelayGate = captureGate;
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30_000 }, conn()),
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.gate.currentStatic()).toBeNull();
      const base = {
        target_id: 'android-fake-1',
        lease_id: String(lease.lease_id),
        wait: { stable: false },
      } as const;
      const key = await drive(
        h,
        explorer.act({ ...base, action: 'key', params: { key: 'enter' }, wait_static_ms: 1_000 }, conn()),
      );
      expect(key).toMatchObject({ status: 'applied', frame_independent: true, before: null });
      const home = await drive(h, explorer.act({ ...base, action: 'home' }, conn()));
      expect(home).toMatchObject({ status: 'applied', frame_independent: true, before: null });
      const back = await drive(h, explorer.act({ ...base, action: 'back' }, conn()));
      expect(back).toMatchObject({ status: 'applied', frame_independent: true, before: null });
      const swipe = await drive(
        h,
        explorer.act(
          {
            ...base,
            action: 'swipe',
            params: { from: { x: 32, y: 72 }, to: { x: 32, y: 24 }, duration_ms: 250 },
          },
          conn(),
        ),
      );
      expect(swipe).toMatchObject({ status: 'applied', frame_independent: true, before: null });
      const click = await drive(
        h,
        explorer.act(
          { ...base, action: 'click', by: { type: 'point', x: 20, y: 30 }, wait_static_ms: 2_000 },
          conn(),
        ),
      );
      expect(click).toMatchObject({ status: 'applied', frame_independent: true, before: null });
      expect(runtime.gate.currentStatic()).toBeNull();
      expect(h.adapter.actCalls.map((call) => call.action)).toEqual([
        'key',
        'home',
        'back',
        'swipe',
        'click',
      ]);
      expect(h.adapter.actCalls.every((call) => call.frame_independent === true)).toBe(true);
      expect(h.adapter.actCalls.every((call) => call.expected_geometry_digest === '')).toBe(true);
      expect(h.adapter.actCalls[0]!.target).toMatchObject({ kind: 'none' });
      expect(h.adapter.actCalls[4]!.target).toMatchObject({ kind: 'point' });
      // 释放租约后同一条直控路径必须恢复拒绝，证明无帧不等于无授权。
      await drive(h, explorer.releaseLease(String(lease.lease_id), conn()));
      await expect(explorer.act({ ...base, action: 'back' }, conn())).rejects.toMatchObject({
        safe: { code: 'LEASE_EXPIRED' },
      });
      expect(h.adapter.actCalls).toHaveLength(5);
    } finally {
      h.adapter.captureDelayGate = null;
      releaseCapture();
      await h.close();
    }
  });

  it('still rejects frame-bound element actions and policy-denied keys on the same lease', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        safety: { allow_system_keys: false },
      },
    });
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    try {
      const explorer = h.engine.explorer!;
      await drive(h, explorer.listTargets({}, conn()));
      h.adapter.captureDelayGate = captureGate;
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30_000 }, conn()),
      );
      const base = {
        target_id: 'android-fake-1',
        lease_id: String(lease.lease_id),
        wait: { stable: false },
      } as const;
      // 带 element 描述符的输入仍依赖新静止帧解析；未等到帧时不得拿旧元素或猜坐标派发。
      await expect(
        explorer.act(
          {
            ...base,
            action: 'input',
            element: { role: 'textbox', bounds: { x: 8, y: 10, w: 40, h: 12 } },
            params: { text: 'x' },
            timeout_ms: 1_000,
          },
          conn(),
        ),
      ).rejects.toMatchObject({ safe: { code: 'STALE_REF' } });
      // frame_independent 不是公开任意动作的旁路：core 直接拒绝非手动控制动作。
      await expect(
        h.engine.interaction.act(
          'manual-control-user',
          {
            ...base,
            cmd_id: 'manual-bypass-attempt',
            action: 'input',
            params: { text: 'x' },
            frame_independent: true,
            wait: { stable: false },
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
      // 无帧手动控制仍需通过动作级安全策略；关闭系统按键后 Home 必须被拒绝。
      await expect(explorer.act({ ...base, action: 'home' }, conn())).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED' },
      });
      expect(h.adapter.actCalls).toHaveLength(0);
    } finally {
      h.adapter.captureDelayGate = null;
      releaseCapture();
      await h.close();
    }
  });
});
