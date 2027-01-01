import {
  CASE_LEASE_HEARTBEAT_MS,
  CASE_LEASE_TTL_MS,
  DISPOSE_GRACE_MS,
  MAX_ACTION_CHAIN,
  MAX_SAFE_TREE_FILE_BYTES,
  PLUGIN_VERSION,
  VALID_CASE_ID,
} from '../contracts/constants.js';
import {
  AutomationError,
  exitCodeForError,
  isAutomationError,
  safeErrorOf,
  toAutomationError,
  type ErrorCode,
  type SafeError,
} from '../contracts/errors.js';
import type {
  ActionName,
  Assertion,
  CaseId,
  CaseMemoryIssue,
  CaseMemorySummary,
  CaseResult,
  CaseRun,
  CaseStep,
  CaseStepResult,
  EvidenceManifest,
  EvidencePolicy,
  EvidenceReport,
  EvidenceView,
  ElementMemoryOutcome,
  NormalizedCaseDefinition,
  RedactionMeta,
  SafeTree,
} from '../contracts/types.js';
import type { RuntimeCore, TargetRuntime } from './runtime-core.js';
import { NEED } from './runtime-core.js';
import type { ObservationService } from './observation-service.js';
import type { ActionService, ActRequest } from './action-service.js';
import type { ObservabilityService } from './observability-service.js';
import type { StaticFrameRecord } from './element-resolver.js';
import { buildEvidenceTimeline } from '../optional/explorer/evidence-timeline.js';
import { parseActionOverlay } from './action-overlay.js';
import { decodeImage } from './image-codec.js';

/** 可选的用例进度观测回调：只报告真实已开始/已落定步骤，不参与控制与证据裁决。 */
export interface CaseProgressEvent {
  case_id: string;
  step_total: number;
  completed_steps: number;
  active_step: number | null;
  last_status: 'running' | 'passed' | 'failed' | 'cancelled';
}

export type CaseProgressListener = (event: CaseProgressEvent) => void;
import { validateCaseDefinition, validateEvidenceRuntimeOverride } from './case-dsl.js';
import { linkSignals, sleep, throwIfAborted } from './async.js';
import { truncateText } from './canonical.js';

type Phase = 'before' | 'after';

/** 动作后未达到静止条件时，用最近一次完整脱敏样本补齐 after 证据。 */
interface LiveEvidenceSnapshot {
  imageBytes: Uint8Array;
  imageSha256: string;
  safeTree: SafeTree;
  treeHash: string;
}

interface StagedFrame {
  step: number;
  phase: Phase;
  frame: StaticFrameRecord | null;
  /** 仅当 frame 为 null：来自实时安全帧的 after 快照，不伪造静止帧序号。 */
  live?: LiveEvidenceSnapshot;
}

interface RunningCase {
  controller: AbortController;
  done: Promise<CaseResult | null>;
}

const ACTION_STEP_ACTIONS = new Set<CaseStep['action']>([
  'click',
  'swipe',
  'input',
  'set_text',
  'key',
  'home',
  'back',
  'launch',
  'install',
  'uninstall',
  'navigate',
  'switch_context',
]);

const READ_RETRY_CODES = new Set<ErrorCode>([
  'ADAPTER_UNAVAILABLE',
  'FRAME_STALE',
  'STABILITY_TIMEOUT',
  'ELEMENT_NOT_FOUND',
]);

function markdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\r', ' ').replaceAll('\n', ' ');
}

function markdownText(value: string): string {
  return value.replaceAll('`', "'").replaceAll('<', '‹').replaceAll('>', '›').replace(/\r?\n/g, ' ');
}

function errorFor(
  code: ErrorCode,
  message: string,
  details?: Record<string, string | number | boolean | null>,
): AutomationError {
  return new AutomationError(code, message, {
    retryable: false,
    ...(details ? { details } : {}),
  });
}

/**
 * Executes declarative JSON cases with case-scoped attachment/lease ownership,
 * heartbeat renewal, fail-fast steps, bounded retry rules, redacted evidence and
 * a single exit-code mapping shared with the CLI.
 */
export class CaseService {
  private readonly running = new Map<CaseId, RunningCase>();
  private readonly disposeController = new AbortController();
  private disposing = false;

  constructor(
    private readonly core: RuntimeCore,
    private readonly observation: ObservationService,
    private readonly actions: ActionService,
    private readonly observability: ObservabilityService,
  ) {}

  private asStartupSafeError(error: unknown): AutomationError {
    return toAutomationError(error, 'INTERNAL_ERROR');
  }

  private buildAssertionList(step: CaseStep): {
    assertions: Assertion[];
    defaultFramePath?: string[];
    continueOnFailure: boolean;
  } {
    if (Array.isArray(step.assertions) && step.assertions.length > 0) {
      const result: { assertions: Assertion[]; defaultFramePath?: string[]; continueOnFailure: boolean } = {
        assertions: step.assertions,
        continueOnFailure: step.continue_on_failure ?? true,
      };
      if (step.frame_path !== undefined) result.defaultFramePath = [...step.frame_path];
      return result;
    }
    const assertion: Assertion = { that: step.that! };
    if (step.by !== undefined) assertion.by = step.by as import('../contracts/types.js').ElementLocator;
    if (step.within !== undefined) assertion.within = step.within;
    if (step.frame_path !== undefined) assertion.frame_path = [...step.frame_path];
    if (step.expected !== undefined) assertion.expected = step.expected;
    if (step.op !== undefined) assertion.op = step.op;
    if (step.case_sensitive !== undefined) assertion.case_sensitive = step.case_sensitive;
    return { assertions: [assertion], continueOnFailure: true };
  }

  private buildActionRequest(
    definition: NormalizedCaseDefinition,
    step: CaseStep,
    index: number,
    caseId: string,
    leaseId: string,
    remainingStep: number,
  ): { req: ActRequest; cmdId: string } {
    const short = caseId.replace(/^case-/, '');
    const cmdId = `cs-${short}-${String(index + 1).padStart(3, '0')}`;
    const action = step.action as ActionName;
    const params: Record<string, unknown> = {};
    switch (action) {
      case 'click':
        if (step.button !== undefined) params.button = step.button;
        if (step.count !== undefined) params.count = step.count;
        break;
      case 'swipe':
        params.from = step.from;
        params.to = step.to;
        if (step.duration_ms !== undefined) params.duration_ms = step.duration_ms;
        break;
      case 'input':
      case 'set_text':
        params.text = step.text;
        break;
      case 'key':
        params.key = step.key;
        break;
      case 'launch':
        params.package = step.app;
        if (step.activity !== undefined) {
          // Normalized activity is either pkg/.X, pkg/full.Class or pkg.Class.
          params.activity = step.activity;
        }
        break;
      case 'install':
        params.package = step.app;
        params.apk_path = step.apk_path;
        break;
      case 'uninstall':
        params.package = step.app;
        if (step.keep_data !== undefined) params.keep_data = step.keep_data;
        break;
      case 'navigate':
        params.url = step.url;
        break;
      case 'switch_context':
        params.frame_path = step.frame_path ?? ['main'];
        break;
      case 'home':
      case 'back':
        break;
      default:
        break;
    }
    const req: ActRequest = {
      target_id: '',
      lease_id: leaseId,
      cmd_id: cmdId,
      action,
      params,
      timeout_ms: Math.max(1000, Math.min(600_000, Math.floor(remainingStep))),
    };
    if (step.by !== undefined) req.by = step.by;
    if (step.memory_key !== undefined) req.memory_key = step.memory_key;
    if (
      step.frame_path !== undefined &&
      (step.memory_key !== undefined ||
        (step.by !== undefined && step.by.type !== 'ref' && step.by.type !== 'point'))
    ) {
      req.frame_path = [...step.frame_path];
    }
    if (step.within !== undefined) req.within = step.within;
    if (step.wait !== undefined && action !== 'switch_context') {
      const wait: NonNullable<ActRequest['wait']> = {};
      if (step.wait.stable !== undefined) wait.stable = step.wait.stable;
      if (step.wait.quiet_ms !== undefined) wait.quiet_ms = step.wait.quiet_ms;
      // Leave wait.timeout_ms as the normalized default; ActionService post-wait
      // derives its actual deadline from the step/case bounds.
      if (step.wait.timeout_ms !== undefined) wait.timeout_ms = step.wait.timeout_ms;
      req.wait = wait;
    }
    return { req, cmdId };
  }

  private stepStartFrame(runtime: TargetRuntime | undefined): StaticFrameRecord | null {
    // 智能等待可先于配对静止帧收敛；无 static 时复用当前可执行实时帧，
    // 保证下一步骤仍有 before 证据/叠加，而不是缺失操作前截图。
    return runtime?.gate.currentStatic() ?? runtime?.gate.currentExecutableFrame() ?? null;
  }

  private frameBySeq(runtime: TargetRuntime, seq: number | null | undefined): StaticFrameRecord | null {
    if (seq === null || seq === undefined) return null;
    const current = runtime.gate.currentStatic();
    if (current && current.seq === seq) return current;
    return null;
  }

  private stageFrame(
    candidates: StagedFrame[],
    step: number,
    phase: Phase,
    frame: StaticFrameRecord | null,
  ): void {
    if (frame) candidates.push({ step, phase, frame });
  }

  private liveEvidenceSnapshot(runtime: TargetRuntime, sinceMono: number): LiveEvidenceSnapshot | null {
    const live = runtime.gate.latestLive();
    // 只接受指定时刻（after 证据用动作派发完成时刻）之后采集并处理的完整脱敏
    // 样本；同时校验采集开始时刻，避免动作前启动、动作后才完成的在途采集
    // 被当作操作后截图。实时帧不进入静态序号，仅补齐 after 图像/安全树。
    if (live === null || live.observedAtMonoMs < sinceMono || live.capturedAtMonoMs < sinceMono) {
      return null;
    }
    const observedStart = runtime.lastObservedCaptureStartedMonoMs;
    if (observedStart !== undefined && observedStart < sinceMono) return null;
    return this.toLiveEvidenceSnapshot(live);
  }

  private toLiveEvidenceSnapshot(
    live: NonNullable<ReturnType<TargetRuntime['gate']['latestLive']>>,
  ): LiveEvidenceSnapshot | null {
    if (live.image.byteLength <= 0 || live.image.data.byteLength !== live.image.byteLength) return null;
    return {
      imageBytes: live.image.data,
      imageSha256: live.image.sha256,
      safeTree: live.safeTree,
      treeHash: live.treeHash ?? live.safeTree.tree_hash,
    };
  }

  private liveSnapshotForFrame(
    runtime: TargetRuntime,
    frame: StaticFrameRecord | null,
  ): LiveEvidenceSnapshot | null {
    if (frame === null || frame.imageArtifact !== '') return null;
    const live = runtime.gate.latestLive();
    // 只有同内容实时安全帧可替换实时可执行快照的缺省图片产物。
    if (live === null || live.treeHash !== frame.treeHash) return null;
    return this.toLiveEvidenceSnapshot(live);
  }

  private async captureLiveEvidence(
    runtime: TargetRuntime,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<LiveEvidenceSnapshot | null> {
    const live = await this.core.captureLiveNow(runtime, signal, timeoutMs);
    return live === null ? null : this.toLiveEvidenceSnapshot(live);
  }

  /** 判断两张实时证据是否已基本稳定：画面允许小比例像素变化，安全树允许少量
   * 文本/计数/节点差异；大面积画面运动或结构大比例变化仍视为动画进行中。 */
  private liveEvidenceSettled(previous: LiveEvidenceSnapshot, current: LiveEvidenceSnapshot): boolean {
    if (previous.imageSha256 === current.imageSha256 && previous.treeHash === current.treeHash) {
      return true;
    }
    return (
      this.evidenceImagesMostlySimilar(previous.imageBytes, current.imageBytes) &&
      this.evidenceTreesMostlySimilar(previous.safeTree, current.safeTree)
    );
  }

  /** 逐像素比较两张安全截图：变化像素占比不超过 2% 视为基本同一画面。 */
  private evidenceImagesMostlySimilar(previousBytes: Uint8Array, currentBytes: Uint8Array): boolean {
    try {
      const previous = decodeImage(previousBytes, {
        maxPixels: 4_000_000,
        maxBytes: 16 * 1024 * 1024,
      });
      const current = decodeImage(currentBytes, {
        maxPixels: 4_000_000,
        maxBytes: 16 * 1024 * 1024,
      });
      if (previous.width !== current.width || previous.height !== current.height) return false;
      const total = previous.width * previous.height;
      if (total <= 0) return true;
      let changed = 0;
      for (let index = 0; index < total; index += 1) {
        const offset = index * 4;
        const delta =
          Math.abs(previous.rgba[offset]! - current.rgba[offset]!) +
          Math.abs(previous.rgba[offset + 1]! - current.rgba[offset + 1]!) +
          Math.abs(previous.rgba[offset + 2]! - current.rgba[offset + 2]!);
        if (delta > 48) changed += 1;
      }
      return changed / total <= 0.02;
    } catch {
      // 任一帧无法解码时退回严格比较（哈希已不相等），避免误判为已稳定。
      return false;
    }
  }

  /** 安全树结构比较：允许文本/名称/状态变化与少量节点增删，要求结构匹配率 ≥95%。 */
  private evidenceTreesMostlySimilar(previous: SafeTree, current: SafeTree): boolean {
    if (previous.tree_hash === current.tree_hash) return true;
    const a = previous.nodes;
    const b = current.nodes;
    const maxCount = Math.max(a.length, b.length);
    if (maxCount === 0) return true;
    if (Math.abs(a.length - b.length) > Math.max(1, Math.floor(maxCount * 0.02))) return false;
    const count = Math.min(a.length, b.length);
    let matched = 0;
    for (let index = 0; index < count; index += 1) {
      const left = a[index]!;
      const right = b[index]!;
      const samePath =
        left.frame_path.length === right.frame_path.length &&
        left.frame_path.every((part, partIndex) => part === right.frame_path[partIndex]);
      if (
        samePath &&
        left.role === right.role &&
        left.bounds_rounded.x === right.bounds_rounded.x &&
        left.bounds_rounded.y === right.bounds_rounded.y &&
        left.bounds_rounded.w === right.bounds_rounded.w &&
        left.bounds_rounded.h === right.bounds_rounded.h &&
        left.enabled === right.enabled &&
        left.visible === right.visible &&
        left.clickable === right.clickable &&
        left.inputable === right.inputable &&
        left.selected === right.selected &&
        left.checked === right.checked
      ) {
        matched += 1;
      }
    }
    return matched / maxCount >= 0.95;
  }

  /**
   * 滑动后的稳定取证：动作派发返回只代表触摸事件注入结束，页面惯性滚动/
   * 跨页切换动画可能仍在进行。静默等待后反复补采新的实时样本，直到连续两帧
   * 基本稳定（允许时钟/计数等小范围差异，不要求哈希完全一致）或时间预算耗尽，
   * 返回最后一帧作为 after；首个基线复用动作后已采集的实时帧，通常只需再补采
   * 1~2 帧。
   */
  private async settleSwipeEvidence(
    runtime: TargetRuntime,
    options: {
      sinceMono: number;
      quietMs: number;
      maxWaitMs: number;
      signal: AbortSignal;
    },
  ): Promise<LiveEvidenceSnapshot | null> {
    let previous = this.liveEvidenceSnapshot(runtime, options.sinceMono);
    let latest = previous;
    const deadline = this.core.clock.mono_now_ms() + Math.max(0, options.maxWaitMs);
    // 两次确认采样之间至少间隔静默窗口；给 180ms 下限避免极短间隔把动画中的
    // 两个相邻帧误判为稳定，上限 500ms 控制额外耗时。
    const quiet = Math.min(500, Math.max(180, options.quietMs));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const remaining = deadline - this.core.clock.mono_now_ms();
      if (remaining < 150 || options.signal.aborted) break;
      if (previous !== null) {
        try {
          await sleep(
            this.core.clock,
            Math.min(quiet, Math.max(0, deadline - this.core.clock.mono_now_ms())),
            options.signal,
          );
        } catch {
          // 取消/超时只停止继续补采，不影响已经 applied 的动作判定。
          break;
        }
      }
      const left = deadline - this.core.clock.mono_now_ms();
      if (left < 150 || options.signal.aborted) break;
      const captured = await this.captureLiveEvidence(runtime, Math.min(3000, left), options.signal);
      if (captured === null) break;
      latest = captured;
      if (previous !== null && this.liveEvidenceSettled(previous, captured)) {
        return captured;
      }
      previous = captured;
    }
    return latest;
  }

  private safeCaseName(name: string): string {
    const redacted = this.core.redactor.redactText(name).text;
    return truncateText(redacted, 200).value;
  }

  /**
   * 用例/证据生命周期审计：只记录安全计数、状态与错误码，不写步骤内容、输入值
   * 或树文本。审计独立追加，写入失败只降级健康，不影响已生成的报告与结果。
   */
  private async auditLifecycle(input: {
    event_type: 'case.started' | 'case.finished' | 'evidence.completed' | 'evidence.incomplete';
    kind: 'case' | 'evidence';
    outcome: 'ok' | 'failed' | 'cancelled';
    principal_id: string;
    target_id: string;
    case_id: string;
    error_code?: string | null;
    duration_ms?: number | null;
    session_id?: string;
    epoch?: string;
    lease_id?: string | null;
    details_safe: Record<string, import('../contracts/errors.js').SafeDetail>;
  }): Promise<void> {
    await this.core.audit({
      occurred_at: this.core.clock.wall_now_ms(),
      principal_id: input.principal_id,
      target_id: input.target_id,
      case_id: input.case_id,
      event_type: input.event_type,
      kind: input.kind,
      outcome: input.outcome,
      ...(input.error_code !== undefined ? { error_code: input.error_code } : {}),
      ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
      ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
      ...(input.lease_id !== undefined && input.lease_id !== null ? { lease_id: input.lease_id } : {}),
      details_safe: input.details_safe,
    });
  }

  private readActionChain(
    chain: Array<{
      step: number;
      cmd_id?: string;
      action: string;
      outcome: string;
      error_code?: string;
      at: number;
    }>,
  ): {
    chain: Array<{
      step: number;
      cmd_id?: string;
      action: string;
      outcome: string;
      error_code?: string;
      at: number;
    }>;
    truncated: boolean;
  } {
    if (chain.length <= MAX_ACTION_CHAIN) return { chain: [...chain], truncated: false };
    return { chain: chain.slice(chain.length - MAX_ACTION_CHAIN), truncated: true };
  }

  private async releaseCaseResources(
    runtime: TargetRuntime | undefined,
    casePrincipal: string,
    caseId: string,
    targetId: string,
    leaseId: string | null,
  ): Promise<{ leaseReleased: boolean }> {
    let leaseReleased = false;
    if (leaseId && runtime) {
      try {
        const result = await this.core.lease(casePrincipal, {
          action: 'release',
          target_id: targetId,
          lease_id: leaseId,
          timeout_ms: 2000,
        });
        leaseReleased = true;
        void result;
      } catch {
        leaseReleased = false;
      }
    }
    try {
      await this.core.detach(casePrincipal, { target_id: targetId, timeout_ms: 2000 });
    } catch {
      // Detach is idempotent; lease release above was already attempted.
    }
    if (runtime) this.core.caseFinished(runtime, caseId);
    return { leaseReleased };
  }

  async run(
    parent_principal_id: string,
    req: { case: unknown; evidence?: unknown },
    signal?: AbortSignal,
    onProgress?: CaseProgressListener,
  ): Promise<CaseResult> {
    if (this.disposing) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '插件正在关闭', {
        retryable: false,
        details: { reason: 'disposing' },
      });
    }
    throwIfAborted(signal);
    const definition = validateCaseDefinition(req.case, {
      expectedConfig: { static_quiet_ms: this.core.config.frame.static_quiet_ms },
    });
    let override: Partial<EvidencePolicy> = {};
    if (req.evidence !== undefined) {
      try {
        override = validateEvidenceRuntimeOverride(req.evidence);
      } catch (error) {
        const auto = toAutomationError(error, 'INVALID_ARGUMENT');
        if (auto.safe.code === 'CASE_INVALID') {
          throw new AutomationError('INVALID_ARGUMENT', auto.safe.message, {
            retryable: false,
            details: auto.safe.details ?? {},
          });
        }
        throw auto;
      }
    }
    throwIfAborted(signal);
    // Target resolution is pre-run validation; no case directory is created on failure.
    const target = await this.core.resolveTarget(
      definition.target,
      parent_principal_id,
      signal,
      Math.min(10_000, definition.timeout_ms),
    );
    const effectivePolicy: EvidencePolicy = {
      screenshots: override.screenshots ?? definition.evidence.screenshots,
      structures: override.structures ?? definition.evidence.structures,
      metrics: override.metrics ?? definition.evidence.metrics,
    };
    const caseId = this.core.ids.next('case');
    const casePrincipal = `case:${caseId}`;
    const safeName = this.safeCaseName(definition.name);
    const startedWall = this.core.clock.wall_now_ms();
    const startedMono = this.core.clock.mono_now_ms();
    const caseDeadline = startedMono + definition.timeout_ms;
    const caseController = new AbortController();
    const caseSignalLink = linkSignals(signal, caseController.signal, this.disposeController.signal);
    const caseSignal = caseSignalLink.signal;
    const baseRedaction: RedactionMeta = {
      applied: true,
      policy_version: this.core.config.derived.redaction_policy_version,
      text_masks: 0,
      image_masks: 0,
    };

    let resolveDone!: (value: CaseResult | null) => void;
    const done = new Promise<CaseResult | null>((resolve) => {
      resolveDone = resolve;
    });
    this.running.set(caseId, { controller: caseController, done });

    try {
      // Startup evidence creation failures are tool-level errors, not CaseResults.
      try {
        await this.core.artifacts.beginEvidence({
          case_id: caseId,
          case_name_safe: safeName,
          case_hash: definition.case_hash,
          dsl_version: 1,
          started_at: startedWall,
          plugin_version: PLUGIN_VERSION,
          principal_id: parent_principal_id,
          target_id: target.target_id,
          evidence_policy: effectivePolicy,
          redaction: baseRedaction,
          generator: { name: 'dsh-autotest', version: PLUGIN_VERSION },
        });
      } catch (error) {
        throw toAutomationError(error, 'INTERNAL_ERROR');
      }
      const evidenceRoot = this.core.artifacts.evidenceRoot ?? '';
      const runRecord: CaseRun = {
        case_id: caseId,
        case_hash: definition.case_hash,
        case_name_safe: safeName,
        dsl_version: 1,
        status: 'running',
        finish_reason: null,
        error_safe_json: null,
        principal_id: parent_principal_id,
        target_id: target.target_id,
        target_kind: target.kind,
        epoch: null,
        lease_id: null,
        plugin_version: PLUGIN_VERSION,
        dsh_version: null,
        started_at: startedWall,
        finished_at: null,
        duration_ms: null,
        evidence_status: 'in_progress',
        evidence_root: evidenceRoot,
        evidence_rel_dir: caseId,
        evidence_uri: `automation://evidence/${caseId}`,
        report_uri: null,
        steps_total: definition.steps.length,
        steps_passed: 0,
        steps_failed: 0,
        steps_not_run: 0,
        steps_cancelled: 0,
      };
      try {
        await this.core.stateStore.transaction((tx) => tx.cases.upsert(runRecord));
      } catch (error) {
        try {
          await this.core.artifacts.abortEvidence({
            case_id: caseId,
            reason_code: 'EVIDENCE_FAILED',
            error: safeErrorOf(error, 'INTERNAL_ERROR'),
            finished_at: this.core.clock.wall_now_ms(),
          });
        } catch {
          // The original startup error is more useful to the caller.
        }
        throw new AutomationError('INTERNAL_ERROR', '用例索引写入失败，未启动执行', {
          retryable: false,
          details: { reason: 'state_store_unavailable' },
        });
      }
      // 用例一旦进入索引立即留痕；即便后续步骤失败/取消，也有 case_id 可追溯。
      await this.auditLifecycle({
        event_type: 'case.started',
        kind: 'case',
        outcome: 'ok',
        principal_id: parent_principal_id,
        target_id: target.target_id,
        case_id: caseId,
        details_safe: {
          status: 'running',
          target_kind: target.kind,
          steps_total: definition.steps.length,
          evidence_status: 'in_progress',
        },
      });

      // Initialize every step as not_run; executed steps overwrite their row.
      const stepResults: CaseStepResult[] = definition.steps.map((step, i) => ({
        index: i + 1,
        id: step.id ?? null,
        action: step.action,
        status: 'not_run',
        attempts: 0,
        duration_ms: 0,
        cmd_id: null,
        error_code: null,
        error: null,
        frame_seq_before: null,
        frame_seq_after: null,
      }));
      const notifyProgress = (
        activeStep: number | null,
        lastStatus: CaseProgressEvent['last_status'],
      ): void => {
        if (onProgress === undefined) return;
        const completedSteps = stepResults.reduce(
          (count, step) => count + (step.status === 'not_run' ? 0 : 1),
          0,
        );
        try {
          // 观测者异常（例如持久化瞬时失败）不能中断 CaseService 的租约与证据收尾。
          onProgress({
            case_id: caseId,
            step_total: definition.steps.length,
            completed_steps: completedSteps,
            active_step: activeStep,
            last_status: lastStatus,
          });
        } catch {
          // 进度上报失败只影响界面显示，真实执行结果仍由报告和 CaseResult 决定。
        }
      };
      notifyProgress(null, 'running');
      let status: 'passed' | 'failed' | 'cancelled' = 'passed';
      let finishReason: CaseResult['finish_reason'] = 'completed';
      let finalError: SafeError | null = null;
      let failedStep: number | null = null;
      const actionChain: Array<{
        step: number;
        cmd_id?: string;
        action: string;
        outcome: string;
        error_code?: string;
        at: number;
      }> = [];
      const warnings: string[] = [];
      const staged: StagedFrame[] = [];
      const metricsLines: Array<Record<string, unknown>> = [];
      let runtime: TargetRuntime | undefined;
      let leaseId: string | null = null;
      let leaseReleased = false;
      let heartbeatTimer: import('../ports/core.js').TimerHandle | null = null;
      let leaseLostController: AbortController | null = null;
      let leaseLostError: AutomationError | null = null;
      let heartbeatStopped = false;
      let heartbeatInFlight = false;
      let cleanupDone = false;
      const leaseLostSignal = new AbortController();
      leaseLostController = leaseLostSignal;

      const stopHeartbeat = (): void => {
        heartbeatStopped = true;
        if (heartbeatTimer) {
          heartbeatTimer.cancel();
          heartbeatTimer = null;
        }
      };
      const cleanup = async (): Promise<void> => {
        if (cleanupDone) return;
        cleanupDone = true;
        stopHeartbeat();
        const result = await this.releaseCaseResources(
          runtime,
          casePrincipal,
          caseId,
          target.target_id,
          leaseId,
        );
        leaseReleased = result.leaseReleased;
      };

      try {
        throwIfAborted(caseSignal);
        const attachTimeout = Math.max(100, Math.min(10_000, definition.timeout_ms));
        await this.core.attach(
          casePrincipal,
          { target_id: target.target_id, timeout_ms: attachTimeout },
          caseSignal,
        );
        runtime = this.core.runtimes.get(target.target_id);
        if (!runtime || runtime.state !== 'active') {
          throw new AutomationError('SESSION_NOT_FOUND', '用例会话未能激活', {
            retryable: true,
            details: { reason: 'not_attached' },
          });
        }
        this.core.caseStarted(runtime, caseId);
        const remainingBeforeLease = Math.max(
          100,
          Math.min(10_000, caseDeadline - this.core.clock.mono_now_ms()),
        );
        const leaseResult = await this.core.lease(
          casePrincipal,
          {
            action: 'acquire',
            target_id: target.target_id,
            mode: 'exclusive',
            ttl_ms: CASE_LEASE_TTL_MS,
            wait_inflight_ms: Math.min(5_000, Math.max(0, remainingBeforeLease)),
            timeout_ms: remainingBeforeLease,
          },
          caseSignal,
        );
        leaseId = String(leaseResult.lease_id);
        // Heartbeat starts only after a successful grant. Each tick renews via
        // the same LeaseManager path; failure aborts the active step immediately.
        const heartbeat = async (): Promise<void> => {
          if (heartbeatStopped || !leaseId) return;
          if (heartbeatInFlight) return;
          heartbeatInFlight = true;
          try {
            await this.core.lease(casePrincipal, {
              action: 'renew',
              target_id: target.target_id,
              lease_id: leaseId,
              ttl_ms: CASE_LEASE_TTL_MS,
              timeout_ms: 2000,
            });
            if (heartbeatStopped || !leaseId) return;
            heartbeatTimer = this.core.clock.setTimeout(() => {
              heartbeatTimer = null;
              void heartbeat();
            }, CASE_LEASE_HEARTBEAT_MS);
          } catch (error) {
            const auto = isAutomationError(error) ? error : errorFor('LEASE_EXPIRED', '租约心跳失败');
            if (!leaseLostError) {
              leaseLostError = auto;
              leaseLostController?.abort(auto);
            }
          } finally {
            heartbeatInFlight = false;
          }
        };
        heartbeatTimer = this.core.clock.setTimeout(() => {
          heartbeatTimer = null;
          void heartbeat();
        }, CASE_LEASE_HEARTBEAT_MS);

        for (let i = 0; i < definition.steps.length; i += 1) {
          const step = definition.steps[i]!;
          const stepResult = stepResults[i]!;
          if (caseSignal.aborted) {
            const lostAtStart = leaseLostError as AutomationError | null;
            if (lostAtStart) {
              status = 'failed';
              finishReason = 'lease_lost';
              finalError = lostAtStart.safe;
              failedStep = i + 1;
              stepResult.status = 'failed';
              stepResult.error_code = lostAtStart.safe.code;
              stepResult.error = lostAtStart.safe;
            } else {
              status = 'cancelled';
              finishReason = 'cancelled';
              finalError = errorFor('CASE_CANCELLED', '用例已取消').safe;
              failedStep = i + 1;
              stepResult.status = 'cancelled';
              stepResult.error_code = 'CASE_CANCELLED';
              stepResult.error = finalError;
            }
            notifyProgress(i + 1, lostAtStart ? 'failed' : 'cancelled');
            break;
          }
          const stepStartMono = this.core.clock.mono_now_ms();
          // 记录真实墙钟起止时间，供报告时间线按步骤定位截图/日志；仅增加可选
          // 字段，旧报告仍可按 action_chain 回退，不影响既有 DSL/结果语义。
          stepResult.started_at_ms = this.core.clock.wall_now_ms();
          notifyProgress(i + 1, 'running');
          if (stepStartMono >= caseDeadline) {
            status = 'failed';
            finishReason = 'timeout';
            finalError = errorFor('CASE_TIMEOUT', '用例总时限已到').safe;
            failedStep = i + 1;
            stepResult.status = 'failed';
            stepResult.error_code = 'CASE_TIMEOUT';
            stepResult.error = finalError;
            stepResult.finished_at_ms = this.core.clock.wall_now_ms();
            notifyProgress(i + 1, 'failed');
            break;
          }
          const stepDeadline = Math.min(
            caseDeadline,
            stepStartMono + (step.timeout_ms ?? caseDeadline - stepStartMono),
          );
          const retryMax = Math.max(1, step.retry?.max_attempts ?? 1);
          const backoff = step.retry?.backoff_ms ?? 250;
          const isAction = ACTION_STEP_ACTIONS.has(step.action);
          let holderId: string | null = null;
          try {
            const need = step.action === 'metrics' ? NEED.PERF : NEED.STATIC;
            holderId = this.core.acquireTransientHolder(runtime, casePrincipal, need);
          } catch (error) {
            const auto = toAutomationError(error, 'ADAPTER_UNAVAILABLE');
            status = 'failed';
            finishReason = 'step_error';
            finalError = auto.safe;
            failedStep = i + 1;
            stepResult.status = 'failed';
            stepResult.error_code = auto.safe.code;
            stepResult.error = auto.safe;
            actionChain.push({
              step: i + 1,
              action: step.action,
              outcome: 'failed',
              error_code: auto.safe.code,
              at: this.core.clock.wall_now_ms(),
            });
            stepResult.finished_at_ms = this.core.clock.wall_now_ms();
            notifyProgress(i + 1, 'failed');
            break;
          }
          let beforeFrame: StaticFrameRecord | null = this.stepStartFrame(runtime);
          let beforeLive: LiveEvidenceSnapshot | null = this.liveSnapshotForFrame(runtime, beforeFrame);
          let afterFrame: StaticFrameRecord | null = null;
          let afterLive: LiveEvidenceSnapshot | null = null;
          let stepActionCompletedMono: number | null = null;
          let stepPassed = false;
          let stepError: AutomationError | null = null;
          let stepFinishReason: CaseResult['finish_reason'] | null = null;
          let stepCancelled = false;
          let stepCmdId: string | null = null;
          let postWait: Record<string, unknown> | undefined;
          let preparedActionRequest: ActRequest | null = null;
          let stepTimedOut = false;
          let stepLeaseLost = false;

          const signalForStep = linkSignals(caseSignal, leaseLostController!.signal);
          try {
            for (let attempt = 1; attempt <= retryMax; attempt += 1) {
              if (stepCancelled || stepPassed) break;
              if (signalForStep.signal.aborted) {
                const lostDuringStep = leaseLostError as AutomationError | null;
                if (lostDuringStep) {
                  stepLeaseLost = true;
                  stepError = lostDuringStep;
                  stepFinishReason = 'lease_lost';
                } else {
                  stepCancelled = true;
                }
                break;
              }
              const now = this.core.clock.mono_now_ms();
              if (now >= caseDeadline) {
                stepTimedOut = true;
                stepError = errorFor('CASE_TIMEOUT', '用例总时限已到');
                stepFinishReason = 'timeout';
                break;
              }
              const remainingStep = stepDeadline - now;
              if (remainingStep <= 0) {
                stepTimedOut = true;
                stepError = errorFor('CASE_TIMEOUT', '步骤时限已到');
                stepFinishReason = 'timeout';
                break;
              }
              if (remainingStep < 100) {
                stepTimedOut = true;
                stepError = errorFor('CASE_TIMEOUT', '步骤剩余时限不足');
                stepFinishReason = 'timeout';
                break;
              }
              stepResult.attempts += 1;
              const attemptController = new AbortController();
              const attemptLink = linkSignals(signalForStep.signal, attemptController.signal);
              let attemptTimedOut = false;
              const timeoutTimer = this.core.clock.setTimeout(() => {
                attemptTimedOut = true;
                attemptController.abort(new Error('step timeout'));
              }, remainingStep);
              try {
                beforeFrame = this.stepStartFrame(runtime) ?? beforeFrame;
                beforeLive = this.liveSnapshotForFrame(runtime, beforeFrame);
                if (isAction) {
                  if (remainingStep < 1000) {
                    stepTimedOut = true;
                    stepError = errorFor('CASE_TIMEOUT', '动作步骤剩余时限不足 1000ms');
                    stepFinishReason = 'timeout';
                    break;
                  }
                  // 动作服务在派发前必然等待可执行帧；步骤开始时若首帧尚未发布
                  // （真机采集慢于 attach/lease），提前在同一剩余时限内等待，
                  // 让操作前证据与 overlay 对齐动作实际准备使用的帧，而不是
                  // 因 stepStartFrame 为空丢失 before 截图/标注。
                  if (beforeFrame === null) {
                    try {
                      beforeFrame = await this.core.waitExecutableFrame(
                        runtime,
                        Math.max(1, remainingStep - 100),
                        attemptLink.signal,
                      );
                      beforeLive = this.liveSnapshotForFrame(runtime, beforeFrame);
                    } catch (error) {
                      throw toAutomationError(error, 'FRAME_STALE');
                    }
                  }
                  if (stepCmdId === null) {
                    const built = this.buildActionRequest(
                      definition,
                      step,
                      i,
                      caseId,
                      leaseId!,
                      remainingStep,
                    );
                    stepCmdId = built.cmdId;
                    // Put target_id into the request after constructing it.
                    (built.req as { target_id: string }).target_id = target.target_id;
                    preparedActionRequest = built.req;
                  }
                  // For retried action steps, preflight the static frame before
                  // submitting so transient stability failures do not create commands.
                  if (retryMax > 1) {
                    try {
                      await this.core.waitCurrentStatic(runtime, remainingStep, attemptLink.signal);
                    } catch (error) {
                      throw toAutomationError(error, 'FRAME_STALE');
                    }
                  }
                  // Update the actual overall timeout to the current remaining bound.
                  const reqForAttempt: ActRequest = {
                    ...preparedActionRequest!,
                    timeout_ms: Math.max(1000, Math.min(600_000, Math.floor(remainingStep))),
                  };
                  const result = await this.actions.act(casePrincipal, reqForAttempt, attemptLink.signal);
                  // 适配器派发动作真正返回的单调时刻（ActionService 不把它持久化）；
                  // after 证据只接受该时刻之后启动采集的样本，旧协议回放时退回步骤起点。
                  const actionCompletedMono =
                    typeof result.action_completed_at_mono_ms === 'number'
                      ? result.action_completed_at_mono_ms
                      : stepStartMono;
                  stepActionCompletedMono = actionCompletedMono;
                  if (result.memory !== undefined && result.memory !== null) {
                    stepResult.memory = result.memory as ElementMemoryOutcome;
                  }
                  const overlay = parseActionOverlay(result.action_overlay);
                  const actionBefore = result.before as { seq?: unknown } | null | undefined;
                  // 只有动作实际使用的静止帧就是本步骤记录的操作前帧时，叠加
                  // 几何才与写入证据的截图同帧；否则宁可不标注，避免坐标错位。
                  if (overlay !== null && beforeFrame !== null && actionBefore?.seq === beforeFrame.seq) {
                    stepResult.action_overlay = overlay;
                  }
                  postWait = (result.post_wait as Record<string, unknown> | undefined) ?? undefined;
                  if (postWait && (postWait.timed_out === true || postWait.stable === false)) {
                    warnings.push('STABILITY_TIMEOUT');
                  }
                  const afterMark = result.after as { seq?: number } | null | undefined;
                  stepResult.frame_seq_before = beforeFrame?.seq ?? null;
                  stepResult.frame_seq_after = typeof afterMark?.seq === 'number' ? afterMark.seq : null;
                  afterFrame = this.frameBySeq(runtime, stepResult.frame_seq_after);
                  // wait.stable=false 时 ActionService 会直接返回当前仍有效的静止帧，
                  // 它可能是动作前那一帧；同序号且未发生稳定等待的旧帧不能当 after。
                  if (
                    afterFrame !== null &&
                    beforeFrame !== null &&
                    afterFrame.seq === beforeFrame.seq &&
                    postWait?.stable !== true &&
                    afterFrame.publishedAtMonoMs < actionCompletedMono
                  ) {
                    afterFrame = null;
                  }
                  if (afterFrame === null) {
                    // 智能等待成功或超时但尚无静止帧时，只复用动作完成之后采集的
                    // 安全实时帧；动作前的旧帧/滑动进行中的在途采集一律拒绝。
                    afterLive = this.liveEvidenceSnapshot(runtime, actionCompletedMono);
                    const remainingForShot = stepDeadline - this.core.clock.mono_now_ms();
                    // 滑动由下方 settleSwipeEvidence 统一做“连续两帧一致”的稳定
                    // 取证，避免把动画进行中的单帧当作 after；其它动作缺图时补采。
                    if (step.action !== 'swipe' && afterLive === null && remainingForShot >= 250) {
                      afterLive = await this.captureLiveEvidence(
                        runtime,
                        Math.min(3000, remainingForShot - 100),
                        attemptLink.signal,
                      );
                    }
                  }
                  if (step.action === 'swipe') {
                    const remainingForSettle = stepDeadline - this.core.clock.mono_now_ms();
                    if (remainingForSettle >= 300 && !attemptLink.signal.aborted) {
                      const configuredQuiet =
                        typeof postWait?.quiet_ms === 'number'
                          ? postWait.quiet_ms
                          : typeof step.wait?.quiet_ms === 'number'
                            ? step.wait.quiet_ms
                            : this.core.config.frame.static_quiet_ms;
                      // 动作终态后后台会立即恢复配对采集；稳定取证期间先暂停后台
                      // 轮询并抢占在途慢采集，避免每次补采都排在配对采集之后拖长耗时。
                      this.core.preemptCaptureForAction(runtime);
                      let settled: LiveEvidenceSnapshot | null = null;
                      try {
                        settled = await this.settleSwipeEvidence(runtime, {
                          sinceMono: actionCompletedMono,
                          quietMs: configuredQuiet,
                          maxWaitMs: Math.min(3500, remainingForSettle - 100),
                          signal: attemptLink.signal,
                        });
                      } finally {
                        this.core.resumeCaptureAfterAction(runtime);
                      }
                      if (settled !== null) {
                        // 已有静止 after 帧且内容与稳定实时帧一致则保留静止帧；
                        // 否则用已确认稳定的实时帧替换，并清掉可能指向动画中帧的序号。
                        if (afterFrame === null || afterFrame.imageSha !== settled.imageSha256) {
                          afterFrame = null;
                          stepResult.frame_seq_after = null;
                          afterLive = settled;
                        }
                      }
                    }
                  }
                  if (step.action === 'input' || step.action === 'set_text') {
                    stepResult.input_summary = {
                      text_length: [...(step.text ?? '')].length,
                      redacted: true,
                    };
                  }
                  stepPassed = true;
                  stepError = null;
                  stepResult.status = 'passed';
                  stepResult.error = null;
                  stepResult.error_code = null;
                  break;
                }
                if (step.action === 'wait_stable') {
                  const quiet = step.quiet_ms ?? this.core.config.frame.static_quiet_ms;
                  if (quiet > remainingStep) {
                    stepTimedOut = true;
                    stepError = errorFor('CASE_TIMEOUT', 'quiet_ms 超过步骤剩余时限');
                    stepFinishReason = 'timeout';
                    break;
                  }
                  const result = await this.observation.waitStable(
                    casePrincipal,
                    {
                      target_id: target.target_id,
                      quiet_ms: quiet,
                      timeout_ms: Math.max(100, Math.min(600_000, remainingStep)),
                    },
                    attemptLink.signal,
                  );
                  stepResult.frame_seq_before = beforeFrame?.seq ?? null;
                  stepResult.frame_seq_after = typeof result.seq === 'number' ? result.seq : null;
                  afterFrame = this.frameBySeq(runtime, stepResult.frame_seq_after);
                  stepPassed = true;
                  stepResult.status = 'passed';
                  stepResult.error = null;
                  stepResult.error_code = null;
                  break;
                }
                if (step.action === 'assert') {
                  const built = this.buildAssertionList(step);
                  const result = await this.observation.assertBatch(
                    casePrincipal,
                    {
                      target_id: target.target_id,
                      assertions: built.assertions,
                      ...(built.defaultFramePath !== undefined ? { frame_path: built.defaultFramePath } : {}),
                      continue_on_failure: built.continueOnFailure,
                      timeout_ms: Math.max(100, Math.min(600_000, remainingStep)),
                    },
                    attemptLink.signal,
                  );
                  const assertionList = result.results as NonNullable<CaseStepResult['assertions']>;
                  stepResult.assertions = assertionList;
                  const frameInfo = result.frame as { seq: number };
                  stepResult.frame_seq_before = frameInfo.seq;
                  stepResult.frame_seq_after = frameInfo.seq;
                  const used = this.frameBySeq(runtime, frameInfo.seq);
                  if (used) {
                    beforeFrame = used;
                    afterFrame = used;
                  } else {
                    beforeFrame = used ?? beforeFrame;
                    afterFrame = null;
                  }
                  beforeLive = this.liveSnapshotForFrame(runtime, beforeFrame);
                  if (result.passed === true) {
                    stepPassed = true;
                    stepResult.status = 'passed';
                    stepResult.error = null;
                    stepResult.error_code = null;
                    break;
                  }
                  const failed = (result.results as Array<{ passed: boolean; error_code?: ErrorCode }>).find(
                    (item) => !item.passed && item.error_code !== undefined,
                  );
                  const code = failed?.error_code ?? 'CASE_FAILED';
                  stepError = errorFor(code, '用例断言未通过', {
                    failed_count: Number(result.failed_count ?? 0),
                  });
                  stepFinishReason = 'assertion_failed';
                  break;
                }
                if (step.action === 'metrics') {
                  const duration = Math.max(100, step.duration_ms ?? 1000);
                  if (remainingStep < duration) {
                    stepTimedOut = true;
                    stepError = errorFor('CASE_TIMEOUT', '步骤剩余时限不足以覆盖 metrics 窗口');
                    stepFinishReason = 'timeout';
                    break;
                  }
                  await sleep(this.core.clock, duration, attemptLink.signal);
                  const scope = step.scope ?? 'target';
                  const result = await this.observability.metrics(
                    casePrincipal,
                    {
                      scope,
                      ...(scope !== 'plugin' ? { target_id: target.target_id } : {}),
                      window_ms: duration,
                    },
                    attemptLink.signal,
                  );
                  stepResult.metrics = result;
                  if (effectivePolicy.metrics) {
                    metricsLines.push({
                      step: i + 1,
                      recorded_at: this.core.clock.wall_now_ms(),
                      ...result,
                    });
                  }
                  stepResult.frame_seq_before = beforeFrame?.seq ?? null;
                  afterFrame = runtime.gate.currentStatic() ?? null;
                  stepResult.frame_seq_after = afterFrame?.seq ?? null;
                  stepPassed = true;
                  stepResult.status = 'passed';
                  stepResult.error = null;
                  stepResult.error_code = null;
                  break;
                }
                stepError = errorFor('CASE_INVALID', '未知步骤动作');
                stepFinishReason = 'step_error';
                break;
              } catch (error) {
                const auto = isAutomationError(error) ? error : toAutomationError(error, 'INTERNAL_ERROR');
                if (attemptTimedOut || this.core.clock.mono_now_ms() >= stepDeadline) {
                  stepTimedOut = true;
                  stepError = errorFor('CASE_TIMEOUT', '用例或步骤超时', { phases: 'step' });
                  stepFinishReason = 'timeout';
                } else if (leaseLostError as AutomationError | null) {
                  const lostError = leaseLostError as unknown as AutomationError;
                  stepLeaseLost = true;
                  stepError = lostError;
                  stepFinishReason = 'lease_lost';
                } else if (caseSignal.aborted) {
                  stepCancelled = true;
                } else {
                  stepError = auto;
                }
                const retryable = !stepFinishedWithSpecificError(stepFinishReason)
                  ? isRetryableForStep(step.action, auto)
                  : false;
                if (
                  !stepPassed &&
                  !stepCancelled &&
                  !stepTimedOut &&
                  !stepLeaseLost &&
                  retryable &&
                  attempt < retryMax
                ) {
                  const left = stepDeadline - this.core.clock.mono_now_ms();
                  if (left <= backoff) {
                    stepTimedOut = true;
                    stepError = errorFor('CASE_TIMEOUT', '重试退避超过步骤剩余时限');
                    stepFinishReason = 'timeout';
                    break;
                  }
                  try {
                    await sleep(this.core.clock, backoff, signalForStep.signal);
                  } catch (sleepError) {
                    if (leaseLostError as AutomationError | null) {
                      stepLeaseLost = true;
                      stepError = leaseLostError as unknown as AutomationError;
                      stepFinishReason = 'lease_lost';
                    } else if (caseSignal.aborted) {
                      stepCancelled = true;
                    }
                    void sleepError;
                  }
                  continue;
                }
                stepFinishReason = stepFinishReason ?? 'step_error';
                break;
              } finally {
                timeoutTimer.cancel();
                attemptLink.dispose();
              }
            }
          } finally {
            signalForStep.dispose();
          }
          stepResult.duration_ms = Math.max(0, this.core.clock.mono_now_ms() - stepStartMono);
          stepResult.finished_at_ms = this.core.clock.wall_now_ms();
          if (holderId) this.core.releaseHolder(runtime, holderId);

          // Normalize final state of the step.
          if (stepPassed) {
            stepResult.status = 'passed';
            stepResult.error = null;
            stepResult.error_code = null;
            if (postWait !== undefined) stepResult.post_wait = postWait;
            if (stepResult.cmd_id === null) stepResult.cmd_id = stepCmdId;
            actionChain.push({
              step: i + 1,
              ...(stepCmdId ? { cmd_id: stepCmdId } : {}),
              action: step.action,
              outcome: 'passed',
              at: this.core.clock.wall_now_ms(),
            });
            const validAfter = runtime.gate.currentStatic();
            if (validAfter && afterFrame && validAfter.seq === afterFrame.seq) afterFrame = validAfter;
            else if (
              validAfter &&
              step.action === 'wait_stable' &&
              validAfter.seq === stepResult.frame_seq_after
            )
              afterFrame = validAfter;
            else afterFrame = null;
            // wait.stable 超时或实时界面仍在动画时没有 afterFrame；用动作期间
            // 已采集的最新脱敏实时帧补齐操作后截图，避免成功动作缺少 after 证据。
            if (afterFrame === null && isAction) {
              if (afterLive === null) {
                afterLive = this.liveEvidenceSnapshot(runtime, stepActionCompletedMono ?? stepStartMono);
              }
            }
            if (beforeLive !== null) {
              staged.push({ step: i + 1, phase: 'before', frame: null, live: beforeLive });
            } else if (beforeFrame !== null && beforeFrame.imageArtifact !== '') {
              this.stageFrame(staged, i + 1, 'before', beforeFrame);
            }
            this.stageFrame(staged, i + 1, 'after', afterFrame);
            if (afterFrame === null && afterLive !== null) {
              staged.push({ step: i + 1, phase: 'after', frame: null, live: afterLive });
            }
            notifyProgress(null, 'passed');
            continue;
          }
          // Failure/cancellation path.
          failedStep = i + 1;
          if (stepCancelled) {
            status = 'cancelled';
            finishReason = 'cancelled';
            finalError = errorFor('CASE_CANCELLED', '用例已取消', { state: 'cancelled' }).safe;
            stepResult.status = 'cancelled';
            stepResult.error_code = 'CASE_CANCELLED';
            stepResult.error = finalError;
          } else {
            status = 'failed';
            const err = stepError ?? errorFor('CASE_FAILED', '步骤失败');
            finishReason = stepFinishReason ?? 'step_error';
            finalError = err.safe;
            stepResult.status = 'failed';
            stepResult.error_code = err.safe.code;
            stepResult.error = err.safe;
            stepResult.cmd_id = stepCmdId;
          }
          if (stepResult.cmd_id === null) stepResult.cmd_id = stepCmdId;
          if (step.memory_key !== undefined && stepResult.memory === undefined) {
            const derived = memoryOutcomeFromError(step.memory_key, finalError);
            if (derived !== undefined) stepResult.memory = derived;
          }
          actionChain.push({
            step: i + 1,
            ...(stepCmdId ? { cmd_id: stepCmdId } : {}),
            action: step.action,
            outcome: stepResult.status,
            error_code: finalError.code,
            at: this.core.clock.wall_now_ms(),
          });
          if (beforeLive !== null) {
            staged.push({ step: i + 1, phase: 'before', frame: null, live: beforeLive });
          } else if (beforeFrame !== null && beforeFrame.imageArtifact !== '') {
            this.stageFrame(staged, i + 1, 'before', beforeFrame);
          }
          const currentNow = runtime.gate.currentStatic();
          if (currentNow && afterFrame && currentNow.seq === afterFrame.seq)
            this.stageFrame(staged, i + 1, 'after', currentNow);
          notifyProgress(null, stepResult.status === 'cancelled' ? 'cancelled' : 'failed');
          break;
        }
      } catch (error) {
        // Startup (attach/lease) or unexpected case-engine failure.
        if (caseSignal.aborted && !leaseLostError && !(signal?.aborted === true)) {
          status = 'cancelled';
          finishReason = 'cancelled';
          finalError = errorFor('CASE_CANCELLED', '用例已取消').safe;
        } else if (leaseLostError as AutomationError | null) {
          const lostError = leaseLostError as unknown as AutomationError;
          status = 'failed';
          finishReason = 'lease_lost';
          finalError = lostError.safe;
        } else {
          const auto = isAutomationError(error) ? error : toAutomationError(error, 'INTERNAL_ERROR');
          status = 'failed';
          finishReason = 'startup_failed';
          finalError = auto.safe;
        }
      } finally {
        await cleanup();
      }

      // Stop any remaining step state after cancellation/failure and fill counts.
      const stepsPassed = stepResults.filter((step) => step.status === 'passed').length;
      const stepsFailed = stepResults.filter((step) => step.status === 'failed').length;
      const stepsCancelled = stepResults.filter((step) => step.status === 'cancelled').length;
      const stepsNotRun = stepResults.filter((step) => step.status === 'not_run').length;
      if (status === 'passed' && stepsPassed !== definition.steps.length) {
        status = 'failed';
        finishReason = 'step_error';
        finalError = finalError ?? errorFor('CASE_FAILED', '用例未完成全部步骤').safe;
      }
      const duration = Math.max(0, this.core.clock.mono_now_ms() - startedMono);
      const finishedAt = this.core.clock.wall_now_ms();
      const redaction: RedactionMeta = { ...baseRedaction };
      const healthSnapshot = await this.observability
        .health(parent_principal_id, { target_id: target.target_id }, undefined)
        .catch(() => null);
      const healthBytes = new TextEncoder().encode(JSON.stringify(healthSnapshot ?? { status: 'degraded' }));
      const failureFrame = runtime
        ? (runtime.gate.currentStatic() ?? runtime.gate.lastStatic()?.frame ?? null)
        : null;
      const failureStale = Boolean(runtime && !runtime.gate.currentStatic() && runtime.gate.lastStatic());
      const failureStaleReason = runtime?.gate.lastStatic()?.stale_reason;
      const usedBytesRef = { value: 0 };
      const omitted: EvidenceManifest['omitted'] = [];
      const truncatedRecords: EvidenceManifest['truncated'] = [];
      const maxRunBytes = this.core.config.evidence.max_run_bytes;
      const writtenPaths: string[] = [];
      const stepArtifacts = new Map<number, string[]>();
      // Reused static frames appear as adjacent steps' before/after evidence.
      // Cache the verified source image bytes and serialized safe tree per
      // immutable frame identity so a long case does not re-read and re-hash
      // the same artifacts for every copy; both caches are byte-bounded.
      const evidenceImageCache = new Map<string, Uint8Array>();
      const evidenceTreeCache = new Map<string, { bytes: Uint8Array; truncated: boolean }>();
      let evidenceImageCacheBytes = 0;
      let evidenceTreeCacheBytes = 0;
      const EVIDENCE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
      const EVIDENCE_CACHE_ITEM_MAX_BYTES = 8 * 1024 * 1024;
      const addStepArtifact = (step: number, path: string): void => {
        const list = stepArtifacts.get(step) ?? [];
        list.push(path);
        stepArtifacts.set(step, list);
      };
      let failureContext: CaseResult extends never
        ? never
        : import('../contracts/types.js').FailureContext | null = null;
      try {
        // Failure attachments and context have priority over optional step files.
        if (status !== 'passed' && failureFrame) {
          let failureImagePath: string | null = null;
          let failureTreePath: string | null = null;
          if (effectivePolicy.screenshots !== 'none') {
            const imageRead = await this.core.artifacts.read(failureFrame.imageArtifact, {
              max_bytes: Math.max(16 * 1024 * 1024, this.core.config.frame.max_image_bytes * 2),
            });
            if (usedBytesRef.value + imageRead.bytes.length <= maxRunBytes) {
              const stored = await this.core.artifacts.putSafe({
                scope: 'evidence',
                case_id: caseId,
                name: 'failure/last_static.jpg',
                media_type: 'image/jpeg',
                bytes: imageRead.bytes,
                kind: 'frame',
                meta: { phase: 'failure', stale: failureStale, tree_hash: failureFrame.treeHash },
              });
              failureImagePath = 'failure/last_static.jpg';
              writtenPaths.push(failureImagePath);
              usedBytesRef.value += imageRead.bytes.length;
              redaction.image_masks += failureFrame.safeTree.redaction.image_masks;
              redaction.text_masks += failureFrame.safeTree.redaction.text_masks;
              void stored;
            } else {
              omitted.push({ reason: 'case_budget', path_or_pattern: 'failure/last_static.jpg' });
            }
          }
          if (effectivePolicy.structures !== 'none') {
            const treeBytesResult = safeTreeBytes(failureFrame.safeTree);
            if (usedBytesRef.value + treeBytesResult.bytes.length <= maxRunBytes) {
              await this.core.artifacts.putSafe({
                scope: 'evidence',
                case_id: caseId,
                name: 'failure/last_static.safe.json',
                media_type: 'application/json',
                bytes: treeBytesResult.bytes,
                kind: 'tree',
                meta: { phase: 'failure', stale: failureStale, tree_hash: failureFrame.treeHash },
              });
              failureTreePath = 'failure/last_static.safe.json';
              writtenPaths.push(failureTreePath);
              usedBytesRef.value += treeBytesResult.bytes.length;
              if (treeBytesResult.truncated)
                truncatedRecords.push({ path: failureTreePath, reason: 'safe_tree_limit' });
            } else {
              omitted.push({ reason: 'case_budget', path_or_pattern: 'failure/last_static.safe.json' });
            }
          }
          failureContext = {
            schema_version: 1,
            failed_step: failedStep,
            error: finalError,
            last_static: {
              epoch: failureFrame.epoch,
              seq: failureFrame.seq,
              tree_hash: failureFrame.treeHash,
              artifact_seq: failureFrame.artifactSeq,
              reused: failureFrame.reused,
              stale: failureStale,
              ...(failureStaleReason ? { stale_reason: failureStaleReason } : {}),
              image_path: failureImagePath,
              tree_path: failureTreePath,
              available: true,
            },
            latest_dynamic_seq: runtime?.gate.latestDynamic()?.seq ?? null,
            action_chain: this.readActionChain(actionChain).chain,
            action_chain_truncated: this.readActionChain(actionChain).truncated,
            diff: (runtime?.gate.latestDynamic()?.diff ?? null) as never,
            health: {
              overall:
                (healthSnapshot?.status as 'healthy' | 'degraded' | 'unavailable' | undefined) ?? 'degraded',
              reasons: [
                ...new Set([
                  ...((healthSnapshot?.plugin as { reasons?: string[] } | undefined)?.reasons ?? []),
                  ...((healthSnapshot?.targets as Array<{ reasons?: string[] }> | undefined)?.flatMap(
                    (t) => t.reasons ?? [],
                  ) ?? []),
                ]),
              ],
              health_path: 'health.json',
            },
            artifact_paths: {
              last_static_image: failureImagePath,
              last_static_tree: failureTreePath,
            },
          };
        } else if (status !== 'passed') {
          failureContext = {
            schema_version: 1,
            failed_step: failedStep,
            error: finalError,
            last_static: null,
            latest_dynamic_seq: runtime?.gate.latestDynamic()?.seq ?? null,
            action_chain: this.readActionChain(actionChain).chain,
            action_chain_truncated: this.readActionChain(actionChain).truncated,
            diff: (runtime?.gate.latestDynamic()?.diff ?? null) as never,
            health: {
              overall:
                (healthSnapshot?.status as 'healthy' | 'degraded' | 'unavailable' | undefined) ?? 'degraded',
              reasons: (healthSnapshot?.plugin as { reasons?: string[] } | undefined)?.reasons ?? [],
              health_path: 'health.json',
            },
            artifact_paths: { last_static_image: null, last_static_tree: null },
          };
        }
        if (failureContext) {
          const contextBytes = new TextEncoder().encode(JSON.stringify(failureContext));
          // Failure context is small and mandatory; let a write failure surface
          // as incomplete evidence rather than silently dropping it.
          await this.core.artifacts.putSafe({
            scope: 'evidence',
            case_id: caseId,
            name: 'failure/context.json',
            media_type: 'application/json',
            bytes: contextBytes,
            kind: 'context',
            meta: { phase: 'failure' },
          });
          writtenPaths.push('failure/context.json');
          usedBytesRef.value += contextBytes.length;
        }

        // Step attachments: each_step writes all retained candidates; on_failure
        // promotes failed-step and recent-step attachments only when not passed.
        let ordered: StagedFrame[] = [];
        if (effectivePolicy.screenshots === 'none' && effectivePolicy.structures === 'none') ordered = [];
        else if (effectivePolicy.screenshots === 'each_step' || effectivePolicy.structures === 'each_step') {
          // Mixed modes: per candidate kind decide below; ordering is chronological.
          ordered = [...staged];
        } else if (status !== 'passed') {
          const failedOnes = staged.filter((item) => item.step === failedStep);
          const others = staged
            .filter((item) => item.step !== failedStep)
            .sort((a, b) => b.step - a.step || (a.phase === 'before' ? -1 : 1));
          ordered = [...failedOnes, ...others];
        }
        const onFailureMode =
          effectivePolicy.screenshots === 'on_failure' || effectivePolicy.structures === 'on_failure';
        for (const item of ordered) {
          const isImage = true;
          const nnn = String(item.step).padStart(3, '0');
          const imagePath = `steps/${nnn}_${item.phase}.jpg`;
          const treePath = `trees/${nnn}${item.phase === 'after' ? '.after' : ''}.safe.json`;
          const safeTree = item.frame?.safeTree ?? item.live?.safeTree;
          const treeHash = item.frame?.treeHash ?? item.live?.treeHash;
          if (safeTree === undefined || treeHash === undefined) continue;
          const beforeOverlay =
            item.phase === 'before' ? stepResults[item.step - 1]?.action_overlay : undefined;
          // Select attachment kinds according to policy. For each_step each kind
          // is written; for on_failure only when the run did not pass.
          for (const kind of ['image', 'tree'] as const) {
            const allowed =
              (kind === 'image' ? effectivePolicy.screenshots : effectivePolicy.structures) === 'each_step' ||
              (status !== 'passed' &&
                onFailureMode &&
                (kind === 'image' ? effectivePolicy.screenshots : effectivePolicy.structures) ===
                  'on_failure');
            if (!allowed) continue;
            const targetPath = kind === 'image' ? imagePath : treePath;
            let bytes: Uint8Array;
            let truncatedTree = false;
            if (kind === 'image') {
              const imageKey = item.frame ? item.frame.imageArtifact : `live:${item.live!.imageSha256}`;
              const cachedImage = evidenceImageCache.get(imageKey);
              if (cachedImage !== undefined) {
                bytes = cachedImage;
              } else if (item.frame) {
                const read = await this.core.artifacts.read(item.frame.imageArtifact, {
                  max_bytes: Math.max(16 * 1024 * 1024, this.core.config.frame.max_image_bytes * 2),
                });
                bytes = read.bytes;
                if (
                  bytes.length <= EVIDENCE_CACHE_ITEM_MAX_BYTES &&
                  evidenceImageCacheBytes + bytes.length <= EVIDENCE_CACHE_MAX_BYTES
                ) {
                  evidenceImageCache.set(item.frame.imageArtifact, bytes);
                  evidenceImageCacheBytes += bytes.length;
                }
              } else {
                bytes = item.live!.imageBytes;
                if (
                  bytes.length <= EVIDENCE_CACHE_ITEM_MAX_BYTES &&
                  evidenceImageCacheBytes + bytes.length <= EVIDENCE_CACHE_MAX_BYTES
                ) {
                  evidenceImageCache.set(imageKey, bytes);
                  evidenceImageCacheBytes += bytes.length;
                }
              }
            } else {
              const cachedTree = evidenceTreeCache.get(treeHash);
              if (cachedTree !== undefined) {
                bytes = cachedTree.bytes;
                truncatedTree = cachedTree.truncated;
              } else {
                const treeBytes = safeTreeBytes(safeTree);
                bytes = treeBytes.bytes;
                truncatedTree = treeBytes.truncated;
                if (
                  bytes.length <= EVIDENCE_CACHE_ITEM_MAX_BYTES &&
                  evidenceTreeCacheBytes + bytes.length <= EVIDENCE_CACHE_MAX_BYTES
                ) {
                  evidenceTreeCache.set(treeHash, { bytes, truncated: truncatedTree });
                  evidenceTreeCacheBytes += bytes.length;
                }
              }
            }
            if (usedBytesRef.value + bytes.length > maxRunBytes) {
              if (
                status !== 'passed' ||
                effectivePolicy.screenshots === 'each_step' ||
                effectivePolicy.structures === 'each_step'
              ) {
                omitted.push({ reason: 'case_budget', path_or_pattern: targetPath, step: item.step });
              }
              continue;
            }
            await this.core.artifacts.putSafe({
              scope: 'evidence',
              case_id: caseId,
              name: targetPath,
              media_type: kind === 'image' ? 'image/jpeg' : 'application/json',
              bytes,
              kind: kind === 'image' ? 'frame' : 'tree',
              meta: {
                step: item.step,
                phase: item.phase,
                stale: false,
                tree_hash: treeHash,
                ...(kind === 'image' && beforeOverlay !== undefined ? { action_overlay: beforeOverlay } : {}),
              },
            });
            writtenPaths.push(targetPath);
            addStepArtifact(item.step, targetPath);
            usedBytesRef.value += bytes.length;
            redaction.text_masks += safeTree.redaction.text_masks;
            redaction.image_masks += safeTree.redaction.image_masks;
            if (truncatedTree) truncatedRecords.push({ path: targetPath, reason: 'safe_tree_limit' });
            void isImage;
          }
        }
        for (const [stepIndex, paths] of stepArtifacts.entries()) {
          const row = stepResults[stepIndex - 1];
          if (row) row.artifacts = paths;
        }
        if (effectivePolicy.metrics && metricsLines.length > 0) {
          const jsonl = metricsLines.map((line) => JSON.stringify(line)).join('\n') + '\n';
          const bytes = new TextEncoder().encode(jsonl);
          if (usedBytesRef.value + bytes.length <= maxRunBytes) {
            await this.core.artifacts.putSafe({
              scope: 'evidence',
              case_id: caseId,
              name: 'metrics.jsonl',
              media_type: 'application/x-ndjson',
              bytes,
              kind: 'metrics',
            });
            writtenPaths.push('metrics.jsonl');
            usedBytesRef.value += bytes.length;
          } else {
            omitted.push({ reason: 'case_budget', path_or_pattern: 'metrics.jsonl' });
          }
        }
        const memorySummary = summarizeCaseMemory(stepResults);
        const summaryInput = {
          caseName: safeName,
          status,
          finishReason,
          duration,
          startedAt: startedWall,
          finishedAt,
          target: { target_id: target.target_id, kind: target.kind, transport: target.transport },
          pluginVersion: PLUGIN_VERSION,
          steps: stepResults,
          failureContext,
          error: finalError,
          health: healthSnapshot,
          redaction,
          warnings: [...new Set(warnings)],
          ...(memorySummary !== undefined ? { memorySummary } : {}),
        };
        const summaryMd = buildSummaryMarkdown(summaryInput, writtenPaths);
        const chain = this.readActionChain(actionChain);
        const signedRedaction: RedactionMeta = { ...redaction };
        const finishedMono = this.core.clock.mono_now_ms();
        const finalDuration = Math.max(0, finishedMono - startedMono);
        const reportData: Omit<
          EvidenceReport,
          | 'schema_version'
          | 'complete'
          | 'evidence'
          | 'health_path'
          | 'action_chain'
          | 'action_chain_truncated'
          | 'failure_context'
          | 'redaction'
        > & {
          complete?: never;
        } = {
          case_id: caseId,
          case_name: safeName,
          case_hash: definition.case_hash,
          dsl_version: 1,
          plugin_version: PLUGIN_VERSION,
          status,
          finish_reason: finishReason,
          started_at: startedWall,
          finished_at: finishedAt,
          duration_ms: finalDuration,
          principal_id: parent_principal_id,
          target: { target_id: target.target_id, kind: target.kind, transport: target.transport },
          ...(runtime ? { epoch: runtime.epoch } : {}),
          ...(leaseId ? { lease_id: leaseId } : {}),
          summary: {
            steps_total: definition.steps.length,
            steps_passed: stepsPassed,
            steps_failed: stepsFailed,
            steps_not_run: stepsNotRun,
            steps_cancelled: stepsCancelled,
          },
          steps: stepResults,
          error: finalError,
          ...(memorySummary !== undefined ? { memory_summary: memorySummary } : {}),
          ...(Object.keys(override).length > 0 ? { evidence_override: override } : {}),
        };
        const finalized = await this.core.artifacts.finalizeEvidence({
          case_id: caseId,
          status,
          finish_reason: finishReason,
          report: {
            ...reportData,
            duration_ms: finalDuration,
            started_at: startedWall,
            finished_at: finishedAt,
          } as never,
          steps: stepResults,
          action_chain: chain.chain,
          action_chain_truncated: chain.truncated,
          failure_context: failureContext,
          health_bytes: healthBytes,
          summary_md: summaryMd,
          redaction: signedRedaction,
          omitted,
          truncated: truncatedRecords,
          ...(Object.keys(override).length > 0 ? { evidence_override: override } : {}),
          error: finalError,
        });
        let manifest: EvidenceManifest | null = null;
        try {
          const read = await this.core.artifacts.readCase(caseId);
          manifest = read.manifest;
        } catch {
          manifest = null;
        }
        const uriFor = (path: string): string | null =>
          manifest?.files.find((file) => file.path === path)?.uri ?? null;
        const summaryUri = uriFor('summary.md');
        const manifestUri = finalized.manifestUri;
        const reportUri = finalized.reportUri;
        try {
          await this.core.stateStore.transaction((tx) => {
            tx.cases.finish(caseId, {
              status,
              finish_reason: finishReason,
              error_safe_json: finalError ? JSON.stringify(finalError) : null,
              finished_at: finishedAt,
              duration_ms: finalDuration,
              evidence_status: 'complete',
              report_uri: reportUri,
              steps_total: definition.steps.length,
              steps_passed: stepsPassed,
              steps_failed: stepsFailed,
              steps_not_run: stepsNotRun,
              steps_cancelled: stepsCancelled,
              target_id: target.target_id,
              target_kind: target.kind,
              epoch: runtime?.epoch ?? null,
              lease_id: leaseId,
            });
          });
        } catch {
          this.core.storageState.state_store = 'degraded';
          this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
        }
        // 证据收尾与用例终态分别留痕：可按 case_id 还原“何时开始、证据是否完整、
        // 用例最终结果”，且不把报告正文或界面文本写入审计。
        const auditFields = {
          principal_id: parent_principal_id,
          target_id: target.target_id,
          case_id: caseId,
          ...(runtime ? { session_id: runtime.sessionId, epoch: runtime.epoch } : {}),
          ...(leaseId !== null ? { lease_id: leaseId } : {}),
        };
        await this.auditLifecycle({
          ...auditFields,
          event_type: 'evidence.completed',
          kind: 'evidence',
          outcome: 'ok',
          error_code: null,
          duration_ms: finalDuration,
          details_safe: {
            evidence_status: 'complete',
            artifact_count: manifest?.files.length ?? 0,
          },
        });
        await this.auditLifecycle({
          ...auditFields,
          event_type: 'case.finished',
          kind: 'case',
          outcome: status === 'passed' ? 'ok' : status === 'cancelled' ? 'cancelled' : 'failed',
          error_code: finalError?.code ?? null,
          duration_ms: finalDuration,
          details_safe: {
            status,
            finish_reason: finishReason,
            evidence_status: 'complete',
            steps_total: definition.steps.length,
            steps_passed: stepsPassed,
            steps_failed: stepsFailed,
            steps_not_run: stepsNotRun,
            steps_cancelled: stepsCancelled,
          },
        });
        let exitCode: number;
        if (status === 'passed') exitCode = 0;
        else if (status === 'cancelled') exitCode = 5;
        else exitCode = exitCodeForError(finalError?.code ?? 'CASE_FAILED', false);
        const result: CaseResult = {
          case_id: caseId,
          dsl_version: 1,
          name: safeName,
          status,
          exit_code: exitCode,
          finish_reason: finishReason,
          error: finalError,
          started_at_ms: startedWall,
          finished_at_ms: finishedAt,
          duration_ms: finalDuration,
          step_count: definition.steps.length,
          passed_steps: stepsPassed,
          failed_steps: stepsFailed,
          not_run_steps: stepsNotRun,
          steps: stepResults,
          failed_step: failedStep,
          evidence: {
            evidence_status: 'complete',
            complete: true,
            dir_uri: finalized.evidenceUri,
            report_uri: reportUri,
            manifest_uri: manifestUri,
            summary_uri: summaryUri,
            artifact_count: manifest?.files.length ?? 0,
          },
          lease: { lease_id: leaseId, released: leaseReleased },
          warnings: [...new Set(warnings)],
          case_hash: definition.case_hash,
          target_id: target.target_id,
          ...(memorySummary !== undefined ? { memory_summary: memorySummary } : {}),
          ...(runtime ? { session_id: runtime.sessionId, epoch: runtime.epoch } : {}),
        };
        return result;
      } catch (evidenceError) {
        // Evidence finalization failed: never leave a valid report/manifest.
        const autoEvidence = isAutomationError(evidenceError)
          ? evidenceError
          : new AutomationError('INTERNAL_ERROR', '证据收尾失败', {
              retryable: false,
              cause_code: evidenceError instanceof Error ? evidenceError.name : 'unknown',
            });
        const incompleteStatus: 'failed' | 'cancelled' = status === 'cancelled' ? 'cancelled' : 'failed';
        const incompleteFinish: CaseResult['finish_reason'] =
          autoEvidence.safe.code === 'REDACTION_FAILED'
            ? 'redaction_failed'
            : status === 'cancelled'
              ? 'cancelled'
              : 'evidence_failed';
        const incompleteError: SafeError = autoEvidence.safe;
        const reasonCode =
          autoEvidence.safe.code === 'REDACTION_FAILED'
            ? 'REDACTION_FAILED'
            : autoEvidence.safe.code === 'RESOURCE_LIMIT'
              ? 'EVIDENCE_BUDGET_EXCEEDED'
              : 'EVIDENCE_FAILED';
        try {
          await this.core.artifacts.abortEvidence({
            case_id: caseId,
            reason_code: reasonCode,
            error: incompleteError,
            finished_at: this.core.clock.wall_now_ms(),
            evidence_policy: effectivePolicy,
          });
        } catch {
          // Best-effort incomplete marker; no report/manifest may be exposed.
        }
        this.core.pluginReasons.add('EVIDENCE_WRITE_FAILED');
        const finishedAt = this.core.clock.wall_now_ms();
        const duration = Math.max(0, this.core.clock.mono_now_ms() - startedMono);
        try {
          await this.core.stateStore.transaction((tx) => {
            tx.cases.finish(caseId, {
              status: incompleteStatus,
              finish_reason: incompleteFinish,
              error_safe_json: JSON.stringify(incompleteError),
              finished_at: finishedAt,
              duration_ms: duration,
              evidence_status: 'incomplete',
              report_uri: null,
              steps_total: definition.steps.length,
              steps_passed: stepsPassed,
              steps_failed: stepsFailed,
              steps_not_run: stepsNotRun,
              steps_cancelled: stepsCancelled,
              target_id: target.target_id,
              target_kind: target.kind,
              epoch: runtime?.epoch ?? null,
              lease_id: leaseId,
            });
          });
        } catch {
          this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
        }
        const incompleteAuditFields = {
          principal_id: parent_principal_id,
          target_id: target.target_id,
          case_id: caseId,
          ...(runtime ? { session_id: runtime.sessionId, epoch: runtime.epoch } : {}),
          ...(leaseId !== null ? { lease_id: leaseId } : {}),
        };
        await this.auditLifecycle({
          ...incompleteAuditFields,
          event_type: 'evidence.incomplete',
          kind: 'evidence',
          outcome: 'failed',
          error_code: incompleteError.code,
          duration_ms: duration,
          details_safe: { evidence_status: 'incomplete', reason: reasonCode },
        });
        await this.auditLifecycle({
          ...incompleteAuditFields,
          event_type: 'case.finished',
          kind: 'case',
          outcome: incompleteStatus === 'cancelled' ? 'cancelled' : 'failed',
          error_code: incompleteError.code,
          duration_ms: duration,
          details_safe: {
            status: incompleteStatus,
            finish_reason: incompleteFinish,
            evidence_status: 'incomplete',
            steps_total: definition.steps.length,
            steps_passed: stepsPassed,
            steps_failed: stepsFailed,
            steps_not_run: stepsNotRun,
            steps_cancelled: stepsCancelled,
          },
        });
        const exitCode = incompleteStatus === 'cancelled' ? 5 : exitCodeForError(incompleteError.code, false);
        return {
          case_id: caseId,
          dsl_version: 1,
          name: safeName,
          status: incompleteStatus,
          exit_code: exitCode,
          finish_reason: incompleteFinish,
          error: incompleteError,
          started_at_ms: startedWall,
          finished_at_ms: finishedAt,
          duration_ms: duration,
          step_count: definition.steps.length,
          passed_steps: stepsPassed,
          failed_steps: stepsFailed,
          not_run_steps: stepsNotRun,
          steps: stepResults,
          failed_step: failedStep,
          evidence: {
            evidence_status: 'incomplete',
            complete: false,
            dir_uri: `automation://evidence/${caseId}`,
            report_uri: null,
            manifest_uri: null,
            summary_uri: null,
            artifact_count: 0,
          },
          lease: { lease_id: leaseId, released: leaseReleased },
          warnings: [...new Set(warnings)],
          case_hash: definition.case_hash,
          target_id: target.target_id,
        };
      }
    } finally {
      caseSignalLink.dispose();
      this.running.delete(caseId);
      resolveDone(null);
    }
  }

  /** Startup reconciliation: any running index without valid report is interrupted. */
  async recoverOnStart(): Promise<void> {
    if (!this.core.stateStore.listRunningCases) return;
    let running: CaseRun[];
    try {
      running = await this.core.stateStore.listRunningCases();
    } catch {
      this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      return;
    }
    const nowWall = this.core.clock.wall_now_ms();
    for (const record of running) {
      let report: EvidenceReport | undefined;
      try {
        const verified = await this.core.artifacts.verifyCase(record.case_id);
        if (verified.ok) {
          const read = await this.core.artifacts.readCase(record.case_id);
          report = read.report;
        }
      } catch {
        report = undefined;
      }
      try {
        if (report && report.case_id === record.case_id && report.case_hash === record.case_hash) {
          const status = report.status;
          await this.core.stateStore.transaction((tx) => {
            tx.cases.finish(record.case_id, {
              status,
              finish_reason: report!.finish_reason,
              error_safe_json: report!.error ? JSON.stringify(report!.error) : null,
              finished_at: report!.finished_at,
              duration_ms: report!.duration_ms,
              evidence_status: 'complete',
              report_uri: `automation://evidence/${record.case_id}/report.json`,
              steps_total: report!.summary.steps_total,
              steps_passed: report!.summary.steps_passed,
              steps_failed: report!.summary.steps_failed,
              steps_not_run: report!.summary.steps_not_run,
              steps_cancelled: report!.summary.steps_cancelled,
            });
          });
        } else {
          const error: SafeError = {
            code: 'CASE_FAILED',
            message: '用例运行被进程中断，证据未完整收尾',
            retryable: false,
            details: { reason: 'process_interrupted' },
          };
          try {
            await this.core.artifacts.abortEvidence({
              case_id: record.case_id,
              reason_code: 'PROCESS_INTERRUPTED',
              error,
              finished_at: nowWall,
            });
          } catch {
            // Index reconciliation still proceeds even if the directory is gone.
          }
          await this.core.stateStore.transaction((tx) => {
            tx.cases.finish(record.case_id, {
              status: 'failed',
              finish_reason: 'interrupted',
              error_safe_json: JSON.stringify(error),
              finished_at: nowWall,
              duration_ms: Math.max(0, nowWall - record.started_at),
              evidence_status: 'incomplete',
              report_uri: null,
            });
          });
        }
      } catch {
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      }
    }
  }

  /**
   * 统一校验证据索引、保留期与完整性后读取 report/manifest。
   * 元数据、单个附件读取共用这一入口，避免每个附件都把整份报告重新投影一遍。
   */
  private async readVerifiedEvidence(
    caseId: string,
    signal?: AbortSignal,
  ): Promise<{ report: EvidenceReport; manifest: EvidenceManifest }> {
    throwIfAborted(signal);
    if (typeof caseId !== 'string' || !VALID_CASE_ID.test(caseId)) {
      throw new AutomationError('INVALID_ARGUMENT', 'case_id 格式非法', {
        retryable: false,
        details: { pointer: '/case_id' },
      });
    }
    let record: CaseRun | null | undefined;
    if (this.core.stateStore.getCase) {
      try {
        record = await this.core.stateStore.getCase(caseId);
      } catch {
        throw new AutomationError('INTERNAL_ERROR', '证据索引读取失败', {
          retryable: false,
          details: { reason: 'state_store_unavailable' },
        });
      }
      if (!record) {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '未找到用例证据', {
          retryable: false,
          details: { reason: 'not_found' },
        });
      }
      if (record.status === 'running' || record.evidence_status === 'in_progress') {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例证据仍在生成中', {
          retryable: true,
          details: { reason: 'in_progress' },
        });
      }
      if (record.evidence_status === 'incomplete') {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例证据不完整', {
          retryable: false,
          details: { reason: 'incomplete' },
        });
      }
      if (
        record.finished_at !== null &&
        this.core.clock.wall_now_ms() >
          record.finished_at + this.core.config.evidence.retention_days * 86_400_000
      ) {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例证据已超过保留期', {
          retryable: false,
          details: { reason: 'expired' },
        });
      }
    }
    let report: EvidenceReport;
    let manifest: EvidenceManifest;
    try {
      const read = await this.core.artifacts.readCase(caseId);
      report = read.report;
      manifest = read.manifest;
    } catch (error) {
      throw toAutomationError(error, 'EVIDENCE_INTEGRITY_FAILED');
    }
    if (!report || !manifest || report.complete !== true) {
      throw new AutomationError('EVIDENCE_NOT_FOUND', '证据不完整', {
        retryable: false,
        details: { reason: 'incomplete' },
      });
    }
    return { report, manifest };
  }

  async getEvidence(
    _principal_id: string,
    req: { case_id: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<EvidenceView> {
    throwIfAborted(signal);
    if (typeof req.case_id !== 'string' || !VALID_CASE_ID.test(req.case_id)) {
      throw new AutomationError('INVALID_ARGUMENT', 'case_id 格式非法', {
        retryable: false,
        details: { pointer: '/case_id' },
      });
    }
    const limit = req.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AutomationError('INVALID_ARGUMENT', 'limit 必须为 1..200', {
        retryable: false,
        details: { pointer: '/limit' },
      });
    }
    const { report, manifest } = await this.readVerifiedEvidence(req.case_id, signal);
    const uriFor = (path: string): string | null =>
      manifest.files.find((file) => file.path === path)?.uri ?? null;
    const reportUri = uriFor('report.json');
    const manifestUri = uriFor('manifest.json') ?? null;
    // manifest.json is intentionally not listed in its own files[]. Derive only
    // the canonical URI constructed from the validated case_id.
    const summaryUri = uriFor('summary.md');
    const runUri = uriFor('run.json');
    const healthUri = uriFor('health.json');
    const dirUri = `automation://evidence/${req.case_id}`;
    const files = manifest.files;
    const items = files.slice(0, limit).map((file) => ({
      path: file.path,
      uri: file.uri,
      kind: file.kind,
      media_type: file.mime,
      bytes: file.bytes,
      sha256: file.sha256,
      redacted: true as const,
      ...(file.stale ? { stale: true } : {}),
      ...(file.step !== undefined ? { step: file.step } : {}),
      ...(file.phase !== undefined ? { phase: file.phase } : {}),
      ...(file.action_overlay !== undefined ? { action_overlay: file.action_overlay } : {}),
    }));
    // 时间线只投影脱敏元数据；单张截图/日志内容由浏览器按选中项再读取，
    // 避免证据详情首屏把所有大附件一次性塞入内存。
    const timeline = buildEvidenceTimeline({
      started_at_ms: report.started_at,
      finished_at_ms: report.finished_at,
      steps: report.steps,
      action_chain: report.action_chain,
      files,
    });
    const finish = report.finish_reason;
    const text = `${report.case_name}：${report.status}（${finish}），步骤 ${report.summary.steps_passed}/${report.summary.steps_total} 通过，失败 ${report.summary.steps_failed}，未运行 ${report.summary.steps_not_run}。`;
    const result: EvidenceView = {
      case_id: req.case_id,
      status: report.status,
      complete: true,
      evidence_status: 'complete',
      ...(report.error ? { error: report.error } : {}),
      case_hash: report.case_hash,
      dsl_version: 1,
      name: report.case_name,
      started_at_ms: report.started_at,
      finished_at_ms: report.finished_at || (report.finished_at as never),
      // 报告中心需要完整步骤、失败链与耗时，而不是只能读取原始 report.json；
      // 这些字段均来自已生成并脱敏的 EvidenceReport。
      steps: report.steps,
      finish_reason: report.finish_reason,
      duration_ms: report.duration_ms,
      ...(report.target !== undefined ? { target: report.target } : {}),
      failed_step: report.failure_context?.failed_step ?? null,
      action_chain: report.action_chain,
      action_chain_truncated: report.action_chain_truncated,
      ...(report.memory_summary !== undefined ? { memory_summary: report.memory_summary } : {}),
      summary: {
        total_steps: report.summary.steps_total,
        passed_steps: report.summary.steps_passed,
        failed_steps: report.summary.steps_failed,
        not_run_steps: report.summary.steps_not_run,
        failed_step: report.failure_context?.failed_step ?? null,
        text,
      },
      uris: {
        dir: dirUri,
        report: reportUri ?? `automation://evidence/${req.case_id}/report.json`,
        summary: summaryUri ?? `automation://evidence/${req.case_id}/summary.md`,
        manifest: manifestUri ?? `automation://evidence/${req.case_id}/manifest.json`,
        run: runUri ?? `automation://evidence/${req.case_id}/run.json`,
        health: healthUri ?? `automation://evidence/${req.case_id}/health.json`,
      },
      artifacts: {
        items,
        total: files.length,
        returned: items.length,
        truncated: files.length > items.length,
      },
      integrity: { verified: true, checked: manifest.files.length },
      timeline,
      timeline_total: timeline.length,
      retention_expires_at_ms: report.finished_at + this.core.config.evidence.retention_days * 86_400_000,
      created_at_ms: report.started_at,
    };
    return result;
  }

  /**
   * 独立读取单个证据附件：只返回一个文件的二进制内容，不再重复携带全部
   * 步骤/时间线元数据；路径必须精确存在于已校验 manifest 中。
   */
  async getEvidenceArtifact(
    _principal_id: string,
    req: { case_id: string; path: string },
    signal?: AbortSignal,
  ): Promise<{
    artifact: {
      path: string;
      media_type: string;
      bytes: number;
      sha256: string;
      data_base64: string;
    };
  }> {
    if (typeof req.path !== 'string' || req.path.length === 0 || req.path.length > 1024) {
      throw new AutomationError('INVALID_ARGUMENT', '附件路径非法', {
        retryable: false,
        details: { pointer: '/path' },
      });
    }
    const { manifest } = await this.readVerifiedEvidence(req.case_id, signal);
    const record = manifest.files.find((file) => file.path === req.path);
    if (!record) {
      throw new AutomationError('ARTIFACT_NOT_FOUND', '证据附件不存在', {
        retryable: false,
        details: { reason: 'not_listed_in_manifest' },
      });
    }
    const data = await this.core.artifacts.read(record.uri);
    return {
      artifact: {
        path: record.path,
        media_type: record.mime,
        bytes: record.bytes,
        sha256: record.sha256,
        // Buffer.from view keeps the zero-copy bytes view from the artifact store.
        data_base64: Buffer.from(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength).toString(
          'base64',
        ),
      },
    };
  }

  /** Cancel running cases and wait (bounded) for their evidence to finalize. */
  async dispose(graceMs = DISPOSE_GRACE_MS): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    this.disposeController.abort(new Error('engine disposing'));
    for (const running of this.running.values()) running.controller.abort(new Error('engine disposing'));
    const deadline = this.core.clock.mono_now_ms() + graceMs;
    while (this.running.size > 0 && this.core.clock.mono_now_ms() < deadline) {
      await sleep(this.core.clock, Math.min(25, Math.max(0, deadline - this.core.clock.mono_now_ms())));
    }
  }
}

function stepFinishedWithSpecificError(reason: CaseResult['finish_reason'] | null): boolean {
  return reason === 'timeout' || reason === 'lease_lost' || reason === 'assertion_failed';
}

function isRetryableForStep(action: CaseStep['action'], error: AutomationError): boolean {
  if (ACTION_STEP_ACTIONS.has(action)) {
    // Only a waiter timeout on a still-dispatching command can safely rejoin the
    // same cmd_id. All terminal action failures are never re-dispatched.
    return (
      error.safe.code === 'ACTION_TIMEOUT' &&
      (error.safe.details?.state === 'dispatching' ||
        error.safe.details?.state === 'accepted' ||
        error.safe.details?.state === 'prepared')
    );
  }
  if (action === 'assert' && error.safe.code === 'ELEMENT_NOT_FOUND') return true;
  return READ_RETRY_CODES.has(error.safe.code);
}

function safeTreeBytes(tree: SafeTree): { bytes: Uint8Array; truncated: boolean } {
  let serialized = JSON.stringify(tree);
  let bytes = new TextEncoder().encode(serialized);
  if (bytes.length <= MAX_SAFE_TREE_FILE_BYTES) return { bytes, truncated: false };
  const copy: SafeTree = { ...tree, nodes: [...tree.nodes], truncated: true };
  let count = copy.nodes.length;
  while (count > 1 && bytes.length > MAX_SAFE_TREE_FILE_BYTES) {
    count = Math.max(1, Math.floor(count / 2));
    copy.nodes = copy.nodes.slice(0, count);
    serialized = JSON.stringify(copy);
    bytes = new TextEncoder().encode(serialized);
  }
  return { bytes, truncated: true };
}

/** 把动作终态的 SafeError details 还原为步骤级记忆回执，不参与任何写入。 */
function memoryOutcomeFromError(
  memoryKey: string,
  error: SafeError | null | undefined,
): ElementMemoryOutcome | undefined {
  const details = error?.details;
  if (!details) return undefined;
  const reason = typeof details.reason === 'string' ? details.reason : '';
  if (reason !== 'element_memory_miss' && reason !== 'element_memory_stale') return undefined;
  const misses = typeof details.memory_misses === 'number' ? details.memory_misses : undefined;
  const contextHash = typeof details.context_hash === 'string' ? details.context_hash : undefined;
  if (details.memory_found === false) {
    return {
      key: memoryKey,
      status: 'miss',
      reason: 'memory_not_found',
      ...(contextHash !== undefined ? { context_hash: contextHash } : {}),
      misses: 0,
      quarantined: false,
    };
  }
  return {
    key: memoryKey,
    status: reason === 'element_memory_stale' ? 'stale' : 'miss',
    reason: 'element_memory_miss',
    ...(contextHash !== undefined ? { context_hash: contextHash } : {}),
    ...(misses !== undefined ? { hits: 0, misses } : {}),
    quarantined: details.memory_quarantined === true || reason === 'element_memory_stale',
  };
}

/** 仅聚合真实发生了元素记忆交互的步骤；后续断言失败不会被误计为记忆 miss。 */
function summarizeCaseMemory(steps: readonly CaseStepResult[]): CaseMemorySummary | undefined {
  const used = steps.filter((step) => step.memory !== undefined);
  if (used.length === 0) return undefined;
  const counts = {
    saved: 0,
    refreshed: 0,
    hit: 0,
    not_saved: 0,
    save_failed: 0,
    miss: 0,
    stale: 0,
  };
  const keys = new Set<string>();
  const issues: CaseMemoryIssue[] = [];
  for (const step of used) {
    const memory = step.memory!;
    keys.add(memory.key);
    const status = memory.status;
    if (status in counts) counts[status as keyof typeof counts] += 1;
    if (status === 'not_saved' || status === 'save_failed' || status === 'miss' || status === 'stale') {
      issues.push({
        step: step.index,
        memory_key: memory.key,
        status,
        ...(memory.reason !== undefined ? { reason: memory.reason } : {}),
        ...(memory.misses !== undefined ? { misses: memory.misses } : {}),
      });
    }
  }
  return {
    actions: used.length,
    hits: counts.hit,
    saved: counts.saved,
    refreshed: counts.refreshed,
    not_saved: counts.not_saved,
    save_failed: counts.save_failed,
    misses: counts.miss,
    stale: counts.stale,
    keys: [...keys].sort(),
    issues,
  };
}

function buildSummaryMarkdown(
  input: {
    caseName: string;
    status: CaseResult['status'];
    finishReason: string;
    duration: number;
    startedAt: number;
    finishedAt: number;
    target: { target_id: string; kind: string; transport: string };
    pluginVersion: string;
    steps: CaseStepResult[];
    failureContext: import('../contracts/types.js').FailureContext | null;
    error: SafeError | null;
    health: Record<string, unknown> | null;
    redaction: RedactionMeta;
    warnings: string[];
    memorySummary?: CaseMemorySummary;
  },
  writtenPaths: readonly string[],
): string {
  const iso = (ms: number): string => new Date(ms).toISOString();
  const lines: string[] = [];
  lines.push(`# 用例结果：${markdownText(input.caseName)}`);
  lines.push('');
  lines.push(`- 状态：${input.status}（${markdownText(input.finishReason)}）`);
  lines.push(`- 证据：complete`);
  lines.push(
    `- 目标：${markdownText(input.target.target_id)}（${input.target.kind} / ${input.target.transport}）`,
  );
  lines.push(`- 开始/结束：${iso(input.startedAt)} / ${iso(input.finishedAt)}（UTC）`);
  lines.push(`- 耗时：${input.duration} ms`);
  lines.push(`- 插件：dsh-autotest ${markdownText(input.pluginVersion)}`);
  lines.push(`- 脱敏：${markdownText(input.redaction.policy_version)}`);
  lines.push('');
  lines.push('## 步骤');
  lines.push('');
  lines.push('| # | 动作 | 状态 | 尝试 | 耗时(ms) | 错误码 |');
  lines.push('|---|---|---|---|---|---|');
  for (const step of input.steps) {
    lines.push(
      `| ${step.index} | ${markdownCell(step.action)} | ${step.status} | ${step.attempts} | ${step.duration_ms} | ${step.error_code ? markdownCell(step.error_code) : '—'} |`,
    );
  }
  lines.push('');
  if (input.memorySummary) {
    const memory = input.memorySummary;
    lines.push('## 元素记忆');
    lines.push('');
    lines.push(
      `- 使用记忆的步骤：${memory.actions}；命中 ${memory.hits}，保存 ${memory.saved}，刷新 ${memory.refreshed}，未保存 ${memory.not_saved}，保存失败 ${memory.save_failed}，未命中 ${memory.misses}，隔离 ${memory.stale}`,
    );
    if (memory.keys.length > 0) lines.push(`- 记忆键：${memory.keys.map(markdownText).join('、')}`);
    for (const issue of memory.issues) {
      lines.push(
        `- 步骤 ${issue.step} · ${markdownCell(issue.memory_key)}：${issue.status}${issue.reason ? `（${markdownCell(issue.reason)}）` : ''}${issue.misses !== undefined ? `，连续失败 ${issue.misses}` : ''}`,
      );
    }
    lines.push('');
  }
  if (input.failureContext || input.status !== 'passed') {
    lines.push('## 失败上下文');
    lines.push('');
    if (input.error) {
      lines.push(`- 错误：${markdownCell(input.error.code)} — ${markdownText(input.error.message)}`);
    }
    const last = input.failureContext?.last_static;
    if (last) {
      lines.push(
        `- 最后静止帧：seq ${last.seq}（stale: ${String(last.stale)}${last.stale_reason ? `, ${markdownText(last.stale_reason)}` : ''}）`,
      );
    } else {
      lines.push('- 最后静止帧：无可用元数据');
    }
    if (input.failureContext) {
      lines.push(`- 动态帧序号：${input.failureContext.latest_dynamic_seq ?? '—'}`);
      lines.push(`- 失败步骤：${input.failureContext.failed_step ?? '—'}`);
    }
    lines.push(
      `- 健康：${markdownText(String((input.health as { status?: string } | null)?.status ?? 'degraded'))}`,
    );
    lines.push('');
  }
  if (input.warnings.length > 0) {
    lines.push('## 警告');
    lines.push('');
    for (const warning of input.warnings) lines.push(`- ${markdownText(warning)}`);
    lines.push('');
  }
  lines.push('## 附件');
  lines.push('');
  if (writtenPaths.length === 0) {
    lines.push('- 无可列出的附件');
  } else {
    for (const path of [...new Set(writtenPaths)].sort()) {
      lines.push(`- [${markdownText(path)}](${encodeURI(path)})`);
    }
  }
  lines.push('');
  lines.push('> 所有附件均由安全派生件生成；本摘要不包含输入文本、原始结构或凭据。');
  lines.push('');
  return lines.join('\n');
}
