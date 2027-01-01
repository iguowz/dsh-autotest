import { describe, expect, it, vi } from 'vitest';
import type { ExplorerConnContext, ExplorerEvent } from '../../src/optional/explorer/explorer-service.js';
import type { CapturePairProof, CaptureRequest, RawNode } from '../../src/contracts/raw.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';
import { defaultNodes } from '../support/fakes.js';

const adaptivePairProof = (req: CaptureRequest, rawFp: string, token: string): CapturePairProof =>
  req.need.pair
    ? {
        kind: 'verified',
        pre_token: token,
        post_token: token,
        pre_raw_fingerprint: rawFp,
        post_raw_fingerprint: rawFp,
        delivered_raw_fingerprint: rawFp,
        captured_at_mono_ms: (req.started_at_mono_ms ?? 0) + 5,
        span_ms: 10,
        verifier: 'uiautomator-redump',
      }
    : { kind: 'unverified', reason: 'unsupported' };

async function drive<T>(harness: Harness, promise: Promise<T>, maxSteps = 180): Promise<T> {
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
    // Yield both immediates and the poll phase so real evidence-file promises
    // can complete while the fake clock advances; no assertion depends on real time.
    // Coverage runs execute many files in parallel, so give the poll phase a
    // little more wall-clock room before advancing the fake timer deadline.
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

/** 等待纯异步动作完成但不推进假时钟，避免静止窗口在动作准备期间到期发布新 static。 */
async function driveRealtime<T>(promise: Promise<T>, maxSteps = 500): Promise<T> {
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
  }
  if (!done) throw new Error('driveRealtime timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

function conn(id = 'conn-1', principal = 'user-1'): ExplorerConnContext {
  return { signal: new AbortController().signal, principal: { id: principal }, connection_id: id };
}

describe('Explorer application service', () => {
  it('persists and hot-applies the humanize setting with optimistic revision checks', async () => {
    const h = await createTestHarness({
      config: { features: { target_explorer_ui: true } },
    });
    try {
      const explorer = h.engine.explorer!;
      const applied: boolean[] = [];
      (
        h.adapter as unknown as {
          updateHumanizeSettings?: (settings: { humanize: boolean }) => void;
        }
      ).updateHumanizeSettings = (settings) => {
        applied.push(settings.humanize);
      };
      expect(await explorer.getHumanizeSettings(conn())).toMatchObject({
        humanize: true,
        revision: 0,
      });
      expect(
        await explorer.saveHumanizeSettings({ humanize: false, expected_revision: 0 }, conn()),
      ).toMatchObject({ humanize: false, revision: 1 });
      expect(applied).toEqual([false]);
      expect(await explorer.getHumanizeSettings(conn())).toMatchObject({
        humanize: false,
        revision: 1,
      });
      // 旧 revision 保存冲突，不覆盖已保存设置。
      await expect(
        explorer.saveHumanizeSettings({ humanize: true, expected_revision: 0 }, conn()),
      ).rejects.toMatchObject({ safe: { code: 'IDEMPOTENCY_CONFLICT' } });
      await expect(
        explorer.saveHumanizeSettings({ humanize: 'yes' as never, expected_revision: 1 }, conn()),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
      expect(
        await explorer.saveHumanizeSettings({ humanize: true, expected_revision: 1 }, conn()),
      ).toMatchObject({ humanize: true, revision: 2 });
      expect(applied).toEqual([false, true]);
    } finally {
      await h.close();
    }
  });

  it('projects more than 100 preview elements and tree nodes for the detail page', async () => {
    const base = defaultNodes()[0]!;
    const nodes = Array.from({ length: 150 }, (_, index) => ({
      ...base,
      node_id: `n-many-${index}`,
      name: `按钮${index}`,
      text: `按钮${index}`,
      resource_id: `btn_${index}`,
      bounds: { x: (index % 10) * 4, y: Math.floor(index / 10) * 4, w: 3, h: 3 },
      locator: { type: 'id' as const, value: `btn_${index}` },
    }));
    const h = await createTestHarness({
      adapter: { screen: { nodes } },
      config: { features: { target_explorer_ui: true } },
    });
    try {
      const explorer = h.engine.explorer!;
      const view = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, conn()),
      );
      expect(view.elements?.length).toBe(150);
      expect(view.elements_total).toBe(150);
      const tree = view.tree as { nodes?: unknown[]; total_nodes?: number };
      expect(tree.nodes?.length).toBe(150);
      expect(tree.total_nodes).toBe(150);
    } finally {
      await h.close();
    }
  });

  it('dedupes preview elements sharing identical bounds and keeps the labeled control', async () => {
    const base = defaultNodes()[0]!;
    const container: RawNode = {
      node_id: 'n-container',
      frame_path: ['main'],
      role: 'viewgroup',
      bounds: { x: 8, y: 8, w: 40, h: 20 },
      enabled: true,
      visible: true,
      clickable: false,
      inputable: false,
      sensitive: false,
    };
    const h = await createTestHarness({
      adapter: { screen: { nodes: [container, base] } },
      config: { features: { target_explorer_ui: true } },
    });
    try {
      const explorer = h.engine.explorer!;
      const view = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, conn()),
      );
      expect(view.elements).toHaveLength(1);
      expect(view.elements_total).toBe(1);
      expect(view.elements?.[0]).toMatchObject({ name: '登录按钮', role: 'button' });
    } finally {
      await h.close();
    }
  });

  it('infers a preview label for an unlabeled clickable container from its child text', async () => {
    const container: RawNode = {
      node_id: 'n-share',
      frame_path: ['main'],
      role: 'viewgroup',
      bounds: { x: 8, y: 8, w: 40, h: 20 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: false,
      sensitive: false,
      resource_id: 'btn_share',
    };
    const child: RawNode = {
      node_id: 'n-share-text',
      parent_id: 'n-share',
      frame_path: ['main'],
      role: 'text',
      text: '分享',
      bounds: { x: 8, y: 8, w: 40, h: 20 },
      enabled: true,
      visible: true,
      clickable: false,
      inputable: false,
      sensitive: false,
    };
    const h = await createTestHarness({
      adapter: { screen: { nodes: [container, child] } },
      config: { features: { target_explorer_ui: true } },
    });
    try {
      const explorer = h.engine.explorer!;
      const view = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, conn()),
      );
      const share = view.elements?.find((item) => item.clickable === true);
      expect(share).toMatchObject({ name: '分享', clickable: true });
    } finally {
      await h.close();
    }
  });

  it('shares the same Engine services: previews with TTL, control lease/act, evidence and connection teardown', async () => {
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      expect(explorer).not.toBeNull();
      const health = await h.engine.observability.health('p', {}, new AbortController().signal);
      expect(
        (health.plugin as { optional: { explorer: { enabled: boolean; available: boolean } } }).optional
          .explorer.enabled,
      ).toBe(true);
      expect(
        (health.plugin as { optional: { explorer: Record<string, unknown> } }).optional.explorer,
      ).toMatchObject({
        enabled: true,
        available: false,
        reason: 'feature_unavailable',
        detail: 'explorer_host_ui_unverified',
      });
      // Listing targets is a cheap probe; thumbnails come from live preview
      // subscriptions, so the first list has no materialized preview yet.
      const listed = await drive(h, explorer.listTargets({}, conn()));
      expect(listed.total).toBe(1);
      expect(listed.items[0]!.target_id).toBe('android-fake-1');
      expect(listed.items[0]!.preview).toBeNull();
      // Listing alone never creates a session or starts capture.
      expect(h.engine.core.runtimes.size).toBe(0);
      // The first discovery result is cached briefly; a forced refresh runs
      // adapter probing again.
      const refreshed = await drive(h, explorer.listTargets({ refresh: true }, conn()));
      expect(refreshed.total).toBe(1);

      const events: ExplorerEvent[] = [];
      const off = explorer.onEvent((event) => events.push(event), conn());
      const view = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, conn()),
      );
      expect(view.valid).toBe(true);
      expect(view.stale).toBe(false);
      expect(view.subscription_id).toMatch(/^sub-/);
      expect(view.ttl_ms).toBe(5000);
      expect(view.image.variant).toBe('thumb');
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.holders.size).toBeGreaterThan(0);
      expect(runtime.state).toBe('active');
      const listedWithThumb = await drive(h, explorer.listTargets({}, conn()));
      expect(listedWithThumb.items[0]!.preview?.artifact).toBe(view.image.uri);
      expect(listedWithThumb.items[0]).toMatchObject({
        health: 'healthy',
        runtime_state: 'active',
        resolution: { width: 64, height: 96 },
      });
      // 同一 serial 的另一通道（uiautodev）只作为自动选路说明出现；
      // 卡片取活动运行时的 ADB 目标，并带出型号/电量/健康等真实字段。
      const originalDescriptor = h.engine.core.targets.get('android-fake-1')!;
      const previousErrors = runtime.consecutiveErrors;
      runtime.consecutiveErrors = 1;
      runtime.metricsRing.recordMetric({
        mono_ms: h.clock.mono_now_ms(),
        name: 'battery_pct',
        value: 87,
        unit: 'pct',
        source: 'os',
        perf: false,
      });
      const aliasedDescriptor = {
        ...originalDescriptor,
        scope: { ...originalDescriptor.scope, serial: 'FAKE-SERIAL-ALT' },
        metadata: { ...(originalDescriptor.metadata ?? {}), model: 'Pixel 8' },
      };
      h.engine.core.targets.set('android-fake-1', aliasedDescriptor);
      h.engine.core.targets.set('uiautodev-alt', {
        ...aliasedDescriptor,
        target_id: 'uiautodev-alt',
        transport: 'uiautodev',
        display_name: 'Alt uiautodev',
      });
      try {
        // 单次瞬态采集失败不得在刚加载后把已可用设备标成故障。
        const transient = await drive(h, explorer.listTargets({}, conn()));
        expect(transient.items[0]).toMatchObject({
          target_id: 'android-fake-1',
          battery_pct: 87,
          health: 'healthy',
          runtime_state: 'active',
        });
        // 达到 Engine 的持续错误阈值后才标记 degraded。
        runtime.consecutiveErrors = 3;
        const enriched = await drive(h, explorer.listTargets({}, conn()));
        expect(enriched.total).toBe(1);
        expect(enriched.items[0]).toMatchObject({
          target_id: 'android-fake-1',
          model: 'Pixel 8',
          battery_pct: 87,
          health: 'degraded',
          runtime_state: 'active',
          alternate_transports: ['uiautodev'],
        });
      } finally {
        runtime.consecutiveErrors = previousErrors;
        h.engine.core.targets.set('android-fake-1', originalDescriptor);
        h.engine.core.targets.delete('uiautodev-alt');
      }
      const renewed = await explorer.renewPreview(view.subscription_id, conn());
      expect(renewed.ttl_ms).toBe(5000);
      // Time passes; the preview TTL expires and releases its holder so the session idles.
      await h.clock.advanceAsync(5000, 100);
      await settle();
      expect(runtime.holders.size).toBe(0);
      expect(runtime.state).toBe('idle');
      await expect(explorer.renewPreview(view.subscription_id, conn())).rejects.toMatchObject({
        safe: { code: 'STALE_REF' },
      });
      // Another connection cannot touch a subscription it does not own (and an expired one is stale).
      await explorer.disconnectConnection('conn-1');

      const conn2 = conn('conn-2', 'user-2');
      const events2: ExplorerEvent[] = [];
      const off2 = explorer.onEvent((event) => events2.push(event), conn2);
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30000 }, conn2),
      );
      expect(lease.state).toBe('active');
      expect(runtime.attachments.has('explorer:user-2')).toBe(true);
      for (let i = 0; i < 300 && runtime.gate.currentStatic() === null; i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        h.clock.advance(100);
      }
      expect(runtime.gate.currentStatic()).not.toBeNull();
      const inspected = await explorer.inspectLeases('android-fake-1', conn2);
      expect(inspected.leases).toHaveLength(1);
      expect(inspected.fence_high_water).toBeGreaterThanOrEqual(1);
      const applied = await drive(
        h,
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
          },
          conn2,
        ),
      );
      expect(applied.status).toBe('applied');
      expect(applied.idempotent_replay).toBe(false);
      const badLease = explorer.act(
        {
          target_id: 'android-fake-1',
          lease_id: 'ls-not-mine',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
        },
        conn2,
      );
      await expect(badLease).rejects.toMatchObject({ safe: { code: 'LEASE_EXPIRED' } });
      // Cannot release control while a lease is active.
      await expect(explorer.releaseControl('android-fake-1', conn2)).rejects.toMatchObject({
        safe: { code: 'LEASE_CONFLICT' },
      });
      const released = await explorer.releaseLease(String(lease.lease_id), conn2);
      expect(released.released).toBe(true);
      const detached = await explorer.releaseControl('android-fake-1', conn2);
      expect(detached.detached).toBe(true);
      expect(runtime.attachments.size).toBe(0);

      // Case evidence shares the same EvidenceService path.
      const caseResult = await drive(
        h,
        h.engine.cases.run(
          'parent-user',
          {
            case: {
              dsl_version: 1,
              name: 'Explorer 证据用例',
              target: 'android-fake-1',
              steps: [{ action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } }],
            },
          },
          new AbortController().signal,
        ),
      );
      const cases = await explorer.listCases({ limit: 10 }, conn());
      expect(
        cases.items.some((item) => item.case_id === caseResult.case_id && item.status === 'passed'),
      ).toBe(true);
      const ev = await explorer.getEvidence({ case_id: caseResult.case_id }, conn());
      expect(ev.complete).toBe(true);
      expect(ev.artifact).toBeUndefined();
      const artifact = await explorer.getEvidence(
        { case_id: caseResult.case_id, artifact_path: 'report.json' },
        conn(),
      );
      expect((artifact.artifact as { path: string }).path).toBe('report.json');
      expect((artifact.artifact as { data_base64: string }).data_base64.length).toBeGreaterThan(10);
      expect(events.some((event) => event.type === 'preview.subscribed')).toBe(true);
      expect(events2.some((event) => event.type === 'lease.acquired')).toBe(true);
      expect(events2.some((event) => event.type === 'lease.released')).toBe(true);
      off();
      off2();
      await explorer.disconnectConnection('conn-2');
    } finally {
      await h.close();
    }
  });

  it('reports mcp_bridge as feature_unavailable and degrades health without opening any listener', async () => {
    const h = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    try {
      expect(h.engine.core.optionalHealth.mcp_bridge).toEqual({
        enabled: true,
        available: false,
        reason: 'feature_unavailable',
        detail: 'mcp_bridge_not_hosted',
      });
      expect(h.engine.core.pluginReasons.has('OPTIONAL_DEGRADED')).toBe(true);
      expect(
        h.logger.entries.some(
          (entry) => entry.event === 'optional.feature_unavailable' && entry.fields.feature === 'mcp_bridge',
        ),
      ).toBe(true);
      const health = await h.engine.observability.health('p', {}, new AbortController().signal);
      expect(
        (health.plugin as { optional: { mcp_bridge: Record<string, unknown> } }).optional.mcp_bridge,
      ).toMatchObject({
        enabled: true,
        available: false,
        reason: 'feature_unavailable',
      });
    } finally {
      await h.close();
    }
  });

  it('reuses unchanged previews, refreshes on a new frame, and allocates cmd ids on the host', async () => {
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      expect(h.engine.core.optionalHealth.explorer).toMatchObject({
        enabled: true,
        available: false,
      });
      h.engine.setExplorerAvailability(true);
      expect(h.engine.core.optionalHealth.explorer).toEqual({ enabled: true, available: true });
      const explorer = h.engine.explorer!;
      const c = conn();
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      const previewSpy = vi.spyOn(h.engine.observation, 'preview');
      const first = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(first.changed).toBe(false);
      expect(first.version).toBe(1);
      expect(first.view.image.uri).toBe(sub.image.uri);
      expect(previewSpy).not.toHaveBeenCalled();

      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive' }, c),
      );
      const actionSpy = vi.spyOn(h.engine.interaction, 'act');
      const applied = await drive(
        h,
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
            cmd_id: 'client-forged',
          } as never,
          c,
        ),
      );
      expect(applied.status).toBe('applied');
      const forwarded = actionSpy.mock.calls[0]![1];
      expect(forwarded.cmd_id).toMatch(/^req-/);
      expect(forwarded.cmd_id).not.toBe('client-forged');

      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      let latest = runtime.gate.currentStatic();
      for (let i = 0; i < 200 && (latest === null || latest.seq === sub.seq); i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        h.clock.advance(100);
        latest = runtime.gate.currentStatic();
      }
      expect(latest).not.toBeNull();
      expect(latest!.seq).not.toBe(sub.seq);
      const second = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(second.changed).toBe(true);
      expect(second.version).toBe(2);
      expect(second.view.seq).not.toBe(sub.seq);
      expect(second.view.valid).toBe(true);
      expect(previewSpy).toHaveBeenCalled();

      previewSpy.mockClear();
      runtime.gate.invalidateFor('visual_changed');
      const stale = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(stale.changed).toBe(true);
      expect(stale.view.valid).toBe(false);
      expect(stale.view.stale).toBe(true);
      expect(stale.view.stale_reason).toBe('visual_changed');
      // 静止帧失效后仍可从同一实时安全树展示只读元素，但绝不签发 ref；
      // 未请求 include_tree 时不附带结构树，避免把旧 static 数据当可执行快照。
      expect(stale.view.elements?.length).toBeGreaterThan(0);
      expect(stale.view.elements?.every((item) => item.read_only === true)).toBe(true);
      expect(stale.view.elements?.every((item) => item.ref === undefined)).toBe(true);
      expect(stale.view.tree).toBeUndefined();
      expect(stale.view.live).toBeDefined();
      // A validity transition is derived from gate state, not a new capture.
      expect(previewSpy).not.toHaveBeenCalled();
      await drive(h, explorer.releaseLease(String(lease.lease_id), c));
      await explorer.dispose();
    } finally {
      await h.close();
    }
  });

  it('never caches a superseded preview as valid when a new frame publishes during materialization', async () => {
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 180_000, idle_timeout_ms: 600_000 },
      },
    });
    try {
      h.engine.setExplorerAvailability(true);
      const explorer = h.engine.explorer!;
      const c = conn();
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      const oldSeq = sub.seq;
      // Expire the cached artifact TTL while keeping the subscription alive so
      // refreshPreview enters the materialization branch for the same frame.
      await h.clock.advanceAsync(60_100, 30);
      await settle(8);
      const originalPreview = h.engine.observation.preview.bind(h.engine.observation);
      let captured!: () => void;
      const capturedDone = new Promise<void>((resolve) => {
        captured = resolve;
      });
      let release!: () => void;
      const releaseGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let materialized: Awaited<ReturnType<typeof h.engine.observation.preview>> | null = null;
      const spy = vi.spyOn(h.engine.observation, 'preview').mockImplementation(async (...args) => {
        const result = await originalPreview(...args);
        materialized = result;
        captured();
        await releaseGate;
        return result;
      });
      try {
        const pending = explorer.refreshPreview(sub.subscription_id, c);
        for (let i = 0; i < 200 && materialized === null; i += 1) {
          await settle(8);
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        }
        await capturedDone;
        expect(materialized).not.toBeNull();
        expect(materialized!.valid).toBe(true);
        expect(materialized!.seq).toBe(oldSeq);
        // A newer static frame is published while the old preview is being
        // encoded/awaited by the materialization path.
        h.adapter.emitChange({ color: [91, 92, 93] });
        let latest = runtime.gate.currentStatic();
        for (let i = 0; i < 200 && (latest === null || latest.seq === oldSeq); i += 1) {
          await settle(8);
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
          h.clock.advance(100);
          latest = runtime.gate.currentStatic();
        }
        expect(latest).not.toBeNull();
        expect(latest!.seq).not.toBe(oldSeq);
        release();
        const raced = await drive(h, pending);
        expect(raced.changed).toBe(true);
        expect(raced.view.seq).toBe(oldSeq);
        expect(raced.view).toMatchObject({
          valid: false,
          stale: true,
          stale_reason: 'frame_superseded',
        });
      } finally {
        release();
        spy.mockRestore();
      }
      // The next refresh must fetch the newer frame, not reuse the stale view
      // under the newer frame_key.
      const fresh = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(fresh.changed).toBe(true);
      expect(fresh.view.valid).toBe(true);
      expect(fresh.view.seq).not.toBe(oldSeq);
      await explorer.dispose();
    } finally {
      await h.close();
    }
  });

  it('caches target discovery briefly and coalesces concurrent list refreshes', async () => {
    const h = await createTestHarness({ config: { features: { target_explorer_ui: true } } });
    try {
      const explorer = h.engine.explorer!;
      const probeSpy = vi.spyOn(h.adapter, 'probe');
      const c = conn();
      const [a, b] = await Promise.all([explorer.listTargets({}, c), explorer.listTargets({}, c)]);
      expect(a.total).toBe(1);
      expect(b.total).toBe(1);
      expect(probeSpy).toHaveBeenCalledTimes(1);
      h.clock.advance(500);
      await explorer.listTargets({}, c);
      expect(probeSpy).toHaveBeenCalledTimes(1);
      await explorer.listTargets({ refresh: true }, c);
      expect(probeSpy).toHaveBeenCalledTimes(2);
      // 客户端每 3s 轮询一次，TTL 2s 小于轮询间隔：每次轮询会重新探测设备，
      // 保证插拔在数秒内反映到列表；同一轮并发请求仍共享一次探测。
      h.clock.advance(5_000);
      await explorer.listTargets({}, c);
      expect(probeSpy).toHaveBeenCalledTimes(3);
      h.clock.advance(10_000);
      await explorer.listTargets({}, c);
      expect(probeSpy).toHaveBeenCalledTimes(4);
    } finally {
      await h.close();
    }
  });

  it('drops a disconnected target from the list once the adapter successfully enumerates devices', async () => {
    const h = await createTestHarness({ config: { features: { target_explorer_ui: true } } });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      const signal = new AbortController().signal;
      await h.engine.sessions.attach('p1', { target_id: 'android-fake-1' }, signal);
      const first = await explorer.listTargets({}, c);
      expect(first.items.map((item) => item.target_id)).toContain('android-fake-1');
      // 模拟设备物理断开：适配器成功枚举但不再返回该设备。旧实现会因仍有
      // 活动 runtime 而把描述符永久保留，列表里一直挂着“故障”设备。
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      h.adapter.listTargets = async () => [];
      h.clock.advance(2_500);
      const second = await explorer.listTargets({}, c);
      expect(second.items.map((item) => item.target_id)).not.toContain('android-fake-1');
      expect(second.total).toBe(0);
      // 设备确认消失后运行时必须关闭：停止继续采集、撤销附件，并让健康列表
      // 不再出现已拔出的幽灵目标。
      expect(runtime.state).toBe('closed');
      const health = await h.engine.observability.health('p', {}, new AbortController().signal);
      expect(health.targets_total).toBe(0);
      // 测试环境未挂载 Explorer Host（features.target_explorer_ui=true 但无 UI），
      // 插件可因可选入口不可用标 degraded，但绝不能因幽灵目标变成 unavailable。
      expect(health.status).not.toBe('unavailable');
    } finally {
      await h.close();
    }
  });

  it('revokes the connection principal leases and releases holders when a connection tears down', async () => {
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn('conn-disconnect', 'user-disconnect');
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 60_000 }, c),
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.attachments.has('explorer:user-disconnect')).toBe(true);
      expect(runtime.holders.size).toBeGreaterThan(0);
      await explorer.disconnectConnection('conn-disconnect');
      await settle(20);
      expect(h.engine.core.leaseManager.getLease(String(lease.lease_id))?.state).toBe('revoked');
      expect(runtime.holders.size).toBe(0);
      expect(runtime.attachments.size).toBe(0);
      await expect(explorer.renewPreview(sub.subscription_id, c)).rejects.toMatchObject({
        safe: { code: 'STALE_REF' },
      });
      await settle(20);
      expect(runtime.state).toBe('idle');
    } finally {
      await h.close();
    }
  });

  it('opens a pending preview subscription without blocking and materializes it on refresh', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      const opened = await explorer.openPreview(
        { target_id: 'android-fake-1', mode: 'thumb', wait_ms: 0 },
        c,
      );
      expect(opened.view).toBeNull();
      expect(opened.version).toBe(0);
      expect(opened.changed).toBe(false);
      expect(opened.ttl_ms).toBe(5000);
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.holders.size).toBeGreaterThan(0);
      // The holder is live, so the next refresh-driven capture yields the view.
      const materialized = await drive(h, explorer.refreshPreview(opened.subscription_id, c));
      expect(materialized.changed).toBe(true);
      expect(materialized.version).toBe(1);
      expect(materialized.view.valid).toBe(true);
      expect(materialized.view.image.variant).toBe('thumb');
      await explorer.unsubscribePreview(opened.subscription_id, c);
      expect(runtime.holders.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('re-resolves an element hint to a fresh ref after the static poll advances the frame seq', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      const view = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      const elements = view.elements as Array<Record<string, unknown>>;
      const target = elements.find((element) => element.role === 'button')!;
      const oldRef = String(target.ref);
      expect(oldRef).toMatch(/^e/);
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive' }, c),
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      const oldSeq = runtime.gate.currentStatic()!.seq;
      // A small unrelated screen update (like a status-bar clock tick) publishes
      // a new frame seq; every ref from the earlier preview is then stale even
      // though the button itself is unchanged.
      h.adapter.emitChange({ text: '状态栏时间更新' });
      let latest = runtime.gate.currentStatic();
      for (let i = 0; i < 200 && (latest === null || latest.seq <= oldSeq); i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        h.clock.advance(100);
        latest = runtime.gate.currentStatic();
      }
      expect(latest).not.toBeNull();
      expect(latest!.seq).toBeGreaterThan(oldSeq);
      const freshButton = latest!.nodes.find((node) => node.role === 'button')!;
      expect(latest!.refByNodeId.get(freshButton.node_id)).not.toBe(oldRef);

      const hint: Record<string, unknown> = {
        ...(typeof target.role === 'string' ? { role: target.role } : {}),
        ...(typeof target.name === 'string' ? { name: target.name } : {}),
        ...(typeof target.text === 'string' ? { text: target.text } : {}),
        ...(target.bounds !== undefined ? { bounds: { ...(target.bounds as object) } } : {}),
      };
      const actionSpy = vi.spyOn(h.engine.interaction, 'act');
      const result = await drive(
        h,
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            element: hint as never,
            wait: { stable: false },
          },
          c,
        ),
      );
      expect(result.status).toBe('applied');
      const forwarded = actionSpy.mock.calls[0]![1];
      expect(forwarded.by?.type).toBe('ref');
      expect(forwarded.by && 'value' in forwarded.by ? forwarded.by.value : '').toMatch(
        new RegExp(`^e${latest!.seq}-`),
      );
      // UI 过渡帧：屏幕刚变化后旧静止帧失效、下一帧尚在稳定；显式 wait_static_ms
      // 允许 Host 等待新静止帧后重新解析元素描述符，而不是把瞬时采集空白暴露给用户。
      h.adapter.emitChange({ text: '再次变化' });
      const afterTransition = await drive(
        h,
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            element: hint as never,
            wait: { stable: false },
            wait_static_ms: 5_000,
          },
          c,
        ),
      );
      expect(afterTransition.status).toBe('applied');
      await expect(
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            element: hint as never,
            wait: { stable: false },
            wait_static_ms: 10_001,
          },
          c,
        ),
      ).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/wait_static_ms' } },
      });
      // The old preview ref on its own is still rejected: no stale-ref bypass.
      await expect(
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            by: { type: 'ref', value: oldRef },
            wait: { stable: false },
          },
          c,
        ),
      ).rejects.toMatchObject({ safe: { code: 'STALE_REF' } });
      await drive(h, explorer.releaseLease(String(lease.lease_id), c));
      await explorer.dispose();
    } finally {
      await h.close();
    }
  });

  it('fails closed on stale/ambiguous element hints and validates preview helper inputs', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      await drive(h, explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c));
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive' }, c),
      );
      const base = {
        target_id: 'android-fake-1',
        lease_id: String(lease.lease_id),
        action: 'click' as const,
        wait: { stable: false },
      };
      // Wrong name/role/text or bounds matches zero current nodes.
      for (const element of [
        { role: 'button', name: '不存在的按钮' },
        { role: 'no-such-role' },
        { role: 'button', text: '不存在的文本' },
        { role: 'button', bounds: { x: 1, y: 1, w: 1, h: 1 } },
      ]) {
        await expect(explorer.act({ ...base, element: element as never }, c)).rejects.toMatchObject({
          safe: { code: 'STALE_REF', details: { reason: 'element_changed', candidates: 0 } },
        });
      }
      // Role-only textbox hint matches two nodes and must fail closed.
      await expect(explorer.act({ ...base, element: { role: 'textbox' } as never }, c)).rejects.toMatchObject(
        {
          safe: { code: 'STALE_REF', details: { reason: 'element_ambiguous', candidates: 2 } },
        },
      );
      // No current valid frame at all.
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      runtime.gate.invalidateFor('visual_changed');
      const actCallsBefore = h.adapter.actCalls.length;
      await expect(explorer.act({ ...base, element: { role: 'button' } as never }, c)).rejects.toMatchObject({
        safe: { code: 'STALE_REF', details: { reason: 'no_valid_frame' } },
      });
      // 读者/操作者不能借助旧元素坐标或描述符在准静止/失效帧上派发动作。
      expect(h.adapter.actCalls.length).toBe(actCallsBefore);
      // Preview image read is restricted to URIs owned by the connection.
      await expect(explorer.readPreviewImage('automation://previews/not-owned.jpg', c)).rejects.toMatchObject(
        { safe: { code: 'ARTIFACT_NOT_FOUND' } },
      );
      // Guard rails for malformed preview requests.
      await expect(explorer.refreshPreviews('bad' as never, c)).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT' },
      });
      await expect(explorer.refreshPreviews([''] as never, c)).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT' },
      });
      await expect(
        explorer.openPreview({ target_id: 'android-fake-1', mode: 'thumb', wait_ms: 10_001 }, c),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
      await expect(
        explorer.openPreview({ target_id: 'android-fake-1', mode: 'large' as never }, c),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
      await explorer.dispose();
    } finally {
      await h.close();
    }
  });

  it('uses unpaired image+structure fast samples for a preview subscription without fabricating static frames', async () => {
    const h = await createTestHarness({
      adapter: { pairProof: adaptivePairProof },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10_000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      expect(sub.valid).toBe(true);
      expect(sub.live?.tier).toBe('static');
      expect(sub.live?.refs_executable).toBe(true);

      const before = h.adapter.captureRequests.length;
      await drive(
        h,
        (async () => {
          for (;;) {
            if (h.adapter.captureRequests.length >= before + 2) return;
            await new Promise<void>((resolve) => setTimeout(resolve, 1));
          }
        })(),
      );
      const recent = h.adapter.captureRequests.slice(before, before + 2);
      expect(recent).toHaveLength(2);
      for (const req of recent) {
        expect(req.need.image).toBe(true);
        // 快速样本仍带结构：Redactor 必须据此遮蔽敏感区域，不能绕过脱敏。
        expect(req.need.structure).toBe(true);
        expect(req.need.pair).toBe(false);
      }
      // Intentional preview fast-samples must not look like failed pair proofs:
      // no pair_rejected metric, no degraded health reason, and no fake static.
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.gate.stats().pairRejected).toBe(0);
      expect(runtime.gate.stats().healthReasons).not.toContain('frame_pair_rejected');
      expect(
        runtime.metricsRing
          .snapshot(h.clock.mono_now_ms(), 60_000)
          .frames.filter((entry) => entry.kind === 'pair_rejected').length,
      ).toBe(0);
      // 未配对快速样本不改变当前可执行静止帧的绑定。
      const refreshed = await driveRealtime(explorer.refreshPreview(sub.subscription_id, c));
      expect(refreshed.view.valid).toBe(true);
      expect(refreshed.view.live?.tier).toBe('static');
      await explorer.unsubscribePreview(sub.subscription_id, c);
    } finally {
      await h.close();
    }
  });

  it('keeps refs for moved stable elements and revokes only content-changed elements', async () => {
    const h = await createTestHarness({
      adapter: { pairProof: adaptivePairProof },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 30_000, idle_timeout_ms: 60_000 },
        // 初始订阅等待 static 发布；后续动作/刷新使用不推进假时钟的等待，
        // 避免静止窗口提前到期发布新 static 替换实时逐元素快照。
        frame: { static_quiet_ms: 5_000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn('conn-live-tree', 'user-live-tree');
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, c),
      );
      expect(sub.valid).toBe(true);
      expect(sub.live?.tier).toBe('static');
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      // 整屏纯视觉变化、结构树不变：类似视频/游戏持续运动。
      h.adapter.emitChange({ color: [10, 230, 80] });
      await drive(
        h,
        (async () => {
          for (let index = 0; index < 100; index += 1) {
            if (runtime.gate.latestLive()?.tier === 'quasi_static') return;
            await new Promise<void>((resolve) => setTimeout(resolve, 2));
          }
          throw new Error('live preview did not reach quasi_static');
        })(),
      );
      const refreshed = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(refreshed.view.valid).toBe(false);
      expect(refreshed.view.live?.tier).toBe('quasi_static');
      // 帧 diff 仍整屏变化，但界面元素结构连续稳定：应按元素签发可执行 ref。
      expect(refreshed.view.live?.refs_executable).toBe(true);
      expect(refreshed.view.live?.diff?.full_screen).toBe(true);
      expect(runtime.gate.currentStatic()).toBeNull();
      const elements = refreshed.view.elements ?? [];
      expect(elements.length).toBeGreaterThan(0);
      const button = elements.find((item) => item.role === 'button' && item.name === '登录按钮');
      expect(button).toMatchObject({
        role: 'button',
        name: '登录按钮',
        clickable: true,
        visible: true,
        bounds: { x: 8, y: 8, w: 40, h: 20 },
      });
      expect(button?.read_only).toBeUndefined();
      const buttonRef = button?.ref;
      expect(buttonRef).toMatch(/^e\d+-/);
      expect(elements.every((item) => typeof item.ref === 'string' && item.read_only !== true)).toBe(true);
      const tree = refreshed.view.tree as { nodes: Array<Record<string, unknown>>; total_nodes: number };
      expect(tree.total_nodes).toBeGreaterThan(0);
      expect(tree.nodes.some((node) => node.role === 'button' && node.name === '登录按钮')).toBe(true);
      const surface = JSON.stringify({ elements, tree });
      expect(surface).not.toContain('hunter2-secret');
      expect(surface).not.toContain('input_pass');

      // 即使当前 static 为空，稳定元素 ref 仍可直接执行，并在下一次纯视觉运动
      // 后保持同一 ref 命名空间（画面变化不使稳定控件引用失效）。
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive' }, c),
      );
      const firstSeq = refreshed.view.live?.seq ?? 0;
      const firstAction = await driveRealtime(
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            by: { type: 'ref', value: String(buttonRef) },
            wait: { stable: false },
          },
          c,
        ),
      );
      expect(firstAction.status).toBe('applied');
      h.adapter.emitChange({ color: [220, 30, 30] });
      await drive(
        h,
        (async () => {
          for (let index = 0; index < 80; index += 1) {
            if ((runtime.gate.latestLive()?.seq ?? 0) > firstSeq) return;
            h.clock.advance(100);
            await settle(8);
            await new Promise<void>((resolve) => setTimeout(resolve, 2));
          }
          throw new Error('second visual-only motion sample was not observed');
        })(),
      );
      const refreshedAgain = await driveRealtime(explorer.refreshPreview(sub.subscription_id, c));
      expect(refreshedAgain.view.live?.refs_executable).toBe(true);
      const movedButton = (refreshedAgain.view.elements ?? []).find(
        (item) => item.role === 'button' && item.name === '登录按钮',
      );
      expect(movedButton?.ref).toBe(buttonRef);
      const secondAction = await driveRealtime(
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            by: { type: 'ref', value: String(buttonRef) },
            wait: { stable: false },
          },
          c,
        ),
      );
      expect(secondAction.status).toBe('applied');

      // 主内容不变、位置有些变化：沿用同一 ref，实时快照与新可执行框使用
      // 当前 bounds；按元素描述符动作能解析到同一 ref 并使用新坐标派发。
      const secondSeq = refreshedAgain.view.live?.seq ?? 0;
      const shiftedNodes = h.adapter.screen.nodes.map((node) => ({
        ...node,
        bounds: { ...node.bounds, x: node.bounds.x + 1, y: node.bounds.y + 2 },
      }));
      h.adapter.emitChange({ nodes: shiftedNodes, color: [40, 200, 200] });
      await drive(
        h,
        (async () => {
          for (let index = 0; index < 80; index += 1) {
            if ((runtime.gate.latestLive()?.seq ?? 0) > secondSeq) return;
            h.clock.advance(100);
            await settle(8);
            await new Promise<void>((resolve) => setTimeout(resolve, 2));
          }
          throw new Error('shifted visual motion sample was not observed');
        })(),
      );
      const shiftedView = await driveRealtime(explorer.refreshPreview(sub.subscription_id, c));
      expect(shiftedView.view.live?.refs_executable).toBe(true);
      const shiftedButton = (shiftedView.view.elements ?? []).find(
        (item) => item.role === 'button' && item.name === '登录按钮',
      );
      expect(shiftedButton?.ref).toBe(buttonRef);
      expect(shiftedButton?.read_only).not.toBe(true);
      expect(shiftedButton?.bounds).toMatchObject({ x: 9, y: 10, w: 40, h: 20 });
      const shiftAction = await driveRealtime(
        explorer.act(
          {
            target_id: 'android-fake-1',
            lease_id: String(lease.lease_id),
            action: 'click',
            element: {
              role: 'button',
              name: '登录按钮',
              bounds: { x: 9, y: 10, w: 40, h: 20 },
            },
            wait: { stable: false },
          },
          c,
        ),
      );
      expect(shiftAction.status).toBe('applied');
      const shiftedCall = h.adapter.actCalls.at(-1)!;
      expect(shiftedCall.target.binding?.ref).toBe(buttonRef);
      expect(shiftedCall.target.bounds_capture).toMatchObject({ x: 9, y: 10, w: 40, h: 20 });

      // 仅按钮主内容变化：按钮失去 ref 与只读；其余内容稳定元素继续保留 ref。
      const originalUser = (shiftedView.view.elements ?? []).find(
        (item) => item.role === 'textbox' && item.name === '用户名',
      );
      const userRef = originalUser?.ref;
      expect(userRef).toBeDefined();
      // 让按钮文案/id 在每次真实采集前都变化，保证它始终是“刚变化、尚未
      // 连续稳定”的元素；其他元素保持主内容不变，继续沿用 ref。
      const originalCapture = h.adapter.capture.bind(h.adapter);
      let volatileTick = 0;
      h.adapter.capture = async (req, ctx) => {
        volatileTick += 1;
        h.adapter.screen.nodes = h.adapter.screen.nodes.map((node) =>
          node.node_id === 'n-button'
            ? {
                ...node,
                name: `退出登录${volatileTick}`,
                text: `退出${volatileTick}`,
                resource_id: `btn_logout_${volatileTick}`,
                locator: { type: 'id' as const, value: `btn_logout_${volatileTick}` },
              }
            : node,
        );
        return originalCapture(req, ctx);
      };
      const thirdSeq = runtime.gate.latestLive()?.seq ?? 0;
      h.adapter.emitChange({ color: [80, 180, 40] });
      await drive(
        h,
        (async () => {
          for (let index = 0; index < 80; index += 1) {
            if ((runtime.gate.latestLive()?.seq ?? 0) > thirdSeq) return;
            h.clock.advance(100);
            await settle(8);
            await new Promise<void>((resolve) => setTimeout(resolve, 2));
          }
          throw new Error('content-changed visual motion sample was not observed');
        })(),
      );
      const partialView = await driveRealtime(explorer.refreshPreview(sub.subscription_id, c));
      expect(partialView.view.live?.refs_executable).toBe(true);
      expect(volatileTick).toBeGreaterThan(0);
      const unstableButton = (partialView.view.elements ?? []).find((item) => item.role === 'button');
      expect(String(unstableButton?.name)).toContain('退出登录');
      expect(unstableButton?.read_only).toBe(true);
      expect(unstableButton?.ref).toBeUndefined();
      const stableUser = (partialView.view.elements ?? []).find(
        (item) => item.role === 'textbox' && item.name === '用户名',
      );
      expect(stableUser?.ref).toBe(userRef);
      expect(stableUser?.read_only).not.toBe(true);
      const callsBeforeReject = h.adapter.actCalls.length;
      await expect(
        driveRealtime(
          explorer.act(
            {
              target_id: 'android-fake-1',
              lease_id: String(lease.lease_id),
              action: 'click',
              by: { type: 'ref', value: String(buttonRef) },
              wait: { stable: false },
            },
            c,
          ),
        ),
      ).rejects.toMatchObject({ safe: { code: 'STALE_REF' } });
      expect(h.adapter.actCalls.length).toBe(callsBeforeReject);
      h.adapter.capture = originalCapture;
      await drive(h, explorer.releaseLease(String(lease.lease_id), c));
      await explorer.unsubscribePreview(sub.subscription_id, c);
    } finally {
      await h.close();
    }
  });

  it('keeps hierarchy/locator metadata across preview refresh and compact cache, and bumps when metadata changes', async () => {
    const nodes = defaultNodes().map((node) => {
      if (node.node_id === 'n-button') {
        return {
          ...node,
          accessibility_id: '登录按钮',
          dom_id: 'login-dom',
          test_id: 'login-test',
          xpath: '/hierarchy/node[1]',
          css_path: 'body > div:nth-of-type(1)',
        };
      }
      if (node.node_id === 'n-user') {
        return {
          ...node,
          parent_id: 'n-button',
          xpath: '/hierarchy/node[1]/node[1]',
          css_path: 'body > div:nth-of-type(1) > input:nth-of-type(1)',
        };
      }
      if (node.node_id === 'n-pass') {
        return {
          ...node,
          parent_id: 'n-button',
          xpath: '/hierarchy/node[1]/node[2]',
          css_path: 'body > div:nth-of-type(1) > input:nth-of-type(2)',
        };
      }
      if (node.node_id === 'n-text') {
        return {
          ...node,
          parent_id: 'n-user',
          xpath: '/hierarchy/node[1]/node[1]/node[1]',
          css_path: 'body > div:nth-of-type(1) > input:nth-of-type(1) > span:nth-of-type(1)',
        };
      }
      return { ...node };
    });
    const h = await createTestHarness({
      adapter: { screen: { nodes } },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn('conn-meta', 'user-meta');
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, c),
      );
      expect(sub.valid).toBe(true);
      expect(sub.elements?.find((item) => item.role === 'button')).toMatchObject({
        resource_id: 'btn_login',
        accessibility_id: '登录按钮',
        dom_id: 'login-dom',
        test_id: 'login-test',
        xpath: '/hierarchy/node[1]',
        css_path: 'body > div:nth-of-type(1)',
      });
      // 敏感节点：标识符仍为 [REDACTED]，结构路径保留；元素投影不泄露原始值。
      expect(sub.elements?.find((item) => item.role === 'textbox' && item.sensitive === true)).toMatchObject({
        resource_id: '[REDACTED]',
        xpath: '/hierarchy/node[1]/node[2]',
        css_path: 'body > div:nth-of-type(1) > input:nth-of-type(2)',
      });
      const subSurface = JSON.stringify({ elements: sub.elements, tree: sub.tree });
      for (const forbidden of ['hunter2-secret', 'input_pass']) {
        expect(subSurface).not.toContain(forbidden);
      }
      const tree = sub.tree as { nodes: Array<Record<string, unknown>> };
      expect(tree.nodes[0]).toMatchObject({ depth: 0 });
      expect(tree.nodes[0]!.parent_index).toBeUndefined();
      expect(tree.nodes[1]).toMatchObject({ parent_index: 0, depth: 1 });
      expect(tree.nodes[2]).toMatchObject({ parent_index: 0, depth: 1 });
      expect(tree.nodes[3]).toMatchObject({ parent_index: 1, depth: 2 });

      // Same published frame: cached view is reused and still carries every metadata field.
      const cached = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(cached.changed).toBe(false);
      expect(cached.view.elements?.find((item) => item.role === 'button')).toMatchObject({
        resource_id: 'btn_login',
        xpath: '/hierarchy/node[1]',
        css_path: 'body > div:nth-of-type(1)',
      });
      // compact 轮询只在未变化时省略响应中的大数组，不能清掉缓存视图里的字段。
      const compact = await explorer.refreshPreviews([sub.subscription_id], c, { compact: true });
      expect(compact.items[0]!.changed).toBe(false);
      expect(compact.items[0]!.view.elements).toBeUndefined();
      expect(compact.items[0]!.view.tree).toBeUndefined();
      const afterCompact = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(afterCompact.changed).toBe(false);
      expect(afterCompact.view.elements?.find((item) => item.role === 'button')).toMatchObject({
        accessibility_id: '登录按钮',
        dom_id: 'login-dom',
        test_id: 'login-test',
        xpath: '/hierarchy/node[1]',
      });
      expect((afterCompact.view.tree as { nodes: Array<Record<string, unknown>> }).nodes[3]).toMatchObject({
        parent_index: 1,
        depth: 2,
      });

      // 仅元数据变化也必须产生新的 tree_hash → 新 frame key，刷新会 bump version 并带回新路径。
      const beforeVersion = afterCompact.version;
      const beforeSeq = afterCompact.view.seq;
      h.adapter.emitChange({
        nodes: nodes.map((node) =>
          node.node_id === 'n-user'
            ? {
                ...node,
                xpath: '/hierarchy/node[1]/node[9]',
                css_path: 'body > div:nth-of-type(9)',
              }
            : node,
        ),
      });
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      let latest = runtime.gate.currentStatic();
      for (let i = 0; i < 300 && (latest === null || latest.seq === beforeSeq); i += 1) {
        await settle(8);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        h.clock.advance(100);
        latest = runtime.gate.currentStatic();
      }
      expect(latest).not.toBeNull();
      expect(latest!.seq).not.toBe(beforeSeq);
      const updated = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(updated.changed).toBe(true);
      expect(updated.version).toBeGreaterThan(beforeVersion);
      expect(
        updated.view.elements?.find((item) => item.role === 'textbox' && item.sensitive !== true),
      ).toMatchObject({
        xpath: '/hierarchy/node[1]/node[9]',
        css_path: 'body > div:nth-of-type(9)',
      });
      // 变化后的视图进入缓存后，再次 compact 轮询也不会丢失元数据。
      const compactAfterChange = await explorer.refreshPreviews([sub.subscription_id], c, {
        compact: true,
      });
      expect(compactAfterChange.items[0]!.changed).toBe(false);
      expect(compactAfterChange.items[0]!.view.elements).toBeUndefined();
      const finalView = await drive(h, explorer.refreshPreview(sub.subscription_id, c));
      expect(
        finalView.view.elements?.find((item) => item.role === 'textbox' && item.sensitive !== true),
      ).toMatchObject({
        xpath: '/hierarchy/node[1]/node[9]',
        css_path: 'body > div:nth-of-type(9)',
      });
      await explorer.unsubscribePreview(sub.subscription_id, c);
      await explorer.dispose();
    } finally {
      await h.close();
    }
  });

  it('validates device-performance requests and reports unavailable data without fabricating samples', async () => {
    const h = await createTestHarness({
      config: { features: { target_explorer_ui: true }, metrics: { max_window_ms: 120_000 } },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn();
      // 连接身份缺失时由 principalIdOf 拒绝；参数校验在其后，不泄露目标信息。
      await expect(
        explorer.getDevicePerformance(
          { target_id: 'android-fake-1' },
          { signal: c.signal, principal: '', connection_id: 'conn-no-principal' },
        ),
      ).rejects.toMatchObject({ safe: { code: 'PERMISSION_DENIED' } });
      for (const [req, pointer] of [
        [{ target_id: '' }, '/target_id'],
        [{ target_id: 'x'.repeat(513) }, '/target_id'],
        [{ target_id: 123 as unknown as string }, '/target_id'],
        [{ target_id: 'android-fake-1', window_ms: 99 }, '/window_ms'],
        [{ target_id: 'android-fake-1', window_ms: 86_400_001 }, '/window_ms'],
        [{ target_id: 'android-fake-1', window_ms: 100.5 }, '/window_ms'],
        [{ target_id: 'android-fake-1', window_ms: '60000' as unknown as number }, '/window_ms'],
      ] as const) {
        await expect(explorer.getDevicePerformance(req, c)).rejects.toMatchObject({
          safe: { code: 'INVALID_ARGUMENT', details: { pointer } },
        });
      }
      await expect(explorer.getDevicePerformance({ target_id: 'android-missing' }, c)).rejects.toMatchObject({
        safe: { code: 'TARGET_NOT_FOUND' },
      });
      // 先做一次真实目标发现，使目标进入 core.targets；仅列目标不创建运行时。
      const listed = await drive(h, explorer.listTargets({}, c));
      expect(listed.total).toBe(1);
      // 读取指标不创建运行时、不注册 holder、不触发 adapter 采样。
      expect(h.engine.core.runtimes.size).toBe(0);
      const metricsCallsBefore = h.adapter.metricsCalls;
      const empty = await explorer.getDevicePerformance({ target_id: 'android-fake-1' }, c);
      expect(empty).toMatchObject({
        target_id: 'android-fake-1',
        window_ms: 60_000,
        effective_window_ms: 60_000,
        window_clamped: false,
        battery_pct: null,
        adapter_metrics: [],
        insufficient_data: true,
        frame: { capture_attempts: null, capture_ok: null, dropped: null },
        actions: { total: null, applied: null, failed: null, uncertain: null, latency_ms: null },
        queue: {
          write_depth: 0,
          in_flight: 0,
          pending_commands: 0,
          subscriber_count: 0,
          active_leases: 0,
        },
        session: { state: 'none' },
      });
      expect(empty.unavailable_metrics).toEqual(
        expect.arrayContaining(['frame', 'actions', 'adapter', 'battery_pct']),
      );
      expect(h.engine.core.runtimes.size).toBe(0);
      expect(h.adapter.metricsCalls).toBe(metricsCallsBefore);
      const explicit = await explorer.getDevicePerformance(
        { target_id: 'android-fake-1', window_ms: 1_234 },
        c,
      );
      expect(explicit).toMatchObject({
        window_ms: 1_234,
        effective_window_ms: 1_234,
        window_clamped: false,
        battery_pct: null,
      });
      const clamped = await explorer.getDevicePerformance(
        { target_id: 'android-fake-1', window_ms: 86_400_000 },
        c,
      );
      expect(clamped).toMatchObject({
        window_ms: 86_400_000,
        effective_window_ms: h.config.metrics.max_window_ms,
        window_clamped: true,
      });
      expect(h.adapter.metricsCalls).toBe(metricsCallsBefore);
      expect(h.engine.core.runtimes.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('serves 30m/1h/12h/24h performance windows from bounded real aggregates', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 60_000, idle_timeout_ms: 120_000 },
      },
    });
    try {
      const explorer = h.engine.explorer!;
      const c = conn('conn-long-window', 'user-long-window');
      const sub = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb' }, c),
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      const now = h.clock.mono_now_ms();
      const start = now - 86_400_000 + 10_000;
      let recorded = 0;
      for (let t = start; t <= now; t += 30_000) {
        runtime.metricsRing.recordMetric({
          mono_ms: t,
          name: 'app.cpu_pct',
          value: 10 + (recorded % 10),
          unit: 'pct',
          source: 'adapter',
          perf: false,
        });
        runtime.metricsRing.recordMetric({
          mono_ms: t,
          name: 'battery_pct',
          value: 80,
          unit: 'pct',
          source: 'os',
          perf: false,
        });
        runtime.metricsRing.recordFrame({ mono_ms: t, kind: 'capture_attempt' });
        runtime.metricsRing.recordFrame({ mono_ms: t, kind: 'capture_ok' });
        recorded += 1;
      }
      expect(recorded).toBeGreaterThan(2_800);
      const performance = await drive(
        h,
        explorer.getDevicePerformance({ target_id: 'android-fake-1', window_ms: 86_400_000 }, c),
      );
      expect(performance).toMatchObject({
        window_ms: 86_400_000,
        effective_window_ms: 86_400_000,
        window_clamped: false,
        insufficient_data: false,
      });
      const cpu = performance.series?.find((series) => series.name === 'app.cpu_pct');
      expect(cpu).toBeDefined();
      // 采集循环在订阅期间还会产生少量真实帧事件，因此允许 >= 手工回填数量。
      expect(cpu!.sample_count).toBeGreaterThanOrEqual(recorded);
      expect(cpu!.sample_count).toBeLessThan(recorded + 100);
      expect(cpu!.aggregated).toBe(true);
      expect(cpu!.points.length).toBeLessThanOrEqual(240);
      expect(cpu!.points.reduce((sum, point) => sum + (point.samples ?? 0), 0)).toBe(cpu!.sample_count);
      const frameRate = performance.series?.find((series) => series.name === 'frame.rate_hz');
      expect(frameRate?.sample_count).toBeGreaterThanOrEqual(recorded);
      expect(frameRate?.points.length).toBeLessThanOrEqual(240);
      const battery = performance.adapter_metrics?.find((item) => item.name === 'battery_pct');
      expect(battery?.samples).toBeGreaterThanOrEqual(recorded);
      expect(battery?.min).toBe(80);
      expect(battery?.max).toBeGreaterThanOrEqual(80);
      await explorer.unsubscribePreview(sub.subscription_id, c);
    } finally {
      await h.close();
    }
  });
});
