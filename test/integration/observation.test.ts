import { describe, expect, it, vi } from 'vitest';
import { REDACTION_TEXT } from '../../src/contracts/constants.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { RawNode } from '../../src/contracts/raw.js';
import type { SafeTreeNode } from '../../src/contracts/types.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

async function waitStatic(h: Harness, targetId = 'android-fake-1', principal = 'p1'): Promise<void> {
  const runtime = h.engine.core.runtimes.get(targetId)!;
  for (let i = 0; i < 300 && runtime.gate.currentStatic() === null; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    h.clock.advance(100);
  }
  expect(runtime.gate.currentStatic()).not.toBeNull();
  void principal;
}

async function attach(h: Harness, principal = 'p1', targetId = 'android-fake-1'): Promise<AbortSignal> {
  const signal = new AbortController().signal;
  await h.engine.sessions.attach(principal, { target_id: targetId }, signal);
  return signal;
}

async function drive<T>(h: Harness, promise: Promise<T>, maxSteps = 300): Promise<T> {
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
    if (!done) h.clock.advance(100);
  }
  if (!done) throw new Error('observation drive did not settle');
  if (failure !== undefined) throw failure;
  return value as T;
}

async function rejectCode(promise: Promise<unknown>, code: string): Promise<AutomationError> {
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

describe('ObservationService static, dynamic, auto, query, preview and validation', () => {
  it('returns bounded static observations with inline image/tree and validates argument ranges', async () => {
    const h = await createTestHarness();
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const full = await h.engine.observation.state(
        'p1',
        {
          target_id: 'android-fake-1',
          mode: 'static',
          include_image: true,
          include_tree: true,
          max_elements: 2,
          max_tree_nodes: 2,
        },
        signal,
      );
      expect(full).toMatchObject({
        mode: 'static',
        observation: 'static',
        observation_only: false,
        valid: true,
        refs_executable: true,
        elements_total: 4,
        elements_truncated: true,
        tree_summary_truncated: false,
      });
      expect(full.elements as unknown[]).toHaveLength(2);
      expect(full.tree).toMatchObject({ total_nodes: 4, truncated: true });
      expect((full.image as { data_base64: string; bytes: number }).data_base64.length).toBeGreaterThan(10);
      expect((full.tree_summary as string).length).toBeGreaterThan(0);
      const defaults = await h.engine.observation.state('p1', { target_id: 'android-fake-1' }, signal);
      expect(defaults.elements_total).toBe(4);
      expect(defaults.tree).toBeUndefined();
      expect(defaults.image).toBeUndefined();
      expect(defaults.health).toMatchObject({ status: 'healthy' });
      expect((defaults.health as { frame_age_ms: number }).frame_age_ms).toBeGreaterThanOrEqual(0);
      const wait = await h.engine.observation.waitStable(
        'p1',
        { target_id: 'android-fake-1', quiet_ms: 0, timeout_ms: 1000 },
        signal,
      );
      expect(wait).toMatchObject({ stable: true, quiet_ms: 0 });
      expect(wait.seq).toBe(full.seq);
      for (const [req, pointer] of [
        [{ mode: 'nope' }, '/mode'],
        [{ timeout_ms: 99 }, '/timeout_ms'],
        [{ timeout_ms: 600001 }, '/timeout_ms'],
        [{ timeout_ms: 100.5 }, '/timeout_ms'],
        [{ max_elements: 0 }, '/max_elements'],
        [{ max_elements: 201 }, '/max_elements'],
        [{ max_tree_nodes: 0 }, '/max_tree_nodes'],
        [{ max_tree_nodes: 2001 }, '/max_tree_nodes'],
      ] as const) {
        const err = await rejectCode(
          h.engine.observation.state('p1', { target_id: 'android-fake-1', ...req } as never, signal),
          'INVALID_ARGUMENT',
        );
        expect(err.safe.details?.pointer).toBe(pointer);
      }
      for (const [req, pointer] of [
        [{ quiet_ms: -1 }, '/quiet_ms'],
        [{ quiet_ms: 10001 }, '/quiet_ms'],
        [{ timeout_ms: 99 }, '/timeout_ms'],
        [{ timeout_ms: 600001 }, '/timeout_ms'],
        [{ quiet_ms: 500, timeout_ms: 100 }, '/quiet_ms'],
      ] as const) {
        const err = await rejectCode(
          h.engine.observation.waitStable('p1', { target_id: 'android-fake-1', ...req } as never, signal),
          'INVALID_ARGUMENT',
        );
        expect(err.safe.details?.pointer).toBe(pointer);
      }
      const other = await rejectCode(
        h.engine.observation.state('other', { target_id: 'android-fake-1' }, signal),
        'SESSION_NOT_FOUND',
      );
      expect(other.safe.code).toBe('SESSION_NOT_FOUND');
    } finally {
      await h.close();
    }
  });

  it('queries locators with limits/truncation/frame context, forbids platform-incompatible locators and stale refs', async () => {
    const h = await createTestHarness();
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const result = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'id', value: 'btn_login' } },
        signal,
      );
      expect(result.total).toBe(1);
      expect((result.elements as Array<{ ref: string }>)[0]!.ref).toMatch(/^e\d+-\d+$/);
      expect(result.frame_path).toEqual(['main']);
      const none = await drive(
        h,
        h.engine.observation.query(
          'p1',
          { target_id: 'android-fake-1', by: { type: 'id', value: 'missing' }, timeout_ms: 100 },
          signal,
        ),
      );
      expect(none).toMatchObject({ total: 0, returned: 0, truncated: false, omitted: 0 });
      expect(none).toMatchObject({ timed_out: true });
      expect(Number(none.waited_ms)).toBeGreaterThanOrEqual(100);
      const truncated = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'role', value: 'textbox' }, limit: 1 },
        signal,
      );
      expect(truncated).toMatchObject({ total: 2, returned: 1, truncated: true, omitted: 1 });
      const frame = h.engine.core.runtimes.get('android-fake-1')!.gate.currentStatic()!;
      const buttonRef = frame.refByNodeId.get('n-button')!;
      const byRef = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'ref', value: buttonRef } },
        signal,
      );
      expect(byRef.total).toBe(1);
      const within = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'id', value: 'btn_login' }, within: buttonRef },
        signal,
      );
      expect(within.total).toBe(0);
      const stale = await rejectCode(
        h.engine.observation.query(
          'p1',
          { target_id: 'android-fake-1', by: { type: 'ref', value: 'e99-1' } },
          signal,
        ),
        'STALE_REF',
      );
      expect(['not_found', 'ref_not_current', 'frame_invalidated_before_commit']).toContain(
        stale.safe.details?.reason,
      );
      const staleWithin = await rejectCode(
        h.engine.observation.query(
          'p1',
          { target_id: 'android-fake-1', by: { type: 'text', value: 'x' }, within: 'e99-1' },
          signal,
        ),
        'STALE_REF',
      );
      expect([
        'within_not_found',
        'within_stale_ref',
        'ref_not_current',
        'frame_invalidated_before_commit',
      ]).toContain(staleWithin.safe.details?.reason);
      const css = await rejectCode(
        h.engine.observation.query(
          'p1',
          { target_id: 'android-fake-1', by: { type: 'css', value: '#x' } },
          signal,
        ),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(css.safe.details?.reason).toBe('locator_unsupported');
      const xpath = await rejectCode(
        h.engine.observation.query(
          'p1',
          { target_id: 'android-fake-1', by: { type: 'xpath', value: '//*' } },
          signal,
        ),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(xpath.safe.details?.reason).toBe('locator_unsupported');
      const offFrame = await drive(
        h,
        h.engine.observation.query(
          'p1',
          {
            target_id: 'android-fake-1',
            by: { type: 'id', value: 'btn_login' },
            frame_path: ['main', 'iframe-9'],
            timeout_ms: 100,
          },
          signal,
        ),
      );
      expect(offFrame.total).toBe(0);
      for (const [req, code, pointer] of [
        [{ by: { type: 'point', x: 1, y: 1 } }, 'INVALID_ARGUMENT', '/by/type'],
        [{ by: { type: 'id', value: 'x' }, limit: 0 }, 'INVALID_ARGUMENT', '/limit'],
        [{ by: { type: 'id', value: 'x' }, limit: 201 }, 'INVALID_ARGUMENT', '/limit'],
        [{ by: { type: 'id', value: 'x' }, timeout_ms: 99 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ by: { type: 'id', value: 'x' }, timeout_ms: 600001 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ by: { type: 'id', value: 'x' }, within: '' }, 'INVALID_ARGUMENT', '/within'],
        [{ by: { type: 'id', value: 'x' }, within: 'x'.repeat(65) }, 'INVALID_ARGUMENT', '/within'],
        [{ by: { type: 'id', value: 'x' }, within: 5 }, 'INVALID_ARGUMENT', '/within'],
        [{ by: { type: 'id', value: 'x' }, frame_path: ['iframe-0'] }, 'INVALID_ARGUMENT', '/frame_path'],
        [{ by: { type: 'unknown', value: 'x' } }, 'INVALID_ARGUMENT', '/by/type'],
        [{ by: null }, 'INVALID_ARGUMENT', '/by'],
      ] as const) {
        const err = await rejectCode(
          h.engine.observation.query('p1', { target_id: 'android-fake-1', ...req } as never, signal),
          code,
        );
        expect(err.safe.details?.pointer).toBe(pointer);
      }
      const unattached = await rejectCode(
        h.engine.observation.query(
          'other',
          { target_id: 'android-fake-1', by: { type: 'id', value: 'btn_login' } },
          signal,
        ),
        'SESSION_NOT_FOUND',
      );
      expect(unattached.safe.code).toBe('SESSION_NOT_FOUND');
    } finally {
      await h.close();
    }
  });

  it('previews targets in thumb/full modes with frame-path filtering, image budgets and option validation', async () => {
    const h = await createTestHarness();
    try {
      const signal = new AbortController().signal;
      // full 模式已落盘安全帧只需 stat 元数据，不应每次整帧读盘。
      const artifactReadSpy = vi.spyOn(h.engine.core.artifacts, 'read');
      const full = await drive(
        h,
        h.engine.observation.preview(
          'viewer',
          {
            target_id: 'android-fake-1',
            mode: 'full',
            include_tree: true,
            max_elements: 1,
            frame_path: ['main'],
          },
          signal,
        ),
      );
      expect(full).toMatchObject({
        mode: 'full',
        observation_only: true,
        valid: true,
        stale: false,
        elements_total: 4,
      });
      expect((full.elements as unknown[]).length).toBe(1);
      expect(full.tree).toMatchObject({ total_nodes: 4, truncated: false });
      expect((full.image as { uri: string; media_type: string }).media_type).toBe('image/jpeg');
      expect((full.image as { bytes: number }).bytes).toBeGreaterThan(0);
      expect(
        artifactReadSpy.mock.calls.filter((args) => args[0] === (full.image as { uri: string }).uri),
      ).toHaveLength(0);
      artifactReadSpy.mockRestore();
      await h.engine.sessions.detach('viewer', { target_id: 'android-fake-1' }, signal);
      const thumb = await drive(
        h,
        h.engine.observation.preview('viewer', { target_id: 'android-fake-1', mode: 'thumb' }, signal),
      );
      expect(thumb).toMatchObject({ mode: 'thumb', valid: true, stale: false, elements_total: 4 });
      expect((thumb.image as { media_type: string; width: number; height: number }).media_type).toBe(
        'image/jpeg',
      );
      expect((thumb.image as { uri: string }).uri).toMatch(/^automation:\/\/previews\//);
      expect((thumb.image as { width: number }).width).toBeLessThanOrEqual(512);
      // Preview elements carry the frame-scoped ref and capture geometry so an
      // interactive panel can act through the same ref path and project bounds.
      expect(thumb.capture_width).toBe(64);
      expect(thumb.capture_height).toBe(96);
      const previewElements = thumb.elements as Array<Record<string, unknown>>;
      expect(previewElements.length).toBeGreaterThan(0);
      expect(typeof previewElements[0]!.ref).toBe('string');
      // Repeated thumb previews of the same unchanged frame reuse the cached
      // artifact instead of decoding/resizing/encoding it again. Keep an
      // attachment so the runtime stays active with a current static frame.
      await drive(h, h.engine.sessions.attach('viewer', { target_id: 'android-fake-1' }, signal));
      await waitStatic(h, 'android-fake-1', 'viewer');
      const thumbFirst = await drive(
        h,
        h.engine.observation.preview('viewer', { target_id: 'android-fake-1', mode: 'thumb' }, signal),
      );
      const putSpy = vi.spyOn(h.artifacts, 'putSafe');
      const thumbAgain = await drive(
        h,
        h.engine.observation.preview('viewer', { target_id: 'android-fake-1', mode: 'thumb' }, signal),
      );
      expect((thumbAgain.image as { uri: string }).uri).toBe((thumbFirst.image as { uri: string }).uri);
      expect(
        putSpy.mock.calls.filter((args) => (args[0] as { scope?: string } | undefined)?.scope === 'preview'),
      ).toHaveLength(0);
      putSpy.mockRestore();
      const second = await drive(
        h,
        h.engine.observation.preview(
          'viewer',
          { target_id: 'android-fake-1', mode: 'full', max_elements: 1 },
          signal,
        ),
      );
      expect(second.elements_total).toBe(4);
      for (const [req, code, pointer] of [
        [{ mode: 'large' }, 'INVALID_ARGUMENT', '/mode'],
        [{ timeout_ms: 99 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ timeout_ms: 60001 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ max_elements: 0 }, 'INVALID_ARGUMENT', '/max_elements'],
        [{ max_elements: 201 }, 'INVALID_ARGUMENT', '/max_elements'],
        [{ frame_path: ['iframe-0'] }, 'INVALID_ARGUMENT', '/frame_path'],
      ] as const) {
        const err = await rejectCode(
          h.engine.observation.preview('viewer', { target_id: 'android-fake-1', ...req } as never, signal),
          code,
        );
        expect(err.safe.details?.pointer).toBe(pointer);
      }
      const missing = await rejectCode(
        h.engine.observation.preview('viewer', { target_id: 'android-missing' }, signal),
        'TARGET_NOT_FOUND',
      );
      expect(missing.safe.code).toBe('TARGET_NOT_FOUND');
    } finally {
      await h.close();
    }
  });

  it('assertBatch validates ranges and enforces the batch size/options contract', async () => {
    const h = await createTestHarness();
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const exists = { that: 'element_exists' as const, by: { type: 'id' as const, value: 'btn_login' } };
      const ok = await h.engine.observation.assertBatch(
        'p1',
        { target_id: 'android-fake-1', assertions: [exists] },
        signal,
      );
      expect(ok).toMatchObject({ passed: true, total: 1, passed_count: 1, failed_count: 0 });
      for (const [req, code, pointer] of [
        [{ assertions: [] }, 'INVALID_ARGUMENT', '/assertions'],
        [{ assertions: Array.from({ length: 101 }, () => exists) }, 'INVALID_ARGUMENT', '/assertions'],
        [{ assertions: [exists], timeout_ms: 99 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ assertions: [exists], timeout_ms: 600001 }, 'INVALID_ARGUMENT', '/timeout_ms'],
        [{ assertions: [exists], frame_path: ['iframe-0'] }, 'INVALID_ARGUMENT', '/frame_path'],
      ] as const) {
        const err = await rejectCode(
          h.engine.observation.assertBatch('p1', { target_id: 'android-fake-1', ...req } as never, signal),
          code,
        );
        expect(err.safe.details?.pointer).toBe(pointer);
      }
      const cancelled = new AbortController();
      cancelled.abort(new Error('stop'));
      await expect(
        h.engine.observation.assertBatch(
          'p1',
          { target_id: 'android-fake-1', assertions: [exists] },
          cancelled.signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
    } finally {
      await h.close();
    }
  });

  it('returns observation-only dynamic samples for unverified pairing, supports auto fallback, timeouts and cancellation', async () => {
    const h = await createTestHarness({
      adapter: { pairProof: () => ({ kind: 'unverified', reason: 'token_changed' }) },
    });
    try {
      const signal = await attach(h);
      const dynamicPromise = h.engine.observation.state(
        'p1',
        {
          target_id: 'android-fake-1',
          mode: 'dynamic',
          include_tree: true,
          include_image: true,
          max_tree_nodes: 2,
          timeout_ms: 5000,
        },
        signal,
      );
      const dynamic = await drive(h, dynamicPromise);
      expect(dynamic).toMatchObject({
        mode: 'dynamic',
        observation: 'dynamic',
        observation_only: true,
        valid: false,
        refs_executable: false,
      });
      expect(dynamic).toHaveProperty('warnings');
      expect(dynamic).not.toHaveProperty('elements');
      expect(dynamic).not.toHaveProperty('image');
      // Auto also falls back to a dynamic observation while no stable static frame exists.
      const auto = await drive(
        h,
        h.engine.observation.state(
          'p1',
          { target_id: 'android-fake-1', mode: 'auto', timeout_ms: 5000 },
          signal,
        ),
      );
      expect(auto).toMatchObject({
        mode: 'auto',
        observation: 'dynamic',
        observation_only: true,
        valid: false,
      });
    } finally {
      await h.close();
    }
  });

  it('times out or cancels dynamic/auto waits when no observation sample becomes available', async () => {
    const h = await createTestHarness();
    try {
      h.adapter.captureDelayGate = new Promise<void>(() => {});
      const signal = await attach(h);
      const dynamicTimeout = await drive(
        h,
        h.engine.observation.state(
          'p1',
          { target_id: 'android-fake-1', mode: 'dynamic', timeout_ms: 100 },
          signal,
        ),
      ).catch((error: unknown) => error);
      expect(dynamicTimeout).toBeInstanceOf(AutomationError);
      expect((dynamicTimeout as AutomationError).safe.code).toBe('STABILITY_TIMEOUT');
      const autoTimeout = await drive(
        h,
        h.engine.observation.state(
          'p1',
          { target_id: 'android-fake-1', mode: 'auto', timeout_ms: 100 },
          signal,
        ),
      ).catch((error: unknown) => error);
      expect(autoTimeout).toBeInstanceOf(AutomationError);
      expect((autoTimeout as AutomationError).safe.code).toBe('STABILITY_TIMEOUT');
      const cancelled = new AbortController();
      cancelled.abort(new Error('stop'));
      await expect(
        h.engine.observation.state(
          'p1',
          { target_id: 'android-fake-1', mode: 'dynamic', timeout_ms: 5000 },
          cancelled.signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
      await expect(
        h.engine.observation.state(
          'p1',
          { target_id: 'android-fake-1', mode: 'auto', timeout_ms: 5000 },
          cancelled.signal,
        ),
      ).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
    } finally {
      await h.close();
    }
  });

  it('prefers actionable/labeled preview elements over leading layout containers under a small max_elements budget', async () => {
    const nodes: RawNode[] = Array.from({ length: 40 }, (_, index) => ({
      node_id: `container-${index}`,
      frame_path: ['main'],
      role: 'framelayout',
      bounds: { x: 0, y: index * 10, w: 100, h: 10 },
      enabled: true,
      visible: true,
      clickable: false,
      inputable: false,
      sensitive: false,
    }));
    nodes.push(
      {
        node_id: 'search-box',
        frame_path: ['main'],
        role: 'textbox',
        name: '搜索查询',
        text: '搜索笔记',
        bounds: { x: 10, y: 900, w: 200, h: 50 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: true,
        sensitive: false,
      },
      {
        node_id: 'visible-label',
        frame_path: ['main'],
        role: 'text',
        name: '说明',
        text: '可见标签',
        bounds: { x: 10, y: 960, w: 100, h: 30 },
        enabled: true,
        visible: true,
        clickable: false,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'unlabeled-clickable-row',
        frame_path: ['main'],
        role: 'linearlayout',
        bounds: { x: 0, y: 1000, w: 100, h: 40 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'unlabeled-sensitive-field',
        frame_path: ['main'],
        role: 'textbox',
        bounds: { x: 0, y: 1050, w: 100, h: 40 },
        enabled: true,
        visible: true,
        clickable: false,
        inputable: false,
        sensitive: true,
      },
    );
    const h = await createTestHarness({ adapter: { screen: { nodes } } });
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const view = await drive(
        h,
        h.engine.observation.preview(
          'viewer',
          { target_id: 'android-fake-1', mode: 'full', max_elements: 5, timeout_ms: 1000 },
          signal,
        ),
      );
      const elements = view.elements as Array<Record<string, unknown>>;
      expect(elements).toHaveLength(5);
      expect(elements[0]).toMatchObject({
        role: 'textbox',
        name: '搜索查询',
        inputable: true,
        clickable: true,
      });
      expect(elements[1]).toMatchObject({ role: 'text', text: '可见标签' });
      expect(elements[2]).toMatchObject({
        role: 'linearlayout',
        clickable: true,
        inputable: false,
      });
      expect(elements[3]).toMatchObject({ role: 'textbox', sensitive: true });
      expect(view.elements_total).toBe(44);
      expect(view.elements_truncated).toBe(true);
      // Remaining slot is filled with the next container in document order.
      expect((elements[4] as { role?: string }).role).toBe('framelayout');
    } finally {
      await h.close();
    }
  });

  it('does not let zero-area or invisible nodes consume the preview element budget', async () => {
    // 真实 Android 桌面会在真实控件之前返回大量 0 宽/0 高或不可见的布局
    // 占位节点；它们仍计入 elements_total 供只读核对，但不能抢走有限展示位。
    const nodes: RawNode[] = [
      {
        node_id: 'zero-area-folder',
        frame_path: ['main'],
        role: 'linearlayout',
        name: '越界文件夹',
        bounds: { x: 1116, y: 170, w: 0, h: 292 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'invisible-button',
        frame_path: ['main'],
        role: 'button',
        name: '隐藏按钮',
        bounds: { x: 8, y: 8, w: 40, h: 20 },
        enabled: true,
        visible: false,
        clickable: true,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'visible-button',
        frame_path: ['main'],
        role: 'button',
        name: '真实按钮',
        bounds: { x: 8, y: 36, w: 40, h: 20 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: false,
        sensitive: false,
      },
    ];
    const h = await createTestHarness({ adapter: { screen: { nodes } } });
    try {
      const signal = await attach(h, 'viewer');
      await waitStatic(h);
      const view = await drive(
        h,
        h.engine.observation.preview(
          'viewer',
          { target_id: 'android-fake-1', mode: 'full', max_elements: 1, timeout_ms: 1000 },
          signal,
        ),
      );
      const elements = view.elements as Array<Record<string, unknown>>;
      expect(view.elements_total).toBe(3);
      expect(view.elements_truncated).toBe(true);
      expect(elements).toHaveLength(1);
      expect(elements[0]).toMatchObject({ role: 'button', name: '真实按钮' });
    } finally {
      await h.close();
    }
  });

  it('returns the cached stale preview immediately when wait_for_static is false', async () => {
    const h = await createTestHarness();
    try {
      const signal = await attach(h, 'viewer');
      await waitStatic(h, 'android-fake-1', 'viewer');
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      runtime.gate.invalidateFor('visual_changed');
      const view = await h.engine.observation.preview(
        'viewer',
        {
          target_id: 'android-fake-1',
          mode: 'thumb',
          wait_for_static: false,
          timeout_ms: 5_000,
        },
        signal,
      );
      expect(view).toMatchObject({
        valid: false,
        stale: true,
        stale_reason: 'visual_changed',
      });
      const staleElements = view.elements as Array<Record<string, unknown>>;
      expect(staleElements.length).toBeGreaterThan(0);
      // 失效/准静止预览只读展示，绝不签发 frame-scoped ref。
      expect(staleElements.every((item) => item.ref === undefined)).toBe(true);
      expect(staleElements.every((item) => item.read_only === true)).toBe(true);
      await h.engine.sessions.detach('viewer', { target_id: 'android-fake-1' }, signal);
    } finally {
      await h.close();
    }
  });

  it('serves static observation and waitStable from stable live structure while pixels keep moving', async () => {
    const h = await createTestHarness();
    try {
      const originalCapture = h.adapter.capture.bind(h.adapter);
      let tick = 0;
      // 模拟视频播放：每次采集像素颜色都变，但控件树与几何完全不变。
      h.adapter.capture = async (req, ctx) => {
        tick += 1;
        h.adapter.emitChange({
          color: [(tick * 53) % 256, (tick * 97) % 256, (tick * 31) % 256],
        });
        return originalCapture(req, ctx);
      };
      const signal = await attach(h);
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      for (let i = 0; i < 300 && runtime.gate.currentExecutableFrame() === null; i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        h.clock.advance(100);
      }
      expect(runtime.gate.currentStatic()).toBeNull();
      expect(runtime.gate.currentExecutableFrame()).not.toBeNull();
      const state = await drive(
        h,
        h.engine.observation.state(
          'p1',
          {
            target_id: 'android-fake-1',
            mode: 'static',
            include_image: true,
            timeout_ms: 1000,
          },
          signal,
        ),
      );
      expect(state).toMatchObject({
        mode: 'static',
        observation: 'static',
        valid: true,
        refs_executable: true,
      });
      expect((state.elements as Array<Record<string, unknown>>).length).toBeGreaterThan(0);
      expect((state.image as { data_base64?: string }).data_base64).toBeTruthy();
      const preview = await drive(
        h,
        h.engine.observation.preview(
          'p1',
          { target_id: 'android-fake-1', mode: 'thumb', max_elements: 5, timeout_ms: 1000 },
          signal,
        ),
      );
      expect(preview).toMatchObject({ valid: true, stale: false, observation_only: true });
      const previewElements = preview.elements as Array<Record<string, unknown>>;
      expect(previewElements.length).toBeGreaterThan(0);
      expect(previewElements.some((element) => typeof element.ref === 'string')).toBe(true);
      const wait = await drive(
        h,
        h.engine.observation.waitStable(
          'p1',
          { target_id: 'android-fake-1', quiet_ms: 50, timeout_ms: 1000 },
          signal,
        ),
      );
      expect(wait).toMatchObject({ stable: true, structure_stable: true });
    } finally {
      await h.close();
    }
  });

  it('projects hierarchy and copyable locator metadata from the safe tree into state/preview/query elements', async () => {
    const nodes: RawNode[] = [
      {
        node_id: 'n-root',
        frame_path: ['main'],
        role: 'framelayout',
        resource_id: 'root_layout',
        xpath: '/hierarchy/node[1]',
        css_path: 'body > div:nth-of-type(1)',
        bounds: { x: 0, y: 0, w: 64, h: 96 },
        enabled: true,
        visible: true,
        clickable: false,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'n-panel',
        parent_id: 'n-root',
        frame_path: ['main'],
        role: 'linearlayout',
        xpath: '/hierarchy/node[1]/node[1]',
        css_path: 'body > div:nth-of-type(1) > section:nth-of-type(1)',
        bounds: { x: 4, y: 4, w: 56, h: 80 },
        enabled: true,
        visible: true,
        clickable: false,
        inputable: false,
        sensitive: false,
      },
      {
        node_id: 'n-btn',
        parent_id: 'n-panel',
        frame_path: ['main'],
        role: 'button',
        name: '确认',
        text: '确认',
        resource_id: 'btn_ok',
        accessibility_id: '确认按钮',
        dom_id: 'ok-id',
        test_id: 'ok-test',
        xpath: '/hierarchy/node[1]/node[1]/node[1]',
        css_path: 'body > div:nth-of-type(1) > section:nth-of-type(1) > button:nth-of-type(1)',
        bounds: { x: 8, y: 8, w: 40, h: 20 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: false,
        sensitive: false,
        locator: { type: 'id', value: 'btn_ok' },
      },
      {
        node_id: 'n-secret',
        parent_id: 'n-panel',
        frame_path: ['main'],
        role: 'textbox',
        name: '密码',
        text: 'hunter2-secret',
        resource_id: 'input_pass',
        accessibility_id: 'pass-access',
        dom_id: 'pass-dom',
        test_id: 'pass-test',
        xpath: '/hierarchy/node[1]/node[1]/node[2]',
        css_path: 'body > div:nth-of-type(1) > section:nth-of-type(1) > input:nth-of-type(2)',
        bounds: { x: 8, y: 32, w: 40, h: 16 },
        enabled: true,
        visible: true,
        clickable: true,
        inputable: true,
        sensitive: true,
        locator: { type: 'id', value: 'input_pass' },
      },
    ];
    const h = await createTestHarness({ adapter: { screen: { nodes } } });
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const btnMetadata = {
        resource_id: 'btn_ok',
        accessibility_id: '确认按钮',
        dom_id: 'ok-id',
        test_id: 'ok-test',
        xpath: '/hierarchy/node[1]/node[1]/node[1]',
        css_path: 'body > div:nth-of-type(1) > section:nth-of-type(1) > button:nth-of-type(1)',
      };
      const redactedMetadata = {
        resource_id: REDACTION_TEXT,
        accessibility_id: REDACTION_TEXT,
        dom_id: REDACTION_TEXT,
        test_id: REDACTION_TEXT,
        xpath: '/hierarchy/node[1]/node[1]/node[2]',
        css_path: 'body > div:nth-of-type(1) > section:nth-of-type(1) > input:nth-of-type(2)',
      };
      const checkHierarchy = (tree: { nodes: SafeTreeNode[] }): void => {
        expect(tree.nodes[0]).toMatchObject({ depth: 0 });
        expect(tree.nodes[0]!.parent_index).toBeUndefined();
        expect(tree.nodes[1]).toMatchObject({ parent_index: 0, depth: 1 });
        expect(tree.nodes[2]).toMatchObject({ parent_index: 1, depth: 2 });
        expect(tree.nodes[3]).toMatchObject({ parent_index: 1, depth: 2 });
      };

      // state: element summaries come from safeElementSummary and must carry safe metadata.
      const full = await h.engine.observation.state(
        'p1',
        { target_id: 'android-fake-1', include_tree: true, max_elements: 10 },
        signal,
      );
      const stateElements = full.elements as Array<Record<string, unknown>>;
      expect(stateElements).toHaveLength(4);
      expect(stateElements[2]).toMatchObject({ role: 'button', ...btnMetadata });
      expect(stateElements[3]).toMatchObject({
        role: 'textbox',
        text: REDACTION_TEXT,
        sensitive: true,
        ...redactedMetadata,
      });
      const stateTree = full.tree as { nodes: SafeTreeNode[] };
      checkHierarchy(stateTree);
      expect(stateTree.nodes[2]).toMatchObject(btnMetadata);
      expect(stateTree.nodes[3]).toMatchObject(redactedMetadata);
      const stateSurface = JSON.stringify({ elements: stateElements, tree: stateTree });
      for (const forbidden of ['hunter2-secret', 'input_pass', 'pass-access', 'pass-dom', 'pass-test']) {
        expect(stateSurface).not.toContain(forbidden);
      }

      // query: ElementRef (auto_query elements) shares the same safe metadata projection.
      const queried = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'id', value: 'btn_ok' } },
        signal,
      );
      expect((queried.elements as Array<Record<string, unknown>>)[0]).toMatchObject({
        role: 'button',
        ...btnMetadata,
      });
      const queriedSecret = await h.engine.observation.query(
        'p1',
        { target_id: 'android-fake-1', by: { type: 'id', value: 'input_pass' } },
        signal,
      );
      const secretRef = (queriedSecret.elements as Array<Record<string, unknown>>)[0]!;
      expect(secretRef).toMatchObject({ sensitive: true, ...redactedMetadata });
      // The existing executable locator is unchanged; the new copyable fields never recover raw ids.
      expect(secretRef).toMatchObject({ locator: { type: 'id', value: 'input_pass' } });

      // preview: the projection is built directly from SafeTreeNode and must keep the fields.
      const view = await drive(
        h,
        h.engine.observation.preview(
          'viewer',
          {
            target_id: 'android-fake-1',
            mode: 'full',
            include_tree: true,
            max_elements: 10,
            timeout_ms: 1000,
          },
          signal,
        ),
      );
      const previewElements = view.elements as Array<Record<string, unknown>>;
      expect(previewElements).toHaveLength(4);
      expect(previewElements.find((item) => item.role === 'button')).toMatchObject(btnMetadata);
      expect(previewElements.find((item) => item.role === 'textbox')).toMatchObject(redactedMetadata);
      const previewTree = view.tree as { nodes: SafeTreeNode[] };
      checkHierarchy(previewTree);
      expect(previewTree.nodes[2]).toMatchObject(btnMetadata);
      const previewSurface = JSON.stringify({ elements: previewElements, tree: previewTree });
      for (const forbidden of ['hunter2-secret', 'input_pass', 'pass-access', 'pass-dom', 'pass-test']) {
        expect(previewSurface).not.toContain(forbidden);
      }
    } finally {
      await h.close();
    }
  });

  it('serves compact AI projections and bounded deterministic element lookup', async () => {
    const h = await createTestHarness();
    try {
      const signal = await attach(h);
      await waitStatic(h);
      const found = await drive(
        h,
        h.engine.observation.findElements(
          'p1',
          { target_id: 'android-fake-1', query: '顶部的登录按钮', actionable_only: true },
          signal,
        ),
      );
      expect(found).toMatchObject({
        projection: 'compact',
        source: 'deterministic',
        returned: 1,
        timed_out: false,
        attempts: 1,
      });
      const hit = (found.elements as Array<Record<string, unknown>>)[0]!;
      expect(hit).toMatchObject({
        role: 'button',
        name: '登录按钮',
        clickable: true,
        selector: { type: 'id', value: 'btn_login' },
      });
      expect(hit).not.toHaveProperty('xpath');
      expect(JSON.stringify(found)).not.toContain('xpath');

      const missing = await drive(
        h,
        h.engine.observation.findElements(
          'p1',
          { target_id: 'android-fake-1', query: '不存在的按钮xyz', timeout_ms: 120 },
          signal,
        ),
      );
      expect(missing).toMatchObject({ total: 0, returned: 0, timed_out: true });
      expect(missing.elements).toEqual([]);

      const compactState = await drive(
        h,
        h.engine.observation.state(
          'p1',
          {
            target_id: 'android-fake-1',
            compact: true,
            max_elements: 2,
            include_tree: true,
            tree_filter: 'actionable',
          },
          signal,
        ),
      );
      expect(compactState.projection).toBe('compact');
      expect((compactState.elements as Array<Record<string, unknown>>)[0]).toMatchObject({
        role: 'button',
        name: '登录按钮',
        clickable: true,
      });
      expect((compactState.elements as Array<Record<string, unknown>>)[0]).not.toHaveProperty('xpath');
      const tree = compactState.tree as { filter: string; nodes: Array<Record<string, unknown>> };
      expect(tree.filter).toBe('actionable');
      expect(tree.nodes).toHaveLength(3);
      expect(tree.nodes[0]).toHaveProperty('ref');
    } finally {
      await h.close();
    }
  });
});
