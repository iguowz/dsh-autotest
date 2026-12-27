import { describe, expect, it, vi } from 'vitest';
import type { AutomationError } from '../../src/contracts/errors.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';
import { defaultNodes } from '../support/fakes.js';

async function attachWithLease(h: Harness): Promise<{
  targetId: string;
  leaseId: string;
  signal: AbortSignal;
}> {
  const targetId = 'android-fake-1';
  const signal = new AbortController().signal;
  await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
  const runtime = h.engine.core.runtimes.get(targetId)!;
  await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
  const lease = await h.engine.leases.lease(
    'p1',
    { action: 'acquire', target_id: targetId, ttl_ms: 600_000 },
    signal,
  );
  return { targetId, leaseId: String(lease.lease_id), signal };
}

async function rejection(promise: Promise<unknown>): Promise<AutomationError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, '预期动作被拒绝').toBeDefined();
  return caught as AutomationError;
}

describe('persistent element memory', () => {
  it('offers implicit memory hints only while the remembered element stays visible and actionable', async () => {
    const h = await createTestHarness();
    try {
      const targetId = 'android-fake-1';
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      await h.engine.memory.rememberForAttachment(
        'p1',
        {
          target_id: targetId,
          memory_key: 'login.button',
          by: { type: 'id', value: 'btn_login' },
        },
        signal,
      );
      const visibleFrame = runtime.gate.currentStatic()!;
      const before = await h.engine.memory.hintsForFrame(
        runtime.target,
        visibleFrame,
        ['main'],
        new Set(['n-button']),
      );
      expect(before.get('n-button')).toEqual(['login.button']);

      // 同一元素仍在树中但变为隐藏：旧定位器仍可能匹配到它，但提示不得再
      // 宣称可隐式复用；显式 remember 统计也不应被这次只读查询改动。
      h.adapter.screen.nodes = h.adapter.screen.nodes.map((node) =>
        node.node_id === 'n-button' ? { ...node, visible: false } : node,
      );
      h.adapter.emitChange({ color: [9, 8, 7] });
      await waitUntil(
        () => {
          const frame = runtime.gate.currentStatic();
          return (
            frame !== null &&
            frame.seq > visibleFrame.seq &&
            frame.nodes.find((node) => node.node_id === 'n-button')?.visible === false
          );
        },
        h.clock,
        100,
        80,
      );
      const hiddenFrame = runtime.gate.currentStatic()!;
      const after = await h.engine.memory.hintsForFrame(
        runtime.target,
        hiddenFrame,
        ['main'],
        new Set(['n-button']),
      );
      expect(after.size).toBe(0);
      const found = await h.engine.observation.findElements(
        'p1',
        { target_id: targetId, query: '登录按钮', include_hidden: true },
        signal,
      );
      const hit = (found.elements as Array<Record<string, unknown>>).find(
        (element) => element.name === '登录按钮',
      );
      expect(hit).toBeDefined();
      expect(hit).not.toHaveProperty('memory_keys');
    } finally {
      await h.close();
    }
  });

  it('records a successful element, reuses it without locator, and falls back after app change', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app', 'com.other.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      let counter = 0;
      const act = (extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `memory-${String(++counter)}`,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );

      const saved = await act({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'id', value: 'btn_login' },
      });
      expect(saved.status).toBe('applied');
      expect(saved.memory).toMatchObject({ key: 'login.submit', status: 'saved' });
      const contextHash = String((saved.memory as Record<string, unknown>).context_hash);
      const stored = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get('login.submit', contextHash),
      );
      expect(stored).not.toBeNull();
      expect(stored?.context).toMatchObject({
        terminal: 'target:android-fake-1',
        kind: 'android',
        app: 'com.example.app',
        page: null,
        frame_path: ['main'],
      });
      expect(stored?.role).toBe('button');
      expect(stored?.label).toBe('登录按钮');
      // 不保存坐标，候选仅含由安全树构造的稳定定位器。
      expect(stored?.candidates.some((item) => item.locator.type === 'id')).toBe(true);
      expect(JSON.stringify(stored?.candidates)).not.toContain('"x"');

      const listed = await h.engine.memory.listForAttachment('p1', { target_id: targetId }, signal);
      expect(listed).toMatchObject({ action: 'list', total: 1 });
      expect((listed.items as Array<Record<string, unknown>>)[0]).toMatchObject({
        memory_key: 'login.submit',
        role: 'button',
        label: '登录按钮',
      });
      expect(JSON.stringify(listed)).not.toContain('btn_login');

      // 第二次不提供 by：仅凭记忆键在同一上下文直接操作。
      const hit = await act({ action: 'click', memory_key: 'login.submit' });
      expect(hit).toMatchObject({
        status: 'applied',
        memory: { key: 'login.submit', status: 'hit' },
        resolution: { source: 'memory' },
      });
      expect(Number((hit.resolution as Record<string, unknown>).attempts)).toBe(1);
      expect(h.adapter.actCalls).toHaveLength(2);

      // 前台应用变化后记忆不跨上下文命中，立即交还调用方走回退流程。
      const runtime = h.engine.core.runtimes.get(targetId)!;
      h.adapter.screen.foreground = 'com.other.app';
      h.adapter.emitChange({ color: [3, 2, 1] });
      await waitUntil(
        () => runtime.gate.currentStatic()?.foregroundApp === 'com.other.app',
        h.clock,
        100,
        80,
      );
      const miss = await rejection(act({ action: 'click', memory_key: 'login.submit' }));
      expect(miss.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(miss.safe.details).toMatchObject({
        reason: 'element_memory_miss',
        memory_found: false,
        fallback_required: true,
      });
      expect(h.adapter.actCalls).toHaveLength(2);

      // 首次调用同时给 memory_key + by：by 回退成功，并在新上下文记住新元素。
      const fallback = await act({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'id', value: 'btn_login' },
      });
      expect(fallback.memory).toMatchObject({ key: 'login.submit', status: 'saved' });
      const hitAgain = await act({ action: 'click', memory_key: 'login.submit' });
      expect(hitAgain.memory).toMatchObject({ status: 'hit' });
      expect(h.adapter.actCalls).toHaveLength(4);

      const forgotten = await h.engine.memory.forgetForAttachment(
        'p1',
        { target_id: targetId, memory_key: 'login.submit' },
        signal,
      );
      expect(forgotten.removed).toBe(true);
      const afterForget = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get(
          'login.submit',
          String((hitAgain.memory as Record<string, unknown>).context_hash),
        ),
      );
      expect(afterForget).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('refreshes label and candidates on a hit while incrementing hits exactly once', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        safety: { allowed_packages: ['com.example.app'] },
      },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      let counter = 0;
      const act = (extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `memory-hit-${String(++counter)}`,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const saved = await act({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'id', value: 'btn_login' },
      });
      expect(saved.memory).toMatchObject({ status: 'saved' });
      const contextHash = String((saved.memory as Record<string, unknown>).context_hash);
      const initial = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get('login.submit', contextHash),
      );
      expect(initial).not.toBeNull();
      expect(initial!.label).toBe('登录按钮');
      expect(initial!.hits).toBe(0);
      expect(initial!.candidates.some((item) => item.locator.type === 'id')).toBe(true);

      // 同一 resource_id 仍可命中，但按钮文案/可访问名已变化，并发布了新帧。
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const oldSeq = runtime.gate.currentStatic()!.seq;
      h.adapter.emitChange({
        nodes: h.adapter.screen.nodes.map((node) =>
          node.node_id === 'n-button' ? { ...node, name: '提交按钮', text: '提交中' } : { ...node },
        ),
        color: [11, 22, 33],
      });
      h.clock.advance(1_000);
      await waitUntil(
        () => {
          const current = runtime.gate.currentStatic();
          return current !== null && current.seq > oldSeq;
        },
        h.clock,
        100,
        80,
      );

      const hit = await act({ action: 'click', memory_key: 'login.submit' });
      expect(hit).toMatchObject({
        status: 'applied',
        memory: { key: 'login.submit', status: 'hit' },
        resolution: { source: 'memory' },
      });
      const afterHit = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get('login.submit', contextHash),
      );
      expect(afterHit).not.toBeNull();
      expect(afterHit!.hits).toBe(1);
      expect(afterHit!.last_used_at).toBeGreaterThan(initial!.last_used_at);
      expect(afterHit!.created_at).toBe(initial!.created_at);
      // 主缺陷回归：命中后可见元数据必须来自当前帧，而不是首次保存的旧快照。
      expect(afterHit!.label).toBe('提交按钮');
      expect(afterHit!.role).toBe('button');
      expect(afterHit!.candidates).toEqual(
        expect.arrayContaining([
          { locator: { type: 'id', value: 'btn_login' }, role: 'button' },
          { locator: { type: 'role', value: 'button', name: '提交按钮' }, role: 'button' },
          { locator: { type: 'text', value: '提交中' }, role: 'button' },
        ]),
      );
      // 工作台读取的视图同步反映新 label/候选与计数。
      const workbench = await h.engine.explorer!.listMemory(
        { target_id: targetId },
        {
          signal: new AbortController().signal,
          principal: { id: 'memory-reader' },
          connection_id: 'conn-memory-reader',
        },
      );
      expect(workbench.items[0]).toMatchObject({
        memory_key: 'login.submit',
        label: '提交按钮',
        hits: 1,
      });

      // 第二次命中只再加一次 hits；元数据保持最新。
      const second = await act({ action: 'click', memory_key: 'login.submit' });
      expect(second.memory).toMatchObject({ status: 'hit' });
      const afterSecond = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get('login.submit', contextHash),
      );
      expect(afterSecond!.hits).toBe(2);
      expect(afterSecond!.label).toBe('提交按钮');
    } finally {
      await h.close();
    }
  });

  it('rejects memory_key + point fallback before creating a ledger row', async () => {
    const h = await createTestHarness();
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const error = await rejection(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: 'memory-point',
            action: 'click',
            memory_key: 'login.submit',
            by: { type: 'point', x: 10, y: 10 },
          },
          signal,
        ),
      );
      expect(error.safe.code).toBe('INVALID_ARGUMENT');
      expect(error.safe.details?.pointer).toBe('/memory_key');
      expect(
        await h.stateStore.getCommand?.({ target_id: targetId, principal_id: 'p1', cmd_id: 'memory-point' }),
      ).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('never persists masked sensitive fields and invalidates an older record for the same key', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      let counter = 0;
      const act = (extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `memory-sensitive-${String(++counter)}`,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );

      // A normal control is memorized first, establishing a reusable record.
      const saved = await act({
        action: 'click',
        memory_key: 'login.focus',
        by: { type: 'id', value: 'btn_login' },
      });
      expect(saved.status).toBe('applied');
      expect(saved.memory).toMatchObject({ key: 'login.focus', status: 'saved' });
      const contextHash = String((saved.memory as Record<string, unknown>).context_hash);

      // The password node is masked in the safe tree (including its identifiers
      // and label). An explicit locator still works, but the old record must be
      // replaced by an honest not_saved outcome rather than [REDACTED] candidates.
      const sensitive = await act({
        action: 'input',
        memory_key: 'login.focus',
        by: { type: 'id', value: 'input_pass' },
        params: { text: 'fake-memory-secret-value' },
      });
      expect(sensitive.status).toBe('applied');
      expect(sensitive.memory).toMatchObject({
        key: 'login.focus',
        status: 'not_saved',
        reason: 'sensitive_element',
        context_hash: contextHash,
      });
      expect(
        await h.stateStore.transaction((tx) => tx.elementMemory.get('login.focus', contextHash)),
      ).toBeNull();

      // A later memory-only call cannot silently fall back to the removed
      // button record or to a masked placeholder shared by protected inputs.
      const miss = await rejection(act({ action: 'click', memory_key: 'login.focus' }));
      expect(miss.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(miss.safe.details).toMatchObject({
        reason: 'element_memory_miss',
        memory_found: false,
        fallback_required: true,
      });
      expect(h.adapter.actCalls).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  it('bounds oversized labels and page metadata without breaking memory reuse', async () => {
    const nodes = [
      {
        ...defaultNodes()[0]!,
        node_id: 'n-long',
        role: 'button',
        name: '😀'.repeat(100),
        text: '确认',
        resource_id: 'btn_long_label',
        locator: { type: 'id' as const, value: 'btn_long_label' },
      },
    ];
    const h = await createTestHarness({
      adapter: {
        screen: {
          url: `https://example.com/${'very-long-path-'.repeat(120)}`,
          nodes,
          foreground: 'com.example.app',
        },
      },
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const saved = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'memory-large-metadata',
          action: 'click',
          memory_key: 'long.button',
          by: { type: 'id', value: 'btn_long_label' },
          wait: { stable: false },
        } as never,
        signal,
      );
      expect(saved).toMatchObject({
        status: 'applied',
        memory: { key: 'long.button', status: 'saved' },
      });
      const contextHash = String((saved.memory as Record<string, unknown>).context_hash);
      const stored = await h.stateStore.transaction((tx) => tx.elementMemory.get('long.button', contextHash));
      expect(stored).not.toBeNull();
      // DDL byte caps: context JSON <=1024 bytes, label <=256 UTF-8 bytes.
      expect(Buffer.byteLength(JSON.stringify(stored!.context), 'utf8')).toBeLessThanOrEqual(1024);
      expect(Buffer.byteLength(JSON.stringify(stored!.candidates), 'utf8')).toBeLessThanOrEqual(2048);
      expect(stored!.label).not.toBeNull();
      expect(Buffer.byteLength(stored!.label!, 'utf8')).toBeLessThanOrEqual(256);
      expect(stored!.context.page!.length).toBeLessThan(
        `https://example.com/${'very-long-path-'.repeat(120)}`.length,
      );
      // The full live context still hashes to the same stored key, so the
      // bounded metadata does not prevent reuse on the next action.
      const hit = await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: 'memory-large-hit',
          action: 'click',
          memory_key: 'long.button',
          wait: { stable: false },
        } as never,
        signal,
      );
      expect(hit).toMatchObject({ status: 'applied', memory: { status: 'hit' } });
      // Listing reports the real total and truncation rather than treating the
      // page limit as the total number of remembered keys.
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const context = h.engine.memory.contextFor(runtime.target, runtime.gate.currentStatic()!, ['main']);
      await h.stateStore.transaction((tx) => {
        for (const key of ['extra.one', 'extra.two']) {
          tx.elementMemory.save({
            memory_key: key,
            context_hash: context.hash,
            context: stored!.context,
            role: 'button',
            label: key,
            candidates: [{ locator: { type: 'text', value: key }, role: 'button' }],
            created_at: h.clock.wall_now_ms(),
            last_used_at: h.clock.wall_now_ms(),
            hits: 0,
          });
        }
      });
      const listed = await h.engine.memory.listForAttachment('p1', { target_id: targetId, limit: 2 }, signal);
      expect(listed).toMatchObject({ total: 3, returned: 2, truncated: true });
      expect(listed.items).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  it('requires ui_tree capability for forgetting shared memory', async () => {
    const h = await createTestHarness({ adapter: { capabilities: ['screenshot'] } });
    try {
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: 'android-fake-1' }, signal);
      const caught = await rejection(
        h.engine.memory.forgetForAttachment(
          'p1',
          { target_id: 'android-fake-1', memory_key: 'login.submit' },
          signal,
        ),
      );
      expect(caught.safe.code).toBe('CAPABILITY_UNSUPPORTED');
    } finally {
      await h.close();
    }
  });

  it('ignores legacy masked placeholders in stored candidates', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const frame = runtime.gate.currentStatic()!;
      const context = h.engine.memory.contextFor(runtime.target, frame, ['main']);
      await h.stateStore.transaction((tx) => {
        tx.elementMemory.save({
          memory_key: 'legacy.password',
          context_hash: context.hash,
          context: {
            terminal: context.terminal,
            kind: context.kind,
            app: context.app,
            page: context.page,
            frame_path: context.frame_path,
          },
          role: 'textbox',
          label: '[REDACTED]',
          candidates: [
            { locator: { type: 'id', value: '[REDACTED]' }, role: 'textbox' },
            { locator: { type: 'role', value: 'textbox', name: '[REDACTED]' }, role: 'textbox' },
          ],
          created_at: h.clock.wall_now_ms(),
          last_used_at: h.clock.wall_now_ms(),
          hits: 0,
        });
      });
      const caught = await rejection(
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: 'legacy-memory-miss',
            action: 'input',
            memory_key: 'legacy.password',
            params: { text: 'should-not-dispatch' },
            wait: { stable: false },
          } as never,
          signal,
        ),
      );
      expect(caught.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(caught.safe.details).toMatchObject({ reason: 'element_memory_miss' });
      expect(h.adapter.actCalls).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('retries with the fresh frame when memory lookup overlaps a capture update', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const act = (extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `memory-race-${String(h.adapter.actCalls.length)}`,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      await act({
        action: 'click',
        memory_key: 'race.submit',
        by: { type: 'id', value: 'btn_login' },
      });
      const before = runtime.gate.currentStatic()!;
      const originalGet = h.engine.memory.get.bind(h.engine.memory);
      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      let enteredLookup!: () => void;
      const lookupEntered = new Promise<void>((resolve) => {
        enteredLookup = resolve;
      });
      let delayed = false;
      const getSpy = vi.spyOn(h.engine.memory, 'get').mockImplementation(async (key, hash) => {
        const result = await originalGet(key, hash);
        if (!delayed) {
          delayed = true;
          enteredLookup();
          await lookupGate;
        }
        return result;
      });
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        releaseLookup();
      };
      let pending: Promise<Record<string, unknown>> | null = null;
      try {
        pending = act({ action: 'click', memory_key: 'race.submit' });
        await lookupEntered;
        // Publish a new static frame while the memory read is still suspended.
        h.adapter.emitChange({ color: [5, 6, 7] });
        for (let i = 0; i < 200; i += 1) {
          await settle(8);
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
          h.clock.advance(100);
          const current = runtime.gate.currentStatic();
          if (current !== null && current.seq !== before.seq) break;
        }
        const fresh = runtime.gate.currentStatic();
        expect(fresh).not.toBeNull();
        expect(fresh!.seq).not.toBe(before.seq);
        release();
        const result = await pending;
        pending = null;
        expect(result).toMatchObject({
          status: 'applied',
          memory: { status: 'hit' },
          resolution: { source: 'memory' },
        });
        expect(runtime.gate.currentStatic()?.seq).toBe(fresh!.seq);
        expect(h.adapter.actCalls).toHaveLength(2);
      } finally {
        release();
        getSpy.mockRestore();
        if (pending !== null) await pending.catch(() => undefined);
      }
    } finally {
      await h.close();
    }
  });

  it('does not let a memory hit bypass an explicit within scope', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const base = {
        target_id: targetId,
        lease_id: leaseId,
        wait: { stable: false },
      };
      await h.engine.interaction.act(
        'p1',
        {
          ...base,
          cmd_id: 'within-seed',
          action: 'click',
          memory_key: 'within.button',
          by: { type: 'id', value: 'btn_login' },
        } as never,
        signal,
      );
      const queried = await h.engine.observation.query(
        'p1',
        { target_id: targetId, by: { type: 'id', value: 'input_user' }, limit: 1, timeout_ms: 3000 },
        signal,
      );
      const within = String((queried.elements as Array<Record<string, unknown>>)[0]!.ref);
      const caught = await rejection(
        h.engine.interaction.act(
          'p1',
          {
            ...base,
            cmd_id: 'within-scoped',
            action: 'click',
            memory_key: 'within.button',
            by: { type: 'id', value: 'btn_login' },
            within,
          } as never,
          signal,
        ),
      );
      expect(caught.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(h.adapter.actCalls).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('requires strong identifiers for implicit reuse when the platform exposes no page identity', async () => {
    const weakNode = (id: string) => {
      const node = {
        ...defaultNodes()[0]!,
        node_id: id,
        role: 'button',
        name: '保存',
        text: '保存',
        locator: { type: 'text' as const, value: '保存' },
      };
      // No resource/accessibility/dom/test id: only role/name/text are available.
      delete node.resource_id;
      return node;
    };
    const h = await createTestHarness({
      adapter: {
        screen: { nodes: [weakNode('n-save-a')], foreground: 'com.example.app' },
      },
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const base = { target_id: targetId, lease_id: leaseId, wait: { stable: false } };
      const saved = await h.engine.interaction.act(
        'p1',
        {
          ...base,
          cmd_id: 'weak-seed',
          action: 'click',
          memory_key: 'page.save',
          by: { type: 'role', value: 'button', name: '保存' },
        } as never,
        signal,
      );
      expect(saved).toMatchObject({ status: 'applied', memory: { status: 'saved' } });
      const beforeSeq = runtime.gate.currentStatic()!.seq;
      // Simulate navigating to another native screen in the same app: the new
      // screen contains a visually identical save button but a different node.
      h.adapter.emitChange({ nodes: [weakNode('n-save-b')], color: [7, 8, 9] });
      await waitUntil(
        () => {
          const current = runtime.gate.currentStatic();
          return current !== null && current.seq !== beforeSeq;
        },
        h.clock,
        100,
        120,
      );
      const callsBefore = h.adapter.actCalls.length;
      const miss = await rejection(
        h.engine.interaction.act(
          'p1',
          { ...base, cmd_id: 'weak-miss', action: 'click', memory_key: 'page.save' } as never,
          signal,
        ),
      );
      expect(miss.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(miss.safe.details).toMatchObject({ reason: 'element_memory_miss', memory_found: true });
      expect(h.adapter.actCalls).toHaveLength(callsBefore);
    } finally {
      await h.close();
    }
  });

  it('tags consecutive memory misses, soft-quarantines at three, and recovers through explicit fallback', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    try {
      const { targetId, leaseId, signal } = await attachWithLease(h);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      let counter = 0;
      const act = (extra: Record<string, unknown>): Promise<Record<string, unknown>> =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `memory-outcome-${String(++counter)}`,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const saved = await act({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'id', value: 'btn_login' },
      });
      expect(saved.memory).toMatchObject({ status: 'saved', hits: 0, misses: 0, quarantined: false });
      const contextHash = String((saved.memory as Record<string, unknown>).context_hash);
      const initialNodes = [...h.adapter.screen.nodes];
      const button = initialNodes.find((node) => node.node_id === 'n-button')!;

      // 同一原生应用/上下文（无页面身份）中暂时没有可复用的强标识按钮。
      let seq = runtime.gate.currentStatic()!.seq;
      h.adapter.emitChange({
        nodes: initialNodes.filter((node) => node.node_id !== 'n-button').map((node) => ({ ...node })),
        color: [21, 22, 23],
      });
      await waitUntil(
        () => {
          const current = runtime.gate.currentStatic();
          return current !== null && current.seq > seq;
        },
        h.clock,
        100,
        100,
      );
      const firstMiss = await rejection(act({ action: 'click', memory_key: 'login.submit' }));
      expect(firstMiss.safe.details).toMatchObject({
        reason: 'element_memory_miss',
        memory_found: true,
        memory_misses: 1,
        memory_quarantined: false,
      });
      const secondMiss = await rejection(act({ action: 'click', memory_key: 'login.submit' }));
      expect(secondMiss.safe.details).toMatchObject({ memory_misses: 2, memory_quarantined: false });
      const thirdMiss = await rejection(act({ action: 'click', memory_key: 'login.submit' }));
      expect(thirdMiss.safe.details).toMatchObject({ memory_misses: 3, memory_quarantined: true });
      let stored = await h.stateStore.transaction((tx) => tx.elementMemory.get('login.submit', contextHash));
      expect(stored).toMatchObject({ hits: 0, misses: 3, last_failure_reason: 'element_memory_miss' });
      expect(stored?.last_failure_at).toEqual(expect.any(Number));
      expect(h.adapter.actCalls).toHaveLength(1);

      // 已隔离：纯记忆调用不解析、不派发、不继续增加 misses。
      const stale = await rejection(act({ action: 'click', memory_key: 'login.submit' }));
      expect(stale.safe.details).toMatchObject({
        reason: 'element_memory_stale',
        memory_found: true,
        memory_quarantined: true,
        memory_misses: 3,
        fallback_required: true,
      });
      stored = await h.stateStore.transaction((tx) => tx.elementMemory.get('login.submit', contextHash));
      expect(stored?.misses).toBe(3);
      expect(h.adapter.actCalls).toHaveLength(1);

      // 重新出现一个新标识按钮：同 key 显式 fallback 成功后刷新候选并清零失败。
      seq = runtime.gate.currentStatic()!.seq;
      const recoveredButton = {
        ...button,
        node_id: 'n-button-recovered',
        resource_id: 'btn_login_recovered',
        locator: { type: 'id' as const, value: 'btn_login_recovered' },
      };
      h.adapter.emitChange({
        nodes: [...initialNodes.filter((node) => node.node_id !== 'n-button'), recoveredButton],
        color: [31, 32, 33],
      });
      await waitUntil(
        () => {
          const current = runtime.gate.currentStatic();
          return current !== null && current.seq > seq;
        },
        h.clock,
        100,
        100,
      );
      const recovered = await act({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'id', value: 'btn_login_recovered' },
      });
      expect(recovered.memory).toMatchObject({
        status: 'refreshed',
        hits: 0,
        misses: 0,
        quarantined: false,
      });
      stored = await h.stateStore.transaction((tx) => tx.elementMemory.get('login.submit', contextHash));
      expect(stored).toMatchObject({ hits: 0, misses: 0, last_failure_at: null, last_failure_reason: null });
      expect(
        stored?.candidates.some(
          (item) => item.locator.type === 'id' && item.locator.value === 'btn_login_recovered',
        ),
      ).toBe(true);
      const hit = await act({ action: 'click', memory_key: 'login.submit' });
      expect(hit).toMatchObject({
        status: 'applied',
        memory: { status: 'hit', hits: 1, misses: 0, quarantined: false },
        resolution: { source: 'memory' },
      });
      stored = await h.stateStore.transaction((tx) => tx.elementMemory.get('login.submit', contextHash));
      expect(stored).toMatchObject({ hits: 1, misses: 0, last_failure_at: null, last_failure_reason: null });
      expect(h.adapter.actCalls).toHaveLength(3);

      const listed = await h.engine.memory.listForAttachment('p1', { target_id: targetId }, signal);
      expect((listed.items as Array<Record<string, unknown>>)[0]).toMatchObject({
        memory_key: 'login.submit',
        hits: 1,
        misses: 0,
        quarantined: false,
        last_failure_at: null,
      });
    } finally {
      await h.close();
    }
  });
});
