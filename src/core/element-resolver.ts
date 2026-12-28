import { AutomationError } from '../contracts/errors.js';
import type {
  ElementLocator,
  ElementRef,
  FramePath,
  Locator,
  RefBinding,
  ResolvedTarget,
  SafeTree,
  SafeTreeNode,
} from '../contracts/types.js';
import type { SnapshotNode } from '../contracts/raw.js';
import { normalizeText, truncateText, sha256Jcs } from './canonical.js';

/**
 * The immutable, fully redacted static frame consumed by query, assertion and
 * action preparation. No raw pixels or raw node text are reachable from here.
 */
export interface StaticFrameRecord {
  targetId: string;
  sessionId: string;
  epoch: string;
  seq: number;
  captureSeq: number;
  artifactSeq: number;
  reused: boolean;
  captureTs: number;
  publishedAtMonoMs: number;
  stableSinceMonoMs: number;
  rawFingerprint: string;
  treeHash: string;
  imageArtifact: string;
  safeTreeArtifact?: string;
  imageSha: string;
  imageMime: string;
  imageWidth: number;
  imageHeight: number;
  /** 安全图像已落盘字节数；full 预览只需元数据，避免每次刷新整帧读盘。 */
  imageBytes: number;
  geometryDigest: string;
  coordinateModelId: string;
  coordinateModel: import('../contracts/raw.js').CoordinateModel;
  refByNodeId: Map<string, string>;
  nodeIdByRef: Map<string, string>;
  indexByRef: Map<string, number>;
  nodes: SnapshotNode[];
  nodesById: Map<string, SnapshotNode>;
  safeTree: SafeTree;
  binding: RefBinding;
  /** Grayscale copy used only for diff/reuse and post-wait diff calculations. */
  luma: import('./frame-diff.js').LumaSnapshot;
  /** Internal-only raw URLs for url_matches; never serialized into outputs/evidence. */
  rawUrls: Map<string, string>;
  /** Internal-only raw foreground package fact for assertion comparison. */
  foregroundApp?: string;
}

export interface MatchContext {
  index: number;
  node: SnapshotNode;
  safe: SafeTreeNode;
  ref: string;
  binding: RefBinding;
}

export interface MatchError {
  code: 'STALE_REF' | 'INVALID_ARGUMENT' | 'CAPABILITY_UNSUPPORTED' | 'ELEMENT_NOT_FOUND';
  reason: string;
  match_count?: number;
}

export interface MatchResult {
  matches: MatchContext[];
  total: number;
  error?: MatchError;
}

function bindingFor(frame: StaticFrameRecord, ref: string): RefBinding {
  return {
    ref,
    target_id: frame.targetId,
    session_id: frame.sessionId,
    epoch: frame.epoch,
    frame_seq: frame.seq,
    tree_hash: frame.treeHash,
  };
}

function pathKey(path: FramePath): string {
  // 顶层路径占绝大多数，避免为单元素路径分配数组 join 结果。
  return path.length === 1 ? (path[0] ?? '') : path.join('\u0000');
}

/**
 * 精确定位器的惰性倒排索引。元素记忆提示、显式 by 与步骤重试会反复按
 * resource/dom id、test_id、accessibility_id 查询同一静止帧；此前每次都
 * 扫描整棵树，50 条记忆 × 2000 节点会产生十万次无关比较。索引以帧对象为
 * 弱引用键，随静止帧回收，不持有历史页面；同一字段重复命中时保持原始顺序。
 */
interface ExactLocatorIndex {
  id: Map<string, number[]>;
  test_id: Map<string, number[]>;
  accessibility_id: Map<string, number[]>;
}

const exactLocatorIndexes = new WeakMap<StaticFrameRecord, ExactLocatorIndex>();

function pushIndex(map: Map<string, number[]>, value: string | undefined, index: number): void {
  if (typeof value !== 'string' || value.length === 0) return;
  const indices = map.get(value);
  if (indices === undefined) map.set(value, [index]);
  else indices.push(index);
}

function exactLocatorIndexFor(frame: StaticFrameRecord): ExactLocatorIndex {
  const cached = exactLocatorIndexes.get(frame);
  if (cached !== undefined) return cached;
  const index: ExactLocatorIndex = {
    id: new Map(),
    test_id: new Map(),
    accessibility_id: new Map(),
  };
  for (let position = 0; position < frame.nodes.length; position += 1) {
    const node = frame.nodes[position]!;
    pushIndex(index.id, node.resource_id, position);
    // resource_id 与 dom_id 相同只需记录一次，避免 id 查询返回重复匹配。
    if (node.dom_id !== node.resource_id) pushIndex(index.id, node.dom_id, position);
    pushIndex(index.test_id, node.test_id, position);
    pushIndex(index.accessibility_id, node.accessibility_id, position);
  }
  exactLocatorIndexes.set(frame, index);
  return index;
}

/**
 * 通过已有的 ref 映射定位节点下标，避免在记忆解析与提示标注中线性查找
 * 整棵元素树；手工构造的测试帧若缺索引则回退到 findIndex，保持兼容。
 */
export function nodeIndexInFrame(frame: StaticFrameRecord, nodeId: string): number {
  const ref = frame.refByNodeId.get(nodeId);
  const index = ref === undefined ? undefined : frame.indexByRef.get(ref);
  if (index !== undefined && frame.nodes[index]?.node_id === nodeId) return index;
  return frame.nodes.findIndex((node) => node.node_id === nodeId);
}

function matchesSimpleCss(node: SnapshotNode, selector: string): boolean {
  const value = selector.trim();
  if (value.length === 0) return false;
  if (node.css_path === value) return true;
  if (node.locator.type === 'css' && node.locator.value === value) return true;
  if (value.startsWith('#')) {
    return node.dom_id === value.slice(1) || node.resource_id === value.slice(1);
  }
  const testId = /^\[data-testid=(?:"([^"]+)"|'([^']+)'|([^\]]+))\]$/.exec(value);
  if (testId) return node.test_id === (testId[1] ?? testId[2] ?? testId[3]);
  const attr = /^\[([A-Za-z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\]]+))\]$/.exec(value);
  if (attr) {
    const key = attr[1]!;
    const expected = attr[2] ?? attr[3] ?? attr[4] ?? '';
    if (key === 'role') return node.role === expected;
    if (key === 'aria-label' || key === 'content-desc') return node.name === expected;
    if (key === 'id') return node.dom_id === expected || node.resource_id === expected;
    if (key === 'name') return node.name === expected;
    if (key === 'type' || key === 'class') return node.attributes?.[key] === expected;
    return false;
  }
  return false;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Snapshot-only XPath subset: absolute/descendant node tests with `@attr=value`,
 * `@attr="value"`, and optional leading tag/`*`. The full XPath language is not
 * evaluated against a live tree; adapters may supply richer normalized xpaths.
 */
function matchesXPathSubset(node: SnapshotNode, safe: SafeTreeNode, expression: string): boolean {
  const expressionClean = expression.trim();
  if (node.xpath === expressionClean) return true;
  if (node.locator.type === 'xpath' && node.locator.value === expressionClean) return true;
  const m = /^(?:\/\/|\/)?([A-Za-z_*][\w:-]*|\*)?(?:\[\s*@([\w:-]+)\s*=\s*(.+?)\s*\])?$/.exec(
    expressionClean,
  );
  if (!m) return false;
  const tag = m[1];
  const attr = m[2];
  const rawValue = m[3];
  if (tag && tag !== '*' && node.role.toLowerCase() !== tag.toLowerCase()) return false;
  // Tag/role filtering already happened above; a tag-only path such as //link
  // matches every node of that normalized role.
  if (!attr) return true;
  const expected = stripQuotes(rawValue ?? '');
  switch (attr) {
    case 'resource-id':
      return node.resource_id === expected;
    case 'content-desc':
    case 'aria-label':
      return node.name === expected;
    case 'text':
      return safe.text_masked === expected;
    case 'id':
      return node.dom_id === expected || node.resource_id === expected;
    case 'data-testid':
      return node.test_id === expected;
    case 'class':
      return node.role === expected || node.attributes?.class === expected;
    default:
      return false;
  }
}

export class ElementResolver {
  /** Pure snapshot query. Returns stale/match errors as data for assertions. */
  match(
    frame: StaticFrameRecord,
    opts: { by: Locator; frame_path?: string[]; within?: string; explicitFramePath?: boolean },
  ): MatchResult {
    const by = opts.by;
    if (by.type === 'point') {
      return { matches: [], total: 0, error: { code: 'INVALID_ARGUMENT', reason: 'point_not_queryable' } };
    }
    const framePath: FramePath = opts.frame_path && opts.frame_path.length > 0 ? opts.frame_path : ['main'];
    let withinNode: MatchContext | null = null;
    if (opts.within !== undefined) {
      const withinIndex = frame.indexByRef.get(opts.within);
      if (withinIndex === undefined) {
        return { matches: [], total: 0, error: { code: 'STALE_REF', reason: 'within_stale_ref' } };
      }
      withinNode = this.contextAt(frame, withinIndex);
      if (pathKey(withinNode.node.frame_path) !== pathKey(framePath)) {
        return {
          matches: [],
          total: 0,
          error: { code: 'ELEMENT_NOT_FOUND', reason: 'within_frame_mismatch' },
        };
      }
    }
    if (by.type === 'ref') {
      const index = frame.indexByRef.get(by.value);
      if (index === undefined) {
        return { matches: [], total: 0, error: { code: 'STALE_REF', reason: 'ref_not_current' } };
      }
      const ctx = this.contextAt(frame, index);
      if (opts.explicitFramePath && opts.frame_path && opts.frame_path.length > 0) {
        if (pathKey(ctx.node.frame_path) !== pathKey(opts.frame_path)) {
          return { matches: [], total: 0, error: { code: 'INVALID_ARGUMENT', reason: 'ref_frame_conflict' } };
        }
      }
      if (withinNode && !this.isDescendant(frame, index, withinNode.index)) {
        return { matches: [], total: 0 };
      }
      return { matches: [ctx], total: 1 };
    }
    const matches: MatchContext[] = [];
    const expectedPath = pathKey(framePath);
    const consider = (index: number): void => {
      const node = frame.nodes[index]!;
      if (!node || pathKey(node.frame_path) !== expectedPath) return;
      if (withinNode && !this.isDescendant(frame, index, withinNode.index)) return;
      const ctx = this.contextAt(frame, index);
      if (this.nodeMatches(ctx, by)) matches.push(ctx);
    };
    if (by.type === 'id' || by.type === 'test_id' || by.type === 'accessibility_id') {
      const indexed = exactLocatorIndexFor(frame)[by.type];
      const indices = indexed.get(by.value);
      if (indices !== undefined) for (const index of indices) consider(index);
      return { matches, total: matches.length };
    }
    for (let index = 0; index < frame.nodes.length; index += 1) consider(index);
    return { matches, total: matches.length };
  }

  private contextAt(frame: StaticFrameRecord, index: number): MatchContext {
    const node = frame.nodes[index]!;
    const safe = frame.safeTree.nodes[index]!;
    const ref = frame.refByNodeId.get(node.node_id) ?? `e${frame.seq}-${index + 1}`;
    return { index, node, safe, ref, binding: bindingFor(frame, ref) };
  }

  private isDescendant(frame: StaticFrameRecord, index: number, ancestorIndex: number): boolean {
    let parentId = frame.nodes[index]?.parent_id;
    let guard = 0;
    while (parentId && guard < frame.nodes.length) {
      const parent = frame.nodesById.get(parentId);
      if (!parent) return false;
      if (parent.node_id === frame.nodes[ancestorIndex]?.node_id) return true;
      parentId = parent.parent_id;
      guard += 1;
    }
    return false;
  }

  private nodeMatches(ctx: MatchContext, by: Locator): boolean {
    const node = ctx.node;
    const safe = ctx.safe;
    const text = safe.text_masked;
    const name = safe.name;
    switch (by.type) {
      case 'text': {
        const expected = normalizeText(by.value);
        const exact = by.exact !== false;
        const candidates = [text, name]
          .filter((value): value is string => value !== undefined)
          .map(normalizeText);
        return candidates.some((candidate) =>
          exact ? candidate === expected : candidate.includes(expected),
        );
      }
      case 'id':
        return node.resource_id === by.value || node.dom_id === by.value;
      case 'role': {
        if (normalizeText(node.role) !== normalizeText(by.value)) return false;
        if (by.name === undefined) return true;
        return name !== undefined && normalizeText(name) === normalizeText(by.name);
      }
      case 'test_id':
        return node.test_id === by.value;
      case 'accessibility_id':
        return node.accessibility_id === by.value;
      case 'css':
        return matchesSimpleCss(node, by.value);
      case 'xpath':
        return matchesXPathSubset(node, safe, by.value);
      default:
        return false;
    }
  }

  /**
   * Resolves a single actionable element, applying visibility/interactivity
   * filters. Throws structured AutomationError for stale/ambiguous targets.
   */
  resolveForAction(
    frame: StaticFrameRecord,
    opts: { by: Locator; frame_path?: string[]; within?: string; explicitFramePath?: boolean },
    requirements: { interactive?: 'click' | 'input' | 'set_text' | 'any'; allowPoint?: boolean } = {},
  ): ResolvedTarget {
    const by = opts.by;
    if (by.type === 'point') {
      if (!requirements.allowPoint) {
        throw new AutomationError('INVALID_ARGUMENT', '该动作不接受点定位器', {
          details: { reason: 'point_not_allowed' },
        });
      }
      throw new AutomationError('INVALID_ARGUMENT', '点定位由调用方按几何摘要解析', {
        details: { reason: 'point_handled_by_service' },
      });
    }
    const result = this.match(frame, opts);
    if (result.error) {
      throw new AutomationError(result.error.code, this.errorMessage(result.error), {
        details: { reason: result.error.reason },
      });
    }
    // 可见性必须同时满足有限且非零面积：后端可能上报 visible=true 但宽/高为 0
    // 的布局节点，若交给适配器会产生无效点击或不确定动作，与预览/查找语义一致。
    const visible = result.matches.filter((ctx) => {
      const bounds = ctx.node.bounds;
      return (
        ctx.node.visible &&
        Number.isFinite(bounds.x) &&
        Number.isFinite(bounds.y) &&
        Number.isFinite(bounds.w) &&
        Number.isFinite(bounds.h) &&
        bounds.w > 0 &&
        bounds.h > 0
      );
    });
    if (visible.length === 0) {
      if (result.matches.length > 0) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '匹配元素当前不可见', {
          details: { reason: 'not_visible' },
        });
      }
      if (by.type === 'ref') {
        throw new AutomationError('STALE_REF', 'ref 不属于当前有效静止帧', {
          details: { reason: 'ref_not_actionable' },
        });
      }
      throw new AutomationError('ELEMENT_NOT_FOUND', '未找到匹配元素', {
        details: { reason: opts.within ? 'within_not_found' : 'not_found' },
      });
    }
    const requirement = requirements.interactive ?? 'any';
    const interactive = visible.filter((ctx) => {
      if (requirement === 'click') return ctx.node.clickable;
      if (requirement === 'input' || requirement === 'set_text') return ctx.node.inputable;
      return true;
    });
    if (interactive.length === 0) {
      if (by.type === 'ref') {
        throw new AutomationError('STALE_REF', 'ref 指向的元素当前不可交互', {
          details: { reason: 'not_interactive' },
        });
      }
      throw new AutomationError('ELEMENT_NOT_FOUND', '匹配元素不可交互', {
        details: { reason: 'not_interactive' },
      });
    }
    if (interactive.length > 1) {
      throw new AutomationError('ELEMENT_NOT_FOUND', '定位器匹配到多个可交互元素', {
        details: { reason: 'ambiguous_match', match_count: interactive.length },
      });
    }
    const chosen = interactive[0]!;
    const target: ResolvedTarget = {
      kind: 'element',
      node_id: chosen.node.node_id,
      binding: chosen.binding,
      locator: chosen.node.locator,
      frame_path: [...chosen.node.frame_path],
      bounds_capture: { ...chosen.node.bounds },
      coordinate_model_id: frame.coordinateModelId,
      geometry_digest: frame.geometryDigest,
    };
    if (chosen.node.bounds_local) target.local_bounds = { ...chosen.node.bounds_local };
    const safeName = chosen.safe.name ?? chosen.safe.text_masked;
    if (safeName !== undefined) target.name = truncateText(safeName, 128).value;
    return target;
  }

  toElementRef(frame: StaticFrameRecord, ctx: MatchContext): ElementRef {
    const node = ctx.node;
    const safe = ctx.safe;
    const ref: ElementRef = {
      schema_version: 1,
      ref: ctx.ref,
      target_id: frame.targetId,
      session_id: frame.sessionId,
      epoch: frame.epoch,
      frame_seq: frame.seq,
      tree_hash: frame.treeHash,
      frame_path: [...node.frame_path],
      backend: frame.safeTree.backend as ElementRef['backend'],
      locator: node.locator,
      role: node.role,
      bounds: { ...node.bounds },
      coordinate_space: 'capture_px',
      enabled: node.enabled,
      visible: node.visible,
      clickable: node.clickable,
      inputable: node.inputable,
      sensitive: safe.sensitive,
    };
    if (safe.name !== undefined) ref.name = safe.name;
    if (safe.text_masked !== undefined) ref.text = safe.text_masked;
    // AutoTest 界面元素可复制定位元数据：只从安全树节点复制，敏感节点的
    // resource_id 等已被 Redactor 处理为 [REDACTED]，绝不回读 raw 节点。
    if (safe.resource_id !== undefined) ref.resource_id = safe.resource_id;
    if (safe.accessibility_id !== undefined) ref.accessibility_id = safe.accessibility_id;
    if (safe.dom_id !== undefined) ref.dom_id = safe.dom_id;
    if (safe.test_id !== undefined) ref.test_id = safe.test_id;
    if (safe.xpath !== undefined) ref.xpath = safe.xpath;
    if (safe.css_path !== undefined) ref.css_path = safe.css_path;
    if (node.bounds_local) ref.local_bounds = { ...node.bounds_local };
    if (node.checked !== undefined) ref.checked = node.checked;
    if (node.selected !== undefined) ref.selected = node.selected;
    return ref;
  }

  isCurrent(frame: StaticFrameRecord, frameNow: StaticFrameRecord | null): boolean {
    if (!frameNow) return false;
    return (
      this.fingerprint(frame.binding) === this.fingerprint(frameNow.binding) &&
      frameNow.treeHash === frame.treeHash
    );
  }

  private fingerprint(binding: RefBinding): string {
    return sha256Jcs(binding);
  }

  private errorMessage(error: MatchError): string {
    switch (error.code) {
      case 'STALE_REF':
        return 'ref 不属于当前有效静止帧，请重新查询';
      case 'INVALID_ARGUMENT':
        return error.reason === 'ref_frame_conflict'
          ? 'ref 自带 frame_path 与显式 frame_path 冲突'
          : '定位器参数非法';
      case 'CAPABILITY_UNSUPPORTED':
        return '当前通道不支持该定位器';
      case 'ELEMENT_NOT_FOUND':
        return error.reason === 'within_frame_mismatch' ? 'within 与查询 frame 不匹配' : '定位目标不存在';
    }
  }
}

export function errorForMatch(error: MatchError): AutomationError {
  return new AutomationError(error.code, '快照匹配失败', { details: { reason: error.reason } });
}

export type { ElementLocator };
