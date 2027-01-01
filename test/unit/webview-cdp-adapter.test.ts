import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';
import { AutomationError, isAutomationError } from '../../src/contracts/errors.js';
import type {
  ActionCommandDispatch,
  AdapterActOutcome,
  AdapterSession,
  CaptureRequest,
  OpenSessionRequest,
  OperationContext,
  RawCapture,
  RawNode,
  RawStructure,
} from '../../src/contracts/raw.js';
import type { ElementLocator, TargetDescriptor } from '../../src/contracts/types.js';
import { sha256Hex, sha256Jcs } from '../../src/core/canonical.js';
import { encodePng } from '../../src/core/image-codec.js';
import { Redactor } from '../../src/core/redactor.js';
import { runtimeSafetyFor } from '../../src/core/runtime-safety.js';
import type {
  CdpTransport,
  CdpTransportFactory,
  CdpTransportOptions,
} from '../../src/adapters/webview-cdp/cdp-client.js';
import {
  CdpClient,
  createWebSocketTransport,
  buildCdpPageUrl,
  buildWebViewTargetId,
  buildWebViewUnavailableTargetId,
  createWebViewCdpAdapter,
  isLoopbackCdpUrl,
  parseDevToolsEntries,
  classifyDocumentRequest,
  classifyNavigationUrl,
  classifyWebViewUrl,
  WEBVIEW_CDP_ADAPTER_ID,
  WEBVIEW_CDP_CAPABILITIES,
  WebViewCdpAdapter,
  parseAdbDevices,
  parseForwardPort,
  parseForwardListForSocket,
  parsePidOf,
  parsePsProcesses,
  parsePsForPackage,
  parseUnixSockets,
  webviewSocketCandidates,
  webviewSocketPids,
  mapCapturePointToScreen,
  parseWebViewWindows,
  runAdb,
  runAdbCleanup,
  STATIC_SERIALIZER_SOURCE,
  LIGHTWEIGHT_PROBE_SOURCE,
  CARET_TO_END_SOURCE,
  computeGeometryDigest,
  computeSnapshotToken,
  computeFrameOffsets,
  flattenFrameTree,
  buildRawStructure,
  assignFrameLocators,
  buildCoordinateModel,
  applyAffine,
  framePathKey,
  matchLocatorInFrame,
  type SerializedIframe,
  type SerializedNode,
  type FrameTreeInfo,
  type ProbeSample,
} from '../../src/adapters/webview-cdp/index.js';
import type { HttpResponse, HostPorts, ProcessHandle, ProcessPort } from '../../src/ports/core.js';
import { FakeClock, FakeIds, FakeLogger, FakeSecrets, FakeWorkspace, rgbaSolid } from '../support/fakes.js';

// ---------------------------------------------------------------------------
// Fixtures and fakes (no real ADB, HTTP, DOM or WebSocket is touched)
// ---------------------------------------------------------------------------

const SERIAL = 'emulator-5554';
const PKG = 'com.example.app';
const ORIGIN = 'https://app.example.com';
const EPOCH = 'ep-webview-1';

const MAIN_W = 100;
const MAIN_H = 200;
const DPR = 2;
const SHOT_W = MAIN_W * DPR;
const SHOT_H = MAIN_H * DPR;

function makeConfig(
  overrides: {
    webview?: boolean;
    packages?: string[];
    origins?: string[];
    allowFallback?: boolean;
    allowSystemKeys?: boolean;
    pairMaxSpanMs?: number;
  } = {},
): ResolvedConfig {
  return validateConfig({
    humanize: false,
    targets: {
      android: {
        adb_path: 'adb',
        default_timeout_ms: 5_000,
        webview_cdp: overrides.webview ?? true,
      },
    },
    safety: {
      allowed_packages: overrides.packages ?? [PKG],
      allowed_origins: overrides.origins ?? [ORIGIN],
      allow_adb_webview_fallback: overrides.allowFallback ?? false,
      allow_system_keys: overrides.allowSystemKeys ?? false,
    },
    frame: { pair_max_span_ms: overrides.pairMaxSpanMs ?? 1_500 },
  });
}

interface FakeFrameSpec {
  frameId: string;
  parentId?: string;
  url: string;
  title?: string;
  name?: string;
  viewport: { innerWidth: number; innerHeight: number; dpr: number; scrollX?: number; scrollY?: number };
  nodes?: SerializedNode[];
  iframes?: SerializedIframe[];
  truncated?: boolean;
}

function mkNode(partial: Partial<SerializedNode> & { tag: string; role: string }, index = 0): SerializedNode {
  const base: SerializedNode = {
    tag: partial.tag,
    role: partial.role,
    rect: partial.rect ?? { x: 0, y: 0, w: 20, h: 20 },
    styleVisible: partial.styleVisible ?? true,
    enabled: partial.enabled ?? true,
    clickable: partial.clickable ?? false,
    inputable: partial.inputable ?? false,
    sensitive: partial.sensitive ?? false,
    cssPath: partial.cssPath ?? `body:nth-of-type(1) > div:nth-of-type(${index + 1})`,
    xpath: partial.xpath ?? `/html[1]/body[1]/div[${index + 1}]`,
  };
  if (partial.name !== undefined) base.name = partial.name;
  if (partial.text !== undefined) base.text = partial.text;
  if (partial.id !== undefined) base.id = partial.id;
  if (partial.testId !== undefined) base.testId = partial.testId;
  if (partial.ariaLabel !== undefined) base.ariaLabel = partial.ariaLabel;
  if (partial.parentIndex !== undefined) base.parentIndex = partial.parentIndex;
  if (partial.iframeOrdinal !== undefined) base.iframeOrdinal = partial.iframeOrdinal;
  if (partial.checked !== undefined) base.checked = partial.checked;
  if (partial.selected !== undefined) base.selected = partial.selected;
  if (partial.focused !== undefined) base.focused = partial.focused;
  if (partial.attributes !== undefined) base.attributes = { ...partial.attributes };
  return base;
}

function mainFrame(overrides: Partial<FakeFrameSpec> = {}): FakeFrameSpec {
  const nodes: SerializedNode[] = overrides.nodes ?? [
    mkNode({ tag: 'div', role: 'generic', rect: { x: 0, y: 0, w: 100, h: 200 } }, 0),
    mkNode(
      {
        tag: 'button',
        role: 'button',
        name: '提交',
        text: '提交',
        testId: 'submit',
        parentIndex: 0,
        rect: { x: 10, y: 20, w: 40, h: 15 },
        clickable: true,
      },
      1,
    ),
    mkNode(
      {
        tag: 'input',
        role: 'textbox',
        name: '用户名',
        testId: 'username',
        parentIndex: 0,
        rect: { x: 10, y: 45, w: 60, h: 12 },
        clickable: true,
        inputable: true,
        attributes: { type: 'text' },
      },
      2,
    ),
    mkNode(
      {
        tag: 'input',
        role: 'textbox',
        name: '密码',
        id: 'password',
        parentIndex: 0,
        rect: { x: 10, y: 65, w: 60, h: 12 },
        clickable: true,
        inputable: true,
        sensitive: true,
        attributes: { type: 'password' },
      },
      3,
    ),
    mkNode(
      {
        tag: 'iframe',
        role: 'iframe',
        parentIndex: 0,
        iframeOrdinal: 0,
        rect: { x: 5, y: 10, w: 40, h: 50 },
      },
      4,
    ),
  ];
  const frame: FakeFrameSpec = {
    frameId: 'main',
    url: `${ORIGIN}/home?token=secret-value`,
    title: 'Example App',
    viewport: { innerWidth: MAIN_W, innerHeight: MAIN_H, dpr: DPR, ...(overrides.viewport ?? {}) },
    nodes,
    iframes: overrides.iframes ?? [{ x: 5, y: 10, w: 40, h: 50, cx: 5, cy: 10 }],
  };
  if (overrides.frameId !== undefined) frame.frameId = overrides.frameId;
  if (overrides.parentId !== undefined) frame.parentId = overrides.parentId;
  if (overrides.url !== undefined) frame.url = overrides.url;
  if (overrides.title !== undefined) frame.title = overrides.title;
  if (overrides.name !== undefined) frame.name = overrides.name;
  if (overrides.truncated !== undefined) frame.truncated = overrides.truncated;
  return frame;
}

function childFrame(overrides: Partial<FakeFrameSpec> = {}): FakeFrameSpec {
  const frame: FakeFrameSpec = {
    frameId: 'child-1',
    parentId: 'main',
    url: 'https://app.example.com/frame?token=child-secret',
    title: 'Child Frame',
    viewport: { innerWidth: 40, innerHeight: 50, dpr: DPR, ...(overrides.viewport ?? {}) },
    nodes: overrides.nodes ?? [
      mkNode(
        {
          tag: 'button',
          role: 'button',
          name: '子按钮',
          text: '子按钮',
          testId: 'child-btn',
          rect: { x: 3, y: 4, w: 20, h: 8 },
          clickable: true,
        },
        0,
      ),
    ],
    iframes: overrides.iframes ?? [],
  };
  if (overrides.frameId !== undefined) frame.frameId = overrides.frameId;
  if (overrides.parentId !== undefined) frame.parentId = overrides.parentId;
  if (overrides.url !== undefined) frame.url = overrides.url;
  if (overrides.title !== undefined) frame.title = overrides.title;
  if (overrides.iframes !== undefined) frame.iframes = overrides.iframes;
  return frame;
}

interface AdbCommand {
  args: string[];
}

/** In-memory ADB device: scripted command outputs, forwards, /json/list bodies and input logs. */
class FakeAdb implements ProcessPort {
  commands: AdbCommand[] = [];
  spawnFails = false;
  versionOk = true;
  devicesOutput = `List of devices attached\n${SERIAL}\tdevice\n`;
  devicesFail = false;
  pidsByPackage: Record<string, number[]> = { [PKG]: [4242] };
  pidofUnsupported = false;
  psOutput = '';
  unixOutput = '';
  forwardFail = false;
  removeForwardFails = false;
  nextPort = 41_000;
  activeForwards = new Map<number, { socket: string }>();
  socketByPort = new Map<number, string>();
  forwardAdds: number[] = [];
  forwardRemoves: number[] = [];
  httpCalls: Array<{ url: string; timeout_ms: number; signalAborted: boolean }> = [];
  jsonBySocket = new Map<string, unknown>();
  httpFailsForSockets = new Set<string>();
  deviceFiles = new Map<string, string>();
  dumpXml = '';
  inputCommands: string[][] = [];
  spawnCount = 0;
  killedProcesses = 0;

  resetCommandLog(): void {
    this.commands = [];
  }

  async spawnOwned(spec: { command: string; args: string[] }): Promise<ProcessHandle> {
    const args = [...spec.args];
    this.commands.push({ args });
    this.spawnCount += 1;
    if (this.spawnFails) throw new Error('spawn adb ENOENT');
    const result = this.resolve(args);
    const pid = 20_000 + this.spawnCount;
    return {
      pid,
      owned: true,
      killTree: async () => {
        this.killedProcesses += 1;
      },
      waitExit: async () => ({ exited: true, code: result.code, signal: null }),
      collect: async () => ({
        stdout: result.stdout,
        stderr: result.stderr,
        stdout_bytes: result.stdout.length,
        stderr_bytes: result.stderr.length,
        truncated: false,
      }),
    };
  }

  private resolve(args: string[]): { stdout: string; stderr: string; code: number } {
    if (args[0] === 'version') {
      return this.versionOk
        ? { stdout: 'Android Debug Bridge version 1.0.41\n', stderr: '', code: 0 }
        : { stdout: '', stderr: 'adb: not found', code: 1 };
    }
    if (args[0] === 'devices') {
      return this.devicesFail
        ? { stdout: '', stderr: 'adb: failed', code: 1 }
        : { stdout: this.devicesOutput, stderr: '', code: 0 };
    }
    // Everything below is `-s <serial> ...`.
    let i = 0;
    if (args[i] === '-s') i += 2;
    const rest = args.slice(i);
    if (rest[0] === 'forward' && rest[1] === 'tcp:0' && rest[2]?.startsWith('localabstract:')) {
      if (this.forwardFail) return { stdout: '', stderr: 'cannot bind listener', code: 1 };
      const socket = rest[2]!.slice('localabstract:'.length);
      const port = this.nextPort;
      this.nextPort += 1;
      this.activeForwards.set(port, { socket });
      this.socketByPort.set(port, socket);
      this.forwardAdds.push(port);
      return { stdout: `${port}\n`, stderr: '', code: 0 };
    }
    if (rest[0] === 'forward' && rest[1] === '--remove' && rest[2]?.startsWith('tcp:')) {
      const port = Number(rest[2]!.slice(4));
      this.forwardRemoves.push(port);
      this.activeForwards.delete(port);
      this.socketByPort.delete(port);
      if (this.removeForwardFails) return { stdout: '', stderr: 'cannot remove', code: 1 };
      return { stdout: '', stderr: '', code: 0 };
    }
    if (rest[0] === 'shell' && rest[1] === 'pidof') {
      if (this.pidofUnsupported) return { stdout: '', stderr: '', code: 1 };
      const pids = this.pidsByPackage[rest[2] ?? ''] ?? [];
      return pids.length > 0
        ? { stdout: `${pids.join(' ')}\n`, stderr: '', code: 0 }
        : { stdout: '', stderr: '', code: 1 };
    }
    if (rest[0] === 'shell' && rest[1] === 'ps' && rest[2] === '-A') {
      return { stdout: this.psOutput, stderr: '', code: 0 };
    }
    if (rest[0] === 'shell' && rest[1] === 'cat' && rest[2] === '/proc/net/unix') {
      return { stdout: this.unixOutput, stderr: '', code: 0 };
    }
    if (rest[0] === 'shell' && rest[1] === 'uiautomator' && rest[2] === 'dump') {
      const path = rest[3] ?? '';
      this.deviceFiles.set(path, this.dumpXml);
      return { stdout: `UI hierchary dumped to: ${path}\n`, stderr: '', code: 0 };
    }
    if (rest[0] === 'exec-out' && rest[1] === 'cat') {
      const text = this.deviceFiles.get(rest[2] ?? '') ?? '';
      return { stdout: text, stderr: '', code: text.length > 0 ? 0 : 1 };
    }
    if (rest[0] === 'shell' && rest[1] === 'rm') {
      this.deviceFiles.delete(rest[rest.length - 1] ?? '');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (rest[0] === 'shell' && rest[1] === 'input') {
      this.inputCommands.push(rest);
      return { stdout: '', stderr: '', code: 0 };
    }
    return { stdout: '', stderr: 'unhandled fake adb command', code: 1 };
  }

  async httpFetch(req: { url: string; timeout_ms: number; signal: AbortSignal }): Promise<HttpResponse> {
    this.httpCalls.push({ url: req.url, timeout_ms: req.timeout_ms, signalAborted: req.signal.aborted });
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/json\/list$/.exec(req.url);
    if (!match) throw new Error('unexpected http url');
    const port = Number(match[1]);
    const socket = this.socketByPort.get(port);
    if (!socket) throw new Error('no such forward');
    if (this.httpFailsForSockets.has(socket)) throw new Error('http fetch failed');
    const payload = this.jsonBySocket.get(socket);
    if (payload === undefined)
      return { status: 404, headers: {}, body: new TextEncoder().encode('not found') };
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(body),
    };
  }
}

type CdpMessage = { id: number; method: string; params?: Record<string, unknown> };

interface ServerFailure {
  method: string;
  code?: number;
  message?: string;
  when?: (params: Record<string, unknown>) => boolean;
}

/** Deterministic CDP server: scripted page frames, screenshots, metrics and failures. */
class FakeCdpServer {
  frames: FakeFrameSpec[];
  screenshotSize: { width: number; height: number };
  screenshotDimsOverride: { width: number; height: number } | null = null;
  metrics: Array<{ name: string; value: number }> | null = [
    { name: 'JSHeapUsedSize', value: 10_000 },
    { name: 'LayoutCount', value: 3 },
    { name: 'ScriptDuration', value: 0.25 },
    { name: 'TaskDuration', value: 0.5 },
    { name: 'Nodes', value: 42 },
  ];
  failureOnEnable = new Set<string>();
  failures: ServerFailure[] = [];
  hangMethods = new Set<string>();
  transports: FakeCdpTransport[] = [];
  contexts = new Map<number, string>();
  nextContext = 100;
  sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  serialCalls: Array<{ frameId: string; full: boolean }> = [];
  inputEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
  events: Array<{ method: string; params: Record<string, unknown> }> = [];
  onEvaluate: ((info: { frameId: string; full: boolean; count: number }) => void) | null = null;
  onScreenshot: (() => void) | null = null;
  onMethod: ((method: string, params: Record<string, unknown>) => void) | null = null;
  navigateMode: 'immediate' | 'fetch' | 'redirect' = 'immediate';
  navigateRedirectUrl: string | null = null;
  pendingNavigate: { transport: FakeCdpTransport; id: number } | null = null;
  redirectEmitted = false;
  caretOk = true;
  evaluateBehavior: 'ok' | 'exception' | 'invalid_json' = 'ok';
  frameTreeInvalid = false;
  healthValue: unknown = 1;
  private pngCache = new Map<string, string>();

  constructor(frames: FakeFrameSpec[]) {
    this.frames = frames;
    this.screenshotSize = { width: SHOT_W, height: SHOT_H };
  }

  lastTransport(): FakeCdpTransport {
    const transport = this.transports[this.transports.length - 1];
    if (!transport) throw new Error('no CDP transport');
    return transport;
  }

  emitEvent(method: string, params: Record<string, unknown>): void {
    this.events.push({ method, params });
    this.lastTransport().emit({ method, params });
  }

  respond(transport: FakeCdpTransport, id: number, result: unknown = {}): void {
    transport.emit({ id, result });
  }

  respondError(transport: FakeCdpTransport, id: number, code = -32_000, message = 'fake cdp error'): void {
    transport.emit({ id, error: { code, message } });
  }

  private frameById(frameId: string): FakeFrameSpec | undefined {
    return this.frames.find((frame) => frame.frameId === frameId);
  }

  private buildTree(): unknown {
    const byParent = new Map<string, FakeFrameSpec[]>();
    const roots: FakeFrameSpec[] = [];
    for (const frame of this.frames) {
      if (frame.parentId === undefined) {
        roots.push(frame);
        continue;
      }
      const list = byParent.get(frame.parentId) ?? [];
      list.push(frame);
      byParent.set(frame.parentId, list);
    }
    const build = (frame: FakeFrameSpec): unknown => {
      const frameInfo: Record<string, unknown> = { id: frame.frameId, url: frame.url };
      if (frame.parentId !== undefined) frameInfo.parentId = frame.parentId;
      if (frame.name !== undefined) frameInfo.name = frame.name;
      const children = byParent.get(frame.frameId) ?? [];
      const tree: Record<string, unknown> = { frame: frameInfo };
      if (children.length > 0) tree.childFrames = children.map(build);
      return tree;
    };
    const root = roots[0];
    if (!root) throw new Error('no root frame');
    return { frameTree: build(root) };
  }

  private payload(frame: FakeFrameSpec, full: boolean): unknown {
    const viewport = {
      innerWidth: frame.viewport.innerWidth,
      innerHeight: frame.viewport.innerHeight,
      clientWidth: frame.viewport.innerWidth,
      clientHeight: frame.viewport.innerHeight,
      scrollX: frame.viewport.scrollX ?? 0,
      scrollY: frame.viewport.scrollY ?? 0,
      dpr: frame.viewport.dpr,
    };
    const base: Record<string, unknown> = {
      href: frame.url,
      title: frame.title ?? '',
      viewport,
      iframes: frame.iframes ?? [],
    };
    if (full) {
      base.nodes = frame.nodes ?? [];
      base.truncated = frame.truncated === true;
    }
    return base;
  }

  private screenshotData(): string {
    const dims = this.screenshotDimsOverride ?? this.screenshotSize;
    const key = `${dims.width}x${dims.height}`;
    const cached = this.pngCache.get(key);
    if (cached !== undefined) return cached;
    const png = encodePng(rgbaSolid(dims.width, dims.height, [12, 34, 56]), dims.width, dims.height);
    const encoded = Buffer.from(png).toString('base64');
    this.pngCache.set(key, encoded);
    return encoded;
  }

  handle(transport: FakeCdpTransport, msg: CdpMessage): void {
    const method = msg.method;
    const params = msg.params ?? {};
    this.sent.push({ method, params });
    this.onMethod?.(method, params);
    if (this.hangMethods.has(method)) return; // never responds (timeout/cancel tests)
    const failureIndex = this.failures.findIndex(
      (failure) => failure.method === method && (!failure.when || failure.when(params)),
    );
    if (failureIndex >= 0) {
      const [failure] = this.failures.splice(failureIndex, 1);
      this.respondError(transport, msg.id, failure!.code ?? -32_000, failure!.message ?? 'fake failure');
      return;
    }
    switch (method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'DOM.enable':
      case 'Network.enable': {
        const short = method.split('.')[0]!;
        if (this.failureOnEnable.has(short)) {
          this.respondError(transport, msg.id);
          return;
        }
        this.respond(transport, msg.id);
        return;
      }
      case 'Performance.enable': {
        if (this.failureOnEnable.has('Performance')) {
          this.respondError(transport, msg.id);
          return;
        }
        this.respond(transport, msg.id);
        return;
      }
      case 'Fetch.enable': {
        if (this.failureOnEnable.has('Fetch')) {
          this.respondError(transport, msg.id);
          return;
        }
        this.respond(transport, msg.id);
        return;
      }
      case 'Page.getFrameTree': {
        this.respond(transport, msg.id, this.frameTreeInvalid ? { frameTree: null } : this.buildTree());
        return;
      }
      case 'Page.createIsolatedWorld': {
        const frameId = params.frameId;
        if (typeof frameId !== 'string' || !this.frameById(frameId)) {
          this.respondError(transport, msg.id, -32_000, 'No frame with given id');
          return;
        }
        const contextId = this.nextContext;
        this.nextContext += 1;
        this.contexts.set(contextId, frameId);
        this.respond(transport, msg.id, { executionContextId: contextId });
        return;
      }
      case 'Runtime.evaluate': {
        const expression = params.expression;
        if (expression === '1') {
          this.respond(transport, msg.id, { result: { type: 'number', value: this.healthValue } });
          return;
        }
        const contextId = typeof params.contextId === 'number' ? params.contextId : undefined;
        const frameId = contextId !== undefined ? this.contexts.get(contextId) : this.frames[0]?.frameId;
        const frame = frameId !== undefined ? this.frameById(frameId) : undefined;
        if (!frame) {
          this.respondError(transport, msg.id, -32_000, 'Cannot find context with specified id');
          return;
        }
        if (expression === CARET_TO_END_SOURCE) {
          this.respond(transport, msg.id, {
            result: {
              type: 'string',
              value: JSON.stringify(
                this.caretOk ? { ok: true, tag: 'input' } : { ok: false, reason: 'not_editable' },
              ),
            },
          });
          return;
        }
        const full = expression === STATIC_SERIALIZER_SOURCE;
        const light = expression === LIGHTWEIGHT_PROBE_SOURCE;
        if (!full && !light) {
          this.respondError(transport, msg.id, -32_000, 'unexpected evaluate expression');
          return;
        }
        if (this.evaluateBehavior === 'exception') {
          this.respond(transport, msg.id, { exceptionDetails: { text: 'fake serializer exception' } });
          return;
        }
        if (this.evaluateBehavior === 'invalid_json') {
          this.respond(transport, msg.id, { result: { type: 'string', value: 'not-json' } });
          return;
        }
        this.serialCalls.push({ frameId: frame.frameId, full });
        const count = this.serialCalls.length;
        this.onEvaluate?.({ frameId: frame.frameId, full, count });
        // Re-read after hooks: tests may have removed/replaced the frame.
        const current = this.frameById(frame.frameId);
        if (!current) {
          this.respondError(transport, msg.id, -32_000, 'No frame with given id');
          return;
        }
        const json = JSON.stringify(this.payload(current, full));
        this.respond(transport, msg.id, { result: { type: 'string', value: json } });
        return;
      }
      case 'Page.captureScreenshot': {
        this.onScreenshot?.();
        this.respond(transport, msg.id, { data: this.screenshotData() });
        return;
      }
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText': {
        this.inputEvents.push({ method, params });
        this.respond(transport, msg.id, {});
        return;
      }
      case 'Performance.getMetrics': {
        if (this.metrics === null) {
          this.respondError(transport, msg.id);
          return;
        }
        this.respond(transport, msg.id, { metrics: this.metrics });
        return;
      }
      case 'Page.navigate': {
        if (this.navigateMode === 'immediate') {
          this.respond(transport, msg.id, { frameId: 'main' });
          return;
        }
        this.pendingNavigate = { transport, id: msg.id };
        this.redirectEmitted = false;
        const url = typeof params.url === 'string' ? params.url : '';
        this.emitEvent('Fetch.requestPaused', { requestId: 'req-init', request: { url, method: 'GET' } });
        return;
      }
      case 'Fetch.continueRequest': {
        this.respond(transport, msg.id, {});
        const pending = this.pendingNavigate;
        if (!pending) return;
        if (this.navigateMode === 'redirect' && !this.redirectEmitted) {
          this.redirectEmitted = true;
          this.emitEvent('Fetch.requestPaused', {
            requestId: 'req-redirect',
            request: { url: this.navigateRedirectUrl ?? 'https://evil.example/redirect', method: 'GET' },
          });
          return;
        }
        this.pendingNavigate = null;
        this.respond(pending.transport, pending.id, { frameId: 'main' });
        return;
      }
      case 'Fetch.failRequest': {
        this.respond(transport, msg.id, {});
        const pending = this.pendingNavigate;
        if (pending) {
          this.pendingNavigate = null;
          this.respond(pending.transport, pending.id, { errorText: 'net::ERR_BLOCKED_BY_CLIENT' });
        }
        return;
      }
      default:
        this.respondError(transport, msg.id, -32_601, 'Method not found');
    }
  }
}

class FakeCdpTransport implements CdpTransport {
  closed = false;
  closeCalls = 0;
  received: CdpMessage[] = [];
  constructor(
    readonly options: CdpTransportOptions,
    private readonly server: FakeCdpServer,
  ) {
    server.transports.push(this);
  }
  send(data: string): void {
    const msg = JSON.parse(data) as CdpMessage;
    this.received.push(msg);
    this.server.handle(this, msg);
  }
  close(code?: number, reason?: string): void {
    this.closeCalls += 1;
    if (this.closed) return;
    this.closed = true;
    this.options.onClose?.({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }
  emit(message: unknown): void {
    this.options.onEvent(message);
  }
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.onClose?.({ code: 1_006, reason: 'connection_lost' });
  }
  methods(): string[] {
    return this.received.map((m) => m.method);
  }
}

interface Harness {
  clock: FakeClock;
  logger: FakeLogger;
  adb: FakeAdb;
  server: FakeCdpServer;
  frames: FakeFrameSpec[];
  config: ResolvedConfig;
  host: HostPorts;
  adapter: WebViewCdpAdapter;
  transports: FakeCdpTransport[];
  ctx: OperationContext;
  controller: AbortController;
  makeCtx(
    timeoutMs?: number,
    controller?: AbortController,
  ): { ctx: OperationContext; controller: AbortController };
  readyTarget(): Promise<TargetDescriptor>;
  openSession(
    sessionId?: string,
    target?: TargetDescriptor,
  ): Promise<{ target: TargetDescriptor; adapterSession: AdapterSession; ctx: OperationContext }>;
  capture(seq?: number, overrides?: Partial<CaptureRequest['need']>, epoch?: string): Promise<RawCapture>;
  makeCommand(
    action: ActionCommandDispatch['action'],
    partial?: Partial<ActionCommandDispatch>,
  ): ActionCommandDispatch;
}

function makeCtx(
  clock: FakeClock,
  timeoutMs = 120_000,
  controller = new AbortController(),
): { ctx: OperationContext; controller: AbortController } {
  return {
    ctx: {
      signal: controller.signal,
      deadline: { mono_deadline_ms: clock.mono_now_ms() + timeoutMs },
      trace: { principal_id: 'test', request_id: 'req-test' },
    },
    controller,
  };
}

function makeHarness(
  options: {
    config?: ResolvedConfig;
    frames?: FakeFrameSpec[];
    setupAdb?: (adb: FakeAdb) => void;
    setupServer?: (server: FakeCdpServer) => void;
  } = {},
): Harness {
  const clock = new FakeClock();
  const logger = new FakeLogger();
  const adb = new FakeAdb();
  adb.unixOutput = [
    'Num       RefCount Protocol Flags    Type St Inode Path',
    '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
    '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_42420',
    '0000000000000000: 00000002 00000000 00010000 0001 01 12347 @webview_devtools_remote_999',
  ].join('\n');
  adb.jsonBySocket.set('webview_devtools_remote_4242', [
    {
      id: 'page-1',
      type: 'page',
      title: 'Example App',
      url: `${ORIGIN}/home?token=secret-value`,
      // A hostile/remote debugger URL must never be dialled by the adapter.
      webSocketDebuggerUrl: 'ws://10.0.0.9:9999/devtools/page/page-1',
    },
  ]);
  options.setupAdb?.(adb);
  const frames = options.frames ?? [mainFrame(), childFrame()];
  const server = new FakeCdpServer(frames);
  options.setupServer?.(server);
  const config = options.config ?? makeConfig();
  const transports: FakeCdpTransport[] = [];
  const transportFactory: CdpTransportFactory = (transportOptions) => {
    const transport = new FakeCdpTransport(transportOptions, server);
    transports.push(transport);
    return transport;
  };
  const workspace = new FakeWorkspace('E:/workspace', 'E:/data');
  const host: HostPorts = {
    clock,
    ids: new FakeIds(),
    logger,
    secrets: new FakeSecrets(),
    workspace,
    process: adb,
  };
  const adapter = createWebViewCdpAdapter({ config, host, transportFactory });
  const base = makeCtx(clock);
  const h: Harness = {
    clock,
    logger,
    adb,
    server,
    frames,
    config,
    host,
    adapter,
    transports,
    ctx: base.ctx,
    controller: base.controller,
    makeCtx: (timeoutMs = 120_000, controller = new AbortController()) =>
      makeCtx(clock, timeoutMs, controller),
    async readyTarget(): Promise<TargetDescriptor> {
      const targets = await adapter.listTargets(base.ctx);
      const ready = targets.find((target) => target.status === 'ready');
      if (!ready) throw new Error(`no ready target: ${JSON.stringify(targets)}`);
      return ready;
    },
    async openSession(sessionId = 'sess-1', target?: TargetDescriptor) {
      const ready = target ?? (await h.readyTarget());
      const req: OpenSessionRequest = { target: ready, session_id: sessionId, expected_scope: ready.scope };
      const adapterSession = await adapter.openSession(req, base.ctx);
      return { target: ready, adapterSession, ctx: base.ctx };
    },
    async capture(
      seq = 1,
      overrides: Partial<CaptureRequest['need']> = {},
      epoch = EPOCH,
    ): Promise<RawCapture> {
      const request: CaptureRequest = {
        session_id: 'sess-1',
        epoch,
        seq,
        need: { image: true, structure: true, pair: true, ...overrides },
        quiet_ms: 0,
      };
      return adapter.capture(request, base.ctx);
    },
    makeCommand(action, partial = {}): ActionCommandDispatch {
      return {
        cmd_id: 'cmd-1',
        target_id: 'webview-target',
        session_id: 'sess-1',
        epoch: EPOCH,
        lease_id: 'lease-1',
        fence: 1,
        action,
        target: { kind: 'none' },
        params: {},
        wait: { stable: false, quiet_ms: 0, timeout_ms: 1_000 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: clock.mono_now_ms() },
        expected_geometry_digest: 'sha256:missing',
        ...partial,
      };
    },
  };
  return h;
}

function expectAutomationError(error: unknown, code: string, reason?: string): AutomationError {
  expect(isAutomationError(error)).toBe(true);
  const automation = error as AutomationError;
  expect(automation.safe.code).toBe(code);
  if (reason !== undefined) expect(automation.safe.details?.reason).toBe(reason);
  return automation;
}

async function expectRejects(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<AutomationError> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  return expectAutomationError(caught, code, reason);
}

async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function readyDigest(capture: RawCapture): string {
  return capture.coordinate_model.geometry_digest;
}

function clickCommandFor(
  h: Harness,
  capture: RawCapture,
  node: RawNode,
  partial: Partial<ActionCommandDispatch> = {},
): ActionCommandDispatch {
  const target: ActionCommandDispatch['target'] = {
    kind: 'element',
    locator: node.locator!,
    frame_path: [...node.frame_path],
    bounds_capture: { ...node.bounds },
    geometry_digest: readyDigest(capture),
  };
  if (node.bounds_local) target.local_bounds = { ...node.bounds_local };
  return h.makeCommand('click', {
    target_id: 'webview-target',
    target,
    params: { button: 'left', count: 1 },
    expected_geometry_digest: readyDigest(capture),
    ...partial,
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('webview-cdp pure helpers', () => {
  it('declares the adapter identity and exact capability surface', () => {
    const adapter = new WebViewCdpAdapter({ config: makeConfig(), host: makeHarness().host });
    expect(adapter.adapter_id).toBe('android-webview-cdp');
    expect(adapter.adapter_id).toBe(WEBVIEW_CDP_ADAPTER_ID);
    expect(adapter.kind).toBe('webview');
    expect(adapter.transport).toBe('cdp');
    expect(WEBVIEW_CDP_CAPABILITIES).toEqual(
      expect.arrayContaining([
        'screenshot',
        'ui_tree',
        'input',
        'gesture',
        'text_input',
        'set_text',
        'key_events',
        'frame_tree',
        'navigate',
        'url',
        'with_origin',
        'coordinate_transform',
        'metrics',
        'perf_metrics',
        'webview_cdp',
        'aria',
        'foreground_app',
      ]),
    );
    for (const forbidden of [
      'launch',
      'install',
      'uninstall',
      'screenrecord',
      'system_resources',
      'home',
      'back',
    ]) {
      expect(WEBVIEW_CDP_CAPABILITIES).not.toContain(forbidden);
    }
  });

  it('parses adb devices, pidof, ps whitelist, unix sockets and forwards', () => {
    expect(
      parseAdbDevices(
        'List of devices attached\nemulator-5554\tdevice\nR58M\tunauthorized\n* daemon started\n',
      ),
    ).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: 'R58M', state: 'unauthorized' },
    ]);
    expect(parsePidOf('  4242 17 4242\n')).toEqual([17, 4242]);
    expect(parsePidOf('not-a-pid')).toEqual([]);
    const ps = [
      'USER           PID  PPID     VSZ    RSS WCHAN            ADDR S NAME',
      'u0_a123       777     1 1000000  50000 0                   0 S com.example.app',
      'u0_a124       778     1 1000000  50000 0                   0 S com.example.app.extra',
      'u0_a125       779     1 1000000  50000 0                   0 S com.example.app:remote',
    ].join('\n');
    expect(parsePsForPackage(ps, 'com.example.app')).toEqual([777]);
    expect(parsePsProcesses(ps)).toEqual([
      { pid: 777, name: 'com.example.app' },
      { pid: 778, name: 'com.example.app.extra' },
      { pid: 779, name: 'com.example.app:remote' },
    ]);
    expect(
      parsePsProcesses('USER PID PPID VSZ RSS WCHAN ADDR S NAME\nbad row\nx nope 1 1 1 0 0 S bad'),
    ).toEqual([]);
    const unix = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_4242_helper',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12347 @webview_devtools_remote_42421',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12348 /data/local/tmp/webview_devtools_remote_4242',
    ].join('\n');
    const sockets = parseUnixSockets(unix);
    expect(sockets).toEqual([
      '@webview_devtools_remote_4242',
      '@webview_devtools_remote_4242_helper',
      '@webview_devtools_remote_42421',
      '/data/local/tmp/webview_devtools_remote_4242',
    ]);
    // Same-pid base name wins first; prefix-sharing other pids and filesystem sockets are excluded.
    expect(webviewSocketCandidates(sockets, 4242)).toEqual([
      'webview_devtools_remote_4242',
      'webview_devtools_remote_4242_helper',
    ]);
    expect(webviewSocketCandidates(sockets, 42421)).toEqual(['webview_devtools_remote_42421']);
    expect(webviewSocketCandidates(sockets, 7)).toEqual([]);
    expect(webviewSocketPids(sockets)).toEqual([4242, 42421]);
    expect(parseForwardPort(' 47123\r\n')).toBe(47_123);
    expect(parseForwardPort('error: no port')).toBeNull();
    expect(parseForwardPort('0')).toBeNull();
    expect(parseForwardPort('70000')).toBeNull();
    expect(
      parseForwardListForSocket(
        'emulator-5554 tcp:47123 localabstract:webview_devtools_remote_4242\n' +
          'emulator-5554 tcp:47124 localabstract:webview_devtools_remote_999\n' +
          'other-device tcp:47125 localabstract:webview_devtools_remote_4242\n' +
          'emulator-5554 tcp:0 localabstract:webview_devtools_remote_4242\n',
        'emulator-5554',
        'webview_devtools_remote_4242',
      ),
    ).toEqual([47_123]);
  });

  it('builds opaque stable ids and loopback-only CDP URLs', () => {
    const id = buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'page-1');
    expect(id).toBe(
      `webview-${sha256Hex(`${SERIAL}:4242:webview_devtools_remote_4242:page-1`).slice(0, 12)}`,
    );
    expect(id).toHaveLength('webview-'.length + 12);
    expect(buildWebViewUnavailableTargetId(SERIAL, PKG)).toBe(
      `webview-unavailable-${sha256Hex(`${SERIAL}:${PKG}`).slice(0, 12)}`,
    );
    expect(buildCdpPageUrl(47_123, 'page:1')).toBe('ws://127.0.0.1:47123/devtools/page/page%3A1');
    expect(isLoopbackCdpUrl(buildCdpPageUrl(47_123, 'page-1'))).toBe(true);
    expect(isLoopbackCdpUrl('ws://10.0.0.9:9999/devtools/page/page-1')).toBe(false);
    expect(isLoopbackCdpUrl('wss://127.0.0.1:1/devtools/page/a')).toBe(false);
    expect(() => buildCdpPageUrl(0, 'page-1')).toThrowError(AutomationError);
    expect(() => buildCdpPageUrl(47_123, '../evil')).toThrowError(AutomationError);
  });

  it('classifies WebView/navigate/document URLs with origin allow-listing', () => {
    const config = makeConfig({ origins: ['https://app.example.com', 'https://*.example.org'] });
    expect(classifyWebViewUrl('https://app.example.com/path?q=1', config)).toEqual({
      allowed: true,
      origin: 'https://app.example.com',
    });
    expect(classifyWebViewUrl('about:blank', config)).toEqual({ allowed: true });
    expect(classifyWebViewUrl('https://evil.example/path', config)).toMatchObject({
      allowed: false,
      reason: 'origin_not_allowed',
      origin: 'https://evil.example',
    });
    expect(classifyWebViewUrl('file:///sdcard/a.html', config)).toEqual({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyWebViewUrl('javascript:alert(1)', config)).toEqual({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyWebViewUrl('https://user:pw@app.example.com/', config)).toMatchObject({
      allowed: false,
      reason: 'url_credentials_not_allowed',
    });
    expect(classifyWebViewUrl('not a url', config)).toEqual({ allowed: false, reason: 'invalid_url' });
    expect(classifyWebViewUrl('https://sub.example.org/', config)).toEqual({
      allowed: true,
      origin: 'https://sub.example.org',
    });
    expect(classifyWebViewUrl('https://example.org/', config)).toMatchObject({
      allowed: false,
      reason: 'origin_not_allowed',
    });
    // navigate forbids about:blank; document guard allows srcdoc frames only.
    expect(classifyNavigationUrl('about:blank', config)).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyDocumentRequest('about:blank', config)).toEqual({ allowed: true });
    expect(classifyDocumentRequest('about:srcdoc', config)).toEqual({ allowed: true });
    expect(classifyDocumentRequest('data:text/html,x', config)).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyDocumentRequest('https://evil.example/', config)).toMatchObject({
      allowed: false,
      reason: 'origin_not_allowed',
    });
  });

  it('parses /json/list defensively: page/webview only, safe ids, no trusted debugger URL', () => {
    const body = JSON.stringify([
      {
        id: 'a1',
        type: 'page',
        url: 'https://app.example.com/x',
        title: 'A',
        webSocketDebuggerUrl: 'ws://10.0.0.1/devtools/page/a1',
      },
      { id: 'b2', type: 'webview', url: 'about:blank' },
      { id: 'c3', type: 'service_worker', url: 'https://app.example.com/sw.js' },
      { id: '../evil', type: 'page', url: 'https://app.example.com/' },
      { id: 'd4', type: 'page', url: 42 },
      { id: 'a1', type: 'page', url: 'https://app.example.com/second' },
      null,
      'junk',
    ]);
    const entries = parseDevToolsEntries(body);
    expect(entries.map((entry) => entry.devtoolsId)).toEqual(['a1', 'b2']);
    expect(entries[0]).toMatchObject({ type: 'page', url: 'https://app.example.com/x', title: 'A' });
    expect(parseDevToolsEntries('not json')).toEqual([]);
    expect(parseDevToolsEntries('{"id":"a"}')).toEqual([]);
  });

  it('parses uiautomator WebView windows and maps capture points to a unique screen rect', () => {
    const xml = [
      '<hierarchy rotation="0">',
      '<node index="0" text="" class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2400]">',
      '<node index="0" text="" class="android.webkit.WebView" package="com.example.app" bounds="[100,300][700,1100]" />',
      '<node index="1" text="" class="android.webkit.WebView" package="com.other.app" bounds="[0,0][100,100]" />',
      '</node></hierarchy>',
    ].join('');
    const rects = parseWebViewWindows(xml, 'com.example.app');
    expect(rects).toEqual([{ x: 100, y: 300, w: 600, h: 800 }]);
    expect(parseWebViewWindows(xml, 'com.other.app')).toHaveLength(1);
    expect(mapCapturePointToScreen({ x: 100, y: 200 }, { width: 200, height: 400 }, rects[0]!)).toEqual({
      x: 400,
      y: 700,
    });
    expect(mapCapturePointToScreen({ x: -1, y: 0 }, { width: 200, height: 400 }, rects[0]!)).toBeNull();
    expect(mapCapturePointToScreen({ x: 200, y: 0 }, { width: 200, height: 400 }, rects[0]!)).toBeNull();
    const twoWebViews =
      '<hierarchy><node class="android.webkit.WebView" package="com.example.app" bounds="[0,0][100,100]"/><node class="android.webkit.WebView" package="com.example.app" bounds="[0,100][100,200]"/></hierarchy>';
    expect(parseWebViewWindows(twoWebViews, 'com.example.app')).toHaveLength(2);
  });

  it('serializer scripts are static, parseable expressions and never assign to element values', () => {
    for (const source of [STATIC_SERIALIZER_SOURCE, LIGHTWEIGHT_PROBE_SOURCE, CARET_TO_END_SOURCE]) {
      // Compiling the static source proves it is a valid JS expression; the fake DOM is not executed.
      expect(() => new Function(`return (${source});`)).not.toThrow();
      expect(source).not.toMatch(/XMLHttpRequest|fetch\s*\(|eval\s*\(/);
      expect(source).not.toContain('${');
    }
    expect(STATIC_SERIALIZER_SOURCE).not.toMatch(/\.value\s*=/);
    expect(STATIC_SERIALIZER_SOURCE).toContain('var MAX_NODES = 2000');
    expect(CARET_TO_END_SOURCE).toContain('setSelectionRange');
  });
});

function rawNode(partial: Partial<RawNode> & { role: string }): RawNode {
  const node: RawNode = {
    node_id: partial.node_id ?? 'n',
    frame_path: partial.frame_path ?? ['main'],
    role: partial.role,
    bounds: partial.bounds ?? { x: 0, y: 0, w: 10, h: 10 },
    bounds_local: partial.bounds_local ?? { x: 0, y: 0, w: 10, h: 10 },
    enabled: partial.enabled ?? true,
    visible: partial.visible ?? true,
    clickable: partial.clickable ?? false,
    inputable: partial.inputable ?? false,
    sensitive: partial.sensitive ?? false,
  };
  if (partial.parent_id !== undefined) node.parent_id = partial.parent_id;
  if (partial.name !== undefined) node.name = partial.name;
  if (partial.text !== undefined) node.text = partial.text;
  if (partial.test_id !== undefined) node.test_id = partial.test_id;
  if (partial.dom_id !== undefined) node.dom_id = partial.dom_id;
  if (partial.accessibility_id !== undefined) node.accessibility_id = partial.accessibility_id;
  if (partial.css_path !== undefined) node.css_path = partial.css_path;
  if (partial.xpath !== undefined) node.xpath = partial.xpath;
  return node;
}

describe('structure, coordinate and token helpers', () => {
  const viewport = {
    innerWidth: 100,
    innerHeight: 200,
    clientWidth: 100,
    clientHeight: 200,
    dpr: 2,
    scrollX: 0,
    scrollY: 0,
  };
  const treeRoot = {
    frameTree: {
      frame: { id: 'main', url: `${ORIGIN}/` },
      childFrames: [
        {
          frame: { id: 'c1', url: `${ORIGIN}/frame1` },
          childFrames: [{ frame: { id: 'c1a', url: `${ORIGIN}/nested` } }],
        },
        { frame: { id: 'c2', url: 'about:blank' } },
      ],
    },
  };

  it('flattens the frame tree depth-first with main/iframe-i paths', () => {
    const frames = flattenFrameTree(treeRoot);
    expect(frames.map((frame) => frame.path)).toEqual([
      ['main'],
      ['main', 'iframe-0'],
      ['main', 'iframe-0', 'iframe-0'],
      ['main', 'iframe-1'],
    ]);
    expect(frames.map((frame) => frame.frameId)).toEqual(['main', 'c1', 'c1a', 'c2']);
    expect(frames.map((frame) => frame.parentIndex)).toEqual([undefined, 0, 1, 0]);
    expect(frames.map((frame) => frame.childIndex)).toEqual([undefined, 0, 0, 1]);
    expect(() => flattenFrameTree({ frameTree: { frame: { id: '' } } })).toThrow();
  });

  it('computes iframe offsets only with a strict 1:1 iframe/child-frame mapping', () => {
    const frames = flattenFrameTree(treeRoot);
    const exact = computeFrameOffsets(frames, (index) => {
      if (index === 0) {
        return [
          { x: 5, y: 10, w: 40, h: 50, cx: 7, cy: 13 },
          { x: 60, y: 0, w: 30, h: 30, cx: 60, cy: 0 },
        ];
      }
      if (index === 1) return [{ x: 2, y: 3, w: 20, h: 20, cx: 2, cy: 3 }];
      return [];
    });
    expect(exact).toEqual([
      { x: 0, y: 0 },
      { x: 7, y: 13 },
      { x: 9, y: 16 },
      { x: 60, y: 0 },
    ]);
    // One iframe for two child frames: the children are unmapped, never guessed by index.
    const mismatch = computeFrameOffsets(frames, (index) =>
      index === 0
        ? [{ x: 5, y: 10, w: 40, h: 50, cx: 7, cy: 13 }]
        : [{ x: 2, y: 3, w: 20, h: 20, cx: 2, cy: 3 }],
    );
    expect(mismatch).toEqual([{ x: 0, y: 0 }, null, null, null]);
    expect(computeFrameOffsets(frames, () => null)).toEqual([{ x: 0, y: 0 }, null, null, null]);
  });

  function fullSample(frame: FakeFrameSpec): ProbeSample {
    return {
      href: frame.url,
      ...(frame.title !== undefined ? { title: frame.title } : {}),
      viewport: {
        innerWidth: frame.viewport.innerWidth,
        innerHeight: frame.viewport.innerHeight,
        clientWidth: frame.viewport.innerWidth,
        clientHeight: frame.viewport.innerHeight,
        scrollX: frame.viewport.scrollX ?? 0,
        scrollY: frame.viewport.scrollY ?? 0,
        dpr: frame.viewport.dpr,
      },
      iframes: frame.iframes ?? [],
      nodes: frame.nodes ?? [],
      truncated: frame.truncated === true,
    };
  }

  it('builds raw nodes with capture bounds, frame offsets, cross-frame parents and facts', () => {
    const main = mainFrame();
    const child = childFrame();
    const frames = flattenFrameTree({
      frameTree: {
        frame: { id: 'main', url: main.url },
        childFrames: [{ frame: { id: 'child-1', url: child.url } }],
      },
    });
    const samples = [fullSample(main), fullSample(child)];
    const offsets = computeFrameOffsets(frames, (index) => samples[index]?.iframes ?? null);
    expect(offsets).toEqual([
      { x: 0, y: 0 },
      { x: 5, y: 10 },
    ]);
    const structure = buildRawStructure({
      epoch: EPOCH,
      captureSeq: 3,
      frames,
      samples,
      offsets,
      captureWidth: SHOT_W,
      captureHeight: SHOT_H,
      scaleX: DPR,
      scaleY: DPR,
      dpr: DPR,
      topUrl: main.url,
      foregroundApp: PKG,
    });
    expect(structure.backend).toBe('cdp-dom');
    expect(structure.structure_schema_version).toBe('1');
    expect(structure.capture_seq).toBe(3);
    expect(structure.facts).toEqual({
      foreground_app: PKG,
      url: main.url,
      orientation: 0,
      device_pixel_ratio: 2,
    });
    expect(structure.truncated).toBeUndefined();
    expect(structure.nodes.map((node) => node.node_id)).toEqual([
      'f0-1',
      'f0-2',
      'f0-3',
      'f0-4',
      'f0-5',
      'f1-1',
    ]);
    const [root, submit, username, password, iframe, childButton] = structure.nodes as [
      RawNode,
      RawNode,
      RawNode,
      RawNode,
      RawNode,
      RawNode,
    ];
    expect(root.parent_id).toBeUndefined();
    expect(submit.parent_id).toBe('f0-1');
    expect(submit).toMatchObject({
      frame_path: ['main'],
      role: 'button',
      name: '提交',
      text: '提交',
      test_id: 'submit',
      bounds: { x: 20, y: 40, w: 80, h: 30 },
      bounds_local: { x: 10, y: 20, w: 40, h: 15 },
      visible: true,
      clickable: true,
      inputable: false,
      enabled: true,
    });
    expect(submit.locator).toEqual({ type: 'test_id', value: 'submit' });
    expect(username).toMatchObject({
      bounds: { x: 20, y: 90, w: 120, h: 24 },
      inputable: true,
      clickable: true,
      sensitive: false,
      attributes: { type: 'text' },
    });
    expect(username.text).toBeUndefined();
    expect(username.locator).toEqual({ type: 'test_id', value: 'username' });
    expect(password).toMatchObject({
      bounds: { x: 20, y: 130, w: 120, h: 24 },
      sensitive: true,
      dom_id: 'password',
    });
    expect(password.text).toBeUndefined();
    expect(password.locator).toEqual({ type: 'id', value: 'password' });
    expect(iframe).toMatchObject({ role: 'iframe', bounds: { x: 10, y: 20, w: 80, h: 100 } });
    expect(childButton).toMatchObject({
      node_id: 'f1-1',
      parent_id: 'f0-5',
      frame_path: ['main', 'iframe-0'],
      role: 'button',
      name: '子按钮',
      test_id: 'child-btn',
      bounds: { x: 16, y: 28, w: 40, h: 16 },
      bounds_local: { x: 3, y: 4, w: 20, h: 8 },
      visible: true,
      clickable: true,
    });
    expect(structure.frames).toEqual([
      { frame_path: ['main'], url: main.url, title: 'Example App', bounds: { x: 0, y: 0, w: 200, h: 400 } },
      {
        frame_path: ['main', 'iframe-0'],
        url: child.url,
        title: 'Child Frame',
        bounds: { x: 10, y: 20, w: 80, h: 100 },
      },
    ]);
    // Every locator must match exactly its own node inside its frame.
    for (const node of structure.nodes) {
      const matches = matchLocatorInFrame(structure.nodes, node.frame_path, node.locator!);
      expect(matches.map((match) => match.node_id)).toEqual([node.node_id]);
    }
  });

  it('clips offscreen nodes, hides styled-hidden/unmapped frames, and flags truncation', () => {
    const frames = flattenFrameTree(treeRoot);
    const offscreen = mkNode(
      { tag: 'span', role: 'generic', text: 'off', rect: { x: 150, y: 0, w: 20, h: 10 } },
      0,
    );
    const hidden = mkNode(
      {
        tag: 'span',
        role: 'generic',
        text: 'hidden',
        styleVisible: false,
        rect: { x: 1, y: 1, w: 10, h: 10 },
      },
      1,
    );
    const partly = mkNode({ tag: 'div', role: 'generic', rect: { x: 90, y: 190, w: 30, h: 30 } }, 2);
    const main: FakeFrameSpec = {
      ...mainFrame(),
      nodes: [offscreen, hidden, partly],
      iframes: [],
      truncated: true,
    };
    const samples = [fullSample(main), null, null, null];
    const offsets = computeFrameOffsets(frames, (index) => samples[index]?.iframes ?? null);
    const structure = buildRawStructure({
      epoch: EPOCH,
      captureSeq: 1,
      frames,
      samples,
      offsets,
      captureWidth: SHOT_W,
      captureHeight: SHOT_H,
      scaleX: DPR,
      scaleY: DPR,
      dpr: DPR,
      topUrl: main.url,
      foregroundApp: PKG,
    });
    const [off, hid, clip] = structure.nodes as [RawNode, RawNode, RawNode];
    expect(off.visible).toBe(false);
    expect(off.bounds.w).toBe(0);
    expect(hid.visible).toBe(false);
    expect(hid.bounds).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(clip.visible).toBe(true);
    expect(clip.bounds).toEqual({ x: 180, y: 380, w: 20, h: 20 });
    expect(clip.bounds_local).toEqual({ x: 90, y: 190, w: 30, h: 30 });
    expect(structure.truncated).toEqual({ nodes: true });
    // Only main frame has a sample; unmatched iframe children have no frame entries and no nodes.
    expect(structure.frames).toHaveLength(1);
  });

  it('assigns unique locators in priority order and repairs duplicate xpaths', () => {
    const nodes = [
      rawNode({
        node_id: 'a',
        role: 'button',
        name: 'Go',
        test_id: 'dup',
        dom_id: 'same',
        accessibility_id: 'shared',
        css_path: 'css-a',
        xpath: '/x/1',
      }),
      rawNode({
        node_id: 'b',
        role: 'button',
        name: 'Go',
        test_id: 'dup',
        dom_id: 'same',
        accessibility_id: 'shared',
        css_path: 'css-b',
        xpath: '/x/2',
      }),
      rawNode({
        node_id: 'c',
        role: 'textbox',
        name: 'Name',
        test_id: 'unique',
        dom_id: 'id-c',
        accessibility_id: 'a11y-c',
        css_path: 'css-c',
        xpath: '/x/3',
      }),
      rawNode({
        node_id: 'd',
        role: 'textbox',
        name: 'Name',
        accessibility_id: 'shared',
        css_path: 'css-d',
        xpath: '/x/4',
      }),
      rawNode({
        node_id: 'e',
        role: 'link',
        name: 'Help',
        accessibility_id: 'a11y-help',
        css_path: 'css-e',
        xpath: '/x/5',
      }),
      rawNode({ node_id: 'f', role: 'switch', css_path: 'css-f', xpath: '/x/6' }),
      rawNode({ node_id: 'g', role: 'generic', text: 'no xpath', css_path: 'css-dup' }),
      rawNode({ node_id: 'h', role: 'generic', text: 'dup xpath', css_path: 'css-dup', xpath: '/x/1' }),
    ];
    assignFrameLocators(nodes);
    const byId = new Map(nodes.map((node) => [node.node_id, node]));
    // Duplicate test_id/dom_id/role+name/a11y all fall through to unique CSS paths.
    expect(byId.get('a')!.locator).toEqual({ type: 'css', value: 'css-a' });
    expect(byId.get('b')!.locator).toEqual({ type: 'css', value: 'css-b' });
    expect(byId.get('c')!.locator).toEqual({ type: 'test_id', value: 'unique' });
    expect(byId.get('d')!.locator).toEqual({ type: 'css', value: 'css-d' });
    expect(byId.get('e')!.locator).toEqual({ type: 'role', value: 'link', name: 'Help' });
    expect(byId.get('f')!.locator).toEqual({ type: 'role', value: 'switch' });
    // Missing or duplicated xpath is replaced with a unique positional xpath.
    expect(byId.get('g')!.xpath).toBe('/node()[7]');
    expect(byId.get('g')!.locator).toEqual({ type: 'xpath', value: '/node()[7]' });
    expect(byId.get('h')!.xpath).toBe('/node()[8]');
    for (const node of nodes) {
      expect(matchLocatorInFrame(nodes, ['main'], node.locator!)).toEqual([node]);
    }
    // Accessibility id is used when role+name is ambiguous but the aria-label is unique.
    const a11yNodes = [
      rawNode({
        node_id: 'n1',
        role: 'textbox',
        name: 'Search',
        accessibility_id: 'aria-search',
        css_path: 'same-css',
        xpath: '/a/1',
      }),
      rawNode({ node_id: 'n2', role: 'textbox', name: 'Search', css_path: 'other-css', xpath: '/a/2' }),
    ];
    assignFrameLocators(a11yNodes);
    expect(a11yNodes[0]!.locator).toEqual({ type: 'accessibility_id', value: 'aria-search' });
    // A locator pointing at a different xpath never matches this node.
    expect(matchLocatorInFrame(nodes, ['main'], { type: 'xpath', value: '/nope' })).toEqual([]);
    expect(matchLocatorInFrame(nodes, ['main'], { type: 'css', value: 'css-a' })).toEqual([nodes[0]]);
    expect(matchLocatorInFrame(nodes, ['main', 'iframe-0'], { type: 'test_id', value: 'unique' })).toEqual(
      [],
    );
  });

  it('builds affine coordinate models with invertible transforms and cdp.input action space', () => {
    const frames = flattenFrameTree(treeRoot);
    const offsets = [{ x: 0, y: 0 }, { x: 10, y: 20 }, null, null];
    const samples = [viewport, viewport, null, null];
    const digest = computeGeometryDigest({
      epoch: EPOCH,
      captureWidth: 200,
      captureHeight: 400,
      scaleX: 2,
      scaleY: 2,
      frames,
      samples,
      offsets,
    });
    const base = {
      epoch: EPOCH,
      offsets,
      captureWidth: 200,
      captureHeight: 400,
      cssWidth: 100,
      cssHeight: 200,
      dpr: 2,
      geometryDigest: digest,
      actionAvailable: true,
    };
    const main = buildCoordinateModel({ ...base, framePath: ['main'], frameIndex: 0 });
    const child = buildCoordinateModel({ ...base, framePath: ['main', 'iframe-0'], frameIndex: 1 });
    expect(main.capture_space).toEqual({
      space_id: 'cdp.viewport_device_px',
      unit: 'px',
      origin: 'top_left',
      width: 200,
      height: 400,
      device_pixel_ratio: 2,
      rotation: 0,
      epoch: EPOCH,
      geometry_digest: digest,
    });
    expect(main.local_space).toEqual({ space_id: 'cdp.frame_css_px', unit: 'px', frame_path: ['main'] });
    expect(main.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    expect(main.capture_to_local).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(child.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 20, f: 40 });
    expect(child.capture_to_local).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: -10, f: -20 });
    expect(child.geometry_digest).toBe(main.geometry_digest);
    expect(child.model_id).not.toBe(main.model_id);
    expect(applyAffine(child.local_to_capture, 3, 4)).toEqual({ x: 26, y: 48 });
    const back = applyAffine(child.capture_to_local, 26, 48);
    expect(back.x).toBeCloseTo(3, 10);
    expect(back.y).toBeCloseTo(4, 10);
    expect(child.action_spaces).toHaveLength(1);
    expect(child.action_spaces[0]).toMatchObject({
      name: 'cdp.input',
      space_id: 'cdp.viewport_css',
      bounds: { width: 100, height: 200 },
    });
    expect(child.action_spaces[0]!.capture_to_action).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(applyAffine(child.action_spaces[0]!.capture_to_action, 126, 148)).toEqual({ x: 63, y: 74 });
    expect(
      buildCoordinateModel({ ...base, framePath: ['main'], frameIndex: 0, actionAvailable: false })
        .action_spaces,
    ).toEqual([]);
    expect(() => buildCoordinateModel({ ...base, framePath: ['main'], frameIndex: 2 })).toThrowError(
      AutomationError,
    );
    expect(() =>
      buildCoordinateModel({ ...base, framePath: ['main'], frameIndex: 0, cssWidth: 0 }),
    ).toThrowError(AutomationError);
  });

  it('makes geometry digests sensitive to scroll, offsets, dpr and epoch', () => {
    const frames = flattenFrameTree(treeRoot);
    const offsets = [{ x: 0, y: 0 }, { x: 10, y: 20 }, null, null];
    const base = {
      epoch: EPOCH,
      captureWidth: 200,
      captureHeight: 400,
      scaleX: 2,
      scaleY: 2,
      frames,
      offsets,
    };
    const digest = computeGeometryDigest({ ...base, samples: [viewport, viewport, null, null] });
    expect(computeGeometryDigest({ ...base, samples: [viewport, viewport, null, null] })).toBe(digest);
    expect(digest).toBe(
      sha256Jcs({
        v: 1,
        scope: 'dsh.webview_cdp.geometry',
        epoch: EPOCH,
        capture: { width: 200, height: 400, scale_x: 2, scale_y: 2 },
        viewport: { width: 100, height: 200, client_width: 100, client_height: 200, dpr: 2 },
        window_size: { width: 100, height: 200 },
        rotation: 0,
        dpr: 2,
        scrolls: [
          { frame_path: ['main'], x: 0, y: 0 },
          { frame_path: ['main', 'iframe-0'], x: 0, y: 0 },
          { frame_path: ['main', 'iframe-0', 'iframe-0'], x: null, y: null },
          { frame_path: ['main', 'iframe-1'], x: null, y: null },
        ],
        frame_tree: [
          { frame_path: ['main'], frame_id: 'main', parent_id: null, url: `${ORIGIN}/` },
          { frame_path: ['main', 'iframe-0'], frame_id: 'c1', parent_id: 'main', url: `${ORIGIN}/frame1` },
          {
            frame_path: ['main', 'iframe-0', 'iframe-0'],
            frame_id: 'c1a',
            parent_id: 'c1',
            url: `${ORIGIN}/nested`,
          },
          { frame_path: ['main', 'iframe-1'], frame_id: 'c2', parent_id: 'main', url: 'about:blank' },
        ],
        frame_offsets: [
          { frame_path: ['main'], x: 0, y: 0 },
          { frame_path: ['main', 'iframe-0'], x: 10, y: 20 },
          { frame_path: ['main', 'iframe-0', 'iframe-0'], x: null, y: null },
          { frame_path: ['main', 'iframe-1'], x: null, y: null },
        ],
      }),
    );
    expect(
      computeGeometryDigest({ ...base, samples: [{ ...viewport, scrollY: 1 }, viewport, null, null] }),
    ).not.toBe(digest);
    expect(
      computeGeometryDigest({
        ...base,
        offsets: [{ x: 0, y: 0 }, { x: 11, y: 20 }, null, null],
        samples: [viewport, viewport, null, null],
      }),
    ).not.toBe(digest);
    expect(
      computeGeometryDigest({ ...base, epoch: 'ep-other', samples: [viewport, viewport, null, null] }),
    ).not.toBe(digest);
    expect(
      computeGeometryDigest({ ...base, scaleX: 2.1, samples: [viewport, viewport, null, null] }),
    ).not.toBe(digest);
    expect(
      computeGeometryDigest({ ...base, samples: [{ ...viewport, dpr: 3 }, viewport, null, null] }),
    ).not.toBe(digest);
    // A changed frame URL changes the frame-tree component even when geometry is identical.
    const retitled = frames.map((frame) =>
      frame.frameId === 'c1' ? { ...frame, url: `${ORIGIN}/frame1?step=2` } : frame,
    );
    expect(
      computeGeometryDigest({ ...base, frames: retitled, samples: [viewport, viewport, null, null] }),
    ).not.toBe(digest);
  });

  it('makes snapshot tokens sensitive to navigation generation, URLs, scroll and offsets', () => {
    const frames = flattenFrameTree(treeRoot);
    const offsets = [{ x: 0, y: 0 }, { x: 10, y: 20 }, null, null];
    const mainSample: ProbeSample = { href: `${ORIGIN}/home?a=1`, viewport, iframes: [] };
    const childSample: ProbeSample = { href: `${ORIGIN}/frame`, viewport, iframes: [] };
    const base = { generation: 3, frames, samples: [mainSample, childSample, null, null], offsets };
    const token = computeSnapshotToken(base);
    expect(token).toBe(computeSnapshotToken({ ...base, samples: [mainSample, childSample, null, null] }));
    expect(token).not.toBe(computeSnapshotToken({ ...base, generation: 4 }));
    expect(token).not.toBe(
      computeSnapshotToken({
        ...base,
        samples: [{ ...mainSample, href: `${ORIGIN}/other` }, childSample, null, null],
      }),
    );
    expect(token).not.toBe(
      computeSnapshotToken({ ...base, offsets: [{ x: 0, y: 0 }, { x: 10, y: 21 }, null, null] }),
    );
    expect(token).not.toBe(
      computeSnapshotToken({
        ...base,
        samples: [{ ...mainSample, viewport: { ...viewport, scrollY: 3 } }, childSample, null, null],
      }),
    );
    expect(token).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// probe / discovery
// ---------------------------------------------------------------------------

describe('probe and target discovery', () => {
  it('probes ADB and reports the documented capability surface', async () => {
    const h = makeHarness();
    const probe = await h.adapter.probe(h.ctx);
    expect(probe.available).toBe(true);
    expect(probe.unavailable_reason).toBeUndefined();
    expect(probe.adapter_id).toBe(WEBVIEW_CDP_ADAPTER_ID);
    expect(probe.kind).toBe('webview');
    expect(probe.capabilities).toEqual([...WEBVIEW_CDP_CAPABILITIES].sort());
    expect(probe.probed_at_ms).toBe(h.clock.wall_now_ms());
    expect(probe.declared_limits).toEqual({ serialized_ops: true, max_image_pixels: 8_294_400 });
    expect(h.adb.commands.some((command) => command.args[0] === 'version')).toBe(true);
  });

  it('reports webview_disabled without throwing or touching ADB when the feature flag is off', async () => {
    const h = makeHarness({ config: makeConfig({ webview: false }) });
    h.adb.spawnFails = true;
    const probe = await h.adapter.probe(h.ctx);
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(probe.unavailable_reason?.details?.reason).toBe('webview_disabled');
    expect(h.adb.commands).toHaveLength(0);
    expect(await h.adapter.listTargets(h.ctx)).toEqual([]);
    await expectRejects(
      h.adapter.openSession(
        {
          target: {
            target_id: 'x',
            kind: 'webview',
            transport: 'cdp',
            status: 'ready',
            capabilities: [],
            scope: { package: PKG, serial: SERIAL },
          },
          session_id: 's1',
          expected_scope: {},
        },
        h.ctx,
      ),
      'CAPABILITY_UNSUPPORTED',
      'webview_disabled',
    );
  });

  it('reports adb_unavailable on probe and ADAPTER_UNAVAILABLE on discovery when adb cannot run', async () => {
    const h = makeHarness();
    h.adb.spawnFails = true;
    const probe = await h.adapter.probe(h.ctx);
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(probe.unavailable_reason?.details?.reason).toBe('adb_unavailable');
    await expectRejects(h.adapter.listTargets(h.ctx), 'ADAPTER_UNAVAILABLE', 'adb_unavailable');
    // Non-zero `adb version` is also unavailable, not a thrown probe error.
    const h2 = makeHarness();
    h2.adb.versionOk = false;
    const probe2 = await h2.adapter.probe(h2.ctx);
    expect(probe2.available).toBe(false);
    expect(probe2.unavailable_reason?.details?.reason).toBe('adb_unavailable');
  });

  it('discovers only allowed packages, filters /json/list entries and removes temporary forwards', async () => {
    const h = makeHarness();
    h.adb.pidsByPackage['com.other.app'] = [5555];
    h.adb.unixOutput +=
      '\n0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_5555';
    h.adb.jsonBySocket.set('webview_devtools_remote_4242', [
      {
        id: 'page-1',
        type: 'page',
        title: 'Secret Title',
        url: `${ORIGIN}/home?token=secret-value`,
        webSocketDebuggerUrl: 'ws://10.0.0.9:9999/devtools/page/page-1',
      },
      { id: 'page-2', type: 'page', title: 'Evil', url: 'https://evil.example/x?token=evil' },
      { id: 'web-3', type: 'webview', title: 'Blank', url: 'about:blank' },
      { id: 'file-4', type: 'page', title: 'File', url: 'file:///sdcard/a.html' },
      { id: 'worker-5', type: 'service_worker', url: `${ORIGIN}/sw.js` },
      { id: 'bad id/../x', type: 'page', url: `${ORIGIN}/bad` },
    ]);
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets.map((t) => t.target_id)).toEqual([
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'page-1'),
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'page-2'),
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'web-3'),
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'file-4'),
    ]);
    const ready = targets[0]!;
    expect(ready).toMatchObject({
      kind: 'webview',
      transport: 'cdp',
      status: 'ready',
      scope: { package: PKG, serial: SERIAL },
      metadata: { package: PKG, pid: 4242, socket: 'webview_devtools_remote_4242', url_origin: ORIGIN },
    });
    expect(ready.target_id).toMatch(/^webview-[0-9a-f]{12}$/);
    expect(ready.capabilities).toEqual([...WEBVIEW_CDP_CAPABILITIES].sort());
    expect(ready.endpoint_hint).toBe('cdp@127.0.0.1:41000');
    const serialized = JSON.stringify(targets);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('token=');
    expect(serialized).not.toContain('10.0.0.9');
    expect(serialized).not.toContain('Secret Title');
    const unauthorized = targets[1]!;
    expect(unauthorized.status).toBe('unauthorized');
    expect(unauthorized.capabilities).toEqual([]);
    expect(unauthorized.unavailable_reason).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { reason: 'origin_not_allowed' },
    });
    expect(unauthorized.metadata?.url_origin).toBe('https://evil.example');
    const blank = targets[2]!;
    expect(blank.status).toBe('ready');
    expect(blank.metadata?.url_origin).toBeUndefined();
    expect(blank.display_name).toContain('about:blank');
    const file = targets[3]!;
    expect(file.status).toBe('unauthorized');
    expect(file.unavailable_reason?.details?.reason).toBe('origin_not_allowed');
    expect(file.metadata?.url_origin).toBeUndefined();
    // Package allow-list: only the allowed package's pid was queried.
    expect(h.adb.commands.some((c) => c.args.includes('pidof') && c.args.includes('com.other.app'))).toBe(
      false,
    );
    expect(h.adb.commands.some((c) => c.args.includes('pidof') && c.args.includes(PKG))).toBe(true);
    // Temporary discovery forward is removed and only loopback /json/list was fetched.
    expect(h.adb.forwardAdds).toEqual([41_000]);
    expect(h.adb.forwardRemoves).toEqual([41_000]);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.httpCalls).toHaveLength(1);
    expect(h.adb.httpCalls[0]).toMatchObject({ url: 'http://127.0.0.1:41000/json/list', timeout_ms: 1_500 });
    // Second call within TTL is served from cache: no new forward, identical ids.
    h.adb.resetCommandLog();
    const again = await h.adapter.listTargets(h.ctx);
    expect(again.map((t) => t.target_id)).toEqual(targets.map((t) => t.target_id));
    expect(h.adb.forwardAdds).toHaveLength(1);
    expect(h.adb.commands.some((c) => c.args.includes('forward'))).toBe(false);
    // After the ≤5s TTL the socket is queried again through a fresh forward that is also removed.
    await h.clock.advanceAsync(5_001);
    const third = await h.adapter.listTargets(h.ctx);
    expect(third.map((t) => t.target_id)).toEqual(targets.map((t) => t.target_id));
    expect(h.adb.forwardAdds).toEqual([41_000, 41_001]);
    expect(h.adb.forwardRemoves).toEqual([41_000, 41_001]);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.httpCalls).toHaveLength(2);
  });

  it('emits one stable unavailable candidate when the process has no WebView debugging socket', async () => {
    const h = makeHarness();
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_42421',
      '0000000000000000: 00000002 00000000 00010000 0001 01 2 /data/local/tmp/webview_devtools_remote_4242',
    ].join('\n');
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets).toHaveLength(1);
    const unavailable = targets[0]!;
    expect(unavailable.target_id).toBe(`webview-unavailable-${sha256Hex(`${SERIAL}:${PKG}`).slice(0, 12)}`);
    expect(unavailable).toMatchObject({
      kind: 'webview',
      transport: 'cdp',
      status: 'unavailable',
      capabilities: [],
      scope: { package: PKG, serial: SERIAL },
      unavailable_reason: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'socket_not_found' } },
    });
    expect(unavailable.metadata?.package).toBe(PKG);
    expect(unavailable.metadata?.pid).toBe(4242);
    expect(h.adb.forwardAdds).toHaveLength(0);
    expect(h.adb.httpCalls).toHaveLength(0);
    // Attach to that candidate returns the dedicated WebView error and opens nothing.
    await expectRejects(
      h.adapter.openSession(
        {
          target: unavailable,
          session_id: 's-un',
          expected_scope: unavailable.scope,
        },
        h.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'socket_not_found',
    );
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('falls back to ps -A with exact package matching when pidof is unavailable', async () => {
    const h = makeHarness();
    h.adb.pidofUnsupported = true;
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      `u0_a1 4242 1 1 1 0 0 S ${PKG}`,
      `u0_a1 4243 1 1 1 0 0 S ${PKG}.stub`,
    ].join('\n');
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.status).toBe('ready');
    expect(targets[0]!.metadata?.pid).toBe(4242);
    expect(h.adb.commands.some((c) => c.args.join(' ') === `-s ${SERIAL} shell ps -A`)).toBe(true);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('reuses one ps and one unix-socket read across whitelisted packages in a discovery round', async () => {
    const secondPackage = 'com.example.second';
    const h = makeHarness({ config: makeConfig({ packages: [PKG, secondPackage] }) });
    h.adb.pidofUnsupported = true;
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_5555',
    ].join('\n');
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      `u0_a1 4242 500 1000 500 0 0 S ${PKG}`,
      `u0_a2 5555 500 1000 500 0 0 S ${secondPackage}`,
    ].join('\n');
    h.adb.jsonBySocket.set('webview_devtools_remote_5555', [
      { id: 'page-2', type: 'page', title: 'Second', url: `${ORIGIN}/second` },
    ]);
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets.map((target) => target.scope.package)).toEqual([PKG, secondPackage]);
    expect(
      h.adb.commands.filter((command) => command.args.join(' ') === `-s ${SERIAL} shell ps -A`),
    ).toHaveLength(1);
    expect(
      h.adb.commands.filter((command) => command.args.join(' ') === `-s ${SERIAL} shell cat /proc/net/unix`),
    ).toHaveLength(1);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('removes the discovery forward when /json/list fails and surfaces an unavailable candidate', async () => {
    const h = makeHarness();
    h.adb.httpFailsForSockets.add('webview_devtools_remote_4242');
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.status).toBe('unavailable');
    expect(targets[0]!.unavailable_reason).toMatchObject({
      code: 'WEBVIEW_CDP_UNAVAILABLE',
      details: { reason: 'debug_not_enabled' },
    });
    expect(h.adb.forwardAdds).toHaveLength(1);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    expect(h.adb.activeForwards.size).toBe(0);
    // Even if removal itself fails, discovery still reports its result and logs the failure.
    h.adb.removeForwardFails = true;
    h.adb.resetCommandLog();
    await h.clock.advanceAsync(5_001);
    const again = await h.adapter.listTargets(h.ctx);
    expect(again).toHaveLength(1);
    expect(h.adb.forwardAdds).toHaveLength(2);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.logger.entries.some((entry) => entry.event === 'webview_cdp.forward_remove_failed')).toBe(true);
  });

  it('discovers socket-backed packages when whitelist is empty, honors blacklist and prunes stale records', async () => {
    const h = makeHarness({ config: makeConfig({ packages: [] }) });
    runtimeSafetyFor(h.config).replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: [], blacklist: ['com.example.blocked'] },
        web: { whitelist: [ORIGIN], blacklist: [] },
        ios: { whitelist: [], blacklist: [] },
      },
    });
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_5555',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12347 @webview_devtools_remote_7777',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12348 @webview_devtools_remote_9999',
    ].join('\n');
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      'u0_a1 4242 500 1000 500 0 0 S com.example.app',
      'u0_a2 5555 500 1000 500 0 0 S com.example.second:remote',
      'u0_a3 7777 500 1000 500 0 0 S com.example.blocked',
      'u0_a4 8888 500 1000 500 0 0 S com.example.no.socket',
    ].join('\n');
    h.adb.jsonBySocket.set('webview_devtools_remote_4242', [
      { id: 'page-1', type: 'page', title: 'Example App', url: `${ORIGIN}/home` },
    ]);
    h.adb.jsonBySocket.set('webview_devtools_remote_5555', [
      { id: 'page-2', type: 'page', title: 'Second', url: `${ORIGIN}/second` },
    ]);
    h.adb.jsonBySocket.set('webview_devtools_remote_7777', [
      { id: 'page-3', type: 'page', title: 'Blocked', url: `${ORIGIN}/blocked` },
    ]);
    h.adb.jsonBySocket.set('webview_devtools_remote_9999', [
      { id: 'page-4', type: 'page', title: 'Unknown', url: `${ORIGIN}/unknown` },
    ]);

    const first = await h.adapter.listTargets(h.ctx);
    // 仅发现：显式白名单为空（无限制）时 socket 对应运行包中未被黑名单覆盖的包；
    // 映射不到进程、黑名单命中和无 socket 的包都不进入本次候选。
    expect(first).toHaveLength(2);
    expect(first.map((target) => target.scope.package).sort()).toEqual([
      'com.example.app',
      'com.example.second',
    ]);
    expect(first.map((target) => target.metadata?.pid).sort((a, b) => Number(a) - Number(b))).toEqual([
      4242, 5555,
    ]);
    expect(h.adb.commands.some((command) => command.args.includes('pidof'))).toBe(false);
    expect(
      h.adb.commands.filter((command) => command.args.join(' ') === `-s ${SERIAL} shell ps -A`),
    ).toHaveLength(1);
    expect(h.adb.activeForwards.size).toBe(0);

    // TTL 内的重复发现直接命中 serial 级缓存：不再读取 /proc/net/unix 或 ps。
    h.adb.resetCommandLog();
    const cached = await h.adapter.listTargets(h.ctx);
    expect(cached.map((target) => target.target_id)).toEqual(first.map((target) => target.target_id));
    expect(h.adb.commands.some((command) => command.args.includes('/proc/net/unix'))).toBe(false);
    expect(h.adb.commands.some((command) => command.args.join(' ') === `-s ${SERIAL} shell ps -A`)).toBe(
      false,
    );
    expect(h.adb.forwardAdds).toHaveLength(2);

    const staleSecond = first.find((target) => target.scope.package === 'com.example.second')!;
    // 第二次发现前 5555 进程/socket 消失：4242 走缓存，5555 的旧记录被清理。
    await h.clock.advanceAsync(5_001);
    // 次级进程 `com.example.second:remote` 的 PID=5555 不在 `pidof com.example.second`
    // 的结果里；过期后用描述符携带的 PID 线索重新定位仍能成功 attach。
    const reopened = await h.adapter.openSession(
      { target: staleSecond, session_id: 'sess-secondary', expected_scope: staleSecond.scope },
      h.ctx,
    );
    expect((await h.adapter.health(reopened, h.ctx)).connected).toBe(true);
    await h.adapter.closeSession(reopened, 'dispose', h.ctx);
    expect(h.adb.activeForwards.size).toBe(0);
    await h.clock.advanceAsync(5_001);
    // 伪造描述符：把 5555 的页面改标为 com.example.app。重新定位必须通过
    // socket→PID→ps 核对归属，不能信任描述符里的 pid 线索而把其他包的页面
    // 归属到允许包。
    const forgedTarget: TargetDescriptor = {
      ...staleSecond,
      scope: { ...staleSecond.scope, package: 'com.example.app' },
      metadata: { ...staleSecond.metadata, package: 'com.example.app' },
    };
    await expectRejects(
      h.adapter.openSession(
        { target: forgedTarget, session_id: 'sess-forged-pkg', expected_scope: forgedTarget.scope },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'scope_mismatch',
    );
    expect(h.adb.activeForwards.size).toBe(0);
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
    ].join('\n');
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      'u0_a1 4242 500 1000 500 0 0 S com.example.app',
    ].join('\n');
    const second = await h.adapter.listTargets(h.ctx);
    expect(second.map((target) => target.target_id)).toEqual(
      first.slice(0, 1).map((target) => target.target_id),
    );
    await expectRejects(
      h.adapter.openSession(
        { target: staleSecond, session_id: 'sess-stale-pkg', expected_scope: staleSecond.scope },
        h.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'attach_failed',
    );
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('invalidates cached unrestricted discovery immediately when the blacklist changes', async () => {
    const h = makeHarness({ config: makeConfig({ packages: [] }) });
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_5555',
    ].join('\n');
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      'u0_a1 4242 500 1000 500 0 0 S com.example.app',
      'u0_a2 5555 500 1000 500 0 0 S com.example.second',
    ].join('\n');
    h.adb.jsonBySocket.set('webview_devtools_remote_5555', [
      { id: 'page-2', type: 'page', title: 'Second', url: `${ORIGIN}/second` },
    ]);
    const before = await h.adapter.listTargets(h.ctx);
    expect(before).toHaveLength(2);
    runtimeSafetyFor(h.config).replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: [], blacklist: ['com.example.second'] },
        web: { whitelist: [ORIGIN], blacklist: [] },
        ios: { whitelist: [], blacklist: [] },
      },
    });
    // 不推进时钟：缓存未过 TTL，但黑名单变化必须让新发现立即剔除对应包。
    const after = await h.adapter.listTargets(h.ctx);
    expect(after.map((target) => target.scope.package)).toEqual(['com.example.app']);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('invalidates cached discovery status when allowed_origins narrows or widens', async () => {
    const secondOrigin = 'https://second.example.com';
    const h = makeHarness({
      config: makeConfig({ packages: [], origins: [ORIGIN, secondOrigin] }),
    });
    h.adb.unixOutput = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_5555',
    ].join('\n');
    h.adb.psOutput = [
      'USER PID PPID VSZ RSS WCHAN ADDR S NAME',
      'u0_a1 4242 500 1000 500 0 0 S com.example.app',
      'u0_a2 5555 500 1000 500 0 0 S com.example.second',
    ].join('\n');
    h.adb.jsonBySocket.set('webview_devtools_remote_5555', [
      { id: 'page-2', type: 'page', title: 'Second', url: `${secondOrigin}/page` },
    ]);
    const first = await h.adapter.listTargets(h.ctx);
    expect(first.map((target) => target.status)).toEqual(['ready', 'ready']);

    runtimeSafetyFor(h.config).replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: [], blacklist: [] },
        web: { whitelist: [ORIGIN], blacklist: [] },
        ios: { whitelist: [], blacklist: [] },
      },
    });
    const narrowed = await h.adapter.listTargets(h.ctx);
    expect(narrowed.map((target) => target.status)).toEqual(['ready', 'unauthorized']);
    expect(narrowed[1]?.unavailable_reason?.details?.reason).toBe('origin_not_allowed');

    runtimeSafetyFor(h.config).replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: [], blacklist: [] },
        web: { whitelist: [ORIGIN, secondOrigin], blacklist: [] },
        ios: { whitelist: [], blacklist: [] },
      },
    });
    const widened = await h.adapter.listTargets(h.ctx);
    expect(widened.map((target) => target.status)).toEqual(['ready', 'ready']);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('returns no targets without devices or allowed packages and rejects when adb devices fails', async () => {
    const noDevice = makeHarness();
    noDevice.adb.devicesOutput = 'List of devices attached\n\n';
    expect(await noDevice.adapter.listTargets(noDevice.ctx)).toEqual([]);
    expect(noDevice.adb.forwardAdds).toHaveLength(0);

    const unauthorized = makeHarness();
    unauthorized.adb.devicesOutput = `List of devices attached\n${SERIAL}\tunauthorized\n`;
    expect(await unauthorized.adapter.listTargets(unauthorized.ctx)).toEqual([]);

    const noPackages = makeHarness({ config: makeConfig({ packages: [] }) });
    // 白名单为空=无限制；该 fixture 未提供 ps 进程映射，socket 无法归属到包，
    // 因此不返回目标，也不会退回到逐包 pidof 查询。
    expect((await noPackages.adapter.probe(noPackages.ctx)).available).toBe(true);
    expect(await noPackages.adapter.listTargets(noPackages.ctx)).toEqual([]);
    expect(noPackages.adb.commands.some((c) => c.args.includes('pidof'))).toBe(false);

    const failed = makeHarness();
    failed.adb.devicesFail = true;
    await expectRejects(failed.adapter.listTargets(failed.ctx), 'ADAPTER_UNAVAILABLE', 'adb_unavailable');
  });

  it('respects cancellation during discovery', async () => {
    const h = makeHarness();
    const { ctx, controller } = h.makeCtx();
    controller.abort();
    await expectRejects(h.adapter.listTargets(ctx), 'CANCELLED');
    await expectRejects(h.adapter.probe(ctx), 'CANCELLED');
  });
});

// ---------------------------------------------------------------------------
// session lifecycle
// ---------------------------------------------------------------------------

describe('session lifecycle', () => {
  it('opens a loopback CDP session, enables domains, and cleans up ws + forward on close', async () => {
    const h = makeHarness();
    const { target, adapterSession, ctx } = await h.openSession('sess-1');
    expect(adapterSession).toMatchObject({
      adapter_id: WEBVIEW_CDP_ADAPTER_ID,
      target_id: target.target_id,
      session_id: 'sess-1',
      kind: 'webview',
    });
    expect(adapterSession.opaque).toBeTypeOf('object');
    expect(h.server.transports).toHaveLength(1);
    const transport = h.server.lastTransport();
    const sessionPort = h.adb.forwardAdds[h.adb.forwardAdds.length - 1]!;
    expect(transport.options.url).toBe(`ws://127.0.0.1:${sessionPort}/devtools/page/page-1`);
    expect(isLoopbackCdpUrl(transport.options.url)).toBe(true);
    // The remote webSocketDebuggerUrl supplied by /json/list is ignored.
    expect(transport.options.url).not.toContain('10.0.0.9');
    expect(transport.options.signal).toBeInstanceOf(AbortSignal);
    expect(transport.methods().slice(0, 6)).toEqual([
      'Page.enable',
      'Runtime.enable',
      'DOM.enable',
      'Network.enable',
      'Performance.enable',
      'Fetch.enable',
    ]);
    expect(transport.methods()).toContain('Page.getFrameTree');
    const fetchEnable = transport.received.find((m) => m.method === 'Fetch.enable')!;
    expect(fetchEnable.params).toEqual({
      patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
    });
    expect(await h.adapter.getCapabilities(adapterSession, ctx)).toEqual(
      [...WEBVIEW_CDP_CAPABILITIES].sort(),
    );
    // Discovery forward was removed; the session forward stays registered.
    expect(h.adb.forwardAdds).toHaveLength(2);
    expect(h.adb.forwardRemoves).toEqual([h.adb.forwardAdds[0]]);
    expect(h.adb.activeForwards.has(sessionPort)).toBe(true);
    // Closing removes the session forward and closes the socket; repeated close is a no-op.
    await h.adapter.closeSession(adapterSession, 'idle_timeout', ctx);
    expect(transport.closed).toBe(true);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    expect(await h.adapter.getCapabilities(adapterSession, ctx)).toEqual([]);
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health.available).toBe(true);
    expect(health.connected).toBe(false);
    const removals = h.adb.forwardRemoves.length;
    await h.adapter.closeSession(adapterSession, 'gone', ctx);
    expect(h.adb.forwardRemoves).toHaveLength(removals);
    await expectRejects(
      h.adapter.capture(
        {
          session_id: 'sess-1',
          epoch: EPOCH,
          seq: 1,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
    );
  });

  it('re-discovers a target whose <=5s record expired before attach, then keeps only the session forward', async () => {
    const h = makeHarness();
    const target = await h.readyTarget();
    expect(h.adb.forwardAdds).toHaveLength(1);
    expect(h.adb.forwardRemoves).toEqual([h.adb.forwardAdds[0]]);
    await h.clock.advanceAsync(5_001);
    const { adapterSession } = await h.openSession('sess-1', target);
    expect(h.server.transports).toHaveLength(1);
    // refresh add/remove + session add
    expect(h.adb.forwardAdds).toHaveLength(3);
    expect(h.adb.forwardRemoves).toEqual([h.adb.forwardAdds[0], h.adb.forwardAdds[1]]);
    expect(h.adb.activeForwards.size).toBe(1);
    expect(h.adb.activeForwards.has(h.adb.forwardAdds[2]!)).toBe(true);
    await h.adapter.closeSession(adapterSession, 'dispose', h.ctx);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
  });

  it('rejects unauthorized/unavailable targets, disallowed packages and scope mismatches before opening anything', async () => {
    const h = makeHarness();
    const ready = await h.readyTarget();
    const forwardCount = h.adb.forwardAdds.length;
    const base = {
      target_id: 't',
      kind: 'webview' as const,
      transport: 'cdp' as const,
      capabilities: [],
      scope: { package: PKG, serial: SERIAL },
    };
    await expectRejects(
      h.adapter.openSession(
        {
          target: {
            ...base,
            status: 'unavailable',
            unavailable_reason: {
              code: 'WEBVIEW_CDP_UNAVAILABLE',
              message: 'x',
              retryable: true,
              details: { reason: 'socket_not_found' },
            },
          },
          session_id: 's1',
          expected_scope: base.scope,
        },
        h.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'socket_not_found',
    );
    await expectRejects(
      h.adapter.openSession(
        {
          target: {
            ...base,
            status: 'unauthorized',
            unavailable_reason: {
              code: 'PERMISSION_DENIED',
              message: 'x',
              retryable: false,
              details: { reason: 'origin_not_allowed' },
            },
          },
          session_id: 's2',
          expected_scope: base.scope,
        },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'origin_not_allowed',
    );
    await expectRejects(
      h.adapter.openSession(
        {
          target: { ...ready, scope: { package: 'com.evil.app', serial: SERIAL } },
          session_id: 's3',
          expected_scope: { package: 'com.evil.app', serial: SERIAL },
        },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'package_not_allowed',
    );
    await expectRejects(
      h.adapter.openSession(
        {
          target: ready,
          session_id: 's4',
          expected_scope: { package: 'com.other.app' },
        },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'scope_mismatch',
    );
    expect(h.server.transports).toHaveLength(0);
    expect(h.adb.forwardAdds).toHaveLength(forwardCount);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('degrades navigate (not declared) when Fetch interception cannot be enabled', async () => {
    const h = makeHarness({ setupServer: (server) => server.failureOnEnable.add('Fetch') });
    const { adapterSession, ctx } = await h.openSession();
    const caps = await h.adapter.getCapabilities(adapterSession, ctx);
    expect(caps).not.toContain('navigate');
    expect(caps).toContain('with_origin');
    expect(caps).toEqual(
      expect.arrayContaining([
        'webview_cdp',
        'screenshot',
        'ui_tree',
        'input',
        'gesture',
        'metrics',
        'perf_metrics',
        'aria',
      ]),
    );
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health).toMatchObject({
      available: true,
      connected: true,
      detail: 'degraded',
      degraded_capabilities: ['navigate'],
    });
    const outcome = await h.adapter.act(
      h.makeCommand('navigate', {
        params: { url: `${ORIGIN}/page` },
        expected_geometry_digest: 'sha256:whatever',
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'navigate_unavailable' } },
    });
    expect(h.server.lastTransport().methods()).not.toContain('Page.navigate');
  });

  it('degrades metrics/perf_metrics when Performance is unavailable and never throws from metrics', async () => {
    const h = makeHarness({ setupServer: (server) => server.failureOnEnable.add('Performance') });
    const { adapterSession, ctx } = await h.openSession();
    const caps = await h.adapter.getCapabilities(adapterSession, ctx);
    expect(caps).not.toContain('metrics');
    expect(caps).not.toContain('perf_metrics');
    expect(caps).toContain('navigate');
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health.degraded_capabilities).toEqual(expect.arrayContaining(['metrics', 'perf_metrics']));
    expect(health.detail).toBe('degraded');
    const batch = await h.adapter.metrics(
      { session_id: 'sess-1', epoch: EPOCH, scope: 'target', window_ms: 1_000 },
      ctx,
    );
    expect(batch.items).toEqual([]);
    expect(batch.unavailable).toEqual(
      expect.arrayContaining([
        'page.js_heap_used_bytes',
        'page.layout_count',
        'page.script_duration_ms',
        'page.task_duration_ms',
      ]),
    );
    expect(h.server.lastTransport().methods()).not.toContain('Performance.getMetrics');
    expect(batch.captured_at_ms).toBe(h.clock.wall_now_ms());
  });

  it('fails attach with attach_failed and cleans ws + forward when a required domain cannot be enabled', async () => {
    const h = makeHarness({ setupServer: (server) => server.failureOnEnable.add('Runtime') });
    const target = await h.readyTarget();
    await expectRejects(
      h.adapter.openSession({ target, session_id: 'sess-1', expected_scope: target.scope }, h.ctx),
      'WEBVIEW_CDP_UNAVAILABLE',
      'attach_failed',
    );
    expect(h.server.lastTransport().closed).toBe(true);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(
      await h.adapter.health(
        {
          adapter_id: h.adapter.adapter_id,
          target_id: target.target_id,
          session_id: 'sess-1',
          kind: 'webview',
          opaque: {},
        },
        h.ctx,
      ),
    ).toMatchObject({
      available: false,
      connected: false,
      detail: 'session_not_found',
    });
  });

  it('refuses a main-frame origin that became disallowed before attach and cleans up', async () => {
    const h = makeHarness();
    const target = await h.readyTarget();
    h.frames[0]!.url = 'https://evil.example/landing';
    await expectRejects(
      h.adapter.openSession({ target, session_id: 'sess-1', expected_scope: target.scope }, h.ctx),
      'PERMISSION_DENIED',
      'origin_not_allowed',
    );
    expect(h.server.lastTransport().closed).toBe(true);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
  });

  it('cancels an in-flight attach, closing the transport and removing the owned forward', async () => {
    const h = makeHarness({ setupServer: (server) => server.hangMethods.add('Page.enable') });
    const target = await h.readyTarget();
    const { ctx, controller } = h.makeCtx();
    const pending = h.adapter.openSession(
      { target, session_id: 'sess-cancel', expected_scope: target.scope },
      ctx,
    );
    await flush(10);
    expect(h.server.transports).toHaveLength(1);
    controller.abort();
    await expectRejects(pending, 'CANCELLED', 'cancelled');
    await flush(8);
    expect(h.server.lastTransport().closed).toBe(true);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('keeps Network.enable failures non-fatal while still declaring the full baseline', async () => {
    const h = makeHarness({ setupServer: (server) => server.failureOnEnable.add('Network') });
    const { adapterSession, ctx } = await h.openSession();
    expect(await h.adapter.getCapabilities(adapterSession, ctx)).toEqual(
      [...WEBVIEW_CDP_CAPABILITIES].sort(),
    );
    await h.adapter.closeSession(adapterSession, 'dispose', ctx);
  });

  it('closes only the selected session and leaves another session, its socket and its forward intact', async () => {
    const h = makeHarness();
    const first = await h.openSession('sess-a');
    const second = await h.openSession('sess-b');
    expect(h.server.transports).toHaveLength(2);
    expect(h.adb.activeForwards.size).toBe(2);
    await h.adapter.closeSession(first.adapterSession, 'idle_timeout', first.ctx);
    expect(h.server.transports[0]!.closed).toBe(true);
    expect(h.server.transports[1]!.closed).toBe(false);
    expect(h.adb.activeForwards.size).toBe(1);
    const health = await h.adapter.health(second.adapterSession, second.ctx);
    expect(health).toMatchObject({ available: true, connected: true });
    const batch = await h.adapter.metrics(
      { session_id: 'sess-b', epoch: EPOCH, scope: 'target', window_ms: 1_000 },
      second.ctx,
    );
    expect(batch.items.length).toBeGreaterThan(0);
    await h.adapter.closeSession(second.adapterSession, 'idle_timeout', second.ctx);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
  });
});

// ---------------------------------------------------------------------------
// capture: structure, screenshot, pairing proof and coordinates
// ---------------------------------------------------------------------------

describe('capture', () => {
  it('returns a verified cdp-dom-recheck pair with a PNG, cdp-dom structure and coordinate model', async () => {
    const h = makeHarness();
    const { adapterSession, ctx } = await h.openSession('sess-1');
    const capture = await h.capture(1);
    expect(capture.session_id).toBe('sess-1');
    expect(capture.epoch).toBe(EPOCH);
    expect(capture.seq).toBe(1);
    expect(capture.pair.kind).toBe('verified');
    if (capture.pair.kind !== 'verified') throw new Error('expected verified pair');
    const proof = capture.pair;
    expect(proof.verifier).toBe('cdp-dom-recheck');
    expect(proof.pre_token).toBe(proof.post_token);
    expect(proof.pre_token.length).toBeGreaterThan(10);
    expect(proof.pre_raw_fingerprint).toBe(proof.post_raw_fingerprint);
    expect(proof.post_raw_fingerprint).toBe(proof.delivered_raw_fingerprint);
    expect(proof.span_ms).toBe(0);
    expect(proof.span_ms).toBeLessThanOrEqual(h.config.frame.pair_max_span_ms);
    expect(proof.captured_at_mono_ms).toBe(h.clock.mono_now_ms());
    const redactor = new Redactor({
      policyVersion: h.config.derived.redaction_policy_version,
      patterns: h.config.safety.sensitive_patterns.map((p) => ({ ...p })),
    });
    expect(capture.structure).not.toBeNull();
    const structure = capture.structure!;
    expect(redactor.rawFingerprint(structure)).toBe(proof.delivered_raw_fingerprint);
    expect(structure.raw_sha256).toBe(proof.delivered_raw_fingerprint);
    expect(structure.backend).toBe('cdp-dom');
    expect(structure.capture_seq).toBe(1);
    expect(structure.nodes.map((node) => node.node_id)).toEqual([
      'f0-1',
      'f0-2',
      'f0-3',
      'f0-4',
      'f0-5',
      'f1-1',
    ]);
    expect(structure.nodes[5]).toMatchObject({
      parent_id: 'f0-5',
      frame_path: ['main', 'iframe-0'],
      bounds: { x: 16, y: 28, w: 40, h: 16 },
      clickable: true,
      visible: true,
    });
    expect(structure.frames.map((frame) => frame.frame_path)).toEqual([['main'], ['main', 'iframe-0']]);
    expect(structure.facts).toMatchObject({
      foreground_app: PKG,
      url: `${ORIGIN}/home?token=secret-value`,
      orientation: 0,
      device_pixel_ratio: 2,
    });
    // The raw structure may hold the URL for internal matching, but no form value is ever exposed as text.
    for (const node of structure.nodes) {
      if (node.role === 'textbox') expect(node.text).toBeUndefined();
    }
    const image = capture.image!;
    expect(image.mime).toBe('image/png');
    expect(image.width).toBe(200);
    expect(image.height).toBe(400);
    expect(image.capture_seq).toBe(1);
    expect(image.captured_at_mono_ms).toBe(capture.captured_at_mono_ms);
    expect(image.space).toEqual(capture.coordinate_model.capture_space);
    expect(image.sha256).toBe(`sha256:${sha256Hex(image.bytes)}`);
    expect(image.bytes[0]).toBe(0x89);
    expect(image.bytes[1]).toBe(0x50);
    const model = capture.coordinate_model;
    expect(model.epoch).toBe(EPOCH);
    expect(model.frame_path).toEqual(['main']);
    expect(model.capture_space).toMatchObject({
      space_id: 'cdp.viewport_device_px',
      unit: 'px',
      origin: 'top_left',
      width: 200,
      height: 400,
      device_pixel_ratio: 2,
      rotation: 0,
      epoch: EPOCH,
    });
    expect(model.local_space).toEqual({ space_id: 'cdp.frame_css_px', unit: 'px', frame_path: ['main'] });
    expect(model.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    expect(model.capture_to_local).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(model.action_spaces).toHaveLength(1);
    expect(model.action_spaces[0]).toMatchObject({
      name: 'cdp.input',
      space_id: 'cdp.viewport_css',
      bounds: { width: 100, height: 200 },
    });
    expect(model.action_spaces[0]!.capture_to_action).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(model.capture_space.geometry_digest).toBe(model.geometry_digest);
    expect(capture.diagnostics).toEqual({ adapter_ms: 0, attempts: 1, pair_retries: 0 });
    // Three full serializations per frame (pre / delivered / recheck) and exactly one screenshot.
    expect(h.server.serialCalls.filter((call) => call.full)).toHaveLength(6);
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(1);
    const shotCall = h.server.sent.find((m) => m.method === 'Page.captureScreenshot')!;
    expect(shotCall.params).toEqual({ format: 'png', captureBeyondViewport: false, fromSurface: true });

    // Per-frame coordinate models: child local (3,4) maps to capture (16,28), matching the snapshot bounds.
    const mainModel = await h.adapter.getCoordinateModel(adapterSession, ['main'], ctx);
    expect(mainModel.model_id).toBe(model.model_id);
    expect(mainModel.geometry_digest).toBe(model.geometry_digest);
    const childModel = await h.adapter.getCoordinateModel(adapterSession, ['main', 'iframe-0'], ctx);
    expect(childModel.frame_path).toEqual(['main', 'iframe-0']);
    expect(childModel.geometry_digest).toBe(model.geometry_digest);
    expect(childModel.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 20 });
    expect(childModel.model_id).not.toBe(model.model_id);
    expect(childModel.capture_space.width).toBe(200);
    expect(applyAffine(childModel.local_to_capture, 3, 4)).toEqual({ x: 16, y: 28 });
    await expectRejects(
      h.adapter.getCoordinateModel(adapterSession, ['main', 'iframe-9'], ctx),
      'COORDINATE_UNAVAILABLE',
      'frame_not_found',
    );

    // A second capture keeps capture_seq, remains verified and deduplicates its source requests.
    const second = await h.capture(2);
    expect(second.seq).toBe(2);
    expect(second.structure!.capture_seq).toBe(2);
    expect(second.image!.capture_seq).toBe(2);
    expect(second.pair.kind).toBe('verified');
    expect(second.pair).toMatchObject({ verifier: 'cdp-dom-recheck', span_ms: 0, captured_at_mono_ms: 0 });
    expect(second.structure!.raw_sha256).toBe(structure.raw_sha256 + '');
    expect(second.coordinate_model.geometry_digest).toBe(model.geometry_digest);
  });

  it('regenerates the pair token after a navigation event and rejects token_changed when every attempt is disturbed', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    let step = 0;
    h.server.onScreenshot = () => {
      step += 1;
      h.frames[0]!.url = `${ORIGIN}/home?token=secret-value&step=${step}`;
    };
    const capture = await h.capture(1);
    expect(capture.pair).toEqual({ kind: 'unverified', reason: 'token_changed' });
    expect(capture.structure!.capture_seq).toBe(1);
    expect(capture.image!.capture_seq).toBe(1);
    expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(2);
    // Two frames × three reads × two attempts.
    expect(h.server.serialCalls.filter((call) => call.full)).toHaveLength(12);
  });

  it('reports hash_changed when post-recheck DOM differs while tokens stay identical', async () => {
    const h = makeHarness({ frames: [{ ...mainFrame(), iframes: [] }] });
    await h.openSession('sess-1');
    let fullCalls = 0;
    h.server.onEvaluate = ({ full }) => {
      if (!full) return;
      fullCalls += 1;
      if (fullCalls % 3 === 0) {
        const button = h.frames[0]!.nodes![1]!;
        button.name = `提交-${fullCalls}`;
        button.text = `提交-${fullCalls}`;
      }
    };
    const capture = await h.capture(1);
    expect(capture.pair).toEqual({ kind: 'unverified', reason: 'hash_changed' });
    expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    // Delivered structure comes from attempt 2's post-screenshot read (before that attempt's recheck mutation).
    expect(capture.structure!.nodes[1]!.name).toBe('提交-3');
    expect(capture.structure!.truncated).toBeUndefined();
  });

  it('reports span_exceeded when capture takes longer than frame.pair_max_span_ms', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    h.server.onScreenshot = () => {
      h.clock.advance(1_600);
    };
    const capture = await h.capture(1);
    expect(capture.pair).toEqual({ kind: 'unverified', reason: 'span_exceeded' });
    expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(capture.captured_at_mono_ms).toBe(h.clock.mono_now_ms());
  });

  it('succeeds on the second attempt after a transient navigation, reporting attempts=2', async () => {
    const h = makeHarness({ frames: [{ ...mainFrame(), iframes: [] }] });
    await h.openSession('sess-1');
    let changed = false;
    h.server.onScreenshot = () => {
      if (changed) return;
      changed = true;
      h.frames[0]!.url = `${ORIGIN}/home?token=secret-value&retry=1`;
    };
    const capture = await h.capture(1);
    expect(capture.pair.kind).toBe('verified');
    expect(capture.diagnostics).toMatchObject({ attempts: 2, pair_retries: 1 });
    expect(capture.pair).toMatchObject({ verifier: 'cdp-dom-recheck', span_ms: 0 });
    expect(capture.structure!.facts.url).toContain('retry=1');
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(2);
  });

  it('never claims a verified pair for a truncated structure', async () => {
    const h = makeHarness({ frames: [{ ...mainFrame(), iframes: [], truncated: true }] });
    await h.openSession('sess-1');
    const capture = await h.capture(1);
    expect(capture.structure!.truncated).toEqual({ nodes: true });
    expect(capture.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(capture.diagnostics).toMatchObject({ attempts: 1, pair_retries: 0 });
    expect(capture.image).not.toBeNull();
  });

  it('withholds the action space when screenshot pixels contradict CSS×DPR and fails point input closed', async () => {
    const h = makeHarness({ frames: [{ ...mainFrame(), iframes: [] }] });
    h.server.screenshotDimsOverride = { width: 203, height: 400 };
    const { adapterSession, ctx } = await h.openSession('sess-1');
    const capture = await h.capture(1);
    expect(capture.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(capture.image).toMatchObject({ width: 203, height: 400 });
    expect(capture.coordinate_model.capture_space).toMatchObject({
      width: 203,
      height: 400,
      device_pixel_ratio: 2,
    });
    expect(capture.coordinate_model.action_spaces).toEqual([]);
    expect(capture.coordinate_model.local_to_capture.a).toBeCloseTo(2.03, 10);
    // Snapshot bounds use the actual capture pixel scale (CSS 10px → 20.3 → rounded to quarter grid).
    expect(capture.structure!.nodes[1]!.bounds.x).toBe(20.25);
    const model = await h.adapter.getCoordinateModel(adapterSession, ['main'], ctx);
    expect(model.action_spaces).toEqual([]);
    const outcome = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x: 100, y: 200, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: capture.coordinate_model.geometry_digest,
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'capture_scale_mismatch' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('supports structure-only, image-only and pair=false capture requests without overstating proof', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    const structureOnly = await h.capture(1, { image: false, structure: true, pair: false });
    expect(structureOnly.image).toBeNull();
    expect(structureOnly.structure!.capture_seq).toBe(1);
    expect(structureOnly.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(structureOnly.coordinate_model.capture_space).toMatchObject({ width: 200, height: 400 });
    expect(structureOnly.coordinate_model.action_spaces).toHaveLength(1);
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(0);

    const imageOnly = await h.capture(2, { image: true, structure: false, pair: false });
    expect(imageOnly.structure).toBeNull();
    expect(imageOnly.image).toMatchObject({ capture_seq: 2, width: 200, height: 400 });
    expect(imageOnly.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(1);

    const dynamic = await h.capture(3, { image: true, structure: true, pair: false });
    expect(dynamic.structure!.capture_seq).toBe(3);
    expect(dynamic.image!.capture_seq).toBe(3);
    // Both media were requested, so the adapter still returns a verified pair when checks pass.
    expect(dynamic.pair.kind).toBe('verified');
    await expectRejects(
      h.capture(4, { image: false, structure: false, pair: false }),
      'INVALID_ARGUMENT',
      'empty_capture_need',
    );
  });

  it('rejects capture after a transport drop with WEBVIEW_CDP_UNAVAILABLE and releases the session forward', async () => {
    const h = makeHarness();
    const { adapterSession, ctx } = await h.openSession('sess-1');
    const transport = h.server.lastTransport();
    h.server.hangMethods.add('Page.captureScreenshot');
    const pending = h.capture(1);
    await flush(30);
    expect(transport.received.some((m) => m.method === 'Page.captureScreenshot')).toBe(true);
    transport.drop();
    await expectRejects(pending, 'WEBVIEW_CDP_UNAVAILABLE');
    await flush(10);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health).toMatchObject({ available: true, connected: false });
    expect(health.degraded_capabilities).toEqual(
      expect.arrayContaining(['webview_cdp', 'screenshot', 'ui_tree', 'navigate', 'input', 'frame_tree']),
    );
    expect(await h.adapter.getCapabilities(adapterSession, ctx)).toEqual([]);
    await expectRejects(h.capture(2), 'WEBVIEW_CDP_UNAVAILABLE');
  });

  it('honours cancellation before and during capture without tearing down the session', async () => {
    const h = makeHarness({ frames: [{ ...mainFrame(), iframes: [] }] });
    const { adapterSession, ctx } = await h.openSession('sess-1');
    const aborted = h.makeCtx();
    aborted.controller.abort();
    await expectRejects(
      h.adapter.capture(
        {
          session_id: 'sess-1',
          epoch: EPOCH,
          seq: 1,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        aborted.ctx,
      ),
      'CANCELLED',
    );

    h.server.hangMethods.add('Page.captureScreenshot');
    const inFlight = h.makeCtx();
    const pending = h.adapter.capture(
      {
        session_id: 'sess-1',
        epoch: EPOCH,
        seq: 2,
        need: { image: true, structure: true, pair: true },
        quiet_ms: 0,
      },
      inFlight.ctx,
    );
    await flush(30);
    inFlight.controller.abort();
    await expectRejects(pending, 'CANCELLED');
    // The cancellation aborted only this capture's pending request; the socket/session still work.
    expect(h.server.lastTransport().closed).toBe(false);
    h.server.hangMethods.delete('Page.captureScreenshot');
    const capture = await h.capture(3);
    expect(capture.pair.kind).toBe('verified');
    await h.adapter.closeSession(adapterSession, 'dispose', ctx);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('rejects capture for an unknown session', async () => {
    const h = makeHarness();
    await expectRejects(
      h.adapter.capture(
        {
          session_id: 'missing',
          epoch: EPOCH,
          seq: 1,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        h.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'session_not_found',
    );
  });

  it('feeds the core Redactor with a consistent safe tree, raw fingerprint and image', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    const capture = await h.capture(1);
    const redactor = new Redactor({
      policyVersion: h.config.derived.redaction_policy_version,
      patterns: h.config.safety.sensitive_patterns.map((entry) => ({ ...entry })),
    });
    const result = redactor.redactCapture(capture, []);
    expect(result.safeTree).not.toBeNull();
    expect(result.safeTree!.backend).toBe('cdp-dom');
    expect(result.treeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.rawFingerprint).toBe(capture.structure!.raw_sha256);
    expect(result.rawFingerprint).toBe(
      capture.pair.kind === 'verified' ? capture.pair.delivered_raw_fingerprint : null,
    );
    expect(result.safeTree!.nodes[3]).toMatchObject({ sensitive: true, role: 'textbox' });
    expect(result.safeTree!.nodes[5]).toMatchObject({ frame_path: ['main', 'iframe-0'], role: 'button' });
    // URL query values must already be masked in the safe tree.
    expect(JSON.stringify(result.safeTree)).not.toContain('secret-value');
    expect(JSON.stringify(result.safeTree)).not.toContain('child-secret');
    expect(result.safeImage).not.toBeNull();
    expect(result.safeImage).toMatchObject({ mime: 'image/jpeg', width: 200, height: 400 });
    expect(result.luma).not.toBeNull();
    expect(result.luma!.width).toBe(200);
    expect(result.luma!.geometryDigest).toBe(capture.coordinate_model.geometry_digest);
  });
});

// ---------------------------------------------------------------------------
// act: live geometry/locator checks and CDP input dispatch
// ---------------------------------------------------------------------------

const KNOWN_EVALUATIONS = new Set([
  STATIC_SERIALIZER_SOURCE,
  LIGHTWEIGHT_PROBE_SOURCE,
  CARET_TO_END_SOURCE,
  '1',
]);

function expectOnlyStaticEvaluations(h: Harness): void {
  for (const message of h.server.sent) {
    if (message.method !== 'Runtime.evaluate') continue;
    expect(typeof message.params.expression).toBe('string');
    expect(KNOWN_EVALUATIONS.has(message.params.expression as string)).toBe(true);
  }
}

async function openedCaptured(
  h: Harness,
  seq = 1,
): Promise<{
  capture: RawCapture;
  adapterSession: AdapterSession;
  ctx: OperationContext;
  transport: FakeCdpTransport;
}> {
  const { adapterSession, ctx } = await h.openSession('sess-1');
  const capture = await h.capture(seq);
  return { capture, adapterSession, ctx, transport: h.server.lastTransport() };
}

describe('act: click and swipe', () => {
  it('clicks a snapshot element at the live viewport CSS center and supports right-button double-click', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const submit = capture.structure!.nodes[1]!;
    h.server.inputEvents.length = 0;
    const outcome = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(outcome).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1, space: 'cdp.input' } });
    expect(h.server.inputEvents).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 30, y: 27.5, button: 'left', buttons: 1, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 30, y: 27.5, button: 'left', buttons: 0, clickCount: 1 },
      },
    ]);
    expectOnlyStaticEvaluations(h);

    h.server.inputEvents.length = 0;
    const doubleRight = await h.adapter.act(
      clickCommandFor(h, capture, submit, { params: { button: 'right', count: 2 } }),
      ctx,
    );
    expect(doubleRight).toEqual({
      outcome: 'applied',
      detail: { button: 'right', count: 2, space: 'cdp.input' },
    });
    expect(
      h.server.inputEvents.map((event) => [
        event.params.type,
        event.params.button,
        event.params.buttons,
        event.params.clickCount,
      ]),
    ).toEqual([
      ['mousePressed', 'right', 2, 1],
      ['mouseReleased', 'right', 0, 1],
      ['mousePressed', 'right', 2, 2],
      ['mouseReleased', 'right', 0, 2],
    ]);
  });

  it('clicks a child-frame element using accumulated iframe offsets', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const childButton = capture.structure!.nodes[5]!;
    expect(childButton.frame_path).toEqual(['main', 'iframe-0']);
    h.server.inputEvents.length = 0;
    const outcome = await h.adapter.act(clickCommandFor(h, capture, childButton), ctx);
    expect(outcome.outcome).toBe('applied');
    // Child local (3,4) + iframe origin (5,10) + half of 20×8 => top CSS (18,18).
    expect(h.server.inputEvents.map((event) => [event.params.type, event.params.x, event.params.y])).toEqual([
      ['mousePressed', 18, 18],
      ['mouseReleased', 18, 18],
    ]);
    // Only the target frame needed full DOM serialization during the live re-check.
    expect(
      h.server.serialCalls.filter((call) => call.full && call.frameId === 'child-1').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('clicks a capture-space point through capture_to_action and rejects out-of-capture points', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.inputEvents.length = 0;
    const pointCommand = (x: number, y: number): ActionCommandDispatch =>
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x, y, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      });
    const applied = await h.adapter.act(pointCommand(100, 200), ctx);
    expect(applied).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1, space: 'cdp.input' } });
    expect(h.server.inputEvents.map((event) => [event.params.type, event.params.x, event.params.y])).toEqual([
      ['mousePressed', 50, 100],
      ['mouseReleased', 50, 100],
    ]);
    h.server.inputEvents.length = 0;
    const outside = await h.adapter.act(pointCommand(500, 10), ctx);
    expect(outside).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'point_out_of_bounds' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('fails closed before input on geometry change, moved/hidden/non-interactive/missing elements', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const submit = capture.structure!.nodes[1]!;
    h.server.inputEvents.length = 0;
    // Scroll change → geometry digest differs.
    h.frames[0]!.viewport.scrollY = 5;
    const stale = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(stale).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    h.frames[0]!.viewport.scrollY = 0;
    // Element moved in the live DOM without geometry change.
    const button = h.frames[0]!.nodes![1]!;
    button.rect = { x: 10, y: 120, w: 40, h: 15 };
    const moved = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(moved).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'bounds_changed' } },
    });
    // Hidden element.
    button.rect = { x: 10, y: 20, w: 40, h: 15 };
    button.styleVisible = false;
    const hidden = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(hidden).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_visible' } },
    });
    button.styleVisible = true;
    // No longer clickable.
    button.clickable = false;
    const notInteractive = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(notInteractive).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_interactive' } },
    });
    button.clickable = true;
    // Locator no longer resolves.
    const originalTestId = button.testId;
    delete button.testId;
    const missing = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(missing).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_found' } },
    });
    if (originalTestId !== undefined) button.testId = originalTestId;
    // Unknown expected geometry (e.g. no matching capture context) fails closed.
    const unknownGeometry = await h.adapter.act(
      clickCommandFor(h, capture, submit, { expected_geometry_digest: 'sha256:unknown' }),
      ctx,
    );
    expect(unknownGeometry).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'coordinate_model_missing' } },
    });
    // A different scope must not fall back to some other frame's node.
    const wrongFrame = await h.adapter.act(
      clickCommandFor(h, capture, submit, {
        target: {
          kind: 'element',
          locator: submit.locator!,
          frame_path: ['main', 'iframe-0'],
          bounds_capture: { ...submit.bounds },
        },
      }),
      ctx,
    );
    expect(wrongFrame).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_found' } },
    });
    // A point click on stale geometry also fails without dispatch.
    h.frames[0]!.viewport.scrollY = 2;
    const stalePoint = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x: 10, y: 10, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(stalePoint).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('swipes with mouse move/press/move steps/release and fails closed on stale geometry', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.inputEvents.length = 0;
    const swipeCommand = (
      from: { x: number; y: number },
      to: { x: number; y: number },
      duration = 300,
    ): ActionCommandDispatch =>
      h.makeCommand('swipe', {
        target: { kind: 'none' },
        params: { from, to, duration_ms: duration },
        expected_geometry_digest: readyDigest(capture),
      });
    const outcome = await h.adapter.act(swipeCommand({ x: 20, y: 40 }, { x: 60, y: 80 }, 300), ctx);
    expect(outcome).toEqual({
      outcome: 'applied',
      detail: { steps: 10, duration_ms: 300, space: 'cdp.input' },
    });
    const events = h.server.inputEvents;
    expect(events).toHaveLength(13);
    expect(events[0]).toEqual({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseMoved', x: 10, y: 20, button: 'none', buttons: 0 },
    });
    expect(events[1]!.params).toMatchObject({
      type: 'mousePressed',
      x: 10,
      y: 20,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    const moves = events.slice(2, 12);
    expect(
      moves.every(
        (event) =>
          event.params.type === 'mouseMoved' && event.params.buttons === 1 && event.params.button === 'left',
      ),
    ).toBe(true);
    expect(moves[0]!.params).toMatchObject({ x: 12, y: 22 });
    expect(moves[9]!.params).toMatchObject({ x: 30, y: 40 });
    expect(events[12]!.params).toMatchObject({
      type: 'mouseReleased',
      x: 30,
      y: 40,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    // Invalid params and out-of-capture endpoints never touch the page.
    h.server.inputEvents.length = 0;
    expect(await h.adapter.act(swipeCommand({ x: 20, y: 40 }, { x: 60, y: 80 }, 10), ctx)).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_swipe_params' } },
    });
    expect(await h.adapter.act(swipeCommand({ x: 500, y: 0 }, { x: 60, y: 80 }), ctx)).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'point_out_of_bounds' } },
    });
    h.frames[0]!.viewport.scrollY = 3;
    expect(await h.adapter.act(swipeCommand({ x: 20, y: 40 }, { x: 60, y: 80 }), ctx)).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('classifies a protocol rejection before any successful input command as not_applied and later failures as unknown', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const submit = capture.structure!.nodes[1]!;
    h.server.failures.push({
      method: 'Input.dispatchMouseEvent',
      when: (params) => params.type === 'mousePressed',
    });
    h.server.inputEvents.length = 0;
    const firstRejected = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(firstRejected).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'cdp_error' } },
    });
    h.server.failures.push({
      method: 'Input.dispatchMouseEvent',
      when: (params) => params.type === 'mouseReleased',
    });
    h.server.inputEvents.length = 0;
    const releaseRejected = await h.adapter.act(clickCommandFor(h, capture, submit), ctx);
    expect(releaseRejected.outcome).toBe('unknown');
    expect(releaseRejected).toMatchObject({
      error: {
        code: 'WEBVIEW_CDP_UNAVAILABLE',
        details: { reason: 'cdp_error', dispatch_state: 'possibly_delivered' },
      },
    });
    // Only the pressed event was accepted before the release was rejected.
    expect(h.server.inputEvents.map((event) => event.params.type)).toEqual(['mousePressed']);
  });
});

describe('act: input, set_text and key', () => {
  it('focuses an element with a click, moves the caret to the end and inserts Unicode via Input.insertText', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const username = capture.structure!.nodes[2]!;
    h.server.inputEvents.length = 0;
    const outcome = await h.adapter.act(
      h.makeCommand('input', {
        target: {
          kind: 'element',
          locator: username.locator!,
          frame_path: ['main'],
          bounds_capture: { ...username.bounds },
        },
        params: { text: 'hello 世界' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { text_length: 8 } });
    expect(h.server.inputEvents.map((event) => event.method)).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.insertText',
    ]);
    // Focus click at the username center: (20+60, 90+12) capture → CSS (40, 51).
    expect(h.server.inputEvents[0]!.params).toMatchObject({
      type: 'mousePressed',
      x: 40,
      y: 51,
      button: 'left',
      buttons: 1,
    });
    expect(h.server.inputEvents[2]!.params).toEqual({ text: 'hello 世界' });
    expect(
      h.server.sent.some(
        (m) => m.method === 'Runtime.evaluate' && m.params.expression === CARET_TO_END_SOURCE,
      ),
    ).toBe(true);
    expectOnlyStaticEvaluations(h);
    // Never an arbitrary script and never a DOM value write.
    expect(
      h.server.sent
        .filter((m) => m.method === 'Runtime.evaluate')
        .every((m) => KNOWN_EVALUATIONS.has(m.params.expression as string)),
    ).toBe(true);
  });

  it('inserts into the existing focus when input has no element target', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.inputEvents.length = 0;
    const outcome = await h.adapter.act(
      h.makeCommand('input', {
        target: { kind: 'focus', frame_path: ['main'], geometry_digest: readyDigest(capture) },
        params: { text: 'abc' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { text_length: 3 } });
    expect(h.server.inputEvents).toEqual([{ method: 'Input.insertText', params: { text: 'abc' } }]);
    const rejected = await h.adapter.act(
      h.makeCommand('input', {
        target: { kind: 'focus' },
        params: { text: '' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(rejected).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_text' } },
    });
  });

  it('reports INPUT_UNSUPPORTED without inserting text when focus/caret cannot be established', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const username = capture.structure!.nodes[2]!;
    h.server.caretOk = false;
    h.server.inputEvents.length = 0;
    const outcome = await h.adapter.act(
      h.makeCommand('input', {
        target: {
          kind: 'element',
          locator: username.locator!,
          frame_path: ['main'],
          bounds_capture: { ...username.bounds },
        },
        params: { text: 'x' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INPUT_UNSUPPORTED', details: { reason: 'focus_failed' } },
    });
    expect(h.server.inputEvents.some((event) => event.method === 'Input.insertText')).toBe(false);
  });

  it('replaces text using focus click, Ctrl+A and Input.insertText, and clears with Delete for an empty string', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const username = capture.structure!.nodes[2]!;
    const setText = (text: string): ActionCommandDispatch =>
      h.makeCommand('set_text', {
        target: {
          kind: 'element',
          locator: username.locator!,
          frame_path: ['main'],
          bounds_capture: { ...username.bounds },
        },
        params: { text },
        expected_geometry_digest: readyDigest(capture),
      });
    h.server.inputEvents.length = 0;
    const replaced = await h.adapter.act(setText('新名'), ctx);
    expect(replaced).toEqual({ outcome: 'applied', detail: { text_length: 2 } });
    expect(h.server.inputEvents.map((event) => event.method)).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.insertText',
    ]);
    expect(h.server.inputEvents[2]!.params).toMatchObject({
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: 2,
    });
    expect(h.server.inputEvents[3]!.params).toMatchObject({
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      modifiers: 2,
    });
    expect(h.server.inputEvents[3]!.params.text).toBeUndefined();
    expect(h.server.inputEvents[4]!.params).toEqual({ text: '新名' });

    h.server.inputEvents.length = 0;
    const cleared = await h.adapter.act(setText(''), ctx);
    expect(cleared).toEqual({ outcome: 'applied', detail: { text_length: 0, cleared: true } });
    expect(h.server.inputEvents.map((event) => event.method)).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
    ]);
    expect(h.server.inputEvents[4]!.params).toMatchObject({
      type: 'rawKeyDown',
      key: 'Delete',
      code: 'Delete',
      windowsVirtualKeyCode: 46,
    });
    expect(h.server.inputEvents[5]!.params).toMatchObject({ type: 'keyUp', key: 'Delete', code: 'Delete' });
    expect(h.server.inputEvents.some((event) => event.method === 'Input.insertText')).toBe(false);
  });

  it('rejects set_text on a non-inputable element and requires an element target', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const submit = capture.structure!.nodes[1]!;
    h.server.inputEvents.length = 0;
    const onButton = await h.adapter.act(
      h.makeCommand('set_text', {
        target: {
          kind: 'element',
          locator: submit.locator!,
          frame_path: ['main'],
          bounds_capture: { ...submit.bounds },
        },
        params: { text: 'x' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(onButton).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_interactive' } },
    });
    const pointTarget = await h.adapter.act(
      h.makeCommand('set_text', {
        target: { kind: 'point', locator: { type: 'point', x: 10, y: 10, space: 'capture_px' } },
        params: { text: 'x' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(pointTarget).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'set_text_requires_element' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('maps enter/tab/escape/delete onto Input.dispatchKeyEvent and rejects non-declared keys or missing policy', async () => {
    const h = makeHarness({ config: makeConfig({ allowSystemKeys: true }) });
    const { capture, ctx } = await openedCaptured(h);
    h.server.inputEvents.length = 0;
    const keyCommand = (key: string): ActionCommandDispatch =>
      h.makeCommand('key', {
        target: { kind: 'none' },
        params: { key },
        expected_geometry_digest: readyDigest(capture),
      });
    const enter = await h.adapter.act(keyCommand('enter'), ctx);
    expect(enter).toEqual({ outcome: 'applied', detail: { key: 'enter' } });
    expect(h.server.inputEvents[0]).toEqual({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: '\r',
      },
    });
    expect(h.server.inputEvents[1]).toEqual({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      },
    });
    for (const key of ['delete', 'tab', 'escape']) {
      const outcome = await h.adapter.act(keyCommand(key), ctx);
      expect(outcome).toEqual({ outcome: 'applied', detail: { key } });
    }
    expect(h.server.inputEvents).toHaveLength(8);
    expect(h.server.inputEvents[2]!.params).toMatchObject({
      type: 'keyDown',
      key: 'Delete',
      code: 'Delete',
      windowsVirtualKeyCode: 46,
    });
    expect(h.server.inputEvents[2]!.params.text).toBeUndefined();
    expect(h.server.inputEvents[4]!.params).toMatchObject({
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
    });
    expect(h.server.inputEvents[6]!.params).toMatchObject({
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    expect(await h.adapter.act(keyCommand('volume_up'), ctx)).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'key_not_supported' } },
    });
    expect(h.server.inputEvents).toHaveLength(8);
    h.frames[0]!.viewport.scrollY = 1;
    expect(await h.adapter.act(keyCommand('enter'), ctx)).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    expect(h.server.inputEvents).toHaveLength(8);

    const locked = makeHarness();
    const lockedRun = await openedCaptured(locked);
    locked.server.inputEvents.length = 0;
    const denied = await locked.adapter.act(
      locked.makeCommand('key', {
        target: { kind: 'none' },
        params: { key: 'enter' },
        expected_geometry_digest: readyDigest(lockedRun.capture),
      }),
      lockedRun.ctx,
    );
    expect(denied).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'system_keys_not_allowed' } },
    });
    expect(locked.server.inputEvents).toHaveLength(0);
    // 经工作台/auto_authorize 确认并热启用系统键后，适配器必须读取共享运行时
    // 策略而不是启动时的 config 快照；无需重启即可执行系统按键。
    const { customized: _customized, ...lockedPolicy } = runtimeSafetyFor(locked.config).snapshot();
    runtimeSafetyFor(locked.config).applyNormalized({ ...lockedPolicy, allow_system_keys: true });
    const hotEnabled = await locked.adapter.act(
      locked.makeCommand('key', {
        target: { kind: 'none' },
        params: { key: 'enter' },
        expected_geometry_digest: readyDigest(lockedRun.capture),
      }),
      lockedRun.ctx,
    );
    expect(hotEnabled).toMatchObject({ outcome: 'applied' });
    expect(locked.server.inputEvents.length).toBeGreaterThan(0);
  });

  it('maps a rejected Insert.insertText protocol error to INPUT_UNSUPPORTED and a disconnect after send to unknown', async () => {
    const h = makeHarness();
    const { capture, ctx, transport } = await openedCaptured(h);
    h.server.failures.push({ method: 'Input.insertText' });
    h.server.inputEvents.length = 0;
    const rejected = await h.adapter.act(
      h.makeCommand('input', {
        target: { kind: 'focus' },
        params: { text: 'x' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(rejected).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INPUT_UNSUPPORTED', details: { reason: 'insert_failed' } },
    });

    h.server.hangMethods.add('Input.insertText');
    h.server.inputEvents.length = 0;
    const pending = h.adapter.act(
      h.makeCommand('input', {
        target: { kind: 'focus' },
        params: { text: 'y' },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    await flush(30);
    expect(h.server.sent.some((m) => m.method === 'Input.insertText')).toBe(true);
    transport.drop();
    const outcome = await pending;
    expect(outcome.outcome).toBe('unknown');
    expect(outcome).toMatchObject({
      error: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed' } },
    });
    await flush(8);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('returns CAPABILITY_UNSUPPORTED for home/back/launch/install/uninstall/switch_context without side effects', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.inputEvents.length = 0;
    h.server.sent.length = 0;
    for (const action of ['home', 'back', 'launch', 'install', 'uninstall', 'switch_context'] as const) {
      const outcome = await h.adapter.act(
        h.makeCommand(action, { expected_geometry_digest: readyDigest(capture) }),
        ctx,
      );
      expect(outcome).toMatchObject({
        outcome: 'not_applied',
        error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'action_not_supported', action } },
      });
    }
    expect(h.server.inputEvents).toHaveLength(0);
    expect(h.server.sent).toHaveLength(0);
    // A closed session is also rejected before any dispatch.
    const { adapterSession } = await h.openSession('sess-1');
    await h.adapter.closeSession(adapterSession, 'dispose', ctx);
    const closed = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x: 10, y: 10, space: 'capture_px' } },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(closed).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed' } },
    });
  });
});

describe('act: navigate and Fetch origin guard', () => {
  it('navigates to an allowed URL after continuing the Fetch-paused document request', async () => {
    const h = makeHarness();
    const { capture, ctx, transport } = await openedCaptured(h);
    h.server.navigateMode = 'fetch';
    h.server.sent.length = 0;
    const outcome = await h.adapter.act(
      h.makeCommand('navigate', {
        target: { kind: 'none' },
        params: { url: `${ORIGIN}/next?secret=query` },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { origin: ORIGIN, path: '/next' } });
    expect(JSON.stringify(outcome)).not.toContain('secret=query');
    const navigateCall = h.server.sent.find((m) => m.method === 'Page.navigate')!;
    expect(navigateCall.params).toEqual({ url: `${ORIGIN}/next?secret=query` });
    const continues = h.server.sent.filter((m) => m.method === 'Fetch.continueRequest');
    expect(continues).toHaveLength(1);
    expect(continues[0]!.params).toEqual({ requestId: 'req-init' });
    expect(h.server.sent.some((m) => m.method === 'Fetch.failRequest')).toBe(false);
    expect(transport.closed).toBe(false);
  });

  it('rejects disallowed origins, schemes, userinfo and about:blank before sending Page.navigate', async () => {
    const h = makeHarness();
    const { capture, ctx, transport } = await openedCaptured(h);
    h.server.navigateMode = 'immediate';
    h.server.sent.length = 0;
    const cases: Array<[string, string]> = [
      ['https://evil.example/path', 'origin_not_allowed'],
      ['http://app.example.com/path', 'origin_not_allowed'],
      ['file:///sdcard/a.html', 'scheme_not_allowed'],
      ['javascript:alert(1)', 'scheme_not_allowed'],
      ['data:text/html,hi', 'scheme_not_allowed'],
      ['about:blank', 'scheme_not_allowed'],
      ['https://user:pw@app.example.com/path', 'url_credentials_not_allowed'],
    ];
    for (const [url, reason] of cases) {
      const outcome = await h.adapter.act(
        h.makeCommand('navigate', {
          target: { kind: 'none' },
          params: { url },
          expected_geometry_digest: readyDigest(capture),
        }),
        ctx,
      );
      expect(outcome).toMatchObject({
        outcome: 'not_applied',
        error: { code: 'PERMISSION_DENIED', details: { reason } },
      });
    }
    h.server.sent.length = 0;
    // Invalid parameter type is rejected as INVALID_ARGUMENT too.
    const invalid = await h.adapter.act(
      h.makeCommand('navigate', {
        target: { kind: 'none' },
        params: { url: 42 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(invalid).toMatchObject({ outcome: 'not_applied', error: { code: 'INVALID_ARGUMENT' } });
    expect(h.server.sent.filter((m) => m.method === 'Page.navigate')).toHaveLength(0);
    expect(transport.methods()).not.toContain('Page.navigate');
  });

  it('blocks a redirect to a disallowed origin with Fetch.failRequest and reports navigation_blocked', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.navigateMode = 'redirect';
    h.server.navigateRedirectUrl = 'https://evil.example/steal?token=secret';
    h.server.sent.length = 0;
    const outcome = await h.adapter.act(
      h.makeCommand('navigate', {
        target: { kind: 'none' },
        params: { url: `${ORIGIN}/start` },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'navigation_blocked' } },
    });
    const continues = h.server.sent.filter((m) => m.method === 'Fetch.continueRequest');
    expect(continues.map((m) => m.params.requestId)).toEqual(['req-init']);
    const fails = h.server.sent.filter((m) => m.method === 'Fetch.failRequest');
    expect(fails.map((m) => m.params)).toEqual([
      { requestId: 'req-redirect', errorReason: 'BlockedByClient' },
    ]);
    expect(h.logger.entries.some((entry) => entry.event === 'webview_cdp.navigation_blocked')).toBe(true);
    expect(h.frames[0]!.url.startsWith(ORIGIN)).toBe(true);
  });

  it('fails closed on stale geometry before navigation and surfaces protocol errors', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.navigateMode = 'immediate';
    h.frames[0]!.viewport.scrollY = 7;
    h.server.sent.length = 0;
    const stale = await h.adapter.act(
      h.makeCommand('navigate', {
        target: { kind: 'none' },
        params: { url: `${ORIGIN}/next` },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(stale).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    expect(h.server.sent.some((m) => m.method === 'Page.navigate')).toBe(false);
    h.frames[0]!.viewport.scrollY = 0;
    h.server.failures.push({ method: 'Page.navigate' });
    const rejected = await h.adapter.act(
      h.makeCommand('navigate', {
        target: { kind: 'none' },
        params: { url: `${ORIGIN}/next` },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(rejected).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'cdp_error' } },
    });
  });
});

describe('act: optional ADB touch fallback', () => {
  const WINDOW_XML =
    '<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2400]">' +
    '<node class="android.webkit.WebView" package="com.example.app" bounds="[100,200][500,1000]" /></node></hierarchy>';

  async function mismatchedCaptureHarness(allowFallback: boolean): Promise<Harness> {
    const h = makeHarness({
      config: makeConfig({ allowFallback }),
      frames: [{ ...mainFrame(), iframes: [] }],
    });
    h.server.screenshotDimsOverride = { width: 203, height: 400 };
    h.adb.dumpXml = WINDOW_XML;
    return h;
  }

  it('uses the unique WebView window rect to tap via ADB when CDP action spaces are unavailable', async () => {
    const h = await mismatchedCaptureHarness(true);
    const { capture, ctx } = await openedCaptured(h);
    expect(capture.coordinate_model.action_spaces).toEqual([]);
    const point = { x: 101.5, y: 200 };
    const outcome = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', ...point, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toEqual({
      outcome: 'applied',
      detail: { fallback: 'adb_touch', button: 'left', count: 1, x: 300, y: 600 },
    });
    expect(h.adb.inputCommands).toEqual([['shell', 'input', 'tap', '300', '600']]);
    expect(h.adb.commands.some((c) => c.args.includes('uiautomator'))).toBe(true);
    expect(h.adb.commands.some((c) => c.args.includes('exec-out') && c.args.includes('cat'))).toBe(true);
    expect(h.adb.commands.some((c) => c.args.includes('rm') && c.args.includes('-f'))).toBe(true);
    expect(h.adb.deviceFiles.size).toBe(0);
    expect(h.logger.entries.some((entry) => entry.event === 'webview_cdp.adb_fallback')).toBe(true);
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('swipes via ADB with mapped screen endpoints when fallback is allowed', async () => {
    const h = await mismatchedCaptureHarness(true);
    const { capture, ctx } = await openedCaptured(h);
    const outcome = await h.adapter.act(
      h.makeCommand('swipe', {
        target: { kind: 'none' },
        params: { from: { x: 0, y: 0 }, to: { x: 101.5, y: 200 }, duration_ms: 300 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'applied',
      detail: { fallback: 'adb_touch', duration_ms: 300, x: 100, y: 200, x2: 300, y2: 600 },
    });
    expect(h.adb.inputCommands).toEqual([['shell', 'input', 'swipe', '100', '200', '300', '600', '300']]);
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('never falls back without the explicit policy flag, and refuses an ambiguous WebView window', async () => {
    const disabled = await mismatchedCaptureHarness(false);
    const disabledRun = await openedCaptured(disabled);
    const pointCommand = (h: Harness, capture: RawCapture): ActionCommandDispatch =>
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x: 101.5, y: 200, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      });
    const denied = await disabled.adapter.act(pointCommand(disabled, disabledRun.capture), disabledRun.ctx);
    expect(denied).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'capture_scale_mismatch' } },
    });
    expect(disabled.adb.commands.some((c) => c.args.includes('uiautomator'))).toBe(false);
    expect(disabled.adb.inputCommands).toHaveLength(0);

    const ambiguous = await mismatchedCaptureHarness(true);
    ambiguous.adb.dumpXml =
      '<hierarchy><node class="android.webkit.WebView" package="com.example.app" bounds="[0,0][100,100]"/>' +
      '<node class="android.webkit.WebView" package="com.example.app" bounds="[0,100][100,200]"/></hierarchy>';
    const ambiguousRun = await openedCaptured(ambiguous);
    const refused = await ambiguous.adapter.act(
      pointCommand(ambiguous, ambiguousRun.capture),
      ambiguousRun.ctx,
    );
    expect(refused).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'capture_scale_mismatch' } },
    });
    expect(ambiguous.adb.inputCommands).toHaveLength(0);
    expect(
      ambiguous.logger.entries.some((entry) => entry.event === 'webview_cdp.adb_fallback_unavailable'),
    ).toBe(true);
    expect(ambiguous.adb.deviceFiles.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// metrics / health / dispose / CDP client
// ---------------------------------------------------------------------------

describe('metrics, health and dispose', () => {
  it('maps Performance.getMetrics to page.* items and lists missing metrics as unavailable', async () => {
    const h = makeHarness();
    const { adapterSession, ctx } = await openedCaptured(h);
    const batch = await h.adapter.metrics(
      { session_id: 'sess-1', epoch: EPOCH, scope: 'target', window_ms: 1_000 },
      ctx,
    );
    const byName = new Map(batch.items.map((item) => [item.name, item]));
    expect(byName.get('page.js_heap_used_bytes')).toEqual({
      name: 'page.js_heap_used_bytes',
      value: 10_000,
      unit: 'bytes',
      source: 'cdp',
    });
    expect(byName.get('page.layout_count')).toEqual({
      name: 'page.layout_count',
      value: 3,
      unit: 'count',
      source: 'cdp',
    });
    expect(byName.get('page.script_duration_ms')).toEqual({
      name: 'page.script_duration_ms',
      value: 250,
      unit: 'ms',
      source: 'cdp',
    });
    expect(byName.get('page.task_duration_ms')).toEqual({
      name: 'page.task_duration_ms',
      value: 500,
      unit: 'ms',
      source: 'cdp',
    });
    expect(byName.get('page.nodes')).toEqual({ name: 'page.nodes', value: 42, unit: 'count', source: 'cdp' });
    expect(batch.unavailable).toEqual(
      expect.arrayContaining([
        'page.layout_duration_ms',
        'page.recalc_style_count',
        'page.recalc_style_duration_ms',
        'page.documents',
        'page.js_event_listeners',
      ]),
    );
    expect(batch.unavailable).not.toContain('page.js_heap_used_bytes');
    expect(batch.items.find((item) => item.name === 'page.layout_duration_ms')?.value).toBeNull();
    expect(batch.captured_at_ms).toBe(h.clock.wall_now_ms());
    // A runtime protocol failure degrades to unavailable items rather than throwing.
    h.server.metrics = null;
    const failed = await h.adapter.metrics(
      { session_id: 'sess-1', epoch: EPOCH, scope: 'app', window_ms: 1_000 },
      ctx,
    );
    expect(failed.items).toEqual([]);
    expect(failed.unavailable).toEqual(
      expect.arrayContaining([
        'page.js_heap_used_bytes',
        'page.layout_count',
        'page.script_duration_ms',
        'page.task_duration_ms',
      ]),
    );
    // An aborted request signal short-circuits without a CDP call.
    const before = h.server.sent.filter((m) => m.method === 'Performance.getMetrics').length;
    const controller = new AbortController();
    controller.abort();
    const aborted = await h.adapter.metrics(
      { session_id: 'sess-1', epoch: EPOCH, scope: 'target', window_ms: 1_000, signal: controller.signal },
      ctx,
    );
    expect(aborted.items).toEqual([]);
    expect(h.server.sent.filter((m) => m.method === 'Performance.getMetrics').length).toBe(before);
  });

  it('reports connected health through Runtime.evaluate, unknown sessions, degraded and closed sessions', async () => {
    const h = makeHarness();
    const { adapterSession, ctx, transport } = await openedCaptured(h);
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health).toMatchObject({
      available: true,
      connected: true,
      consecutive_errors: 0,
      owned_processes: [],
      detail: 'ok',
    });
    expect(health.degraded_capabilities).toBeUndefined();
    expect(health.sampled_at_ms).toBe(h.clock.wall_now_ms());
    expect(h.server.sent.some((m) => m.method === 'Runtime.evaluate' && m.params.expression === '1')).toBe(
      true,
    );

    const unknown = await h.adapter.health(
      {
        adapter_id: h.adapter.adapter_id,
        target_id: 'x',
        session_id: 'missing',
        kind: 'webview',
        opaque: null,
      },
      ctx,
    );
    expect(unknown).toMatchObject({ available: false, connected: false, detail: 'session_not_found' });

    // Probe failure (protocol error) reports connected=false without closing the session record.
    h.server.failures.push({ method: 'Runtime.evaluate', when: (params) => params.expression === '1' });
    const failedProbe = await h.adapter.health(adapterSession, ctx);
    expect(failedProbe).toMatchObject({
      available: true,
      connected: false,
      consecutive_errors: 1,
      detail: 'health_probe_failed',
    });
    expect(failedProbe.degraded_capabilities).toEqual(
      expect.arrayContaining(['webview_cdp', 'screenshot', 'ui_tree', 'navigate']),
    );

    transport.drop();
    await flush(8);
    const disconnected = await h.adapter.health(adapterSession, ctx);
    expect(disconnected).toMatchObject({ available: true, connected: false, detail: 'connection_lost' });
    expect(disconnected.degraded_capabilities).toEqual(
      expect.arrayContaining(['webview_cdp', 'screenshot', 'ui_tree', 'navigate', 'frame_tree']),
    );
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('dispose closes sessions, removes owned forwards and is idempotent', async () => {
    const h = makeHarness();
    const { adapterSession, ctx, transport } = await openedCaptured(h);
    expect(h.adb.activeForwards.size).toBe(1);
    await h.adapter.dispose();
    expect(transport.closed).toBe(true);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves).toEqual(h.adb.forwardAdds);
    expect(await h.adapter.getCapabilities(adapterSession, ctx)).toEqual([]);
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health.connected).toBe(false);
    const removals = h.adb.forwardRemoves.length;
    await h.adapter.dispose();
    expect(h.adb.forwardRemoves).toHaveLength(removals);
    // The adapter remains usable for a fresh discovery after dispose (no permanent poison flag).
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets.some((target) => target.status === 'ready')).toBe(true);
    expect(h.adb.activeForwards.size).toBe(0);
  });
});

describe('CdpClient', () => {
  function manualClient(): {
    clock: FakeClock;
    client: CdpClient;
    sent: Array<{ id: number; method: string; params: Record<string, unknown> }>;
    events: Array<{ method: string; params: Record<string, unknown> }>;
    closeCalls: () => number;
  } {
    const clock = new FakeClock();
    const sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    let closes = 0;
    const transport: CdpTransport = {
      send: (data: string) => {
        sent.push(JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> });
      },
      close: () => {
        closes += 1;
      },
    };
    const client = new CdpClient({
      transport,
      clock,
      onEvent: (event) => events.push(event),
      defaultTimeoutMs: 100,
    });
    return { clock, client, sent, events, closeCalls: () => closes };
  }

  it('increments request ids, resolves out-of-order responses and routes events', async () => {
    const { client, sent, events } = manualClient();
    const first = client.send<{ x: number }>('A', { a: 1 });
    const second = client.send('B');
    expect(sent).toEqual([
      { id: 1, method: 'A', params: { a: 1 } },
      { id: 2, method: 'B', params: {} },
    ]);
    client.handleMessage({ method: 'Page.frameNavigated', params: { frame: { id: 'main' } } });
    expect(events).toEqual([{ method: 'Page.frameNavigated', params: { frame: { id: 'main' } } }]);
    // Malformed/non-event messages are ignored without throwing.
    client.handleMessage(null);
    client.handleMessage('junk');
    client.handleMessage({ method: 42 });
    client.handleMessage({ id: 999, result: { late: true } });
    client.handleMessage({ id: 2, result: { b: true } });
    client.handleMessage({ id: 1, result: { x: 5 } });
    await expect(second).resolves.toEqual({ b: true });
    await expect(first).resolves.toEqual({ x: 5 });
    const third = client.send('C');
    expect(sent[2]!.id).toBe(3);
    client.handleMessage({ id: 3, result: {} });
    await expect(third).resolves.toEqual({});
  });

  it('rejects protocol errors with WEBVIEW_CDP_UNAVAILABLE without echoing the raw CDP message', async () => {
    const { client } = manualClient();
    const pending = client.send('Runtime.evaluate', { expression: 'x' });
    client.handleMessage({ id: 1, error: { code: -32_000, message: 'secret page content in raw error' } });
    const error = await pending.catch((caught: unknown) => caught);
    expect(isAutomationError(error)).toBe(true);
    const safe = (error as AutomationError).safe;
    expect(safe.code).toBe('WEBVIEW_CDP_UNAVAILABLE');
    expect(safe.details).toMatchObject({
      reason: 'cdp_error',
      method: 'Runtime.evaluate',
      cdp_code: -32_000,
    });
    expect(JSON.stringify(safe)).not.toContain('secret page content');
  });

  it('times out via the host clock, removes pending work and ignores late responses', async () => {
    const { client, clock, sent } = manualClient();
    const pending = client.send('Slow', {}, undefined, 50);
    await clock.advanceAsync(50);
    await expect(pending).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'cdp_timeout', method: 'Slow' } },
    });
    // A late response for the timed-out id must not resolve/reject anything or throw.
    expect(() => client.handleMessage({ id: 1, result: { late: true } })).not.toThrow();
    const next = client.send('After');
    expect(sent[1]!.id).toBe(2);
    client.handleMessage({ id: 2, result: { ok: true } });
    await expect(next).resolves.toEqual({ ok: true });
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it('rejects on abort and on close, rejecting every pending request with a structured error', async () => {
    const { client, closeCalls, clock, sent } = manualClient();
    const controller = new AbortController();
    const aborted = client.send('AbortMe', {}, controller.signal);
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
    const alreadyAborted = client.send('Never', {}, controller.signal);
    await expect(alreadyAborted).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
    expect(sent.filter((item) => item.method === 'Never')).toHaveLength(0);
    const p1 = client.send('Pending1');
    const p2 = client.send('Pending2');
    client.close();
    await expect(p1).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed', method: 'Pending1' } },
    });
    await expect(p2).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed', method: 'Pending2' } },
    });
    expect(closeCalls()).toBe(1);
    expect(client.isClosed).toBe(true);
    await expect(client.send('AfterClose')).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed' } },
    });
    client.close();
    expect(closeCalls()).toBe(1);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it('rejects pending work on peer close and maps transport send failures to structured errors', async () => {
    const { client, closeCalls } = manualClient();
    const pending = client.send('X');
    client.handleTransportClose('peer_gone');
    await expect(pending).rejects.toMatchObject({
      safe: {
        code: 'WEBVIEW_CDP_UNAVAILABLE',
        details: { reason: 'connection_closed', close_reason: 'peer_gone' },
      },
    });
    expect(closeCalls()).toBe(0);
    await expect(client.send('AfterPeerClose')).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'connection_closed' } },
    });

    const clock = new FakeClock();
    const client2 = new CdpClient({
      transport: {
        send: () => {
          throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'closed', {
            details: { reason: 'send_failed' },
          });
        },
        close: () => undefined,
      },
      clock,
    });
    await expect(client2.send('Y')).rejects.toMatchObject({
      safe: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'send_failed' } },
    });
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// default WebSocket transport (global WebSocket replaced by an in-memory stub)
// ---------------------------------------------------------------------------

type FakeSocketListener = (event: Record<string, unknown>) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static throwOnConstruct = false;
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, FakeSocketListener[]>();
  constructor(url: string) {
    if (FakeWebSocket.throwOnConstruct) throw new Error('bad websocket url');
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, listener: FakeSocketListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('socket not open');
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.readyState = FakeWebSocket.CLOSED;
  }
  private emit(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }
  message(data: unknown): void {
    this.emit('message', { data });
  }
  serverClose(code = 1_000, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code, reason });
  }
  error(): void {
    this.emit('error');
  }
}

describe('createWebSocketTransport (stubbed global WebSocket)', () => {
  const originalWebSocket = globalThis.WebSocket;
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.throwOnConstruct = false;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  });
  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
  });

  it('queues messages before open, flushes on open, parses string/binary messages and ignores malformed data', () => {
    const events: unknown[] = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    let opens = 0;
    const transport = createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      onEvent: (message) => events.push(message),
      onClose: (info) => closes.push(info),
      onOpen: () => {
        opens += 1;
      },
    });
    const socket = FakeWebSocket.instances[0]!;
    expect(socket.url).toBe('ws://127.0.0.1:41000/devtools/page/page-1');
    transport.send('{"a":1}');
    transport.send('{"b":2}');
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(opens).toBe(1);
    expect(socket.sent).toEqual(['{"a":1}', '{"b":2}']);
    socket.message('{"id":1,"result":{}}');
    expect(events).toEqual([{ id: 1, result: {} }]);
    socket.message('not json');
    socket.message(new TextEncoder().encode('{"id":2}').buffer);
    expect(events[1]).toEqual({ id: 2 });
    socket.message(123);
    socket.message(null);
    expect(events).toHaveLength(2);
    transport.send('{"c":3}');
    expect(socket.sent).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    socket.serverClose(1_001, 'going away');
    expect(closes).toEqual([{ code: 1_001, reason: 'going away' }]);
    expect(() => transport.send('late')).toThrowError(AutomationError);
  });

  it('reports a connect failure once when the socket errors before/after open', () => {
    const closes: Array<{ code?: number; reason?: string }> = [];
    const transport = createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      onEvent: () => undefined,
      onClose: (info) => closes.push(info),
    });
    const socket = FakeWebSocket.instances[0]!;
    transport.send('queued');
    socket.error();
    expect(closes).toEqual([{ reason: 'connect_failed' }]);
    socket.serverClose();
    expect(closes).toHaveLength(1);
    expect(() => transport.send('x')).toThrowError(AutomationError);

    const openedCloses: Array<{ code?: number; reason?: string }> = [];
    const openedTransport = createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      onEvent: () => undefined,
      onClose: (info) => openedCloses.push(info),
    });
    const openedSocket = FakeWebSocket.instances[1]!;
    openedSocket.open();
    openedSocket.error();
    expect(openedCloses).toEqual([{ reason: 'socket_error' }]);
    void openedTransport;
  });

  it('closes the socket once on client close and reports an aborted signal', () => {
    const closes: Array<{ code?: number; reason?: string }> = [];
    const transport = createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      onEvent: () => undefined,
      onClose: (info) => closes.push(info),
    });
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    transport.close(1_000, 'bye');
    transport.close(1_000, 'again');
    expect(socket.closeCalls).toEqual([{ code: 1_000, reason: 'bye' }]);
    socket.serverClose();
    expect(closes).toEqual([]);
    expect(() => transport.send('x')).toThrowError(AutomationError);

    const controller = new AbortController();
    const abortCloses: Array<{ code?: number; reason?: string }> = [];
    createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      signal: controller.signal,
      onEvent: () => undefined,
      onClose: (info) => abortCloses.push(info),
    });
    const abortSocket = FakeWebSocket.instances[1]!;
    controller.abort();
    expect(abortCloses).toEqual([{ reason: 'aborted' }]);
    expect(abortSocket.closeCalls).toHaveLength(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const preCloses: Array<{ code?: number; reason?: string }> = [];
    createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      signal: preAborted.signal,
      onEvent: () => undefined,
      onClose: (info) => preCloses.push(info),
    });
    expect(preCloses).toEqual([{ reason: 'aborted' }]);
  });

  it('fails closed when WebSocket is missing, the constructor throws, or socket.send throws', () => {
    (globalThis as unknown as { WebSocket?: unknown }).WebSocket = undefined;
    let caught: unknown = null;
    try {
      createWebSocketTransport({
        url: 'ws://127.0.0.1:41000/devtools/page/page-1',
        onEvent: () => undefined,
      });
    } catch (error) {
      caught = error;
    }
    expectAutomationError(caught, 'WEBVIEW_CDP_UNAVAILABLE', 'websocket_unavailable');

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    FakeWebSocket.throwOnConstruct = true;
    caught = null;
    try {
      createWebSocketTransport({
        url: 'ws://127.0.0.1:41000/devtools/page/page-1',
        onEvent: () => undefined,
      });
    } catch (error) {
      caught = error;
    }
    expectAutomationError(caught, 'WEBVIEW_CDP_UNAVAILABLE', 'connect_failed');

    FakeWebSocket.throwOnConstruct = false;
    const transport = createWebSocketTransport({
      url: 'ws://127.0.0.1:41000/devtools/page/page-1',
      onEvent: () => undefined,
    });
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.send = () => {
      throw new Error('boom');
    };
    let sendCaught: unknown = null;
    try {
      transport.send('{"x":1}');
    } catch (error) {
      sendCaught = error;
    }
    expectAutomationError(sendCaught, 'WEBVIEW_CDP_UNAVAILABLE', 'send_failed');
  });
});

// ---------------------------------------------------------------------------
// ADB helper edge cases (owned process timeout, abort, stream fallback)
// ---------------------------------------------------------------------------

describe('runAdb helper edge cases', () => {
  function adbHost(process: ProcessPort): { host: HostPorts; clock: FakeClock } {
    const clock = new FakeClock();
    return {
      clock,
      host: {
        clock,
        ids: new FakeIds(),
        logger: new FakeLogger(),
        secrets: new FakeSecrets(),
        workspace: new FakeWorkspace('E:/workspace', 'E:/data'),
        process,
      },
    };
  }

  it('maps a spawn failure to ADAPTER_UNAVAILABLE adb_spawn_failed', async () => {
    const { host } = adbHost({
      spawnOwned: async () => {
        throw new Error('ENOENT');
      },
      httpFetch: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
    });
    await expectRejects(runAdb(host, makeConfig(), ['version']), 'ADAPTER_UNAVAILABLE', 'adb_spawn_failed');
    expect(await runAdbCleanup(host, makeConfig(), ['version'])).toBe(false);
  });

  it('kills the owned process on timeout and maps it to adb_timeout', async () => {
    let kills = 0;
    const { host, clock } = adbHost({
      spawnOwned: async () => ({
        pid: 55,
        owned: true,
        killTree: async () => {
          kills += 1;
        },
        waitExit: async () => ({ exited: false, code: null, signal: null }),
        collect: () => new Promise(() => undefined),
      }),
      httpFetch: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
    });
    const pending = runAdb(host, makeConfig(), ['-s', SERIAL, 'shell', 'cat', '/proc/net/unix'], {
      timeoutMs: 25,
    });
    await flush(6);
    await clock.advanceAsync(25);
    await expectRejects(pending, 'ADAPTER_UNAVAILABLE', 'adb_timeout');
    await flush(10);
    expect(kills).toBeGreaterThanOrEqual(1);
  });

  it('maps cancellation before and after spawn to CANCELLED and terminates the owned process', async () => {
    let kills = 0;
    const { host } = adbHost({
      spawnOwned: async () => ({
        pid: 56,
        owned: true,
        killTree: async () => {
          kills += 1;
        },
        waitExit: async () => ({ exited: false, code: null, signal: null }),
        collect: () => new Promise(() => undefined),
      }),
      httpFetch: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
    });
    const preAborted = new AbortController();
    preAborted.abort();
    await expectRejects(
      runAdb(host, makeConfig(), ['version'], { signal: preAborted.signal }),
      'CANCELLED',
      'cancelled',
    );
    expect(kills).toBe(0);
    const controller = new AbortController();
    const pending = runAdb(host, makeConfig(), ['-s', SERIAL, 'shell', 'cat', '/proc/net/unix'], {
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await flush(4);
    controller.abort();
    await expectRejects(pending, 'CANCELLED', 'cancelled');
    await flush(6);
    expect(kills).toBeGreaterThanOrEqual(1);
  });

  it('collects bounded output from stdout/stderr streams when collect() is unavailable', async () => {
    async function* chunks(parts: string[]): AsyncIterable<Uint8Array> {
      for (const part of parts) yield new TextEncoder().encode(part);
    }
    const { host } = adbHost({
      spawnOwned: async () => ({
        pid: 57,
        owned: true,
        killTree: async () => undefined,
        waitExit: async () => ({ exited: true, code: 0, signal: null }),
        stdout: chunks(['hello ', 'wor', 'ld']),
        stderr: chunks(['e', 'rr']),
      }),
      httpFetch: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
    });
    const result = await runAdb(host, makeConfig(), ['version']);
    expect(result).toEqual({ stdout: 'hello world', stderr: 'err', code: 0, truncated: false });
  });

  it('treats a handle that never exits after collecting output as adb_exec_failed and terminates it', async () => {
    let kills = 0;
    const { host } = adbHost({
      spawnOwned: async () => ({
        pid: 58,
        owned: true,
        killTree: async () => {
          kills += 1;
        },
        waitExit: async () => ({ exited: false, code: null, signal: null }),
        collect: async () => ({
          stdout: 'partial',
          stderr: '',
          stdout_bytes: 7,
          stderr_bytes: 0,
          truncated: false,
        }),
      }),
      httpFetch: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
    });
    await expectRejects(runAdb(host, makeConfig(), ['version']), 'ADAPTER_UNAVAILABLE', 'adb_exec_failed');
    expect(kills).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// frame probe failures and defensive act parameter handling
// ---------------------------------------------------------------------------

describe('frame probe failures and defensive parameter handling', () => {
  it('maps serializer exceptions/invalid payloads to WEBVIEW_CDP_UNAVAILABLE evaluate_failed and recovers', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    h.server.evaluateBehavior = 'exception';
    await expectRejects(h.capture(1), 'WEBVIEW_CDP_UNAVAILABLE', 'evaluate_failed');
    expect(h.server.sent.filter((m) => m.method === 'Page.captureScreenshot')).toHaveLength(0);
    h.server.evaluateBehavior = 'invalid_json';
    await expectRejects(h.capture(2), 'WEBVIEW_CDP_UNAVAILABLE', 'evaluate_failed');
    h.server.evaluateBehavior = 'ok';
    const capture = await h.capture(3);
    expect(capture.pair.kind).toBe('verified');
    expect(capture.seq).toBe(3);
  });

  it('wraps structure-only and image-only probe failures as WEBVIEW_CDP_UNAVAILABLE', async () => {
    const h = makeHarness();
    await h.openSession('sess-1');
    h.server.evaluateBehavior = 'exception';
    await expectRejects(
      h.capture(1, { image: false, structure: true, pair: false }),
      'WEBVIEW_CDP_UNAVAILABLE',
      'evaluate_failed',
    );
    await expectRejects(
      h.capture(2, { image: true, structure: false, pair: false }),
      'WEBVIEW_CDP_UNAVAILABLE',
      'evaluate_failed',
    );
  });

  it('fails attach cleanly when Page.getFrameTree is invalid and maps later tree loss to STALE_REF/WebView errors', async () => {
    const invalid = makeHarness();
    invalid.server.frameTreeInvalid = true;
    const target = await invalid.readyTarget();
    await expectRejects(
      invalid.adapter.openSession(
        { target, session_id: 'sess-1', expected_scope: target.scope },
        invalid.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'attach_failed',
    );
    expect(invalid.server.lastTransport().closed).toBe(true);
    expect(invalid.adb.activeForwards.size).toBe(0);

    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    h.server.frameTreeInvalid = true;
    await expectRejects(h.capture(2), 'WEBVIEW_CDP_UNAVAILABLE', 'evaluate_failed');
    const outcome = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point', locator: { type: 'point', x: 10, y: 10, space: 'capture_px' } },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'live_probe_failed' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });

  it('reports health_probe_failed when Runtime.evaluate does not return 1', async () => {
    const h = makeHarness();
    const { adapterSession, ctx } = await openedCaptured(h);
    h.server.healthValue = 0;
    const health = await h.adapter.health(adapterSession, ctx);
    expect(health).toMatchObject({
      available: true,
      connected: false,
      detail: 'health_probe_failed',
      consecutive_errors: 1,
    });
  });

  it('validates act parameters and unknown sessions without touching the page', async () => {
    const h = makeHarness();
    const { capture, ctx } = await openedCaptured(h);
    const submit = capture.structure!.nodes[1]!;
    h.server.inputEvents.length = 0;
    expect(
      await h.adapter.act(clickCommandFor(h, capture, submit, { params: { button: 'side', count: 1 } }), ctx),
    ).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_button' } },
    });
    expect(
      await h.adapter.act(clickCommandFor(h, capture, submit, { params: { button: 'left', count: 3 } }), ctx),
    ).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_count' } },
    });
    const noneTarget = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'none' },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(noneTarget).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_target' } },
    });
    const pointWithoutLocator = await h.adapter.act(
      h.makeCommand('click', {
        target: { kind: 'point' },
        params: { button: 'left', count: 1 },
        expected_geometry_digest: readyDigest(capture),
      }),
      ctx,
    );
    expect(pointWithoutLocator).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'point_missing' } },
    });
    expect(
      await h.adapter.act(
        h.makeCommand('input', {
          target: { kind: 'focus' },
          params: { text: '' },
          expected_geometry_digest: readyDigest(capture),
        }),
        ctx,
      ),
    ).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_text' } },
    });
    expect(
      await h.adapter.act(
        h.makeCommand('set_text', {
          target: {
            kind: 'element',
            locator: submit.locator!,
            frame_path: ['main'],
            bounds_capture: { ...submit.bounds },
          },
          params: { text: 123 },
          expected_geometry_digest: readyDigest(capture),
        }),
        ctx,
      ),
    ).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'INVALID_ARGUMENT', details: { reason: 'invalid_text' } },
    });
    expect(
      await h.adapter.act(
        h.makeCommand('click', {
          session_id: 'never-opened',
          target: { kind: 'point', locator: { type: 'point', x: 10, y: 10, space: 'capture_px' } },
          params: { button: 'left', count: 1 },
          expected_geometry_digest: readyDigest(capture),
        }),
        ctx,
      ),
    ).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'WEBVIEW_CDP_UNAVAILABLE', details: { reason: 'session_not_found' } },
    });
    expect(h.server.inputEvents).toHaveLength(0);
  });
});

describe('discovery record freshness guards', () => {
  it('prunes stale target records after rediscovery and refuses to attach an old ready descriptor', async () => {
    const h = makeHarness();
    const oldTarget = await h.readyTarget();
    expect(oldTarget.target_id).toBe(
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'page-1'),
    );
    await h.clock.advanceAsync(5_001);
    h.adb.jsonBySocket.set('webview_devtools_remote_4242', [
      { id: 'page-2', type: 'page', title: 'New Page', url: `${ORIGIN}/next?token=secret` },
    ]);
    const fresh = await h.adapter.listTargets(h.ctx);
    expect(fresh.map((target) => target.target_id)).toEqual([
      buildWebViewTargetId(SERIAL, 4242, 'webview_devtools_remote_4242', 'page-2'),
    ]);
    const transportsBefore = h.server.transports.length;
    const addsBefore = h.adb.forwardAdds.length;
    await expectRejects(
      h.adapter.openSession(
        { target: oldTarget, session_id: 'sess-stale', expected_scope: oldTarget.scope },
        h.ctx,
      ),
      'WEBVIEW_CDP_UNAVAILABLE',
      'attach_failed',
    );
    expect(h.server.transports).toHaveLength(transportsBefore);
    expect(h.adb.activeForwards.size).toBe(0);
    expect(h.adb.forwardRemoves.length).toBe(h.adb.forwardAdds.length);
    expect(h.adb.forwardAdds.length).toBeGreaterThanOrEqual(addsBefore);
    // The freshly discovered target still opens normally.
    const opened = await h.adapter.openSession(
      { target: fresh[0]!, session_id: 'sess-fresh', expected_scope: fresh[0]!.scope },
      h.ctx,
    );
    expect((await h.adapter.health(opened, h.ctx)).connected).toBe(true);
    await h.adapter.closeSession(opened, 'dispose', h.ctx);
    expect(h.adb.activeForwards.size).toBe(0);
  });

  it('never attaches when the internal record for the target id is unauthorized even if the caller forges ready status', async () => {
    const h = makeHarness();
    h.adb.jsonBySocket.set('webview_devtools_remote_4242', [
      { id: 'evil-page', type: 'page', title: 'Evil', url: 'https://evil.example/phish' },
    ]);
    const targets = await h.adapter.listTargets(h.ctx);
    expect(targets).toHaveLength(1);
    const unauthorized = targets[0]!;
    expect(unauthorized.status).toBe('unauthorized');
    const forged: TargetDescriptor = {
      target_id: unauthorized.target_id,
      kind: unauthorized.kind,
      transport: unauthorized.transport,
      status: 'ready',
      capabilities: [...WEBVIEW_CDP_CAPABILITIES],
      scope: { ...unauthorized.scope },
    };
    await expectRejects(
      h.adapter.openSession(
        { target: forged, session_id: 'sess-forged', expected_scope: forged.scope },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'origin_not_allowed',
    );
    expect(h.server.transports).toHaveLength(0);
    expect(h.adb.activeForwards.size).toBe(0);
    // And through the rediscovery path the unavailable candidate (different id) is not attachable either.
    await h.clock.advanceAsync(5_001);
    await expectRejects(
      h.adapter.openSession(
        { target: forged, session_id: 'sess-forged-2', expected_scope: forged.scope },
        h.ctx,
      ),
      'PERMISSION_DENIED',
      'origin_not_allowed',
    );
    expect(h.server.transports).toHaveLength(0);
    expect(h.adb.activeForwards.size).toBe(0);
  });
});
