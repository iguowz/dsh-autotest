import { AutomationError, isAutomationError } from '../contracts/errors.js';
import {
  MAX_LIST_LIMIT,
  MAX_PREVIEW_ELEMENTS,
  MAX_PREVIEW_TREE_NODES,
  MAX_TREE_NODES_OUT,
  STATE_SUMMARY_DEFAULT_CHARS,
  MAX_CAPTURE_PIXELS,
} from '../contracts/constants.js';
import type { ElementRef, ElementSummary, FramePath, Locator, SafeTreeNode } from '../contracts/types.js';
import type { DynamicObservation } from './frame-gate.js';
import type { StaticFrameRecord } from './element-resolver.js';
import type { RuntimeCore, TargetRuntime } from './runtime-core.js';
import { NEED } from './runtime-core.js';
import { isAutomationError as isAutoErr } from '../contracts/errors.js';
import { deadlineAfter, remainingMs } from './async.js';
import { validateFramePathInput, validateLocatorRuntime } from './action-params.js';
import { decodeImage, encodeJpeg, resizeDecodedNearest } from './image-codec.js';
import {
  dedupePreviewElements,
  inferActionableLabels,
  previewElementPriority,
  type DedupePreviewElement,
} from './element-preview.js';
import {
  compactElementRef,
  compactElementSummary,
  projectSafeTree,
  searchFrameElements,
  selectStateElementIndices,
  type CompactTreeFilter,
} from './element-lookup.js';
import type { ElementMemoryService } from './element-memory.js';

interface FrameHealth {
  status: 'healthy' | 'degraded' | 'unavailable';
  frame_age_ms: number | null;
  queue_depth: number;
  dropped_frames: number;
  reasons: string[];
}

function argInvalid(message: string, pointer: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details: { pointer } });
}

/**
 * AutoTest 元素可复制定位元数据：只从脱敏安全树节点提取，缺失即不输出。
 * 单一来源避免 state/query/preview 三处投影字段不一致；绝不读取 raw 节点。
 */
function safeElementMetadata(
  safe: SafeTreeNode,
): Pick<ElementSummary, 'resource_id' | 'accessibility_id' | 'dom_id' | 'test_id' | 'xpath' | 'css_path'> {
  const metadata: Pick<
    ElementSummary,
    'resource_id' | 'accessibility_id' | 'dom_id' | 'test_id' | 'xpath' | 'css_path'
  > = {};
  // 标识符与结构路径都可能缺省（旧数据/缺失的适配器输出），逐个条件复制保持诚实省略。
  if (safe.resource_id !== undefined) metadata.resource_id = safe.resource_id;
  if (safe.accessibility_id !== undefined) metadata.accessibility_id = safe.accessibility_id;
  if (safe.dom_id !== undefined) metadata.dom_id = safe.dom_id;
  if (safe.test_id !== undefined) metadata.test_id = safe.test_id;
  if (safe.xpath !== undefined) metadata.xpath = safe.xpath;
  if (safe.css_path !== undefined) metadata.css_path = safe.css_path;
  return metadata;
}

export class ObservationService {
  constructor(
    private readonly core: RuntimeCore,
    private readonly memory?: ElementMemoryService,
  ) {}

  /**
   * Thumbnail re-encoding is the expensive part of repeated previews of one
   * unchanged static frame (UI polling, auto_preview retries). Keep the
   * already-encoded safe artifact per (target, epoch, seq, treeHash) for less
   * than the active-artifact TTL, then rewrite it so its expiry is renewed.
   */
  private readonly thumbCache = new Map<
    string,
    {
      at_mono_ms: number;
      image: { uri: string; media_type: string; width: number; height: number; bytes: number };
    }
  >();
  private static readonly THUMB_CACHE_TTL_MS = 45_000;
  private static readonly THUMB_CACHE_MAX = 128;
  /**
   * 静态帧发布后不可变；同一帧的 state/preview 轮询无需反复重排整棵安全树
   * 生成摘要。缓存最近 32 个帧版本，键包含会话/世代/序号/树哈希防止复用过期内容。
   */
  private readonly frameSummaryCache = new Map<string, { text: string; truncated: boolean }>();
  private static readonly FRAME_SUMMARY_CACHE_MAX = 32;

  private get config() {
    return this.core.config;
  }

  private frameHealth(runtime: TargetRuntime, frameAge: number | null): FrameHealth {
    const stats = runtime.gate.stats();
    const reasons = [...stats.healthReasons];
    if (runtime.consecutiveErrors >= 3) reasons.push('CONSECUTIVE_ERRORS');
    if (!runtime.lastHealth || !runtime.lastHealth.available) {
      // No health probe yet is normal for a new active session; don't fabricate degraded.
    } else if (!runtime.lastHealth.connected) {
      reasons.push('ADAPTER_UNAVAILABLE');
    }
    return {
      status: reasons.length === 0 ? 'healthy' : 'degraded',
      frame_age_ms: frameAge,
      queue_depth: runtime.queueDepth,
      dropped_frames: stats.dropped,
      reasons: [...new Set(reasons)],
    };
  }

  private safeElementSummary(frame: StaticFrameRecord, index: number): ElementSummary {
    const node = frame.nodes[index]!;
    const safe = frame.safeTree.nodes[index]!;
    const ref = frame.refByNodeId.get(node.node_id) ?? '';
    const summary: ElementSummary = {
      ref,
      role: node.role,
      bounds: { ...node.bounds },
      enabled: node.enabled,
      visible: node.visible,
      clickable: node.clickable,
      inputable: node.inputable,
      sensitive: safe.sensitive,
    };
    if (safe.name !== undefined) summary.name = safe.name;
    if (safe.text_masked !== undefined) summary.text = safe.text_masked;
    Object.assign(summary, safeElementMetadata(safe));
    return summary;
  }

  private frameTreeSummary(frame: StaticFrameRecord): { text: string; truncated: boolean } {
    const key = `${frame.sessionId}\u0000${frame.epoch}\u0000${frame.seq}\u0000${frame.treeHash}\u0000${STATE_SUMMARY_DEFAULT_CHARS}`;
    const cached = this.frameSummaryCache.get(key);
    if (cached !== undefined) {
      // 命中的条目移到末尾，形成有界 LRU，避免长期会话中旧帧摘要无限增长。
      this.frameSummaryCache.delete(key);
      this.frameSummaryCache.set(key, cached);
      return cached;
    }
    const summary = this.core.summaryBuilder.frameTreeSummary(frame, STATE_SUMMARY_DEFAULT_CHARS);
    this.frameSummaryCache.set(key, summary);
    if (this.frameSummaryCache.size > ObservationService.FRAME_SUMMARY_CACHE_MAX) {
      const oldest = this.frameSummaryCache.keys().next().value;
      if (oldest !== undefined) this.frameSummaryCache.delete(oldest);
    }
    return summary;
  }

  private async buildStatic(
    runtime: TargetRuntime,
    frame: StaticFrameRecord,
    req: {
      mode?: 'static' | 'dynamic' | 'auto';
      include_image?: boolean;
      include_tree?: boolean;
      max_elements?: number;
      max_tree_nodes?: number;
      compact?: boolean;
      tree_filter?: CompactTreeFilter;
    },
  ): Promise<Record<string, unknown>> {
    const nowMono = this.core.clock.mono_now_ms();
    const age = Math.max(0, nowMono - frame.publishedAtMonoMs);
    const maxElements = req.max_elements ?? 20;
    const maxTreeNodes = req.max_tree_nodes ?? 500;
    const compact = req.compact === true;
    const elements: ElementSummary[] = [];
    const selectedIndices = compact
      ? selectStateElementIndices(frame, maxElements)
      : frame.nodes.slice(0, maxElements).map((_, index) => index);
    for (const index of selectedIndices) {
      elements.push(this.safeElementSummary(frame, index));
    }
    const summary = this.frameTreeSummary(frame);
    const output: Record<string, unknown> = {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      mode: req.mode ?? 'static',
      observation: 'static',
      observation_only: false,
      projection: compact ? 'compact' : 'full',
      valid: true,
      refs_executable: true,
      seq: frame.seq,
      capture_seq: frame.captureSeq,
      published_at_ms: this.core.clock.wall_now_ms() - age,
      frame_age_ms: age,
      tree_hash: frame.treeHash,
      image_artifact: frame.imageArtifact,
      tree_summary: summary.text,
      tree_summary_truncated: summary.truncated,
      elements: compact ? elements.map(compactElementSummary) : elements,
      elements_total: frame.nodes.length,
      elements_truncated: frame.nodes.length > elements.length,
      health: this.frameHealth(runtime, age),
    };
    if (req.include_tree) {
      output.tree = projectSafeTree(frame.safeTree, {
        filter: req.tree_filter ?? 'all',
        maxNodes: Math.min(maxTreeNodes, MAX_TREE_NODES_OUT),
        compact,
        nodes: frame.nodes,
        refByNodeId: frame.refByNodeId,
        treeHash: frame.treeHash,
      });
    }
    if (req.include_image) {
      // 静止帧从已落盘安全图读取；结构稳定的实时可执行快照没有落盘产物，
      // 直接复用同树哈希的实时安全图字节（只在需要内联图片时才读取内存）。
      let bytes: Uint8Array | null = null;
      let mime = frame.imageMime;
      let width = frame.imageWidth;
      let height = frame.imageHeight;
      if (frame.imageArtifact.length > 0) {
        const read = await this.core.artifacts.read(frame.imageArtifact, {
          max_bytes: Math.max(this.config.frame.max_image_bytes * 2, 16 * 1024 * 1024),
        });
        bytes = read.bytes;
      } else {
        const live = runtime.gate.latestLive();
        if (live !== null && (live.treeHash === frame.treeHash || live.treeHash === undefined)) {
          bytes = live.image.data;
          mime = live.image.mime;
          width = live.image.width;
          height = live.image.height;
        }
      }
      if (bytes !== null) {
        const image: Record<string, unknown> = {
          artifact: frame.imageArtifact,
          mime,
          width,
          height,
          bytes: bytes.length,
        };
        if (bytes.length <= this.config.frame.max_inline_image_bytes) {
          // 用共享底层 ArrayBuffer 的 Buffer 视图编码 base64，避免每条
          // auto_state/auto_preview 响应先复制一遍整张安全图。
          image.data_base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
            'base64',
          );
        } else {
          image.inline_omitted_reason = 'budget';
        }
        output.image = image;
      } else {
        const warnings = (output.warnings as string[] | undefined) ?? [];
        warnings.push('image_unavailable');
        output.warnings = warnings;
      }
    }
    return output;
  }

  private dynamicOutput(
    runtime: TargetRuntime,
    dynamic: DynamicObservation,
    req: {
      mode?: 'static' | 'dynamic' | 'auto';
      include_image?: boolean;
      include_tree?: boolean;
      max_tree_nodes?: number;
      compact?: boolean;
      tree_filter?: CompactTreeFilter;
    },
  ): Record<string, unknown> {
    const stats = runtime.gate.stats();
    const summary = this.core.summaryBuilder.stateTreeSummary(null, dynamic, STATE_SUMMARY_DEFAULT_CHARS);
    const output: Record<string, unknown> = {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      mode: req.mode ?? 'dynamic',
      observation: 'dynamic',
      observation_only: true,
      projection: req.compact === true ? 'compact' : 'full',
      valid: false,
      refs_executable: false,
      seq: dynamic.seq,
      capture_seq: dynamic.structureCaptureSeq ?? dynamic.imageCaptureSeq ?? undefined,
      frame_age_ms: null,
      tree_summary: summary.text,
      tree_summary_truncated: summary.truncated,
      image_artifact: null,
      health: this.frameHealth(runtime, null),
    };
    if (dynamic.treeHash !== undefined) output.tree_hash = dynamic.treeHash;
    if (req.include_tree && dynamic.safeTree) {
      const maxNodes = Math.min(req.max_tree_nodes ?? 500, MAX_TREE_NODES_OUT);
      output.tree = projectSafeTree(dynamic.safeTree, {
        filter: req.tree_filter ?? 'all',
        maxNodes,
        compact: req.compact === true,
        treeHash: dynamic.treeHash ?? dynamic.safeTree.tree_hash,
      });
    }
    const warnings: string[] = [];
    if (req.include_image) warnings.push('dynamic_image_unavailable');
    if (warnings.length > 0) output.warnings = warnings;
    // Dynamic observations must never expose refs or executable elements.
    if (stats.dropped > 0) output.dropped_frames = stats.dropped;
    return output;
  }

  private async waitDynamic(
    runtime: TargetRuntime,
    timeout_ms: number,
    signal: AbortSignal,
  ): Promise<DynamicObservation> {
    const deadline = deadlineAfter(this.core.clock, timeout_ms);
    for (;;) {
      if (signal.aborted) throw new AutomationError('CANCELLED', '等待动态观察已取消', { retryable: false });
      const existing = runtime.gate.latestDynamic();
      if (existing) return existing;
      if (runtime.state === 'closed') {
        throw new AutomationError('SESSION_NOT_FOUND', '会话已关闭', {
          details: { reason: 'session_closed' },
        });
      }
      if (runtime.state === 'idle') {
        throw new AutomationError('SESSION_NOT_FOUND', '会话已进入 Idle', {
          details: { reason: 'session_idle' },
        });
      }
      const now = this.core.clock.mono_now_ms();
      if (now >= deadline.mono_deadline_ms) {
        throw new AutomationError('STABILITY_TIMEOUT', '截止前未取得任何观察样本');
      }
      await runtime.gate.waitForChange(runtime.gate.version(), deadline, signal);
    }
  }

  async state(
    principal_id: string,
    req: {
      target_id: string;
      mode?: 'static' | 'dynamic' | 'auto';
      include_image?: boolean;
      include_tree?: boolean;
      max_elements?: number;
      max_tree_nodes?: number;
      compact?: boolean;
      tree_filter?: CompactTreeFilter;
      timeout_ms?: number;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const mode = req.mode ?? 'static';
    if (!['static', 'dynamic', 'auto'].includes(mode)) argInvalid('mode 非法', '/mode');
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600_000)
      argInvalid('timeout_ms 必须为 100..600000', '/timeout_ms');
    const maxElements = req.max_elements ?? 20;
    if (!Number.isInteger(maxElements) || maxElements < 1 || maxElements > MAX_LIST_LIMIT)
      argInvalid('max_elements 越界', '/max_elements');
    const maxTree = req.max_tree_nodes ?? 500;
    if (!Number.isInteger(maxTree) || maxTree < 1 || maxTree > 2000)
      argInvalid('max_tree_nodes 越界', '/max_tree_nodes');
    if (req.compact !== undefined && typeof req.compact !== 'boolean')
      argInvalid('compact 必须为布尔值', '/compact');
    if (
      req.tree_filter !== undefined &&
      !['all', 'visible', 'actionable', 'editable'].includes(req.tree_filter)
    ) {
      argInvalid('tree_filter 必须为 all/visible/actionable/editable', '/tree_filter');
    }
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    const need =
      mode === 'dynamic' ? NEED.DYNAMIC : mode === 'auto' ? NEED.STATIC | NEED.DYNAMIC : NEED.STATIC;
    const holder = this.core.acquireTransientHolder(runtime, principal_id, need);
    try {
      if (mode === 'dynamic') {
        const dynamic = await this.waitDynamic(runtime, timeout, signal);
        return this.dynamicOutput(runtime, dynamic, req);
      }
      if (mode === 'auto') return await this.stateAuto(runtime, req, timeout, signal);
      const deadline = this.core.clock.mono_now_ms() + timeout;
      for (;;) {
        const remaining = deadline - this.core.clock.mono_now_ms();
        if (remaining <= 0) {
          throw runtime.gate.currentExecutableFrame()
            ? new AutomationError('FRAME_STALE', '静止帧在提交前失效', { retryable: true })
            : new AutomationError('STABILITY_TIMEOUT', '截止前未出现有效静止帧');
        }
        // 静态观察优先当前静止帧；视频/动画页面像素持续变化但元素结构稳定时，
        // 使用同一套可执行快照（已签发的 ref 可被动作/查询使用），避免空等
        // 静默窗口直到 STABILITY_TIMEOUT。
        const frame = await this.core.waitExecutableFrame(runtime, remaining, signal);
        const output = await this.buildStatic(runtime, frame, req);
        if (runtime.gate.isExecutableFrameCurrent(frame) && runtime.state === 'active') return output;
        if (this.core.clock.mono_now_ms() >= deadline) {
          throw new AutomationError('FRAME_STALE', '静止帧在提交前失效', { retryable: true });
        }
      }
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  private async stateAuto(
    runtime: TargetRuntime,
    req: {
      include_image?: boolean;
      include_tree?: boolean;
      max_elements?: number;
      max_tree_nodes?: number;
      compact?: boolean;
      tree_filter?: CompactTreeFilter;
      mode?: 'static' | 'dynamic' | 'auto';
    },
    timeout: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const deadline = deadlineAfter(this.core.clock, timeout);
    for (;;) {
      if (signal.aborted) throw new AutomationError('CANCELLED', '等待界面观察已取消', { retryable: false });
      if (runtime.state !== 'active') {
        throw new AutomationError(
          'SESSION_NOT_FOUND',
          runtime.state === 'idle' ? '会话已进入 Idle' : '会话已关闭',
          {
            details: { reason: runtime.state === 'idle' ? 'session_idle' : 'session_closed' },
          },
        );
      }
      const current = runtime.gate.currentStatic();
      if (current) {
        const output = await this.buildStatic(runtime, current, { ...req, mode: 'auto' });
        if (runtime.gate.currentStatic() === current && runtime.state === 'active') return output;
        continue;
      }
      // 像素仍在变化但元素结构稳定的实时可执行快照：返回带 ref 的结构化观察，
      // 而不是只读动态摘要（动态档无法执行元素动作）。仅在实际检测到画面/结构
      // 变化时启用，未通过配对证明的静止画面仍沿用 dynamic 回退语义。
      if (runtime.gate.prefersFastStructure()) {
        const executable = runtime.gate.currentExecutableFrame();
        if (executable !== null) {
          const output = await this.buildStatic(runtime, executable, { ...req, mode: 'auto' });
          if (runtime.gate.isExecutableFrameCurrent(executable) && runtime.state === 'active') {
            return output;
          }
          continue;
        }
      }
      const dynamic = runtime.gate.latestDynamic();
      if (dynamic) return this.dynamicOutput(runtime, dynamic, { ...req, mode: 'auto' });
      if (this.core.clock.mono_now_ms() >= deadline.mono_deadline_ms) {
        throw new AutomationError('STABILITY_TIMEOUT', '截止前未取得任何观察样本');
      }
      await runtime.gate.waitForChange(runtime.gate.version(), deadline, signal);
    }
  }

  async waitStable(
    principal_id: string,
    req: { target_id: string; quiet_ms?: number; timeout_ms?: number },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const quiet = req.quiet_ms ?? this.config.frame.static_quiet_ms;
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(quiet) || quiet < 0 || quiet > 10_000) argInvalid('quiet_ms 越界', '/quiet_ms');
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600_000)
      argInvalid('timeout_ms 越界', '/timeout_ms');
    if (quiet > timeout) argInvalid('quiet_ms 必须不大于 timeout_ms', '/quiet_ms');
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.STATIC);
    const started = this.core.clock.mono_now_ms();
    try {
      const deadline = started + timeout;
      for (;;) {
        if (signal.aborted) {
          throw new AutomationError('CANCELLED', '等待界面稳定已取消', { retryable: false });
        }
        if (runtime.state !== 'active') {
          throw new AutomationError(
            'SESSION_NOT_FOUND',
            runtime.state === 'idle' ? '会话已进入 Idle' : '会话已关闭',
            {
              details: { reason: runtime.state === 'idle' ? 'session_idle' : 'session_closed' },
            },
          );
        }
        const nowMono = this.core.clock.mono_now_ms();
        const frame = runtime.gate.currentStatic();
        if (frame !== null) {
          const remainingQuiet = frame.stableSinceMonoMs + quiet - nowMono;
          if (remainingQuiet <= 0) return this.stableResult(runtime, frame, quiet, started, false);
          if (nowMono >= deadline) {
            throw new AutomationError('STABILITY_TIMEOUT', '在截止前未满足静止等待条件');
          }
          await runtime.gate.waitForChange(
            runtime.gate.version(),
            { mono_deadline_ms: Math.min(deadline, nowMono + remainingQuiet) },
            signal,
          );
          continue;
        }
        // 无静止帧但元素结构稳定（视频/动画：像素持续变化、控件树不变）：
        // 等待请求的静默时长后按可执行快照收敛，避免必然的 STABILITY_TIMEOUT。
        const executable = runtime.gate.currentExecutableFrame();
        if (executable !== null && nowMono - started >= quiet) {
          return this.stableResult(runtime, executable, quiet, started, true);
        }
        if (nowMono >= deadline) {
          if (runtime.gate.lastStatic() !== null) {
            throw new AutomationError('FRAME_STALE', '静止帧在提交前失效', {
              retryable: true,
              details: { reason: 'invalidated_before_commit' },
            });
          }
          throw new AutomationError('STABILITY_TIMEOUT', '在截止前未出现有效静止帧');
        }
        const wake = executable !== null ? Math.min(deadline, started + quiet) : deadline;
        await runtime.gate.waitForChange(
          runtime.gate.version(),
          { mono_deadline_ms: Math.max(nowMono + 1, wake) },
          signal,
        );
      }
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  /** 组装 waitStable 的统一结果；structureStable=true 表示来自结构稳定的实时快照。 */
  private stableResult(
    runtime: TargetRuntime,
    frame: StaticFrameRecord,
    quiet: number,
    started: number,
    structureStable: boolean,
  ): Record<string, unknown> {
    const nowMono = this.core.clock.mono_now_ms();
    const elapsed = Math.max(0, nowMono - started);
    const age = Math.max(0, nowMono - frame.publishedAtMonoMs);
    const result: Record<string, unknown> = {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      stable: true,
      seq: frame.seq,
      capture_seq: frame.captureSeq,
      tree_hash: frame.treeHash,
      published_at_ms: this.core.clock.wall_now_ms() - age,
      frame_age_ms: age,
      quiet_ms: quiet,
      elapsed_ms: elapsed,
    };
    if (structureStable) result.structure_stable = true;
    return result;
  }

  async query(
    principal_id: string,
    req: {
      target_id: string;
      by: Locator;
      frame_path?: string[];
      within?: string;
      limit?: number;
      timeout_ms?: number;
      compact?: boolean;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const by = validateLocatorRuntime(req.by, '/by');
    if (by.type === 'point') argInvalid('auto_query 不接受 point 定位器', '/by/type');
    const framePath = validateFramePathInput(req.frame_path);
    const limit = req.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) argInvalid('limit 越界', '/limit');
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600_000)
      argInvalid('timeout_ms 越界', '/timeout_ms');
    if (req.compact !== undefined && typeof req.compact !== 'boolean')
      argInvalid('compact 必须为布尔值', '/compact');
    const compact = req.compact === true;
    if (
      req.within !== undefined &&
      (typeof req.within !== 'string' || req.within.length < 1 || req.within.length > 64)
    ) {
      argInvalid('within 必须是 ref 字符串', '/within');
    }
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    this.core.policy.requireCapability(runtime.capabilities, 'ui_tree');
    if (
      (by.type === 'css' || by.type === 'xpath') &&
      (runtime.target.kind === 'android' ||
        runtime.target.kind === 'ios' ||
        runtime.target.kind === 'harmony')
    ) {
      throw new AutomationError('CAPABILITY_UNSUPPORTED', '当前通道不支持该定位器类型', {
        retryable: false,
        details: { capability: by.type === 'css' ? 'ui_tree' : 'ui_tree', reason: 'locator_unsupported' },
      });
    }
    // Old/absent refs are immediately stale; never wait for a future frame to
    // validate a ref that was issued by an invalidated frame.
    if ((by.type === 'ref' || req.within !== undefined) && runtime.gate.currentExecutableFrame() === null) {
      throw new AutomationError('STALE_REF', 'ref 不属于当前有效静止帧', {
        retryable: true,
        details: { reason: 'ref_not_current' },
      });
    }
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.STATIC);
    const started = this.core.clock.mono_now_ms();
    const deadline = started + timeout;
    // ref/within 绑定的是某一帧，帧变化后必然 stale；只有普通定位器才值得等新帧。
    const waitForMatch = by.type !== 'ref' && req.within === undefined;
    let attempts = 0;
    let emptySnapshot: { frame: StaticFrameRecord; path: string[]; total: number } | null = null;
    const resultOf = (
      frame: StaticFrameRecord,
      selectedFramePath: string[],
      match: ReturnType<RuntimeCore['resolver']['match']>,
      timedOut: boolean,
    ): Record<string, unknown> => {
      const fullElements: ElementRef[] = match.matches
        .slice(0, limit)
        .map((ctx) => this.core.resolver.toElementRef(frame, ctx));
      const elements = compact ? fullElements.map(compactElementRef) : fullElements;
      const total = match.total;
      return {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        projection: compact ? 'compact' : 'full',
        frame_seq: frame.seq,
        tree_hash: frame.treeHash,
        frame_path: [...selectedFramePath],
        elements,
        total,
        returned: elements.length,
        truncated: total > elements.length,
        omitted: total - elements.length,
        elapsed_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
        waited_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
        attempts,
        timed_out: timedOut,
      };
    };
    try {
      for (;;) {
        const now = this.core.clock.mono_now_ms();
        if (now >= deadline) {
          if (emptySnapshot !== null) {
            return resultOf(
              emptySnapshot.frame,
              emptySnapshot.path,
              { matches: [], total: emptySnapshot.total },
              true,
            );
          }
          throw new AutomationError('FRAME_STALE', '查询截止前静止帧失效', { retryable: true });
        }
        let frame: StaticFrameRecord;
        try {
          frame = await this.core.waitExecutableFrame(runtime, deadline - now, signal);
        } catch (error) {
          if (
            isAutomationError(error) &&
            (error.safe.code === 'FRAME_STALE' || error.safe.code === 'STABILITY_TIMEOUT')
          ) {
            const late = this.core.clock.mono_now_ms() >= deadline;
            if (emptySnapshot !== null && late) {
              return resultOf(
                emptySnapshot.frame,
                emptySnapshot.path,
                { matches: [], total: emptySnapshot.total },
                true,
              );
            }
            if (!late) {
              // 查询期间帧暂时失效不是最终结果；等到下一个帧变化/短轮询后重新匹配。
              await runtime.gate.waitForChange(
                runtime.gate.version(),
                { mono_deadline_ms: Math.min(deadline, this.core.clock.mono_now_ms() + 100) },
                signal,
              );
              continue;
            }
          }
          throw error;
        }
        attempts += 1;
        const selectedFramePath =
          framePath && framePath.length > 0
            ? framePath
            : this.currentContextFramePath(runtime, principal_id, framePath);
        const rawMatch = this.core.resolver.match(frame, {
          by,
          frame_path: selectedFramePath,
          ...(req.within !== undefined ? { within: req.within } : {}),
          explicitFramePath: framePath !== undefined,
        });
        if (rawMatch.error) {
          if (rawMatch.error.code === 'STALE_REF') {
            // A by.ref/within pointing at an old frame is immediately stale; do not retry against another frame.
            throw new AutomationError('STALE_REF', 'ref 不属于当前有效静止帧', {
              details: { reason: rawMatch.error.reason },
            });
          }
          if (rawMatch.error.code === 'INVALID_ARGUMENT') argInvalid('定位器参数非法', '/by');
          throw new AutomationError(rawMatch.error.code, '当前快照无法执行该查询', {
            details: { reason: rawMatch.error.reason },
          });
        }
        // 实时可执行帧只为连续稳定元素签发 ref；新出现/内容变化的元素暂未
        // 入 ref 表，查询不能返回不可回放的临时 ref，只观察已签发项。
        const backedMatches = rawMatch.matches.filter(
          (ctx) => frame.refByNodeId.get(ctx.node.node_id) === ctx.ref,
        );
        const match =
          backedMatches.length === rawMatch.matches.length
            ? rawMatch
            : { matches: backedMatches, total: backedMatches.length };
        if (!runtime.gate.isExecutableFrameCurrent(frame)) {
          if (by.type === 'ref' || req.within !== undefined) {
            throw new AutomationError('STALE_REF', '查询提交前静止帧已失效', {
              details: { reason: 'frame_invalidated_before_commit' },
            });
          }
          if (this.core.clock.mono_now_ms() >= deadline) {
            if (emptySnapshot !== null) {
              return resultOf(
                emptySnapshot.frame,
                emptySnapshot.path,
                { matches: [], total: emptySnapshot.total },
                true,
              );
            }
            throw new AutomationError('FRAME_STALE', '查询提交前静止帧失效', { retryable: true });
          }
          continue;
        }
        if (match.total === 0 && waitForMatch) {
          emptySnapshot = { frame, path: [...selectedFramePath], total: 0 };
          const waitNow = this.core.clock.mono_now_ms();
          if (waitNow >= deadline) return resultOf(frame, selectedFramePath, match, true);
          // 发现新帧就立即重试；界面静止时每 100ms 重试一次，避免忙等也避免无限等。
          await runtime.gate.waitForChange(
            runtime.gate.version(),
            { mono_deadline_ms: Math.min(deadline, waitNow + 100) },
            signal,
          );
          continue;
        }
        return resultOf(frame, selectedFramePath, match, false);
      }
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  private currentContextFramePath(
    runtime: TargetRuntime,
    principal_id: string,
    explicit?: string[],
  ): string[] {
    if (explicit && explicit.length > 0) return [...explicit];
    return [...(runtime.attachments.get(principal_id)?.frame_path ?? ['main'])];
  }

  /**
   * AI 友好的精简元素查找：在完整安全树（而非前 N 个摘要）中按关键词/角色/
   * 可操作性过滤，确定性评分排序后只返回少量紧凑候选。仍然签发当前静止帧
   * 的 ref，但默认不返回 xpath/css/大树，减少模型上下文占用；找不到时与
   * query 一样有界等待后续帧。需要语义兜底时由调用方使用 auto_summarize。
   */
  async findElements(
    principal_id: string,
    req: {
      target_id: string;
      query?: string;
      role?: string;
      actionable_only?: boolean;
      include_hidden?: boolean;
      frame_path?: string[];
      limit?: number;
      timeout_ms?: number;
      include_memory_hints?: boolean;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (req.query !== undefined && (typeof req.query !== 'string' || req.query.length > 256))
      argInvalid('query 必须为不超过 256 字符的字符串', '/query');
    if (
      req.role !== undefined &&
      (typeof req.role !== 'string' || req.role.length < 1 || req.role.length > 64)
    )
      argInvalid('role 必须为 1..64 字符', '/role');
    if (req.actionable_only !== undefined && typeof req.actionable_only !== 'boolean')
      argInvalid('actionable_only 必须为布尔值', '/actionable_only');
    if (req.include_hidden !== undefined && typeof req.include_hidden !== 'boolean')
      argInvalid('include_hidden 必须为布尔值', '/include_hidden');
    if (req.include_memory_hints !== undefined && typeof req.include_memory_hints !== 'boolean')
      argInvalid('include_memory_hints 必须为布尔值', '/include_memory_hints');
    const framePath = validateFramePathInput(req.frame_path);
    const limit = req.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) argInvalid('limit 越界', '/limit');
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600_000)
      argInvalid('timeout_ms 越界', '/timeout_ms');
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    this.core.policy.requireCapability(runtime.capabilities, 'ui_tree');
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.STATIC);
    const started = this.core.clock.mono_now_ms();
    const deadline = started + timeout;
    let attempts = 0;
    let lastFrame: StaticFrameRecord | null = null;
    let lastPath: string[] = ['main'];
    let lastTotal = 0;
    let lastEligible = 0;
    try {
      for (;;) {
        const now = this.core.clock.mono_now_ms();
        if (now >= deadline) {
          if (lastFrame !== null) {
            return {
              target_id: runtime.target.target_id,
              session_id: runtime.sessionId,
              epoch: runtime.epoch,
              projection: 'compact',
              frame_path: [...lastPath],
              frame_seq: lastFrame.seq,
              tree_hash: lastFrame.treeHash,
              elements: [],
              total: lastTotal,
              eligible: lastEligible,
              returned: 0,
              truncated: lastTotal > 0,
              omitted: lastTotal,
              elapsed_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
              waited_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
              attempts,
              timed_out: true,
              source: 'deterministic',
            };
          }
          throw new AutomationError('STABILITY_TIMEOUT', '查找截止前未取得有效静止帧', {
            retryable: true,
          });
        }
        let frame: StaticFrameRecord;
        try {
          frame = await this.core.waitExecutableFrame(runtime, deadline - now, signal);
        } catch (error) {
          if (
            isAutomationError(error) &&
            (error.safe.code === 'FRAME_STALE' || error.safe.code === 'STABILITY_TIMEOUT')
          ) {
            if (lastFrame !== null && this.core.clock.mono_now_ms() >= deadline) continue;
            if (this.core.clock.mono_now_ms() >= deadline) throw error;
            await runtime.gate.waitForChange(
              runtime.gate.version(),
              { mono_deadline_ms: Math.min(deadline, this.core.clock.mono_now_ms() + 100) },
              signal,
            );
            continue;
          }
          throw error;
        }
        attempts += 1;
        if (!runtime.gate.isExecutableFrameCurrent(frame)) {
          if (this.core.clock.mono_now_ms() >= deadline && lastFrame !== null) continue;
          await runtime.gate.waitForChange(
            runtime.gate.version(),
            { mono_deadline_ms: Math.min(deadline, this.core.clock.mono_now_ms() + 100) },
            signal,
          );
          continue;
        }
        const selectedFramePath =
          framePath !== undefined && framePath.length > 0
            ? framePath
            : this.currentContextFramePath(runtime, principal_id, framePath);
        const search = searchFrameElements(frame, {
          ...(req.query !== undefined ? { query: req.query } : {}),
          ...(req.role !== undefined ? { role: req.role } : {}),
          ...(req.actionable_only === true ? { actionable_only: true } : {}),
          ...(req.include_hidden === true ? { include_hidden: true } : {}),
          // 读取始终绑定有效 frame 上下文：显式 frame_path 优先，其次沿用
          // switch_context 记录的当前 frame。此前仅在显式传入时过滤，切换
          // 到 iframe 后无参数查找仍会混入外层元素，并使返回的 frame_path
          // 与实际检索范围不一致。
          frame_path: selectedFramePath,
        });
        lastFrame = frame;
        lastPath = [...selectedFramePath];
        lastTotal = search.total;
        lastEligible = search.eligible;
        if (search.total === 0) {
          const waitNow = this.core.clock.mono_now_ms();
          if (waitNow >= deadline) continue;
          await runtime.gate.waitForChange(
            runtime.gate.version(),
            { mono_deadline_ms: Math.min(deadline, waitNow + 100) },
            signal,
          );
          continue;
        }
        const selectedHits = search.hits.slice(0, limit);
        let hints = new Map<string, string[]>();
        if (req.include_memory_hints !== false && this.memory !== undefined) {
          try {
            hints = await this.memory.hintsForFrame(
              runtime.target,
              frame,
              selectedFramePath,
              new Set(
                selectedHits
                  .map((hit) => frame.nodes[hit.index]?.node_id)
                  .filter((nodeId): nodeId is string => nodeId !== undefined),
              ),
            );
          } catch {
            // 记忆提示是查找增强，读记忆失败不能阻断确定性元素查询。
            hints = new Map();
          }
        }
        const elements = selectedHits.map((hit) => {
          const nodeId = frame.nodes[hit.index]?.node_id;
          const memoryKeyList = nodeId !== undefined ? (hints.get(nodeId) ?? []) : [];
          return {
            ...compactElementSummary(hit.summary),
            ...(memoryKeyList.length > 0 ? { memory_keys: memoryKeyList } : {}),
            score: hit.score,
            why: hit.why,
          };
        });
        return {
          target_id: runtime.target.target_id,
          session_id: runtime.sessionId,
          epoch: runtime.epoch,
          projection: 'compact',
          frame_path: [...selectedFramePath],
          frame_seq: frame.seq,
          tree_hash: frame.treeHash,
          elements,
          total: search.total,
          eligible: search.eligible,
          returned: elements.length,
          truncated: search.total > elements.length,
          omitted: Math.max(0, search.total - elements.length),
          elapsed_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
          waited_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
          attempts,
          timed_out: false,
          source: 'deterministic',
        };
      }
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  async preview(
    principal_id: string,
    req: {
      target_id: string;
      mode?: 'thumb' | 'full';
      include_tree?: boolean;
      frame_path?: string[];
      max_elements?: number;
      timeout_ms?: number;
      /**
       * 详情页全量预览内部标记：允许 max_elements 超过 MCP 工具的 100 项上限，
       * 供 Explorer 拉取完整界面元素列表；外部工具调用不传，仍按 100 校验。
       */
      full_element_list?: boolean;
      /**
       * When false, return the currently valid static frame or the last cached
       * static frame immediately instead of blocking for a stability window.
       * Explorer's high-frequency refresh uses this so one unstable target
       * cannot stall every other thumbnail in the same poll.
       */
      wait_for_static?: boolean;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const mode = req.mode ?? 'thumb';
    if (mode !== 'thumb' && mode !== 'full') argInvalid('mode 非法', '/mode');
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 60_000)
      argInvalid('timeout_ms 越界', '/timeout_ms');
    const maxElements = req.max_elements ?? 20;
    const maxElementsLimit = req.full_element_list === true ? MAX_PREVIEW_ELEMENTS : MAX_LIST_LIMIT;
    if (!Number.isInteger(maxElements) || maxElements < 1 || maxElements > maxElementsLimit)
      argInvalid('max_elements 越界', '/max_elements');
    const explicitPath = validateFramePathInput(req.frame_path);
    const target = await this.core.resolveTarget(
      req.target_id,
      principal_id,
      signal,
      Math.min(timeout, 10_000),
    );
    const deadline = this.core.clock.mono_now_ms() + timeout;
    const openCtx = this.core.opCtx(
      principal_id,
      Math.max(100, remainingMs(this.core.clock, { mono_deadline_ms: deadline })),
      signal,
      {
        target_id: target.target_id,
      },
    );
    let acquired;
    try {
      acquired = await this.core.acquirePreviewRuntime(target, principal_id, openCtx.ctx);
    } finally {
      openCtx.dispose();
    }
    const runtime = acquired.runtime;
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.PREVIEW | NEED.STATIC);
    try {
      const waitForStatic = req.wait_for_static !== false;
      let frame: StaticFrameRecord | null = null;
      let stale = false;
      let staleReason: string | undefined;
      if (waitForStatic) {
        // 静态页面优先等静止帧（保持 static 档语义与既有测试预期）；只有
        // 像素确实在运动（prefersFastStructure）且元素结构已稳定时才提前
        // 用可执行实时快照返回，避免视频/动画页必然空等到 STABILITY_TIMEOUT。
        for (;;) {
          if (signal.aborted) {
            throw new AutomationError('CANCELLED', '预览等待已取消', { retryable: false });
          }
          if (runtime.state !== 'active') {
            throw new AutomationError(
              'SESSION_NOT_FOUND',
              runtime.state === 'idle' ? '会话已进入 Idle' : '会话已关闭',
              {
                details: { reason: runtime.state === 'idle' ? 'session_idle' : 'session_closed' },
              },
            );
          }
          const currentStatic = runtime.gate.currentStatic();
          if (currentStatic !== null) {
            frame = currentStatic;
            break;
          }
          const executable = runtime.gate.currentExecutableFrame();
          if (executable !== null && runtime.gate.prefersFastStructure()) {
            frame = executable;
            break;
          }
          const nowForWait = this.core.clock.mono_now_ms();
          if (nowForWait >= deadline) {
            const last = runtime.gate.lastStatic();
            if (last !== null) {
              frame = last.frame;
              stale = true;
              staleReason = last.stale_reason;
              break;
            }
            if (executable !== null) {
              frame = executable;
              break;
            }
            throw new AutomationError('STABILITY_TIMEOUT', '在截止前未出现有效静止帧', {
              retryable: true,
            });
          }
          await runtime.gate.waitForChange(runtime.gate.version(), { mono_deadline_ms: deadline }, signal);
        }
      } else {
        // Fast path for Explorer refresh: never wait for a quiet window.
        const current = runtime.gate.currentStatic();
        if (current !== null) {
          frame = current;
        } else {
          const last = runtime.gate.lastStatic();
          if (!last) {
            throw new AutomationError('STABILITY_TIMEOUT', '预览尚无可用静止帧', {
              retryable: true,
              details: { reason: 'no_static_frame' },
            });
          }
          frame = last.frame;
          stale = true;
          staleReason = last.stale_reason;
        }
      }
      const nowMono = this.core.clock.mono_now_ms();
      if (!stale && !runtime.gate.isExecutableFrameCurrent(frame)) {
        const last = runtime.gate.lastStatic();
        if (last) {
          frame = last.frame;
          stale = true;
          staleReason = last.stale_reason;
        } else {
          const fallbackExecutable = runtime.gate.currentExecutableFrame();
          if (fallbackExecutable !== null && !waitForStatic) {
            frame = fallbackExecutable;
          } else if (waitForStatic) {
            frame = await this.core.waitExecutableFrame(runtime, Math.max(1, deadline - nowMono), signal);
          } else {
            throw new AutomationError('STABILITY_TIMEOUT', '预览尚无可用静止帧', {
              retryable: true,
              details: { reason: 'no_static_frame' },
            });
          }
        }
      }
      const staleFrame: StaticFrameRecord = frame;
      const live = !stale && runtime.gate.isExecutableFrameCurrent(staleFrame);
      // 未显式指定 frame_path 时沿用附件当前上下文（switch_context 切换的
      // iframe），与 query/findElements/assert 保持一致，而不是固定 main。
      const attachedFramePath = runtime.attachments.get(principal_id)?.frame_path ?? ['main'];
      const framePath: FramePath =
        explicitPath && explicitPath.length > 0 ? explicitPath : [...attachedFramePath];
      const framePathKey = framePath.length === 1 ? (framePath[0] ?? '') : framePath.join('\u0000');
      const indices: number[] = [];
      for (let i = 0; i < staleFrame.nodes.length; i += 1) {
        const nodePath = staleFrame.nodes[i]!.frame_path;
        const nodePathKey = nodePath.length === 1 ? (nodePath[0] ?? '') : nodePath.join('\u0000');
        if (nodePathKey === framePathKey) indices.push(i);
      }
      // 只在确实需要图片字节时读产物：缩略图缓存命中（同一静止帧高频刷新）
      // 直接复用已编码 thumb，跳过整张安全图的磁盘读取，否则 5 fps 刷新会被
      // 每次数百 KB 的读盘与解码拖慢。
      let safeImageRead: { bytes: Uint8Array } | null = null;
      const readSafeImage = async (): Promise<Uint8Array> => {
        if (safeImageRead === null) {
          if (staleFrame.imageArtifact.length > 0) {
            safeImageRead = await this.core.artifacts.read(staleFrame.imageArtifact, {
              max_bytes: Math.max(this.config.frame.max_image_bytes * 2, 16 * 1024 * 1024),
            });
          } else {
            // 结构稳定的实时可执行快照没有落盘静止图：复用同树哈希的实时安全图字节。
            const liveFrame = runtime.gate.latestLive();
            if (
              liveFrame === null ||
              (liveFrame.treeHash !== undefined && liveFrame.treeHash !== staleFrame.treeHash)
            ) {
              throw new AutomationError('FRAME_STALE', '实时预览安全图已更新', {
                retryable: true,
                details: { reason: 'live_image_unavailable' },
              });
            }
            safeImageRead = { bytes: liveFrame.image.data };
          }
        }
        return safeImageRead.bytes;
      };
      let imageInfo: { uri: string; media_type: string; width: number; height: number; bytes: number };
      if (mode === 'thumb') {
        const nowMonoForThumb = this.core.clock.mono_now_ms();
        const thumbKey = `${runtime.target.target_id}\u0000${runtime.epoch}\u0000${staleFrame.seq}\u0000${staleFrame.treeHash}`;
        const cachedThumb = this.thumbCache.get(thumbKey);
        if (cachedThumb && nowMonoForThumb - cachedThumb.at_mono_ms < ObservationService.THUMB_CACHE_TTL_MS) {
          // Same frame and the safe artifact is still within its active TTL: reuse it.
          imageInfo = cachedThumb.image;
        } else {
          const decoded = decodeImage(await readSafeImage(), { maxPixels: MAX_CAPTURE_PIXELS });
          // decodeImage returns a fresh buffer used only for this thumbnail;
          // allow in-place reuse when the screenshot is already <=512px.
          const resized = resizeDecodedNearest(decoded.rgba, decoded.width, decoded.height, 512, {
            in_place: true,
          });
          const encoded = encodeJpeg(resized.rgba, resized.width, resized.height, 85);
          const stored = await this.core.artifacts.putSafe({
            scope: 'preview',
            media_type: 'image/jpeg',
            bytes: encoded,
            name: 'thumb.jpg',
            target_key: runtime.target.target_id,
            epoch: runtime.epoch,
            seq: staleFrame.seq,
            meta: { stale: !live, tree_hash: staleFrame.treeHash },
          });
          imageInfo = {
            uri: stored.uri,
            media_type: 'image/jpeg',
            width: resized.width,
            height: resized.height,
            bytes: encoded.length,
          };
          // Refresh near the artifact's active TTL so a long-lived unchanged
          // frame is rewritten before cleanup can evict its thumbnail.
          this.thumbCache.delete(thumbKey);
          this.thumbCache.set(thumbKey, { at_mono_ms: nowMonoForThumb, image: imageInfo });
          while (this.thumbCache.size > ObservationService.THUMB_CACHE_MAX) {
            const oldest = this.thumbCache.keys().next().value;
            if (oldest === undefined) break;
            this.thumbCache.delete(oldest);
          }
        }
      } else {
        // full 模式只把已落盘安全帧的 URI/尺寸/字节数交给预览视图；字节数
        // 随帧记录保留，避免每次 Explorer 详情刷新都整帧读盘和校验分配内存。
        if (staleFrame.imageArtifact.length > 0) {
          // 仍做一次轻量 lstat 存在性检查（不读内容）；产物已过期/被删时走
          // readSafeImage 的既有错误路径，避免返回悬空 URI。
          if (this.core.artifacts.exists !== undefined) {
            const present = await this.core.artifacts.exists(staleFrame.imageArtifact);
            if (!present) await readSafeImage();
          }
          imageInfo = {
            uri: staleFrame.imageArtifact,
            media_type: staleFrame.imageMime,
            width: staleFrame.imageWidth,
            height: staleFrame.imageHeight,
            bytes: staleFrame.imageBytes,
          };
        } else {
          // 实时可执行快照：按需落一份预览产物供 URI 访问（不每帧写盘）。
          const bytes = await readSafeImage();
          const liveFrame = runtime.gate.latestLive();
          const mime = liveFrame?.image.mime ?? staleFrame.imageMime;
          const stored = await this.core.artifacts.putSafe({
            scope: 'preview',
            media_type: mime,
            bytes,
            name: mime === 'image/png' ? 'live-full.png' : 'live-full.jpg',
            target_key: runtime.target.target_id,
            epoch: runtime.epoch,
            seq: staleFrame.seq,
            meta: { tree_hash: staleFrame.treeHash },
          });
          imageInfo = {
            uri: stored.uri,
            media_type: mime,
            width: staleFrame.imageWidth,
            height: staleFrame.imageHeight,
            bytes: bytes.length,
          };
        }
      }
      const age = Math.max(0, nowMono - staleFrame.publishedAtMonoMs);
      const summary = this.core.summaryBuilder.treeSummary(staleFrame.safeTree);
      // The Explorer panel's fixed element budget must not be consumed by
      // unlabeled layout containers that precede the actual controls in the
      // raw tree (real Android lists put the search box after all note rows).
      // Surface actionable/labeled nodes first, then fill remaining slots in
      // document order; within each tier keep the original tree order.
      // 可点击容器没有自身标签时，从子节点文字合成展示标签；在排序前计算，
      // 让带文案的可点击容器也进入最优先展示层级。
      // 直接复用安全树节点（text_masked 由 inferActionableLabels 读取），
      // 避免每次预览投影都为 2000 个节点重建一份中间数组。
      const inferredLabels = inferActionableLabels(staleFrame.safeTree.nodes);
      const priorityOf = (index: number): number => {
        const node = staleFrame.nodes[index]!;
        const safe = staleFrame.safeTree.nodes[index]!;
        const labeled =
          (safe.name !== undefined && safe.name.length > 0 && safe.name !== '—') ||
          (safe.text_masked !== undefined &&
            safe.text_masked.length > 0 &&
            safe.text_masked !== '[REDACTED]') ||
          inferredLabels.has(index);
        return previewElementPriority({
          visible: node.visible,
          hasArea: node.bounds.w > 0 && node.bounds.h > 0,
          clickable: node.clickable,
          inputable: node.inputable,
          labeled,
          sensitive: safe.sensitive,
        });
      };
      // 预览元素排序与状态摘要同理：为每个候选只计算一次展示优先级，
      // 避免同一节点的安全树读取和标签归一化在比较器中重复执行。
      // 先按可见/可交互/带标签排序，再移除位置大小完全相同的重复元素
      //（保留有标签或更具体的代表），最后截取展示上限；截断计数按去重后计算。
      const candidates: Array<DedupePreviewElement & { index: number }> = indices
        .map((index) => ({ index, priority: priorityOf(index) }))
        .sort((left, right) => left.priority - right.priority || left.index - right.index)
        .map((entry) => {
          const index = entry.index;
          const node = staleFrame.nodes[index]!;
          const safe = staleFrame.safeTree.nodes[index]!;
          const descriptor: DedupePreviewElement & { index: number } = {
            index,
            bounds: node.bounds,
            role: node.role,
            clickable: node.clickable,
            inputable: node.inputable,
            sensitive: safe.sensitive,
          };
          if (safe.name !== undefined) descriptor.name = safe.name;
          if (safe.text_masked !== undefined) descriptor.text = safe.text_masked;
          const inferred = inferredLabels.get(index);
          if (safe.name === undefined && safe.text_masked === undefined && inferred !== undefined) {
            descriptor.name = inferred;
          }
          if (safe.xpath !== undefined) descriptor.xpath = safe.xpath;
          if (safe.css_path !== undefined) descriptor.css_path = safe.css_path;
          if (safe.depth !== undefined) descriptor.depth = safe.depth;
          if (safe.resource_id !== undefined) descriptor.resource_id = safe.resource_id;
          if (safe.accessibility_id !== undefined) descriptor.accessibility_id = safe.accessibility_id;
          if (safe.test_id !== undefined) descriptor.test_id = safe.test_id;
          if (live) {
            // 只有当前有效静止帧才有 frame-scoped ref；失效时不能带 ref。
            const ref = staleFrame.refByNodeId.get(node.node_id);
            if (ref !== undefined) descriptor.ref = ref;
          }
          return descriptor;
        });
      const deduped = dedupePreviewElements(candidates);
      const selected = deduped.slice(0, maxElements);
      const elements = selected.map((descriptor) => {
        const index = descriptor.index;
        const node = staleFrame.nodes[index]!;
        const safe = staleFrame.safeTree.nodes[index]!;
        const item: Record<string, unknown> = {
          role: node.role,
          bounds: { ...node.bounds },
          enabled: node.enabled,
          visible: node.visible,
          inputable: node.inputable,
          clickable: node.clickable,
          sensitive: safe.sensitive,
        };
        if (live) {
          // 观察预览只对当前有效静止帧签发 frame-scoped ref；已失效或无静止
          // 帧时仅展示只读观察元数据，实时可执行元素由 Explorer 元素快照处理。
          const ref = staleFrame.refByNodeId.get(node.node_id);
          if (ref !== undefined) item.ref = ref;
        } else {
          item.read_only = true;
        }
        if (safe.name !== undefined) item.name = safe.name;
        if (safe.text_masked !== undefined) item.text = safe.text_masked;
        if (safe.name === undefined && safe.text_masked === undefined) {
          const inferred = inferredLabels.get(index);
          if (inferred !== undefined) item.name = inferred;
        }
        Object.assign(item, safeElementMetadata(safe));
        return item;
      });
      const output: Record<string, unknown> = {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        mode,
        observation_only: true,
        valid: live,
        stale: !live,
        seq: staleFrame.seq,
        tree_hash: staleFrame.treeHash,
        frame_age_ms: age,
        published_at_ms: this.core.clock.wall_now_ms() - age,
        image: imageInfo,
        capture_width: staleFrame.imageWidth,
        capture_height: staleFrame.imageHeight,
        tree_summary: summary.text,
        elements,
        elements_total: deduped.length,
        elements_truncated: deduped.length > elements.length,
        health: this.frameHealth(runtime, age),
      };
      if (!live && staleReason !== undefined) output.stale_reason = staleReason;
      if (req.include_tree) {
        const total = indices.length;
        const includeIndices = indices.slice(0, MAX_PREVIEW_TREE_NODES);
        output.tree = {
          nodes: includeIndices.map((index) => staleFrame.safeTree.nodes[index]!),
          total_nodes: total,
          truncated: total > includeIndices.length || staleFrame.safeTree.truncated === true,
          tree_hash: staleFrame.treeHash,
        };
      }
      if (!live) output.warnings = ['preview_stale'];
      return output;
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  async assertBatch(
    principal_id: string,
    req: {
      target_id: string;
      assertions: import('../contracts/types.js').Assertion[];
      frame_path?: string[];
      continue_on_failure?: boolean;
      timeout_ms?: number;
    },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(req.assertions) || req.assertions.length < 1 || req.assertions.length > 100) {
      argInvalid('assertions 数量必须为 1..100', '/assertions');
    }
    const explicitFramePath = validateFramePathInput(req.frame_path);
    const timeout = req.timeout_ms ?? 10_000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600_000)
      argInvalid('timeout_ms 越界', '/timeout_ms');
    const continueOnFailure = req.continue_on_failure ?? true;
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    // switch_context 已把附件的当前 frame 切换到子 frame；断言必须与动作一样
    // 默认沿用该上下文，否则 iframe 内的断言仍会错误落到 main。显式 frame_path
    // （步骤级或断言级）仍优先覆盖附件默认值。
    const framePath = explicitFramePath ?? [
      ...(runtime.attachments.get(principal_id)?.frame_path ?? ['main']),
    ];
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.STATIC);
    const started = this.core.clock.mono_now_ms();
    const deadline = started + timeout;
    let attempts = 0;
    try {
      for (;;) {
        if (signal.aborted) throw new AutomationError('CANCELLED', '断言已取消', { retryable: false });
        const remaining = deadline - this.core.clock.mono_now_ms();
        if (remaining <= 0) {
          throw new AutomationError('FRAME_STALE', '断言评估期间静止帧失效', {
            retryable: true,
            details: { eval_attempts: attempts },
          });
        }
        attempts += 1;
        let frame: StaticFrameRecord;
        try {
          frame = await this.core.waitExecutableFrame(runtime, remaining, signal);
        } catch (error) {
          if (
            isAutoErr(error) &&
            (error.safe.code === 'FRAME_STALE' || error.safe.code === 'STABILITY_TIMEOUT')
          ) {
            if (this.core.clock.mono_now_ms() < deadline) continue;
          }
          throw error;
        }
        const batch = this.core.assertions.evaluate(frame, {
          assertions: req.assertions,
          ...(framePath !== undefined ? { frame_path: framePath } : {}),
          continue_on_failure: continueOnFailure,
          capabilities: runtime.capabilities,
          resolver: this.core.resolver,
        });
        if (!runtime.gate.isExecutableFrameCurrent(frame)) {
          if (this.core.clock.mono_now_ms() < deadline) continue;
          throw new AutomationError('FRAME_STALE', '断言评估期间静止帧失效', {
            retryable: true,
            details: { eval_attempts: attempts },
          });
        }
        return {
          passed: batch.passed,
          total: batch.total,
          passed_count: batch.passed_count,
          failed_count: batch.failed_count,
          error_count: batch.error_count,
          not_run_count: batch.not_run_count,
          results: batch.results,
          frame: batch.frame,
          eval_attempts: attempts,
          elapsed_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
        };
      }
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }
}
