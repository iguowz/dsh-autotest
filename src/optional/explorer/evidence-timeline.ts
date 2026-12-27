/**
 * Evidence timeline projection.
 *
 * The persisted report is already redacted and immutable. This pure projection
 * turns its steps, action timestamps, and manifest file descriptors into one
 * deterministic reading stream so the browser can browse screenshots and logs
 * without re-reading every binary artifact up front. Ordering follows the
 * execution semantics (per step: before → step → after → failure), while
 * timestamps are kept only for display.
 */

import type { ActionOverlay, EvidenceTimelineItem } from '../../contracts/types.js';
export type { EvidenceTimelineItem } from '../../contracts/types.js';

export interface TimelineStepSource {
  index: number;
  action: string;
  status: string;
  attempts: number;
  duration_ms: number;
  error_code: string | null;
  started_at_ms?: number | null;
  finished_at_ms?: number | null;
}

export interface TimelineActionSource {
  step: number;
  action: string;
  outcome: string;
  error_code?: string;
  at: number;
}

export interface TimelineFileSource {
  path: string;
  kind: string;
  mime: string;
  bytes: number;
  step?: number;
  phase?: 'before' | 'after' | 'failure';
  stale?: boolean;
  action_overlay?: ActionOverlay;
}

type TimelinePhase = 'before' | 'after' | 'failure' | null;

/** 投影后的附件条目：entry 对外输出，order 仅作为同路径的确定性兜底排序键。 */
interface ProjectedArtifact {
  entry: EvidenceTimelineItem;
  order: number;
}

/**
 * 一个步骤组内按阅读顺序拆分的附件桶；下方字段顺序就是最终输出顺序。
 * 用显式分桶代替“整体按 at_ms/rank 排序”，保证每步的 before → step → after
 * 不被其他步骤的同一阶段或同一毫秒时间戳穿插。
 */
interface StepBucket {
  index: number;
  beforeImages: ProjectedArtifact[];
  beforeStructures: ProjectedArtifact[];
  stepEvents: EvidenceTimelineItem[];
  afterImages: ProjectedArtifact[];
  afterStructures: ProjectedArtifact[];
  unphasedFiles: ProjectedArtifact[];
  failureImages: ProjectedArtifact[];
  failureStructures: ProjectedArtifact[];
}

function createStepBucket(index: number): StepBucket {
  return {
    index,
    beforeImages: [],
    beforeStructures: [],
    stepEvents: [],
    afterImages: [],
    afterStructures: [],
    unphasedFiles: [],
    failureImages: [],
    failureStructures: [],
  };
}

/**
 * 用 UTF-16 代码单元比较代替 localeCompare：不依赖宿主语言环境，同一份 manifest
 * 在任何机器上都会投影出完全一致的时间线；同一语义桶内按附件路径排序，因此
 * 多个“执行前”附件也有稳定且可复现的顺序。
 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareProjectedArtifacts(left: ProjectedArtifact, right: ProjectedArtifact): number {
  const byPath = compareText(left.entry.artifact_path ?? '', right.entry.artifact_path ?? '');
  // 路径相同（manifest 正常不会重复）时按输入序号兜底，不依赖 sort 的稳定性。
  return byPath !== 0 ? byPath : left.order - right.order;
}

/** 将同一语义桶的附件按路径稳定追加到输出，时间戳不参与桶内排序。 */
function appendArtifactsSorted(target: EvidenceTimelineItem[], bucket: ProjectedArtifact[]): void {
  bucket.sort(compareProjectedArtifacts);
  for (const artifact of bucket) target.push(artifact.entry);
}

/**
 * 把步骤附件归入阅读阶段：before 截图先于 before 结构/附注，after 截图先于
 * after 结构，failure 相关放在该步骤最后。旧证据缺少 phase 时不按文件名猜测
 * 方向，统一放到 after 之后、failure 之前，避免把无法判定的附件插到错误一侧。
 */
function stepBucketFor(group: StepBucket, phase: TimelinePhase, isImage: boolean): ProjectedArtifact[] {
  // 执行前截图优先于同阶段的结构快照/附注，避免日志压住视觉证据。
  if (phase === 'before') return isImage ? group.beforeImages : group.beforeStructures;
  // 执行后截图与结构快照同样先图后文，紧跟在步骤事件之后。
  if (phase === 'after') return isImage ? group.afterImages : group.afterStructures;
  // 失败现场（含挂靠到失败步骤的 failure/last_static.*）排在该步骤最后。
  if (phase === 'failure') return isImage ? group.failureImages : group.failureStructures;
  // phase 缺失时无法判定处于步骤前后，放在步骤事件与 after 之后、failure 之前。
  return group.unphasedFiles;
}

function safeDuration(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function filePhase(path: string, phase: TimelineFileSource['phase'] | undefined): TimelinePhase {
  if (phase !== undefined) return phase;
  if (path.startsWith('failure/')) return 'failure';
  return null;
}

function phaseLabel(phase: TimelinePhase): string {
  if (phase === 'before') return '执行前';
  if (phase === 'after') return '执行后';
  if (phase === 'failure') return '失败现场';
  return '';
}

function titleForFile(file: TimelineFileSource, phase: TimelinePhase): string {
  const isImage = file.kind === 'frame' || file.mime.startsWith('image/');
  if (isImage) {
    if (phase === 'failure' || file.path.startsWith('failure/')) return '失败现场截图';
    return file.step !== undefined ? `步骤 ${file.step} ${phase === 'after' ? '后' : '前'}截图` : '执行截图';
  }
  if (file.step !== undefined) {
    const suffix = phase === 'after' ? '后' : phase === 'before' ? '前' : '';
    return `步骤 ${file.step} ${suffix}结构快照`;
  }
  return file.path;
}

function summaryForFile(file: TimelineFileSource, phase: TimelinePhase, isImage: boolean): string {
  const parts: string[] = [];
  if (phase !== null && phase !== undefined) parts.push(phaseLabel(phase));
  parts.push(isImage ? '图片附件' : '日志附件');
  parts.push(`${file.mime} · ${file.bytes} B`);
  return parts.join(' · ');
}

/**
 * Build the timeline in deterministic semantic order: every executed step owns
 * one group, groups are ordered by step index, and each group always reads
 * before images → before structures → step event → after images → after
 * structures → unphased leftovers → failure evidence. Run-wide attachments
 * follow all step groups. Timestamps are still resolved (with the legacy
 * action-chain/report-bound fallbacks) and preserved on each item for display,
 * but they no longer decide ordering: legacy reports without step timestamps and
 * same-millisecond steps previously interleaved or front-loaded before-shots.
 */
export function buildEvidenceTimeline(input: {
  started_at_ms: number;
  finished_at_ms: number;
  steps: readonly TimelineStepSource[];
  action_chain?: readonly TimelineActionSource[];
  files: readonly TimelineFileSource[];
}): EvidenceTimelineItem[] {
  const actionAt = new Map<number, number>();
  for (const entry of input.action_chain ?? []) actionAt.set(entry.step, entry.at);
  const stepStart = new Map<number, number>();
  const stepFinish = new Map<number, number>();
  const fallbackStart = input.started_at_ms > 0 ? input.started_at_ms : input.finished_at_ms;
  const fallbackFinish = input.finished_at_ms > 0 ? input.finished_at_ms : fallbackStart;
  for (const step of input.steps) {
    const actionTime = actionAt.get(step.index) ?? fallbackFinish;
    const explicitStart = step.started_at_ms;
    const explicitFinish = step.finished_at_ms;
    const finish =
      typeof explicitFinish === 'number' && Number.isFinite(explicitFinish) && explicitFinish > 0
        ? explicitFinish
        : actionTime;
    const start =
      typeof explicitStart === 'number' && Number.isFinite(explicitStart) && explicitStart > 0
        ? explicitStart
        : Math.max(fallbackStart, finish - safeDuration(step.duration_ms));
    stepStart.set(step.index, Math.min(start, finish));
    stepFinish.set(step.index, finish);
  }

  // 步骤组按 index 升序（异常数据同一 index 时保持输入相对顺序），不按时间戳
  // 重排：legacy 报告缺少步骤时间、同毫秒或时间倒置时，仍能保证每步的
  // before → step → after 连续出现，且步骤顺序与真实执行顺序一致。
  const orderedSteps = input.steps
    .map((step, position) => ({ step, position }))
    // 只为已执行步骤产生步骤事件；not_run 占位不生成日志条目。
    .filter(({ step }) => step.status !== 'not_run')
    .sort((left, right) => left.step.index - right.step.index || left.position - right.position);

  const buckets = new Map<number, StepBucket>();
  const bucketFor = (index: number): StepBucket => {
    let bucket = buckets.get(index);
    if (bucket === undefined) {
      bucket = createStepBucket(index);
      buckets.set(index, bucket);
    }
    return bucket;
  };

  for (const { step } of orderedSteps) {
    const finish = stepFinish.get(step.index) ?? fallbackFinish;
    const detailParts = [
      `状态 ${step.status}`,
      `尝试 ${step.attempts} 次`,
      `耗时 ${safeDuration(step.duration_ms)} ms`,
    ];
    if (step.error_code !== null) detailParts.push(`错误 ${step.error_code}`);
    // 步骤事件保留真实完成时间 at_ms 供界面显示；它固定落在本步骤 before
    // 之后、after 之前，不参与按时间重排。
    bucketFor(step.index).stepEvents.push({
      id: `step:${step.index}`,
      kind: 'log',
      at_ms: finish,
      step: step.index,
      phase: null,
      title: `步骤 ${step.index} · ${step.action}`,
      summary: detailParts.join(' · '),
      status: step.status,
      artifact_path: null,
      media_type: null,
      bytes: null,
    });
  }

  // 失败现场附件（manifest 中通常不带 step）挂到首个失败/取消步骤的 after 之后；
  // 若没有可挂靠的失败步骤（如启动阶段失败），退化为所有步骤组之后、全局附件之前。
  const failureAnchor = orderedSteps.find(
    ({ step }) => step.status === 'failed' || step.status === 'cancelled',
  )?.step.index;
  const orphanFailureImages: ProjectedArtifact[] = [];
  const orphanFailureStructures: ProjectedArtifact[] = [];
  const globalArtifacts: ProjectedArtifact[] = [];

  for (const [order, file] of input.files.entries()) {
    const isImage = file.kind === 'frame' || file.mime.startsWith('image/');
    const phase = filePhase(file.path, file.phase);
    let at = fallbackFinish;
    if (file.step !== undefined) {
      if (phase === 'before') at = stepStart.get(file.step) ?? fallbackStart;
      else if (phase === 'after') at = stepFinish.get(file.step) ?? fallbackFinish;
      else at = stepFinish.get(file.step) ?? fallbackFinish;
    } else if (phase === 'failure') {
      // 失败现场沿用失败步骤的完成时间做展示，与上方 failureAnchor 的挂靠位置一致。
      at = failureAnchor !== undefined ? (stepFinish.get(failureAnchor) ?? fallbackFinish) : fallbackFinish;
    } else if (file.path === 'metrics.jsonl') {
      // Metrics aggregate the whole run, so place them at completion after
      // step events; individual metric samples remain inside the file.
      at = fallbackFinish;
    }
    const entry: EvidenceTimelineItem = {
      id: `artifact:${file.path}`,
      kind: isImage ? 'image' : 'log',
      at_ms: Number.isFinite(at) ? at : fallbackFinish,
      step: file.step ?? null,
      phase,
      title: titleForFile(file, phase),
      summary: summaryForFile(file, phase, isImage),
      status: file.stale === true ? 'stale' : null,
      artifact_path: file.path,
      media_type: file.mime,
      bytes: file.bytes,
      ...(file.action_overlay !== undefined ? { action_overlay: file.action_overlay } : {}),
    };
    const artifact: ProjectedArtifact = { entry, order };
    // 带有 step 的附件归属对应步骤组。即使该 step 不在 steps 中（或恰好是
    // not_run），仍按同一 index 位置输出真实附件而不是丢弃，组内没有步骤事件。
    if (file.step !== undefined && Number.isFinite(file.step)) {
      stepBucketFor(bucketFor(file.step), phase, isImage).push(artifact);
      continue;
    }
    // 未标 step 的 failure 附件：有失败步骤时紧跟该步骤的 after 之后，
    // 否则进入独立的失败收尾区；两者都先图后文。
    if (phase === 'failure') {
      if (failureAnchor !== undefined) {
        stepBucketFor(bucketFor(failureAnchor), phase, isImage).push(artifact);
      } else if (isImage) {
        orphanFailureImages.push(artifact);
      } else {
        orphanFailureStructures.push(artifact);
      }
      continue;
    }
    // health/report/run/summary/metrics 等全局附件不归属任何步骤，统一收尾。
    globalArtifacts.push(artifact);
  }

  const timeline: EvidenceTimelineItem[] = [];
  for (const bucket of [...buckets.values()].sort((left, right) => left.index - right.index)) {
    // 组内顺序是用户可读的固定语义：before 图 → before 结构 → 步骤事件 →
    // after 图 → after 结构 → 未标注 phase → failure 图 → failure 结构/上下文。
    appendArtifactsSorted(timeline, bucket.beforeImages);
    appendArtifactsSorted(timeline, bucket.beforeStructures);
    for (const event of bucket.stepEvents) timeline.push(event);
    appendArtifactsSorted(timeline, bucket.afterImages);
    appendArtifactsSorted(timeline, bucket.afterStructures);
    appendArtifactsSorted(timeline, bucket.unphasedFiles);
    appendArtifactsSorted(timeline, bucket.failureImages);
    appendArtifactsSorted(timeline, bucket.failureStructures);
  }
  // 没有失败步骤可挂靠的 failure 附件放在全部步骤之后、全局附件之前。
  appendArtifactsSorted(timeline, orphanFailureImages);
  appendArtifactsSorted(timeline, orphanFailureStructures);
  // 全局附件（health/report/run/summary/metrics 等）排在最后，按路径稳定排序，
  // 不再因回退时间戳而混入步骤组之间。
  appendArtifactsSorted(timeline, globalArtifacts);
  return timeline;
}
