import { REDACTION_TEXT } from '../contracts/constants.js';
import type { RawNode, SnapshotNode } from '../contracts/raw.js';
import type {
  ElementLocator,
  ElementRef,
  ElementSummary,
  Rect,
  SafeTree,
  SafeTreeNode,
} from '../contracts/types.js';
import type { StaticFrameRecord } from './element-resolver.js';
import { previewElementPriority } from './element-preview.js';

export type CompactTreeFilter = 'all' | 'visible' | 'actionable' | 'editable';

const MAX_COMPACT_SELECTOR_VALUE = 256;

function meaningful(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === REDACTION_TEXT || trimmed === '—') return '';
  return trimmed;
}

interface SelectorSource {
  resource_id?: string | undefined;
  accessibility_id?: string | undefined;
  dom_id?: string | undefined;
  test_id?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  text_masked?: string | undefined;
}

/**
 * 为 AI 挑一个短而稳定、可重放的候选定位器。优先显式测试标识与资源 id，
 * 其次无障碍标识/DOM id，最后退回可见文案；不含 xpath/css 长路径，也不把
 * 脱敏占位符作为定位器。返回的只是候选，持久化前仍应确认匹配唯一。
 */
export function compactSelectorFor(source: SelectorSource): ElementLocator | null {
  const candidates: Array<[ElementLocator['type'], string | undefined]> = [
    ['test_id', source.test_id],
    ['id', source.resource_id],
    ['accessibility_id', source.accessibility_id],
    ['id', source.dom_id],
  ];
  for (const [type, raw] of candidates) {
    const value = meaningful(raw);
    if (value.length === 0 || value.length > MAX_COMPACT_SELECTOR_VALUE) continue;
    return { type, value } as ElementLocator;
  }
  const label = meaningful(source.name) || meaningful(source.text_masked ?? source.text);
  if (label.length > 0 && label.length <= MAX_COMPACT_SELECTOR_VALUE) {
    return { type: 'text', value: label, exact: true };
  }
  return null;
}

interface CompactInput {
  role: string;
  source: SelectorSource;
  bounds: Rect;
  enabled?: boolean | undefined;
  visible?: boolean | undefined;
  clickable?: boolean | undefined;
  inputable?: boolean | undefined;
  sensitive?: boolean | undefined;
}

function compactFields(input: CompactInput): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: input.role,
    bounds: { ...input.bounds },
  };
  const name = meaningful(input.source.name);
  const text = meaningful(input.source.text_masked ?? input.source.text);
  if (name.length > 0) out.name = name;
  if (text.length > 0 && text !== name) out.text = text;
  if (input.enabled === false) out.enabled = false;
  if (input.visible === false) out.visible = false;
  if (input.clickable === true) out.clickable = true;
  if (input.inputable === true) out.inputable = true;
  if (input.sensitive === true) out.sensitive = true;
  const selector = compactSelectorFor(input.source);
  if (selector !== null) out.selector = selector;
  return out;
}

/** 将完整 ElementSummary 精简为 AI 查找所需的可执行引用与少量语义字段。 */
export function compactElementSummary(summary: ElementSummary): Record<string, unknown> {
  return {
    ref: summary.ref,
    ...compactFields({
      role: summary.role,
      source: {
        resource_id: summary.resource_id,
        accessibility_id: summary.accessibility_id,
        dom_id: summary.dom_id,
        test_id: summary.test_id,
        name: summary.name,
        text: summary.text,
      },
      bounds: summary.bounds,
      enabled: summary.enabled,
      visible: summary.visible,
      clickable: summary.clickable,
      inputable: summary.inputable,
      sensitive: summary.sensitive,
    }),
  };
}

/** 将完整 ElementRef 精简为 AI 可读结果，移除 xpath/css 与重复标识字段。 */
export function compactElementRef(element: ElementRef): Record<string, unknown> {
  return {
    ref: element.ref,
    ...compactFields({
      role: element.role,
      source: {
        resource_id: element.resource_id,
        accessibility_id: element.accessibility_id,
        dom_id: element.dom_id,
        test_id: element.test_id,
        name: element.name,
        text: element.text,
      },
      bounds: element.bounds,
      enabled: element.enabled,
      visible: element.visible,
      clickable: element.clickable,
      inputable: element.inputable,
      sensitive: element.sensitive,
    }),
  };
}

function hasArea(bounds: Rect): boolean {
  return bounds.w > 0 && bounds.h > 0;
}

function keepForTree(
  node: SnapshotNode | RawNode | undefined,
  safe: SafeTreeNode,
  filter: CompactTreeFilter,
): boolean {
  const visible = safe.visible && (node === undefined || node.visible) && hasArea(safe.bounds_rounded);
  if (filter === 'all') return true;
  if (filter === 'visible') return visible;
  if (filter === 'actionable') {
    return visible && (safe.clickable || safe.inputable);
  }
  // editable：仅输入框或可编辑控件；文本展示节点不算输入候选。
  return visible && safe.inputable;
}

/**
 * 按可见性/可交互性过滤安全树，并投影成紧凑视图。
 * 过滤后重新映射 parent_index/depth，使父链仍指向保留节点且不会悬挂到已删除节点。
 * 紧凑节点不回传 xpath/css 等长路径，只携带角色、文案、边界、交互标记、
 * 可选当前 ref 与一个短候选 selector。原始 total_nodes 始终保留，便于观察裁剪比例。
 */
export function projectSafeTree(
  safeTree: SafeTree,
  options: {
    filter: CompactTreeFilter;
    maxNodes: number;
    compact: boolean;
    nodes?: readonly RawNode[];
    refByNodeId?: ReadonlyMap<string, string>;
    treeHash?: string;
  },
): {
  nodes: Array<Record<string, unknown> | SafeTreeNode>;
  total_nodes: number;
  matched_nodes: number;
  omitted_nodes: number;
  truncated: boolean;
  filter: CompactTreeFilter;
  tree_hash: string;
} {
  const all = safeTree.nodes;
  const matched: number[] = [];
  for (let index = 0; index < all.length; index += 1) {
    const safe = all[index]!;
    if (keepForTree(options.nodes?.[index], safe, options.filter)) matched.push(index);
  }
  const selected = matched.slice(0, options.maxNodes);
  const newIndexByOld = new Map<number, number>();
  selected.forEach((oldIndex, newIndex) => newIndexByOld.set(oldIndex, newIndex));
  const nodes: Array<Record<string, unknown> | SafeTreeNode> = [];
  for (const oldIndex of selected) {
    const safe = all[oldIndex]!;
    let parentOld = safe.parent_index;
    let parentNew: number | undefined;
    while (parentOld !== undefined && parentOld >= 0 && parentOld < oldIndex) {
      if (newIndexByOld.has(parentOld)) {
        parentNew = newIndexByOld.get(parentOld);
        break;
      }
      parentOld = all[parentOld]?.parent_index;
    }
    if (!options.compact) {
      const copy: SafeTreeNode = {
        ...safe,
        frame_path: [...safe.frame_path],
        bounds_rounded: { ...safe.bounds_rounded },
      };
      if (parentNew !== undefined) {
        copy.parent_index = parentNew;
        const parent = nodes[parentNew] as SafeTreeNode;
        copy.depth = (parent.depth ?? 0) + 1;
      } else {
        delete copy.parent_index;
        copy.depth = 0;
      }
      nodes.push(copy);
      continue;
    }
    const raw = options.nodes?.[oldIndex];
    const compact: Record<string, unknown> = {
      ...compactFields({
        role: safe.role,
        source: safe,
        bounds: safe.bounds_rounded,
        enabled: safe.enabled,
        visible: safe.visible,
        clickable: safe.clickable,
        inputable: safe.inputable,
        sensitive: safe.sensitive,
      }),
      depth: parentNew === undefined ? 0 : ((nodes[parentNew] as { depth?: number }).depth ?? 0) + 1,
    };
    if (parentNew !== undefined) compact.parent_index = parentNew;
    if (safe.frame_path.length !== 1 || safe.frame_path[0] !== 'main') {
      compact.frame_path = [...safe.frame_path];
    }
    if (safe.checked === true) compact.checked = true;
    if (safe.selected === true) compact.selected = true;
    if (safe.focused === true) compact.focused = true;
    const ref =
      raw !== undefined && options.refByNodeId !== undefined
        ? options.refByNodeId.get(raw.node_id)
        : undefined;
    if (ref !== undefined) compact.ref = ref;
    nodes.push(compact);
  }
  const omitted = Math.max(0, matched.length - selected.length);
  return {
    nodes,
    total_nodes: all.length,
    matched_nodes: matched.length,
    omitted_nodes: omitted,
    truncated: omitted > 0 || safeTree.truncated === true,
    filter: options.filter,
    tree_hash: options.treeHash ?? safeTree.tree_hash,
  };
}

function priorityOf(frame: StaticFrameRecord, index: number): number {
  const node = frame.nodes[index]!;
  const safe = frame.safeTree.nodes[index]!;
  const labeled = meaningful(safe.name).length > 0 || meaningful(safe.text_masked).length > 0;
  return previewElementPriority({
    visible: node.visible && safe.visible,
    hasArea: hasArea(node.bounds),
    clickable: node.clickable,
    inputable: node.inputable,
    labeled,
    sensitive: safe.sensitive,
  });
}

/**
 * 状态元素摘要优先展示真实可操作/带标签元素，隐藏与零面积布局占位排后。
 * 这样 AI 在小 max_elements 预算下不会只看到最外层容器。
 */
export function selectStateElementIndices(frame: StaticFrameRecord, maxElements: number): number[] {
  // 先一次性计算每节点的展示优先级再排序；此前在比较器里重复计算，2000 节点
  // 状态下会做数万次相同的文本归一化与哈希访问，属于纯重复工作。
  const count = frame.nodes.length;
  const priorities = new Int32Array(count);
  const indices = new Array<number>(count);
  for (let index = 0; index < count; index += 1) {
    priorities[index] = priorityOf(frame, index);
    indices[index] = index;
  }
  indices.sort((left, right) => priorities[left]! - priorities[right]! || left - right);
  return indices.slice(0, maxElements);
}

const QUERY_NOISE_WORDS = [
  '顶部的',
  '底部的',
  '左侧的',
  '右侧的',
  '中间的',
  '上面的',
  '下面的',
  '顶部',
  '底部',
  '左侧',
  '右侧',
  '左边',
  '右边',
  '中间',
  '上方',
  '下方',
  '当前页面',
  '当前',
  '页面',
  '屏幕上',
  '屏幕',
  '那个',
  '这个',
] as const;

function normalizeText(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === REDACTION_TEXT || trimmed === '—') return '';
  return trimmed.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}

function compactText(value: string): string {
  return value.replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(value: string): string[] {
  const chars = [...value];
  if (chars.length < 2) return chars;
  const result: string[] = [];
  for (let index = 0; index < chars.length - 1; index += 1) {
    result.push(chars[index]! + chars[index + 1]!);
  }
  return result;
}

interface SearchField {
  name: string;
  weight: number;
  value: string;
  compact: string;
}

// 同一静止帧会被 AI 连续多次查找（先宽泛关键词，再按 role 缩小范围）；
// 安全树节点在发布后不可变，因此按节点弱引用缓存归一化字段，既避免重复
// NFKC/小写转换占用每次查询的 CPU，又随旧帧被回收而不保留历史页面内存。
const normalizedFieldsCache = new WeakMap<SafeTreeNode, SearchField[]>();

function fieldsFor(safe: SafeTreeNode): SearchField[] {
  const cached = normalizedFieldsCache.get(safe);
  if (cached !== undefined) return cached;
  const result: SearchField[] = [];
  const push = (name: string, weight: number, raw: string | undefined): void => {
    const value = normalizeText(raw);
    if (value.length > 0) result.push({ name, weight, value, compact: compactText(value) });
  };
  push('name', 6, safe.name);
  push('text', 5, safe.text_masked);
  push('accessibility_id', 5, safe.accessibility_id);
  push('resource_id', 4, safe.resource_id);
  push('test_id', 4, safe.test_id);
  push('dom_id', 4, safe.dom_id);
  push('role', 2, safe.role);
  // 节点原始属性不进入匹配，避免绕过安全树脱敏。
  normalizedFieldsCache.set(safe, result);
  return result;
}

interface PreparedTerm {
  normalized: string;
  compact: string;
  grams: string[];
}

function prepareTerm(term: string): PreparedTerm {
  const normalized = normalizeText(term);
  const compact = compactText(normalized);
  return { normalized, compact, grams: compact.length >= 3 ? bigrams(compact) : [] };
}

function termScore(term: PreparedTerm, fields: readonly SearchField[]): { score: number; why: string[] } {
  const { normalized, compact, grams } = term;
  if (compact.length === 0) return { score: 0, why: [] };
  let best = 0;
  let bestWhy: string[] = [];
  for (const field of fields) {
    const fieldCompact = field.compact;
    let score = 0;
    let kind = '';
    if (fieldCompact === compact) {
      score = field.weight * 2;
      kind = 'exact';
    } else if (field.value.includes(normalized) || fieldCompact.includes(compact)) {
      score = field.weight + (field.value.startsWith(normalized) ? 0.5 : 0);
      kind = 'contains';
    } else if (grams.length > 0) {
      const matched = grams.filter((gram) => fieldCompact.includes(gram)).length;
      const ratio = matched / grams.length;
      if (ratio >= 0.5) {
        score = field.weight * ratio * 0.75;
        kind = `similar:${ratio.toFixed(2)}`;
      }
    }
    if (score > best) {
      best = score;
      bestWhy = [`${field.name}:${kind}`];
    }
  }
  return { score: best, why: bestWhy };
}

export interface ElementSearchOptions {
  query?: string;
  role?: string;
  actionable_only?: boolean;
  include_hidden?: boolean;
  frame_path?: readonly string[];
}

export interface ElementSearchHit {
  index: number;
  score: number;
  why: string[];
  summary: ElementSummary;
}

function searchVariants(query: string): string[][] {
  const normalized = normalizeText(query);
  if (normalized.length === 0) return [];
  const direct = normalized
    .split(/[\s,，。;；/|]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  let cleaned = normalized;
  for (const noise of QUERY_NOISE_WORDS) cleaned = cleaned.replaceAll(noise, ' ');
  // 中文口语常把控件类型当后缀（“登录按钮”“搜索输入框”）；去掉末尾通用类型词
  // 后再匹配标签，同时保留原词尝试，避免把真实包含这些词的标题漏掉。
  cleaned = cleaned.replace(/(按钮控件|按钮|控件|入口|选项|输入框|文本框|标签)$/u, ' ');
  const fallback = cleaned
    .split(/[\s,，。;；/|]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const variants = [direct];
  if (fallback.join(' ') !== direct.join(' ')) variants.push(fallback);
  return variants;
}

/**
 * 在完整静止帧中按关键词/角色/可操作性检索，返回精简候选及匹配原因。
 * 纯确定性：只读安全树与原始结构标志，不调用模型、不发动作；AI 可先据此
 * 找 ref，再用 auto_summarize（若可用）处理纯语义兜底。
 */
export function searchFrameElements(
  frame: StaticFrameRecord,
  options: ElementSearchOptions,
): { hits: ElementSearchHit[]; total: number; eligible: number } {
  const roleFilter = normalizeText(options.role);
  const variants = searchVariants(options.query ?? '');
  const preparedVariants = variants.map((terms) => terms.map(prepareTerm));
  const candidates: ElementSearchHit[] = [];
  let eligible = 0;
  const total = Math.min(frame.nodes.length, frame.safeTree.nodes.length);
  for (let index = 0; index < total; index += 1) {
    const node = frame.nodes[index]!;
    const safe = frame.safeTree.nodes[index]!;
    if (
      options.frame_path !== undefined &&
      (safe.frame_path.length !== options.frame_path.length ||
        safe.frame_path.some((segment, pathIndex) => segment !== options.frame_path![pathIndex]))
    ) {
      continue;
    }
    const visible = node.visible && safe.visible && hasArea(node.bounds);
    if (!options.include_hidden && !visible) continue;
    if (roleFilter.length > 0 && normalizeText(safe.role) !== roleFilter) continue;
    if (options.actionable_only && !(node.clickable || node.inputable)) continue;
    eligible += 1;
    const ref = frame.refByNodeId.get(node.node_id);
    if (ref === undefined) continue;
    // 无关键词时只做可见性/角色过滤，不承担字段归一化成本。
    const fields = preparedVariants.length > 0 ? fieldsFor(safe) : [];
    let bestScore = 0;
    let why: string[] = [];
    if (preparedVariants.length === 0) {
      // 无关键词时按可见性/可交互/带标签排序，分数只用于稳定排序。
      bestScore = 1;
    } else {
      for (const terms of preparedVariants) {
        let score = 0;
        const reasons: string[] = [];
        let matchedTerms = 0;
        for (const term of terms) {
          const result = termScore(term, fields);
          if (result.score > 0) {
            matchedTerms += 1;
            score += result.score;
            for (const reason of result.why) if (!reasons.includes(reason)) reasons.push(reason);
          }
        }
        // 多词查询要求至少命中一半词（向上取整），单词查询要求命中该词。
        const required = terms.length <= 1 ? 1 : Math.ceil(terms.length / 2);
        if (matchedTerms >= required && score > bestScore) {
          bestScore = score;
          why = reasons;
        }
      }
    }
    if (bestScore <= 0) continue;
    if (node.clickable) {
      bestScore += 0.5;
      why.push('clickable');
    }
    if (node.inputable) {
      bestScore += 0.25;
      why.push('inputable');
    }
    if (node.enabled) bestScore += 0.25;
    const summary: ElementSummary = {
      ref,
      role: node.role,
      bounds: { ...node.bounds },
      enabled: node.enabled,
      visible: visible,
      inputable: node.inputable,
      clickable: node.clickable,
      sensitive: safe.sensitive,
    };
    const name = meaningful(safe.name);
    const text = meaningful(safe.text_masked);
    if (name.length > 0) summary.name = name;
    if (text.length > 0) summary.text = text;
    if (safe.resource_id !== undefined) summary.resource_id = safe.resource_id;
    if (safe.accessibility_id !== undefined) summary.accessibility_id = safe.accessibility_id;
    if (safe.dom_id !== undefined) summary.dom_id = safe.dom_id;
    if (safe.test_id !== undefined) summary.test_id = safe.test_id;
    candidates.push({ index, score: Math.round(bestScore * 100) / 100, why, summary });
  }
  // 分数相同是常态（无关键词时所有候选分数一致）；先为每个候选计算一次
  // 展示优先级，再排序，避免比较器反复对同一候选读取安全树并归一化标签。
  const ranked = candidates.map((hit) => ({ hit, priority: priorityOf(frame, hit.index) }));
  ranked.sort((left, right) => {
    const leftHit = left.hit;
    const rightHit = right.hit;
    if (rightHit.score !== leftHit.score) return rightHit.score - leftHit.score;
    const priorityDelta = left.priority - right.priority;
    return priorityDelta !== 0 ? priorityDelta : leftHit.index - rightHit.index;
  });
  return { hits: ranked.map((entry) => entry.hit), total: candidates.length, eligible };
}
