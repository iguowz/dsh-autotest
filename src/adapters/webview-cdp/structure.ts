import { AutomationError } from '../../contracts/errors.js';
import type { CoordinateModel, RawNode, RawStructure } from '../../contracts/raw.js';
import type { Affine2D, ElementLocator, FramePath, Locator, Rect } from '../../contracts/types.js';
import { normalizeText, sha256Hex, sha256Jcs } from '../../core/canonical.js';
import type { SerializedIframe, SerializedNode } from './serializer.js';

/** Raised when a frame tree or script result cannot be interpreted safely. */
export class FrameTreeError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'FrameTreeError';
    this.reason = reason;
  }
}

export interface Offset {
  x: number;
  y: number;
}

export interface FrameTreeInfo {
  index: number;
  frameId: string;
  url: string;
  name?: string;
  path: FramePath;
  parentIndex?: number;
  childIndex?: number;
}

export interface ViewportSample {
  innerWidth: number;
  innerHeight: number;
  clientWidth?: number;
  clientHeight?: number;
  scrollX: number;
  scrollY: number;
  dpr: number;
}

/** Normalized probe payload (lightweight or full) returned by the page scripts. */
export interface ProbeSample {
  href: string;
  title?: string;
  viewport: ViewportSample;
  iframes: SerializedIframe[];
  nodes?: SerializedNode[];
  truncated?: boolean;
}

const MAX_STRING = 8192;
const MAX_TEXT_FIELD = 512;

function finite(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNeg(value: unknown): number {
  const n = finite(value, 0);
  return n > 0 ? n : 0;
}

function boundedString(value: unknown, max = MAX_STRING): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function optString(value: unknown, max = MAX_STRING): string | undefined {
  const s = boundedString(value, max);
  return s.length > 0 ? s : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Rounds to the 0.25 px capture/local grid shared with the core redactor. */
export function roundQuarter(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 4) / 4;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Removes negative zero so serialized transforms and rounded values stay canonical. */
function canonicalZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function roundRectQuarter(rect: Rect): Rect {
  return {
    x: roundQuarter(rect.x),
    y: roundQuarter(rect.y),
    w: Math.max(0, roundQuarter(rect.w)),
    h: Math.max(0, roundQuarter(rect.h)),
  };
}

export function framePathKey(path: FramePath): string {
  return path.join('\u0000');
}

/** Flattens CDP Page.getFrameTree output to DFS pre-order with main/iframe-<i> paths. */
export function flattenFrameTree(root: unknown): FrameTreeInfo[] {
  if (root === null || typeof root !== 'object') throw new FrameTreeError('invalid_frame_tree');
  const frameTree = (root as { frameTree?: unknown }).frameTree;
  if (frameTree === null || typeof frameTree !== 'object') throw new FrameTreeError('invalid_frame_tree');
  const out: FrameTreeInfo[] = [];
  const seen = new Set<string>();
  const visit = (
    node: unknown,
    parentIndex: number | undefined,
    parentPath: readonly string[],
    childIndex: number | undefined,
  ): void => {
    if (node === null || typeof node !== 'object') throw new FrameTreeError('invalid_frame_tree');
    const tree = node as { frame?: unknown; childFrames?: unknown };
    if (tree.frame === null || typeof tree.frame !== 'object') throw new FrameTreeError('invalid_frame_tree');
    const frame = tree.frame as { id?: unknown; url?: unknown; name?: unknown };
    const frameId = typeof frame.id === 'string' ? frame.id : '';
    if (frameId.length === 0) throw new FrameTreeError('invalid_frame_tree');
    // A duplicate id means a corrupted/cyclic tree; never loop or invent paths.
    if (seen.has(frameId)) throw new FrameTreeError('frame_tree_cycle');
    seen.add(frameId);
    const path: string[] =
      parentIndex === undefined ? ['main'] : [...parentPath, `iframe-${childIndex ?? 0}`];
    const entry: FrameTreeInfo = {
      index: out.length,
      frameId,
      url: typeof frame.url === 'string' ? frame.url : '',
      path,
    };
    if (typeof frame.name === 'string' && frame.name.length > 0) entry.name = frame.name.slice(0, 256);
    if (parentIndex !== undefined) {
      entry.parentIndex = parentIndex;
      entry.childIndex = childIndex ?? 0;
    }
    out.push(entry);
    const children = Array.isArray(tree.childFrames) ? tree.childFrames : [];
    children.forEach((child, index) => visit(child, entry.index, path, index));
  };
  visit(frameTree, undefined, [], undefined);
  return out;
}

/** Normalizes a parsed script JSON payload into a ProbeSample; returns null for malformed payloads. */
export function normalizeProbePayload(payload: Record<string, unknown>, includeNodes: boolean): ProbeSample {
  if (payload.error === true) throw new FrameTreeError('evaluate_error');
  const href = typeof payload.href === 'string' ? payload.href : '';
  const vpRaw = payload.viewport;
  if (vpRaw === null || typeof vpRaw !== 'object') throw new FrameTreeError('invalid_viewport');
  const v = vpRaw as Record<string, unknown>;
  const viewport: ViewportSample = {
    innerWidth: nonNeg(v.innerWidth),
    innerHeight: nonNeg(v.innerHeight),
    scrollX: finite(v.scrollX),
    scrollY: finite(v.scrollY),
    dpr: nonNeg(v.dpr) > 0 ? nonNeg(v.dpr) : 1,
  };
  const cw = finite(v.clientWidth, NaN);
  const ch = finite(v.clientHeight, NaN);
  if (Number.isFinite(cw)) viewport.clientWidth = cw;
  if (Number.isFinite(ch)) viewport.clientHeight = ch;
  const iframes: SerializedIframe[] = [];
  if (Array.isArray(payload.iframes)) {
    for (const item of payload.iframes) {
      if (item === null || typeof item !== 'object') continue;
      const f = item as Record<string, unknown>;
      const x = finite(f.x);
      const y = finite(f.y);
      iframes.push({
        x,
        y,
        w: nonNeg(f.w),
        h: nonNeg(f.h),
        cx: typeof f.cx === 'number' && Number.isFinite(f.cx) ? f.cx : x,
        cy: typeof f.cy === 'number' && Number.isFinite(f.cy) ? f.cy : y,
      });
    }
  }
  const sample: ProbeSample = { href, viewport, iframes };
  const title = optString(payload.title, 256);
  if (title !== undefined) sample.title = title;
  if (includeNodes && Array.isArray(payload.nodes)) {
    const nodes: SerializedNode[] = [];
    for (const item of payload.nodes) {
      const node = normalizeSerializedNode(item);
      if (node) nodes.push(node);
    }
    sample.nodes = nodes;
    sample.truncated = payload.truncated === true;
  }
  return sample;
}

const SAFE_ATTRIBUTE_KEYS = new Set(['type', 'readonly', 'contenteditable']);

function normalizeSerializedNode(raw: unknown): SerializedNode | null {
  if (raw === null || typeof raw !== 'object') return null;
  const n = raw as Record<string, unknown>;
  const tag = typeof n.tag === 'string' ? n.tag.toLowerCase().slice(0, 64) : '';
  if (tag.length === 0) return null;
  const rectRaw = n.rect !== null && typeof n.rect === 'object' ? (n.rect as Record<string, unknown>) : {};
  const node: SerializedNode = {
    tag,
    role: typeof n.role === 'string' && n.role.length > 0 ? n.role.slice(0, 128) : 'generic',
    rect: { x: finite(rectRaw.x), y: finite(rectRaw.y), w: nonNeg(rectRaw.w), h: nonNeg(rectRaw.h) },
    styleVisible: n.styleVisible === true,
    enabled: n.enabled === true,
    clickable: n.clickable === true,
    inputable: n.inputable === true,
    sensitive: n.sensitive === true,
  };
  const name = optString(n.name, MAX_TEXT_FIELD);
  if (name !== undefined) node.name = name;
  const text = optString(n.text, MAX_TEXT_FIELD);
  if (text !== undefined) node.text = text;
  const id = optString(n.id, 256);
  if (id !== undefined) node.id = id;
  const testId = optString(n.testId, 256);
  if (testId !== undefined) node.testId = testId;
  const ariaLabel = optString(n.ariaLabel, MAX_TEXT_FIELD);
  if (ariaLabel !== undefined) node.ariaLabel = ariaLabel;
  const cssPath = optString(n.cssPath, 4096);
  if (cssPath !== undefined) node.cssPath = cssPath;
  const xpath = optString(n.xpath, 4096);
  if (xpath !== undefined) node.xpath = xpath;
  if (typeof n.parentIndex === 'number' && Number.isInteger(n.parentIndex) && n.parentIndex >= 0)
    node.parentIndex = n.parentIndex;
  if (typeof n.iframeOrdinal === 'number' && Number.isInteger(n.iframeOrdinal) && n.iframeOrdinal >= 0)
    node.iframeOrdinal = n.iframeOrdinal;
  const checked = optBool(n.checked);
  if (checked !== undefined) node.checked = checked;
  const selected = optBool(n.selected);
  if (selected !== undefined) node.selected = selected;
  const focused = optBool(n.focused);
  if (focused !== undefined) node.focused = focused;
  if (n.attributes !== null && typeof n.attributes === 'object' && !Array.isArray(n.attributes)) {
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(n.attributes as Record<string, unknown>)) {
      if (!SAFE_ATTRIBUTE_KEYS.has(key) || typeof value !== 'string') continue;
      attributes[key] = value.slice(0, 64);
    }
    if (Object.keys(attributes).length > 0) node.attributes = attributes;
  }
  return node;
}

/**
 * Computes frame-local CSS → top-level CSS offsets. Only a strict 1:1 mapping
 * between a parent frame's iframe elements (DOM order) and its child frames is
 * trusted; any mismatch makes that entire child subtree unmapped (offset null),
 * never guessed.
 */
export function computeFrameOffsets(
  frames: readonly FrameTreeInfo[],
  getIframes: (frameIndex: number) => readonly SerializedIframe[] | null | undefined,
): Array<Offset | null> {
  const childCounts = new Map<number, number>();
  for (const frame of frames) {
    if (frame.parentIndex !== undefined) {
      childCounts.set(frame.parentIndex, (childCounts.get(frame.parentIndex) ?? 0) + 1);
    }
  }
  const offsets: Array<Offset | null> = new Array<Offset | null>(frames.length).fill(null);
  for (const frame of frames) {
    if (frame.parentIndex === undefined) {
      offsets[frame.index] = { x: 0, y: 0 };
      continue;
    }
    const parentOffset = offsets[frame.parentIndex];
    if (!parentOffset) {
      offsets[frame.index] = null;
      continue;
    }
    const iframes = getIframes(frame.parentIndex);
    const expectedChildren = childCounts.get(frame.parentIndex) ?? 0;
    // Without an exact iframe-to-frame mapping the child origin is unknowable; keep it unmapped.
    if (!iframes || iframes.length !== expectedChildren) {
      offsets[frame.index] = null;
      continue;
    }
    const owner = iframes[frame.childIndex ?? 0];
    if (!owner || !Number.isFinite(owner.cx) || !Number.isFinite(owner.cy)) {
      offsets[frame.index] = null;
      continue;
    }
    offsets[frame.index] = { x: parentOffset.x + owner.cx, y: parentOffset.y + owner.cy };
  }
  return offsets;
}

export interface GeometryDigestInput {
  epoch: string;
  captureWidth: number;
  captureHeight: number;
  scaleX: number;
  scaleY: number;
  frames: readonly FrameTreeInfo[];
  samples: ReadonlyArray<ViewportSample | null>;
  offsets: ReadonlyArray<Offset | null>;
}

/**
 * Geometry digest over every value that affects coordinate mapping: epoch,
 * capture dims/scales, viewport, scroll positions, DPR, rotation, window size,
 * frame tree topology/URLs, and all iframe offsets. Frame-path-specific models
 * share the digest so the core's single expected digest can be compared live.
 */
export function computeGeometryDigest(input: GeometryDigestInput): string {
  const main = input.samples[0];
  if (!main || input.frames.length === 0) throw new FrameTreeError('missing_main_viewport');
  return sha256Jcs({
    v: 1,
    scope: 'dsh.webview_cdp.geometry',
    epoch: input.epoch,
    capture: {
      width: input.captureWidth,
      height: input.captureHeight,
      scale_x: input.scaleX,
      scale_y: input.scaleY,
    },
    viewport: {
      width: main.innerWidth,
      height: main.innerHeight,
      client_width: main.clientWidth ?? null,
      client_height: main.clientHeight ?? null,
      dpr: main.dpr,
    },
    window_size: { width: main.innerWidth, height: main.innerHeight },
    rotation: 0,
    dpr: main.dpr,
    scrolls: input.frames.map((frame, index) => ({
      frame_path: [...frame.path],
      x: input.samples[index]?.scrollX ?? null,
      y: input.samples[index]?.scrollY ?? null,
    })),
    frame_tree: input.frames.map((frame) => ({
      frame_path: [...frame.path],
      frame_id: frame.frameId,
      parent_id: frame.parentIndex === undefined ? null : (input.frames[frame.parentIndex]?.frameId ?? null),
      url: frame.url,
    })),
    frame_offsets: input.frames.map((frame, index) => ({
      frame_path: [...frame.path],
      x: input.offsets[index]?.x ?? null,
      y: input.offsets[index]?.y ?? null,
    })),
  });
}

export interface SnapshotTokenInput {
  generation: number;
  frames: readonly FrameTreeInfo[];
  samples: ReadonlyArray<ProbeSample | null>;
  offsets: ReadonlyArray<Offset | null>;
}

/**
 * Pair-proof token: navigation generation (adapter-held, bumped by CDP events),
 * frame tree topology/URLs, all frame URLs, viewport/scroll/DPR and iframe
 * offsets. It never reads a page-supplied token.
 */
export function computeSnapshotToken(input: SnapshotTokenInput): string {
  return sha256Jcs({
    v: 1,
    scope: 'dsh.webview_cdp.token',
    generation: input.generation,
    frames: input.frames.map((frame) => ({
      frame_path: [...frame.path],
      frame_id: frame.frameId,
      parent_id: frame.parentIndex === undefined ? null : (input.frames[frame.parentIndex]?.frameId ?? null),
      url: frame.url,
      href: input.samples[frame.index]?.href ?? null,
    })),
    views: input.frames.map((frame) => {
      const vp = input.samples[frame.index]?.viewport;
      return {
        frame_path: [...frame.path],
        inner_width: vp?.innerWidth ?? null,
        inner_height: vp?.innerHeight ?? null,
        scroll_x: vp?.scrollX ?? null,
        scroll_y: vp?.scrollY ?? null,
        dpr: vp?.dpr ?? null,
      };
    }),
    frame_offsets: input.frames.map((frame, index) => ({
      frame_path: [...frame.path],
      x: input.offsets[index]?.x ?? null,
      y: input.offsets[index]?.y ?? null,
    })),
  });
}

export interface BuildStructureInput {
  epoch: string;
  captureSeq: number;
  frames: readonly FrameTreeInfo[];
  samples: ReadonlyArray<ProbeSample | null>;
  offsets: ReadonlyArray<Offset | null>;
  captureWidth: number;
  captureHeight: number;
  scaleX: number;
  scaleY: number;
  dpr: number;
  topUrl: string;
  foregroundApp: string;
}

function cleanedText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizeText(value);
  if (normalized.length === 0) return undefined;
  return normalized.slice(0, MAX_TEXT_FIELD);
}

function clipRect(rect: Rect, width: number, height: number): Rect {
  const x = Math.max(0, Math.min(width, rect.x));
  const y = Math.max(0, Math.min(height, rect.y));
  const right = Math.max(x, Math.min(width, rect.x + rect.w));
  const bottom = Math.max(y, Math.min(height, rect.y + rect.h));
  return { x, y, w: right - x, h: bottom - y };
}

function windowRectIdFor(
  frames: readonly FrameTreeInfo[],
  samples: ReadonlyArray<ProbeSample | null>,
  frame: FrameTreeInfo,
): string | undefined {
  if (frame.parentIndex === undefined) return undefined;
  const parentNodes = samples[frame.parentIndex]?.nodes;
  if (!parentNodes) return undefined;
  for (let i = 0; i < parentNodes.length; i += 1) {
    const candidate = parentNodes[i];
    if (!candidate) continue;
    if (
      (candidate.tag === 'iframe' || candidate.tag === 'frame') &&
      candidate.iframeOrdinal === (frame.childIndex ?? 0)
    ) {
      return `f${frame.parentIndex}-${i + 1}`;
    }
  }
  return undefined;
}

/**
 * Builds the raw cdp-dom structure: pre-order nodes, frame-local + top-level
 * capture bounds, cross-frame parent ids, frame list, facts and unique locators.
 */
export function buildRawStructure(input: BuildStructureInput): RawStructure {
  const main = input.samples[0];
  if (!main) throw new FrameTreeError('missing_main_frame');
  const topCssWidth = main.viewport.innerWidth;
  const topCssHeight = main.viewport.innerHeight;
  const groups: Array<{ frameIndex: number; nodes: RawNode[] }> = [];
  let truncated = false;

  for (const frame of input.frames) {
    const sample = input.samples[frame.index];
    if (!sample) continue;
    if (sample.truncated === true) truncated = true;
    const serialized = sample.nodes ?? [];
    const offset = input.offsets[frame.index] ?? null;
    const rawNodes: RawNode[] = [];
    const rootParent = windowRectIdFor(input.frames, input.samples, frame);
    for (let i = 0; i < serialized.length; i += 1) {
      const sn = serialized[i];
      if (!sn) continue;
      const nodeId = `f${frame.index}-${i + 1}`;
      const rect = roundRectQuarter(sn.rect);
      let bounds: Rect = { x: 0, y: 0, w: 0, h: 0 };
      let visible = false;
      if (offset !== null && sn.styleVisible) {
        const topRect: Rect = { x: offset.x + rect.x, y: offset.y + rect.y, w: rect.w, h: rect.h };
        const clipped = clipRect(topRect, topCssWidth, topCssHeight);
        const capW = roundQuarter(clipped.w * input.scaleX);
        const capH = roundQuarter(clipped.h * input.scaleY);
        if (clipped.w > 0 && clipped.h > 0 && capW > 0 && capH > 0) {
          visible = true;
          bounds = {
            x: roundQuarter(clipped.x * input.scaleX),
            y: roundQuarter(clipped.y * input.scaleY),
            w: capW,
            h: capH,
          };
        } else {
          // Mapped but fully outside the viewport: retain the clipped location (zero area).
          bounds = {
            x: roundQuarter(clipped.x * input.scaleX),
            y: roundQuarter(clipped.y * input.scaleY),
            w: capW,
            h: capH,
          };
        }
      }
      const node: RawNode = {
        node_id: nodeId,
        frame_path: [...frame.path],
        role: sn.role.length > 0 ? sn.role : 'generic',
        bounds,
        bounds_local: rect,
        enabled: sn.enabled,
        visible,
        clickable: sn.clickable && sn.enabled,
        inputable: sn.inputable && sn.enabled,
        sensitive: sn.sensitive,
      };
      let parentId: string | undefined;
      if (sn.parentIndex !== undefined && sn.parentIndex >= 0 && sn.parentIndex < i) {
        parentId = `f${frame.index}-${sn.parentIndex + 1}`;
      } else if (i === 0) {
        parentId = rootParent;
      }
      if (parentId !== undefined) node.parent_id = parentId;
      const name = cleanedText(sn.name);
      if (name !== undefined) node.name = name;
      const text = cleanedText(sn.text);
      if (text !== undefined) node.text = text;
      if (sn.id !== undefined) node.dom_id = sn.id;
      if (sn.testId !== undefined) node.test_id = sn.testId;
      if (sn.ariaLabel !== undefined) node.accessibility_id = sn.ariaLabel;
      if (sn.cssPath !== undefined) node.css_path = sn.cssPath;
      if (sn.xpath !== undefined) node.xpath = sn.xpath;
      if (sn.checked !== undefined) node.checked = sn.checked;
      if (sn.selected !== undefined) node.selected = sn.selected;
      if (sn.focused !== undefined) node.focused = sn.focused;
      if (sn.attributes !== undefined) node.attributes = { ...sn.attributes };
      rawNodes.push(node);
    }
    assignFrameLocators(rawNodes);
    groups.push({ frameIndex: frame.index, nodes: rawNodes });
  }

  const nodes = groups.flatMap((group) => group.nodes);
  const frames: RawStructure['frames'] = [];
  for (const frame of input.frames) {
    const sample = input.samples[frame.index];
    if (!sample) continue;
    let bounds: Rect = { x: 0, y: 0, w: 0, h: 0 };
    if (frame.parentIndex === undefined) {
      bounds = { x: 0, y: 0, w: roundQuarter(input.captureWidth), h: roundQuarter(input.captureHeight) };
    } else {
      const parentOffset = input.offsets[frame.parentIndex];
      const parentSample = input.samples[frame.parentIndex];
      const owner = parentSample?.iframes[frame.childIndex ?? 0];
      if (
        parentOffset &&
        owner &&
        parentSample &&
        parentSample.iframes.length === childCountOf(input.frames, frame.parentIndex)
      ) {
        const topRect: Rect = {
          x: parentOffset.x + owner.x,
          y: parentOffset.y + owner.y,
          w: owner.w,
          h: owner.h,
        };
        const clipped = clipRect(topRect, topCssWidth, topCssHeight);
        if (clipped.w > 0 && clipped.h > 0) {
          bounds = {
            x: roundQuarter(clipped.x * input.scaleX),
            y: roundQuarter(clipped.y * input.scaleY),
            w: roundQuarter(clipped.w * input.scaleX),
            h: roundQuarter(clipped.h * input.scaleY),
          };
        }
      }
    }
    const entry: RawStructure['frames'][number] = {
      frame_path: [...frame.path],
      bounds,
    };
    const url = sample.href.length > 0 ? sample.href : frame.url;
    if (url.length > 0) entry.url = url.slice(0, MAX_STRING);
    const title = cleanedText(sample.title);
    if (title !== undefined) entry.title = title;
    if (frame.name !== undefined) entry.name = frame.name;
    frames.push(entry);
  }

  const structure: RawStructure = {
    backend: 'cdp-dom',
    structure_schema_version: '1',
    nodes,
    frames,
    facts: {
      foreground_app: input.foregroundApp,
      url: input.topUrl.slice(0, MAX_STRING),
      orientation: 0,
      device_pixel_ratio: input.dpr,
    },
    capture_seq: input.captureSeq,
    raw_sha256: '',
  };
  if (truncated) structure.truncated = { nodes: true };
  return structure;
}

function childCountOf(frames: readonly FrameTreeInfo[], parentIndex: number): number {
  let count = 0;
  for (const frame of frames) if (frame.parentIndex === parentIndex) count += 1;
  return count;
}

/**
 * Assigns each node a locator that is unique within its frame snapshot:
 * test_id → dom id → role[+name] → accessibility_id (aria-label) → css path →
 * xpath. Duplicate/missing xpaths are replaced by a unique positional xpath.
 */
export function assignFrameLocators(nodes: RawNode[]): void {
  const testIdCounts = new Map<string, number>();
  const domIdCounts = new Map<string, number>();
  const roleNameCounts = new Map<string, number>();
  const roleCounts = new Map<string, number>();
  const a11yCounts = new Map<string, number>();
  const cssCounts = new Map<string, number>();
  const xpathCounts = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  const roleNameKey = (node: RawNode): string => `${node.role}\u0000${node.name ?? ''}`;
  for (const node of nodes) {
    if (node.test_id !== undefined) bump(testIdCounts, node.test_id);
    if (node.dom_id !== undefined) bump(domIdCounts, node.dom_id);
    bump(roleCounts, node.role);
    if (node.name !== undefined) bump(roleNameCounts, roleNameKey(node));
    if (node.accessibility_id !== undefined) bump(a11yCounts, node.accessibility_id);
    if (node.css_path !== undefined) bump(cssCounts, node.css_path);
    if (node.xpath !== undefined) bump(xpathCounts, node.xpath);
  }
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    let locator: ElementLocator | undefined;
    if (node.test_id !== undefined && testIdCounts.get(node.test_id) === 1) {
      locator = { type: 'test_id', value: node.test_id };
    } else if (node.dom_id !== undefined && domIdCounts.get(node.dom_id) === 1) {
      locator = { type: 'id', value: node.dom_id };
    } else if (node.name !== undefined) {
      if (roleNameCounts.get(roleNameKey(node)) === 1) {
        locator = { type: 'role', value: node.role, name: node.name };
      }
    } else if (roleCounts.get(node.role) === 1) {
      locator = { type: 'role', value: node.role };
    }
    if (!locator && node.accessibility_id !== undefined && a11yCounts.get(node.accessibility_id) === 1) {
      locator = { type: 'accessibility_id', value: node.accessibility_id };
    }
    if (!locator && node.css_path !== undefined && cssCounts.get(node.css_path) === 1) {
      locator = { type: 'css', value: node.css_path };
    }
    if (!locator) {
      if (node.xpath === undefined || (xpathCounts.get(node.xpath) ?? 0) > 1) {
        node.xpath = `/node()[${i + 1}]`;
      }
      locator = { type: 'xpath', value: node.xpath };
    }
    node.locator = locator;
  }
}

/**
 * Live-DOM locator matching with the same semantics the core ElementResolver
 * applies to snapshot nodes. Used only to re-find the node the snapshot locator
 * already referred to; never an open-ended caller-supplied query.
 */
export function locatorMatchesNode(node: RawNode, locator: Locator): boolean {
  switch (locator.type) {
    case 'test_id':
      return node.test_id === locator.value;
    case 'id':
      return node.dom_id === locator.value || node.resource_id === locator.value;
    case 'role': {
      if (node.role !== locator.value) return false;
      if (locator.name === undefined) return true;
      return node.name !== undefined && node.name === locator.name;
    }
    case 'accessibility_id':
      return node.accessibility_id === locator.value;
    case 'css': {
      if (node.css_path === locator.value) return true;
      if (locator.value.startsWith('#')) return node.dom_id === locator.value.slice(1);
      const attr = /^\[([A-Za-z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\]]+))\]$/.exec(locator.value.trim());
      if (attr) {
        const key = attr[1]!;
        const expected = attr[2] ?? attr[3] ?? attr[4] ?? '';
        if (key === 'role') return node.role === expected;
        if (key === 'aria-label' || key === 'content-desc') return node.name === expected;
        if (key === 'id') return node.dom_id === expected || node.resource_id === expected;
        if (key === 'name') return node.name === expected;
        if (key === 'type' || key === 'class') return node.attributes?.[key] === expected;
      }
      return false;
    }
    case 'xpath':
      return node.xpath === locator.value;
    case 'text': {
      const expected = normalizeText(locator.value);
      const exact = locator.exact !== false;
      const candidates = [node.text, node.name]
        .filter((v): v is string => v !== undefined)
        .map(normalizeText);
      return candidates.some((candidate) => (exact ? candidate === expected : candidate.includes(expected)));
    }
    default:
      return false;
  }
}

/** Finds live nodes matching the snapshot locator inside one frame path. */
export function matchLocatorInFrame(
  nodes: readonly RawNode[],
  framePath: FramePath,
  locator: ElementLocator,
): RawNode[] {
  const key = framePathKey(framePath);
  const matches: RawNode[] = [];
  for (const node of nodes) {
    if (framePathKey(node.frame_path) !== key) continue;
    if (locatorMatchesNode(node, locator)) matches.push(node);
  }
  return matches;
}

export function findFrameIndex(frames: readonly FrameTreeInfo[], framePath: FramePath): number | undefined {
  const key = framePathKey(framePath);
  for (const frame of frames) if (framePathKey(frame.path) === key) return frame.index;
  return undefined;
}

export interface CoordinateModelInput {
  epoch: string;
  framePath: FramePath;
  frameIndex: number;
  offsets: ReadonlyArray<Offset | null>;
  captureWidth: number;
  captureHeight: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  geometryDigest: string;
  actionAvailable: boolean;
}

/** Builds the per-frame CoordinateModel with capture CSS→device px affine transforms. */
export function buildCoordinateModel(input: CoordinateModelInput): CoordinateModel {
  const offset = input.offsets[input.frameIndex];
  if (!offset) {
    throw new AutomationError('COORDINATE_UNAVAILABLE', 'frame 在捕获视口中没有唯一的坐标映射', {
      retryable: false,
      details: { reason: 'frame_unmapped' },
    });
  }
  if (
    !(input.cssWidth > 0) ||
    !(input.cssHeight > 0) ||
    !(input.captureWidth > 0) ||
    !(input.captureHeight > 0)
  ) {
    throw new AutomationError('COORDINATE_UNAVAILABLE', 'WebView 视口与捕获尺寸无法建立唯一坐标映射', {
      retryable: false,
      details: { reason: 'invalid_capture_scale' },
    });
  }
  const scaleX = input.captureWidth / input.cssWidth;
  const scaleY = input.captureHeight / input.cssHeight;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
    throw new AutomationError('COORDINATE_UNAVAILABLE', 'WebView 视口与捕获尺寸无法建立唯一坐标映射', {
      retryable: false,
      details: { reason: 'invalid_capture_scale' },
    });
  }
  const localToCapture: Affine2D = {
    a: scaleX,
    b: 0,
    c: 0,
    d: scaleY,
    e: canonicalZero(scaleX * offset.x),
    f: canonicalZero(scaleY * offset.y),
  };
  const captureToLocal: Affine2D = {
    a: 1 / scaleX,
    b: 0,
    c: 0,
    d: 1 / scaleY,
    e: canonicalZero(-offset.x),
    f: canonicalZero(-offset.y),
  };
  const captureSpace = {
    space_id: 'cdp.viewport_device_px',
    unit: 'px' as const,
    origin: 'top_left' as const,
    width: input.captureWidth,
    height: input.captureHeight,
    device_pixel_ratio: input.dpr,
    rotation: 0 as const,
    epoch: input.epoch,
    geometry_digest: input.geometryDigest,
  };
  const actionSpaces: CoordinateModel['action_spaces'] = input.actionAvailable
    ? [
        {
          name: 'cdp.input',
          space_id: 'cdp.viewport_css',
          capture_to_action: { a: 1 / scaleX, b: 0, c: 0, d: 1 / scaleY, e: 0, f: 0 },
          bounds: { width: input.cssWidth, height: input.cssHeight },
        },
      ]
    : [];
  return {
    model_id: `cdm-${sha256Hex(`${input.epoch}|${input.geometryDigest}|${input.framePath.join('/')}|${offset.x}|${offset.y}`).slice(0, 16)}`,
    epoch: input.epoch,
    frame_path: [...input.framePath],
    capture_space: captureSpace,
    local_space: { space_id: 'cdp.frame_css_px', unit: 'px', frame_path: [...input.framePath] },
    local_to_capture: localToCapture,
    capture_to_local: captureToLocal,
    action_spaces: actionSpaces,
    geometry_digest: input.geometryDigest,
  };
}

/** Applies an Affine2D to a point (x' = a*x + c*y + e; y' = b*x + d*y + f). */
export function applyAffine(m: Affine2D, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

/** Center-distance tolerance for live element re-validation: max(1px, 10% of the snapshot short side). */
export function liveBoundsTolerance(snapshot: Rect): number {
  return Math.max(1, 0.1 * Math.min(snapshot.w, snapshot.h));
}

export function rectCenter(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
}

export function centerDistance(a: Rect, b: Rect): number {
  const ca = rectCenter(a);
  const cb = rectCenter(b);
  return Math.hypot(ca.x - cb.x, ca.y - cb.y);
}
