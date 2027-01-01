import { MAX_SAFE_TREE_FILE_BYTES, SCHEMA_VERSION } from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { FrameDiff, FrameMark, RedactionMeta, SafeTree } from '../contracts/types.js';
import type { RawCapture, SnapshotNode } from '../contracts/raw.js';
import type { Clock, IdPort } from '../ports/core.js';
import type { ArtifactPort } from '../ports/artifact.js';
import { computeFrameDiff, zeroDiff, type LumaSnapshot } from './frame-diff.js';
import { normalizeStructure, buildRefTable } from './normalize.js';
import type { StaticFrameRecord } from './element-resolver.js';
import type { InputValueRegistry } from './input-registry.js';
import type { Redactor } from './redactor.js';
import { REDACTION_TEXT } from '../contracts/constants.js';
import { sha256, truncateText } from './canonical.js';

export type FrameGatePhase = 'empty' | 'valid' | 'invalidated';
export type StaleReason =
  | 'visual_changed'
  | 'structure_changed'
  | 'geometry_changed'
  | 'session_idle'
  | 'epoch_retired'
  | 'session_closed'
  | 'disposed';

export interface DynamicObservation {
  seq: number;
  captureTs: number;
  observedAtMonoMs: number;
  imagePresent: boolean;
  structurePresent: boolean;
  structureTruncated: boolean;
  pairOk: boolean;
  imageCaptureSeq?: number;
  structureCaptureSeq?: number;
  diff: FrameDiff;
  invalidatedStaticSeq?: number;
  coordinateModel: RawCapture['coordinate_model'];
  safeTree?: SafeTree;
  treeHash?: string;
  redaction: RedactionMeta;
  image?: { mime: string; width: number; height: number; sha256: string };
}

/**
 * 预览图片流的三档帧。static 对应已通过配对证明的静止帧；quasi_static/
 * changing 表示像素仍在运动，但当界面元素结构在连续完整样本间稳定时，
 * 元素级可执行快照仍可签发 ref 与可执行坐标框，不能仅凭帧档位否定元素可执行性。
 * static 展示图+结构差异（diff 中的 structural_changed），quasi_static 展示
 * 图+diff，changing 只暴露图与最少的帧标识。
 */
export type PreviewTier = 'static' | 'quasi_static' | 'changing';

/**
 * 最新的一张安全预览图。它已经过 Redactor 处理，字节只留在 Host 内存中，
 * 供订阅中的 MJPEG 连接直接推送，不改为每帧落盘。可执行 ref 由当前有效
 * StaticFrameRecord 或元素结构稳定的元素级实时快照提供；其余实时帧只读展示。
 */
export interface LivePreviewFrame {
  version: number;
  tier: PreviewTier;
  seq: number;
  captureSeq: number;
  staticSeq: number | null;
  treeHash?: string;
  /**
   * 该实时帧对应的已脱敏界面结构（与图片同一 complete 样本）。准静止/变化帧
   * 不据此创建 static 帧；仅当元素结构跨完整样本稳定时才映射元素级可执行 ref。
   */
  safeTree: SafeTree;
  captureTs: number;
  capturedAtMonoMs: number;
  observedAtMonoMs: number;
  image: {
    mime: string;
    width: number;
    height: number;
    byteLength: number;
    sha256: string;
    data: Uint8Array;
  };
  diff: FrameDiff | null;
}

export interface FrameProcessResult {
  accepted: boolean;
  published: boolean;
  invalidated: boolean;
  droppedReason?: string;
  static?: StaticFrameRecord;
}

export interface FrameGateWaitOptions {
  quiet_ms: number;
  timeout_ms: number;
  signal: AbortSignal;
}

interface Baseline {
  seq: number;
  rawFingerprint: string;
  treeHash: string;
  geometryDigest: string;
  luma: LumaSnapshot;
}

interface Waiter {
  resolve: () => void;
}

export interface FrameGateStats {
  phase: FrameGatePhase;
  dropped: number;
  pairRejected: number;
  droppedReasons: Record<string, number>;
  lastSeq: number;
  currentSeq: number | null;
  currentPublishedAtMonoMs: number | null;
  latestDynamicSeq: number | null;
  lastCompleteSampleMonoMs: number;
  stableSinceMonoMs: number;
  lastChangeObservedMonoMs: number;
  healthReasons: string[];
  idleSuspended: boolean;
}

export interface FrameGateDeps {
  clock: Clock;
  config: ResolvedConfig;
  ids?: IdPort;
  artifacts: ArtifactPort;
  redactor: Redactor;
  registry?: InputValueRegistry;
  secretsFor?: (session_id: string) => string[];
  targetId: string;
  sessionId: string;
  epoch: string;
}

function isProofOk(raw: RawCapture, cfg: ResolvedConfig): boolean {
  const proof = raw.pair;
  if (raw.image && raw.structure) {
    if (raw.image.capture_seq !== raw.seq || raw.structure.capture_seq !== raw.seq) return false;
  }
  if (proof.kind === 'unverified') return false;
  if (!Number.isFinite(proof.span_ms) || proof.span_ms < 0 || proof.span_ms > cfg.frame.pair_max_span_ms) {
    return false;
  }
  if (proof.kind === 'atomic') {
    return typeof proof.snapshot_token === 'string' && proof.snapshot_token.length > 0;
  }
  if (proof.kind === 'verified') {
    if (!proof.pre_token || !proof.post_token || proof.pre_token !== proof.post_token) return false;
    if (
      !proof.pre_raw_fingerprint ||
      proof.pre_raw_fingerprint !== proof.post_raw_fingerprint ||
      proof.pre_raw_fingerprint !== proof.delivered_raw_fingerprint
    ) {
      return false;
    }
    return (
      proof.verifier === 'dom-recheck' ||
      proof.verifier === 'uiautomator-redump' ||
      proof.verifier === 'cdp-dom-recheck' ||
      proof.verifier === 'wda-source-redump' ||
      proof.verifier === 'iphone-control-redump'
    );
  }
  return false;
}

/** 单个可见界面元素的内容身份描述；只保存下标与哈希键，不复制敏感原文。 */
interface ElementDescriptor {
  index: number;
  key: string;
}

function meaningfulText(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  // 脱敏占位符或空文本不能代表元素主内容，避免把不同敏感控件误合并。
  if (trimmed.length === 0 || trimmed === REDACTION_TEXT || trimmed === '—') return '';
  return trimmed;
}

function firstMeaningfulIdentifier(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0 && value !== REDACTION_TEXT) return value;
  }
  return '';
}

/**
 * 从界面元素本身计算稳定身份，而不是使用整帧树哈希或位置：
 * - 稳定 id（resource/accessibility/dom/test）唯一时作为首要身份；
 * - 无唯一 id 时用角色 + 脱敏文案/图片描述作为内容身份；
 * - 重复 id/文案通过文档顺序消歧，无文案无 id 的图形退回结构路径或角色序号；
 * - bounds、像素 diff、几何位置完全不进入身份键，因此小幅位移/布局动画仍
 *   保持同一元素身份；geometryDigest 仅用于隔离旋转/分辨率变化后的坐标系。
 */
function buildElementDescriptors(
  nodes: SnapshotNode[],
  safeTree: SafeTree,
  geometryDigest: string,
): ElementDescriptor[] {
  interface BaseEntry {
    index: number;
    idBase: string | undefined;
    contentBase: string | undefined;
    pathBase: string;
  }
  const entries: BaseEntry[] = [];
  const idCounts = new Map<string, number>();
  const contentCounts = new Map<string, number>();
  const total = Math.min(nodes.length, safeTree.nodes.length);
  for (let index = 0; index < total; index += 1) {
    const node = nodes[index]!;
    const safe = safeTree.nodes[index]!;
    // 不可见元素不签发可执行 ref；隐藏层出现/消失不应让可见控件失去稳定身份。
    if (!node.visible || !safe.visible) continue;
    const framePath = safe.frame_path.join('/');
    const role = safe.role;
    const stableId = firstMeaningfulIdentifier(
      node.resource_id,
      safe.resource_id,
      node.accessibility_id,
      safe.accessibility_id,
      node.dom_id,
      safe.dom_id,
      node.test_id,
      safe.test_id,
    );
    const name = meaningfulText(safe.name);
    const text = meaningfulText(safe.text_masked);
    const idBase = stableId ? `${framePath}|${role}|id|${stableId}` : undefined;
    const contentBase =
      name.length > 0 || text.length > 0 ? `${framePath}|${role}|content|${name}|${text}` : undefined;
    const path = firstMeaningfulIdentifier(node.xpath, safe.xpath, node.css_path, safe.css_path);
    const pathBase = path ? `${framePath}|${role}|path|${path}` : `${framePath}|${role}|role`;
    if (idBase !== undefined) idCounts.set(idBase, (idCounts.get(idBase) ?? 0) + 1);
    if (contentBase !== undefined) {
      contentCounts.set(contentBase, (contentCounts.get(contentBase) ?? 0) + 1);
    }
    entries.push({ index, idBase, contentBase, pathBase });
  }
  const seen = new Map<string, number>();
  const descriptors: ElementDescriptor[] = [];
  for (const entry of entries) {
    let base: string;
    if (entry.idBase !== undefined && idCounts.get(entry.idBase) === 1) {
      base = `i|${entry.idBase}`;
    } else if (entry.contentBase !== undefined && contentCounts.get(entry.contentBase) === 1) {
      base = `c|${entry.contentBase}`;
    } else if (entry.idBase !== undefined && entry.contentBase !== undefined) {
      // 重复 id 常见于列表复用视图：同时用主内容区分同行控件，避免顺序变化误配。
      base = `ic|${entry.idBase}|${entry.contentBase}`;
    } else if (entry.idBase !== undefined) {
      base = `i|${entry.idBase}`;
    } else if (entry.contentBase !== undefined) {
      base = `c|${entry.contentBase}`;
    } else {
      base = `p|${entry.pathBase}`;
    }
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    descriptors.push({
      index: entry.index,
      key: sha256(`element-v1|${geometryDigest}|${base}|${occurrence}`),
    });
  }
  return descriptors;
}

/**
 * Per-target frame state machine. It owns static/dynamic frame validity, ref
 * table issuance, change detection and image reuse. No other component may
 * publish or invalidate an executable frame.
 */
export class FrameGate {
  private readonly clock: Clock;
  private readonly config: ResolvedConfig;
  private readonly artifacts: ArtifactPort;
  private readonly redactor: Redactor;
  private readonly registry: InputValueRegistry | undefined;
  private readonly secretsFor: (session_id: string) => string[];
  private readonly targetId: string;
  private readonly sessionId: string;
  private readonly epoch: string;

  private _phase: FrameGatePhase = 'empty';
  private _current: StaticFrameRecord | null = null;
  /**
   * 元素级可执行快照：每个元素按主内容身份在相邻完整样本间独立判断稳定，
   * 稳定元素（即使位置/整帧 bounds 变化）签发 ref 与可执行坐标框；内容
   * 变化或新出现元素暂不签发。几何摘要变化、无稳定元素、显式失效或
   * Idle/retire/dispose 时撤销对应快照。
   */
  private _executableLive: StaticFrameRecord | null = null;
  private _lastStatic: { frame: StaticFrameRecord; stale: true; stale_reason: StaleReason } | null = null;
  private _latestDynamic: DynamicObservation | null = null;
  private _latestLive: LivePreviewFrame | null = null;
  private _liveVersion = 0;
  private baseline: Baseline | null = null;
  /** 上一完整样本的可见元素内容身份集合，用于判断每个元素是否连续稳定。 */
  private previousElementKeys: Set<string> | null = null;
  /** 当前实时可执行快照中 ref → 元素内容身份的映射，用于位置变化时沿用 ref。 */
  private _executableLiveIdentityByRef = new Map<string, string>();
  private _lastSeq = 0;
  /** 当前基线建立后已处理的完整样本数；至少 2 个才允许配对发布静止帧。 */
  private _completeSamples = 0;
  private lastCaptureMonoMs = -Infinity;
  private _lastChangeObservedMonoMs = 0;
  private _stableSinceMonoMs = 0;
  private _lastCompleteSampleMonoMs = 0;
  private _stateVersion = 0;
  private _pairRejected = 0;
  private _dropped = 0;
  private droppedReasons: Record<string, number> = {};
  private healthReasons: string[] = [];
  private idleSuspended = false;
  private closedReason: 'session_idle' | 'session_closed' | 'disposed' | null = null;
  private disposed = false;
  private waiters = new Set<Waiter>();
  private pipeline: Promise<unknown> = Promise.resolve();

  constructor(deps: FrameGateDeps) {
    this.clock = deps.clock;
    this.config = deps.config;
    this.artifacts = deps.artifacts;
    this.redactor = deps.redactor;
    this.registry = deps.registry;
    this.secretsFor = deps.secretsFor ?? (() => []);
    this.targetId = deps.targetId;
    this.sessionId = deps.sessionId;
    this.epoch = deps.epoch;
  }

  phase(): FrameGatePhase {
    return this._phase;
  }

  version(): number {
    return this._stateVersion;
  }

  currentStatic(): StaticFrameRecord | null {
    return this._current && this._phase === 'valid' ? this._current : null;
  }

  /**
   * 当前可作为元素动作依据的快照：优先当前有效 static；否则返回元素结构
   * 在连续完整样本间保持稳定的实时只读帧的可执行元素快照。
   */
  currentExecutableFrame(): StaticFrameRecord | null {
    if (this.idleSuspended || this.disposed || this.closedReason !== null) return null;
    const current = this.currentStatic();
    if (current !== null) return current;
    return this._executableLive;
  }

  /**
   * 当前界面是否处于像素仍变化的状态（视频播放、动画、整屏过渡）。此时
   * uiautomator 的取树容易卡在 waitForIdle 数秒，运行时把该提示交给适配器
   * 走不等待空闲的快速结构路径；静止帧有效或首样本尚未建立基线时返回 false。
   */
  prefersFastStructure(): boolean {
    if (this.idleSuspended || this.disposed || this.closedReason !== null) return false;
    if (this.currentStatic() !== null) return false;
    if (this._latestDynamic === null) return false;
    const diff = this._latestDynamic.diff;
    return diff !== null && (diff.visual_changed === true || diff.structural_changed === true);
  }

  /** 检查一次动作准备所绑定的快照是否仍是当前可执行元素快照。 */
  isExecutableFrameCurrent(frame: StaticFrameRecord): boolean {
    return this.currentExecutableFrame() === frame;
  }

  /** 撤销实时元素可执行快照及其 ref→身份映射，避免旧 ref 残留。 */
  private clearLiveExecutable(): void {
    this._executableLive = null;
    this._executableLiveIdentityByRef.clear();
  }

  /** 从任意可执行快照的 visible 元素计算 ref → 内容身份映射，用于跨帧继承。 */
  private elementIdentityByRef(frame: StaticFrameRecord): Map<string, string> {
    const result = new Map<string, string>();
    for (const descriptor of buildElementDescriptors(frame.nodes, frame.safeTree, frame.geometryDigest)) {
      const node = frame.nodes[descriptor.index];
      if (!node) continue;
      const ref = frame.refByNodeId.get(node.node_id);
      if (ref !== undefined) result.set(ref, descriptor.key);
    }
    return result;
  }

  lastStatic(): { frame: StaticFrameRecord; stale: true; stale_reason: StaleReason } | null {
    return this._lastStatic;
  }

  latestDynamic(): DynamicObservation | null {
    return this._latestDynamic;
  }

  /**
   * 读取最新预览帧。若原本的静止帧被外部失效（如租约/测试直接调用），
   * 同一张图立即降级为实时档，不把旧 static 标记继续暴露给 Explorer。
   */
  latestLive(): LivePreviewFrame | null {
    const live = this._latestLive;
    if (!live) return null;
    if (live.tier !== 'static') return live;
    if (this._phase === 'valid' && this._current && this._current.seq === live.staticSeq) return live;
    return {
      ...live,
      tier: live.diff && !live.diff.full_screen ? 'quasi_static' : 'changing',
      staticSeq: null,
      diff: live.diff && !live.diff.full_screen ? live.diff : null,
    };
  }

  /** 调度器据此判断：预览快速采样前是否从没建立过可比对的基线。 */
  hasBaseline(): boolean {
    return this.baseline !== null;
  }

  /**
   * 静止候选已达到静默窗口时必须做一次配对采集才能发布 static。
   * 预览采样不会用未配对样本伪造 static。
   */
  needsPairToPublish(now = this.clock.mono_now_ms()): boolean {
    if (this.idleSuspended || this.disposed || !this.baseline || this._current) return false;
    // 只有首个基线样本时还不能判断界面静止：先收一个未配对完整样本确认画面
    // 不再变化（否则动画页第一帧后就会立刻要求配对，白付两次 UI dump）。
    if (this._completeSamples < 2) return false;
    // 最新样本显示画面/结构仍在变化（视频播放、动画、整屏过渡）：此刻不可能
    // 达到静止门槛，跳过配对重采集（每次配对要额外付一次 UI dump）。
    if (this.prefersFastStructure()) return false;
    return now - this._lastChangeObservedMonoMs >= this.config.frame.static_quiet_ms;
  }

  /**
   * 更新直播预览帧。相同安全图字节且同层级/同 staticSeq 时复用旧版本，
   * 避免 MJPEG 在界面没变化时重复推送整张图。所有调用点都只在安全图与
   * 对应结构均已成功脱敏后进入。
   */
  private recordLive(input: {
    raw: RawCapture;
    safeImage: NonNullable<ReturnType<Redactor['redactCapture']>['safeImage']>;
    tier: PreviewTier;
    diff: FrameDiff | null;
    staticSeq: number | null;
    treeHash: string;
    safeTree: SafeTree;
    captureTs: number;
    observed: number;
  }): void {
    const previous = this._latestLive;
    if (
      previous &&
      previous.tier === input.tier &&
      previous.staticSeq === input.staticSeq &&
      previous.treeHash === input.treeHash &&
      previous.image.sha256 === input.safeImage.sha256
    ) {
      return;
    }
    this._liveVersion += 1;
    this._latestLive = {
      version: this._liveVersion,
      tier: input.tier,
      seq: input.raw.seq,
      captureSeq: input.raw.seq,
      staticSeq: input.staticSeq,
      treeHash: input.treeHash,
      safeTree: input.safeTree,
      captureTs: input.captureTs,
      capturedAtMonoMs: input.raw.captured_at_mono_ms,
      observedAtMonoMs: input.observed,
      image: {
        mime: input.safeImage.mime,
        width: input.safeImage.width,
        height: input.safeImage.height,
        byteLength: input.safeImage.bytes.length,
        sha256: input.safeImage.sha256,
        data: input.safeImage.bytes,
      },
      diff: input.diff,
    };
  }

  /**
   * 有可信视觉基线的变化分级：视频/游戏通常画面整屏变化但无障碍结构稳定，
   * 这类样本降为准静止档以展示结构树；尺寸/几何或整屏+结构变化才降为
   * changing。档位只描述视觉稳定性，元素可执行性另由元素结构稳定性决定。
   */
  private tierForVisualChange(diff: FrameDiff, structuralChanged: boolean): PreviewTier {
    return diff.geometry_changed || (diff.full_screen && structuralChanged) ? 'changing' : 'quasi_static';
  }

  stats(): FrameGateStats {
    return {
      phase: this._phase,
      dropped: this._dropped,
      pairRejected: this._pairRejected,
      droppedReasons: { ...this.droppedReasons },
      lastSeq: this._lastSeq,
      currentSeq: this._current?.seq ?? null,
      currentPublishedAtMonoMs: this._current?.publishedAtMonoMs ?? null,
      latestDynamicSeq: this._latestDynamic?.seq ?? null,
      lastCompleteSampleMonoMs: this._lastCompleteSampleMonoMs,
      stableSinceMonoMs: this._stableSinceMonoMs,
      lastChangeObservedMonoMs: this._lastChangeObservedMonoMs,
      healthReasons: [...this.healthReasons],
      idleSuspended: this.idleSuspended,
    };
  }

  frameMark(frame: StaticFrameRecord | null): FrameMark | null {
    if (!frame) return null;
    return {
      epoch: frame.epoch,
      seq: frame.seq,
      tree_hash: frame.treeHash,
      capture_seq: frame.captureSeq,
      published_at_ms:
        this.clock.wall_now_ms() - Math.max(0, this.clock.mono_now_ms() - frame.publishedAtMonoMs),
      stable_since_mono_ms: frame.stableSinceMonoMs,
      capture_ts: frame.captureTs,
    };
  }

  isValidBinding(b: import('../contracts/types.js').RefBinding | undefined): boolean {
    return this.isCurrentBinding(b);
  }

  isCurrentBinding(b: import('../contracts/types.js').RefBinding | undefined): boolean {
    if (!b) return false;
    const current = this.currentExecutableFrame();
    if (!current) return false;
    return (
      b.target_id === current.targetId &&
      b.session_id === current.sessionId &&
      b.epoch === current.epoch &&
      b.frame_seq === current.seq &&
      b.tree_hash === current.treeHash &&
      current.nodeIdByRef.has(b.ref)
    );
  }

  private notifyWaiters(): void {
    const list = [...this.waiters];
    this.waiters.clear();
    for (const waiter of list) waiter.resolve();
  }

  private bump(): void {
    this._stateVersion += 1;
    this.notifyWaiters();
  }

  private drop(reason: string): FrameProcessResult {
    this._dropped += 1;
    this.droppedReasons[reason] = (this.droppedReasons[reason] ?? 0) + 1;
    return { accepted: false, published: false, invalidated: false, droppedReason: reason };
  }

  private addHealthReason(reason: string): void {
    if (!this.healthReasons.includes(reason)) this.healthReasons.push(reason);
  }

  private clearHealthReason(reason: string): void {
    this.healthReasons = this.healthReasons.filter((item) => item !== reason);
  }

  private invalidate(reason: StaleReason, observed: number, invalidatedSeq?: number): boolean {
    if (!this._current) return false;
    if (this._current) {
      this._lastStatic = { frame: this._current, stale: true, stale_reason: reason };
      this._current = null;
    }
    this._phase = 'invalidated';
    this._lastChangeObservedMonoMs = observed;
    this._stableSinceMonoMs = observed;
    if (this._latestDynamic && invalidatedSeq !== undefined) {
      this._latestDynamic = { ...this._latestDynamic, invalidatedStaticSeq: invalidatedSeq };
    }
    return true;
  }

  onSample(raw: RawCapture, options: { pairRequested?: boolean } = {}): Promise<FrameProcessResult> {
    // Direct callers and publish-oriented captures expect a proof by default.
    // Preview fast-samples explicitly opt out so an intentional unpaired sample
    // is never misclassified as a rejected pairing attempt.
    const pairRequested = options.pairRequested ?? true;
    const run = this.pipeline.then(() => this.processSample(raw, pairRequested));
    this.pipeline = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async processSample(raw: RawCapture, pairRequested: boolean): Promise<FrameProcessResult> {
    // 1) Session/epoch validation: stale or suspended samples are ignored wholesale.
    if (
      this.idleSuspended ||
      this.disposed ||
      raw.session_id !== this.sessionId ||
      raw.epoch !== this.epoch
    ) {
      return this.drop('stale_epoch');
    }
    // 2) Protocol and monotonic checks. Failed samples never overwrite state.
    if (!Number.isInteger(raw.seq) || raw.seq <= this._lastSeq) return this.drop('non_monotonic');
    if (!Number.isFinite(raw.captured_at_mono_ms) || raw.captured_at_mono_ms < this.lastCaptureMonoMs) {
      return this.drop('time_reversed');
    }
    if (
      raw.image &&
      (!Number.isInteger(raw.image.capture_seq) ||
        raw.image.capture_seq < 0 ||
        raw.image.capture_seq > raw.seq)
    ) {
      return this.drop('protocol');
    }
    if (
      raw.structure &&
      (!Number.isInteger(raw.structure.capture_seq) ||
        raw.structure.capture_seq < 0 ||
        raw.structure.capture_seq > raw.seq)
    ) {
      return this.drop('protocol');
    }
    if (!raw.image && !raw.structure) return this.drop('empty_sample');
    this._lastSeq = raw.seq;
    this.lastCaptureMonoMs = raw.captured_at_mono_ms;
    const observed = this.clock.mono_now_ms();
    const captureTs = this.clock.wall_now_ms();
    const secrets = this.secretsFor(this.sessionId);

    // 3) Normalize and redact. Redaction failures are fail-closed: no output and no publish.
    let normalized: ReturnType<typeof normalizeStructure> | null = null;
    let redactionResult: ReturnType<Redactor['redactCapture']>;
    try {
      if (raw.structure) normalized = normalizeStructure(raw.structure, raw.structure.capture_seq);
      redactionResult = this.redactor.redactCapture(raw, secrets, this.registry);
    } catch (error) {
      const code = error instanceof AutomationError ? error.safe.code : 'REDACTION_FAILED';
      if (code === 'REDACTION_FAILED') this.addHealthReason('REDACTION_FAILED');
      this.addHealthReason('adapter_error');
      return this.drop(code === 'REDACTION_FAILED' ? 'redaction_failed' : 'adapter_error');
    }
    const safeTree = redactionResult.safeTree;
    const luma = redactionResult.luma;
    // 结构缺失的纯图像样本（如 dump 超时）没有结构指纹：用空串占位并让
    // 后续 complete=false 分支丢弃，避免对 null 计算指纹抛异常误杀会话。
    const rawFp =
      redactionResult.rawFingerprint ?? (raw.structure ? this.redactor.rawFingerprint(raw.structure) : '');
    const treeHash = redactionResult.treeHash;
    const structureTruncated = Boolean(
      raw.structure?.truncated && Object.values(raw.structure.truncated).some(Boolean),
    );
    const imagePresent = Boolean(raw.image && redactionResult.safeImage && luma);
    const structurePresent = Boolean(raw.structure && safeTree && normalized);
    const complete =
      imagePresent &&
      structurePresent &&
      raw.image !== null &&
      raw.structure !== null &&
      luma !== null &&
      safeTree !== null &&
      normalized !== null &&
      redactionResult.safeImage !== null &&
      treeHash !== null &&
      raw.image.capture_seq === raw.seq &&
      raw.structure.capture_seq === raw.seq &&
      !structureTruncated;
    const proofOk = isProofOk(raw, this.config);
    const geometryDigest = raw.coordinate_model.geometry_digest;
    const structuralChanged =
      this.baseline && raw.structure !== null ? rawFp !== this.baseline.rawFingerprint : false;
    const geometryChanged = this.baseline ? geometryDigest !== this.baseline.geometryDigest : false;
    const visualDiff =
      this.baseline && luma
        ? computeFrameDiff(this.baseline.luma, luma, {
            threshold: this.config.frame.diff_threshold,
            structural_changed: structuralChanged,
          })
        : luma
          ? zeroDiff(this.config.frame.diff_threshold, luma.width, luma.height)
          : zeroDiff(this.config.frame.diff_threshold, 0, 0);
    const visualChanged = Boolean(this.baseline && visualDiff.visual_changed);
    const changed = structuralChanged || geometryChanged || visualChanged;
    const previousStatic = this._current;
    // 元素身份仅用于与上一完整样本比较；位置变化不改变身份键。
    const previousElementKeys = this.previousElementKeys;
    const currentElementDescriptors =
      complete && normalized && safeTree
        ? buildElementDescriptors(normalized.nodes, safeTree, geometryDigest)
        : null;
    // 只有完整样本（安全图+未截断安全树）才推进元素连续性；不完整样本
    // 不携带可比较的结构证据，保留上一份完整样本的身份键供恢复判断
    // （当前可执行快照在下方 !complete 分支立即清空，不会让旧 ref 越过缺失样本）。
    // 旧实现把 keys 置空，动画页上配对样本偶发失败时会反复打断连续性，
    // 导致稳定的可点击控件一直无法签发 ref。
    if (currentElementDescriptors !== null) {
      this.previousElementKeys = new Set(currentElementDescriptors.map((descriptor) => descriptor.key));
    }
    let invalidated = false;
    let invalidatedSeq: number | undefined;

    const dynamic: DynamicObservation = {
      seq: raw.seq,
      captureTs,
      observedAtMonoMs: observed,
      imagePresent,
      structurePresent,
      structureTruncated,
      pairOk: complete && proofOk,
      diff: visualDiff,
      coordinateModel: raw.coordinate_model,
      redaction: { ...redactionResult.redaction },
    };
    if (raw.image?.capture_seq !== undefined) dynamic.imageCaptureSeq = raw.image.capture_seq;
    if (raw.structure?.capture_seq !== undefined) dynamic.structureCaptureSeq = raw.structure.capture_seq;
    if (safeTree) {
      dynamic.safeTree = safeTree;
      dynamic.treeHash = safeTree.tree_hash;
    }
    if (redactionResult.safeImage) {
      dynamic.image = {
        mime: redactionResult.safeImage.mime,
        width: redactionResult.safeImage.width,
        height: redactionResult.safeImage.height,
        sha256: redactionResult.safeImage.sha256,
      };
    }

    // 4/5) A change in a complete OR partial sample invalidates first, before
    // anyone can observe a dynamic event for the changed screen.
    if (changed) {
      this._lastChangeObservedMonoMs = observed;
      this._stableSinceMonoMs = observed;
      if (this._current) {
        invalidatedSeq = this._current.seq;
        const reason: StaleReason = geometryChanged
          ? 'geometry_changed'
          : structuralChanged
            ? 'structure_changed'
            : 'visual_changed';
        invalidated = this.invalidate(reason, observed, invalidatedSeq);
      }
      if (invalidatedSeq !== undefined) dynamic.invalidatedStaticSeq = invalidatedSeq;
    }

    // Proof failures never establish or advance stable evidence. Count only
    // samples that actually asked for a pair; fast preview frames requested
    // pair=false and must not inflate pair_rejected metrics or keep health
    // degraded until the next periodic verified sample.
    const pairRejectedNow = complete && !proofOk && pairRequested;
    const unpairedFastSample = complete && !proofOk && !pairRequested;
    if (pairRejectedNow) {
      this._pairRejected += 1;
      this.addHealthReason('frame_pair_rejected');
    }
    if (!complete && !proofOk) {
      // Missing structure/image is not a pairing rejection by itself; it still
      // cannot publish or advance the quiet window.
    }
    // 预览流只输出安全图与结构都已成功脱敏的样本。图片缺失或结构截断时
    // 宁可没有新画面，也不把全帧遮蔽/不完整帧当成实时预览推送。
    const recordLive = (tier: PreviewTier, diff: FrameDiff | null, staticSeq: number | null): void => {
      if (!complete || !redactionResult.safeImage || !treeHash) return;
      this.recordLive({
        raw,
        safeImage: redactionResult.safeImage,
        tier,
        diff,
        staticSeq,
        treeHash,
        safeTree: safeTree!,
        captureTs,
        observed,
      });
    };

    if (!this.baseline) {
      // 首个完整样本建立视觉/结构基线（即使配对证明尚未通过——只有配对
      // 通过的样本才能最终发布 static，低于该门槛的样本仍只走实时预览）。
      // 旧实现要求 proofOk 才能建立基线：视频/动画页配对持续失败时会一直
      // 停留在“每帧都强制配对重采集”，既拖慢实时预览，也让连续完整样本
      // 无法推进，稳定元素因而永远拿不到 ref。单个样本仍不发布 static。
      if (complete) {
        this.baseline = {
          seq: raw.seq,
          rawFingerprint: rawFp,
          treeHash: treeHash!,
          geometryDigest,
          luma: luma!,
        };
        this._lastChangeObservedMonoMs = observed;
        this._stableSinceMonoMs = observed;
        this._completeSamples = 1;
        this._latestDynamic = dynamic;
        this.syncLiveExecutable(
          {
            raw,
            observed,
            captureTs,
            luma: luma!,
            safeTree: safeTree!,
            treeHash: treeHash!,
            rawFp,
            normalized: normalized!,
          },
          previousStatic,
          previousElementKeys,
          currentElementDescriptors,
        );
        // 首个基线尚无上一帧可比，对外只展示图片，不伪造 diff。
        recordLive('changing', null, null);
        this._stateVersion += 1;
        this.notifyWaiters();
        return { accepted: true, published: false, invalidated };
      }
      this._latestDynamic = dynamic;
      if (complete) {
        this.syncLiveExecutable(
          {
            raw,
            observed,
            captureTs,
            luma: luma!,
            safeTree: safeTree!,
            treeHash: treeHash!,
            rawFp,
            normalized: normalized!,
          },
          previousStatic,
          previousElementKeys,
          currentElementDescriptors,
        );
        recordLive('changing', null, null);
      } else {
        this.clearLiveExecutable();
      }
      this.bump();
      return { accepted: true, published: false, invalidated };
    }

    if (!complete) {
      this.clearLiveExecutable();
      this._latestDynamic = dynamic;
      this.bump();
      return { accepted: true, published: false, invalidated };
    }

    // 已有基线的完整样本：累计样本数供配对发布门槛判断。
    this._completeSamples += 1;

    if (changed) {
      // The changed sample is the new comparison baseline; invalidation has
      // already happened above.
      this.baseline = {
        seq: raw.seq,
        rawFingerprint: rawFp,
        treeHash: treeHash!,
        geometryDigest,
        luma: luma!,
      };
      this.syncLiveExecutable(
        {
          raw,
          observed,
          captureTs,
          luma: luma!,
          safeTree: safeTree!,
          treeHash: treeHash!,
          rawFp,
          normalized: normalized!,
        },
        previousStatic,
        previousElementKeys,
        currentElementDescriptors,
      );
      this._latestDynamic = dynamic;
      // 有基线后的小范围/结构变化提供图+diff；整屏或几何变化降为图。
      // 视频/游戏整屏运动但结构未变时仍提供准静止结构；结构变化与整屏
      // 视觉变化同时出现、几何变化时保持 changing，避免把不可信结构升级。
      const tier = this.tierForVisualChange(visualDiff, structuralChanged);
      recordLive(tier, tier === 'changing' ? null : visualDiff, null);
      this.bump();
      return { accepted: true, published: false, invalidated };
    }

    if (pairRejectedNow || unpairedFastSample) {
      this._latestDynamic = dynamic;
      if (this._current) {
        this.clearLiveExecutable();
      } else {
        this.syncLiveExecutable(
          {
            raw,
            observed,
            captureTs,
            luma: luma!,
            safeTree: safeTree!,
            treeHash: treeHash!,
            rawFp,
            normalized: normalized!,
          },
          previousStatic,
          previousElementKeys,
          currentElementDescriptors,
        );
      }
      // 未通过证明的快速样本和真正的配对拒绝都不能发布或恢复 static：
      // 若仍有有效静止帧则只维持其可执行状态，否则只进入准静止档等待静默后补配对。
      recordLive(
        this._current ? 'static' : 'quasi_static',
        visualDiff,
        this._current ? this._current.seq : null,
      );
      this.bump();
      return { accepted: true, published: false, invalidated };
    }

    // Unchanged, complete, verified sample.
    this._lastCompleteSampleMonoMs = observed;
    this.clearHealthReason('frame_pair_rejected');

    if (this._current) {
      // Stable period must not republish or allocate a new frame/ref namespace.
      recordLive('static', visualDiff, this._current.seq);
      this.clearLiveExecutable();
      this._latestDynamic = dynamic;
      this._stateVersion += 1;
      this.notifyWaiters();
      return { accepted: true, published: false, invalidated };
    }

    this.baseline = {
      seq: raw.seq,
      rawFingerprint: rawFp,
      treeHash: treeHash!,
      geometryDigest,
      luma: luma!,
    };
    const quietElapsed = observed - this._lastChangeObservedMonoMs >= this.config.frame.static_quiet_ms;
    if (!quietElapsed) {
      this._latestDynamic = dynamic;
      this.syncLiveExecutable(
        {
          raw,
          observed,
          captureTs,
          luma: luma!,
          safeTree: safeTree!,
          treeHash: treeHash!,
          rawFp,
          normalized: normalized!,
        },
        previousStatic,
        previousElementKeys,
        currentElementDescriptors,
      );
      // 画面已与基线一致但静默窗口未到：图+diff，等待配对发布 static。
      recordLive('quasi_static', visualDiff, null);
      this.bump();
      return { accepted: true, published: false, invalidated };
    }

    const published = await this.publish({
      raw,
      observed,
      captureTs,
      luma: luma!,
      redactionResult,
      safeTree: safeTree!,
      treeHash: treeHash!,
      rawFp,
      normalized: normalized!,
      dynamic,
      invalidated,
    });
    return published;
  }

  /**
   * 从当前完整样本与逐元素稳定 ref 表构造实时可执行快照（不发 static 帧、
   * 不落盘图片）。只有稳定元素进入 ref 表；bounds 始终来自当前样本，因此
   * 元素位置变化后 ref 仍指向同一内容元素，可执行框与动作坐标同步更新。
   */
  private buildLiveExecutableFrame(
    input: {
      raw: RawCapture;
      observed: number;
      captureTs: number;
      luma: LumaSnapshot;
      safeTree: SafeTree;
      treeHash: string;
      rawFp: string;
      normalized: NonNullable<ReturnType<typeof normalizeStructure>>;
    },
    refs: {
      refByNodeId: Map<string, string>;
      nodeIdByRef: Map<string, string>;
      indexByRef: Map<string, number>;
    },
  ): StaticFrameRecord {
    const { raw, observed, captureTs, luma, safeTree, treeHash, rawFp, normalized } = input;
    const binding: import('../contracts/types.js').RefBinding = {
      ref: '',
      target_id: this.targetId,
      session_id: this.sessionId,
      epoch: this.epoch,
      frame_seq: raw.seq,
      tree_hash: treeHash,
    };
    const rawUrls = new Map<string, string>();
    if (raw.structure) {
      for (const frame of raw.structure.frames) {
        if (frame.url !== undefined) rawUrls.set(frame.frame_path.join('\u0000'), frame.url);
      }
      const mainFrame = raw.structure.frames.find(
        (frame) => frame.frame_path.length === 1 && frame.frame_path[0] === 'main',
      );
      if (raw.structure.facts.url !== undefined) rawUrls.set('main', raw.structure.facts.url);
      else if (mainFrame?.url !== undefined) rawUrls.set('main', mainFrame.url);
    }
    const frame: StaticFrameRecord = {
      targetId: this.targetId,
      sessionId: this.sessionId,
      epoch: this.epoch,
      seq: raw.seq,
      captureSeq: raw.seq,
      artifactSeq: raw.seq,
      reused: false,
      captureTs,
      publishedAtMonoMs: observed,
      stableSinceMonoMs: observed,
      rawFingerprint: rawFp,
      treeHash,
      imageArtifact: '',
      imageSha: '',
      imageMime: 'image/jpeg',
      imageWidth: raw.image?.width ?? 0,
      imageHeight: raw.image?.height ?? 0,
      imageBytes: 0,
      geometryDigest: raw.coordinate_model.geometry_digest,
      coordinateModelId: raw.coordinate_model.model_id,
      coordinateModel: raw.coordinate_model,
      refByNodeId: refs.refByNodeId,
      nodeIdByRef: refs.nodeIdByRef,
      indexByRef: refs.indexByRef,
      nodes: normalized.nodes,
      nodesById: new Map(normalized.nodes.map((node) => [node.node_id, node])),
      safeTree,
      binding,
      rawUrls,
      luma,
    };
    if (raw.structure?.facts.foreground_app !== undefined) {
      frame.foregroundApp = raw.structure.facts.foreground_app;
    }
    return frame;
  }

  /**
   * 逐元素维护实时可执行快照：内容身份与上一完整样本一致的元素才稳定；
   * 稳定元素沿用已有 ref（即使 bounds/整帧树哈希变化），新稳定元素分配新
   * ref，内容变化或首次出现元素暂不签发。没有稳定元素时撤销快照（整页
   * 只读），几何变化因身份键包含几何摘要自然要求重新稳定。
   */
  private syncLiveExecutable(
    input: {
      raw: RawCapture;
      observed: number;
      captureTs: number;
      luma: LumaSnapshot;
      safeTree: SafeTree;
      treeHash: string;
      rawFp: string;
      normalized: NonNullable<ReturnType<typeof normalizeStructure>>;
    },
    previousStatic: StaticFrameRecord | null,
    previousKeys: Set<string> | null,
    descriptors: ElementDescriptor[] | null,
  ): void {
    const geometryDigest = input.raw.coordinate_model.geometry_digest;
    if (previousKeys === null || descriptors === null) {
      this.clearLiveExecutable();
      return;
    }
    const stable = descriptors.filter((descriptor) => previousKeys.has(descriptor.key));
    if (stable.length === 0) {
      this.clearLiveExecutable();
      return;
    }
    const existing = this._executableLive;
    if (
      existing !== null &&
      existing.treeHash === input.treeHash &&
      existing.geometryDigest === geometryDigest
    ) {
      // 整帧内容/位置未变时快路径复用；但若上一快照中的新元素已经稳定，
      // 必须重建以补发 ref，不能因树哈希未变而永久只读。
      const covered = stable.every((descriptor) => {
        const node = input.normalized.nodes[descriptor.index]!;
        const ref = existing.refByNodeId.get(node.node_id);
        return ref !== undefined && this._executableLiveIdentityByRef.get(ref) === descriptor.key;
      });
      if (covered) return;
    }
    if (
      previousStatic !== null &&
      previousStatic.treeHash === input.treeHash &&
      previousStatic.geometryDigest === geometryDigest
    ) {
      const previousMap = this.elementIdentityByRef(previousStatic);
      const available = new Set(previousMap.values());
      if (stable.every((descriptor) => available.has(descriptor.key))) {
        this._executableLive = previousStatic;
        this._executableLiveIdentityByRef = previousMap;
        return;
      }
    }
    // 优先沿用当前实时快照的 ref；首次从 static 过渡时从刚失效的 static
    // 继承 ref。几何摘要变化后身份键不同，旧映射不会错误沿用。
    const priorIdentityByRef =
      existing !== null && existing.geometryDigest === geometryDigest
        ? new Map(this._executableLiveIdentityByRef)
        : previousStatic !== null && previousStatic.geometryDigest === geometryDigest
          ? this.elementIdentityByRef(previousStatic)
          : new Map<string, string>();
    const priorRefByIdentity = new Map<string, string>();
    for (const [ref, identity] of priorIdentityByRef) {
      if (!priorRefByIdentity.has(identity)) priorRefByIdentity.set(identity, ref);
    }
    const refByNodeId = new Map<string, string>();
    const nodeIdByRef = new Map<string, string>();
    const indexByRef = new Map<string, number>();
    const refIdentity = new Map<string, string>();
    const usedRefs = new Set<string>();
    for (const descriptor of stable) {
      const node = input.normalized.nodes[descriptor.index]!;
      let ref = priorRefByIdentity.get(descriptor.key);
      if (ref === undefined || usedRefs.has(ref)) {
        // 新稳定元素使用当前帧序号生成新 ref，避免与继承的旧 ref 冲突。
        let attempt = 0;
        do {
          attempt += 1;
          ref = `e${input.raw.seq}-${descriptor.index + 1}${attempt > 1 ? `-${attempt}` : ''}`;
        } while (usedRefs.has(ref) || nodeIdByRef.has(ref) || priorRefByIdentity.has(ref));
      }
      usedRefs.add(ref);
      refByNodeId.set(node.node_id, ref);
      nodeIdByRef.set(ref, node.node_id);
      indexByRef.set(ref, descriptor.index);
      refIdentity.set(ref, descriptor.key);
    }
    this._executableLive = this.buildLiveExecutableFrame(input, {
      refByNodeId,
      nodeIdByRef,
      indexByRef,
    });
    this._executableLiveIdentityByRef = refIdentity;
  }

  private async publish(input: {
    raw: RawCapture;
    observed: number;
    captureTs: number;
    luma: LumaSnapshot;
    redactionResult: ReturnType<Redactor['redactCapture']>;
    safeTree: SafeTree;
    treeHash: string;
    rawFp: string;
    normalized: NonNullable<ReturnType<typeof normalizeStructure>>;
    dynamic: DynamicObservation;
    invalidated: boolean;
  }): Promise<FrameProcessResult> {
    const { raw, observed, captureTs, luma, redactionResult, safeTree, treeHash, rawFp, normalized } = input;
    const safeImage = redactionResult.safeImage;
    if (!safeImage || !raw.image) return { accepted: true, published: false, invalidated: input.invalidated };
    const prev = this._lastStatic?.frame ?? null;
    // I-FRM-02: image byte reuse requires raw structure, SafeTree hash and safe
    // image hash to match the retained previous frame of this epoch.
    let reused = false;
    let artifactSeq = raw.seq;
    let imageArtifact: string;
    if (
      prev &&
      prev.epoch === this.epoch &&
      prev.rawFingerprint === rawFp &&
      prev.treeHash === treeHash &&
      prev.imageSha === safeImage.sha256 &&
      // 只判断上一帧安全图是否仍存在即可复用；ArtifactPort.exists 只做
      // lstat/元数据检查，避免复用路径因 stat 的整帧读取与哈希拖慢发布。
      (this.artifacts.exists !== undefined
        ? await this.artifacts.exists(prev.imageArtifact).catch(() => false)
        : (await this.artifacts.stat(prev.imageArtifact).catch(() => null)) !== null)
    ) {
      reused = true;
      artifactSeq = prev.artifactSeq;
      imageArtifact = prev.imageArtifact;
    } else {
      try {
        const stored = await this.artifacts.putSafe({
          scope: 'frame',
          media_type: safeImage.mime,
          bytes: safeImage.bytes,
          name: `${raw.seq}.jpg`,
          target_key: this.targetId,
          epoch: this.epoch,
          seq: raw.seq,
          meta: { tree_hash: treeHash },
        });
        imageArtifact = stored.uri;
      } catch (error) {
        this.addHealthReason('EVIDENCE_WRITE_FAILED');
        const err =
          error instanceof AutomationError
            ? error
            : new AutomationError('RESOURCE_LIMIT', '安全帧产物登记失败');
        throw err;
      }
    }
    // Idle/dispose may occur during the artifact await. Never publish into a
    // suspended/closed gate; the late result is dropped.
    if (this.idleSuspended || this.disposed || this.closedReason !== null) {
      return { accepted: true, published: false, invalidated: input.invalidated };
    }
    const refs = buildRefTable(normalized.nodes, raw.seq);
    const prevFrame = prev;
    let diff: FrameDiff;
    if (prevFrame) {
      const structural = prevFrame.rawFingerprint !== rawFp || prevFrame.treeHash !== treeHash;
      diff = computeFrameDiff(prevFrame.luma, luma, {
        threshold: this.config.frame.diff_threshold,
        structural_changed: structural,
      });
      if (structural && !diff.structural_changed) diff = { ...diff, changed: true, structural_changed: true };
    } else {
      diff = zeroDiff(this.config.frame.diff_threshold, safeImage.width, safeImage.height);
    }
    const binding: import('../contracts/types.js').RefBinding = {
      ref: '',
      target_id: this.targetId,
      session_id: this.sessionId,
      epoch: this.epoch,
      frame_seq: raw.seq,
      tree_hash: treeHash,
    };
    const rawUrls = new Map<string, string>();
    if (raw.structure) {
      for (const frame of raw.structure.frames) {
        if (frame.url !== undefined) rawUrls.set(frame.frame_path.join('\u0000'), frame.url);
      }
      const mainFrame = raw.structure.frames.find(
        (frame) => frame.frame_path.length === 1 && frame.frame_path[0] === 'main',
      );
      if (raw.structure.facts.url !== undefined) rawUrls.set('main', raw.structure.facts.url);
      else if (mainFrame?.url !== undefined) rawUrls.set('main', mainFrame.url);
    }
    const frame: StaticFrameRecord = {
      targetId: this.targetId,
      sessionId: this.sessionId,
      epoch: this.epoch,
      seq: raw.seq,
      captureSeq: raw.seq,
      artifactSeq,
      reused,
      captureTs,
      publishedAtMonoMs: observed,
      stableSinceMonoMs: this._lastChangeObservedMonoMs,
      rawFingerprint: rawFp,
      treeHash,
      imageArtifact: imageArtifact!,
      imageSha: safeImage.sha256,
      imageMime: safeImage.mime,
      imageWidth: safeImage.width,
      imageHeight: safeImage.height,
      imageBytes: safeImage.bytes.length,
      geometryDigest: raw.coordinate_model.geometry_digest,
      coordinateModelId: raw.coordinate_model.model_id,
      coordinateModel: raw.coordinate_model,
      refByNodeId: refs.refByNodeId,
      nodeIdByRef: refs.nodeIdByRef,
      indexByRef: refs.indexByRef,
      nodes: normalized.nodes,
      nodesById: new Map(normalized.nodes.map((node) => [node.node_id, node])),
      safeTree,
      binding,
      rawUrls,
      luma,
    };
    if (raw.structure?.facts.foreground_app !== undefined) {
      frame.foregroundApp = raw.structure.facts.foreground_app;
    }
    this._current = frame;
    // 新静止帧已重新通过配对证明：旧的失效快照不再是“最近静止帧”，
    // 清除以免 auto_health 在 current 有效时仍报告 stale/stale_reason。
    this._lastStatic = null;
    // static 帧成为唯一执行依据后清除实时元素快照，后续再失效时由新的
    // 元素稳定性证据决定是否重建，避免两套 ref 命名空间并行。
    this.clearLiveExecutable();
    this._phase = 'valid';
    // 配对成功的新静止帧一并更新直播流：图未变也可通过层级/staticSeq
    // 变化让 Explorer 收到“恢复可执行”的状态转换，同时不重复绑定旧 ref。
    this.recordLive({
      raw,
      safeImage,
      tier: 'static',
      diff,
      staticSeq: frame.seq,
      treeHash,
      safeTree,
      captureTs,
      observed,
    });
    this._latestDynamic = { ...input.dynamic, diff, pairOk: true };
    this._stateVersion += 1;
    this.clearHealthReason('FRAME_UNSTABLE');
    this.clearHealthReason('frame_pair_rejected');
    this.notifyWaiters();
    return { accepted: true, published: true, invalidated: input.invalidated, static: frame };
  }

  invalidateFor(reason: StaleReason, observed = this.clock.mono_now_ms()): void {
    // 显式失效（租约/测试/外部状态变化）没有新的元素稳定性证据，立即撤销
    // 实时元素可执行快照，避免把旧结构当成仍可操作。
    this.clearLiveExecutable();
    this.previousElementKeys = null;
    this._completeSamples = 0;
    if (reason === 'session_idle') this.suspendForIdle();
    else if (reason === 'session_closed' || reason === 'epoch_retired') this.retireEpoch(reason);
    else if (reason === 'disposed') this.dispose();
    else {
      const didInvalidate = this.invalidate(reason, observed);
      if (didInvalidate) this.bump();
    }
  }

  /** Idle: synchronously invalidate current static and make late samples stale. */
  suspendForIdle(): void {
    const now = this.clock.mono_now_ms();
    this.invalidate('session_idle', now);
    this.clearLiveExecutable();
    this.previousElementKeys = null;
    // Idle 后旧预览图不再新鲜；重新激活时必须从新的采集重建。
    this._latestLive = null;
    this.idleSuspended = true;
    this.closedReason = 'session_idle';
    this.bump();
  }

  /** Reactivate the same epoch after idle: all visual evidence must be rebuilt. */
  reactivate(): void {
    if (this.disposed) return;
    this.idleSuspended = false;
    this.closedReason = null;
    this._current = null;
    this.clearLiveExecutable();
    this.previousElementKeys = null;
    this._lastStatic = null;
    this._latestDynamic = null;
    this._latestLive = null;
    this.baseline = null;
    this._completeSamples = 0;
    this._phase = 'empty';
    this._lastChangeObservedMonoMs = 0;
    this._stableSinceMonoMs = 0;
    this._lastCompleteSampleMonoMs = 0;
    this.lastCaptureMonoMs = -Infinity;
    this.bump();
  }

  /** Retire an epoch/session: all bindings and samples become unusable. */
  retireEpoch(reason: 'session_closed' | 'epoch_retired' = 'epoch_retired'): void {
    const now = this.clock.mono_now_ms();
    this.invalidate(reason, now);
    this.clearLiveExecutable();
    this.previousElementKeys = null;
    this._latestLive = null;
    this.idleSuspended = true;
    this.closedReason = reason === 'session_closed' ? 'session_closed' : null;
    this._phase = 'invalidated';
    this.bump();
  }

  /** Dispose permanently closes the gate and wakes waiters to observe closure. */
  dispose(): void {
    if (this.disposed) return;
    const now = this.clock.mono_now_ms();
    this.invalidate('disposed', now);
    this.clearLiveExecutable();
    this.previousElementKeys = null;
    this._latestLive = null;
    this.disposed = true;
    this.idleSuspended = true;
    this.closedReason = 'disposed';
    this.bump();
  }

  private closedError(): AutomationError | null {
    if (this.closedReason === 'disposed') {
      return new AutomationError('ADAPTER_UNAVAILABLE', '插件正在关闭', {
        details: { reason: 'disposed' },
      });
    }
    if (this.closedReason === 'session_idle' || this.closedReason === 'session_closed') {
      return new AutomationError('SESSION_NOT_FOUND', '会话当前不可用', {
        details: { reason: this.closedReason },
      });
    }
    return null;
  }

  async waitForChange(
    afterVersion: number,
    deadline: { readonly mono_deadline_ms: number },
    signal: AbortSignal,
  ): Promise<void> {
    if (this._stateVersion !== afterVersion) return;
    if (signal.aborted) {
      throw new AutomationError('CANCELLED', '操作已取消', { retryable: false });
    }
    const remaining = deadline.mono_deadline_ms - this.clock.mono_now_ms();
    if (remaining <= 0) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: import('../ports/core.js').TimerHandle | null = null;
      const clean = (): void => {
        if (timer) timer.cancel();
        timer = null;
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(waiter);
      };
      const done = (): void => {
        if (settled) return;
        settled = true;
        clean();
        resolve();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clean();
        reject(new AutomationError('CANCELLED', '操作已取消', { retryable: false }));
      };
      const waiter: Waiter = { resolve: done };
      this.waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = this.clock.setTimeout(done, Math.max(0, remaining));
    });
  }

  async waitForStatic(opts: FrameGateWaitOptions): Promise<StaticFrameRecord> {
    const deadline = this.clock.mono_now_ms() + Math.max(0, opts.timeout_ms);
    const quiet = Math.max(0, opts.quiet_ms);
    for (;;) {
      if (opts.signal.aborted) {
        throw new AutomationError('CANCELLED', '等待静止帧已取消', { retryable: false });
      }
      const closed = this.closedError();
      if (closed && !this._current) throw closed;
      const now = this.clock.mono_now_ms();
      if (this._current && this._phase === 'valid') {
        const remainingQuiet = this._current.stableSinceMonoMs + quiet - now;
        if (remainingQuiet <= 0) return this._current;
        if (now >= deadline) {
          throw new AutomationError('STABILITY_TIMEOUT', '在截止前未满足静止等待条件');
        }
        const wake =
          remainingQuiet < deadline - now
            ? { mono_deadline_ms: now + remainingQuiet }
            : { mono_deadline_ms: deadline };
        await this.waitForChange(this._stateVersion, wake, opts.signal);
        continue;
      }
      if (now >= deadline) {
        throw new AutomationError('STABILITY_TIMEOUT', '在截止前未出现有效静止帧');
      }
      if (this._latestDynamic && this.idleSuspended) {
        const err = this.closedError();
        if (err) throw err;
      }
      await this.waitForChange(this._stateVersion, { mono_deadline_ms: deadline }, opts.signal);
    }
  }

  // Session-scoped subscriptions send settings through SessionManager; the gate
  // itself exposes safe text/name helpers for assertions and summaries.
  nodeText(frame: StaticFrameRecord, index: number): string | undefined {
    return frame.safeTree.nodes[index]?.text_masked;
  }

  nodeName(frame: StaticFrameRecord, index: number): string | undefined {
    return frame.safeTree.nodes[index]?.name;
  }

  waitForDynamic(opts: { timeout_ms: number; signal: AbortSignal }): Promise<DynamicObservation> {
    const deadline = this.clock.mono_now_ms() + Math.max(0, opts.timeout_ms);
    return (async () => {
      for (;;) {
        if (opts.signal.aborted) {
          throw new AutomationError('CANCELLED', '等待首样本已取消', { retryable: false });
        }
        const closed = this.closedError();
        if (closed && !this._latestDynamic) throw closed;
        if (this._latestDynamic) return this._latestDynamic;
        if (this.clock.mono_now_ms() >= deadline) {
          throw new AutomationError('STABILITY_TIMEOUT', '在截止前未取得任何观察样本');
        }
        await this.waitForChange(this._stateVersion, { mono_deadline_ms: deadline }, opts.signal);
      }
    })();
  }

  async ensureSafeTreeArtifact(frame: StaticFrameRecord): Promise<string> {
    if (frame.safeTreeArtifact) return frame.safeTreeArtifact;
    let serialized = JSON.stringify(frame.safeTree);
    let bytes = new TextEncoder().encode(serialized);
    if (bytes.length > MAX_SAFE_TREE_FILE_BYTES) {
      const truncatedTree: SafeTree = {
        ...frame.safeTree,
        nodes: frame.safeTree.nodes.slice(0, Math.max(1, (frame.safeTree.nodes.length / 2) | 0)),
        truncated: true,
      };
      serialized = JSON.stringify(truncatedTree);
      bytes = new TextEncoder().encode(serialized);
      while (bytes.length > MAX_SAFE_TREE_FILE_BYTES && truncatedTree.nodes.length > 1) {
        truncatedTree.nodes = truncatedTree.nodes.slice(
          0,
          Math.max(1, Math.floor(truncatedTree.nodes.length / 2)),
        );
        bytes = new TextEncoder().encode(JSON.stringify(truncatedTree));
      }
    }
    const stored = await this.artifacts.putSafe({
      scope: 'tree',
      media_type: 'application/json',
      bytes,
      name: `${frame.seq}.safe.json`,
      target_key: this.targetId,
      epoch: frame.epoch,
      seq: frame.seq,
      meta: { tree_hash: frame.treeHash },
    });
    frame.safeTreeArtifact = stored.uri;
    return stored.uri;
  }
}

/** Human-readable dynamic summary text without touching raw node values. */
export function dynamicSummary(
  obs: DynamicObservation | null,
  safeTextHint = '界面变化中，仅可观察，无可用元素',
): string {
  if (!obs || !obs.structurePresent || !obs.safeTree) return safeTextHint;
  const nodes = obs.safeTree.nodes;
  const visibleTexts = nodes
    .filter((node) => node.visible && (node.text_masked || node.name))
    .slice(0, 8)
    .map((node) => `${node.role}: ${truncateText(node.text_masked ?? node.name ?? '', 80).value}`);
  return visibleTexts.length > 0 ? visibleTexts.join(' | ') : '界面变化中，仅可观察，无可用元素';
}

export function frameEnvelope(
  frame: StaticFrameRecord,
  epoch: string,
): import('../contracts/types.js').FrameEnvelope {
  return {
    schema_version: SCHEMA_VERSION as 1,
    target_id: frame.targetId,
    session_id: frame.sessionId,
    epoch,
    seq: frame.seq,
    capture_ts: frame.captureTs,
    kind: 'static',
    status: 'valid',
    valid: true,
    observation_only: false,
    refs_executable: true,
    image: {
      mime: frame.imageMime,
      width: frame.imageWidth,
      height: frame.imageHeight,
      artifact: frame.imageArtifact,
      capture_seq: frame.captureSeq,
      artifact_seq: frame.artifactSeq,
      reused: frame.reused,
      sha256: frame.imageSha,
    },
    structure: {
      parsed_artifact: frame.safeTreeArtifact ?? null,
      tree_hash: frame.treeHash,
      capture_seq: frame.captureSeq,
      frame_path: ['main'],
    },
    coordinate: frame.coordinateModel as unknown as Record<string, unknown>,
    diff: null,
    redaction: frame.safeTree.redaction,
  };
}

export { REDACTION_TEXT, sha256 };
