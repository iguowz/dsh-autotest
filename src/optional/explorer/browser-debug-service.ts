import { randomUUID } from 'node:crypto';
import { AutomationError } from '../../contracts/errors.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
interface DebugSession {
  id: string;
  browser: any;
  context: any;
  page: any;
  url: string;
  device: string | null;
  browserName: string;
  viewport: { width: number; height: number };
  created_at: number;
}
export interface BrowserDeviceInfo {
  name: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
}
function invalid(pointer: string, message: string): AutomationError {
  return new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details: { pointer } });
}

/** 调试页面 DOM 快照中可序列化回 Node 的结构化元素。 */
export interface DebugInspectElement {
  ref: string;
  role: string;
  name: string;
  text: string;
  bounds: { x: number; y: number; w: number; h: number };
  enabled: boolean;
  visible: boolean;
  clickable: boolean;
  inputable: boolean;
  read_only: boolean;
  sensitive: boolean;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
}
/** 调试页面结构树节点：parent_index 指回更早的祖先节点，供前端恢复真实层级。 */
export interface DebugInspectNode {
  ref?: string;
  role: string;
  name: string;
  bounds_rounded: { x: number; y: number; w: number; h: number };
  visible: boolean;
  enabled: boolean;
  clickable: boolean;
  inputable: boolean;
  read_only: boolean;
  sensitive: boolean;
  parent_index?: number;
  depth: number;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
}
export interface DebugInspectSnapshot {
  elements: DebugInspectElement[];
  nodes: DebugInspectNode[];
  url: string;
  title: string;
  viewport: { width: number; height: number };
  total_elements: number;
  total_nodes: number;
  truncated: boolean;
}
// 浏览器内 page.evaluate 只能访问 DOM 标准对象；以下最小结构化接口让同一函数
// 既能在真实页面执行，也能在 Node 单测中用轻量假 DOM 验证层级与预算逻辑。
export interface DebugDomRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}
export interface DebugDomStyleLike {
  visibility?: string;
  display?: string;
  opacity?: string;
  cursor?: string;
}
export interface DebugDomElementLike {
  tagName: string;
  /** SVG 元素保留大小写；HTML 元素为小写。用于生成可直接定位的路径。 */
  localName?: string;
  parentElement: DebugDomElementLike | null;
  children?: ArrayLike<DebugDomElementLike>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): DebugDomRectLike;
  innerText?: string;
  isContentEditable?: boolean;
  onclick?: unknown;
  /** 原生表单控件的禁用/只读状态；只读控件可以聚焦点击，但不能接受文本输入。 */
  disabled?: boolean;
  readOnly?: boolean;
}
export interface DebugDomDocumentLike {
  title?: string;
  body: DebugDomElementLike | null;
  querySelectorAll(selector: string): ArrayLike<DebugDomElementLike>;
}
export interface DebugDomWindowLike {
  innerWidth: number;
  innerHeight: number;
  location?: { href: string };
  getComputedStyle(element: DebugDomElementLike): DebugDomStyleLike;
}

/**
 * 在受控页面的渲染上下文内收集可视 DOM 快照。函数必须自包含（不引用模块级变量），
 * 因为它是通过 Playwright page.evaluate 序列化到页面执行的。收集分两阶段：
 * 1) 只读扫描可见元素并记录父子关系，不写 DOM，避免读取几何时引发重复布局；
 * 2) 计算真实层级后，只为进入元素预算的可交互/语义控件写入稳定的 data-* ref，
 *    让同一份快照同时驱动元素列表、结构树、方框高亮与按 ref 输入。
 */
export function collectDebugDomSnapshot(input?: {
  doc?: DebugDomDocumentLike;
  win?: DebugDomWindowLike;
}): DebugInspectSnapshot {
  const globals = globalThis as unknown as {
    document?: DebugDomDocumentLike;
    window?: DebugDomWindowLike;
  };
  const doc = input?.doc ?? globals.document;
  const win = input?.win ?? globals.window;
  if (doc === undefined || win === undefined || doc.body === null || doc.body === undefined) {
    throw new Error('debug_dom_unavailable');
  }
  const MAX_ELEMENTS = 250;
  const MAX_NODES = 600;
  const MAX_VISITS = 6000;
  const MAX_NAME = 160;
  interface Rec {
    el: DebugDomElementLike;
    tag: string;
    role: string;
    name: string;
    bounds: { x: number; y: number; w: number; h: number };
    enabled: boolean;
    clickable: boolean;
    inputable: boolean;
    readOnly: boolean;
    sensitive: boolean;
    candidate: boolean;
    structural: boolean;
    included: boolean;
    domId: string;
    testId: string;
    xpath: string;
    cssPath: string;
  }
  const collapse = (value: string | null | undefined): string =>
    (value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'META',
    'LINK',
    'TEMPLATE',
    'HEAD',
    'TITLE',
    'BASE',
  ]);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'slider',
    'spinbutton',
    'combobox',
    'textbox',
    'searchbox',
    'treeitem',
  ]);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const STRUCTURAL_TAGS = new Set([
    'MAIN',
    'NAV',
    'HEADER',
    'FOOTER',
    'SECTION',
    'ARTICLE',
    'ASIDE',
    'FORM',
    'TABLE',
    'THEAD',
    'TBODY',
    'TFOOT',
    'TR',
    'TD',
    'TH',
    'UL',
    'OL',
    'LI',
    'DL',
    'DT',
    'DD',
    'DIALOG',
    'DETAILS',
    'FIELDSET',
    'LEGEND',
    'LABEL',
    'FIGURE',
    'IFRAME',
    'IMG',
  ]);
  const ROLE_BY_TAG: Record<string, string> = {
    A: 'link',
    BUTTON: 'button',
    TEXTAREA: 'textbox',
    SELECT: 'combobox',
    OPTION: 'option',
    SUMMARY: 'button',
    H1: 'heading',
    H2: 'heading',
    H3: 'heading',
    H4: 'heading',
    H5: 'heading',
    H6: 'heading',
    NAV: 'navigation',
    MAIN: 'main',
    HEADER: 'banner',
    FOOTER: 'contentinfo',
    ASIDE: 'complementary',
    FORM: 'form',
    TABLE: 'table',
    THEAD: 'rowgroup',
    TBODY: 'rowgroup',
    TFOOT: 'rowgroup',
    TR: 'row',
    TD: 'cell',
    TH: 'columnheader',
    UL: 'list',
    OL: 'list',
    LI: 'listitem',
    DL: 'list',
    DT: 'term',
    DD: 'definition',
    DIALOG: 'dialog',
    DETAILS: 'group',
    FIELDSET: 'group',
    LEGEND: 'legend',
    LABEL: 'label',
    FIGURE: 'figure',
    IFRAME: 'iframe',
    IMG: 'img',
    BODY: 'body',
    P: 'paragraph',
  };
  const INPUT_ROLE_BY_TYPE: Record<string, string> = {
    checkbox: 'checkbox',
    radio: 'radio',
    range: 'slider',
    button: 'button',
    submit: 'button',
    reset: 'button',
    file: 'button',
    image: 'button',
    search: 'searchbox',
  };
  const NON_TEXT_INPUT_TYPES = new Set([
    'button',
    'submit',
    'reset',
    'checkbox',
    'radio',
    'file',
    'image',
    'range',
    'color',
    'hidden',
  ]);

  // 清除上一轮签发的调试 ref，避免旧节点在 DOM 变化后仍声称可执行。
  const staleRefs = doc.querySelectorAll('[data-dsh-autotest-ref]');
  for (let i = 0; i < staleRefs.length; i += 1) {
    const stale = staleRefs[i];
    if (stale !== undefined) stale.removeAttribute('data-dsh-autotest-ref');
  }

  const records = new Map<DebugDomElementLike, Rec>();
  const order: DebugDomElementLike[] = [];
  let truncated = false;
  const all = doc.querySelectorAll('body *');
  const scanLimit = Math.min(all.length, MAX_VISITS);
  if (all.length > MAX_VISITS) truncated = true;
  const scan: DebugDomElementLike[] = [doc.body];
  for (let i = 0; i < scanLimit; i += 1) {
    const el = all[i];
    if (el !== undefined && el !== doc.body) scan.push(el);
  }
  for (const el of scan) {
    const tag = String(el.tagName ?? '').toUpperCase();
    if (SKIP_TAGS.has(tag)) continue;
    const rect = el.getBoundingClientRect();
    if (el !== doc.body) {
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= win.innerWidth || rect.top >= win.innerHeight)
        continue;
    }
    const style = win.getComputedStyle(el);
    if (el !== doc.body) {
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      if (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) <= 0) continue;
    }
    const rawRole = (el.getAttribute('role') ?? '').trim().toLowerCase();
    // presentation/none 只是移除语义，不代表这里有可用的语义控件。
    const explicitRole = rawRole === 'presentation' || rawRole === 'none' ? '' : rawRole;
    const inputType = tag === 'INPUT' ? (el.getAttribute('type') ?? 'text').trim().toLowerCase() : '';
    const tagRole =
      tag === 'INPUT'
        ? (INPUT_ROLE_BY_TYPE[inputType] ?? 'textbox')
        : (ROLE_BY_TAG[tag] ?? tag.toLowerCase());
    const role = explicitRole !== '' ? explicitRole : tagRole;
    const ariaLabel = collapse(el.getAttribute('aria-label'));
    const title = collapse(el.getAttribute('title'));
    const disabled =
      el.disabled === true || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
    const readOnlyControl =
      el.readOnly === true || el.hasAttribute('readonly') || el.getAttribute('aria-readonly') === 'true';
    const interactiveTag = INTERACTIVE_TAGS.has(tag);
    const interactiveRole = INTERACTIVE_ROLES.has(explicitRole);
    const clickableSignal =
      interactiveTag ||
      interactiveRole ||
      style.cursor === 'pointer' ||
      typeof el.onclick === 'function' ||
      el.getAttribute('tabindex') !== null;
    const clickable = !disabled && clickableSignal;
    const inputable =
      !disabled &&
      !readOnlyControl &&
      (el.isContentEditable === true ||
        tag === 'TEXTAREA' ||
        (tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has(inputType)));
    const candidate =
      interactiveTag ||
      interactiveRole ||
      clickable ||
      inputable ||
      explicitRole !== '' ||
      HEADING_TAGS.has(tag) ||
      tag === 'IMG';
    // 只为候选控件或语义容器读取 innerText；innerText 触发布局，普通布局 div
    // 不参与元素列表，也不应为了取名而付出整页文本布局的成本。
    let name = ariaLabel !== '' ? ariaLabel : title;
    if (name === '') {
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        name = collapse(el.getAttribute('placeholder'));
        if (
          name === '' &&
          tag === 'INPUT' &&
          (inputType === 'button' || inputType === 'submit' || inputType === 'reset')
        ) {
          name = collapse(el.getAttribute('value'));
        }
        if (name === '') name = collapse(el.getAttribute('name'));
      } else if (tag === 'IMG') {
        name = collapse(el.getAttribute('alt'));
      } else if (tag === 'SELECT') {
        name = collapse(el.getAttribute('name'));
      }
    }
    if (name === '' && candidate) {
      name = collapse(typeof el.innerText === 'string' ? el.innerText : '');
    }
    const domId = (el.getAttribute('id') ?? '').trim();
    const testId = (el.getAttribute('data-testid') ?? '').trim();
    const structural =
      candidate ||
      explicitRole !== '' ||
      STRUCTURAL_TAGS.has(tag) ||
      HEADING_TAGS.has(tag) ||
      ariaLabel !== '' ||
      title !== '' ||
      domId !== '' ||
      testId !== '';
    const rec: Rec = {
      el,
      tag,
      role,
      name,
      bounds: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
      enabled: !disabled,
      clickable,
      inputable,
      readOnly: !(clickable || inputable),
      sensitive: inputType === 'password',
      candidate,
      structural,
      included: structural,
      domId,
      testId,
      xpath: '',
      cssPath: '',
    };
    records.set(el, rec);
    order.push(el);
  }

  // 祖先链补全：即使父容器是普通 div，只要包含被收集的控件，也必须进入结构树，
  // 否则前端无法恢复控件与容器之间的真实层级。
  let totalElements = 0;
  for (const el of order) {
    const rec = records.get(el);
    if (rec === undefined || !rec.candidate) continue;
    totalElements += 1;
    let cur = el.parentElement;
    let guard = 0;
    while (cur !== null && guard < 512) {
      const parent = records.get(cur);
      if (parent !== undefined) parent.included = true;
      cur = cur.parentElement;
      guard += 1;
    }
  }

  // 定位信息（XPath / CSS 路径）只为进入元素列表或结构树的节点生成：
  // 对整页所有节点计算路径会做大量兄弟遍历，而且这些节点根本不会展示给用户。
  // 唯一 id 作为锚点缩短路径；重复 id 会破坏唯一性，必须回退到结构路径。
  const idCounts = new Map<string, number>();
  const withIds = doc.querySelectorAll('[id]');
  for (let i = 0; i < withIds.length; i += 1) {
    const id = (withIds[i]?.getAttribute('id') ?? '').trim();
    if (id !== '') idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  const localNameOf = (el: DebugDomElementLike): string => {
    const raw = el.localName ?? el.tagName ?? '';
    return String(raw).toLowerCase();
  };
  const anchorIdOf = (el: DebugDomElementLike): string => {
    const id = (el.getAttribute('id') ?? '').trim();
    // XPath 用双引号包裹 id 值；含双引号时交给结构路径，避免注入或语法错误。
    if (id === '' || id.includes('"')) return '';
    return idCounts.get(id) === 1 ? id : '';
  };
  const findAnchor = (el: DebugDomElementLike): DebugDomElementLike | null => {
    let cur: DebugDomElementLike | null = el;
    let guard = 0;
    while (cur !== null && guard < 512) {
      if (anchorIdOf(cur) !== '') return cur;
      cur = cur.parentElement;
      guard += 1;
    }
    return null;
  };
  const stepIndex = (el: DebugDomElementLike): number => {
    const parent = el.parentElement;
    if (parent === null) return 1;
    const kids = parent.children;
    if (kids === undefined) return 1;
    const name = localNameOf(el);
    let index = 1;
    for (let i = 0; i < kids.length; i += 1) {
      const sibling = kids[i];
      if (sibling === undefined) continue;
      if (sibling === el) break;
      if (localNameOf(sibling) === name) index += 1;
    }
    return index;
  };
  const cssEscape = (value: string): string => {
    const cssApi = (win as unknown as { CSS?: { escape?: (text: string) => string } }).CSS;
    if (cssApi !== undefined && typeof cssApi.escape === 'function') return cssApi.escape(value);
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i] ?? '';
      const code = ch.codePointAt(0) ?? 0;
      const digitStart = i === 0 && /[0-9]/.test(ch);
      const hyphenDigit = i === 0 && ch === '-' && /[0-9-]/.test(value[1] ?? '');
      if (/[A-Za-z0-9_-]/.test(ch) && !digitStart && !hyphenDigit) out += ch;
      else out += `\\${code.toString(16)} `;
    }
    return out;
  };
  const buildXPath = (el: DebugDomElementLike): string => {
    const anchor = findAnchor(el);
    const parts: string[] = [];
    let node: DebugDomElementLike | null = el;
    let guard = 0;
    while (node !== null && node !== anchor && guard < 1024) {
      parts.unshift(`${localNameOf(node)}[${stepIndex(node)}]`);
      node = node.parentElement;
      guard += 1;
    }
    if (anchor !== null) {
      const base = `//*[@id="${anchorIdOf(anchor)}"]`;
      return parts.length === 0 ? base : `${base}/${parts.join('/')}`;
    }
    return `/${parts.join('/')}`;
  };
  const buildCssPath = (el: DebugDomElementLike): string => {
    const anchor = findAnchor(el);
    const parts: string[] = [];
    let node: DebugDomElementLike | null = el;
    let guard = 0;
    while (node !== null && node !== anchor && guard < 1024) {
      parts.unshift(`${localNameOf(node)}:nth-of-type(${stepIndex(node)})`);
      node = node.parentElement;
      guard += 1;
    }
    if (anchor !== null) {
      const base = `#${cssEscape(anchorIdOf(anchor))}`;
      return parts.length === 0 ? base : `${base} > ${parts.join(' > ')}`;
    }
    return parts.join(' > ');
  };
  for (const rec of records.values()) {
    if (!rec.candidate && !rec.included) continue;
    rec.xpath = buildXPath(rec.el);
    rec.cssPath = buildCssPath(rec.el);
  }

  const elements: DebugInspectElement[] = [];
  const refByEl = new Map<DebugDomElementLike, string>();
  for (const el of order) {
    const rec = records.get(el);
    if (rec === undefined || !rec.candidate) continue;
    if (elements.length >= MAX_ELEMENTS) {
      truncated = true;
      break;
    }
    const ref = `wref-${elements.length + 1}`;
    refByEl.set(el, ref);
    elements.push({
      ref,
      role: rec.role,
      name: rec.name,
      text: rec.name,
      bounds: rec.bounds,
      enabled: rec.enabled,
      visible: true,
      clickable: rec.clickable,
      inputable: rec.inputable,
      read_only: rec.readOnly,
      sensitive: rec.sensitive,
      ...(rec.domId !== '' ? { dom_id: rec.domId } : {}),
      ...(rec.testId !== '' ? { test_id: rec.testId } : {}),
      ...(rec.xpath !== '' ? { xpath: rec.xpath } : {}),
      ...(rec.cssPath !== '' ? { css_path: rec.cssPath } : {}),
    });
  }

  let totalNodes = 0;
  for (const rec of records.values()) if (rec.included) totalNodes += 1;
  const nodes: DebugInspectNode[] = [];
  const nodeIndexByEl = new Map<DebugDomElementLike, number>();
  for (const el of order) {
    const rec = records.get(el);
    if (rec === undefined || !rec.included) continue;
    if (nodes.length >= MAX_NODES) {
      truncated = true;
      break;
    }
    let parentIndex: number | null = null;
    let cur = el.parentElement;
    let guard = 0;
    while (cur !== null && guard < 512) {
      const hit = nodeIndexByEl.get(cur);
      if (hit !== undefined) {
        parentIndex = hit;
        break;
      }
      cur = cur.parentElement;
      guard += 1;
    }
    const depth = parentIndex === null ? 0 : (nodes[parentIndex]?.depth ?? 0) + 1;
    const ref = refByEl.get(el);
    nodes.push({
      ...(ref !== undefined ? { ref } : {}),
      role: rec.role,
      name: rec.name,
      bounds_rounded: rec.bounds,
      visible: true,
      enabled: rec.enabled,
      clickable: rec.clickable,
      inputable: rec.inputable,
      read_only: rec.readOnly,
      sensitive: rec.sensitive,
      ...(parentIndex !== null ? { parent_index: parentIndex } : {}),
      depth,
      ...(rec.domId !== '' ? { dom_id: rec.domId } : {}),
      ...(rec.testId !== '' ? { test_id: rec.testId } : {}),
      ...(rec.xpath !== '' ? { xpath: rec.xpath } : {}),
      ...(rec.cssPath !== '' ? { css_path: rec.cssPath } : {}),
    });
    nodeIndexByEl.set(el, nodes.length - 1);
  }

  // 所有读取完成后再写 ref 属性，避免逐元素读写交替迫使浏览器重复布局。
  for (const [el, ref] of refByEl) el.setAttribute('data-dsh-autotest-ref', ref);

  return {
    elements,
    nodes,
    url: win.location?.href ?? '',
    title: doc.title ?? '',
    viewport: { width: win.innerWidth, height: win.innerHeight },
    total_elements: totalElements,
    total_nodes: totalNodes,
    truncated,
  };
}
/**
 * 独立的用户可视浏览器调试会话：由用户从 Web 终端点击启动，打开浏览器不需要写租约；
 * 它只负责人工调试与投屏，不派发自动化的受控动作，也不复用/绕过引擎写租约。
 */
export class BrowserDebugService {
  private readonly sessions = new Map<string, DebugSession>();
  private devicesPromise: Promise<BrowserDeviceInfo[]> | null = null;
  constructor(
    private readonly core: RuntimeCore,
    private readonly playwrightLoader: () => Promise<any> = () => import('playwright'),
  ) {}
  private async playwright(): Promise<any> {
    try {
      return await this.playwrightLoader();
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Playwright 未安装，无法打开远程调试浏览器', {
        retryable: false,
        details: { reason: 'playwright_unavailable' },
        hint: '请按环境配置的依赖指引安装 Playwright 与 Chromium',
      });
    }
  }
  async listDevices(): Promise<BrowserDeviceInfo[]> {
    this.devicesPromise ??= (async () => {
      const pw = await this.playwright();
      const devices = pw.devices ?? {};
      return Object.entries(devices)
        .map(([name, raw]) => {
          const d = raw as Record<string, unknown>;
          const viewport = d.viewport as { width?: unknown; height?: unknown } | undefined;
          if (!viewport || typeof viewport.width !== 'number' || typeof viewport.height !== 'number')
            return null;
          return {
            name,
            viewport: { width: viewport.width, height: viewport.height },
            deviceScaleFactor: typeof d.deviceScaleFactor === 'number' ? d.deviceScaleFactor : 1,
            isMobile: d.isMobile === true,
            hasTouch: d.hasTouch === true,
          } satisfies BrowserDeviceInfo;
        })
        .filter((item): item is BrowserDeviceInfo => item !== null)
        .sort((a, b) => a.name.localeCompare(b.name));
    })().catch((error) => {
      this.devicesPromise = null;
      throw error;
    });
    return this.devicesPromise;
  }
  async open(principal: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const allowed = new Set(['url', 'device', 'viewport_width', 'viewport_height', 'browser']);
    for (const key of Object.keys(req))
      if (!allowed.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    let url = typeof req.url === 'string' ? req.url.trim() : '';
    if (url === '') url = 'about:blank';
    if (url !== 'about:blank') {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw invalid('/url', '自动访问链接必须是合法 URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        throw invalid('/url', '仅允许 http/https 链接或留空打开空白页');
      if (parsed.username !== '' || parsed.password !== '') throw invalid('/url', '链接不得包含凭据');
    }
    const device = typeof req.device === 'string' && req.device.trim() !== '' ? req.device.trim() : null;
    const browserName =
      typeof req.browser === 'string' && req.browser.trim() !== '' ? req.browser.trim() : 'chromium';
    if (!['chromium', 'chrome', 'msedge', 'firefox', 'webkit'].includes(browserName)) {
      throw invalid('/browser', 'browser 仅支持 chromium/chrome/msedge/firefox/webkit');
    }
    let viewport: { width: number; height: number } | null = null;
    const hasW = req.viewport_width !== undefined;
    const hasH = req.viewport_height !== undefined;
    if (hasW !== hasH) throw invalid('/viewport_width', '自定义分辨率必须同时提供宽和高');
    if (hasW && hasH) {
      const width = req.viewport_width;
      const height = req.viewport_height;
      if (
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 240 ||
        width > 4096 ||
        height < 240 ||
        height > 4096
      ) {
        throw invalid('/viewport_width', '分辨率必须是 240..4096 的整数');
      }
      viewport = { width, height };
    }
    const pw = await this.playwright();
    let contextOptions: Record<string, unknown> = {};
    if (device !== null) {
      const descriptor = pw.devices?.[device] as Record<string, unknown> | undefined;
      if (!descriptor || typeof descriptor !== 'object')
        throw invalid('/device', `未知的 Playwright 设备机型：${device}`);
      contextOptions = { ...descriptor };
    }
    if (viewport !== null) contextOptions.viewport = viewport;
    let browser: any = null;
    try {
      const api = browserName === 'firefox' ? pw.firefox : browserName === 'webkit' ? pw.webkit : pw.chromium;
      if (!api || typeof api.launch !== 'function') throw new Error('browser_unavailable');
      browser = await api.launch(
        browserName === 'chrome' || browserName === 'msedge'
          ? { headless: false, channel: browserName }
          : browserName === 'chromium'
            ? { headless: false, browser: 'chromium' }
            : { headless: false },
      );
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      if (url !== 'about:blank') await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const actualViewport = page.viewportSize?.() ?? viewport ?? { width: 1280, height: 720 };
      const id = `browser-${randomUUID()}`;
      const session: DebugSession = {
        id,
        browser,
        browserName,
        context,
        page,
        url,
        device,
        viewport: actualViewport,
        created_at: this.core.clock.wall_now_ms(),
      };
      this.sessions.set(id, session);
      this.core.logger.log('info', 'explorer.browser_debug_opened', {
        principal,
        device,
        width: actualViewport.width,
        height: actualViewport.height,
      });
      return {
        session_id: id,
        url: page.url?.() ?? url,
        device,
        viewport: actualViewport,
        created_at: session.created_at,
      };
    } catch (error) {
      try {
        await browser?.close?.();
      } catch {
        /* 启动失败尽力关闭已创建浏览器 */
      }
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法打开远程调试浏览器', {
        retryable: true,
        details: { reason: 'browser_debug_launch_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  status(): Record<string, unknown> {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        session_id: s.id,
        url: s.page.url?.() ?? s.url,
        device: s.device,
        viewport: s.viewport,
        created_at: s.created_at,
      })),
    };
  }
  requireSession(
    req: Record<string, unknown>,
    permitted: ReadonlySet<string> = new Set(['session_id']),
  ): DebugSession {
    for (const key of Object.keys(req))
      if (!permitted.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    if (typeof req.session_id !== 'string' || req.session_id.length === 0 || req.session_id.length > 128)
      throw invalid('/session_id', '需要有效的调试会话 ID');
    const session = this.sessions.get(req.session_id);
    if (!session)
      throw new AutomationError('SESSION_NOT_FOUND', '浏览器调试会话不存在或已关闭', {
        retryable: false,
        details: { reason: 'browser_debug_session_closed' },
      });
    return session;
  }
  async screenshot(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    try {
      const buffer = await session.page.screenshot({ type: 'jpeg', quality: 65, timeout: 5_000 });
      const viewport = session.page.viewportSize?.() ?? session.viewport;
      return {
        session_id: session.id,
        media_type: 'image/jpeg',
        data_base64: Buffer.from(buffer).toString('base64'),
        viewport,
        url: session.page.url?.() ?? session.url,
        captured_at: this.core.clock.wall_now_ms(),
      };
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '浏览器投屏截图失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_capture_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  /** 读取当前调试浏览器 DOM 的可视元素与结构树摘要；方框坐标基于实时截图 viewport。 */
  async inspect(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    try {
      // 采集函数自包含并被序列化到受控页面执行；返回的元素/树节点共享同一份
      // 几何快照与 ref 编号，保证界面上的元素列表、结构树与方框一一对应。
      const data = (await session.page.evaluate(collectDebugDomSnapshot)) as DebugInspectSnapshot;
      return { session_id: session.id, ...data };
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '读取调试浏览器页面结构失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_inspect_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  /** 向当前调试页面派发真实鼠标/键盘输入（仅调试会话，不经过自动化写租约）。 */
  async act(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const permitted = new Set(['session_id', 'action', 'x', 'y', 'text', 'key', 'ref']);
    for (const key of Object.keys(req))
      if (!permitted.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    const session = this.requireSession(req, permitted);
    const action = req.action;
    if (action !== 'click' && action !== 'type' && action !== 'press')
      throw invalid('/action', 'action 仅支持 click/type/press');
    try {
      if (action === 'click') {
        const x = req.x;
        const y = req.y;
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
          throw invalid('/x', 'click 需要有效坐标');
        const vp = session.page.viewportSize?.() ?? session.viewport;
        // 视口像素范围是 [0, width) × [0, height)，右/下边界本身已不可点击。
        if (x < 0 || y < 0 || x >= vp.width || y >= vp.height)
          throw invalid('/x', '点击坐标超出当前页面视口');
        await session.page.mouse.click(x, y);
      } else if (action === 'type') {
        if (typeof req.text !== 'string' || req.text.length === 0)
          throw invalid('/text', 'type 需要非空文本');
        if (typeof req.ref === 'string' && req.ref.length > 0) {
          if (!/^wref-\d+$/.test(req.ref)) throw invalid('/ref', '无效的调试元素 ref');
          // 调试页 DOM 可能刚被替换；限定填值等待时间，避免悬空 ref 让请求长时间挂起。
          await session.page
            .locator(`[data-dsh-autotest-ref="${req.ref}"]`)
            .first()
            .fill(req.text, { timeout: 5_000 });
        } else {
          await session.page.keyboard.type(req.text);
        }
      } else {
        if (typeof req.key !== 'string' || req.key.length === 0 || req.key.length > 32)
          throw invalid('/key', 'press 需要有效按键');
        await session.page.keyboard.press(req.key);
      }
      return { session_id: session.id, applied: true, action };
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '调试浏览器输入派发失败', {
        retryable: true,
        details: { reason: 'browser_debug_act_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  async close(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    this.sessions.delete(session.id);
    try {
      await session.browser.close();
    } catch {
      /* 用户可能已手动关闭浏览器 */
    }
    return { session_id: session.id, closed: true };
  }
  async dispose(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      all.map(async (s) => {
        try {
          await s.browser.close();
        } catch {
          /* 关闭清理尽力而为 */
        }
      }),
    );
  }
}
