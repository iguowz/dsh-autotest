/**
 * 检查面板的纯数据模型：层级树投影、按筛选保留祖先路径、折叠以及可复制定位信息。
 * 独立于 React，便于在单元测试中验证复杂层级与字段降级，不把展示逻辑埋进组件。
 */

export interface InspectorBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface InspectorNodeLike {
  role?: string;
  name?: string;
  text_masked?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
  bounds_rounded?: InspectorBounds;
  parent_index?: number;
  depth?: number;
}

export interface InspectorElementLike {
  ref?: string;
  role?: string;
  name?: string;
  text?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
  bounds?: InspectorBounds;
}

export interface TreeRow {
  index: number;
  parentIndex: number | null;
  depth: number;
  childCount: number;
  hasChildren: boolean;
  /** 是否直接命中过滤条件；祖先仅为保留上下文路径而展示。 */
  matched: boolean;
}

export interface CopyField {
  field: string;
  value: string;
}

/**
 * 将后端预览失效枚举映射到可翻译的文案键；未知/未来新增值返回 null，
 * 由界面原样展示而不是猜测含义或伪造正常状态。
 */
const PREVIEW_STALE_REASON_KEYS: Record<string, string> = {
  awaiting_static: 'auto.detail.staleReason.awaiting_static',
  frame_superseded: 'auto.detail.staleReason.frame_superseded',
  visual_changed: 'auto.detail.staleReason.visual_changed',
  structure_changed: 'auto.detail.staleReason.structure_changed',
  geometry_changed: 'auto.detail.staleReason.geometry_changed',
  session_idle: 'auto.detail.staleReason.session_idle',
  epoch_retired: 'auto.detail.staleReason.epoch_retired',
  session_closed: 'auto.detail.staleReason.session_closed',
  disposed: 'auto.detail.staleReason.disposed',
};

export function previewStaleReasonKey(reason: string): string | null {
  return Object.prototype.hasOwnProperty.call(PREVIEW_STALE_REASON_KEYS, reason)
    ? PREVIEW_STALE_REASON_KEYS[reason]!
    : null;
}

/** 只接受指向更早节点的父索引，避免损坏或恶意数据造成自环、环与无限缩进。 */
function resolveParentIndex(nodes: readonly InspectorNodeLike[], index: number): number | null {
  if (index <= 0 || index >= nodes.length) return null;
  const parent = nodes[index]?.parent_index;
  if (typeof parent !== 'number' || !Number.isInteger(parent) || parent < 0 || parent >= index) return null;
  return parent;
}

/**
 * 将后端安全树的平面节点恢复为层级行。筛选时同时保留命中节点的祖先链，
 * 这样搜索子控件不会失去所属容器与缩进上下文；旧树没有 parent_index 时退化为根节点。
 */
export function buildTreeRows<T extends InspectorNodeLike>(
  nodes: readonly T[],
  matches?: (node: T, index: number) => boolean,
): TreeRow[] {
  const direct = new Set<number>();
  for (let i = 0; i < nodes.length; i += 1) {
    if (matches === undefined || matches(nodes[i]!, i)) direct.add(i);
  }
  const included = new Set<number>(direct);
  for (const start of direct) {
    let current = start;
    let guard = 0;
    while (guard < 64) {
      const parent = resolveParentIndex(nodes, current);
      if (parent === null) break;
      included.add(parent);
      current = parent;
      guard += 1;
    }
  }
  const depthCache = new Map<number, number>();
  const depthOf = (index: number): number => {
    const cached = depthCache.get(index);
    if (cached !== undefined) return cached;
    const parent = resolveParentIndex(nodes, index);
    // 深度上限只防异常数据造成过深计算；正常移动端树（含深层系统栏）可超过 31 层。
    const depth = parent === null || !included.has(parent) ? 0 : Math.min(63, depthOf(parent) + 1);
    depthCache.set(index, depth);
    return depth;
  };
  const children = new Map<number, number>();
  for (const index of included) {
    const parent = resolveParentIndex(nodes, index);
    if (parent !== null && included.has(parent)) children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  const rows: TreeRow[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (!included.has(i)) continue;
    const parentIndex = resolveParentIndex(nodes, i);
    const childCount = children.get(i) ?? 0;
    rows.push({
      index: i,
      parentIndex: parentIndex !== null && included.has(parentIndex) ? parentIndex : null,
      depth: depthOf(i),
      childCount,
      hasChildren: childCount > 0,
      matched: direct.has(i),
    });
  }
  return rows;
}

/** 折叠节点时连同其所有后代一起隐藏，但保留被折叠节点本身以提供展开入口。 */
export function visibleTreeRows(rows: readonly TreeRow[], collapsed: ReadonlySet<number>): TreeRow[] {
  const hidden = new Set<number>();
  const visible: TreeRow[] = [];
  for (const row of rows) {
    const underCollapsed =
      row.parentIndex !== null && (hidden.has(row.parentIndex) || collapsed.has(row.parentIndex));
    if (underCollapsed) {
      hidden.add(row.index);
      continue;
    }
    if (collapsed.has(row.index)) hidden.add(row.index);
    visible.push(row);
  }
  return visible;
}

function usableValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value !== '—' && value !== '[REDACTED]';
}

function formatBounds(bounds: InspectorBounds | undefined): string | null {
  if (
    bounds === undefined ||
    ![bounds.x, bounds.y, bounds.w, bounds.h].every((value) => Number.isFinite(value))
  ) {
    return null;
  }
  const fmt = (value: number): string => String(Math.round(value * 100) / 100);
  return `${fmt(bounds.x)},${fmt(bounds.y)} ${fmt(bounds.w)}×${fmt(bounds.h)}`;
}

function push(fields: CopyField[], field: string, value: unknown): void {
  if (usableValue(value)) fields.push({ field, value });
}

function pushIdentityFields(fields: CopyField[], value: InspectorNodeLike): void {
  push(fields, 'resource_id', value.resource_id);
  push(fields, 'accessibility_id', value.accessibility_id);
  push(fields, 'dom_id', value.dom_id);
  push(fields, 'test_id', value.test_id);
  push(fields, 'xpath', value.xpath);
  push(fields, 'css_path', value.css_path);
}

/** 结构树节点的可复制字段：文本、ID、结构路径、角色与几何信息分别独立复制。 */
export function nodeCopyFields(node: InspectorNodeLike): CopyField[] {
  const fields: CopyField[] = [];
  push(fields, 'role', node.role);
  push(fields, 'name', node.name);
  push(fields, 'text', node.text_masked);
  pushIdentityFields(fields, node);
  push(fields, 'bounds', formatBounds(node.bounds_rounded));
  return fields;
}

/** 界面元素摘要的可复制字段；缺少定位元数据时仅省略对应字段，绝不伪造 ID/XPath。 */
export function elementCopyFields(element: InspectorElementLike): CopyField[] {
  const fields: CopyField[] = [];
  push(fields, 'role', element.role);
  push(fields, 'name', element.name);
  push(fields, 'text', element.text);
  pushIdentityFields(fields, element);
  push(fields, 'bounds', formatBounds(element.bounds));
  push(fields, 'ref', element.ref);
  return fields;
}

function boundsClose(a: InspectorBounds | undefined, b: InspectorBounds | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return (
    Math.abs(a.x - b.x) <= 1.01 &&
    Math.abs(a.y - b.y) <= 1.01 &&
    Math.abs(a.w - b.w) <= 1.01 &&
    Math.abs(a.h - b.h) <= 1.01
  );
}

function labelOf(value: InspectorNodeLike | InspectorElementLike): string {
  const nodeText = 'text_masked' in value ? value.text_masked : undefined;
  const elementText = 'text' in value ? value.text : undefined;
  const label = value.name ?? nodeText ?? elementText ?? '';
  return label === '—' ? '' : label;
}

function matchScore(node: InspectorNodeLike, element: InspectorElementLike): number {
  let score = 0;
  if (node.role !== undefined && node.role === element.role) score += 4;
  const nodeLabel = labelOf(node);
  const elementLabel = labelOf(element);
  if (nodeLabel.length > 0 && nodeLabel === elementLabel) score += 2;
  const idMatches =
    (usableValue(node.resource_id) && node.resource_id === element.resource_id) ||
    (usableValue(node.dom_id) && node.dom_id === element.dom_id) ||
    (usableValue(node.test_id) && node.test_id === element.test_id) ||
    (usableValue(node.accessibility_id) && node.accessibility_id === element.accessibility_id);
  if (idMatches) score += 8;
  return score;
}

/** 选中结构节点时寻找对应的界面元素（同类中优先 ID/标签/角色匹配，再比较几何）。 */
export function findElementIndexForNode(
  elements: readonly InspectorElementLike[],
  node: InspectorNodeLike | undefined,
): number {
  if (node === undefined) return -1;
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i]!;
    if (!boundsClose(node.bounds_rounded, element.bounds)) continue;
    const score = matchScore(node, element);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/** 在界面元素列表中选中后，同步找到结构树对应节点，使两侧高亮一致。 */
export function findTreeNodeIndexForElement(
  nodes: readonly InspectorNodeLike[],
  element: InspectorElementLike | undefined,
): number {
  if (element === undefined) return -1;
  let best = -1;
  let bestScore = -1;
  let bestArea = Number.POSITIVE_INFINITY;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (!boundsClose(node.bounds_rounded, element.bounds)) continue;
    const score = matchScore(node, element);
    const bounds = node.bounds_rounded!;
    const area = Math.max(1, bounds.w * bounds.h);
    if (score > bestScore || (score === bestScore && area <= bestArea)) {
      best = i;
      bestScore = score;
      bestArea = area;
    }
  }
  return best;
}
