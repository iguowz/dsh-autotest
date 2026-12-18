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

function harness(dom?: { doc: DebugDomDocumentLike; win: DebugDomWindowLike }) {
  const launches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const evaluated: unknown[] = [];
  const clicks: Array<[number, number]> = [];
  const typed: string[] = [];
  const pressed: string[] = [];
  const fills: Array<{ selector: string; value: string }> = [];
  let closed = 0;
  let currentUrl = 'about:blank';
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
      launch: async (options: Record<string, unknown>) => {
        launches.push(options);
        return {
          newContext: async (options: Record<string, unknown>) => {
            contexts.push(options);
            return {
              newPage: async () => ({
                goto: async (url: string) => {
                  currentUrl = url;
                },
                url: () => currentUrl,
                viewportSize: () => options.viewport ?? { width: 1280, height: 720 },
                screenshot: async () => Buffer.from('jpeg-bytes'),
                evaluate: async (fn: (input?: unknown) => unknown) => {
                  evaluated.push(fn);
                  return fn(dom);
                },
                mouse: {
                  click: async (x: number, y: number) => {
                    clicks.push([x, y]);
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
              }),
            };
          },
          close: async () => {
            closed += 1;
          },
        };
      },
    },
  };
  const core = { clock: { wall_now_ms: () => 1234 }, logger: { log: () => undefined } };
  return {
    service: new BrowserDebugService(core as never, async () => fake),
    launches,
    contexts,
    evaluated,
    clicks,
    typed,
    pressed,
    fills,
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
    expect(h.contexts).toEqual([{}]);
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
    expect(await h.service.act({ session_id: id, action: 'click', x: 12, y: 34 })).toEqual({
      session_id: id,
      applied: true,
      action: 'click',
    });
    await h.service.act({ session_id: id, action: 'type', text: 'hello' });
    await h.service.act({ session_id: id, action: 'type', text: 'world', ref: 'wref-3' });
    await h.service.act({ session_id: id, action: 'press', key: 'Enter' });
    expect(h.clicks).toEqual([[12, 34]]);
    expect(h.typed).toEqual(['hello']);
    expect(h.fills).toEqual([{ selector: '[data-dsh-autotest-ref="wref-3"]', value: 'world' }]);
    expect(h.pressed).toEqual(['Enter']);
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
