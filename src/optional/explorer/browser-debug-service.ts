import { randomUUID } from 'node:crypto';
import { loadPlaywrightModule } from '../../core/playwright-loader.js';
import { AutomationError } from '../../contracts/errors.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
import { runtimeSafetyFor } from '../../core/runtime-safety.js';
interface DebugSession {
  id: string;
  /** 打开会话的 Explorer 主体，供人工调试动作自动写入审计。 */
  principal: string;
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
  // 这些标签只负责绘制或排版，不承载可操作语义；无显式语义时不应占用
  // 元素预算，否则图标内部的 svg/path 会挤掉真正的按钮（如“换一换”）。
  const DECORATIVE_TAGS = new Set([
    'SVG',
    'PATH',
    'CIRCLE',
    'ELLIPSE',
    'RECT',
    'LINE',
    'POLYGON',
    'POLYLINE',
    'G',
    'DEFS',
    'USE',
    'SYMBOL',
    'CLIPPATH',
    'LINEARGRADIENT',
    'RADIALGRADIENT',
    'STOP',
    'FILTER',
    'MASK',
    'BR',
    'HR',
    'WBR',
    'SOURCE',
    'TRACK',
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
  // 缓存已计算的 cursor：子节点继承祖先的 pointer 是常见现象（如按钮内的 span/svg），
  // 若把继承值当作独立可点击信号，会生成大量重复候选并耗尽元素预算。
  const cursorCache = new Map<DebugDomElementLike, string>();
  const interactiveElements = new Set<DebugDomElementLike>();
  const cursorOf = (el: DebugDomElementLike): string => {
    const known = cursorCache.get(el);
    if (known !== undefined) return known;
    let cursor: string;
    try {
      cursor = String(win.getComputedStyle(el).cursor ?? '');
    } catch {
      // 已脱离文档的节点可能无法读取样式；按无 pointer 处理，避免误判可点击。
      cursor = '';
    }
    cursorCache.set(el, cursor);
    return cursor;
  };
  for (const el of scan) {
    const tag = String(el.tagName ?? '').toUpperCase();
    if (SKIP_TAGS.has(tag)) continue;
    const rect = el.getBoundingClientRect();
    if (el !== doc.body) {
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= win.innerWidth || rect.top >= win.innerHeight)
        continue;
    }
    const rawRole = (el.getAttribute('role') ?? '').trim().toLowerCase();
    // presentation/none 只是移除语义，不代表这里有可用的语义控件。
    const explicitRole = rawRole === 'presentation' || rawRole === 'none' ? '' : rawRole;
    const inputType = tag === 'INPUT' ? (el.getAttribute('type') ?? 'text').trim().toLowerCase() : '';
    const ariaLabel = collapse(el.getAttribute('aria-label'));
    const title = collapse(el.getAttribute('title'));
    const domId = (el.getAttribute('id') ?? '').trim();
    const testId = (el.getAttribute('data-testid') ?? '').trim();
    const interactiveTag = INTERACTIVE_TAGS.has(tag);
    const interactiveRole = INTERACTIVE_ROLES.has(explicitRole);
    const primaryInteractive =
      interactiveTag ||
      interactiveRole ||
      typeof el.onclick === 'function' ||
      el.getAttribute('tabindex') !== null;
    // 纯装饰性 SVG/path 等既无交互语义也无标识时不建立记录；它们不进入元素列表，
    // 若其子节点被收集，路径仍沿真实 parentElement 生成，不受影响。
    if (
      DECORATIVE_TAGS.has(tag) &&
      !primaryInteractive &&
      explicitRole === '' &&
      ariaLabel === '' &&
      title === '' &&
      domId === '' &&
      testId === ''
    ) {
      continue;
    }
    const style = win.getComputedStyle(el);
    if (el !== doc.body) {
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      if (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) <= 0) continue;
    }
    const cursor = String(style.cursor ?? '');
    cursorCache.set(el, cursor);
    if (primaryInteractive) interactiveElements.add(el);
    const tagRole =
      tag === 'INPUT'
        ? (INPUT_ROLE_BY_TYPE[inputType] ?? 'textbox')
        : (ROLE_BY_TAG[tag] ?? tag.toLowerCase());
    const role = explicitRole !== '' ? explicitRole : tagRole;
    const disabled =
      el.disabled === true || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
    const readOnlyControl =
      el.readOnly === true || el.hasAttribute('readonly') || el.getAttribute('aria-readonly') === 'true';
    // 祖先先于后代扫描，interactiveElements 已包含先前遇到的交互控件；位于其内部时
    // 仅保留自身具备交互语义的节点，避免把图标/文本子节点重复列为控件。
    let insideInteractive = false;
    if (el !== doc.body) {
      let ancestor: DebugDomElementLike | null = el.parentElement;
      let guard = 0;
      while (ancestor !== null && guard < 512) {
        if (interactiveElements.has(ancestor)) {
          insideInteractive = true;
          break;
        }
        ancestor = ancestor.parentElement;
        guard += 1;
      }
    }
    const parentCursor = el.parentElement === null ? '' : cursorOf(el.parentElement);
    // pointer 只有在“自身是最近设置者”时才代表独立可点击区域；继承自父级的 pointer
    // 只是命中父按钮时的视觉反馈，不再重复计入候选。
    const clickableSignal =
      primaryInteractive || (!insideInteractive && cursor === 'pointer' && parentCursor !== 'pointer');
    const clickable = !disabled && clickableSignal;
    const inputable =
      !disabled &&
      !readOnlyControl &&
      (el.isContentEditable === true ||
        tag === 'TEXTAREA' ||
        (tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has(inputType)));
    const candidate =
      !insideInteractive &&
      (interactiveTag ||
        interactiveRole ||
        clickable ||
        inputable ||
        explicitRole !== '' ||
        HEADING_TAGS.has(tag) ||
        tag === 'IMG');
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
/** 调试浏览器上下文中的页面标签快照；page_id 在会话生命周期内稳定。 */
export interface DebugPageInfo {
  page_id: string;
  url: string;
  active: boolean;
}

type DebugNavigationOp = 'goto' | 'back' | 'forward' | 'reload' | 'switch_page';
type DebugNavigationStatus = 'completed' | 'timeout' | 'failed';

interface DebugSession {
  id: string;
  browser: any;
  context: any;
  page: any;
  browserName: string;
  browserKind: string;
  /** 会话内所有页面：page-1 为初始页，后续按打开顺序递增；不依赖数组下标保持身份稳定。 */
  pages: Map<string, any>;
  pageOrder: string[];
  pageIds: Map<any, string>;
  pageCounter: number;
  activePageId: string;
  url: string;
  device: string | null;
  viewport: { width: number; height: number };
  hasTouch: boolean;
  created_at: number;
  /** 触屏滑动复用的 CDP 会话；页面切换时按 cdpPage 重新创建。 */
  cdp?: any;
  cdpPage?: any;
  /** 每页复用的 CDP 会话与已安装的 Fetch document 守卫（仅 Chromium 可用）。 */
  cdpSessions?: Map<any, any>;
  cdpGuards?: Map<any, (event: any) => Promise<void>>;
}

/**
 * 判断启动失败原因。Playwright 的错误文本只用于分类，绝不直接回传。
 */
function classifyLaunchFailure(error: unknown): 'executable_missing' | 'launch_timeout' | 'launch_failed' {
  const message = error instanceof Error ? error.message : '';
  if (
    /Executable doesn't exist|Looks like Playwright Test or Playwright was just installed|please run the following command to download|browserType\.launch:.*doesn't exist/i.test(
      message,
    )
  ) {
    return 'executable_missing';
  }
  if (/Timeout \d+ms exceeded|timeout/i.test(message)) return 'launch_timeout';
  return 'launch_failed';
}

/** 导航超时意味着浏览器仍在后台加载，应让会话保留，由后续轮询刷新；其他错误标记 failed。 */
function classifyNavigationFailure(error: unknown): 'timeout' | 'failed' {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  if (name === 'TimeoutError' || /Timeout \d+ms exceeded|timeout/i.test(message)) return 'timeout';
  return 'failed';
}

/** CDP Fetch / route.abort 拦截导航时，Playwright 会以 net::ERR_BLOCKED_BY_CLIENT 抛出。 */
function isBlockedNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return /ERR_BLOCKED_BY_CLIENT|blockedbyclient|blocked by client/i.test(message);
}

/** 将页面操作异常归类为安全诊断标签；原始异常文本可能含页面内容/路径，不直接外传。 */
function classifyPageFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/debug_dom_unavailable/i.test(message)) return 'document_not_ready';
  if (
    /Execution context was destroyed|Cannot find context with specified id|because of a navigation/i.test(
      message,
    )
  )
    return 'context_destroyed';
  if (/Frame was detached/i.test(message)) return 'frame_detached';
  if (/Target page, context or browser has been closed|Target closed|has been closed/i.test(message))
    return 'target_closed';
  return 'operation_failed';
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
    private readonly playwrightLoader: () => Promise<any> = () => loadPlaywrightModule(),
  ) {}
  private async playwright(): Promise<any> {
    // 加载器已提供安全错误与修复提示，这里不再吞掉其具体原因。
    return await this.playwrightLoader();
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
      // 失败不缓存，用户安装 Playwright 或修复环境后可立即重试。
      this.devicesPromise = null;
      throw error;
    });
    return this.devicesPromise;
  }

  /** 校验自动访问/导航链接：只允许无凭据的 http/https URL。 */
  private normalizeUrl(raw: string, pointer: string): string {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw invalid(pointer, '自动访问链接必须是合法 URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw invalid(pointer, '仅允许 http/https 链接或留空打开空白页');
    if (parsed.username !== '' || parsed.password !== '') throw invalid(pointer, '链接不得包含凭据');
    return parsed.toString();
  }

  /** 人工调试浏览器的显式导航也必须遵守当前 allowed_origins 策略。 */
  private normalizeAllowedUrl(raw: string, pointer: string): string {
    const normalized = this.normalizeUrl(raw, pointer);
    if (!runtimeSafetyFor(this.core.config).isOriginAllowed(normalized)) {
      throw new AutomationError('PERMISSION_DENIED', '目标来源不在 allowed_origins 允许范围内', {
        retryable: false,
        details: { reason: 'origin_not_allowed' },
        hint: '让操作者在环境设置/安全策略中加入该来源，或改用已允许的来源；白名单为空时视为无限制（黑名单优先）。',
      });
    }
    return normalized;
  }

  /** 文档 URL 是否允许加载；空 URL 视为 about:blank，srcdoc 继承父文档。 */
  private documentUrlAllowed(rawUrl: string): boolean {
    if (rawUrl === '' || rawUrl === 'about:blank' || rawUrl === 'about:srcdoc' || rawUrl === 'srcdoc')
      return true;
    return runtimeSafetyFor(this.core.config).isOriginAllowed(rawUrl);
  }

  /** 按页复用 Chromium CDP 会话；非 Chromium 或创建失败返回 null。 */
  private async cdpSessionFor(session: DebugSession, page: any): Promise<any | null> {
    if (session.cdpSessions === undefined) session.cdpSessions = new Map();
    const existing = session.cdpSessions.get(page);
    if (existing !== undefined) return existing;
    if (typeof session.context.newCDPSession !== 'function') return null;
    try {
      const cdp = await session.context.newCDPSession(page);
      if (!cdp || typeof cdp.send !== 'function') return null;
      session.cdpSessions.set(page, cdp);
      return cdp;
    } catch {
      // Firefox/WebKit 不支持 CDP，或页面已关闭；context.route 守卫仍然生效。
      return null;
    }
  }

  /**
   * Chromium 中 context.route 不观察服务端重定向跳转；用 CDP Fetch 在每次
   * Document 请求前按当前 allowed_origins 决定继续或失败关闭。非 Chromium
   * 或 Fetch 不可用时保持 context.route 守卫，不影响人工调试会话打开。
   */
  private async installCdpDocumentGuard(session: DebugSession, page: any): Promise<void> {
    if (session.cdpGuards?.has(page) === true) return;
    const cdp = await this.cdpSessionFor(session, page);
    if (!cdp || typeof cdp.on !== 'function' || typeof cdp.send !== 'function') return;
    const handler = async (event: any): Promise<void> => {
      const requestId = event && typeof event.requestId === 'string' ? event.requestId : '';
      if (requestId === '') return;
      const url = event && event.request && typeof event.request.url === 'string' ? event.request.url : '';
      const resourceType = event && typeof event.resourceType === 'string' ? event.resourceType : '';
      try {
        if (resourceType === 'Document' && !this.documentUrlAllowed(url)) {
          await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId });
      } catch {
        // 页面关闭或拦截已被其他处理器收尾时不再继续该请求。
      }
    };
    if (session.cdpGuards === undefined) session.cdpGuards = new Map();
    session.cdpGuards.set(page, handler);
    try {
      cdp.on('Fetch.requestPaused', handler);
      await cdp.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
      });
    } catch {
      if (session.cdpGuards.get(page) === handler) session.cdpGuards.delete(page);
      try {
        cdp.off?.('Fetch.requestPaused', handler);
      } catch {
        // 监听器可能从未注册成功。
      }
      try {
        await cdp.send('Fetch.disable');
      } catch {
        // Fetch 域可能未启用成功。
      }
    }
  }

  /**
   * 在真实 Playwright Context 上拦截文档请求，防止点击链接、重定向或脚本
   * 导航绕过 allowed_origins。测试替身或旧引擎无 route 能力时跳过，显式
   * open/goto 仍经过 normalizeAllowedUrl 校验。
   */
  private async installDocumentGuard(context: any): Promise<void> {
    if (typeof context?.route !== 'function') return;
    try {
      await context.route('**/*', async (route: any, requestArg?: any) => {
        let request: any = requestArg;
        if (!request && typeof route?.request === 'function') {
          try {
            request = route.request();
          } catch {
            request = null;
          }
        }
        let resourceType: string;
        try {
          resourceType =
            request && typeof request.resourceType === 'function' ? String(request.resourceType()) : '';
        } catch {
          resourceType = '';
        }
        if (resourceType !== 'document') {
          try {
            await route.continue();
          } catch {
            // 页面已关闭或路由被其他处理器接管；非文档资源无需中断。
          }
          return;
        }
        let documentUrl: string;
        try {
          documentUrl = request && typeof request.url === 'function' ? String(request.url()) : '';
        } catch {
          documentUrl = '';
        }
        if (documentUrl === '') documentUrl = 'about:blank';
        const allowed = this.documentUrlAllowed(documentUrl);
        if (allowed) {
          try {
            await route.continue();
          } catch {
            // 允许的文档若在 continue 前页面已关闭，忽略竞态错误。
          }
          return;
        }
        try {
          await route.abort('blockedbyclient');
        } catch {
          // 被阻止的文档绝不再继续；路由已失效时保持关闭状态即可。
        }
      });
    } catch (error) {
      this.core.logger.log('warn', 'explorer.browser_debug_guard_failed', {
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * 启动调试浏览器。默认 Chromium 缺少可执行文件时自动回退本机 Chrome/Edge；
   * 用户显式选择浏览器通道时保持请求语义，不静默替换。
   */
  private async launchBrowser(pw: any, requested: string): Promise<{ browser: any; kind: string }> {
    const launch = async (kind: string): Promise<any> => {
      if (kind === 'chromium') return await pw.chromium.launch({ headless: false, browser: 'chromium' });
      if (kind === 'chrome' || kind === 'msedge')
        return await pw.chromium.launch({ headless: false, channel: kind });
      if (kind === 'firefox') return await pw.firefox.launch({ headless: false });
      return await pw.webkit.launch({ headless: false });
    };
    try {
      return { browser: await launch(requested), kind: requested };
    } catch (error) {
      const cause = classifyLaunchFailure(error);
      if (requested === 'chromium' && cause === 'executable_missing') {
        for (const fallback of ['chrome', 'msedge']) {
          try {
            return { browser: await launch(fallback), kind: fallback };
          } catch {
            // 当前系统通道未安装或启动失败，继续尝试下一个已装通道。
          }
        }
      }
      const details: Record<string, string> = {
        reason: 'browser_debug_launch_failed',
        cause,
        browser: requested,
      };
      if (cause === 'executable_missing') {
        throw new AutomationError(
          'ADAPTER_UNAVAILABLE',
          '未找到可用的 Chromium 浏览器可执行文件，无法打开远程调试浏览器',
          {
            retryable: false,
            details,
            hint: '执行 npx playwright install chromium，或在弹窗中选择已安装的 Google Chrome / Microsoft Edge',
            cause_code: 'browser_executable_missing',
          },
        );
      }
      throw new AutomationError(
        'ADAPTER_UNAVAILABLE',
        cause === 'launch_timeout' ? '启动调试浏览器超时' : '无法打开远程调试浏览器',
        {
          retryable: cause === 'launch_timeout',
          details,
          hint:
            cause === 'launch_timeout'
              ? '关闭冲突的浏览器窗口后重试，或改用 Google Chrome / Microsoft Edge'
              : '确认本机允许启动可视浏览器；可改用 Google Chrome / Microsoft Edge 或重新执行 npx playwright install chromium',
          cause_code: 'browser_launch_failed',
        },
      );
    }
  }

  private async navigatePage(
    page: any,
    op: Exclude<DebugNavigationOp, 'switch_page'>,
    url?: string,
  ): Promise<DebugNavigationStatus> {
    try {
      // 只等待导航提交而不是完整加载：慢站点（如门户首页）仍可在轮询中继续渲染，
      // 打开动作不会被整页 load 卡住或误报失败。
      if (op === 'goto') await page.goto(url, { waitUntil: 'commit', timeout: 15_000 });
      else if (op === 'back') await page.goBack({ waitUntil: 'commit', timeout: 15_000 });
      else if (op === 'forward') await page.goForward({ waitUntil: 'commit', timeout: 15_000 });
      else await page.reload({ waitUntil: 'commit', timeout: 15_000 });
      return 'completed';
    } catch (error) {
      if (isBlockedNavigationError(error)) {
        throw new AutomationError('PERMISSION_DENIED', '导航被来源拦截规则阻止', {
          retryable: false,
          details: { reason: 'origin_not_allowed' },
          hint: '目标来源不满足 allowed_origins 策略；让操作者授权来源或改用已允许的来源。',
        });
      }
      return classifyNavigationFailure(error);
    }
  }

  /**
   * 导航完成后的最终 URL 兜底校验：非 Chromium 引擎或 route/CDP 能力不可用
   * 时，若重定向仍落到未授权来源，拒绝结果并尽力回到 about:blank，避免后续
   * 截图/元素检查继续读取违规页面。
   */
  private async enforcePageOrigin(page: any): Promise<void> {
    let current = '';
    try {
      const value = page?.url?.();
      if (typeof value === 'string') current = value;
    } catch {
      current = '';
    }
    if (current === '' || this.documentUrlAllowed(current)) return;
    try {
      await page.goto?.('about:blank', { waitUntil: 'commit', timeout: 2_000 });
    } catch {
      // 重置为空白页失败时仍拒绝访问，不返回被拦截页面状态。
    }
    throw new AutomationError('PERMISSION_DENIED', '当前页面来源不满足 allowed_origins 策略', {
      retryable: false,
      details: { reason: 'origin_not_allowed' },
      hint: '目标来源未获允许；让操作者授权来源或改用已允许的来源。',
    });
  }

  private registerPage(session: DebugSession, page: any): string {
    const existing = session.pageIds.get(page);
    if (existing !== undefined) return existing;
    session.pageCounter += 1;
    const id = `page-${session.pageCounter}`;
    session.pageIds.set(page, id);
    session.pages.set(id, page);
    session.pageOrder.push(id);
    try {
      page.once?.('close', () => this.removePage(session, id));
    } catch {
      // 测试替身或不支持事件接口的页面对象不影响其余功能。
    }
    return id;
  }

  private removePage(session: DebugSession, id: string): void {
    if (!session.pages.has(id)) return;
    const page = session.pages.get(id);
    session.pages.delete(id);
    for (const [page, pageId] of [...session.pageIds.entries()]) {
      if (pageId === id) session.pageIds.delete(page);
    }
    session.pageOrder = session.pageOrder.filter((item) => item !== id);
    if (session.activePageId === id) {
      session.activePageId = session.pageOrder[session.pageOrder.length - 1] ?? '';
    }
    if (page !== undefined) {
      session.cdpSessions?.delete(page);
      session.cdpGuards?.delete(page);
      if (session.cdpPage === page) {
        session.cdp = undefined;
        session.cdpPage = undefined;
      }
    }
  }

  /** 从 Playwright 上下文同步真实页面集合：链接新开标签会在这里登记，关闭标签会被移除。 */
  private syncPages(session: DebugSession): void {
    if (typeof session.context.pages !== 'function') {
      if (session.activePageId === '') session.activePageId = session.pageOrder[0] ?? '';
      return;
    }
    let live: any[];
    try {
      live = session.context.pages() as any[];
    } catch {
      live = [];
    }
    for (const page of live) this.registerPage(session, page);
    for (const id of [...session.pageOrder]) {
      const page = session.pages.get(id);
      if (!live.includes(page)) this.removePage(session, id);
    }
    if (!session.pages.has(session.activePageId)) {
      session.activePageId = session.pageOrder[session.pageOrder.length - 1] ?? '';
    }
  }

  private pageState(session: DebugSession): { page_id: string; url: string; pages: DebugPageInfo[] } {
    this.syncPages(session);
    if (!session.pages.has(session.activePageId)) {
      session.activePageId = session.pageOrder[session.pageOrder.length - 1] ?? '';
    }
    const pages: DebugPageInfo[] = session.pageOrder.map((id) => {
      const page = session.pages.get(id);
      let pageUrl: string;
      try {
        pageUrl = String(page?.url?.() ?? '');
      } catch {
        pageUrl = '';
      }
      return { page_id: id, url: pageUrl, active: id === session.activePageId };
    });
    const activePage = session.pages.get(session.activePageId);
    let url: string;
    try {
      url = String(activePage?.url?.() ?? '');
    } catch {
      url = '';
    }
    if (url === '' && pages.length > 0) {
      url = pages.find((page) => page.active)?.url ?? '';
    }
    return { page_id: session.activePageId, url, pages };
  }

  /** 取当前活动页面；页面被手动关闭时给出可直接处理的诊断，而不是泛化为截图失败。 */
  private activePage(session: DebugSession): any {
    this.syncPages(session);
    const page = session.pages.get(session.activePageId);
    if (page === undefined) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '调试浏览器页面已关闭，请关闭并重新打开调试浏览器', {
        retryable: true,
        details: { reason: 'browser_debug_page_closed' },
        hint: '关闭并重新打开远程调试；或检查调试浏览器窗口是否被手动关闭',
      });
    }
    return page;
  }

  async open(principal: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const allowed = new Set(['url', 'device', 'viewport_width', 'viewport_height', 'browser']);
    for (const key of Object.keys(req))
      if (!allowed.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    let url = typeof req.url === 'string' ? req.url.trim() : '';
    if (url === '') url = 'about:blank';
    if (url !== 'about:blank') url = this.normalizeAllowedUrl(url, '/url');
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
    let hasTouch = false;
    if (device !== null) {
      const descriptor = pw.devices?.[device] as Record<string, unknown> | undefined;
      if (!descriptor || typeof descriptor !== 'object')
        throw invalid('/device', `未知的 Playwright 设备机型：${device}`);
      contextOptions = { ...descriptor };
      hasTouch = descriptor.hasTouch === true;
    }
    // 阻止 service worker 直接响应 document 请求而绕过 context.route 的
    // allowed_origins 守卫；与自动化 Playwright 适配器保持同一安全边界。
    contextOptions.serviceWorkers = 'block';
    if (viewport !== null) contextOptions.viewport = viewport;
    const { browser, kind } = await this.launchBrowser(pw, browserName);
    let context: any;
    let page: any;
    try {
      context = await browser.newContext(contextOptions);
      await this.installDocumentGuard(context);
      page = await context.newPage();
    } catch {
      try {
        await browser.close?.();
      } catch {
        /* 页面创建失败时尽力关闭已经启动的浏览器，避免遗留孤儿窗口 */
      }
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法创建调试浏览器页面', {
        retryable: true,
        details: { reason: 'browser_debug_context_failed' },
        hint: '关闭冲突的浏览器窗口后重试，或改用其他浏览器通道',
      });
    }
    const actualViewport = page.viewportSize?.() ?? viewport ?? { width: 1280, height: 720 };
    const id = `browser-${randomUUID()}`;
    const session: DebugSession = {
      id,
      principal,
      browser,
      browserName,
      browserKind: kind,
      context,
      page,
      pages: new Map(),
      pageOrder: [],
      pageIds: new Map(),
      pageCounter: 0,
      activePageId: '',
      url,
      device,
      viewport: actualViewport,
      hasTouch,
      created_at: this.core.clock.wall_now_ms(),
    };
    session.activePageId = this.registerPage(session, page);
    this.sessions.set(id, session);
    // 先安装 Chromium 网络层 Document 守卫，再执行初始导航；这样服务端
    // 重定向到未授权来源在请求阶段就被拒绝，而不是内容加载后才检查。
    await this.installCdpDocumentGuard(session, page);
    try {
      if (typeof context.on === 'function') {
        context.on('page', (opened: any) => {
          void this.installCdpDocumentGuard(session, opened).catch(() => undefined);
        });
      }
    } catch {
      // 测试替身或旧引擎无事件接口；初始页与 activePage 仍受两道路由守卫保护。
    }
    // 初始导航与浏览器启动分离：慢站点或暂时打不开的链接不销毁已启动的会话，
    // 用户仍可进入调试面板刷新、改地址或切换页面，而不是只看通用 ADAPTER_UNAVAILABLE。
    let navigationStatus: DebugNavigationStatus | 'not_requested' = 'not_requested';
    if (url !== 'about:blank') {
      try {
        navigationStatus = await this.navigatePage(page, 'goto', url);
        await this.enforcePageOrigin(page);
      } catch (error) {
        // 初始导航被来源守卫拦截时关闭刚创建的浏览器并移除半开会话，避免
        // 留下一个无法正常使用的调试会话或继续暴露被拦截的页面。
        this.sessions.delete(id);
        try {
          await browser.close?.();
        } catch {
          // 尽力关闭；原始权限错误优先返回。
        }
        throw error;
      }
    }
    this.syncPages(session);
    const state = this.pageState(session);
    this.core.logger.log('info', 'explorer.browser_debug_opened', {
      principal,
      device,
      width: actualViewport.width,
      height: actualViewport.height,
      browser: kind,
      navigation_status: navigationStatus,
    });
    return {
      session_id: id,
      ...state,
      url: state.url !== '' ? state.url : url,
      device,
      browser: kind,
      viewport: actualViewport,
      created_at: session.created_at,
      navigation_status: navigationStatus,
    };
  }

  status(): Record<string, unknown> {
    return {
      sessions: [...this.sessions.values()].map((s) => {
        const state = this.pageState(s);
        return {
          session_id: s.id,
          url: state.url,
          device: s.device,
          viewport: s.viewport,
          created_at: s.created_at,
          page_id: state.page_id,
          pages: state.pages,
        };
      }),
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

  /**
   * 导航提交后旧执行上下文可能短暂失效（Execution context was destroyed）。
   * 这类瞬时错误重试即可恢复，不应向界面返回 ADAPTER_UNAVAILABLE；真正的页面
   * 关闭/协议失败不重试，保留明确诊断。
   */
  private async withNavigationRetry<T>(run: () => Promise<T>, attempts = 8): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : '';
        // 导航刚提交时新文档可能尚未解析出 body（collector 抛 debug_dom_unavailable），
        // 与执行上下文销毁一样属于瞬时状态，短暂重试即可拿到可操作的新 DOM。
        const transient =
          /Execution context was destroyed|Cannot find context with specified id|because of a navigation|Frame was detached|debug_dom_unavailable/i.test(
            message,
          );
        if (!transient || attempt === attempts - 1) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async screenshot(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    const page = this.activePage(session);
    try {
      await this.enforcePageOrigin(page);
      const buffer = await this.withNavigationRetry<Buffer>(() =>
        page.screenshot({ type: 'jpeg', quality: 65, timeout: 5_000 }),
      );
      const viewport = page.viewportSize?.() ?? session.viewport;
      const state = this.pageState(session);
      return {
        session_id: session.id,
        media_type: 'image/jpeg',
        data_base64: Buffer.from(buffer).toString('base64'),
        viewport,
        url: state.url,
        page_id: state.page_id,
        pages: state.pages,
        captured_at: this.core.clock.wall_now_ms(),
      };
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '浏览器投屏截图失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_capture_failed', cause: classifyPageFailure(error) },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  /** 读取当前调试浏览器 DOM 的可视元素与结构树摘要；方框坐标基于实时截图 viewport。 */
  async inspect(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    const page = this.activePage(session);
    try {
      await this.enforcePageOrigin(page);
      // 采集函数自包含并被序列化到受控页面执行；返回的元素/树节点共享同一份
      // 几何快照与 ref 编号，保证界面上的元素列表、树面板与方框一一对应。
      const data = await this.withNavigationRetry(
        () => page.evaluate(collectDebugDomSnapshot) as Promise<DebugInspectSnapshot>,
      );
      const state = this.pageState(session);
      // 页面地址以 Playwright 实际活动页为准（新标签/跳转后 window.location 可能滞后一帧）；
      // 若页面对象没有返回地址则保留 DOM 快照中的地址，避免把有效地址清空。
      const url = state.url !== '' && state.url !== 'about:blank' ? state.url : data.url;
      return {
        session_id: session.id,
        ...data,
        url,
        page_id: state.page_id,
        pages: state.pages,
      };
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '读取调试浏览器页面结构失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_inspect_failed', cause: classifyPageFailure(error) },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * 派发滚轮滚动；Playwright 在非 Chromium 内核可能不支持 mouse.wheel，
   * 此时回退到页面 scrollBy，保证上下滑动在全部内核可用。
   */
  private async dispatchWheel(page: any, x: number, y: number, dx: number, dy: number): Promise<void> {
    if (typeof page.mouse?.wheel === 'function' && typeof page.mouse?.move === 'function') {
      try {
        await page.mouse.move(x, y);
        await page.mouse.wheel(dx, dy);
        return;
      } catch {
        // 当前内核/平台不支持滚轮注入，使用页面滚动 API 兜底。
      }
    }
    await page.evaluate(
      (delta: { dx: number; dy: number }) => {
        const scope = globalThis as unknown as { scrollBy?: (x: number, y: number) => void };
        if (typeof scope.scrollBy === 'function') scope.scrollBy(delta.dx, delta.dy);
      },
      { dx, dy },
    );
  }

  /** 触屏仿真设备用真实触摸事件滑动（Chromium CDP）；分步移动使滚动/下拉刷新行为接近手指。 */
  private async dispatchTouchSwipe(
    session: DebugSession,
    page: any,
    from: { x: number; y: number },
    to: { x: number; y: number },
    duration: number,
  ): Promise<void> {
    const cdp = await this.cdpSessionFor(session, page);
    if (!cdp) throw new Error('cdp_unavailable');
    session.cdp = cdp;
    session.cdpPage = page;
    const steps = Math.max(4, Math.min(24, Math.round(duration / 16)));
    const points = (x: number, y: number): Array<Record<string, number>> => [
      { x: Math.round(x), y: Math.round(y), id: 1, radiusX: 1, radiusY: 1, force: 1 },
    ];
    const client = session.cdp;
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: points(from.x, from.y),
    });
    let ended = false;
    try {
      for (let step = 1; step <= steps; step += 1) {
        const ratio = step / steps;
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: points(from.x + (to.x - from.x) * ratio, from.y + (to.y - from.y) * ratio),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, Math.max(4, Math.round(duration / steps))));
      }
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      ended = true;
    } finally {
      if (!ended) {
        try {
          await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } catch {
          // 清理触摸状态失败时不覆盖原始的派发错误。
        }
      }
    }
  }

  private viewportPoint(
    req: Record<string, unknown>,
    xKey: string,
    yKey: string,
    viewport: { width: number; height: number },
    label: string,
  ): { x: number; y: number } {
    const x = req[xKey];
    const y = req[yKey];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
      throw invalid(`/${xKey}`, `${label}需要有效坐标`);
    // 视口像素范围是 [0, width) × [0, height)，右/下边界本身已不可点击。
    if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height)
      throw invalid(`/${xKey}`, `${label}坐标超出当前页面视口`);
    return { x, y };
  }

  /**
   * 点击链接可能在新标签打开页面（target=_blank）：动作后等待短暂事件循环并同步
   * 上下文页面列表，若恰好新增一个标签则自动切换，避免画面停留在旧页面。
   */
  private async activateNewPopup(session: DebugSession, beforeIds: string[]): Promise<void> {
    try {
      if (typeof session.page?.waitForTimeout === 'function') await session.page.waitForTimeout(120);
    } catch {
      // 页面在点击后已关闭时无法等待，直接同步剩余页面即可。
    }
    this.syncPages(session);
    const before = new Set(beforeIds);
    const fresh = session.pageOrder.filter((id) => !before.has(id));
    if (fresh.length !== 1) return;
    const id = fresh[0]!;
    session.activePageId = id;
    const page = session.pages.get(id);
    try {
      if (typeof page?.waitForLoadState === 'function')
        await page.waitForLoadState('domcontentloaded', { timeout: 4_000 });
    } catch {
      // 新页面加载较慢时保持切换，由客户端轮询继续刷新。
    }
  }

  /**
   * 调试浏览器的输入派发不经过自动化写账本，但属于插件执行的人工动作；
   * 补写安全审计（动作、结果、文本长度/按键长度等），不记录输入原文或坐标。
   */
  private async auditDebugAction(
    session: DebugSession,
    action: string,
    outcome: 'ok' | 'failed' | 'cancelled',
    errorCode: string | null,
    durationMs: number,
    details: Record<string, import('../../contracts/errors.js').SafeDetail>,
  ): Promise<void> {
    await this.core.audit({
      occurred_at: this.core.clock.wall_now_ms(),
      principal_id: session.principal,
      session_id: session.id,
      event_type: outcome === 'ok' ? 'command.applied' : 'command.failed',
      kind: 'action',
      outcome,
      action: `browser_debug.${action}`,
      error_code: errorCode,
      duration_ms: durationMs,
      details_safe: {
        browser: session.browserName,
        ...(session.device !== null ? { device: session.device } : {}),
        ...details,
      },
    });
  }

  /** 向当前调试页面派发真实鼠标/键盘/滚轮/滑动输入（仅调试会话，不经过自动化写租约）。 */
  async act(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const permitted = new Set([
      'session_id',
      'action',
      'x',
      'y',
      'text',
      'key',
      'ref',
      'delta_x',
      'delta_y',
      'from_x',
      'from_y',
      'to_x',
      'to_y',
      'duration_ms',
    ]);
    const session = this.requireSession(req, permitted);
    const action = req.action;
    if (
      action !== 'click' &&
      action !== 'type' &&
      action !== 'press' &&
      action !== 'scroll' &&
      action !== 'swipe'
    )
      throw invalid('/action', 'action 仅支持 click/type/press/scroll/swipe');
    const page = this.activePage(session);
    const vp = page.viewportSize?.() ?? session.viewport;
    const beforeIds = session.pageOrder.slice();
    const startedMono = this.core.clock.mono_now_ms();
    const debugDetails = (): Record<string, import('../../contracts/errors.js').SafeDetail> => {
      if (action === 'type' && typeof req.text === 'string') {
        return { text_length: req.text.length, has_ref: typeof req.ref === 'string' && req.ref.length > 0 };
      }
      if (action === 'press' && typeof req.key === 'string') return { key_length: req.key.length };
      return {};
    };
    const finishAudit = async (outcome: 'ok' | 'failed' | 'cancelled', errorCode: string | null) => {
      await this.auditDebugAction(
        session,
        action,
        outcome,
        errorCode,
        Math.max(0, this.core.clock.mono_now_ms() - startedMono),
        debugDetails(),
      );
    };
    try {
      await this.enforcePageOrigin(page);
      if (action === 'click') {
        const point = this.viewportPoint(req, 'x', 'y', vp, '点击');
        await page.mouse.click(point.x, point.y);
      } else if (action === 'scroll') {
        const point = this.viewportPoint(req, 'x', 'y', vp, '滚动');
        const rawDx = req.delta_x ?? 0;
        const rawDy = req.delta_y ?? 0;
        if (
          typeof rawDx !== 'number' ||
          typeof rawDy !== 'number' ||
          !Number.isFinite(rawDx) ||
          !Number.isFinite(rawDy)
        )
          throw invalid('/delta_x', 'scroll 需要有限的 delta_x/delta_y');
        if (rawDx === 0 && rawDy === 0) throw invalid('/delta_y', 'scroll 至少需要一个非零滚动量');
        if (Math.abs(rawDx) > 4_000 || Math.abs(rawDy) > 4_000)
          throw invalid('/delta_y', '单次滚动量过大，请拆分滚动');
        await this.dispatchWheel(page, point.x, point.y, rawDx, rawDy);
      } else if (action === 'swipe') {
        const from = this.viewportPoint(req, 'from_x', 'from_y', vp, '滑动起点');
        const toPoint = this.viewportPoint(req, 'to_x', 'to_y', vp, '滑动终点');
        const rawDuration = req.duration_ms ?? 240;
        if (
          typeof rawDuration !== 'number' ||
          !Number.isFinite(rawDuration) ||
          rawDuration < 50 ||
          rawDuration > 3_000
        )
          throw invalid('/duration_ms', 'duration_ms 必须是 50..3000 的数值');
        const duration = Math.round(rawDuration);
        if (from.x === toPoint.x && from.y === toPoint.y) {
          await finishAudit('ok', null);
          return {
            session_id: session.id,
            applied: true,
            action,
            ...this.pageState(session),
          };
        }
        let touched = false;
        if (
          session.hasTouch &&
          (session.browserKind === 'chromium' ||
            session.browserKind === 'chrome' ||
            session.browserKind === 'msedge') &&
          typeof session.context.newCDPSession === 'function'
        ) {
          try {
            await this.dispatchTouchSwipe(session, page, from, toPoint, duration);
            touched = true;
          } catch {
            // CDP 触摸不可用时退回滚轮位移，保证已模拟的触屏页面仍能滚动。
          }
        }
        if (!touched) {
          // 桌面页面没有触屏：把拖动位移映射为滚轮滚动量，拖动页面即滚动页面。
          const dx = Math.max(-4_000, Math.min(4_000, Math.round(from.x - toPoint.x)));
          const dy = Math.max(-4_000, Math.min(4_000, Math.round(from.y - toPoint.y)));
          if (dx !== 0 || dy !== 0) await this.dispatchWheel(page, toPoint.x, toPoint.y, dx, dy);
        }
      } else if (action === 'type') {
        if (typeof req.text !== 'string' || req.text.length === 0)
          throw invalid('/text', 'type 需要非空文本');
        if (typeof req.ref === 'string' && req.ref.length > 0) {
          if (!/^wref-\d+$/.test(req.ref)) throw invalid('/ref', '无效的调试元素 ref');
          // 调试页 DOM 可能刚被替换；限定填值等待时间，避免悬空 ref 让请求长时间挂起。
          await page
            .locator(`[data-dsh-autotest-ref="${req.ref}"]`)
            .first()
            .fill(req.text, { timeout: 5_000 });
        } else {
          await page.keyboard.type(req.text);
        }
      } else {
        if (typeof req.key !== 'string' || req.key.length === 0 || req.key.length > 32)
          throw invalid('/key', 'press 需要有效按键');
        await page.keyboard.press(req.key);
      }
      if (action === 'click') await this.activateNewPopup(session, beforeIds);
      // 点击可能新开弹窗并切换 activePage；兜底校验当前活动页而不是旧的
      // 操作页，避免未授权弹窗落点通过返回结果暴露页面状态。
      const activePage = session.pages.get(session.activePageId) ?? page;
      await this.enforcePageOrigin(activePage);
      await finishAudit('ok', null);
      return { session_id: session.id, applied: true, action, ...this.pageState(session) };
    } catch (error) {
      if (error instanceof AutomationError) {
        await finishAudit(error.safe.code === 'CANCELLED' ? 'cancelled' : 'failed', error.safe.code);
        throw error;
      }
      const failure = new AutomationError('ADAPTER_UNAVAILABLE', '调试浏览器输入派发失败', {
        retryable: true,
        details: { reason: 'browser_debug_act_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
      await finishAudit('failed', failure.safe.code);
      throw failure;
    }
  }

  /** 浏览器导航与页面标签切换：后退/前进/刷新/转到 URL/切换活动页。 */
  async navigate(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const permitted = new Set(['session_id', 'op', 'url', 'page_id']);
    const session = this.requireSession(req, permitted);
    const op = req.op;
    if (op !== 'goto' && op !== 'back' && op !== 'forward' && op !== 'reload' && op !== 'switch_page') {
      throw invalid('/op', 'op 仅支持 goto/back/forward/reload/switch_page');
    }
    if (op === 'switch_page') {
      if (typeof req.page_id !== 'string' || req.page_id.length === 0 || req.page_id.length > 64)
        throw invalid('/page_id', '需要有效的调试页面 ID');
      this.syncPages(session);
      if (!session.pages.has(req.page_id)) throw invalid('/page_id', '调试页面不存在或已关闭');
      await this.enforcePageOrigin(session.pages.get(req.page_id));
      session.activePageId = req.page_id;
      return {
        session_id: session.id,
        applied: true,
        op,
        navigation_status: 'completed',
        ...this.pageState(session),
      };
    }
    if (req.page_id !== undefined) throw invalid('/page_id', '仅 switch_page 支持 page_id');
    if (op !== 'goto' && req.url !== undefined) throw invalid('/url', '仅 goto 支持 url');
    let targetUrl: string | undefined;
    if (op === 'goto') {
      if (typeof req.url !== 'string' || req.url.trim() === '')
        throw invalid('/url', 'goto 需要有效的 http/https 链接');
      targetUrl = this.normalizeAllowedUrl(req.url.trim(), '/url');
    }
    const page = this.activePage(session);
    const navigationStatus = await this.navigatePage(page, op, targetUrl);
    await this.enforcePageOrigin(page);
    return {
      session_id: session.id,
      applied: true,
      op,
      navigation_status: navigationStatus,
      ...this.pageState(session),
    };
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
