import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { runAdapterContractSuite } from '../../src/adapters/contract-suite.js';
import {
  createPlaywrightAdapter,
  STATIC_SERIALIZER_SOURCE,
  type PlaywrightAdapter,
} from '../../src/adapters/playwright/index.js';
import { encodePng } from '../../src/core/image-codec.js';
import { createNodeHostPorts } from '../../src/infrastructure/host/runtime-ports.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AdapterSession, OperationContext, RawCapture, RawStructure } from '../../src/contracts/raw.js';

/**
 * Contract tests for the real Playwright adapter implementation.
 *
 * The default suite runs against a small injected Playwright fake so it is hermetic and
 * exercises the real adapter code (probe/listTargets/openSession/capture/point act/cancel/
 * dispose) on every run. A real-Chromium smoke test is gated by DSH_AUTO_PW_REAL=1.
 */

const TEST_CONFIG = validateConfig({
  humanize: false,
  safety: { allowed_origins: ['http://127.0.0.1:3000', 'https://app.example.com'] },
});

function solidPng(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 240;
    rgba[i + 1] = 240;
    rgba[i + 2] = 240;
    rgba[i + 3] = 255;
  }
  return encodePng(rgba, width, height);
}

const CONTRACT_PNG = solidPng(40, 20);
const FRAME_PAYLOAD = {
  url: 'about:blank',
  title: '',
  viewport: { width: 20, height: 10 },
  dpr: 2,
  scroll: { x: 0, y: 0 },
  elements: [],
  truncated: false,
};

/** Minimal browse-the-about:blank-only fake for the reusable contract suite. */
function createMinimalFakePlaywright(): { loader: () => Promise<any>; browser: any } {
  const events = new Map<string, Set<(...args: any[]) => void>>();
  const routes: Array<{ pattern: string; handler: (...args: any[]) => Promise<void> }> = [];
  const frame = {
    childFrames: () => [],
    parentFrame: () => null,
    url: () => 'about:blank',
    evaluate: async (_expr: string) => ({
      ...FRAME_PAYLOAD,
      viewport: { ...FRAME_PAYLOAD.viewport },
      scroll: { ...FRAME_PAYLOAD.scroll },
    }),
  };
  const page: any = {
    isClosed: () => false,
    url: () => 'about:blank',
    mainFrame: () => frame,
    frames: () => [frame],
    on: (event: string, handler: (...args: any[]) => void) => {
      let set = events.get(event);
      if (!set) {
        set = new Set();
        events.set(event, set);
      }
      set.add(handler);
    },
    off: (event: string, handler: (...args: any[]) => void) => {
      events.get(event)?.delete(handler);
    },
    route: async (pattern: string, handler: (...args: any[]) => Promise<void>) => {
      routes.push({ pattern, handler });
    },
    unroute: async (pattern: string, handler: (...args: any[]) => Promise<void>) => {
      const index = routes.findIndex((entry) => entry.pattern === pattern && entry.handler === handler);
      if (index >= 0) routes.splice(index, 1);
    },
    screenshot: async (_opts: any) => new Uint8Array(CONTRACT_PNG),
    mouse: {
      click: async () => undefined,
      move: async () => undefined,
      down: async () => undefined,
      up: async () => undefined,
    },
    keyboard: { press: async () => undefined, insertText: async () => undefined },
    goto: async (url: string) => ({ status: () => 200, url }),
    waitForTimeout: async () => undefined,
  };
  const context: any = {
    pages: () => [page],
    newPage: async () => page,
    // No newCDPSession: the adapter degrades metrics cleanly on this minimal fake.
  };
  const browser: any = {
    contexts: () => [context],
    newContext: async () => context,
    isConnected: () => true,
    close: async () => undefined,
  };
  const loader = async () => ({
    chromium: {
      launch: async () => browser,
      connectOverCDP: async () => browser,
    },
  });
  return { loader, browser };
}

function makeContractAdapter(): PlaywrightAdapter {
  const fake = createMinimalFakePlaywright();
  const host = createNodeHostPorts({ workspace_root: null, data_dir: '.', logger: { log: () => undefined } });
  return createPlaywrightAdapter({ config: TEST_CONFIG, host, playwrightLoader: fake.loader });
}

runAdapterContractSuite({
  name: 'PlaywrightAdapter contract (injected fake Playwright)',
  adapterFactory: () => makeContractAdapter(),
  capabilities: undefined,
  forbidAtomic: true,
});

describe('PlaywrightAdapter contract: optional peer failure', () => {
  it('probe stays safe and available=false when playwright is absent', async () => {
    const host = createNodeHostPorts({ workspace_root: null, data_dir: '.' });
    const adapter = createPlaywrightAdapter({
      config: TEST_CONFIG,
      host,
      playwrightLoader: async () => {
        throw Object.assign(new Error("Cannot find package 'playwright'"), { code: 'ERR_MODULE_NOT_FOUND' });
      },
    });
    const probe = await adapter.probe({
      signal: new AbortController().signal,
      deadline: { mono_deadline_ms: host.clock.mono_now_ms() + 2000 },
      trace: { principal_id: 'contract', request_id: 'req-absent' },
    });
    expect(probe.available).toBe(false);
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(probe.capabilities).toEqual([]);
    await adapter.dispose?.();
  });
});

// ---------------------------------------------------------------------------
// Real Chromium smoke tests (opt-in: DSH_AUTO_PW_REAL=1).
// Uses a locally installed Chrome/Chromium as the Chromium baseline when Playwright's
// bundled browser binary is not downloaded. No browser binary is fetched by these tests.
// ---------------------------------------------------------------------------

const REAL_ENABLED = process.env.DSH_AUTO_PW_REAL === '1';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function findLocalChromium(): string | null {
  const candidates = [
    process.env.DSH_AUTO_PW_EXECUTABLE,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function makeRealCtx(
  host: ReturnType<typeof createNodeHostPorts>,
  timeoutMs = 8000,
  aborted = false,
): OperationContext {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return {
    signal: controller.signal,
    deadline: { mono_deadline_ms: host.clock.mono_now_ms() + timeoutMs },
    trace: { principal_id: 'contract-real', request_id: `req-real-${Date.now()}`, epoch: 'ep-real' },
  };
}

function mainTestHtml(): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>PW Real Main</title><style>body{margin:0}</style></head><body>',
    '<h1 aria-label="Main heading" style="position:absolute;left:20px;top:0px">Hello</h1>',
    '<label for="name">Name</label>',
    '<input id="name" data-testid="name" name="name" type="text" placeholder="Your name" style="position:absolute;left:20px;top:70px;width:200px;height:30px" oninput="document.getElementById(\'echo\').textContent=this.value">',
    '<input id="pw" data-testid="pw" type="password" autocomplete="current-password" style="position:absolute;left:20px;top:120px;width:200px;height:30px">',
    '<button id="go" data-testid="go" style="position:absolute;left:20px;top:170px;width:120px;height:40px" onclick="document.getElementById(\'count\').textContent=String(Number(document.getElementById(\'count\').textContent)+1);document.title=\'Clicked \'+document.getElementById(\'count\').textContent">Go</button>',
    '<div id="count" data-testid="count" style="position:absolute;left:20px;top:230px">0</div>',
    '<div id="echo" data-testid="echo" style="position:absolute;left:20px;top:260px">empty</div>',
    '<iframe id="childframe" name="childframe" title="Child frame" src="/frame" style="position:absolute;left:400px;top:20px;width:300px;height:150px;border:5px solid #000;padding:7px"></iframe>',
    '<button id="offscreen" data-testid="offscreen" style="position:absolute;left:5000px;top:5000px">Offscreen</button>',
    '</body></html>',
  ].join('\n');
}

function childTestHtml(): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Child Frame</title><style>body{margin:0}</style></head><body>',
    '<button id="frame-btn" data-testid="frame-btn" style="position:absolute;left:10px;top:10px;width:100px;height:30px" onclick="document.getElementById(\'frame-out\').textContent=\'done\'">Frame Button</button>',
    '<div id="frame-out" data-testid="frame-out" style="position:absolute;left:10px;top:50px">init</div>',
    '</body></html>',
  ].join('\n');
}

/** Mobile fixture: viewport meta + touch listeners so real emulation can be distinguished from mouse input. */
function mobileTestHtml(): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PW Mobile</title><style>html,body{margin:0;height:100%}</style></head><body>',
    '<button id="tap" data-testid="tap" style="position:absolute;left:20px;top:20px;width:160px;height:60px" onclick="record(\'click\', -1, -1)">Tap</button>',
    '<div id="status" data-testid="status" style="position:absolute;left:20px;top:100px">idle</div>',
    '<script>',
    'window.__events = [];',
    'function record(type, x, y) { window.__events.push([type, Math.round(x), Math.round(y)]); document.getElementById("status").textContent = window.__events.map(function (e) { return e.join(":"); }).join("|"); }',
    'function pointOf(e) { var t = e.changedTouches && e.changedTouches[0]; return t ? t : e; }',
    'document.addEventListener("touchstart", function (e) { var t = pointOf(e); record("touchstart", t.clientX, t.clientY); });',
    'document.addEventListener("touchmove", function (e) { var t = pointOf(e); record("touchmove", t.clientX, t.clientY); });',
    'document.addEventListener("touchend", function (e) { var t = pointOf(e); record("touchend", t.clientX, t.clientY); });',
    '</script></body></html>',
  ].join('\n');
}

async function startRealServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(childTestHtml());
      return;
    }
    if (url.pathname === '/mobile') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(mobileTestHtml());
      return;
    }
    if (url.pathname === '/next') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Next</title></head><body><h1>Next page</h1></body></html>');
      return;
    }
    if (url.pathname === '/redirect-evil') {
      const address = server.address() as AddressInfo;
      // localhost is a different origin from the allowed 127.0.0.1 origin.
      res.writeHead(302, { location: `http://localhost:${address.port}/next` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(mainTestHtml());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function captureUntil(
  adapter: PlaywrightAdapter,
  session: AdapterSession,
  host: ReturnType<typeof createNodeHostPorts>,
  seqState: { seq: number },
  predicate: (capture: RawCapture) => boolean,
  timeoutMs = 10_000,
): Promise<RawCapture> {
  const deadline = Date.now() + timeoutMs;
  let last: RawCapture | null = null;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    seqState.seq += 1;
    try {
      last = await adapter.capture(
        {
          session_id: session.session_id,
          epoch: 'ep-real',
          seq: seqState.seq,
          need: { image: true, structure: true, pair: true },
          quiet_ms: 0,
        },
        makeRealCtx(host, 8000),
      );
      lastError = null;
      if (last.pair.kind === 'verified' && predicate(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await sleep(120);
  }
  throw new Error(
    `captureUntil timed out; lastError=${lastError instanceof Error ? lastError.name : 'none'} ` +
      `lastPair=${last ? last.pair.kind : 'no-capture'}`,
  );
}

describe.skipIf(!REAL_ENABLED)('PlaywrightAdapter real Chromium integration (DSH_AUTO_PW_REAL=1)', () => {
  it('owned launch: probe, navigate, verified capture with iframe, click/input/set_text, redirect guard, metrics, dispose', async () => {
    const executable = findLocalChromium();
    expect(
      executable,
      'a local Chrome/Chromium executable is required for the opt-in real test',
    ).toBeTruthy();
    const serverBundle = await startRealServer();
    const origin = serverBundle.origin;
    const config = validateConfig({ safety: { allowed_origins: [origin] } });
    const host = createNodeHostPorts({ workspace_root: null, data_dir: '.' });
    let launchedBrowser: any = null;
    const loader = async () => {
      const pw: any = await import('playwright');
      return {
        chromium: {
          launch: async (opts: any) => {
            launchedBrowser = await pw.chromium.launch({ ...opts, executablePath: executable });
            return launchedBrowser;
          },
          connectOverCDP: async (endpoint: string) => await pw.chromium.connectOverCDP(endpoint),
        },
      };
    };
    const adapter = createPlaywrightAdapter({ config, host, playwrightLoader: loader });
    let session: AdapterSession | null = null;
    try {
      const probe = await adapter.probe(makeRealCtx(host, 30_000));
      expect(probe.available).toBe(true);
      expect(probe.capabilities).toEqual(
        expect.arrayContaining([
          'screenshot',
          'ui_tree',
          'navigate',
          'gesture',
          'input',
          'set_text',
          'text_input',
          'key_events',
          'frame_tree',
          'coordinate_transform',
          'metrics',
          'perf_metrics',
        ]),
      );
      expect(probe.capabilities).not.toEqual(expect.arrayContaining(['home']));
      const targets = await adapter.listTargets(makeRealCtx(host));
      expect(targets.length).toBeGreaterThanOrEqual(1);
      const blank = targets.find((target) => target.status === 'ready');
      expect(blank).toBeDefined();
      session = await adapter.openSession(
        { target: blank!, session_id: 'real-owned-session', expected_scope: blank!.scope },
        makeRealCtx(host),
      );
      const seqState = { seq: 0 };

      const blankCapture = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) => raw.structure !== null && raw.structure.nodes.length > 0,
      );
      expect(blankCapture.image).not.toBeNull();
      expect(blankCapture.image!.width).toBeGreaterThan(0);
      expect(blankCapture.coordinate_model.capture_space.width).toBe(blankCapture.image!.width);
      expect(blankCapture.coordinate_model.capture_space.height).toBe(blankCapture.image!.height);

      // Navigate from about:blank to the allowed local page.
      const navCmd = (raw: RawCapture, url: string) => ({
        cmd_id: `real-nav-${Date.now()}`,
        target_id: blank!.target_id,
        session_id: session!.session_id,
        epoch: 'ep-real',
        lease_id: 'contract-no-lease',
        fence: 1,
        action: 'navigate' as const,
        target: {
          kind: 'none' as const,
          frame_path: ['main'],
          geometry_digest: raw.coordinate_model.geometry_digest,
        },
        params: { url },
        wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
        expected_geometry_digest: raw.coordinate_model.geometry_digest,
      });
      const navOutcome = await adapter.act(navCmd(blankCapture, `${origin}/`), makeRealCtx(host));
      expect(navOutcome).toMatchObject({ outcome: 'applied', detail: { origin, path: '/' } });

      const loaded = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.frames.length === 2 &&
          raw.structure.nodes.some((node) => node.test_id === 'go') &&
          raw.structure.nodes.some((node) => node.test_id === 'frame-btn') &&
          raw.structure.nodes.some((node) => node.test_id === 'echo'),
        15_000,
      );
      const structure = loaded.structure!;
      expect(structure.backend).toBe('dom-aria');
      expect(structure.facts.url).toBe(`${origin}/`);
      expect(structure.frames.map((frame) => frame.frame_path)).toEqual([['main'], ['main', 'iframe-0']]);
      const goNode = structure.nodes.find((node) => node.test_id === 'go')!;
      const nameNode = structure.nodes.find((node) => node.test_id === 'name')!;
      const passwordNode = structure.nodes.find((node) => node.test_id === 'pw')!;
      const headingNode = structure.nodes.find((node) => node.role === 'heading')!;
      const offscreenNode = structure.nodes.find((node) => node.test_id === 'offscreen')!;
      const childButton = structure.nodes.find((node) => node.test_id === 'frame-btn')!;
      expect(goNode.role).toBe('button');
      expect(goNode.name).toBe('Go');
      expect(goNode.visible).toBe(true);
      expect(goNode.clickable).toBe(true);
      expect(goNode.locator).toEqual({ type: 'test_id', value: 'go' });
      expect(goNode.bounds_local).toBeDefined();
      expect(goNode.bounds.w).toBeGreaterThan(50);
      expect(nameNode.role).toBe('textbox');
      expect(nameNode.name).toBe('Name');
      expect(nameNode.inputable).toBe(true);
      expect(nameNode.sensitive).toBe(false);
      expect(passwordNode.sensitive).toBe(true);
      expect(passwordNode.inputable).toBe(true);
      expect(headingNode.name).toBe('Main heading');
      expect(offscreenNode.visible).toBe(false);
      expect(childButton.frame_path).toEqual(['main', 'iframe-0']);
      // iframe content origin = border-box left/top (400/20) + border 5 + padding 7 = (412/32).
      expect(childButton.bounds.x - childButton.bounds_local!.x).toBeCloseTo(412, 0);
      expect(childButton.bounds.y - childButton.bounds_local!.y).toBeCloseTo(32, 0);
      const childFrameEntry = structure.frames[1]!;
      expect(childFrameEntry.url).toBe(`${origin}/frame`);
      expect(childFrameEntry.title).toBe('Child Frame');
      // The raw structure contains no password value and no secret typed later.
      expect(JSON.stringify(structure.nodes)).not.toContain('current-password');
      expect(loaded.pair.kind).toBe('verified');

      const clickCmd = (raw: RawCapture, node: RawStructure['nodes'][number]) => ({
        cmd_id: `real-click-${Date.now()}`,
        target_id: blank!.target_id,
        session_id: session!.session_id,
        epoch: 'ep-real',
        lease_id: 'contract-no-lease',
        fence: 1,
        action: 'click' as const,
        target: {
          kind: 'element' as const,
          node_id: node.node_id,
          locator: node.locator!,
          frame_path: [...node.frame_path],
          bounds_capture: { ...node.bounds },
          coordinate_model_id: raw.coordinate_model.model_id,
          geometry_digest: raw.coordinate_model.geometry_digest,
        },
        params: { button: 'left', count: 1 },
        wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
        expected_geometry_digest: raw.coordinate_model.geometry_digest,
      });
      const clickOutcome = await adapter.act(clickCmd(loaded, goNode), makeRealCtx(host));
      expect(clickOutcome).toMatchObject({ outcome: 'applied' });
      const afterClick = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.frames[0]?.title === 'Clicked 1' &&
          raw.structure.nodes.some((node) => node.test_id === 'count' && node.text === '1'),
      );
      expect(afterClick.structure!.nodes.find((node) => node.test_id === 'count')!.text).toBe('1');

      // Focus + insertText on the live name input; the page's oninput handler mirrors the value into #echo.
      const nameInputCmd = (raw: RawCapture, text: string) => ({
        cmd_id: `real-input-${Date.now()}`,
        target_id: blank!.target_id,
        session_id: session!.session_id,
        epoch: 'ep-real',
        lease_id: 'contract-no-lease',
        fence: 1,
        action: 'input' as const,
        target: {
          kind: 'element' as const,
          node_id: nameNode.node_id,
          locator: nameNode.locator!,
          frame_path: [...nameNode.frame_path],
          bounds_capture: { ...nameNode.bounds },
          geometry_digest: raw.coordinate_model.geometry_digest,
        },
        params: { text },
        wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
        expected_geometry_digest: raw.coordinate_model.geometry_digest,
      });
      const inputOutcome = await adapter.act(nameInputCmd(afterClick, '张三 hello'), makeRealCtx(host));
      expect(inputOutcome).toMatchObject({ outcome: 'applied', detail: { text_length: 8 } });
      const afterInput = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.nodes.some((node) => node.test_id === 'echo' && node.text === '张三 hello'),
      );
      expect(afterInput.structure!.nodes.find((node) => node.test_id === 'echo')!.text).toBe('张三 hello');

      const setTextCmd = {
        ...nameInputCmd(afterInput, 'Li Lei'),
        action: 'set_text' as const,
        cmd_id: `real-settext-${Date.now()}`,
        params: { text: 'Li Lei' },
      };
      const setTextOutcome = await adapter.act(setTextCmd, makeRealCtx(host));
      expect(setTextOutcome).toMatchObject({ outcome: 'applied', detail: { text_length: 6 } });
      const afterSetText = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.nodes.some((node) => node.test_id === 'echo' && node.text === 'Li Lei'),
      );
      expect(afterSetText.structure!.nodes.find((node) => node.test_id === 'echo')!.text).toBe('Li Lei');

      // Clicking a node inside the iframe validates offset accumulation and Playwright's main-frame boundingBox.
      const childClickOutcome = await adapter.act(clickCmd(afterSetText, childButton), makeRealCtx(host));
      expect(childClickOutcome).toMatchObject({ outcome: 'applied' });
      const afterChildClick = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.nodes.some((node) => node.test_id === 'frame-out' && node.text === 'done'),
      );
      expect(afterChildClick.structure!.nodes.find((node) => node.test_id === 'frame-out')!.text).toBe(
        'done',
      );

      const metrics = await adapter.metrics(
        { session_id: session.session_id, epoch: 'ep-real', scope: 'target', window_ms: 1000 },
        makeRealCtx(host),
      );
      const byName = new Map(metrics.items.map((item) => [item.name, item]));
      expect(byName.get('page.frame_count')).toMatchObject({ value: 2, source: 'playwright' });
      expect(byName.get('page.js_heap_used_bytes')?.value).toBeGreaterThan(0);
      expect(byName.get('page.js_heap_used_bytes')?.source).toBe('cdp');
      expect(byName.get('page.layout_count')?.value).toBeGreaterThanOrEqual(0);
      expect(metrics.items.filter((item) => item.source === 'cdp').length).toBeGreaterThanOrEqual(8);
      const health = await adapter.health(session, makeRealCtx(host));
      expect(health.available).toBe(true);
      expect(health.connected).toBe(true);

      // Redirect from an allowed origin to a non-allowed origin (localhost != 127.0.0.1) is aborted
      // at the network layer. Chromium then shows its local error page, so this check is last.
      const blocked = await adapter.act(
        navCmd(afterChildClick, `${origin}/redirect-evil`),
        makeRealCtx(host),
      );
      expect(blocked).toMatchObject({
        outcome: 'not_applied',
        error: { code: 'PERMISSION_DENIED', details: { reason: 'navigation_blocked' } },
      });

      await adapter.closeSession(session, 'dispose', makeRealCtx(host));
      session = null;
      await adapter.dispose();
      await adapter.dispose();
      expect(launchedBrowser).not.toBeNull();
      expect(launchedBrowser.isConnected()).toBe(false);
      const afterDispose = await adapter.probe(makeRealCtx(host));
      expect(afterDispose.available).toBe(false);
    } finally {
      if (session) {
        try {
          await adapter.closeSession(session, 'error', makeRealCtx(host));
        } catch {
          // best-effort cleanup
        }
      }
      await adapter.dispose().catch(() => undefined);
      await closeServer(serverBundle.server);
    }
  }, 120_000);

  it('external connectOverCDP: attaches to an existing Chrome, captures/acts, and dispose only disconnects', async () => {
    const executable = findLocalChromium();
    expect(
      executable,
      'a local Chrome/Chromium executable is required for the opt-in real test',
    ).toBeTruthy();
    const freePortServer = createNetServer();
    await new Promise<void>((resolve) => freePortServer.listen(0, '127.0.0.1', resolve));
    const debugPort = (freePortServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => freePortServer.close(() => resolve()));
    const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-pw-real-'));
    const chrome = spawn(
      executable!,
      [
        '--headless=new',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-extensions',
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true },
    );
    let chromeExited = false;
    chrome.once('exit', () => {
      chromeExited = true;
    });
    const serverBundle = await startRealServer();
    const origin = serverBundle.origin;
    const config = validateConfig({
      targets: { web: { cdp: { endpoint: `http://127.0.0.1:${debugPort}` } } },
      safety: { allowed_origins: [origin] },
    });
    const host = createNodeHostPorts({ workspace_root: null, data_dir: '.' });
    // No playwrightLoader: exercise the default dynamic import('playwright') path.
    const adapter = createPlaywrightAdapter({ config, host });
    let session: AdapterSession | null = null;
    try {
      // Wait for Chrome's DevTools HTTP endpoint to accept connections.
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
        try {
          const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
          if (response.ok) {
            const info: any = await response.json();
            ready = typeof info.webSocketDebuggerUrl === 'string';
          }
        } catch {
          ready = false;
        }
        if (!ready) await sleep(150);
      }
      expect(ready).toBe(true);

      const probe = await adapter.probe(makeRealCtx(host, 30_000));
      expect(probe.available).toBe(true);
      expect(probe.capabilities).toEqual(
        expect.arrayContaining(['screenshot', 'ui_tree', 'navigate', 'metrics', 'perf_metrics']),
      );
      const targets = await adapter.listTargets(makeRealCtx(host));
      expect(targets.length).toBeGreaterThanOrEqual(1);
      expect(targets[0]!.endpoint_hint).toBe(`cdp@127.0.0.1:${debugPort}`);
      const readyTarget = targets.find((target) => target.status === 'ready');
      expect(readyTarget).toBeDefined();
      session = await adapter.openSession(
        { target: readyTarget!, session_id: 'real-cdp-session', expected_scope: readyTarget!.scope },
        makeRealCtx(host),
      );
      const seqState = { seq: 0 };
      const blank = await captureUntil(adapter, session, host, seqState, (raw) => raw.structure !== null);
      expect(blank.pair.kind).toBe('verified');
      expect(blank.image!.width).toBe(blank.coordinate_model.capture_space.width);
      const nav = (raw: RawCapture, url: string) => ({
        cmd_id: `real-cdp-nav-${Date.now()}`,
        target_id: readyTarget!.target_id,
        session_id: session!.session_id,
        epoch: 'ep-real',
        lease_id: 'contract-no-lease',
        fence: 1,
        action: 'navigate' as const,
        target: {
          kind: 'none' as const,
          frame_path: ['main'],
          geometry_digest: raw.coordinate_model.geometry_digest,
        },
        params: { url },
        wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
        expected_geometry_digest: raw.coordinate_model.geometry_digest,
      });
      const navOutcome = await adapter.act(nav(blank, `${origin}/`), makeRealCtx(host));
      expect(navOutcome).toMatchObject({ outcome: 'applied', detail: { origin, path: '/' } });
      const loaded = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.frames.length === 2 &&
          raw.structure.nodes.some((node) => node.test_id === 'go') &&
          raw.structure.nodes.some((node) => node.test_id === 'frame-btn'),
        15_000,
      );
      expect(loaded.pair.kind).toBe('verified');
      expect(loaded.structure!.facts.url).toBe(`${origin}/`);
      const goNode = loaded.structure!.nodes.find((node) => node.test_id === 'go')!;
      expect(goNode.role).toBe('button');
      expect(goNode.bounds.w).toBeGreaterThan(50);
      const clickOutcome = await adapter.act(
        {
          cmd_id: `real-cdp-click-${Date.now()}`,
          target_id: readyTarget!.target_id,
          session_id: session.session_id,
          epoch: 'ep-real',
          lease_id: 'contract-no-lease',
          fence: 1,
          action: 'click',
          target: {
            kind: 'element',
            node_id: goNode.node_id,
            locator: goNode.locator!,
            frame_path: [...goNode.frame_path],
            bounds_capture: { ...goNode.bounds },
            geometry_digest: loaded.coordinate_model.geometry_digest,
          },
          params: { button: 'left', count: 1 },
          wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
          dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
          expected_geometry_digest: loaded.coordinate_model.geometry_digest,
        },
        makeRealCtx(host),
      );
      expect(clickOutcome).toMatchObject({ outcome: 'applied' });
      const afterClick = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.nodes.some((node) => node.test_id === 'count' && node.text === '1'),
      );
      expect(afterClick.structure!.nodes.find((node) => node.test_id === 'count')!.text).toBe('1');
      const health = await adapter.health(session, makeRealCtx(host));
      expect(health.available).toBe(true);
      expect(health.connected).toBe(true);
      // On this real CDP connection Performance metrics may or may not be exposed; the call must still be safe.
      const metrics = await adapter.metrics(
        { session_id: session.session_id, epoch: 'ep-real', scope: 'target', window_ms: 1000 },
        makeRealCtx(host),
      );
      expect(metrics.items.some((item) => item.name === 'page.frame_count' && item.value === 2)).toBe(true);

      await adapter.closeSession(session, 'dispose', makeRealCtx(host));
      session = null;
      await adapter.dispose();
      await adapter.dispose();
      await sleep(250);
      // External browser is NOT owned: dispose only disconnects Playwright, Chrome keeps running.
      expect(chromeExited).toBe(false);
      const version = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      expect(version.ok).toBe(true);
    } finally {
      if (session) {
        try {
          await adapter.closeSession(session, 'error', makeRealCtx(host));
        } catch {
          // best-effort
        }
      }
      await adapter.dispose().catch(() => undefined);
      await closeServer(serverBundle.server);
      if (process.platform === 'win32' && chrome.pid !== undefined) {
        spawnSync('taskkill', ['/pid', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        chrome.kill('SIGKILL');
      }
      await sleep(200);
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Chrome may still hold a file briefly; the OS temp directory is disposable.
      }
    }
  }, 120_000);
});

describe.skipIf(!REAL_ENABLED)('PlaywrightAdapter real mobile device emulation (DSH_AUTO_PW_REAL=1)', () => {
  it('owned launch with Pixel 7: descriptor context, touchscreen tap and CDP touch swipe', async () => {
    const executable = findLocalChromium();
    expect(
      executable,
      'a local Chrome/Chromium executable is required for the opt-in real test',
    ).toBeTruthy();
    const serverBundle = await startRealServer();
    const origin = serverBundle.origin;
    const config = validateConfig({
      targets: { web: { playwright: { device: 'Pixel 7' } } },
      safety: { allowed_origins: [origin] },
    });
    const host = createNodeHostPorts({ workspace_root: null, data_dir: '.' });
    let launchedBrowser: any = null;
    const loader = async () => {
      const pw: any = await import('playwright');
      return {
        devices: pw.devices,
        chromium: {
          launch: async (opts: any) => {
            launchedBrowser = await pw.chromium.launch({ ...opts, executablePath: executable });
            return launchedBrowser;
          },
          connectOverCDP: async (endpoint: string) => await pw.chromium.connectOverCDP(endpoint),
        },
      };
    };
    const adapter = createPlaywrightAdapter({ config, host, playwrightLoader: loader });
    let session: AdapterSession | null = null;
    try {
      const probe = await adapter.probe(makeRealCtx(host, 30_000));
      expect(probe.available).toBe(true);
      expect(probe.capabilities).toEqual(
        expect.arrayContaining(['screenshot', 'navigate', 'gesture', 'coordinate_transform']),
      );
      const targets = await adapter.listTargets(makeRealCtx(host));
      const target = targets.find((item) => item.status === 'ready');
      expect(target).toBeDefined();
      expect(target!.metadata).toMatchObject({
        browser: 'chromium',
        device: 'Pixel 7',
        has_touch: true,
      });
      session = await adapter.openSession(
        { target: target!, session_id: 'real-mobile-session', expected_scope: target!.scope },
        makeRealCtx(host),
      );
      const seqState = { seq: 0 };
      const blank = await captureUntil(adapter, session, host, seqState, (raw) => raw.structure !== null);
      const command = (
        raw: RawCapture,
        action: 'navigate' | 'click' | 'swipe',
        targetSpec: any,
        params: Record<string, unknown>,
      ) => ({
        cmd_id: `real-mobile-${action}-${Date.now()}`,
        target_id: target!.target_id,
        session_id: session!.session_id,
        epoch: 'ep-real',
        lease_id: 'contract-no-lease',
        fence: 1,
        action,
        target: targetSpec,
        params,
        wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: Date.now() },
        expected_geometry_digest: raw.coordinate_model.geometry_digest,
      });
      const navOutcome = await adapter.act(
        command(
          blank,
          'navigate',
          {
            kind: 'none',
            frame_path: ['main'],
            geometry_digest: blank.coordinate_model.geometry_digest,
          },
          { url: `${origin}/mobile` },
        ),
        makeRealCtx(host),
      );
      expect(navOutcome).toMatchObject({ outcome: 'applied' });
      const loaded = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) =>
          raw.structure !== null &&
          raw.structure.nodes.some((node) => node.test_id === 'tap') &&
          raw.structure.nodes.some((node) => node.test_id === 'status'),
        15_000,
      );
      const tap = loaded.structure!.nodes.find((node) => node.test_id === 'tap')!;
      const clickOutcome = await adapter.act(
        command(
          loaded,
          'click',
          {
            kind: 'element',
            node_id: tap.node_id,
            locator: tap.locator!,
            frame_path: [...tap.frame_path],
            bounds_capture: { ...tap.bounds },
            local_bounds: tap.bounds_local ? { ...tap.bounds_local } : undefined,
            coordinate_model_id: loaded.coordinate_model.model_id,
            geometry_digest: loaded.coordinate_model.geometry_digest,
          },
          { button: 'left', count: 1 },
        ),
        makeRealCtx(host),
      );
      expect(clickOutcome).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
      const afterClick = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) => {
          const status = raw.structure?.nodes.find((node) => node.test_id === 'status');
          return (
            typeof status?.text === 'string' &&
            status.text.includes('touchstart') &&
            status.text.includes('click')
          );
        },
        15_000,
      );
      const tapStatus = afterClick.structure!.nodes.find((node) => node.test_id === 'status')!.text!;
      // 真实触摸 tap 才会同时产生 touchstart 与合成 click；坐标为中心 (100,50) CSS px。
      expect(tapStatus).toContain('touchstart:100:50');
      expect(tapStatus).toContain('click:-1:-1');
      const swipeOutcome = await adapter.act(
        command(
          afterClick,
          'swipe',
          { kind: 'none', frame_path: ['main'] },
          { from: { x: 80, y: 300 }, to: { x: 240, y: 360 }, duration_ms: 64 },
        ),
        makeRealCtx(host),
      );
      expect(swipeOutcome).toEqual({ outcome: 'applied', detail: { duration_ms: 64, steps: 4 } });
      const afterSwipe = await captureUntil(
        adapter,
        session,
        host,
        seqState,
        (raw) => {
          const status = raw.structure?.nodes.find((node) => node.test_id === 'status');
          return (
            typeof status?.text === 'string' &&
            status.text.includes('touchmove') &&
            status.text.includes('touchend')
          );
        },
        15_000,
      );
      const swipeStatus = afterSwipe.structure!.nodes.find((node) => node.test_id === 'status')!.text!;
      // CDP Input.dispatchTouchEvent 会向页面派发真实的 touchstart/touchmove/touchend 序列。
      expect(swipeStatus).toContain('touchstart:');
      expect(swipeStatus).toContain('touchmove:');
      expect(swipeStatus).toContain('touchend:');
      await adapter.closeSession(session, 'dispose', makeRealCtx(host));
      session = null;
      await adapter.dispose();
      expect(launchedBrowser).not.toBeNull();
      expect(launchedBrowser.isConnected()).toBe(false);
    } finally {
      if (session) {
        try {
          await adapter.closeSession(session, 'error', makeRealCtx(host));
        } catch {
          // best-effort cleanup
        }
      }
      await adapter.dispose().catch(() => undefined);
      await closeServer(serverBundle.server);
    }
  }, 120_000);
});
