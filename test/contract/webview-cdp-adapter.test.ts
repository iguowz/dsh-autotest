import { Buffer } from 'node:buffer';
import { runAdapterContractSuite } from '../../src/adapters/contract-suite.js';
import { validateConfig } from '../../src/config/validate-config.js';
import type { OperationContext } from '../../src/contracts/raw.js';
import { encodePng } from '../../src/core/image-codec.js';
import type { HostPorts, HttpResponse, ProcessHandle, ProcessPort } from '../../src/ports/core.js';
import {
  CARET_TO_END_SOURCE,
  LIGHTWEIGHT_PROBE_SOURCE,
  STATIC_SERIALIZER_SOURCE,
  WEBVIEW_CDP_CAPABILITIES,
  createWebViewCdpAdapter,
  type CdpTransport,
  type CdpTransportOptions,
  type SerializedFrame,
  type SerializedNode,
} from '../../src/adapters/webview-cdp/index.js';
import { FakeClock, FakeIds, FakeLogger, FakeSecrets, FakeWorkspace, rgbaSolid } from '../support/fakes.js';

/**
 * Contract wiring for WebViewCdpAdapter. Everything is an in-memory fake:
 * a scripted ADB device, loopback /json/list body, CDP transport and DOM.
 * No real device, network or WebSocket is touched.
 */

const SERIAL = 'contract-device';
const PKG = 'com.example.contract';
const ORIGIN = 'https://contract.example';
const EPOCH = 'ep-contract';

const VIEWPORT = {
  innerWidth: 100,
  innerHeight: 200,
  clientWidth: 100,
  clientHeight: 200,
  scrollX: 0,
  scrollY: 0,
  dpr: 2,
};
const SHOT_W = 200;
const SHOT_H = 400;

function node(
  partial: Partial<SerializedNode> & { tag: string; role: string },
  index: number,
): SerializedNode {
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
  if (partial.parentIndex !== undefined) base.parentIndex = partial.parentIndex;
  return base;
}

function contractFrame(): SerializedFrame {
  const nodes: SerializedNode[] = [
    node({ tag: 'div', role: 'generic', rect: { x: 0, y: 0, w: 100, h: 200 } }, 0),
    node(
      {
        tag: 'button',
        role: 'button',
        name: '继续',
        text: '继续',
        testId: 'continue',
        parentIndex: 0,
        rect: { x: 10, y: 20, w: 40, h: 15 },
        clickable: true,
      },
      1,
    ),
    node(
      {
        tag: 'input',
        role: 'textbox',
        name: '名称',
        testId: 'name',
        parentIndex: 0,
        rect: { x: 10, y: 50, w: 60, h: 12 },
        clickable: true,
        inputable: true,
        attributes: { type: 'text' },
      },
      2,
    ),
  ];
  return {
    href: `${ORIGIN}/home?token=contract-secret`,
    title: 'Contract App',
    viewport: VIEWPORT,
    nodes,
    iframes: [],
    truncated: false,
  };
}

type CdpMessage = { id: number; method: string; params?: Record<string, unknown> };

class ContractTransport implements CdpTransport {
  closed = false;
  constructor(
    readonly options: CdpTransportOptions,
    private readonly backend: ContractBackend,
  ) {}
  send(data: string): void {
    const msg = JSON.parse(data) as CdpMessage;
    this.backend.handle(this, msg);
  }
  close(code?: number, reason?: string): void {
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
}

class ContractBackend implements ProcessPort {
  readonly frame = contractFrame();
  readonly contexts = new Map<number, string>();
  nextContext = 700;
  nextPort = 43_000;
  readonly forwards = new Map<number, string>();
  readonly activeForwards = new Map<number, string>();
  private png: string | null = null;

  handle(transport: ContractTransport, msg: CdpMessage): void {
    const params = msg.params ?? {};
    const ok = (result: unknown = {}): void => {
      transport.emit({ id: msg.id, result });
    };
    const fail = (): void => {
      transport.emit({ id: msg.id, error: { code: -32_000, message: 'contract fake failure' } });
    };
    switch (msg.method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'DOM.enable':
      case 'Network.enable':
      case 'Performance.enable':
      case 'Fetch.enable':
        ok();
        return;
      case 'Page.getFrameTree':
        ok({ frameTree: { frame: { id: 'main', url: this.frame.href } } });
        return;
      case 'Page.createIsolatedWorld': {
        if (params.frameId !== 'main') {
          fail();
          return;
        }
        const contextId = this.nextContext;
        this.nextContext += 1;
        this.contexts.set(contextId, 'main');
        ok({ executionContextId: contextId });
        return;
      }
      case 'Runtime.evaluate': {
        const expression = params.expression;
        if (expression === '1') {
          ok({ result: { type: 'number', value: 1 } });
          return;
        }
        if (expression === CARET_TO_END_SOURCE) {
          ok({ result: { type: 'string', value: JSON.stringify({ ok: true, tag: 'input' }) } });
          return;
        }
        const isFull = expression === STATIC_SERIALIZER_SOURCE;
        const isLight = expression === LIGHTWEIGHT_PROBE_SOURCE;
        const contextId = typeof params.contextId === 'number' ? params.contextId : undefined;
        if ((!isFull && !isLight) || (contextId !== undefined && this.contexts.get(contextId) !== 'main')) {
          fail();
          return;
        }
        const payload: Record<string, unknown> = {
          href: this.frame.href,
          title: this.frame.title ?? '',
          viewport: this.frame.viewport,
          iframes: this.frame.iframes,
        };
        if (isFull) {
          payload.nodes = this.frame.nodes;
          payload.truncated = false;
        }
        ok({ result: { type: 'string', value: JSON.stringify(payload) } });
        return;
      }
      case 'Page.captureScreenshot': {
        if (this.png === null) {
          this.png = Buffer.from(encodePng(rgbaSolid(SHOT_W, SHOT_H, [20, 40, 60]), SHOT_W, SHOT_H)).toString(
            'base64',
          );
        }
        ok({ data: this.png });
        return;
      }
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText':
        ok();
        return;
      case 'Performance.getMetrics':
        ok({
          metrics: [
            { name: 'JSHeapUsedSize', value: 2_048 },
            { name: 'LayoutCount', value: 1 },
            { name: 'ScriptDuration', value: 0.1 },
            { name: 'TaskDuration', value: 0.2 },
          ],
        });
        return;
      default:
        fail();
    }
  }

  async spawnOwned(spec: { command: string; args: string[] }): Promise<ProcessHandle> {
    const args = spec.args;
    let stdout = '';
    let code = 0;
    if (args[0] === 'version') {
      stdout = 'Android Debug Bridge version 1.0.41\n';
    } else if (args[0] === 'devices') {
      stdout = `List of devices attached\n${SERIAL}\tdevice\n`;
    } else {
      const rest = args[0] === '-s' ? args.slice(2) : args;
      if (rest[0] === 'forward' && rest[1] === 'tcp:0' && rest[2]?.startsWith('localabstract:')) {
        const socket = rest[2].slice('localabstract:'.length);
        const port = this.nextPort;
        this.nextPort += 1;
        this.forwards.set(port, socket);
        this.activeForwards.set(port, socket);
        stdout = `${port}\n`;
      } else if (rest[0] === 'forward' && rest[1] === '--remove' && rest[2]?.startsWith('tcp:')) {
        const port = Number(rest[2].slice(4));
        this.forwards.delete(port);
        this.activeForwards.delete(port);
      } else if (rest[0] === 'shell' && rest[1] === 'pidof') {
        stdout = rest[2] === PKG ? '4242\n' : '';
        code = rest[2] === PKG ? 0 : 1;
      } else if (rest[0] === 'shell' && rest[1] === 'cat' && rest[2] === '/proc/net/unix') {
        stdout = [
          'Num       RefCount Protocol Flags    Type St Inode Path',
          '0000000000000000: 00000002 00000000 00010000 0001 01 555 @webview_devtools_remote_4242',
        ].join('\n');
      } else {
        code = 1;
      }
    }
    return {
      pid: 30_000,
      owned: true,
      killTree: async () => undefined,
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

  async httpFetch(req: { url: string; method: string }): Promise<HttpResponse> {
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/json\/list$/.exec(req.url);
    if (!match || this.activeForwards.get(Number(match[1])) !== 'webview_devtools_remote_4242') {
      return { status: 404, headers: {}, body: new TextEncoder().encode('not found') };
    }
    const body = JSON.stringify([
      { id: 'contract-page', type: 'page', title: 'Contract', url: `${ORIGIN}/home?token=contract-secret` },
    ]);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(body),
    };
  }
}

let contractClock: FakeClock = new FakeClock();

runAdapterContractSuite({
  name: 'WebViewCdpAdapter contract (in-memory fake CDP device)',
  adapterFactory: () => {
    const clock = new FakeClock();
    contractClock = clock;
    const backend = new ContractBackend();
    const host: HostPorts = {
      clock,
      ids: new FakeIds(),
      logger: new FakeLogger(),
      secrets: new FakeSecrets(),
      workspace: new FakeWorkspace('E:/workspace', 'E:/data'),
      process: backend,
    };
    const config = validateConfig({
      humanize: false,
      targets: { android: { adb_path: 'adb', default_timeout_ms: 5_000, webview_cdp: true } },
      safety: { allowed_packages: [PKG], allowed_origins: [ORIGIN] },
    });
    return createWebViewCdpAdapter({
      config,
      host,
      transportFactory: (transportOptions) => new ContractTransport(transportOptions, backend),
    });
  },
  forbidAtomic: true,
  capabilities: [...WEBVIEW_CDP_CAPABILITIES],
  fixtures: {
    timeout_ms: 5_000,
    operationContext: ({ timeout_ms, aborted }) => {
      const controller = new AbortController();
      if (aborted) controller.abort(new Error('contract abort'));
      const ctx: OperationContext = {
        signal: controller.signal,
        deadline: { mono_deadline_ms: contractClock.mono_now_ms() + (timeout_ms ?? 5_000) },
        trace: { principal_id: 'contract-suite', request_id: 'req-contract', epoch: EPOCH },
      };
      return ctx;
    },
  },
});
