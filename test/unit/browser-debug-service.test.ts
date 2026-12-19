import { describe, expect, it } from 'vitest';
import {
  BrowserDebugService,
  collectDebugDomSnapshot,
  type DebugDomDocumentLike,
  type DebugDomElementLike,
  type DebugDomRectLike,
  type DebugDomStyleLike,
  type DebugDomWindowLike,
  type DebugInspectNode,
} from '../../src/optional/explorer/browser-debug-service.js';
import { validateConfig } from '../../src/config/validate-config.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';

function box(x: number, y: number, w: number, h: number): DebugDomRectLike {
  return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
}

/** 轻量假 DOM：只实现采集函数实际使用的标准接口，便于在纯 Node 单测中验证 DOM 逻辑。 */
class FakeElement implements DebugDomElementLike {
  readonly tagName: string;
  parentElement: DebugDomElementLike | null = null;
  readonly own: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  rect: DebugDomRectLike;
  computed: DebugDomStyleLike = { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default' };
  innerText = '';
  isContentEditable = false;
  onclick: unknown = undefined;
  disabled?: boolean;
  readOnly?: boolean;
  constructor(
    tag: string,
    opts: {
      rect?: DebugDomRectLike;
      attrs?: Record<string, string>;
      text?: string;
      style?: Partial<DebugDomStyleLike>;
      disabled?: boolean;
    } = {},
  ) {
    this.tagName = tag;
    this.rect = opts.rect ?? box(0, 0, 100, 20);
    for (const [key, value] of Object.entries(opts.attrs ?? {})) this.attrs.set(key, value);
    if (opts.text !== undefined) this.innerText = opts.text;
    if (opts.style !== undefined) Object.assign(this.computed, opts.style);
    if (opts.disabled === true) this.attrs.set('disabled', '');
  }
  append(...children: FakeElement[]): FakeElement {
    for (const child of children) {
      child.parentElement = this;
      this.own.push(child);
    }
    return this;
  }
  get children(): FakeElement[] {
    return this.own;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  getBoundingClientRect(): DebugDomRectLike {
    return this.rect;
  }
  descendants(): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement): void => {
      for (const child of el.own) {
        out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function fakeDom(options: { width?: number; height?: number } = {}): {
  doc: DebugDomDocumentLike;
  win: DebugDomWindowLike;
  body: FakeElement;
} {
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const body = new FakeElement('BODY', { rect: box(0, 0, width, height) });
  const doc: DebugDomDocumentLike = {
    title: 'Fixture',
    body,
    querySelectorAll(selector: string): ArrayLike<DebugDomElementLike> {
      const all = body.descendants();
      if (selector === 'body *') return all;
      if (selector === '[data-dsh-autotest-ref]') {
        return all.filter((el) => el.hasAttribute('data-dsh-autotest-ref'));
      }
      if (selector === '[id]') {
        return all.filter((el) => (el.getAttribute('id') ?? '') !== '');
      }
      return [];
    },
  };
  const win: DebugDomWindowLike = {
    innerWidth: width,
    innerHeight: height,
    location: { href: 'https://example.test/' },
    getComputedStyle: (el) => (el as FakeElement).computed,
  };
  return { doc, win, body };
}

interface HarnessOptions {
  /** 返回 Error 时模拟特定启动参数失败；返回 null 表示启动成功。 */
  onLaunch?: (options: Record<string, unknown>, callIndex: number) => Error | null;
  onClick?: () => void;
  withCdp?: boolean;
  gotoError?: (url: string) => Error | null;
  /** 模拟服务端重定向后页面最终落到的 URL。 */
  gotoFinalUrl?: (url: string) => string;
  /** 首次执行采集函数时抛出的瞬时错误（模拟导航销毁旧执行上下文）。 */
  evaluateErrorOnce?: string;
  config?: ResolvedConfig;
}

function harness(dom?: { doc: DebugDomDocumentLike; win: DebugDomWindowLike }, options: HarnessOptions = {}) {
  const launches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const evaluated: unknown[] = [];
  const clicks: Array<[number, number]> = [];
  const typed: string[] = [];
  const pressed: string[] = [];
  const fills: Array<{ selector: string; value: string }> = [];
  const moves: Array<[number, number]> = [];
  const wheels: Array<[number, number, number, number]> = [];
  const navigations: Array<{ kind: string; url?: string }> = [];
  const touchEvents: Array<Record<string, unknown>> = [];
  const cdpCreations: string[] = [];
  const cdpSends: Array<{ method: string; params: Record<string, unknown> }> = [];
  const cdpListeners = new Map<string, Set<(event: any) => Promise<void>>>();
  let closed = 0;
  let lastMouseX = 0;
  let lastMouseY = 0;
  const pageList: any[] = [];
  let lastOwnPages: any[] = [];
  const routeHandlers: Array<(route: any, request?: any) => Promise<void>> = [];

  const makePage = (contextOptions: Record<string, unknown>) => {
    const viewport = (contextOptions.viewport as { width: number; height: number } | undefined) ?? {
      width: 1280,
      height: 720,
    };
    const pageState = { url: 'about:blank', closed: false };
    let evaluateFailed = false;
    const page: any = {
      goto: async (url: string, gotoOptions?: Record<string, unknown>) => {
        navigations.push({ kind: 'goto', url });
        const failure = options.gotoError?.(url);
        if (failure) throw failure;
        pageState.url = options.gotoFinalUrl?.(url) ?? url;
        void gotoOptions;
      },
      goBack: async () => {
        navigations.push({ kind: 'back' });
        pageState.url = 'https://example.test/previous';
        return null;
      },
      goForward: async () => {
        navigations.push({ kind: 'forward' });
        pageState.url = 'https://example.test/next';
        return null;
      },
      reload: async () => {
        navigations.push({ kind: 'reload' });
        return null;
      },
      url: () => pageState.url,
      isClosed: () => pageState.closed,
      close: async () => {
        pageState.closed = true;
      },
      viewportSize: () => viewport,
      screenshot: async () => Buffer.from('jpeg-bytes'),
      evaluate: async (fn: (input?: unknown) => unknown, arg?: unknown) => {
        if (
          dom !== undefined &&
          fn === collectDebugDomSnapshot &&
          options.evaluateErrorOnce !== undefined &&
          !evaluateFailed
        ) {
          evaluateFailed = true;
          throw new Error(options.evaluateErrorOnce);
        }
        evaluated.push(fn);
        // 采集函数通过 page.evaluate(collectDebugDomSnapshot) 执行；其他滚动兜底返回 undefined。
        if (dom !== undefined && fn === collectDebugDomSnapshot) return fn(dom);
        return fn(arg);
      },
      mouse: {
        click: async (x: number, y: number) => {
          clicks.push([x, y]);
          options.onClick?.();
        },
        move: async (x: number, y: number) => {
          moves.push([x, y]);
          lastMouseX = x;
          lastMouseY = y;
        },
        wheel: async (dx: number, dy: number) => {
          wheels.push([lastMouseX, lastMouseY, dx, dy]);
        },
      },
      keyboard: {
        type: async (text: string) => {
          typed.push(text);
        },
        press: async (key: string) => {
          pressed.push(key);
        },
      },
      locator: (selector: string) => ({
        first: () => ({
          fill: async (value: string) => {
            fills.push({ selector, value });
          },
        }),
      }),
      once: () => undefined,
      waitForTimeout: async () => undefined,
      waitForLoadState: async () => undefined,
    };
    return page;
  };

  const makeContext = (contextOptions: Record<string, unknown>) => {
    const ownPages: any[] = [];
    lastOwnPages = ownPages;
    const context: any = {
      pages: () => ownPages.slice(),
      route: async (_pattern: unknown, handler: any) => {
        routeHandlers.push(handler);
      },
      newPage: async () => {
        const page = makePage(contextOptions);
        ownPages.push(page);
        pageList.push(page);
        return page;
      },
    };
    if (options.withCdp === true) {
      context.newCDPSession = async (page: any) => {
        cdpCreations.push(String(page.url()));
        return {
          send: async (method: string, params: Record<string, unknown>) => {
            cdpSends.push({ method, params });
            if (method === 'Input.dispatchTouchEvent') touchEvents.push({ method, ...params });
          },
          on: (event: string, handler: (payload: any) => Promise<void>) => {
            const listeners = cdpListeners.get(event) ?? new Set();
            listeners.add(handler);
            cdpListeners.set(event, listeners);
          },
          off: (event: string, handler: (payload: any) => Promise<void>) => {
            cdpListeners.get(event)?.delete(handler);
          },
        };
      };
    }
    return context;
  };

  const browser = {
    newContext: async (contextOptions: Record<string, unknown>) => {
      contexts.push(contextOptions);
      return makeContext(contextOptions);
    },
    close: async () => {
      closed += 1;
    },
  };

  const fake = {
    devices: {
      'iPhone 13': {
        viewport: { width: 390, height: 664 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      },
    },
    chromium: {
      launch: async (launchOptions: Record<string, unknown>) => {
        const failure = options.onLaunch?.(launchOptions, launches.length);
        launches.push(launchOptions);
        if (failure) throw failure;
        return browser;
      },
    },
    firefox: {
      launch: async (launchOptions: Record<string, unknown>) => {
        const failure = options.onLaunch?.(launchOptions, launches.length);
        launches.push(launchOptions);
        if (failure) throw failure;
        return browser;
      },
    },
    webkit: {
      launch: async (launchOptions: Record<string, unknown>) => {
        const failure = options.onLaunch?.(launchOptions, launches.length);
        launches.push(launchOptions);
        if (failure) throw failure;
        return browser;
      },
    },
  };
  const audits: Array<Record<string, unknown>> = [];
  const core = {
    clock: { wall_now_ms: () => 1234, mono_now_ms: () => 1234 },
    logger: { log: () => undefined },
    config: options.config ?? validateConfig({}),
    audit: async (record: Record<string, unknown>) => {
      audits.push(record);
    },
  };
  return {
    service: new BrowserDebugService(core as never, async () => fake),
    launches,
    audits,
    contexts,
    evaluated,
    clicks,
    typed,
    pressed,
    fills,
    moves,
    wheels,
    navigations,
    touchEvents,
    cdpCreations,
    cdpSends,
    emitCdp: async (event: string, payload: unknown) => {
      for (const handler of [...(cdpListeners.get(event) ?? [])]) await handler(payload);
    },
    pageList,
    routeHandlers,
    addPage: (url: string) => {
      const page = makePage(contexts[contexts.length - 1] ?? {});
      page.url = () => url;
      lastOwnPages.push(page);
      pageList.push(page);
      return page;
    },
    closed: () => closed,
  };
}

async function openId(h: ReturnType<typeof harness>): Promise<string> {
  const opened = await h.service.open('explorer:p', {});
  return String(opened.session_id);
}

function parentOf(nodes: DebugInspectNode[], index: number): DebugInspectNode | undefined {
  const parentIndex = nodes[index]?.parent_index;
  return parentIndex === undefined ? undefined : nodes[parentIndex];
}

describe('Playwright browser debug service', () => {
  it('opens visible Chromium on about:blank without any lease or navigation', async () => {
    const h = harness();
    const session = await h.service.open('explorer:p', {});
    expect(h.launches).toEqual([{ headless: false, browser: 'chromium' }]);
    expect(h.contexts).toEqual([{ serviceWorkers: 'block' }]);
    expect(session).toMatchObject({
      url: 'about:blank',
      device: null,
      viewport: { width: 1280, height: 720 },
    });
    expect(h.service.status().sessions).toHaveLength(1);
  });
  it('supports auto URL, mobile device descriptor and custom viewport override', async () => {
    const h = harness();
    expect((await h.service.listDevices())[0]).toMatchObject({ name: 'iPhone 13', isMobile: true });
    const session = await h.service.open('explorer:p', { url: 'https://example.com/', device: 'iPhone 13' });
    expect(session).toMatchObject({
      url: 'https://example.com/',
      device: 'iPhone 13',
      viewport: { width: 390, height: 664 },
    });
    expect(h.contexts[0]).toMatchObject({
      viewport: { width: 390, height: 664 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    });
    const custom = await h.service.open('explorer:p', { viewport_width: 430, viewport_height: 932 });
    expect(custom).toMatchObject({ viewport: { width: 430, height: 932 } });
    expect(h.contexts[1]).toMatchObject({ viewport: { width: 430, height: 932 } });
  });
  it('validates URLs, device names, viewport bounds and unknown fields', async () => {
    const h = harness();
    await expect(h.service.open('explorer:p', { url: 'file:///etc/passwd' })).rejects.toMatchObject({
      safe: { details: { pointer: '/url' } },
    });
    await expect(h.service.open('explorer:p', { url: 'https://u:p@example.com' })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT' },
    });
    await expect(h.service.open('explorer:p', { device: 'No Such Phone' })).rejects.toMatchObject({
      safe: { details: { pointer: '/device' } },
    });
    await expect(h.service.open('explorer:p', { viewport_width: 400 })).rejects.toMatchObject({
      safe: { details: { pointer: '/viewport_width' } },
    });
    await expect(
      h.service.open('explorer:p', { viewport_width: 100, viewport_height: 900 }),
    ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
    await expect(h.service.open('explorer:p', { command: 'calc.exe' })).rejects.toMatchObject({
      safe: { details: { pointer: '/command' } },
    });
  });
  it('captures JPEG screenshots only from existing sessions and cleans up on close/dispose', async () => {
    const h = harness();
    const opened = await h.service.open('explorer:p', {});
    const id = String(opened.session_id);
    const shot = await h.service.screenshot({ session_id: id });
    expect(shot).toMatchObject({ media_type: 'image/jpeg' });
    expect(Buffer.from(String(shot.data_base64), 'base64').toString()).toBe('jpeg-bytes');
    await expect(h.service.screenshot({ session_id: 'missing' })).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
    expect(await h.service.close({ session_id: id })).toEqual({ session_id: id, closed: true });
    expect(h.closed()).toBe(1);
    await expect(h.service.screenshot({ session_id: id })).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
    await h.service.open('explorer:p', {});
    await h.service.dispose();
    expect(h.closed()).toBe(2);
    expect(h.service.status().sessions).toEqual([]);
  });
});

describe('browser debug DOM inspection', () => {
  it('retries transient navigation execution-context loss during inspect', async () => {
    const fixture = fakeDom();
    fixture.body.append(new FakeElement('BUTTON', { text: 'Recover', rect: box(10, 10, 80, 24) }));
    const h = harness(
      { doc: fixture.doc, win: fixture.win },
      { evaluateErrorOnce: 'Execution context was destroyed, most likely because of a navigation.' },
    );
    const id = await openId(h);
    const snapshot = await h.service.inspect({ session_id: id });
    expect(snapshot.title).toBe('Fixture');
    expect((snapshot.elements as Array<{ name: string }>).some((element) => element.name === 'Recover')).toBe(
      true,
    );
    expect(h.evaluated.filter((fn) => fn === collectDebugDomSnapshot)).toHaveLength(1);
  });
  it('collects visible controls with a real ancestor hierarchy, refs and identity metadata', () => {
    const fixture = fakeDom();
    const { body, doc, win } = fixture;
    const root = new FakeElement('DIV', { attrs: { id: 'root' }, rect: box(0, 0, 1280, 720) });
    const plainText = new FakeElement('DIV', {
      text: 'A plain wrapper with lots of text',
      rect: box(0, 0, 1280, 720),
    });
    // 模拟上一轮会话遗留的调试 ref：本轮采集必须清除，不能把旧节点当可执行元素。
    plainText.setAttribute('data-dsh-autotest-ref', 'wref-999');
    const main = new FakeElement('MAIN', { rect: box(0, 0, 1280, 720) });
    const section = new FakeElement('SECTION', {
      attrs: { 'aria-label': 'Account' },
      rect: box(0, 0, 600, 400),
    });
    const heading = new FakeElement('H1', { text: 'Account settings', rect: box(10, 10, 300, 30) });
    const form = new FakeElement('FORM', { rect: box(0, 50, 600, 300) });
    const label = new FakeElement('LABEL', { text: 'Name', rect: box(10, 60, 80, 20) });
    const input = new FakeElement('INPUT', {
      attrs: { id: 'username', placeholder: 'name', name: 'username', 'data-testid': 'username-input' },
      rect: box(100, 60, 200, 30),
    });
    const save = new FakeElement('BUTTON', {
      attrs: { 'data-testid': 'save-button' },
      text: 'Save',
      rect: box(100, 100, 80, 30),
    });
    const disabled = new FakeElement('BUTTON', {
      text: 'Disabled',
      rect: box(200, 100, 80, 30),
      disabled: true,
    });
    const password = new FakeElement('INPUT', {
      attrs: { type: 'password', placeholder: 'Password' },
      rect: box(100, 140, 200, 30),
    });
    const select = new FakeElement('SELECT', {
      attrs: { 'aria-label': 'Country', name: 'country' },
      rect: box(100, 180, 200, 30),
    });
    const avatar = new FakeElement('IMG', { attrs: { alt: 'Avatar' }, rect: box(10, 10, 40, 40) });
    const clickableDiv = new FakeElement('DIV', { text: 'Increment', rect: box(400, 100, 90, 30) });
    clickableDiv.onclick = () => undefined;
    const hiddenDisplay = new FakeElement('BUTTON', {
      text: 'Display hidden',
      rect: box(10, 300, 80, 20),
      style: { display: 'none' },
    });
    const hiddenVisibility = new FakeElement('BUTTON', {
      text: 'Visibility hidden',
      rect: box(10, 300, 80, 20),
      style: { visibility: 'hidden' },
    });
    const hiddenOpacity = new FakeElement('BUTTON', {
      text: 'Opacity hidden',
      rect: box(10, 300, 80, 20),
      style: { opacity: '0' },
    });
    const zeroArea = new FakeElement('BUTTON', { text: 'Zero', rect: box(10, 300, 0, 0) });
    const offscreen = new FakeElement('BUTTON', { text: 'Offscreen', rect: box(2000, 0, 80, 20) });
    form.append(label, input, save, disabled, password, select);
    section.append(heading, form, avatar, clickableDiv);
    main.append(section);
    root.append(plainText, main, hiddenDisplay, hiddenVisibility, hiddenOpacity, zeroArea, offscreen);
    body.append(root);

    const snapshot = collectDebugDomSnapshot({ doc, win });
    expect(snapshot).toMatchObject({
      url: 'https://example.test/',
      title: 'Fixture',
      viewport: { width: 1280, height: 720 },
      total_elements: 8,
      total_nodes: 14,
      truncated: false,
    });
    expect(snapshot.elements.map((element) => `${element.role}:${element.name}`)).toEqual([
      'heading:Account settings',
      'textbox:name',
      'button:Save',
      'button:Disabled',
      'textbox:Password',
      'combobox:Country',
      'img:Avatar',
      'div:Increment',
    ]);
    expect(snapshot.elements.map((element) => element.ref)).toEqual([
      'wref-1',
      'wref-2',
      'wref-3',
      'wref-4',
      'wref-5',
      'wref-6',
      'wref-7',
      'wref-8',
    ]);
    const byName = new Map(snapshot.elements.map((element) => [element.name, element]));
    expect(byName.get('name')).toMatchObject({
      role: 'textbox',
      inputable: true,
      clickable: true,
      read_only: false,
      dom_id: 'username',
      test_id: 'username-input',
      xpath: '//*[@id="username"]',
      css_path: '#username',
      bounds: { x: 100, y: 60, w: 200, h: 30 },
    });
    expect(byName.get('Save')).toMatchObject({
      test_id: 'save-button',
      xpath: '//*[@id="root"]/main[1]/section[1]/form[1]/button[1]',
      css_path:
        '#root > main:nth-of-type(1) > section:nth-of-type(1) > form:nth-of-type(1) > button:nth-of-type(1)',
    });
    expect(byName.get('Password')).toMatchObject({ sensitive: true, inputable: true });
    expect(byName.get('Disabled')).toMatchObject({
      enabled: false,
      clickable: false,
      inputable: false,
      read_only: true,
    });
    expect(byName.get('Country')).toMatchObject({ role: 'combobox', inputable: false });
    expect(byName.get('Increment')).toMatchObject({ clickable: true, read_only: false });
    expect(byName.get('Avatar')).toMatchObject({ read_only: true, clickable: false });

    // 元素 ref 必须落到真实 DOM 上供 locator.fill 使用；旧 ref 与普通容器没有 ref。
    expect(save.getAttribute('data-dsh-autotest-ref')).toBe('wref-3');
    expect(input.getAttribute('data-dsh-autotest-ref')).toBe('wref-2');
    expect(plainText.getAttribute('data-dsh-autotest-ref')).toBeNull();
    expect(section.getAttribute('data-dsh-autotest-ref')).toBeNull();

    const nodes = snapshot.nodes;
    expect(nodes).toHaveLength(14);
    expect(nodes[0]).toMatchObject({ role: 'body', depth: 0 });
    expect(nodes[0]?.parent_index).toBeUndefined();
    const rootIndex = nodes.findIndex((node) => node.dom_id === 'root');
    expect(rootIndex).toBeGreaterThan(0);
    expect(parentOf(nodes, rootIndex)).toMatchObject({ role: 'body' });
    const sectionIndex = nodes.findIndex((node) => node.role === 'section');
    expect(nodes[sectionIndex]).toMatchObject({ name: 'Account', depth: 3 });
    expect(parentOf(nodes, sectionIndex)).toMatchObject({ role: 'main' });
    const formIndex = nodes.findIndex((node) => node.role === 'form');
    expect(parentOf(nodes, formIndex)).toMatchObject({ role: 'section' });
    const saveIndex = nodes.findIndex((node) => node.test_id === 'save-button');
    expect(saveIndex).toBeGreaterThan(0);
    expect(parentOf(nodes, saveIndex)).toMatchObject({ role: 'form' });
    expect(nodes[saveIndex]).toMatchObject({ role: 'button', name: 'Save', ref: 'wref-3', read_only: false });
    expect(nodes[saveIndex]?.depth).toBe((parentOf(nodes, saveIndex)?.depth ?? -1) + 1);
    const inputIndex = nodes.findIndex((node) => node.test_id === 'username-input');
    expect(parentOf(nodes, inputIndex)).toMatchObject({ role: 'form' });
    expect(nodes[inputIndex]?.ref).toBe('wref-2');
    // 普通文本容器既不是控件也不是祖先时，不应污染结构树。
    expect(nodes.some((node) => node.name.includes('plain wrapper'))).toBe(false);
    // 不可见/零面积/视口外控件不得进入元素列表或结构树。
    for (const name of ['Display hidden', 'Visibility hidden', 'Opacity hidden', 'Zero', 'Offscreen']) {
      expect(nodes.some((node) => node.name === name)).toBe(false);
      expect(snapshot.elements.some((element) => element.name === name)).toBe(false);
    }
    for (const [index, node] of nodes.entries()) {
      if (node.parent_index === undefined) {
        expect(node.depth).toBe(0);
      } else {
        expect(node.parent_index).toBeLessThan(index);
        expect(node.depth).toBe((nodes[node.parent_index]?.depth ?? -1) + 1);
      }
    }
  });

  it('gives the element budget to real controls instead of earlier plain text wrappers', () => {
    const { body, doc, win } = fakeDom();
    for (let i = 0; i < 300; i += 1) {
      const wrapper = new FakeElement('DIV', {
        text: `Generic wrapper ${i}`,
        rect: box((i % 10) * 100, Math.floor(i / 10) * 24, 90, 20),
      });
      body.append(wrapper);
    }
    const action = new FakeElement('BUTTON', { text: 'Real action', rect: box(0, 0, 90, 24) });
    body.append(action);
    const snapshot = collectDebugDomSnapshot({ doc, win });
    expect(snapshot.total_elements).toBe(1);
    expect(snapshot.elements).toEqual([
      expect.objectContaining({ ref: 'wref-1', role: 'button', name: 'Real action' }),
    ]);
    expect(snapshot.nodes.map((node) => node.role)).toEqual(['body', 'button']);
    expect(snapshot.truncated).toBe(false);
  });

  it('anchors unique ids and falls back to structural paths for duplicate ids', () => {
    const { body, doc, win } = fakeDom();
    const duplicateA = new FakeElement('DIV', { attrs: { id: 'dup' }, rect: box(0, 0, 400, 100) });
    duplicateA.append(new FakeElement('BUTTON', { text: 'Alpha', rect: box(10, 10, 80, 20) }));
    const duplicateB = new FakeElement('DIV', { attrs: { id: 'dup' }, rect: box(0, 110, 400, 100) });
    duplicateB.append(new FakeElement('BUTTON', { text: 'Beta', rect: box(10, 110, 80, 20) }));
    const panel = new FakeElement('DIV', { attrs: { id: 'panel-2' }, rect: box(0, 220, 400, 100) });
    panel.append(new FakeElement('BUTTON', { text: 'Gamma', rect: box(10, 220, 80, 20) }));
    body.append(duplicateA, duplicateB, panel);

    const snapshot = collectDebugDomSnapshot({ doc, win });
    const byName = new Map(snapshot.elements.map((element) => [element.name, element]));
    const alpha = byName.get('Alpha')!;
    const beta = byName.get('Beta')!;
    const gamma = byName.get('Gamma')!;
    // 重复 id 不能作为唯一锚点，否则 XPath/CSS 会同时命中两个容器。
    expect(alpha).toMatchObject({
      xpath: '/body[1]/div[1]/button[1]',
      css_path: 'body:nth-of-type(1) > div:nth-of-type(1) > button:nth-of-type(1)',
    });
    expect(alpha.xpath).not.toContain('@id');
    expect(alpha.css_path).not.toContain('#dup');
    expect(beta.css_path).toBe('body:nth-of-type(1) > div:nth-of-type(2) > button:nth-of-type(1)');
    expect(gamma).toMatchObject({
      xpath: '//*[@id="panel-2"]/button[1]',
      css_path: '#panel-2 > button:nth-of-type(1)',
    });
    // 结构树节点共享同一份定位信息，供树面板复制与定位。
    const gammaNode = snapshot.nodes.find((node) => node.ref === gamma.ref);
    expect(gammaNode).toMatchObject({
      xpath: '//*[@id="panel-2"]/button[1]',
      css_path: '#panel-2 > button:nth-of-type(1)',
    });
  });

  it('caps elements at 250 with unique sequential refs while the tree keeps container context', () => {
    const { body, doc, win } = fakeDom();
    const buttons: FakeElement[] = [];
    for (let i = 0; i < 300; i += 1) {
      const button = new FakeElement('BUTTON', {
        text: `Action ${i}`,
        rect: box((i % 10) * 100, Math.floor(i / 10) * 24, 90, 20),
      });
      buttons.push(button);
      body.append(button);
    }
    const snapshot = collectDebugDomSnapshot({ doc, win });
    expect(snapshot.elements).toHaveLength(250);
    expect(snapshot.elements[0]).toMatchObject({ ref: 'wref-1', name: 'Action 0' });
    expect(snapshot.elements[249]?.ref).toBe('wref-250');
    expect(new Set(snapshot.elements.map((element) => element.ref)).size).toBe(250);
    expect(snapshot.total_elements).toBe(300);
    expect(snapshot.truncated).toBe(true);
    expect(buttons[0]?.getAttribute('data-dsh-autotest-ref')).toBe('wref-1');
    expect(buttons[250]?.getAttribute('data-dsh-autotest-ref')).toBeNull();
    expect(snapshot.nodes).toHaveLength(301);
    expect(snapshot.nodes[1]).toMatchObject({ ref: 'wref-1', parent_index: 0, depth: 1 });
    expect(snapshot.nodes[300]).toMatchObject({ parent_index: 0, depth: 1 });
    expect(snapshot.nodes[300]?.ref).toBeUndefined();
  });

  it('ignores presentation roles and keeps readonly/disabled controls non-editable', () => {
    const { body, doc, win } = fakeDom();
    const presentation = new FakeElement('DIV', {
      attrs: { role: 'presentation' },
      rect: box(0, 0, 200, 100),
    });
    presentation.append(new FakeElement('SPAN', { text: 'decor', rect: box(0, 0, 200, 100) }));
    const readonlyInput = new FakeElement('INPUT', {
      attrs: { placeholder: 'Readonly note', readonly: '' },
      rect: box(10, 10, 100, 20),
    });
    const ariaReadonly = new FakeElement('INPUT', {
      attrs: { 'aria-label': 'Locked', 'aria-readonly': 'true' },
      rect: box(10, 40, 100, 20),
    });
    const nativeDisabled = new FakeElement('BUTTON', {
      text: 'Off',
      rect: box(10, 70, 60, 20),
    });
    nativeDisabled.disabled = true;
    body.append(presentation, readonlyInput, ariaReadonly, nativeDisabled);

    const snapshot = collectDebugDomSnapshot({ doc, win });
    expect(snapshot.elements.map((element) => element.name)).toEqual(['Readonly note', 'Locked', 'Off']);
    expect(snapshot.elements.every((element) => element.inputable === false)).toBe(true);
    expect(snapshot.elements[2]).toMatchObject({
      enabled: false,
      clickable: false,
      read_only: true,
    });
    expect(snapshot.nodes.some((node) => node.role === 'presentation')).toBe(false);
    expect(snapshot.nodes.some((node) => node.name === 'decor')).toBe(false);
  });

  it('caps deep/large trees at 600 nodes and still marks the snapshot truncated', () => {
    const { body, doc, win } = fakeDom({ width: 1400, height: 900 });
    for (let i = 0; i < 700; i += 1) {
      body.append(
        new FakeElement('BUTTON', {
          text: `Node ${i}`,
          rect: box((i % 20) * 60, Math.floor(i / 20) * 20, 55, 18),
        }),
      );
    }
    const snapshot = collectDebugDomSnapshot({ doc, win });
    expect(snapshot.elements).toHaveLength(250);
    expect(snapshot.nodes).toHaveLength(600);
    expect(snapshot.total_nodes).toBe(701);
    expect(snapshot.nodes[599]).toMatchObject({ parent_index: 0, depth: 1, name: 'Node 598' });
    expect(snapshot.truncated).toBe(true);
  });

  it('serializes the collector into the page and returns its session-scoped snapshot', async () => {
    const fixture = fakeDom();
    const main = new FakeElement('MAIN', { rect: box(0, 0, 1280, 720) });
    const save = new FakeElement('BUTTON', {
      attrs: { 'data-testid': 'save' },
      text: 'Save',
      rect: box(20, 20, 80, 30),
    });
    main.append(save);
    fixture.body.append(main);
    const h = harness({ doc: fixture.doc, win: fixture.win });
    const id = await openId(h);
    const snapshot = await h.service.inspect({ session_id: id });
    expect(h.evaluated).toEqual([collectDebugDomSnapshot]);
    expect(snapshot).toMatchObject({
      session_id: id,
      url: 'https://example.test/',
      title: 'Fixture',
      viewport: { width: 1280, height: 720 },
      total_elements: 1,
      total_nodes: 3,
      truncated: false,
    });
    const nodes = snapshot.nodes as DebugInspectNode[];
    const saveIndex = nodes.findIndex((node) => node.test_id === 'save');
    expect(saveIndex).toBe(2);
    expect(parentOf(nodes, saveIndex)).toMatchObject({ role: 'main' });
    await expect(h.service.inspect({ session_id: id, extra: true })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/extra' } },
    });
    await expect(h.service.inspect({ session_id: 'missing' })).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
  });
});

describe('browser debug input dispatch', () => {
  it('dispatches real clicks, keyboard input and ref fills to the debug page', async () => {
    const h = harness();
    const id = await openId(h);
    expect(await h.service.act({ session_id: id, action: 'click', x: 12, y: 34 })).toMatchObject({
      session_id: id,
      applied: true,
      action: 'click',
      page_id: 'page-1',
      url: 'about:blank',
    });
    await h.service.act({ session_id: id, action: 'type', text: 'hello' });
    await h.service.act({ session_id: id, action: 'type', text: 'world', ref: 'wref-3' });
    await h.service.act({ session_id: id, action: 'press', key: 'Enter' });
    expect(h.clicks).toEqual([[12, 34]]);
    expect(h.typed).toEqual(['hello']);
    expect(h.fills).toEqual([{ selector: '[data-dsh-autotest-ref="wref-3"]', value: 'world' }]);
    expect(h.pressed).toEqual(['Enter']);
    // 插件内嵌调试浏览器同样是受控人工动作：每次输入派发自动留痕且不记录原文。
    expect(h.audits.map((row) => row.action)).toEqual([
      'browser_debug.click',
      'browser_debug.type',
      'browser_debug.type',
      'browser_debug.press',
    ]);
    expect(h.audits[0]).toMatchObject({
      kind: 'action',
      principal_id: 'explorer:p',
      outcome: 'ok',
      error_code: null,
    });
    expect(h.audits[1]?.details_safe).toMatchObject({ text_length: 5, has_ref: false });
    expect(h.audits[2]?.details_safe).toMatchObject({ text_length: 5, has_ref: true });
    expect(JSON.stringify(h.audits)).not.toContain('hello');
    expect(JSON.stringify(h.audits)).not.toContain('world');
  });

  it('rejects malformed coordinates, refs, keys and unknown fields before touching the page', async () => {
    const h = harness();
    const id = await openId(h);
    await expect(h.service.act({ session_id: id, action: 'click', x: -1, y: 4 })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/x' } },
    });
    await expect(h.service.act({ session_id: id, action: 'click', x: 5000, y: 4 })).rejects.toMatchObject({
      safe: { details: { pointer: '/x' } },
    });
    // 视口右边界本身已在像素范围之外，不能派发一次永远落空的点击。
    await expect(h.service.act({ session_id: id, action: 'click', x: 1280, y: 4 })).rejects.toMatchObject({
      safe: { details: { pointer: '/x' } },
    });
    await expect(
      h.service.act({ session_id: id, action: 'click', x: Number.NaN, y: 4 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/x' } } });
    await expect(h.service.act({ session_id: id, action: 'type', text: '' })).rejects.toMatchObject({
      safe: { details: { pointer: '/text' } },
    });
    await expect(
      h.service.act({ session_id: id, action: 'type', text: 'x', ref: 'wref-1"]' }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/ref' } } });
    await expect(h.service.act({ session_id: id, action: 'press', key: '' })).rejects.toMatchObject({
      safe: { details: { pointer: '/key' } },
    });
    await expect(
      h.service.act({ session_id: id, action: 'press', key: 'A'.repeat(33) }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/key' } } });
    await expect(h.service.act({ session_id: id, action: 'hover', x: 1, y: 2 })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/action' } },
    });
    await expect(
      h.service.act({ session_id: id, action: 'click', x: 1, y: 2, command: 'calc.exe' }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/command' } } });
    await expect(h.service.act({ session_id: 'missing', action: 'click', x: 1, y: 2 })).rejects.toMatchObject(
      { safe: { code: 'SESSION_NOT_FOUND' } },
    );
    expect(h.clicks).toEqual([]);
    expect(h.typed).toEqual([]);
    expect(h.pressed).toEqual([]);
    expect(h.fills).toEqual([]);
  });
});

describe('browser debug DOM noise filtering', () => {
  it('keeps real controls when descendants inherit pointer and decorative SVG icons no longer exhaust the budget', () => {
    const { body, doc, win } = fakeDom();
    for (let i = 0; i < 120; i += 1) {
      const x = (i % 10) * 100;
      const y = Math.floor(i / 10) * 30;
      // 链接自身与内部 span/svg/path 的 computed cursor 都是 pointer：
      // 只有链接是独立控件，后代只是继承样式的图标/文本。
      const link = new FakeElement('A', {
        text: `Item ${i}`,
        rect: box(x, y, 92, 24),
        style: { cursor: 'pointer' },
      });
      const label = new FakeElement('SPAN', {
        text: `Item ${i}`,
        rect: box(x, y, 70, 24),
        style: { cursor: 'pointer' },
      });
      const icon = new FakeElement('svg', {
        rect: box(x + 74, y, 16, 16),
        style: { cursor: 'pointer' },
      });
      const path = new FakeElement('path', {
        rect: box(x + 76, y + 2, 12, 12),
        style: { cursor: 'pointer' },
      });
      icon.append(path);
      link.append(label, icon);
      body.append(link);
    }
    // 非原生标签但自身设置了 pointer 的登录按钮仍是可点击控件；其子 span 为继承样式。
    const login = new FakeElement('DIV', {
      text: '立即登录',
      rect: box(0, 400, 80, 24),
      style: { cursor: 'pointer' },
    });
    const loginLabel = new FakeElement('SPAN', {
      text: '立即登录',
      rect: box(0, 400, 80, 24),
      style: { cursor: 'pointer' },
    });
    login.append(loginLabel);
    body.append(login);
    // 真实页面中位于文档较后位置的真实按钮（例如哔哩哔哩“换一换”）不能被噪声挤出预算。
    const swap = new FakeElement('BUTTON', { text: '换一换', rect: box(1200, 300, 40, 80) });
    body.append(swap);

    const snapshot = collectDebugDomSnapshot({ doc, win });
    const names = snapshot.elements.map((element) => element.name);
    expect(snapshot.total_elements).toBe(122);
    expect(snapshot.truncated).toBe(false);
    expect(names).toContain('换一换');
    expect(names).toContain('立即登录');
    expect(names).toContain('Item 0');
    expect(names.filter((name) => name === 'Item 0')).toHaveLength(1);
    const swapElement = snapshot.elements.find((element) => element.name === '换一换')!;
    expect(swapElement).toMatchObject({ role: 'button', clickable: true, read_only: false });
    expect(swap.getAttribute('data-dsh-autotest-ref')).toBe(swapElement.ref);
    expect(snapshot.nodes.some((node) => ['svg', 'path', 'span'].includes(node.role))).toBe(false);
  });
});

describe('browser debug scroll and swipe input', () => {
  it('dispatches wheel scrolling and rejects zero, oversized or out-of-viewport scrolls', async () => {
    const h = harness();
    const id = await openId(h);
    const result = await h.service.act({
      session_id: id,
      action: 'scroll',
      x: 100,
      y: 200,
      delta_x: 10,
      delta_y: 120,
    });
    expect(result).toMatchObject({ session_id: id, applied: true, action: 'scroll', page_id: 'page-1' });
    expect(h.moves).toEqual([[100, 200]]);
    expect(h.wheels).toEqual([[100, 200, 10, 120]]);
    await expect(
      h.service.act({ session_id: id, action: 'scroll', x: 100, y: 200, delta_x: 0, delta_y: 0 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/delta_y' } } });
    await expect(
      h.service.act({ session_id: id, action: 'scroll', x: 100, y: 200, delta_y: 4001 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/delta_y' } } });
    await expect(
      h.service.act({ session_id: id, action: 'scroll', x: 100, y: 200, delta_x: Number.NaN, delta_y: 5 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/delta_x' } } });
    await expect(
      h.service.act({ session_id: id, action: 'scroll', x: 5000, y: 200, delta_y: 5 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/x' } } });
    expect(h.wheels).toHaveLength(1);
  });

  it('maps desktop drag-swipe to wheel scrolling in the drag direction', async () => {
    const h = harness();
    const id = await openId(h);
    const result = await h.service.act({
      session_id: id,
      action: 'swipe',
      from_x: 300,
      from_y: 500,
      to_x: 300,
      to_y: 200,
      duration_ms: 120,
    });
    expect(result).toMatchObject({ applied: true, action: 'swipe' });
    expect(h.moves).toEqual([[300, 200]]);
    expect(h.wheels).toEqual([[300, 200, 0, 300]]);
    expect(h.touchEvents).toEqual([]);
    // 原地滑动不产生滚动；非法持续时间与越界坐标在派发前拒绝。
    await h.service.act({
      session_id: id,
      action: 'swipe',
      from_x: 300,
      from_y: 200,
      to_x: 300,
      to_y: 200,
    });
    expect(h.wheels).toHaveLength(1);
    await expect(
      h.service.act({
        session_id: id,
        action: 'swipe',
        from_x: 300,
        from_y: 500,
        to_x: 300,
        to_y: 200,
        duration_ms: 10,
      }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/duration_ms' } } });
    await expect(
      h.service.act({ session_id: id, action: 'swipe', from_x: 300, from_y: 500, to_x: 1300, to_y: 200 }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/to_x' } } });
  });

  it('uses real CDP touch events for touch-emulated mobile pages and reuses the CDP session', async () => {
    const h = harness(undefined, { withCdp: true });
    const opened = await h.service.open('explorer:p', { device: 'iPhone 13' });
    const id = String(opened.session_id);
    const result = await h.service.act({
      session_id: id,
      action: 'swipe',
      from_x: 200,
      from_y: 500,
      to_x: 200,
      to_y: 200,
      duration_ms: 80,
    });
    expect(result).toMatchObject({ applied: true, action: 'swipe' });
    const types = h.touchEvents.map((event) =>
      event.method === 'Input.dispatchTouchEvent' ? event.type : event.method,
    );
    expect(types[0]).toBe('touchStart');
    expect(types[types.length - 1]).toBe('touchEnd');
    expect(types.filter((type) => type === 'touchMove').length).toBeGreaterThanOrEqual(4);
    expect(h.touchEvents[0]).toMatchObject({ touchPoints: [{ x: 200, y: 500 }] });
    expect(h.wheels).toEqual([]);
    expect(h.cdpCreations).toHaveLength(1);
    await h.service.act({
      session_id: id,
      action: 'swipe',
      from_x: 200,
      from_y: 300,
      to_x: 200,
      to_y: 500,
      duration_ms: 50,
    });
    expect(h.cdpCreations).toHaveLength(1);
  });
});

describe('browser debug navigation and page tabs', () => {
  it('opens with commit-level navigation and preserves the session when initial navigation times out', async () => {
    const ok = harness();
    const opened = await ok.service.open('explorer:p', { url: 'https://example.com/' });
    expect(opened).toMatchObject({
      url: 'https://example.com/',
      navigation_status: 'completed',
      page_id: 'page-1',
      pages: [{ page_id: 'page-1', url: 'https://example.com/', active: true }],
    });
    expect(ok.navigations).toEqual([{ kind: 'goto', url: 'https://example.com/' }]);

    const slow = harness(undefined, {
      gotoError: () => {
        const error = new Error('page.goto: Timeout 15000ms exceeded.');
        error.name = 'TimeoutError';
        return error;
      },
    });
    const timedOut = await slow.service.open('explorer:p', { url: 'https://slow.example/' });
    expect(timedOut).toMatchObject({ navigation_status: 'timeout', page_id: 'page-1' });
    expect(slow.closed()).toBe(0);
    const status = slow.service.status() as { sessions: unknown[] };
    expect(status.sessions).toHaveLength(1);
  });

  it('supports goto/back/forward/reload with validation and non-fatal timeout status', async () => {
    const h = harness();
    const id = await openId(h);
    let result = await h.service.navigate({ session_id: id, op: 'goto', url: 'https://example.test/a' });
    expect(result).toMatchObject({
      applied: true,
      op: 'goto',
      navigation_status: 'completed',
      page_id: 'page-1',
      url: 'https://example.test/a',
    });
    result = await h.service.navigate({ session_id: id, op: 'back' });
    expect(result).toMatchObject({ navigation_status: 'completed', url: 'https://example.test/previous' });
    result = await h.service.navigate({ session_id: id, op: 'forward' });
    expect(result).toMatchObject({ navigation_status: 'completed', url: 'https://example.test/next' });
    result = await h.service.navigate({ session_id: id, op: 'reload' });
    expect(result).toMatchObject({ navigation_status: 'completed', url: 'https://example.test/next' });
    expect(h.navigations.map((item) => item.kind)).toEqual(['goto', 'back', 'forward', 'reload']);

    await expect(
      h.service.navigate({ session_id: id, op: 'goto', url: 'file:///etc/passwd' }),
    ).rejects.toMatchObject({
      safe: { details: { pointer: '/url' } },
    });
    await expect(h.service.navigate({ session_id: id, op: 'goto' })).rejects.toMatchObject({
      safe: { details: { pointer: '/url' } },
    });
    await expect(
      h.service.navigate({ session_id: id, op: 'back', url: 'https://example.test/' }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/url' } } });
    await expect(h.service.navigate({ session_id: id, op: 'switch_page' })).rejects.toMatchObject({
      safe: { details: { pointer: '/page_id' } },
    });
    await expect(
      h.service.navigate({ session_id: id, op: 'switch_page', page_id: 'page-99' }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/page_id' } } });
    await expect(h.service.navigate({ session_id: id, op: 'home' })).rejects.toMatchObject({
      safe: { details: { pointer: '/op' } },
    });
    await expect(
      h.service.navigate({ session_id: id, op: 'reload', command: 'calc.exe' }),
    ).rejects.toMatchObject({ safe: { details: { pointer: '/command' } } });

    const slow = harness(undefined, {
      gotoError: () => {
        const error = new Error('page.goto: Timeout 15000ms exceeded.');
        error.name = 'TimeoutError';
        return error;
      },
    });
    const slowId = await openId(slow);
    await expect(
      slow.service.navigate({ session_id: slowId, op: 'goto', url: 'https://slow.example/' }),
    ).resolves.toMatchObject({ applied: true, navigation_status: 'timeout' });
  });

  it('enforces allowed_origins on browser debug open and goto while keeping about:blank allowed', async () => {
    const h = harness(undefined, {
      config: validateConfig({ safety: { allowed_origins: ['https://allowed.test'] } }),
    });
    await expect(h.service.open('explorer:policy', { url: 'https://evil.test/' })).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    expect(h.launches).toHaveLength(0);
    const opened = await h.service.open('explorer:policy', { url: 'about:blank' });
    expect(h.contexts[0]).toMatchObject({ serviceWorkers: 'block' });
    const id = String(opened.session_id);
    const documentGuard = h.routeHandlers[0]!;
    let continued = 0;
    let aborted = 0;
    const routeFor = (url: string, resourceType: string) => ({
      route: {
        request: () => ({ resourceType: () => resourceType, url: () => url }),
        continue: async () => {
          continued += 1;
        },
        abort: async (reason?: unknown) => {
          expect(reason).toBe('blockedbyclient');
          aborted += 1;
        },
      },
    });
    await documentGuard(routeFor('https://evil.test/redirect', 'document').route);
    expect(aborted).toBe(1);
    expect(continued).toBe(0);
    await documentGuard(routeFor('https://allowed.test/ok', 'document').route);
    expect(continued).toBe(1);
    await documentGuard(routeFor('https://evil.test/app.js', 'script').route);
    expect(continued).toBe(2);
    expect(aborted).toBe(1);
    await expect(
      h.service.navigate({ session_id: id, op: 'goto', url: 'https://evil.test/x' }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await expect(
      h.service.navigate({ session_id: id, op: 'goto', url: 'https://allowed.test/x' }),
    ).resolves.toMatchObject({ applied: true, navigation_status: 'completed' });
    await h.service.close({ session_id: id });
  });

  it('reports blocked redirects as origin_not_allowed and cleans up a failed initial open', async () => {
    const blockedOpen = harness(undefined, {
      gotoError: () => new Error('page.goto: net::ERR_BLOCKED_BY_CLIENT at https://evil.test/'),
    });
    await expect(
      blockedOpen.service.open('explorer:policy', { url: 'https://allowed.test/' }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    expect(blockedOpen.closed()).toBe(1);
    expect((blockedOpen.service.status() as { sessions: unknown[] }).sessions).toHaveLength(0);

    const blockedNavigate = harness(undefined, {
      gotoError: () => new Error('page.goto: net::ERR_BLOCKED_BY_CLIENT at https://evil.test/'),
    });
    const opened = await blockedNavigate.service.open('explorer:policy', { url: 'about:blank' });
    await expect(
      blockedNavigate.service.navigate({
        session_id: String(opened.session_id),
        op: 'goto',
        url: 'https://allowed.test/',
      }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    expect((blockedNavigate.service.status() as { sessions: unknown[] }).sessions).toHaveLength(1);
    await blockedNavigate.service.close({ session_id: String(opened.session_id) });
  });

  it('rejects a disallowed final URL after redirect and resets the page to about:blank', async () => {
    const redirected = (url: string) => (url === 'https://allowed.test/' ? 'https://evil.test/landed' : url);
    const config = validateConfig({ safety: { allowed_origins: ['https://allowed.test'] } });
    const openHarness = harness(undefined, { config, gotoFinalUrl: redirected });
    await expect(
      openHarness.service.open('explorer:policy', { url: 'https://allowed.test/' }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    expect(openHarness.closed()).toBe(1);

    const navigateHarness = harness(undefined, { config, gotoFinalUrl: redirected });
    const opened = await navigateHarness.service.open('explorer:policy', { url: 'about:blank' });
    await expect(
      navigateHarness.service.navigate({
        session_id: String(opened.session_id),
        op: 'goto',
        url: 'https://allowed.test/',
      }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    const status = navigateHarness.service.status() as { sessions: Array<{ url: string }> };
    expect(status.sessions).toHaveLength(1);
    expect(status.sessions[0]?.url).toBe('about:blank');
    await navigateHarness.service.close({ session_id: String(opened.session_id) });
  });

  it('checks the newly activated popup origin after a click', async () => {
    let h: ReturnType<typeof harness> | null = null;
    h = harness(undefined, {
      config: validateConfig({ safety: { allowed_origins: ['https://allowed.test'] } }),
      onClick: () => {
        h?.addPage('https://evil.test/popup');
      },
    });
    const opened = await h.service.open('explorer:policy', { url: 'https://allowed.test/' });
    await expect(
      h.service.act({
        session_id: String(opened.session_id),
        action: 'click',
        x: 20,
        y: 20,
      }),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await h.service.close({ session_id: String(opened.session_id) });
  });

  it('rejects screenshot, inspect and act when the active page origin became disallowed', async () => {
    const h = harness(undefined, {
      config: validateConfig({ safety: { allowed_origins: ['https://allowed.test'] } }),
    });
    const opened = await h.service.open('explorer:policy', { url: 'https://allowed.test/' });
    const id = String(opened.session_id);
    // 模拟人工在浏览器地址栏导航到未授权来源（绕过插件 navigate API）。
    h.pageList[0].url = () => 'https://evil.test/manual-navigation';
    await expect(h.service.screenshot({ session_id: id })).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await expect(h.service.inspect({ session_id: id })).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await expect(h.service.act({ session_id: id, action: 'click', x: 20, y: 20 })).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await h.service.close({ session_id: id });
  });

  it('guards Chromium document requests and redirect hops through CDP Fetch', async () => {
    const h = harness(undefined, {
      withCdp: true,
      config: validateConfig({ safety: { allowed_origins: ['https://allowed.test'] } }),
    });
    const opened = await h.service.open('explorer:policy', { url: 'about:blank' });
    expect(opened.session_id).toBeTruthy();
    expect(h.cdpSends[0]).toMatchObject({
      method: 'Fetch.enable',
      params: { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] },
    });
    await h.emitCdp('Fetch.requestPaused', {
      requestId: 'req-blocked',
      resourceType: 'Document',
      request: { url: 'https://evil.test/redirect-target' },
    });
    expect(h.cdpSends[h.cdpSends.length - 1]).toEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'req-blocked', errorReason: 'BlockedByClient' },
    });
    await h.emitCdp('Fetch.requestPaused', {
      requestId: 'req-allowed',
      resourceType: 'Document',
      request: { url: 'https://allowed.test/page' },
    });
    expect(h.cdpSends[h.cdpSends.length - 1]).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'req-allowed' },
    });
    await h.emitCdp('Fetch.requestPaused', {
      requestId: 'req-script',
      resourceType: 'Script',
      request: { url: 'https://evil.test/app.js' },
    });
    expect(h.cdpSends[h.cdpSends.length - 1]).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'req-script' },
    });
    await h.service.close({ session_id: String(opened.session_id) });
  });

  it('switches between open tabs and follows a single popup opened by a click', async () => {
    const h = harness();
    const id = await openId(h);
    h.addPage('https://example.test/two');
    const switched = await h.service.navigate({ session_id: id, op: 'switch_page', page_id: 'page-2' });
    expect(switched).toMatchObject({
      applied: true,
      op: 'switch_page',
      page_id: 'page-2',
      url: 'https://example.test/two',
    });
    expect(switched.pages).toEqual([
      { page_id: 'page-1', url: 'about:blank', active: false },
      { page_id: 'page-2', url: 'https://example.test/two', active: true },
    ]);
    // 切回旧标签同样生效。
    const back = await h.service.navigate({ session_id: id, op: 'switch_page', page_id: 'page-1' });
    expect(back).toMatchObject({ page_id: 'page-1', url: 'about:blank' });

    let added = false;
    let target: ReturnType<typeof harness> | null = null;
    const popup = harness(undefined, {
      onClick: () => {
        if (added) return;
        added = true;
        target?.addPage('https://example.test/popup');
      },
    });
    target = popup;
    const popupId = await openId(popup);
    const clicked = await popup.service.act({ session_id: popupId, action: 'click', x: 10, y: 20 });
    expect(clicked).toMatchObject({
      applied: true,
      page_id: 'page-2',
      url: 'https://example.test/popup',
    });
    expect(clicked.pages).toEqual([
      { page_id: 'page-1', url: 'about:blank', active: false },
      { page_id: 'page-2', url: 'https://example.test/popup', active: true },
    ]);
  });
});

describe('browser debug launch diagnostics and fallback', () => {
  it('falls back to an installed Chrome channel when bundled Chromium executable is missing', async () => {
    const h = harness(undefined, {
      onLaunch: (options) =>
        options.channel === undefined && options.browser === 'chromium'
          ? new Error("browserType.launch: Executable doesn't exist at C:\\missing\\chrome.exe")
          : null,
    });
    const opened = await h.service.open('explorer:p', {});
    expect(opened.browser).toBe('chrome');
    expect(h.launches).toEqual([
      { headless: false, browser: 'chromium' },
      { headless: false, channel: 'chrome' },
    ]);
  });

  it('reports an actionable executable_missing error without leaking raw paths', async () => {
    const h = harness(undefined, {
      onLaunch: () => new Error("browserType.launch: Executable doesn't exist at C:\\secret\\chrome.exe"),
    });
    let caught: unknown;
    try {
      await h.service.open('explorer:p', {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      safe: {
        code: 'ADAPTER_UNAVAILABLE',
        retryable: false,
        details: { reason: 'browser_debug_launch_failed', cause: 'executable_missing', browser: 'chromium' },
        hint: expect.stringContaining('npx playwright install chromium'),
      },
    });
    expect(JSON.stringify((caught as { safe: unknown }).safe)).not.toContain('secret');
    expect(h.launches).toEqual([
      { headless: false, browser: 'chromium' },
      { headless: false, channel: 'chrome' },
      { headless: false, channel: 'msedge' },
    ]);
  });

  it('does not silently replace an explicitly requested browser and classifies launch timeout', async () => {
    const generic = harness(undefined, {
      onLaunch: () => new Error('Target page, context or browser has been closed'),
    });
    await expect(generic.service.open('explorer:p', { browser: 'firefox' })).rejects.toMatchObject({
      safe: {
        code: 'ADAPTER_UNAVAILABLE',
        message: '无法打开远程调试浏览器',
        details: { reason: 'browser_debug_launch_failed', cause: 'launch_failed', browser: 'firefox' },
      },
    });
    expect(generic.launches).toEqual([{ headless: false }]);

    const timeout = harness(undefined, {
      onLaunch: () => {
        const error = new Error('browserType.launch: Timeout 30000ms exceeded.');
        error.name = 'TimeoutError';
        return error;
      },
    });
    await expect(timeout.service.open('explorer:p', {})).rejects.toMatchObject({
      safe: {
        code: 'ADAPTER_UNAVAILABLE',
        retryable: true,
        message: '启动调试浏览器超时',
        details: { cause: 'launch_timeout' },
      },
    });
    expect(timeout.launches).toEqual([{ headless: false, browser: 'chromium' }]);
  });
});
