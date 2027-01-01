/**
 * 预览元素摘要的展示优先级。
 *
 * 真实设备（尤其 Android 桌面）的无障碍树常包含大量 0 宽/0 高或不可见的
 * 布局占位节点。它们仍需保留在安全树中供结构查看，但不能挤占有固定预算的
 * 元素列表，更不能排在真实可操作控件之前误导用户。因此先按“是否有可见
 * 正面积”分层，再沿用可交互/带标签的既有顺序；同层保持文档顺序。
 */
export interface PreviewElementPriorityInput {
  visible: boolean;
  hasArea: boolean;
  clickable: boolean;
  inputable: boolean;
  labeled: boolean;
  sensitive: boolean;
}

export function previewElementPriority(input: PreviewElementPriorityInput): number {
  const interactive = input.clickable || input.inputable;
  let base: number;
  if (interactive && input.labeled) {
    base = 0;
  } else if (input.labeled) {
    base = 1;
  } else if (interactive) {
    base = 2;
  } else if (input.sensitive) {
    base = 3;
  } else {
    base = 4;
  }
  return (input.visible && input.hasArea ? 0 : 10) + base;
}

export interface DedupePreviewElement {
  bounds?: { x: number; y: number; w: number; h: number };
  name?: string;
  text?: string;
  role?: string;
  clickable?: boolean;
  inputable?: boolean;
  sensitive?: boolean;
  xpath?: string;
  css_path?: string;
  depth?: number;
  ref?: string;
  resource_id?: string;
  accessibility_id?: string;
  test_id?: string;
}

function boundsGroupKey(bounds: DedupePreviewElement['bounds']): string | null {
  if (bounds === undefined) return null;
  if (![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)) return null;
  const round = (value: number): number => Math.round(value * 100) / 100;
  return `${round(bounds.x)},${round(bounds.y)},${round(bounds.w)},${round(bounds.h)}`;
}

function hasElementLabel(item: DedupePreviewElement): boolean {
  const name = item.name;
  const text = item.text;
  return (
    (typeof name === 'string' && name.length > 0 && name !== '—') ||
    (typeof text === 'string' && text.length > 0 && text !== '[REDACTED]')
  );
}

function elementDepth(item: DedupePreviewElement, index: number): number {
  // 同 bounds 时优先更深的节点（通常是最小/最具体的内层控件，而非外层容器）；
  // 缺少路径时用文档顺序兜底（预序中后代节点总在祖先之后）。
  if (typeof item.depth === 'number' && Number.isFinite(item.depth)) {
    return item.depth * 100_000 + index;
  }
  if (typeof item.xpath === 'string' && item.xpath.length > 0) {
    return item.xpath.split('/').length * 100_000 + index;
  }
  if (typeof item.css_path === 'string' && item.css_path.length > 0) {
    return item.css_path.split('>').length * 100_000 + index;
  }
  return index;
}

function elementSpecificity(item: DedupePreviewElement, index: number): number[] {
  const labeled = hasElementLabel(item) ? 1 : 0;
  const interactive = item.clickable === true || item.inputable === true ? 1 : 0;
  const locator =
    [item.ref, item.resource_id, item.accessibility_id, item.test_id].filter(
      (value) => typeof value === 'string' && value.length > 0,
    ).length > 0
      ? 1
      : 0;
  const containerLike =
    item.role === undefined ||
    /^(generic|element|frame|layout|viewgroup|linearlayout|framelayout|relativelayout|constraintlayout|decorview)$/i.test(
      item.role,
    );
  const specificRole = containerLike ? 0 : 1;
  // 同 bounds 时优先保留有文案（有标签）的节点；若都有文案则优先可交互节点。
  // 可交互节点自身缺失标签由 inferActionableLabels 从子节点补全，因此
  // “文字子节点 + 同 bounds 可点击父容器”会保留成带文案的可交互代表。
  return [
    labeled,
    interactive,
    locator,
    specificRole,
    item.sensitive === true ? 1 : 0,
    elementDepth(item, index),
  ];
}

function compareSpecificity(left: number[], right: number[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 界面元素去重：位置与大小完全相同的元素只保留一个代表，避免嵌套容器与
 * 子控件/重复节点把列表刷屏。同 bounds 组内优先“有标签”的元素；都无标签
 * 时优先可交互/带定位器/更具体的角色，仍相同则取更深（更小）的子元素。
 * 返回顺序按每组首次出现的顺序保持稳定；无 bounds 的元素原样保留。
 */
export function dedupePreviewElements<T extends DedupePreviewElement>(items: readonly T[]): T[] {
  const slots: Array<{ item: T; key: string | null; score: number[] }> = [];
  const slotByKey = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const key = boundsGroupKey(item.bounds);
    if (key === null) {
      slots.push({ item, key: null, score: [] });
      continue;
    }
    const score = elementSpecificity(item, index);
    const existing = slotByKey.get(key);
    if (existing === undefined) {
      slotByKey.set(key, slots.length);
      slots.push({ item, key, score });
      continue;
    }
    const current = slots[existing]!;
    if (compareSpecificity(score, current.score) > 0) {
      current.item = item;
      current.score = score;
    }
  }
  return slots.map((slot) => slot.item);
}

export interface PreviewLabelNode {
  parent_index?: number;
  name?: string;
  text?: string;
  /** 安全树节点使用脱敏后的文本字段；调用方可直接传入安全树节点，避免整树重建中间对象。 */
  text_masked?: string;
  clickable?: boolean;
  inputable?: boolean;
}

function ownNodeLabel(node: PreviewLabelNode): string | undefined {
  const name = node.name?.trim();
  if (name !== undefined && name.length > 0 && name !== '—' && name !== '[REDACTED]') return name;
  const text = (node.text ?? node.text_masked)?.trim();
  if (text !== undefined && text.length > 0 && text !== '—' && text !== '[REDACTED]') return text;
  return undefined;
}

/**
 * 真实页面里大量可点击容器（收藏/评论/点赞/分享/倍速…）本身没有 name/text，
 * 可见文字挂在它们的子节点上，导致预览元素列表与筛选里这些可交互项显示为空白。
 * 这里自底向上收集每个节点子树内的文本，为没有自身标签的可交互节点合成一个
 * 简短标签（去重、按文档顺序、最多 6 段 / 80 字符），只用于展示，不改动安全树。
 */
export function inferActionableLabels(nodes: readonly PreviewLabelNode[]): Map<number, string> {
  const children = new Map<number, number[]>();
  for (let index = 0; index < nodes.length; index += 1) {
    const parent = nodes[index]!.parent_index;
    if (typeof parent === 'number' && parent >= 0 && parent < index) {
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [index]);
      else list.push(index);
    }
  }
  const textsByIndex: string[][] = new Array(nodes.length);
  const labels = new Map<number, string>();
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    const own = ownNodeLabel(node);
    if (own !== undefined) {
      textsByIndex[index] = [own];
      continue;
    }
    const kids = children.get(index);
    if (kids === undefined || kids.length === 0) {
      textsByIndex[index] = [];
      continue;
    }
    const collected: string[] = [];
    const seen = new Set<string>();
    let length = 0;
    outer: for (const childIndex of kids) {
      for (const text of textsByIndex[childIndex] ?? []) {
        if (seen.has(text)) continue;
        seen.add(text);
        collected.push(text);
        length += text.length + 1;
        if (collected.length >= 6 || length >= 96) break outer;
      }
    }
    textsByIndex[index] = collected;
    if ((node.clickable === true || node.inputable === true) && collected.length > 0) {
      const joined = collected.join(' ');
      labels.set(index, joined.length > 80 ? `${joined.slice(0, 79)}…` : joined);
    }
  }
  return labels;
}
