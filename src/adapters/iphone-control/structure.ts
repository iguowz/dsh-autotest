import { AutomationError } from '../../contracts/errors.js';
import type { RawNode, RawStructure } from '../../contracts/raw.js';
import type { ElementLocator, Locator } from '../../contracts/types.js';
import { normalizeText, sha256 } from '../../core/canonical.js';
import {
  IPHONE_CONTROL_CAPTURE_SPACE,
  iphoneElementRect,
  mapIphonePointRectToCapture,
  roundIphoneGeometryNumber,
  type IphoneCaptureGeometry,
} from './geometry.js';

export const IPHONE_CONTROL_MAX_NODES = 2_000;

export interface IphoneElement {
  type: string;
  label: string | null;
  name: string | null;
  value: string | null;
  id: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ParsedIphoneElements {
  elements: IphoneElement[];
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 解析 iphone_list_elements 的结构化输出。
 * 字段以当前 schema 为准，同时容忍文档中可能出现的 name/value/id 扩展字段；
 * 无坐标/负尺寸的元素不能进入安全树，直接跳过；其余畸形 payload 明确报错。
 */
export function parseIphoneElementsResult(result: {
  structuredContent?: unknown;
  isError?: boolean | undefined;
}): ParsedIphoneElements {
  if (result.isError === true) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 读取界面元素失败', {
      retryable: true,
      details: { reason: 'elements_tool_error' },
    });
  }
  const sc = result.structuredContent;
  if (!isRecord(sc) || !Array.isArray(sc.elements)) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 元素树响应无效', {
      retryable: true,
      details: { reason: 'invalid_elements_response' },
    });
  }
  const elements: IphoneElement[] = [];
  for (const raw of sc.elements) {
    if (!isRecord(raw)) continue;
    const x = finiteNumber(raw.x);
    const y = finiteNumber(raw.y);
    const width = finiteNumber(raw.width);
    const height = finiteNumber(raw.height);
    if (x === null || y === null || width === null || height === null) continue;
    if (width <= 0 || height <= 0) continue;
    elements.push({
      type: stringValue(raw.type, 64) ?? 'Other',
      label: stringValue(raw.label, 1024),
      name: stringValue(raw.name, 1024),
      value: stringValue(raw.value, 4096),
      id: stringValue(raw.id, 256),
      x,
      y,
      width,
      height,
    });
  }
  const reportedTruncated = sc.truncated === true || sc.incomplete === true;
  if (elements.length > IPHONE_CONTROL_MAX_NODES) {
    return { elements: elements.slice(0, IPHONE_CONTROL_MAX_NODES), truncated: true };
  }
  return { elements, truncated: reportedTruncated };
}

const SENSITIVE_NAME_PATTERN =
  /password|passwd|passcode|pass_word|pwd|secret|otp|verification[\s_-]*code|verify[\s_-]*code|one[\s_-]*time[\s_-]*code|短信验证码|验证码|校验码|密码|口令|支付密码|登录密码/i;
const SENSITIVE_PIN_PATTERN = /(^|[^a-z0-9])pin([^a-z0-9]|$)/i;

function isSensitiveElement(el: IphoneElement): boolean {
  const type = el.type.toLowerCase();
  if (type.includes('securetextfield') || type.includes('secure_text_field')) return true;
  const haystack = [el.label, el.name, el.id].filter((value): value is string => value !== null).join('\n');
  if (haystack.length === 0) return false;
  return SENSITIVE_NAME_PATTERN.test(haystack) || SENSITIVE_PIN_PATTERN.test(haystack);
}

/** 将 iphone-control 元素类型映射到核心统一角色词汇。 */
export function mapIphoneRole(type: string): string {
  const key = type.toLowerCase().replace(/[\s_-]+/g, '');
  switch (key) {
    case 'button':
      return 'button';
    case 'statictext':
    case 'text':
      return 'text';
    case 'textfield':
    case 'securetextfield':
    case 'searchfield':
      return key === 'searchfield' ? 'searchbox' : 'textbox';
    case 'cell':
      return 'cell';
    case 'switch':
    case 'toggle':
      return 'switch';
    case 'image':
      return 'image';
    case 'link':
      return 'link';
    case 'slider':
      return 'slider';
    case 'stepper':
      return 'stepper';
    case 'picker':
      return 'picker';
    case 'key':
    case 'keyboardkey':
      return 'key';
    case 'segmentedcontrol':
      return 'segmented_control';
    case 'disclosuretriangle':
      return 'disclosure_triangle';
    case 'other':
    case '':
      return 'generic';
    default:
      return key.replace(/[^a-z0-9_]/g, '').slice(0, 48) || 'generic';
  }
}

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

function uniqueLocator(
  node: RawNode,
  index: number,
  counts: { accessibility: Map<string, number>; roleName: Map<string, number>; text: Map<string, number> },
): ElementLocator {
  const id = node.accessibility_id;
  if (id !== undefined && id.length > 0 && counts.accessibility.get(id) === 1) {
    return { type: 'accessibility_id', value: id };
  }
  if (node.name !== undefined) {
    const key = `${node.role}\u0000${normalizeText(node.name)}`;
    if (counts.roleName.get(key) === 1) {
      return { type: 'role', value: node.role, name: node.name };
    }
  }
  if (!node.sensitive) {
    for (const candidate of [node.text, node.name]) {
      if (candidate === undefined) continue;
      const normalized = normalizeText(candidate);
      if (normalized.length > 0 && counts.text.get(normalized) === 1) {
        return { type: 'text', value: candidate };
      }
    }
  }
  return { type: 'xpath', value: `/main/iphone-control[1]/node[${index + 1}]` };
}

export interface IphoneStructureContext {
  capture_seq: number;
  geometry: IphoneCaptureGeometry;
  parsed: ParsedIphoneElements;
}

/**
 * 将扁平的元素列表构造成 RawStructure。所有 bounds 从元素中心点+尺寸换算到
 * screenshot capture 像素空间；敏感输入框不携带用户输入值。
 */
export function buildIphoneStructure(context: IphoneStructureContext): RawStructure {
  const { geometry, parsed, capture_seq } = context;
  if (
    !Number.isFinite(geometry.width) ||
    !Number.isFinite(geometry.height) ||
    geometry.width <= 0 ||
    geometry.height <= 0
  ) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 坐标空间不可用', {
      retryable: true,
      details: { reason: 'geometry_unavailable' },
    });
  }
  const nodes: RawNode[] = [];
  // 保留每个节点在原始元素列表中的位置：xpath 使用解析索引，不能使用
  // 过滤屏幕外元素后的压缩下标，否则后续实时定位会与快照 xpath 不一致。
  const parsedIndices: number[] = [];
  let visibleCount = 0;
  const parts: string[] = [];
  const pointWidth = geometry.point_width;
  const pointHeight = geometry.point_height;
  for (let index = 0; index < parsed.elements.length; index += 1) {
    const el = parsed.elements[index]!;
    // 元素中心必须落在全屏 point 空间内；完全在屏幕外的条目不可见且不进入交互树。
    const inside = el.x >= 0 && el.y >= 0 && el.x <= pointWidth && el.y <= pointHeight;
    if (!inside) continue;
    const role = mapIphoneRole(el.type);
    const sensitive = isSensitiveElement(el);
    const label = el.label ?? el.name;
    const accessibleName = label ?? (sensitive ? null : el.id);
    // RawNode.text 只能是 string（省略字段表示无文本），null 必须归一为 undefined 以通过精确类型检查。
    const text = sensitive ? undefined : (el.value ?? el.label ?? el.name ?? undefined);
    const inputable = INPUTABLE_ROLES.has(role);
    const clickable = CLICKABLE_ROLES.has(role);
    const rectPoint = iphoneElementRect(el);
    const bounds = mapIphonePointRectToCapture(geometry, rectPoint);
    const visible = bounds.w > 0 && bounds.h > 0 && inside;
    if (visible) visibleCount += 1;
    const node: RawNode = {
      node_id: `ic-${index + 1}`,
      frame_path: ['main'],
      // 生成的 xpath 与唯一性兜底 locator 保持一致，否则重复标签元素在实时定位
      // 时找不到对应的稳定路径，会造成 ref 无法回放。
      xpath: `/main/iphone-control[1]/node[${index + 1}]`,
      role,
      ...(text !== undefined ? { text } : {}),
      ...(accessibleName !== null ? { name: accessibleName } : {}),
      ...(el.id !== null
        ? {
            accessibility_id: el.id,
            resource_id: el.id,
            test_id: el.id,
          }
        : {}),
      bounds,
      bounds_local: { ...bounds },
      enabled: true,
      visible,
      clickable,
      inputable,
      sensitive,
      attributes: { class: el.type.slice(0, 128) },
    };
    nodes.push(node);
    parsedIndices.push(index);
    parts.push(
      JSON.stringify([
        index + 1,
        el.type,
        el.label,
        el.name,
        sensitive ? null : el.value,
        el.id,
        roundIphoneGeometryNumber(el.x, 2),
        roundIphoneGeometryNumber(el.y, 2),
        roundIphoneGeometryNumber(el.width, 2),
        roundIphoneGeometryNumber(el.height, 2),
      ]),
    );
  }
  // locator 唯一性按当前快照统计（含敏感节点计数，避免敏感文本定位歧义）。
  const counts = {
    accessibility: new Map<string, number>(),
    roleName: new Map<string, number>(),
    text: new Map<string, number>(),
  };
  for (const node of nodes) {
    if (node.accessibility_id !== undefined) {
      counts.accessibility.set(
        node.accessibility_id,
        (counts.accessibility.get(node.accessibility_id) ?? 0) + 1,
      );
    }
    if (node.name !== undefined) {
      const key = `${node.role}\u0000${normalizeText(node.name)}`;
      counts.roleName.set(key, (counts.roleName.get(key) ?? 0) + 1);
    }
    if (!node.sensitive) {
      for (const candidate of [node.text, node.name]) {
        if (candidate === undefined) continue;
        const normalized = normalizeText(candidate);
        if (normalized.length > 0) counts.text.set(normalized, (counts.text.get(normalized) ?? 0) + 1);
      }
    }
  }
  nodes.forEach((node, position) => {
    node.locator = uniqueLocator(node, parsedIndices[position]!, counts);
  });
  if (visibleCount === 0) {
    // 空树可能出现在无害的空白/加载页；不伪造元素，保留空节点列表让动态语义生效。
  }
  return {
    backend: 'iphone-control',
    structure_schema_version: '1',
    nodes,
    frames: [
      {
        frame_path: ['main'],
        bounds: {
          x: 0,
          y: 0,
          w: geometry.width,
          h: geometry.height,
        },
      },
    ],
    facts: {
      orientation: geometry.rotation,
      device_pixel_ratio: roundIphoneGeometryNumber(geometry.device_pixel_ratio),
      space_id: IPHONE_CONTROL_CAPTURE_SPACE,
      point_width: roundIphoneGeometryNumber(geometry.point_width),
      point_height: roundIphoneGeometryNumber(geometry.point_height),
    },
    capture_seq,
    raw_sha256: sha256(parts.join('\n')),
    ...(parsed.truncated ? { truncated: { nodes: true } } : {}),
  };
}

/** 实时元素定位时使用与快照一致的角色/文本/标识匹配规则（参考 WDA 适配器）。 */
export function matchesIphoneLocator(node: RawNode, locator: Locator): boolean {
  switch (locator.type) {
    case 'text': {
      const expected = normalizeText(locator.value);
      const exact = locator.exact !== false;
      const candidates = [node.text, node.name]
        .filter((value): value is string => value !== undefined)
        .map(normalizeText);
      return candidates.some((candidate) => (exact ? candidate === expected : candidate.includes(expected)));
    }
    case 'id':
      return (
        node.resource_id === locator.value ||
        node.dom_id === locator.value ||
        node.accessibility_id === locator.value
      );
    case 'role': {
      if (normalizeText(node.role) !== normalizeText(locator.value)) return false;
      if (locator.name === undefined) return true;
      return node.name !== undefined && normalizeText(node.name) === normalizeText(locator.name);
    }
    case 'test_id':
      return node.test_id === locator.value;
    case 'accessibility_id':
      return node.accessibility_id === locator.value;
    case 'xpath': {
      const expr = locator.value.trim();
      // xpath 只包含结构索引，不包含敏感文本；允许解析敏感输入框以保证
      // 无无障碍标识的密码/验证码控件仍可通过该稳定路径执行 live 动作。
      if (expr.length === 0) return false;
      return node.xpath === expr;
    }
    case 'ref':
    case 'css':
    case 'point':
    default:
      return false;
  }
}

export function findIphoneNodes(nodes: readonly RawNode[], locator: Locator): RawNode[] {
  return nodes.filter((node) => matchesIphoneLocator(node, locator));
}
