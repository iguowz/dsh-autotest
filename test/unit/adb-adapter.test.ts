import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/config/validate-config.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';
import { AutomationError } from '../../src/contracts/errors.js';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import type {
  ActionCommandDispatch,
  AdapterActOutcome,
  AdapterSession,
  CaptureRequest,
  OperationContext,
  RawNode,
  RawStructure,
} from '../../src/contracts/raw.js';
import type { TargetDescriptor } from '../../src/contracts/types.js';
import type {
  Clock,
  HttpResponse,
  LoggerPort,
  ProcessHandle,
  ProcessPort,
  TimerHandle,
} from '../../src/ports/core.js';
import { createOperationContext } from '../../src/core/async.js';
import { jcs, sha256, sha256Hex, sha256Jcs } from '../../src/core/canonical.js';
import { encodeJpeg, encodePng } from '../../src/core/image-codec.js';
import { humanizeClickPoint, humanizeSeed } from '../../src/core/humanize.js';
import { Redactor } from '../../src/core/redactor.js';
import {
  ADB_ADAPTER_ID,
  AdbAdapter,
  createAdbAdapter,
  parseAdbDevices,
  parseUiAutomatorXml,
  readApkManifestPackage,
  type AdbDeviceRecord,
} from '../../src/adapters/adb/index.js';

const SERIAL = 'R58M123ABC';
const APP = 'com.example.app';
const ACTIVITY = 'com.example.app/.MainActivity';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

class TestClock implements Clock {
  mono = 0;
  wallBase = 1_700_000_000_000;

  mono_now_ms(): number {
    return this.mono;
  }

  wall_now_ms(): number {
    return this.wallBase + this.mono;
  }

  setTimeout(_callback: () => void, _delay_ms: number): TimerHandle {
    return { cancel: () => undefined };
  }

  advance(ms: number): void {
    this.mono += ms;
  }
}

interface ScriptResult {
  stdout?: string | Uint8Array;
  stderr?: string;
  code?: number;
  hang?: boolean;
  spawnError?: Error;
  tag?: string;
}

type ScriptHandler = (rest: string[], full: string[]) => ScriptResult | Promise<ScriptResult>;

class ScriptedHandle implements ProcessHandle {
  readonly pid: number;
  readonly owned = true as const;
  readonly stdout?: AsyncIterable<Uint8Array>;
  readonly stderr?: AsyncIterable<Uint8Array>;
  readonly tag: string;
  killed = false;
  private killResolvers: Array<() => void> = [];
  private readonly result: ScriptResult;

  constructor(
    result: ScriptResult,
    private readonly port: ScriptedProcessPort,
  ) {
    this.result = result;
    this.pid = port.nextPid++;
    this.tag = result.tag ?? '';
    if (result.hang) {
      // 挂起型句柄：stdout/stderr 仅在 killTree 之后才结束，用于验证取消/超时/释放。
      const hangIterable = (): AsyncIterable<Uint8Array> => ({
        [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
          next: async (): Promise<IteratorResult<Uint8Array>> => {
            await this.waitForKill();
            return { done: true, value: undefined };
          },
        }),
      });
      this.stdout = hangIterable();
      this.stderr = hangIterable();
    } else {
      this.stdout = chunkIterable(result.stdout);
      this.stderr = chunkIterable(result.stderr ?? '');
    }
  }

  private waitForKill(): Promise<void> {
    if (this.killed) return Promise.resolve();
    return new Promise((resolve) => this.killResolvers.push(resolve));
  }

  async killTree(_signal?: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    this.killed = true;
    for (const resolve of this.killResolvers.splice(0)) resolve();
  }

  async waitExit(
    _timeout_ms: number,
  ): Promise<{ exited: boolean; code: number | null; signal: string | null }> {
    if (this.result.hang) {
      await this.waitForKill();
      return { exited: true, code: null, signal: 'SIGKILL' };
    }
    return { exited: true, code: this.result.code ?? 0, signal: null };
  }
}

async function* chunkIterable(source: string | Uint8Array | undefined): AsyncGenerator<Uint8Array> {
  if (source === undefined) return;
  if (source instanceof Uint8Array) {
    // 分块模拟真实流；二进制 PNG 跨多个 chunk 也必须无损拼接。
    if (source.byteLength > 64) {
      const mid = Math.floor(source.byteLength / 2);
      yield source.slice(0, mid);
      yield source.slice(mid);
    } else {
      yield source.slice();
    }
    return;
  }
  yield new TextEncoder().encode(source);
}

interface HandlerEntry {
  pattern: RegExp | string;
  handler: ScriptHandler;
}

interface RecordedHttp {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
  timeout_ms: number;
}

class ScriptedProcessPort implements ProcessPort {
  readonly calls: string[][] = [];
  readonly specs: Array<{
    command: string;
    args: string[];
    stdin?: string;
    stdout?: string;
    stderr?: string;
  }> = [];
  readonly handles: ScriptedHandle[] = [];
  readonly httpCalls: RecordedHttp[] = [];
  nextPid = 4000;
  private handlers: HandlerEntry[] = [];
  private httpHandler:
    | ((
        req: RecordedHttp & { signal: AbortSignal; body?: Uint8Array },
      ) => Promise<HttpResponse> | HttpResponse)
    | null = null;

  on(pattern: RegExp | string, handler: ScriptHandler): void {
    this.handlers.push({ pattern, handler });
  }

  onHttp(
    handler: (
      req: RecordedHttp & { signal: AbortSignal; body?: Uint8Array },
    ) => Promise<HttpResponse> | HttpResponse,
  ): void {
    this.httpHandler = handler;
  }

  async spawnOwned(spec: {
    command: string;
    args: string[];
    stdin?: 'ignore' | 'pipe';
    stdout?: 'pipe' | 'ignore';
    stderr?: 'pipe' | 'ignore';
  }): Promise<ProcessHandle> {
    const args = [...spec.args];
    this.calls.push(args);
    this.specs.push({
      command: spec.command,
      args,
      ...(spec.stdin ? { stdin: spec.stdin } : {}),
      ...(spec.stdout ? { stdout: spec.stdout } : {}),
      ...(spec.stderr ? { stderr: spec.stderr } : {}),
    });
    const rest = args[0] === '-s' && args.length >= 2 ? args.slice(2) : args;
    const joined = rest.join(' ');
    for (let i = this.handlers.length - 1; i >= 0; i -= 1) {
      const entry = this.handlers[i]!;
      const matched =
        typeof entry.pattern === 'string' ? entry.pattern === joined : entry.pattern.test(joined);
      if (!matched) continue;
      const result = await entry.handler(rest, args);
      if (result.spawnError) throw result.spawnError;
      const handle = new ScriptedHandle(result, this);
      this.handles.push(handle);
      return handle;
    }
    throw new Error(`unexpected adb command in test fake: ${joined}`);
  }

  async httpFetch(req: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal: AbortSignal;
    timeout_ms: number;
  }): Promise<HttpResponse> {
    const recorded: RecordedHttp = {
      url: req.url,
      method: req.method,
      headers: { ...(req.headers ?? {}) },
      bodyText: req.body
        ? Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength).toString('utf8')
        : '',
      timeout_ms: req.timeout_ms,
    };
    this.httpCalls.push(recorded);
    if (!this.httpHandler) throw new Error('unexpected httpFetch in test fake');
    return await this.httpHandler({
      ...recorded,
      signal: req.signal,
      ...(req.body ? { body: req.body } : {}),
    });
  }
}

function jsonResponse(status: number, value: unknown): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(value)),
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface ScreenState {
  baseWidth: number;
  baseHeight: number;
  quarter: 0 | 1 | 2 | 3;
  activity: string;
  xml: string;
  devices: string;
  png: Uint8Array | null;
}

function effectiveDims(screen: { baseWidth: number; baseHeight: number; quarter: number }): {
  width: number;
  height: number;
} {
  const swapped = screen.quarter % 2 === 1;
  return swapped
    ? { width: screen.baseHeight, height: screen.baseWidth }
    : { width: screen.baseWidth, height: screen.baseHeight };
}

function rotationOf(screen: { quarter: number }): 0 | 90 | 180 | 270 {
  return ((screen.quarter % 4) * 90) as 0 | 90 | 180 | 270;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function nodeXml(attrs: Record<string, string | number | boolean | undefined>): string {
  const merged: Record<string, string | number | boolean> = {
    index: '0',
    text: '',
    'resource-id': '',
    class: 'android.widget.FrameLayout',
    package: APP,
    'content-desc': '',
    checkable: 'false',
    checked: 'false',
    clickable: 'false',
    enabled: 'true',
    focusable: 'false',
    focused: 'false',
    scrollable: 'false',
    'long-clickable': 'false',
    password: 'false',
    selected: 'false',
    'visible-to-user': 'true',
    bounds: '[0,0][108,240]',
  };
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const rendered = Object.entries(merged)
    .map(([key, value]) => `${key}="${escapeXmlAttr(String(value))}"`)
    .join(' ');
  return `<node ${rendered} />`;
}

function uiXml(nodes: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?><hierarchy rotation="0">${nodes.join('')}</hierarchy>`;
}

function rootNode(
  width: number,
  height: number,
  extra: Record<string, string | number | boolean | undefined> = {},
): string {
  return nodeXml({ class: 'android.widget.FrameLayout', bounds: `[0,0][${width},${height}]`, ...extra });
}

function buttonNode(overrides: Record<string, string | number | boolean | undefined> = {}): string {
  return nodeXml({
    index: '1',
    text: '登录',
    'resource-id': 'com.example.app:id/login',
    class: 'android.widget.Button',
    clickable: 'true',
    focusable: 'true',
    'content-desc': '登录按钮',
    bounds: '[10,20][90,60]',
    ...overrides,
  });
}

function usernameNode(overrides: Record<string, string | number | boolean | undefined> = {}): string {
  return nodeXml({
    index: '2',
    text: 'old',
    'resource-id': 'com.example.app:id/username',
    class: 'android.widget.EditText',
    clickable: 'true',
    focusable: 'true',
    bounds: '[10,80][90,110]',
    ...overrides,
  });
}

function passwordNode(overrides: Record<string, string | number | boolean | undefined> = {}): string {
  return nodeXml({
    index: '3',
    text: 'secret',
    'resource-id': 'com.example.app:id/password',
    class: 'android.widget.EditText',
    clickable: 'true',
    focusable: 'true',
    password: 'true',
    bounds: '[10,120][90,150]',
    ...overrides,
  });
}

function titleNode(overrides: Record<string, string | number | boolean | undefined> = {}): string {
  return nodeXml({
    index: '4',
    text: '欢迎 & 你好',
    'resource-id': 'com.example.app:id/title',
    class: 'android.widget.TextView',
    bounds: '[10,160][100,180]',
    ...overrides,
  });
}

function defaultXml(width: number, height: number): string {
  // 真实 uiautomator 输出：hierarchy > 根 node > 子 node（嵌套层级）。
  const inner = [buttonNode(), usernameNode(), passwordNode(), titleNode()].join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${APP}" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[0,0][${width},${height}]">${inner}</node></hierarchy>`;
}

const READY_DEVICES = `List of devices attached\n${SERIAL}           device product:test model:Pixel_8 device:test transport_id:1\n`;

function makeScreen(opts: Partial<ScreenState> = {}): ScreenState {
  const baseWidth = opts.baseWidth ?? 108;
  const baseHeight = opts.baseHeight ?? 240;
  const quarter = opts.quarter ?? 0;
  const dims = effectiveDims({ baseWidth, baseHeight, quarter });
  return {
    baseWidth,
    baseHeight,
    quarter,
    activity: opts.activity ?? ACTIVITY,
    xml: opts.xml ?? defaultXml(dims.width, dims.height),
    devices: opts.devices ?? READY_DEVICES,
    png: opts.png ?? null,
  };
}

function pngFor(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 30;
    rgba[i + 1] = 120;
    rgba[i + 2] = 200;
    rgba[i + 3] = 255;
  }
  return encodePng(rgba, width, height);
}

function installDefaults(port: ScriptedProcessPort, screen: ScreenState): void {
  port.on(/^version$/, () => ({ stdout: 'Android Debug Bridge version 1.0.41\nVersion 34.0.5\n' }));
  port.on(/^devices -l$/, () => ({ stdout: screen.devices }));
  port.on(/^get-state$/, () => ({ stdout: 'device\n' }));
  port.on(/^shell wm size$/, () => ({ stdout: `Physical size: ${screen.baseWidth}x${screen.baseHeight}\n` }));
  port.on(/^shell dumpsys input$/, () => ({ stdout: `SurfaceOrientation: ${screen.quarter}\n` }));
  port.on(/^shell dumpsys activity activities$/, () => ({
    stdout: `  topResumedActivity=ActivityRecord{2 u0 ${screen.activity} t10}\n`,
  }));
  port.on(/^shell dumpsys window$/, () => ({ stdout: `  mCurrentFocus=Window{9 u0 ${screen.activity}}\n` }));
  port.on(/^shell uiautomator dump \/sdcard\//, () => ({
    stdout: 'UI hierchary dumped to: /sdcard/x.xml\n',
  }));
  port.on(/^exec-out cat \/sdcard\//, () => ({ stdout: screen.xml }));
  port.on(/^shell rm -f \/sdcard\//, () => ({ stdout: '' }));
  port.on(/^exec-out screencap -p$/, () => {
    const dims = effectiveDims(screen);
    if (screen.png === null) screen.png = pngFor(dims.width, dims.height);
    return { stdout: screen.png };
  });
  // 输入/启动类命令默认成功；测试通过后注册的 handler 覆盖这些默认值来模拟失败。
  port.on(/^shell input tap \d+ \d+$/, () => ({ stdout: '' }));
  port.on(/^shell input swipe /, () => ({ stdout: '' }));
  port.on(/^shell input text /, () => ({ stdout: '' }));
  port.on(/^shell input keyevent \d+$/, () => ({ stdout: '' }));
  port.on(/^shell am start -n /, () => ({
    stdout: 'Starting: Intent { cmp=com.example.app/.MainActivity }\nStatus: ok\n',
  }));
  port.on(/^shell monkey /, () => ({ stdout: 'Events injected: 1\n' }));
}

function makeConfig(
  overrides: {
    non_ascii_input?: 'none' | 'adb_keyboard' | 'appium_uiautomator2';
    timeout_ms?: number;
    max_image_bytes?: number;
    pair_max_span_ms?: number;
    screenrecord?: boolean;
    appium_url?: string;
    uiautomator2_resident?: boolean;
    humanize?: boolean;
  } = {},
): ResolvedConfig {
  const cfg = structuredClone(defaultConfig()) as ResolvedConfig;
  cfg.targets.android.non_ascii_input = overrides.non_ascii_input ?? 'none';
  cfg.targets.android.default_timeout_ms = overrides.timeout_ms ?? 1_500;
  cfg.targets.android.screenrecord = overrides.screenrecord ?? false;
  // 既有用例按纯 ADB 脚本校验命令序列；常驻 uiautomator2 快路径由专门用例显式开启。
  cfg.targets.android.uiautomator2_resident = overrides.uiautomator2_resident ?? false;
  // 既有用例断言精确坐标与直线 swipe；人工化行为由专门用例显式开启验证。
  cfg.humanize = overrides.humanize ?? false;
  if (overrides.appium_url !== undefined) cfg.targets.android.appium_url = overrides.appium_url;
  cfg.frame.max_image_bytes = overrides.max_image_bytes ?? 2_000_000;
  cfg.frame.pair_max_span_ms = overrides.pair_max_span_ms ?? 1_500;
  return cfg;
}

interface CtxBundle {
  ctx: OperationContext;
  controller: AbortController;
  dispose: () => void;
}

function ctxFor(
  clock: TestClock,
  opts: { timeout_ms?: number; externalSignal?: AbortSignal } = {},
): CtxBundle {
  const controller = new AbortController();
  const external = opts.externalSignal;
  let abortListener: (() => void) | null = null;
  if (external) {
    if (external.aborted) controller.abort();
    else {
      abortListener = () => controller.abort();
      external.addEventListener('abort', abortListener, { once: true });
    }
  }
  const bundle = createOperationContext({
    clock,
    ids: { next: () => 'req-test' },
    principal_id: 'test',
    timeout_ms: opts.timeout_ms ?? 120_000,
    signal: controller.signal,
    target_id: 'android-test',
    session_id: 's-1',
  });
  return {
    ctx: bundle.ctx,
    controller,
    dispose: () => {
      if (external && abortListener) external.removeEventListener('abort', abortListener);
      bundle.dispose();
    },
  };
}

function makeTarget(serial = SERIAL): TargetDescriptor {
  const targetId = `android-${sha256Hex(serial).slice(0, 12)}`;
  return {
    target_id: targetId,
    kind: 'android',
    transport: 'adb',
    status: 'ready',
    capabilities: [
      'screenshot',
      'ui_tree',
      'input',
      'gesture',
      'text_input',
      'key_events',
      'launch',
      'install',
      'uninstall',
      'foreground_app',
      'coordinate_transform',
      'metrics',
      'system_resources',
    ],
    scope: { serial, package: APP, app: APP },
    metadata: { package: APP },
  };
}

function geometryDigest(width: number, height: number, rotation: 0 | 90 | 180 | 270): string {
  return `sha256:${sha256Hex(jcs({ space: 'adb.screen_px', width, height, rotation, dpr: 1 }))}`;
}

interface Harness {
  clock: TestClock;
  port: ScriptedProcessPort;
  config: ResolvedConfig;
  screen: ScreenState;
  adapter: AdbAdapter;
  ops: CtxBundle;
  target: TargetDescriptor;
  session: AdapterSession;
}

async function setup(
  opts: {
    config?: Parameters<typeof makeConfig>[0];
    screen?: ScreenState;
    open?: boolean;
    timeout_ms?: number;
    logger?: LoggerPort;
    configurePort?: (port: ScriptedProcessPort, screen: ScreenState) => void;
  } = {},
): Promise<Harness> {
  const clock = new TestClock();
  const config = makeConfig(opts.config);
  const screen = opts.screen ?? makeScreen();
  const port = new ScriptedProcessPort();
  installDefaults(port, screen);
  opts.configurePort?.(port, screen);
  const adapter = new AdbAdapter({
    config,
    process: port,
    clock,
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  const ops = ctxFor(clock, { timeout_ms: opts.timeout_ms ?? 120_000 });
  const target = makeTarget();
  const session =
    opts.open === false
      ? ({
          adapter_id: ADB_ADAPTER_ID,
          target_id: target.target_id,
          session_id: 's-1',
          kind: 'android',
          opaque: {},
        } as AdapterSession)
      : await adapter.openSession({ target, session_id: 's-1', expected_scope: target.scope }, ops.ctx);
  return { clock, port, config, screen, adapter, ops, target, session };
}

function restCalls(port: ScriptedProcessPort, serial = SERIAL): string[][] {
  return port.calls.filter((args) => args[0] === '-s' && args[1] === serial).map((args) => args.slice(2));
}

function inputShellCalls(port: ScriptedProcessPort, serial = SERIAL): string[][] {
  return restCalls(port, serial).filter(
    (args) => args[0] === 'shell' && (args[1] === 'input' || args[1] === 'am' || args[1] === 'ime'),
  );
}

function tapCalls(port: ScriptedProcessPort): string[][] {
  return restCalls(port).filter((args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'tap');
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeCmd(
  h: Harness,
  partial: Partial<ActionCommandDispatch> & { action: ActionCommandDispatch['action'] },
): ActionCommandDispatch {
  const dims = effectiveDims(h.screen);
  const { action, ...overrides } = partial;
  return {
    cmd_id: 'cmd-0001',
    target_id: h.target.target_id,
    session_id: 's-1',
    epoch: 'ep-1',
    lease_id: 'lease-0001',
    fence: 1,
    target: { kind: 'none', frame_path: ['main'] },
    params: {},
    wait: { stable: false, quiet_ms: 0, timeout_ms: 100 },
    dispatch: { attempt: 1, dispatched_at_mono_ms: 0 },
    expected_geometry_digest: geometryDigest(dims.width, dims.height, rotationOf(h.screen)),
    ...overrides,
    action,
  };
}

function captureReq(overrides: Partial<CaptureRequest> = {}): CaptureRequest {
  return {
    session_id: 's-1',
    epoch: 'ep-1',
    seq: 1,
    need: { image: true, structure: true, pair: false },
    quiet_ms: 0,
    started_at_mono_ms: 0,
    ...overrides,
  };
}

// ===========================================================================
// probe / listTargets
// ===========================================================================

describe('AdbAdapter probe & listTargets', () => {
  it('probes adb and reports the documented capability matrix', async () => {
    const { adapter, ops, clock } = await setup({ open: false });
    const probe = await adapter.probe(ops.ctx);
    expect(probe.adapter_id).toBe(ADB_ADAPTER_ID);
    expect(probe.kind).toBe('android');
    expect(probe.available).toBe(true);
    // 适配器探测版本来自 PLUGIN_VERSION，跟随包版本升级而不是硬编码旧版本。
    expect(probe.adapter_version).toBe(PLUGIN_VERSION);
    expect(probe.probed_at_ms).toBe(clock.wall_now_ms());
    for (const cap of [
      'screenshot',
      'ui_tree',
      'input',
      'gesture',
      'text_input',
      'key_events',
      'launch',
      'install',
      'uninstall',
      'foreground_app',
      'coordinate_transform',
      'metrics',
      'system_resources',
    ]) {
      expect(probe.capabilities).toContain(cap);
    }
    for (const cap of [
      'set_text',
      'webview_cdp',
      'aria',
      'navigate',
      'frame_tree',
      'url',
      'with_origin',
      'perf_metrics',
      'screenrecord',
    ]) {
      expect(probe.capabilities).not.toContain(cap);
    }
    expect(probe.declared_limits?.max_image_pixels).toBe(8_294_400);
    expect(probe.unavailable_reason).toBeUndefined();
  });

  it('declares set_text and screenrecord only when configured', async () => {
    const h = await setup({ open: false, config: { non_ascii_input: 'adb_keyboard', screenrecord: true } });
    const probe = await h.adapter.probe(h.ops.ctx);
    expect(probe.available).toBe(true);
    expect(probe.capabilities).toContain('set_text');
    expect(probe.capabilities).toContain('text_input');
    expect(probe.capabilities).toContain('screenrecord');
    const h2 = await setup({ open: false, config: { non_ascii_input: 'appium_uiautomator2' } });
    expect((await h2.adapter.probe(h2.ops.ctx)).capabilities).toContain('set_text');
    expect((await h2.adapter.probe(h2.ops.ctx)).capabilities).not.toContain('screenrecord');
  });

  it('starts version and devices -l concurrently during probe', async () => {
    const h = await setup({ open: false });
    let started = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const arrive = (): void => {
      started += 1;
      if (started === 2) releaseBoth();
    };
    h.port.on(/^version$/, async () => {
      arrive();
      // 串行旧实现下 devices handler 不会启动：100ms 后返回失败，probe 必须
      // unavailable；并行实现下 devices 同时到达并立即放行，测试不会挂起。
      await Promise.race([bothStarted, new Promise<void>((resolve) => setTimeout(resolve, 100))]);
      return started === 2 ? { stdout: 'Android Debug Bridge version 1.0.41\n' } : { stdout: '', code: 1 };
    });
    h.port.on(/^devices -l$/, async () => {
      arrive();
      await bothStarted;
      return { stdout: 'List of devices attached\n' };
    });
    const probe = await h.adapter.probe(h.ops.ctx);
    expect(probe.available).toBe(true);
    expect(started).toBe(2);
  });

  it('maps adb version failure to unavailable without leaking stderr', async () => {
    const h = await setup({ open: false });
    h.port.on(/^version$/, () => ({
      stdout: '',
      stderr: 'SECRET_STDERR_TOKEN: command not found /secret/path',
      code: 1,
    }));
    const probe = await h.adapter.probe(h.ops.ctx);
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(JSON.stringify(probe)).not.toContain('SECRET_STDERR_TOKEN');
    expect(JSON.stringify(probe)).not.toContain('/secret/path');
    expect(probe.capabilities).toEqual([]);
  });

  it('treats probe timeout as unavailable', async () => {
    const h = await setup({ open: false, config: { timeout_ms: 40 } });
    h.port.on(/^version$/, () => ({ hang: true }));
    const probe = await h.adapter.probe(h.ops.ctx);
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.details?.reason).toBe('adb_timeout');
  });

  it('lists device / unauthorized / offline targets with stable opaque IDs and safe fields', async () => {
    const h = await setup({ open: false });
    const tcpSerial = '192.168.1.9:5555';
    const unauthSerial = 'EMU-UNAUTH';
    const offlineSerial = 'EMU-OFFLINE';
    h.port.on(/^devices -l$/, () => ({
      stdout: [
        'List of devices attached',
        '* daemon not running; starting now at tcp:5037',
        `${SERIAL}            device product:test model:Pixel_8 device:test transport_id:1`,
        `${tcpSerial}       device product:test model:Remote device:test transport_id:2`,
        `${unauthSerial}    unauthorized usb:1-2 transport_id:3`,
        `${offlineSerial}   offline transport_id:4`,
        '',
      ].join('\n'),
    }));
    h.port.on(/^shell dumpsys activity activities$/, (rest, full) => {
      if (full[1] === SERIAL) {
        return { stdout: `  mResumedActivity: ActivityRecord{1 u0 ${ACTIVITY} t1}\n` };
      }
      // TCP 设备：activity dump 无 resumed 信息，走 dumpsys window 降级。
      return { stdout: '  no resume info here\n' };
    });
    h.port.on(/^shell dumpsys window$/, (_rest, full) => {
      if (full[1] === tcpSerial) {
        return { stdout: '  mCurrentFocus=Window{3 u0 com.remote.app/com.remote.app.Home}\n' };
      }
      return { stdout: '\n' };
    });
    const targets = await h.adapter.listTargets(h.ops.ctx);
    expect(targets).toHaveLength(4);
    const bySerial = new Map(targets.map((t) => [t.scope.serial, t]));
    const usb = bySerial.get(SERIAL)!;
    expect(usb.target_id).toBe(`android-${sha256Hex(SERIAL).slice(0, 12)}`);
    expect(usb.kind).toBe('android');
    expect(usb.transport).toBe('adb');
    expect(usb.status).toBe('ready');
    expect(usb.display_name).toBe('Android 设备');
    expect(usb.endpoint_hint).toBe('USB');
    expect(usb.scope).toEqual({ serial: SERIAL, package: APP, app: APP });
    expect(usb.metadata).toEqual({ package: APP });
    expect(usb.capabilities).toContain('screenshot');
    expect(usb.unavailable_reason).toBeUndefined();

    const tcp = bySerial.get(tcpSerial)!;
    expect(tcp.status).toBe('ready');
    expect(tcp.endpoint_hint).toBe('tcp');
    expect(tcp.scope.package).toBe('com.remote.app');
    expect(tcp.metadata?.package).toBe('com.remote.app');
    expect(tcp.target_id).toBe(`android-${sha256Hex(tcpSerial).slice(0, 12)}`);

    const unauth = bySerial.get(unauthSerial)!;
    expect(unauth.status).toBe('unauthorized');
    expect(unauth.capabilities).toEqual([]);
    expect(unauth.unavailable_reason?.code).toBe('PERMISSION_DENIED');
    expect(unauth.unavailable_reason?.details?.reason).toBe('device_unauthorized');
    expect(unauth.scope).toEqual({ serial: unauthSerial });

    const offline = bySerial.get(offlineSerial)!;
    expect(offline.status).toBe('unavailable');
    expect(offline.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(offline.unavailable_reason?.details?.reason).toBe('device_unavailable');
    expect(offline.unavailable_reason?.details?.state).toBe('offline');
    // 不泄露 serial 到日志/discovery 之外的 display/endpoint 字段。
    expect(JSON.stringify(targets)).not.toContain('SECRET');
  });

  it('keeps the package empty instead of fabricating one when dumpsys parsing fails', async () => {
    const h = await setup({ open: false });
    h.port.on(/^shell dumpsys activity activities$/, () => ({ stdout: '  nothing useful\n' }));
    h.port.on(/^shell dumpsys window$/, () => ({ stdout: '  mCurrentFocus=null\n' }));
    const targets = await h.adapter.listTargets(h.ops.ctx);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.status).toBe('ready');
    expect(targets[0]!.scope.package).toBeUndefined();
    // 前台包解析失败时不能伪造 package；`adb devices -l` 的可信型号仍可保留。
    expect(targets[0]!.metadata?.package).toBeUndefined();
    expect(targets[0]!.metadata?.model).toBe('Pixel_8');
  });

  it('parseAdbDevices ignores daemon chatter and preserves serial/state/model', () => {
    const parsed: AdbDeviceRecord[] = parseAdbDevices(
      '* daemon started successfully\nList of devices attached\nabc\tdevice model:Pixel_7 transport_id:1\nxyz\toffline\n\n',
    );
    expect(parsed).toEqual([
      { serial: 'abc', state: 'device', model: 'Pixel_7' },
      { serial: 'xyz', state: 'offline' },
    ]);
  });

  it('createAdbAdapter uses injected host ports and exposes adapter identity', () => {
    const clock = new TestClock();
    const port = new ScriptedProcessPort();
    const adapter = createAdbAdapter(makeConfig(), { process: port, clock });
    expect(adapter).toBeInstanceOf(AdbAdapter);
    expect(adapter.adapter_id).toBe('android-adb');
    expect(adapter.kind).toBe('android');
    expect(adapter.transport).toBe('adb');
  });
});

// ===========================================================================
// UiAutomator XML parsing
// ===========================================================================

describe('parseUiAutomatorXml', () => {
  it('maps roles, bounds, visibility and raw text without pre-masking', () => {
    const parsed = parseUiAutomatorXml(defaultXml(108, 240));
    expect(parsed.truncated).toBe(false);
    expect(parsed.total_nodes).toBe(5);
    const [root, button, username, password, title] = parsed.nodes;
    expect(root!.bounds).toEqual({ x: 0, y: 0, w: 108, h: 240 });
    expect(root!.parent_id).toBeUndefined();
    expect(root!.role).toBe('framelayout');
    expect(button!.role).toBe('button');
    expect(button!.bounds).toEqual({ x: 10, y: 20, w: 80, h: 40 });
    expect(button!.bounds_local).toEqual({ x: 10, y: 20, w: 80, h: 40 });
    expect(button!.text).toBe('登录');
    expect(button!.name).toBe('登录按钮');
    expect(button!.accessibility_id).toBe('登录按钮');
    expect(button!.clickable).toBe(true);
    expect(button!.inputable).toBe(false);
    expect(button!.visible).toBe(true);
    expect(button!.locator).toEqual({ type: 'accessibility_id', value: '登录按钮' });
    expect(button!.xpath).toBe('/hierarchy/node[1]/node[1]');
    expect(button!.parent_id).toBe('n1');
    expect(button!.attributes?.class).toBe('android.widget.Button');
    // 密码原文保留在 RawNode（由 Redactor 脱敏），绝不进入 attributes。
    expect(password!.text).toBe('secret');
    expect(password!.sensitive).toBe(true);
    expect(password!.inputable).toBe(true);
    expect(password!.role).toBe('textbox');
    expect(JSON.stringify(password!.attributes)).not.toContain('secret');
    expect(JSON.stringify(password!.attributes)).not.toContain('password=');
    expect(Object.keys(password!.attributes ?? {})).not.toContain('text');
    expect(Object.keys(password!.attributes ?? {})).not.toContain('content-desc');
    expect(username!.sensitive).toBe(false);
    expect(username!.inputable).toBe(true);
    expect(username!.locator).toEqual({ type: 'id', value: 'com.example.app:id/username' });
    expect(title!.role).toBe('text');
    expect(title!.text).toBe('欢迎 & 你好');
    expect(title!.locator).toEqual({ type: 'id', value: 'com.example.app:id/title' });
    expect(title!.visible).toBe(true);
  });

  it('marks only text input controls as inputable while clickable containers stay clickable', () => {
    const xml = uiXml([
      rootNode(108, 240),
      nodeXml({
        class: 'android.view.ViewGroup',
        'content-desc': '登录，按钮',
        clickable: 'true',
        focusable: 'true',
        bounds: '[0,0][50,20]',
      }),
      nodeXml({
        class: 'android.widget.TextView',
        text: '标签',
        clickable: 'true',
        focusable: 'true',
        bounds: '[0,20][50,40]',
      }),
      nodeXml({
        class: 'android.widget.EditText',
        clickable: 'false',
        focusable: 'false',
        bounds: '[0,40][50,60]',
      }),
      nodeXml({ class: 'com.example.CustomEditText', bounds: '[0,60][50,80]' }),
      nodeXml({ class: 'Search', clickable: 'true', bounds: '[0,80][50,100]' }),
    ]);
    const nodes = parseUiAutomatorXml(xml).nodes;
    // 可点击但非文本控件的容器/文本不再被误判为可输入。
    expect(nodes[1]).toMatchObject({ role: 'viewgroup', clickable: true, inputable: false });
    expect(nodes[2]).toMatchObject({ role: 'text', clickable: true, inputable: false });
    // 文本输入控件即使没有 clickable/focusable 声明仍是输入目标。
    expect(nodes[3]).toMatchObject({ role: 'textbox', clickable: false, inputable: true });
    expect(nodes[4]).toMatchObject({ inputable: true });
    // HarmonyOS Search 组件归一化为 searchbox，可按输入控件处理。
    expect(nodes[5]).toMatchObject({ role: 'searchbox', inputable: true });
  });

  it('decodes XML entities and numeric entities in attributes', () => {
    // 直接写原始 XML，避免测试辅助函数对 & 二次转义。
    const xml =
      '<hierarchy><node class="android.widget.TextView" bounds="[0,0][10,10]" text="a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65; &#x42; &amp;lt;" /></hierarchy>';
    const parsed = parseUiAutomatorXml(xml);
    expect(parsed.nodes[0]!.text).toBe(`a & b <c> "d" 'e' A B &lt;`);
  });

  it('supports single-quoted attributes and self-closing tags', () => {
    const xml = `<hierarchy><node class='android.widget.Button' bounds='[5,6][15,26]' clickable='true' text='Go' resource-id='com.x:id/go' /></hierarchy>`;
    const parsed = parseUiAutomatorXml(xml);
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.nodes[0]!.bounds).toEqual({ x: 5, y: 6, w: 10, h: 20 });
    expect(parsed.nodes[0]!.clickable).toBe(true);
    expect(parsed.nodes[0]!.text).toBe('Go');
    expect(parsed.nodes[0]!.locator).toEqual({ type: 'id', value: 'com.x:id/go' });
  });

  it('assigns unique locators first and falls back to hierarchy xpath for duplicates', () => {
    const xml = uiXml([
      rootNode(100, 100),
      nodeXml({ 'resource-id': 'com.x:id/dup', text: 'A', clickable: 'true', bounds: '[0,0][10,10]' }),
      nodeXml({ 'resource-id': 'com.x:id/dup', text: 'B', clickable: 'true', bounds: '[10,0][20,10]' }),
      nodeXml({ 'resource-id': 'com.x:id/unique', text: 'C', clickable: 'true', bounds: '[20,0][30,10]' }),
      nodeXml({
        'content-desc': 'same-desc',
        'resource-id': 'com.x:id/one',
        text: 'D',
        bounds: '[0,10][10,20]',
      }),
      nodeXml({
        'content-desc': 'same-desc',
        'resource-id': 'com.x:id/two',
        text: 'E',
        bounds: '[10,10][20,20]',
      }),
      nodeXml({
        'content-desc': 'unique-desc',
        'resource-id': 'com.x:id/ignored',
        text: 'F',
        bounds: '[20,10][30,20]',
      }),
    ]);
    const nodes = parseUiAutomatorXml(xml).nodes;
    // 重复 resource-id：即使 accessibility 未设置，也回退 xpath。
    expect(nodes[1]!.locator).toEqual({ type: 'xpath', value: '/hierarchy/node[2]' });
    expect(nodes[2]!.locator).toEqual({ type: 'xpath', value: '/hierarchy/node[3]' });
    expect(nodes[3]!.locator).toEqual({ type: 'id', value: 'com.x:id/unique' });
    // 重复 content-desc 不唯一：回退到各自唯一的 resource-id。
    expect(nodes[4]!.accessibility_id).toBe('same-desc');
    expect(nodes[4]!.locator).toEqual({ type: 'id', value: 'com.x:id/one' });
    expect(nodes[5]!.locator).toEqual({ type: 'id', value: 'com.x:id/two' });
    // content-desc 唯一优先于 resource-id。
    expect(nodes[6]!.locator).toEqual({ type: 'accessibility_id', value: 'unique-desc' });
    // 所有节点 locator 唯一。
    const keys = nodes.map(
      (n) => `${n.locator?.type}:${n.locator?.type === 'xpath' ? n.locator.value : n.locator?.value}`,
    );
    expect(new Set(keys).size).toBe(nodes.length);
  });

  it('computes unique hierarchy xpaths for nested nodes and parent links', () => {
    const xml = `<hierarchy>
      <node class="android.widget.FrameLayout" bounds="[0,0][100,100]">
        <node class="android.widget.LinearLayout" bounds="[0,0][100,50]">
          <node class="android.widget.Button" bounds="[0,0][50,50]" clickable="true" resource-id="com.x:id/a" text="A" />
          <node class="android.widget.Button" bounds="[50,0][100,50]" clickable="true" resource-id="com.x:id/b" text="B" />
        </node>
        <node class="android.widget.TextView" bounds="[0,50][100,100]" text="tail" />
      </node>
    </hierarchy>`;
    const nodes = parseUiAutomatorXml(xml).nodes;
    expect(nodes.map((n) => n.xpath)).toEqual([
      '/hierarchy/node[1]',
      '/hierarchy/node[1]/node[1]',
      '/hierarchy/node[1]/node[1]/node[1]',
      '/hierarchy/node[1]/node[1]/node[2]',
      '/hierarchy/node[1]/node[2]',
    ]);
    expect(nodes.map((n) => n.node_id)).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
    expect(nodes.map((n) => n.parent_id)).toEqual([undefined, 'n1', 'n2', 'n2', 'n1']);
    expect(nodes[2]!.locator).toEqual({ type: 'id', value: 'com.x:id/a' });
  });

  it('detects sensitive EditText hints by resource-id or content-desc but not plain TextViews', () => {
    const xml = uiXml([
      rootNode(100, 100),
      nodeXml({
        class: 'android.widget.EditText',
        'resource-id': 'com.x:id/et_password',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({ class: 'android.widget.EditText', 'content-desc': '短信验证码', bounds: '[0,0][10,10]' }),
      nodeXml({
        class: 'android.widget.EditText',
        'resource-id': 'com.x:id/pin_code',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({
        class: 'android.widget.EditText',
        'resource-id': 'com.x:id/username',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({
        class: 'android.widget.TextView',
        'resource-id': 'com.x:id/password_hint',
        text: 'password',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({
        class: 'android.widget.EditText',
        password: 'true',
        'resource-id': 'com.x:id/plain',
        bounds: '[0,0][10,10]',
      }),
    ]);
    const nodes = parseUiAutomatorXml(xml).nodes;
    expect(nodes[1]!.sensitive).toBe(true);
    expect(nodes[2]!.sensitive).toBe(true);
    expect(nodes[3]!.sensitive).toBe(true);
    expect(nodes[4]!.sensitive).toBe(false);
    expect(nodes[5]!.sensitive).toBe(false);
    expect(nodes[6]!.sensitive).toBe(true);
  });

  it('parses visibility, enabled, checked, selected and focused flags', () => {
    const xml = uiXml([
      rootNode(100, 100),
      nodeXml({ text: 'x', bounds: '[0,0][10,10]', 'visible-to-user': 'false', enabled: 'false' }),
      nodeXml({ text: 'y', bounds: '[0,0][0,0]' }),
      nodeXml({
        checkable: 'true',
        checked: 'true',
        selected: 'true',
        focused: 'true',
        clickable: 'true',
        focusable: 'true',
        class: 'android.widget.CheckBox',
        text: 'z',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({
        class: 'android.widget.Switch',
        checkable: 'true',
        checked: 'false',
        bounds: '[0,0][10,10]',
      }),
      nodeXml({ class: 'android.widget.RadioButton', bounds: '[0,0][10,10]' }),
    ]);
    const nodes = parseUiAutomatorXml(xml).nodes;
    expect(nodes[1]!.visible).toBe(false);
    expect(nodes[1]!.enabled).toBe(false);
    expect(nodes[2]!.visible).toBe(false);
    expect(nodes[3]!.visible).toBe(true);
    expect(nodes[3]!.clickable).toBe(true);
    expect(nodes[3]!.inputable).toBe(false);
    expect(nodes[3]!.checked).toBe(true);
    expect(nodes[3]!.selected).toBe(true);
    expect(nodes[3]!.focused).toBe(true);
    expect(nodes[3]!.role).toBe('checkbox');
    expect(nodes[4]!.role).toBe('switch');
    expect(nodes[4]!.checked).toBe(false);
    expect(nodes[5]!.role).toBe('radio');
  });

  it('rejects malformed XML, invalid roots, empty hierarchies and bad bounds', () => {
    expect(() => parseUiAutomatorXml('<hierarchy><node')).toThrowError(/无法解析/);
    expect(() => parseUiAutomatorXml('<hierarchy></hierarchy>')).toThrowError(/无法解析/);
    expect(() => parseUiAutomatorXml('<not-hierarchy></not-hierarchy>')).toThrowError(/无法解析/);
    expect(() => parseUiAutomatorXml('<hierarchy></hierarchy>')).toThrowError(/无法解析/);
    expect(() => parseUiAutomatorXml('<hierarchy><node class="a" bounds="oops" /></hierarchy>')).toThrowError(
      /无法解析/,
    );
    expect(() => parseUiAutomatorXml('<hierarchy><node class="a" /></hierarchy>')).toThrowError(/无法解析/);
    expect(() => parseUiAutomatorXml('not xml at all')).toThrowError(/无法解析/);
  });

  it('marks truncation when max_nodes is exceeded and keeps raw_sha256 over the XML', () => {
    const many = [rootNode(100, 100)];
    for (let i = 0; i < 5; i += 1) many.push(nodeXml({ text: `t${i}`, bounds: `[0,${i}][10,${i + 1}]` }));
    const xml = uiXml(many);
    const parsed = parseUiAutomatorXml(xml, { max_nodes: 3 });
    expect(parsed.nodes).toHaveLength(3);
    expect(parsed.total_nodes).toBe(6);
    expect(parsed.truncated).toBe(true);
  });
});

async function expectAutomationError(promise: Promise<unknown>, code: string): Promise<AutomationError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AutomationError);
  const err = caught as AutomationError;
  expect(err.safe.code).toBe(code);
  return err;
}

function fakePngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// ===========================================================================
// capture
// ===========================================================================

describe('AdbAdapter capture', () => {
  it('captures PNG bytes plus parsed uiautomator structure and identity coordinate model', async () => {
    const h = await setup();
    const raw = await h.adapter.capture(captureReq(), h.ops.ctx);
    expect(raw.session_id).toBe('s-1');
    expect(raw.epoch).toBe('ep-1');
    expect(raw.seq).toBe(1);
    expect(raw.image).not.toBeNull();
    expect(raw.image!.mime).toBe('image/png');
    expect(raw.image!.width).toBe(108);
    expect(raw.image!.height).toBe(240);
    expect(raw.image!.capture_seq).toBe(1);
    expect(raw.image!.bytes).toEqual(h.screen.png);
    expect(raw.image!.sha256).toBe(sha256(h.screen.png!));
    expect(raw.image!.bytes[0]).toBe(0x89);
    expect(raw.structure).not.toBeNull();
    const structure = raw.structure!;
    expect(structure.backend).toBe('uiautomator');
    expect(structure.structure_schema_version).toBe('1');
    expect(structure.capture_seq).toBe(1);
    expect(structure.nodes).toHaveLength(5);
    expect(structure.frames).toEqual([{ frame_path: ['main'], bounds: { x: 0, y: 0, w: 108, h: 240 } }]);
    expect(structure.facts).toEqual({ foreground_app: APP, orientation: 0, device_pixel_ratio: 1 });
    expect(structure.raw_sha256).toBe(sha256(h.screen.xml));
    expect(raw.image!.space.space_id).toBe('adb.screen_px');
    expect(raw.image!.space.geometry_digest).toBe(geometryDigest(108, 240, 0));

    const model = raw.coordinate_model;
    expect(model.epoch).toBe('ep-1');
    expect(model.frame_path).toEqual(['main']);
    expect(model.capture_space).toMatchObject({
      space_id: 'adb.screen_px',
      unit: 'px',
      origin: 'top_left',
      width: 108,
      height: 240,
      device_pixel_ratio: 1,
      rotation: 0,
      epoch: 'ep-1',
      geometry_digest: geometryDigest(108, 240, 0),
    });
    expect(model.geometry_digest).toBe(geometryDigest(108, 240, 0));
    expect(model.local_space).toEqual({ space_id: 'adb.local_px', unit: 'px', frame_path: ['main'] });
    expect(model.local_to_capture).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(model.capture_to_local).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(model.action_spaces).toEqual([
      {
        name: 'adb.touch',
        space_id: 'adb.touch',
        capture_to_action: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        bounds: { width: 108, height: 240 },
      },
    ]);
    expect(model.model_id).toBe(`adb-cm-${geometryDigest(108, 240, 0).slice(7, 23)}`);
    expect(model.model_id).not.toContain(SERIAL);
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(raw.diagnostics).toEqual({ adapter_ms: expect.any(Number), attempts: 1, pair_retries: 0 });
    // dump → cat → rm 清理，全程 owned 瞬态进程。
    const calls = restCalls(h.port).map((args) => args.join(' '));
    expect(calls.some((c) => c.startsWith('shell uiautomator dump /sdcard/dsh_autotest_'))).toBe(true);
    expect(calls.some((c) => c.startsWith('exec-out cat /sdcard/dsh_autotest_'))).toBe(true);
    expect(calls.some((c) => c.startsWith('shell rm -f /sdcard/dsh_autotest_'))).toBe(true);
    // 所有 spawn 都使用 argv 数组且 stdin ignore。
    for (const spec of h.port.specs) {
      expect(spec.command).toBe('adb');
      expect(spec.stdin).toBe('ignore');
    }
  });

  it('overlaps the screenshot with the first UI dump while keeping the pre-token boundary', async () => {
    const h = await setup();
    let started = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    // 两条命令都必须先启动才能放行：若实现退回串行顺序，等待屏障会超时。
    const barrier = async (): Promise<void> => {
      started += 1;
      if (started === 2) releaseBoth();
      await bothStarted;
    };
    h.port.on(/^exec-out screencap -p$/, async () => {
      await barrier();
      if (h.screen.png === null) h.screen.png = pngFor(108, 240);
      return { stdout: h.screen.png };
    });
    h.port.on(/^shell sh -c /, async () => {
      await barrier();
      return { stdout: h.screen.xml };
    });
    const raw = await h.adapter.capture(captureReq(), h.ops.ctx);
    expect(started).toBe(2);
    expect(raw.image).not.toBeNull();
    expect(raw.structure).not.toBeNull();
    expect(raw.structure!.nodes.length).toBeGreaterThan(0);
    await h.adapter.dispose();
  });

  it('verifies pairing via uiautomator redump and returns matching raw fingerprints', async () => {
    const h = await setup();
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.image).not.toBeNull();
    expect(raw.structure).not.toBeNull();
    const proof = raw.pair;
    expect(proof.kind).toBe('verified');
    if (proof.kind !== 'verified') throw new Error('expected verified proof');
    expect(proof.verifier).toBe('uiautomator-redump');
    expect(proof.pre_token.length).toBeGreaterThan(0);
    expect(proof.pre_token).toBe(proof.post_token);
    const expectedFp = new Redactor({ policyVersion: 'raw-v1' }).rawFingerprint(raw.structure!);
    expect(proof.pre_raw_fingerprint).toBe(expectedFp);
    expect(proof.post_raw_fingerprint).toBe(expectedFp);
    expect(proof.delivered_raw_fingerprint).toBe(expectedFp);
    expect(proof.span_ms).toBeGreaterThanOrEqual(0);
    expect(proof.span_ms).toBeLessThanOrEqual(1500);
    expect(proof.pre_token).not.toContain(SERIAL);
    expect(raw.image!.capture_seq).toBe(1);
    expect(raw.structure!.capture_seq).toBe(1);
    const calls = restCalls(h.port).map((args) => args.join(' '));
    expect(calls.filter((c) => c.startsWith('shell uiautomator dump '))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith('exec-out cat '))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith('shell rm -f '))).toHaveLength(2);
  });

  it('uses the single-roundtrip combined XML command when supported and skips legacy dump/cat', async () => {
    const h = await setup();
    h.port.on(/^shell sh -c /, () => ({ stdout: h.screen.xml }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.pair.kind).toBe('verified');
    expect(raw.structure?.nodes.length).toBeGreaterThan(0);
    const calls = restCalls(h.port).map((args) => args.join(' '));
    const combined = calls.filter((c) => c.startsWith('shell sh -c '));
    expect(combined).toHaveLength(2);
    expect(combined[0]).toContain('rm -f /sdcard/dsh_autotest_');
    expect(combined[0]).toContain('uiautomator dump /sdcard/dsh_autotest_');
    expect(combined[0]).toContain('cat /sdcard/dsh_autotest_');
    expect(calls.some((c) => c.startsWith('shell uiautomator dump '))).toBe(false);
    expect(calls.some((c) => c.startsWith('exec-out cat '))).toBe(false);
    // 快速路径命令已自行 rm -f；成功时 finally 不应再发额外 cleanup 往返。
    expect(calls.filter((c) => c.startsWith('shell rm -f '))).toHaveLength(0);
  });

  it('falls back to the legacy dump/cat path when combined XML output is not a valid document', async () => {
    const h = await setup();
    let combinedCalls = 0;
    h.port.on(/^shell sh -c /, () => {
      combinedCalls += 1;
      return { stdout: combinedCalls === 1 ? 'ERROR: could not get idle state' : h.screen.xml };
    });
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.pair.kind).toBe('verified');
    const calls = restCalls(h.port).map((args) => args.join(' '));
    expect(combinedCalls).toBe(2);
    // The first redump falls back to legacy commands; the second uses the valid combined document.
    expect(calls.filter((c) => c.startsWith('shell uiautomator dump '))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('exec-out cat '))).toHaveLength(1);
  });

  it('reports hash_changed when the second redump differs', async () => {
    const h = await setup();
    let catCount = 0;
    h.port.on(/^exec-out cat \/sdcard\//, () => {
      catCount += 1;
      return { stdout: catCount === 1 ? h.screen.xml : h.screen.xml.replace('text="old"', 'text="changed"') };
    });
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'hash_changed' });
    expect(catCount).toBe(2);
  });

  it('reports token_changed when the foreground activity changes between dumps', async () => {
    const h = await setup();
    let activityCount = 0;
    h.port.on(/^shell dumpsys activity activities$/, () => {
      activityCount += 1;
      const component = activityCount === 1 ? ACTIVITY : 'com.example.app/.SecondActivity';
      return { stdout: `  mResumedActivity: ActivityRecord{1 u0 ${component} t1}\n` };
    });
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'token_changed' });
  });

  it('reports span_exceeded when redump verification exceeds pair_max_span_ms', async () => {
    const h = await setup();
    let catCount = 0;
    h.port.on(/^exec-out cat \/sdcard\//, () => {
      catCount += 1;
      if (catCount === 1) h.clock.advance(2_000);
      return { stdout: h.screen.xml };
    });
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'span_exceeded' });
    expect(catCount).toBe(2);
  });

  it('returns image only with unverified proof when the structure dump fails', async () => {
    const h = await setup();
    h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({ stdout: 'ERROR: could not get idle state.\n' }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.image).not.toBeNull();
    expect(raw.structure).toBeNull();
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
  });

  it('falls back to dumpsys view hierarchy when uiautomator dump reports idle failure', async () => {
    const h = await setup();
    const dumpsysTop = [
      'TASK 1:com.example.app id=1 userId=0',
      `  ACTIVITY ${h.screen.activity} 123 pid=1 userId=0`,
      '      View Hierarchy:',
      '        com.android.internal.policy.DecorView{abc V.E...... R.....ID 0,0-108,240}',
      '          android.widget.FrameLayout{def V.E...... ........ 0,0-108,240}',
      '            android.widget.Button{111 VFED..CL. ......ID 10,20-90,60 #7f010001 app:id/login}',
      '            com.example.app.CustomTextView{222 V.ED..... ........ 10,70-90,90 app:id/title}',
      '',
    ].join('\n');
    h.port.on(/^shell sh -c /, () => ({ stdout: 'ERROR: could not get idle state\n' }));
    h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
      stdout: 'ERROR: could not get idle state.\n',
      code: 1,
    }));
    h.port.on(/^shell dumpsys activity top$/, () => ({ stdout: dumpsysTop }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.structure).not.toBeNull();
    expect(raw.structure!.nodes.length).toBeGreaterThan(0);
    const resourceIds = raw
      .structure!.nodes.map((node) => node.resource_id)
      .filter((value): value is string => value !== undefined);
    expect(resourceIds).toContain('com.example.app:id/login');
    expect(raw.structure!.nodes.some((node) => node.clickable)).toBe(true);
    // 回退成功后同一前台在短时间窗口内直接复用 dumpsys 路径，不再重复等待 dump。
    const combinedBefore = restCalls(h.port).filter((args) => args[1] === 'sh' && args[2] === '-c').length;
    const second = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(second.structure).not.toBeNull();
    const combinedAfter = restCalls(h.port).filter((args) => args[1] === 'sh' && args[2] === '-c').length;
    expect(combinedAfter).toBe(combinedBefore);
  });

  it('accumulates relative dumpsys bounds, skips nested placeholder lines and filters gone subtrees', async () => {
    const h = await setup();
    const dumpsysTop = [
      'TASK 1:com.example.app id=1 userId=0',
      `  ACTIVITY ${h.screen.activity} 123 pid=1 userId=0`,
      '      View Hierarchy:',
      '        com.android.internal.policy.DecorView{abc V.E...... R.....ID 0,0-108,240}',
      '          android.widget.FrameLayout{def V.E...... ........ 0,100-108,240}',
      '            SimpleDraweeView{holder=DraweeHolder{controllerAttached=false, holderAttached=true}}',
      '            android.widget.Button{111 VFED..C.. ......ID 10,20-90,60 #7f010001 app:id/login}',
      '          android.widget.FrameLayout{222 G.E...... ........ 0,0-108,100}',
      '            android.widget.Button{333 VFED..C.. ......ID 0,0-50,30 #7f010002 app:id/hidden}',
      '          android.widget.Button{444 VFED..C.. ......ID 0,200-60,230 #7f010003 app:id/second}',
      '',
    ].join('\n');
    h.port.on(/^shell sh -c /, () => ({ stdout: 'ERROR: could not get idle state\n' }));
    h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
      stdout: 'ERROR: could not get idle state.\n',
      code: 1,
    }));
    h.port.on(/^shell dumpsys activity top$/, () => ({ stdout: dumpsysTop }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    const nodes = raw.structure!.nodes;
    const login = nodes.find((node) => node.resource_id === 'com.example.app:id/login');
    expect(login?.bounds).toEqual({ x: 10, y: 120, w: 80, h: 40 });
    const second = nodes.find((node) => node.resource_id === 'com.example.app:id/second');
    expect(second).toBeDefined();
    expect(second?.bounds).toEqual({ x: 0, y: 200, w: 60, h: 30 });
    expect(nodes.some((node) => node.resource_id === 'com.example.app:id/hidden')).toBe(false);
  });

  it('never falls back to another activity hierarchy when the foreground block is missing', async () => {
    const h = await setup();
    const dumpsysTop = [
      'TASK 2:com.other.app id=2 userId=0',
      '  ACTIVITY com.other.app/.OtherActivity 456 pid=2 userId=0',
      '      View Hierarchy:',
      '        android.widget.FrameLayout{abc V.E...... ........ 0,0-108,240}',
      '          android.widget.Button{def VFED..C.. ......ID 10,20-90,60 #7f010001 app:id/other}',
      '',
    ].join('\n');
    h.port.on(/^shell sh -c /, () => ({ stdout: 'ERROR: could not get idle state\n' }));
    h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
      stdout: 'ERROR: could not get idle state.\n',
      code: 1,
    }));
    h.port.on(/^shell dumpsys activity top$/, () => ({ stdout: dumpsysTop }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.image).not.toBeNull();
    expect(raw.structure).toBeNull();
  });

  it('returns structure only when screencap fails and never leaks stderr', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ stdout: '', stderr: 'SECRET_SCREEN_ERR_TOKEN', code: 1 }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      h.ops.ctx,
    );
    expect(raw.image).toBeNull();
    expect(raw.structure).not.toBeNull();
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(JSON.stringify(raw)).not.toContain('SECRET_SCREEN_ERR_TOKEN');
    expect(raw.structure!.facts).toEqual({ foreground_app: APP, orientation: 0, device_pixel_ratio: 1 });
  });

  it('throws ADAPTER_UNAVAILABLE safely when both image and structure fail', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ stdout: '', stderr: 'SECRET_SCREEN_ERR_TOKEN', code: 1 }));
    h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
      stdout: 'ERROR: null root node returned',
      code: 0,
    }));
    const err = await expectAutomationError(
      h.adapter.capture(captureReq({ need: { image: true, structure: true, pair: true } }), h.ops.ctx),
      'ADAPTER_UNAVAILABLE',
    );
    expect(JSON.stringify(err.safe)).not.toContain('SECRET_SCREEN_ERR_TOKEN');
    expect(typeof err.safe.details?.reason).toBe('string');
  });

  it('rejects oversized screenshots with RESOURCE_LIMIT', async () => {
    const h = await setup({ config: { max_image_bytes: 100 } });
    const err = await expectAutomationError(
      h.adapter.capture(captureReq({ need: { image: true, structure: false, pair: false } }), h.ops.ctx),
      'RESOURCE_LIMIT',
    );
    expect(err.safe.details?.reason).toBe('image_too_large');
  });

  it('rejects screenshots over the pixel limit with RESOURCE_LIMIT', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ stdout: fakePngHeader(10_000, 10_000) }));
    const err = await expectAutomationError(
      h.adapter.capture(captureReq({ need: { image: true, structure: false, pair: false } }), h.ops.ctx),
      'RESOURCE_LIMIT',
    );
    expect(err.safe.details?.reason).toBe('image_pixel_limit');
  });

  it('reports 90-degree rotated capture geometry with swapped dimensions and orientation facts', async () => {
    const screen = makeScreen({ quarter: 1, xml: defaultXml(240, 108) });
    const h = await setup({ screen });
    const raw = await h.adapter.capture(captureReq(), h.ops.ctx);
    expect(raw.image!.width).toBe(240);
    expect(raw.image!.height).toBe(108);
    expect(raw.coordinate_model.capture_space).toMatchObject({
      width: 240,
      height: 108,
      rotation: 90,
      geometry_digest: geometryDigest(240, 108, 90),
    });
    expect(raw.coordinate_model.action_spaces[0]!.bounds).toEqual({ width: 240, height: 108 });
    expect(raw.structure!.facts.orientation).toBe(90);
    expect(raw.structure!.frames[0]!.bounds).toEqual({ x: 0, y: 0, w: 240, h: 108 });
    expect(raw.structure!.nodes[0]!.bounds).toEqual({ x: 0, y: 0, w: 240, h: 108 });
  });

  it('respects need flags and only fetches requested media', async () => {
    const h = await setup();
    const imageOnly = await h.adapter.capture(
      captureReq({ seq: 1, need: { image: true, structure: false, pair: false } }),
      h.ops.ctx,
    );
    expect(imageOnly.image).not.toBeNull();
    expect(imageOnly.structure).toBeNull();
    expect(restCalls(h.port).some((a) => a[0] === 'shell' && a[1] === 'uiautomator')).toBe(false);
    expect(restCalls(h.port).some((a) => a[0] === 'exec-out' && a[1] === 'screencap')).toBe(true);

    const before = h.port.calls.length;
    const structureOnly = await h.adapter.capture(
      captureReq({ seq: 2, need: { image: false, structure: true, pair: false } }),
      h.ops.ctx,
    );
    expect(structureOnly.image).toBeNull();
    expect(structureOnly.structure).not.toBeNull();
    const newScreencap = h.port.calls.slice(before).some((a) => a.includes('screencap'));
    expect(newScreencap).toBe(false);
  });

  it('treats malformed XML as a structure failure while keeping the image', async () => {
    const h = await setup();
    h.screen.xml = '<hierarchy><node class="android.widget.Button" bounds="[0,0][10,10]"';
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: false } }),
      h.ops.ctx,
    );
    expect(raw.image).not.toBeNull();
    expect(raw.structure).toBeNull();
  });

  it('rejects pair requests that do not include both media', async () => {
    const h = await setup();
    const before = h.port.calls.length;
    await expectAutomationError(
      h.adapter.capture(captureReq({ need: { image: true, structure: false, pair: true } }), h.ops.ctx),
      'INVALID_ARGUMENT',
    );
    expect(h.port.calls.length).toBe(before);
  });

  it('cancels a hung screencap, kills the owned process and throws CANCELLED', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ hang: true, tag: 'screencap-hang' }));
    const ops = ctxFor(h.clock, { timeout_ms: 5_000 });
    const pending = h.adapter.capture(
      captureReq({ need: { image: true, structure: false, pair: false } }),
      ops.ctx,
    );
    await waitFor(() => h.port.handles.some((handle) => handle.tag === 'screencap-hang'));
    ops.controller.abort();
    await expectAutomationError(pending, 'CANCELLED');
    expect(h.port.handles.find((handle) => handle.tag === 'screencap-hang')?.killed).toBe(true);
    ops.dispose();
  });

  it('times out a hung screencap via real timeout, kills it, and still returns the structure', async () => {
    const h = await setup({ config: { timeout_ms: 60 } });
    h.port.on(/^exec-out screencap -p$/, () => ({ hang: true, tag: 'screencap-timeout' }));
    const raw = await h.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: false } }),
      h.ops.ctx,
    );
    expect(raw.image).toBeNull();
    expect(raw.structure).not.toBeNull();
    expect(h.port.handles.find((handle) => handle.tag === 'screencap-timeout')?.killed).toBe(true);
  });

  it('rejects capture for unknown or closed sessions', async () => {
    const h = await setup({ open: false });
    await expectAutomationError(h.adapter.capture(captureReq(), h.ops.ctx), 'ADAPTER_UNAVAILABLE');
    const session = await h.adapter.openSession(
      { target: h.target, session_id: 's-1', expected_scope: h.target.scope },
      h.ops.ctx,
    );
    const closeCtx = ctxFor(h.clock).ctx;
    await h.adapter.closeSession(session, 'error', closeCtx);
    await expectAutomationError(h.adapter.capture(captureReq(), h.ops.ctx), 'ADAPTER_UNAVAILABLE');
  });

  it('omits facts.foreground_app when foreground cannot be read instead of reusing a stale cached package', async () => {
    const h = await setup();
    // openSession 曾缓存过 APP；采集时两种前台查询都失效，facts 必须缺省而不是复用旧包名。
    h.port.on(/^shell dumpsys activity activities$/, () => ({ stdout: '  no useful activity info\n' }));
    h.port.on(/^shell dumpsys window$/, () => ({ stdout: '  mCurrentFocus=null\n' }));
    const raw = await h.adapter.capture(captureReq(), h.ops.ctx);
    expect(raw.structure).not.toBeNull();
    expect(raw.structure!.facts.foreground_app).toBeUndefined();
    expect(raw.structure!.facts).toEqual({ orientation: 0, device_pixel_ratio: 1 });
  });
});

// ===========================================================================
// session, coordinate model, capabilities
// ===========================================================================

function jpegFor(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 30;
    rgba[i + 1] = 120;
    rgba[i + 2] = 200;
    rgba[i + 3] = 255;
  }
  return encodeJpeg(rgba, width, height, 85);
}

function installResidentHandlers(
  port: ScriptedProcessPort,
  screen: ScreenState,
  opts: { external?: boolean; failDump?: () => boolean } = {},
): {
  rpcMethods: string[];
  swipeCalls: unknown[];
  launchCount: () => number;
  setUp: (value: boolean) => void;
} {
  const dims = effectiveDims(screen);
  const shot = jpegFor(dims.width, dims.height);
  const rpcMethods: string[] = [];
  const swipeCalls: unknown[] = [];
  let launchCount = 0;
  // 外部服务复用场景：ping 直接成功，不应触发 app_process 启动。
  let up = opts.external === true;
  port.on(/^shell test -f \/data\/local\/tmp\/u2\.apk$/, () => ({ stdout: '', code: 0 }));
  port.on(/^forward tcp:0 tcp:9008$/, () => ({ stdout: '43123\n' }));
  port.on(
    /^shell CLASSPATH='\/data\/local\/tmp\/u2\.apk' app_process \/ com\.github\.uiautomator2\.Console -p 9008$/,
    () => {
      launchCount += 1;
      up = true;
      return { hang: true, tag: 'u2-server' };
    },
  );
  port.on(/^forward --remove tcp:43123$/, () => ({ stdout: '' }));
  port.onHttp((req) => {
    if (req.method === 'GET' && req.url.endsWith('/ping')) {
      if (!up) throw new Error('resident server not ready');
      return { status: 200, headers: {}, body: new TextEncoder().encode('pong') };
    }
    if (req.method === 'POST' && req.url.endsWith('/jsonrpc/0')) {
      const message = JSON.parse(req.bodyText) as {
        id: string;
        method: string;
        params: unknown[];
      };
      rpcMethods.push(message.method);
      if (message.method === 'dumpWindowHierarchy') {
        if (opts.failDump?.() === true) {
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'temporary dump failure' },
          });
        }
        return jsonResponse(200, { jsonrpc: '2.0', id: message.id, result: screen.xml });
      }
      if (message.method === 'takeScreenshot') {
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: Buffer.from(shot).toString('base64'),
        });
      }
      if (message.method === 'swipePoints') {
        swipeCalls.push(message.params);
        return jsonResponse(200, { jsonrpc: '2.0', id: message.id, result: true });
      }
    }
    throw new Error(`unexpected http request ${req.method} ${req.url}`);
  });
  return {
    rpcMethods,
    swipeCalls,
    launchCount: () => launchCount,
    setUp: (value: boolean) => {
      up = value;
    },
  };
}

describe('AdbAdapter resident uiautomator2 fast path', () => {
  function jpegFor(width: number, height: number): Uint8Array {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 30;
      rgba[i + 1] = 120;
      rgba[i + 2] = 200;
      rgba[i + 3] = 255;
    }
    return encodeJpeg(rgba, width, height, 85);
  }

  function installResidentHandlers(
    port: ScriptedProcessPort,
    screen: ScreenState,
    opts: { external?: boolean; failDump?: () => boolean } = {},
  ): {
    rpcMethods: string[];
    swipeCalls: unknown[];
    launchCount: () => number;
    setUp: (value: boolean) => void;
  } {
    const dims = effectiveDims(screen);
    const shot = jpegFor(dims.width, dims.height);
    const rpcMethods: string[] = [];
    const swipeCalls: unknown[] = [];
    let launchCount = 0;
    // 外部服务复用场景：ping 直接成功，不应触发 app_process 启动。
    let up = opts.external === true;
    port.on(/^shell test -f \/data\/local\/tmp\/u2\.apk$/, () => ({ stdout: '', code: 0 }));
    port.on(/^forward tcp:0 tcp:9008$/, () => ({ stdout: '43123\n' }));
    port.on(
      /^shell CLASSPATH='\/data\/local\/tmp\/u2\.apk' app_process \/ com\.github\.uiautomator2\.Console -p 9008$/,
      () => {
        launchCount += 1;
        up = true;
        return { hang: true, tag: 'u2-server' };
      },
    );
    port.on(/^forward --remove tcp:43123$/, () => ({ stdout: '' }));
    port.onHttp((req) => {
      if (req.method === 'GET' && req.url.endsWith('/ping')) {
        if (!up) throw new Error('resident server not ready');
        return { status: 200, headers: {}, body: new TextEncoder().encode('pong') };
      }
      if (req.method === 'POST' && req.url.endsWith('/jsonrpc/0')) {
        const message = JSON.parse(req.bodyText) as {
          id: string;
          method: string;
          params: unknown[];
        };
        rpcMethods.push(message.method);
        if (message.method === 'dumpWindowHierarchy') {
          if (opts.failDump?.() === true) {
            return jsonResponse(200, {
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: 'temporary dump failure' },
            });
          }
          return jsonResponse(200, { jsonrpc: '2.0', id: message.id, result: screen.xml });
        }
        if (message.method === 'takeScreenshot') {
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: Buffer.from(shot).toString('base64'),
          });
        }
        if (message.method === 'swipePoints') {
          swipeCalls.push(message.params);
          return jsonResponse(200, { jsonrpc: '2.0', id: message.id, result: true });
        }
      }
      throw new Error(`unexpected http request ${req.method} ${req.url}`);
    });
    return {
      rpcMethods,
      swipeCalls,
      launchCount: () => launchCount,
      setUp: (value: boolean) => {
        up = value;
      },
    };
  }

  it('serves hierarchy and JPEG screenshots through the resident RPC and cleans up on close', async () => {
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, pair_max_span_ms: 5_000, timeout_ms: 3_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen);
      },
    });
    try {
      expect(resident.launchCount()).toBe(1);
      expect(h.port.httpCalls.some((call) => call.method === 'GET' && call.url.endsWith('/ping'))).toBe(true);
      // 配对采集：前后两次取树 + 截图全部走常驻 RPC，配对证明仍按前后树指纹校验。
      const paired = await h.adapter.capture(
        captureReq({ seq: 1, need: { image: true, structure: true, pair: true } }),
        h.ops.ctx,
      );
      expect(paired.structure?.nodes).toHaveLength(5);
      expect(paired.image).not.toBeNull();
      expect(paired.image?.mime).toBe('image/jpeg');
      expect(paired.image?.width).toBe(108);
      expect(paired.image?.height).toBe(240);
      expect(paired.pair.kind).toBe('verified');
      expect(paired.pair).toMatchObject({ kind: 'verified', verifier: 'uiautomator-redump' });
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(2);
      expect(resident.rpcMethods.filter((method) => method === 'takeScreenshot')).toHaveLength(1);
      const calls = restCalls(h.port).map((args) => args.join(' '));
      expect(calls.some((call) => call.startsWith('shell uiautomator dump '))).toBe(false);
      expect(calls.some((call) => call === 'exec-out screencap -p')).toBe(false);
      // 非配对快速采样（智能等待/预览路径）同样走常驻 RPC。
      const fast = await h.adapter.capture(
        captureReq({ seq: 2, need: { image: true, structure: true, pair: false } }),
        h.ops.ctx,
      );
      expect(fast.structure?.nodes).toHaveLength(5);
      expect(fast.image?.mime).toBe('image/jpeg');
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(3);
      expect(resident.rpcMethods.filter((method) => method === 'takeScreenshot')).toHaveLength(2);
      await h.adapter.closeSession(h.session, 'idle_timeout', h.ops.ctx);
      // 最后一个会话关闭：终止本适配器启动的设备端服务并移除转发。
      expect(h.port.handles.find((handle) => handle.tag === 'u2-server')?.killed).toBe(true);
      expect(restCalls(h.port)).toContainEqual(['forward', '--remove', 'tcp:43123']);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('reuses an already running external server and only removes its own forward', async () => {
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen, { external: true });
      },
    });
    try {
      // 外部已运行的 uiautomator2 服务被直接复用，不重复启动 app_process。
      expect(resident.launchCount()).toBe(0);
      const capture = await h.adapter.capture(captureReq(), h.ops.ctx);
      expect(capture.structure?.nodes).toHaveLength(5);
      expect(capture.image?.mime).toBe('image/jpeg');
      await h.adapter.closeSession(h.session, 'idle_timeout', h.ops.ctx);
      expect(restCalls(h.port)).toContainEqual(['forward', '--remove', 'tcp:43123']);
      expect(resident.launchCount()).toBe(0);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('releases the resident channel on idle suspend and lazily restarts it on resume', async () => {
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen);
      },
    });
    try {
      const first = await h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx);
      expect(first.structure?.nodes).toHaveLength(5);
      expect(resident.launchCount()).toBe(1);
      // 空闲挂起：终止本适配器启动的常驻服务并移除转发，空闲期间不占用设备 UiAutomation。
      await h.adapter.suspend(h.session, h.ops.ctx);
      expect(h.port.handles.find((handle) => handle.tag === 'u2-server')?.killed).toBe(true);
      expect(restCalls(h.port)).toContainEqual(['forward', '--remove', 'tcp:43123']);
      // 恢复后的首次读取按需重建常驻通道（模拟服务已随挂起停止）。
      resident.setUp(false);
      const second = await h.adapter.capture(captureReq({ seq: 2 }), h.ops.ctx);
      expect(second.structure?.nodes).toHaveLength(5);
      expect(resident.launchCount()).toBe(2);
      const forwards = restCalls(h.port).filter(
        (args) => args[0] === 'forward' && (args[1] ?? '').startsWith('tcp:0'),
      );
      expect(forwards).toHaveLength(2);
      await h.adapter.closeSession(h.session, 'idle_timeout', h.ops.ctx);
      const serverHandles = h.port.handles.filter((handle) => handle.tag === 'u2-server');
      expect(serverHandles).toHaveLength(2);
      expect(serverHandles.every((handle) => handle.killed)).toBe(true);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('falls back to uiautomator dump and screencap when the device has no u2 apk', async () => {
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port) => {
        port.on(/^shell test -f /, () => ({ stdout: '', code: 1 }));
        port.on(/^shell pm path /, () => ({ stdout: '', code: 1 }));
      },
    });
    try {
      expect(h.port.httpCalls).toHaveLength(0);
      const capture = await h.adapter.capture(captureReq(), h.ops.ctx);
      expect(capture.structure?.nodes).toHaveLength(5);
      expect(capture.image).not.toBeNull();
      expect(capture.image?.mime).toBe('image/png');
      expect(restCalls(h.port).some((args) => args[1] === 'uiautomator' && args[2] === 'dump')).toBe(true);
      expect(restCalls(h.port).some((args) => args[0] === 'exec-out' && args[1] === 'screencap')).toBe(true);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('falls back on RPC failure and disables the resident channel after repeated failures', async () => {
    let failDump = true;
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen, { failDump: () => failDump });
      },
    });
    try {
      // 第一次取树 RPC 返回错误：该次采集回退原 uiautomator dump，截图仍可由常驻服务提供。
      const first = await h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx);
      expect(first.structure?.nodes).toHaveLength(5);
      expect(restCalls(h.port).some((args) => args[1] === 'uiautomator' && args[2] === 'dump')).toBe(true);
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(1);
      // 第二次取树 RPC 仍失败：达到连续失败阈值，常驻通道停用并清理。
      const second = await h.adapter.capture(captureReq({ seq: 2 }), h.ops.ctx);
      expect(second.structure?.nodes).toHaveLength(5);
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(2);
      // 第三次采集：不再访问常驻 RPC，取树与截图都回退纯 ADB。
      const httpBeforeThird = h.port.httpCalls.length;
      const third = await h.adapter.capture(captureReq({ seq: 3 }), h.ops.ctx);
      expect(third.structure?.nodes).toHaveLength(5);
      expect(third.image?.mime).toBe('image/png');
      expect(h.port.httpCalls.length).toBe(httpBeforeThird);
      expect(restCalls(h.port)).toContainEqual(['forward', '--remove', 'tcp:43123']);
      // 原方案保留：即使常驻通道被停用，纯 ADB 采集仍正常。
      failDump = true;
      const fourth = await h.adapter.capture(captureReq({ seq: 4 }), h.ops.ctx);
      expect(fourth.structure?.nodes).toHaveLength(5);
      expect(fourth.image).not.toBeNull();
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('retries the resident channel after the failure cooldown elapses', async () => {
    let failDump = true;
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen, { failDump: () => failDump });
      },
    });
    try {
      await h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx);
      await h.adapter.capture(captureReq({ seq: 2 }), h.ops.ctx);
      expect(resident.launchCount()).toBe(1);
      // 冷却期内继续走纯 ADB，不访问常驻 RPC。
      const beforeCooldown = resident.rpcMethods.length;
      await h.adapter.capture(captureReq({ seq: 3 }), h.ops.ctx);
      expect(resident.rpcMethods.length).toBe(beforeCooldown);
      // 冷却结束后重新拉起常驻服务并恢复用 RPC 取树。
      failDump = false;
      resident.setUp(false);
      h.clock.advance(5_001);
      const recovered = await h.adapter.capture(captureReq({ seq: 4 }), h.ops.ctx);
      expect(recovered.structure?.nodes).toHaveLength(5);
      expect(resident.launchCount()).toBe(2);
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(3);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('keeps primary accessibility structure for consecutive captures instead of raw dumpsys', async () => {
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen);
      },
    });
    try {
      const first = await h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx);
      expect(first.structure?.nodes.some((node) => node.name === '登录按钮')).toBe(true);
      const dumpCallsBefore = resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy').length;
      // 后续采集仍走主 accessibility 树（常驻 RPC），不切换到无文本/
      // 自定义类名的原始 dumpsys View 层级。
      const second = await h.adapter.capture(captureReq({ seq: 2 }), h.ops.ctx);
      expect(resident.rpcMethods.filter((method) => method === 'dumpWindowHierarchy')).toHaveLength(
        dumpCallsBefore + 1,
      );
      expect(
        restCalls(h.port).some(
          (args) =>
            args[1] === 'shell' && args[2] === 'dumpsys' && args[3] === 'activity' && args[4] === 'top',
        ),
      ).toBe(false);
      expect(restCalls(h.port).some((args) => args[1] === 'uiautomator' && args[2] === 'dump')).toBe(false);
      const title = second.structure?.nodes.find((node) => node.resource_id === 'com.example.app:id/title');
      expect(title?.text ?? title?.name).toContain('欢迎');
      const login = second.structure?.nodes.find((node) => node.resource_id === 'com.example.app:id/login');
      expect(login?.name).toBe('登录按钮');
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('merges cached accessible labels into dumpsys fallback trees with custom widget classes', async () => {
    const h = await setup();
    try {
      const primary = await h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx);
      expect(primary.structure?.nodes.some((node) => node.text === '登录')).toBe(true);
      const dumpsysTop = [
        'TASK 1:com.example.app id=1 userId=0',
        `  ACTIVITY ${h.screen.activity} 123 pid=1 userId=0`,
        '      View Hierarchy:',
        '        com.android.internal.policy.DecorView{abc V.E...... R.....ID 0,0-108,240}',
        '          android.widget.FrameLayout{def V.E...... ........ 0,0-108,240}',
        '            com.example.HwButton{111 VFED..CL. ......ID 10,20-90,60 #7f010001 app:id/login}',
        '            com.example.ShortSeriesTextView{222 V.ED..... ........ 10,160-100,180 #7f010004 app:id/title}',
        '',
      ].join('\n');
      h.port.on(/^shell sh -c /, () => ({ stdout: 'ERROR: could not get idle state\n' }));
      h.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
        stdout: 'ERROR: could not get idle state.\n',
        code: 1,
      }));
      h.port.on(/^shell dumpsys activity top$/, () => ({ stdout: dumpsysTop }));
      const fallback = await h.adapter.capture(captureReq({ seq: 2 }), h.ops.ctx);
      const login = fallback.structure?.nodes.find((node) => node.resource_id === 'com.example.app:id/login');
      expect(login?.role).toBe('button');
      expect(login?.name).toBe('登录按钮');
      const title = fallback.structure?.nodes.find((node) => node.resource_id === 'com.example.app:id/title');
      expect(title?.role).toBe('text');
      expect(title?.text).toContain('欢迎');
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });
});

describe('AdbAdapter session lifecycle and coordinate model', () => {
  it('opens idempotently, reports capabilities, closes idempotently and rejects reuse', async () => {
    const h = await setup({ open: false });
    const first = await h.adapter.openSession(
      { target: h.target, session_id: 's-1', expected_scope: h.target.scope },
      h.ops.ctx,
    );
    expect(first.adapter_id).toBe('android-adb');
    expect(first.target_id).toBe(h.target.target_id);
    expect(first.session_id).toBe('s-1');
    expect(first.kind).toBe('android');
    expect(JSON.stringify(first.opaque)).not.toContain(SERIAL);
    const second = await h.adapter.openSession(
      { target: h.target, session_id: 's-1', expected_scope: h.target.scope },
      h.ops.ctx,
    );
    expect(second).toBe(first);
    const caps = await h.adapter.getCapabilities(first, h.ops.ctx);
    expect(caps).toContain('text_input');
    expect(caps).not.toContain('set_text');
    expect(caps).not.toContain('navigate');
    const closeCtx = ctxFor(h.clock).ctx;
    await h.adapter.closeSession(first, 'idle_timeout', closeCtx);
    await h.adapter.closeSession(first, 'dispose', closeCtx);
    expect(await h.adapter.getCapabilities(first, h.ops.ctx)).toEqual([]);
    await expectAutomationError(
      h.adapter.openSession(
        { target: h.target, session_id: 's-1', expected_scope: h.target.scope },
        h.ops.ctx,
      ),
      'SESSION_NOT_FOUND',
    );
    // 同一目标可用新 session_id 重新打开。
    const reopened = await h.adapter.openSession(
      { target: h.target, session_id: 's-2', expected_scope: h.target.scope },
      h.ops.ctx,
    );
    expect(reopened.session_id).toBe('s-2');
    expect((await h.adapter.getCapabilities(reopened, h.ops.ctx)).length).toBeGreaterThan(0);
  });

  it('rejects unauthorized and offline devices at openSession', async () => {
    const h = await setup({ open: false });
    h.port.on(/^get-state$/, () => ({
      stdout: '',
      stderr: 'error: device unauthorized. Please check your confirmation dialog',
      code: 1,
    }));
    const unauthorized = await expectAutomationError(
      h.adapter.openSession(
        { target: h.target, session_id: 's-1', expected_scope: h.target.scope },
        h.ops.ctx,
      ),
      'PERMISSION_DENIED',
    );
    expect(unauthorized.safe.details?.reason).toBe('device_unauthorized');
    expect(JSON.stringify(unauthorized.safe)).not.toContain('confirmation dialog');

    const h2 = await setup({ open: false });
    h2.port.on(/^get-state$/, () => ({ stdout: '', stderr: 'error: device offline', code: 1 }));
    const offline = await expectAutomationError(
      h2.adapter.openSession(
        { target: h2.target, session_id: 's-1', expected_scope: h2.target.scope },
        h2.ops.ctx,
      ),
      'ADAPTER_UNAVAILABLE',
    );
    expect(offline.safe.details?.reason).toBe('device_offline');
  });

  it('surfaces device link errors during capture so stale sessions can be closed', async () => {
    const h = await setup();
    try {
      // 设备在会话存续期间被拔出：wm size 返回 not found，采集必须带着
      // 设备级原因失败（而不是笼统的 protocol 错误），运行时可据此关闭会话。
      h.port.on(/^shell wm size$/, () => ({
        stdout: '',
        stderr: `error: device '${SERIAL}' not found`,
        code: 1,
      }));
      const error = await expectAutomationError(
        h.adapter.capture(captureReq({ seq: 1 }), h.ops.ctx),
        'ADAPTER_UNAVAILABLE',
      );
      expect(error.safe.details?.reason).toBe('device_not_found');
      expect(error.safe.retryable).toBe(true);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('rejects a serial-scope mismatch and missing serial', async () => {
    const h = await setup({ open: false });
    const wrongScope = { ...h.target.scope, serial: 'OTHER' };
    await expectAutomationError(
      h.adapter.openSession({ target: h.target, session_id: 's-1', expected_scope: wrongScope }, h.ops.ctx),
      'INVALID_ARGUMENT',
    );
    const noSerial: TargetDescriptor = { ...h.target, scope: {} };
    delete noSerial.metadata;
    await expectAutomationError(
      h.adapter.openSession({ target: noSerial, session_id: 's-2', expected_scope: {} }, h.ops.ctx),
      'TARGET_NOT_FOUND',
    );
  });

  it('builds a geometry-derived coordinate model that changes with rotation', async () => {
    const h = await setup();
    const model = await h.adapter.getCoordinateModel(h.session, ['main'], h.ops.ctx);
    expect(model.capture_space).toMatchObject({
      width: 108,
      height: 240,
      rotation: 0,
      epoch: 's-1',
      device_pixel_ratio: 1,
    });
    expect(model.geometry_digest).toBe(geometryDigest(108, 240, 0));
    expect(model.action_spaces[0]!.name).toBe('adb.touch');
    expect(model.frame_path).toEqual(['main']);
    await expectAutomationError(
      h.adapter.getCoordinateModel(h.session, ['main', 'iframe-0'], h.ops.ctx),
      'ELEMENT_NOT_FOUND',
    );

    // 旋转后（实际屏幕像素为 240x108）几何摘要必须变化。
    h.screen.quarter = 1;
    h.screen.xml = defaultXml(240, 108);
    h.screen.png = null;
    const rotated = await h.adapter.getCoordinateModel(h.session, ['main'], h.ops.ctx);
    expect(rotated.capture_space).toMatchObject({ width: 240, height: 108, rotation: 90 });
    expect(rotated.geometry_digest).toBe(geometryDigest(240, 108, 90));
    expect(rotated.geometry_digest).not.toBe(model.geometry_digest);
    expect(rotated.model_id).not.toBe(model.model_id);
  });

  it('keeps capabilities consistent after openSession and returns [] for a forged/closed session', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    const probe = await h.adapter.probe(h.ops.ctx);
    const caps = await h.adapter.getCapabilities(h.session, h.ops.ctx);
    expect(caps.sort()).toEqual([...probe.capabilities].sort());
    const forged: AdapterSession = {
      adapter_id: 'android-adb',
      target_id: h.target.target_id,
      session_id: 's-1',
      kind: 'android',
      opaque: {},
    };
    expect(await h.adapter.getCapabilities(forged, h.ops.ctx)).toEqual([]);
  });
});

// ===========================================================================
// act
// ===========================================================================

function expectNotApplied(outcome: AdapterActOutcome, code: string, reason?: string): void {
  expect(outcome.outcome).toBe('not_applied');
  if (outcome.outcome !== 'not_applied') return;
  expect(outcome.error.code).toBe(code);
  if (reason !== undefined) expect(outcome.error.details?.reason).toBe(reason);
}

function keyTapEvents(port: ScriptedProcessPort): string[][] {
  return restCalls(port).filter(
    (args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'keyevent',
  );
}

function textInputCalls(port: ScriptedProcessPort): string[][] {
  return restCalls(port).filter((args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'text');
}

async function pressedButtonTarget(): Promise<ActionCommandDispatch['target']> {
  return {
    kind: 'element',
    locator: { type: 'id', value: 'com.example.app:id/login' },
    frame_path: ['main'],
    bounds_capture: { x: 10, y: 20, w: 80, h: 40 },
  };
}

async function usernameTarget(): Promise<ActionCommandDispatch['target']> {
  return {
    kind: 'element',
    locator: { type: 'id', value: 'com.example.app:id/username' },
    frame_path: ['main'],
    bounds_capture: { x: 10, y: 80, w: 80, h: 30 },
  };
}

describe('AdbAdapter act: click & swipe', () => {
  it('taps point targets using live geometry and refuses stale or rotated geometry', async () => {
    const h = await setup();
    const target: ActionCommandDispatch['target'] = {
      kind: 'point',
      locator: { type: 'point', x: 101.9, y: 200.1, space: 'capture_px' },
      frame_path: ['main'],
    };
    const ok = await h.adapter.act(
      makeCmd(h, { action: 'click', target, params: { button: 'left', count: 1 } }),
      h.ops.ctx,
    );
    expect(ok).toEqual({ outcome: 'applied', detail: { count: 1 } });
    expect(tapCalls(h.port)).toEqual([['shell', 'input', 'tap', '101', '200']]);

    const stale = await h.adapter.act(
      makeCmd(h, { action: 'click', target, expected_geometry_digest: 'sha256:stale' }),
      h.ops.ctx,
    );
    expectNotApplied(stale, 'STALE_REF', 'geometry_changed');
    expect(tapCalls(h.port)).toHaveLength(1);

    // 设备实时旋转：即使调用方仍带旧 geometry digest，也绝不能按旧坐标点击。
    const oldDigest = geometryDigest(108, 240, 0);
    h.screen.quarter = 1;
    h.screen.xml = defaultXml(240, 108);
    h.screen.png = null;
    const rotated = await h.adapter.act(
      makeCmd(h, { action: 'click', target, expected_geometry_digest: oldDigest }),
      h.ops.ctx,
    );
    expectNotApplied(rotated, 'STALE_REF', 'geometry_changed');
    expect(tapCalls(h.port)).toHaveLength(1);
  });

  it('rejects point clicks outside the capture space without dispatching', async () => {
    const h = await setup();
    const target: ActionCommandDispatch['target'] = {
      kind: 'point',
      locator: { type: 'point', x: 108, y: 12, space: 'capture_px' },
      frame_path: ['main'],
    };
    const out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'COORDINATE_UNAVAILABLE', 'point_out_of_bounds');
    expect(tapCalls(h.port)).toHaveLength(0);
  });

  it('live re-validates element click targets and taps the CURRENT bounds center', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    const ok = await h.adapter.act(
      makeCmd(h, { action: 'click', target, params: { button: 'left', count: 1 } }),
      h.ops.ctx,
    );
    expect(ok).toEqual({ outcome: 'applied', detail: { count: 1 } });
    expect(tapCalls(h.port)).toEqual([['shell', 'input', 'tap', '50', '40']]);
    // 点击前做了一次实时 dump + cat 并清理临时文件。
    const calls = restCalls(h.port).map((a) => a.join(' '));
    expect(calls.some((c) => c.startsWith('shell uiautomator dump '))).toBe(true);
    expect(calls.filter((c) => c.startsWith('shell rm -f ')).length).toBeGreaterThanOrEqual(1);
    // accessibility_id locator（本适配器对唯一 content-desc 优先选择的类型）同样支持。
    const byDesc: ActionCommandDispatch['target'] = {
      ...target,
      locator: { type: 'accessibility_id', value: '登录按钮' },
    };
    const ok2 = await h.adapter.act(makeCmd(h, { action: 'click', target: byDesc }), h.ops.ctx);
    expect(ok2.outcome).toBe('applied');
    expect(tapCalls(h.port)).toHaveLength(2);
    // 唯一 xpath locator 也支持。
    const byXpath: ActionCommandDispatch['target'] = {
      ...target,
      locator: { type: 'xpath', value: '/hierarchy/node[1]/node[1]' },
    };
    const ok3 = await h.adapter.act(makeCmd(h, { action: 'click', target: byXpath }), h.ops.ctx);
    expect(ok3.outcome).toBe('applied');
    expect(tapCalls(h.port)).toHaveLength(3);
  });

  it('humanizes element clicks to deterministic in-bounds jittered points and curves resident swipes', async () => {
    let resident!: ReturnType<typeof installResidentHandlers>;
    const h = await setup({
      config: { humanize: true, uiautomator2_resident: true, timeout_ms: 2_000 },
      configurePort: (port, screen) => {
        resident = installResidentHandlers(port, screen);
      },
    });
    try {
      const target = await pressedButtonTarget();
      const bounds = { x: 10, y: 20, w: 80, h: 40 };
      const expected = humanizeClickPoint(bounds, {
        seed: humanizeSeed('cmd-human-click', 'click', ''),
        screen: { width: 108, height: 240 },
      });
      const click = await h.adapter.act(
        makeCmd(h, {
          cmd_id: 'cmd-human-click',
          action: 'click',
          target,
          params: { button: 'left', count: 1 },
        }),
        h.ops.ctx,
      );
      expect(click).toEqual({ outcome: 'applied', detail: { count: 1 } });
      const taps = tapCalls(h.port);
      expect(taps).toHaveLength(1);
      expect(taps[0]).toEqual(['shell', 'input', 'tap', String(expected.x), String(expected.y)]);
      expect(expected.x).toBeGreaterThan(bounds.x);
      expect(expected.x).toBeLessThan(bounds.x + bounds.w - 1);
      expect(expected.y).toBeGreaterThan(bounds.y);
      expect(expected.y).toBeLessThan(bounds.y + bounds.h - 1);

      // 人工化滑动走常驻 u2 服务的 swipePoints 多点手势；路径有偏离直线的中间点。
      const swipe = await h.adapter.act(
        makeCmd(h, {
          cmd_id: 'cmd-human-swipe',
          action: 'swipe',
          params: { from: { x: 20, y: 180 }, to: { x: 80, y: 60 }, duration_ms: 300 },
        }),
        h.ops.ctx,
      );
      expect(swipe).toMatchObject({ outcome: 'applied', detail: { humanized: true } });
      expect(resident.swipeCalls).toHaveLength(1);
      const params = resident.swipeCalls[0] as [number[], number];
      const flat = params[0];
      expect(Array.isArray(flat)).toBe(true);
      expect(flat.length).toBeGreaterThanOrEqual(6);
      expect(params[1]).toBeGreaterThanOrEqual(1);
      const points: Array<{ x: number; y: number }> = [];
      for (let index = 0; index < flat.length; index += 2) {
        points.push({ x: flat[index]!, y: flat[index + 1]! });
      }
      expect(points[0]).toEqual({ x: 20, y: 180 });
      expect(points[points.length - 1]).toEqual({ x: 80, y: 60 });
      // 回传的实际派发轨迹与设备端收到的手势点一致，供证据叠加层按真实路径绘制。
      if (swipe.outcome === 'applied') {
        expect(swipe.swipe_path_capture).toEqual(points);
      }
      const dx = 80 - 20;
      const dy = 60 - 180;
      const distance = Math.hypot(dx, dy);
      const maxDeviation = Math.max(
        ...points
          .slice(1, -1)
          .map((point) => Math.abs((point.x - 20) * dy - (point.y - 180) * dx) / distance),
      );
      expect(maxDeviation).toBeGreaterThan(1);
      expect(
        restCalls(h.port).some((args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'swipe'),
      ).toBe(false);
    } finally {
      await h.adapter.dispose();
      h.ops.dispose();
    }
  });

  it('accepts bounds exactly at tolerance and rejects a moved element without tapping', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    // w=80,h=40 → tolerance=max(1px, 0.1*40)=4px；中心移动 4px 可接受，点击实时中心。
    h.screen.xml = h.screen.xml.replace('[10,20][90,60]', '[14,20][94,60]');
    const ok = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expect(ok.outcome).toBe('applied');
    expect(tapCalls(h.port)).toEqual([['shell', 'input', 'tap', '54', '40']]);
    // 中心移动 5px > 4px → STALE_REF，绝不点击旧位置。
    h.screen.xml = h.screen.xml.replace('[14,20][94,60]', '[15,20][95,60]');
    const out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'STALE_REF', 'bounds_changed');
    expect(tapCalls(h.port)).toHaveLength(1);
  });

  it('returns ELEMENT_NOT_FOUND for missing, ambiguous, non-interactive or hidden elements', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    // 缺失
    const original = h.screen.xml;
    h.screen.xml = defaultXml(108, 240).replace(buttonNode(), '');
    let out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'ELEMENT_NOT_FOUND', 'not_found');
    // 重复 resource-id → 两个可见可点击 → ambiguous_match
    h.screen.xml = defaultXml(108, 240).replace(
      buttonNode(),
      buttonNode() + buttonNode({ bounds: '[10,180][90,220]', text: '登录2', 'content-desc': '' }),
    );
    out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'ELEMENT_NOT_FOUND', 'ambiguous_match');
    if (out.outcome === 'not_applied') expect(out.error.details?.match_count).toBe(2);
    // 不可点击
    h.screen.xml = defaultXml(108, 240).replace(buttonNode(), buttonNode({ clickable: 'false' }));
    out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'ELEMENT_NOT_FOUND', 'not_interactive');
    // 不可见
    h.screen.xml = defaultXml(108, 240).replace(buttonNode(), buttonNode({ 'visible-to-user': 'false' }));
    out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'ELEMENT_NOT_FOUND', 'not_visible');
    expect(tapCalls(h.port)).toHaveLength(0);
    h.screen.xml = original;
  });

  it('refuses element clicks when the foreground package changed or live dump fails', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    h.screen.activity = 'com.other.app/.MainActivity';
    let out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expectNotApplied(out, 'STALE_REF', 'foreground_changed');
    expect(tapCalls(h.port)).toHaveLength(0);
    const dumpsBefore = restCalls(h.port).filter((a) => a[1] === 'uiautomator').length;
    expect(dumpsBefore).toBe(0);

    const h2 = await setup();
    h2.port.on(/^shell uiautomator dump \/sdcard\//, () => ({
      stdout: 'ERROR: could not get idle state.\n',
    }));
    out = await h2.adapter.act(makeCmd(h2, { action: 'click', target }), h2.ops.ctx);
    expectNotApplied(out, 'STALE_REF', 'live_redump_failed');
    expect(tapCalls(h2.port)).toHaveLength(0);
  });

  it('rejects non-left buttons and invalid counts before touching the device', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    const before = h.port.calls.length;
    let out = await h.adapter.act(
      makeCmd(h, { action: 'click', target, params: { button: 'right', count: 1 } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'CAPABILITY_UNSUPPORTED', 'button_not_supported');
    out = await h.adapter.act(
      makeCmd(h, { action: 'click', target, params: { button: 'left', count: 3 } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INVALID_ARGUMENT', 'invalid_count');
    expect(h.port.calls.length).toBe(before);
  });

  it('implements count=2 as two taps under a single adapter act', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    const out = await h.adapter.act(
      makeCmd(h, { action: 'click', target, params: { button: 'left', count: 2 } }),
      h.ops.ctx,
    );
    expect(out).toEqual({ outcome: 'applied', detail: { count: 2 } });
    expect(tapCalls(h.port)).toEqual([
      ['shell', 'input', 'tap', '50', '40'],
      ['shell', 'input', 'tap', '50', '40'],
    ]);
  });

  it('maps a failed tap command to unknown (never not_applied) after dispatch', async () => {
    const h = await setup();
    const target = await pressedButtonTarget();
    h.port.on(/^shell input tap \d+ \d+$/, () => ({ stdout: '', stderr: 'error: device offline', code: 1 }));
    const out = await h.adapter.act(makeCmd(h, { action: 'click', target }), h.ops.ctx);
    expect(out.outcome).toBe('unknown');
    if (out.outcome === 'unknown') {
      expect(out.error.code).toBe('ACTION_UNCERTAIN');
      expect(out.error.details?.reason).toBe('device_disconnected');
    }
  });

  it('swipes via argv args with validated bounds and duration', async () => {
    const h = await setup();
    const ok = await h.adapter.act(
      makeCmd(h, {
        action: 'swipe',
        params: { from: { x: 10.5, y: 20 }, to: { x: 100, y: 220 }, duration_ms: 350 },
      }),
      h.ops.ctx,
    );
    expect(ok).toEqual({ outcome: 'applied', detail: {} });
    expect(restCalls(h.port)).toContainEqual(['shell', 'input', 'swipe', '10', '20', '100', '220', '350']);

    const before = tapCalls(h.port).length;
    const out = await h.adapter.act(
      makeCmd(h, {
        action: 'swipe',
        params: { from: { x: 108, y: 20 }, to: { x: 100, y: 220 }, duration_ms: 300 },
      }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'COORDINATE_UNAVAILABLE', 'coordinate_out_of_bounds');
    const out2 = await h.adapter.act(
      makeCmd(h, { action: 'swipe', params: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 10 } }),
      h.ops.ctx,
    );
    expectNotApplied(out2, 'INVALID_ARGUMENT', 'invalid_duration');
    expect(restCalls(h.port).filter((a) => a[1] === 'input' && a[2] === 'swipe')).toHaveLength(1);
    expect(tapCalls(h.port).length).toBe(before);
  });
});

describe('AdbAdapter act: text input (plain ADB)', () => {
  it('inputs the ASCII safe subset via argv-encoded input text without a shell string', async () => {
    const h = await setup();
    const text = 'hello world@a.b, X_Y-Z';
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: { kind: 'focus', frame_path: ['main'] }, params: { text } }),
      h.ops.ctx,
    );
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: [...text].length } });
    expect(textInputCalls(h.port)).toEqual([['shell', 'input', 'text', 'hello%sworld@a.b,%sX_Y-Z']]);
    expect(tapCalls(h.port)).toHaveLength(0);
    // 不存在拼接的本地 shell 字符串：所有 spawn 参数仍是 argv 数组且无 shell 元字符注入。
    expect(restCalls(h.port).every((args) => args.every((arg) => typeof arg === 'string'))).toBe(true);
  });

  it('focuses an element by live bounds tap and then appends text', async () => {
    const h = await setup();
    const target = await usernameTarget();
    const text = 'abc 123';
    const out = await h.adapter.act(makeCmd(h, { action: 'input', target, params: { text } }), h.ops.ctx);
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: 7 } });
    const rest = restCalls(h.port).map((a) => a.join(' '));
    const tapIndex = rest.indexOf('shell input tap 50 95');
    const textIndex = rest.indexOf('shell input text abc%s123');
    expect(tapIndex).toBeGreaterThan(-1);
    expect(textIndex).toBeGreaterThan(tapIndex);
    // live dump 必须发生在 tap 之前。
    const dumpIndex = rest.findIndex((c) => c.startsWith('shell uiautomator dump '));
    expect(dumpIndex).toBeGreaterThan(-1);
    expect(dumpIndex).toBeLessThan(tapIndex);
  });

  it('rejects non-ASCII or unsafe characters with INPUT_UNSUPPORTED and sends nothing', async () => {
    const h = await setup();
    const before = h.port.calls.length;
    for (const text of ['你好', 'echo $(whoami)', 'a"b', 'semi;colon', 'tab\tchar']) {
      const out = await h.adapter.act(
        makeCmd(h, { action: 'input', target: { kind: 'focus' }, params: { text } }),
        h.ops.ctx,
      );
      expectNotApplied(out, 'INPUT_UNSUPPORTED', 'non_ascii_input_disabled');
      if (out.outcome === 'not_applied') expect(out.error.details?.text_length).toBe([...text].length);
    }
    expect(h.port.calls.length).toBe(before);
  });

  it('rejects set_text without enhancement and never clears first', async () => {
    const h = await setup();
    const before = h.port.calls.length;
    const out = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target: await usernameTarget(), params: { text: 'hello' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'set_text_requires_enhancement');
    expect(h.port.calls.length).toBe(before);
  });

  it('rejects input on non-inputable elements after live revalidation without tapping', async () => {
    const h = await setup();
    const target: ActionCommandDispatch['target'] = {
      kind: 'element',
      locator: { type: 'id', value: 'com.example.app:id/title' },
      frame_path: ['main'],
      bounds_capture: { x: 10, y: 160, w: 90, h: 20 },
    };
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target, params: { text: 'abc' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'ELEMENT_NOT_FOUND', 'not_interactive');
    expect(tapCalls(h.port)).toHaveLength(0);
    expect(textInputCalls(h.port)).toHaveLength(0);
  });

  it('rejects point targets for input and set_text without an element', async () => {
    const h = await setup();
    const before = h.port.calls.length;
    let out = await h.adapter.act(
      makeCmd(h, {
        action: 'input',
        target: { kind: 'point', locator: { type: 'point', x: 1, y: 2, space: 'capture_px' } },
        params: { text: 'abc' },
      }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INVALID_ARGUMENT', 'point_input_unsupported');
    out = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target: { kind: 'focus' }, params: { text: 'abc' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INVALID_ARGUMENT', 'set_text_requires_element');
    expect(h.port.calls.length).toBe(before);
  });

  it('rejects missing locator/bounds for element targets before any tap', async () => {
    const h = await setup();
    const noBounds: ActionCommandDispatch['target'] = {
      kind: 'element',
      locator: { type: 'id', value: 'com.example.app:id/username' },
      frame_path: ['main'],
    };
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: noBounds, params: { text: 'abc' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'STALE_REF', 'bounds_missing');
    expect(tapCalls(h.port)).toHaveLength(0);
    const css: ActionCommandDispatch['target'] = {
      kind: 'element',
      locator: { type: 'css', value: '#username' },
      frame_path: ['main'],
      bounds_capture: { x: 10, y: 80, w: 80, h: 30 },
    };
    const cssOut = await h.adapter.act(makeCmd(h, { action: 'click', target: css }), h.ops.ctx);
    expectNotApplied(cssOut, 'CAPABILITY_UNSUPPORTED', 'locator_not_supported');
    const frameOut = await h.adapter.act(
      makeCmd(h, {
        action: 'click',
        target: { ...(await pressedButtonTarget()), frame_path: ['main', 'iframe-0'] },
      }),
      h.ops.ctx,
    );
    expectNotApplied(frameOut, 'ELEMENT_NOT_FOUND', 'frame_not_found');
  });
});

describe('AdbAdapter act: key / home / back / launch / unsupported', () => {
  it('maps every key enum plus home/back to the fixed keycodes', async () => {
    const h = await setup();
    const expectations: Array<
      [ActionCommandDispatch['action'], Record<string, unknown>, string, Record<string, unknown> | undefined]
    > = [
      ['key', { key: 'enter' }, '66', { key: 'enter' }],
      ['key', { key: 'delete' }, '67', { key: 'delete' }],
      ['key', { key: 'tab' }, '61', { key: 'tab' }],
      ['key', { key: 'escape' }, '111', { key: 'escape' }],
      ['key', { key: 'volume_up' }, '24', { key: 'volume_up' }],
      ['key', { key: 'volume_down' }, '25', { key: 'volume_down' }],
      ['home', {}, '3', {}],
      ['back', {}, '4', {}],
    ];
    const codes: string[] = [];
    for (const [action, params, code, detail] of expectations) {
      const out = await h.adapter.act(makeCmd(h, { action, params }), h.ops.ctx);
      expect(out).toEqual({ outcome: 'applied', detail });
      codes.push(code);
    }
    expect(keyTapEvents(h.port).map((args) => args[3])).toEqual(codes);
    const invalid = await h.adapter.act(makeCmd(h, { action: 'key', params: { key: 'power' } }), h.ops.ctx);
    expectNotApplied(invalid, 'INVALID_ARGUMENT', 'invalid_key');
    expect(keyTapEvents(h.port)).toHaveLength(8);
  });

  it('refuses key dispatch when the foreground package changed', async () => {
    const h = await setup();
    h.screen.activity = 'com.other.app/.MainActivity';
    const out = await h.adapter.act(makeCmd(h, { action: 'key', params: { key: 'enter' } }), h.ops.ctx);
    expectNotApplied(out, 'STALE_REF', 'foreground_changed');
    expect(keyTapEvents(h.port)).toHaveLength(0);
  });

  it('re-checks the live foreground allowlist for frame-independent manual controls', async () => {
    const h = await setup();
    h.config.safety.allowed_packages = [APP];
    const point = {
      kind: 'point' as const,
      locator: { type: 'point' as const, x: 20, y: 30, space: 'capture_px' as const },
      frame_path: ['main'],
    };
    const manual = { frame_independent: true as const, expected_geometry_digest: '' };
    // 设备实际已切到未授权应用：即使租约仍有效、旧帧/旧几何不再约束，
    // 点击/滑动/按键也必须由实时前台白名单拒绝，不能操作其他应用内容。
    h.screen.activity = 'com.other.app/.MainActivity';
    const deniedTap = await h.adapter.act(
      makeCmd(h, { action: 'click', target: point, ...manual }),
      h.ops.ctx,
    );
    expectNotApplied(deniedTap, 'PERMISSION_DENIED', 'package_not_allowed');
    if (deniedTap.outcome === 'not_applied') {
      expect(deniedTap.error.details?.package).toBe('com.other.app');
    }
    expect(tapCalls(h.port)).toHaveLength(0);

    const deniedSwipe = await h.adapter.act(
      makeCmd(h, {
        action: 'swipe',
        params: { from: { x: 30, y: 80 }, to: { x: 30, y: 20 }, duration_ms: 200 },
        ...manual,
      }),
      h.ops.ctx,
    );
    expectNotApplied(deniedSwipe, 'PERMISSION_DENIED', 'package_not_allowed');
    expect(inputShellCalls(h.port).filter((args) => args[2] === 'swipe')).toHaveLength(0);

    const deniedKey = await h.adapter.act(
      makeCmd(h, { action: 'key', params: { key: 'enter' }, ...manual }),
      h.ops.ctx,
    );
    expectNotApplied(deniedKey, 'PERMISSION_DENIED', 'package_not_allowed');
    expect(keyTapEvents(h.port)).toHaveLength(0);

    // Home/返回是系统导航，保留从其他应用回到已授权应用的逃逸路径。
    const home = await h.adapter.act(makeCmd(h, { action: 'home', ...manual }), h.ops.ctx);
    expect(home).toMatchObject({ outcome: 'applied' });
    const back = await h.adapter.act(makeCmd(h, { action: 'back', ...manual }), h.ops.ctx);
    expect(back).toMatchObject({ outcome: 'applied' });
    expect(keyTapEvents(h.port).map((args) => args[3])).toEqual(['3', '4']);

    // 切回白名单应用后同一无帧直控立即恢复；租约本身始终有效。
    h.screen.activity = `${APP}/.MainActivity`;
    const allowedTap = await h.adapter.act(
      makeCmd(h, { action: 'click', target: point, ...manual }),
      h.ops.ctx,
    );
    expect(allowedTap).toEqual({ outcome: 'applied', detail: { count: 1 } });
    expect(tapCalls(h.port)).toEqual([['shell', 'input', 'tap', '20', '30']]);
  });

  it('launches via monkey without activity and via am start -n with activity', async () => {
    const h = await setup();
    const first = await h.adapter.act(makeCmd(h, { action: 'launch', params: { package: APP } }), h.ops.ctx);
    expect(first).toEqual({ outcome: 'applied', detail: { package: APP } });
    expect(restCalls(h.port)).toContainEqual([
      'shell',
      'monkey',
      '-p',
      APP,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ]);
    const component = 'com.example.app/.MainActivity';
    const second = await h.adapter.act(
      makeCmd(h, { action: 'launch', params: { package: APP, activity: component } }),
      h.ops.ctx,
    );
    expect(second).toEqual({ outcome: 'applied', detail: { package: APP, activity: component } });
    expect(restCalls(h.port)).toContainEqual(['shell', 'am', 'start', '-n', component]);
  });

  it('maps explicit launch errors to not_applied without leaking output', async () => {
    const h = await setup();
    h.port.on(/^shell am start -n /, () => ({
      stdout:
        'Starting: Intent { cmp=com.example.app/.Missing }\nError type 3\nError: Activity class {com.example.app/com.example.app.Missing} does not exist. SECRET_LAUNCH_TOKEN\n',
      code: 0,
    }));
    const out = await h.adapter.act(
      makeCmd(h, { action: 'launch', params: { package: APP, activity: 'com.example.app/.Missing' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'ADAPTER_UNAVAILABLE', 'launch_failed');
    if (out.outcome === 'not_applied') expect(JSON.stringify(out.error)).not.toContain('SECRET_LAUNCH_TOKEN');

    h.port.on(/^shell monkey /, () => ({
      stdout: 'Permission Denial: starting Intent SECRET_PERM\n',
      code: 0,
    }));
    const denied = await h.adapter.act(makeCmd(h, { action: 'launch', params: { package: APP } }), h.ops.ctx);
    expectNotApplied(denied, 'PERMISSION_DENIED', 'launch_denied');
    if (denied.outcome === 'not_applied') expect(JSON.stringify(denied.error)).not.toContain('SECRET_PERM');
  });

  it('validates launch package/activity syntax and rejects unsupported actions', async () => {
    const h = await setup();
    const badPkg = await h.adapter.act(
      makeCmd(h, { action: 'launch', params: { package: 'bad package!' } }),
      h.ops.ctx,
    );
    expectNotApplied(badPkg, 'INVALID_ARGUMENT', 'invalid_package');
    const badActivity = await h.adapter.act(
      makeCmd(h, { action: 'launch', params: { package: APP, activity: 'com.other.app/.MainActivity' } }),
      h.ops.ctx,
    );
    expectNotApplied(badActivity, 'INVALID_ARGUMENT', 'invalid_activity');
    const navigate = await h.adapter.act(
      makeCmd(h, { action: 'navigate', params: { url: 'https://example.com/' } }),
      h.ops.ctx,
    );
    expectNotApplied(navigate, 'CAPABILITY_UNSUPPORTED', 'action_not_supported');
    const switchContext = await h.adapter.act(
      makeCmd(h, { action: 'switch_context', params: { frame_path: ['main'] } }),
      h.ops.ctx,
    );
    expectNotApplied(switchContext, 'CAPABILITY_UNSUPPORTED', 'action_not_supported');
    // 非法 launch 在参数预检阶段即失败，绝不执行 am start / monkey。
    const launchCommands = restCalls(h.port).filter((a) => a[1] === 'am' || a[1] === 'monkey');
    expect(launchCommands).toHaveLength(0);
  });

  it('turns a timeout after dispatching a key into unknown', async () => {
    const h = await setup({ config: { timeout_ms: 60 } });
    h.port.on(/^shell input keyevent /, () => ({ hang: true, tag: 'keyevent-hang' }));
    const out = await h.adapter.act(makeCmd(h, { action: 'key', params: { key: 'enter' } }), h.ops.ctx);
    expect(out.outcome).toBe('unknown');
    if (out.outcome === 'unknown') expect(out.error.details?.reason).toBe('adb_timeout');
    expect(h.port.handles.find((handle) => handle.tag === 'keyevent-hang')?.killed).toBe(true);
  });
});

// ===========================================================================
// Enhanced text input: ADBKeyboard
// ===========================================================================

const LATIN_IME = 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME';
const ADB_IME = 'com.android.adbkeyboard/.AdbIME';

function installAdbKeyboard(port: ScriptedProcessPort, imes: string[] = [LATIN_IME, ADB_IME]): void {
  port.on(/^shell ime list -s$/, () => ({ stdout: `${imes.join('\n')}\n` }));
  port.on(/^shell settings get secure default_input_method$/, () => ({ stdout: `${LATIN_IME}\n` }));
  port.on(/^shell ime set /, (rest) => ({ stdout: `Input method ${rest[3]} selected\n` }));
  port.on(/^shell am broadcast -a ADB_CLEAR_TEXT$/, () => ({ stdout: 'Broadcast completed: result=0\n' }));
  port.on(/^shell am broadcast -a ADB_INPUT_B64 /, () => ({ stdout: 'Broadcast completed: result=0\n' }));
}

describe('AdbAdapter act: ADBKeyboard text channel', () => {
  it('broadcasts non-ASCII input as base64 through ADB_INPUT_B64 and restores the original IME', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    const text = '你好, world';
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: { kind: 'focus' }, params: { text } }),
      h.ops.ctx,
    );
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: [...text].length } });
    const rest = restCalls(h.port).map((a) => a.join(' '));
    const listIndex = rest.indexOf('shell ime list -s');
    const getIndex = rest.indexOf('shell settings get secure default_input_method');
    const setAdbIndex = rest.indexOf(`shell ime set ${ADB_IME}`);
    const broadcastIndex = rest.indexOf(
      `shell am broadcast -a ADB_INPUT_B64 --es msg ${Buffer.from(text, 'utf8').toString('base64')}`,
    );
    const restoreIndex = rest.lastIndexOf(`shell ime set ${LATIN_IME}`);
    expect(listIndex).toBeGreaterThan(-1);
    expect(getIndex).toBeGreaterThan(-1);
    expect(setAdbIndex).toBeGreaterThan(getIndex);
    expect(broadcastIndex).toBeGreaterThan(setAdbIndex);
    expect(restoreIndex).toBeGreaterThan(broadcastIndex);
    expect(textInputCalls(h.port)).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(text);
    expect(JSON.stringify(out)).not.toContain(Buffer.from(text, 'utf8').toString('base64'));
  });

  it('keeps the plain ASCII safe subset on input text without touching the IME', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: { kind: 'focus' }, params: { text: 'abc 123' } }),
      h.ops.ctx,
    );
    expect(out.outcome).toBe('applied');
    expect(textInputCalls(h.port)).toEqual([['shell', 'input', 'text', 'abc%s123']]);
    expect(restCalls(h.port).filter((a) => a[1] === 'ime')).toHaveLength(0);
    expect(restCalls(h.port).filter((a) => a[1] === 'am')).toHaveLength(0);
  });

  it('implements set_text as live tap + ADB_CLEAR_TEXT + ADB_INPUT_B64 with IME restore', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    const target = await usernameTarget();
    const text = '新值 abc';
    const out = await h.adapter.act(makeCmd(h, { action: 'set_text', target, params: { text } }), h.ops.ctx);
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: [...text].length } });
    const rest = restCalls(h.port).map((a) => a.join(' '));
    const tapIndex = rest.indexOf('shell input tap 50 95');
    const clearIndex = rest.indexOf('shell am broadcast -a ADB_CLEAR_TEXT');
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const inputIndex = rest.indexOf(`shell am broadcast -a ADB_INPUT_B64 --es msg ${b64}`);
    const restoreIndex = rest.lastIndexOf(`shell ime set ${LATIN_IME}`);
    expect(tapIndex).toBeGreaterThan(-1);
    expect(clearIndex).toBeGreaterThan(tapIndex);
    expect(inputIndex).toBeGreaterThan(clearIndex);
    expect(restoreIndex).toBeGreaterThan(inputIndex);
    // clear 必须在输入之前；空 set_text 只发送 ADB_CLEAR_TEXT。
    const h2 = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h2.port);
    const cleared = await h2.adapter.act(
      makeCmd(h2, { action: 'set_text', target, params: { text: '' } }),
      h2.ops.ctx,
    );
    expect(cleared).toEqual({ outcome: 'applied', detail: { text_length: 0 } });
    const rest2 = restCalls(h2.port).map((a) => a.join(' '));
    expect(rest2).toContain('shell am broadcast -a ADB_CLEAR_TEXT');
    expect(rest2.some((c) => c.startsWith('shell am broadcast -a ADB_INPUT_B64'))).toBe(false);
    expect(rest2.some((c) => c.startsWith('shell input text'))).toBe(false);
  });

  it('rejects when ADBKeyboard is not enabled, without tapping or broadcasting', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port, [LATIN_IME]);
    const target = await usernameTarget();
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target, params: { text: '你好' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'adb_keyboard_unavailable');
    expect(tapCalls(h.port)).toHaveLength(0);
    expect(restCalls(h.port).some((a) => a[1] === 'am')).toBe(false);
    expect(restCalls(h.port).some((a) => a[1] === 'ime' && a[2] === 'set')).toBe(false);
  });

  it('rejects on IME switch failure before focusing or broadcasting', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    h.port.on(/^shell ime set com.android.adbkeyboard/, () => ({
      stdout: 'Error: Unknown input method\n',
      code: 1,
    }));
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: { kind: 'focus' }, params: { text: '你好' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'adb_keyboard_unavailable');
    expect(tapCalls(h.port)).toHaveLength(0);
    expect(restCalls(h.port).some((a) => a[1] === 'am')).toBe(false);
  });

  it('maps a definite broadcast error to not_applied and still restores the IME', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    h.port.on(/^shell am broadcast -a ADB_INPUT_B64 /, () => ({
      stdout: 'Error: broadcast rejected\n',
      code: 0,
    }));
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target: { kind: 'focus' }, params: { text: '你好' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'adb_keyboard_unavailable');
    if (out.outcome === 'not_applied') expect(JSON.stringify(out.error)).not.toContain('broadcast rejected');
    const rest = restCalls(h.port).map((a) => a.join(' '));
    expect(rest.lastIndexOf(`shell ime set ${LATIN_IME}`)).toBeGreaterThan(
      rest.findIndex((c) => c.startsWith('shell am broadcast -a ADB_INPUT_B64')),
    );
  });

  it('does not use ADBKeyboard for set_text when the channel is none', async () => {
    const h = await setup();
    const out = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target: await usernameTarget(), params: { text: 'abc' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'set_text_requires_enhancement');
  });

  it('returns unknown when set_text already cleared the field but the follow-up broadcast fails', async () => {
    const h = await setup({ config: { non_ascii_input: 'adb_keyboard' } });
    installAdbKeyboard(h.port);
    h.port.on(/^shell am broadcast -a ADB_INPUT_B64 /, () => ({
      stdout: 'Error: broadcast rejected\n',
      code: 0,
    }));
    const out = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target: await usernameTarget(), params: { text: '新值' } }),
      h.ops.ctx,
    );
    expect(out.outcome).toBe('unknown');
    if (out.outcome === 'unknown') {
      expect(out.error.code).toBe('ACTION_UNCERTAIN');
      expect(out.error.details?.reason).toBe('adb_keyboard_input_failed_after_clear');
    }
    const rest = restCalls(h.port).map((a) => a.join(' '));
    expect(rest).toContain('shell am broadcast -a ADB_CLEAR_TEXT');
    expect(rest.lastIndexOf(`shell ime set ${LATIN_IME}`)).toBeGreaterThan(
      rest.findIndex((c) => c.startsWith('shell am broadcast -a ADB_INPUT_B64')),
    );
  });
});

// ===========================================================================
// Enhanced text input: Appium UiAutomator2 (HTTP only; never kills external Appium)
// ===========================================================================

const APPIUM_BASE = 'http://127.0.0.1:4723';
const APPIUM_SID = 'appium-sess-1';
const APPIUM_EID = 'elem-1';
const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

function installAppiumRoutes(port: ScriptedProcessPort): void {
  port.onHttp((req) => {
    if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session`) {
      return jsonResponse(200, { value: { sessionId: APPIUM_SID, capabilities: {} } });
    }
    if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session/${APPIUM_SID}/element`) {
      return jsonResponse(200, { value: { [W3C_ELEMENT_KEY]: APPIUM_EID } });
    }
    if (
      req.method === 'POST' &&
      req.url === `${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`
    ) {
      return jsonResponse(200, { value: null });
    }
    if (
      req.method === 'POST' &&
      req.url === `${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/clear`
    ) {
      return jsonResponse(200, { value: null });
    }
    if (req.method === 'GET' && req.url === `${APPIUM_BASE}/session/${APPIUM_SID}/element/active`) {
      return jsonResponse(200, { value: { ELEMENT: APPIUM_EID } });
    }
    if (req.method === 'DELETE' && req.url === `${APPIUM_BASE}/session/${APPIUM_SID}`) {
      return jsonResponse(200, { value: null });
    }
    return jsonResponse(404, { value: { error: 'unknown command', message: 'not found' } });
  });
}

describe('AdbAdapter act: Appium UiAutomator2 channel', () => {
  it('locates the element by resource-id, sends Unicode text via W3C value API and deletes its own session on close', async () => {
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    installAppiumRoutes(h.port);
    const target = await usernameTarget();
    const text = '你好世界';
    const out = await h.adapter.act(makeCmd(h, { action: 'input', target, params: { text } }), h.ops.ctx);
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: 4 } });
    expect(h.port.httpCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${APPIUM_BASE}/session`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`,
    ]);
    const createBody = JSON.parse(h.port.httpCalls[0]!.bodyText) as {
      capabilities: { alwaysMatch: Record<string, unknown> };
    };
    expect(createBody.capabilities.alwaysMatch['appium:udid']).toBe(SERIAL);
    expect(createBody.capabilities.alwaysMatch['appium:automationName']).toBe('UiAutomator2');
    const findBody = JSON.parse(h.port.httpCalls[1]!.bodyText) as { using: string; value: string };
    expect(findBody.using).toBe('-android uiautomator');
    expect(findBody.value).toContain('com.example.app:id/username');
    expect(findBody.value.startsWith('new UiSelector().resourceId(')).toBe(true);
    const valueBody = JSON.parse(h.port.httpCalls[2]!.bodyText) as { text: string; value: string[] };
    expect(valueBody.text).toBe(text);
    expect(valueBody.value).toEqual([...text]);
    expect(textInputCalls(h.port)).toHaveLength(0);
    expect(restCalls(h.port).filter((a) => a[1] === 'ime' || a[1] === 'am')).toHaveLength(0);
    // live 复核的 dump 仍发生在 Appium 调用之前。
    expect(restCalls(h.port).some((a) => a[1] === 'uiautomator' && a[2] === 'dump')).toBe(true);

    await h.adapter.closeSession(h.session, 'idle_timeout', h.ops.ctx);
    const deletes = h.port.httpCalls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe(`${APPIUM_BASE}/session/${APPIUM_SID}`);
  });

  it('reuses the owned Appium session, supports xpath locators and active-element input', async () => {
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    installAppiumRoutes(h.port);
    const xpathTarget: ActionCommandDispatch['target'] = {
      kind: 'element',
      locator: { type: 'xpath', value: '/hierarchy/node[1]/node[2]' },
      frame_path: ['main'],
      bounds_capture: { x: 10, y: 80, w: 80, h: 30 },
    };
    const first = await h.adapter.act(
      makeCmd(h, { action: 'input', target: xpathTarget, params: { text: 'abc' } }),
      h.ops.ctx,
    );
    const second = await h.adapter.act(
      makeCmd(h, { action: 'input', target: xpathTarget, params: { text: 'def' } }),
      h.ops.ctx,
    );
    const focus = await h.adapter.act(
      makeCmd(h, {
        action: 'input',
        target: { kind: 'focus', frame_path: ['main'] },
        params: { text: '直接输入' },
      }),
      h.ops.ctx,
    );
    expect(first.outcome).toBe('applied');
    expect(second.outcome).toBe('applied');
    expect(focus.outcome).toBe('applied');
    const routes = h.port.httpCalls.map((c) => `${c.method} ${c.url}`);
    expect(routes.filter((r) => r === `POST ${APPIUM_BASE}/session`)).toHaveLength(1);
    expect(routes).toEqual([
      `POST ${APPIUM_BASE}/session`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`,
      `GET ${APPIUM_BASE}/session/${APPIUM_SID}/element/active`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`,
    ]);
    const findBodies = h.port.httpCalls
      .filter((c) => c.url.endsWith('/element'))
      .map((c) => JSON.parse(c.bodyText) as { using: string; value: string });
    expect(findBodies[0]).toEqual({ using: 'xpath', value: '/hierarchy/node[1]/node[2]' });
    const focusValue = JSON.parse(h.port.httpCalls[6]!.bodyText) as { text: string };
    expect(focusValue.text).toBe('直接输入');
  });

  it('implements set_text as clear + value (empty text only clears)', async () => {
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    installAppiumRoutes(h.port);
    const target = await usernameTarget();
    const out = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target, params: { text: '新值' } }),
      h.ops.ctx,
    );
    expect(out).toEqual({ outcome: 'applied', detail: { text_length: 2 } });
    expect(h.port.httpCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${APPIUM_BASE}/session`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/clear`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/value`,
    ]);
    expect(JSON.parse(h.port.httpCalls[3]!.bodyText)).toEqual({ text: '新值', value: ['新', '值'] });

    const before = h.port.httpCalls.length;
    const cleared = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target, params: { text: '' } }),
      h.ops.ctx,
    );
    expect(cleared).toEqual({ outcome: 'applied', detail: { text_length: 0 } });
    const added = h.port.httpCalls.slice(before).map((c) => `${c.method} ${c.url}`);
    expect(added).toEqual([
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element`,
      `POST ${APPIUM_BASE}/session/${APPIUM_SID}/element/${APPIUM_EID}/clear`,
    ]);
  });

  it('maps Appium session/element failures to not_applied INPUT_UNSUPPORTED appium_input_unavailable', async () => {
    // 服务端返回 500：创建会话失败。
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    h.port.onHttp(() =>
      jsonResponse(500, { value: { error: 'session not created', message: 'SECRET_APPIUM_DETAIL' } }),
    );
    const target = await usernameTarget();
    const out = await h.adapter.act(
      makeCmd(h, { action: 'input', target, params: { text: '你好' } }),
      h.ops.ctx,
    );
    expectNotApplied(out, 'INPUT_UNSUPPORTED', 'appium_input_unavailable');
    if (out.outcome === 'not_applied')
      expect(JSON.stringify(out.error)).not.toContain('SECRET_APPIUM_DETAIL');
    expect(h.port.httpCalls.filter((c) => c.url.endsWith('/element'))).toHaveLength(0);

    // 找到会话但元素不存在。
    const h2 = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    h2.port.onHttp((req) => {
      if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session`)
        return jsonResponse(200, { value: { sessionId: APPIUM_SID } });
      return jsonResponse(404, { value: { error: 'no such element', message: 'SECRET_ELEMENT_DETAIL' } });
    });
    const missing = await h2.adapter.act(
      makeCmd(h2, { action: 'input', target, params: { text: '你好' } }),
      h2.ops.ctx,
    );
    expectNotApplied(missing, 'INPUT_UNSUPPORTED', 'appium_input_unavailable');
    if (missing.outcome === 'not_applied')
      expect(JSON.stringify(missing.error)).not.toContain('SECRET_ELEMENT_DETAIL');

    // 无 active element。
    const h3 = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    h3.port.onHttp((req) => {
      if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session`)
        return jsonResponse(200, { value: { sessionId: APPIUM_SID } });
      if (req.url.endsWith('/element/active')) return jsonResponse(200, { value: null });
      return jsonResponse(404, { value: { error: 'unknown command' } });
    });
    const noActive = await h3.adapter.act(
      makeCmd(h3, { action: 'input', target: { kind: 'focus' }, params: { text: '你好' } }),
      h3.ops.ctx,
    );
    expectNotApplied(noActive, 'INPUT_UNSUPPORTED', 'appium_input_unavailable');
  });

  it('maps a clear HTTP rejection to not_applied but a failed value after clear or a transport error to unknown', async () => {
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    h.port.onHttp((req) => {
      if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session`)
        return jsonResponse(200, { value: { sessionId: APPIUM_SID } });
      if (req.url.endsWith('/element'))
        return jsonResponse(200, { value: { [W3C_ELEMENT_KEY]: APPIUM_EID } });
      if (req.url.endsWith('/clear')) return jsonResponse(500, { value: { error: 'unknown error' } });
      return jsonResponse(200, { value: null });
    });
    const target = await usernameTarget();
    const clearedFail = await h.adapter.act(
      makeCmd(h, { action: 'set_text', target, params: { text: '新值' } }),
      h.ops.ctx,
    );
    expectNotApplied(clearedFail, 'INPUT_UNSUPPORTED', 'appium_input_unavailable');
    expect(h.port.httpCalls.some((c) => c.url.endsWith('/value'))).toBe(false);

    // clear 成功但 value 传输异常：文本可能已清空 → unknown。
    const h2 = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    h2.port.onHttp((req) => {
      if (req.method === 'POST' && req.url === `${APPIUM_BASE}/session`)
        return jsonResponse(200, { value: { sessionId: APPIUM_SID } });
      if (req.url.endsWith('/element'))
        return jsonResponse(200, { value: { [W3C_ELEMENT_KEY]: APPIUM_EID } });
      if (req.url.endsWith('/clear')) return jsonResponse(200, { value: null });
      if (req.url.endsWith('/value')) throw new Error('socket hang up');
      return jsonResponse(200, { value: null });
    });
    const partial = await h2.adapter.act(
      makeCmd(h2, { action: 'set_text', target, params: { text: '新值' } }),
      h2.ops.ctx,
    );
    expect(partial.outcome).toBe('unknown');
    if (partial.outcome === 'unknown') expect(partial.error.code).toBe('ACTION_UNCERTAIN');
  });

  it('deletes its owned Appium session on dispose without spawning or killing an external server', async () => {
    const h = await setup({ config: { non_ascii_input: 'appium_uiautomator2' } });
    installAppiumRoutes(h.port);
    const target = await usernameTarget();
    const started = await h.adapter.act(
      makeCmd(h, { action: 'input', target, params: { text: '你好' } }),
      h.ops.ctx,
    );
    expect(started.outcome).toBe('applied');
    await h.adapter.dispose();
    const deletes = h.port.httpCalls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe(`${APPIUM_BASE}/session/${APPIUM_SID}`);
    // 没有任何针对 appium 进程的 spawn / kill 命令。
    expect(h.port.calls.every((args) => args[0] !== 'appium' && args[0] !== 'pkill')).toBe(true);
    expect(h.port.calls.some((args) => args.includes('kill-server'))).toBe(false);
  });
});

// ===========================================================================
// APK metadata + install / uninstall
// ===========================================================================

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造最小 AXML：字符串池 [manifest, package, <pkg>] + manifest 根节点一个 package 属性。 */
function buildAxml(packageName: string): Uint8Array {
  const strings = ['manifest', 'package', packageName];
  const offsets: number[] = [];
  const parts: Buffer[] = [];
  let offset = 0;
  for (const value of strings) {
    offsets.push(offset);
    const text = Buffer.from(value, 'utf8');
    // UTF-8 字符串池格式：[utf16长度][byte长度][bytes][0]
    const part = Buffer.concat([Buffer.from([text.length, text.length]), text, Buffer.from([0])]);
    parts.push(part);
    offset += part.length;
  }
  let data = Buffer.concat(parts);
  const padding = (4 - (data.length % 4)) % 4;
  if (padding > 0) data = Buffer.concat([data, Buffer.alloc(padding)]);
  const stringsStart = 28 + strings.length * 4;
  const poolSize = stringsStart + data.length;
  const pool = Buffer.alloc(poolSize);
  pool.writeUInt16LE(0x0001, 0);
  pool.writeUInt16LE(28, 2);
  pool.writeUInt32LE(poolSize, 4);
  pool.writeUInt32LE(strings.length, 8);
  pool.writeUInt32LE(0, 12);
  pool.writeUInt32LE(0x100, 16); // UTF8_FLAG
  pool.writeUInt32LE(stringsStart, 20);
  pool.writeUInt32LE(0, 24);
  offsets.forEach((value, index) => pool.writeUInt32LE(value, 28 + index * 4));
  data.copy(pool, stringsStart);

  const element = Buffer.alloc(56);
  element.writeUInt16LE(0x0102, 0); // RES_XML_START_ELEMENT_TYPE
  element.writeUInt16LE(16, 2);
  element.writeUInt32LE(56, 4);
  element.writeUInt32LE(1, 8); // lineNumber
  element.writeUInt32LE(0xffffffff, 12); // comment
  element.writeUInt32LE(0xffffffff, 16); // ns
  element.writeUInt32LE(0, 20); // element name index → manifest
  element.writeUInt16LE(20, 24); // attributeStart
  element.writeUInt16LE(20, 26); // attributeSize
  element.writeUInt16LE(1, 28); // attributeCount
  element.writeUInt16LE(0, 30); // idIndex
  element.writeUInt16LE(0, 32); // classIndex
  element.writeUInt16LE(0, 34); // styleIndex
  // attribute: ns=0xffffffff, name=1(package), rawValue=2(pkg), typedValue TYPE_STRING → 2
  element.writeUInt32LE(0xffffffff, 36);
  element.writeUInt32LE(1, 40);
  element.writeUInt32LE(2, 44);
  element.writeUInt16LE(8, 48);
  element.writeUInt8(0, 50);
  element.writeUInt8(0x03, 51);
  element.writeUInt32LE(2, 52);

  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + poolSize + 56, 4);
  return new Uint8Array(Buffer.concat([header, pool, element]));
}

/** 构造只含 AndroidManifest.xml 的最小 ZIP（stored 或 deflate）。 */
function buildApk(packageName: string, method: 0 | 8 = 0): Uint8Array {
  const name = Buffer.from('AndroidManifest.xml', 'utf8');
  const manifest = Buffer.from(buildAxml(packageName));
  const compressed = method === 8 ? deflateRawSync(manifest) : manifest;
  const crc = crc32(manifest);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(0, 10);
  local.writeUInt32LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(manifest.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  name.copy(local, 30);
  const centralOffset = local.length + compressed.length;
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(manifest.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([local, compressed, central, eocd]));
}

let tempRoot: string | null = null;
let apkCounter = 0;

async function writeApkFixture(
  packageName: string,
  opts: { method?: 0 | 8; raw?: Uint8Array } = {},
): Promise<string> {
  if (tempRoot === null) tempRoot = await mkdtemp(path.join(tmpdir(), 'adb-adapter-test-'));
  apkCounter += 1;
  const file = path.join(tempRoot, `fixture-${apkCounter}.apk`);
  const bytes = opts.raw ?? buildApk(packageName, opts.method ?? 0);
  await writeFile(file, Buffer.from(bytes));
  return file;
}

afterAll(async () => {
  if (tempRoot !== null) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

describe('AdbAdapter APK metadata & install/uninstall', () => {
  it('extracts package from stored and deflated binary AndroidManifest.xml', async () => {
    const stored = await writeApkFixture('com.example.demo', { method: 0 });
    const deflated = await writeApkFixture('com.example.zipped', { method: 8 });
    expect(await readApkManifestPackage(stored)).toBe('com.example.demo');
    expect(await readApkManifestPackage(deflated)).toBe('com.example.zipped');
  });

  it('installs an APK after verifying its manifest package, reporting package/completed only', async () => {
    const h = await setup();
    const apk = await writeApkFixture('com.example.demo');
    let installArgs: string[] | null = null;
    h.port.on(/^install -r /, (rest) => {
      installArgs = rest;
      return { stdout: 'Performing Streamed Install\nSuccess\n' };
    });
    const out = await h.adapter.act(
      makeCmd(h, { action: 'install', params: { package: 'com.example.demo', apk_path: apk } }),
      h.ops.ctx,
    );
    expect(out).toEqual({ outcome: 'applied', detail: { package: 'com.example.demo', completed: true } });
    expect(installArgs).toEqual(['install', '-r', apk]);
    expect(restCalls(h.port)).toContainEqual(['install', '-r', apk]);
    // 不传 -g / --grant-all-runtime-permissions。
    expect(restCalls(h.port).some((a) => a[0] === 'install' && a.includes('-g'))).toBe(false);
  });

  it('refuses manifest package mismatch, corrupt/missing APK and invalid paths before install', async () => {
    const h = await setup();
    const apk = await writeApkFixture('com.example.demo');
    const mismatch = await h.adapter.act(
      makeCmd(h, { action: 'install', params: { package: 'com.example.other', apk_path: apk } }),
      h.ops.ctx,
    );
    expectNotApplied(mismatch, 'PERMISSION_DENIED', 'apk_package_mismatch');

    const corruptPath = await writeApkFixture('unused', { raw: new TextEncoder().encode('not an apk') });
    const corrupt = await h.adapter.act(
      makeCmd(h, { action: 'install', params: { package: 'com.example.demo', apk_path: corruptPath } }),
      h.ops.ctx,
    );
    expectNotApplied(corrupt, 'INPUT_UNSUPPORTED', 'apk_metadata_unavailable');

    const missingPath = path.join(tempRoot!, 'does-not-exist.apk');
    const missing = await h.adapter.act(
      makeCmd(h, { action: 'install', params: { package: 'com.example.demo', apk_path: missingPath } }),
      h.ops.ctx,
    );
    expectNotApplied(missing, 'INPUT_UNSUPPORTED', 'apk_metadata_unavailable');

    const relative = await h.adapter.act(
      makeCmd(h, {
        action: 'install',
        params: { package: 'com.example.demo', apk_path: 'relative/app.apk' },
      }),
      h.ops.ctx,
    );
    expectNotApplied(relative, 'INVALID_ARGUMENT', 'apk_path_invalid');
    expect(restCalls(h.port).filter((a) => a[0] === 'install')).toHaveLength(0);
  });

  it('maps explicit device install failure to not_applied and timeout to unknown', async () => {
    const h = await setup();
    const apk = await writeApkFixture('com.example.demo');
    h.port.on(/^install -r /, () => ({
      stdout: 'adb: failed to install SECRET_INSTALL_LOG: Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n',
      code: 1,
    }));
    const failed = await h.adapter.act(
      makeCmd(h, { action: 'install', params: { package: 'com.example.demo', apk_path: apk } }),
      h.ops.ctx,
    );
    expectNotApplied(failed, 'ADAPTER_UNAVAILABLE', 'install_failed');
    if (failed.outcome === 'not_applied') {
      expect(failed.error.details?.failure).toBe('INSTALL_FAILED_VERSION_DOWNGRADE');
      expect(JSON.stringify(failed.error)).not.toContain('SECRET_INSTALL_LOG');
    }

    const h2 = await setup({ config: { timeout_ms: 60 } });
    const apk2 = await writeApkFixture('com.example.demo');
    h2.port.on(/^install -r /, () => ({ hang: true, tag: 'install-hang' }));
    const timedOut = await h2.adapter.act(
      makeCmd(h2, { action: 'install', params: { package: 'com.example.demo', apk_path: apk2 } }),
      h2.ops.ctx,
    );
    expect(timedOut.outcome).toBe('unknown');
    if (timedOut.outcome === 'unknown') expect(timedOut.error.details?.reason).toBe('adb_timeout');
    expect(h2.port.handles.find((handle) => handle.tag === 'install-hang')?.killed).toBe(true);
  });

  it('uninstalls with optional -k and reports success only on Success output', async () => {
    const h = await setup();
    h.port.on(/^uninstall /, () => ({ stdout: 'Success\n' }));
    const kept = await h.adapter.act(
      makeCmd(h, { action: 'uninstall', params: { package: APP, keep_data: true } }),
      h.ops.ctx,
    );
    expect(kept).toEqual({ outcome: 'applied', detail: { package: APP, completed: true } });
    expect(restCalls(h.port)).toContainEqual(['uninstall', '-k', APP]);
    const plain = await h.adapter.act(
      makeCmd(h, { action: 'uninstall', params: { package: APP, keep_data: false } }),
      h.ops.ctx,
    );
    expect(plain.outcome).toBe('applied');
    expect(restCalls(h.port)).toContainEqual(['uninstall', APP]);

    h.port.on(/^uninstall /, () => ({
      stdout: 'Failure [DELETE_FAILED_INTERNAL_ERROR] SECRET_UNINSTALL_LOG\n',
      code: 1,
    }));
    const failed = await h.adapter.act(
      makeCmd(h, { action: 'uninstall', params: { package: APP } }),
      h.ops.ctx,
    );
    expectNotApplied(failed, 'ADAPTER_UNAVAILABLE', 'uninstall_failed');
    if (failed.outcome === 'not_applied') {
      expect(failed.error.details?.failure).toBe('DELETE_FAILED_INTERNAL_ERROR');
      expect(JSON.stringify(failed.error)).not.toContain('SECRET_UNINSTALL_LOG');
    }
    const badPackage = await h.adapter.act(
      makeCmd(h, { action: 'uninstall', params: { package: 'not a package' } }),
      h.ops.ctx,
    );
    expectNotApplied(badPackage, 'INVALID_ARGUMENT');
  });
});

// ===========================================================================
// metrics / health / dispose
// ===========================================================================

function installMetricsDefaults(port: ScriptedProcessPort): void {
  port.on(/^shell dumpsys battery$/, () => ({
    stdout:
      'Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  level: 77\n  scale: 100\n  voltage: 4000\n',
  }));
  port.on(/^shell dumpsys meminfo com\.example\.app$/, () => ({
    stdout:
      'Applications Memory Usage (in Kilobytes):\n** MEMINFO in pid 1234 [com.example.app] **\n                   Pss  Private  Private  SwapPss\n  TOTAL PSS:  2048  TOTAL RSS: 4096  TOTAL SWAP PSS: 0\n',
  }));
  port.on(/^shell dumpsys cpuinfo$/, () => ({
    stdout:
      'Load: 1.0 / 1.0 / 0.9\n  12.5% 1234/com.example.app: 5% user + 7.5% kernel\n  0.2% 999/com.example.app.helper: 0% user + 0.2% kernel\n',
  }));
}

describe('AdbAdapter metrics, health and dispose', () => {
  it('collects battery, app memory, app cpu and adb latency with safe OS/adapter sources', async () => {
    const h = await setup();
    installMetricsDefaults(h.port);
    const batch = await h.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1_000 },
      h.ops.ctx,
    );
    expect(batch.captured_at_ms).toBe(h.clock.wall_now_ms());
    const byName = new Map(batch.items.map((item) => [item.name, item]));
    expect(byName.get('battery_pct')).toEqual({ name: 'battery_pct', value: 77, unit: 'pct', source: 'os' });
    expect(byName.get('app.mem_bytes')).toEqual({
      name: 'app.mem_bytes',
      value: 2048 * 1024,
      unit: 'bytes',
      source: 'adapter',
    });
    expect(byName.get('app.cpu_pct')).toEqual({
      name: 'app.cpu_pct',
      value: 12.5,
      unit: 'pct',
      source: 'adapter',
    });
    const latency = byName.get('adb.cmd_latency_ms');
    expect(latency?.unit).toBe('ms');
    expect(latency?.source).toBe('adapter');
    expect(typeof latency?.value).toBe('number');
    expect(latency!.value!).toBeGreaterThanOrEqual(0);
    expect(batch.unavailable).toEqual([]);
    expect(restCalls(h.port)).toContainEqual(['shell', 'dumpsys', 'meminfo', APP]);
    expect(restCalls(h.port)).toContainEqual(['shell', 'dumpsys', 'battery']);
    expect(restCalls(h.port)).toContainEqual(['shell', 'dumpsys', 'cpuinfo']);
  });

  it('marks failed metric commands unavailable without throwing', async () => {
    const h = await setup();
    installMetricsDefaults(h.port);
    h.port.on(/^shell dumpsys meminfo /, () => ({
      stdout: 'No process found for: com.example.app\n',
      code: 1,
    }));
    h.port.on(/^shell dumpsys cpuinfo$/, () => ({ stdout: '  0% 1/other\n', code: 0 }));
    const batch = await h.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1_000 },
      h.ops.ctx,
    );
    const byName = new Map(batch.items.map((item) => [item.name, item]));
    expect(byName.get('battery_pct')?.value).toBe(77);
    expect(byName.get('app.mem_bytes')?.value).toBeNull();
    expect(byName.get('app.cpu_pct')?.value).toBeNull();
    expect(batch.unavailable).toEqual(expect.arrayContaining(['app.mem_bytes', 'app.cpu_pct']));
    expect(batch.items).toHaveLength(4);
  });

  it('reports metrics for an unknown session as ADAPTER_UNAVAILABLE', async () => {
    const h = await setup({ open: false });
    await expectAutomationError(
      h.adapter.metrics(
        { session_id: 'missing', epoch: 'ep-1', scope: 'target', window_ms: 1_000 },
        h.ops.ctx,
      ),
      'ADAPTER_UNAVAILABLE',
    );
  });

  it('reuses heavy memory/cpu metrics within the cache window to avoid competing with captures', async () => {
    const h = await setup();
    installMetricsDefaults(h.port);
    const req = { session_id: 's-1', epoch: 'ep-1', scope: 'target' as const, window_ms: 1_000 };
    const first = await h.adapter.metrics(req, h.ops.ctx);
    expect(
      restCalls(h.port).filter(
        (args) => args[1] === 'dumpsys' && (args[2] === 'meminfo' || args[2] === 'cpuinfo'),
      ),
    ).toHaveLength(2);
    // 时钟前进 1s：仍在 5s 重指标缓存窗口内，不再执行 meminfo/cpuinfo。
    h.clock.advance(1_000);
    const second = await h.adapter.metrics(req, h.ops.ctx);
    expect(
      restCalls(h.port).filter(
        (args) => args[1] === 'dumpsys' && (args[2] === 'meminfo' || args[2] === 'cpuinfo'),
      ),
    ).toHaveLength(2);
    expect(second.items).toEqual(first.items);
    // 超过 5s 缓存窗口后重新采样。
    h.clock.advance(5_000);
    await h.adapter.metrics(req, h.ops.ctx);
    expect(
      restCalls(h.port).filter(
        (args) => args[1] === 'dumpsys' && (args[2] === 'meminfo' || args[2] === 'cpuinfo'),
      ),
    ).toHaveLength(4);
  });

  it('reports health connected only for get-state=device and uses safe detail codes', async () => {
    const h = await setup();
    const ok = await h.adapter.health(h.session, h.ops.ctx);
    expect(ok.available).toBe(true);
    expect(ok.connected).toBe(true);
    expect(ok.consecutive_errors).toBe(0);
    expect(ok.owned_processes).toEqual([]);
    expect(ok.detail).toBeUndefined();
    expect(ok.sampled_at_ms).toBe(h.clock.wall_now_ms());

    h.port.on(/^get-state$/, () => ({
      stdout: '',
      stderr: 'error: device offline SECRET_HEALTH_STDERR',
      code: 1,
    }));
    const offline = await h.adapter.health(h.session, h.ops.ctx);
    expect(offline.connected).toBe(false);
    expect(offline.detail).toBe('device_offline');
    expect(JSON.stringify(offline)).not.toContain('SECRET_HEALTH_STDERR');

    h.port.on(/^get-state$/, () => ({ stdout: 'unknown\n', code: 0 }));
    const unknown = await h.adapter.health(h.session, h.ops.ctx);
    expect(unknown.connected).toBe(false);
    expect(unknown.detail).toBe('device_unavailable');

    await h.adapter.closeSession(h.session, 'gone', h.ops.ctx);
    const closed = await h.adapter.health(h.session, h.ops.ctx);
    expect(closed.available).toBe(false);
    expect(closed.connected).toBe(false);
    expect(closed.detail).toBe('session_closed');
  });

  it('lists owned running transient processes in health while a capture command is hung', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ hang: true, tag: 'screencap-health' }));
    const captureOps = ctxFor(h.clock, { timeout_ms: 5_000 });
    const pending = h.adapter.capture(
      captureReq({ need: { image: true, structure: false, pair: false } }),
      captureOps.ctx,
    );
    await waitFor(() => h.port.handles.some((handle) => handle.tag === 'screencap-health'));
    const health = await h.adapter.health(h.session, h.ops.ctx);
    expect(health.connected).toBe(true);
    expect(health.owned_processes).toHaveLength(1);
    expect(health.owned_processes![0]).toMatchObject({ name: 'adb', state: 'running' });
    expect(typeof health.owned_processes![0]!.pid).toBe('number');
    captureOps.controller.abort();
    await expectAutomationError(pending, 'CANCELLED');
    const after = await h.adapter.health(h.session, h.ops.ctx);
    expect(after.owned_processes).toEqual([]);
    captureOps.dispose();
  });

  it('dispose is idempotent, kills hung owned processes, closes sessions and never calls kill-server', async () => {
    const h = await setup();
    h.port.on(/^exec-out screencap -p$/, () => ({ hang: true, tag: 'dispose-hang' }));
    const captureOps = ctxFor(h.clock, { timeout_ms: 5_000 });
    const pending = h.adapter
      .capture(captureReq({ need: { image: true, structure: false, pair: false } }), captureOps.ctx)
      .catch((error: unknown) => error);
    await waitFor(() => h.port.handles.some((handle) => handle.tag === 'dispose-hang'));
    await h.adapter.dispose();
    await h.adapter.dispose();
    expect(h.port.handles.find((handle) => handle.tag === 'dispose-hang')?.killed).toBe(true);
    expect(h.port.calls.some((args) => args.includes('kill-server'))).toBe(false);
    expect(h.port.calls.some((args) => args.includes('start-server'))).toBe(false);
    // dispose 绕过 closeState，必须自行清理各 session 的设备端临时 XML。
    expect(
      restCalls(h.port)
        .map((args) => args.join(' '))
        .some((call) => call.startsWith('shell rm -f /sdcard/dsh_autotest_')),
    ).toBe(true);
    const settled = await pending;
    expect(settled).toBeInstanceOf(AutomationError);
    const probe = await h.adapter.probe(h.ops.ctx);
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.details?.reason).toBe('disposed');
    await expectAutomationError(h.adapter.listTargets(h.ops.ctx), 'ADAPTER_UNAVAILABLE');
    expect(await h.adapter.getCapabilities(h.session, h.ops.ctx)).toEqual([]);
    await expectAutomationError(
      h.adapter.openSession(
        { target: h.target, session_id: 's-new', expected_scope: h.target.scope },
        h.ops.ctx,
      ),
      'ADAPTER_UNAVAILABLE',
    );
    const closedHealth = await h.adapter.health(h.session, h.ops.ctx);
    expect(closedHealth.available).toBe(false);
    expect(closedHealth.connected).toBe(false);
    captureOps.dispose();
  });
});
