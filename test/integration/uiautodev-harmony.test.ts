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

const HARMONY_TARGET = 'uiautodev-h-HARMONY';
const ANDROID_TARGET = 'uiautodev-a-AND';
const HARMONY_APP = 'com.example.harmony';
const ANDROID_APP = 'com.example.android';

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

/** uiautodev harmony 驱动从 uitest dumpLayout 产出的 Node 树（description/visible 属性）。 */
const HARMONY_TREE = {
  id: 'root',
  tagName: 'hierarchy',
  rect: { x: 0, y: 0, width: 300, height: 600 },
  props: {},
  children: [
    {
      id: 'n1',
      tagName: 'WindowScene',
      rect: { x: 0, y: 0, width: 300, height: 600 },
      props: {},
      children: [
        {
          id: 'n2',
          tagName: 'Button',
          rect: { x: 20, y: 40, width: 120, height: 40 },
          props: {
            id: 'loginBtn',
            text: '登录',
            description: '登录按钮',
            clickable: 'true',
            enabled: 'true',
            visible: 'true',
          },
          children: [],
        },
        {
          id: 'n3',
          tagName: 'TextInput',
          rect: { x: 20, y: 100, width: 200, height: 40 },
          props: {
            id: 'usernameInput',
            text: '',
            description: '用户名',
            hint: '请输入用户名',
            clickable: 'true',
            enabled: 'true',
            visible: 'true',
          },
          children: [],
        },
        {
          id: 'n4',
          tagName: 'Toggle',
          rect: { x: 20, y: 160, width: 80, height: 32 },
          props: {
            id: 'autoplayToggle',
            text: '自动播放',
            clickable: 'true',
            enabled: 'true',
            visible: 'true',
            checked: 'true',
          },
          children: [],
        },
      ],
    },
  ],
};

const ANDROID_TREE = {
  id: 'root',
  tagName: 'hierarchy',
  rect: { x: 0, y: 0, width: 300, height: 600 },
  props: {},
  children: [
    {
      id: 'n1',
      tagName: 'android.widget.Button',
      rect: { x: 20, y: 40, width: 120, height: 40 },
      props: { text: 'Android 按钮', clickable: 'true', enabled: 'true', 'visible-to-user': 'true' },
      children: [],
    },
  ],
};

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

describe('UIAutodevAdapter HarmonyOS channel', () => {
  it('discovers harmony alongside android, normalizes its tree and dispatches controls under package policy', async () => {
    const requests: RecordedRequest[] = [];
    let harmonyForeground = HARMONY_APP;
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : null;
        requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, body });
        const ok = (data: unknown): void => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, message: 'ok', data }));
        };
        const route = url.pathname;
        if (route === '/api/v1/config') return ok({ version: '1.16.0-test' });
        if (route === '/api/v1/devices') {
          const platform = url.searchParams.get('platform');
          if (platform === 'harmony') {
            return ok([
              {
                id: 'h-HARMONY',
                platform: 'harmony',
                props: { serial: 'HARMONY_SERIAL', model: 'HUAWEI Mate 60' },
                disabled: false,
              },
            ]);
          }
          if (platform === 'android') {
            return ok([
              {
                id: 'a-AND',
                platform: 'android',
                props: { serial: 'AND_SERIAL' },
                disabled: false,
              },
            ]);
          }
          // 模拟旧环境 iOS helper 未启动：单平台失败不得阻断 harmony/android 发现。
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 500, message: 'ios helper unavailable' }));
          return;
        }
        if (route === '/api/v1/devices/h-HARMONY') {
          return ok({
            id: 'h-HARMONY',
            platform: 'harmony',
            props: { serial: 'HARMONY_SERIAL', model: 'HUAWEI Mate 60' },
            disabled: false,
          });
        }
        if (route === '/api/v1/devices/a-AND') {
          return ok({
            id: 'a-AND',
            platform: 'android',
            props: { serial: 'AND_SERIAL', model: 'Android Device' },
            disabled: false,
          });
        }
        const deviceId = route.startsWith('/api/v1/devices/') ? (route.split('/')[4] ?? '') : '';
        if (route === `/api/v1/devices/${deviceId}/window/size`) return ok({ width: 300, height: 600 });
        if (route === `/api/v1/devices/${deviceId}/apps/current`) {
          return ok({
            app_id: deviceId === 'h-HARMONY' ? harmonyForeground : ANDROID_APP,
            activity: deviceId === 'h-HARMONY' ? 'EntryAbility' : '.Main',
          });
        }
        if (route === `/api/v1/devices/${deviceId}/uitree`) {
          return ok(deviceId === 'h-HARMONY' ? HARMONY_TREE : ANDROID_TREE);
        }
        if (route === `/api/v1/devices/${deviceId}/screenshot`) return ok(pngBase64(300, 600));
        if (req.method === 'PUT' && route.endsWith('/presence')) {
          return ok({ device_id: deviceId, state: 'mine', mine: true });
        }
        if (req.method === 'DELETE' && route.endsWith('/presence')) return ok(null);
        if (req.method === 'POST' && (route.includes('/actions/') || /\/apps\/[^/]+\/start$/.test(route))) {
          return ok(null);
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 404, message: 'not found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-harmony-'));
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
      evidence: { root_dir: evidenceDir },
      safety: {
        allowed_packages: [HARMONY_APP, ANDROID_APP],
        allow_system_keys: true,
      },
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
      const all = await runtime.engine.discovery.listTargets({ timeout_ms: 8_000 }, 'p1', signal);
      const harmony = all.targets.find((target) => target.target_id === HARMONY_TARGET);
      const android = all.targets.find((target) => target.target_id === ANDROID_TARGET);
      expect(harmony).toMatchObject({
        target_id: HARMONY_TARGET,
        kind: 'harmony',
        transport: 'uiautodev',
        status: 'ready',
        scope: { serial: 'HARMONY_SERIAL', package: HARMONY_APP },
      });
      expect(runtime.engine.core.targets.get(HARMONY_TARGET)?.metadata).toMatchObject({
        model: 'HUAWEI Mate 60',
      });
      expect(harmony?.display_name).toContain('HarmonyOS');
      expect(harmony?.capabilities).toEqual(
        expect.arrayContaining(['screenshot', 'ui_tree', 'input', 'gesture', 'key_events', 'launch']),
      );
      expect(android).toMatchObject({ kind: 'android', transport: 'uiautodev' });
      // 三个平台并行探测，iOS 失败被隔离。
      for (const platform of ['android', 'ios', 'harmony']) {
        expect(requests.some((entry) => entry.path === `/api/v1/devices?platform=${platform}`)).toBe(true);
      }

      const harmonyOnly = await runtime.engine.discovery.listTargets(
        { platform: 'harmony', timeout_ms: 8_000 },
        'p1',
        signal,
      );
      expect(harmonyOnly.targets.map((target) => target.target_id)).toEqual([HARMONY_TARGET]);

      await runtime.engine.sessions.attach('p1', { target_id: HARMONY_TARGET }, signal);
      const state = await runtime.engine.observation.state(
        'p1',
        { target_id: HARMONY_TARGET, mode: 'static', timeout_ms: 8_000, max_elements: 20 },
        signal,
      );
      expect(state.valid).toBe(true);
      const elements = state.elements as Array<Record<string, unknown>>;
      expect(elements).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'button', name: '登录按钮', clickable: true }),
          expect.objectContaining({ role: 'textbox', name: '用户名', inputable: true }),
          expect.objectContaining({ role: 'switch', text: '自动播放', clickable: true }),
        ]),
      );
      const login = elements.find((element) => element.name === '登录按钮')!;
      const username = elements.find((element) => element.name === '用户名')!;
      const loginRef = String(login.ref);
      const usernameRef = String(username.ref);

      // Harmony 请求不得带仅 Android 支持的 backend 参数。
      const treeRequest = requests.find(
        (entry) => entry.path.startsWith(`/api/v1/devices/h-HARMONY/uitree`) && entry.path.includes('uitree'),
      );
      expect(treeRequest?.path).toBe('/api/v1/devices/h-HARMONY/uitree');

      const byId = await runtime.engine.observation.query(
        'p1',
        { target_id: HARMONY_TARGET, by: { type: 'id', value: 'loginBtn' }, limit: 1, timeout_ms: 2_000 },
        signal,
      );
      expect((byId.elements as Array<Record<string, unknown>>)[0]).toMatchObject({
        role: 'button',
        name: '登录按钮',
      });

      const lease = await runtime.engine.core.lease(
        'p1',
        { action: 'acquire', target_id: HARMONY_TARGET, mode: 'exclusive', ttl_ms: 30_000 },
        signal,
      );
      const leaseId = String(lease.lease_id);
      const act = (action: string, cmd_id: string, extra: Record<string, unknown>) =>
        runtime.engine.interaction.act(
          'p1',
          {
            target_id: HARMONY_TARGET,
            lease_id: leaseId,
            cmd_id,
            action,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );

      await expect(act('click', 'h-click', { by: { type: 'ref', value: loginRef } })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(
        act('input', 'h-input', { by: { type: 'ref', value: usernameRef }, params: { text: '你好' } }),
      ).resolves.toMatchObject({ status: 'applied' });
      await expect(
        act('set_text', 'h-set', { by: { type: 'ref', value: usernameRef }, params: { text: '世界' } }),
      ).resolves.toMatchObject({ status: 'applied' });
      await expect(
        act('swipe', 'h-swipe', {
          params: { from: { x: 150, y: 500 }, to: { x: 150, y: 200 }, duration_ms: 200 },
        }),
      ).resolves.toMatchObject({ status: 'applied' });
      await expect(act('key', 'h-key', { params: { key: 'enter' } })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(act('home', 'h-home', { frame_independent: true })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(act('back', 'h-back', { frame_independent: true })).resolves.toMatchObject({
        status: 'applied',
      });
      await expect(act('launch', 'h-launch', { params: { package: HARMONY_APP } })).resolves.toMatchObject({
        status: 'applied',
      });

      const posts = requests.filter((entry) => entry.method === 'POST');
      expect(posts.some((entry) => entry.path.endsWith('/devices/h-HARMONY/actions/tap'))).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/input_text') && entry.body?.text === '你好'),
      ).toBe(true);
      expect(posts.some((entry) => entry.path.endsWith('/actions/clear_text'))).toBe(true);
      expect(posts.some((entry) => entry.path.endsWith('/actions/swipe') && entry.body?.x1 === 150)).toBe(
        true,
      );
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/press_key') && entry.body?.key === 'home'),
      ).toBe(true);
      expect(
        posts.some((entry) => entry.path.endsWith('/actions/press_key') && entry.body?.key === 'back'),
      ).toBe(true);
      expect(
        posts.some(
          (entry) =>
            entry.path.endsWith(`/devices/h-HARMONY/apps/${HARMONY_APP}/start`) &&
            entry.body !== null &&
            !('activity' in entry.body),
        ),
      ).toBe(true);

      // Harmony 包名走 android 允许列表：切到未授权应用后立即拒绝，不派发写动作。
      harmonyForeground = 'com.vendor.other';
      const tapsBefore = posts.filter((entry) =>
        entry.path.endsWith('/devices/h-HARMONY/actions/tap'),
      ).length;
      await expect(
        act('click', 'h-denied', {
          by: { type: 'point', x: 50, y: 60 },
          frame_independent: true,
        }),
      ).rejects.toMatchObject({
        safe: {
          code: 'PERMISSION_DENIED',
          details: { reason: 'package_not_allowed', package: 'com.vendor.other' },
        },
      });
      const tapsAfter = requests.filter(
        (entry) => entry.method === 'POST' && entry.path.endsWith('/devices/h-HARMONY/actions/tap'),
      ).length;
      expect(tapsAfter).toBe(tapsBefore);

      await runtime.engine.core.lease(
        'p1',
        { action: 'release', target_id: HARMONY_TARGET, lease_id: leaseId },
        signal,
      );
      await runtime.engine.sessions.detach('p1', { target_id: HARMONY_TARGET }, signal);
    } finally {
      await runtime.close();
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
