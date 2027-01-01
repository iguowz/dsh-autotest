import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
import { UIAutodevAdapter } from '../../src/adapters/uiautodev/adapter.js';
import { encodePng } from '../../src/core/image-codec.js';

const DEVICE = 'a-SERIAL';
const APP = 'com.example.app';

const TREE = {
  id: 'n-1',
  tagName: 'hierarchy',
  rect: { x: 0, y: 0, width: 200, height: 400 },
  props: {},
  children: [
    {
      id: 'n-2',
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
  ],
};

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

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  cookie: string;
}

/**
 * 模拟 uiautodev 1.26 的会话寻址契约：
 * - 设备读写接口必须用 presence 返回的 session_id 寻址，否则 400 session_required；
 * - control 占用要求匿名会话先设置昵称；
 * - readonly 可读不可写，control 需通过 presence PUT 升级；
 * - DELETE /devices/{session_id}/presence 释放会话。
 */
describe('UIAutodevAdapter session-addressed contract (1.26+)', () => {
  it('sets nickname, acquires presence sessions, addresses device APIs by session_id and releases them', async () => {
    const requests: RecordedRequest[] = [];
    let nickname: string | null = null;
    let sessionCounter = 0;
    const sessions = new Map<string, { deviceId: string; mode: 'readonly' | 'control' }>();

    const release = (key: string): boolean => {
      for (const [sid, session] of sessions) {
        if (sid === key || session.deviceId === key) {
          sessions.delete(sid);
          return true;
        }
      }
      return false;
    };
    const occupancyFor = (
      sid: string,
      session: { deviceId: string; mode: 'readonly' | 'control' },
    ): Record<string, unknown> => ({
      device_id: session.deviceId,
      state: session.mode === 'control' ? 'mine' : 'readonly',
      in_use: session.mode === 'control',
      mine: session.mode === 'control',
      takeover: 'all',
      policy: 'all',
      can_takeover: false,
      can_observe: true,
      session_id: sid,
      mode: session.mode,
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });

    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : null;
        const cookie = req.headers.cookie ?? '';
        requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, body, cookie });
        const json = (
          status: number,
          payload: unknown,
          headers: Record<string, string | string[]> = {},
        ): void => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(JSON.stringify(payload));
        };
        const ok = (data: unknown): void => json(200, { code: 0, message: 'ok', data });
        const fail = (status: number, message: string, data?: unknown): void =>
          json(status, { code: status, message, ...(data !== undefined ? { data } : {}) });
        const route = url.pathname;

        if (route === '/api/v1/config') return ok({ version: '1.26.0-test' });
        if (route === '/api/v1/devices') {
          return ok(
            url.searchParams.get('platform') === 'android'
              ? [
                  {
                    id: DEVICE,
                    platform: 'android',
                    props: { serial: 'SERIAL', model: 'COL-AL10' },
                    disabled: false,
                  },
                ]
              : [],
          );
        }
        if (route === '/api/v1/me/nickname' && req.method === 'PUT') {
          if (typeof body?.nickname !== 'string' || body.nickname.length === 0) {
            return fail(400, 'nickname is required');
          }
          nickname = body.nickname;
          // 模拟 Node fetch 合并多个 Set-Cookie：适配器必须同时保留 ua_sid 与 ua_nickname。
          return json(
            200,
            {
              code: 0,
              message: 'ok',
              data: { id: 'anon:test', name: nickname, nickname, presence_enabled: true },
            },
            {
              'set-cookie': [
                'ua_sid=anon-test-sid; Path=/; HttpOnly',
                `ua_nickname=${encodeURIComponent(nickname)}; Path=/; HttpOnly`,
              ],
            },
          );
        }
        if (route.startsWith('/api/v1/devices/')) {
          const segments = route.split('/').filter(Boolean);
          const segment = decodeURIComponent(segments[3] ?? '');
          const tail = segments.slice(4).join('/');
          if (tail === 'presence') {
            if (req.method === 'PUT') {
              const mode: 'readonly' | 'control' = body?.mode === 'readonly' ? 'readonly' : 'control';
              if (mode === 'control' && (nickname === null || !cookie.includes('ua_nickname='))) {
                return fail(403, 'nickname required to occupy devices');
              }
              let entry: [string, { deviceId: string; mode: 'readonly' | 'control' }] | undefined = [
                ...sessions.entries(),
              ].find(([, session]) => session.deviceId === segment);
              if (entry === undefined) {
                sessionCounter += 1;
                const sid = `s-test-${sessionCounter}`;
                const session = { deviceId: segment, mode };
                sessions.set(sid, session);
                entry = [sid, session];
              } else {
                entry[1].mode = mode;
              }
              return ok(occupancyFor(entry[0], entry[1]));
            }
            if (req.method === 'DELETE') {
              release(segment);
              return ok(null);
            }
          }
          // 设备详情（含元数据与 occupancy）允许真实 deviceId 或 session_id 读取。
          if (tail === '' && req.method === 'GET') {
            if (segment === DEVICE || sessions.has(segment)) {
              return ok({
                id: DEVICE,
                platform: 'android',
                props: { serial: 'SERIAL', model: 'COL-AL10' },
                disabled: false,
              });
            }
            return fail(404, 'device_not_found');
          }
          const session = sessions.get(segment);
          if (session === undefined) {
            const current = sessions.values().next().value;
            return fail(400, 'session_required', {
              device_id: DEVICE,
              state: 'free',
              in_use: false,
              mine: false,
              take_over: 'all',
              ...(current !== undefined ? {} : {}),
            });
          }
          if (tail === 'window/size' && req.method === 'GET') return ok({ width: 200, height: 400 });
          if (tail === 'apps/current' && req.method === 'GET') return ok({ app_id: APP, activity: '.Main' });
          if (tail === 'uitree' && req.method === 'GET') return ok(TREE);
          if (tail === 'screenshot' && req.method === 'GET') return ok(pngBase64(200, 400));
          if (req.method === 'POST' && tail.startsWith('actions/')) {
            if (session.mode !== 'control') return fail(403, 'readonly');
            return ok(null);
          }
          if (req.method === 'POST' && /^apps\/[^/]+\/start$/.test(tail)) {
            if (session.mode !== 'control') return fail(403, 'readonly');
            return ok(null);
          }
          return fail(404, 'not found');
        }
        return fail(404, 'not found');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-session-'));
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 100 }),
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: path.join(root, 'data') }),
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
      safety: { allowed_packages: [APP], allow_system_keys: true },
      evidence: { root_dir: path.join(root, 'evidence') },
      frame: { static_quiet_ms: 20, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
    });
    const adapter = new UIAutodevAdapter({ config, host });
    const ctx = () =>
      ({
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 15_000 },
        trace: { principal_id: 'test', request_id: 'r' },
      }) as never;
    try {
      // 发现阶段：旧式 deviceId 直读前台返回 session_required，自动建临时只读会话读取并释放。
      const targets = await adapter.listTargets(ctx());
      const target = targets.find((entry) => entry.kind === 'android')!;
      expect(target.scope).toMatchObject({ serial: 'SERIAL', package: APP });
      expect(sessions.size).toBe(0);
      expect(
        requests.some(
          (entry) =>
            entry.method === 'DELETE' && /^\/api\/v1\/devices\/s-test-\d+\/presence$/.test(entry.path),
        ),
      ).toBe(true);

      const session = await adapter.openSession(
        { target, session_id: 's-open', expected_scope: target.scope },
        ctx(),
      );
      expect(sessions.size).toBe(1);
      const sid = [...sessions.keys()][0]!;
      expect(sessions.get(sid)?.mode).toBe('readonly');
      // 读取类接口全部改用 presence 返回的 session_id 寻址。
      expect(
        requests.some(
          (entry) => entry.method === 'GET' && entry.path === `/api/v1/devices/${sid}/window/size`,
        ),
      ).toBe(true);
      expect(
        requests.some(
          (entry) => entry.method === 'GET' && entry.path === `/api/v1/devices/${sid}/apps/current`,
        ),
      ).toBe(true);

      const capture = await adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-1',
          seq: 1,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        ctx(),
      );
      expect(capture.image).not.toBeNull();
      expect(capture.structure).not.toBeNull();
      expect(capture.pair.kind).toBe('verified');
      expect(
        requests.some(
          (entry) => entry.method === 'GET' && entry.path === `/api/v1/devices/${sid}/screenshot`,
        ),
      ).toBe(true);
      expect(requests.some((entry) => entry.path.includes(`/devices/${DEVICE}/screenshot`))).toBe(false);

      const model = await adapter.getCoordinateModel(session, ['main'], ctx());
      const acted = await adapter.act(
        {
          cmd_id: 'c-session',
          target_id: target.target_id,
          session_id: 's-open',
          epoch: 'ep-1',
          lease_id: 'lease-1',
          fence: 1,
          action: 'click',
          target: { kind: 'element', bounds_capture: { x: 10, y: 20, w: 40, h: 20 } },
          params: { button: 'left', count: 1 },
          wait: { stable: false, quiet_ms: 0, timeout_ms: 1_000 },
          dispatch: { attempt: 1, dispatched_at_mono_ms: clock.mono_now_ms() },
          expected_geometry_digest: model.geometry_digest,
        },
        ctx(),
      );
      expect(acted.outcome).toBe('applied');
      // 昵称只在 control 占用前设置一次，device 接口仍按 session_id 派发动作。
      expect(
        requests.some(
          (entry) =>
            entry.method === 'PUT' &&
            entry.path === '/api/v1/me/nickname' &&
            entry.body?.nickname === 'dsh-autotest',
        ),
      ).toBe(true);
      expect(requests.filter((entry) => entry.path === '/api/v1/me/nickname')).toHaveLength(1);
      expect(sessions.get(sid)?.mode).toBe('control');
      expect(
        requests.some(
          (entry) => entry.method === 'POST' && entry.path === `/api/v1/devices/${sid}/actions/tap`,
        ),
      ).toBe(true);
      // cookie 会话已同时保留 ua_sid 与 ua_nickname。
      const lastRequest = requests[requests.length - 1]!;
      expect(lastRequest.cookie).toContain('ua_sid=');
      expect(lastRequest.cookie).toContain('ua_nickname=');

      // detach 后引擎进入 idle 会调用 suspend：释放设备 presence，但保留会话；
      // 下一次采集必须自动重新建立 presence 会话，而不是一直 session_required。
      await adapter.suspend!(session, ctx());
      expect(sessions.size).toBe(0);
      const recaptured = await adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-1',
          seq: 2,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        ctx(),
      );
      expect(recaptured.pair.kind).toBe('verified');
      expect(sessions.size).toBe(1);
      expect(sessions.values().next().value?.mode).toBe('readonly');

      await adapter.closeSession(session, 'idle_timeout', ctx());
      expect(sessions.size).toBe(0);

      // 再次打开会话会重新建立只读 presence；直接 dispose 也必须释放，不残留占用。
      await adapter.openSession({ target, session_id: 's-open-2', expected_scope: target.scope }, ctx());
      expect(sessions.size).toBe(1);
      await adapter.dispose();
      expect(sessions.size).toBe(0);
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
