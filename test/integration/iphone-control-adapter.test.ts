import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  ActionCommandDispatch,
  AdapterSession,
  OperationContext,
  RawCapture,
  RawNode,
} from '../../src/contracts/raw.js';
import type { TargetDescriptor } from '../../src/contracts/types.js';
import {
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  NodeProcessPort,
  NodeWorkspacePort,
  SystemClock,
} from '../../src/infrastructure/host/runtime-ports.js';
import type { HostPorts } from '../../src/ports/core.js';
import { validateConfig } from '../../src/config/validate-config.js';
import { fakeDependencyOptions } from '../support/fakes.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import {
  IPHONE_CONTROL_ADAPTER_ID,
  IphoneControlAdapter,
} from '../../src/adapters/iphone-control/adapter.js';
import { sha256Hex } from '../../src/core/canonical.js';

const SERVER_PATH = path.resolve(process.cwd(), 'test/support/fake-iphone-control-server.ts');
const UDID = '00008110-0001';
const UDID_2 = '00008110-0002';

interface Env {
  root: string;
  logPath: string;
  adapter: IphoneControlAdapter;
  ctx: OperationContext;
  clock: SystemClock;
  host: HostPorts;
  config: ReturnType<typeof validateConfig>;
  cleanup: () => Promise<void>;
  calls: () => Promise<Array<{ name: string; args: Record<string, unknown> }>>;
}

async function openEnv(
  cliArgs: string[] = [],
  allowedPackages: string[] = ['com.example.app'],
): Promise<Env> {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-iphone-control-'));
  const logPath = path.join(root, 'calls.jsonl');
  const clock = new SystemClock();
  const host: HostPorts = {
    clock,
    ids: new CryptoIdGenerator(),
    logger: new BufferedLogger({ maxEntries: 100 }),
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
      iphone_control: {
        enabled: true,
        command: process.execPath,
        args: [SERVER_PATH, `--log=${logPath}`, ...cliArgs],
        default_timeout_ms: 8_000,
      },
    },
    safety: { allowed_packages: allowedPackages },
    evidence: { root_dir: path.join(root, 'evidence') },
    frame: {
      pair_max_span_ms: 8_000,
      static_quiet_ms: 20,
      static_poll_interval_ms: 100,
      dynamic_interval_ms: 100,
    },
  });
  const adapter = new IphoneControlAdapter({ config, host });
  const ctx = {
    signal: new AbortController().signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + 40_000 },
    trace: { principal_id: 'test', request_id: 'iphone-control-test' },
  } as unknown as OperationContext;
  return {
    root,
    logPath,
    adapter,
    ctx,
    clock,
    host,
    config,
    cleanup: async () => {
      await adapter.dispose();
      await rm(root, { recursive: true, force: true });
    },
    calls: async () => {
      const raw = await readFile(logPath, 'utf8').catch(() => '');
      return raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { name: string; args: Record<string, unknown> });
    },
  };
}

async function openSession(env: Env): Promise<{ target: TargetDescriptor; session: AdapterSession }> {
  const targets = await env.adapter.listTargets(env.ctx);
  expect(targets.length).toBeGreaterThan(0);
  const target = targets[0]!;
  const session = await env.adapter.openSession(
    { target, session_id: 's-iphone', expected_scope: {} },
    env.ctx,
  );
  return { target, session };
}

function captureRequest(
  session: AdapterSession,
  seq: number,
  pair = true,
): Parameters<IphoneControlAdapter['capture']>[0] {
  return {
    session_id: session.session_id,
    epoch: 'ep-1',
    seq,
    need: { image: true, structure: true, pair },
    quiet_ms: 0,
  };
}

function pointTarget(x: number, y: number, digest: string): ActionCommandDispatch['target'] {
  return {
    kind: 'point',
    locator: { type: 'point', x, y, space: 'capture_px' },
    geometry_digest: digest,
  };
}

function elementTarget(node: RawNode, digest: string): ActionCommandDispatch['target'] {
  if (node.locator === undefined) throw new Error('node has no locator');
  return {
    kind: 'element',
    locator: node.locator,
    frame_path: ['main'],
    bounds_capture: node.bounds,
    geometry_digest: digest,
  };
}

function makeCmd(
  target: TargetDescriptor,
  session: AdapterSession,
  action: string,
  targetSpec: ActionCommandDispatch['target'],
  params: Record<string, unknown>,
): ActionCommandDispatch {
  return {
    cmd_id: 'cmd-1',
    target_id: target.target_id,
    session_id: session.session_id,
    epoch: 'ep-1',
    lease_id: 'l-1',
    fence: 1,
    action,
    target: targetSpec,
    // 引擎派发写动作时会带上目标绑定的几何摘要；适配器用它拒绝过期坐标。
    expected_geometry_digest: targetSpec.geometry_digest,
    params,
    wait: { stable: false, quiet_ms: 0, timeout_ms: 1000 },
    dispatch: { attempt: 1, dispatched_at_mono_ms: 1 },
  } as unknown as ActionCommandDispatch;
}

function nodeById(capture: RawCapture, id: string): RawNode {
  const node = capture.structure?.nodes.find((candidate) => candidate.accessibility_id === id);
  if (node === undefined) throw new Error(`node ${id} not found`);
  return node;
}

describe('iphone-control MCP 适配器（真实 MCP stdio 子进程替身）', () => {
  it('探测、发现并建立会话；配对采集返回 verified 帧与真实形状的 CoreDevice 元素树', async () => {
    const env = await openEnv();
    try {
      const probe = await env.adapter.probe(env.ctx);
      expect(probe.available).toBe(true);
      expect(probe.adapter_id).toBe(IPHONE_CONTROL_ADAPTER_ID);
      expect(probe.kind).toBe('ios');
      expect(probe.capabilities).toEqual([
        'screenshot',
        'ui_tree',
        'input',
        'gesture',
        'text_input',
        'set_text',
        'key_events',
        'launch',
        'coordinate_transform',
      ]);
      expect(probe.capabilities).not.toContain('install');
      expect(probe.capabilities).not.toContain('uninstall');

      const targets = await env.adapter.listTargets(env.ctx);
      expect(targets).toEqual([
        expect.objectContaining({
          target_id: `iphone-control-${sha256Hex(UDID).slice(0, 12)}`,
          kind: 'ios',
          transport: 'iphone-control',
          status: 'ready',
          display_name: 'iPhone 测试机（iphone-control）',
          scope: { serial: UDID },
        }),
      ]);

      const { session } = await openSession(env);
      expect(session.kind).toBe('ios');
      expect(session.adapter_id).toBe(IPHONE_CONTROL_ADAPTER_ID);
      expect(await env.adapter.getCapabilities(session, env.ctx)).toContain('ui_tree');
      expect(await env.adapter.getCapabilities(session, env.ctx)).not.toContain('navigate');

      const capture = await env.adapter.capture(captureRequest(session, 1), env.ctx);
      expect(capture.image).not.toBeNull();
      expect(capture.image!.width).toBe(402);
      expect(capture.image!.height).toBe(874);
      expect(capture.image!.mime).toBe('image/png');
      expect(capture.image!.sha256).toMatch(/^sha256:[0-9a-f]+$/);
      expect(capture.structure).not.toBeNull();
      expect(capture.structure!.backend).toBe('iphone-control');
      expect(capture.structure!.frames).toEqual([
        { frame_path: ['main'], bounds: { x: 0, y: 0, w: 402, h: 874 } },
      ]);
      expect(capture.structure!.facts).toMatchObject({
        orientation: 0,
        space_id: 'iphone.screenshot_points',
        point_width: 402,
        point_height: 874,
      });
      const nodes = capture.structure!.nodes;
      expect(nodes).toHaveLength(4);
      const login = nodeById(capture, 'login-btn');
      expect(login).toMatchObject({
        role: 'button',
        name: '登录',
        text: '登录',
        bounds: { x: 70, y: 178, w: 100, h: 44 },
        clickable: true,
        visible: true,
        locator: { type: 'accessibility_id', value: 'login-btn' },
      });
      const username = nodeById(capture, 'username');
      expect(username).toMatchObject({ role: 'textbox', inputable: true, clickable: true });
      const password = nodeById(capture, 'password');
      expect(password.sensitive).toBe(true);
      expect(password.text).toBeUndefined();
      expect(JSON.stringify(capture.structure)).not.toContain('super-secret-password');
      expect(nodes.some((node) => node.accessibility_id === 'offscreen')).toBe(false);

      expect(capture.pair).toMatchObject({
        kind: 'verified',
        verifier: 'iphone-control-redump',
        span_ms: expect.any(Number),
      });
      expect(capture.coordinate_model.capture_space.space_id).toBe('iphone.screenshot_points');
      expect(capture.coordinate_model.action_spaces).toEqual([
        expect.objectContaining({
          name: 'iphone.points',
          space_id: 'iphone.points',
          bounds: { width: 402, height: 874 },
        }),
      ]);
      expect(capture.diagnostics).toMatchObject({ attempts: 1, pair_retries: 0 });

      const metrics = await env.adapter.metrics(
        { session_id: session.session_id, items: ['battery_pct'] } as never,
        env.ctx,
      );
      expect(metrics.items).toEqual([]);
      expect(metrics.unavailable).toEqual(['battery_pct', 'app.mem_bytes', 'app.cpu_pct']);
      const health = await env.adapter.health(session, env.ctx);
      expect(health).toMatchObject({ available: true, connected: true, detail: 'ready' });
    } finally {
      await env.cleanup();
    }
  });

  it('非配对快速采集保持 image/structure 可选且在配对哈希变化时重试并通过', async () => {
    const env = await openEnv(['--churn-call=3']);
    try {
      const { session } = await openSession(env);
      const fast = await env.adapter.capture(captureRequest(session, 1, false), env.ctx);
      expect(fast.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
      expect(fast.image).not.toBeNull();
      expect(fast.structure).not.toBeNull();

      const imageOnly = await env.adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-1',
          seq: 2,
          need: { image: true, structure: false, pair: false },
          quiet_ms: 0,
        },
        env.ctx,
      );
      expect(imageOnly.image).not.toBeNull();
      expect(imageOnly.structure).toBeNull();

      const structureOnly = await env.adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-1',
          seq: 3,
          need: { image: false, structure: true, pair: false },
          quiet_ms: 0,
        },
        env.ctx,
      );
      expect(structureOnly.image).toBeNull();
      expect(structureOnly.structure).not.toBeNull();

      // 前两次非配对 list_elements 已消耗 call 1/2，因此把配对抖动放到第 4 次调用：
      // pre=4（默认）、delivered=5（默认）、post=6（变更）→ 失败一轮后重新完整三读并验证。
      const churned = await env.adapter.capture(captureRequest(session, 4), env.ctx);
      expect(churned.pair).toMatchObject({
        kind: 'verified',
        verifier: 'iphone-control-redump',
      });
      expect(churned.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    } finally {
      await env.cleanup();
    }
  });

  it('配对窗口内树突变会重试一次；truncated 树永远不会标记为 verified', async () => {
    const churned = await openEnv(['--churn-call=3']);
    try {
      const { session } = await openSession(churned);
      const capture = await churned.adapter.capture(captureRequest(session, 1), churned.ctx);
      expect(capture.pair.kind).toBe('verified');
      expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
      const elementCalls = (await churned.calls()).filter((call) => call.name === 'iphone_list_elements');
      expect(elementCalls).toHaveLength(6);
    } finally {
      await churned.cleanup();
    }

    const truncated = await openEnv(['--truncated']);
    try {
      const { session } = await openSession(truncated);
      const capture = await truncated.adapter.capture(captureRequest(session, 1), truncated.ctx);
      expect(capture.structure?.truncated).toEqual({ nodes: true });
      expect(capture.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
      expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    } finally {
      await truncated.cleanup();
    }
  });

  it('点/元素点击、滑动、文本输入与按键按截图几何映射为真实 iphone-control 工具参数', async () => {
    const env = await openEnv(['--width=804', '--height=1748', '--point-width=402', '--point-height=874']);
    try {
      const { target, session } = await openSession(env);
      const capture = await env.adapter.capture(captureRequest(session, 1), env.ctx);
      const digest = capture.coordinate_model.geometry_digest;
      expect(capture.coordinate_model.capture_space).toMatchObject({ width: 804, height: 1748 });
      expect(capture.coordinate_model.action_spaces[0]!.capture_to_action).toEqual({
        a: 0.5,
        b: 0,
        c: 0,
        d: 0.5,
        e: 0,
        f: 0,
      });
      const login = nodeById(capture, 'login-btn');
      // 元素中心 point(120,200) 在 2x 截图中为 capture(240,400)。
      expect(login.bounds).toEqual({ x: 140, y: 356, w: 200, h: 88 });

      const pointOutcome = await env.adapter.act(
        makeCmd(target, session, 'click', pointTarget(240, 400, digest), {}),
        env.ctx,
      );
      expect(pointOutcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });

      const elementOutcome = await env.adapter.act(
        makeCmd(target, session, 'click', elementTarget(login, digest), { count: 2 }),
        env.ctx,
      );
      expect(elementOutcome).toEqual({ outcome: 'applied', detail: { count: 2, pointer: 'touch' } });

      const swipeOutcome = await env.adapter.act(
        makeCmd(
          target,
          session,
          'swipe',
          { kind: 'focus', geometry_digest: digest },
          { from: { x: 100, y: 600 }, to: { x: 300, y: 1400 }, duration_ms: 600 },
        ),
        env.ctx,
      );
      expect(swipeOutcome).toEqual({ outcome: 'applied', detail: { duration_ms: 600, pointer: 'touch' } });

      const username = nodeById(capture, 'username');
      const inputOutcome = await env.adapter.act(
        makeCmd(target, session, 'input', elementTarget(username, digest), { text: 'hello' }),
        env.ctx,
      );
      expect(inputOutcome).toEqual({ outcome: 'applied', detail: { text_length: 5 } });

      const setOutcome = await env.adapter.act(
        makeCmd(target, session, 'set_text', elementTarget(username, digest), { text: '替换文本' }),
        env.ctx,
      );
      expect(setOutcome).toEqual({ outcome: 'applied', detail: { text_length: 4 } });

      const calls = await env.calls();
      const taps = calls.filter((call) => call.name === 'iphone_tap');
      expect(taps.map((call) => call.args)).toEqual([
        { x: 120, y: 200, count: 1 },
        { x: 120, y: 200, count: 2 },
        { x: 200, y: 300, count: 1 },
        { x: 200, y: 300, count: 1 },
      ]);
      expect(calls.filter((call) => call.name === 'iphone_swipe').map((call) => call.args)).toEqual([
        { from_x: 50, from_y: 300, to_x: 150, to_y: 700, seconds: 0.6 },
      ]);
      expect(calls.filter((call) => call.name === 'iphone_type_text').map((call) => call.args)).toEqual([
        { text: 'hello', replace: false, submit: false, secret: true },
        { text: '替换文本', replace: true, submit: false, secret: true },
      ]);
    } finally {
      await env.cleanup();
    }
  });

  it('回车/音量/Home/launch 映射正确；不支持的动作与按键在派发前拒绝', async () => {
    const env = await openEnv();
    try {
      const { target, session } = await openSession(env);
      const capture = await env.adapter.capture(captureRequest(session, 1), env.ctx);
      const digest = capture.coordinate_model.geometry_digest;
      const emptyTarget: ActionCommandDispatch['target'] = { kind: 'focus', geometry_digest: digest };
      const cases: Array<[string, Record<string, unknown>, string, Record<string, unknown>, unknown]> = [
        [
          'key',
          { key: 'enter' },
          'iphone_type_text',
          { text: '', replace: false, submit: true, secret: true },
          { key: 'enter' },
        ],
        ['key', { key: 'volume_up' }, 'iphone_press_button', { button: 'volume_up' }, { key: 'volume_up' }],
        [
          'key',
          { key: 'volume_down' },
          'iphone_press_button',
          { button: 'volume_down' },
          { key: 'volume_down' },
        ],
        ['home', {}, 'iphone_press_button', { button: 'home' }, { button: 'home' }],
        [
          'launch',
          { package: 'com.example.app' },
          'iphone_launch_app',
          { app: 'com.example.app' },
          { package: 'com.example.app' },
        ],
      ];
      for (const [action, params, tool, args, detail] of cases) {
        const outcome = await env.adapter.act(makeCmd(target, session, action, emptyTarget, params), env.ctx);
        expect(outcome).toEqual({ outcome: 'applied', detail });
        const calls = await env.calls();
        expect(calls.at(-1)).toEqual({ name: tool, args });
      }

      const before = (await env.calls()).length;
      for (const [action, params] of [
        ['back', {}],
        ['install', { package: 'com.example.app' }],
        ['uninstall', { package: 'com.example.app' }],
        ['navigate', { url: 'https://example.com' }],
        ['switch_context', { frame_path: ['main'] }],
        ['key', { key: 'delete' }],
        ['key', { key: 'tab' }],
        ['key', { key: 'escape' }],
      ] as Array<[string, Record<string, unknown>]>) {
        const outcome = await env.adapter.act(makeCmd(target, session, action, emptyTarget, params), env.ctx);
        expect(outcome.outcome).toBe('not_applied');
        if (outcome.outcome === 'not_applied') {
          expect(outcome.error.code).toBe('CAPABILITY_UNSUPPORTED');
        }
      }
      expect((await env.calls()).length).toBe(before);
    } finally {
      await env.cleanup();
    }
  });

  it('写动作只派发一次：not_sent 判 not_applied、sent/unknown 判 unknown；读动作传输失败重连一次', async () => {
    const notSent = await openEnv(['--fail-mutation=not_sent', '--fail-mutation-tool=iphone_tap']);
    try {
      const { target, session } = await openSession(notSent);
      const capture = await notSent.adapter.capture(captureRequest(session, 1), notSent.ctx);
      const outcome = await notSent.adapter.act(
        makeCmd(target, session, 'click', pointTarget(10, 20, capture.coordinate_model.geometry_digest), {}),
        notSent.ctx,
      );
      expect(outcome.outcome).toBe('not_applied');
      expect((await notSent.calls()).filter((call) => call.name === 'iphone_tap')).toHaveLength(1);
    } finally {
      await notSent.cleanup();
    }

    const unknown = await openEnv(['--fail-mutation=unknown', '--fail-mutation-tool=iphone_tap']);
    try {
      const { target, session } = await openSession(unknown);
      const capture = await unknown.adapter.capture(captureRequest(session, 1), unknown.ctx);
      const outcome = await unknown.adapter.act(
        makeCmd(target, session, 'click', pointTarget(10, 20, capture.coordinate_model.geometry_digest), {}),
        unknown.ctx,
      );
      expect(outcome).toMatchObject({
        outcome: 'unknown',
        error: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'delivery_unknown' } },
      });
      expect((await unknown.calls()).filter((call) => call.name === 'iphone_tap')).toHaveLength(1);
    } finally {
      await unknown.cleanup();
    }

    const crashRoot = await mkdtemp(path.join(tmpdir(), 'dsh-iphone-control-crash-'));
    try {
      const marker = path.join(crashRoot, 'shot-crash.marker');
      const readCrash = await openEnv(['--crash-tool=iphone_screenshot', `--crash-marker=${marker}`]);
      try {
        const { session } = await openSession(readCrash);
        const capture = await readCrash.adapter.capture(captureRequest(session, 1), readCrash.ctx);
        expect(capture.pair.kind).toBe('verified');
        const shots = (await readCrash.calls()).filter((call) => call.name === 'iphone_screenshot');
        expect(shots.length).toBeGreaterThanOrEqual(3);
      } finally {
        await readCrash.cleanup();
      }
    } finally {
      await rm(crashRoot, { recursive: true, force: true });
    }

    const writeRoot = await mkdtemp(path.join(tmpdir(), 'dsh-iphone-control-write-crash-'));
    try {
      const marker = path.join(writeRoot, 'tap-crash.marker');
      const writeCrash = await openEnv(['--crash-tool=iphone_tap', `--crash-marker=${marker}`]);
      try {
        const { target, session } = await openSession(writeCrash);
        const capture = await writeCrash.adapter.capture(captureRequest(session, 1), writeCrash.ctx);
        const outcome = await writeCrash.adapter.act(
          makeCmd(
            target,
            session,
            'click',
            pointTarget(10, 20, capture.coordinate_model.geometry_digest),
            {},
          ),
          writeCrash.ctx,
        );
        expect(outcome).toMatchObject({
          outcome: 'unknown',
          error: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'dispatch_uncertain' } },
        });
        expect((await writeCrash.calls()).filter((call) => call.name === 'iphone_tap')).toHaveLength(1);
      } finally {
        await writeCrash.cleanup();
      }
    } finally {
      await rm(writeRoot, { recursive: true, force: true });
    }
  });

  it('多设备显式选择目标 UDID；同一通道只允许一个设备会话', async () => {
    const env = await openEnv(['--devices=2', `--udid=${UDID}`]);
    try {
      const targets = await env.adapter.listTargets(env.ctx);
      expect(targets).toHaveLength(2);
      const second = targets.find((entry) => entry.scope.serial === UDID_2)!;
      const session = await env.adapter.openSession(
        { target: second, session_id: 's-second', expected_scope: {} },
        env.ctx,
      );
      expect(session.target_id).toBe(second.target_id);
      const calls = await env.calls();
      expect(calls.find((call) => call.name === 'iphone_select_device')?.args).toEqual({
        device: UDID_2,
      });
      const first = targets.find((entry) => entry.scope.serial === UDID)!;
      await expect(
        env.adapter.openSession({ target: first, session_id: 's-first', expected_scope: {} }, env.ctx),
      ).rejects.toMatchObject({
        safe: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'single_device_channel' } },
      });
    } finally {
      await env.cleanup();
    }
  });

  it('通过本地运行时与引擎完成发现、安全绑定、只读查询、点击与优雅关闭', async () => {
    const env = await openEnv();
    let runtime: Awaited<ReturnType<typeof createLocalRuntime>> | null = null;
    try {
      runtime = await createLocalRuntime(env.config, {
        workspace_root: env.root,
        data_dir: path.join(env.root, 'data'),
        host: env.host,
        adapters: [env.adapter],
        dependencyOptions: fakeDependencyOptions,
      });
      const signal = new AbortController().signal;
      const discovery = await runtime.engine.discovery.listTargets(
        { transport: 'iphone-control' },
        'p1',
        signal,
      );
      expect(discovery.targets).toHaveLength(1);
      const targetId = discovery.targets[0]!.target_id;

      const attached = await runtime.engine.sessions.attach('p1', { target_id: targetId }, signal);
      expect(attached.state).toBe('active');
      // 唯一 iOS 白名单允许自动绑定 bundle；渠道目标无需把某个应用硬编码进发现结果。
      expect(runtime.engine.core.runtimes.get(targetId)?.target.scope.package).toBe('com.example.app');

      const state = await runtime.engine.observation.state(
        'p1',
        { target_id: targetId, mode: 'static', timeout_ms: 8_000, include_tree: true },
        signal,
      );
      expect(state.observation).toBe('static');
      expect(JSON.stringify(state)).not.toContain('p@ssw0rd');
      const list = await runtime.engine.observation.query(
        'p1',
        { target_id: targetId, by: { type: 'id', value: 'username' } },
        signal,
      );
      expect(list.total).toBe(1);

      const lease = await runtime.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, mode: 'exclusive', ttl_ms: 30_000 },
        signal,
      );
      const outcome = await runtime.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: lease.lease_id as string,
          cmd_id: 'iphone-control-engine-click',
          action: 'click',
          by: { type: 'id', value: 'login-btn' },
          wait: { stable: true, quiet_ms: 50, timeout_ms: 5_000 },
        },
        signal,
      );
      expect(outcome.status).toBe('applied');
      expect((outcome.post_wait as { timed_out?: boolean } | undefined)?.timed_out).toBe(false);
      const tap = (await env.calls()).filter((call) => call.name === 'iphone_tap').at(-1);
      // 804x1748 截图 → 402x874 point：元素中心 (240,400) capture px 映射为 (120,200)。
      expect(tap?.args).toMatchObject({ x: 120, y: 200, count: 1 });
      await runtime.engine.leases.lease(
        'p1',
        { action: 'release', target_id: targetId, lease_id: lease.lease_id as string },
        signal,
      );
      await runtime.engine.sessions.detach('p1', { target_id: targetId }, signal);
    } finally {
      if (runtime) await runtime.close();
      await env.cleanup();
    }
  });
});
