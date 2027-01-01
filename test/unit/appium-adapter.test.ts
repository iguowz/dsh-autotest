import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { encodePng } from '../../src/core/image-codec.js';
import { Redactor } from '../../src/core/redactor.js';
import { sha256 } from '../../src/core/canonical.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';
import type {
  AdapterActOutcome,
  AdapterSession,
  ActionCommandDispatch,
  CaptureRequest,
  OperationContext,
  RawCapture,
  RawNode,
} from '../../src/contracts/raw.js';
import type { ActionName, Locator, TargetScope } from '../../src/contracts/types.js';
import type { Clock, HostPorts, HttpResponse, ProcessPort, TimerHandle } from '../../src/ports/core.js';
import {
  APPIUM_ADAPTER_ID,
  AppiumAdapter,
  WDA_BASE_CAPABILITIES,
  WdaXmlError,
  buildNewSessionPayload,
  buildWdaStructure,
  capabilitiesFromStatus,
  createAppiumAdapter,
  decodeScreenshotValue,
  defaultIosTargetId,
  deriveWdaGeometry,
  deviceIosTargetId,
  evaluateWdaSourcePairProof,
  findWdaNodes,
  isWdaSensitiveElement,
  mapWdaRole,
  matchesWdaLocator,
  maxWdaPairAttempts,
  parseAppiumStatus,
  parseElementIdResponse,
  parseNewSessionResponse,
  parseOrientationResponse,
  parseWdaRect,
  parseWdaSourceXml,
  parseWindowRectResponse,
  rotationFromOrientation,
  wdaGeometryDigest,
  type WdaCaptureGeometry,
} from '../../src/adapters/appium/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const APPIUM_URL = 'http://127.0.0.1:4723';
const WDA_URL = 'http://127.0.0.1:8100';

const DEFAULT_SOURCE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<AppiumAUT>',
  '  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="com.example.app" label="Demo" enabled="true" visible="true" x="0" y="0" width="60" height="100">',
  '    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="title" label="Welcome" value="Welcome" enabled="true" visible="true" x="5" y="2" width="50" height="8"/>',
  '    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Hello" enabled="true" visible="true" x="5" y="11" width="30" height="5"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="10" y="20" width="40" height="12" index="0"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="dup" label="Dup" enabled="true" visible="true" x="10" y="40" width="40" height="12"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="dup" label="Dup" enabled="true" visible="true" x="10" y="55" width="40" height="12"/>',
  '    <XCUIElementTypeTextField type="XCUIElementTypeTextField" name="userField" label="Username" value="alice" enabled="true" visible="true" x="5" y="70" width="50" height="10"/>',
  '    <XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" name="passwordField" label="Password" value="hunter2" enabled="true" visible="true" x="5" y="82" width="50" height="10"/>',
  '    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Row text" enabled="true" visible="true" x="5" y="92" width="20" height="3"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="hiddenBtn" label="Hidden" enabled="true" visible="false" x="30" y="92" width="10" height="4"/>',
  '    <XCUIElementTypeCell type="XCUIElementTypeCell" name="row1" label="Row 1" enabled="true" visible="true" x="40" y="92" width="19" height="6"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="edgeBtn" label="Edge" enabled="true" visible="true" x="50" y="95" width="20" height="10"/>',
  '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="offBtn" label="Off" enabled="true" visible="true" x="70" y="10" width="10" height="10"/>',
  '  </XCUIElementTypeApplication>',
  '</AppiumAUT>',
].join('\n');

const TEXT_LOCATOR_XML = [
  '<XCUIElementTypeApplication name="app" label="App" x="0" y="0" width="60" height="100">',
  '  <XCUIElementTypeStaticText label="Only" x="1" y="1" width="10" height="5"/>',
  '  <XCUIElementTypeStaticText label="Dup" x="1" y="10" width="10" height="5"/>',
  '  <XCUIElementTypeStaticText label="Dup" x="1" y="20" width="10" height="5"/>',
  '  <XCUIElementTypeButton label="Go" x="1" y="30" width="10" height="5"/>',
  '  <XCUIElementTypeButton label="Go" x="1" y="40" width="10" height="5"/>',
  '  <XCUIElementTypeTextField label="Field" value="alpha" x="1" y="50" width="20" height="8"/>',
  '  <XCUIElementTypeTextField label="Field" value="beta" x="1" y="60" width="20" height="8"/>',
  '</XCUIElementTypeApplication>',
].join('');

const STRUCTURE_CTX = {
  capture_seq: 3,
  width: 60,
  height: 100,
  window: { x: 0, y: 0, width: 60, height: 100 },
  rotation: 0 as const,
  device_pixel_ratio: 1,
  foreground_app: 'com.example.app',
};

function solidRgba(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = rgb[0];
    rgba[i + 1] = rgb[1];
    rgba[i + 2] = rgb[2];
    rgba[i + 3] = 255;
  }
  return rgba;
}

function noisyRgba(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  let state = 0x12345678;
  for (let i = 0; i < rgba.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    rgba[i] = state & 0xff;
    rgba[i + 1] = (state >>> 8) & 0xff;
    rgba[i + 2] = (state >>> 16) & 0xff;
    rgba[i + 3] = 255;
  }
  return rgba;
}

function defaultPng(): Uint8Array {
  return encodePng(solidRgba(60, 100, [10, 20, 30]), 60, 100);
}

// ---------------------------------------------------------------------------
// Test host / scripted WebDriver HTTP
// ---------------------------------------------------------------------------

class TestClock implements Clock {
  private mono = 0;
  private readonly wallBase = 1_700_000_000_000;
  private readonly timers = new Map<number, { due: number; callback: () => void }>();
  private nextTimer = 1;

  wall_now_ms(): number {
    return this.wallBase + this.mono;
  }
  mono_now_ms(): number {
    return this.mono;
  }
  setTimeout(callback: () => void, delay_ms: number): TimerHandle {
    const id = this.nextTimer++;
    this.timers.set(id, { due: this.mono + Math.max(0, delay_ms), callback });
    return { cancel: () => this.timers.delete(id) };
  }
  advance(ms: number): void {
    this.mono += ms;
  }
  pendingTimers(): number {
    return this.timers.size;
  }
}

interface LogEntry {
  level: string;
  event: string;
  fields: Record<string, unknown>;
}

interface FakeRequest {
  method: string;
  url: string;
  base: string;
  path: string;
  body: unknown;
  headers: Record<string, string> | undefined;
  timeout_ms: number;
  signal: AbortSignal;
}

interface ReplyObject {
  status?: number;
  json?: unknown;
  text?: string;
  raw?: Uint8Array<ArrayBufferLike>;
  throw?: unknown;
}
type ReplyProducer = (req: FakeRequest) => ReplyObject | Promise<ReplyObject>;
type Reply = ReplyObject | ReplyProducer;

class FakeHttp {
  readonly routes: Array<{ method: string; match: (req: FakeRequest) => boolean; reply: Reply }> = [];
  requests: FakeRequest[] = [];

  route(method: string, pattern: string | RegExp, reply: Reply, front = false): void {
    const match =
      typeof pattern === 'string'
        ? (req: FakeRequest): boolean => req.url === pattern
        : (req: FakeRequest): boolean => pattern.test(req.url);
    const entry = { method: method.toUpperCase(), match, reply };
    if (front) this.routes.unshift(entry);
    else this.routes.push(entry);
  }

  fetch: ProcessPort['httpFetch'] = async (req) => {
    const url = new URL(req.url);
    let body: unknown;
    if (req.body !== undefined) {
      const raw = new TextDecoder().decode(req.body);
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const record: FakeRequest = {
      method: req.method.toUpperCase(),
      url: req.url,
      base: url.origin,
      path: url.pathname,
      body,
      headers: req.headers,
      timeout_ms: req.timeout_ms,
      signal: req.signal,
    };
    this.requests.push(record);
    for (const route of this.routes) {
      if (route.method !== record.method || !route.match(record)) continue;
      const reply = typeof route.reply === 'function' ? await route.reply(record) : route.reply;
      if (reply.throw !== undefined) throw reply.throw;
      let bytes: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      if (reply.json !== undefined) bytes = new TextEncoder().encode(JSON.stringify(reply.json));
      else if (reply.text !== undefined) bytes = new TextEncoder().encode(reply.text);
      else if (reply.raw !== undefined) bytes = reply.raw;
      const response: HttpResponse = {
        status: reply.status ?? 200,
        headers: { 'content-type': 'application/json' },
        body: bytes,
      };
      return response;
    }
    throw new Error(`unexpected HTTP ${record.method} ${record.url}`);
  };

  since(mark: number): FakeRequest[] {
    return this.requests.slice(mark);
  }
  actionsRequests(): FakeRequest[] {
    return this.requests.filter((r) => r.method === 'POST' && /\/actions$/.test(r.path));
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scripted Appium/WDA backend. Every request is recorded; hooks allow per-test overrides. */
class FakeDevice {
  readonly http: FakeHttp;
  readonly base: string;
  status: unknown = { value: { ready: true, build: { version: '2.19.0' } } };
  windowRect = { x: 0, y: 0, width: 60, height: 100 };
  orientation = 'PORTRAIT';
  pngBytes: Uint8Array<ArrayBufferLike>;
  source = DEFAULT_SOURCE;
  createdSessions: string[] = [];
  deleted: string[] = [];
  lastNewSession: unknown = null;
  actions: unknown[] = [];
  values: Array<{ elementId: string; body: unknown }> = [];
  cleared: string[] = [];
  executed: unknown[] = [];
  activeElementRequests = 0;
  counters = { status: 0, source: 0, window: 0, orientation: 0, screenshot: 0 };

  onStatus: ((n: number) => ReplyObject) | null = null;
  onSource: ((n: number) => ReplyObject) | null = null;
  onWindowRect: ((n: number) => ReplyObject) | null = null;
  onOrientation: ((n: number) => ReplyObject) | null = null;
  onScreenshot: ((n: number) => ReplyObject) | null = null;
  onActions: ((body: unknown, n: number) => ReplyObject) | null = null;
  onElement: ((body: unknown) => ReplyObject) | null = null;
  onActive: (() => ReplyObject) | null = null;
  onValue: ((elementId: string, body: unknown) => ReplyObject) | null = null;
  onClear: ((elementId: string) => ReplyObject) | null = null;
  onExecute: ((body: unknown) => ReplyObject) | null = null;
  onDelete: ((id: string) => ReplyObject) | null = null;
  onNewSession: ((body: unknown) => ReplyObject) | null = null;

  constructor(http: FakeHttp, base: string) {
    this.http = http;
    this.base = base;
    this.pngBytes = defaultPng();
  }

  install(): void {
    const http = this.http;
    const base = escapeRegExp(this.base);
    http.route('GET', `${this.base}/status`, () => {
      this.counters.status += 1;
      return this.onStatus ? this.onStatus(this.counters.status) : { json: this.status };
    });
    http.route('POST', `${this.base}/session`, (req) => {
      this.lastNewSession = req.body;
      if (this.onNewSession) return this.onNewSession(req.body);
      const id = `wd-${this.createdSessions.length + 1}`;
      this.createdSessions.push(id);
      return { json: { value: { sessionId: id, capabilities: { platformName: 'iOS' } } } };
    });
    http.route('DELETE', new RegExp(`^${base}/session/([^/]+)$`), (req) => {
      const id = decodeURIComponent(req.path.split('/')[2] ?? '');
      if (this.onDelete) return this.onDelete(id);
      this.deleted.push(id);
      return { status: 204, raw: new Uint8Array(0) };
    });
    http.route('GET', new RegExp(`^${base}/session/[^/]+/window/rect$`), () => {
      this.counters.window += 1;
      return this.onWindowRect
        ? this.onWindowRect(this.counters.window)
        : { json: { value: this.windowRect } };
    });
    http.route('GET', new RegExp(`^${base}/session/[^/]+/orientation$`), () => {
      this.counters.orientation += 1;
      return this.onOrientation
        ? this.onOrientation(this.counters.orientation)
        : { json: { value: this.orientation } };
    });
    http.route('GET', new RegExp(`^${base}/session/[^/]+/screenshot$`), () => {
      this.counters.screenshot += 1;
      return this.onScreenshot
        ? this.onScreenshot(this.counters.screenshot)
        : { json: { value: Buffer.from(this.pngBytes).toString('base64') } };
    });
    http.route('GET', new RegExp(`^${base}/session/[^/]+/source$`), () => {
      this.counters.source += 1;
      return this.onSource ? this.onSource(this.counters.source) : { json: { value: this.source } };
    });
    http.route('POST', new RegExp(`^${base}/session/[^/]+/actions$`), (req) => {
      this.actions.push(req.body);
      return this.onActions ? this.onActions(req.body, this.actions.length) : { json: { value: null } };
    });
    http.route('POST', new RegExp(`^${base}/session/[^/]+/element$`), (req) => {
      if (this.onElement) return this.onElement(req.body);
      return { json: { value: { 'element-6066-11e4-a52e-4f735466cecf': 'elem-1' } } };
    });
    http.route('GET', new RegExp(`^${base}/session/[^/]+/element/active$`), () => {
      this.activeElementRequests += 1;
      return this.onActive ? this.onActive() : { json: { value: { ELEMENT: 'active-1' } } };
    });
    http.route('POST', new RegExp(`^${base}/session/[^/]+/element/([^/]+)/value$`), (req) => {
      const eid = decodeURIComponent(req.path.split('/')[4] ?? '');
      this.values.push({ elementId: eid, body: req.body });
      return this.onValue ? this.onValue(eid, req.body) : { json: { value: null } };
    });
    http.route('POST', new RegExp(`^${base}/session/[^/]+/element/([^/]+)/clear$`), (req) => {
      const eid = decodeURIComponent(req.path.split('/')[4] ?? '');
      this.cleared.push(eid);
      return this.onClear ? this.onClear(eid) : { json: { value: null } };
    });
    http.route('POST', new RegExp(`^${base}/session/[^/]+/execute/sync$`), (req) => {
      this.executed.push(req.body);
      return this.onExecute ? this.onExecute(req.body) : { json: { value: null } };
    });
  }
}

interface Env {
  clock: TestClock;
  logs: LogEntry[];
  http: FakeHttp;
  appium: FakeDevice;
  wda: FakeDevice | null;
  config: ResolvedConfig;
  host: HostPorts;
  adapter: AppiumAdapter;
}

function setup(
  opts: {
    enabled?: boolean;
    ios?: Record<string, unknown>;
    frame?: Record<string, unknown>;
    appium?: (device: FakeDevice, clock: TestClock) => void;
    wda?: boolean | ((device: FakeDevice, clock: TestClock) => void);
  } = {},
): Env {
  const clock = new TestClock();
  const logs: LogEntry[] = [];
  const http = new FakeHttp();
  const appium = new FakeDevice(http, APPIUM_URL);
  opts.appium?.(appium, clock);
  appium.install();
  let wda: FakeDevice | null = null;
  if (opts.wda !== undefined && opts.wda !== false) {
    wda = new FakeDevice(http, WDA_URL);
    if (typeof opts.wda === 'function') opts.wda(wda, clock);
    wda.install();
  }
  const config = validateConfig({
    humanize: false,
    targets: { ios: { enabled: opts.enabled ?? true, ...(opts.ios ?? {}) } },
    ...(opts.frame !== undefined ? { frame: opts.frame } : {}),
  });
  let idSeq = 0;
  const host: HostPorts = {
    clock,
    ids: { next: (prefix) => `${prefix}-${String(++idSeq).padStart(4, '0')}` },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields: { ...fields } }) },
    secrets: { get: async () => null, has: async () => false },
    workspace: {
      getWorkspaceRoot: async () => null,
      getDataDir: async () => '.',
      resolveEvidenceRoot: async () => '.',
    },
    process: {
      spawnOwned: async () => {
        // Appium/WDA are never owned or spawned by this adapter.
        throw new Error('spawnOwned must not be called by AppiumAdapter');
      },
      httpFetch: http.fetch,
    },
  };
  const adapter = createAppiumAdapter(config, host);
  return { clock, logs, http, appium, wda, config, host, adapter };
}

function makeCtx(
  clock: TestClock,
  opts: { aborted?: boolean; controller?: AbortController; timeoutMs?: number; epoch?: string } = {},
): OperationContext {
  const controller = opts.controller ?? new AbortController();
  if (opts.aborted === true) controller.abort();
  return {
    signal: controller.signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + (opts.timeoutMs ?? 10_000) },
    trace: {
      principal_id: 'principal-test',
      request_id: 'req-test',
      ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
    },
  };
}

async function openIos(
  env: Env,
  opts: { scope?: TargetScope; sessionId?: string; targetIndex?: number; ctx?: OperationContext } = {},
): Promise<{
  target: NonNullable<Awaited<ReturnType<AppiumAdapter['listTargets']>>[number]>;
  session: AdapterSession;
  ctx: OperationContext;
}> {
  const ctx = opts.ctx ?? makeCtx(env.clock);
  const targets = await env.adapter.listTargets(ctx);
  const target = targets[opts.targetIndex ?? 0];
  if (target === undefined) throw new Error('no iOS target discovered');
  const session = await env.adapter.openSession(
    { target, session_id: opts.sessionId ?? 's-1', expected_scope: opts.scope ?? { app: 'com.example.app' } },
    ctx,
  );
  return { target, session, ctx };
}

async function expectAutomationError(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<AutomationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    const automationError = error as AutomationError;
    expect(automationError.safe.code).toBe(code);
    if (reason !== undefined) expect(automationError.safe.details?.reason).toBe(reason);
    return automationError;
  }
  throw new Error(`expected rejection with ${code}`);
}

function syncAutomationError(fn: () => unknown): AutomationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    return error as AutomationError;
  }
  throw new Error('expected synchronous AutomationError');
}

function expectNotApplied(outcome: AdapterActOutcome, code: string, reason?: string): void {
  expect(outcome.outcome).toBe('not_applied');
  if (outcome.outcome === 'not_applied') {
    expect(outcome.error.code).toBe(code);
    if (reason !== undefined) expect(outcome.error.details?.reason).toBe(reason);
  }
}

function nodeByAccessibilityId(nodes: readonly RawNode[], id: string): RawNode {
  const node = nodes.find((candidate) => candidate.accessibility_id === id);
  if (node === undefined) throw new Error(`node not found: ${id}`);
  return node;
}

function captureReq(overrides: Partial<CaptureRequest> = {}): CaptureRequest {
  return {
    session_id: 's-1',
    epoch: 'ep-1',
    seq: 1,
    need: { image: true, structure: true, pair: false },
    quiet_ms: 0,
    ...overrides,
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

function pointTarget(x: number, y: number, digest: string): ActionCommandDispatch['target'] {
  return { kind: 'point', locator: { type: 'point', x, y, space: 'capture_px' }, geometry_digest: digest };
}

async function openCaptured(
  env: Env,
  opts: { seq?: number; targetIndex?: number } = {},
): Promise<{
  target: Awaited<ReturnType<typeof openIos>>['target'];
  session: AdapterSession;
  capture: RawCapture;
  nodes: RawNode[];
  digest: string;
}> {
  const { target, session } = await openIos(env, {
    ...(opts.targetIndex !== undefined ? { targetIndex: opts.targetIndex } : {}),
  });
  const capture = await env.adapter.capture(captureReq({ seq: opts.seq ?? 1 }), makeCtx(env.clock));
  if (capture.structure === null) throw new Error('capture produced no structure');
  return {
    target,
    session,
    capture,
    nodes: capture.structure.nodes,
    digest: capture.coordinate_model.geometry_digest,
  };
}

function makeCmd(
  targetId: string,
  action: ActionName,
  target: ActionCommandDispatch['target'],
  params: Record<string, unknown>,
  digest: string,
  extra: Partial<ActionCommandDispatch> = {},
): ActionCommandDispatch {
  return {
    cmd_id: 'cmd-1',
    target_id: targetId,
    session_id: 's-1',
    epoch: 'ep-1',
    lease_id: 'l-1',
    fence: 1,
    action,
    target,
    params,
    wait: { stable: false, quiet_ms: 0, timeout_ms: 1000 },
    dispatch: { attempt: 1, dispatched_at_mono_ms: 1 },
    expected_geometry_digest: digest,
    ...extra,
  };
}

// ===========================================================================
// Pure functions: XML, roles, locators
// ===========================================================================

describe('appium WDA XML parser and structure builder', () => {
  it('parses elements, decodes entities and skips declarations/comments', () => {
    const parsed = parseWdaSourceXml(
      '<?xml version="1.0"?><!-- c --><AppiumAUT><XCUIElementTypeButton name="a&amp;b" label="&#x4E2D;&#25991;" index="0"/></AppiumAUT>',
    );
    expect(parsed.root?.tag).toBe('AppiumAUT');
    expect(parsed.element_count).toBe(2);
    const button = parsed.root?.children[0];
    expect(button?.tag).toBe('XCUIElementTypeButton');
    expect(button?.attrs.name).toBe('a&b');
    expect(button?.attrs.label).toBe('中文');
    expect(button?.attrs.index).toBe('0');
    expect(parseWdaSourceXml('').root).toBeNull();
    expect(parseWdaSourceXml('<r>text &amp; more</r>').root?.children).toEqual([]);
  });

  it('rejects malformed markup, DOCTYPE and trailing garbage', () => {
    for (const bad of [
      '<a><b></a>',
      '<!DOCTYPE x [<!ENTITY e "x">]><a/>',
      '<a>',
      '<a/><b/>',
      '<a x="1></a>',
      '<root><!-- unterminated',
      '<root><![CDATA[unterminated</root>',
      '<a></b>',
    ]) {
      expect(() => parseWdaSourceXml(bad), bad).toThrow(WdaXmlError);
    }
  });

  it('maps roles and detects sensitive fields from type and name/label/placeholder', () => {
    expect(mapWdaRole('XCUIElementTypeButton')).toBe('button');
    expect(mapWdaRole('XCUIElementTypeTextField')).toBe('textbox');
    expect(mapWdaRole('XCUIElementTypeSecureTextField')).toBe('textbox');
    expect(mapWdaRole('XCUIElementTypeSearchField')).toBe('searchbox');
    expect(mapWdaRole('XCUIElementTypeStaticText')).toBe('text');
    expect(mapWdaRole('XCUIElementTypeImage')).toBe('image');
    expect(mapWdaRole('XCUIElementTypeSwitch')).toBe('switch');
    expect(mapWdaRole('XCUIElementTypeCell')).toBe('cell');
    expect(mapWdaRole('XCUIElementTypeMadeUpThing')).toBe('made_up_thing');
    expect(isWdaSensitiveElement('XCUIElementTypeSecureTextField', {})).toBe(true);
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { name: 'passwordField' })).toBe(true);
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { label: '请输入密码' })).toBe(true);
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { placeholderValue: 'Verification code' })).toBe(
      true,
    );
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { label: '短信验证码' })).toBe(true);
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { secureTextEntry: 'true' })).toBe(true);
    expect(isWdaSensitiveElement('XCUIElementTypeTextField', { name: 'username', label: 'Username' })).toBe(
      false,
    );
    expect(isWdaSensitiveElement('XCUIElementTypeButton', { name: 'loginBtn', label: 'Login' })).toBe(false);
  });

  it('parses bounds from x/y/width/height and rect/frame fallbacks', () => {
    expect(parseWdaRect({ x: '1.5', y: '2', width: '10', height: '20' })).toEqual({
      x: 1.5,
      y: 2,
      w: 10,
      h: 20,
    });
    expect(parseWdaRect({ rect: '{"x":1,"y":2,"width":3,"height":4}' })).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    expect(parseWdaRect({ rect: '{{0, 0}, {10, 20}}' })).toEqual({ x: 0, y: 0, w: 10, h: 20 });
    expect(parseWdaRect({ frame: '1, 2, 3, 4' })).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    expect(parseWdaRect({ x: '0', y: '0', width: '-5', height: '5' })).toEqual({ x: 0, y: 0, w: 0, h: 5 });
    expect(parseWdaRect({})).toBeNull();
    expect(parseWdaRect({ x: 'abc', y: '1', width: '1', height: '1' })).toBeNull();
  });

  it('builds a RawStructure in capture space with role mapping, clipping, sensitive flags and unique locators', () => {
    const structure = buildWdaStructure(DEFAULT_SOURCE, STRUCTURE_CTX);
    expect(structure.backend).toBe('wda');
    expect(structure.structure_schema_version).toBe('1');
    expect(structure.capture_seq).toBe(3);
    expect(structure.raw_sha256).toBe(sha256(DEFAULT_SOURCE));
    expect(structure.truncated).toBeUndefined();
    expect(structure.frames).toEqual([{ frame_path: ['main'], bounds: { x: 0, y: 0, w: 60, h: 100 } }]);
    expect(structure.facts).toEqual({
      orientation: 0,
      device_pixel_ratio: 1,
      foreground_app: 'com.example.app',
    });
    expect(structure.nodes).toHaveLength(13);

    const app = structure.nodes[0]!;
    expect(app.role).toBe('application');
    expect(app.name).toBe('Demo');
    expect(app.parent_id).toBeUndefined();
    expect(app.bounds).toEqual({ x: 0, y: 0, w: 60, h: 100 });
    expect(app.locator).toEqual({ type: 'accessibility_id', value: 'com.example.app' });

    const login = nodeByAccessibilityId(structure.nodes, 'loginBtn');
    expect(login.role).toBe('button');
    expect(login.name).toBe('Login & Go');
    expect(login.text).toBe('Login & Go');
    expect(login.parent_id).toBe(app.node_id);
    expect(login.bounds).toEqual({ x: 10, y: 20, w: 40, h: 12 });
    expect(login.visible).toBe(true);
    expect(login.enabled).toBe(true);
    expect(login.clickable).toBe(true);
    expect(login.inputable).toBe(false);
    expect(login.sensitive).toBe(false);
    expect(login.locator).toEqual({ type: 'accessibility_id', value: 'loginBtn' });
    expect(login.xpath).toBe('/XCUIElementTypeApplication[1]/XCUIElementTypeButton[1]');
    expect(login.attributes).toEqual({ class: 'XCUIElementTypeButton', index: '0' });
    expect(JSON.stringify(login.attributes)).not.toContain('Login & Go');

    const user = nodeByAccessibilityId(structure.nodes, 'userField');
    expect(user.role).toBe('textbox');
    expect(user.inputable).toBe(true);
    expect(user.clickable).toBe(true);
    expect(user.text).toBe('alice');
    expect(user.name).toBe('Username');
    expect(user.xpath).toBe('/XCUIElementTypeApplication[1]/XCUIElementTypeTextField[1]');

    const password = nodeByAccessibilityId(structure.nodes, 'passwordField');
    expect(password.role).toBe('textbox');
    expect(password.sensitive).toBe(true);
    expect(password.inputable).toBe(true);
    // Raw text is kept for Redactor (which masks sensitive nodes), but never placed in attributes.
    expect(password.text).toBe('hunter2');
    expect(password.locator).toEqual({ type: 'accessibility_id', value: 'passwordField' });
    expect(password.attributes).toEqual({ class: 'XCUIElementTypeSecureTextField' });
    expect(JSON.stringify(password.attributes)).not.toContain('hunter2');
    expect(Object.keys(password.attributes ?? {})).not.toContain('value');

    const hello = structure.nodes.find((node) => node.name === 'Hello');
    expect(hello?.role).toBe('text');
    // A unique role+name container is preferred over a text locator.
    expect(hello?.locator).toEqual({ type: 'role', value: 'text', name: 'Hello' });

    const row = nodeByAccessibilityId(structure.nodes, 'row1');
    expect(row.role).toBe('cell');
    expect(row.clickable).toBe(true);
    expect(row.inputable).toBe(false);

    const hidden = nodeByAccessibilityId(structure.nodes, 'hiddenBtn');
    expect(hidden.visible).toBe(false);
    expect(hidden.bounds).toEqual({ x: 30, y: 92, w: 10, h: 4 });

    const edge = nodeByAccessibilityId(structure.nodes, 'edgeBtn');
    expect(edge.visible).toBe(true);
    expect(edge.bounds).toEqual({ x: 50, y: 95, w: 10, h: 5 });

    const off = nodeByAccessibilityId(structure.nodes, 'offBtn');
    expect(off.visible).toBe(false);
    expect(off.bounds).toEqual({ x: 70, y: 10, w: 10, h: 10 });

    const dups = structure.nodes.filter((node) => node.accessibility_id === 'dup');
    expect(dups.map((node) => node.locator)).toEqual([
      { type: 'xpath', value: '/XCUIElementTypeApplication[1]/XCUIElementTypeButton[2]' },
      { type: 'xpath', value: '/XCUIElementTypeApplication[1]/XCUIElementTypeButton[3]' },
    ]);
    // Every emitted locator must resolve to exactly one node in this snapshot.
    for (const node of structure.nodes) {
      expect(node.locator, node.xpath).toBeDefined();
      expect(findWdaNodes(structure.nodes, node.locator!), node.xpath).toHaveLength(1);
    }
  });

  it('falls back to role+name, then text, then unique absolute xpath in priority order', () => {
    const structure = buildWdaStructure(TEXT_LOCATOR_XML, STRUCTURE_CTX);
    const fields = structure.nodes.filter((node) => node.role === 'textbox');
    expect(fields.map((node) => node.locator)).toEqual([
      { type: 'text', value: 'alpha', exact: true },
      { type: 'text', value: 'beta', exact: true },
    ]);
    const only = structure.nodes.find((node) => node.name === 'Only');
    expect(only?.locator).toEqual({ type: 'role', value: 'text', name: 'Only' });
    const goButtons = structure.nodes.filter((node) => node.name === 'Go');
    expect(goButtons.map((node) => node.locator)).toEqual([
      { type: 'xpath', value: '/XCUIElementTypeApplication[1]/XCUIElementTypeButton[1]' },
      { type: 'xpath', value: '/XCUIElementTypeApplication[1]/XCUIElementTypeButton[2]' },
    ]);
    for (const node of structure.nodes) {
      expect(findWdaNodes(structure.nodes, node.locator!), node.xpath).toHaveLength(1);
    }
    expect(findWdaNodes(structure.nodes, { type: 'text', value: 'alpha' })).toHaveLength(1);
    expect(findWdaNodes(structure.nodes, { type: 'text', value: 'Go' })).toHaveLength(2);
  });

  it('scales structure bounds into the screenshot pixel capture space when the screenshot is Retina-sized', () => {
    const structure = buildWdaStructure(DEFAULT_SOURCE, {
      ...STRUCTURE_CTX,
      width: 120,
      height: 200,
      device_pixel_ratio: 2,
      foreground_app: undefined,
    } as never);
    const login = nodeByAccessibilityId(structure.nodes, 'loginBtn');
    expect(login.bounds).toEqual({ x: 20, y: 40, w: 80, h: 24 });
    expect(structure.frames[0]?.bounds).toEqual({ x: 0, y: 0, w: 120, h: 200 });
    expect(structure.facts.device_pixel_ratio).toBe(2);
    expect(structure.facts.foreground_app).toBeUndefined();
  });

  it('marks truncated structure when the node cap is reached and throws on malformed XML', () => {
    const truncated = buildWdaStructure(DEFAULT_SOURCE, { ...STRUCTURE_CTX, max_nodes: 3 });
    expect(truncated.nodes).toHaveLength(3);
    expect(truncated.truncated).toEqual({ nodes: true });
    expect(() =>
      buildWdaStructure('<XCUIElementTypeApplication><broken></XCUIElementTypeApplication>', STRUCTURE_CTX),
    ).toThrow(WdaXmlError);
    expect(() => buildWdaStructure('<AppiumAUT/>', STRUCTURE_CTX)).toThrow(WdaXmlError);
    expect(() => buildWdaStructure(DEFAULT_SOURCE, { ...STRUCTURE_CTX, width: 0 })).toThrow(WdaXmlError);
  });

  it('matches the locator subset used for live re-resolution', () => {
    const structure = buildWdaStructure(DEFAULT_SOURCE, STRUCTURE_CTX);
    const login = nodeByAccessibilityId(structure.nodes, 'loginBtn');
    expect(matchesWdaLocator(login, { type: 'accessibility_id', value: 'loginBtn' })).toBe(true);
    expect(matchesWdaLocator(login, { type: 'accessibility_id', value: 'nope' })).toBe(false);
    expect(matchesWdaLocator(login, { type: 'text', value: 'Login & Go' })).toBe(true);
    expect(matchesWdaLocator(login, { type: 'text', value: 'Login', exact: false })).toBe(true);
    expect(matchesWdaLocator(login, { type: 'text', value: 'login', exact: false })).toBe(false);
    expect(matchesWdaLocator(login, { type: 'role', value: 'button', name: 'Login & Go' })).toBe(true);
    expect(matchesWdaLocator(login, { type: 'role', value: 'button', name: 'Other' })).toBe(false);
    expect(matchesWdaLocator(login, { type: 'id', value: 'loginBtn' })).toBe(true);
    expect(matchesWdaLocator(login, { type: 'xpath', value: login.xpath! })).toBe(true);
    expect(
      matchesWdaLocator(login, { type: 'xpath', value: '//XCUIElementTypeButton[@name="loginBtn"]' }),
    ).toBe(true);
    expect(
      matchesWdaLocator(login, { type: 'xpath', value: '//XCUIElementTypeButton[@label="Login & Go"]' }),
    ).toBe(true);
    expect(
      matchesWdaLocator(login, { type: 'xpath', value: '//XCUIElementTypeCell[@name="loginBtn"]' }),
    ).toBe(false);
    expect(matchesWdaLocator(login, { type: 'css', value: 'button' })).toBe(false);
    expect(matchesWdaLocator(login, { type: 'ref', value: 'e1-1' })).toBe(false);

    const textStructure = buildWdaStructure(TEXT_LOCATOR_XML, STRUCTURE_CTX);
    const goButtons = textStructure.nodes.filter((node) => node.name === 'Go');
    expect(
      findWdaNodes(textStructure.nodes, { type: 'xpath', value: '//XCUIElementTypeButton[@label="Go"]' }),
    ).toHaveLength(2);
    expect(matchesWdaLocator(goButtons[0]!, goButtons[0]!.locator!)).toBe(true);
  });
});

// ===========================================================================
// Pure functions: geometry, pair proof, status
// ===========================================================================

describe('appium coordinate geometry', () => {
  it('derives identity mapping when screenshot and window are the same size', () => {
    const geometry = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 0,
      pixels: { width: 60, height: 100 },
    });
    expect(geometry.space_id).toBe('wda.screen_point');
    expect(geometry.usable).toBe(true);
    expect(geometry.action_affine).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(geometry.action_bounds).toEqual({ width: 60, height: 100 });
    expect(geometry.device_pixel_ratio).toBe(1);
  });

  it('scales Retina screenshots into screenshot_px capture space and maps actions back to points', () => {
    const geometry = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 90,
      pixels: { width: 120, height: 200 },
    });
    expect(geometry.space_id).toBe('wda.screenshot_px');
    expect(geometry.usable).toBe(true);
    expect(geometry.device_pixel_ratio).toBe(2);
    expect(geometry.rotation).toBe(90);
    expect(geometry.action_affine).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(geometry.action_bounds).toEqual({ width: 60, height: 100 });
    expect(mapWdaPoint(geometry, 60, 52)).toEqual({ x: 30, y: 26 });
    expect(mapWdaPoint(geometry, 121, 52)).toBeNull();
  });

  it('refuses a non-uniform screenshot/window mismatch instead of guessing', () => {
    const geometry = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 0,
      pixels: { width: 120, height: 300 },
    });
    expect(geometry.space_id).toBe('wda.screenshot_px');
    expect(geometry.usable).toBe(false);
    expect(geometry.action_affine).toBeNull();
    expect(mapWdaPoint(geometry, 10, 10)).toBeNull();
  });

  it('keeps window origin as translation and drops the action space when the window is unknown', () => {
    const offset = deriveWdaGeometry({
      window: { x: 10, y: 20, width: 60, height: 100 },
      rotation: 0,
      pixels: { width: 60, height: 100 },
    });
    expect(offset.action_affine).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 });
    expect(mapWdaPoint(offset, 0, 0)).toEqual({ x: 10, y: 20 });
    expect(mapWdaPoint(offset, 60, 100)).toBeNull();

    const noWindow = deriveWdaGeometry({ window: null, rotation: 0, pixels: { width: 60, height: 100 } });
    expect(noWindow.usable).toBe(false);
    expect(noWindow.action_affine).toBeNull();
    expect(mapWdaPoint(noWindow, 10, 10)).toBeNull();

    const windowOnly = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 0,
      pixels: null,
    });
    expect(windowOnly.space_id).toBe('wda.screen_point');
    expect(windowOnly.usable).toBe(true);
    expect(mapWdaPoint(windowOnly, 30, 26)).toEqual({ x: 30, y: 26 });
  });

  it('maps orientation strings and changes the geometry digest on any mapping-relevant change', () => {
    expect(rotationFromOrientation('PORTRAIT')).toBe(0);
    expect(rotationFromOrientation('LANDSCAPE')).toBe(90);
    expect(rotationFromOrientation('PORTRAIT_UPSIDEDOWN')).toBe(180);
    expect(rotationFromOrientation('LANDSCAPE_RIGHT')).toBe(270);
    expect(rotationFromOrientation('SIDEWAYS')).toBeNull();
    const a = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 0,
      pixels: { width: 60, height: 100 },
    });
    const b = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 90,
      pixels: { width: 60, height: 100 },
    });
    const c = deriveWdaGeometry({
      window: { x: 0, y: 0, width: 60, height: 100 },
      rotation: 0,
      pixels: { width: 120, height: 200 },
    });
    expect(wdaGeometryDigest(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(wdaGeometryDigest(a)).not.toBe(wdaGeometryDigest(b));
    expect(wdaGeometryDigest(a)).not.toBe(wdaGeometryDigest(c));
    expect(wdaGeometryDigest(a)).toBe(wdaGeometryDigest({ ...a }));
  });
});

function mapWdaPoint(geometry: WdaCaptureGeometry, x: number, y: number): { x: number; y: number } | null {
  if (geometry.action_affine === null || geometry.action_bounds === null || !geometry.usable) return null;
  const affine = geometry.action_affine;
  const mapped = { x: affine.a * x + affine.c * y + affine.e, y: affine.b * x + affine.d * y + affine.f };
  const bounds = geometry.action_bounds;
  if (mapped.x < 0 || mapped.y < 0 || mapped.x > bounds.width || mapped.y > bounds.height) return null;
  return mapped;
}

describe('appium wda-source-redump pair proof', () => {
  const base = {
    pre_token: 'tok-a',
    post_token: 'tok-a',
    pre_raw_fingerprint: 'sha256:aaa',
    post_raw_fingerprint: 'sha256:aaa',
    delivered_raw_fingerprint: 'sha256:aaa',
    span_ms: 120,
  };
  const opts = { max_span_ms: 1500, captured_at_mono_ms: 1_700_000_000_120 };

  it('verifies only when token and all three fingerprints agree within the bounded span', () => {
    const proof = evaluateWdaSourcePairProof(base, opts);
    expect(proof).toMatchObject({
      kind: 'verified',
      verifier: 'wda-source-redump',
      pre_token: 'tok-a',
      post_token: 'tok-a',
      span_ms: 120,
      captured_at_mono_ms: opts.captured_at_mono_ms,
    });
    expect(maxWdaPairAttempts(true)).toBe(2);
    expect(maxWdaPairAttempts(false)).toBe(1);
  });

  it('returns unverified with the specific reason and never claims atomic', () => {
    expect(evaluateWdaSourcePairProof({ ...base, post_token: 'tok-b' }, opts)).toEqual({
      kind: 'unverified',
      reason: 'token_changed',
    });
    expect(evaluateWdaSourcePairProof({ ...base, post_raw_fingerprint: 'sha256:bbb' }, opts)).toEqual({
      kind: 'unverified',
      reason: 'hash_changed',
    });
    expect(evaluateWdaSourcePairProof({ ...base, delivered_raw_fingerprint: 'sha256:bbb' }, opts)).toEqual({
      kind: 'unverified',
      reason: 'hash_changed',
    });
    expect(evaluateWdaSourcePairProof({ ...base, span_ms: 1501 }, opts)).toEqual({
      kind: 'unverified',
      reason: 'span_exceeded',
    });
    expect(evaluateWdaSourcePairProof({ ...base, pre_token: null }, opts)).toEqual({
      kind: 'unverified',
      reason: 'unsupported',
    });
    expect(evaluateWdaSourcePairProof(base, { ...opts, incomplete: true })).toEqual({
      kind: 'unverified',
      reason: 'unsupported',
    });
    expect(evaluateWdaSourcePairProof({ ...base, span_ms: -1 }, opts)).toEqual({
      kind: 'unverified',
      reason: 'span_exceeded',
    });
  });
});

describe('appium status parsing, capability negotiation and response decoding', () => {
  it('parses Appium/WDA status shapes and detects ready/version/devices', () => {
    const appium = parseAppiumStatus(
      { value: { ready: true, build: { version: '2.19.0' }, os: { version: '17.4' } } },
      'appium',
    );
    expect(appium).toMatchObject({
      source: 'appium',
      ready: true,
      version: '2.19.0',
      os_version: '17.4',
      devices: [],
    });
    expect(parseAppiumStatus({ value: { ready: false } }, 'appium')?.ready).toBe(false);
    const legacyWda = parseAppiumStatus(
      { status: 0, value: { state: 'success', ios: { version: '16.7' }, build: { version: '1.2.3' } } },
      'wda',
    );
    expect(legacyWda).toMatchObject({ ready: true, source: 'wda', version: '1.2.3', os_version: '16.7' });
    expect(parseAppiumStatus({ value: { error: 'session does not exist' } }, 'appium')?.ready).toBe(false);
    expect(parseAppiumStatus('not-an-object', 'appium')).toBeNull();
    expect(parseAppiumStatus({ value: 'nope' }, 'wda')).toBeNull();

    const withDevices = parseAppiumStatus(
      {
        value: {
          ready: true,
          build: { version: '9' },
          device: 'iPhone 15 Pro',
          devices: [
            { id: 'DEV-A', name: 'iPhone 15', state: 'ready', os_version: '17.4' },
            'DEV-B',
            { udid: 'DEV-C', model: 'iPad Air' },
            { foo: 'no-id' },
            { id: 'DEV-A', name: 'duplicate' },
            null,
          ],
        },
      },
      'appium',
    );
    expect(withDevices?.device_name).toBe('iPhone 15 Pro');
    expect(withDevices?.devices.map((d) => d.id)).toEqual(['DEV-A', 'DEV-B', 'DEV-C']);
    expect(withDevices?.devices[0]).toMatchObject({ name: 'iPhone 15', state: 'ready', os_version: '17.4' });
  });

  it('negotiates baseline capabilities and never declares install/uninstall or unsupported channels', () => {
    const ready = parseAppiumStatus({ value: { ready: true, build: { version: '1' } } }, 'appium')!;
    const baseline = capabilitiesFromStatus(ready);
    expect(baseline).toEqual([...WDA_BASE_CAPABILITIES]);
    expect(baseline).toEqual([
      'screenshot',
      'ui_tree',
      'input',
      'gesture',
      'text_input',
      'set_text',
      'coordinate_transform',
      'metrics',
    ]);
    for (const forbidden of [
      'install',
      'uninstall',
      'launch',
      'key_events',
      'navigate',
      'frame_tree',
      'url',
      'with_origin',
      'aria',
      'webview_cdp',
      'screenrecord',
      'foreground_app',
    ]) {
      expect(baseline).not.toContain(forbidden);
    }

    const declared = parseAppiumStatus(
      {
        value: {
          ready: true,
          capabilities: [
            'launch',
            'key_events',
            'install',
            'uninstall',
            'navigate',
            'frame_tree',
            'url',
            'with_origin',
            'aria',
            'webview_cdp',
            'screenrecord',
            'foreground_app',
          ],
        },
      },
      'appium',
    )!;
    const declaredCaps = capabilitiesFromStatus(declared);
    expect(declaredCaps).toContain('launch');
    expect(declaredCaps).toContain('key_events');
    for (const forbidden of [
      'install',
      'uninstall',
      'navigate',
      'frame_tree',
      'url',
      'with_origin',
      'aria',
      'webview_cdp',
      'screenrecord',
      'foreground_app',
    ]) {
      expect(declaredCaps, forbidden).not.toContain(forbidden);
    }

    const optedOut = parseAppiumStatus(
      {
        value: {
          ready: true,
          capabilities: ['!text_input', '!set_text', 'launch'],
          features: { text_input: false },
        },
      },
      'appium',
    )!;
    const optOutCaps = capabilitiesFromStatus(optedOut);
    expect(optOutCaps).not.toContain('text_input');
    expect(optOutCaps).not.toContain('set_text');
    expect(optOutCaps).toContain('launch');

    const featureStyle = parseAppiumStatus(
      { value: { ready: true, features: { launch: true, key_events: true, set_text: false } } },
      'wda',
    )!;
    const featureCaps = capabilitiesFromStatus(featureStyle);
    expect(featureCaps).toContain('launch');
    expect(featureCaps).toContain('key_events');
    expect(featureCaps).not.toContain('set_text');
    expect(featureCaps).toContain('text_input');
  });

  it('parses window rect, orientation, new-session and element-id response shapes', () => {
    expect(parseWindowRectResponse({ value: { x: 1, y: 2, width: 60, height: 100 } })).toEqual({
      x: 1,
      y: 2,
      width: 60,
      height: 100,
    });
    expect(parseWindowRectResponse({ value: { width: 60, height: 100 } })).toEqual({
      x: 0,
      y: 0,
      width: 60,
      height: 100,
    });
    expect(parseWindowRectResponse({ value: { x: 0, y: 0, width: 0, height: 100 } })).toBeNull();
    expect(parseWindowRectResponse({ value: { width: '60', height: 100 } })).toBeNull();
    expect(parseOrientationResponse({ value: 'LANDSCAPE' })).toBe(90);
    expect(parseOrientationResponse({ value: 3 })).toBeNull();

    expect(
      parseNewSessionResponse({ value: { sessionId: 'abc', capabilities: { platformName: 'iOS' } } }),
    ).toEqual({
      sessionId: 'abc',
      capabilities: { platformName: 'iOS' },
    });
    expect(parseNewSessionResponse({ sessionId: 'legacy' })).toEqual({
      sessionId: 'legacy',
      capabilities: null,
    });
    expect(parseNewSessionResponse({ value: {} })).toBeNull();
    expect(parseNewSessionResponse(null)).toBeNull();

    expect(parseElementIdResponse({ value: { 'element-6066-11e4-a52e-4f735466cecf': 'w3c-id' } })).toBe(
      'w3c-id',
    );
    expect(parseElementIdResponse({ value: { ELEMENT: 'legacy-id' } })).toBe('legacy-id');
    expect(parseElementIdResponse({ value: { elementId: 'other-id' } })).toBe('other-id');
    expect(parseElementIdResponse({ value: null })).toBeNull();

    expect(buildNewSessionPayload('appium', { bundleId: 'com.example.app', deviceId: 'DEV-A' })).toEqual({
      capabilities: {
        alwaysMatch: {
          platformName: 'iOS',
          'appium:automationName': 'XCUITest',
          'appium:bundleId': 'com.example.app',
          'appium:udid': 'DEV-A',
        },
        firstMatch: [{}],
      },
    });
    expect(buildNewSessionPayload('appium', { bundleId: null, deviceId: null })).toEqual({
      capabilities: {
        alwaysMatch: { platformName: 'iOS', 'appium:automationName': 'XCUITest' },
        firstMatch: [{}],
      },
    });
    const wdaPayload = buildNewSessionPayload('wda', { bundleId: 'com.example.app', deviceId: 'DEV-A' });
    expect(wdaPayload.capabilities.alwaysMatch).toEqual({ platformName: 'iOS', bundleId: 'com.example.app' });
  });

  it('decodes base64 screenshots while enforcing base64, byte and pixel limits', () => {
    const png = encodePng(solidRgba(4, 4, [1, 2, 3]), 4, 4);
    const ok = decodeScreenshotValue({ value: Buffer.from(png).toString('base64') }, { max_bytes: 100_000 });
    expect(ok.width).toBe(4);
    expect(ok.height).toBe(4);
    expect(ok.mime).toBe('image/png');
    expect(ok.bytes).toEqual(png);

    const invalid = syncAutomationError(() =>
      decodeScreenshotValue({ value: '***' }, { max_bytes: 100_000 }),
    );
    expect(invalid.safe.code).toBe('ADAPTER_UNAVAILABLE');
    expect(invalid.safe.details?.reason).toBe('invalid_base64');

    const missing = syncAutomationError(() => decodeScreenshotValue({ value: 123 }, { max_bytes: 100_000 }));
    expect(missing.safe.details?.reason).toBe('invalid_screenshot_response');

    const tooBig = syncAutomationError(() =>
      decodeScreenshotValue({ value: Buffer.from(png).toString('base64') }, { max_bytes: 10 }),
    );
    expect(tooBig.safe.code).toBe('RESOURCE_LIMIT');
    expect(tooBig.safe.details?.reason).toBe('image_too_large');

    const hugeHeader = Uint8Array.from(png);
    const view = new DataView(hugeHeader.buffer);
    view.setUint32(16, 5000);
    view.setUint32(20, 5000);
    const tooManyPixels = syncAutomationError(() =>
      decodeScreenshotValue({ value: Buffer.from(hugeHeader).toString('base64') }, { max_bytes: 100_000 }),
    );
    expect(tooManyPixels.safe.code).toBe('RESOURCE_LIMIT');
    expect(tooManyPixels.safe.details?.reason).toBe('image_pixel_limit');

    const notImage = syncAutomationError(() =>
      decodeScreenshotValue({ value: Buffer.from('hello world').toString('base64') }, { max_bytes: 100_000 }),
    );
    expect(notImage.safe.code).toBe('ADAPTER_UNAVAILABLE');
    expect(notImage.safe.details?.reason).toBe('image_invalid');
  });

  it('derives stable opaque target ids from device id or configured endpoint pair', () => {
    const defaultId = defaultIosTargetId(APPIUM_URL, WDA_URL);
    expect(defaultId).toMatch(/^ios-[0-9a-f]{12}$/);
    expect(defaultId).toBe(defaultIosTargetId(`${APPIUM_URL}/`, `${WDA_URL}/`));
    expect(defaultId).not.toBe(defaultIosTargetId(APPIUM_URL, 'http://127.0.0.1:8101'));
    expect(deviceIosTargetId('DEV-A')).toMatch(/^ios-[0-9a-f]{12}$/);
    expect(deviceIosTargetId('DEV-A')).not.toBe(deviceIosTargetId('DEV-B'));
    expect(deviceIosTargetId('DEV-A')).toBe(deviceIosTargetId('DEV-A'));
  });
});

// ===========================================================================
// Probe, discovery, session lifecycle
// ===========================================================================

describe('appium adapter disabled-by-default behaviour', () => {
  it('probes as unavailable with ios_disabled and never touches the network', async () => {
    const env = setup({ enabled: false, wda: true });
    const probe = await env.adapter.probe(makeCtx(env.clock));
    expect(probe.adapter_id).toBe('ios-appium');
    expect(probe.kind).toBe('ios');
    expect(probe.available).toBe(false);
    expect(probe.capabilities).toEqual([]);
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(probe.unavailable_reason?.retryable).toBe(false);
    expect(probe.unavailable_reason?.details?.reason).toBe('ios_disabled');

    expect(await env.adapter.listTargets(makeCtx(env.clock))).toEqual([]);
    await expectAutomationError(
      env.adapter.openSession(
        {
          target: {
            target_id: defaultIosTargetId(APPIUM_URL, WDA_URL),
            kind: 'ios',
            transport: 'appium',
            status: 'ready',
            capabilities: [],
            scope: {},
          },
          session_id: 's-1',
          expected_scope: { app: 'com.example.app' },
        },
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
      'ios_disabled',
    );
    expect(env.http.requests).toHaveLength(0);
    expect(env.clock.pendingTimers()).toBe(0);
  });
});

describe('appium adapter probe and discovery', () => {
  it('probes Appium /status, records version and exposes only negotiated baseline capabilities', async () => {
    const env = setup();
    const probe = await env.adapter.probe(makeCtx(env.clock));
    expect(probe.available).toBe(true);
    expect(probe.capabilities).toEqual([...WDA_BASE_CAPABILITIES]);
    expect(probe.declared_limits).toMatchObject({ serialized_ops: true });
    expect(probe.probed_at_ms).toBe(env.clock.wall_now_ms());
    expect(env.http.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /status']);
    const probeLog = env.logs.find((entry) => entry.event === 'appium.probe');
    expect(probeLog?.fields).toMatchObject({ source: 'appium', version: '2.19.0', ready: true });
  });

  it('adds launch/key_events only on explicit status declarations and never declares install/uninstall', async () => {
    const env = setup({
      appium: (device) => {
        device.status = {
          value: {
            ready: true,
            build: { version: '3.1.0' },
            capabilities: ['launch', 'key_events', 'install', 'uninstall', 'navigate', 'aria'],
            features: { webview_cdp: true },
          },
        };
      },
    });
    const probe = await env.adapter.probe(makeCtx(env.clock));
    expect(probe.available).toBe(true);
    expect(probe.capabilities).toContain('launch');
    expect(probe.capabilities).toContain('key_events');
    for (const forbidden of [
      'install',
      'uninstall',
      'navigate',
      'aria',
      'webview_cdp',
      'frame_tree',
      'url',
      'with_origin',
      'foreground_app',
    ]) {
      expect(probe.capabilities).not.toContain(forbidden);
    }
  });

  it('omits text_input/set_text when the status explicitly opts out', async () => {
    const env = setup({
      appium: (device) => {
        device.status = { value: { ready: true, capabilities: ['!text_input', 'no_set_text'] } };
      },
    });
    const probe = await env.adapter.probe(makeCtx(env.clock));
    expect(probe.available).toBe(true);
    expect(probe.capabilities).not.toContain('text_input');
    expect(probe.capabilities).not.toContain('set_text');
    expect(probe.capabilities).toContain('screenshot');
  });

  it('falls back to the direct WDA endpoint and uses WDA session semantics', async () => {
    const env = setup({
      wda: (device) => {
        device.status = { value: { ready: true, build: { version: '8.0.0' }, device: 'iPhone 15' } };
      },
      appium: (device) => {
        device.onStatus = () => ({
          status: 503,
          json: { value: { error: 'unknown error', message: 'SECRET-503-TEXT' } },
        });
      },
    });
    const probe = await env.adapter.probe(makeCtx(env.clock));
    expect(probe.available).toBe(true);
    const statusRequests = env.http.requests.filter((r) => r.path === '/status');
    expect(statusRequests.map((r) => r.base)).toEqual([APPIUM_URL, WDA_URL]);
    const targets = await env.adapter.listTargets(makeCtx(env.clock));
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      kind: 'ios',
      transport: 'appium',
      status: 'ready',
      endpoint_hint: 'wda@127.0.0.1:8100',
      scope: {},
      display_name: 'iOS iPhone 15',
    });
    expect(targets[0]?.capabilities).toEqual([...WDA_BASE_CAPABILITIES]);
    expect(JSON.stringify(probe)).not.toContain('SECRET-503-TEXT');

    await env.adapter.openSession(
      { target: targets[0]!, session_id: 's-wda', expected_scope: { app: 'com.example.app' } },
      makeCtx(env.clock),
    );
    const sessionPost = env.http.requests.find((r) => r.method === 'POST' && r.path === '/session');
    expect(sessionPost?.base).toBe(WDA_URL);
    expect(sessionPost?.body).toEqual({
      capabilities: { alwaysMatch: { platformName: 'iOS', bundleId: 'com.example.app' }, firstMatch: [{}] },
    });
  });

  it('reports unavailable when status is not ready, non-2xx, invalid JSON or timed out', async () => {
    const notReady = setup({
      appium: (device) => {
        device.status = { value: { ready: false } };
      },
    });
    const p1 = await notReady.adapter.probe(makeCtx(notReady.clock));
    expect(p1.available).toBe(false);
    expect(p1.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(p1.unavailable_reason?.details?.reason).toBe('status_unavailable');
    expect(p1.unavailable_reason?.details?.appium).toBe('not_ready');

    const badJson = setup({
      appium: (device) => {
        device.onStatus = () => ({ text: 'not-json SECRET-RAW' });
      },
    });
    const p2 = await badJson.adapter.probe(makeCtx(badJson.clock));
    expect(p2.available).toBe(false);
    expect(p2.unavailable_reason?.details?.appium).toBe('invalid_json');
    expect(JSON.stringify(p2)).not.toContain('SECRET-RAW');

    const timedOut = setup({
      appium: (device) => {
        device.onStatus = () => ({ throw: new DOMException('http timeout', 'TimeoutError') });
      },
    });
    const p3 = await timedOut.adapter.probe(makeCtx(timedOut.clock));
    expect(p3.available).toBe(false);
    expect(p3.unavailable_reason?.details?.appium).toBe('timeout');
    expect(JSON.stringify(p3)).not.toContain('http timeout');

    const status500 = setup({
      appium: (device) => {
        device.onStatus = () => ({
          status: 500,
          json: { value: { error: 'unknown error', message: 'SECRET-500' } },
        });
      },
    });
    const p4 = await status500.adapter.probe(makeCtx(status500.clock));
    expect(p4.available).toBe(false);
    expect(p4.unavailable_reason?.details?.appium).toBe('http_status:500');
    expect(JSON.stringify(p4)).not.toContain('SECRET-500');
    expect(await status500.adapter.listTargets(makeCtx(status500.clock))).toEqual([]);
  });

  it('respects cancellation and the deadline during probe without issuing HTTP requests', async () => {
    const env = setup({ wda: true });
    const aborted = await env.adapter.probe(makeCtx(env.clock, { aborted: true }));
    expect(aborted.available).toBe(false);
    expect(aborted.unavailable_reason?.details?.reason).toBe('probe_cancelled');
    expect(env.http.requests).toHaveLength(0);

    const expired = makeCtx(env.clock, { timeoutMs: 0 });
    const timedOut = await env.adapter.probe(expired);
    expect(timedOut.available).toBe(false);
    expect(env.http.requests).toHaveLength(0);

    const tight = await env.adapter.probe(makeCtx(env.clock, { timeoutMs: 40 }));
    expect(tight.available).toBe(true);
    const statusRequest = env.http.requests[0];
    expect(statusRequest?.timeout_ms).toBe(40);

    // A response that arrives after cancellation must not turn into a usable probe.
    const racing = setup();
    const controller = new AbortController();
    racing.appium.onStatus = () => {
      controller.abort();
      return { json: { value: { ready: true } } };
    };
    const late = await racing.adapter.probe(makeCtx(racing.clock, { controller }));
    expect(late.available).toBe(false);
    expect(late.unavailable_reason?.details?.reason).toBe('probe_cancelled');
  });

  it('lists a stable logical default target without inventing an app scope', async () => {
    const env = setup();
    const first = await env.adapter.listTargets(makeCtx(env.clock));
    const second = await env.adapter.listTargets(makeCtx(env.clock));
    expect(first).toHaveLength(1);
    const target = first[0]!;
    expect(target.target_id).toBe(defaultIosTargetId(APPIUM_URL, WDA_URL));
    expect(target.target_id).toMatch(/^ios-[0-9a-f]{12}$/);
    expect(second[0]?.target_id).toBe(target.target_id);
    expect(target).toMatchObject({
      kind: 'ios',
      transport: 'appium',
      status: 'ready',
      scope: {},
      endpoint_hint: 'appium@127.0.0.1:4723',
    });
    expect(target.capabilities).toEqual([...WDA_BASE_CAPABILITIES]);
    expect(target.scope.app).toBeUndefined();
    expect(target.metadata).toBeUndefined();
    expect(JSON.stringify(target)).not.toContain('127.0.0.1:8100');
    expect(JSON.stringify(target)).not.toContain('credentials');
  });

  it('enumerates devices only from the optional status devices extension', async () => {
    const env = setup({
      appium: (device) => {
        device.status = {
          value: {
            ready: true,
            devices: [
              { id: 'DEV-A', name: 'iPhone 15', state: 'ready', os_version: '17.4' },
              { id: 'DEV-B', name: 'iPad Air', state: 'offline' },
            ],
          },
        };
      },
    });
    const targets = await env.adapter.listTargets(makeCtx(env.clock));
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({
      target_id: deviceIosTargetId('DEV-A'),
      kind: 'ios',
      transport: 'appium',
      status: 'ready',
      scope: { serial: 'DEV-A' },
      display_name: 'iOS iPhone 15',
      endpoint_hint: 'appium@127.0.0.1:4723',
      capabilities: [...WDA_BASE_CAPABILITIES],
    });
    expect(targets[1]).toMatchObject({
      target_id: deviceIosTargetId('DEV-B'),
      status: 'unavailable',
      scope: { serial: 'DEV-B' },
      display_name: 'iOS iPad Air',
      capabilities: [],
    });
    expect(targets[1]?.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(targets[1]?.unavailable_reason?.details?.reason).toBe('device_unavailable');
  });
});

describe('appium adapter session lifecycle', () => {
  it('creates a W3C session with XCUITest capabilities, binds bundleId and keeps opaque opaque', async () => {
    const env = setup();
    const { target, session } = await openIos(env);
    expect(session.adapter_id).toBe('ios-appium');
    expect(session.kind).toBe('ios');
    expect(session.session_id).toBe('s-1');
    expect(session.target_id).toBe(target.target_id);
    expect(session.opaque).toMatchObject({ adapter: 'ios-appium' });
    expect(JSON.stringify(session.opaque)).not.toContain('wd-1');
    const post = env.http.requests.find((r) => r.method === 'POST' && r.path === '/session');
    expect(post?.body).toEqual({
      capabilities: {
        alwaysMatch: {
          platformName: 'iOS',
          'appium:automationName': 'XCUITest',
          'appium:bundleId': 'com.example.app',
        },
        firstMatch: [{}],
      },
    });
    expect(post?.timeout_ms).toBeLessThanOrEqual(env.config.targets.ios.default_timeout_ms);
    expect(await env.adapter.getCapabilities(session, makeCtx(env.clock))).toEqual([
      ...WDA_BASE_CAPABILITIES,
    ]);
    expect(env.appium.createdSessions).toEqual(['wd-1']);
  });

  it('falls back through expected_scope.package and target.scope.app for bundleId and forwards device serial as udid', async () => {
    const env = setup({
      appium: (device) => {
        device.status = { value: { ready: true, devices: [{ id: 'DEV-A', name: 'iPhone' }] } };
      },
    });
    const targets = await env.adapter.listTargets(makeCtx(env.clock));
    const deviceTarget = targets[0]!;
    await env.adapter.openSession(
      { target: deviceTarget, session_id: 's-a', expected_scope: { package: 'com.example.pkg' } },
      makeCtx(env.clock),
    );
    const first = env.http.requests.filter((r) => r.method === 'POST' && r.path === '/session').at(-1);
    expect(first?.body).toMatchObject({
      capabilities: { alwaysMatch: { 'appium:bundleId': 'com.example.pkg', 'appium:udid': 'DEV-A' } },
    });

    const manualTarget = { ...deviceTarget, scope: { app: 'com.example.fromtarget' } };
    await env.adapter.openSession(
      { target: { ...manualTarget, scope: {} }, session_id: 's-b', expected_scope: {} },
      makeCtx(env.clock),
    );
    const second = env.http.requests.filter((r) => r.method === 'POST' && r.path === '/session').at(-1);
    expect(second?.body).toMatchObject({ capabilities: { alwaysMatch: { platformName: 'iOS' } } });
    expect(
      (second?.body as { capabilities: { alwaysMatch: Record<string, unknown> } }).capabilities.alwaysMatch[
        'appium:bundleId'
      ],
    ).toBeUndefined();

    const scopedTarget = { ...deviceTarget, scope: { ...deviceTarget.scope, app: 'com.example.fromtarget' } };
    await env.adapter.openSession(
      { target: scopedTarget, session_id: 's-c', expected_scope: {} },
      makeCtx(env.clock),
    );
    const third = env.http.requests.filter((r) => r.method === 'POST' && r.path === '/session').at(-1);
    expect(third?.body).toMatchObject({
      capabilities: { alwaysMatch: { 'appium:bundleId': 'com.example.fromtarget', 'appium:udid': 'DEV-A' } },
    });
  });

  it('refuses session creation when the service is unavailable, kind mismatches or the response is invalid', async () => {
    const unavailable = setup({
      appium: (device) => {
        device.onStatus = () => ({ status: 503, json: { value: { error: 'unknown' } } });
      },
    });
    const target = {
      target_id: defaultIosTargetId(APPIUM_URL, WDA_URL),
      kind: 'ios' as const,
      transport: 'appium' as const,
      status: 'ready' as const,
      capabilities: [] as never[],
      scope: {},
    };
    await expectAutomationError(
      unavailable.adapter.openSession(
        { target, session_id: 's-1', expected_scope: {} },
        makeCtx(unavailable.clock),
      ),
      'ADAPTER_UNAVAILABLE',
    );
    expect(unavailable.http.requests.some((r) => r.method === 'POST' && r.path === '/session')).toBe(false);

    const badKind = setup();
    await expectAutomationError(
      badKind.adapter.openSession(
        { target: { ...target, kind: 'android' }, session_id: 's-1', expected_scope: {} },
        makeCtx(badKind.clock),
      ),
      'TARGET_NOT_FOUND',
      'target_kind_mismatch',
    );
    expect(badKind.http.requests).toHaveLength(0);

    const invalidResponse = setup({
      appium: (device) => {
        device.onNewSession = () => ({ json: { value: {} } });
      },
    });
    await expectAutomationError(
      invalidResponse.adapter.openSession(
        { target, session_id: 's-1', expected_scope: {} },
        makeCtx(invalidResponse.clock),
      ),
      'ADAPTER_UNAVAILABLE',
      'invalid_session_response',
    );
  });

  it('rejects duplicate session ids before creating a second WebDriver session', async () => {
    const env = setup();
    await openIos(env);
    await expectAutomationError(
      env.adapter.openSession(
        {
          target: {
            target_id: defaultIosTargetId(APPIUM_URL, WDA_URL),
            kind: 'ios',
            transport: 'appium',
            status: 'ready',
            capabilities: [...WDA_BASE_CAPABILITIES],
            scope: {},
          },
          session_id: 's-1',
          expected_scope: { app: 'com.example.app' },
        },
        makeCtx(env.clock),
      ),
      'INVALID_ARGUMENT',
      'duplicate_session_id',
    );
    expect(env.http.requests.filter((r) => r.method === 'POST' && r.path === '/session')).toHaveLength(1);
  });

  it('deletes a session that was created concurrently with cancellation, then reports CANCELLED', async () => {
    const controller = new AbortController();
    const env = setup({
      appium: (device) => {
        device.onNewSession = () => {
          const id = `wd-${device.createdSessions.length + 1}`;
          device.createdSessions.push(id);
          controller.abort();
          return { json: { value: { sessionId: id, capabilities: {} } } };
        };
      },
    });
    await expectAutomationError(
      env.adapter.openSession(
        {
          target: {
            target_id: defaultIosTargetId(APPIUM_URL, WDA_URL),
            kind: 'ios',
            transport: 'appium',
            status: 'ready',
            capabilities: [...WDA_BASE_CAPABILITIES],
            scope: {},
          },
          session_id: 's-cancel',
          expected_scope: {},
        },
        makeCtx(env.clock, { controller }),
      ),
      'CANCELLED',
    );
    expect(env.appium.deleted).toEqual(['wd-1']);
    expect(env.appium.createdSessions).toEqual(['wd-1']);
    expect(env.clock.pendingTimers()).toBe(0);
  });

  it('closeSession deletes only its own WebDriver session, is idempotent and never kills the external service', async () => {
    const env = setup();
    const { session } = await openIos(env);
    await env.adapter.closeSession(session, 'idle_timeout', makeCtx(env.clock));
    expect(env.appium.deleted).toEqual(['wd-1']);
    await env.adapter.closeSession(session, 'error', makeCtx(env.clock));
    expect(env.appium.deleted).toEqual(['wd-1']);
    const deleteRequests = env.http.requests.filter((r) => r.method === 'DELETE');
    expect(deleteRequests).toHaveLength(1);
    expect(deleteRequests[0]?.url).toBe(`${APPIUM_URL}/session/wd-1`);
    expect(deleteRequests[0]?.timeout_ms).toBeLessThanOrEqual(2000);
    expect(await env.adapter.getCapabilities(session, makeCtx(env.clock))).toEqual([]);
    await expectAutomationError(
      env.adapter.capture(captureReq(), makeCtx(env.clock)),
      'ADAPTER_UNAVAILABLE',
      'session_not_found',
    );
    const health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health).toMatchObject({
      available: true,
      connected: false,
      detail: 'session_closed',
      owned_processes: [],
    });
    expect(env.clock.pendingTimers()).toBe(0);

    // Close of an unrelated/forged session object with the same id is a no-op.
    const forged: AdapterSession = { ...session, opaque: { token: 'forged' } };
    await env.adapter.closeSession(forged, 'idle_timeout', makeCtx(env.clock));
    expect(env.http.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  it('closeSession tolerates 404/transport failures and still marks the session closed', async () => {
    const env = setup({
      appium: (device) => {
        device.onDelete = (id) => {
          device.deleted.push(id);
          return { status: 404, json: { value: { error: 'invalid session id' } } };
        };
      },
    });
    const { session } = await openIos(env);
    await expect(env.adapter.closeSession(session, 'gone', makeCtx(env.clock))).resolves.toBeUndefined();
    expect(env.appium.deleted).toEqual(['wd-1']);
    expect(await env.adapter.getCapabilities(session, makeCtx(env.clock))).toEqual([]);
  });

  it('dispose is idempotent, deletes every remaining self-created session and leaves the service alone', async () => {
    const env = setup();
    const first = await openIos(env, { sessionId: 's-1' });
    await env.adapter.openSession(
      { target: first.target, session_id: 's-2', expected_scope: { app: 'com.example.other' } },
      makeCtx(env.clock),
    );
    expect(env.appium.createdSessions).toEqual(['wd-1', 'wd-2']);
    await Promise.all([env.adapter.dispose(), env.adapter.dispose()]);
    await env.adapter.dispose();
    expect(env.appium.deleted.sort()).toEqual(['wd-1', 'wd-2']);
    expect(env.appium.deleted).not.toContain('external-session');
    expect(env.http.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
    expect(env.clock.pendingTimers()).toBe(0);

    const after = await env.adapter.probe(makeCtx(env.clock));
    expect(after.available).toBe(false);
    expect(after.unavailable_reason?.details?.reason).toBe('disposed');
    await expectAutomationError(
      env.adapter.openSession(
        { target: first.target, session_id: 's-3', expected_scope: {} },
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
      'disposed',
    );
    expect(env.adapter.dispose).toBeTypeOf('function');
  });
});

// ===========================================================================
// Capture, coordinate model and wda-source-redump pairing
// ===========================================================================

describe('appium adapter capture', () => {
  it('captures a PNG screenshot and XCUITest structure into one coherent capture space', async () => {
    const env = setup();
    await openIos(env);
    const cap = await env.adapter.capture(captureReq({ seq: 7, epoch: 'ep-1' }), makeCtx(env.clock));

    expect(cap.session_id).toBe('s-1');
    expect(cap.epoch).toBe('ep-1');
    expect(cap.seq).toBe(7);
    expect(cap.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(cap.diagnostics).toMatchObject({ attempts: 1, pair_retries: 0 });

    const model = cap.coordinate_model;
    expect(model.epoch).toBe('ep-1');
    expect(model.frame_path).toEqual(['main']);
    expect(model.geometry_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(model.capture_space).toMatchObject({
      space_id: 'wda.screen_point',
      unit: 'px',
      origin: 'top_left',
      width: 60,
      height: 100,
      device_pixel_ratio: 1,
      rotation: 0,
      epoch: 'ep-1',
      geometry_digest: model.geometry_digest,
    });
    expect(model.local_space).toEqual({ space_id: 'wda.screen_point', unit: 'px', frame_path: ['main'] });
    expect(model.local_to_capture).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(model.capture_to_local).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(model.action_spaces).toEqual([
      {
        name: 'wda.pointer',
        space_id: 'wda.pointer',
        capture_to_action: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        bounds: { width: 60, height: 100 },
      },
    ]);

    const image = cap.image;
    expect(image).not.toBeNull();
    expect(image?.mime).toBe('image/png');
    expect(image?.width).toBe(60);
    expect(image?.height).toBe(100);
    expect(image?.capture_seq).toBe(7);
    expect(image?.bytes).toEqual(env.appium.pngBytes);
    expect(image?.sha256).toBe(sha256(image!.bytes));
    expect(image?.space).toEqual(model.capture_space);
    expect(image?.captured_at_mono_ms).toBe(cap.captured_at_mono_ms);

    const structure = cap.structure!;
    expect(structure.backend).toBe('wda');
    expect(structure.structure_schema_version).toBe('1');
    expect(structure.capture_seq).toBe(7);
    expect(structure.raw_sha256).toBe(sha256(DEFAULT_SOURCE));
    expect(structure.frames).toEqual([{ frame_path: ['main'], bounds: { x: 0, y: 0, w: 60, h: 100 } }]);
    expect(structure.facts).toEqual({
      orientation: 0,
      device_pixel_ratio: 1,
      foreground_app: 'com.example.app',
    });
    expect(structure.truncated).toBeUndefined();
    expect(structure.nodes).toHaveLength(13);

    const login = nodeByAccessibilityId(structure.nodes, 'loginBtn');
    expect(login).toMatchObject({
      role: 'button',
      name: 'Login & Go',
      text: 'Login & Go',
      accessibility_id: 'loginBtn',
      bounds: { x: 10, y: 20, w: 40, h: 12 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: false,
      sensitive: false,
      locator: { type: 'accessibility_id', value: 'loginBtn' },
    });
    expect(JSON.stringify(login.attributes)).not.toContain('Login & Go');

    const password = nodeByAccessibilityId(structure.nodes, 'passwordField');
    expect(password.sensitive).toBe(true);
    expect(password.text).toBe('hunter2');
    expect(JSON.stringify(password.attributes)).not.toContain('hunter2');
    expect(Object.keys(password.attributes ?? {})).not.toContain('value');

    const hidden = nodeByAccessibilityId(structure.nodes, 'hiddenBtn');
    expect(hidden.visible).toBe(false);
    expect(nodeByAccessibilityId(structure.nodes, 'edgeBtn').bounds).toEqual({ x: 50, y: 95, w: 10, h: 5 });
    for (const node of structure.nodes) {
      expect(findWdaNodes(structure.nodes, node.locator!), node.xpath).toHaveLength(1);
    }
  });

  it('uses screenshot pixels with an explicit scale mapping when the window is reported in points', async () => {
    const env = setup({
      appium: (device) => {
        device.pngBytes = encodePng(solidRgba(120, 200, [1, 2, 3]), 120, 200);
      },
    });
    await openIos(env);
    const cap = await env.adapter.capture(captureReq(), makeCtx(env.clock));
    const model = cap.coordinate_model;
    expect(model.capture_space).toMatchObject({
      space_id: 'wda.screenshot_px',
      width: 120,
      height: 200,
      device_pixel_ratio: 2,
      rotation: 0,
    });
    expect(model.action_spaces).toEqual([
      {
        name: 'wda.pointer',
        space_id: 'wda.pointer',
        capture_to_action: { a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 },
        bounds: { width: 60, height: 100 },
      },
    ]);
    expect(model.local_to_capture).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(cap.image).toMatchObject({ width: 120, height: 200, mime: 'image/png' });
    expect(cap.structure?.facts).toMatchObject({ orientation: 0, device_pixel_ratio: 2 });
    // Structure bounds live in the screenshot-pixel capture space so redaction masks align with pixels.
    expect(nodeByAccessibilityId(cap.structure!.nodes, 'loginBtn').bounds).toEqual({
      x: 20,
      y: 40,
      w: 80,
      h: 24,
    });
    expect(nodeByAccessibilityId(cap.structure!.nodes, 'passwordField').bounds).toEqual({
      x: 10,
      y: 164,
      w: 100,
      h: 20,
    });
    expect(cap.structure?.frames[0]?.bounds).toEqual({ x: 0, y: 0, w: 120, h: 200 });
  });

  it('publishes an empty action space when screenshot and window scale are inconsistent', async () => {
    const env = setup({
      appium: (device) => {
        device.pngBytes = encodePng(solidRgba(120, 300, [1, 2, 3]), 120, 300);
      },
    });
    await openIos(env);
    const cap = await env.adapter.capture(captureReq(), makeCtx(env.clock));
    expect(cap.coordinate_model.capture_space.space_id).toBe('wda.screenshot_px');
    expect(cap.coordinate_model.action_spaces).toEqual([]);
    // Bounds are still scaled into pixels so sensitive-field masking stays aligned with the image.
    expect(nodeByAccessibilityId(cap.structure!.nodes, 'loginBtn').bounds).toEqual({
      x: 20,
      y: 60,
      w: 80,
      h: 36,
    });

    const target = {
      target_id: defaultIosTargetId(APPIUM_URL, WDA_URL),
      kind: 'ios' as const,
      transport: 'appium' as const,
    };
    const cmd = makeCmd(
      target.target_id,
      'click',
      pointTarget(10, 10, cap.coordinate_model.geometry_digest),
      {},
      cap.coordinate_model.geometry_digest,
    );
    const before = env.http.requests.length;
    const outcome = await env.adapter.act(cmd, makeCtx(env.clock));
    expectNotApplied(outcome, 'COORDINATE_UNAVAILABLE', 'coordinate_mapping_unavailable');
    expect(env.http.requests.slice(before).some((r) => r.method === 'POST')).toBe(false);
  });

  it('honours need.image and need.structure flags and validates capture requests', async () => {
    const env = setup();
    await openIos(env);

    const beforeStructureOnly = env.http.requests.length;
    const structureOnly = await env.adapter.capture(
      captureReq({ seq: 2, need: { image: false, structure: true, pair: false } }),
      makeCtx(env.clock),
    );
    expect(structureOnly.image).toBeNull();
    expect(structureOnly.structure?.nodes.length).toBeGreaterThan(0);
    expect(structureOnly.coordinate_model.capture_space.space_id).toBe('wda.screen_point');
    expect(structureOnly.coordinate_model.action_spaces).toHaveLength(1);
    const structureRequests = env.http.requests.slice(beforeStructureOnly);
    expect(structureRequests.some((r) => r.path.endsWith('/screenshot'))).toBe(false);
    expect(structureRequests.some((r) => r.path.endsWith('/source'))).toBe(true);

    const beforeImageOnly = env.http.requests.length;
    const imageOnly = await env.adapter.capture(
      captureReq({ seq: 3, need: { image: true, structure: false, pair: false } }),
      makeCtx(env.clock),
    );
    expect(imageOnly.structure).toBeNull();
    expect(imageOnly.image?.width).toBe(60);
    expect(imageOnly.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    const imageRequests = env.http.requests.slice(beforeImageOnly);
    expect(imageRequests.some((r) => r.path.endsWith('/source'))).toBe(false);
    expect(imageRequests.some((r) => r.path.endsWith('/screenshot'))).toBe(true);

    await expectAutomationError(
      env.adapter.capture(
        captureReq({ need: { image: false, structure: false, pair: false } }),
        makeCtx(env.clock),
      ),
      'INVALID_ARGUMENT',
      'capture_requires_media',
    );
    await expectAutomationError(
      env.adapter.capture(
        captureReq({ need: { image: true, structure: false, pair: true } }),
        makeCtx(env.clock),
      ),
      'INVALID_ARGUMENT',
      'pair_requires_both_media',
    );
  });

  it('verifies wda-source-redump pairing on the first attempt when tokens and fingerprints agree', async () => {
    const env = setup();
    await openIos(env);
    const before = env.http.requests.length;
    const cap = await env.adapter.capture(
      captureReq({ seq: 9, need: { image: true, structure: true, pair: true } }),
      makeCtx(env.clock),
    );
    const requests = env.http.requests.slice(before);
    const paths = requests.map((r) => `${r.method} ${r.path.replace(/^\/session\/[^/]+/, '')}`);
    expect(paths).toEqual([
      'GET /window/rect',
      'GET /orientation',
      'GET /source',
      'GET /screenshot',
      'GET /source',
      'GET /source',
      'GET /window/rect',
      'GET /orientation',
    ]);
    const structure = cap.structure!;
    expect(cap.pair.kind).toBe('verified');
    if (cap.pair.kind !== 'verified') return;
    expect(cap.pair.verifier).toBe('wda-source-redump');
    expect(cap.pair.pre_token.length).toBeGreaterThan(0);
    expect(cap.pair.pre_token).toBe(cap.pair.post_token);
    const fingerprint = new Redactor({ policyVersion: 'raw-v1' }).rawFingerprint(structure);
    expect(cap.pair.pre_raw_fingerprint).toBe(fingerprint);
    expect(cap.pair.post_raw_fingerprint).toBe(fingerprint);
    expect(cap.pair.delivered_raw_fingerprint).toBe(fingerprint);
    expect(cap.pair.span_ms).toBeGreaterThanOrEqual(0);
    expect(cap.pair.span_ms).toBeLessThanOrEqual(env.config.frame.pair_max_span_ms);
    expect(cap.pair.captured_at_mono_ms).toBe(cap.captured_at_mono_ms);
    expect(cap.diagnostics).toMatchObject({ attempts: 1, pair_retries: 0 });
  });

  it('does at most two attempts and reports token_changed when the window token moves during pairing', async () => {
    const env = setup({
      appium: (device) => {
        device.onWindowRect = (n) => ({
          json: {
            value:
              n % 2 === 1 ? { x: 0, y: 0, width: 60, height: 100 } : { x: 0, y: 0, width: 61, height: 100 },
          },
        });
      },
    });
    await openIos(env);
    env.appium.counters = {
      status: env.appium.counters.status,
      source: 0,
      window: 0,
      orientation: 0,
      screenshot: 0,
    };
    const cap = await env.adapter.capture(
      captureReq({ seq: 2, need: { image: true, structure: true, pair: true } }),
      makeCtx(env.clock),
    );
    expect(cap.pair).toEqual({ kind: 'unverified', reason: 'token_changed' });
    expect(cap.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(env.appium.counters.source).toBe(6);
    expect(env.appium.counters.window).toBe(4);
    expect(env.appium.counters.orientation).toBe(4);
    expect(env.appium.counters.screenshot).toBe(2);
    expect(cap.structure).not.toBeNull();
    expect(cap.image).not.toBeNull();
  });

  it('reports hash_changed and retries when the post source dump differs from the delivered one', async () => {
    const alt = DEFAULT_SOURCE.replace('Login &amp; Go', 'Login Now');
    const env = setup({
      appium: (device) => {
        device.onSource = (n) => ({ json: { value: n % 3 === 0 ? alt : DEFAULT_SOURCE } });
      },
    });
    await openIos(env);
    env.appium.counters.source = 0;
    const cap = await env.adapter.capture(
      captureReq({ seq: 3, need: { image: true, structure: true, pair: true } }),
      makeCtx(env.clock),
    );
    expect(cap.pair).toEqual({ kind: 'unverified', reason: 'hash_changed' });
    expect(cap.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(env.appium.counters.source).toBe(6);
    expect(cap.structure?.nodes.find((n) => n.accessibility_id === 'loginBtn')?.text).toBe('Login & Go');
  });

  it('reports span_exceeded when the bounded pairing span is exceeded', async () => {
    const env = setup({
      frame: { pair_max_span_ms: 100 },
      appium: (device, clock) => {
        device.onSource = (n) => {
          if (n % 3 === 0) clock.advance(150);
          return { json: { value: DEFAULT_SOURCE } };
        };
      },
    });
    await openIos(env);
    env.appium.counters.source = 0;
    const cap = await env.adapter.capture(
      captureReq({ seq: 4, need: { image: true, structure: true, pair: true } }),
      makeCtx(env.clock),
    );
    expect(cap.pair).toEqual({ kind: 'unverified', reason: 'span_exceeded' });
    expect(cap.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(env.appium.counters.source).toBe(6);
  });

  it('treats unparseable XML as an absent structure (image-only sample) and fails a structure-only capture', async () => {
    const env = setup({
      appium: (device) => {
        device.onSource = () => ({
          json: { value: '<XCUIElementTypeApplication><broken></XCUIElementTypeApplication>' },
        });
      },
    });
    await openIos(env);
    const cap = await env.adapter.capture(captureReq({ seq: 4 }), makeCtx(env.clock));
    expect(cap.image).not.toBeNull();
    expect(cap.structure).toBeNull();
    expect(cap.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });

    await expectAutomationError(
      env.adapter.capture(
        captureReq({ seq: 5, need: { image: false, structure: true, pair: false } }),
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
      'structure_parse_failed',
    );
  });

  it('rejects oversized screenshots by byte and pixel limits', async () => {
    const bigPng = encodePng(noisyRgba(160, 160), 160, 160);
    expect(bigPng.length).toBeGreaterThan(65_536);
    const env = setup({
      frame: { max_image_bytes: 65_536, max_inline_image_bytes: 0 },
      appium: (device) => {
        device.pngBytes = bigPng;
      },
    });
    await openIos(env);
    const tooLarge = await expectAutomationError(
      env.adapter.capture(captureReq(), makeCtx(env.clock)),
      'RESOURCE_LIMIT',
      'image_too_large',
    );
    expect(tooLarge.safe.details?.limit_bytes).toBe(65_536);
    expect(JSON.stringify(tooLarge.safe)).not.toContain('base64');

    const hugeHeader = Uint8Array.from(defaultPng());
    const view = new DataView(hugeHeader.buffer);
    view.setUint32(16, 5000);
    view.setUint32(20, 5000);
    const env2 = setup({
      appium: (device) => {
        device.pngBytes = hugeHeader;
      },
    });
    await openIos(env2);
    await expectAutomationError(
      env2.adapter.capture(captureReq(), makeCtx(env2.clock)),
      'RESOURCE_LIMIT',
      'image_pixel_limit',
    );
  });

  it('maps invalid base64, HTTP errors, timeouts and cancellation to safe adapter errors', async () => {
    const badBase64 = setup({
      appium: (device) => {
        device.onScreenshot = () => ({ json: { value: '@@@ not base64 @@@' } });
      },
    });
    await openIos(badBase64);
    await expectAutomationError(
      badBase64.adapter.capture(captureReq(), makeCtx(badBase64.clock)),
      'ADAPTER_UNAVAILABLE',
      'invalid_base64',
    );

    const source500 = setup({
      appium: (device) => {
        device.onSource = () => ({
          status: 500,
          json: { value: { error: 'unknown error', message: 'SECRET-ECHO-XYZ' } },
        });
      },
    });
    await openIos(source500);
    const httpError = await expectAutomationError(
      source500.adapter.capture(captureReq(), makeCtx(source500.clock)),
      'ADAPTER_UNAVAILABLE',
      'http_status',
    );
    expect(httpError.safe.details?.http_status).toBe(500);
    expect(JSON.stringify(httpError.safe)).not.toContain('SECRET-ECHO-XYZ');
    expect(JSON.stringify(source500.logs)).not.toContain('SECRET-ECHO-XYZ');

    const timeoutEnv = setup({
      appium: (device) => {
        device.onScreenshot = () => ({ throw: new DOMException('http timeout', 'TimeoutError') });
      },
    });
    await openIos(timeoutEnv);
    const timeoutError = await expectAutomationError(
      timeoutEnv.adapter.capture(captureReq(), makeCtx(timeoutEnv.clock)),
      'ADAPTER_UNAVAILABLE',
      'timeout',
    );
    expect(JSON.stringify(timeoutError.safe)).not.toContain('http timeout');

    const abortedEnv = setup();
    await openIos(abortedEnv);
    const abortedErr = await expectAutomationError(
      abortedEnv.adapter.capture(captureReq(), makeCtx(abortedEnv.clock, { aborted: true })),
      'CANCELLED',
    );
    expect(abortedErr.safe.details?.reason).toBe('cancelled');

    const controller = new AbortController();
    const cancelEnv = setup({
      appium: (device) => {
        device.onScreenshot = () => {
          controller.abort();
          return { json: { value: Buffer.from(device.pngBytes).toString('base64') } };
        };
      },
    });
    await openIos(cancelEnv);
    const mark = cancelEnv.http.requests.length;
    await expectAutomationError(
      cancelEnv.adapter.capture(
        captureReq({ need: { image: true, structure: false, pair: false } }),
        makeCtx(cancelEnv.clock, { controller }),
      ),
      'CANCELLED',
    );
    expect(cancelEnv.http.requests.slice(mark).some((r) => r.path.endsWith('/source'))).toBe(false);
  });

  it('returns the coordinate model from fresh window/orientation data and falls back to cached geometry', async () => {
    const env = setup();
    const { session } = await openIos(env);
    const fresh = await env.adapter.getCoordinateModel(session, ['main'], makeCtx(env.clock));
    expect(fresh.epoch).toBe('s-1');
    expect(fresh.capture_space.space_id).toBe('wda.screen_point');
    expect(fresh.capture_space.width).toBe(60);
    expect(fresh.action_spaces).toHaveLength(1);

    const cap = await env.adapter.capture(
      captureReq({ seq: 1, epoch: 'ep-7', need: { image: true, structure: false, pair: false } }),
      makeCtx(env.clock),
    );
    const model = await env.adapter.getCoordinateModel(session, ['main'], makeCtx(env.clock));
    expect(model.geometry_digest).toBe(cap.coordinate_model.geometry_digest);
    expect(model.epoch).toBe('ep-7');
    expect(model.capture_space).toEqual(cap.coordinate_model.capture_space);

    env.appium.orientation = 'LANDSCAPE';
    const rotated = await env.adapter.getCoordinateModel(session, ['main'], makeCtx(env.clock));
    expect(rotated.geometry_digest).not.toBe(model.geometry_digest);
    expect(rotated.capture_space.rotation).toBe(90);
    expect(rotated.action_spaces).toHaveLength(1);

    env.appium.orientation = 'PORTRAIT';
    const restored = await env.adapter.getCoordinateModel(session, ['main'], makeCtx(env.clock));
    env.appium.onWindowRect = () => ({ throw: new Error('window query down') });
    env.appium.onOrientation = () => ({ throw: new Error('orientation query down') });
    const fallback = await env.adapter.getCoordinateModel(session, ['main'], makeCtx(env.clock));
    expect(fallback.geometry_digest).toBe(restored.geometry_digest);
    expect(fallback.capture_space.width).toBe(60);

    await expectAutomationError(
      env.adapter.getCoordinateModel(session, ['main', 'iframe-0'], makeCtx(env.clock)),
      'ELEMENT_NOT_FOUND',
      'frame_not_found',
    );
  });
});

// ===========================================================================
// Actions: click / swipe (W3C pointer actions with live re-resolution)
// ===========================================================================

interface PointerActionBody {
  actions: Array<{
    type: string;
    id: string;
    parameters?: { pointerType?: string };
    actions: Array<Record<string, unknown>>;
  }>;
}

describe('appium adapter click and swipe', () => {
  it('clicks a live-verified element at the centre of its fresh bounds via W3C touch actions', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    env.http.requests = [];
    env.appium.actions = [];
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    expect(env.http.requests.map((r) => `${r.method} ${r.path.replace(/^\/session\/[^/]+/, '')}`)).toEqual([
      'GET /window/rect',
      'GET /orientation',
      'GET /source',
      'POST /actions',
    ]);
    expect(env.appium.actions).toHaveLength(1);
    const body = env.appium.actions[0] as PointerActionBody;
    expect(body.actions).toHaveLength(1);
    const pointer = body.actions[0]!;
    expect(pointer.type).toBe('pointer');
    expect(pointer.id).toBe('finger1');
    expect(pointer.parameters).toEqual({ pointerType: 'touch' });
    expect(pointer.actions).toEqual([
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: 30, y: 26 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ]);
  });

  it('implements count=2 as two taps inside a single W3C actions request', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    env.appium.actions = [];
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(login, digest), { count: 2 }, digest),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { count: 2, pointer: 'touch' } });
    expect(env.appium.actions).toHaveLength(1);
    const body = env.appium.actions[0] as PointerActionBody;
    expect(body.actions[0]!.actions).toEqual([
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: 30, y: 26 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ]);
  });

  it('clicks the centre of the freshly read bounds when the element moved within tolerance', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    env.appium.source = DEFAULT_SOURCE.replace(
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="10" y="20" width="40" height="12"',
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="11" y="20" width="40" height="12"',
    );
    env.appium.actions = [];
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    const body = env.appium.actions[0] as PointerActionBody;
    expect(body.actions[0]!.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      origin: 'viewport',
      x: 31,
      y: 26,
    });
  });

  it('re-resolves xpath and text locators live and clicks their element centres', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const dups = nodes.filter((node) => node.accessibility_id === 'dup');
    expect(dups[0]?.locator?.type).toBe('xpath');
    env.appium.actions = [];
    const xpathOutcome = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(dups[0]!, digest), {}, digest),
      makeCtx(env.clock),
    );
    expect(xpathOutcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    const xpathBody = env.appium.actions[0] as PointerActionBody;
    expect(xpathBody.actions[0]!.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      origin: 'viewport',
      x: 30,
      y: 46,
    });

    const textEnv = setup({
      appium: (device) => {
        device.source = TEXT_LOCATOR_XML;
      },
    });
    const textOpen = await openCaptured(textEnv);
    const alpha = textOpen.nodes.find((node) => node.role === 'textbox' && node.text === 'alpha');
    expect(alpha?.locator).toEqual({ type: 'text', value: 'alpha', exact: true });
    textEnv.appium.actions = [];
    const textOutcome = await textEnv.adapter.act(
      makeCmd(
        textOpen.target.target_id,
        'click',
        elementTarget(alpha!, textOpen.digest),
        {},
        textOpen.digest,
      ),
      makeCtx(textEnv.clock),
    );
    expect(textOutcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    const textBody = textEnv.appium.actions[0] as PointerActionBody;
    expect(textBody.actions[0]!.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      origin: 'viewport',
      x: 11,
      y: 54,
    });
  });

  it('refuses to dispatch when geometry or live bounds changed, or the element is hidden/ambiguous', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    const clickCmd = (): ActionCommandDispatch =>
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest);

    // Geometry change (window width 60 -> 70) detected before touching the live source or actions.
    env.appium.windowRect = { x: 0, y: 0, width: 70, height: 100 };
    env.appium.actions = [];
    let before = env.http.requests.length;
    let outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'STALE_REF', 'geometry_changed');
    expect(env.appium.actions).toHaveLength(0);
    expect(
      env.http.requests.slice(before).map((r) => `${r.method} ${r.path.replace(/^\/session\/[^/]+/, '')}`),
    ).toEqual(['GET /window/rect', 'GET /orientation']);
    env.appium.windowRect = { x: 0, y: 0, width: 60, height: 100 };

    // Stale expected digest: refuse after the geometry probe, before source/actions.
    before = env.http.requests.length;
    outcome = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, `sha256:${'0'.repeat(64)}`),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'STALE_REF', 'geometry_changed');
    expect(env.appium.actions).toHaveLength(0);
    expect(
      env.http.requests.slice(before).some((r) => r.path.endsWith('/source') || r.path.endsWith('/actions')),
    ).toBe(false);

    // Live element moved beyond tolerance: STALE_REF / bounds_changed, no actions.
    env.appium.source = DEFAULT_SOURCE.replace(
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="10" y="20" width="40" height="12"',
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="20" y="20" width="40" height="12"',
    );
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'STALE_REF', 'bounds_changed');
    expect(env.appium.actions).toHaveLength(0);

    // Hidden live element: ELEMENT_NOT_FOUND / not_visible.
    env.appium.source = DEFAULT_SOURCE.replace(
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="true"',
      'name="loginBtn" label="Login &amp; Go" enabled="true" visible="false"',
    );
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ELEMENT_NOT_FOUND', 'not_visible');
    expect(env.appium.actions).toHaveLength(0);

    // Duplicate live matches: ELEMENT_NOT_FOUND / ambiguous_match with count.
    const loginLine =
      '    <XCUIElementTypeButton type="XCUIElementTypeButton" name="loginBtn" label="Login &amp; Go" enabled="true" visible="true" x="10" y="20" width="40" height="12" index="0"/>';
    env.appium.source = DEFAULT_SOURCE.replace(loginLine, `${loginLine}\n${loginLine}`);
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ELEMENT_NOT_FOUND', 'ambiguous_match');
    if (outcome.outcome === 'not_applied') expect(outcome.error.details?.match_count).toBe(2);
    expect(env.appium.actions).toHaveLength(0);

    // Missing live node: ELEMENT_NOT_FOUND / not_found.
    env.appium.source = DEFAULT_SOURCE.replace(loginLine, '');
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ELEMENT_NOT_FOUND', 'not_found');
    expect(env.appium.actions).toHaveLength(0);
  });

  it('maps a failed live source read to not_applied and never sends an action', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    const cmd = makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest);

    env.appium.source = '<XCUIElementTypeApplication><broken>';
    env.appium.actions = [];
    let outcome = await env.adapter.act(cmd, makeCtx(env.clock));
    expectNotApplied(outcome, 'STALE_REF', 'live_redump_failed');

    env.appium.onSource = () => ({
      status: 500,
      json: { value: { error: 'unknown error', message: 'SECRET-LIVE-500' } },
    });
    outcome = await env.adapter.act(cmd, makeCtx(env.clock));
    expectNotApplied(outcome, 'ADAPTER_UNAVAILABLE', 'http_status');
    if (outcome.outcome === 'not_applied') {
      expect(outcome.error.details?.http_status).toBe(500);
      expect(JSON.stringify(outcome)).not.toContain('SECRET-LIVE-500');
    }
    expect(env.appium.actions).toHaveLength(0);
  });

  it('clicks points in capture space, rejects out-of-bounds points and missing locators', async () => {
    const env = setup();
    const { target, digest } = await openCaptured(env);
    env.appium.actions = [];

    const ok = await env.adapter.act(
      makeCmd(target.target_id, 'click', pointTarget(15, 25, digest), {}, digest),
      makeCtx(env.clock),
    );
    expect(ok).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    const body = env.appium.actions[0] as PointerActionBody;
    expect(body.actions[0]!.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      origin: 'viewport',
      x: 15,
      y: 25,
    });

    for (const [x, y] of [
      [60, 10],
      [10, 100],
      [-1, 0],
      [0, -1],
    ] as const) {
      env.http.requests = [];
      const outcome = await env.adapter.act(
        makeCmd(target.target_id, 'click', pointTarget(x, y, digest), {}, digest),
        makeCtx(env.clock),
      );
      expectNotApplied(outcome, 'COORDINATE_UNAVAILABLE', 'point_out_of_bounds');
      expect(env.appium.actions).toHaveLength(1);
      expect(env.http.requests.some((r) => r.method === 'POST')).toBe(false);
    }
    const missing = await env.adapter.act(
      makeCmd(target.target_id, 'click', { kind: 'point', geometry_digest: digest }, {}, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(missing, 'COORDINATE_UNAVAILABLE', 'point_missing');
    expect(env.appium.actions).toHaveLength(1);
  });

  it('rejects non-left buttons, invalid counts and unsupported actions before any network call', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    const cases: Array<{ mk: () => ActionCommandDispatch; code: string; reason: string }> = [
      {
        mk: () =>
          makeCmd(target.target_id, 'click', elementTarget(login, digest), { button: 'right' }, digest),
        code: 'CAPABILITY_UNSUPPORTED',
        reason: 'button_not_supported',
      },
      {
        mk: () =>
          makeCmd(target.target_id, 'click', elementTarget(login, digest), { button: 'middle' }, digest),
        code: 'CAPABILITY_UNSUPPORTED',
        reason: 'button_not_supported',
      },
      {
        mk: () => makeCmd(target.target_id, 'click', elementTarget(login, digest), { count: 3 }, digest),
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_count',
      },
      ...(['install', 'uninstall', 'navigate', 'switch_context', 'home', 'back'] as ActionName[]).map(
        (action) => ({
          mk: () => makeCmd(target.target_id, action, { kind: 'none', geometry_digest: digest }, {}, digest),
          code: 'CAPABILITY_UNSUPPORTED',
          reason: 'action_not_supported',
        }),
      ),
    ];
    for (const item of cases) {
      const before = env.http.requests.length;
      const outcome = await env.adapter.act(item.mk(), makeCtx(env.clock));
      expectNotApplied(outcome, item.code, item.reason);
      expect(env.http.requests.length, item.reason).toBe(before);
    }
    expect(env.appium.actions).toHaveLength(0);
    expect(env.appium.cleared).toHaveLength(0);
    expect(env.appium.values).toHaveLength(0);
  });

  it('sends a swipe as W3C pointer move/down/move/up with the requested duration', async () => {
    const env = setup();
    const { target, digest } = await openCaptured(env);
    env.appium.actions = [];
    const outcome = await env.adapter.act(
      makeCmd(
        target.target_id,
        'swipe',
        { kind: 'none', geometry_digest: digest },
        { from: { x: 10, y: 20 }, to: { x: 50, y: 80 }, duration_ms: 250 },
        digest,
      ),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { duration_ms: 250, pointer: 'touch' } });
    const body = env.appium.actions[0] as PointerActionBody;
    expect(body.actions[0]!.parameters).toEqual({ pointerType: 'touch' });
    expect(body.actions[0]!.actions).toEqual([
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: 10, y: 20 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: 250, origin: 'viewport', x: 50, y: 80 },
      { type: 'pointerUp', button: 0 },
    ]);
  });

  it('rejects out-of-bounds and invalid swipe parameters without dispatching', async () => {
    const env = setup();
    const { target, digest } = await openCaptured(env);
    env.appium.actions = [];
    for (const params of [
      { from: { x: 10, y: 20 }, to: { x: 60, y: 80 } },
      { from: { x: -1, y: 20 }, to: { x: 50, y: 80 } },
      { from: { x: 10, y: 20 }, to: { x: 50, y: 100 } },
    ]) {
      const outcome = await env.adapter.act(
        makeCmd(target.target_id, 'swipe', { kind: 'none', geometry_digest: digest }, params, digest),
        makeCtx(env.clock),
      );
      expectNotApplied(outcome, 'COORDINATE_UNAVAILABLE', 'coordinate_out_of_bounds');
    }
    for (const params of [
      { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 20 },
      { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 6000 },
      { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 100.5 },
      { to: { x: 3, y: 4 } },
      { from: { x: 'a', y: 2 }, to: { x: 3, y: 4 } },
    ]) {
      const outcome = await env.adapter.act(
        makeCmd(target.target_id, 'swipe', { kind: 'none', geometry_digest: digest }, params, digest),
        makeCtx(env.clock),
      );
      expectNotApplied(outcome, 'INVALID_ARGUMENT');
    }
    expect(env.appium.actions).toHaveLength(0);
  });

  it('scales capture-space click/swipe coordinates into screen points for Retina screenshots', async () => {
    const env = setup({
      appium: (device) => {
        device.pngBytes = encodePng(solidRgba(120, 200, [5, 6, 7]), 120, 200);
      },
    });
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    expect(login.bounds).toEqual({ x: 20, y: 40, w: 80, h: 24 });
    env.appium.actions = [];

    const click = await env.adapter.act(
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest),
      makeCtx(env.clock),
    );
    expect(click).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
    const clickBody = env.appium.actions[0] as PointerActionBody;
    expect(clickBody.actions[0]!.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      origin: 'viewport',
      x: 30,
      y: 26,
    });

    const swipe = await env.adapter.act(
      makeCmd(
        target.target_id,
        'swipe',
        { kind: 'none', geometry_digest: digest },
        { from: { x: 20, y: 40 }, to: { x: 100, y: 160 }, duration_ms: 120 },
        digest,
      ),
      makeCtx(env.clock),
    );
    expect(swipe).toEqual({ outcome: 'applied', detail: { duration_ms: 120, pointer: 'touch' } });
    const swipeBody = env.appium.actions[1] as PointerActionBody;
    expect(swipeBody.actions[0]!.actions).toEqual([
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: 10, y: 20 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: 120, origin: 'viewport', x: 50, y: 80 },
      { type: 'pointerUp', button: 0 },
    ]);
  });

  it('maps dispatch failures to unknown and definite rejections to not_applied', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    const cmd = (): ActionCommandDispatch =>
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest);

    env.appium.onActions = () => ({
      status: 400,
      json: { value: { error: 'invalid argument', message: 'SECRET-ARG' } },
    });
    let outcome = await env.adapter.act(cmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ADAPTER_UNAVAILABLE', 'action_rejected');
    if (outcome.outcome === 'not_applied') {
      expect(outcome.error.details?.http_status).toBe(400);
      expect(JSON.stringify(outcome)).not.toContain('SECRET-ARG');
    }

    env.appium.onActions = () => ({ throw: new TypeError('socket hang up') });
    outcome = await env.adapter.act(cmd(), makeCtx(env.clock));
    expect(outcome.outcome).toBe('unknown');
    if (outcome.outcome === 'unknown') {
      expect(outcome.error.code).toBe('ADAPTER_UNAVAILABLE');
      expect(outcome.error.details?.reason).toBe('dispatch_uncertain');
    }

    env.appium.onActions = () => ({ throw: new DOMException('http timeout', 'TimeoutError') });
    outcome = await env.adapter.act(cmd(), makeCtx(env.clock));
    expect(outcome.outcome).toBe('unknown');
  });
});

// ===========================================================================
// Actions: input / set_text / key / launch
// ===========================================================================

describe('appium adapter text input', () => {
  it('sends Unicode input to a live-verified element via find-element + W3C element value without echoing it', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    env.http.requests = [];
    env.appium.values = [];
    env.appium.cleared = [];
    const text = '密码 á😀';
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'input', elementTarget(user, digest), { text }, digest),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { text_length: Array.from(text).length } });
    expect(env.http.requests.map((r) => `${r.method} ${r.path.replace(/^\/session\/[^/]+/, '')}`)).toEqual([
      'GET /window/rect',
      'GET /orientation',
      'GET /source',
      'POST /element',
      'POST /element/elem-1/value',
    ]);
    const find = env.http.requests.find((r) => r.path.endsWith('/element'));
    expect(find?.body).toEqual({ using: 'xpath', value: user.xpath });
    expect(env.appium.values).toHaveLength(1);
    expect(env.appium.values[0]).toEqual({
      elementId: 'elem-1',
      body: { text, value: Array.from(text) },
    });
    expect(env.appium.values[0]?.body).toMatchObject({ value: ['密', '码', ' ', 'á', '😀'] });
    // Append semantics: input never clears first.
    expect(env.appium.cleared).toEqual([]);
    // The plaintext must not appear in outcomes or adapter logs.
    expect(JSON.stringify(outcome)).not.toContain(text);
    expect(JSON.stringify(outcome)).not.toContain('密码');
    expect(JSON.stringify(env.logs)).not.toContain(text);
    expect(JSON.stringify(env.logs)).not.toContain('密码');
  });

  it('set_text clears first and then sends the replacement text; empty text only clears', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    env.http.requests = [];
    const text = 'new 值 🚀';
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'set_text', elementTarget(user, digest), { text }, digest),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { text_length: Array.from(text).length } });
    expect(env.appium.cleared).toEqual(['elem-1']);
    expect(env.appium.values[0]).toEqual({ elementId: 'elem-1', body: { text, value: Array.from(text) } });
    const postPaths = env.http.requests
      .filter((r) => r.method === 'POST' && /\/(clear|value)$/.test(r.path))
      .map((r) => r.path.split('/').at(-1));
    expect(postPaths).toEqual(['clear', 'value']);
    expect(JSON.stringify(env.logs)).not.toContain(text);

    env.appium.cleared = [];
    env.appium.values = [];
    env.http.requests = [];
    const cleared = await env.adapter.act(
      makeCmd(target.target_id, 'set_text', elementTarget(user, digest), { text: '' }, digest),
      makeCtx(env.clock),
    );
    expect(cleared).toEqual({ outcome: 'applied', detail: { text_length: 0 } });
    expect(env.appium.cleared).toEqual(['elem-1']);
    expect(env.appium.values).toHaveLength(0);
    expect(env.http.requests.some((r) => r.path.endsWith('/value'))).toBe(false);
  });

  it('input with focus target types into the active element without reading the source', async () => {
    const env = setup();
    const { target, digest } = await openCaptured(env);
    env.http.requests = [];
    env.appium.values = [];
    const outcome = await env.adapter.act(
      makeCmd(
        target.target_id,
        'input',
        { kind: 'focus', frame_path: ['main'], geometry_digest: digest },
        { text: 'abc' },
        digest,
      ),
      makeCtx(env.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { text_length: 3 } });
    expect(env.appium.activeElementRequests).toBe(1);
    expect(env.appium.values[0]).toEqual({
      elementId: 'active-1',
      body: { text: 'abc', value: ['a', 'b', 'c'] },
    });
    expect(env.http.requests.map((r) => `${r.method} ${r.path.replace(/^\/session\/[^/]+/, '')}`)).toEqual([
      'GET /window/rect',
      'GET /orientation',
      'GET /element/active',
      'POST /element/active-1/value',
    ]);
  });

  it('reports INPUT_UNSUPPORTED when the element cannot be located by WebDriver, without sending text', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    env.appium.onElement = () => ({
      status: 404,
      json: { value: { error: 'no such element', message: 'SECRET-XPATH' } },
    });
    env.appium.values = [];
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'input', elementTarget(user, digest), { text: 'abc' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'INPUT_UNSUPPORTED', 'wda_input_unavailable');
    if (outcome.outcome === 'not_applied') {
      expect(outcome.error.details?.text_length).toBe(3);
      expect(JSON.stringify(outcome)).not.toContain('SECRET-XPATH');
    }
    expect(env.appium.values).toHaveLength(0);
    expect(env.http.requests.some((r) => r.path.endsWith('/value'))).toBe(false);
  });

  it('does not send text when the live element is hidden or not inputable', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    env.appium.source = DEFAULT_SOURCE.replace(
      'name="userField" label="Username" value="alice" enabled="true" visible="true"',
      'name="userField" label="Username" value="alice" enabled="true" visible="false"',
    );
    env.appium.values = [];
    let outcome = await env.adapter.act(
      makeCmd(target.target_id, 'input', elementTarget(user, digest), { text: 'abc' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'ELEMENT_NOT_FOUND', 'not_visible');
    expect(env.appium.values).toHaveLength(0);

    // A button is clickable but not inputable.
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    env.appium.source = DEFAULT_SOURCE;
    outcome = await env.adapter.act(
      makeCmd(target.target_id, 'input', elementTarget(login, digest), { text: 'abc' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'ELEMENT_NOT_FOUND', 'not_interactive');
    expect(env.appium.values).toHaveLength(0);
    expect(env.http.requests.some((r) => r.path.endsWith('/element'))).toBe(false);
  });

  it('classifies sendKeys/clear failures as unknown when text may already have been applied, and clear rejection as not_applied', async () => {
    const env = setup();
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    const cmd = (action: 'input' | 'set_text', text: string): ActionCommandDispatch =>
      makeCmd(target.target_id, action, elementTarget(user, digest), { text }, digest);

    // sendKeys rejected with 500 for plain input: no partial-input claim can be proven -> unknown.
    env.appium.onValue = () => ({
      status: 500,
      json: { value: { error: 'unknown error', message: 'SECRET-VALUE-500' } },
    });
    let outcome = await env.adapter.act(cmd('input', 'abc'), makeCtx(env.clock));
    expect(outcome.outcome).toBe('unknown');
    if (outcome.outcome === 'unknown') {
      expect(outcome.error.code).toBe('ADAPTER_UNAVAILABLE');
      expect(JSON.stringify(outcome)).not.toContain('SECRET-VALUE-500');
    }

    // Clear rejected: field untouched -> not_applied INPUT_UNSUPPORTED, no value call.
    env.appium.cleared = [];
    env.appium.values = [];
    env.appium.onValue = null;
    env.appium.onClear = () => ({ status: 400, json: { value: { error: 'invalid element state' } } });
    outcome = await env.adapter.act(cmd('set_text', 'xyz'), makeCtx(env.clock));
    expectNotApplied(outcome, 'INPUT_UNSUPPORTED', 'wda_input_unavailable');
    expect(env.appium.values).toHaveLength(0);

    // Transport error during sendKeys after a successful clear -> unknown.
    env.appium.onClear = null;
    env.appium.cleared = [];
    env.appium.values = [];
    env.appium.onValue = () => ({ throw: new Error('socket hang up') });
    outcome = await env.adapter.act(cmd('set_text', 'xyz'), makeCtx(env.clock));
    expect(outcome.outcome).toBe('unknown');
    expect(env.appium.cleared).toEqual(['elem-1']);
    expect(env.appium.values).toHaveLength(1);

    // Transport error during clear itself -> unknown as well (the field may have been emptied).
    env.appium.onClear = () => ({ throw: new DOMException('http timeout', 'TimeoutError') });
    outcome = await env.adapter.act(cmd('set_text', 'xyz'), makeCtx(env.clock));
    expect(outcome.outcome).toBe('unknown');
  });

  it('rejects input/set_text before dispatch when the probed capabilities omit text support or arguments are invalid', async () => {
    const env = setup({
      appium: (device) => {
        device.status = { value: { ready: true, capabilities: ['!text_input', '!set_text'] } };
      },
    });
    const { target, nodes, digest } = await openCaptured(env);
    const user = nodeByAccessibilityId(nodes, 'userField');
    env.http.requests = [];
    let outcome = await env.adapter.act(
      makeCmd(target.target_id, 'input', elementTarget(user, digest), { text: 'abc' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'INPUT_UNSUPPORTED', 'capability_not_supported');
    if (outcome.outcome === 'not_applied') expect(outcome.error.details?.capability).toBe('text_input');
    outcome = await env.adapter.act(
      makeCmd(target.target_id, 'set_text', elementTarget(user, digest), { text: 'abc' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'INPUT_UNSUPPORTED', 'capability_not_supported');
    if (outcome.outcome === 'not_applied') expect(outcome.error.details?.capability).toBe('set_text');
    expect(env.http.requests).toHaveLength(0);

    const normal = setup();
    const normalOpen = await openCaptured(normal);
    const normalUser = nodeByAccessibilityId(normalOpen.nodes, 'userField');
    const before = normal.http.requests.length;
    outcome = await normal.adapter.act(
      makeCmd(
        normalOpen.target.target_id,
        'input',
        elementTarget(normalUser, normalOpen.digest),
        { text: '' },
        normalOpen.digest,
      ),
      makeCtx(normal.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'empty_text');
    outcome = await normal.adapter.act(
      makeCmd(
        normalOpen.target.target_id,
        'set_text',
        { kind: 'focus', geometry_digest: normalOpen.digest },
        { text: 'x' },
        normalOpen.digest,
      ),
      makeCtx(normal.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'set_text_requires_element');
    outcome = await normal.adapter.act(
      makeCmd(
        normalOpen.target.target_id,
        'input',
        pointTarget(10, 10, normalOpen.digest),
        { text: 'x' },
        normalOpen.digest,
      ),
      makeCtx(normal.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'input_target_invalid');
    outcome = await normal.adapter.act(
      makeCmd(
        normalOpen.target.target_id,
        'input',
        elementTarget(normalUser, normalOpen.digest),
        { text: 123 },
        normalOpen.digest,
      ),
      makeCtx(normal.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'invalid_text');
    outcome = await normal.adapter.act(
      makeCmd(
        normalOpen.target.target_id,
        'input',
        elementTarget(normalUser, normalOpen.digest),
        { text: 'x'.repeat(4097) },
        normalOpen.digest,
      ),
      makeCtx(normal.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'text_too_long');
    expect(normal.http.requests.length).toBe(before);
    expect(normal.appium.values).toHaveLength(0);
  });
});

describe('appium adapter key events and launch', () => {
  it('never sends key events unless the probe explicitly declared key_events', async () => {
    const env = setup();
    const { target, digest } = await openCaptured(env);
    env.http.requests = [];
    const outcome = await env.adapter.act(
      makeCmd(target.target_id, 'key', { kind: 'none', geometry_digest: digest }, { key: 'enter' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(outcome, 'CAPABILITY_UNSUPPORTED', 'key_events_not_supported');
    expect(env.http.requests).toHaveLength(0);
    expect(env.appium.actions).toHaveLength(0);
  });

  it('sends enter/delete/tab/escape as W3C keyboard actions when key_events is declared', async () => {
    const env = setup({
      appium: (device) => {
        device.status = { value: { ready: true, capabilities: ['key_events', 'launch'] } };
      },
    });
    const { target, digest } = await openCaptured(env);
    const expected: Array<[string, string]> = [
      ['enter', '\uE007'],
      ['delete', '\uE003'],
      ['tab', '\uE004'],
      ['escape', '\uE00C'],
    ];
    for (const [key, code] of expected) {
      env.appium.actions = [];
      const outcome = await env.adapter.act(
        makeCmd(target.target_id, 'key', { kind: 'none', geometry_digest: digest }, { key }, digest),
        makeCtx(env.clock),
      );
      expect(outcome).toEqual({ outcome: 'applied', detail: { key } });
      const body = env.appium.actions[0] as {
        actions: Array<{ type: string; id: string; actions: Array<Record<string, unknown>> }>;
      };
      expect(body.actions[0]).toMatchObject({ type: 'key', id: 'keyboard' });
      expect(body.actions[0]?.actions).toEqual([
        { type: 'keyDown', value: code },
        { type: 'keyUp', value: code },
      ]);
    }
    env.appium.actions = [];
    for (const key of ['volume_up', 'volume_down']) {
      const outcome = await env.adapter.act(
        makeCmd(target.target_id, 'key', { kind: 'none', geometry_digest: digest }, { key }, digest),
        makeCtx(env.clock),
      );
      expectNotApplied(outcome, 'CAPABILITY_UNSUPPORTED', 'key_not_supported');
    }
    const bogus = await env.adapter.act(
      makeCmd(target.target_id, 'key', { kind: 'none', geometry_digest: digest }, { key: 'bogus' }, digest),
      makeCtx(env.clock),
    );
    expectNotApplied(bogus, 'INVALID_ARGUMENT', 'invalid_key');
    expect(env.appium.actions).toHaveLength(0);
  });

  it('launches only when the probe declared launch and never claims install/uninstall', async () => {
    const undeclared = setup();
    const first = await openCaptured(undeclared);
    undeclared.http.requests = [];
    let outcome = await undeclared.adapter.act(
      makeCmd(
        first.target.target_id,
        'launch',
        { kind: 'none', geometry_digest: first.digest },
        { package: 'com.example.app' },
        first.digest,
      ),
      makeCtx(undeclared.clock),
    );
    expectNotApplied(outcome, 'CAPABILITY_UNSUPPORTED', 'launch_not_supported');
    expect(undeclared.http.requests).toHaveLength(0);
    expect(undeclared.appium.executed).toHaveLength(0);

    const declared = setup({
      appium: (device) => {
        device.status = { value: { ready: true, capabilities: ['launch'] } };
      },
    });
    const second = await openCaptured(declared);
    const caps = await declared.adapter.getCapabilities(second.session, makeCtx(declared.clock));
    expect(caps).toContain('launch');
    expect(caps).not.toContain('install');
    expect(caps).not.toContain('uninstall');
    declared.appium.executed = [];
    outcome = await declared.adapter.act(
      makeCmd(
        second.target.target_id,
        'launch',
        { kind: 'none', geometry_digest: second.digest },
        { package: 'com.example.app' },
        second.digest,
      ),
      makeCtx(declared.clock),
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { package: 'com.example.app' } });
    expect(declared.appium.executed).toEqual([
      { script: 'mobile: activateApp', args: [{ bundleId: 'com.example.app' }] },
    ]);

    // Invalid bundle id is rejected before any network call.
    const before = declared.http.requests.length;
    outcome = await declared.adapter.act(
      makeCmd(
        second.target.target_id,
        'launch',
        { kind: 'none', geometry_digest: second.digest },
        { package: 'bad package!' },
        second.digest,
      ),
      makeCtx(declared.clock),
    );
    expectNotApplied(outcome, 'INVALID_ARGUMENT', 'invalid_package');
    expect(declared.http.requests.length).toBe(before);

    // Server rejection -> not_applied; transport uncertainty -> unknown.
    declared.appium.onExecute = () => ({
      status: 500,
      json: { value: { error: 'unknown error', message: 'SECRET-LAUNCH' } },
    });
    outcome = await declared.adapter.act(
      makeCmd(
        second.target.target_id,
        'launch',
        { kind: 'none', geometry_digest: second.digest },
        { package: 'com.example.app' },
        second.digest,
      ),
      makeCtx(declared.clock),
    );
    expectNotApplied(outcome, 'ADAPTER_UNAVAILABLE', 'launch_failed');
    declared.appium.onExecute = () => ({ throw: new Error('socket hang up') });
    outcome = await declared.adapter.act(
      makeCmd(
        second.target.target_id,
        'launch',
        { kind: 'none', geometry_digest: second.digest },
        { package: 'com.example.app' },
        second.digest,
      ),
      makeCtx(declared.clock),
    );
    expect(outcome.outcome).toBe('unknown');

    // install/uninstall stay unsupported even when the status tries to advertise them.
    for (const action of ['install', 'uninstall'] as ActionName[]) {
      outcome = await declared.adapter.act(
        makeCmd(
          second.target.target_id,
          action,
          { kind: 'none', geometry_digest: second.digest },
          { package: 'com.example.app' },
          second.digest,
        ),
        makeCtx(declared.clock),
      );
      expectNotApplied(outcome, 'CAPABILITY_UNSUPPORTED', 'action_not_supported');
    }
  });
});

// ===========================================================================
// Metrics, health and safety properties
// ===========================================================================

describe('appium adapter metrics and health', () => {
  it('returns battery_pct from mobile: batteryInfo and lists unavailable metrics', async () => {
    const env = setup({
      appium: (device) => {
        device.onExecute = (body) => {
          if ((body as { script?: string }).script === 'mobile: batteryInfo')
            return { json: { value: { level: 0.5, state: 2 } } };
          return { json: { value: null } };
        };
      },
    });
    await openIos(env);
    env.http.requests = [];
    env.appium.executed = [];
    const batch = await env.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'app', window_ms: 5000 },
      makeCtx(env.clock),
    );
    expect(batch.captured_at_ms).toBe(env.clock.wall_now_ms());
    expect(batch.items).toEqual([{ name: 'battery_pct', value: 50, unit: 'pct', source: 'adapter' }]);
    expect(batch.unavailable).toEqual(['app.mem_bytes', 'app.cpu_pct']);
    expect(env.appium.executed).toEqual([{ script: 'mobile: batteryInfo', args: [] }]);
    expect(env.http.requests).toHaveLength(1);
    expect(env.http.requests[0]?.method).toBe('POST');
    expect(env.http.requests[0]?.path).toMatch(/\/session\/wd-1\/execute\/sync$/);
    expect(env.http.requests[0]?.timeout_ms).toBeLessThanOrEqual(2000);
  });

  it('handles non-0..1 levels, missing levels and unsupported batteryInfo without throwing', async () => {
    const env = setup();
    await openIos(env);
    env.appium.onExecute = () => ({ json: { value: { level: 87.5 } } });
    let batch = await env.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
      makeCtx(env.clock),
    );
    expect(batch.items).toEqual([{ name: 'battery_pct', value: 87.5, unit: 'pct', source: 'adapter' }]);

    env.appium.onExecute = () => ({ json: { value: { foo: 1 } } });
    batch = await env.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
      makeCtx(env.clock),
    );
    expect(batch.items).toEqual([]);
    expect(batch.unavailable).toEqual(['battery_pct', 'app.mem_bytes', 'app.cpu_pct']);

    env.appium.onExecute = () => ({
      status: 404,
      json: { value: { error: 'unknown command', message: 'SECRET-CMD' } },
    });
    batch = await env.adapter.metrics(
      { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
      makeCtx(env.clock),
    );
    expect(batch.items).toEqual([]);
    expect(batch.unavailable).toEqual(['battery_pct', 'app.mem_bytes', 'app.cpu_pct']);
    expect(JSON.stringify(batch)).not.toContain('SECRET-CMD');
  });

  it('maps metrics transport failures to ADAPTER_UNAVAILABLE and disconnected sessions block actions until health recovers', async () => {
    const env = setup();
    const { target, nodes, digest, session } = await openCaptured(env);
    const login = nodeByAccessibilityId(nodes, 'loginBtn');
    const clickCmd = (): ActionCommandDispatch =>
      makeCmd(target.target_id, 'click', elementTarget(login, digest), {}, digest);

    env.appium.onExecute = () => ({ throw: new Error('ECONNRESET') });
    await expectAutomationError(
      env.adapter.metrics(
        { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
      'metrics_connection_failed',
    );
    env.http.requests = [];
    let outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ADAPTER_UNAVAILABLE', 'session_disconnected');
    expect(env.http.requests).toHaveLength(0);

    // A failed health check keeps the session disconnected...
    env.appium.onStatus = () => ({ status: 503, json: { value: { error: 'unknown error' } } });
    let health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health.connected).toBe(false);
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expectNotApplied(outcome, 'ADAPTER_UNAVAILABLE', 'session_disconnected');
    expect(env.http.requests.some((r) => r.method === 'POST')).toBe(false);

    // ...and a successful health check restores dispatch.
    env.appium.onStatus = null;
    health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health).toMatchObject({ available: true, connected: true, detail: 'ready', owned_processes: [] });
    outcome = await env.adapter.act(clickCmd(), makeCtx(env.clock));
    expect(outcome).toEqual({ outcome: 'applied', detail: { count: 1, pointer: 'touch' } });
  });

  it('metrics respects cancellation and closed/missing sessions', async () => {
    const env = setup();
    const { session } = await openIos(env);
    env.http.requests = [];
    await expectAutomationError(
      env.adapter.metrics(
        { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        makeCtx(env.clock, { aborted: true }),
      ),
      'CANCELLED',
    );
    expect(env.http.requests).toHaveLength(0);

    await env.adapter.closeSession(session, 'idle_timeout', makeCtx(env.clock));
    await expectAutomationError(
      env.adapter.metrics(
        { session_id: 's-1', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
    );
    await expectAutomationError(
      env.adapter.metrics(
        { session_id: 's-missing', epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        makeCtx(env.clock),
      ),
      'ADAPTER_UNAVAILABLE',
    );
  });

  it('health reports connected/ready, degrades without throwing and reflects closed/disabled/disposed sessions', async () => {
    const env = setup();
    const { session } = await openIos(env);
    env.http.requests = [];
    env.appium.counters.status = 0;
    let health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health).toEqual({
      available: true,
      connected: true,
      owned_processes: [],
      detail: 'ready',
      sampled_at_ms: env.clock.wall_now_ms(),
    });
    expect(env.http.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /status']);
    expect(env.http.requests[0]?.timeout_ms).toBeLessThanOrEqual(2000);

    env.appium.onStatus = () => ({
      status: 503,
      json: { value: { error: 'unknown error', message: 'SECRET-H' } },
    });
    health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health.available).toBe(true);
    expect(health.connected).toBe(false);
    expect(health.detail).toBe('status_failed:http_status');
    expect(health.owned_processes).toEqual([]);
    expect(JSON.stringify(health)).not.toContain('SECRET-H');

    env.appium.onStatus = () => ({ throw: new DOMException('http timeout', 'TimeoutError') });
    health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health.connected).toBe(false);
    expect(health.detail).toBe('status_failed:timeout');

    env.appium.onStatus = () => ({ json: { value: { ready: false } } });
    health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health).toMatchObject({
      available: true,
      connected: false,
      detail: 'not_ready',
      owned_processes: [],
    });

    env.appium.onStatus = null;
    expect((await env.adapter.health(session, makeCtx(env.clock))).connected).toBe(true);
    const before = env.http.requests.length;
    expect((await env.adapter.health(session, makeCtx(env.clock, { aborted: true }))).detail).toBe(
      'cancelled',
    );
    expect(env.http.requests.length).toBe(before);

    // Closed session: connected=false, no further network.
    await env.adapter.closeSession(session, 'gone', makeCtx(env.clock));
    const mark = env.http.requests.length;
    health = await env.adapter.health(session, makeCtx(env.clock));
    expect(health).toMatchObject({
      available: true,
      connected: false,
      detail: 'session_closed',
      owned_processes: [],
    });
    expect(env.http.requests.length).toBe(mark);

    // Unknown session on an enabled adapter.
    const unknown = await env.adapter.health(
      { ...session, session_id: 's-unknown', opaque: { token: 'x' } },
      makeCtx(env.clock),
    );
    expect(unknown).toMatchObject({ available: true, connected: false, detail: 'session_not_found' });

    // Disabled adapter never touches the network.
    const disabled = setup({ enabled: false });
    const disabledHealth = await disabled.adapter.health(session, makeCtx(disabled.clock));
    expect(disabledHealth).toMatchObject({
      available: false,
      connected: false,
      detail: 'ios_disabled',
      owned_processes: [],
    });
    expect(disabled.http.requests).toHaveLength(0);

    // Disposed adapter reports unavailable, connected=false.
    const disposedEnv = setup();
    const disposed = await openIos(disposedEnv);
    await disposedEnv.adapter.dispose();
    const disposedHealth = await disposedEnv.adapter.health(disposed.session, makeCtx(disposedEnv.clock));
    expect(disposedHealth).toMatchObject({
      available: false,
      connected: false,
      detail: 'disposed',
      owned_processes: [],
    });
  });

  it('bounds every capture HTTP timeout by config and ctx.deadline and leaves no timers behind', async () => {
    const env = setup();
    await openIos(env);
    const mark = env.http.requests.length;
    await env.adapter.capture(
      captureReq({ need: { image: true, structure: true, pair: true } }),
      makeCtx(env.clock, { timeoutMs: 500 }),
    );
    const requests = env.http.requests.slice(mark);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.timeout_ms).toBeGreaterThan(0);
      expect(request.timeout_ms).toBeLessThanOrEqual(500);
    }
    expect(env.clock.pendingTimers()).toBe(0);
    expect(env.http.requests.every((r) => r.timeout_ms <= env.config.targets.ios.default_timeout_ms)).toBe(
      true,
    );
  });
});

describe('appium non-paired capture concurrency', () => {
  it('issues window, orientation, screenshot and source requests in parallel', async () => {
    // 屏障：四个请求全部到达后才放行；若适配器仍串行请求，第一个请求会
    // 一直等到超时，arrived 永远不会齐全，测试会明确失败。
    const gate = { arrived: new Set<string>(), release: () => {} };
    const barrier = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const mark = (key: string): void => {
      gate.arrived.add(key);
      if (gate.arrived.size >= 4) gate.release();
    };
    const env = setup({
      appium: (device) => {
        device.http.route('GET', /\/session\/[^/]+\/window\/rect$/, async () => {
          mark('window');
          await barrier;
          return { json: { value: device.windowRect } };
        });
        device.http.route('GET', /\/session\/[^/]+\/orientation$/, async () => {
          mark('orientation');
          await barrier;
          return { json: { value: device.orientation } };
        });
        device.http.route('GET', /\/session\/[^/]+\/screenshot$/, async () => {
          mark('screenshot');
          await barrier;
          return { json: { value: Buffer.from(device.pngBytes).toString('base64') } };
        });
        device.http.route('GET', /\/session\/[^/]+\/source$/, async () => {
          mark('source');
          await barrier;
          return { json: { value: device.source } };
        });
      },
    });
    await openIos(env);
    const pending = env.adapter.capture(captureReq(), makeCtx(env.clock));
    try {
      for (let i = 0; i < 100 && gate.arrived.size < 4; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect([...gate.arrived].sort()).toEqual(['orientation', 'screenshot', 'source', 'window']);
    } finally {
      gate.release();
    }
    const capture = await pending;
    expect(capture.image).not.toBeNull();
    expect(capture.structure).not.toBeNull();
    expect(capture.pair.kind).toBe('unverified');
  });
});
