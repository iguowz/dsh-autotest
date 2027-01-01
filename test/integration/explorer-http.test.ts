import { describe, expect, it, vi } from 'vitest';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../../src/optional/explorer/http-host.js';
import type { DevicePerformanceView } from '../../src/contracts/types.js';
import { createTestHarness, settle, waitUntil } from '../support/engine-harness.js';

const BASE = '/api/automation/explorer';

interface Envelope<T = Record<string, unknown>> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

function createRegistry(): {
  routes: Map<string, ExplorerFetchRoute>;
  registry: ExplorerFetchRegistry;
} {
  const routes = new Map<string, ExplorerFetchRoute>();
  const registry: ExplorerFetchRegistry = {
    register(route) {
      expect(routes.has(route.path)).toBe(false);
      routes.set(route.path, route);
      return () => {
        routes.delete(route.path);
      };
    },
  };
  return { routes, registry };
}

async function sendPost<T = Record<string, unknown>>(
  routes: Map<string, ExplorerFetchRoute>,
  path: string,
  body: unknown,
  connection?: string,
): Promise<{ status: number; json: Envelope<T> }> {
  const route = routes.get(`${BASE}${path}`);
  if (!route) throw new Error(`route not registered: ${path}`);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (connection !== undefined) headers['x-automation-connection'] = connection;
  const response = await route.fetch(
    new Request(`http://127.0.0.1:3080${BASE}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, json: (await response.json()) as Envelope<T> };
}

async function driveHttp<T>(
  h: { clock: { advance(ms: number): void } },
  promise: Promise<T>,
  maxSteps = 300,
): Promise<T> {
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
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (!done) h.clock.advance(100);
  }
  if (!done) throw new Error('driveHttp timed out waiting for response');
  if (failure !== undefined) throw failure;
  return value as T;
}

describe('Explorer Host exact-Fetch routes', () => {
  it('serves targets, preview lifecycle, leases, host-allocated actions and evidence over one authenticated channel', async () => {
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10000 },
      },
    });
    try {
      const { routes, registry } = createRegistry();
      const post = <T = Record<string, unknown>>(
        routeMap: Map<string, ExplorerFetchRoute>,
        path: string,
        body: unknown,
        connection?: string,
      ) => driveHttp(h, sendPost<T>(routeMap, path, body, connection));
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 10_000,
        onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
      });
      const dispose = await host.start();
      // 追加 9 条真实任务/计划路由、1 条独立证据附件路由、1 条设备性能路由、
      // 1 条计划删除路由、3 条终端安全策略路由、2 条端点配置路由、
      // 2 条模拟人工设置路由与 1 条调试浏览器导航/页面切换路由。
      expect(routes.size).toBe(55);
      for (const added of [
        '/memory/list',
        '/memory/save',
        '/memory/delete',
        '/case-library/list',
        '/case-library/get',
        '/case-library/save',
        '/case-library/delete',
        '/terminal/exec',
        '/device/connect',
        '/device/performance',
        '/settings/model',
        '/settings/model/save',
        '/settings/endpoints',
        '/settings/endpoints/save',
        '/settings/humanize',
        '/settings/humanize/save',
        '/browser/debug/devices',
        '/browser/debug/open',
        '/browser/debug/status',
        '/browser/debug/screenshot',
        '/browser/debug/inspect',
        '/browser/debug/act',
        '/browser/debug/navigate',
        '/browser/debug/close',
        '/tasks/list',
        '/tasks/get',
        '/tasks/run',
        '/tasks/cancel',
        '/tasks/config',
        '/tasks/config/save',
        '/evidence/artifact',
        '/schedules/list',
        '/schedules/save',
        '/schedules/run',
      ]) {
        expect(routes.has(`/api/automation/explorer${added}`)).toBe(true);
      }
      expect(h.engine.core.optionalHealth.explorer).toEqual({ enabled: true, available: true });

      const connect = await post<{
        connection_id: string;
        config: Record<string, unknown>;
      }>(routes, '/connect', {});
      expect(connect.status).toBe(200);
      expect(connect.json.ok).toBe(true);
      const connectionId = connect.json.data!.connection_id;
      expect(connectionId.length).toBeGreaterThan(10);
      expect(connect.json.data!.config).toMatchObject({
        thumbnail_fps: h.config.ui.explorer.thumbnail_fps,
        allow_shared_writes: h.config.safety.allow_shared_writes,
        preview_ttl_ms: 5000,
        idle_timeout_ms: 10_000,
      });

      // Missing/unknown connections are refused before any Engine call.
      const noHeader = await post(routes, '/targets', {});
      expect(noHeader.status).toBe(403);
      expect(noHeader.json.error).toMatchObject({ code: 'PERMISSION_DENIED' });
      const unknown = await post(routes, '/targets', {}, 'not-a-connection');
      expect(unknown.status).toBe(403);

      const targets = await post<{ items: Array<Record<string, unknown>>; total: number }>(
        routes,
        '/targets',
        {},
        connectionId,
      );
      expect(targets.status).toBe(200);
      expect(targets.json.data!.total).toBe(1);
      expect(targets.json.data!.items[0]).toMatchObject({
        target_id: 'android-fake-1',
        preview: null,
      });

      const subscribed = await post<{
        subscription_id: string;
        ttl_ms: number;
        version: number;
        changed: boolean;
        expires_at_mono_ms: number;
        view: Record<string, any>;
      }>(
        routes,
        '/preview/subscribe',
        {
          target_id: 'android-fake-1',
          mode: 'thumb',
          include_tree: true,
        },
        connectionId,
      );
      expect(subscribed.status).toBe(200);
      const sub = subscribed.json.data!;
      expect(sub.changed).toBe(true);
      expect(sub.version).toBe(1);
      expect(sub.ttl_ms).toBe(5000);
      expect(sub.view.valid).toBe(true);
      expect(sub.view.stale).toBe(false);
      expect(sub.view.image.uri).toMatch(/^automation:\/\/previews\//);
      expect(sub.view.image.variant).toBe('thumb');
      expect(Array.isArray(sub.view.elements)).toBe(true);
      expect(sub.view.tree).toBeDefined();

      const listedWithThumb = await post<{ items: Array<Record<string, any>> }>(
        routes,
        '/targets',
        { refresh: true },
        connectionId,
      );
      expect(listedWithThumb.json.data!.items[0]!.preview.artifact).toBe(sub.view.image.uri);

      // Binary image route is owner-authenticated at the Host layer and only
      // serves URIs owned by the named live connection.
      const artifactRoute = routes.get(`${BASE}/artifact`)!;
      expect(artifactRoute.methods).toEqual(['GET']);
      const imageUrl = `http://127.0.0.1:3080${BASE}/artifact?uri=${encodeURIComponent(
        sub.view.image.uri as string,
      )}&connection=${connectionId}`;
      const imageResponse = await driveHttp(h, artifactRoute.fetch(new Request(imageUrl)));
      expect(imageResponse.status).toBe(200);
      expect(imageResponse.headers.get('content-type')).toBe('image/jpeg');
      expect((await imageResponse.arrayBuffer()).byteLength).toBeGreaterThan(100);
      const wrongConnection = await artifactRoute.fetch(
        new Request(
          `http://127.0.0.1:3080${BASE}/artifact?uri=${encodeURIComponent(
            sub.view.image.uri as string,
          )}&connection=other`,
        ),
      );
      expect(wrongConnection.status).toBe(404);
      expect(((await wrongConnection.json()) as Envelope).error).toMatchObject({
        code: 'ARTIFACT_NOT_FOUND',
      });

      // Unchanged poll: same cached view, no re-decode/re-encode in ObservationService.
      const previewSpy = vi.spyOn(h.engine.observation, 'preview');
      const polls = await post<{
        items: Array<{ changed: boolean; version: number; view: Record<string, any> }>;
        errors: unknown[];
      }>(routes, '/preview/refresh', { subscription_ids: [sub.subscription_id] }, connectionId);
      expect(polls.status).toBe(200);
      expect(polls.json.data!.errors).toEqual([]);
      expect(polls.json.data!.items[0]).toMatchObject({ changed: false, version: 1 });
      expect(polls.json.data!.items[0]!.view.image.uri).toBe(sub.view.image.uri);
      expect(previewSpy).not.toHaveBeenCalled();
      // Panel 使用 compact:true；未变化的订阅省略 elements/tree 大数组，避免
      // 高帧率轮询反复序列化整棵 UI 树和 100 个元素。
      const compactPoll = await post<{
        items: Array<{ changed: boolean; version: number; view: Record<string, any> }>;
        errors: unknown[];
      }>(
        routes,
        '/preview/refresh',
        { subscription_ids: [sub.subscription_id], compact: true },
        connectionId,
      );
      expect(compactPoll.status).toBe(200);
      expect(compactPoll.json.data!.items[0]).toMatchObject({ changed: false, version: 1 });
      expect(compactPoll.json.data!.items[0]!.view.image.uri).toBe(sub.view.image.uri);
      expect(compactPoll.json.data!.items[0]!.view.elements).toBeUndefined();
      expect(compactPoll.json.data!.items[0]!.view.tree).toBeUndefined();

      const acquired = await post<Record<string, any>>(
        routes,
        '/lease/acquire',
        { target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30_000 },
        connectionId,
      );
      expect(acquired.status).toBe(200);
      const leaseId = String(acquired.json.data!.lease_id);
      expect(acquired.json.data!.state).toBe('active');
      const inspected = await post<{ leases: Array<Record<string, any>>; epoch: string }>(
        routes,
        '/leases',
        { target_id: 'android-fake-1' },
        connectionId,
      );
      expect(inspected.status).toBe(200);
      expect(inspected.json.data!.leases).toHaveLength(1);
      expect(inspected.json.data!.leases[0]).toMatchObject({
        lease_id: leaseId,
        mode: 'exclusive',
        mine: true,
      });
      expect(inspected.json.data!.leases[0]!.remaining_ttl_ms).toBeGreaterThan(0);
      expect(inspected.json.data!.epoch).toBeTruthy();

      const actionSpy = vi.spyOn(h.engine.interaction, 'act');
      const act = await post<Record<string, unknown>>(
        routes,
        '/act',
        {
          target_id: 'android-fake-1',
          lease_id: leaseId,
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          wait: { stable: false },
          // A wire-supplied cmd id must never enter the ledger.
          cmd_id: 'client-forged-cmd',
        },
        connectionId,
      );
      expect(act.status).toBe(200);
      expect(act.json.data).toMatchObject({ status: 'applied' });
      const forwarded = actionSpy.mock.calls[0]![1];
      expect(forwarded.cmd_id).toMatch(/^req-/);
      expect(forwarded.cmd_id).not.toBe('client-forged-cmd');

      await post(routes, '/lease/renew', { lease_id: leaseId, ttl_ms: 30_000 }, connectionId);
      const released = await post<Record<string, unknown>>(
        routes,
        '/lease/release',
        { lease_id: leaseId },
        connectionId,
      );
      expect(released.json.data).toMatchObject({ released: true, state: 'released' });

      const unsubscribed = await post(
        routes,
        '/preview/unsubscribe',
        { subscription_id: sub.subscription_id },
        connectionId,
      );
      expect(unsubscribed.status).toBe(200);
      const control = await post<{ detached: boolean }>(
        routes,
        '/control/release',
        { target_id: 'android-fake-1' },
        connectionId,
      );
      expect(control.json.data).toEqual({ detached: true });

      // Evidence/cases endpoints stay on the same ExplorerService contract.
      const cases = await post<{ items: unknown[] }>(routes, '/cases', { limit: 10 }, connectionId);
      expect(cases.status).toBe(200);
      expect(Array.isArray(cases.json.data!.items)).toBe(true);

      const badJsonRoute = routes.get(`${BASE}/targets`)!;
      const malformed = await badJsonRoute.fetch(
        new Request(`http://127.0.0.1:3080${BASE}/targets`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-automation-connection': connectionId,
          },
          body: '{not-json',
        }),
      );
      expect(malformed.status).toBe(400);
      expect(((await malformed.json()) as Envelope).error).toMatchObject({
        code: 'INVALID_ARGUMENT',
      });

      // Beacon-style disconnect (no custom header) works with the id in JSON.
      const disconnected = await post<{ disconnected: boolean }>(routes, '/disconnect', {
        connection_id: connectionId,
      });
      expect(disconnected.json.data).toEqual({ disconnected: true });
      const afterDisconnect = await post(routes, '/targets', {}, connectionId);
      expect(afterDisconnect.status).toBe(403);

      await dispose();
      expect(routes.size).toBe(0);
      expect(host.connectionCount).toBe(0);
      expect(h.engine.core.optionalHealth.explorer).toMatchObject({
        enabled: true,
        available: false,
      });
    } finally {
      await h.close();
    }
  });

  it('serves device performance as a read-only MetricsRing view through the authenticated host route', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        metrics: { max_window_ms: 120_000 },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10_000 },
      },
    });
    try {
      const { routes, registry } = createRegistry();
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 10_000,
        onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
      });
      const dispose = await host.start();
      try {
        expect(routes.has(`${BASE}/device/performance`)).toBe(true);
        // 未认证 / 未知连接在业务处理之前被拒绝。
        const noHeader = await sendPost(routes, '/device/performance', { target_id: 'android-fake-1' });
        expect(noHeader.status).toBe(403);
        expect(noHeader.json.error).toMatchObject({ code: 'PERMISSION_DENIED' });
        const unknownConnection = await sendPost(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1' },
          'not-a-connection',
        );
        expect(unknownConnection.status).toBe(403);
        expect(unknownConnection.json.error).toMatchObject({ code: 'PERMISSION_DENIED' });
        const connect = await sendPost<{ connection_id: string }>(routes, '/connect', {});
        const connectionId = connect.json.data!.connection_id;
        // HTTP 层参数外形校验（target_id 1..512；window_ms 100..86400000 的整数）。
        for (const [body, pointer] of [
          [{}, '/target_id'],
          [{ target_id: '' }, '/target_id'],
          [{ target_id: 'x'.repeat(513) }, '/target_id'],
          [{ target_id: 123 }, '/target_id'],
          [{ target_id: 'android-fake-1', window_ms: 99 }, '/window_ms'],
          [{ target_id: 'android-fake-1', window_ms: 86_400_001 }, '/window_ms'],
          [{ target_id: 'android-fake-1', window_ms: 100.5 }, '/window_ms'],
        ] as const) {
          const bad = await sendPost(routes, '/device/performance', body, connectionId);
          expect(bad.status, JSON.stringify(body)).toBe(400);
          expect(bad.json.error).toMatchObject({ code: 'INVALID_ARGUMENT', details: { pointer } });
        }
        // 未知目标沿用 ObservabilityService 的安全错误。
        const missing = await sendPost(
          routes,
          '/device/performance',
          { target_id: 'android-missing' },
          connectionId,
        );
        expect(missing.status).toBe(404);
        expect(missing.json.error).toMatchObject({ code: 'TARGET_NOT_FOUND' });

        // 真实发现一次，让目标进入 core.targets（只列目标不会创建运行时）。
        const listed = await driveHttp(h, sendPost(routes, '/targets', {}, connectionId));
        expect(listed.status).toBe(200);
        expect(listed.json.data!.total).toBe(1);
        expect(h.engine.core.runtimes.size).toBe(0);
        // 已知目标但尚未建立运行时：无样本 → null/空数组 + unavailable/insufficient，不创建运行时。
        const empty = await sendPost<DevicePerformanceView>(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1' },
          connectionId,
        );
        expect(empty.status).toBe(200);
        expect(empty.json.ok).toBe(true);
        expect(empty.json.data).toMatchObject({
          target_id: 'android-fake-1',
          window_ms: 60_000,
          effective_window_ms: 60_000,
          window_clamped: false,
          battery_pct: null,
          adapter_metrics: [],
          insufficient_data: true,
          frame: { capture_attempts: null, capture_ok: null, dropped: null },
          actions: { total: null, applied: null, failed: null, uncertain: null, latency_ms: null },
          queue: { write_depth: 0, in_flight: 0, pending_commands: 0, subscriber_count: 0, active_leases: 0 },
          session: { state: 'none' },
        });
        expect(empty.json.data!.unavailable_metrics).toEqual(
          expect.arrayContaining(['frame', 'actions', 'adapter', 'battery_pct', 'app.cpu_pct']),
        );
        expect(h.engine.core.runtimes.size).toBe(0);
        // 默认窗口已有断言；显式小窗口不 clamp，超大窗口按配置上限 clamp。
        const explicit = await sendPost<DevicePerformanceView>(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1', window_ms: 1_000 },
          connectionId,
        );
        expect(explicit.json.data).toMatchObject({
          window_ms: 1_000,
          effective_window_ms: 1_000,
          window_clamped: false,
        });
        const clamped = await sendPost<DevicePerformanceView>(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1', window_ms: 86_400_000 },
          connectionId,
        );
        expect(clamped.json.data).toMatchObject({
          window_ms: 86_400_000,
          effective_window_ms: 120_000,
          window_clamped: true,
        });
        expect(h.engine.core.runtimes.size).toBe(0);

        // 建立真实运行时并把已知样本写入既有 MetricsRing（与 FakeAdapter.metrics 返回值区分），
        // 验证读数确实来自 ring 而非伪造；查询本身不调用 adapter.metrics、不新增任何样本。
        const signal = new AbortController().signal;
        await h.engine.sessions.attach('perf-principal', { target_id: 'android-fake-1' }, signal);
        const runtime = h.engine.core.runtimes.get('android-fake-1')!;
        const now = h.clock.mono_now_ms();
        runtime.metricsRing.recordMetric({
          mono_ms: now,
          name: 'battery_pct',
          value: 64,
          unit: 'pct',
          source: 'os',
          perf: false,
        });
        runtime.metricsRing.recordMetric({
          mono_ms: now,
          name: 'app.cpu_pct',
          value: 12.5,
          unit: 'pct',
          source: 'adapter',
          perf: false,
        });
        runtime.metricsRing.recordMetric({
          mono_ms: now,
          name: 'app.mem_bytes',
          value: 33_554_432,
          unit: 'bytes',
          source: 'adapter',
          perf: false,
        });
        runtime.metricsRing.recordFrame({ mono_ms: now, kind: 'capture_attempt' });
        runtime.metricsRing.recordFrame({ mono_ms: now, kind: 'capture_ok' });
        runtime.metricsRing.recordAction({
          mono_ms: now,
          action: 'click',
          status: 'applied',
          latency_ms: 7,
        });
        const metricsCallsBefore = h.adapter.metricsCalls;
        const countsBefore = runtime.metricsRing.counts();
        const holdersBefore = runtime.holders.size;
        const populated = await sendPost<DevicePerformanceView>(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1' },
          connectionId,
        );
        expect(populated.status).toBe(200);
        const perf = populated.json.data!;
        expect(h.adapter.metricsCalls).toBe(metricsCallsBefore);
        // 持续采集循环可能同时推进 frame 计数（与查询无关）；指标样本数必须保持不变，
        // 证明性能查询没有触发 adapter.metrics 采样或写入任何 metrics 记录。
        expect(runtime.metricsRing.counts().metrics).toBe(countsBefore.metrics);
        expect(runtime.holders.size).toBe(holdersBefore);
        expect(perf).toMatchObject({
          target_id: 'android-fake-1',
          window_ms: 60_000,
          effective_window_ms: 60_000,
          window_clamped: false,
          battery_pct: 64,
          insufficient_data: false,
        });
        const byName = new Map(perf.adapter_metrics.map((item) => [item.name, item]));
        expect(byName.get('battery_pct')).toEqual({
          name: 'battery_pct',
          unit: 'pct',
          source: 'os',
          samples: 1,
          last: 64,
          min: 64,
          max: 64,
          avg: 64,
        });
        expect(byName.get('app.cpu_pct')).toEqual({
          name: 'app.cpu_pct',
          unit: 'pct',
          source: 'adapter',
          samples: 1,
          last: 12.5,
          min: 12.5,
          max: 12.5,
          avg: 12.5,
        });
        expect(byName.get('app.mem_bytes')).toEqual({
          name: 'app.mem_bytes',
          unit: 'bytes',
          source: 'adapter',
          samples: 1,
          last: 33_554_432,
          min: 33_554_432,
          max: 33_554_432,
          avg: 33_554_432,
        });
        // 已存在指标不算 unavailable；未提供的 Web 页面指标仍如实列出。
        expect(perf.unavailable_metrics).not.toContain('battery_pct');
        expect(perf.unavailable_metrics).not.toContain('app.cpu_pct');
        expect(perf.unavailable_metrics).toContain('page.js_heap_used_bytes');
        // frame 计数来自 ring：至少包含刚写入的 capture_attempt/capture_ok，
        // 且没有丢弃帧（不写成固定常数，因为后台采集循环可能同时增加样本）。
        expect(typeof perf.frame!.capture_attempts).toBe('number');
        expect(typeof perf.frame!.capture_ok).toBe('number');
        expect(typeof perf.frame!.dropped).toBe('number');
        expect(perf.frame!.capture_attempts as number).toBeGreaterThanOrEqual(1);
        expect(perf.frame!.capture_ok as number).toBeGreaterThanOrEqual(1);
        expect(perf.frame!.dropped).toBe(0);
        expect(perf.actions).toMatchObject({
          total: 1,
          applied: 1,
          failed: 0,
          uncertain: 0,
          latency_ms: { p50: 7, p90: 7, p95: 7, p99: 7 },
        });
        expect(perf.queue).toMatchObject({
          write_depth: runtime.queueDepth,
          in_flight: runtime.inFlightWrites,
          pending_commands: runtime.pendingCommands,
          subscriber_count: runtime.holders.size,
          active_leases: 0,
        });
        expect(perf.session).toMatchObject({ state: runtime.state, epoch: runtime.epoch });
        // 同一响应携带真实时间序列：CPU/内存/电量来自刚写入的适配器样本，
        // 帧率由 capture_ok 事件分桶计算，不触发额外采样或伪造缺失点。
        const seriesNames = perf.series.map((entry) => entry.name);
        expect(seriesNames).toEqual(
          expect.arrayContaining(['app.cpu_pct', 'app.mem_bytes', 'battery_pct', 'frame.rate_hz']),
        );
        expect(perf.series.find((entry) => entry.name === 'battery_pct')!.points.at(-1)!.value).toBe(64);
        expect(perf.series.find((entry) => entry.name === 'app.mem_bytes')!.unit).toBe('bytes');
        expect(perf.unavailable_metrics).not.toContain('frame.rate_hz');
        // 帧率是按事件分桶派生的序列，因此整个视图标记为包含聚合序列。
        expect(perf.series_aggregated).toBe(true);
        for (const entry of perf.series) {
          for (const point of entry.points) {
            expect(Number.isFinite(point.t_ms)).toBe(true);
            expect(Number.isFinite(point.value)).toBe(true);
          }
        }
        // 只读查询后 ring 与 holder 均未变化，可重复得到同一真实快照。
        const again = await sendPost<DevicePerformanceView>(
          routes,
          '/device/performance',
          { target_id: 'android-fake-1' },
          connectionId,
        );
        expect(again.json.data!.battery_pct).toBe(64);
        expect(h.adapter.metricsCalls).toBe(metricsCallsBefore);
        expect(runtime.metricsRing.counts().metrics).toBe(countsBefore.metrics);
        expect(runtime.holders.size).toBe(holdersBefore);
        await sendPost(routes, '/disconnect', { connection_id: connectionId });
      } finally {
        await dispose();
      }
    } finally {
      await h.close();
    }
  });

  it('tears down idle connections, their preview holders and route registrations', async () => {
    const h = await createTestHarness({
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 60_000, idle_timeout_ms: 10_000 },
      },
    });
    try {
      const { routes, registry } = createRegistry();
      const post = <T = Record<string, unknown>>(
        routeMap: Map<string, ExplorerFetchRoute>,
        path: string,
        body: unknown,
        connection?: string,
      ) => driveHttp(h, sendPost<T>(routeMap, path, body, connection));
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 2_000,
        onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
      });
      const dispose = await host.start();
      const connect = await post<{ connection_id: string }>(routes, '/connect', {});
      const connectionId = connect.json.data!.connection_id;
      const subscribed = await post<{ subscription_id: string; view: Record<string, any> | null }>(
        routes,
        '/preview/subscribe',
        // 等待首帧会推进约 1.5s 假时钟，紧贴本用例 2s 的空闲窗口；在覆盖率并行负载下
        // driveHttp 多让出几个事件循环就可能先触发 idle sweep。这里用 wait_ms:0 立即安装
        // pending holder，让用例只验证空闲回收，不依赖首帧等待的调度耗时。
        { target_id: 'android-fake-1', mode: 'thumb', wait_ms: 0 },
        connectionId,
      );
      expect(subscribed.status).toBe(200);
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      expect(runtime.holders.size).toBeGreaterThan(0);
      expect(host.connectionCount).toBe(1);

      // No further requests: the Host's idle sweep releases the preview holder
      // without waiting for the longer preview TTL.
      h.clock.advance(2_100);
      await waitUntil(() => host.connectionCount === 0, h.clock, 100, 80);
      await waitUntil(() => runtime.holders.size === 0, h.clock, 100, 80);
      await settle(20);
      expect(runtime.state).toBe('idle');
      const stalePoll = await post(
        routes,
        '/preview/refresh',
        {
          subscription_ids: [subscribed.json.data!.subscription_id],
        },
        connectionId,
      );
      expect(stalePoll.status).toBe(403);

      await dispose();
      expect(routes.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('pushes safe JPEG frames as MJPEG while a preview subscription is live', async () => {
    const h = await createTestHarness({
      adapter: {
        // 模拟真实适配器：快速采样不附带配对证明，只有调度器要求 pair
        // 的采集才返回 verified，防止测试误把非配对样本当静止帧发布。
        pairProof: (req, rawFp, token) =>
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
            : { kind: 'unverified', reason: 'unsupported' },
      },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 20_000 },
      },
    });
    try {
      const { routes, registry } = createRegistry();
      const post = <T = Record<string, unknown>>(
        routeMap: Map<string, ExplorerFetchRoute>,
        path: string,
        body: unknown,
        connection?: string,
      ) => driveHttp(h, sendPost<T>(routeMap, path, body, connection));
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 20_000,
        onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
      });
      const dispose = await host.start();
      const connect = await post<{ connection_id: string }>(routes, '/connect', {});
      const connectionId = connect.json.data!.connection_id;
      const subscribed = await post<{ subscription_id: string; view: Record<string, any> }>(
        routes,
        '/preview/subscribe',
        { target_id: 'android-fake-1', mode: 'thumb' },
        connectionId,
      );
      expect(subscribed.status).toBe(200);
      expect(subscribed.json.data!.view.subscription_id).toBe(subscribed.json.data!.subscription_id);
      const streamRoute = routes.get(`${BASE}/preview/stream`)!;
      expect(streamRoute.methods).toEqual(['GET']);
      expect(streamRoute.requestBody).toBe('buffered');
      const streamUrl = (id: string, connection: string): string =>
        `http://127.0.0.1:3080${BASE}/preview/stream?subscription_id=${encodeURIComponent(
          id,
        )}&connection=${encodeURIComponent(connection)}`;

      // 连接/订阅归属校验必须在建立长连接前完成，错误仍是可解析的 JSON。
      const wrongConnection = await streamRoute.fetch(
        new Request(streamUrl(subscribed.json.data!.subscription_id, 'other')),
      );
      expect(wrongConnection.status).toBe(403);
      expect(((await wrongConnection.json()) as Envelope).error).toMatchObject({
        code: 'PERMISSION_DENIED',
      });
      const unknownSubscription = await streamRoute.fetch(
        new Request(streamUrl('sub-not-owned', connectionId)),
      );
      expect(unknownSubscription.status).toBe(410);

      const response = await streamRoute.fetch(
        new Request(streamUrl(subscribed.json.data!.subscription_id, connectionId)),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(/^multipart\/x-mixed-replace; boundary=dsh-/);
      expect(response.headers.get('content-encoding')).toBe('identity');
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const read = () => driveHttp(h, reader.read());
      let firstPart = true;
      const readFrameHead = async (): Promise<{ text: string; length: number }> => {
        if (firstPart) {
          const boundary = await read();
          expect(decoder.decode(boundary.value)).toMatch(/^--dsh-[A-Za-z0-9_-]+\r\n$/);
          firstPart = false;
        }
        const head = await read();
        expect(head.done).toBe(false);
        const text = decoder.decode(head.value);
        expect(text).toMatch(/^Content-Type: image\/jpeg\r\n/);
        const match = /Content-Length: (\d+)/.exec(text);
        expect(match).not.toBeNull();
        const data = await read();
        expect(data.done).toBe(false);
        expect(data.value!.length).toBe(Number(match![1]));
        expect(Array.from(data.value!.slice(0, 2))).toEqual([0xff, 0xd8]);
        const tail = await read();
        expect(decoder.decode(tail.value)).toMatch(/^\r\n--dsh-[A-Za-z0-9_-]+\r\n$/);
        return { text, length: data.value!.length };
      };

      const first = await readFrameHead();
      expect(first.text).toContain('X-Frame-Tier: static');
      // 即使界面不变，订阅存活期间也持续重推最新安全帧（500ms），这样
      // 浏览器能完成 multipart part 绘制并保持长连接刷新。
      const repeated = await readFrameHead();
      expect(repeated.text).toContain('X-Frame-Tier: static');
      expect(repeated.text).toContain('X-Frame-Seq: ');
      // 修改屏幕文字后立即推送非 static 新图；按钮等主内容稳定的元素并发
      // 签发/保留实时 ref，仅内容变化元素等待连续稳定，不伪造 static 帧。
      h.adapter.emitChange({ text: 'changed', color: [12, 34, 56] });
      let second = await readFrameHead();
      for (let i = 0; i < 8 && !/X-Frame-Tier: (quasi_static|changing)/.test(second.text); i += 1) {
        second = await readFrameHead();
      }
      expect(second.text).toMatch(/X-Frame-Tier: (quasi_static|changing)/);
      const refreshed = await post<{
        items: Array<{ changed: boolean; view: Record<string, any> }>;
      }>(
        routes,
        '/preview/refresh',
        { subscription_ids: [subscribed.json.data!.subscription_id], compact: true },
        connectionId,
      );
      expect(refreshed.status).toBe(200);
      const item = refreshed.json.data!.items[0]!;
      expect(item.view.live.tier).not.toBe('static');
      expect(item.view.valid).toBe(false);
      expect(item.view.live.refs_executable).toBe(true);
      const refreshedElements = item.view.elements as Array<Record<string, unknown>>;
      const stableButton = refreshedElements.find((element) => element.role === 'button');
      expect(stableButton?.ref).toEqual(expect.any(String));
      expect(stableButton?.read_only).not.toBe(true);

      await reader.cancel();
      await settle(10);
      await dispose();
      expect(routes.size).toBe(0);
    } finally {
      await h.close();
    }
  });
});
