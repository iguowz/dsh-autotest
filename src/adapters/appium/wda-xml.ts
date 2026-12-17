import type { RawNode, RawStructure } from '../../contracts/raw.js';
import type { ElementLocator, Locator, Rect } from '../../contracts/types.js';
import { sha256 } from '../../core/canonical.js';
import type { WdaRotation, WdaWindowRect } from './geometry.js';
import { roundWdaRectValue } from './geometry.js';

/**
 * Zero-dependency parser/serializer for XCUITest page source XML
 * (`GET /session/:id/source`). Kept inside the Appium adapter namespace so no
 * adapter imports another adapter's private modules.
 *
 * The parser never resolves external entities, rejects DOCTYPE/declarations,
 * bounds element count and nesting depth, and only extracts element tags and
 * attributes (text nodes are ignored).
 */

export const WDA_DEFAULT_MAX_NODES = 2_000;
export const WDA_ROLE_MAP_VERSION = 'wda-xcui-role-v1';
const WDA_XML_MAX_ELEMENTS = 50_000;
const WDA_XML_MAX_DEPTH = 256;

export class WdaXmlError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`WDA source XML 解析失败：${reason}`);
    this.name = 'WdaXmlError';
    this.reason = reason;
  }
}

export interface WdaXmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: WdaXmlElement[];
}

export interface ParsedWdaSource {
  root: WdaXmlElement | null;
  element_count: number;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Decode the five XML entities plus numeric character references. */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z][A-Za-z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const codePoint = Number.parseInt(body.slice(2), 16);
      if (
        !Number.isFinite(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return whole;
      }
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return whole;
      }
    }
    if (body.startsWith('#')) {
      const codePoint = Number.parseInt(body.slice(1), 10);
      if (
        !Number.isFinite(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return whole;
      }
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return whole;
      }
    }
    const named = NAMED_ENTITIES[body];
    return named === undefined ? whole : named;
  });
}

const NAME_CHAR = /[A-Za-z0-9_.:-]/;
const WHITESPACE = /\s/;

/**
 * Parse XCUITest XML into a lightweight element tree. Malformed markup,
 * DOCTYPE declarations, over-deep nesting and excessive element counts throw
 * WdaXmlError; callers treat that as an unparseable structure, never as data.
 */
export function parseWdaSourceXml(
  xml: string,
  options: { max_elements?: number; max_depth?: number } = {},
): ParsedWdaSource {
  if (typeof xml !== 'string') throw new WdaXmlError('not_text');
  const maxElements = options.max_elements ?? WDA_XML_MAX_ELEMENTS;
  const maxDepth = options.max_depth ?? WDA_XML_MAX_DEPTH;
  const length = xml.length;
  let i = 0;
  let root: WdaXmlElement | null = null;
  let elementCount = 0;
  let sawRoot = false;
  const stack: WdaXmlElement[] = [];

  while (i < length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new WdaXmlError('unterminated_pi');
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new WdaXmlError('unterminated_comment');
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new WdaXmlError('unterminated_cdata');
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE / entity declarations are never needed by XCUITest source and could hide expansions.
      throw new WdaXmlError('unsupported_declaration');
    }
    if (xml.startsWith('</', lt)) {
      let p = lt + 2;
      const nameStart = p;
      while (p < length && NAME_CHAR.test(xml[p]!)) p += 1;
      const name = xml.slice(nameStart, p);
      if (name.length === 0) throw new WdaXmlError('bad_close_tag');
      while (p < length && WHITESPACE.test(xml[p]!)) p += 1;
      if (xml[p] !== '>') throw new WdaXmlError('bad_close_tag');
      const open = stack.pop();
      if (open === undefined || open.tag !== name) throw new WdaXmlError('mismatched_tag');
      i = p + 1;
      continue;
    }
    // Start tag: <Tag attr="value" ...> or <Tag .../>
    let p = lt + 1;
    const nameStart = p;
    while (p < length && NAME_CHAR.test(xml[p]!)) p += 1;
    const tag = xml.slice(nameStart, p);
    if (tag.length === 0) throw new WdaXmlError('bad_start_tag');
    // Null prototype avoids prototype pollution through attribute names such as __proto__.
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let selfClosing = false;
    let closed = false;
    while (p < length) {
      while (p < length && WHITESPACE.test(xml[p]!)) p += 1;
      if (p >= length) throw new WdaXmlError('unclosed_start_tag');
      const ch = xml[p]!;
      if (ch === '>') {
        p += 1;
        closed = true;
        break;
      }
      if (ch === '/') {
        if (xml[p + 1] !== '>') throw new WdaXmlError('bad_self_close');
        selfClosing = true;
        p += 2;
        closed = true;
        break;
      }
      const attrStart = p;
      while (p < length && NAME_CHAR.test(xml[p]!)) p += 1;
      const attrName = xml.slice(attrStart, p);
      if (attrName.length === 0) throw new WdaXmlError('bad_attribute');
      while (p < length && WHITESPACE.test(xml[p]!)) p += 1;
      if (xml[p] !== '=') throw new WdaXmlError('bad_attribute');
      p += 1;
      while (p < length && WHITESPACE.test(xml[p]!)) p += 1;
      const quote = xml[p];
      if (quote !== '"' && quote !== "'") throw new WdaXmlError('bad_attribute_quote');
      p += 1;
      const valueStart = p;
      const valueEnd = xml.indexOf(quote, p);
      if (valueEnd < 0) throw new WdaXmlError('unterminated_attribute');
      attrs[attrName] = decodeXmlEntities(xml.slice(valueStart, valueEnd));
      p = valueEnd + 1;
    }
    if (!closed) throw new WdaXmlError('unclosed_start_tag');
    elementCount += 1;
    if (elementCount > maxElements) throw new WdaXmlError('too_many_elements');
    const element: WdaXmlElement = { tag, attrs, children: [] };
    if (stack.length === 0) {
      if (sawRoot) throw new WdaXmlError('multiple_roots');
      sawRoot = true;
      root = element;
    } else {
      stack[stack.length - 1]!.children.push(element);
    }
    if (!selfClosing) {
      if (stack.length + 1 > maxDepth) throw new WdaXmlError('too_deep');
      stack.push(element);
    }
    i = p;
  }
  if (stack.length > 0) throw new WdaXmlError('unclosed_tag');
  return { root, element_count: elementCount };
}

// ---------------------------------------------------------------------------
// Role mapping / element heuristics (fixed mapping table version: wda-xcui-role-v1)
// ---------------------------------------------------------------------------

const ROLE_BY_SUFFIX: Readonly<Record<string, string>> = {
  Application: 'application',
  Window: 'window',
  Button: 'button',
  Link: 'link',
  NavigationLink: 'link',
  MenuButton: 'button',
  Cell: 'cell',
  StaticText: 'text',
  Image: 'image',
  Icon: 'icon',
  TextField: 'textbox',
  SecureTextField: 'textbox',
  SearchField: 'searchbox',
  TextView: 'textbox',
  Switch: 'switch',
  Toggle: 'switch',
  CheckBox: 'checkbox',
  RadioButton: 'radio',
  Slider: 'slider',
  Stepper: 'stepper',
  SegmentedControl: 'segmented_control',
  Table: 'table',
  CollectionView: 'collection_view',
  ScrollView: 'scroll_view',
  Picker: 'picker',
  PickerWheel: 'picker',
  DatePicker: 'date_picker',
  NavigationBar: 'navigation_bar',
  TabBar: 'tab_bar',
  TabBarButton: 'tab',
  Toolbar: 'toolbar',
  Menu: 'menu',
  MenuItem: 'menuitem',
  Alert: 'alert',
  Sheet: 'sheet',
  ActivityIndicator: 'activity_indicator',
  ProgressIndicator: 'progress_indicator',
  WebView: 'web_view',
  Keyboard: 'keyboard',
  Key: 'key',
  StatusBar: 'status_bar',
  Group: 'group',
  PageIndicator: 'page_indicator',
  DisclosureTriangle: 'disclosure_triangle',
  Popover: 'popover',
  Other: 'generic',
  Any: 'generic',
};

const CLICKABLE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'cell',
  'switch',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'slider',
  'stepper',
  'picker',
  'segmented_control',
  'textbox',
  'searchbox',
  'disclosure_triangle',
]);

const INPUTABLE_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox']);

/** Map an XCUIElementType* tag to the adapter's fixed canonical role vocabulary. */
export function mapWdaRole(tag: string): string {
  if (!tag.startsWith('XCUIElementType')) return 'generic';
  const suffix = tag.slice('XCUIElementType'.length);
  if (suffix.length === 0) return 'generic';
  const mapped = ROLE_BY_SUFFIX[suffix];
  if (mapped !== undefined) return mapped;
  return suffix.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function isWdaClickableRole(role: string): boolean {
  return CLICKABLE_ROLES.has(role);
}

export function isWdaInputableRole(role: string): boolean {
  return INPUTABLE_ROLES.has(role);
}

// Sensitive heuristics run over identifier/label/placeholder only (never over the raw value).
const SENSITIVE_NAME_PATTERN =
  /password|passwd|passcode|pass_word|pwd|secret|otp|verification[\s_-]*code|verify[\s_-]*code|one[\s_-]*time[\s_-]*code|短信验证码|验证码|校验码|密码|口令|支付密码|登录密码/i;
const SENSITIVE_PIN_PATTERN = /(^|[^a-z0-9])pin([^a-z0-9]|$)/i;

/** True for secure entry element types or sensitive-looking name/label/placeholder tokens. */
export function isWdaSensitiveElement(tag: string, attrs: Readonly<Record<string, string>>): boolean {
  if (tag === 'XCUIElementTypeSecureTextField') return true;
  if ((attrs.secure ?? '').trim().toLowerCase() === 'true') return true;
  if ((attrs.secureTextEntry ?? '').trim().toLowerCase() === 'true') return true;
  const haystack = [attrs.name, attrs.label, attrs.placeholderValue, attrs.placeholder, attrs.hint]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('\n');
  if (haystack.length === 0) return false;
  return SENSITIVE_NAME_PATTERN.test(haystack) || SENSITIVE_PIN_PATTERN.test(haystack);
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}

/**
 * Parse bounds from x/y/width/height or a `rect`/`frame` attribute. Accepts JSON
 * objects, `{{x, y}, {w, h}}` (CGRect description) and plain numeric sequences.
 */
export function parseWdaRect(attrs: Readonly<Record<string, string>>): Rect | null {
  const readNumber = (raw: string | undefined): number | null => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const x = readNumber(attrs.x);
  const y = readNumber(attrs.y);
  const width = readNumber(attrs.width);
  const height = readNumber(attrs.height);
  if (x !== null && y !== null && width !== null && height !== null) {
    return { x, y, w: Math.max(0, width), h: Math.max(0, height) };
  }
  const rectText = attrs.rect ?? attrs.frame;
  if (typeof rectText === 'string' && rectText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rectText);
      if (typeof parsed === 'object' && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const jx = Number(record.x);
        const jy = Number(record.y);
        const jw = Number(record.width ?? record.w);
        const jh = Number(record.height ?? record.h);
        if ([jx, jy, jw, jh].every((value) => Number.isFinite(value))) {
          return { x: jx, y: jy, w: Math.max(0, jw), h: Math.max(0, jh) };
        }
      }
    } catch {
      // Not JSON: fall through to the numeric sequence form below.
    }
    const numbers = rectText.match(/-?\d+(?:\.\d+)?/g);
    if (numbers !== null && numbers.length >= 4) {
      const values = numbers.slice(0, 4).map(Number);
      if (values.every((value) => Number.isFinite(value))) {
        return { x: values[0]!, y: values[1]!, w: Math.max(0, values[2]!), h: Math.max(0, values[3]!) };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Structure builder
// ---------------------------------------------------------------------------

export interface WdaStructureContext {
  capture_seq: number;
  /** Capture-space dimensions (pixels) that structure bounds and the image share. */
  width: number;
  height: number;
  /** Window rect in screen points; source bounds are converted from this space. */
  window: WdaWindowRect;
  rotation: WdaRotation;
  device_pixel_ratio: number;
  foreground_app?: string;
  max_nodes?: number;
}

/** NFC + trim, matching the core's normalizeText semantics for locator uniqueness. */
export function normalizeWdaText(value: string): string {
  return value.normalize('NFC').trim();
}

interface PendingWdaNode {
  node: RawNode;
  tag: string;
}

/**
 * Convert XCUITest XML into a RawStructure in the adapter's capture space.
 * Every node receives a locator proven unique within this snapshot:
 * accessibility_id (unique) > role+name (unique) > text (unique, non-sensitive) > absolute xpath.
 */
export function buildWdaStructure(xml: string, context: WdaStructureContext): RawStructure {
  if (
    !Number.isFinite(context.width) ||
    !Number.isFinite(context.height) ||
    context.width <= 0 ||
    context.height <= 0
  ) {
    throw new WdaXmlError('invalid_capture_bounds');
  }
  if (
    !Number.isFinite(context.window.width) ||
    !Number.isFinite(context.window.height) ||
    context.window.width <= 0 ||
    context.window.height <= 0
  ) {
    throw new WdaXmlError('invalid_window_rect');
  }
  const parsed = parseWdaSourceXml(xml);
  if (parsed.root === null) throw new WdaXmlError('empty_document');

  const maxNodes = Math.max(1, context.max_nodes ?? WDA_DEFAULT_MAX_NODES);
  const window = context.window;
  const scaleX = context.width / window.width;
  const scaleY = context.height / window.height;
  const pending: PendingWdaNode[] = [];
  let truncated = false;
  let nodeSeq = 0;

  const visit = (
    element: WdaXmlElement,
    parentId: string | undefined,
    parentXPath: string,
    siblingCounts: Map<string, number> | null,
  ): void => {
    if (truncated) return;
    let nextParentId = parentId;
    let nextParentXPath = parentXPath;
    let nextSiblingCounts = siblingCounts;
    if (element.tag.startsWith('XCUIElementType')) {
      // Only XCUI elements become nodes; wrappers such as <AppiumAUT> stay transparent.
      if (pending.length >= maxNodes) {
        truncated = true;
        return;
      }
      const index = (siblingCounts?.get(element.tag) ?? 0) + 1;
      if (siblingCounts !== null) siblingCounts.set(element.tag, index);
      const xpath = `${parentXPath}/${element.tag}[${index}]`;
      nodeSeq += 1;
      const nodeId = `w${nodeSeq}`;
      const attrs = element.attrs as Record<string, string | undefined>;
      const tag = element.tag;
      const role = mapWdaRole(tag);
      const nameAttr = nonEmpty(attrs.name);
      const label = nonEmpty(attrs.label);
      const value = nonEmpty(attrs.value);
      const placeholder = nonEmpty(attrs.placeholderValue ?? attrs.placeholder ?? attrs.hint);
      const sensitive = isWdaSensitiveElement(tag, element.attrs);
      const clickable = isWdaClickableRole(role);
      const inputable = isWdaInputableRole(role);
      const accessibleName = label ?? nameAttr ?? (inputable ? placeholder : null);
      // For input controls the typed value is the most useful text; for static content the label wins.
      const text = inputable ? (value ?? label ?? nameAttr) : (label ?? value ?? nameAttr);

      const sourceRect = parseWdaRect(element.attrs);
      let bounds: Rect;
      let visible: boolean;
      if (sourceRect !== null) {
        const mappedX = (sourceRect.x - window.x) * scaleX;
        const mappedY = (sourceRect.y - window.y) * scaleY;
        const mappedW = sourceRect.w * scaleX;
        const mappedH = sourceRect.h * scaleY;
        const rawBounds: Rect = {
          x: roundWdaRectValue(mappedX),
          y: roundWdaRectValue(mappedY),
          w: roundWdaRectValue(Math.max(0, mappedW)),
          h: roundWdaRectValue(Math.max(0, mappedH)),
        };
        const x0 = Math.max(0, mappedX);
        const y0 = Math.max(0, mappedY);
        const x1 = Math.min(context.width, mappedX + mappedW);
        const y1 = Math.min(context.height, mappedY + mappedH);
        const attrVisible =
          attrs.visible === undefined || (attrs.visible !== 'false' && attrs.visible !== '0');
        if (mappedW > 0 && mappedH > 0 && x1 > x0 && y1 > y0) {
          // Bounds are clipped to the capture rect; a fully off-screen element is not visible.
          bounds = {
            x: roundWdaRectValue(x0),
            y: roundWdaRectValue(y0),
            w: roundWdaRectValue(x1 - x0),
            h: roundWdaRectValue(y1 - y0),
          };
          visible = attrVisible;
        } else {
          bounds = rawBounds;
          visible = false;
        }
      } else {
        // No geometry at all: never claim visibility for an unmeasured node.
        bounds = { x: 0, y: 0, w: 0, h: 0 };
        visible = false;
      }
      const enabled = attrs.enabled === undefined || (attrs.enabled !== 'false' && attrs.enabled !== '0');

      // Whitelisted attributes only: never value, raw label/name duplicates or arbitrary driver fields.
      const attributes: Record<string, string> = { class: tag };
      if (placeholder !== null && !sensitive) attributes.placeholder = placeholder.slice(0, 256);
      if (attrs.index !== undefined) attributes.index = attrs.index.slice(0, 16);
      if (attrs.accessible !== undefined) attributes.accessible = attrs.accessible.slice(0, 16);

      const node: RawNode = {
        node_id: nodeId,
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
        frame_path: ['main'],
        role,
        ...(text !== null ? { text } : {}),
        ...(accessibleName !== null ? { name: accessibleName } : {}),
        ...(nameAttr !== null ? { accessibility_id: nameAttr, resource_id: nameAttr } : {}),
        xpath,
        bounds,
        enabled,
        visible,
        clickable,
        inputable,
        sensitive,
        attributes,
      };
      // Checked state is meaningful for switches/check boxes; forward it only when the driver reports it.
      if (attrs.checked !== undefined) node.checked = attrs.checked === 'true' || attrs.checked === '1';
      else if ((role === 'switch' || role === 'checkbox') && value !== null) {
        node.checked = value === '1' || value === 'true';
      }
      if (attrs.selected !== undefined) node.selected = attrs.selected === 'true' || attrs.selected === '1';
      if (attrs.focused !== undefined || attrs.hasFocus !== undefined) {
        node.focused = attrs.focused === 'true' || attrs.hasFocus === 'true';
      }
      pending.push({ node, tag });
      nextParentId = nodeId;
      nextParentXPath = xpath;
      nextSiblingCounts = new Map<string, number>();
    }
    for (const child of element.children) {
      visit(child, nextParentId, nextParentXPath, nextSiblingCounts);
      if (truncated) return;
    }
  };

  visit(parsed.root, undefined, '', new Map<string, number>());
  // A source document with no XCUI element at all cannot describe a usable interface (wrong driver or payload).
  if (pending.length === 0) throw new WdaXmlError('no_xcui_elements');

  // ---- Locator uniqueness within this snapshot --------------------------------
  const accessCount = new Map<string, number>();
  const roleNameCount = new Map<string, number>();
  const textCount = new Map<string, number>();
  const roleNameKey = (role: string, name: string): string =>
    `${normalizeWdaText(role)}\u0000${normalizeWdaText(name)}`;
  for (const item of pending) {
    const node = item.node;
    if (node.accessibility_id !== undefined) {
      accessCount.set(node.accessibility_id, (accessCount.get(node.accessibility_id) ?? 0) + 1);
    }
    if (node.name !== undefined) {
      const key = roleNameKey(node.role, node.name);
      roleNameCount.set(key, (roleNameCount.get(key) ?? 0) + 1);
    }
    const candidates = new Set<string>();
    for (const candidate of [node.text, node.name]) {
      if (candidate === undefined) continue;
      const normalized = normalizeWdaText(candidate);
      if (normalized.length > 0) candidates.add(normalized);
    }
    // Count every node that would match a text locator, including sensitive ones.
    for (const candidate of candidates) textCount.set(candidate, (textCount.get(candidate) ?? 0) + 1);
  }
  for (const item of pending) {
    const node = item.node;
    const accessibilityId = node.accessibility_id;
    let locator: ElementLocator | null = null;
    if (
      accessibilityId !== undefined &&
      accessibilityId.length > 0 &&
      accessCount.get(accessibilityId) === 1
    ) {
      locator = { type: 'accessibility_id', value: accessibilityId };
    }
    if (locator === null && !node.sensitive) {
      if (node.name !== undefined) {
        const normalizedName = normalizeWdaText(node.name);
        if (normalizedName.length > 0 && roleNameCount.get(roleNameKey(node.role, node.name)) === 1) {
          locator = { type: 'role', value: node.role, name: node.name };
        }
      }
      if (locator === null) {
        const basis = node.text ?? node.name;
        if (basis !== undefined) {
          const normalized = normalizeWdaText(basis);
          if (normalized.length > 0 && textCount.get(normalized) === 1) {
            locator = { type: 'text', value: normalized, exact: true };
          }
        }
      }
    }
    // Sensitive nodes never get a text/name locator; duplicate identifiers fall back to this unique absolute xpath.
    if (locator === null) locator = { type: 'xpath', value: node.xpath ?? '' };
    node.locator = locator;
  }

  const facts: RawStructure['facts'] = {
    orientation: context.rotation,
    device_pixel_ratio: context.device_pixel_ratio,
  };
  if (context.foreground_app !== undefined) facts.foreground_app = context.foreground_app;

  return {
    backend: 'wda',
    structure_schema_version: '1',
    nodes: pending.map((item) => item.node),
    frames: [
      {
        frame_path: ['main'],
        bounds: { x: 0, y: 0, w: roundWdaRectValue(context.width), h: roundWdaRectValue(context.height) },
      },
    ],
    facts,
    capture_seq: context.capture_seq,
    raw_sha256: sha256(xml),
    ...(truncated ? { truncated: { nodes: true } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Locator matching (equivalent to core ElementResolver for the WDA snapshot)
// ---------------------------------------------------------------------------

function wdaXPathMatches(node: RawNode, expression: string): boolean {
  const expr = expression.trim();
  if (expr.length === 0) return false;
  if (node.xpath === expr) return true;
  // Simple subset: optional // or /, optional tag, optional single @attr="value" predicate.
  const match =
    /^(?:\/\/|\/)?([A-Za-z_][\w.-]*|\*)?(?:\[\s*@([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*\])?$/.exec(
      expr,
    );
  if (match === null) return false;
  const tag = match[1];
  const attr = match[2];
  const value = match[3] ?? match[4] ?? match[5];
  if (tag === undefined && attr === undefined) return false;
  if (tag !== undefined && tag !== '*') {
    const cls = node.attributes?.class;
    if (cls !== tag && node.role.toLowerCase() !== tag.toLowerCase()) return false;
  }
  if (attr === undefined) return true;
  if (value === undefined) return false;
  switch (attr) {
    case 'name':
      return node.accessibility_id === value || node.name === value;
    case 'label':
      return node.name === value;
    case 'value':
      return node.text === value;
    case 'id':
    case 'resource-id':
      return node.resource_id === value || node.accessibility_id === value;
    case 'enabled':
      return String(node.enabled) === value;
    case 'visible':
      return String(node.visible) === value;
    case 'class':
    case 'type':
      return node.attributes?.class === value;
    default:
      return false;
  }
}

/** Match a RawNode against the locator subset the adapter emits and core can resolve. */
export function matchesWdaLocator(node: RawNode, locator: Locator): boolean {
  switch (locator.type) {
    case 'text': {
      const expected = normalizeWdaText(locator.value);
      const exact = locator.exact !== false;
      const candidates = [node.text, node.name]
        .filter((value): value is string => value !== undefined)
        .map(normalizeWdaText);
      return candidates.some((candidate) => (exact ? candidate === expected : candidate.includes(expected)));
    }
    case 'id':
      return (
        node.resource_id === locator.value ||
        node.dom_id === locator.value ||
        node.accessibility_id === locator.value
      );
    case 'role': {
      if (normalizeWdaText(node.role) !== normalizeWdaText(locator.value)) return false;
      if (locator.name === undefined) return true;
      return node.name !== undefined && normalizeWdaText(node.name) === normalizeWdaText(locator.name);
    }
    case 'test_id':
      return node.test_id === locator.value;
    case 'accessibility_id':
      return node.accessibility_id === locator.value;
    case 'xpath':
      return wdaXPathMatches(node, locator.value);
    case 'ref':
      // Live re-resolution works on adapter-generated locators, never on core refs.
      return false;
    case 'css':
    case 'point':
    default:
      return false;
  }
}

/** Return matches in snapshot preorder. */
export function findWdaNodes(nodes: readonly RawNode[], locator: Locator): RawNode[] {
  return nodes.filter((node) => matchesWdaLocator(node, locator));
}
