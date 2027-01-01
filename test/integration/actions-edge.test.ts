import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

const ALL_CAPS = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'launch',
  'install',
  'uninstall',
  'navigate',
  'with_origin',
  'frame_tree',
  'coordinate_transform',
  'foreground_app',
] as const;

async function attachLease(
  h: Harness,
  targetId: string,
): Promise<{ targetId: string; leaseId: string; signal: AbortSignal }> {
  const signal = new AbortController().signal;
  await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
  const runtime = h.engine.core.runtimes.get(targetId)!;
  await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
  const lease = await h.engine.leases.lease(
    'p1',
    { action: 'acquire', target_id: targetId, ttl_ms: 600000 },
    signal,
  );
  return { targetId, leaseId: String(lease.lease_id), signal };
}

async function rejection(promise: Promise<unknown>, code: string): Promise<AutomationError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AutomationError);
  expect((caught as AutomationError).safe.code).toBe(code);
  return caught as AutomationError;
}

describe('ActionService edge policies, adapter failures and concurrency', () => {
  it('restricts web system keys and installs, validates switch_context frames, and accepts native web key events', async () => {
    const webApkDir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-web-apk-'));
    const webApk = path.join(webApkDir, 'web.apk');
    await writeFile(webApk, 'dummy');
    const h = await createTestHarness({
      adapter: {
        kind: 'web',
        transport: 'playwright',
        capabilities: [...ALL_CAPS],
        screen: { url: 'https://example.com/app' },
      },
      config: { safety: { allow_install: true, allow_uninstall: true, allowed_apk_dirs: [webApkDir] } },
    });
    try {
      const targetId = 'web-fake-1';
      const { leaseId, signal } = await attachLease(h, targetId);
      let n = 0;
      const act = (action: string, extra: Record<string, unknown> = {}) =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `web-${String(++n).padStart(3, '0')}`,
            action: action as never,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const enter = await act('key', { params: { key: 'enter' } });
      expect(enter.status).toBe('applied');
      const volume = await rejection(act('key', { params: { key: 'volume_up' } }), 'CAPABILITY_UNSUPPORTED');
      expect(volume.safe.details?.reason).toBe('key_not_supported');
      const home = await rejection(act('home'), 'CAPABILITY_UNSUPPORTED');
      expect(home.safe.details?.reason).toBe('system_key_not_supported');
      const back = await rejection(act('back'), 'CAPABILITY_UNSUPPORTED');
      expect(back.safe.details?.reason).toBe('system_key_not_supported');
      const install = await rejection(
        act('install', { params: { package: 'com.example.app', apk_path: webApk } }),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(install.safe.details?.reason).toBe('install_not_supported');
      const uninstall = await rejection(
        act('uninstall', { params: { package: 'com.example.app' } }),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(uninstall.safe.details?.reason).toBe('uninstall_not_supported');
      const missingFrame = await rejection(
        act('switch_context', { params: { frame_path: ['main', 'iframe-0'] } }),
        'ELEMENT_NOT_FOUND',
      );
      expect(missingFrame.safe.details?.reason).toBe('frame_not_found');
      // Only the successfully dispatched native key reached the adapter.
      expect(h.adapter.actCalls).toHaveLength(1);
      const rec = await h.stateStore.getCommand?.({
        target_id: targetId,
        principal_id: 'p1',
        cmd_id: 'web-007',
      });
      expect(rec?.status).toBe('failed');
    } finally {
      await h.close();
      await rm(webApkDir, { recursive: true, force: true });
    }
  });

  it('enforces allowed APK real directories, regular .apk files, and missing-file mapping', async () => {
    const allowedDir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-allowed-apk-'));
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-outside-apk-'));
    const h = await createTestHarness({
      adapter: { capabilities: [...ALL_CAPS] },
      config: {
        safety: {
          allow_install: true,
          allowed_apk_dirs: [allowedDir, path.join(outsideDir, 'does-not-exist')],
        },
      },
    });
    try {
      const goodApk = path.join(allowedDir, 'good.apk');
      const nonApk = path.join(allowedDir, 'note.txt');
      const missingApk = path.join(allowedDir, 'missing.apk');
      const directoryApk = path.join(allowedDir, 'folder.apk');
      const outsideApk = path.join(outsideDir, 'outside.apk');
      await writeFile(goodApk, 'dummy');
      await writeFile(nonApk, 'dummy');
      await writeFile(outsideApk, 'dummy');
      await mkdir(directoryApk);
      const { targetId, leaseId, signal } = await attachLease(h, 'android-fake-1');
      let n = 0;
      const act = (apk_path: string) =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `apk-${++n}`,
            action: 'install',
            params: { package: 'com.example.app', apk_path },
            wait: { stable: false },
          } as never,
          signal,
        );
      const outside = await rejection(act(outsideApk), 'PERMISSION_DENIED');
      expect(outside.safe.details?.reason).toBe('apk_path_not_allowed');
      const nonApkErr = await rejection(act(nonApk), 'PERMISSION_DENIED');
      expect(nonApkErr.safe.details?.reason).toBe('apk_path_not_allowed');
      const dirErr = await rejection(act(directoryApk), 'PERMISSION_DENIED');
      expect(dirErr.safe.details?.reason).toBe('apk_path_not_allowed');
      const missing = await rejection(act(missingApk), 'INPUT_UNSUPPORTED');
      expect(missing.safe.details?.reason).toBe('apk_metadata_unavailable');
      expect(h.adapter.actCalls).toHaveLength(0);
      const good = await act(goodApk);
      expect(good.status).toBe('applied');
      expect(h.adapter.actCalls).toHaveLength(1);
    } finally {
      await h.close();
      await rm(allowedDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('maps adapter validation rejections to failed, thrown transport errors to uncertain, and explicit not_applied outcomes without replay', async () => {
    const h = await createTestHarness({ adapter: { capabilities: [...ALL_CAPS] } });
    try {
      const { targetId, leaseId, signal } = await attachLease(h, 'android-fake-1');
      let n = 0;
      const act = () =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `err-${++n}`,
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          } as never,
          signal,
        );
      h.adapter.actError = new AutomationError('ELEMENT_NOT_FOUND', 'stale before dispatch', {
        retryable: true,
        details: { reason: 'validation_before_dispatch' },
      });
      const validation = await rejection(act(), 'ELEMENT_NOT_FOUND');
      expect(validation.safe.details?.reason).toBe('validation_before_dispatch');
      let rec = await h.stateStore.getCommand?.({ target_id: targetId, principal_id: 'p1', cmd_id: 'err-1' });
      expect(rec?.status).toBe('failed');
      h.adapter.actError = new Error('transport exploded');
      const thrown = await rejection(act(), 'ACTION_UNCERTAIN');
      expect(thrown.safe.details?.state).toBe('uncertain');
      rec = await h.stateStore.getCommand?.({ target_id: targetId, principal_id: 'p1', cmd_id: 'err-2' });
      expect(rec?.status).toBe('uncertain');
      h.adapter.actError = null;
      h.adapter.actOutcomes.push({
        outcome: 'not_applied',
        error: new AutomationError('INPUT_UNSUPPORTED', 'adapter rejected input', {
          retryable: false,
          details: { reason: 'adapter_input_unavailable' },
        }).safe,
      });
      const notApplied = await rejection(act(), 'INPUT_UNSUPPORTED');
      expect(notApplied.safe.details?.reason).toBe('adapter_input_unavailable');
      rec = await h.stateStore.getCommand?.({ target_id: targetId, principal_id: 'p1', cmd_id: 'err-3' });
      expect(rec?.status).toBe('failed');
      expect(h.adapter.actCalls).toHaveLength(3);
      // Replaying the failed command must replay the failure, not touch the adapter again.
      const cached = await rejection(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: 'err-3',
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          } as never,
          signal,
        ),
        'INPUT_UNSUPPORTED',
      );
      expect(cached.safe.details?.cached).toBe(true);
      expect(h.adapter.actCalls).toHaveLength(3);
    } finally {
      await h.close();
    }
  });

  it('cancels queued commands when the principal detaches while an in-flight dispatch is still running', async () => {
    const h = await createTestHarness({ adapter: { capabilities: [...ALL_CAPS] } });
    try {
      const { targetId, leaseId, signal } = await attachLease(h, 'android-fake-1');
      let release!: () => void;
      h.adapter.actGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'queued-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
        } as never,
        signal,
      );
      for (let i = 0; i < 100 && h.adapter.actCalls.length === 0; i += 1) await settle(5);
      expect(h.adapter.actCalls).toHaveLength(1);
      const second = h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'queued-2',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
        } as never,
        signal,
      );
      for (let i = 0; i < 15; i += 1) await settle(5);
      const secondOutcome = second.then(
        () => null,
        (error: unknown) => error,
      );
      const detached = await h.engine.sessions.detach('p1', { target_id: targetId }, signal);
      expect(detached.detached).toBe(true);
      expect(detached.cancelled_pending_commands).toBeGreaterThanOrEqual(1);
      // The already-dispatched write still commits its terminal outcome; it is never cancelled mid-flight.
      release();
      const firstResult = await first;
      expect(firstResult.status).toBe('applied');
      expect(h.adapter.actCalls).toHaveLength(1);
      const cancelError = await secondOutcome;
      expect(cancelError).toBeInstanceOf(AutomationError);
      expect((cancelError as AutomationError).safe.code).toBe('CANCELLED');
      const runtime = h.engine.core.runtimes.get(targetId)!;
      expect(runtime.inFlightWrites).toBe(0);
      await waitUntil(() => runtime.state === 'idle', h.clock, 100, 80);
      expect(runtime.holders.size).toBe(0);
      const rec2 = await h.stateStore.getCommand?.({
        target_id: targetId,
        principal_id: 'p1',
        cmd_id: 'queued-2',
      });
      // It never reached accepted, so no ledger row is fabricated for a queued-only cancellation.
      expect(rec2).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('waits for a stable post-action frame when wait.stable=true and reports frame diff data', async () => {
    const h = await createTestHarness({ adapter: { capabilities: [...ALL_CAPS], mutateOnAct: true } });
    try {
      const { targetId, leaseId, signal } = await attachLease(h, 'android-fake-1');
      const promise = h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'stable-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: true, quiet_ms: 0, timeout_ms: 10_000 },
        } as never,
        signal,
      );
      let done = false;
      let result: Record<string, unknown> | undefined;
      void promise.then((value) => {
        result = value;
        done = true;
      });
      for (let i = 0; i < 50 && !done; i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        if (!done) h.clock.advance(100);
      }
      expect(done).toBe(true);
      const value = result!;
      expect(value.status).toBe('applied');
      expect(value.after).toBeTruthy();
      expect(value.diff).toBeTruthy();
      expect(value.post_wait).toMatchObject({ requested: true, stable: true, timed_out: false, quiet_ms: 0 });
      expect(value.warnings).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('settles post-action wait on stable structure while pixels keep animating', async () => {
    const h = await createTestHarness({ adapter: { capabilities: [...ALL_CAPS] } });
    try {
      const originalCapture = h.adapter.capture.bind(h.adapter);
      let tick = 0;
      // 模拟视频播放：像素持续变化，控件树结构不变。
      h.adapter.capture = async (req, ctx) => {
        tick += 1;
        h.adapter.emitChange({
          color: [(tick * 53) % 256, (tick * 97) % 256, (tick * 31) % 256],
        });
        return originalCapture(req, ctx);
      };
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentExecutableFrame() !== null, h.clock, 100, 80);
      expect(runtime.gate.currentStatic()).toBeNull();
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 600000 },
        signal,
      );
      const promise = h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: String(lease.lease_id),
          cmd_id: 'anim-wait-1',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: true, quiet_ms: 50, timeout_ms: 1000 },
        } as never,
        signal,
      );
      let done = false;
      let value: Record<string, unknown> | undefined;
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
      for (let i = 0; i < 200 && !done; i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        if (!done) h.clock.advance(100);
      }
      expect(failure).toBeUndefined();
      expect(done).toBe(true);
      expect(value!.status).toBe('applied');
      expect(value!.post_wait).toMatchObject({ stable: true, timed_out: false });
      expect(value!.warnings).toBeUndefined();
    } finally {
      await h.close();
    }
  });
});
