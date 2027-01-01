import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_WRITE_QUEUE_CAPACITY, DISPOSE_GRACE_MS, VALID_REF } from '../contracts/constants.js';
import {
  AutomationError,
  isAutomationError,
  toAutomationError,
  type ErrorCode,
  type SafeDetail,
  type SafeError,
} from '../contracts/errors.js';
import type {
  ActionName,
  ActionOverlay,
  ElementLocator,
  ElementMemoryRecord,
  Locator,
  ResolvedTarget,
  WaitOptions,
} from '../contracts/types.js';
import type { ActionCommandDispatch, AdapterActOutcome, SafeActionDetail } from '../contracts/raw.js';
import type { CommandRecord, CommandScope, CommandStatus } from '../contracts/types.js';
import type { RuntimeCore, TargetRuntime } from './runtime-core.js';
import { NEED } from './runtime-core.js';
import { assertPolicyAllowed } from './safety-policy.js';
import type { StaticFrameRecord } from './element-resolver.js';
import { computeFrameDiff } from './frame-diff.js';
import {
  actionFingerprint,
  normalizeActionParams,
  normalizeWaitOptions,
  safeRequestProjection,
  validateCmdId,
  validateFramePathInput,
  validateTargetId,
  validateLocatorRuntime,
} from './action-params.js';
import { linkSignals, sleep } from './async.js';
import {
  ElementMemoryService,
  isMemoryQuarantined,
  validateMemoryKey,
  type ResolvedMemoryContext,
} from './element-memory.js';
import { actionOverlayFor } from './action-overlay.js';

type PendingPhase = 'queued' | 'accepted' | 'prepared' | 'dispatching' | 'applied_pending_postwait' | 'done';

interface Waiter {
  owner: boolean;
  settled: boolean;
  resolveResult: (result: Record<string, unknown>) => void;
  rejectError: (error: AutomationError) => void;
  cancel: () => void;
}

interface NormalizedAct {
  target_id: string;
  lease_id: string;
  cmd_id: string;
  action: ActionName;
  by: Locator | null;
  memory_key: string | null;
  frame_path?: string[];
  within?: string;
  params: Record<string, unknown>;
  wait: WaitOptions;
  timeout_ms: number;
  fingerprint: string;
  request_safe_json: string;
  /** 租约绑定手动控制：不读取静止帧、不使用 ref；由适配器按实时几何派发。 */
  frame_independent: boolean;
}

interface PendingEntry {
  key: string;
  scope: CommandScope;
  req: NormalizedAct;
  fingerprint: string;
  owner: Waiter | null;
  waiters: Set<Waiter>;
  phase: PendingPhase;
  accepted: boolean;
  cancelRequested: boolean;
  cancelReason: 'CANCELLED' | 'ACTION_TIMEOUT' | 'DISPOSE' | null;
  controller: AbortController;
  holderId?: string | undefined;
  runtime?: TargetRuntime | undefined;
  setupPromise?: Promise<void>;
  result?: Record<string, unknown>;
  error?: AutomationError;
  terminalLedger?: CommandStatus;
  dispatchingAt?: number | undefined;
  entrySettled: boolean;
  postWaitDone: boolean;
  abandoned: boolean;
  startedAtMono: number;
  deadlineMono: number;
  metricsRecorded: boolean;
}

interface PreparedTargetResolution {
  frame: StaticFrameRecord;
  resolved: ResolvedTarget;
  selectedFramePath: string[];
  attempts: number;
  memoryUsed: boolean;
  memoryPresent: boolean;
  memoryContext: ResolvedMemoryContext | null;
}

/**
 * Explorer 手动控制可独立于静止帧派发的动作：物理导航/按键、滑动与坐标点击。
 * 元素点击、文本输入/替换仍依赖元素定位，必须保留当前帧绑定，避免把旧引用
 * 或旧几何误用到已变化的界面。
 */
function isFrameIndependentAction(action: ActionName, by: Locator | null): boolean {
  return (
    action === 'key' ||
    action === 'home' ||
    action === 'back' ||
    action === 'swipe' ||
    (action === 'click' && by?.type === 'point')
  );
}

interface ActWaiterOptions {
  owner: boolean;
  timeout_ms: number;
  signal?: AbortSignal | undefined;
}

const ACTION_REQUIRES_BY: Record<ActionName, 'required' | 'optional' | 'forbidden'> = {
  click: 'required',
  swipe: 'forbidden',
  input: 'optional',
  set_text: 'required',
  key: 'forbidden',
  home: 'forbidden',
  back: 'forbidden',
  launch: 'forbidden',
  install: 'forbidden',
  uninstall: 'forbidden',
  navigate: 'forbidden',
  switch_context: 'forbidden',
};

function invalidArg(message: string, pointer?: string, reason?: string): never {
  const details: Record<string, string> = {};
  if (pointer) details.pointer = pointer;
  if (reason) details.reason = reason;
  throw new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details });
}

function cloneSafeError(error: SafeError, extraDetails: Record<string, SafeDetail> = {}): AutomationError {
  return new AutomationError(error.code, error.message, {
    retryable: error.retryable,
    ...(error.hint !== undefined ? { hint: error.hint } : {}),
    ...(error.details || Object.keys(extraDetails).length > 0
      ? { details: { ...(error.details ?? {}), ...extraDetails } }
      : {}),
    ...(error.cause_code !== undefined ? { cause_code: error.cause_code } : {}),
  });
}

function parseDetails(json: string | null): Record<string, SafeDetail> | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const result: Record<string, SafeDetail> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) {
          result[key] = item as SafeDetail;
        }
      }
      return result;
    }
  } catch {
    // A corrupt safe JSON projection must not leak or crash replay handling.
  }
  return undefined;
}

function safeJsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Keep applied results within the command ledger's 2 KiB safe column. */
function compactResult(result: Record<string, unknown>): string {
  let candidate = { ...result };
  delete candidate.idempotent_replay;
  // 动作派发完成的内部时间戳只供当前调用链对齐 after 证据，不进入持久化账本。
  delete candidate.action_completed_at_mono_ms;
  const shrinkDiff = (): void => {
    const diff = candidate.diff as Record<string, unknown> | null | undefined;
    if (diff && typeof diff === 'object') {
      const regions = Array.isArray(diff.regions) ? diff.regions : [];
      candidate = { ...candidate, diff: { ...diff, regions: regions.slice(0, 4) } };
    }
  };
  if (safeJsonBytes(candidate) > 2048) shrinkDiff();
  if (safeJsonBytes(candidate) > 2048) {
    candidate = {
      status: candidate.status ?? 'applied',
      cmd_id: candidate.cmd_id,
      action: candidate.action,
      target_id: candidate.target_id,
      session_id: candidate.session_id,
      epoch: candidate.epoch,
      lease_id: candidate.lease_id,
      fence: candidate.fence,
      dispatched: candidate.dispatched ?? true,
      before: candidate.before ?? null,
      after: candidate.after ?? null,
      diff: null,
      post_wait: candidate.post_wait ?? null,
      ...(candidate.action_overlay !== undefined ? { action_overlay: candidate.action_overlay } : {}),
      confirmation: 'recorded_compacted',
    };
  }
  if (safeJsonBytes(candidate) > 2048) {
    candidate = {
      status: 'applied',
      cmd_id: candidate.cmd_id,
      action: candidate.action,
      target_id: candidate.target_id,
      dispatched: true,
      before: null,
      after: null,
      diff: null,
      post_wait: null,
      ...(candidate.action_overlay !== undefined ? { action_overlay: candidate.action_overlay } : {}),
      confirmation: 'recorded_compacted',
    };
  }
  return JSON.stringify(candidate);
}

export interface ActRequest {
  target_id: string;
  lease_id: string;
  cmd_id: string;
  action: ActionName;
  by?: Locator;
  /** 语义记忆键：优先复用当前上下文下已记住的元素；无命中时回退显式 by，并在成功后刷新记忆。 */
  memory_key?: string;
  frame_path?: string[];
  within?: string;
  params?: Record<string, unknown>;
  wait?: { stable?: boolean; quiet_ms?: number; timeout_ms?: number };
  timeout_ms?: number;
  /**
   * 仅由 Explorer 手动控制路径设置：动作绑定租约与实时设备状态，不绑定静止帧。
   * 公开的 auto_act 工具不暴露该字段，保持元素动作“帧失效即拒绝”的既有语义。
   */
  frame_independent?: boolean;
}

/**
 * Authoritative write path. Every action is schema-validated, fingerprinted,
 * serialized per target, durably ledgered (accepted→prepared→dispatching→terminal),
 * dispatched through the adapter only after the dispatching commit, and settled
 * without automatic replay of uncertain outcomes.
 */
export class ActionService {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly queues = new Map<string, PendingEntry[]>();
  private readonly draining = new Map<string, boolean>();
  private readonly waitersByEntry = new WeakMap<PendingEntry, Set<Waiter>>();
  private readonly detachHook: (target_id: string, principal_id: string) => number;
  private readonly memory: ElementMemoryService;
  private disposing = false;
  private storeBroken = false;
  private disposeController = new AbortController();

  constructor(
    private readonly core: RuntimeCore,
    memory?: ElementMemoryService,
  ) {
    this.memory = memory ?? new ElementMemoryService(core);
    this.detachHook = (target_id, principal_id) => this.cancelPendingForPrincipal(target_id, principal_id);
    this.core.detachHooks.add(this.detachHook);
  }

  private key(scope: CommandScope): string {
    return `${scope.target_id}\u0000${scope.principal_id}\u0000${scope.cmd_id}`;
  }

  private scopeOf(req: NormalizedAct, principal_id: string): CommandScope {
    return { target_id: req.target_id, principal_id, cmd_id: req.cmd_id };
  }

  private normalize(principal_id: string, raw: ActRequest): NormalizedAct {
    if (typeof raw !== 'object' || raw === null) invalidArg('请求必须是对象');
    const target_id = validateTargetId(raw.target_id);
    if (typeof raw.lease_id !== 'string' || raw.lease_id.length < 1 || raw.lease_id.length > 128) {
      invalidArg('lease_id 非法', '/lease_id');
    }
    const cmd_id = validateCmdId(raw.cmd_id);
    const allowedActions: readonly ActionName[] = [
      'click',
      'swipe',
      'input',
      'key',
      'home',
      'back',
      'launch',
      'install',
      'uninstall',
      'navigate',
      'switch_context',
      'set_text',
    ];
    if (typeof raw.action !== 'string' || !allowedActions.includes(raw.action))
      invalidArg('action 非法', '/action');
    const action = raw.action as ActionName;
    const params = normalizeActionParams(action, raw.params);
    const wait = normalizeWaitOptions(raw.wait, this.core.config);
    const timeout = raw.timeout_ms ?? 30_000;
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000) {
      invalidArg('timeout_ms 必须为 1000..600000', '/timeout_ms');
    }
    let memoryKey: string | null = null;
    if (raw.memory_key !== undefined) {
      memoryKey = validateMemoryKey(raw.memory_key, '/memory_key');
      // 只有按元素定位的动作才有可复用的元素语义；系统键/滑动等没有可记忆目标。
      if (action !== 'click' && action !== 'input' && action !== 'set_text') {
        invalidArg('memory_key 仅适用于 click/input/set_text', '/memory_key');
      }
    }
    let by: Locator | null = null;
    const byPolicy = ACTION_REQUIRES_BY[action];
    if (raw.by === undefined) {
      if (byPolicy === 'required' && memoryKey === null) invalidArg(`${action} 必须提供 by`, '/by');
    } else {
      if (byPolicy === 'forbidden') invalidArg(`${action} 禁止 by`, '/by');
      by = validateLocatorRuntime(raw.by, '/by');
    }
    const framePath = validateFramePathInput(raw.frame_path);
    if (raw.within !== undefined) {
      if (typeof raw.within !== 'string' || raw.within.length > 64 || !VALID_REF.test(raw.within)) {
        invalidArg('within 必须是当前帧 ref', '/within');
      }
    }
    if (raw.within !== undefined && by === null) {
      invalidArg('within 仅在提供 by 时允许', '/within');
    }
    if (framePath !== undefined && by === null && memoryKey === null) {
      invalidArg('frame_path/within 仅在提供元素定位器时允许', '/frame_path');
    }
    if (
      by !== null &&
      (by.type === 'ref' || by.type === 'point') &&
      (framePath !== undefined || raw.within !== undefined)
    ) {
      invalidArg('ref/point 定位器不得搭配 frame_path/within', '/frame_path');
    }
    if (by !== null && by.type === 'point' && (action === 'input' || action === 'set_text')) {
      invalidArg(`${action} 不接受 point 定位器`, '/by/type', 'point_not_allowed');
    }
    if (by !== null && by.type === 'point' && memoryKey !== null) {
      invalidArg('point 回退定位器不能与 memory_key 搭配', '/memory_key');
    }
    if (raw.frame_independent !== undefined && typeof raw.frame_independent !== 'boolean') {
      invalidArg('frame_independent 必须是布尔值', '/frame_independent');
    }
    const frameIndependent = raw.frame_independent === true;
    if (frameIndependent) {
      if (!isFrameIndependentAction(action, by)) {
        invalidArg('frame_independent 仅适用于 key/home/back/swipe 或坐标 click', '/frame_independent');
      }
      if (wait.stable) {
        // 稳定等待以“动作后的新静止帧”为完成条件，与不依赖帧的即时手动控制
        // 相矛盾；要求显式关闭可避免调用方误以为返回结果包含稳定帧绑定。
        invalidArg('frame_independent 动作必须设置 wait.stable=false', '/wait/stable');
      }
    }
    const fingerprint = actionFingerprint({
      lease_id: raw.lease_id,
      action,
      locator: by,
      ...(memoryKey !== null ? { memory_key: memoryKey } : {}),
      frame_path: framePath,
      within: raw.within,
      params,
      wait,
      ...(frameIndependent ? { frame_independent: true } : {}),
    });
    const req: NormalizedAct = {
      target_id,
      lease_id: raw.lease_id,
      cmd_id,
      action,
      by,
      memory_key: memoryKey,
      params,
      wait,
      timeout_ms: timeout,
      fingerprint,
      request_safe_json: safeRequestProjection({
        action,
        params,
        wait,
        locator: by,
        ...(memoryKey !== null ? { memory_key: memoryKey } : {}),
      }),
      frame_independent: frameIndependent,
    };
    if (framePath !== undefined) req.frame_path = framePath;
    if (raw.within !== undefined) req.within = raw.within;
    return req;
  }

  async act(principal_id: string, raw: ActRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.disposing || this.core.stopping) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '引擎正在关闭', {
        retryable: false,
        details: { reason: 'disposing' },
      });
    }
    if (this.storeBroken) {
      throw new AutomationError('INTERNAL_ERROR', '状态库写路径已熔断，拒绝派发', {
        retryable: false,
        details: { reason: 'state_store_unavailable' },
      });
    }
    if (signal?.aborted) throw new AutomationError('CANCELLED', '动作已取消', { retryable: false });
    const req = this.normalize(principal_id, raw);
    // Unledgered preflight: the caller must hold an active attachment. All
    // subsequent errors after enqueue are recorded in the command ledger.
    this.core.requireAttachment(req.target_id, principal_id);
    const scope = this.scopeOf(req, principal_id);
    const key = this.key(scope);
    let entry = this.pending.get(key);
    let owner = false;
    if (entry) {
      if (entry.fingerprint !== req.fingerprint) {
        throw new AutomationError('IDEMPOTENCY_CONFLICT', '相同 cmd_id 的请求指纹不一致', {
          retryable: false,
          details: { cmd_id: req.cmd_id, reason: 'fingerprint_mismatch' },
        });
      }
    } else {
      const queue = this.queues.get(req.target_id) ?? [];
      if (queue.length >= DEFAULT_WRITE_QUEUE_CAPACITY) {
        throw new AutomationError('RESOURCE_LIMIT', '目标写队列已满', {
          retryable: true,
          details: { reason: 'write_queue_full', limit: DEFAULT_WRITE_QUEUE_CAPACITY },
        });
      }
      owner = true;
      const now = this.core.clock.mono_now_ms();
      entry = {
        key,
        scope,
        req,
        fingerprint: req.fingerprint,
        owner: null,
        waiters: new Set(),
        phase: 'queued',
        accepted: false,
        cancelRequested: false,
        cancelReason: null,
        controller: new AbortController(),
        entrySettled: false,
        postWaitDone: false,
        abandoned: false,
        startedAtMono: now,
        deadlineMono: now + req.timeout_ms,
        metricsRecorded: false,
      };
      this.waitersByEntry.set(entry, entry.waiters);
      this.pending.set(key, entry);
      queue.push(entry);
      this.queues.set(req.target_id, queue);
      this.syncRuntimeQueue(req.target_id);
      void this.drain(req.target_id);
    }
    return this.waitForEntry(entry, { owner, timeout_ms: req.timeout_ms, signal });
  }

  private syncRuntimeQueue(target_id: string): void {
    const runtime = this.core.runtimes.get(target_id);
    if (!runtime) return;
    const queue = this.queues.get(target_id) ?? [];
    runtime.queueDepth = queue.length;
    let pendingCount = 0;
    for (const entry of this.pending.values()) if (entry.req.target_id === target_id) pendingCount += 1;
    const previous = runtime.pendingCommands;
    runtime.pendingCommands = pendingCount;
    // 动作解析目标期间仍允许后台采集产出新帧；只在真正派发前抢占/暂停
    // 采集，避免慢速 UI dump 与适配器实时重解析争抢通道。动作终态后恢复。
    if (pendingCount === 0 && previous > 0) this.core.resumeCaptureAfterAction(runtime);
  }

  private waitForEntry(entry: PendingEntry, opts: ActWaiterOptions): Promise<Record<string, unknown>> {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const waiter: Waiter = {
        owner: opts.owner,
        settled: false,
        resolveResult: () => undefined,
        rejectError: () => undefined,
        cancel: () => undefined,
      };
      const cleanup = (): void => {
        timer.cancel();
        opts.signal?.removeEventListener('abort', onAbort);
        entry.waiters.delete(waiter);
        if (entry.owner === waiter) entry.owner = null;
      };
      const settleSuccess = (result: Record<string, unknown>): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        resolve(result);
      };
      const settleFailure = (error: AutomationError): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        reject(error);
      };
      waiter.resolveResult = settleSuccess;
      waiter.rejectError = settleFailure;
      const deadline = this.core.clock.mono_now_ms() + opts.timeout_ms;
      const timer = this.core.clock.setTimeout(
        () => {
          if (waiter.settled) return;
          const state =
            entry.phase === 'queued'
              ? 'queued'
              : entry.phase === 'done'
                ? 'done'
                : entry.phase === 'applied_pending_postwait'
                  ? 'applied'
                  : entry.phase;
          const phase =
            entry.phase === 'queued'
              ? 'queue'
              : entry.phase === 'accepted' || entry.phase === 'prepared'
                ? 'preparing'
                : 'dispatching';
          waiter.settled = true;
          cleanupIfNotOwner();
          if (opts.owner) this.abandonOwner(entry, 'ACTION_TIMEOUT');
          reject(
            new AutomationError('ACTION_TIMEOUT', '等待动作确认超时', {
              retryable: true,
              details: { state, phase, cmd_id: entry.req.cmd_id },
            }),
          );
        },
        Math.max(0, deadline - this.core.clock.mono_now_ms()),
      );
      const cleanupIfNotOwner = (): void => {
        timer.cancel();
        opts.signal?.removeEventListener('abort', onAbort);
        entry.waiters.delete(waiter);
        if (entry.owner === waiter) entry.owner = null;
      };
      const onAbort = (): void => {
        if (waiter.settled) return;
        const state =
          entry.phase === 'queued'
            ? 'queued'
            : entry.phase === 'done'
              ? 'done'
              : entry.phase === 'applied_pending_postwait'
                ? 'applied'
                : entry.phase;
        waiter.settled = true;
        cleanupIfNotOwner();
        if (opts.owner) this.abandonOwner(entry, 'CANCELLED');
        reject(
          new AutomationError('CANCELLED', '动作等待已取消', {
            retryable: false,
            details: { state, cmd_id: entry.req.cmd_id },
          }),
        );
      };
      entry.waiters.add(waiter);
      if (opts.owner) entry.owner = waiter;
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      // Owner timeout is bounded by the request's own timeout_ms even if the
      // host signal stays open; duplicate waiters use their own timeout.
      void cleanup;
    });
  }

  private abandonOwner(entry: PendingEntry, reason: 'CANCELLED' | 'ACTION_TIMEOUT'): void {
    // Idempotent replay lookup must not be invalidated by a waiter timeout after
    // dispatch; only pre-dispatch work is withdrawn.
    if (
      entry.phase === 'dispatching' ||
      entry.phase === 'applied_pending_postwait' ||
      entry.phase === 'done'
    ) {
      // Forward cancellation to the adapter for an in-flight call. It must not
      // undo side effects, and outcomes still settle through the ledger.
      if (entry.phase === 'dispatching') entry.controller.abort(new Error('caller cancelled wait'));
      return;
    }
    if (entry.phase === 'queued' || entry.phase === 'accepted' || entry.phase === 'prepared') {
      entry.cancelRequested = true;
      entry.cancelReason = reason;
      entry.controller.abort(new Error('owner cancelled before dispatch'));
    }
  }

  private async drain(target_id: string): Promise<void> {
    if (this.draining.get(target_id)) return;
    this.draining.set(target_id, true);
    try {
      for (;;) {
        const queue = this.queues.get(target_id);
        if (!queue || queue.length === 0) break;
        const entry = queue.shift()!;
        this.syncRuntimeQueue(target_id);
        await this.processEntry(entry);
        this.syncRuntimeQueue(target_id);
      }
    } finally {
      this.draining.delete(target_id);
      const queue = this.queues.get(target_id);
      if (queue && queue.length > 0) void this.drain(target_id);
    }
  }

  private rejectAll(entry: PendingEntry, error: AutomationError): void {
    for (const waiter of [...entry.waiters]) waiter.rejectError(error);
  }

  private resolveAll(entry: PendingEntry, result: Record<string, unknown>): void {
    for (const waiter of [...entry.waiters]) waiter.resolveResult(result);
  }

  private settleEntry(
    entry: PendingEntry,
    outcome: { result: Record<string, unknown> } | { error: AutomationError },
  ): void {
    if (entry.entrySettled) return;
    entry.entrySettled = true;
    if ('result' in outcome) {
      entry.result = outcome.result;
      this.resolveAll(entry, outcome.result);
    } else {
      entry.error = outcome.error;
      this.rejectAll(entry, outcome.error);
    }
    entry.phase = 'done';
    this.releaseEntryResource(entry);
    this.pending.delete(entry.key);
    this.syncRuntimeQueue(entry.req.target_id);
    // A detach during an in-flight dispatch removes the entry's holder early and
    // can be followed by maybeEnterIdle while inFlightWrites is still non-zero.
    // Once the last terminal outcome releases the write barrier, re-evaluate the
    // idle transition so an otherwise-unused runtime never remains active forever.
    if (entry.runtime) void this.core.maybeEnterIdle(entry.runtime);
  }

  private releaseEntryResource(entry: PendingEntry): void {
    if (entry.holderId && entry.runtime) {
      this.core.releaseHolder(entry.runtime, entry.holderId);
      entry.holderId = undefined;
    }
    if (entry.runtime) {
      // inFlightWrites is decremented exactly when the dispatching write segment ends.
      if (entry.phase !== 'dispatching' && entry.phase !== 'applied_pending_postwait') {
        // no-op; counters are maintained at the explicit transitions below
      }
    }
  }

  private errorFromRecord(record: CommandRecord): AutomationError {
    const code = (record.error_code ?? 'INTERNAL_ERROR') as ErrorCode;
    if (record.status === 'uncertain') {
      return new AutomationError(
        'ACTION_UNCERTAIN',
        record.error_message_safe ?? '动作结果不确定，禁止自动重放',
        {
          retryable: false,
          details: {
            state: 'uncertain',
            cached: true,
            cmd_id: record.cmd_id,
            ...(parseDetails(record.error_details_safe_json) ?? {}),
          },
        },
      );
    }
    if (record.status === 'cancelled_before_dispatch') {
      return new AutomationError('CANCELLED', record.error_message_safe ?? '动作在派发前已取消', {
        retryable: false,
        details: { state: 'cancelled_before_dispatch', cached: true, cmd_id: record.cmd_id },
      });
    }
    const details = {
      ...(parseDetails(record.error_details_safe_json) ?? {}),
      cached: true,
      cmd_id: record.cmd_id,
    };
    return new AutomationError(code, record.error_message_safe ?? '原命令执行失败', {
      details,
      ...(code === 'INTERNAL_ERROR' ? { retryable: false } : {}),
    });
  }

  private cachedOutcome(
    record: CommandRecord,
  ): { result: Record<string, unknown> } | { error: AutomationError } {
    if (record.status === 'applied') {
      try {
        const parsed = JSON.parse(record.result_safe_json ?? '{}') as Record<string, unknown>;
        return { result: { ...parsed, status: 'applied', cmd_id: record.cmd_id, idempotent_replay: true } };
      } catch {
        return {
          error: new AutomationError('INTERNAL_ERROR', '已应用命令的安全结果无法解析', {
            retryable: false,
            details: { reason: 'cached_result_unparseable', cmd_id: record.cmd_id },
          }),
        };
      }
    }
    return { error: this.errorFromRecord(record) };
  }

  private async processEntry(entry: PendingEntry): Promise<void> {
    if (entry.entrySettled || entry.abandoned) return;
    const principal = entry.scope.principal_id;
    const req = entry.req;
    const scope = entry.scope;
    const startedMono = entry.startedAtMono;
    const stopIfCancelledBeforeAccept = (): boolean => {
      if (!entry.cancelRequested) return false;
      // No ledger exists yet: simply withdraw the queued command.
      this.recordActionMetric(
        entry,
        null,
        entry.cancelReason === 'ACTION_TIMEOUT' ? 'failed' : 'cancelled_before_dispatch',
        null,
        'CANCELLED',
      );
      this.settleEntry(entry, {
        error: new AutomationError('CANCELLED', '动作在派发前已取消', {
          retryable: false,
          details: { state: 'queued', cmd_id: req.cmd_id },
        }),
      });
      return true;
    };
    if (stopIfCancelledBeforeAccept()) return;

    // 1) Authoritative idempotency lookup BEFORE lease/frame checks.
    let existing: CommandRecord | null;
    try {
      existing = await this.core.stateStore.transaction((tx) => tx.commands.get(scope));
    } catch (error) {
      this.storeBroken = true;
      this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      this.settleEntry(entry, {
        error: new AutomationError('INTERNAL_ERROR', '状态库读取失败，动作未派发', {
          retryable: false,
          details: { reason: 'state_store_unavailable', phase: 'state_store' },
          cause_code: error instanceof Error ? error.name : 'unknown',
        }),
      });
      return;
    }
    if (existing) {
      if (existing.fingerprint !== req.fingerprint) {
        this.settleEntry(entry, {
          error: new AutomationError('IDEMPOTENCY_CONFLICT', '相同 cmd_id 的请求指纹不一致', {
            retryable: false,
            details: { cmd_id: req.cmd_id, reason: 'fingerprint_mismatch' },
          }),
        });
        return;
      }
      if (
        existing.status === 'applied' ||
        existing.status === 'failed' ||
        existing.status === 'uncertain' ||
        existing.status === 'cancelled_before_dispatch'
      ) {
        const outcome = this.cachedOutcome(existing);
        this.recordActionMetric(
          entry,
          null,
          existing.status === 'applied' ? 'applied' : existing.status,
          null,
          existing.error_code ?? undefined,
        );
        this.settleEntry(entry, outcome);
        return;
      }
      // A non-terminal persisted row not owned by an in-process entry is
      // conservatively treated as uncertain and never replayed.
      this.settleEntry(entry, {
        error: new AutomationError('ACTION_UNCERTAIN', '命令在账本中处于非终态，按不确定处理且不重放', {
          retryable: false,
          details: { state: existing.status, cmd_id: req.cmd_id, reason: 'nonterminal_existing_record' },
        }),
      });
      return;
    }
    if (stopIfCancelledBeforeAccept()) return;

    // 2) accepted commit.
    const wallAccepted = this.core.clock.wall_now_ms();
    try {
      await this.core.stateStore.transaction((tx) => {
        const again = tx.commands.get(scope);
        if (again) {
          if (again.fingerprint !== req.fingerprint) {
            throw new AutomationError('IDEMPOTENCY_CONFLICT', '相同 cmd_id 的请求指纹不一致', {
              details: { cmd_id: req.cmd_id },
            });
          }
          return;
        }
        tx.commands.accept({
          target_id: req.target_id,
          principal_id: principal,
          cmd_id: req.cmd_id,
          fingerprint: req.fingerprint,
          fingerprint_version: 1,
          action: req.action,
          lease_id: req.lease_id,
          case_id: null,
          request_safe_json: req.request_safe_json,
          created_at: wallAccepted,
        });
      });
    } catch (error) {
      if (isAutomationError(error) && error.safe.code === 'IDEMPOTENCY_CONFLICT') {
        this.settleEntry(entry, { error });
        return;
      }
      this.storeBroken = true;
      this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      this.settleEntry(entry, {
        error: new AutomationError('INTERNAL_ERROR', '命令账本准入提交失败，动作未派发', {
          retryable: false,
          details: { reason: 'state_store_unavailable', phase: 'state_store' },
        }),
      });
      return;
    }
    entry.accepted = true;
    entry.phase = 'accepted';
    // 受理即留痕：即便随后取消、准备失败或进程中断，审计中仍有本次动作意图。
    await this.auditAction(entry, 'command.accepted', 'ok', null, null);

    // 3) Preparation (all failures after accepted leave a cached failed row).
    let runtime: TargetRuntime;
    let frame: StaticFrameRecord | null;
    let resolved: ResolvedTarget;
    let expectedGeometry: string;
    let selectedFramePath: string[];
    let resolutionAttempts: number;
    let memoryWasPresent: boolean;
    let memoryHit: boolean;
    let memoryMeta: Record<string, unknown> | null;
    let resolutionMeta: Record<string, unknown>;
    let actionOverlay: ActionOverlay | undefined;
    try {
      this.checkAbandonedBeforeDispatch(entry);
      runtime = this.core.requireAttachment(req.target_id, principal);
      entry.runtime = runtime;
      const lease = this.core.leaseManager.validateForWrite({
        target_id: req.target_id,
        lease_id: req.lease_id,
        principal_id: principal,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
      });
      const holder = this.core.acquireTransientHolder(runtime, principal, NEED.STATIC);
      entry.holderId = holder;
      this.checkAbandonedBeforeDispatch(entry);
      const resolutionStartedAt = this.core.clock.mono_now_ms();
      if (req.frame_independent) {
        // 手动屏幕控制只依赖已校验的租约与实时设备能力，不等待、不读取静止帧：
        // 画面变化/过期时旧帧只是预览内容，不再成为 Home/返回/按键/滑动不可操作的
        // 原因。坐标与导航合法性由适配器按实时几何、前台和策略复核后再派发。
        frame = null;
        selectedFramePath = ['main'];
        expectedGeometry = '';
        resolutionAttempts = 1;
        memoryWasPresent = false;
        memoryHit = false;
        memoryMeta = null;
        resolved =
          req.action === 'click'
            ? { kind: 'point', locator: req.by!, frame_path: ['main'] }
            : { kind: 'none', frame_path: ['main'] };
        resolutionMeta = {
          attempts: resolutionAttempts,
          waited_ms: Math.max(0, this.core.clock.mono_now_ms() - resolutionStartedAt),
          source: 'lease_bound_live',
        };
      } else {
        const prepared = await this.resolvePreparedTarget(entry, runtime, req);
        frame = prepared.frame;
        resolved = prepared.resolved;
        selectedFramePath = prepared.selectedFramePath;
        expectedGeometry = frame.geometryDigest;
        resolutionAttempts = prepared.attempts;
        memoryWasPresent = prepared.memoryPresent;
        memoryHit = prepared.memoryUsed;
        memoryMeta = null;
        resolutionMeta = {
          attempts: resolutionAttempts,
          waited_ms: Math.max(0, this.core.clock.mono_now_ms() - resolutionStartedAt),
          source: memoryHit
            ? 'memory'
            : req.by?.type === 'point'
              ? 'point'
              : req.by
                ? 'locator'
                : req.action === 'input'
                  ? 'focus'
                  : 'none',
        };
      }
      this.validateActionPolicyAndCapabilities(runtime, frame, req, resolved);
      // 仅对已解析的点击/滑动保存安全几何；失败或未派发的步骤不会生成叠加层。
      actionOverlay = actionOverlayFor({
        action: req.action,
        params: req.params,
        resolved,
        frame,
      });
      if (req.action === 'install') await this.validateApkPath(req.params, runtime);
      this.checkAbandonedBeforeDispatch(entry);
      // markInFlight + dispatching commit happen in the dispatch decision below.
      const wallPrepared = this.core.clock.wall_now_ms();
      try {
        await this.core.stateStore.transaction((tx) => {
          tx.commands.markPrepared(scope, {
            prepared_at_ms: wallPrepared,
            epoch: runtime.epoch,
            fence: lease.fence,
            request_safe_json: req.request_safe_json,
          });
        });
      } catch {
        this.storeBroken = true;
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
        throw new AutomationError('INTERNAL_ERROR', '命令 prepared 提交失败，动作未派发', {
          retryable: false,
          details: { reason: 'state_store_unavailable', phase: 'state_store' },
        });
      }
      entry.phase = 'prepared';
    } catch (error) {
      if (entry.cancelRequested && entry.cancelReason) {
        await this.cancelAcceptedEntry(entry, entry.cancelReason === 'ACTION_TIMEOUT');
        return;
      }
      const auto = isAutomationError(error)
        ? error
        : new AutomationError('INTERNAL_ERROR', '动作准备阶段失败', {
            retryable: false,
            cause_code: error instanceof Error ? error.name : 'unknown',
          });
      await this.failPreparedEntry(entry, auto);
      return;
    }

    // 4) Dispatch decision: recheck lease, frame binding and cancellation with no
    // external await between this synchronous decision and the in-flight marker.
    let leaseFence: number;
    try {
      this.checkAbandonedBeforeDispatch(entry);
      const freshLease = this.core.leaseManager.validateForWrite({
        target_id: req.target_id,
        lease_id: req.lease_id,
        principal_id: principal,
        session_id: entry.runtime!.sessionId,
        epoch: entry.runtime!.epoch,
      });
      leaseFence = freshLease.fence;
      // 帧绑定动作在落账/定位期间若帧失效、ref 绑定变化或几何变化，一律在派发前
      // 拒绝并交由调用方重取帧。租约绑定手动控制不引用帧，跳过这些比较，但仍执行
      // 上面的租约/隔离重验，确保过期或他人的租约无法借此绕过写屏障。
      if (!req.frame_independent) {
        if (frame === null || !entry.runtime!.gate.isExecutableFrameCurrent(frame)) {
          throw new AutomationError(
            req.by?.type === 'ref' ? 'STALE_REF' : 'FRAME_STALE',
            '派发前静止帧已失效',
            {
              retryable: true,
              details: { reason: 'frame_invalidated_before_dispatch' },
            },
          );
        }
        if (
          resolved.kind === 'element' &&
          resolved.binding &&
          !entry.runtime!.gate.isCurrentBinding(resolved.binding)
        ) {
          throw new AutomationError('STALE_REF', '派发前 ref 绑定失效', {
            retryable: true,
            details: { reason: 'binding_invalidated_before_dispatch' },
          });
        }
        if (expectedGeometry !== entry.runtime!.gate.currentExecutableFrame()?.geometryDigest) {
          throw new AutomationError('STALE_REF', '派发前几何摘要变化', {
            retryable: true,
            details: { reason: 'geometry_changed_before_dispatch' },
          });
        }
      }
      // The synchronous section ends here; in-flight blocks new lease grants.
      this.core.preemptCaptureForAction(entry.runtime!);
      this.core.leaseManager.markInFlight(req.target_id, req.cmd_id);
      entry.runtime!.inFlightWrites += 1;
      entry.phase = 'dispatching';
      const wallDispatch = this.core.clock.wall_now_ms();
      try {
        await this.core.stateStore.transaction((tx) => {
          tx.commands.beginDispatch(scope, { dispatched_at_ms: wallDispatch });
        });
        entry.dispatchingAt = wallDispatch;
      } catch {
        this.core.leaseManager.clearInFlight(req.target_id);
        entry.runtime!.inFlightWrites = Math.max(0, entry.runtime!.inFlightWrites - 1);
        this.storeBroken = true;
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
        throw new AutomationError('INTERNAL_ERROR', 'dispatching 提交失败，动作未派发', {
          retryable: false,
          details: { reason: 'state_store_unavailable', phase: 'state_store' },
        });
      }
    } catch (error) {
      if (entry.cancelRequested && entry.cancelReason) {
        // Not yet dispatching: withdraw with no adapter call.
        await this.cancelAcceptedEntry(entry, entry.cancelReason === 'ACTION_TIMEOUT');
        return;
      }
      const auto = isAutomationError(error)
        ? error
        : new AutomationError('INTERNAL_ERROR', '派发决策失败', { retryable: false });
      await this.failPreparedEntry(entry, auto);
      return;
    }

    // 5) Register input values in the session-scoped in-memory registry only
    // once dispatching has committed (so no value is marked for an unsent input).
    if (
      (req.action === 'input' || req.action === 'set_text') &&
      typeof req.params.text === 'string' &&
      req.params.text.length > 0
    ) {
      this.core.inputRegistry.register(entry.runtime!.sessionId, req.params.text, {
        ...(resolved.node_id !== undefined ? { node_id: resolved.node_id } : {}),
        ...(resolved.frame_path !== undefined ? { frame_path: resolved.frame_path } : {}),
        ...(resolved.locator && resolved.locator.type !== 'point'
          ? { locator: resolved.locator as ElementLocator }
          : {}),
      });
    }

    const dispatchMono = this.core.clock.mono_now_ms();
    const command: ActionCommandDispatch = {
      cmd_id: req.cmd_id,
      target_id: req.target_id,
      session_id: entry.runtime!.sessionId,
      epoch: entry.runtime!.epoch,
      lease_id: req.lease_id,
      fence: leaseFence,
      action: req.action,
      target: resolved,
      params: req.params,
      wait: req.wait,
      dispatch: { attempt: 1, dispatched_at_mono_ms: dispatchMono },
      expected_geometry_digest: expectedGeometry,
      ...(req.frame_independent ? { frame_independent: true } : {}),
    };
    const op = this.core.opCtx(
      principal,
      Math.max(1, entry.deadlineMono - this.core.clock.mono_now_ms()),
      entry.controller.signal,
      {
        target_id: req.target_id,
        session_id: entry.runtime!.sessionId,
        epoch: entry.runtime!.epoch,
        cmd_id: req.cmd_id,
      },
    );
    let outcome: AdapterActOutcome;
    try {
      if (req.action === 'switch_context' && frame !== null) {
        // Core-only context change, still ledgered/serialized like every write.
        const targetPath = (req.params.frame_path as string[]) ?? ['main'];
        const exists =
          frame.safeTree.frames.some((f) => f.frame_path.join('\u0000') === targetPath.join('\u0000')) ||
          frame.nodes.some((n) => n.frame_path.join('\u0000') === targetPath.join('\u0000'));
        if (!exists) {
          outcome = {
            outcome: 'not_applied',
            error: this.core.policy
              ? new AutomationError('ELEMENT_NOT_FOUND', 'frame_path 不存在于当前静止帧', {
                  details: { reason: 'frame_not_found' },
                }).safe
              : {
                  code: 'ELEMENT_NOT_FOUND',
                  message: 'frame_path 不存在于当前静止帧',
                  retryable: true,
                  details: { reason: 'frame_not_found' },
                },
          };
        } else {
          outcome = { outcome: 'applied', detail: { frame_path: targetPath } };
        }
      } else {
        outcome = await entry.runtime!.adapter.act(command, op.ctx);
      }
    } catch (error) {
      const safe = isAutomationError(error)
        ? error.safe
        : new AutomationError('ADAPTER_UNAVAILABLE', '适配器执行动作失败', {
            cause_code: error instanceof Error ? error.name : 'unknown',
          }).safe;
      if (safe.details && safe.details.reason === 'validation_before_dispatch') {
        outcome = { outcome: 'not_applied', error: safe };
      } else {
        outcome = {
          outcome: 'unknown',
          error: new AutomationError('ACTION_UNCERTAIN', '动作结果无法确认', {
            retryable: false,
            details: { state: 'uncertain', phase: 'dispatching', cmd_id: req.cmd_id, cause: safe.code },
          }).safe,
        };
      }
    } finally {
      op.dispose();
    }
    // 记录适配器动作（含滑动手势注入）真正返回的时刻：调用链用它筛掉
    // 动作进行中采集的实时帧，保证 after 截图来自动作完成之后的新样本。
    const dispatchCompletedMono = this.core.clock.mono_now_ms();
    const adapterLatency = Math.max(0, this.core.clock.mono_now_ms() - dispatchMono);
    entry.controller = new AbortController(); // post-wait has its own stop conditions

    const releaseDispatch = (): void => {
      if (entry.runtime) {
        entry.runtime.inFlightWrites = Math.max(0, entry.runtime.inFlightWrites - 1);
      }
      this.core.leaseManager.clearInFlight(req.target_id, req.cmd_id);
    };

    if (outcome.outcome === 'applied') {
      // 滑动叠加层优先采用适配器回传的真实轨迹点（人工化曲线/实际派发路径）；
      // 无轨迹的旧通道保持起止点直线，映射失败也不丢失已有叠加。
      if (req.action === 'swipe' && Array.isArray(outcome.swipe_path_capture)) {
        const actualOverlay = actionOverlayFor({
          action: req.action,
          params: req.params,
          resolved,
          frame,
          swipePath: outcome.swipe_path_capture,
        });
        if (actualOverlay !== undefined) actionOverlay = actualOverlay;
      }
      // 记忆是 applied 的从属副作用，必须等命令终态落账成功后再写；否则落账
      // 失败返回 ACTION_UNCERTAIN 时已错误累计命中/保存了不可确认的动作。
      const writeAppliedMemory = async (): Promise<void> => {
        if (req.frame_independent || frame === null || req.memory_key === null) return;
        try {
          const memoryContext = this.memory.contextFor(runtime.target, frame, selectedFramePath);
          if (memoryHit) {
            const refreshed = await this.memory.refreshOnHit({
              memoryKey: req.memory_key,
              context: memoryContext,
              frame,
              resolved,
            });
            memoryMeta = {
              key: req.memory_key,
              status: 'hit',
              context_hash: memoryContext.hash,
              ...(refreshed !== null ? { hits: refreshed.hits, misses: 0, quarantined: false } : {}),
            };
          } else {
            const remembered = await this.memory.remember({
              memoryKey: req.memory_key,
              context: memoryContext,
              frame,
              resolved,
            });
            // Report what actually reached storage. Elements without stable
            // safe candidates (for example masked password fields) keep working
            // through explicit locators but must not claim to be remembered.
            memoryMeta = remembered.saved
              ? {
                  key: req.memory_key,
                  status: memoryWasPresent ? 'refreshed' : 'saved',
                  context_hash: memoryContext.hash,
                }
              : {
                  key: req.memory_key,
                  status: 'not_saved',
                  reason: remembered.reason ?? 'no_stable_candidate',
                  context_hash: memoryContext.hash,
                  hits: remembered.hits ?? 0,
                  misses: 0,
                  quarantined: false,
                };
            if (remembered.saved) {
              Object.assign(memoryMeta as Record<string, unknown>, {
                hits: remembered.hits ?? 0,
                misses: 0,
                quarantined: false,
              });
            }
          }
        } catch (error) {
          // 记忆是降优路径：写入/刷新失败不能把已经 applied 的设备动作改判为失败。
          this.core.logger.log('warn', 'element_memory.write_failed', {
            code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
          });
          memoryMeta = { key: req.memory_key, status: 'save_failed' };
        }
      };
      let appliedBase = this.buildAppliedResult(
        entry,
        runtime,
        frame,
        resolved,
        leaseFence,
        null,
        null,
        null,
        false,
        undefined,
        {
          ...(req.frame_independent ? { frame_independent: true } : {}),
          ...(memoryMeta !== null ? { memory: memoryMeta } : {}),
          ...(resolutionMeta !== null ? { resolution: resolutionMeta } : {}),
          ...(actionOverlay !== undefined ? { action_overlay: actionOverlay } : {}),
          action_completed_at_mono_ms: dispatchCompletedMono,
        },
      );
      const appliedSafeJson = compactResult(appliedBase);
      let committed = false;
      try {
        await this.finishTerminal(entry, {
          status: 'applied',
          completed_at: this.core.clock.wall_now_ms(),
          result_safe_json: appliedSafeJson,
        });
        committed = true;
      } catch {
        this.storeBroken = true;
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      }
      releaseDispatch();
      if (!committed) {
        this.recordActionMetric(entry, null, 'uncertain', adapterLatency, 'ACTION_UNCERTAIN');
        this.settleEntry(entry, {
          error: new AutomationError('ACTION_UNCERTAIN', '动作已发送但终态落账失败，结果不确定且不重放', {
            retryable: false,
            details: {
              state: 'uncertain',
              phase: 'dispatching',
              cmd_id: req.cmd_id,
              reason: 'state_store_unavailable',
            },
          }),
        });
        return;
      }
      entry.terminalLedger = 'applied';
      entry.phase = 'applied_pending_postwait';
      await writeAppliedMemory();
      // 用真实写入后的 memory 元数据重建最终结果；终态落账失败时上面已返回，
      // 因而不会产生“不确定动作却命中记忆”的假成功。
      appliedBase = this.buildAppliedResult(
        entry,
        runtime,
        frame,
        resolved,
        leaseFence,
        null,
        null,
        null,
        false,
        undefined,
        {
          ...(req.frame_independent ? { frame_independent: true } : {}),
          ...(memoryMeta !== null ? { memory: memoryMeta } : {}),
          ...(resolutionMeta !== null ? { resolution: resolutionMeta } : {}),
          ...(actionOverlay !== undefined ? { action_overlay: actionOverlay } : {}),
          action_completed_at_mono_ms: dispatchCompletedMono,
        },
      );
      let finalResult: Record<string, unknown>;
      try {
        finalResult = await this.postWait(entry, runtime, frame, resolved, leaseFence, appliedBase);
      } catch {
        finalResult = appliedBase;
      }
      entry.postWaitDone = true;
      entry.result = finalResult;
      const completedJson = compactResult(finalResult);
      try {
        await this.core.stateStore.transaction((tx) => {
          tx.commands.completeResult(scope, completedJson, entry.dispatchingAt);
        });
      } catch {
        this.core.storageState.state_store = 'degraded';
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      }
      await this.auditAction(
        entry,
        'command.applied',
        'ok',
        null,
        Math.max(0, this.core.clock.mono_now_ms() - startedMono),
      );
      this.recordActionMetric(entry, null, 'applied', adapterLatency, undefined);
      this.settleEntry(entry, { result: finalResult });
      return;
    }

    if (outcome.outcome === 'not_applied') {
      const error = cloneSafeError(outcome.error);
      const failedSafeJson = compactResult({ status: 'failed', dispatched: true, cmd_id: req.cmd_id });
      try {
        await this.finishTerminal(entry, {
          status: 'failed',
          completed_at: this.core.clock.wall_now_ms(),
          result_safe_json: failedSafeJson,
          error_code: error.safe.code,
          error_message_safe: error.safe.message,
          error_details_safe_json: error.safe.details ? JSON.stringify(error.safe.details) : null,
        });
      } catch {
        this.storeBroken = true;
        this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
      }
      releaseDispatch();
      await this.auditAction(
        entry,
        'command.failed',
        error.safe.code === 'PERMISSION_DENIED'
          ? 'denied'
          : error.safe.code === 'CANCELLED'
            ? 'cancelled'
            : 'failed',
        error.safe.code,
        Math.max(0, this.core.clock.mono_now_ms() - startedMono),
      );
      this.recordActionMetric(entry, null, 'failed', adapterLatency, error.safe.code);
      this.settleEntry(entry, { error });
      return;
    }

    // unknown / unconfirmed -> uncertain, permanently non-replayable.
    const uncertain = new AutomationError('ACTION_UNCERTAIN', '动作已派发但结果不确定，不会自动重放', {
      retryable: false,
      details: { state: 'uncertain', phase: 'dispatching', cmd_id: req.cmd_id },
    });
    const uncertainSafeJson = compactResult({
      status: 'uncertain',
      dispatched: true,
      confirmation: 'unknown',
      manual_reconcile_required: true,
    });
    try {
      await this.finishTerminal(entry, {
        status: 'uncertain',
        completed_at: this.core.clock.wall_now_ms(),
        result_safe_json: uncertainSafeJson,
        error_code: 'ACTION_UNCERTAIN',
        error_message_safe: uncertain.safe.message,
        error_details_safe_json: JSON.stringify({
          state: 'uncertain',
          phase: 'dispatching',
          cmd_id: req.cmd_id,
        }),
      });
    } catch {
      this.storeBroken = true;
      this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
    }
    releaseDispatch();
    await this.auditAction(
      entry,
      'command.uncertain',
      'uncertain',
      'ACTION_UNCERTAIN',
      Math.max(0, this.core.clock.mono_now_ms() - startedMono),
    );
    this.recordActionMetric(entry, null, 'uncertain', adapterLatency, 'ACTION_UNCERTAIN');
    this.settleEntry(entry, { error: uncertain });
  }

  private checkAbandonedBeforeDispatch(entry: PendingEntry): void {
    if (entry.abandoned || this.disposing) {
      entry.cancelRequested = true;
      entry.cancelReason = entry.cancelReason ?? 'DISPOSE';
      throw new AutomationError('CANCELLED', '动作在派发前取消', { retryable: false });
    }
    if (entry.cancelRequested) {
      throw new AutomationError(
        entry.cancelReason === 'ACTION_TIMEOUT' ? 'ACTION_TIMEOUT' : 'CANCELLED',
        '动作在派发前取消',
        {
          retryable: entry.cancelReason === 'ACTION_TIMEOUT',
        },
      );
    }
  }

  private async resolvePreparedTarget(
    entry: PendingEntry,
    runtime: TargetRuntime,
    req: NormalizedAct,
  ): Promise<PreparedTargetResolution> {
    const started = this.core.clock.mono_now_ms();
    // 留出终态落账/唤醒 waiter 的余量，避免等待定位本身与 ACTION_TIMEOUT
    // 在同一时钟刻度竞争而丢失更有用的 ELEMENT_NOT_FOUND 及等待统计。
    const deadline = Math.max(started + 1, entry.deadlineMono - 100);
    let attempts = 0;
    let lastError: AutomationError | null = null;
    const requirement =
      req.action === 'click'
        ? 'click'
        : req.action === 'input' || req.action === 'set_text'
          ? 'input'
          : 'any';
    for (;;) {
      this.checkAbandonedBeforeDispatch(entry);
      const now = this.core.clock.mono_now_ms();
      if (now >= deadline) {
        throw this.withResolutionStats(
          lastError ??
            new AutomationError('ACTION_TIMEOUT', '动作准备超时，未取得可用目标', {
              retryable: true,
              details: { stage: 'resolve' },
            }),
          attempts,
          started,
        );
      }
      let frame: StaticFrameRecord;
      try {
        frame = await this.core.waitExecutableFrame(
          runtime,
          Math.max(1, deadline - now),
          entry.controller.signal,
        );
      } catch (error) {
        if (entry.cancelRequested || entry.controller.signal.aborted) throw error;
        const auto = toAutomationError(error, 'FRAME_STALE');
        if (
          (auto.safe.code === 'FRAME_STALE' || auto.safe.code === 'STABILITY_TIMEOUT') &&
          this.core.clock.mono_now_ms() < deadline
        ) {
          lastError = auto;
          await this.waitForResolutionRetry(runtime, deadline, entry.controller.signal);
          continue;
        }
        throw auto;
      }
      this.checkAbandonedBeforeDispatch(entry);
      attempts += 1;
      // 每一帧的匹配结果独立判断，避免把上一页/上一帧的失败原因带入新上下文。
      lastError = null;
      const framePathForLocator =
        req.frame_path && req.frame_path.length > 0
          ? [...req.frame_path]
          : [...(runtime.attachments.get(entry.scope.principal_id)?.frame_path ?? ['main'])];
      let selectedFramePath = [...framePathForLocator];
      const actionBy = req.by;
      if (req.action === 'click' && actionBy?.type === 'point') {
        const capture = frame.coordinateModel.capture_space;
        if (actionBy.x < 0 || actionBy.y < 0 || actionBy.x >= capture.width || actionBy.y >= capture.height) {
          invalidArg('point 坐标超出当前捕获空间', '/by/x', 'point_out_of_bounds');
        }
        return {
          frame,
          resolved: {
            kind: 'point',
            locator: actionBy,
            coordinate_model_id: frame.coordinateModelId,
            geometry_digest: frame.geometryDigest,
          },
          selectedFramePath,
          attempts,
          memoryUsed: false,
          memoryPresent: false,
          memoryContext: null,
        };
      }

      let memoryContext: ResolvedMemoryContext | null = null;
      let memoryPresent = false;
      if (req.memory_key !== null) {
        memoryContext = this.memory.contextFor(runtime.target, frame, framePathForLocator);
        const record = await this.loadMemoryRecord(req.memory_key, memoryContext.hash);
        // Memory lookup is asynchronous with respect to the capture loop. If a
        // newer static frame was published (or the old one invalidated) while
        // SQLite was read, never resolve against the obsolete snapshot: retry
        // within the original timeout instead of failing at pre-dispatch.
        const currentAfterLookup = runtime.gate.currentExecutableFrame();
        if (currentAfterLookup !== frame) {
          lastError = new AutomationError('FRAME_STALE', '定位期间静止帧已失效', {
            retryable: true,
            details: { reason: 'frame_invalidated_during_memory_lookup' },
          });
          if (currentAfterLookup === null) {
            await this.waitForResolutionRetry(runtime, deadline, entry.controller.signal);
          }
          continue;
        }
        if (record !== null) {
          memoryPresent = true;
          const quarantined = isMemoryQuarantined(record);
          // 连续失败的软隔离记录不再参与隐式命中；有显式 by 时仍允许回退并重新教学。
          const fromMemory =
            req.within === undefined && !quarantined
              ? this.memory.resolveInFrame(frame, record, requirement)
              : null;
          if (quarantined) {
            if (req.within === undefined) {
              lastError = new AutomationError('ELEMENT_NOT_FOUND', '元素记忆连续失效，已软隔离', {
                retryable: false,
                details: {
                  reason: 'element_memory_stale',
                  memory_key: req.memory_key,
                  context_hash: memoryContext.hash,
                  memory_found: true,
                  memory_quarantined: true,
                  memory_misses: record.misses ?? 0,
                  fallback_required: actionBy === null,
                },
              });
            }
          } else if (fromMemory !== null) {
            // 实时逐元素快照只为稳定元素签发 ref；记忆命中的元素若刚变化/
            // 尚未稳定，不把合成 ref 投入派发，而是等待新的可执行帧重试。
            const memoryExecutable =
              fromMemory.kind !== 'element' ||
              fromMemory.binding === undefined ||
              runtime.gate.isCurrentBinding(fromMemory.binding);
            if (memoryExecutable) {
              selectedFramePath = [...(fromMemory.frame_path ?? framePathForLocator)];
              return {
                frame,
                resolved: fromMemory,
                selectedFramePath,
                attempts,
                memoryUsed: true,
                memoryPresent: true,
                memoryContext,
              };
            }
            lastError = new AutomationError('FRAME_STALE', '记忆元素尚未在连续帧稳定', {
              retryable: true,
              details: { reason: 'element_not_stable_yet' },
            });
          }
          if (!quarantined && fromMemory === null && req.within === undefined) {
            lastError = new AutomationError('ELEMENT_NOT_FOUND', '元素记忆在当前界面未匹配', {
              retryable: true,
              details: {
                reason: 'element_memory_miss',
                memory_key: req.memory_key,
                context_hash: memoryContext.hash,
                memory_found: true,
                fallback_required: actionBy === null,
              },
            });
          }
        }
      }

      if (actionBy) {
        try {
          const resolved = this.core.resolver.resolveForAction(
            frame,
            {
              by: actionBy,
              frame_path: framePathForLocator,
              ...(req.within !== undefined ? { within: req.within } : {}),
              explicitFramePath: req.frame_path !== undefined,
            },
            { interactive: requirement },
          );
          if (
            resolved.kind === 'element' &&
            resolved.binding !== undefined &&
            !runtime.gate.isCurrentBinding(resolved.binding)
          ) {
            // by id/text/role 等定位器命中了当前实时快照中的新元素或刚变化
            // 元素，但该元素还没有稳定 ref：按可重试的帧陈旧处理，直到内容
            // 连续稳定（或新 static 发布）才允许派发，避免无 ref 也可执行。
            lastError = new AutomationError('FRAME_STALE', '目标元素尚未在连续帧稳定', {
              retryable: true,
              details: { reason: 'element_not_stable_yet' },
            });
            await this.waitForResolutionRetry(runtime, deadline, entry.controller.signal);
            continue;
          }
          selectedFramePath = [...(resolved.frame_path ?? framePathForLocator)];
          return {
            frame,
            resolved,
            selectedFramePath,
            attempts,
            memoryUsed: false,
            memoryPresent,
            memoryContext,
          };
        } catch (error) {
          lastError = toAutomationError(error, 'ELEMENT_NOT_FOUND');
        }
      } else if (req.memory_key !== null) {
        if (lastError === null) {
          lastError = new AutomationError(
            'ELEMENT_NOT_FOUND',
            '当前上下文没有已记住的元素且未提供 by 回退定位器',
            {
              retryable: true,
              details: {
                reason: 'element_memory_miss',
                memory_key: req.memory_key,
                ...(memoryContext !== null ? { context_hash: memoryContext.hash } : {}),
                memory_found: false,
                fallback_required: true,
              },
            },
          );
        }
      } else {
        // input 不带 by 时保持原有“当前焦点”语义；其他无定位动作无需等待元素。
        const resolved: ResolvedTarget =
          req.action === 'input'
            ? {
                kind: 'focus',
                frame_path: framePathForLocator,
                coordinate_model_id: frame.coordinateModelId,
                geometry_digest: frame.geometryDigest,
              }
            : {
                kind: 'none',
                frame_path: framePathForLocator,
                coordinate_model_id: frame.coordinateModelId,
                geometry_digest: frame.geometryDigest,
              };
        return {
          frame,
          resolved,
          selectedFramePath,
          attempts,
          memoryUsed: false,
          memoryPresent,
          memoryContext,
        };
      }

      if (lastError === null || !this.waitableResolutionError(lastError)) {
        let terminalError =
          lastError ??
          new AutomationError('ELEMENT_NOT_FOUND', '未找到匹配元素', {
            details: { reason: 'not_found' },
          });
        // 只有“纯记忆解析失败且记录确实存在”才累计一次连续失败；有显式
        // fallback 时失败可能只是暂态，不把失败归咎于已保存定位器。
        const missDetails = terminalError.safe.details;
        if (
          req.memory_key !== null &&
          memoryContext !== null &&
          missDetails?.reason === 'element_memory_miss' &&
          missDetails.memory_found === true
        ) {
          try {
            const miss = await this.memory.recordMiss(req.memory_key, memoryContext.hash);
            if (miss !== null) {
              terminalError = new AutomationError(terminalError.safe.code, terminalError.safe.message, {
                retryable: terminalError.safe.retryable,
                ...(terminalError.safe.hint !== undefined ? { hint: terminalError.safe.hint } : {}),
                details: {
                  ...(missDetails ?? {}),
                  memory_misses: miss.misses,
                  memory_quarantined: miss.quarantined,
                },
              });
            }
          } catch (error) {
            // 失败统计是降优信息，存储异常不能让原本的定位错误丢失。
            this.core.logger.log('warn', 'element_memory.miss_write_failed', {
              code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
            });
          }
        }
        throw this.withResolutionStats(terminalError, attempts, started);
      }
      if (this.core.clock.mono_now_ms() >= deadline) {
        throw this.withResolutionStats(lastError, attempts, started);
      }
      await this.waitForResolutionRetry(runtime, deadline, entry.controller.signal);
    }
  }

  private async loadMemoryRecord(
    memoryKey: string,
    contextHash: string,
  ): Promise<ElementMemoryRecord | null> {
    try {
      return await this.memory.get(memoryKey, contextHash);
    } catch (error) {
      // 记忆命中只是优化；读失败时继续走原有显式定位/查询流程。
      this.core.logger.log('warn', 'element_memory.read_failed', {
        code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
      });
      return null;
    }
  }

  private waitableResolutionError(error: AutomationError): boolean {
    if (error.safe.code === 'FRAME_STALE' || error.safe.code === 'STABILITY_TIMEOUT') return true;
    if (error.safe.code !== 'ELEMENT_NOT_FOUND') return false;
    const reason = error.safe.details?.reason;
    // 记忆未命中要立即交还调用方走原流程；显式定位器未找到才在时限内等新帧。
    // 不可见/不可交互可能是加载中的过渡态，也等待到 timeout；歧义匹配则立即失败，
    // 因为等列表/动画收敛后自动点击存在误点风险。
    return reason === 'not_found' || reason === 'not_visible' || reason === 'not_interactive';
  }

  private async waitForResolutionRetry(
    runtime: TargetRuntime,
    deadline: number,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.core.clock.mono_now_ms();
    const until = Math.min(deadline, now + 100);
    if (until <= now) return;
    // 界面每次发布新帧都会唤醒；若界面稳定不变，则最多等一个短轮询间隔后重试，
    // 这样加载慢的页面可继续等待，同时不会在静止页面上忙循环。
    await runtime.gate.waitForChange(runtime.gate.version(), { mono_deadline_ms: until }, signal);
  }

  private withResolutionStats(error: AutomationError, attempts: number, started: number): AutomationError {
    return new AutomationError(error.safe.code, error.safe.message, {
      retryable: error.safe.retryable,
      ...(error.safe.hint !== undefined ? { hint: error.safe.hint } : {}),
      ...(error.safe.cause_code !== undefined ? { cause_code: error.safe.cause_code } : {}),
      details: {
        ...(error.safe.details ?? {}),
        resolution_attempts: attempts,
        resolution_waited_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
      },
    });
  }

  private async finishTerminal(
    entry: PendingEntry,
    patch: {
      status: 'applied' | 'failed' | 'uncertain' | 'cancelled_before_dispatch';
      completed_at: number;
      result_safe_json: string;
      error_code?: ErrorCode | null;
      error_message_safe?: string | null;
      error_details_safe_json?: string | null;
    },
  ): Promise<void> {
    const normalized = {
      ...patch,
      ...(patch.error_code === undefined ? { error_code: null } : {}),
      ...(patch.error_message_safe === undefined ? { error_message_safe: null } : {}),
      ...(patch.error_details_safe_json === undefined ? { error_details_safe_json: null } : {}),
    };
    try {
      await this.core.stateStore.transaction((tx) => {
        tx.commands.finish(entry.scope, normalized, ['dispatching']);
      });
    } catch (first) {
      // One bounded retry for terminal confirmation; never replay the adapter call.
      await this.core.stateStore.transaction((tx) => {
        tx.commands.finish(entry.scope, normalized, ['dispatching']);
      });
      void first;
    }
  }

  private async failPreparedEntry(entry: PendingEntry, error: AutomationError): Promise<void> {
    const scope = entry.scope;
    let recorded = false;
    try {
      await this.core.stateStore.transaction((tx) => {
        tx.commands.finish(
          scope,
          {
            status: 'failed',
            completed_at: this.core.clock.wall_now_ms(),
            result_safe_json: JSON.stringify({ status: 'failed', dispatched: false }),
            error_code: error.safe.code,
            error_message_safe: error.safe.message,
            error_details_safe_json: error.safe.details ? JSON.stringify(error.safe.details) : null,
          },
          ['accepted', 'prepared'],
        );
      });
      recorded = true;
    } catch {
      // Persistence failure after accepted: do not dispatch. If the row is left
      // non-terminal, restart recovery will turn it into uncertain.
      if (!this.storeBroken) {
        try {
          await this.core.stateStore.transaction((tx) => {
            tx.commands.finish(
              scope,
              {
                status: 'failed',
                completed_at: this.core.clock.wall_now_ms(),
                result_safe_json: JSON.stringify({ status: 'failed', dispatched: false }),
                error_code: error.safe.code,
                error_message_safe: error.safe.message,
                error_details_safe_json: error.safe.details ? JSON.stringify(error.safe.details) : null,
              },
              ['accepted', 'prepared'],
            );
          });
          recorded = true;
        } catch {
          this.storeBroken = true;
          this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
        }
      }
    }
    if (recorded) entry.terminalLedger = 'failed';
    await this.auditAction(
      entry,
      'command.failed',
      error.safe.code === 'PERMISSION_DENIED'
        ? 'denied'
        : error.safe.code === 'CANCELLED'
          ? 'cancelled'
          : 'failed',
      error.safe.code,
      Math.max(0, this.core.clock.mono_now_ms() - entry.startedAtMono),
    );
    this.recordActionMetric(entry, null, 'failed', null, error.safe.code);
    this.settleEntry(entry, {
      error: isAutomationError(error)
        ? error
        : new AutomationError('INTERNAL_ERROR', '动作准备失败', { retryable: false }),
    });
  }

  private async cancelAcceptedEntry(entry: PendingEntry, timedOut: boolean): Promise<void> {
    let recorded = false;
    try {
      await this.core.stateStore.transaction((tx) => {
        tx.commands.cancelBeforeDispatch(entry.scope, this.core.clock.wall_now_ms(), timedOut);
      });
      recorded = true;
    } catch {
      this.storeBroken = true;
      this.core.pluginReasons.add('STORAGE_UNAVAILABLE');
    }
    void recorded;
    await this.auditAction(
      entry,
      'command.cancelled_before_dispatch',
      'cancelled',
      timedOut ? 'ACTION_TIMEOUT' : 'CANCELLED',
      Math.max(0, this.core.clock.mono_now_ms() - entry.startedAtMono),
    );
    const error = timedOut
      ? new AutomationError('ACTION_TIMEOUT', '动作在派发前等待超时并已撤回', {
          retryable: true,
          details: { state: 'cancelled_before_dispatch', cmd_id: entry.req.cmd_id, phase: 'preparing' },
        })
      : new AutomationError('CANCELLED', '动作在派发前已取消', {
          retryable: false,
          details: { state: 'cancelled_before_dispatch', cmd_id: entry.req.cmd_id },
        });
    this.recordActionMetric(
      entry,
      null,
      'cancelled_before_dispatch',
      null,
      timedOut ? 'ACTION_TIMEOUT' : 'CANCELLED',
    );
    this.settleEntry(entry, { error });
  }

  private validateActionPolicyAndCapabilities(
    runtime: TargetRuntime,
    frame: StaticFrameRecord | null,
    req: NormalizedAct,
    resolved: ResolvedTarget,
  ): void {
    const facts: import('./safety-policy.js').PolicyFacts = {};
    // 租约绑定的手动控制没有当前静止帧：Android 仍以 attach 时已授权的
    // target.scope.package 做应用白名单校验，前台实际变化由适配器在派发前
    // 实时确认，不会因为预览帧失效而把 Home/返回/按键等基础操作整体禁用。
    if (frame !== null) {
      if (frame.foregroundApp !== undefined) facts.foreground_app = frame.foregroundApp;
      const mainUrl = frame.rawUrls.get('main');
      if (mainUrl !== undefined) facts.url = mainUrl;
    }
    const decision = this.core.policy.checkAction(runtime.target, req.action, req.params, facts);
    // 与 attach 共用同一错误映射，保留包名详情和可操作的策略提示。
    assertPolicyAllowed(decision);
    const caps = runtime.capabilities;
    const requireCap = (cap: import('../contracts/types.js').CapabilityName, textAction = false): void => {
      this.core.policy.requireCapability(caps, cap, { textAction });
    };
    const action = req.action;
    if (action === 'click') {
      requireCap('input');
      if (resolved.kind === 'point') {
        requireCap('coordinate_transform');
      } else {
        requireCap('ui_tree');
        if ((resolved.frame_path?.length ?? 1) > 1) requireCap('frame_tree');
        if (runtime.target.kind === 'android' && req.params.button !== 'left') {
          throw new AutomationError('CAPABILITY_UNSUPPORTED', 'ADB 仅支持左键点击', {
            retryable: false,
            details: { reason: 'button_not_supported' },
          });
        }
      }
    } else if (action === 'swipe') {
      requireCap('gesture');
      requireCap('coordinate_transform');
      // 帧绑定调用仍用发布帧的捕获空间预先校验；无帧手动滑动由适配器依据
      // 实时屏幕几何校验每个坐标并实时换算出动作空间坐标。
      if (frame !== null) {
        const capture = frame.coordinateModel.capture_space;
        const from = req.params.from as { x: number; y: number };
        const to = req.params.to as { x: number; y: number };
        for (const [name, point] of [
          ['from', from],
          ['to', to],
        ] as const) {
          if (point.x < 0 || point.y < 0 || point.x >= capture.width || point.y >= capture.height) {
            invalidArg('swipe 坐标超出当前捕获空间', `/params/${name}`, 'coordinate_out_of_bounds');
          }
        }
      }
    } else if (action === 'input' || action === 'set_text') {
      const text = String(req.params.text ?? '');
      // Pure ADB has an ASCII-only input channel and needs the enhancement
      // switch for set_text. Other Android transports (uiautodev, Appium) own
      // their Unicode input channel and advertise set_text/text_input
      // capabilities directly instead of inheriting ADB's restriction.
      if (runtime.target.kind === 'android' && runtime.target.transport === 'adb') {
        if (action === 'set_text' && this.core.config.targets.android.non_ascii_input === 'none') {
          throw new AutomationError('INPUT_UNSUPPORTED', '纯 ADB 输入通道不支持 set_text 替换语义', {
            retryable: false,
            details: { reason: 'set_text_requires_enhancement' },
          });
        }
        if (
          this.core.config.targets.android.non_ascii_input === 'none' &&
          !/^[A-Za-z0-9 ._@,-]*$/.test(text)
        ) {
          throw new AutomationError('INPUT_UNSUPPORTED', '纯 ADB 输入仅支持 ASCII 安全字符集', {
            retryable: false,
            details: { reason: 'non_ascii_input_disabled', text_length: [...text].length },
          });
        }
        if (this.core.config.targets.android.non_ascii_input === 'none' && action === 'set_text') {
          throw new AutomationError('INPUT_UNSUPPORTED', '纯 ADB 输入通道不支持 set_text', {
            retryable: false,
            details: { reason: 'set_text_requires_enhancement' },
          });
        }
      }
      if (action === 'set_text') requireCap('set_text', true);
      else requireCap('text_input', true);
      if (resolved.kind === 'element') {
        requireCap('ui_tree');
        if ((resolved.frame_path?.length ?? 1) > 1) requireCap('frame_tree');
      }
    } else if (action === 'key') {
      requireCap('key_events');
      if (
        (runtime.target.kind === 'web' || runtime.target.kind === 'webview') &&
        !['enter', 'delete', 'tab', 'escape'].includes(String(req.params.key))
      ) {
        throw new AutomationError('CAPABILITY_UNSUPPORTED', '当前通道不支持该按键', {
          retryable: false,
          details: { reason: 'key_not_supported', key: String(req.params.key) },
        });
      }
    } else if (action === 'home' || action === 'back') {
      if (runtime.target.kind === 'web' || runtime.target.kind === 'webview') {
        throw new AutomationError('CAPABILITY_UNSUPPORTED', 'Web/WebView 不支持 home/back 系统键', {
          retryable: false,
          details: { reason: 'system_key_not_supported' },
        });
      }
      requireCap('key_events');
    } else if (action === 'launch') {
      requireCap('launch');
    } else if (action === 'install') {
      if (runtime.target.kind !== 'android') {
        throw new AutomationError('CAPABILITY_UNSUPPORTED', '仅 Android ADB 支持安装', {
          retryable: false,
          details: { reason: 'install_not_supported' },
        });
      }
      requireCap('install');
    } else if (action === 'uninstall') {
      if (runtime.target.kind !== 'android') {
        throw new AutomationError('CAPABILITY_UNSUPPORTED', '仅 Android ADB 支持卸载', {
          retryable: false,
          details: { reason: 'uninstall_not_supported' },
        });
      }
      requireCap('uninstall');
    } else if (action === 'navigate') {
      requireCap('navigate');
      requireCap('with_origin');
    } else if (action === 'switch_context') {
      requireCap('frame_tree');
    }
  }

  private async validateApkPath(params: Record<string, unknown>, _runtime: TargetRuntime): Promise<void> {
    const apkPath = String(params.apk_path ?? '');
    let real: string;
    try {
      real = await realpath(apkPath);
    } catch {
      throw new AutomationError('INPUT_UNSUPPORTED', '无法读取 APK 文件', {
        retryable: false,
        details: { reason: 'apk_metadata_unavailable' },
      });
    }
    let allowed = false;
    for (const dir of this.core.config.safety.allowed_apk_dirs) {
      try {
        const realDir = await realpath(dir);
        const rel = path.relative(realDir, real);
        if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          allowed = true;
          break;
        }
      } catch {
        // A non-existent allow-list directory can never authorize a file.
      }
    }
    if (!allowed) {
      throw new AutomationError('PERMISSION_DENIED', 'APK 真实路径不在允许目录内', {
        retryable: false,
        details: { reason: 'apk_path_not_allowed' },
      });
    }
    try {
      const info = await stat(real);
      if (!info.isFile() || !real.toLowerCase().endsWith('.apk')) {
        throw new AutomationError('PERMISSION_DENIED', 'APK 路径不是常规 .apk 文件', {
          retryable: false,
          details: { reason: 'apk_path_not_allowed' },
        });
      }
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('INPUT_UNSUPPORTED', '无法校验 APK 文件', {
        retryable: false,
        details: { reason: 'apk_metadata_unavailable' },
      });
    }
  }

  private frameMark(frame: StaticFrameRecord | null): Record<string, unknown> | null {
    if (frame === null) return null;
    return {
      epoch: frame.epoch,
      seq: frame.seq,
      tree_hash: frame.treeHash,
      capture_seq: frame.captureSeq,
      published_at_ms:
        this.core.clock.wall_now_ms() - Math.max(0, this.core.clock.mono_now_ms() - frame.publishedAtMonoMs),
      stable_since_mono_ms: frame.stableSinceMonoMs,
      capture_ts: frame.captureTs,
    };
  }

  private buildAppliedResult(
    entry: PendingEntry,
    runtime: TargetRuntime,
    beforeFrame: StaticFrameRecord | null,
    resolved: ResolvedTarget,
    fence: number,
    afterMark: Record<string, unknown> | null,
    diff: Record<string, unknown> | null,
    postWait: Record<string, unknown> | null,
    idempotentReplay: boolean,
    detail: SafeActionDetail | undefined,
    extras?: Record<string, unknown>,
  ): Record<string, unknown> {
    const req = entry.req;
    void resolved;
    const out: Record<string, unknown> = {
      status: 'applied',
      cmd_id: req.cmd_id,
      action: req.action,
      target_id: req.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      lease_id: req.lease_id,
      fence,
      idempotent_replay: idempotentReplay,
      dispatched: true,
      before: this.frameMark(beforeFrame),
      after: afterMark,
      diff,
      post_wait: postWait ?? {
        requested: req.wait.stable,
        stable: null,
        timed_out: false,
        completed: false,
        quiet_ms: req.wait.quiet_ms,
        elapsed_ms: 0,
      },
      ...(extras ?? {}),
    };
    if (detail) out.result = detail;
    return out;
  }

  private async postWait(
    entry: PendingEntry,
    runtime: TargetRuntime,
    before: StaticFrameRecord | null,
    _resolved: ResolvedTarget,
    fence: number,
    base: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const req = entry.req;
    const ackMono = this.core.clock.mono_now_ms();
    const overloadDeadline = entry.deadlineMono;
    const wait = req.wait;
    const fill = (
      after: Record<string, unknown> | null,
      diff: Record<string, unknown> | null,
      post: Record<string, unknown>,
      warnings?: string[],
    ): Record<string, unknown> => {
      const result: Record<string, unknown> = { ...base, after, diff, post_wait: post };
      if (warnings && warnings.length > 0) result.warnings = warnings;
      return result;
    };
    if (req.frame_independent || before === null) {
      // 手动控制不等待稳定帧。如果采集循环恰好已发布当前有效帧，也只把它的
      // 标记与真实差异（有 before 时）附在结果中；没有帧时保持 null，不伪造
      // 前后变化，也不因为无帧而否定已经 applied 的设备动作。
      const current = runtime.gate.currentStatic();
      const after = current ? this.frameMark(current) : null;
      const diff =
        current && before
          ? (computeFrameDiff(before.luma, current.luma, {
              threshold: this.core.config.frame.diff_threshold,
              structural_changed:
                before.rawFingerprint !== current.rawFingerprint || before.treeHash !== current.treeHash,
            }) as unknown as Record<string, unknown>)
          : null;
      return fill(after, diff, {
        requested: false,
        stable: null,
        timed_out: false,
        skipped: true,
        reason: 'frame_independent',
        quiet_ms: wait.quiet_ms,
        elapsed_ms: 0,
      });
    }
    if (req.action === 'switch_context') {
      const attachment = runtime.attachments.get(entry.scope.principal_id);
      if (attachment) {
        const path = (req.params.frame_path as string[]) ?? ['main'];
        attachment.frame_path = [...path];
      }
      const zero = computeFrameDiff(before.luma, before.luma, {
        threshold: this.core.config.frame.diff_threshold,
      });
      return fill(this.frameMark(before), zero as unknown as Record<string, unknown>, {
        requested: true,
        stable: true,
        timed_out: false,
        skipped: true,
        reason: 'context_only',
        quiet_ms: wait.quiet_ms,
        elapsed_ms: 0,
      });
    }
    if (!wait.stable) {
      const current = runtime.gate.currentStatic();
      const after = current ? this.frameMark(current) : null;
      const diff = current
        ? (computeFrameDiff(before.luma, current.luma, {
            threshold: this.core.config.frame.diff_threshold,
            structural_changed:
              before.rawFingerprint !== current.rawFingerprint || before.treeHash !== current.treeHash,
          }) as unknown as Record<string, unknown>)
        : null;
      return fill(after, diff, {
        requested: false,
        stable: null,
        timed_out: false,
        skipped: false,
        quiet_ms: wait.quiet_ms,
        elapsed_ms: 0,
      });
    }
    const deadline = Math.min(overloadDeadline, ackMono + wait.timeout_ms);
    const quiet = Math.max(0, wait.quiet_ms);
    // 启动/导航一定会改变界面；其他动作可能无视觉变化，需用静默窗口收敛。
    const expectsChange = req.action === 'launch' || req.action === 'navigate';
    // 导航到当前同一页面/锚点可能没有可见变化；给导航/启动保留有界等待，
    // 超时后按无变化收敛，避免同页 navigate 空等整个 timeout。
    const noChangeGrace = expectsChange ? Math.max(quiet, req.action === 'launch' ? 2500 : 1000) : quiet;
    const linked = linkSignals(entry.controller.signal, this.disposeController.signal);
    let stable = false;
    let timedOut = false;
    let idleStop = false;
    let cancelled = false;
    let changed = false;
    let lastChangeAt = ackMono;
    let lastLiveKey: string | null = null;
    // 结构稳定与像素静默分开计时：视频/动画页面像素持续变化但控件树不变，
    // 等待像素静默永远不会收敛（watch 到 timeout 报 STABILITY_TIMEOUT）。
    // 结构最后一次变化的时间决定元素是否已稳定，可执行快照存在时即可收敛。
    let lastStructureKey: string | null = null;
    let lastStructureChangeAt = ackMono;
    let structureSettled = false;
    let lastRequestedCompletion: number | undefined;
    let lastCountedSampleStart: number | undefined;
    let observations = 0;
    let afterFrame: StaticFrameRecord | null = null;
    // 动作后智能等待使用立即请求的非配对快速样本：不等下一次轮询、不等
    // 二次 UI dump 配对发布 static，只依据真实安全实时帧检测变化并收敛静默。
    this.core.requestLiveObservation(runtime);
    try {
      for (;;) {
        if (linked.signal.aborted) {
          cancelled = true;
          break;
        }
        if (runtime.state !== 'active') {
          idleStop = true;
          break;
        }
        const now = this.core.clock.mono_now_ms();
        const observedStart = runtime.lastObservedCaptureStartedMonoMs;
        const completedStart = runtime.lastCompletedCaptureStartedMonoMs;
        const dynamic = runtime.gate.latestDynamic();
        // 必须确认样本确实由动作后的采集产生且已完整处理，失败/丢弃的采集
        // 不能拿来判断“无变化”而提前结束等待。
        const fresh =
          observedStart !== undefined &&
          observedStart >= ackMono &&
          dynamic !== null &&
          dynamic.observedAtMonoMs >= observedStart &&
          dynamic.imagePresent &&
          dynamic.structurePresent &&
          !dynamic.structureTruncated;
        const live = runtime.gate.latestLive();
        if (fresh && live !== null) {
          // 同一样本在静默等待循环中会被多次轮询看到，只统计一次实际样本。
          if (lastCountedSampleStart !== observedStart) {
            lastCountedSampleStart = observedStart;
            observations += 1;
          }
          const liveKey = `${live.treeHash ?? live.safeTree.tree_hash}:${live.image.sha256}`;
          const structureKey = live.treeHash ?? live.safeTree.tree_hash;
          if (lastStructureKey === null) {
            if (structureKey !== before.treeHash) lastStructureChangeAt = now;
            lastStructureKey = structureKey;
          } else if (structureKey !== lastStructureKey) {
            lastStructureKey = structureKey;
            lastStructureChangeAt = now;
          }
          if (lastLiveKey !== liveKey) {
            lastLiveKey = liveKey;
            const baselineKey = `${before.treeHash}:${before.imageSha}`;
            if (liveKey !== baselineKey) {
              changed = true;
              lastChangeAt = now;
            }
          }
          // 已检测到变化：静默窗口内无新变化即可提前结束；无变化动作在一次
          // 动作后完整样本 + quiet 后收敛，避免无操作点击空等到 timeout。
          if (changed && now - lastChangeAt >= quiet) {
            stable = true;
            break;
          }
          if (!changed && fresh && now - ackMono >= noChangeGrace) {
            stable = true;
            break;
          }
          // 像素仍在动但控件结构在静默窗口内没有再变化，且已存在元素级可执行
          // 快照（稳定元素已签发 ref）：按结构稳定收敛，不再空等像素静止。
          if (runtime.gate.currentExecutableFrame() !== null && now - lastStructureChangeAt >= quiet) {
            stable = true;
            structureSettled = true;
            break;
          }
          // 继续请求下一帧快速样本以发现动画/异步加载的后续变化；只有预计
          // 下一帧能在剩余静默/观察窗口内完成时才触发。慢通道（Android 单帧
          // 约 1~2s，而 quiet 常为 150~300ms）重复触发无法在窗口内产生结果，
          // 只会占用设备并与下一步骤/断言争抢采集通道。
          const sampleDuration = Math.max(0, now - observedStart);
          const remainingWindow = changed
            ? Math.max(0, lastChangeAt + quiet - now)
            : Math.max(0, ackMono + noChangeGrace - now);
          if (lastRequestedCompletion !== observedStart && remainingWindow > sampleDuration + 20) {
            lastRequestedCompletion = observedStart;
            this.core.requestLiveObservation(runtime);
          }
        }
        if (
          completedStart !== undefined &&
          completedStart >= ackMono &&
          completedStart !== observedStart &&
          lastRequestedCompletion !== completedStart
        ) {
          // 动作后采集失败/不完整：继续请求快速样本，避免等到常规配对轮询。
          lastRequestedCompletion = completedStart;
          this.core.requestLiveObservation(runtime);
        }
        if (now >= deadline) {
          timedOut = true;
          break;
        }
        let wake = deadline;
        if (fresh) {
          if (changed) wake = Math.min(deadline, Math.max(now + 1, lastChangeAt + quiet));
          else wake = Math.min(deadline, Math.max(now + 1, ackMono + noChangeGrace));
        } else {
          // 采集失败/被丢弃时不会 bump 帧门；短轮询能及时发现并补采，
          // 避免浏览器导航瞬间的失败样本让等待拖到完整 timeout。
          wake = Math.min(deadline, now + 50);
        }
        try {
          await runtime.gate.waitForChange(runtime.gate.version(), { mono_deadline_ms: wake }, linked.signal);
        } catch (error) {
          if (isAutomationError(error) && error.safe.code === 'CANCELLED') {
            cancelled = true;
            break;
          }
          throw error;
        }
      }
    } finally {
      linked.dispose();
    }
    const elapsed = Math.max(0, this.core.clock.mono_now_ms() - ackMono);
    let afterMark: Record<string, unknown> | null = null;
    let diff: Record<string, unknown> | null = null;
    if (stable && afterFrame === null) {
      const current = runtime.gate.currentStatic();
      if (
        current !== null &&
        (!changed || current.seq !== before.seq || current.publishedAtMonoMs > ackMono)
      ) {
        afterFrame = current;
      }
    }
    if (stable && afterFrame !== null) {
      afterMark = this.frameMark(afterFrame);
      diff = computeFrameDiff(before.luma, afterFrame.luma, {
        threshold: this.core.config.frame.diff_threshold,
        structural_changed:
          before.rawFingerprint !== afterFrame.rawFingerprint || before.treeHash !== afterFrame.treeHash,
      }) as unknown as Record<string, unknown>;
    } else if (stable) {
      // 智能等待可能先于配对静止帧收敛：用已确认的安全实时帧生成 after 标记，
      // 保持“已稳定”动作结果具备 after 几何/序号语义，但不伪造静态帧。
      const live = runtime.gate.latestLive();
      if (live !== null) {
        const nowMono = this.core.clock.mono_now_ms();
        const age = Math.max(0, nowMono - live.observedAtMonoMs);
        afterMark = {
          epoch: runtime.epoch,
          seq: live.seq,
          tree_hash: live.treeHash ?? live.safeTree.tree_hash,
          capture_seq: live.captureSeq,
          published_at_ms: this.core.clock.wall_now_ms() - age,
          stable_since_mono_ms: live.observedAtMonoMs,
          capture_ts: live.captureTs,
        };
      }
    }
    const post: Record<string, unknown> = {
      requested: true,
      stable,
      timed_out: timedOut,
      quiet_ms: wait.quiet_ms,
      elapsed_ms: elapsed,
      strategy: 'smart',
      changed,
      observations,
      settle_reason: stable
        ? changed
          ? 'changed_quiet'
          : 'no_change_quiet'
        : timedOut
          ? 'timeout'
          : cancelled
            ? 'cancelled'
            : idleStop
              ? 'session_idle'
              : 'unknown',
    };
    if (cancelled) post.cancelled = true;
    if (idleStop) post.reason = 'session_idle';
    if (structureSettled) post.structure_stable = true;
    const warnings: string[] = [];
    if (timedOut) warnings.push('STABILITY_TIMEOUT');
    if (idleStop) warnings.push('SESSION_IDLE');
    return fill(afterMark, diff, post, warnings.length > 0 ? warnings : undefined);
  }

  private recordActionMetric(
    entry: PendingEntry,
    latency: number | null,
    status: 'applied' | 'failed' | 'uncertain' | 'cancelled_before_dispatch',
    latencyOverride: number | null,
    errorCode: string | undefined,
  ): void {
    if (entry.metricsRecorded) return;
    entry.metricsRecorded = true;
    const runtime = this.core.runtimes.get(entry.req.target_id);
    if (!runtime) return;
    runtime.metricsRing.recordAction({
      mono_ms: this.core.clock.mono_now_ms(),
      action: entry.req.action,
      status,
      latency_ms: latencyOverride ?? latency,
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    });
  }

  /**
   * 动作审计只投影安全字段（类型、长度、来源主机、包名等），绝不记录用户输入、
   * 选择器值或 URL 路径。`details_safe` 必须保持很小，避免审计表被大对象撑大。
   */
  private auditActionDetails(req: NormalizedAct): Record<string, SafeDetail> {
    const details: Record<string, SafeDetail> = {};
    if (req.by !== null) details.by_type = req.by.type;
    if ((req.action === 'input' || req.action === 'set_text') && typeof req.params.text === 'string') {
      details.text_length = req.params.text.length;
    }
    if (req.action === 'navigate' && typeof req.params.url === 'string') {
      try {
        // 只记录 origin（无 path/query），既方便定位是哪个站点，又不会带出凭据参数。
        details.origin = new URL(req.params.url).origin;
      } catch {
        // 非法 URL 不记录任何原始字符串。
      }
    }
    if (
      (req.action === 'launch' || req.action === 'install' || req.action === 'uninstall') &&
      typeof req.params.package === 'string'
    ) {
      details.package = req.params.package;
    }
    if (req.frame_independent) details.frame_independent = true;
    return details;
  }

  /**
   * 追加动作审计事件。动作与用例（principal 形如 case:<case_id>）都要自动留痕：
   * 审计写入失败由 RuntimeCore.audit 标记健康降级，不改变已确定的动作结果。
   */
  private async auditAction(
    entry: PendingEntry,
    event_type:
      | 'command.accepted'
      | 'command.applied'
      | 'command.failed'
      | 'command.uncertain'
      | 'command.cancelled_before_dispatch',
    outcome: 'ok' | 'denied' | 'error' | 'failed' | 'uncertain' | 'cancelled',
    errorCode: ErrorCode | null,
    durationMs: number | null,
  ): Promise<void> {
    const runtime = entry.runtime;
    const principal = entry.scope.principal_id;
    const caseId = principal.startsWith('case:') && principal.length > 5 ? principal.slice(5) : undefined;
    await this.core.audit({
      occurred_at: this.core.clock.wall_now_ms(),
      principal_id: principal,
      target_id: entry.req.target_id,
      ...(runtime ? { session_id: runtime.sessionId, epoch: runtime.epoch } : {}),
      lease_id: entry.req.lease_id,
      cmd_id: entry.req.cmd_id,
      ...(caseId !== undefined ? { case_id: caseId } : {}),
      event_type,
      kind: 'action',
      outcome,
      action: entry.req.action,
      error_code: errorCode,
      duration_ms: durationMs,
      details_safe: this.auditActionDetails(entry.req),
    });
  }

  cancelPendingForPrincipal(target_id: string, principal_id: string): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.scope.target_id !== target_id || entry.scope.principal_id !== principal_id) continue;
      if (entry.phase === 'queued' || entry.phase === 'accepted' || entry.phase === 'prepared') {
        if (!entry.cancelRequested) {
          entry.cancelRequested = true;
          entry.cancelReason = 'CANCELLED';
          entry.controller.abort();
          count += 1;
        }
      }
    }
    return count;
  }

  /** Cancel non-dispatching work and wait (bounded) for dispatching calls to settle. */
  async dispose(graceMs = DISPOSE_GRACE_MS): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    for (const entry of this.pending.values()) {
      if (entry.phase === 'queued' || entry.phase === 'accepted' || entry.phase === 'prepared') {
        entry.cancelRequested = true;
        entry.cancelReason = 'DISPOSE';
        entry.controller.abort(new Error('engine disposing'));
      }
    }
    const start = this.core.clock.mono_now_ms();
    const waitUntil = start + graceMs;
    while (this.pending.size > 0 && this.core.clock.mono_now_ms() < waitUntil) {
      await sleep(this.core.clock, Math.min(25, Math.max(0, waitUntil - this.core.clock.mono_now_ms())));
    }
    if (this.pending.size > 0) {
      this.disposeController.abort(new Error('engine dispose grace expired'));
      for (const entry of [...this.pending.values()]) {
        entry.abandoned = true;
        entry.controller.abort(new Error('engine dispose grace expired'));
        const uncertain = new AutomationError('ACTION_UNCERTAIN', '插件关闭前未能确认动作结果，不自动重放', {
          retryable: false,
          details: {
            state: 'uncertain',
            phase: 'dispatching',
            cmd_id: entry.req.cmd_id,
            reason: 'dispose_grace_exceeded',
          },
        });
        this.settleEntry(entry, { error: uncertain });
      }
    }
    this.core.detachHooks.delete(this.detachHook);
  }
}

export type { SafeError };
