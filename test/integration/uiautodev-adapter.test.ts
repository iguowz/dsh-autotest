import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeDependencyOptions } from '../support/fakes.js';
import { validateConfig } from '../../src/config/validate-config.js';
import {
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  NodeProcessPort,
  NodeWorkspacePort,
  SystemClock,
} from '../../src/infrastructure/host/runtime-ports.js';
import type { HostPorts } from '../../src/ports/core.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import { UIAutodevAdapter } from '../../src/adapters/uiautodev/adapter.js';
import { encodePng } from '../../src/core/image-codec.js';

const TARGET_ID = 'uiautodev-a-SERIAL';
const APP = 'com.example.app';

function pngBase64(width: number, height: number): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < rgba.length; index += 4) {
    rgba[index] = 24;
    rgba[index + 1] = 32;
    rgba[index + 2] = 48;
    rgba[index + 3] = 255;
  }
  return Buffer.from(encodePng(rgba, width, height)).toString('base64');
}

const TREE = {
  id: 'n-1',
  tagName: 'hierarchy',
  rect: { x: 0, y: 0, width: 200, height: 400 },
  props: {},
  children: [
    {
      id: 'n-2',
      tagName: 'node',
      rect: { x: 0, y: 0, width: 200, height: 400 },
      props: {},
      children: [
        {
          id: 'n-3',
          tagName: 'android.widget.Button',
          rect: { x: 10, y: 20, width: 80, height: 40 },
          props: {
            text: '登录',
            'content-desc': '登录按钮',
            'resource-id': `${APP}:id/login`,
            clickable: 'true',
            enabled: 'true',
            'visible-to-user': 'true',
          },
          children: [],
        },
        {
          id: 'n-4',
          tagName: 'android.widget.EditText',
          rect: { x: 10, y: 70, width: 80, height: 30 },
          props: {
            text: '用户名',
            'content-desc': '用户名',
            'resource-id': `${APP}:id/username`,
            clickable: 'true',
            focusable: 'true',
            enabled: 'true',
            'visible-to-user': 'true',
          },
          children: [],
        },
        {
          id: 'n-5',
          tagName: 'android.widget.TextView',
          rect: { x: 10, y: 390, width: 60, height: -10 },
          props: {
            text: 'offscreen',
            'resource-id': `${APP}:id/offscreen`,
            enabled: 'true',
            'visible-to-user': 'true',
          },
          children: [],
        },
      ],
    },
  ],
};

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  authorization: string | undefined;
}

describe('UIAutodevAdapter over the uiautodev HTTP API', () => {
  it('discovers, pairs a screenshot with the a11y tree and dispatches safe actions', async () => {
    const requests: RecordedRequest[] = [];
    let rejectNextTap = false;
    let rejectNextPresence = false;
    let foregroundApp = APP;
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : null;
        requests.push({
          method: req.method ?? 'GET',
          path: url.pathname + url.search,
          body,
          authorization: req.headers.authorization,
        });
        const ok = (data: unknown): void => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, message: 'ok', data }));
        };
        const route = url.pathname;
        if (route === '/api/v1/config') return ok({ version: '1.16.0-test' });
        if (route === '/api/v1/devices') {
          if (url.searchParams.get('platform') === 'android') {
            return ok([
              {
                id: 'a-SERIAL',
                platform: 'android',
                props: { serial: 'SERIAL' },
                disabled: false,
              },
            ]);
          }
          return ok([]);
        }
        if (route === '/api/v1/devices/a-SERIAL') {
          return ok({
            id: 'a-SERIAL',
            platform: 'android',
            props: { serial: 'SERIAL', model: 'COL-AL10' },
            disabled: false,
          });
        }
        if (route === '/api/v1/devices/a-SERIAL/window/size') return ok({ width: 200, height: 400 });
        if (route === '/api/v1/devices/a-SERIAL/apps/current') {
          return ok({ app_id: foregroundApp, activity: '.Main' });
        }
        if (route === '/api/v1/devices/a-SERIAL/uitree') return ok(TREE);
        if (route === '/api/v1/devices/a-SERIAL/screenshot') return ok(pngBase64(200, 400));
        if (req.method === 'PUT' && route.endsWith('/presence')) {
          if (rejectNextPresence) {
            rejectNextPresence = false;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 403, message: 'readonly', data: { state: 'readonly' } }));
            return;
          }
          return ok({ device_id: 'a-SERIAL', state: 'mine', mine: true });
        }
        if (req.method === 'DELETE' && route.endsWith('/presence')) return ok(null);
        if (req.method === 'POST' && route.endsWith('/actions/tap') && rejectNextTap) {
          rejectNextTap = false;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 403, message: 'readonly', data: { state: 'readonly' } }));
          return;
        }
        if (req.method === 'POST' && (route.includes('/actions/') || /\/apps\/[^/]+\/start$/.test(route))) {
          return ok(null);
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 404, message: 'not found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-test-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      humanize: false,
      targets: {
        uiautodev: {
          enabled: true,
          endpoint: `http://127.0.0.1:${port}`,
          backend: 'a11y',
          default_timeout_ms: 5_000,
        },
      },
      features: { target_explorer_ui: false },
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: [APP], allow_system_keys: true },
      frame: { static_quiet_ms: 20, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
    });
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 100 }),
      secrets: new HostCredentialSecrets(null, { UIAUTODEV_TOKEN: 'test-token' }),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: dataDir }),
      process: new NodeProcessPort(),
    };
    const adapter = new UIAutodevAdapter({ config, host });
    const runtime = await createLocalRuntime(config, {
      workspace_root: root,
      data_dir: dataDir,
      host,
      adapters: [adapter],
      dependencyOptions: fakeDependencyOptions,
    });
    const signal = new AbortController().signal;
    try {
      const probe = await adapter.probe({
        signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 5_000 },
        trace: { principal_id: 'test', request_id: 'r' },
      } as never);
      expect(probe.available).toBe(true);

      await runtime.engine.sessions.attach('p1', { target_id: TARGET_ID }, signal);
      // 发现阶段从设备详情补型号，并和 apps/current 返回的前台包合并而非覆盖。
      expect(runtime.engine.core.targets.get(TARGET_ID)?.metadata).toMatchObject({
        model: 'COL-AL10',
        package: APP,
      });
      const state = await runtime.engine.observation.state(
        'p1',
        { target_id: TARGET_ID, mode: 'static', timeout_ms: 8_000, max_elements: 10 },
        signal,
      );
      expect(state.valid).toBe(true);
      const elements = state.elements as Array<Record<string, unknown>>;
      expect(elements.some((element) => element.role === 'button' && element.name === '登录按钮')).toBe(true);
      expect(elements.some((element) => element.role === 'textbox' && element.name === '用户名')).toBe(true);

      const queried = await runtime.engine.observation.query(
        'p1',
        { target_id: TARGET_ID, by: { type: 'id', value: `${APP}:id/login` }, limit: 1, timeout_ms: 2_000 },
        signal,
      );
      const hit = (queried.elements as Array<Record<string, unknown>>)[0]!;
      expect(hit.role).toBe('button');
      const loginRef = String(hit.ref);
      const usernameQuery = await runtime.engine.observation.query(
        'p1',
        {
          target_id: TARGET_ID,
          by: { type: 'id', value: `${APP}:id/username` },
          limit: 1,
          timeout_ms: 2_000,
        },
        signal,
      );
      const usernameRef = String((usernameQuery.elements as Array<Record<string, unknown>>)[0]!.ref);

      const lease = await runtime.engine.core.lease(
        'p1',
        { action: 'acquire', target_id: TARGET_ID, mode: 'exclusive', ttl_ms: 30_000 },
        signal,
      );
      const leaseId = String(lease.lease_id);
      const act = (action: string, cmd_id: string, extra: Record<string, unknown>) =>
        runtime.engine.interaction.act(
          'p1',
          {
            target_id: TARGET_ID,
            lease_id: leaseId,
            cmd_id,
            action,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );

      await expect(act('click', 'c1', { by: { type: 'ref', value: loginRef } })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(
        act('input', 'c2', { by: { type: 'ref', value: usernameRef }, params: { text: 'hello' } }),
      ).resolves.toMatchObject({ status: 'applied' });
      await expect(
        act('set_text', 'c3', { by: { type: 'ref', value: usernameRef }, params: { text: '世界' } }),
      ).resolves.toMatchObject({ status: 'applied' });
      await expect(act('key', 'c4', { params: { key: 'enter' } })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(
        act('launch', 'c5', { params: { package: APP, activity: '.Main' } }),
      ).resolves.toMatchObject({ status: 'applied' });

      const posts = requests.filter((entry) => entry.method === 'POST');
      expect(requests.some((entry) => entry.method === 'PUT' && entry.path.endsWith('/presence'))).toBe(true);
      expect(
        posts.some(
          (entry) => entry.path.endsWith('/actions/tap') && entry.body?.x === 50 && entry.body?.y === 40,
        ),
      ).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/input_text') && entry.body?.text === 'hello'),
      ).toBe(true);
      expect(posts.some((entry) => entry.path.endsWith('/actions/clear_text'))).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/input_text') && entry.body?.text === '世界'),
      ).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/press_key') && entry.body?.key === 'enter'),
      ).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith(`/apps/${APP}/start`) && entry.body?.activity === '.Main'),
      ).toBe(true);
      expect(requests.every((entry) => entry.authorization === 'Bearer test-token')).toBe(true);
      expect(
        requests.some((entry) => entry.path.startsWith('/api/v1/devices/a-SERIAL/uitree?backend=a11y')),
      ).toBe(true);
      // HTTP 200 的业务错误 envelope 表示服务端明确拒绝且动作未落盘：
      // 无前置副作用的 tap 应返回 not_applied 对应的业务错误，而非 uncertain。
      rejectNextTap = true;
      await expect(act('click', 'c6', { by: { type: 'ref', value: loginRef } })).rejects.toMatchObject({
        safe: { code: 'ADAPTER_UNAVAILABLE' },
      });
      // presence 被服务端以业务错误码 403 拒绝时映射为 PERMISSION_DENIED。
      rejectNextPresence = true;
      await expect(act('click', 'c7', { by: { type: 'ref', value: loginRef } })).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED' },
      });

      // 设备切到未授权应用后，租约内无帧直控必须按实时前台包重新校验白名单；
      // 旧租约、旧帧和旧几何都不能成为操作其他应用内容的授权。
      const countTaps = (): number =>
        requests.filter((entry) => entry.method === 'POST' && entry.path.endsWith('/actions/tap')).length;
      const tapsBeforeForeign = countTaps();
      foregroundApp = 'tv.danmaku.bili';
      await expect(
        act('click', 'c8', {
          by: { type: 'point', x: 50, y: 40 },
          frame_independent: true,
        }),
      ).rejects.toMatchObject({
        safe: {
          code: 'PERMISSION_DENIED',
          details: { reason: 'package_not_allowed', package: 'tv.danmaku.bili' },
        },
      });
      expect(countTaps()).toBe(tapsBeforeForeign);
      // Home/返回仅做系统导航，保留从其他应用回到白名单应用的通道。
      await expect(act('home', 'c9', { frame_independent: true })).resolves.toMatchObject({
        status: 'applied',
      });
      expect(
        requests.some(
          (entry) =>
            entry.method === 'POST' &&
            entry.path.endsWith('/actions/press_key') &&
            entry.body?.key === 'home',
        ),
      ).toBe(true);
      // 切回白名单应用后无需重新取帧即可恢复手动点击。
      foregroundApp = APP;
      await expect(
        act('click', 'c10', {
          by: { type: 'point', x: 50, y: 40 },
          frame_independent: true,
        }),
      ).resolves.toMatchObject({ status: 'applied' });
      expect(countTaps()).toBe(tapsBeforeForeign + 1);

      await runtime.engine.core.lease(
        'p1',
        { action: 'release', target_id: TARGET_ID, lease_id: leaseId },
        signal,
      );
      await runtime.engine.sessions.detach('p1', { target_id: TARGET_ID }, signal);
    } finally {
      await runtime.close();
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('awaits the same in-flight token resolution for concurrent first requests', async () => {
    const authorizations: Array<string | undefined> = [];
    const server: Server = createServer((req, res) => {
      authorizations.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer test-token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 401, message: 'unauthorized' }));
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/v1/devices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, message: 'ok', data: [] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const config = validateConfig({
      humanize: false,
      targets: {
        uiautodev: { enabled: true, endpoint: `http://127.0.0.1:${port}`, default_timeout_ms: 5_000 },
      },
      evidence: { root_dir: path.join(tmpdir(), 'dsh-uiautodev-auth-test-evidence') },
    });
    let releaseToken!: (token: string | null) => void;
    const tokenGate = new Promise<string | null>((resolve) => {
      releaseToken = resolve;
    });
    let secretReads = 0;
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 20 }),
      secrets: {
        get: async () => {
          secretReads += 1;
          return tokenGate;
        },
        has: async () => true,
      },
      workspace: {
        getWorkspaceRoot: async () => tmpdir(),
        getDataDir: async () => path.join(tmpdir(), 'dsh-uiautodev-auth-test-data'),
        resolveEvidenceRoot: async () => path.join(tmpdir(), 'dsh-uiautodev-auth-test-evidence'),
      },
      process: new NodeProcessPort(),
    };
    const adapter = new UIAutodevAdapter({ config, host });
    try {
      const pending = adapter.listTargets({
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 5_000 },
        trace: { principal_id: 'test', request_id: 'r' },
      } as never);
      for (let i = 0; i < 100 && authorizations.length === 0; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      }
      // Let both parallel platform requests reach authHeaders while the shared
      // secret promise is still pending.
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      releaseToken('test-token');
      await expect(pending).resolves.toEqual([]);
      expect(secretReads).toBe(1);
      expect(authorizations.length).toBeGreaterThanOrEqual(2);
      expect(authorizations.every((header) => header === 'Bearer test-token')).toBe(true);
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('auto backend prefers fast yadb and falls back to a11y once when yadb is rejected', async () => {
    const treeBackends: string[] = [];
    let rejectYadb = false;
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ok = (data: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, message: 'ok', data }));
      };
      if (req.method === 'GET' && url.pathname === '/api/v1/devices') {
        return ok([{ id: 'a-SERIAL', platform: 'android', props: { serial: 'SERIAL' }, disabled: false }]);
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/devices/a-SERIAL') {
        return ok({
          id: 'a-SERIAL',
          platform: 'android',
          props: { serial: 'SERIAL', model: 'COL-AL10' },
          disabled: false,
        });
      }
      if (url.pathname === '/api/v1/devices/a-SERIAL/window/size') return ok({ width: 200, height: 400 });
      if (url.pathname === '/api/v1/devices/a-SERIAL/apps/current') return ok({ app_id: APP });
      if (url.pathname === '/api/v1/devices/a-SERIAL/screenshot') return ok(pngBase64(200, 400));
      if (url.pathname === '/api/v1/devices/a-SERIAL/uitree') {
        const backend = url.searchParams.get('backend') ?? '';
        treeBackends.push(backend);
        if (backend === 'yadb' && rejectYadb) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 500, message: 'yadb unavailable', data: null }));
          return;
        }
        return ok(TREE);
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-auto-backend-'));
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 50 }),
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({
        workspace_root: root,
        data_dir: path.join(root, 'data'),
      }),
      process: new NodeProcessPort(),
    };
    const config = validateConfig({
      humanize: false,
      targets: {
        uiautodev: {
          enabled: true,
          endpoint: `http://127.0.0.1:${port}`,
          backend: 'auto',
          default_timeout_ms: 5_000,
        },
      },
      evidence: { root_dir: path.join(root, 'evidence') },
      frame: { pair_max_span_ms: 2_000 },
    });
    const adapter = new UIAutodevAdapter({ config, host });
    const ctx = {
      signal: new AbortController().signal,
      deadline: { mono_deadline_ms: clock.mono_now_ms() + 20_000 },
      trace: { principal_id: 'test', request_id: 'auto-backend' },
    } as never;
    try {
      const targets = await adapter.listTargets(ctx);
      const session = await adapter.openSession(
        { target: targets[0]!, session_id: 'auto-session', expected_scope: {} },
        ctx,
      );
      const capture = (seq: number) =>
        adapter.capture(
          {
            session_id: session.session_id,
            epoch: 'ep-auto',
            seq,
            need: { image: true, structure: true, pair: true },
            quiet_ms: 0,
          },
          ctx,
        );
      // 默认 auto 首选 yadb：两次树请求（pre/post）都走 yadb，验证配对成功。
      const first = await capture(1);
      expect(first.pair.kind).toBe('verified');
      expect(treeBackends).toEqual(['yadb', 'yadb']);
      // yadb 被服务端拒绝后，同一次采集的 pre 立即回退 a11y 并让会话固定使用；
      // 后续 post 与下一次采集不再重复打 yadb，避免每次多一次失败往返。
      rejectYadb = true;
      const second = await capture(2);
      expect(second.pair.kind).toBe('verified');
      expect(treeBackends).toEqual(['yadb', 'yadb', 'yadb', 'a11y', 'a11y']);
      const third = await capture(3);
      expect(third.pair.kind).toBe('verified');
      expect(treeBackends).toEqual(['yadb', 'yadb', 'yadb', 'a11y', 'a11y', 'a11y', 'a11y']);
      expect(treeBackends.every((backend) => backend === 'yadb' || backend === 'a11y')).toBe(true);
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('UIAutodevAdapter non-paired capture concurrency', () => {
  it('requests UI tree and screenshot concurrently for fast samples', async () => {
    // 屏障：树与截图两个请求都到达后才放行；串行实现会让树请求一直等待，
    // 截图永远不会发出，测试会因 arrived 不齐全而失败。
    const arrived: string[] = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname;
      const ok = (data: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, message: 'ok', data }));
      };
      if (route === '/api/v1/config') return ok({ version: '1.26.0-test' });
      if (route === '/api/v1/devices') {
        return ok(
          url.searchParams.get('platform') === 'android'
            ? [{ id: 'a-SERIAL', platform: 'android', props: { serial: 'SERIAL' }, disabled: false }]
            : [],
        );
      }
      if (route === '/api/v1/devices/a-SERIAL') {
        return ok({
          id: 'a-SERIAL',
          platform: 'android',
          props: { serial: 'SERIAL', model: 'COL-AL10' },
          disabled: false,
        });
      }
      if (route === '/api/v1/devices/a-SERIAL/window/size') return ok({ width: 200, height: 400 });
      if (route === '/api/v1/devices/a-SERIAL/apps/current') return ok({ app_id: APP });
      if (route === '/api/v1/devices/a-SERIAL/uitree' || route === '/api/v1/devices/a-SERIAL/screenshot') {
        const tree = route.endsWith('uitree');
        arrived.push(tree ? 'tree' : 'screenshot');
        if (arrived.includes('tree') && arrived.includes('screenshot')) release();
        const safety = setTimeout(() => release(), 1500);
        void barrier.then(() => {
          clearTimeout(safety);
          ok(tree ? TREE : pngBase64(200, 400));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-parallel-'));
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 50 }),
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({
        workspace_root: root,
        data_dir: path.join(root, 'data'),
      }),
      process: new NodeProcessPort(),
    };
    const config = validateConfig({
      humanize: false,
      targets: {
        uiautodev: {
          enabled: true,
          endpoint: `http://127.0.0.1:${port}`,
          backend: 'a11y',
          default_timeout_ms: 5_000,
        },
      },
      evidence: { root_dir: path.join(root, 'evidence') },
      safety: { allowed_packages: [APP] },
    });
    const adapter = new UIAutodevAdapter({ config, host });
    const ctx = {
      signal: new AbortController().signal,
      deadline: { mono_deadline_ms: clock.mono_now_ms() + 15_000 },
      trace: { principal_id: 'test', request_id: 'parallel-capture' },
    } as never;
    try {
      const target = (await adapter.listTargets(ctx)).find((entry) => entry.kind === 'android')!;
      const session = await adapter.openSession(
        { target, session_id: 's-parallel', expected_scope: {} },
        ctx,
      );
      const pending = adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-parallel',
          seq: 1,
          need: { image: true, structure: true, pair: false },
          quiet_ms: 0,
        },
        ctx,
      );
      try {
        for (let i = 0; i < 100 && arrived.length < 2; i += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        expect([...arrived].sort()).toEqual(['screenshot', 'tree']);
      } finally {
        release();
      }
      const capture = await pending;
      expect(capture.image).not.toBeNull();
      expect(capture.structure).not.toBeNull();
      expect(capture.pair.kind).toBe('unverified');
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
