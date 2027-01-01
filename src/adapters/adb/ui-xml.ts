import type { Rect, FramePath, Locator } from '../../contracts/types.js';
import type { RawNode, RawStructure } from '../../contracts/raw.js';
import { normalizeText, sha256 } from '../../core/canonical.js';

/**
 * UiAutomator XML 解析与原始结构构造。
 *
 * 该模块只做纯数据解析：不执行 XML 内容、不访问外部实体、不访问文件系统。
 * 原始 text/name 保留在 RawNode 内，由核心 Redactor 统一脱敏；本模块不记录任何日志。
 */

export const UIAUTOMATOR_ROLE_MAP_VERSION = 'uiautomator-rolemap-v1';
export const UIAUTOMATOR_DEFAULT_MAX_NODES = 5_000;

/** 固定角色映射表；修改时同步更新 UIAUTOMATOR_ROLE_MAP_VERSION。 */
const ROLE_BY_CLASS: Readonly<Record<string, string>> = {
  'android.widget.Button': 'button',
  'android.widget.ImageButton': 'button',
  'android.widget.EditText': 'textbox',
  'android.widget.AutoCompleteTextView': 'textbox',
  'android.widget.MultiAutoCompleteTextView': 'textbox',
  'android.widget.TextView': 'text',
  'android.widget.ImageView': 'image',
  'android.widget.CheckBox': 'checkbox',
  'android.widget.Switch': 'switch',
  'android.widget.ToggleButton': 'switch',
  'android.widget.RadioButton': 'radio',
  'android.widget.SeekBar': 'slider',
  'android.widget.ProgressBar': 'progressbar',
  'android.widget.Spinner': 'combobox',
  'android.widget.ListView': 'list',
  'android.widget.RecyclerView': 'list',
  'android.widget.GridView': 'list',
  'android.view.View': 'generic',
  // HarmonyOS ArkUI 组件类型（uiautodev harmony 适配器以 type 作为 class）。
  TextInput: 'textbox',
  TextArea: 'textbox',
  Search: 'searchbox',
  Toggle: 'switch',
  Progress: 'progressbar',
};

/** 仅保留白名单布尔/枚举属性；绝不复制 text、content-desc、hint 等原始内容。 */
const SAFE_ATTRIBUTE_KEYS = [
  'class',
  'package',
  'checkable',
  'checked',
  'clickable',
  'enabled',
  'focusable',
  'focused',
  'long-clickable',
  'scrollable',
  'selected',
  'password',
  'visible-to-user',
] as const;

/** 敏感字段名/提示模式：只在 EditText 类控件上参与判定，宁多勿漏。 */
const SENSITIVE_FIELD_PATTERN =
  /(password|passwd|passcode|pwd|otp|verify[_-]?code|verification[_-]?code|sms[_-]?code|captcha|secret|密码|口令|验证码|校验码)|(?:^|[^a-zA-Z0-9])pin(?:[^a-zA-Z0-9]|$)/i;

export class UiAutomatorXmlError extends Error {
  readonly reason: string;

  constructor(reason: string, message = 'UiAutomator XML 无法解析') {
    super(message);
    this.name = 'UiAutomatorXmlError';
    this.reason = reason;
  }
}

export interface ParsedUiAutomator {
  nodes: RawNode[];
  truncated: boolean;
  /** XML 中 node 元素总数（截断前）。 */
  total_nodes: number;
  role_map_version: string;
}

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
}

function malformed(): never {
  throw new UiAutomatorXmlError('malformed_xml');
}

/** 单遍解码 XML 实体；不识别外部实体，未知实体保留原样（避免误吞普通文本）。 */
function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, body: string) => {
    switch (body) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        // 数字实体：仅在合法 Unicode 标量范围内转换，其余保留替换字符，避免抛错中断整棵树。
        const code =
          body.startsWith('#x') || body.startsWith('#X')
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
          return '\ufffd';
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
    }
  });
}

/** 零依赖、无实体扩展的 XML 子集解析器（支持属性单/双引号、注释、CDATA、自闭合、嵌套）。 */
function parseXmlDocument(xml: string): XmlElement {
  if (typeof xml !== 'string' || xml.length === 0) malformed();
  const length = xml.length;
  let index = 0;
  let root: XmlElement | null = null;
  const stack: XmlElement[] = [];

  while (index < length) {
    const lt = xml.indexOf('<', index);
    if (lt === -1) {
      // 尾部字符数据对 uiautomator 无意义；仅在不属于任何元素时视为畸形。
      if (stack.length === 0) {
        const tail = xml.slice(index).trim();
        if (tail.length > 0) malformed();
      }
      break;
    }
    if (stack.length === 0) {
      const prefix = xml.slice(index, lt).trim();
      if (prefix.length > 0) malformed();
    }
    index = lt;

    if (xml.startsWith('<!--', index)) {
      const end = xml.indexOf('-->', index + 4);
      if (end === -1) malformed();
      index = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', index)) {
      const end = xml.indexOf(']]>', index + 9);
      if (end === -1) malformed();
      index = end + 3;
      continue;
    }
    if (xml.startsWith('<?', index)) {
      const end = xml.indexOf('?>', index + 2);
      if (end === -1) malformed();
      index = end + 2;
      continue;
    }
    if (xml.startsWith('<!', index)) {
      // DOCTYPE 等声明：跳过，且绝不展开内部子集。
      let cursor = index + 2;
      let bracketDepth = 0;
      for (; cursor < length; cursor += 1) {
        const ch = xml[cursor];
        if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === '>' && bracketDepth === 0) break;
      }
      if (cursor >= length) malformed();
      index = cursor + 1;
      continue;
    }

    // 查找标签结束的 '>'，跳过引号内的 '>'。
    let cursor = index + 1;
    let quote: string | null = null;
    let tagEnd = -1;
    for (; cursor < length; cursor += 1) {
      const ch = xml[cursor];
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        tagEnd = cursor;
        break;
      }
    }
    if (tagEnd === -1) malformed();
    let tag = xml.slice(index + 1, tagEnd);
    index = tagEnd + 1;

    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) malformed();
      continue;
    }

    const selfClosing = /\/\s*$/.test(tag);
    if (selfClosing) tag = tag.replace(/\/\s*$/, '');

    const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(tag);
    if (!nameMatch) malformed();
    const name = nameMatch[1]!;
    let pos = nameMatch[0].length;
    const attrs: Record<string, string> = {};
    while (pos < tag.length) {
      while (pos < tag.length && /\s/.test(tag[pos]!)) pos += 1;
      if (pos >= tag.length) break;
      const attrMatch = /^([A-Za-z_][\w:.-]*)\s*=\s*/.exec(tag.slice(pos));
      if (!attrMatch) malformed();
      pos += attrMatch[0].length;
      const opening = tag[pos];
      if (opening !== '"' && opening !== "'") malformed();
      const closing = tag.indexOf(opening, pos + 1);
      if (closing === -1) malformed();
      const attrName = attrMatch[1]!;
      if (!Object.prototype.hasOwnProperty.call(attrs, attrName)) {
        attrs[attrName] = decodeXmlEntities(tag.slice(pos + 1, closing));
      }
      pos = closing + 1;
    }

    const element: XmlElement = { name, attrs, children: [] };
    if (stack.length === 0) {
      if (root !== null) malformed();
      root = element;
    } else {
      stack[stack.length - 1]!.children.push(element);
    }
    if (!selfClosing) stack.push(element);
  }

  if (root === null || stack.length !== 0) malformed();
  if (root.name !== 'hierarchy') throw new UiAutomatorXmlError('invalid_root');
  return root;
}

const BOUNDS_PATTERN = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

/** 解析 "[x,y][x2,y2]" 为 {x,y,w,h}；统一采用 w=x2-x1、h=y2-y1（不 +1），不可解析即畸形。 */
export function parseUiBounds(raw: string | undefined): Rect {
  if (raw === undefined) throw new UiAutomatorXmlError('invalid_bounds');
  const match = BOUNDS_PATTERN.exec(raw.trim());
  if (!match) throw new UiAutomatorXmlError('invalid_bounds');
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const x2 = Number(match[3]);
  const y2 = Number(match[4]);
  if (![x1, y1, x2, y2].every((value) => Number.isSafeInteger(value)))
    throw new UiAutomatorXmlError('invalid_bounds');
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function roleForUiClass(className: string): string {
  const mapped = ROLE_BY_CLASS[className];
  if (mapped !== undefined) return mapped;
  const rawSegment = className.split('.').pop()?.trim() ?? '';
  // 应用自定义控件（如 ShortSeriesScaleTextView / HwButton）按基类后缀归一化，
  // 否则 dumpsys 回退或自绘控件会把类名当成 role，界面元素列表出现
  // “shortseriesscaletextview”这类与真实控件语义不一致的展示。
  if (/^(?:[A-Za-z0-9_$]+)$/.test(rawSegment)) {
    const suffixRoles: ReadonlyArray<readonly [RegExp, string]> = [
      [/(?:EditText|AutoCompleteTextView)$/, 'textbox'],
      [/RadioButton$/, 'radio'],
      [/CheckBox$/, 'checkbox'],
      [/ToggleButton$|Switch$/, 'switch'],
      [/SeekBar$/, 'slider'],
      [/ProgressBar$/, 'progressbar'],
      [/Spinner$/, 'combobox'],
      [/(?:ListView|RecyclerView|GridView)$/, 'list'],
      [/ImageView$/, 'image'],
      [/Button$/, 'button'],
      [/TextView$/, 'text'],
    ];
    for (const [pattern, role] of suffixRoles) {
      if (pattern.test(rawSegment)) return role;
    }
  }
  const segment = rawSegment.toLowerCase();
  // 混淆后的单字母容器（r / e / a / z 等）没有可读语义，统一归为 generic。
  if (/^[a-z][a-z0-9_-]*$/.test(segment)) {
    return segment.length <= 2 ? 'generic' : segment;
  }
  return /^[a-z][a-z0-9_-]*$/.test(segment) ? segment : 'generic';
}

function isTextInputClass(className: string): boolean {
  return /(?:EditText|AutoCompleteTextView|TextField|TextInput|TextArea)$/.test(className);
}

function stringAttr(attrs: Record<string, string>, key: string): string | undefined {
  const value = attrs[key];
  return value === undefined || value === '' ? undefined : value;
}

function booleanAttr(attrs: Record<string, string>, key: string, defaultValue: boolean): boolean {
  const value = attrs[key];
  if (value === undefined) return defaultValue;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return defaultValue;
}

function optionalBooleanAttr(attrs: Record<string, string>, key: string): boolean | undefined {
  const value = attrs[key];
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function isSensitiveNode(
  className: string,
  attrs: Record<string, string>,
  resourceId: string | undefined,
  name: string | undefined,
): boolean {
  if (booleanAttr(attrs, 'password', false)) return true;
  // 某些版本会在 XML 暴露 inputType；密码变体（0x80 标志或 0x10 变体位）保守判为敏感。
  const inputTypeRaw = attrs['input-type'] ?? attrs['inputType'] ?? attrs['inputtype'];
  if (inputTypeRaw !== undefined && /^\d+$/.test(inputTypeRaw.trim())) {
    const inputType = Number(inputTypeRaw.trim());
    if (Number.isFinite(inputType) && ((inputType & 0x80) !== 0 || (inputType & 0xf0) === 0x10)) return true;
  }
  if (!isTextInputClass(className)) return false;
  const hint = attrs['hint'] ?? attrs['hint-text'] ?? attrs['placeholder'] ?? '';
  const candidates = [hint, resourceId ?? '', name ?? ''];
  return candidates.some((value) => value.length > 0 && SENSITIVE_FIELD_PATTERN.test(value));
}

interface NodeInfo {
  element: XmlElement;
  parentOrder: number | null;
  order: number;
  xpath: string;
  bounds: Rect;
  className: string;
  resourceId?: string;
  accessibilityId?: string;
  testId?: string;
}

function collectNodeInfos(root: XmlElement): NodeInfo[] {
  const infos: NodeInfo[] = [];

  const visit = (parent: XmlElement, parentOrder: number | null, parentXpath: string): void => {
    let siblingIndex = 0;
    for (const child of parent.children) {
      // uiautomator 的层级只有 node；未知标签不会成为节点，也不执行任何内容。
      if (child.name !== 'node') continue;
      siblingIndex += 1;
      const order = infos.length;
      const xpath = `${parentXpath}/node[${siblingIndex}]`;
      const attrs = child.attrs;
      const className = attrs['class'] ?? '';
      const info: NodeInfo = {
        element: child,
        parentOrder,
        order,
        xpath,
        bounds: parseUiBounds(attrs['bounds']),
        className,
      };
      const resourceId = stringAttr(attrs, 'resource-id');
      if (resourceId !== undefined) info.resourceId = resourceId;
      const contentDesc = stringAttr(attrs, 'content-desc');
      if (contentDesc !== undefined) info.accessibilityId = contentDesc;
      const testId = stringAttr(attrs, 'test-id') ?? stringAttr(attrs, 'test_id');
      if (testId !== undefined) info.testId = testId;
      infos.push(info);
      visit(child, order, xpath);
    }
  };

  visit(root, null, '/hierarchy');
  return infos;
}

/**
 * 解析 `uiautomator dump` XML 为原始节点数组（预序）。
 * 保证：每个节点都有 locator；唯一 content-desc → accessibility_id，唯一 resource-id → id，
 * 唯一 test-id → test_id，其余（含重复 ID）回退到层级 xpath（天然唯一）。
 */
export function parseUiAutomatorXml(xml: string, options: { max_nodes?: number } = {}): ParsedUiAutomator {
  const maxNodes = Math.max(1, Math.floor(options.max_nodes ?? UIAUTOMATOR_DEFAULT_MAX_NODES));
  const root = parseXmlDocument(xml);
  const infos = collectNodeInfos(root);
  if (infos.length === 0) throw new UiAutomatorXmlError('empty_hierarchy');

  // 先统计全量重名次数，避免截断改变唯一性判定。
  const accessibilityCounts = new Map<string, number>();
  const resourceCounts = new Map<string, number>();
  const testIdCounts = new Map<string, number>();
  for (const info of infos) {
    if (info.accessibilityId !== undefined)
      accessibilityCounts.set(info.accessibilityId, (accessibilityCounts.get(info.accessibilityId) ?? 0) + 1);
    if (info.resourceId !== undefined)
      resourceCounts.set(info.resourceId, (resourceCounts.get(info.resourceId) ?? 0) + 1);
    if (info.testId !== undefined) testIdCounts.set(info.testId, (testIdCounts.get(info.testId) ?? 0) + 1);
  }

  const nodes: RawNode[] = [];
  const limit = Math.min(infos.length, maxNodes);
  for (let index = 0; index < limit; index += 1) {
    const info = infos[index]!;
    const attrs = info.element.attrs;
    const role = roleForUiClass(info.className);
    const clickable = booleanAttr(attrs, 'clickable', false);
    const enabled = booleanAttr(attrs, 'enabled', true);
    const visibleToUser = booleanAttr(attrs, 'visible-to-user', true);
    const bounds = info.bounds;
    const visible = visibleToUser && bounds.w > 0 && bounds.h > 0;
    const text = stringAttr(attrs, 'text');
    const name = stringAttr(attrs, 'content-desc');
    const sensitive = isSensitiveNode(info.className, attrs, info.resourceId, name);
    const isTextInput = isTextInputClass(info.className);
    // 可输入只认文本输入类控件（EditText/自定义 *EditText、HarmonyOS TextInput/TextArea、
    // Search 搜索框等）。旧逻辑把任意 focusable+clickable 的非按钮容器都当成输入框，
    // 真机实测会把按钮/标签/列表项（ViewGroup、FrameLayout、TextView…）大量误标为可输入，
    // 进而污染元素列表标签与 input/set_text 的交互目标筛选；这里不再用该兜底猜测。
    const inputable = isTextInput || role === 'textbox' || role === 'searchbox';

    let locator: RawNode['locator'];
    if (info.accessibilityId !== undefined && accessibilityCounts.get(info.accessibilityId) === 1) {
      locator = { type: 'accessibility_id', value: info.accessibilityId };
    } else if (info.resourceId !== undefined && resourceCounts.get(info.resourceId) === 1) {
      locator = { type: 'id', value: info.resourceId };
    } else if (info.testId !== undefined && testIdCounts.get(info.testId) === 1) {
      locator = { type: 'test_id', value: info.testId };
    } else {
      locator = { type: 'xpath', value: info.xpath };
    }

    const safeAttributes: Record<string, string> = {};
    for (const key of SAFE_ATTRIBUTE_KEYS) {
      const value = attrs[key];
      if (value !== undefined && value.length <= 128) safeAttributes[key] = value;
    }

    const node: RawNode = {
      node_id: `n${index + 1}`,
      frame_path: ['main'],
      role,
      bounds: { ...bounds },
      bounds_local: { ...bounds },
      enabled,
      visible,
      clickable,
      inputable,
      sensitive,
      xpath: info.xpath,
      locator,
      attributes: safeAttributes,
    };
    if (info.parentOrder !== null && info.parentOrder < limit) node.parent_id = `n${info.parentOrder + 1}`;
    if (text !== undefined) node.text = text;
    if (name !== undefined) node.name = name;
    if (info.resourceId !== undefined) node.resource_id = info.resourceId;
    if (info.accessibilityId !== undefined) node.accessibility_id = info.accessibilityId;
    if (info.testId !== undefined) node.test_id = info.testId;
    const checked = optionalBooleanAttr(attrs, 'checked');
    if (checked !== undefined) node.checked = checked;
    const selected = optionalBooleanAttr(attrs, 'selected');
    if (selected !== undefined) node.selected = selected;
    const focused = optionalBooleanAttr(attrs, 'focused');
    if (focused !== undefined) node.focused = focused;
    nodes.push(node);
  }

  return {
    nodes,
    truncated: infos.length > maxNodes,
    total_nodes: infos.length,
    role_map_version: UIAUTOMATOR_ROLE_MAP_VERSION,
  };
}

export interface UiStructureContext {
  capture_seq: number;
  foreground_app?: string;
  orientation: 0 | 90 | 180 | 270;
  width: number;
  height: number;
  max_nodes?: number;
}

/** 解析 XML 并装配为 RawStructure；raw_sha256 取原始 XML 字节摘要（内部字段）。 */
export function buildUiAutomatorStructure(xml: string, context: UiStructureContext): RawStructure {
  const parsed = parseUiAutomatorXml(
    xml,
    context.max_nodes === undefined ? {} : { max_nodes: context.max_nodes },
  );
  const framePath: FramePath = ['main'];
  const facts: RawStructure['facts'] = {
    orientation: context.orientation,
    device_pixel_ratio: 1,
  };
  if (context.foreground_app !== undefined) facts.foreground_app = context.foreground_app;
  const structure: RawStructure = {
    backend: 'uiautomator',
    structure_schema_version: '1',
    nodes: parsed.nodes,
    frames: [{ frame_path: framePath, bounds: { x: 0, y: 0, w: context.width, h: context.height } }],
    facts,
    capture_seq: context.capture_seq,
    raw_sha256: sha256(xml),
  };
  if (parsed.truncated) structure.truncated = { nodes: true };
  return structure;
}

/** 对已解析节点应用与 ElementResolver 一致的单定位器匹配（只读、纯函数）。 */
export function matchLocatorNodes(nodes: readonly RawNode[], locator: Locator): RawNode[] {
  const expectedText = normalizeText(locator.type === 'text' ? locator.value : '');
  return nodes.filter((node) => {
    switch (locator.type) {
      case 'text': {
        const exact = locator.exact !== false;
        const candidates: string[] = [];
        if (node.text !== undefined) candidates.push(normalizeText(node.text));
        if (node.name !== undefined) candidates.push(normalizeText(node.name));
        return candidates.some((candidate) =>
          exact ? candidate === expectedText : candidate.includes(expectedText),
        );
      }
      case 'id':
        return node.resource_id === locator.value || node.dom_id === locator.value;
      case 'accessibility_id':
        return node.accessibility_id === locator.value;
      case 'test_id':
        return node.test_id === locator.value;
      case 'role': {
        if (normalizeText(node.role) !== normalizeText(locator.value)) return false;
        if (locator.name === undefined) return true;
        return node.name !== undefined && normalizeText(node.name) === normalizeText(locator.name);
      }
      case 'xpath':
        return node.xpath === locator.value.trim() || matchXPathSubset(node, locator.value);
      case 'ref':
      case 'point':
      case 'css':
        return false;
      default:
        return false;
    }
  });
}

/** 与 ElementResolver 的 XPath 子集语义一致的实时树匹配（不执行任意表达式）。 */
function matchXPathSubset(node: RawNode, expression: string): boolean {
  const clean = expression.trim();
  const match =
    /^(?:\/\/|\/)?([A-Za-z_*][\w:-]*|\*)?(?:\[\s*@([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\])?$/.exec(
      clean,
    );
  if (!match) return false;
  const tag = match[1];
  const attr = match[2];
  const expected = match[3] ?? match[4] ?? '';
  // 无谓词时只接受 //node 或 //*，且仍需与 role/xpath 呼应，避免意外全匹配被当作唯一目标。
  if (tag && tag !== '*' && tag !== 'node') {
    // 允许 //button 这类按 role 的简写。
    if (normalizeText(node.role) !== normalizeText(tag)) return false;
  }
  if (!attr) return true;
  switch (attr) {
    case 'resource-id':
      return node.resource_id === expected;
    case 'content-desc':
    case 'aria-label':
      return node.name === expected;
    case 'text':
      return node.text === expected;
    case 'id':
      return node.dom_id === expected || node.resource_id === expected;
    case 'class':
      return node.attributes?.class === expected || node.role === expected;
    case 'package':
      return node.attributes?.package === expected;
    case 'clickable':
      return String(node.clickable) === expected;
    case 'enabled':
      return String(node.enabled) === expected;
    default:
      return false;
  }
}
