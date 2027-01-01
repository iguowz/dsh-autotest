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
import type { HostPorts, ProcessHandle, ProcessPort } from '../../src/ports/core.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import { UIAutomator2Adapter } from '../../src/adapters/uiautomator2/adapter.js';
import { encodePng } from '../../src/core/image-codec.js';
import { sha256Hex } from '../../src/core/canonical.js';

const SERIAL = 'SERIAL';
const APP = 'com.example.app';
const TARGET_ID = `uiautomator2-${sha256Hex(SERIAL).slice(0, 12)}`;

function pngBase64(width: number, height: number): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < rgba.length; index += 4) {
    rgba[index] = 16;
    rgba[index + 1] = 24;
    rgba[index + 2] = 36;
    rgba[index + 3] = 255;
  }
  return Buffer.from(encodePng(rgba, width, height)).toString('base64');
}

const HIERARCHY_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${APP}" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][200,400]">
    <node index="0" text="登录" resource-id="${APP}:id/login" class="android.widget.Button" package="${APP}" content-desc="登录按钮" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[10,20][90,60]" />
    <node index="1" text="用户名" resource-id="${APP}:id/username" class="android.widget.EditText" package="${APP}" content-desc="用户名" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[10,70][90,100]" />
  </node>
</hierarchy>`;

interface RecordedRpc {
  method: string;
  params: unknown[];
}

function fakeHandle(stdout: string, code = 0): ProcessHandle {
  return {
    pid: 1234,
    owned: true,
    killTree: async () => {},
    waitExit: async () => ({ exited: true, code, signal: null }),
    collect: async () => ({
      stdout,
      stderr: '',
      stdout_bytes: stdout.length,
      stderr_bytes: 0,
      truncated: false,
    }),
  };
}

describe('UIAutomator2Adapter over ADB-forwarded uiautomator2 JSON-RPC', () => {
  it('discovers via adb forward, pairs hierarchy+screenshot and dispatches JSON-RPC actions', async () => {
    const rpcs: RecordedRpc[] = [];
    let clipboardText = 'previous-clip';
    let clickCallCount = 0;
    let rejectClickCall: number | null = null;
    let rejectNextClickHttp = false;
    let foregroundApp = APP;
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        if (req.url !== '/jsonrpc/0') {
          res.writeHead(404);
          res.end();
          return;
        }
        const message = JSON.parse(raw) as {
          id?: unknown;
          method?: string;
          params?: unknown[];
        };
        const method = String(message.method ?? '');
        const params = Array.isArray(message.params) ? message.params : [];
        rpcs.push({ method, params });
        if (method === 'click' && rejectNextClickHttp) {
          rejectNextClickHttp = false;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id ?? null,
              error: { code: -32602, message: 'bad request' },
            }),
          );
          return;
        }
        let result: unknown = true;
        let error: { code: number; message: string } | undefined;
        if (method === 'deviceInfo') {
          result = {
            displayWidth: 200,
            displayHeight: 400,
            displayRotation: 0,
            currentPackageName: foregroundApp,
            screenOn: true,
            sdkInt: 29,
          };
        } else if (method === 'dumpWindowHierarchy') {
          result = HIERARCHY_XML;
        } else if (method === 'takeScreenshot') {
          result = pngBase64(200, 400);
        } else if (method === 'getClipboard') {
          result = clipboardText;
        } else if (method === 'setClipboard') {
          clipboardText = typeof params[1] === 'string' ? params[1] : '';
          result = null;
        } else if (method === 'getText') {
          result = clipboardText;
        } else if (method === 'click') {
          clickCallCount += 1;
          result = rejectClickCall === clickCallCount ? false : true;
        } else if (
          method === 'swipe' ||
          method === 'pressKeyCode' ||
          method === 'pasteClipboard' ||
          method === 'clearInputText'
        ) {
          result = true;
        } else {
          error = { code: -32601, message: 'Method not found' };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id ?? null,
            ...(error !== undefined ? { error } : { result }),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const httpPort = (server.address() as AddressInfo).port;
    const adbCalls: string[][] = [];
    const realProcess = new NodeProcessPort();
    const fakeProcess: ProcessPort = {
      httpFetch: realProcess.httpFetch.bind(realProcess),
      spawnOwned: async (spec) => {
        adbCalls.push([...spec.args]);
        const args = spec.args;
        if (args[0] === 'version') return fakeHandle('Android Debug Bridge version 1.0.41\n');
        if (args[0] === 'devices') {
          return fakeHandle(
            'List of devices attached\nSERIAL device product:test model:Test device:test transport_id:1\n',
          );
        }
        if (args.includes('forward') && args.includes('tcp:0')) return fakeHandle(`${httpPort}\n`);
        if (args.includes('forward') && args.includes('--remove')) return fakeHandle('');
        if (args.includes('shell') && args.includes('am') && args.includes('start')) {
          return fakeHandle('Starting: Intent { cmp=com.example.app/.Main }\n');
        }
        if (args.includes('shell') && args.includes('monkey')) {
          return fakeHandle('Events injected: 1\n');
        }
        return fakeHandle('', 1);
      },
    };
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautomator2-test-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      humanize: false,
      targets: {
        uiautomator2: { enabled: true, device_port: 9008, default_timeout_ms: 5_000 },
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
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: dataDir }),
      process: fakeProcess,
    };
    const adapter = new UIAutomator2Adapter({ config, host });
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
      const state = await runtime.engine.observation.state(
        'p1',
        { target_id: TARGET_ID, mode: 'static', timeout_ms: 8_000, max_elements: 10 },
        signal,
      );
      expect(state.valid).toBe(true);
      const elements = state.elements as Array<Record<string, unknown>>;
      expect(elements.some((element) => element.role === 'button' && element.name === '登录按钮')).toBe(true);
      expect(elements.some((element) => element.role === 'textbox' && element.name === '用户名')).toBe(true);

      const loginQuery = await runtime.engine.observation.query(
        'p1',
        { target_id: TARGET_ID, by: { type: 'id', value: `${APP}:id/login` }, limit: 1, timeout_ms: 2_000 },
        signal,
      );
      const loginRef = String((loginQuery.elements as Array<Record<string, unknown>>)[0]!.ref);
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

      const clicks = rpcs.filter((rpc) => rpc.method === 'click');
      expect(clicks.some((rpc) => rpc.params[0] === 50 && rpc.params[1] === 40)).toBe(true);
      expect(clicks.some((rpc) => rpc.params[0] === 50 && rpc.params[1] === 85)).toBe(true);
      expect(
        rpcs.some(
          (rpc) =>
            rpc.method === 'setClipboard' && rpc.params[0] === 'dsh-autotest' && rpc.params[1] === 'hello',
        ),
      ).toBe(true);
      expect(rpcs.some((rpc) => rpc.method === 'clearInputText')).toBe(true);
      expect(
        rpcs.some(
          (rpc) =>
            rpc.method === 'setClipboard' && rpc.params[0] === 'dsh-autotest' && rpc.params[1] === '世界',
        ),
      ).toBe(true);
      expect(rpcs.some((rpc) => rpc.method === 'pasteClipboard')).toBe(true);
      // 输入后剪贴板必须恢复为输入前的值，不把用户内容或密文留在设备上。
      expect(rpcs.filter((rpc) => rpc.method === 'setClipboard').at(-1)?.params[1]).toBe('previous-clip');
      expect(rpcs.some((rpc) => rpc.method === 'pressKeyCode' && rpc.params[0] === 66)).toBe(true);
      expect(
        adbCalls.some(
          (args) => args.includes('am') && args.includes('start') && args.includes('com.example.app/.Main'),
        ),
      ).toBe(true);
      expect(adbCalls.some((args) => args.includes('forward') && args.includes('tcp:9008'))).toBe(true);
      // 双重点击第一步已生效、第二步被服务端拒绝：必须判为部分生效的
      // uncertain，而不是误报 not_applied（否则外部副作用已发生却可重放）。
      rejectClickCall = clickCallCount + 2;
      await expect(
        act('click', 'c6', { by: { type: 'ref', value: loginRef }, params: { count: 2 } }),
      ).rejects.toMatchObject({ safe: { code: 'ACTION_UNCERTAIN' } });
      // HTTP 4xx 是无前置副作用时的明确服务端拒绝，不应泛化为 uncertain。
      rejectNextClickHttp = true;
      await expect(act('click', 'c7', { by: { type: 'ref', value: loginRef } })).rejects.toMatchObject({
        safe: { code: 'ADAPTER_UNAVAILABLE' },
      });

      // 切到未授权应用后，租约绑定的无帧直控不能沿用 attach 时的包名：
      // 实时前台不在 allowed_packages 时必须拒绝派发，切回后自动恢复。
      const clicksBeforeForeign = rpcs.filter((rpc) => rpc.method === 'click').length;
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
      expect(rpcs.filter((rpc) => rpc.method === 'click')).toHaveLength(clicksBeforeForeign);
      // Home/返回只做系统导航，保留从其他应用返回白名单应用的通道。
      await expect(act('home', 'c9', { frame_independent: true })).resolves.toMatchObject({
        status: 'applied',
      });
      expect(rpcs.some((rpc) => rpc.method === 'pressKeyCode' && rpc.params[0] === 3)).toBe(true);
      foregroundApp = APP;
      await expect(
        act('click', 'c10', {
          by: { type: 'point', x: 50, y: 40 },
          frame_independent: true,
        }),
      ).resolves.toMatchObject({ status: 'applied' });
      expect(rpcs.filter((rpc) => rpc.method === 'click')).toHaveLength(clicksBeforeForeign + 1);

      await runtime.engine.core.lease(
        'p1',
        { action: 'release', target_id: TARGET_ID, lease_id: leaseId },
        signal,
      );
      await runtime.engine.sessions.detach('p1', { target_id: TARGET_ID }, signal);
    } finally {
      await runtime.close();
      await adapter.dispose();
      expect(adbCalls.some((args) => args.includes('forward') && args.includes('--remove'))).toBe(true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('rebuilds a stale adb forward when the cached local port is unreachable', async () => {
    const deadServer = createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const deadPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));
    const liveServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const message = JSON.parse(raw) as { id?: unknown; method?: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id ?? null,
            result: {
              displayWidth: 64,
              displayHeight: 96,
              displayRotation: 0,
              currentPackageName: APP,
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
    const livePort = (liveServer.address() as AddressInfo).port;
    const adbCalls: string[][] = [];
    let forwardCalls = 0;
    const realProcess = new NodeProcessPort();
    const fakeProcess: ProcessPort = {
      httpFetch: realProcess.httpFetch.bind(realProcess),
      spawnOwned: async (spec) => {
        adbCalls.push([...spec.args]);
        if (spec.args[0] === 'devices') {
          return fakeHandle('List of devices attached\nSERIAL device product:test model:Test device:test\n');
        }
        if (spec.args.includes('forward') && spec.args.includes('tcp:0')) {
          forwardCalls += 1;
          return fakeHandle(`${forwardCalls === 1 ? deadPort : livePort}\n`);
        }
        if (spec.args.includes('forward') && spec.args.includes('--remove')) return fakeHandle('');
        return fakeHandle('', 1);
      },
    };
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautomator2-recover-'));
    const dataDir = path.join(root, 'data');
    const config = validateConfig({
      humanize: false,
      targets: { uiautomator2: { enabled: true, device_port: 9008, default_timeout_ms: 3_000 } },
      evidence: { root_dir: path.join(root, 'evidence') },
      safety: { allowed_packages: [APP] },
    });
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 100 }),
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: dataDir }),
      process: fakeProcess,
    };
    const adapter = new UIAutomator2Adapter({ config, host });
    try {
      const targets = await adapter.listTargets({
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 10_000 },
        trace: { principal_id: 'test', request_id: 'recover' },
      } as never);
      expect(targets).toHaveLength(1);
      expect(targets[0]).toMatchObject({
        transport: 'uiautomator2',
        status: 'ready',
        scope: { serial: SERIAL, package: APP },
      });
      expect(forwardCalls).toBe(2);
      expect(adbCalls.some((args) => args.includes('--remove'))).toBe(true);
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
