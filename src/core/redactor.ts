import { MAX_CAPTURE_PIXELS, MAX_SAFE_TEXT_CHARS, REDACTION_TEXT } from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import type { Rect, RedactionMeta, SafeTree, SafeTreeNode } from '../contracts/types.js';
import type { RawCapture, RawImage, RawNode, RawStructure } from '../contracts/raw.js';
import type { InputValueRegistry } from './input-registry.js';
import {
  maskSecretsInText,
  maskPreparedSecretsInText,
  prepareSecretsForMasking,
  type PreparedSecrets,
  normalizeText,
  sanitizeUrl,
  sha256,
  sha256Jcs,
  truncateText,
} from './canonical.js';
import { decodeImage, encodeJpeg, maskImageRegions } from './image-codec.js';
import { rgbaToLuma, type LumaSnapshot } from './frame-diff.js';

export interface SensitivePattern {
  name: string;
  pattern: string;
  flags?: 'i';
}

export interface SafeImageResult {
  bytes: Uint8Array;
  mime: 'image/jpeg';
  sha256: string;
  width: number;
  height: number;
  masks: number;
  full_frame_mask: boolean;
}

export interface RedactionResult {
  safeTree: SafeTree | null;
  rawFingerprint: string | null;
  treeHash: string | null;
  safeImage: SafeImageResult | null;
  luma: LumaSnapshot | null;
  redaction: RedactionMeta;
  nodeOrder: string[];
  sanitizedUrls: Map<string, string>;
}

export interface RedactorOptions {
  policyVersion: string;
  patterns?: readonly SensitivePattern[];
}

interface CompiledPattern {
  name: string;
  regex: RegExp;
  /** 内置规则的保守预筛；自定义规则始终执行，避免猜测任意用户正则语义。 */
  builtin: boolean;
}

const BUILTIN_PATTERN_SOURCES: ReadonlyArray<{ name: string; source: string; flags: string }> = [
  {
    name: 'authorization_header',
    source: String.raw`\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n]+`,
    flags: 'gi',
  },
  { name: 'bearer_token', source: String.raw`\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*`, flags: 'gi' },
  { name: 'basic_token', source: String.raw`\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}`, flags: 'g' },
  {
    name: 'jwt',
    source: String.raw`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b`,
    flags: 'g',
  },
  {
    name: 'api_keys',
    source: String.raw`\b(?:sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b`,
    flags: 'g',
  },
  {
    name: 'sensitive_query',
    source: String.raw`([?&](?:token|access_token|refresh_token|id_token|password|passwd|pwd|session|sessionid|secret|api_key|apikey|key)=)[^&#\s]*`,
    flags: 'gi',
  },
  { name: 'bank_card', source: String.raw`\b(?:\d[ -]?){13,19}\b`, flags: 'g' },
  {
    name: 'cn_id',
    source: String.raw`\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b`,
    flags: 'g',
  },
  {
    name: 'labeled_secret',
    source: String.raw`(?:密码|口令|验证码|password|passcode|otp)\s*[:：=]\s*[^\s,，;；]+`,
    flags: 'gi',
  },
];

const TEXT_MATCH_LIMIT = 64 * 1024;
// 图像脱敏缓存只保存已经完成脱敏的产物（安全 JPEG 与未脱敏亮度用于帧差），
// 绝不缓存原始图像；键包含原图摘要、尺寸、敏感区域与策略版本。
const IMAGE_CACHE_MAX_ENTRIES = 4;
const IMAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface ImageCacheEntry {
  bytes: Uint8Array;
  rawLuma: Uint8Array;
  width: number;
  height: number;
  masks: number;
  full_frame_mask: boolean;
  sha256: string;
  weight: number;
}

interface TextPrefilterProfile {
  lower: () => string;
  digitCount: () => number;
}

const API_KEY_PREFIX_PATTERN = /sk-|AKIA|AIza|gh[pousr]_|xox[baprs]-/;
const LABELED_SEPARATOR_PATTERN = /[:：=]/;

/**
 * 内置脱敏规则的安全预筛：只有文本包含规则成立所必需的字符/关键词时才运行
 * 对应正则。任何规则修改都必须同步这里并保持“预筛 false ⇒ 正则必不匹配”，
 * 否则会漏脱敏；自定义规则不经过预筛直接执行。
 */
function builtinMayMatch(name: string, text: string, profile: TextPrefilterProfile): boolean {
  const lower = profile.lower();
  switch (name) {
    case 'authorization_header':
      // 规则要求 Authorization/Proxy-Authorization/Cookie/Set-Cookie + [:=]。
      return (lower.includes('authorization') || lower.includes('cookie')) && /[:=]/.test(text);
    case 'bearer_token':
      return lower.includes('bearer');
    case 'basic_token':
      // 规则大小写敏感，必须匹配字面量 Basic。
      return text.includes('Basic');
    case 'jwt':
      // JWT 的 Base64URL 头部固定以 eyJ 开头。
      return text.includes('eyJ');
    case 'api_keys':
      return API_KEY_PREFIX_PATTERN.test(text);
    case 'sensitive_query':
      // 所有敏感查询参数都必须位于 ? 或 & 之后。
      return text.includes('?') || text.includes('&');
    case 'bank_card':
      // 银行卡号至少包含 13 个数字。
      return profile.digitCount() >= 13;
    case 'cn_id':
      // 18 位身份证前 17 位必须是数字，最后一位可为数字或 X。
      return profile.digitCount() >= 17;
    case 'labeled_secret':
      return (
        (text.includes('密码') ||
          text.includes('口令') ||
          text.includes('验证码') ||
          lower.includes('password') ||
          lower.includes('passcode') ||
          lower.includes('otp')) &&
        LABELED_SEPARATOR_PATTERN.test(text)
      );
    default:
      // 未知内置规则没有可靠的预筛，保守地始终执行。
      return true;
  }
}

// AutoTest 结构树需要可复制的定位路径，但原始适配器路径可能夹带属性值/文本
// （例如 //*[@text="密码"]）。只放行“纯结构”语法：标签/层级索引/nth-of-type，
// 不放行 @、=、引号、contains(、text( 等谓词；超过上限的路径直接丢弃。
const MAX_STRUCTURAL_PATH_CHARS = 2048;
const SAFE_XPATH_PATTERN = /^(?:\/(?:[A-Za-z_][A-Za-z0-9_.:-]*|node\(\))(?:\[\d+\])?)+$/;
const SAFE_CSS_PATH_PATTERN =
  /^[A-Za-z][A-Za-z0-9_-]*(?::nth-of-type\(\d+\))?(?: > [A-Za-z][A-Za-z0-9_-]*(?::nth-of-type\(\d+\))?)*$/;

/**
 * 结构路径白名单校验：路径只含元素名与位置下标，本身不含用户文本/属性值。
 * 不匹配的原始路径一律丢弃，避免把带敏感值的原始选择器带进安全树。
 */
function safeStructuralPath(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > MAX_STRUCTURAL_PATH_CHARS) return undefined;
  return pattern.test(value) ? value : undefined;
}

function replaceAllMatches(
  text: string,
  regex: RegExp,
  replacement: string,
): { text: string; count: number } {
  // Redaction is synchronous and single-threaded, so the compiled global
  // expression can be reused by resetting lastIndex. A single exec first also
  // avoids allocating/cloning regex state and output strings for the common
  // case where a node's role/id/text does not match a sensitive pattern.
  const re = regex.flags.includes('g') ? regex : new RegExp(regex.source, `${regex.flags}g`);
  re.lastIndex = 0;
  let match = re.exec(text);
  if (match === null) return { text, count: 0 };
  let out = '';
  let last = 0;
  let count = 0;
  while (match !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      match = re.exec(text);
      continue;
    }
    out += text.slice(last, match.index) + replacement;
    last = match.index + match[0].length;
    count += 1;
    match = re.exec(text);
  }
  out += text.slice(last);
  return { text: out, count };
}

function isUsableRect(rect: Rect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.w) &&
    Number.isFinite(rect.h) &&
    rect.w > 0 &&
    rect.h > 0
  );
}

export function roundRect(rect: Rect, step: number): Rect {
  return {
    x: Math.round(rect.x / step) * step,
    y: Math.round(rect.y / step) * step,
    w: Math.round(rect.w / step) * step,
    h: Math.round(rect.h / step) * step,
  };
}

/** Compiled, immutable redaction policy. Hard rules are always active. */
export class Redactor {
  private readonly patterns: CompiledPattern[];
  private readonly builtins: CompiledPattern[];
  private readonly allPatterns: readonly CompiledPattern[];
  private readonly imageCache = new Map<string, ImageCacheEntry>();
  private imageCacheBytes = 0;
  readonly policyVersion: string;

  constructor(options: RedactorOptions) {
    this.policyVersion = options.policyVersion;
    this.builtins = BUILTIN_PATTERN_SOURCES.map((entry) => ({
      name: entry.name,
      regex: new RegExp(entry.source, entry.flags),
      builtin: true,
    }));
    this.patterns = (options.patterns ?? []).map((entry) => {
      let regex: RegExp;
      try {
        regex = new RegExp(entry.pattern, entry.flags === 'i' ? 'gi' : 'g');
      } catch {
        throw new AutomationError('REDACTION_FAILED', '脱敏规则编译失败', {
          retryable: false,
          details: { reason: 'pattern_compile_failed' },
        });
      }
      return { name: entry.name, regex, builtin: false };
    });
    this.allPatterns = [...this.builtins, ...this.patterns];
  }

  redactText(
    input: string,
    secrets: readonly string[] = [],
    preparedSecrets?: PreparedSecrets,
  ): { text: string; masks: number } {
    let current = input.length > TEXT_MATCH_LIMIT ? input.slice(0, TEXT_MATCH_LIMIT) : input;
    let masks = 0;
    // 帧脱敏时同一秘密集合被每个节点的多个字段复用；直接使用调用方
    // 预排序去重的列表，避免重复 filter/sort 与临时数组分配。
    const secretResult =
      preparedSecrets !== undefined
        ? maskPreparedSecretsInText(current, preparedSecrets)
        : maskSecretsInText(current, secrets);
    current = secretResult.text;
    masks += secretResult.count;
    let lowerCache: string | null = null;
    let digitCache: number | null = null;
    const profile: TextPrefilterProfile = {
      lower: () => {
        if (lowerCache === null) lowerCache = current.toLowerCase();
        return lowerCache;
      },
      digitCount: () => {
        if (digitCache === null) {
          let count = 0;
          for (let index = 0; index < current.length; index += 1) {
            const code = current.charCodeAt(index);
            if (code >= 48 && code <= 57) count += 1;
          }
          digitCache = count;
        }
        return digitCache;
      },
    };
    for (const item of this.allPatterns) {
      if (item.builtin && !builtinMayMatch(item.name, current, profile)) continue;
      const replaced = replaceAllMatches(current, item.regex, REDACTION_TEXT);
      current = replaced.text;
      masks += replaced.count;
    }
    return { text: current, masks };
  }

  /**
   * Internal raw fingerprint over every raw field. This value must never be
   * emitted in tool outputs, evidence, logs, or caches.
   */
  rawFingerprint(structure: RawStructure): string {
    return sha256Jcs({
      backend: structure.backend,
      nodes: structure.nodes.map((node) => ({
        node_id: node.node_id,
        parent_id: node.parent_id ?? null,
        frame_path: [...node.frame_path],
        role: node.role,
        text: node.text ?? null,
        name: node.name ?? null,
        resource_id: node.resource_id ?? null,
        accessibility_id: node.accessibility_id ?? null,
        dom_id: node.dom_id ?? null,
        test_id: node.test_id ?? null,
        css_path: node.css_path ?? null,
        xpath: node.xpath ?? null,
        bounds: roundRect(node.bounds, 0.25),
        bounds_local: node.bounds_local ? roundRect(node.bounds_local, 0.25) : null,
        enabled: node.enabled,
        visible: node.visible,
        clickable: node.clickable,
        inputable: node.inputable,
        sensitive: node.sensitive,
        checked: node.checked ?? null,
        selected: node.selected ?? null,
        focused: node.focused ?? null,
        locator: node.locator ?? null,
      })),
      frames: structure.frames.map((frame) => ({
        frame_path: [...frame.frame_path],
        url: frame.url ?? null,
        title: frame.title ?? null,
        name: frame.name ?? null,
        bounds: roundRect(frame.bounds, 0.25),
      })),
      facts: structure.facts,
    });
  }

  private maskNodeText(
    value: string | undefined,
    secrets: readonly string[],
    sensitive: boolean,
    preparedSecrets?: PreparedSecrets,
  ): { value: string | undefined; masks: number } {
    if (value === undefined) return { value: undefined, masks: 0 };
    if (sensitive) return { value: REDACTION_TEXT, masks: 1 };
    const redacted = this.redactText(normalizeText(value), secrets, preparedSecrets);
    return { value: truncateText(redacted.text, MAX_SAFE_TEXT_CHARS).value, masks: redacted.masks };
  }

  private redactIdentifier(
    value: string | undefined,
    sensitive: boolean,
    secrets: readonly string[],
    preparedSecrets?: PreparedSecrets,
  ): string | undefined {
    if (value === undefined) return undefined;
    if (sensitive) return REDACTION_TEXT;
    return truncateText(this.redactText(value, secrets, preparedSecrets).text, 256).value;
  }

  private buildSafeTree(
    structure: RawStructure,
    sessionId: string,
    secrets: readonly string[],
    registry?: InputValueRegistry,
  ): { safeTree: SafeTree; sensitiveRects: Rect[]; fullMask: boolean } {
    const preparedSecrets = prepareSecretsForMasking(secrets);
    let textMasks = 0;
    const sensitiveRects: Rect[] = [];
    let fullMask = false;
    const nodes: SafeTreeNode[] = [];
    // raw node_id -> 安全树平面数组下标；只记录已经处理过的节点，因此父索引
    // 必然小于当前下标，自引用/后向引用/循环都无法进入安全树。nodeDepths 与
    // nodes 同步增长，父深度总已计算，无需递归也避免深链爆栈。
    const rawIndexById = new Map<string, number>();
    const nodeDepths: number[] = [];
    for (const node of structure.nodes) {
      const index = nodes.length;
      const inputTarget = registry ? registry.isTargetSensitive(sessionId, node) : false;
      const sensitive = node.sensitive || inputTarget;
      const text = this.maskNodeText(node.text, secrets, sensitive, preparedSecrets);
      const name = this.maskNodeText(node.name, secrets, sensitive, preparedSecrets);
      textMasks += text.masks + name.masks;
      const safeNode: SafeTreeNode = {
        frame_path: [...node.frame_path],
        role: truncateText(this.redactText(node.role, secrets, preparedSecrets).text, 128).value,
        bounds_rounded: roundRect(node.bounds, 0.25),
        enabled: node.enabled,
        visible: node.visible,
        clickable: node.clickable,
        inputable: node.inputable,
        sensitive,
      };
      // 父 id 指向 frame id、缺失或尚未出现（乱序/前向引用）时按根处理；
      // 只有更早出现的真实父节点才写入 parent_index，保证 0<=index<当前下标。
      const rawParentIndex = node.parent_id !== undefined ? rawIndexById.get(node.parent_id) : undefined;
      const parentIndex =
        rawParentIndex !== undefined && rawParentIndex >= 0 && rawParentIndex < index
          ? rawParentIndex
          : undefined;
      const depth = parentIndex === undefined ? 0 : nodeDepths[parentIndex]! + 1;
      safeNode.depth = depth;
      if (parentIndex !== undefined) safeNode.parent_index = parentIndex;
      if (name.value !== undefined) safeNode.name = name.value;
      if (text.value !== undefined) safeNode.text_masked = text.value;
      const resource = this.redactIdentifier(node.resource_id, sensitive, secrets, preparedSecrets);
      if (resource !== undefined) safeNode.resource_id = resource;
      const accessibility = this.redactIdentifier(node.accessibility_id, sensitive, secrets, preparedSecrets);
      if (accessibility !== undefined) safeNode.accessibility_id = accessibility;
      const domId = this.redactIdentifier(node.dom_id, sensitive, secrets, preparedSecrets);
      if (domId !== undefined) safeNode.dom_id = domId;
      const testId = this.redactIdentifier(node.test_id, sensitive, secrets, preparedSecrets);
      if (testId !== undefined) safeNode.test_id = testId;
      // 结构路径无属性值/文本，不做文本脱敏也不会泄露敏感值；但仍须经过
      // 白名单校验，任何含属性谓词/引号的原始路径都会被丢弃。
      const xpath = safeStructuralPath(node.xpath, SAFE_XPATH_PATTERN);
      if (xpath !== undefined) safeNode.xpath = xpath;
      const cssPath = safeStructuralPath(node.css_path, SAFE_CSS_PATH_PATTERN);
      if (cssPath !== undefined) safeNode.css_path = cssPath;
      if (node.checked !== undefined) safeNode.checked = node.checked;
      if (node.selected !== undefined) safeNode.selected = node.selected;
      if (node.focused !== undefined) safeNode.focused = node.focused;
      nodes.push(safeNode);
      nodeDepths.push(depth);
      // 记录本节点供后续节点解析父级；重复 id 只覆盖为更晚的合法前序节点。
      rawIndexById.set(node.node_id, index);
      if (sensitive) {
        if (isUsableRect(node.bounds)) sensitiveRects.push(node.bounds);
        else fullMask = true;
      }
    }
    const frames = structure.frames.map((frame) => {
      const item: SafeTree['frames'][number] = {
        frame_path: [...frame.frame_path],
        bounds: roundRect(frame.bounds, 0.25),
      };
      if (frame.url !== undefined) item.url_safe = this.safeUrl(frame.url, secrets, preparedSecrets);
      if (frame.title !== undefined) {
        const title = this.maskNodeText(frame.title, secrets, false, preparedSecrets);
        textMasks += title.masks;
        if (title.value !== undefined) item.title = title.value;
      }
      if (frame.name !== undefined) {
        const name = this.maskNodeText(frame.name, secrets, false, preparedSecrets);
        textMasks += name.masks;
        if (name.value !== undefined) item.name = name.value;
      }
      return item;
    });
    const facts: SafeTree['facts'] = {};
    if (structure.facts.foreground_app !== undefined) facts.foreground_app = structure.facts.foreground_app;
    if (structure.facts.url !== undefined) {
      facts.url_safe = this.safeUrl(structure.facts.url, secrets, preparedSecrets);
    }
    if (structure.facts.orientation !== undefined) facts.orientation = structure.facts.orientation;
    if (typeof structure.facts.device_pixel_ratio === 'number') {
      facts.device_pixel_ratio = structure.facts.device_pixel_ratio;
    }
    const redaction: RedactionMeta = {
      applied: true,
      policy_version: this.policyVersion,
      text_masks: textMasks,
      image_masks: 0,
    };
    if (fullMask) {
      redaction.full_frame_mask = true;
      redaction.degraded = 'full_frame_mask';
    }
    const canonical = {
      schema_version: 1 as const,
      backend: structure.backend,
      structure_schema_version: '1' as const,
      nodes,
      frames,
      facts,
    };
    const treeHash = sha256Jcs(canonical);
    const safeTree: SafeTree = { ...canonical, tree_hash: treeHash, redaction: { ...redaction } };
    if (structure.truncated && Object.values(structure.truncated).some(Boolean)) safeTree.truncated = true;
    return { safeTree, sensitiveRects, fullMask };
  }

  private safeUrl(raw: string, secrets: readonly string[], preparedSecrets?: PreparedSecrets): string {
    const sanitized = sanitizeUrl(raw);
    // Even a malformed URL could embed an entered value; re-mask the already
    // stripped representation so secrets are never present in any output path.
    return preparedSecrets !== undefined
      ? maskPreparedSecretsInText(sanitized, preparedSecrets).text
      : maskSecretsInText(sanitized, secrets).text;
  }

  private redactImage(
    raw: RawImage,
    sensitiveRects: readonly Rect[],
    fullMask: boolean,
  ): SafeImageResult & { rawLuma: Uint8Array } {
    try {
      if (raw.bytes.length === 0) throw new Error('empty image');
      const cacheKey = [
        this.policyVersion,
        sha256(raw.bytes),
        raw.width,
        raw.height,
        fullMask ? 'full' : sensitiveRects.length === 0 ? 'none' : JSON.stringify(sensitiveRects),
      ].join('|');
      const cached = this.imageCache.get(cacheKey);
      if (cached !== undefined) {
        // 命中时刷新 LRU 顺序；返回副本，避免调用方修改缓存中的已脱敏产物。
        this.imageCache.delete(cacheKey);
        this.imageCache.set(cacheKey, cached);
        return {
          bytes: cached.bytes.slice(),
          mime: 'image/jpeg',
          sha256: cached.sha256,
          width: cached.width,
          height: cached.height,
          masks: cached.masks,
          full_frame_mask: cached.full_frame_mask,
          rawLuma: cached.rawLuma.slice(),
        };
      }
      const decoded = decodeImage(raw.bytes, { maxPixels: MAX_CAPTURE_PIXELS });
      if (decoded.width !== raw.width || decoded.height !== raw.height) throw new Error('dimension mismatch');
      // Raw luma feeds frame diffing and must come from the unmasked decode;
      // compute it before the in-place mask below overwrites decoded.rgba.
      const rawLuma = rgbaToLuma(
        decoded.rgba,
        decoded.width,
        decoded.height,
        raw.space.space_id,
        raw.space.geometry_digest,
      ).luma;
      let masked = decoded.rgba;
      let masks = 0;
      let fullFrameMask = fullMask;
      if (fullFrameMask) {
        // decodeImage returns a fresh RGBA buffer owned by this function, so
        // full-frame masking can mutate it directly instead of cloning.
        masked.fill(0);
        for (let i = 3; i < masked.length; i += 4) masked[i] = 255;
        masks = 1;
      } else if (sensitiveRects.length > 0) {
        const result = maskImageRegions(decoded.rgba, decoded.width, decoded.height, sensitiveRects, {
          in_place: true,
        });
        masked = result.rgba;
        masks = result.masks;
        if (masks === 0) {
          masked.fill(0);
          for (let i = 3; i < masked.length; i += 4) masked[i] = 255;
          masks = 1;
          fullFrameMask = true;
        }
      }
      const encoded = encodeJpeg(masked, decoded.width, decoded.height, 85);
      const safeSha256 = sha256(encoded);
      const weight = encoded.byteLength + rawLuma.byteLength;
      if (weight <= IMAGE_CACHE_MAX_BYTES) {
        while (
          this.imageCache.size >= IMAGE_CACHE_MAX_ENTRIES ||
          this.imageCacheBytes + weight > IMAGE_CACHE_MAX_BYTES
        ) {
          const oldest = this.imageCache.keys().next();
          if (oldest.done === true) break;
          const removed = this.imageCache.get(oldest.value);
          this.imageCache.delete(oldest.value);
          this.imageCacheBytes -= removed?.weight ?? 0;
        }
        this.imageCache.set(cacheKey, {
          bytes: encoded.slice(),
          rawLuma: rawLuma.slice(),
          width: decoded.width,
          height: decoded.height,
          masks,
          full_frame_mask: fullFrameMask,
          sha256: safeSha256,
          weight,
        });
        this.imageCacheBytes += weight;
      }
      return {
        bytes: encoded,
        mime: 'image/jpeg',
        sha256: safeSha256,
        width: decoded.width,
        height: decoded.height,
        masks,
        full_frame_mask: fullFrameMask,
        rawLuma,
      };
    } catch (error) {
      if (error instanceof AutomationError && error.safe.code === 'REDACTION_FAILED') throw error;
      throw new AutomationError('REDACTION_FAILED', '图像脱敏失败，已停止输出该样本', {
        retryable: false,
        details: { reason: 'image_redaction_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * Full capture redaction. Any failure throws REDACTION_FAILED; raw bytes are
   * never returned or written as a fallback.
   */
  redactCapture(raw: RawCapture, secrets: readonly string[], registry?: InputValueRegistry): RedactionResult {
    try {
      if (!raw.structure) {
        let safeImage: SafeImageResult | null = null;
        let luma: LumaSnapshot | null = null;
        let masks = 0;
        if (raw.image) {
          const img = this.redactImage(raw.image, [], true);
          masks = img.masks;
          safeImage = {
            bytes: img.bytes,
            mime: img.mime,
            sha256: img.sha256,
            width: img.width,
            height: img.height,
            masks: img.masks,
            full_frame_mask: img.full_frame_mask,
          };
          luma = {
            width: img.width,
            height: img.height,
            spaceId: raw.image.space.space_id,
            geometryDigest: raw.image.space.geometry_digest,
            luma: img.rawLuma,
          };
        }
        const redaction: RedactionMeta = {
          applied: true,
          policy_version: this.policyVersion,
          text_masks: 0,
          image_masks: masks,
        };
        if (masks > 0) {
          redaction.full_frame_mask = true;
          redaction.degraded = 'full_frame_mask';
        }
        return {
          safeTree: null,
          rawFingerprint: null,
          treeHash: null,
          safeImage,
          luma,
          redaction,
          nodeOrder: [],
          sanitizedUrls: new Map(),
        };
      }
      const built = this.buildSafeTree(raw.structure, raw.session_id, secrets, registry);
      const precomputedFingerprint = precomputedRawFingerprint(raw.structure);
      let safeImage: SafeImageResult | null = null;
      let luma: LumaSnapshot | null = null;
      if (raw.image) {
        const img = this.redactImage(raw.image, built.sensitiveRects, built.fullMask);
        safeImage = {
          bytes: img.bytes,
          mime: img.mime,
          sha256: img.sha256,
          width: img.width,
          height: img.height,
          masks: img.masks,
          full_frame_mask: img.full_frame_mask,
        };
        luma = {
          width: img.width,
          height: img.height,
          spaceId: raw.image.space.space_id,
          geometryDigest: raw.image.space.geometry_digest,
          luma: img.rawLuma,
        };
      }
      const redaction: RedactionMeta = { ...built.safeTree.redaction, image_masks: safeImage?.masks ?? 0 };
      if (built.fullMask || safeImage?.full_frame_mask) {
        redaction.full_frame_mask = true;
        redaction.degraded = 'full_frame_mask';
      }
      const safeTree: SafeTree = { ...built.safeTree, redaction };
      const sanitizedUrls = new Map<string, string>();
      for (const frame of safeTree.frames) {
        if (frame.url_safe !== undefined) sanitizedUrls.set(frame.frame_path.join('\u0000'), frame.url_safe);
      }
      if (safeTree.facts.url_safe !== undefined)
        sanitizedUrls.set(framesKey(['main']), safeTree.facts.url_safe);
      return {
        safeTree,
        rawFingerprint: precomputedFingerprint ?? this.rawFingerprint(raw.structure),
        treeHash: safeTree.tree_hash,
        safeImage,
        luma,
        redaction,
        nodeOrder: raw.structure.nodes.map((node) => node.node_id),
        sanitizedUrls,
      };
    } catch (error) {
      if (error instanceof AutomationError && error.safe.code === 'REDACTION_FAILED') throw error;
      throw new AutomationError('REDACTION_FAILED', '脱敏处理失败，已停止输出该样本', {
        retryable: false,
        details: { reason: 'redaction_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}

function framesKey(path: readonly string[]): string {
  return path.join('\u0000');
}

/**
 * Playwright（dom-aria）与 WebView（cdp-dom）适配器把规范化结构指纹写入
 * raw_sha256，用于配对证明；redactCapture 可直接复用，避免每帧对整棵树重复
 * JCS 序列化。其它后端 raw_sha256 可能是 XML/原始载荷摘要（不是指纹），必须
 * 重新计算，不能仅凭字段存在就信任。
 */
function precomputedRawFingerprint(structure: RawStructure): string | null {
  if (structure.backend !== 'dom-aria' && structure.backend !== 'cdp-dom') return null;
  return /^sha256:[0-9a-f]{64}$/.test(structure.raw_sha256) ? structure.raw_sha256 : null;
}

/** Redact a single raw URL for adapters/health before it crosses a public boundary. */
export function safeUrl(raw: string): string {
  return sanitizeUrl(raw);
}

export type { RawNode };
