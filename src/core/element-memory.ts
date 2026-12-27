import { REDACTION_TEXT } from '../contracts/constants.js';
import { AutomationError, isAutomationError } from '../contracts/errors.js';
import type {
  ElementMemoryCandidate,
  ElementMemoryContext,
  ElementMemoryRecord,
  ElementLocator,
  Locator,
  ResolvedTarget,
  TargetDescriptor,
} from '../contracts/types.js';
import { normalizeText, sha256Jcs, truncateText } from './canonical.js';
import { nodeIndexInFrame, type StaticFrameRecord } from './element-resolver.js';
import { NEED, type RuntimeCore } from './runtime-core.js';

/** 语义记忆键只允许稳定的 ASCII 短键，避免把控件文本或敏感值写进键。 */
export const ELEMENT_MEMORY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

// These limits mirror the DDL CHECK constraints in ELEMENT_MEMORY_SCHEMA_SQL.
const MEMORY_CONTEXT_MAX_BYTES = 1024;
const MEMORY_CANDIDATES_MAX_BYTES = 2048;
const MEMORY_LABEL_MAX_BYTES = 256;
const MEMORY_ROLE_MAX_CHARS = 128;
/** Global LRU bound; element memory must never grow without limit across URLs/apps. */
export const ELEMENT_MEMORY_MAX_ENTRIES = 4096;
/** 连续三次解析失败即软隔离；仍保留记录，显式定位器成功或显式重存可恢复。 */
export const ELEMENT_MEMORY_QUARANTINE_MISSES = 3;

export interface ResolvedMemoryContext extends ElementMemoryContext {
  hash: string;
}

export interface RememberElementResult {
  saved: boolean;
  reason?: 'not_element' | 'sensitive_element' | 'no_stable_candidate' | 'context_too_large';
  created?: boolean;
  hits?: number;
  misses?: number;
}

export function isMemoryQuarantined(record: Pick<ElementMemoryRecord, 'misses'> | null | undefined): boolean {
  return (record?.misses ?? 0) >= ELEMENT_MEMORY_QUARANTINE_MISSES;
}

interface ProjectedMemory {
  storedContext: ElementMemoryContext;
  storedCandidates: ElementMemoryCandidate[];
  role: string;
  label: string | null;
}

type ActionRequirement = 'click' | 'input' | 'set_text' | 'any';

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Cut only between Unicode code points so persisted safe strings stay valid UTF-8. */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  if (maxBytes <= 0) return '';
  let result = '';
  let used = 0;
  for (const char of value) {
    const size = utf8Bytes(char);
    if (used + size > maxBytes) break;
    result += char;
    used += size;
  }
  return result;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Keep the context_hash based on the full live context, but project the stored
 * display metadata into the DDL byte budget. frame_path and kind stay intact;
 * only variable display fields are shortened so oversized URLs/titles or app
 * identifiers do not make every remember write fail its CHECK constraint.
 */
export function fitStoredMemoryContext(context: ResolvedMemoryContext): ElementMemoryContext | null {
  const stored: ElementMemoryContext = {
    terminal: context.terminal,
    kind: context.kind,
    ...(context.transport !== undefined ? { transport: context.transport } : {}),
    app: context.app,
    page: context.page,
    frame_path: [...context.frame_path],
  };
  if (jsonBytes(stored) <= MEMORY_CONTEXT_MAX_BYTES) return stored;
  for (const key of ['page', 'app', 'terminal'] as const) {
    if (jsonBytes(stored) <= MEMORY_CONTEXT_MAX_BYTES) break;
    const value = stored[key];
    if (value === null || value.length === 0) continue;
    const overflow = jsonBytes(stored) - MEMORY_CONTEXT_MAX_BYTES;
    let budget = Math.max(0, utf8Bytes(value) - overflow);
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const shortened = budget === 0 ? null : truncateUtf8Bytes(value, budget);
      if (key === 'terminal') stored.terminal = shortened ?? '';
      else if (key === 'app') stored.app = shortened;
      else stored.page = shortened;
      if (jsonBytes(stored) <= MEMORY_CONTEXT_MAX_BYTES || budget === 0) break;
      budget = Math.floor(budget / 2);
    }
  }
  return jsonBytes(stored) <= MEMORY_CONTEXT_MAX_BYTES ? stored : null;
}

/** Reject legacy/forged records whose locator is missing or carries a shared redaction sentinel. */
export function isUsableMemoryCandidate(candidate: ElementMemoryCandidate): boolean {
  const locator = candidate?.locator as unknown as Record<string, unknown> | undefined;
  if (locator === undefined || locator === null || typeof locator !== 'object') return false;
  if (typeof locator.value !== 'string' || locator.value.length === 0) return false;
  if (locator.value.includes(REDACTION_TEXT)) return false;
  if (locator.type === 'role') {
    // A role-only candidate would match the first interactive control of that
    // role on any page; require the non-redacted accessible-name discriminator.
    return (
      typeof locator.name === 'string' && locator.name.length > 0 && !locator.name.includes(REDACTION_TEXT)
    );
  }
  return (
    locator.type === 'text' ||
    locator.type === 'id' ||
    locator.type === 'test_id' ||
    locator.type === 'accessibility_id'
  );
}

function framePathKey(framePath: readonly string[]): string {
  return framePath.join('\u0000');
}

function candidateKey(candidate: ElementMemoryCandidate): string {
  return JSON.stringify([candidate.role, candidate.locator]);
}

/**
 * 元素记忆上下文由稳定终端标识、前台应用、当前页面与 frame 组成。
 * target_id/epoch 与会变化的页面元素不作上下文：同一部手机重连后仍可复用，
 * 换应用/换页面则必然不命中，交给调用方回退现有查找流程。
 */
export function buildMemoryContext(
  target: TargetDescriptor,
  frame: StaticFrameRecord,
  framePath: readonly string[],
): ResolvedMemoryContext {
  const terminal = memoryTerminalForTarget(target);
  const app =
    frame.foregroundApp ??
    frame.safeTree.facts.foreground_app ??
    target.scope.package ??
    target.scope.app ??
    target.metadata?.package ??
    null;
  const frameInfo = frame.safeTree.frames.find(
    (item) => framePathKey(item.frame_path) === framePathKey(framePath),
  );
  const page =
    frameInfo?.url_safe ??
    frameInfo?.title ??
    frameInfo?.name ??
    (framePathKey(framePath) === 'main' ? frame.safeTree.facts.url_safe : undefined) ??
    null;
  const normalizedPath = [...framePath];
  const hash = sha256Jcs({
    version: 1,
    terminal,
    kind: target.kind,
    app,
    page,
    frame_path: normalizedPath,
  }).replace(/^sha256:/, '');
  return {
    terminal,
    kind: target.kind,
    transport: target.transport,
    app,
    page,
    frame_path: normalizedPath,
    hash,
  };
}

/** 与 buildMemoryContext 使用同一终端标识规则，供工作台按设备筛选记忆。 */
export function memoryTerminalForTarget(target: TargetDescriptor): string {
  return target.scope.serial
    ? `serial:${target.scope.serial}`
    : target.scope.origin
      ? `origin:${target.scope.origin}`
      : `target:${target.target_id}`;
}

/** 规范化手工记忆上下文的哈希；字段与顺序必须与 buildMemoryContext 保持一致。 */
export function memoryContextHash(context: ElementMemoryContext): string {
  return sha256Jcs({
    version: 1,
    terminal: context.terminal,
    kind: context.kind,
    app: context.app,
    page: context.page,
    frame_path: [...context.frame_path],
  }).replace(/^sha256:/, '');
}

export function memoryContextByteLength(context: ElementMemoryContext): number {
  return jsonBytes(context);
}

export function memoryLabelByteLength(label: string | null): number {
  return label === null ? 0 : utf8Bytes(label);
}

export function memoryCandidatesByteLength(candidates: readonly ElementMemoryCandidate[]): number {
  return jsonBytes(candidates);
}

/**
 * 从安全树与原始节点中只提取可复现的定位器候选。坐标、ref、XPath/CSS 与
 * 原始文本都不入记忆：坐标会随布局变化，ref 只对一帧有效，原始文本可能含敏感值。
 */
export function memoryCandidatesFromFrame(
  frame: StaticFrameRecord,
  nodeId: string,
): ElementMemoryCandidate[] {
  const index = nodeIndexInFrame(frame, nodeId);
  if (index < 0) return [];
  const raw = frame.nodes[index]!;
  const safe = frame.safeTree.nodes[index];
  if (!safe) return [];
  // Sensitive nodes are fully masked by the redactor, so their identifiers
  // collapse to the shared [REDACTED] sentinel. Persisting those placeholders
  // would either miss after reconnect or collide with another protected field
  // of the same role; such elements must always be resolved from an explicit
  // locator instead of being remembered by a lossy safe-tree label.
  if (safe.sensitive) return [];
  const candidates: ElementMemoryCandidate[] = [];
  const seen = new Set<string>();
  const push = (locator: ElementLocator): void => {
    if (locator.type === 'ref' || locator.type === 'css' || locator.type === 'xpath') return;
    const candidate: ElementMemoryCandidate = { locator, role: safe.role };
    const key = candidateKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  // Identifier candidates are resolved against raw node fields; only retain
  // values the redactor copied verbatim. Masked or >256-char truncated ids
  // could never equal the raw identifier and would only create dead memory.
  if (safe.test_id && raw.test_id === safe.test_id) push({ type: 'test_id', value: safe.test_id });
  if (safe.accessibility_id && raw.accessibility_id === safe.accessibility_id) {
    push({ type: 'accessibility_id', value: safe.accessibility_id });
  }
  if (safe.resource_id && raw.resource_id === safe.resource_id) {
    push({ type: 'id', value: safe.resource_id });
  }
  if (safe.dom_id && raw.dom_id === safe.dom_id) push({ type: 'id', value: safe.dom_id });
  // Role locators compare against the raw role, while names are compared on
  // the safe tree. Skip lossy role or redacted labels that could be shared by
  // unrelated controls.
  if (raw.role === safe.role && safe.name && !safe.name.includes(REDACTION_TEXT)) {
    push({ type: 'role', value: safe.role, name: safe.name });
  }
  if (safe.text_masked && !safe.text_masked.includes(REDACTION_TEXT)) {
    push({ type: 'text', value: safe.text_masked });
  }
  if (safe.name && safe.name !== safe.text_masked && !safe.name.includes(REDACTION_TEXT)) {
    push({ type: 'text', value: safe.name });
  }
  return candidates.slice(0, 6);
}

export class ElementMemoryService {
  constructor(private readonly core: RuntimeCore) {}

  contextFor(
    target: TargetDescriptor,
    frame: StaticFrameRecord,
    framePath: readonly string[],
  ): ResolvedMemoryContext {
    return buildMemoryContext(target, frame, framePath);
  }

  async get(memoryKey: string, contextHash: string): Promise<ElementMemoryRecord | null> {
    return this.core.stateStore.transaction((tx) => tx.elementMemory.get(memoryKey, contextHash));
  }

  /**
   * 只在当前静止帧里验证候选。任何不可解析/角色不一致的候选都视为这次未命中，
   * 由调用方继续用显式定位器或回到常规查找，绝不直接复用旧坐标。
   */
  resolveInFrame(
    frame: StaticFrameRecord,
    record: ElementMemoryRecord,
    requirement: ActionRequirement,
  ): ResolvedTarget | null {
    // Native Android/iOS pages (and any frame without a URL/title/name) only
    // get app-level context. In that case a label/role match alone could hit a
    // same-looking control on another screen of the same app, so automatic
    // reuse is limited to strong identifiers; weak candidates still serve as
    // hints for explicit by locators but never authorize an implicit dispatch.
    const page = record.context.page;
    const hasPageIdentity = typeof page === 'string' && page.length > 0 && !page.startsWith('unknown:');
    for (const candidate of record.candidates) {
      if (!isUsableMemoryCandidate(candidate)) continue;
      if (!hasPageIdentity && (candidate.locator.type === 'role' || candidate.locator.type === 'text')) {
        continue;
      }
      try {
        const resolved = this.core.resolver.resolveForAction(
          frame,
          {
            by: candidate.locator,
            frame_path: record.context.frame_path,
            explicitFramePath: true,
          },
          { interactive: requirement === 'any' ? 'any' : requirement === 'set_text' ? 'input' : requirement },
        );
        if (resolved.kind !== 'element' || resolved.node_id === undefined) continue;
        const safeIndex = nodeIndexInFrame(frame, resolved.node_id);
        const safe = safeIndex >= 0 ? frame.safeTree.nodes[safeIndex] : undefined;
        if (!safe) continue;
        // 角色校验使用脱敏后的安全角色：原始 role 可能被截断/掩码，而记住
        // 的 record.role 来自安全树，混用会造成稳定元素误报未命中。
        if (normalizeText(safe.role) !== normalizeText(record.role)) continue;
        return resolved;
      } catch (error) {
        if (!isAutomationError(error)) throw error;
        // 候选在旧版本/不同后端不受支持属于正常失配；其他未知错误也不阻断回退流程。
        if (
          error.safe.code === 'ELEMENT_NOT_FOUND' ||
          error.safe.code === 'STALE_REF' ||
          error.safe.code === 'INVALID_ARGUMENT' ||
          error.safe.code === 'CAPABILITY_UNSUPPORTED'
        ) {
          continue;
        }
        throw error;
      }
    }
    return null;
  }

  async remember(input: {
    memoryKey: string;
    context: ResolvedMemoryContext;
    frame: StaticFrameRecord;
    resolved: ResolvedTarget;
  }): Promise<RememberElementResult> {
    const { memoryKey, context, frame, resolved } = input;
    const projected = this.projectMemory(frame, resolved, context);
    if (!projected.ok) {
      // An explicit locator just succeeded on an element that cannot be stored
      // safely. Drop any older record for the same key/context so a later
      // memory-only call cannot fall back to a stale or masked placeholder.
      await this.core.stateStore.transaction((tx) => {
        tx.elementMemory.remove(memoryKey, context.hash);
      });
      return { saved: false, reason: projected.reason, hits: 0, misses: 0 };
    }
    const { storedContext, storedCandidates, label, role } = projected;
    const now = this.core.clock.wall_now_ms();
    let created = false;
    let hits = 0;
    await this.core.stateStore.transaction((tx) => {
      const existing = tx.elementMemory.get(memoryKey, context.hash);
      created = existing === null;
      hits = existing?.hits ?? 0;
      tx.elementMemory.save({
        memory_key: memoryKey,
        context_hash: context.hash,
        context: storedContext,
        role,
        label,
        candidates: storedCandidates,
        created_at: existing?.created_at ?? now,
        last_used_at: now,
        hits,
        // 重新保存是显式确认该定位器仍有效，清空连续失败与隔离状态。
        misses: 0,
        last_failure_at: null,
        last_failure_reason: null,
      });
      // Each write keeps the global table bounded by evicting the least
      // recently used keys, even when context hashes change on every URL/title.
      tx.elementMemory.prune(ELEMENT_MEMORY_MAX_ENTRIES);
    });
    return { saved: true, created, hits, misses: 0 };
  }

  /**
   * Re-extract safe metadata without touching counters or evicting the record.
   * Used by the hit path: a remembered element remains findable by its stable
   * candidate but may have new text/accessible name or an updated candidate set.
   */
  private projectMemory(
    frame: StaticFrameRecord,
    resolved: ResolvedTarget,
    context: ResolvedMemoryContext,
  ): ({ ok: true } & ProjectedMemory) | { ok: false; reason: NonNullable<RememberElementResult['reason']> } {
    if (resolved.kind !== 'element' || resolved.node_id === undefined) {
      return { ok: false, reason: 'not_element' };
    }
    const candidates = memoryCandidatesFromFrame(frame, resolved.node_id);
    const index = nodeIndexInFrame(frame, resolved.node_id);
    const safe = index >= 0 ? frame.safeTree.nodes[index] : undefined;
    if (!safe) return { ok: false, reason: 'no_stable_candidate' };
    if (safe.sensitive === true) return { ok: false, reason: 'sensitive_element' };
    if (candidates.length === 0) return { ok: false, reason: 'no_stable_candidate' };
    const storedContext = fitStoredMemoryContext(context);
    if (storedContext === null) return { ok: false, reason: 'context_too_large' };
    // Keep only candidates whose serialized list still fits the stored JSON
    // byte budget; prefix dropping preserves the strong-id-first order.
    const storedCandidates: ElementMemoryCandidate[] = [];
    for (const candidate of candidates) {
      if (jsonBytes([...storedCandidates, candidate]) > MEMORY_CANDIDATES_MAX_BYTES) break;
      storedCandidates.push(candidate);
    }
    if (storedCandidates.length === 0) return { ok: false, reason: 'no_stable_candidate' };
    const labelSource = safe.name ?? safe.text_masked ?? '';
    const rawLabel = labelSource.length > 0 ? truncateText(labelSource, 80).value : null;
    const label =
      rawLabel === null || rawLabel.length === 0 ? null : truncateUtf8Bytes(rawLabel, MEMORY_LABEL_MAX_BYTES);
    return {
      ok: true,
      storedContext,
      storedCandidates,
      role: truncateText(safe.role, MEMORY_ROLE_MAX_CHARS).value,
      label,
    };
  }

  /**
   * 记忆命中后的原子刷新：同一事务内从当前帧重算 role/label/candidates，
   * 累加 hits 并推进 last_used_at（只加一次）。若当前节点已敏感或缺少稳定候选，
   * 保留旧元数据但继续计数，绝不让已成功动作因降优记忆失败而回滚。
   */
  async refreshOnHit(input: {
    memoryKey: string;
    context: ResolvedMemoryContext;
    frame: StaticFrameRecord;
    resolved: ResolvedTarget;
  }): Promise<{ hits: number; misses: number } | null> {
    const { memoryKey, context, frame, resolved } = input;
    const projected = this.projectMemory(frame, resolved, context);
    const now = this.core.clock.wall_now_ms();
    let hits: number | null = null;
    await this.core.stateStore.transaction((tx) => {
      const existing = tx.elementMemory.get(memoryKey, context.hash);
      if (existing === null) return;
      if (projected.ok) {
        // 在完整 save 中直接推进 hits 并清零连续失败；单次事务只加一次。
        tx.elementMemory.save({
          memory_key: memoryKey,
          context_hash: context.hash,
          context: projected.storedContext,
          role: projected.role,
          label: projected.label,
          candidates: projected.storedCandidates,
          created_at: existing.created_at,
          last_used_at: now,
          hits: (existing.hits ?? 0) + 1,
          misses: 0,
          last_failure_at: null,
          last_failure_reason: null,
        });
      } else {
        // 当前帧已无法重算候选但定位器仍命中，保留旧元数据并累计成功、清失败。
        tx.elementMemory.save({
          ...existing,
          last_used_at: now,
          hits: (existing.hits ?? 0) + 1,
          misses: 0,
          last_failure_at: null,
          last_failure_reason: null,
        });
      }
      hits = tx.elementMemory.get(memoryKey, context.hash)?.hits ?? null;
      tx.elementMemory.prune(ELEMENT_MEMORY_MAX_ENTRIES);
    });
    return hits === null ? null : { hits, misses: 0 };
  }

  /**
   * 纯记忆定位失败时累计连续失败；不修改 hits/last_used_at，不删除记录。
   * 达到阈值后由 ActionService 软隔离，显式 fallback 成功或重新 remember 会清零。
   */
  async recordMiss(
    memoryKey: string,
    contextHash: string,
    reason = 'element_memory_miss',
  ): Promise<{ misses: number; quarantined: boolean } | null> {
    let result: { misses: number; quarantined: boolean } | null = null;
    const now = this.core.clock.wall_now_ms();
    await this.core.stateStore.transaction((tx) => {
      const existing = tx.elementMemory.get(memoryKey, contextHash);
      if (existing === null) return;
      const misses = (existing.misses ?? 0) + 1;
      tx.elementMemory.save({
        ...existing,
        misses,
        last_failure_at: now,
        last_failure_reason: truncateText(reason, 64).value,
      });
      result = { misses, quarantined: misses >= ELEMENT_MEMORY_QUARANTINE_MISSES };
    });
    return result;
  }

  async touch(memoryKey: string, contextHash: string): Promise<void> {
    await this.core.stateStore.transaction((tx) =>
      tx.elementMemory.touch(memoryKey, contextHash, this.core.clock.wall_now_ms()),
    );
  }

  /**
   * 只读查找提示：仅返回当前帧可按隐式规则解析、未被隔离且可操作的记忆键。
   * 不修改 hits/misses/last_used_at；提示失败不应阻断 AI 查找主流程。
   */
  async hintsForFrame(
    target: TargetDescriptor,
    frame: StaticFrameRecord,
    framePath: readonly string[],
    nodeIds?: ReadonlySet<string>,
  ): Promise<Map<string, string[]>> {
    const context = this.contextFor(target, frame, framePath);
    const records = await this.core.stateStore.transaction((tx) =>
      tx.elementMemory.listByContext(context.hash, 100),
    );
    const hints = new Map<string, string[]>();
    for (const record of records) {
      if (isMemoryQuarantined(record)) continue;
      const resolved = this.resolveInFrame(frame, record, 'any');
      if (resolved?.kind !== 'element' || resolved.node_id === undefined) continue;
      if (nodeIds !== undefined && !nodeIds.has(resolved.node_id)) continue;
      const index = nodeIndexInFrame(frame, resolved.node_id);
      const node = index >= 0 ? frame.nodes[index] : undefined;
      // 提示必须与被隔离/显式动作的可复用条件一致：隐藏或不可交互的节点
      // 即使仍能被旧定位器解析，也不能提示为“当前可隐式复用”，否则模型会
      // 根据提示直接派发一个注定被可见性门拒绝的记忆动作。
      if (!node || !node.visible || (!node.clickable && !node.inputable)) continue;
      const keys = hints.get(resolved.node_id) ?? [];
      keys.push(record.memory_key);
      hints.set(resolved.node_id, keys);
    }
    for (const keys of hints.values()) keys.sort();
    return hints;
  }

  /**
   * AI 显式记忆：只从当前有效可执行静止帧解析并保存安全候选。
   * 这是本地记忆写入，不派发设备动作，因此不要求设备写租约；仍要求附件、
   * ui_tree 能力与稳定 ref，防止把旧帧/重叠窗口中的节点记错。
   */
  async rememberForAttachment(
    principalId: string,
    req: {
      target_id: string;
      memory_key: string;
      by: Locator;
      frame_path?: string[];
      timeout_ms?: number;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (req.by.type === 'point') {
      throw new AutomationError('INVALID_ARGUMENT', '元素记忆不能由坐标点保存', {
        retryable: false,
        details: { pointer: '/by', reason: 'point_not_rememberable' },
      });
    }
    const runtime = this.core.requireAttachment(req.target_id, principalId);
    this.core.policy.requireCapability(runtime.capabilities, 'ui_tree');
    const timeout = req.timeout_ms ?? 5_000;
    const holder = this.core.acquireTransientHolder(runtime, principalId, NEED.STATIC);
    try {
      const frame = await this.core.waitCurrentStatic(runtime, timeout, signal);
      const framePath =
        req.frame_path && req.frame_path.length > 0
          ? [...req.frame_path]
          : [...(runtime.attachments.get(principalId)?.frame_path ?? ['main'])];
      let resolved: ResolvedTarget;
      try {
        resolved = this.core.resolver.resolveForAction(
          frame,
          { by: req.by, frame_path: framePath, explicitFramePath: req.frame_path !== undefined },
          { interactive: 'any' },
        );
      } catch (error) {
        if (!isAutomationError(error)) throw error;
        throw new AutomationError(error.safe.code, error.safe.message, {
          retryable: error.safe.retryable,
          ...(error.safe.hint !== undefined ? { hint: error.safe.hint } : {}),
          details: {
            ...(error.safe.details ?? {}),
            memory_save: true,
          },
        });
      }
      const nodeId = resolved.node_id;
      const index = nodeId === undefined ? -1 : nodeIndexInFrame(frame, nodeId);
      const node = index >= 0 ? frame.nodes[index] : undefined;
      if (resolved.kind !== 'element' || nodeId === undefined || !node) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '定位器未解析到可保存的元素', {
          retryable: false,
          details: { reason: 'not_element', memory_save: true },
        });
      }
      if (!node.clickable && !node.inputable) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '仅可点击或可输入元素可保存为动作记忆', {
          retryable: false,
          details: { reason: 'not_interactive', memory_save: true },
        });
      }
      if (
        runtime.gate.currentStatic() !== frame ||
        resolved.binding === undefined ||
        !runtime.gate.isCurrentBinding(resolved.binding)
      ) {
        throw new AutomationError('FRAME_STALE', '保存记忆前静止帧或元素绑定已失效', {
          retryable: true,
          details: { reason: 'frame_invalidated_before_memory_save', memory_save: true },
        });
      }
      const context = this.contextFor(runtime.target, frame, framePath);
      const remembered = await this.remember({
        memoryKey: req.memory_key,
        context,
        frame,
        resolved,
      });
      const stored = remembered.saved ? await this.get(req.memory_key, context.hash) : null;
      return {
        action: 'remember',
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        memory_key: req.memory_key,
        status: remembered.saved ? (remembered.created ? 'saved' : 'refreshed') : 'not_saved',
        ...(remembered.reason !== undefined ? { reason: remembered.reason } : {}),
        context_hash: context.hash,
        ...(stored !== null ? { role: stored.role, label: stored.label } : {}),
        hits: remembered.hits ?? stored?.hits ?? 0,
        misses: 0,
        quarantined: false,
      };
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  async listForAttachment(
    principalId: string,
    req: { target_id: string; frame_path?: string[]; limit?: number; timeout_ms?: number },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const runtime = this.core.requireAttachment(req.target_id, principalId);
    this.core.policy.requireCapability(runtime.capabilities, 'ui_tree');
    const timeout = req.timeout_ms ?? 5_000;
    const limit = req.limit ?? 20;
    const holder = this.core.acquireTransientHolder(runtime, principalId, NEED.STATIC);
    try {
      const frame = await this.core.waitCurrentStatic(runtime, timeout, signal);
      const framePath =
        req.frame_path && req.frame_path.length > 0
          ? [...req.frame_path]
          : [...(runtime.attachments.get(principalId)?.frame_path ?? ['main'])];
      const context = this.contextFor(runtime.target, frame, framePath);
      const { records, total } = await this.core.stateStore.transaction((tx) => ({
        records: tx.elementMemory.listByContext(context.hash, limit),
        total: tx.elementMemory.countByContext(context.hash),
      }));
      return {
        action: 'list',
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        context: {
          terminal: context.terminal,
          kind: context.kind,
          app: context.app,
          page: context.page,
          frame_path: context.frame_path,
          hash: context.hash,
        },
        items: records.map((record) => ({
          memory_key: record.memory_key,
          role: record.role,
          label: record.label,
          hits: record.hits,
          misses: record.misses ?? 0,
          quarantined: isMemoryQuarantined(record),
          last_failure_at: record.last_failure_at ?? null,
          last_failure_reason: record.last_failure_reason ?? null,
          last_used_at: record.last_used_at,
        })),
        total,
        returned: records.length,
        truncated: total > records.length,
      };
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  /**
   * 跨终端/跨渠道只读查询：不要求目标在线或已 attach，可用于查看 Android ADB /
   * uiautodev / uiautomator2、iOS Appium/uiautodev、HarmonyOS 与浏览器等
   * 全部已持久化记忆。只返回安全元数据（不含候选定位器原文与输入值）。
   */
  async searchStored(opts: {
    kind?: string;
    transport?: string;
    terminal?: string;
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    items: Array<Record<string, unknown>>;
    total: number;
    returned: number;
    truncated: boolean;
    facets: Array<{ kind: string; transport: string | null; terminal: string; count: number }>;
  }> {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 20)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const result = await this.core.stateStore.transaction((tx) => ({
      ...tx.elementMemory.query({
        ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
        ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
        ...(opts.terminal !== undefined ? { terminal: opts.terminal } : {}),
        ...(opts.query !== undefined && opts.query.length > 0 ? { query: opts.query } : {}),
        limit,
        offset,
      }),
      facets: tx.elementMemory.facets(),
    }));
    const items = result.items.map((record) => ({
      memory_key: record.memory_key,
      context_hash: record.context_hash,
      context: {
        terminal: record.context.terminal,
        kind: record.context.kind,
        ...(record.context.transport !== undefined ? { transport: record.context.transport } : {}),
        app: record.context.app,
        page: record.context.page,
        frame_path: record.context.frame_path,
      },
      role: record.role,
      label: record.label,
      hits: record.hits,
      misses: record.misses ?? 0,
      quarantined: isMemoryQuarantined(record),
      created_at: record.created_at,
      last_used_at: record.last_used_at,
      last_failure_at: record.last_failure_at ?? null,
      last_failure_reason: record.last_failure_reason ?? null,
    }));
    return {
      items,
      total: result.total,
      returned: items.length,
      truncated: result.total > offset + items.length,
      facets: result.facets,
    };
  }

  async forgetForAttachment(
    principalId: string,
    req: { target_id: string; memory_key: string; frame_path?: string[]; timeout_ms?: number },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const runtime = this.core.requireAttachment(req.target_id, principalId);
    // Deletion is also a live-target memory operation; require the same
    // observation capability as listing so an attached-but-UI-blind channel
    // cannot mutate shared memory under a capability it does not possess.
    this.core.policy.requireCapability(runtime.capabilities, 'ui_tree');
    const timeout = req.timeout_ms ?? 5_000;
    const holder = this.core.acquireTransientHolder(runtime, principalId, NEED.STATIC);
    try {
      const frame = await this.core.waitCurrentStatic(runtime, timeout, signal);
      const framePath =
        req.frame_path && req.frame_path.length > 0
          ? [...req.frame_path]
          : [...(runtime.attachments.get(principalId)?.frame_path ?? ['main'])];
      const context = this.contextFor(runtime.target, frame, framePath);
      const removed = await this.core.stateStore.transaction((tx) =>
        tx.elementMemory.remove(req.memory_key, context.hash),
      );
      return {
        action: 'forget',
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        memory_key: req.memory_key,
        context_hash: context.hash,
        removed,
      };
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }
}

export function validateMemoryKey(value: unknown, pointer: string): string {
  if (typeof value !== 'string' || !ELEMENT_MEMORY_KEY_PATTERN.test(value)) {
    throw new AutomationError('INVALID_ARGUMENT', 'memory_key 必须是 1..96 位稳定短键', {
      retryable: false,
      details: { pointer, reason: 'memory_key_invalid' },
    });
  }
  return value;
}
