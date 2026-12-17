import type { FramePath, Rect } from '../../contracts/types.js';
import type { RawNode } from '../../contracts/raw.js';
import { clipRect } from './affine.js';

/**
 * DOM/ARIA normalization for the Playwright adapter.
 *
 * The browser-side code is a fixed, read-only string (no page text is ever concatenated into
 * it). It only reads DOM geometry, a whitelist of attributes and text; it never reads
 * `input.value` / `textarea.value`, so typed secrets never become structure data.
 * All trust decisions (roles, names, locators, sensitivity) happen in Node below.
 */

export interface SerializedElement {
  idx: number;
  parentIdx: number;
  tag: string;
  nthOfType: number;
  xpathIndex: number;
  id: string;
  testId: string;
  roleAttr: string;
  ariaLabel: string;
  ariaLabelledbyText: string;
  labelText: string;
  alt: string;
  altPresent: boolean;
  placeholder: string;
  nameAttr: string;
  title: string;
  typeAttr: string;
  autocomplete: string;
  hrefPresent: boolean;
  disabled: boolean;
  checked: boolean | null;
  selected: boolean | null;
  focused: boolean;
  hasOnclick: boolean;
  tabindexAttr: string | null;
  contentEditable: boolean;
  multiple: boolean;
  selectSize: number;
  rect: Rect;
  styleHidden: boolean;
  directText: string;
  leafText: string;
  contentText: string;
  cssPath: string;
  xpath: string;
}

export interface SerializedFrameState {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  dpr: number;
  scroll: { x: number; y: number };
  elements?: SerializedElement[];
  truncated?: boolean;
}

/**
 * Expression evaluated by `frame.evaluate` for a structure snapshot.
 * Returns { url, title, viewport, dpr, scroll, elements, truncated }.
 */
export const STATIC_SERIALIZER_SOURCE: string = String.raw`(function () {
  var MAX_ELEMENTS = 20000;
  var MAX_TEXT = 1024;
  var SKIP = { script: true, style: true, noscript: true, template: true, meta: true, link: true, base: true, title: true, head: true };
  var NAMING_TAGS = { button: true, a: true, summary: true, h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, option: true, label: true, legend: true };
  var NAMING_ROLES = { button: true, link: true, checkbox: true, radio: true, tab: true, menuitem: true, option: true, heading: true, switch: true, treeitem: true };
  var collapse = function (value) { return String(value == null ? '' : value).replace(/\s+/g, ' ').trim(); };
  var clamp = function (value, max) { var s = collapse(value); return s.length > max ? s.slice(0, max) : s; };
  var getText = function (el) { try { if (typeof el.innerText === 'string') return el.innerText; } catch (e) {} return el.textContent == null ? '' : String(el.textContent); };
  var selfHidden = function (el) {
    try {
      if (el.hasAttribute('hidden')) return true;
      var cs = window.getComputedStyle(el);
      if (!cs) return false;
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
      var op = parseFloat(cs.opacity);
      if (isFinite(op) && op <= 0) return true;
    } catch (e) {}
    return false;
  };
  var attr = function (el, name) { try { var v = el.getAttribute(name); return v == null ? '' : String(v); } catch (e) { return ''; } };
  var hasAttr = function (el, name) { try { return el.hasAttribute(name) === true; } catch (e) { return false; } };
  var result = {
    url: String(location.href),
    title: String(document.title || ''),
    viewport: { width: Number(window.innerWidth) || 0, height: Number(window.innerHeight) || 0 },
    dpr: Number(window.devicePixelRatio) || 1,
    scroll: { x: Number(window.scrollX) || 0, y: Number(window.scrollY) || 0 },
    elements: [],
    truncated: false
  };
  var body = document.body || document.documentElement;
  if (!body) return result;
  var rootHidden = document.documentElement ? selfHidden(document.documentElement) : false;
  var walk = function (el, parentIdx, parentCss, parentXpath, nth, xidx, ancestorHidden, isRoot) {
    if (result.elements.length >= MAX_ELEMENTS) { result.truncated = true; return; }
    var tag = String(el.tagName || '').toLowerCase();
    var hidden = ancestorHidden || selfHidden(el);
    var cssPath = isRoot ? (tag === 'body' ? 'body' : tag) : parentCss + ' > ' + tag + ':nth-of-type(' + nth + ')';
    var xpath = isRoot ? (tag === 'body' ? '/html/body' : '/' + tag) : parentXpath + '/' + tag + '[' + xidx + ']';
    var rect = { x: 0, y: 0, w: 0, h: 0 };
    try {
      var r = el.getBoundingClientRect();
      rect = { x: Number(r.left) || 0, y: Number(r.top) || 0, w: Number(r.width) || 0, h: Number(r.height) || 0 };
    } catch (e) {}
    var roleAttr = '';
    try { roleAttr = String(el.getAttribute('role') || '').trim().toLowerCase(); } catch (e) {}
    var ariaLabel = clamp(attr(el, 'aria-label'), MAX_TEXT);
    var labelledby = '';
    try {
      var raw = el.getAttribute('aria-labelledby');
      if (raw) {
        var ids = raw.trim().split(/\s+/);
        var parts = [];
        for (var k = 0; k < ids.length && k < 16; k++) {
          if (!ids[k]) continue;
          var ref = document.getElementById(ids[k]);
          if (ref) parts.push(getText(ref));
        }
        labelledby = clamp(parts.join(' '), MAX_TEXT);
      }
    } catch (e) {}
    var labelText = '';
    try {
      var labels = el.labels;
      if (labels && typeof labels.length === 'number') {
        var lp = [];
        for (var li = 0; li < labels.length && li < 8; li++) {
          var lab = labels[li];
          if (lab) lp.push(getText(lab));
        }
        labelText = clamp(lp.join(' '), MAX_TEXT);
      }
    } catch (e) {}
    var direct = '';
    try {
      for (var ci = 0; ci < el.childNodes.length; ci++) {
        var tn = el.childNodes[ci];
        if (tn.nodeType === 3) direct += ' ' + String(tn.nodeValue || '');
      }
    } catch (e) {}
    direct = clamp(direct, MAX_TEXT);
    var hasElementChildren = false;
    try { hasElementChildren = !!(el.children && el.children.length > 0); } catch (e) {}
    var firstRole = roleAttr.split(/\s+/)[0] || '';
    var wantContent = !!NAMING_TAGS[tag] || !!NAMING_ROLES[firstRole];
    var leafText = '';
    var contentText = '';
    if (!hasElementChildren) {
      leafText = clamp(getText(el), MAX_TEXT);
    } else if (wantContent) {
      contentText = clamp(getText(el), MAX_TEXT);
    }
    var typeAttr = attr(el, 'type').toLowerCase();
    var checked = null;
    try {
      var ariaC = el.getAttribute('aria-checked');
      if (ariaC === 'true') checked = true;
      else if (ariaC === 'false') checked = false;
      else if (tag === 'input' && (typeAttr === 'checkbox' || typeAttr === 'radio')) checked = !!el.checked;
    } catch (e) {}
    var selected = null;
    try {
      var ariaS = el.getAttribute('aria-selected');
      if (ariaS === 'true') selected = true;
      else if (ariaS === 'false') selected = false;
      else if (tag === 'option') selected = !!el.selected;
    } catch (e) {}
    var focused = false;
    try { focused = document.activeElement === el; } catch (e) {}
    var tabindexAttr = hasAttr(el, 'tabindex') ? attr(el, 'tabindex') : null;
    var idx = result.elements.length;
    result.elements.push({
      idx: idx,
      parentIdx: parentIdx,
      tag: tag,
      nthOfType: nth,
      xpathIndex: xidx,
      id: attr(el, 'id').slice(0, 256),
      testId: attr(el, 'data-testid').slice(0, 256),
      roleAttr: roleAttr,
      ariaLabel: ariaLabel,
      ariaLabelledbyText: labelledby,
      labelText: labelText,
      alt: clamp(attr(el, 'alt'), MAX_TEXT),
      altPresent: hasAttr(el, 'alt'),
      placeholder: clamp(attr(el, 'placeholder'), MAX_TEXT),
      nameAttr: attr(el, 'name').slice(0, 256),
      title: clamp(attr(el, 'title'), MAX_TEXT),
      typeAttr: typeAttr.slice(0, 32),
      autocomplete: attr(el, 'autocomplete').slice(0, 128),
      hrefPresent: hasAttr(el, 'href'),
      disabled: hasAttr(el, 'disabled') || attr(el, 'aria-disabled') === 'true',
      checked: checked,
      selected: selected,
      focused: focused,
      hasOnclick: hasAttr(el, 'onclick'),
      tabindexAttr: tabindexAttr,
      contentEditable: (function () { try { return el.isContentEditable === true; } catch (e) { return false; } })(),
      multiple: tag === 'select' && el.multiple === true,
      selectSize: tag === 'select' ? (Number(el.size) || 0) : 0,
      rect: rect,
      styleHidden: hidden,
      directText: direct,
      leafText: leafText,
      contentText: contentText,
      cssPath: cssPath,
      xpath: xpath
    });
    try {
      if (el.children) {
        var counts = {};
        for (var i = 0; i < el.children.length; i++) {
          var child = el.children[i];
          if (!child) continue;
          var ctag = String(child.tagName || '').toLowerCase();
          counts[ctag] = (counts[ctag] || 0) + 1;
          var cn = counts[ctag];
          // Skipped elements still consume :nth-of-type / XPath sibling indexes.
          if (SKIP[ctag]) continue;
          if (result.elements.length >= MAX_ELEMENTS) { result.truncated = true; break; }
          walk(child, idx, cssPath, xpath, cn, cn, hidden, false);
          if (result.truncated) break;
        }
      }
    } catch (e) { result.truncated = true; }
  };
  walk(body, -1, '', '', 1, 1, rootHidden, true);
  return result;
})()`;

/** Lightweight expression for token/geometry reads (no DOM walk). */
export const FRAME_STATE_SCRIPT: string = String.raw`(function () {
  return {
    url: String(location.href),
    title: String(document.title || ''),
    viewport: { width: Number(window.innerWidth) || 0, height: Number(window.innerHeight) || 0 },
    dpr: Number(window.devicePixelRatio) || 1,
    scroll: { x: Number(window.scrollX) || 0, y: Number(window.scrollY) || 0 }
  };
})()`;

function text(value: unknown, max = 512): string {
  if (typeof value !== 'string') return '';
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, max);
}

function boolean(value: unknown): boolean {
  return value === true;
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeRecord(input: SerializedElement): SerializedElement {
  // Browser results are untrusted JSON; never assume fields exist or have the declared type.
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<SerializedElement>;
  const rect = raw.rect;
  return {
    idx: number(raw.idx),
    parentIdx: typeof raw.parentIdx === 'number' && Number.isInteger(raw.parentIdx) ? raw.parentIdx : -1,
    tag: text(raw.tag, 32).toLowerCase(),
    nthOfType: Math.max(1, Math.trunc(number(raw.nthOfType))),
    xpathIndex: Math.max(1, Math.trunc(number(raw.xpathIndex))),
    id: text(raw.id, 256),
    testId: text(raw.testId, 256),
    roleAttr: text(raw.roleAttr, 128).toLowerCase(),
    ariaLabel: text(raw.ariaLabel, 512),
    ariaLabelledbyText: text(raw.ariaLabelledbyText, 512),
    labelText: text(raw.labelText, 512),
    alt: text(raw.alt, 512),
    altPresent: boolean(raw.altPresent),
    placeholder: text(raw.placeholder, 512),
    nameAttr: text(raw.nameAttr, 256),
    title: text(raw.title, 512),
    typeAttr: text(raw.typeAttr, 32).toLowerCase(),
    autocomplete: text(raw.autocomplete, 128).toLowerCase(),
    hrefPresent: boolean(raw.hrefPresent),
    disabled: boolean(raw.disabled),
    checked: typeof raw.checked === 'boolean' ? raw.checked : null,
    selected: typeof raw.selected === 'boolean' ? raw.selected : null,
    focused: boolean(raw.focused),
    hasOnclick: boolean(raw.hasOnclick),
    tabindexAttr: typeof raw.tabindexAttr === 'string' ? raw.tabindexAttr : null,
    contentEditable: boolean(raw.contentEditable),
    multiple: boolean(raw.multiple),
    selectSize: number(raw.selectSize),
    rect: rect
      ? { x: number(rect.x), y: number(rect.y), w: number(rect.w), h: number(rect.h) }
      : { x: 0, y: 0, w: 0, h: 0 },
    styleHidden: boolean(raw.styleHidden),
    directText: text(raw.directText, 1024),
    leafText: text(raw.leafText, 1024),
    contentText: text(raw.contentText, 1024),
    cssPath: text(raw.cssPath, 4096),
    xpath: text(raw.xpath, 4096),
  };
}

export interface NormalizedFramePayload {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  dpr: number;
  scroll: { x: number; y: number };
  elements: SerializedElement[];
  truncated: boolean;
}

/** Defensively coerce the untrusted object returned by page.evaluate (structure snapshot). */
export function normalizeFramePayload(raw: unknown): NormalizedFramePayload {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<SerializedFrameState>;
  const viewport = obj.viewport && typeof obj.viewport === 'object' ? obj.viewport : { width: 0, height: 0 };
  const scroll = obj.scroll && typeof obj.scroll === 'object' ? obj.scroll : { x: 0, y: 0 };
  const elements = Array.isArray(obj.elements)
    ? obj.elements.map((item) => normalizeRecord(item as SerializedElement))
    : [];
  return {
    url: typeof obj.url === 'string' ? obj.url : '',
    title: text(obj.title, 512),
    viewport: { width: number(viewport.width), height: number(viewport.height) },
    dpr: number(obj.dpr) > 0 ? number(obj.dpr) : 1,
    scroll: { x: number(scroll.x), y: number(scroll.y) },
    elements,
    truncated: boolean(obj.truncated),
  };
}

export interface FrameGeometryPayload {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  dpr: number;
  scroll: { x: number; y: number };
}

/** Defensively coerce the lightweight state object returned by FRAME_STATE_SCRIPT. */
export function normalizeFrameGeometryPayload(raw: unknown): FrameGeometryPayload {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<SerializedFrameState>;
  const viewport = obj.viewport && typeof obj.viewport === 'object' ? obj.viewport : { width: 0, height: 0 };
  const scroll = obj.scroll && typeof obj.scroll === 'object' ? obj.scroll : { x: 0, y: 0 };
  return {
    url: typeof obj.url === 'string' ? obj.url : '',
    title: text(obj.title, 512),
    viewport: { width: number(viewport.width), height: number(viewport.height) },
    dpr: number(obj.dpr) > 0 ? number(obj.dpr) : 1,
    scroll: { x: number(scroll.x), y: number(scroll.y) },
  };
}

// ---------------------------------------------------------------------------
// Pure role / name / interactivity classification (unit-testable)
// ---------------------------------------------------------------------------

const INPUT_ROLE_BY_TYPE: Record<string, string> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  hidden: 'generic',
  file: 'generic',
  color: 'generic',
  date: 'generic',
  'datetime-local': 'generic',
  month: 'generic',
  time: 'generic',
  week: 'generic',
};

const TAG_ROLE: Record<string, string> = {
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  nav: 'navigation',
  main: 'main',
  header: 'banner',
  footer: 'contentinfo',
  form: 'form',
  table: 'table',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
  article: 'article',
  aside: 'complementary',
  dialog: 'dialog',
  details: 'group',
  summary: 'button',
  option: 'option',
  optgroup: 'group',
  fieldset: 'group',
  hr: 'separator',
  progress: 'progressbar',
  meter: 'meter',
  output: 'status',
  tr: 'row',
  td: 'cell',
  th: 'columnheader',
  thead: 'rowgroup',
  tbody: 'rowgroup',
  tfoot: 'rowgroup',
  p: 'paragraph',
  iframe: 'generic',
  label: 'generic',
};

const CLICKABLE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'switch',
  'slider',
  'spinbutton',
  'combobox',
  'textbox',
  'searchbox',
  'treeitem',
  'gridcell',
]);

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'image',
  'checkbox',
  'radio',
  'range',
  'hidden',
  'file',
  'color',
]);

const SENSITIVE_TEXT_PATTERN =
  /password|passwd|pwd|secret|otp|passcode|验证码|密码|口令|one[-_ ]?time|cvv|cvc|security[-_ ]?code|credit[-_ ]?card/i;

/** Explicit `role` wins; otherwise apply a fixed HTML-AAM-style implicit role table. */
export function resolveRole(record: SerializedElement): string {
  const explicit = text(record.roleAttr, 128).toLowerCase().split(/\s+/)[0] ?? '';
  if (explicit.length > 0) return explicit;
  const tag = text(record.tag, 32).toLowerCase();
  const type = text(record.typeAttr, 32).toLowerCase() || 'text';
  if (tag === 'a') return record.hrefPresent ? 'link' : 'generic';
  if (tag === 'input') return INPUT_ROLE_BY_TYPE[type] ?? 'textbox';
  if (tag === 'select') {
    return record.multiple || record.selectSize > 1 ? 'listbox' : 'combobox';
  }
  if (tag === 'img') return record.altPresent ? 'img' : 'generic';
  return TAG_ROLE[tag] ?? 'generic';
}

/**
 * Accessible-name priority from the design: aria-label -> aria-labelledby -> label -> alt
 * -> placeholder -> name attribute -> visible text.
 */
export function resolveAccessibleName(record: SerializedElement): string {
  const candidates = [
    record.ariaLabel,
    record.ariaLabelledbyText,
    record.labelText,
    record.alt,
    record.placeholder,
    record.nameAttr,
    record.contentText,
    record.leafText,
    record.directText,
  ];
  for (const candidate of candidates) {
    const normalized = text(candidate, 512);
    if (normalized.length > 0) return normalized;
  }
  return '';
}

/** Visible node text: leaf text when available, otherwise the element's own direct text. */
export function resolveVisibleText(record: SerializedElement): string {
  const leaf = text(record.leafText, 512);
  if (leaf.length > 0) return leaf;
  return text(record.directText, 512);
}

/** Conservative secret-field classifier: type=password, sensitive autocomplete tokens, or name hints. */
export function isSensitiveRecord(record: SerializedElement): boolean {
  if (text(record.typeAttr, 32).toLowerCase() === 'password') return true;
  const autocompleteTokens = text(record.autocomplete, 128)
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (
    autocompleteTokens.some(
      (token) =>
        token.startsWith('cc-') ||
        token === 'current-password' ||
        token === 'new-password' ||
        token === 'one-time-code',
    )
  ) {
    return true;
  }
  const hint = [
    record.id,
    record.testId,
    record.ariaLabel,
    record.ariaLabelledbyText,
    record.labelText,
    record.placeholder,
    record.nameAttr,
    record.title,
  ].join(' ');
  return SENSITIVE_TEXT_PATTERN.test(hint);
}

export function isClickableRecord(record: SerializedElement, role: string): boolean {
  const tag = text(record.tag, 32).toLowerCase();
  const type = text(record.typeAttr, 32).toLowerCase() || 'text';
  if (tag === 'input' && type === 'hidden') return false;
  if (
    tag === 'button' ||
    tag === 'input' ||
    tag === 'select' ||
    tag === 'textarea' ||
    tag === 'summary' ||
    tag === 'option' ||
    tag === 'label'
  ) {
    return true;
  }
  if (tag === 'a' && record.hrefPresent) return true;
  // Attribute-level handlers and tabindex are the only click listeners observable without
  // inspecting page scripts; they make custom widgets actionable.
  if (record.hasOnclick || record.contentEditable || record.tabindexAttr !== null) return true;
  return CLICKABLE_ROLES.has(text(role, 64).toLowerCase());
}

export function isInputableRecord(record: SerializedElement, _role?: string): boolean {
  const tag = text(record.tag, 32).toLowerCase();
  const type = text(record.typeAttr, 32).toLowerCase() || 'text';
  if (tag === 'textarea') return true;
  if (tag === 'input') return !NON_TEXT_INPUT_TYPES.has(type);
  if (record.contentEditable) return true;
  return false;
}

function computeDomPaths(records: readonly SerializedElement[]): { css: string[]; xpath: string[] } {
  const css: string[] = [];
  const xpath: string[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const tag = text(rec.tag, 32).toLowerCase() || 'element';
    if (rec.parentIdx >= 0 && rec.parentIdx < i && css[rec.parentIdx] !== undefined) {
      css[i] = `${css[rec.parentIdx]} > ${tag}:nth-of-type(${rec.nthOfType})`;
      xpath[i] = `${xpath[rec.parentIdx]}/${tag}[${rec.xpathIndex}]`;
    } else {
      css[i] = tag === 'body' ? 'body' : tag;
      xpath[i] = tag === 'body' ? '/html/body' : `/${tag}`;
    }
  }
  return { css, xpath };
}

function assignLocators(nodes: RawNode[]): RawNode[] {
  const testIds = new Map<string, number>();
  const domIds = new Map<string, number>();
  const roleNames = new Map<string, number>();
  for (const node of nodes) {
    if (node.test_id) testIds.set(node.test_id, (testIds.get(node.test_id) ?? 0) + 1);
    if (node.dom_id) domIds.set(node.dom_id, (domIds.get(node.dom_id) ?? 0) + 1);
    if (node.name && node.role !== 'generic') {
      const key = `${node.role}\u0000${node.name}`;
      roleNames.set(key, (roleNames.get(key) ?? 0) + 1);
    }
  }
  return nodes.map((node) => {
    // Only snapshot-unique locators are safe: duplicates would make live resolution ambiguous.
    if (node.test_id && testIds.get(node.test_id) === 1) {
      return { ...node, locator: { type: 'test_id', value: node.test_id } };
    }
    if (node.dom_id && domIds.get(node.dom_id) === 1) {
      return { ...node, locator: { type: 'id', value: node.dom_id } };
    }
    if (node.name && node.role !== 'generic') {
      const key = `${node.role}\u0000${node.name}`;
      if (roleNames.get(key) === 1) {
        return { ...node, locator: { type: 'role', value: node.role, name: node.name } };
      }
    }
    // Absolute tag-indexed XPath is unique by construction and is the deterministic fallback.
    return { ...node, locator: { type: 'xpath', value: node.xpath ?? `/html/body` } };
  });
}

export interface BuildFrameNodesArgs {
  frameIndex: number;
  framePath: FramePath;
  records: readonly SerializedElement[];
  /** Accumulated top-level viewport CSS offset of this frame's document origin. */
  offset: { x: number; y: number };
  capture: { ok: boolean; width: number; height: number; scaleX: number; scaleY: number };
  /** The frame's own CSS viewport; elements outside it are clipped even when an iframe lies inside. */
  frameViewport?: { width: number; height: number };
}

/**
 * Build RawNodes for one frame: role/name/text, visibility with iframe-aware clipping,
 * capture-space bounds, sensitivity and a snapshot-unique locator.
 */
export function buildFrameNodes(args: BuildFrameNodesArgs): RawNode[] {
  const frameIndex = args.frameIndex;
  const framePath = [...args.framePath];
  const records = args.records;
  const { css, xpath } = computeDomPaths(records);
  const viewport = args.frameViewport ?? {
    width: Number.POSITIVE_INFINITY,
    height: Number.POSITIVE_INFINITY,
  };
  const cap = args.capture;
  const nodes: RawNode[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const role = resolveRole(rec);
    const name = resolveAccessibleName(rec);
    const visibleText = resolveVisibleText(rec);
    const localRect: Rect = { x: rec.rect.x, y: rec.rect.y, w: rec.rect.w, h: rec.rect.h };
    const rawCapture: Rect = {
      x: (localRect.x + args.offset.x) * cap.scaleX,
      y: (localRect.y + args.offset.y) * cap.scaleY,
      w: localRect.w * cap.scaleX,
      h: localRect.h * cap.scaleY,
    };
    let visible = false;
    let bounds: Rect = rawCapture;
    if (cap.ok && !rec.styleHidden) {
      const localClip = clipRect(localRect, viewport.width, viewport.height);
      if (localClip) {
        const capturedClip: Rect = {
          x: (localClip.x + args.offset.x) * cap.scaleX,
          y: (localClip.y + args.offset.y) * cap.scaleY,
          w: localClip.w * cap.scaleX,
          h: localClip.h * cap.scaleY,
        };
        const clipped = clipRect(capturedClip, cap.width, cap.height);
        if (clipped) {
          visible = true;
          bounds = clipped;
        }
      }
    }
    // Hidden/offscreen nodes keep their unclipped capture-space rectangle for diagnostics;
    // the rule is fixed here and visible=false keeps them out of action candidates.
    if (![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)) {
      bounds = { x: 0, y: 0, w: 0, h: 0 };
    }
    const node: RawNode = {
      node_id: `f${frameIndex}-n${i}`,
      frame_path: framePath,
      role,
      bounds,
      bounds_local: localRect,
      enabled: !rec.disabled,
      visible,
      clickable: isClickableRecord(rec, role),
      inputable: isInputableRecord(rec, role),
      sensitive: isSensitiveRecord(rec),
      css_path: css[i] ?? rec.cssPath,
      xpath: xpath[i] ?? rec.xpath,
    };
    if (rec.parentIdx >= 0 && rec.parentIdx < i) node.parent_id = `f${frameIndex}-n${rec.parentIdx}`;
    if (visibleText.length > 0) node.text = visibleText;
    if (name.length > 0) node.name = name;
    if (rec.id.length > 0) node.dom_id = rec.id;
    if (rec.testId.length > 0) node.test_id = rec.testId;
    if (typeof rec.checked === 'boolean') node.checked = rec.checked;
    if (typeof rec.selected === 'boolean') node.selected = rec.selected;
    if (rec.focused) node.focused = true;
    const attributes: Record<string, string> = {};
    if (rec.typeAttr.length > 0) attributes.type = rec.typeAttr;
    if (rec.contentEditable) attributes.contenteditable = 'true';
    if (rec.multiple) attributes.multiple = 'true';
    if (Object.keys(attributes).length > 0) node.attributes = attributes;
    nodes.push(node);
  }
  return assignLocators(nodes);
}

export { normalizeRecord };
