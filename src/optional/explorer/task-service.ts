import { AutomationError, isAutomationError, toAutomationError } from '../../contracts/errors.js';
import type {
  CaseResult,
  ScheduleRecord,
  ScheduleRule,
  ScheduleView,
  TargetDescriptor,
  TaskConfig,
  TaskRunDetail,
  TaskRunItem,
  TaskRunItemRecord,
  TaskRunRecord,
  TaskRunSummary,
  TaskRunTrigger,
  TaskSource,
} from '../../contracts/types.js';
import type { StateStoreTx } from '../../ports/state-store.js';
import type { TimerHandle } from '../../ports/core.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
import type { CaseProgressEvent, CaseService } from '../../core/case-service.js';
import { validateCaseDefinition } from '../../core/case-dsl.js';
import { truncateText } from '../../core/canonical.js';

/** 并发配置持久化在 workbench_settings；客户端 localStorage 不是权威。 */
const TASK_CONCURRENCY_KEY = 'task_concurrency';
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const MAX_TARGETS = 64;
/** 定时 tick 自适应等待：最短 1s 避免忙轮询，最长 30s 兜底配置变化。 */
const MIN_TICK_MS = 1_000;
const MAX_TICK_MS = 30_000;
const PRESET_SMOKE = 'smoke' as const;
const PRESET_SOURCE_NAME = '快速巡检';
const TASK_NAME_MAX_CHARS = 200;
const SCHEDULE_DESCRIPTION_MAX_CHARS = 500;
const ERROR_MESSAGE_MAX_BYTES = 512;
const FINISH_REASON_MAX_CHARS = 64;
/** 进程中断沿用既有安全 ErrorCode，避免向客户端暴露未注册的错误码。 */
const INTERRUPTED_ERROR_CODE = 'CASE_FAILED';
const INTERRUPTED_ERROR_MESSAGE = '进程中断导致任务未完成';
// 历史版本首次启动会种入三个演示计划；升级后只清理仍保持原始种子形态的记录，
// 用户已经编辑/启用/运行过的计划保留，绝不删除真实数据。
const LEGACY_SEED_SCHEDULES: Readonly<
  Record<string, { name: string; frequency: string; hour: number; minute: number }>
> = {
  morning: { name: '早间冒烟巡检', frequency: 'daily', hour: 9, minute: 0 },
  regression: { name: '工作日晚间巡检', frequency: 'weekdays', hour: 18, minute: 0 },
  nightly: { name: '夜间稳定性巡检', frequency: 'daily', hour: 2, minute: 0 },
};

export interface TaskRunListResult {
  /** 按新增接口约定，列表每项都是含明细的 TaskRunDetail，便于概览直接展示进度与 case_id。 */
  items: TaskRunDetail[];
  total: number;
  returned: number;
  next_cursor?: string;
}

export interface TaskScheduleListResult {
  items: ScheduleView[];
  now_ms: number;
}

export interface RunScheduleNowResult {
  schedule: ScheduleView;
  run: TaskRunDetail;
}

interface RunSubmission {
  principalId: string;
  source: TaskSource;
  targetIds: string[];
  customName: string | null;
  trigger: TaskRunTrigger;
  scheduleId: string | null;
  overlap: 'none' | 'skip' | 'conflict';
}

interface PreparedRun {
  principalId: string;
  source: TaskSource;
  sourceName: string;
  name: string;
  trigger: TaskRunTrigger;
  scheduleId: string | null;
  overlap: 'none' | 'skip' | 'conflict';
  targetIds: string[];
  targets: TargetDescriptor[];
  stepTotal: number;
}

interface ActiveTaskItem {
  controller: AbortController;
  done: Promise<void>;
}

interface FinishOutcome {
  result: CaseResult | null;
  failure: unknown;
  aborted: boolean;
}

function invalid(pointer: string, message: string, reason?: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer, ...(reason !== undefined ? { reason } : {}) },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  pointer: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${pointer}/${key}`, `不支持的字段 ${key}`, 'unknown_field');
  }
}

/** 按 UTF-8 字节截断安全错误信息，保证不突破 DDL 的 512 字节上限。 */
function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

function truncateChars(value: string, maxChars: number): string {
  return truncateText(value, maxChars).value;
}

function cloneSource(source: TaskSource): TaskSource {
  return source.type === 'preset'
    ? { type: 'preset', preset: source.preset }
    : { type: 'definition', definition_id: source.definition_id };
}

function sameSource(a: TaskSource, b: TaskSource): boolean {
  if (a.type === 'preset' && b.type === 'preset') return a.preset === b.preset;
  if (a.type === 'definition' && b.type === 'definition') return a.definition_id === b.definition_id;
  return false;
}

/** 内置快速巡检的真实 DSL：所有步骤都走 CaseService 的校验、租约与证据链。 */
function buildSmokeDsl(targetId: string): Record<string, unknown> {
  return {
    dsl_version: 1,
    name: '快速巡检',
    target: targetId,
    timeout_ms: 20_000,
    evidence: { screenshots: 'each_step', structures: 'on_failure', metrics: true },
    steps: [
      { action: 'wait_stable', quiet_ms: 300, timeout_ms: 8_000 },
      { action: 'metrics', scope: 'target', duration_ms: 300, timeout_ms: 5_000 },
    ],
  };
}

function parseStoredConcurrency(valueJson: string | undefined): number | null {
  if (typeof valueJson !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(valueJson);
    if (typeof parsed === 'number' && Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_CONCURRENCY) {
      return parsed;
    }
  } catch {
    // 设置值损坏时回退默认并发，不阻断引擎启动。
  }
  return null;
}

/**
 * 计算服务器本地时区下严格晚于 afterMs 的下一次计划时间。
 * 采用本地 Date 构造以跟随系统时区/夏令时；weekdays 跳过周六周日。
 */
export function nextScheduleOccurrence(rule: ScheduleRule, afterMs: number): number {
  const base = new Date(afterMs);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offset,
      rule.hour,
      rule.minute,
      0,
      0,
    );
    const at = candidate.getTime();
    if (!Number.isFinite(at) || at <= afterMs) continue;
    if (rule.frequency === 'weekdays') {
      const day = candidate.getDay();
      if (day === 0 || day === 6) continue;
    }
    return at;
  }
  throw new AutomationError('INTERNAL_ERROR', '无法计算计划的下一次执行时间', {
    retryable: false,
    details: { reason: 'schedule_next_unavailable' },
  });
}

function isUntouchedLegacySeed(record: ScheduleRecord): boolean {
  const seed = LEGACY_SEED_SCHEDULES[record.schedule_id];
  if (seed === undefined) return false;
  return (
    record.revision === 1 &&
    record.enabled === false &&
    record.last_run_id === null &&
    record.last_run_at === null &&
    record.name === seed.name &&
    record.rule.frequency === seed.frequency &&
    record.rule.hour === seed.hour &&
    record.rule.minute === seed.minute &&
    record.source.type === 'preset' &&
    record.source.preset === PRESET_SMOKE
  );
}

function toSummary(run: TaskRunRecord): TaskRunSummary {
  return {
    run_id: run.run_id,
    name: run.name,
    status: run.status,
    trigger: run.trigger,
    schedule_id: run.schedule_id,
    source: cloneSource(run.source),
    source_name: run.source_name,
    total_items: run.total_items,
    passed_items: run.passed_items,
    failed_items: run.failed_items,
    cancelled_items: run.cancelled_items,
    running_items: run.running_items,
    queued_items: run.queued_items,
    progress: run.progress,
    created_at: run.created_at,
    started_at: run.started_at,
    finished_at: run.finished_at,
    duration_ms: run.duration_ms,
  };
}

function toItem(record: TaskRunItemRecord): TaskRunItem {
  return {
    item_index: record.item_index,
    target_id: record.target_id,
    target_name: record.target_name,
    target_kind: record.target_kind,
    target_transport: record.target_transport,
    status: record.status,
    progress: record.progress,
    step_index: record.step_index,
    step_total: record.step_total,
    case_id: record.case_id,
    finish_reason: record.finish_reason,
    error_code: record.error_code,
    error_message: record.error_message,
    started_at: record.started_at,
    finished_at: record.finished_at,
    duration_ms: record.duration_ms,
  };
}

function toDetail(run: TaskRunRecord, items: readonly TaskRunItemRecord[]): TaskRunDetail {
  return {
    ...toSummary(run),
    items: [...items].sort((a, b) => a.item_index - b.item_index).map(toItem),
  };
}

function toScheduleView(record: ScheduleRecord, sourceName: string | null): ScheduleView {
  return {
    schedule_id: record.schedule_id,
    name: record.name,
    description: record.description,
    enabled: record.enabled,
    rule: {
      frequency: record.rule.frequency,
      hour: record.rule.hour,
      minute: record.rule.minute,
    },
    source: cloneSource(record.source),
    source_name: sourceName,
    revision: record.revision,
    next_run_at: record.next_run_at,
    last_run_at: record.last_run_at,
    last_run_id: record.last_run_id,
    last_status: record.last_status,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

/**
 * AutoTest 真实任务与定时计划服务。
 * 任务/明细/计划/并发都以 StateStore 为权威来源；worker 只把持久化的 queued 项按全局并发
 * 上限逐个交给 CaseService.run，不使用任何定时器伪造进度或完成状态。
 */
export class TaskService {
  private started = false;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private timer: TimerHandle | null = null;
  private nextDueAt: number | null = null;
  private concurrency = DEFAULT_CONCURRENCY;
  /** 待执行明细 FIFO；SQLite 单一进程锁保证启动恢复后无需跨进程抢队列。 */
  private readonly queue: Array<{ run_id: string; item_index: number }> = [];
  private readonly activeItems = new Map<string, ActiveTaskItem>();
  private tickChain: Promise<void> = Promise.resolve();
  private drainScheduled = false;

  constructor(
    private readonly core: RuntimeCore,
    private readonly cases: CaseService,
  ) {}

  // -------------------------------------------------------------------------
  // 生命周期：启动恢复 / 计划 ticker / 优雅关闭
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    const now = this.clock.wall_now_ms();
    let schedules: ScheduleRecord[] = [];
    await this.core.stateStore.transaction((tx) => {
      // 1) 恢复上次进程中断遗留的 queued/running 任务与明细为 failed/interrupted，
      //    不能留下永久 running；CaseService.recoverOnStart 已在 Engine 中先行处理 case_runs。
      const activeRuns = tx.taskRuns.listActive();
      for (const run of activeRuns) {
        const items = tx.taskRunItems.listByRun(run.run_id);
        let changed = false;
        const nextItems = items.map((item) => {
          if (item.status !== 'queued' && item.status !== 'running') return item;
          changed = true;
          // queued 项从未启动，DDL 要求 failed 必须有 started_at；用恢复时刻作为失败的“尝试开始”。
          const startedAt = item.started_at ?? now;
          return {
            ...item,
            status: 'failed' as const,
            finish_reason: 'interrupted',
            error_code: INTERRUPTED_ERROR_CODE,
            error_message: INTERRUPTED_ERROR_MESSAGE,
            started_at: startedAt,
            finished_at: now,
            duration_ms: Math.max(0, now - startedAt),
          };
        });
        const nextRun = this.recomputeRun(run, nextItems, now);
        tx.taskRuns.put(nextRun);
        if (changed) {
          for (const item of nextItems) tx.taskRunItems.put(item);
        }
        this.syncScheduleLastStatus(tx, nextRun);
      }
      // 2) 不再种入任何示例/默认计划。旧版本种入且从未被用户修改过的演示计划
      //    在这里清理；用户创建/编辑/启用的真实计划保持原样。
      for (const schedule of tx.schedules.list()) {
        if (isUntouchedLegacySeed(schedule)) tx.schedules.remove(schedule.schedule_id);
      }
      // 3) 重启后重算 enabled 计划的下次执行时间，只取未来最近一次，不补跑停机期间错过的触发。
      const all = tx.schedules.list();
      for (const schedule of all) {
        const next = schedule.enabled ? nextScheduleOccurrence(schedule.rule, now) : null;
        if (next !== schedule.next_run_at) {
          tx.schedules.put({ ...schedule, next_run_at: next });
        }
      }
      schedules = tx.schedules.list();
    });
    const setting = await this.core.stateStore.transaction((tx) =>
      tx.workbenchSettings.get(TASK_CONCURRENCY_KEY),
    );
    this.concurrency = parseStoredConcurrency(setting?.value_json) ?? DEFAULT_CONCURRENCY;
    this.started = true;
    this.disposing = false;
    this.setNextDue(schedules);
    this.scheduleTick();
    this.core.logger.log('info', 'task_service.started', {
      concurrency: this.concurrency,
      schedules: schedules.length,
    });
  }

  /** 同步停止计划 ticker、禁止新任务并中止在途用例；供 Engine 在 cases.dispose 前调用。 */
  beginDispose(): void {
    this.disposing = true;
    if (this.timer !== null) {
      this.timer.cancel();
      this.timer = null;
    }
    this.queue.length = 0;
    for (const active of this.activeItems.values()) {
      active.controller.abort(new Error('task_service_disposing'));
    }
  }

  /** 取消排队项并等待所有在途任务把终态落库后再返回，避免状态库关闭后还有写入。 */
  dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.beginDispose();
    this.disposePromise = (async () => {
      if (this.started) {
        try {
          await this.core.stateStore.transaction((tx) => {
            const now = this.clock.wall_now_ms();
            for (const run of tx.taskRuns.listActive()) {
              const items = tx.taskRunItems.listByRun(run.run_id);
              const nextItems = items.map((item) => {
                // 只取消仍未开始的排队项；running 项等待 CaseService 自己返回 cancelled/failed 结果。
                if (item.status !== 'queued') return item;
                return {
                  ...item,
                  status: 'cancelled' as const,
                  finish_reason: 'cancelled',
                  error_code: 'CASE_CANCELLED',
                  error_message: '服务关闭，排队项已取消',
                  finished_at: now,
                  duration_ms: 0,
                };
              });
              const nextRun = this.recomputeRun({ ...run, cancel_requested: true }, nextItems, now);
              tx.taskRuns.put(nextRun);
              for (const item of nextItems) {
                if (items.find((old) => old.item_index === item.item_index) !== item) {
                  tx.taskRunItems.put(item);
                }
              }
              this.syncScheduleLastStatus(tx, nextRun);
            }
          });
        } catch (error) {
          // 状态库已关闭/不可用时仍要等待在途 Promise，避免析构悬挂。
          this.logWarn('task_service.dispose_store_failed', {
            code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
          });
        }
      }
      // 等待所有活跃明细结束并落库；abort 后的 CaseService 会收尾 cancelled 结果。
      for (;;) {
        const pending = [...this.activeItems.values()].map((active) => active.done);
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
      await this.tickChain.catch(() => undefined);
      this.started = false;
      this.core.logger.log('info', 'task_service.disposed', {});
    })();
    return this.disposePromise;
  }

  // -------------------------------------------------------------------------
  // 对外查询/配置 API
  // -------------------------------------------------------------------------

  async listRuns(req: { limit?: number; cursor?: string }): Promise<TaskRunListResult> {
    const limit = req.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      invalid('/limit', 'limit 必须为 1..100');
    }
    if (
      req.cursor !== undefined &&
      (typeof req.cursor !== 'string' || req.cursor.length === 0 || req.cursor.length > 1024)
    ) {
      invalid('/cursor', 'cursor 非法');
    }
    const page = await this.core.stateStore.transaction((tx) => {
      const listed = tx.taskRuns.list({
        limit,
        ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
      });
      // 单条 IN 查询一次性取回当页所有明细，避免任务列表 N+1。
      const itemRows = tx.taskRunItems.listByRuns(listed.items.map((run) => run.run_id));
      const grouped = new Map<string, TaskRunItemRecord[]>();
      for (const item of itemRows) {
        const bucket = grouped.get(item.run_id);
        if (bucket === undefined) grouped.set(item.run_id, [item]);
        else bucket.push(item);
      }
      return {
        items: listed.items.map((run) => toDetail(run, grouped.get(run.run_id) ?? [])),
        total: listed.total,
        ...(listed.next_cursor !== undefined ? { next_cursor: listed.next_cursor } : {}),
      };
    });
    return {
      items: page.items,
      total: page.total,
      returned: page.items.length,
      ...(page.next_cursor !== undefined ? { next_cursor: page.next_cursor } : {}),
    };
  }

  async getRun(runIdRaw: string): Promise<TaskRunDetail> {
    const runId = this.requireRunId(runIdRaw);
    return this.core.stateStore.transaction((tx) => {
      const run = tx.taskRuns.get(runId);
      if (run === null) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '任务运行不存在', {
          retryable: false,
          details: { reason: 'task_run_not_found' },
        });
      }
      return toDetail(run, tx.taskRunItems.listByRun(runId));
    });
  }

  async getConfig(): Promise<TaskConfig> {
    return this.core.stateStore.transaction((tx) => {
      const setting = tx.workbenchSettings.get(TASK_CONCURRENCY_KEY);
      const counts = tx.taskRuns.activeItemCounts();
      return {
        concurrency: parseStoredConcurrency(setting?.value_json) ?? DEFAULT_CONCURRENCY,
        max_concurrency: MAX_CONCURRENCY as 8,
        running_items: counts.running_items,
        queued_items: counts.queued_items,
      };
    });
  }

  /** 持久化并发并立即唤醒 worker；缩小并发不中止在途项，只限制后续启动数量。 */
  async updateConcurrency(updatedBy: string, concurrencyRaw: unknown): Promise<TaskConfig> {
    this.assertWritable();
    if (
      typeof concurrencyRaw !== 'number' ||
      !Number.isInteger(concurrencyRaw) ||
      concurrencyRaw < 1 ||
      concurrencyRaw > MAX_CONCURRENCY
    ) {
      invalid('/concurrency', `concurrency 必须为 1..${MAX_CONCURRENCY} 的整数`);
    }
    const now = this.clock.wall_now_ms();
    const saved = await this.core.stateStore.transaction((tx) => {
      const existing = tx.workbenchSettings.get(TASK_CONCURRENCY_KEY);
      tx.workbenchSettings.put({
        setting_key: TASK_CONCURRENCY_KEY,
        value_json: JSON.stringify(concurrencyRaw),
        revision: existing === null ? 1 : existing.revision + 1,
        updated_at: now,
        updated_by: truncateUtf8(updatedBy.length > 0 ? updatedBy : 'system', 256),
      });
      const counts = tx.taskRuns.activeItemCounts();
      return {
        concurrency: concurrencyRaw,
        max_concurrency: MAX_CONCURRENCY as 8,
        running_items: counts.running_items,
        queued_items: counts.queued_items,
      };
    });
    this.concurrency = saved.concurrency;
    // 并发调大后立即尝试启动此前因上限而排队的明细。
    this.kick();
    return saved;
  }

  // -------------------------------------------------------------------------
  // 手动任务：提交 / 取消
  // -------------------------------------------------------------------------

  async run(principalId: string, body: Record<string, unknown>): Promise<TaskRunDetail> {
    this.assertWritable();
    if (!isPlainObject(body)) invalid('/', '请求体必须为对象');
    rejectUnknownKeys(body, ['target_ids', 'preset', 'definition_id', 'name'], '');
    const targetIds = this.parseTargetIds(body.target_ids);
    const source = this.parseRunSource(body);
    const customName = body.name === undefined ? null : this.parseTaskName(body.name);
    const prepared = await this.prepareRunPlan({
      principalId,
      source,
      targetIds,
      customName,
      trigger: 'manual',
      scheduleId: null,
      overlap: 'none',
    });
    const detail = await this.createRun(prepared);
    if (detail === null) {
      throw new AutomationError('INTERNAL_ERROR', '任务创建未返回结果', {
        retryable: false,
        details: { reason: 'task_create_failed' },
      });
    }
    return detail;
  }

  async cancelRun(runIdRaw: string): Promise<TaskRunDetail> {
    const runId = this.requireRunId(runIdRaw);
    const outcome = await this.core.stateStore.transaction((tx) => {
      const run = tx.taskRuns.get(runId);
      if (run === null) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '任务运行不存在', {
          retryable: false,
          details: { reason: 'task_run_not_found' },
        });
      }
      const items = tx.taskRunItems.listByRun(runId);
      // 终态重复取消保持幂等，直接返回当前详情。
      if (run.status !== 'queued' && run.status !== 'running') {
        return { detail: toDetail(run, items), abortKeys: [] as string[], changed: false };
      }
      const now = this.clock.wall_now_ms();
      const nextItems = items.map((item) => {
        // 未开始的 queued 项立即转 cancelled；running 项保持真实状态，等 abort 后 CaseService 收尾。
        if (item.status !== 'queued') return item;
        return {
          ...item,
          status: 'cancelled' as const,
          finish_reason: 'cancelled',
          error_code: 'CASE_CANCELLED',
          error_message: this.safeMessage('排队中已取消'),
          finished_at: now,
          duration_ms: 0,
        };
      });
      const nextRun = this.recomputeRun({ ...run, cancel_requested: true }, nextItems, now);
      tx.taskRuns.put(nextRun);
      for (const item of nextItems) {
        if (items.find((old) => old.item_index === item.item_index) !== item) tx.taskRunItems.put(item);
      }
      this.syncScheduleLastStatus(tx, nextRun);
      const abortKeys = items
        .filter((item) => item.status === 'running')
        .map((item) => taskItemKey(runId, item.item_index));
      return { detail: toDetail(nextRun, nextItems), abortKeys, changed: true };
    });
    if (!outcome.changed) return outcome.detail;
    // 先从内存队列移除该 run 的未开始项，再中止运行中的独立 AbortController。
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]?.run_id === runId) this.queue.splice(i, 1);
    }
    const aborted: Promise<void>[] = [];
    for (const key of outcome.abortKeys) {
      const active = this.activeItems.get(key);
      if (active !== undefined) {
        active.controller.abort(new Error('task_cancelled'));
        aborted.push(active.done);
      }
    }
    // 等待被中止的 CaseService 真正结束并把终态落库，返回最终详情，不伪造中间状态。
    if (aborted.length > 0) await Promise.allSettled(aborted);
    return this.getRun(runId);
  }

  // -------------------------------------------------------------------------
  // 计划：列表 / 保存 / 立即运行 / 到期执行
  // -------------------------------------------------------------------------

  async listSchedules(): Promise<TaskScheduleListResult> {
    return this.core.stateStore.transaction((tx) => {
      const records = tx.schedules.list();
      const names = this.definitionNames(tx, records);
      const views = [...records]
        .sort((a, b) => a.created_at - b.created_at || a.schedule_id.localeCompare(b.schedule_id))
        .map((record) => toScheduleView(record, this.sourceNameFor(record.source, names)));
      return { items: views, now_ms: this.clock.wall_now_ms() };
    });
  }

  async saveSchedule(updatedBy: string, body: Record<string, unknown>): Promise<ScheduleView> {
    this.assertWritable();
    if (!isPlainObject(body)) invalid('/', '请求体必须为对象');
    rejectUnknownKeys(body, ['schedule_id', 'name', 'description', 'enabled', 'rule', 'source'], '');
    let requestedId: string | null = null;
    if (body.schedule_id !== undefined) {
      if (
        typeof body.schedule_id !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(body.schedule_id)
      ) {
        invalid('/schedule_id', 'schedule_id 格式非法');
      }
      requestedId = body.schedule_id;
    }
    const parsedName = body.name === undefined ? null : this.parseScheduleNameInput(body.name);
    const parsedDescription =
      body.description === undefined ? null : this.parseScheduleDescriptionInput(body.description);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      invalid('/enabled', 'enabled 必须为布尔值');
    }
    const parsedEnabled = body.enabled === undefined ? null : (body.enabled as boolean);
    const parsedRule = body.rule === undefined ? null : this.parseRuleInput(body.rule, '/rule');
    const parsedSource = body.source === undefined ? null : this.parseSourceInput(body.source, '/source');
    const now = this.clock.wall_now_ms();
    const saved = await this.core.stateStore.transaction((tx) => {
      const existing = requestedId !== null ? tx.schedules.get(requestedId) : null;
      if (requestedId !== null && existing === null) {
        throw new AutomationError('ELEMENT_NOT_FOUND', '定时计划不存在', {
          retryable: false,
          details: { reason: 'schedule_not_found' },
        });
      }
      const creating = existing === null;
      if (creating && parsedRule === null) invalid('/rule', '新建计划必须提供 rule');
      if (creating && parsedSource === null) invalid('/source', '新建计划必须提供 source');
      const rule = parsedRule ?? existing!.rule;
      const source = parsedSource ?? existing!.source;
      // 保存前校验 source 存在性：preset 仅 smoke；definition 必须仍在用例库中。
      if (source.type === 'definition' && tx.caseDefinitions.get(source.definition_id) === null) {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例定义不存在或已被删除', {
          retryable: false,
          details: { reason: 'case_definition_not_found' },
        });
      }
      const rawName = parsedName ?? existing?.name ?? '未命名计划';
      const rawDescription = parsedDescription ?? existing?.description ?? '';
      const enabled = parsedEnabled ?? existing?.enabled ?? false;
      const ruleChanged =
        existing === null ||
        existing.rule.frequency !== rule.frequency ||
        existing.rule.hour !== rule.hour ||
        existing.rule.minute !== rule.minute;
      let nextRunAt = existing?.next_run_at ?? null;
      if (!enabled) {
        // 禁用计划不保留下次执行时间，ticker 不会选中它。
        nextRunAt = null;
      } else if (
        existing === null ||
        !existing.enabled ||
        ruleChanged ||
        nextRunAt === null ||
        nextRunAt <= now
      ) {
        // 新启用/改规则/已错过时从当前时刻重算，只取未来最近一次，不补跑过去触发。
        nextRunAt = nextScheduleOccurrence(rule, now);
      }
      // 启用且未改规则时保留仍有效的 next_run_at，避免仅改名字就跳过即将到期的执行。
      const record: ScheduleRecord = {
        schedule_id: existing?.schedule_id ?? requestedId ?? this.core.ids.next('sched'),
        name: this.safeName(rawName),
        description: this.safeDescription(rawDescription),
        enabled,
        rule: { frequency: rule.frequency, hour: rule.hour, minute: rule.minute },
        source: cloneSource(source),
        revision: existing === null ? 1 : existing.revision + 1,
        next_run_at: nextRunAt,
        last_run_at: existing?.last_run_at ?? null,
        last_run_id: existing?.last_run_id ?? null,
        last_status: existing?.last_status ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: Math.max(now, existing?.updated_at ?? now),
      };
      tx.schedules.put(record);
      return record;
    });
    await this.refreshNextDueFromDb();
    this.rearmTimer();
    this.core.logger.log('info', 'task_service.schedule_saved', {
      schedule_id: saved.schedule_id,
      revision: saved.revision,
      enabled: saved.enabled,
    });
    return this.getScheduleView(saved.schedule_id);
  }

  async deleteSchedule(
    updatedBy: string,
    body: Record<string, unknown>,
  ): Promise<{ schedule_id: string; removed: boolean }> {
    this.assertWritable();
    if (!isPlainObject(body)) invalid('/', '请求体必须为对象');
    rejectUnknownKeys(body, ['schedule_id', 'expected_revision'], '');
    const scheduleId = this.requireScheduleId(body.schedule_id);
    let expectedRevision: number | undefined;
    if (body.expected_revision !== undefined) {
      if (
        typeof body.expected_revision !== 'number' ||
        !Number.isInteger(body.expected_revision) ||
        body.expected_revision < 1
      ) {
        invalid('/expected_revision', 'expected_revision 必须为正整数');
      }
      expectedRevision = body.expected_revision;
    }
    const removed = await this.core.stateStore.transaction((tx) => {
      const existing = tx.schedules.get(scheduleId);
      if (existing === null) return false;
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new AutomationError('IDEMPOTENCY_CONFLICT', '定时计划已被其他操作修改，请重新加载后再删除', {
          retryable: false,
          details: { reason: 'revision_mismatch', current_revision: existing.revision },
        });
      }
      return tx.schedules.remove(scheduleId);
    });
    await this.refreshNextDueFromDb();
    this.rearmTimer();
    this.core.logger.log('info', 'task_service.schedule_deleted', {
      schedule_id: scheduleId,
      removed,
      updated_by: updatedBy.length > 0 ? updatedBy.slice(0, 96) : 'system',
    });
    return { schedule_id: scheduleId, removed };
  }

  async runScheduleNow(scheduleIdRaw: string): Promise<RunScheduleNowResult> {
    this.assertWritable();
    const scheduleId = this.requireScheduleId(scheduleIdRaw);
    const schedule = await this.core.stateStore.transaction((tx) => tx.schedules.get(scheduleId));
    if (schedule === null) {
      throw new AutomationError('ELEMENT_NOT_FOUND', '定时计划不存在', {
        retryable: false,
        details: { reason: 'schedule_not_found' },
      });
    }
    const principalId = `scheduler:${schedule.schedule_id}`;
    const targetIds = await this.resolveReadyTargets(principalId);
    if (targetIds.length === 0) {
      // 没有就绪设备时不创建空任务，也不更新 last_run_*，返回明确错误由调用方提示。
      throw new AutomationError('TARGET_NOT_FOUND', '当前没有可运行的就绪设备', {
        retryable: false,
        details: { reason: 'no_ready_targets' },
      });
    }
    const prepared = await this.prepareRunPlan({
      principalId,
      source: schedule.source,
      targetIds,
      customName: null,
      trigger: 'schedule',
      scheduleId: schedule.schedule_id,
      overlap: 'conflict',
    });
    const detail = await this.createRun(prepared);
    if (detail === null) {
      throw new AutomationError('IDEMPOTENCY_CONFLICT', '该计划的上一次运行仍在进行中', {
        retryable: false,
        details: { reason: 'schedule_run_in_progress' },
      });
    }
    const view = await this.getScheduleView(schedule.schedule_id);
    return { schedule: view, run: detail };
  }

  /**
   * 检查并触发所有已到期计划。可由 ticker 调用，也可显式传 nowMs 驱动测试；
   * 每次到期先推进 next_run_at 再创建 run，保证同一计划不重复触发、不补跑过去。
   */
  async runDueSchedules(nowMs?: number): Promise<void> {
    if (!this.started || this.disposing) return;
    const run = this.tickChain.then(() => this.doTick(nowMs));
    this.tickChain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  // -------------------------------------------------------------------------
  // 内部：定时 tick
  // -------------------------------------------------------------------------

  private async doTick(nowOverride?: number): Promise<void> {
    if (this.disposing) return;
    const now =
      typeof nowOverride === 'number' && Number.isFinite(nowOverride)
        ? nowOverride
        : this.clock.wall_now_ms();
    let schedules: ScheduleRecord[];
    try {
      schedules = await this.core.stateStore.transaction((tx) => tx.schedules.list());
    } catch (error) {
      this.logWarn('task_service.tick_store_failed', {
        code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
      });
      return;
    }
    const due = schedules
      .filter((s) => s.enabled && s.next_run_at !== null && s.next_run_at <= now)
      .sort(
        (a, b) => (a.next_run_at ?? 0) - (b.next_run_at ?? 0) || a.schedule_id.localeCompare(b.schedule_id),
      );
    for (const candidate of due) {
      if (this.disposing) break;
      // 认领事务：重读计划并把 next_run_at 推进到当前时刻之后；若该计划仍有 queued/running run 则跳过并顺延。
      const claimed = await this.core.stateStore.transaction((tx) => {
        const fresh = tx.schedules.get(candidate.schedule_id);
        if (fresh === null || !fresh.enabled || fresh.next_run_at === null || fresh.next_run_at > now) {
          return { kind: 'stale' as const };
        }
        const next = nextScheduleOccurrence(fresh.rule, now);
        tx.schedules.put({ ...fresh, next_run_at: next });
        if (tx.taskRuns.countActiveBySchedule(fresh.schedule_id) > 0) {
          return { kind: 'skipped' as const };
        }
        return { kind: 'trigger' as const, schedule: fresh };
      });
      if (claimed.kind === 'skipped') {
        this.core.logger.log('info', 'task_service.schedule_overlap_skipped', {
          schedule_id: candidate.schedule_id,
        });
        continue;
      }
      if (claimed.kind !== 'trigger') continue;
      try {
        const principalId = `scheduler:${claimed.schedule.schedule_id}`;
        const targetIds = await this.resolveReadyTargets(principalId);
        if (this.disposing) break;
        if (targetIds.length === 0) {
          this.logWarn('task_service.schedule_skipped_no_targets', {
            schedule_id: claimed.schedule.schedule_id,
          });
          continue;
        }
        const prepared = await this.prepareRunPlan({
          principalId,
          source: claimed.schedule.source,
          targetIds,
          customName: null,
          trigger: 'schedule',
          scheduleId: claimed.schedule.schedule_id,
          overlap: 'skip',
        });
        if (this.disposing) break;
        const detail = await this.createRun(prepared);
        if (detail === null) {
          this.core.logger.log('info', 'task_service.schedule_overlap_skipped', {
            schedule_id: claimed.schedule.schedule_id,
          });
        }
      } catch (error) {
        // 单个计划失败只记录安全错误码；next_run_at 已推进，不会在同一时刻反复重试。
        const auto = isAutomationError(error) ? error : toAutomationError(error, 'INTERNAL_ERROR');
        this.logWarn('task_service.schedule_trigger_failed', {
          schedule_id: claimed.schedule.schedule_id,
          code: auto.safe.code,
        });
      }
    }
    await this.refreshNextDueFromDb();
  }

  private async refreshNextDueFromDb(): Promise<void> {
    try {
      const schedules = await this.core.stateStore.transaction((tx) => tx.schedules.list());
      this.setNextDue(schedules);
    } catch (error) {
      this.logWarn('task_service.timer_refresh_failed', {
        code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
      });
    }
  }

  private setNextDue(schedules: readonly ScheduleRecord[]): void {
    let min: number | null = null;
    for (const schedule of schedules) {
      if (!schedule.enabled || schedule.next_run_at === null) continue;
      if (min === null || schedule.next_run_at < min) min = schedule.next_run_at;
    }
    this.nextDueAt = min;
  }

  private rearmTimer(): void {
    if (this.timer !== null) {
      this.timer.cancel();
      this.timer = null;
    }
    this.scheduleTick();
  }

  private scheduleTick(): void {
    if (!this.started || this.disposing || this.timer !== null) return;
    const now = this.clock.wall_now_ms();
    let delay = MAX_TICK_MS;
    if (this.nextDueAt !== null) {
      // 到最近到期时刻前不轮询数据库；最短 1s、最长 30s，避免高频计时器。
      delay = Math.max(MIN_TICK_MS, Math.min(MAX_TICK_MS, this.nextDueAt - now));
    }
    this.timer = this.core.clock.setTimeout(() => {
      this.timer = null;
      if (!this.started || this.disposing) return;
      const dueNow = this.nextDueAt !== null && this.clock.wall_now_ms() >= this.nextDueAt;
      if (!dueNow) {
        this.scheduleTick();
        return;
      }
      void this.runDueSchedules()
        .catch((error: unknown) => {
          this.logWarn('task_service.tick_failed', {
            code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
          });
        })
        .finally(() => {
          this.scheduleTick();
        });
    }, delay);
  }

  // -------------------------------------------------------------------------
  // 内部：创建 run 与队列 worker
  // -------------------------------------------------------------------------

  private async createRun(prepared: PreparedRun): Promise<TaskRunDetail | null> {
    if (this.disposing) return null;
    const now = this.clock.wall_now_ms();
    const runId = this.core.ids.next('task');
    const runRecord: TaskRunRecord = {
      run_id: runId,
      name: prepared.name,
      source: cloneSource(prepared.source),
      source_name: prepared.sourceName,
      trigger: prepared.trigger,
      schedule_id: prepared.scheduleId,
      status: 'queued',
      total_items: prepared.targetIds.length,
      passed_items: 0,
      failed_items: 0,
      cancelled_items: 0,
      running_items: 0,
      queued_items: prepared.targetIds.length,
      progress: 0,
      created_at: now,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      cancel_requested: false,
      principal_id: prepared.principalId,
    };
    const itemRecords: TaskRunItemRecord[] = prepared.targets.map((target, index) => ({
      run_id: runId,
      item_index: index,
      target_id: target.target_id,
      target_name: this.safeName(target.display_name ?? target.target_id),
      target_kind: target.kind,
      target_transport: target.transport,
      status: 'queued',
      progress: 0,
      step_index: 0,
      step_total: prepared.stepTotal,
      case_id: null,
      finish_reason: null,
      error_code: null,
      error_message: null,
      created_at: now,
      started_at: null,
      finished_at: null,
      duration_ms: null,
    }));
    const created = await this.core.stateStore.transaction((tx) => {
      if (prepared.scheduleId !== null) {
        const schedule = tx.schedules.get(prepared.scheduleId);
        if (schedule === null) {
          throw new AutomationError('ELEMENT_NOT_FOUND', '定时计划不存在', {
            retryable: false,
            details: { reason: 'schedule_not_found' },
          });
        }
        if (prepared.overlap === 'skip') {
          // 到期 tick 与人工操作竞态时：计划被禁用/改了来源就放弃本次自动运行。
          if (!schedule.enabled || !sameSource(schedule.source, prepared.source)) return null;
        }
        if (prepared.overlap !== 'none' && tx.taskRuns.countActiveBySchedule(prepared.scheduleId) > 0) {
          if (prepared.overlap === 'skip') return null;
          throw new AutomationError('IDEMPOTENCY_CONFLICT', '该计划的上一次运行仍在进行中', {
            retryable: false,
            details: { reason: 'schedule_run_in_progress' },
          });
        }
      }
      tx.taskRuns.insert(runRecord);
      for (const item of itemRecords) tx.taskRunItems.insert(item);
      if (prepared.scheduleId !== null) {
        const schedule = tx.schedules.get(prepared.scheduleId);
        if (schedule !== null) {
          // 与 run 创建同事务记录 last_run_*，避免崩溃后出现“run 存在但计划未记录”的割裂。
          tx.schedules.put({
            ...schedule,
            last_run_at: now,
            last_run_id: runId,
            last_status: runRecord.status,
          });
        }
      }
      return { run: runRecord, items: itemRecords };
    });
    if (created === null) return null;
    for (const item of created.items) {
      this.queue.push({ run_id: runId, item_index: item.item_index });
    }
    // 仅入队并唤醒 worker，HTTP 调用立即返回 queued 快照，不等待真实用例执行。
    this.kick();
    return toDetail(created.run, created.items);
  }

  private kick(): void {
    if (this.disposing || this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    if (this.disposing) return;
    while (this.activeItems.size < this.concurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) break;
      this.launchItem(next.run_id, next.item_index);
    }
  }

  private launchItem(runId: string, itemIndex: number): void {
    const key = taskItemKey(runId, itemIndex);
    if (this.activeItems.has(key)) return;
    const controller = new AbortController();
    const entry: ActiveTaskItem = {
      controller,
      done: Promise.resolve(),
    };
    // 先登记 activeItems，保证 drain 的并发计数同步生效；用例执行异步启动不阻塞提交请求。
    this.activeItems.set(key, entry);
    entry.done = this.executeItem(runId, itemIndex, controller)
      .catch((error: unknown) => {
        this.logWarn('task_service.item_worker_failed', {
          run_id: runId,
          item_index: itemIndex,
          code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
        });
      })
      .finally(() => {
        this.activeItems.delete(key);
        this.kick();
      });
  }

  private async executeItem(runId: string, itemIndex: number, controller: AbortController): Promise<void> {
    let plan: { kind: 'skip' } | { kind: 'run'; dsl: Record<string, unknown>; principalId: string };
    try {
      plan = await this.core.stateStore.transaction((tx) => {
        if (this.disposing) return { kind: 'skip' as const };
        const run = tx.taskRuns.get(runId);
        if (run === null) return { kind: 'skip' as const };
        const items = tx.taskRunItems.listByRun(runId);
        const item = items.find((candidate) => candidate.item_index === itemIndex);
        // 已取消/已完成或不在可运行状态（重复 worker、取消竞态）的明细直接跳过，避免伪造执行。
        if (
          item === undefined ||
          item.status !== 'queued' ||
          run.cancel_requested ||
          (run.status !== 'queued' && run.status !== 'running')
        ) {
          return { kind: 'skip' as const };
        }
        let dsl: Record<string, unknown>;
        if (run.source.type === 'preset') {
          dsl = buildSmokeDsl(item.target_id);
        } else {
          const definition = tx.caseDefinitions.get(run.source.definition_id);
          if (definition === null) {
            throw new AutomationError('EVIDENCE_NOT_FOUND', '用例定义不存在或已被删除', {
              retryable: false,
              details: { reason: 'case_definition_not_found' },
            });
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(definition.dsl_json) as unknown;
          } catch {
            parsed = null;
          }
          if (!isPlainObject(parsed)) {
            throw new AutomationError('CASE_INVALID', '用例定义内容损坏', {
              retryable: false,
              details: { reason: 'case_definition_invalid' },
            });
          }
          // 每个目标使用独立 DSL 副本，只覆盖 target，其它步骤/证据配置保持原文不变。
          dsl = { ...parsed, target: item.target_id };
        }
        const now = this.clock.wall_now_ms();
        const nextItem: TaskRunItemRecord = {
          ...item,
          status: 'running',
          started_at: now,
          finished_at: null,
          duration_ms: null,
          progress: 0,
          step_index: 0,
          case_id: null,
          finish_reason: null,
          error_code: null,
          error_message: null,
        };
        tx.taskRunItems.put(nextItem);
        const nextRun = this.recomputeRun(
          { ...run, started_at: run.started_at ?? now },
          items.map((candidate) => (candidate.item_index === itemIndex ? nextItem : candidate)),
          now,
        );
        tx.taskRuns.put(nextRun);
        this.syncScheduleLastStatus(tx, nextRun);
        return { kind: 'run' as const, dsl, principalId: run.principal_id };
      });
    } catch (error) {
      // 分发前失败（例如排队期间用例定义被删除）：把这条 queued 明细收尾为 failed 并重算 run。
      await this.finishItem(runId, itemIndex, {
        result: null,
        failure: error,
        aborted: controller.signal.aborted,
      });
      return;
    }
    if (plan.kind === 'skip') return;
    let result: CaseResult | null = null;
    let failure: unknown = null;
    let pendingProgress: Promise<void> = Promise.resolve();
    try {
      // 步骤级进度来自 CaseService 的真实回调：串联写入避免并发乱序，并在收尾前等待落库；
      // 持久化瞬时失败只记录告警，不反向打断真实执行/证据。
      const onProgress = (event: CaseProgressEvent): void => {
        pendingProgress = pendingProgress
          .then(() => this.recordItemProgress(runId, itemIndex, event))
          .catch((error: unknown) => {
            this.logWarn('task_service.progress_write_failed', {
              run_id: runId,
              item_index: itemIndex,
              code: toAutomationError(error, 'INTERNAL_ERROR').safe.code,
            });
          });
      };
      result = await this.cases.run(plan.principalId, { case: plan.dsl }, controller.signal, onProgress);
      await pendingProgress;
    } catch (error) {
      await pendingProgress;
      failure = error;
    }
    await this.finishItem(runId, itemIndex, {
      result,
      failure,
      aborted: controller.signal.aborted,
    });
  }

  /** 把 CaseService 已确认的真实步骤事件增量落库，并同步 run 的均值进度。 */
  private async recordItemProgress(
    runId: string,
    itemIndex: number,
    event: CaseProgressEvent,
  ): Promise<void> {
    // 关闭过程不再接受新进度；队列中的终止收尾由 dispose/finishItem 统一写入。
    if (this.disposing) return;
    await this.core.stateStore.transaction((tx) => {
      const run = tx.taskRuns.get(runId);
      if (run === null || run.cancel_requested) return;
      if (run.status !== 'running' && run.status !== 'queued') return;
      const items = tx.taskRunItems.listByRun(runId);
      const index = items.findIndex((candidate) => candidate.item_index === itemIndex);
      if (index < 0) return;
      const item = items[index]!;
      if (item.status !== 'running') return;
      const total = event.step_total > 0 ? event.step_total : item.step_total;
      // active_step 表示当前执行到的步骤（1-based）；步骤完成回调没有活动步骤，
      // 此时显示已完成步骤数。进度按已完成步骤严格计算并封顶 99，终态才置 100。
      const stepIndex =
        event.active_step !== null
          ? Math.max(1, Math.min(total, event.active_step))
          : Math.min(total, Math.max(0, event.completed_steps));
      const completedProgress =
        total > 0 ? Math.min(99, Math.floor((Math.max(0, event.completed_steps) / total) * 100)) : 0;
      const nextProgress = Math.max(item.progress, completedProgress);
      if (
        item.case_id === event.case_id &&
        item.step_index === stepIndex &&
        item.step_total === total &&
        item.progress === nextProgress
      ) {
        return;
      }
      const nextItem: TaskRunItemRecord = {
        ...item,
        case_id: event.case_id,
        step_index: stepIndex,
        step_total: total,
        progress: nextProgress,
      };
      const now = this.clock.wall_now_ms();
      const nextRun = this.recomputeRun(
        run,
        items.map((candidate) => (candidate.item_index === itemIndex ? nextItem : candidate)),
        now,
      );
      tx.taskRunItems.put(nextItem);
      tx.taskRuns.put(nextRun);
      this.syncScheduleLastStatus(tx, nextRun);
    });
  }

  private async finishItem(runId: string, itemIndex: number, outcome: FinishOutcome): Promise<void> {
    await this.core.stateStore.transaction((tx) => {
      const run = tx.taskRuns.get(runId);
      if (run === null) return;
      const items = tx.taskRunItems.listByRun(runId);
      const item = items.find((candidate) => candidate.item_index === itemIndex);
      if (item === undefined) return;
      if (item.status !== 'running') {
        // 仅允许“分发前失败”把 queued 收尾为 failed；已终态/被取消的项绝不二次覆盖。
        if (item.status !== 'queued' || outcome.result !== null || outcome.aborted) return;
      }
      const now = this.clock.wall_now_ms();
      let nextItem: TaskRunItemRecord;
      if (outcome.result !== null) {
        const result = outcome.result;
        const executedSteps = result.steps.filter((step) => step.status !== 'not_run').length;
        const stepTotal = result.step_count > 0 ? result.step_count : item.step_total;
        const error = result.error ?? null;
        // CaseService 在“尚未进入步骤循环就被调用方 abort”（attach/lease 启动阶段）时会返回
        // failed/startup_failed + error.code=CANCELLED 而不是 cancelled；这是取消竞态，不是真实
        // 失败。取消已请求/控制器已中止且错误码属于取消时，统一映射为 cancelled，避免“用户
        // 点了取消但任务显示失败”。真实步骤失败的错误码不是取消码，仍保持 failed。
        const cancelledByCaller =
          result.status === 'failed' &&
          (outcome.aborted || run.cancel_requested) &&
          (error?.code === 'CANCELLED' || error?.code === 'CASE_CANCELLED');
        const effectiveStatus = cancelledByCaller ? 'cancelled' : result.status;
        nextItem = {
          ...item,
          status: effectiveStatus,
          // 当前无步骤级回调时，只有终端结果能确认完成；终端项置 100 由真实结果驱动，不按时间伪造。
          progress: 100,
          step_index: Math.max(0, Math.min(stepTotal, executedSteps)),
          step_total: stepTotal,
          case_id: result.case_id,
          finish_reason: cancelledByCaller
            ? 'cancelled'
            : truncateChars(result.finish_reason, FINISH_REASON_MAX_CHARS),
          error_code:
            truncateChars(
              (cancelledByCaller ? 'CASE_CANCELLED' : error?.code) ??
                (effectiveStatus === 'failed'
                  ? 'CASE_FAILED'
                  : effectiveStatus === 'cancelled'
                    ? 'CASE_CANCELLED'
                    : ''),
              FINISH_REASON_MAX_CHARS,
            ) || null,
          error_message: cancelledByCaller
            ? this.safeMessage('用例已取消')
            : error !== null
              ? this.safeMessage(error.message)
              : effectiveStatus === 'cancelled'
                ? this.safeMessage('用例已取消')
                : effectiveStatus === 'failed'
                  ? this.safeMessage('用例执行失败')
                  : null,
          started_at: item.started_at ?? now,
          finished_at: now,
          duration_ms: Math.max(0, now - (item.started_at ?? now)),
        };
      } else {
        const auto = isAutomationError(outcome.failure)
          ? outcome.failure
          : toAutomationError(outcome.failure, 'CASE_FAILED');
        const cancelled =
          outcome.aborted || auto.safe.code === 'CANCELLED' || auto.safe.code === 'CASE_CANCELLED';
        nextItem = {
          ...item,
          status: cancelled ? 'cancelled' : 'failed',
          progress: 100,
          started_at: item.started_at ?? now,
          finished_at: now,
          duration_ms: Math.max(0, now - (item.started_at ?? now)),
          step_index: 0,
          finish_reason: cancelled ? 'cancelled' : 'startup_failed',
          error_code: cancelled ? 'CASE_CANCELLED' : truncateChars(auto.safe.code, FINISH_REASON_MAX_CHARS),
          error_message: this.safeMessage(cancelled ? '用例已取消' : auto.safe.message),
        };
      }
      tx.taskRunItems.put(nextItem);
      const nextRun = this.recomputeRun(
        run,
        items.map((candidate) => (candidate.item_index === itemIndex ? nextItem : candidate)),
        now,
      );
      tx.taskRuns.put(nextRun);
      this.syncScheduleLastStatus(tx, nextRun);
    });
  }

  /**
   * 由明细真实状态重算 run 计数/进度/终态：
   * - 仍有 queued/running 项：run 保持 queued（未开始过）或 running；
   * - 全部结束时终态优先级：failed（任一 failed）> cancelled（曾请求取消或存在 cancelled 项）> completed。
   *   failed 优先保证取消并发时已经发生的失败不会被“已取消”掩盖。
   */
  private recomputeRun(run: TaskRunRecord, items: readonly TaskRunItemRecord[], now: number): TaskRunRecord {
    let passed = 0;
    let failed = 0;
    let cancelled = 0;
    let running = 0;
    let queued = 0;
    let skipped = 0;
    let progressSum = 0;
    for (const item of items) {
      progressSum += item.progress;
      switch (item.status) {
        case 'passed':
          passed += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        case 'cancelled':
          cancelled += 1;
          break;
        case 'running':
          running += 1;
          break;
        case 'queued':
          queued += 1;
          break;
        case 'skipped':
          skipped += 1;
          break;
      }
    }
    const total = items.length;
    const active = running + queued;
    let status: TaskRunRecord['status'];
    if (active > 0) {
      status = run.started_at !== null ? 'running' : 'queued';
    } else if (failed > 0) {
      status = 'failed';
    } else if (run.cancel_requested || cancelled > 0) {
      status = 'cancelled';
    } else if (passed === total - skipped) {
      status = 'completed';
    } else {
      status = 'failed';
    }
    const terminal = active === 0;
    const finishedAt = terminal ? (run.finished_at ?? now) : null;
    const duration =
      terminal && finishedAt !== null ? Math.max(0, finishedAt - (run.started_at ?? run.created_at)) : null;
    return {
      ...run,
      total_items: total,
      passed_items: passed,
      failed_items: failed,
      cancelled_items: cancelled,
      running_items: running,
      queued_items: queued,
      progress: total > 0 ? Math.round(progressSum / total) : 0,
      status,
      finished_at: finishedAt,
      duration_ms: duration,
    };
  }

  /** run 进入新状态（含终态）时，若它仍是计划最近一次运行，则同步 last_status。 */
  private syncScheduleLastStatus(tx: StateStoreTx, run: TaskRunRecord): void {
    if (run.schedule_id === null) return;
    const schedule = tx.schedules.get(run.schedule_id);
    if (schedule === null || schedule.last_run_id !== run.run_id) return;
    if (schedule.last_status === run.status) return;
    // 只更新最近运行状态，不改 revision/updated_at（它们是用户编辑版本语义）。
    tx.schedules.put({ ...schedule, last_status: run.status });
  }

  // -------------------------------------------------------------------------
  // 内部：输入校验与计划解析
  // -------------------------------------------------------------------------

  private assertWritable(): void {
    if (this.disposing) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '任务服务正在关闭，不能提交新任务', {
        retryable: true,
        details: { reason: 'task_service_disposing' },
      });
    }
    if (!this.started) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '任务服务尚未启动', {
        retryable: true,
        details: { reason: 'task_service_not_started' },
      });
    }
  }

  private safeName(value: string, maxChars = TASK_NAME_MAX_CHARS): string {
    // 名称可能来自用户输入/设备元数据/用例库，统一先脱敏再按字符上限安全截断。
    const redacted = this.core.redactor.redactText(value).text;
    const truncated = truncateChars(redacted.trim().length > 0 ? redacted.trim() : redacted, maxChars);
    return truncated.length > 0 ? truncated : '未命名';
  }

  private safeDescription(value: string): string {
    const redacted = this.core.redactor.redactText(value).text.trim();
    return truncateChars(redacted, SCHEDULE_DESCRIPTION_MAX_CHARS);
  }

  private safeMessage(value: string): string {
    // 错误信息只保存脱敏后安全文本，并按 DDL 的 512 UTF-8 字节上限截断。
    return truncateUtf8(this.core.redactor.redactText(value).text, ERROR_MESSAGE_MAX_BYTES);
  }

  private parseTargetIds(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TARGETS) {
      invalid('/target_ids', `target_ids 必须为 1..${MAX_TARGETS} 项字符串数组`);
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const value: unknown = raw[i];
      if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
        invalid(`/target_ids/${i}`, 'target_id 必须为 1..128 字符字符串');
      }
      // 去重同时保留首次出现顺序，保证 items 顺序与调用方提交一致。
      if (seen.has(value)) continue;
      seen.add(value);
      ids.push(value);
    }
    return ids;
  }

  private parseTaskName(raw: unknown): string {
    if (typeof raw !== 'string') invalid('/name', 'name 必须为字符串');
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > TASK_NAME_MAX_CHARS) {
      invalid('/name', `name 长度必须为 1..${TASK_NAME_MAX_CHARS} 个字符`);
    }
    return this.safeName(trimmed);
  }

  private parseScheduleNameInput(raw: unknown): string {
    if (typeof raw !== 'string') invalid('/name', 'name 必须为字符串');
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > TASK_NAME_MAX_CHARS) {
      invalid('/name', `name 长度必须为 1..${TASK_NAME_MAX_CHARS} 个字符`);
    }
    return trimmed;
  }

  private parseScheduleDescriptionInput(raw: unknown): string {
    if (typeof raw !== 'string') invalid('/description', 'description 必须为字符串');
    const trimmed = raw.trim();
    if (trimmed.length > SCHEDULE_DESCRIPTION_MAX_CHARS) {
      invalid('/description', `description 不能超过 ${SCHEDULE_DESCRIPTION_MAX_CHARS} 个字符`);
    }
    return trimmed;
  }

  private parseRunSource(body: Record<string, unknown>): TaskSource {
    const hasPreset = body.preset !== undefined;
    const hasDefinition = body.definition_id !== undefined;
    if (hasPreset && hasDefinition) {
      invalid('/definition_id', 'preset 与 definition_id 不能同时提供', 'source_conflict');
    }
    if (hasDefinition) {
      return {
        type: 'definition',
        definition_id: this.requireDefinitionId(body.definition_id, '/definition_id'),
      };
    }
    if (hasPreset) {
      if (body.preset !== PRESET_SMOKE) invalid('/preset', 'preset 仅支持 smoke');
      return { type: 'preset', preset: PRESET_SMOKE };
    }
    // 两者都缺省时按约定默认 preset smoke；都提供时已在上方明确拒绝。
    return { type: 'preset', preset: PRESET_SMOKE };
  }

  private requireDefinitionId(raw: unknown, pointer: string): string {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw)) {
      invalid(pointer, 'definition_id 格式非法');
    }
    return raw;
  }

  private requireRunId(raw: unknown): string {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(raw)) {
      invalid('/run_id', 'run_id 格式非法');
    }
    return raw;
  }

  private requireScheduleId(raw: unknown): string {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(raw)) {
      invalid('/schedule_id', 'schedule_id 格式非法');
    }
    return raw;
  }

  private parseRuleInput(raw: unknown, pointer: string): ScheduleRule {
    if (!isPlainObject(raw)) invalid(pointer, 'rule 必须为对象');
    rejectUnknownKeys(raw, ['frequency', 'hour', 'minute'], pointer);
    if (raw.frequency !== 'daily' && raw.frequency !== 'weekdays') {
      invalid(`${pointer}/frequency`, 'frequency 必须为 daily 或 weekdays');
    }
    const hour = raw.hour;
    if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      invalid(`${pointer}/hour`, 'hour 必须为 0..23 的整数');
    }
    const minute = raw.minute;
    if (typeof minute !== 'number' || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      invalid(`${pointer}/minute`, 'minute 必须为 0..59 的整数');
    }
    return { frequency: raw.frequency, hour, minute };
  }

  private parseSourceInput(raw: unknown, pointer: string): TaskSource {
    if (!isPlainObject(raw)) invalid(pointer, 'source 必须为对象');
    if (raw.type === 'preset') {
      rejectUnknownKeys(raw, ['type', 'preset'], pointer);
      if (raw.preset !== PRESET_SMOKE) invalid(`${pointer}/preset`, 'preset 仅支持 smoke');
      return { type: 'preset', preset: PRESET_SMOKE };
    }
    if (raw.type === 'definition') {
      rejectUnknownKeys(raw, ['type', 'definition_id'], pointer);
      return {
        type: 'definition',
        definition_id: this.requireDefinitionId(raw.definition_id, `${pointer}/definition_id`),
      };
    }
    invalid(`${pointer}/type`, "source.type 必须为 'preset' 或 'definition'");
  }

  /**
   * 解析来源、目标与 DSL 模板并校验一次：返回创建 run 所需的不可变计划。
   * 此时不写库；真正的 run/items/schedule last_* 写入在 createRun 的单个事务完成。
   */
  private async prepareRunPlan(submission: RunSubmission): Promise<PreparedRun> {
    const targets: TargetDescriptor[] = [];
    for (const targetId of submission.targetIds) {
      const target = this.core.targets.get(targetId);
      if (target === undefined) {
        throw new AutomationError('TARGET_NOT_FOUND', '未找到目标', {
          retryable: false,
          details: { reason: 'target_not_found', target_id: targetId },
        });
      }
      targets.push(target);
    }
    let sourceName: string;
    let baseDsl: Record<string, unknown> | null = null;
    if (submission.source.type === 'preset') {
      sourceName = PRESET_SOURCE_NAME;
    } else {
      const definitionId = submission.source.definition_id;
      const definition = await this.core.stateStore.transaction((tx) => tx.caseDefinitions.get(definitionId));
      if (definition === null) {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例定义不存在或已被删除', {
          retryable: false,
          details: { reason: 'case_definition_not_found' },
        });
      }
      sourceName = this.safeName(definition.name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(definition.dsl_json) as unknown;
      } catch {
        parsed = null;
      }
      if (!isPlainObject(parsed)) {
        throw new AutomationError('CASE_INVALID', '用例定义内容损坏', {
          retryable: false,
          details: { reason: 'case_definition_invalid' },
        });
      }
      baseDsl = parsed;
    }
    const firstTarget = submission.targetIds[0]!;
    const validationDsl =
      submission.source.type === 'preset'
        ? buildSmokeDsl(firstTarget)
        : { ...(baseDsl as Record<string, unknown>), target: firstTarget };
    // 完整 DSL 校验在这里先失败早返回；CaseService.run 仍会在每个明细真正执行前再校验并走租约/证据。
    const normalized = validateCaseDefinition(validationDsl, {
      expectedConfig: { static_quiet_ms: this.core.config.frame.static_quiet_ms },
    });
    const stepTotal = normalized.steps.length;
    const defaultName = `${sourceName} · ${submission.targetIds.length} 台`;
    const name = this.safeName(submission.customName ?? defaultName);
    return {
      principalId: submission.principalId,
      source: cloneSource(submission.source),
      sourceName,
      name,
      trigger: submission.trigger,
      scheduleId: submission.scheduleId,
      overlap: submission.overlap,
      targetIds: [...submission.targetIds],
      targets,
      stepTotal,
    };
  }

  /** 刷新发现并返回当前就绪目标；刷新失败时保留已有发现结果，不因探测异常阻塞人工运行。 */
  private async resolveReadyTargets(principalId: string): Promise<string[]> {
    try {
      await this.core.refreshDiscovery(principalId, 5_000);
    } catch {
      // 刷新失败时退回 core.targets 中上次成功的发现结果；仍无就绪目标会由调用方明确拒绝。
    }
    return [...this.core.targets.values()]
      .filter((target) => target.status === 'ready')
      .map((target) => target.target_id)
      .sort((a, b) => a.localeCompare(b));
  }

  private definitionNames(tx: StateStoreTx, records: readonly ScheduleRecord[]): Map<string, string> {
    const names = new Map<string, string>();
    for (const record of records) {
      if (record.source.type !== 'definition') continue;
      const id = record.source.definition_id;
      if (names.has(id)) continue;
      const definition = tx.caseDefinitions.get(id);
      if (definition !== null) names.set(id, this.safeName(definition.name));
    }
    return names;
  }

  private sourceNameFor(source: TaskSource, names: Map<string, string>): string | null {
    return source.type === 'preset' ? PRESET_SOURCE_NAME : (names.get(source.definition_id) ?? null);
  }

  private async getScheduleView(scheduleId: string): Promise<ScheduleView> {
    const view = await this.core.stateStore.transaction((tx) => {
      const record = tx.schedules.get(scheduleId);
      if (record === null) return null;
      const names = this.definitionNames(tx, [record]);
      return toScheduleView(record, this.sourceNameFor(record.source, names));
    });
    if (view === null) {
      throw new AutomationError('ELEMENT_NOT_FOUND', '定时计划不存在', {
        retryable: false,
        details: { reason: 'schedule_not_found' },
      });
    }
    return view;
  }

  private logWarn(event: string, fields: Record<string, string | number | boolean | null>): void {
    this.core.logger.log('warn', event, fields);
  }

  private get clock(): RuntimeCore['clock'] {
    return this.core.clock;
  }
}

function taskItemKey(runId: string, itemIndex: number): string {
  return `${runId}:${String(itemIndex)}`;
}
