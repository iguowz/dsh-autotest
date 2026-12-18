import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutomationError } from '../../src/contracts/errors.js';
import type {
  ScheduleView,
  TaskRunDetail,
  TaskRunItemRecord,
  TaskRunRecord,
} from '../../src/contracts/types.js';
import type { ExplorerConnContext } from '../../src/optional/explorer/explorer-service.js';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../../src/optional/explorer/http-host.js';
import { TaskService, nextScheduleOccurrence } from '../../src/optional/explorer/task-service.js';
import { SqliteStateStore } from '../../src/infrastructure/storage/sqlite-state-store.js';
import { MIGRATIONS } from '../../src/infrastructure/storage/migrations.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';
import type { FakeAdapterOptions } from '../support/fakes.js';

const BASE_CONFIG = {
  features: { target_explorer_ui: true },
  session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
};

async function newHarness(adapter?: FakeAdapterOptions): Promise<Harness> {
  return createTestHarness({
    ...(adapter !== undefined ? { adapter } : {}),
    config: BASE_CONFIG,
  });
}

function conn(id = 'conn-tasks', principal = 'task-user'): ExplorerConnContext {
  return { signal: new AbortController().signal, principal: { id: principal }, connection_id: id };
}

/** 与既有工作台测试相同的驱动方式：只推进假时钟，不等待真实时间。 */
async function drive<T>(harness: Harness, promise: Promise<T>, maxSteps = 200): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

async function pollUntil<T>(
  harness: Harness,
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  advanceMs: number,
  maxSteps: number,
): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < maxSteps; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    last = await read();
    if (predicate(last)) return last;
    // 需要真实用例推进（等待稳定/指标时长）时推进假时钟；只观察队列时传 0 保持挂起。
    if (advanceMs > 0) harness.clock.advance(advanceMs);
  }
  throw new Error(`pollUntil timed out; last=${JSON.stringify(last)}`);
}

function isTerminal(run: TaskRunDetail): boolean {
  return run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
}

async function waitForRun(
  harness: Harness,
  ctx: ExplorerConnContext,
  runId: string,
  predicate: (run: TaskRunDetail) => boolean,
  advanceMs = 100,
  maxSteps = 320,
): Promise<TaskRunDetail> {
  const explorer = harness.engine.explorer!;
  return pollUntil(harness, () => explorer.getTask({ run_id: runId }, ctx), predicate, advanceMs, maxSteps);
}

async function expectCode(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<AutomationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    const auto = error as AutomationError;
    expect(auto.safe.code).toBe(code);
    if (reason !== undefined) expect(auto.safe.details?.reason).toBe(reason);
    return auto;
  }
  throw new Error(`expected ${code} but promise resolved`);
}

async function discover(h: Harness, ctx: ExplorerConnContext): Promise<void> {
  await drive(h, h.engine.explorer!.listTargets({ refresh: true }, ctx));
}

describe('AutoTest 真实任务运行与定时计划（migration v4 + TaskService）', () => {
  it('preset smoke 真实执行：queued 立即返回，CaseService 产出 passed、证据与 case 索引', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      const metricsBefore = h.adapter.metricsCalls;
      const capturesBefore = h.adapter.captureRequests.length;

      const submitted = await drive(h, explorer.runTask({ target_ids: ['android-fake-1'] }, ctx));
      // 提交请求只返回 queued 快照，不阻塞等待真实执行。
      expect(submitted.status).toBe('queued');
      expect(submitted.trigger).toBe('manual');
      expect(submitted.schedule_id).toBeNull();
      expect(submitted.source).toEqual({ type: 'preset', preset: 'smoke' });
      expect(submitted.source_name).toBe('快速巡检');
      expect(submitted.name).toBe('快速巡检 · 1 台');
      expect(submitted.total_items).toBe(1);
      expect(submitted.passed_items).toBe(0);
      expect(submitted.failed_items).toBe(0);
      expect(submitted.cancelled_items).toBe(0);
      expect(submitted.running_items).toBe(0);
      expect(submitted.queued_items).toBe(1);
      expect(submitted.progress).toBe(0);
      expect(submitted.started_at).toBeNull();
      expect(submitted.finished_at).toBeNull();
      expect(submitted.duration_ms).toBeNull();
      expect(submitted.items).toHaveLength(1);
      expect(submitted.items[0]).toMatchObject({
        item_index: 0,
        target_id: 'android-fake-1',
        target_name: 'Fake target',
        target_kind: 'android',
        target_transport: 'adb',
        status: 'queued',
        progress: 0,
        step_index: 0,
        step_total: 2,
        case_id: null,
        finish_reason: null,
        error_code: null,
        error_message: null,
        started_at: null,
        finished_at: null,
        duration_ms: null,
      });

      const done = await waitForRun(h, ctx, submitted.run_id, isTerminal);
      expect(done.status).toBe('completed');
      expect(done.passed_items).toBe(1);
      expect(done.failed_items).toBe(0);
      expect(done.cancelled_items).toBe(0);
      expect(done.running_items).toBe(0);
      expect(done.queued_items).toBe(0);
      expect(done.progress).toBe(100);
      expect(done.started_at).not.toBeNull();
      expect(done.finished_at).not.toBeNull();
      expect(done.finished_at!).toBeGreaterThanOrEqual(done.started_at!);
      expect(done.duration_ms).toBe(done.finished_at! - done.started_at!);
      const item = done.items[0]!;
      expect(item.status).toBe('passed');
      expect(item.progress).toBe(100);
      expect(item.step_index).toBe(2);
      expect(item.step_total).toBe(2);
      expect(item.case_id).toMatch(/^case-/);
      expect(item.finish_reason).toBe('completed');
      expect(item.error_code).toBeNull();
      expect(item.error_message).toBeNull();
      expect(item.started_at).not.toBeNull();
      expect(item.finished_at).not.toBeNull();
      expect(item.duration_ms).toBe(item.finished_at! - item.started_at!);

      // 真实步骤确实驱动了适配器（metrics 调用与静态帧捕获），不是按时间伪造的成功。
      expect(h.adapter.metricsCalls).toBeGreaterThan(metricsBefore);
      expect(h.adapter.captureRequests.length).toBeGreaterThan(capturesBefore);
      const caseRow = await h.stateStore.getCase!(item.case_id!);
      expect(caseRow).not.toBeNull();
      expect(caseRow?.status).toBe('passed');
      expect(caseRow?.principal_id).toBe('explorer:task-user');
      expect(caseRow?.target_id).toBe('android-fake-1');
      expect(caseRow?.steps_total).toBe(2);
      const evidence = await explorer.getEvidence({ case_id: item.case_id! }, ctx);
      expect(evidence.complete).toBe(true);
      expect(Array.isArray(evidence.steps)).toBe(true);
      const steps = evidence.steps as Array<{ action: string; status: string }>;
      expect(steps.map((step) => [step.action, step.status])).toEqual([
        ['wait_stable', 'passed'],
        ['metrics', 'passed'],
      ]);
    } finally {
      await h.close();
    }
  });

  it('用例库定义运行：仅覆盖 target，保留其他字段并把真实步骤结果映射到明细', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      const savedDef = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '用例库断言',
              target: 'original-target',
              timeout_ms: 8_000,
              evidence: { screenshots: 'on_failure', structures: 'on_failure' },
              steps: [
                { action: 'wait_stable', quiet_ms: 100, timeout_ms: 3_000 },
                {
                  action: 'assert',
                  that: 'element_exists',
                  by: { type: 'id', value: 'btn_login' },
                },
              ],
            },
          },
          ctx,
        ),
      );
      const definitionId = savedDef.item.definition_id;
      const submitted = await drive(
        h,
        explorer.runTask({ target_ids: ['android-fake-1'], definition_id: definitionId }, ctx),
      );
      expect(submitted.source).toEqual({ type: 'definition', definition_id: definitionId });
      expect(submitted.source_name).toBe('用例库断言');
      expect(submitted.name).toBe('用例库断言 · 1 台');
      expect(submitted.items[0]?.step_total).toBe(2);
      const done = await waitForRun(h, ctx, submitted.run_id, isTerminal);
      expect(done.status).toBe('completed');
      expect(done.items[0]).toMatchObject({
        status: 'passed',
        progress: 100,
        step_index: 2,
        step_total: 2,
        finish_reason: 'completed',
      });
      const caseId = done.items[0]!.case_id!;
      expect(caseId).toMatch(/^case-/);
      const caseRow = await h.stateStore.getCase!(caseId);
      // 原定义 target 为 original-target；执行记录必须是覆盖后的真实目标，证明覆盖生效。
      expect(caseRow?.target_id).toBe('android-fake-1');
      expect(caseRow?.status).toBe('passed');
      const evidence = await explorer.getEvidence({ case_id: caseId }, ctx);
      const steps = evidence.steps as Array<{ action: string; status: string }>;
      expect(steps.map((step) => [step.action, step.status])).toEqual([
        ['wait_stable', 'passed'],
        ['assert', 'passed'],
      ]);
      // 用例库中的原定义不被覆盖操作修改。
      const stored = await h.stateStore.transaction((tx) => tx.caseDefinitions.get(definitionId));
      expect((JSON.parse(stored!.dsl_json) as { target: string }).target).toBe('original-target');

      // 校验错误必须明确且不创建 run。
      await expectCode(
        explorer.runTask({ target_ids: ['android-fake-1'], definition_id: 'missing-def' }, ctx),
        'EVIDENCE_NOT_FOUND',
        'case_definition_not_found',
      );
      await expectCode(explorer.runTask({ target_ids: [] }, ctx), 'INVALID_ARGUMENT');
      await expectCode(
        explorer.runTask({ target_ids: ['unknown-target'] }, ctx),
        'TARGET_NOT_FOUND',
        'target_not_found',
      );
      await expectCode(
        explorer.runTask(
          { target_ids: ['android-fake-1'], preset: 'smoke', definition_id: definitionId },
          ctx,
        ),
        'INVALID_ARGUMENT',
        'source_conflict',
      );
      await expectCode(
        explorer.runTask({ target_ids: ['android-fake-1'], preset: 'not-smoke' }, ctx),
        'INVALID_ARGUMENT',
      );
      const runs = await explorer.listTasks({ limit: 10 }, ctx);
      expect(runs.total).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('失败用例映射为 failed；运行中取消等待 CaseService 收尾并取消未开始排队项', async () => {
    const h = await newHarness({ target_ids: ['android-fake-1', 'android-fake-2'] });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);

      const failDef = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '失败断言',
              target: 'original-target',
              timeout_ms: 10_000,
              evidence: { screenshots: 'on_failure', structures: 'on_failure' },
              steps: [
                { action: 'wait_stable', quiet_ms: 0, timeout_ms: 2_000 },
                {
                  action: 'assert',
                  assertions: [
                    { id: 'fail', that: 'element_exists', by: { type: 'id', value: 'no_such_element' } },
                  ],
                  continue_on_failure: false,
                },
                { action: 'home' },
              ],
            },
          },
          ctx,
        ),
      );
      const failedRun = await drive(
        h,
        explorer.runTask({ target_ids: ['android-fake-1'], definition_id: failDef.item.definition_id }, ctx),
      );
      const failed = await waitForRun(h, ctx, failedRun.run_id, isTerminal);
      expect(failed.status).toBe('failed');
      expect(failed.failed_items).toBe(1);
      expect(failed.passed_items).toBe(0);
      expect(failed.progress).toBe(100);
      const failedItem = failed.items[0]!;
      expect(failedItem.status).toBe('failed');
      expect(failedItem.progress).toBe(100);
      expect(failedItem.step_total).toBe(3);
      // 只有真实执行过的步骤计入 step_index（wait_stable + assert；home 未运行）。
      expect(failedItem.step_index).toBe(2);
      expect(failedItem.case_id).toMatch(/^case-/);
      expect(failedItem.finish_reason).toBe('assertion_failed');
      expect(failedItem.error_code).toBe('CASE_FAILED');
      expect(failedItem.error_message).toBeTruthy();
      const failedCase = await h.stateStore.getCase!(failedItem.case_id!);
      expect(failedCase?.status).toBe('failed');
      expect(failedCase?.finish_reason).toBe('assertion_failed');

      // 并发降为 1，让长用例的第 2 个目标留在 queued，再取消整个 run。
      const cfg = await drive(h, explorer.saveTaskConfig({ concurrency: 1 }, ctx));
      expect(cfg).toMatchObject({ concurrency: 1, max_concurrency: 8 });
      const longDef = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '长时取消',
              target: 'original-target',
              timeout_ms: 30_000,
              steps: [{ action: 'wait_stable', quiet_ms: 8_000, timeout_ms: 12_000 }, { action: 'home' }],
            },
          },
          ctx,
        ),
      );
      const longRun = await drive(
        h,
        explorer.runTask(
          {
            target_ids: ['android-fake-1', 'android-fake-2'],
            definition_id: longDef.item.definition_id,
          },
          ctx,
        ),
      );
      expect(longRun.status).toBe('queued');
      expect(longRun.total_items).toBe(2);
      // 等 CaseService 真正建立 running case（而不只是任务层标记 running）。
      await pollUntil(
        h,
        () => h.stateStore.listRunningCases!(),
        (cases) =>
          cases.some(
            (item) => item.principal_id === 'explorer:task-user' && item.target_id === 'android-fake-1',
          ),
        100,
        80,
      );
      const mid = await explorer.getTask({ run_id: longRun.run_id }, ctx);
      expect(mid.status).toBe('running');
      expect(mid.running_items).toBe(1);
      expect(mid.queued_items).toBe(1);
      expect(mid.items[0]?.status).toBe('running');
      expect(mid.items[1]?.status).toBe('queued');

      // 取消请求会等待在途 CaseService 结束再返回最终详情；用 drive 在必要时推进假时钟。
      const cancelled = await drive(h, explorer.cancelTask({ run_id: longRun.run_id }, ctx));
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelled_items).toBe(2);
      expect(cancelled.failed_items).toBe(0);
      expect(cancelled.running_items).toBe(0);
      expect(cancelled.queued_items).toBe(0);
      expect(cancelled.finished_at).not.toBeNull();
      expect(cancelled.progress).toBe(50);
      const runningItem = cancelled.items[0]!;
      expect(runningItem.status).toBe('cancelled');
      expect(runningItem.case_id).toMatch(/^case-/);
      expect(runningItem.finish_reason).toBe('cancelled');
      expect(runningItem.error_code).toBe('CASE_CANCELLED');
      expect(runningItem.progress).toBe(100);
      expect(runningItem.finished_at).not.toBeNull();
      const cancelledCase = await h.stateStore.getCase!(runningItem.case_id!);
      expect(cancelledCase?.status).toBe('cancelled');
      const queuedItem = cancelled.items[1]!;
      expect(queuedItem.status).toBe('cancelled');
      expect(queuedItem.case_id).toBeNull();
      expect(queuedItem.started_at).toBeNull();
      expect(queuedItem.progress).toBe(0);
      expect(queuedItem.finish_reason).toBe('cancelled');
      expect(queuedItem.error_code).toBe('CASE_CANCELLED');
      expect(queuedItem.finished_at).not.toBeNull();
      expect(queuedItem.duration_ms).toBe(0);

      // 重复取消幂等：直接返回当前终态详情，不再产生新写入。
      const again = await drive(h, explorer.cancelTask({ run_id: longRun.run_id }, ctx));
      expect(again).toEqual(cancelled);
      await expectCode(
        explorer.cancelTask({ run_id: 'task-9999' }, ctx),
        'ELEMENT_NOT_FOUND',
        'task_run_not_found',
      );
    } finally {
      await h.close();
    }
  });

  it('并发配置持久化并跨 run 共享上限；调大后立即启动先前排队的明细', async () => {
    // 三个独立目标，避免两个 run 同目标争用独占租约干扰“并发上限”验证。
    const h = await newHarness({ target_ids: ['android-fake-1', 'android-fake-2', 'android-fake-3'] });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      expect(await explorer.getTaskConfig(ctx)).toEqual({
        concurrency: 4,
        max_concurrency: 8,
        running_items: 0,
        queued_items: 0,
      });
      const saved = await drive(h, explorer.saveTaskConfig({ concurrency: 1 }, ctx));
      expect(saved).toMatchObject({ concurrency: 1, max_concurrency: 8 });
      const stored = await h.stateStore.transaction((tx) => tx.workbenchSettings.get('task_concurrency'));
      expect(stored?.value_json).toBe('1');
      expect(stored?.updated_by).toBe('explorer:task-user');
      expect(stored?.revision).toBe(1);

      // 提交 run A（两目标）与 run B（一目标），总可运行项 3；并发=1 时只能有 1 个 running。
      const runA = await drive(
        h,
        explorer.runTask({ target_ids: ['android-fake-1', 'android-fake-2'] }, ctx),
      );
      const aMid = await pollUntil(
        h,
        () => explorer.getTask({ run_id: runA.run_id }, ctx),
        (run) => run.items[0]?.status === 'running',
        0,
        80,
      );
      expect(aMid.status).toBe('running');
      expect(aMid.running_items).toBe(1);
      expect(aMid.queued_items).toBe(1);
      expect(aMid.items[1]?.status).toBe('queued');
      const runB = await drive(h, explorer.runTask({ target_ids: ['android-fake-3'] }, ctx));
      // 不推进假时钟：A 的用例在 wait_stable 上保持运行，观察队列形态稳定。
      const afterB = await pollUntil(
        h,
        () => explorer.getTask({ run_id: runB.run_id }, ctx),
        () => true,
        0,
        4,
      );
      expect(afterB.status).toBe('queued');
      expect(afterB.running_items).toBe(0);
      expect(afterB.queued_items).toBe(1);
      expect((await explorer.getTask({ run_id: runA.run_id }, ctx)).items.map((i) => i.status)).toEqual([
        'running',
        'queued',
      ]);
      expect(await explorer.getTaskConfig(ctx)).toEqual({
        concurrency: 1,
        max_concurrency: 8,
        running_items: 1,
        queued_items: 2,
      });
      // 缩小/不变不会杀掉在途用例；这里重复保存为 1 仍保持 1 running。
      expect((await drive(h, explorer.saveTaskConfig({ concurrency: 1 }, ctx))).concurrency).toBe(1);
      expect((await explorer.getTaskConfig(ctx)).running_items).toBe(1);

      // 调到 2：立刻多启动一个排队项（FIFO 应为 run A 的第二项），总数不超过 2。
      const raised = await drive(h, explorer.saveTaskConfig({ concurrency: 2 }, ctx));
      expect(raised.concurrency).toBe(2);
      const twoRunning = await pollUntil(
        h,
        () => explorer.getTaskConfig(ctx),
        (cfg) => cfg.running_items === 2,
        0,
        80,
      );
      expect(twoRunning).toEqual({
        concurrency: 2,
        max_concurrency: 8,
        running_items: 2,
        queued_items: 1,
      });
      const aTwo = await explorer.getTask({ run_id: runA.run_id }, ctx);
      expect(aTwo.items.map((i) => i.status)).toEqual(['running', 'running']);
      expect((await explorer.getTask({ run_id: runB.run_id }, ctx)).items[0]?.status).toBe('queued');

      // 调到 8 后所有排队项都能启动并完成，证明上限来自共享配置而非单个 run。
      await drive(h, explorer.saveTaskConfig({ concurrency: 8 }, ctx));
      const doneA = await waitForRun(h, ctx, runA.run_id, isTerminal);
      const doneB = await waitForRun(h, ctx, runB.run_id, isTerminal);
      expect(doneA.status).toBe('completed');
      expect(doneA.passed_items).toBe(2);
      expect(doneB.status).toBe('completed');
      expect(doneB.passed_items).toBe(1);
      expect(await explorer.getTaskConfig(ctx)).toEqual({
        concurrency: 8,
        max_concurrency: 8,
        running_items: 0,
        queued_items: 0,
      });
      await expectCode(explorer.saveTaskConfig({ concurrency: 9 }, ctx), 'INVALID_ARGUMENT', undefined);
      await expectCode(explorer.saveTaskConfig({ concurrency: 0 }, ctx), 'INVALID_ARGUMENT');
      await expectCode(explorer.saveTaskConfig({ concurrency: 1.5 }, ctx), 'INVALID_ARGUMENT');
    } finally {
      await h.close();
    }
  });

  it('计划不再种入 mock；支持新增、编辑、删除，启用持久化 next_run_at，并可立即运行真实任务', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      const initial = await explorer.listSchedules(ctx);
      expect(initial.items).toEqual([]);
      expect(initial.now_ms).toBe(h.clock.wall_now_ms());

      // 新建自定义计划（默认禁用）；空表不再自动生成任何演示/种子计划。
      const created = await explorer.saveSchedule(
        {
          name: '我的巡检',
          description: '工作日上午巡检',
          rule: { frequency: 'weekdays', hour: 7, minute: 30 },
          source: { type: 'preset', preset: 'smoke' },
        },
        ctx,
      );
      expect(created.schedule_id).toMatch(/^sched-/);
      expect(created).toMatchObject({
        name: '我的巡检',
        description: '工作日上午巡检',
        enabled: false,
        revision: 1,
        next_run_at: null,
        last_run_at: null,
        last_run_id: null,
        last_status: null,
        source: { type: 'preset', preset: 'smoke' },
        source_name: '快速巡检',
      });

      // 校验：hour/minute 越界、未知计划、source 不存在都必须拒绝且不落库。
      await expectCode(
        explorer.saveSchedule(
          { schedule_id: created.schedule_id, rule: { frequency: 'daily', hour: 24, minute: 0 } },
          ctx,
        ),
        'INVALID_ARGUMENT',
      );
      await expectCode(
        explorer.saveSchedule(
          { schedule_id: created.schedule_id, rule: { frequency: 'daily', hour: 9, minute: 60 } },
          ctx,
        ),
        'INVALID_ARGUMENT',
      );
      await expectCode(
        explorer.saveSchedule({ schedule_id: 'missing', enabled: true }, ctx),
        'ELEMENT_NOT_FOUND',
        'schedule_not_found',
      );
      await expectCode(
        explorer.saveSchedule(
          {
            schedule_id: created.schedule_id,
            source: { type: 'definition', definition_id: 'missing-def' },
          },
          ctx,
        ),
        'EVIDENCE_NOT_FOUND',
        'case_definition_not_found',
      );
      expect(await explorer.listTasks({ limit: 10 }, ctx)).toMatchObject({ total: 0, returned: 0 });

      // 编辑名称/规则/说明并启用；next_run_at 为本地时区未来时间。
      const edited = await explorer.saveSchedule(
        {
          schedule_id: created.schedule_id,
          name: '我的巡检（已编辑）',
          description: '编辑后的说明',
          rule: { frequency: 'daily', hour: 8, minute: 15 },
          source: { type: 'preset', preset: 'smoke' },
          enabled: true,
        },
        ctx,
      );
      expect(edited).toMatchObject({
        name: '我的巡检（已编辑）',
        description: '编辑后的说明',
        enabled: true,
        revision: 2,
        rule: { frequency: 'daily', hour: 8, minute: 15 },
      });
      expect(edited.next_run_at).toBe(nextScheduleOccurrence(edited.rule, initial.now_ms));
      expect(edited.next_run_at!).toBeGreaterThan(initial.now_ms);
      const localNext = new Date(edited.next_run_at!);
      expect(localNext.getHours()).toBe(8);
      expect(localNext.getMinutes()).toBe(15);
      // 重复保存启用状态不会跳过即将到期的 next_run_at（仅改名/说明保留原计划时间）。
      const renamed = await explorer.saveSchedule(
        { schedule_id: created.schedule_id, name: '我的巡检 v3', enabled: true },
        ctx,
      );
      expect(renamed.next_run_at).toBe(edited.next_run_at);
      expect(renamed.revision).toBe(3);
      const enabled = await explorer.saveSchedule({ schedule_id: created.schedule_id, enabled: true }, ctx);
      expect(enabled.revision).toBe(4);
      // 持久化：重新读取仍为 revision 4、enabled 且 next_run_at 相同。
      const listed = await explorer.listSchedules(ctx);
      expect(listed.items.find((item) => item.schedule_id === created.schedule_id)).toEqual(enabled);
      // 禁用后 next_run_at 归零，再次启用会重新计算（revision 继续递增）。
      const disabled = await explorer.saveSchedule({ schedule_id: created.schedule_id, enabled: false }, ctx);
      expect(disabled).toMatchObject({ enabled: false, next_run_at: null, revision: 5 });
      const reEnabled = await explorer.saveSchedule({ schedule_id: created.schedule_id, enabled: true }, ctx);
      expect(reEnabled).toMatchObject({ enabled: true, revision: 6 });
      expect(reEnabled.next_run_at).toBe(nextScheduleOccurrence(reEnabled.rule, h.clock.wall_now_ms()));

      // 立即运行：使用当前就绪设备，生成 trigger=schedule 的真实 run 并回写 last_run_*。
      const nowRunNow = h.clock.wall_now_ms();
      const result = await drive(h, explorer.runScheduleNow({ schedule_id: created.schedule_id }, ctx));
      expect(result.schedule.schedule_id).toBe(created.schedule_id);
      expect(result.schedule.last_run_id).toBe(result.run.run_id);
      expect(result.schedule.last_run_at).toBeGreaterThanOrEqual(nowRunNow);
      expect(['queued', 'running']).toContain(result.schedule.last_status);
      expect(result.schedule.revision).toBe(6);
      expect(result.run).toMatchObject({
        trigger: 'schedule',
        schedule_id: created.schedule_id,
        source: { type: 'preset', preset: 'smoke' },
        source_name: '快速巡检',
        name: '快速巡检 · 1 台',
        total_items: 1,
      });
      expect(result.run.items[0]).toMatchObject({
        target_id: 'android-fake-1',
        status: 'queued',
        target_kind: 'android',
        target_transport: 'adb',
      });
      const done = await waitForRun(h, ctx, result.run.run_id, isTerminal);
      expect(done.status).toBe('completed');
      const caseRow = await h.stateStore.getCase!(done.items[0]!.case_id!);
      expect(caseRow?.status).toBe('passed');
      expect(caseRow?.principal_id).toBe(`scheduler:${created.schedule_id}`);
      const afterList = await explorer.listSchedules(ctx);
      expect(afterList.items.find((item) => item.schedule_id === created.schedule_id)).toMatchObject({
        last_run_id: done.run_id,
        last_run_at: result.schedule.last_run_at,
        last_status: 'completed',
        revision: 6,
      });

      // 删除：revision 过期必须拒绝（防并发误删），匹配后真实移除且重复删除幂等。
      await expectCode(
        explorer.deleteSchedule({ schedule_id: created.schedule_id, expected_revision: 999 }, ctx),
        'IDEMPOTENCY_CONFLICT',
        'revision_mismatch',
      );
      expect(
        (await explorer.listSchedules(ctx)).items.some((item) => item.schedule_id === created.schedule_id),
      ).toBe(true);
      expect(
        await explorer.deleteSchedule({ schedule_id: created.schedule_id, expected_revision: 6 }, ctx),
      ).toEqual({ schedule_id: created.schedule_id, removed: true });
      expect((await explorer.listSchedules(ctx)).items).toEqual([]);
      expect(await explorer.deleteSchedule({ schedule_id: created.schedule_id }, ctx)).toEqual({
        schedule_id: created.schedule_id,
        removed: false,
      });
    } finally {
      await h.close();
    }

    // 无就绪设备：返回明确错误，不创建空任务、不改写 last_run_*。
    const unavailable = await newHarness({ available: false });
    try {
      const explorer = unavailable.engine.explorer!;
      const ctx = conn('conn-no-targets', 'no-targets-user');
      const planned = await explorer.saveSchedule(
        {
          name: '无设备计划',
          rule: { frequency: 'daily', hour: 9, minute: 0 },
          source: { type: 'preset', preset: 'smoke' },
          enabled: true,
        },
        ctx,
      );
      await expectCode(
        explorer.runScheduleNow({ schedule_id: planned.schedule_id }, ctx),
        'TARGET_NOT_FOUND',
        'no_ready_targets',
      );
      expect((await explorer.listTasks({ limit: 10 }, ctx)).total).toBe(0);
      const schedules = await explorer.listSchedules(ctx);
      expect(schedules.items.find((item) => item.schedule_id === planned.schedule_id)).toMatchObject({
        last_run_at: null,
        last_run_id: null,
        last_status: null,
      });
    } finally {
      await unavailable.close();
    }
  });

  it('假时钟到期自动触发计划并真实执行；同一次到期只创建一个 run', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      const now = h.clock.wall_now_ms();
      const base = new Date(now);
      // 取本地时区的下一分钟作为计划时间：距离当前 1..60 秒，完全由假时钟推进触发。
      const due = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate(),
        base.getHours(),
        base.getMinutes() + 1,
        0,
        0,
      );
      const schedule = await explorer.saveSchedule(
        {
          name: '到点自动巡检',
          rule: { frequency: 'daily', hour: due.getHours(), minute: due.getMinutes() },
          source: { type: 'preset', preset: 'smoke' },
          enabled: true,
        },
        ctx,
      );
      expect(schedule.next_run_at).toBe(due.getTime());
      expect(schedule.next_run_at!).toBeGreaterThan(now);
      expect(schedule.enabled).toBe(true);
      let scheduledRun: TaskRunDetail | undefined;
      // 以 1s 步长推进假时钟，只通过 core.clock 触发自适应 ticker，不直接调用 runDueSchedules。
      for (let second = 0; second < 75 && scheduledRun === undefined; second += 1) {
        h.clock.advance(1_000);
        await settle(8);
        const runs = await explorer.listTasks({ limit: 20 }, ctx);
        scheduledRun = runs.items.find(
          (run) => run.trigger === 'schedule' && run.schedule_id === schedule.schedule_id,
        );
      }
      expect(scheduledRun).toBeDefined();
      expect(h.clock.wall_now_ms()).toBeGreaterThanOrEqual(due.getTime());
      // worker 可能已在查询前启动明细，因此这里只断言提交快照处于 queue/run 的真实阶段。
      expect(['queued', 'running']).toContain(scheduledRun!.status);
      expect(['queued', 'running']).toContain(scheduledRun!.items[0]?.status);
      expect(scheduledRun!.name).toBe('快速巡检 · 1 台');
      const done = await waitForRun(h, ctx, scheduledRun!.run_id, isTerminal);
      expect(done.status).toBe('completed');
      const caseRow = await h.stateStore.getCase!(done.items[0]!.case_id!);
      expect(caseRow?.status).toBe('passed');
      expect(caseRow?.principal_id).toBe(`scheduler:${schedule.schedule_id}`);
      const after = await explorer.listSchedules(ctx);
      const afterSchedule = after.items.find((item) => item.schedule_id === schedule.schedule_id)!;
      expect(afterSchedule.last_run_id).toBe(done.run_id);
      expect(afterSchedule.last_status).toBe('completed');
      // 到期 tick 把 next_run_at 推进到下一次未来时间，而不是留在过去导致重复触发。
      expect(afterSchedule.next_run_at).toBe(
        nextScheduleOccurrence(afterSchedule.rule, afterSchedule.last_run_at!),
      );
      expect(afterSchedule.next_run_at!).toBeGreaterThan(due.getTime());

      // 再推进两分钟：下一次到期还早，不应产生额外 run（每个到期只触发一次）。
      for (let i = 0; i < 12; i += 1) {
        h.clock.advance(10_000);
        await settle(4);
      }
      await settle(20);
      const allRuns = await explorer.listTasks({ limit: 50 }, ctx);
      expect(allRuns.items.filter((run) => run.schedule_id === schedule.schedule_id)).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('同计划活跃 run 期间到期 tick 跳过并顺延；启动恢复把中断任务标 failed/interrupted 并重算计划', async () => {
    const h = await newHarness({ target_ids: ['android-fake-1', 'android-fake-2'] });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      const longDef = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '计划长时运行',
              target: 'original-target',
              timeout_ms: 30_000,
              steps: [{ action: 'wait_stable', quiet_ms: 8_000, timeout_ms: 12_000 }, { action: 'home' }],
            },
          },
          ctx,
        ),
      );
      // 计划设为下一分钟，稍后直接用 nowMs=next_run_at 驱动到期检查（不推进假时钟，长用例仍在运行）。
      const now = h.clock.wall_now_ms();
      const base = new Date(now);
      const due = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate(),
        base.getHours(),
        base.getMinutes() + 1,
        0,
        0,
      );
      const schedule = await explorer.saveSchedule(
        {
          name: '重叠检查计划',
          rule: { frequency: 'daily', hour: due.getHours(), minute: due.getMinutes() },
          source: { type: 'definition', definition_id: longDef.item.definition_id },
          enabled: true,
        },
        ctx,
      );
      expect(schedule.source_name).toBe('计划长时运行');
      expect(schedule.next_run_at).toBe(due.getTime());
      const manualTrigger = await drive(
        h,
        explorer.runScheduleNow({ schedule_id: schedule.schedule_id }, ctx),
      );
      // 触发后立即有活跃 run；不推进假时钟，case 会停留在 wait_stable 上。
      await pollUntil(
        h,
        () => explorer.getTask({ run_id: manualTrigger.run.run_id }, ctx),
        (run) => run.status === 'running' || run.status === 'queued',
        0,
        40,
      );
      // 运行中再次“立即运行”必须拒绝，避免同一计划重叠。
      await expectCode(
        explorer.runScheduleNow({ schedule_id: schedule.schedule_id }, ctx),
        'IDEMPOTENCY_CONFLICT',
        'schedule_run_in_progress',
      );
      // 驱动到期检查：应看到活跃 run → 跳过本次并顺延到下一次未来时间，不新增 run。
      await explorer.tasks.runDueSchedules(due.getTime());
      const runsAfterTick = await explorer.listTasks({ limit: 20 }, ctx);
      expect(runsAfterTick.items.filter((run) => run.schedule_id === schedule.schedule_id)).toHaveLength(1);
      const rescheduled = (await explorer.listSchedules(ctx)).items.find(
        (item) => item.schedule_id === schedule.schedule_id,
      )!;
      expect(rescheduled.next_run_at).toBe(nextScheduleOccurrence(rescheduled.rule, due.getTime()));
      expect(rescheduled.next_run_at!).toBeGreaterThan(due.getTime());
      expect(rescheduled.last_run_id).toBe(manualTrigger.run.run_id);
      // 清理：取消这次长运行，让后续恢复用例只面对人造的中断行。
      const cancelled = await drive(h, explorer.cancelTask({ run_id: manualTrigger.run.run_id }, ctx));
      expect(cancelled.status).toBe('cancelled');

      // 直接验证启动恢复逻辑：写入一条“上次进程中断遗留”的 running run（含 running/queued 明细），
      // 并把一个已启用计划的 next_run_at 改成过去时间，模拟停机期间错过的触发。
      const staleNow = h.clock.wall_now_ms();
      const staleRun: TaskRunRecord = {
        run_id: 'task-stale',
        name: '中断任务',
        source: { type: 'preset', preset: 'smoke' },
        source_name: '快速巡检',
        trigger: 'manual',
        schedule_id: null,
        status: 'running',
        total_items: 2,
        passed_items: 0,
        failed_items: 0,
        cancelled_items: 0,
        running_items: 1,
        queued_items: 1,
        progress: 0,
        created_at: staleNow - 5_000,
        started_at: staleNow - 4_000,
        finished_at: null,
        duration_ms: null,
        cancel_requested: false,
        principal_id: 'explorer:task-user',
      };
      const staleItems: TaskRunItemRecord[] = [
        {
          run_id: 'task-stale',
          item_index: 0,
          target_id: 'android-fake-1',
          target_name: 'Fake target',
          target_kind: 'android',
          target_transport: 'adb',
          status: 'running',
          progress: 0,
          step_index: 0,
          step_total: 2,
          case_id: 'case-interrupted',
          finish_reason: null,
          error_code: null,
          error_message: null,
          created_at: staleNow - 5_000,
          started_at: staleNow - 4_000,
          finished_at: null,
          duration_ms: null,
        },
        {
          run_id: 'task-stale',
          item_index: 1,
          target_id: 'android-fake-2',
          target_name: 'Fake target',
          target_kind: 'android',
          target_transport: 'adb',
          status: 'queued',
          progress: 0,
          step_index: 0,
          step_total: 2,
          case_id: null,
          finish_reason: null,
          error_code: null,
          error_message: null,
          created_at: staleNow - 5_000,
          started_at: null,
          finished_at: null,
          duration_ms: null,
        },
      ];
      const pastDue = staleNow - 1_000;
      await h.stateStore.transaction((tx) => {
        tx.taskRuns.insert(staleRun);
        for (const item of staleItems) tx.taskRunItems.insert(item);
        const existingSchedule = tx.schedules.get(schedule.schedule_id)!;
        tx.schedules.put({ ...existingSchedule, enabled: true, next_run_at: pastDue });
      });
      const runsBeforeRecovery = (await explorer.listTasks({ limit: 50 }, ctx)).total;
      // 新的 TaskService 实例等价于新进程启动：执行同一套 start() 恢复流程。
      const restarted = new TaskService(h.engine.core, h.engine.cases);
      try {
        await restarted.start();
        const recovered = await restarted.getRun('task-stale');
        expect(recovered.status).toBe('failed');
        expect(recovered.failed_items).toBe(2);
        expect(recovered.running_items).toBe(0);
        expect(recovered.queued_items).toBe(0);
        expect(recovered.finished_at).toBe(staleNow);
        expect(recovered.duration_ms).toBe(staleNow - staleRun.started_at!);
        for (const item of recovered.items) {
          expect(item.status).toBe('failed');
          expect(item.finish_reason).toBe('interrupted');
          expect(item.error_code).toBe('CASE_FAILED');
          expect(item.error_message).toBe('进程中断导致任务未完成');
          expect(item.started_at).not.toBeNull();
          expect(item.finished_at).toBe(staleNow);
        }
        // 恢复后没有残留的非终态 run/item。
        const activeAfter = await h.stateStore.transaction((tx) => ({
          runs: tx.taskRuns.listActive(),
          counts: tx.taskRuns.activeItemCounts(),
        }));
        expect(activeAfter.runs).toEqual([]);
        expect(activeAfter.counts).toEqual({ running_items: 0, queued_items: 0 });
        // 停机期间错过的计划触发不补跑：next_run_at 重算为未来最近一次，run 总数不增加。
        const scheduleAfter = (await restarted.listSchedules()).items.find(
          (item) => item.schedule_id === schedule.schedule_id,
        )!;
        expect(scheduleAfter.enabled).toBe(true);
        expect(scheduleAfter.next_run_at).toBe(nextScheduleOccurrence(scheduleAfter.rule, staleNow));
        expect(scheduleAfter.next_run_at!).toBeGreaterThan(staleNow);
        expect((await restarted.listRuns({ limit: 50 })).total).toBe(runsBeforeRecovery);
        // 恢复后提交/取消等写能力可用（不是永久卡死）。
        const afterRecovery = await drive(
          h,
          restarted.run('explorer:task-user', { target_ids: ['android-fake-1'] }),
        );
        expect(afterRecovery.status).toBe('queued');
      } finally {
        await restarted.dispose();
      }
    } finally {
      await h.close();
    }
  });

  it('SQLite migration v4 可安全升级旧 v3 库，保留旧数据并强制新表 CHECK 约束与索引', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dsh-task-migration-'));
    try {
      const stateDir = path.join(dir, 'automation');
      mkdirSync(stateDir, { recursive: true });
      const dbPath = path.join(stateDir, 'state.sqlite3');
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec('PRAGMA journal_mode = WAL');
        raw.exec(MIGRATIONS[0]!.sql);
        raw.exec(MIGRATIONS[1]!.sql);
        raw.exec(MIGRATIONS[2]!.sql);
        const insert = raw.prepare(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        );
        for (const migration of MIGRATIONS.slice(0, 3)) {
          insert.run(migration.version, migration.name, migration.checksum, 1_000);
        }
        raw.exec('PRAGMA user_version = 3');
        raw
          .prepare(
            "INSERT INTO workbench_settings (setting_key, value_json, revision, updated_at, updated_by) VALUES ('task_concurrency', '2', 1, 1000, 'legacy-user')",
          )
          .run();
      } finally {
        raw.close();
      }
      const store = new SqliteStateStore({});
      try {
        await store.init({ data_dir: dir, now_ms: 2_000 });
        expect(await store.ready()).toEqual({ ok: true });
        const migrated = await store.transaction((tx) => ({
          concurrency: tx.workbenchSettings.get('task_concurrency'),
          runs: tx.taskRuns.list({ limit: 10 }),
          schedules: tx.schedules.list(),
        }));
        expect(migrated.concurrency?.value_json).toBe('2');
        expect(migrated.runs.total).toBe(0);
        expect(migrated.schedules).toEqual([]);

        const probe = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const version = probe.prepare('PRAGMA user_version').get() as unknown as {
            user_version: number;
          };
          expect(version.user_version).toBe(5);
          const applied = probe
            .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
            .all() as unknown as Array<{ version: number; name: string; checksum: string }>;
          expect(applied.map((row) => row.version)).toEqual([1, 2, 3, 4, 5]);
          expect(applied[3]).toMatchObject({
            version: 4,
            name: '0004_task_schedules',
            checksum: MIGRATIONS[3]!.checksum,
          });
          const tables = (
            probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{
              name: string;
            }>
          ).map((row) => row.name);
          expect(tables).toEqual(
            expect.arrayContaining(['task_runs', 'task_run_items', 'workbench_schedules']),
          );
          const indexes = (
            probe
              .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
              .all() as unknown as Array<{ name: string }>
          ).map((row) => row.name);
          expect(indexes).toEqual(
            expect.arrayContaining([
              'idx_task_runs_created',
              'idx_task_runs_active',
              'idx_task_runs_schedule_active',
              'idx_task_run_items_status',
              'idx_workbench_schedules_due',
            ]),
          );
        } finally {
          probe.close();
        }

        // DDL 校验：passed 明细必须有 started_at；违反约束的整笔事务必须回滚。
        const run: TaskRunRecord = {
          run_id: 'task-check',
          name: '约束校验',
          source: { type: 'preset', preset: 'smoke' },
          source_name: '快速巡检',
          trigger: 'manual',
          schedule_id: null,
          status: 'running',
          total_items: 1,
          passed_items: 0,
          failed_items: 0,
          cancelled_items: 0,
          running_items: 1,
          queued_items: 0,
          progress: 0,
          created_at: 1,
          started_at: 1,
          finished_at: null,
          duration_ms: null,
          cancel_requested: false,
          principal_id: 'explorer:check',
        };
        const invalidItem: TaskRunItemRecord = {
          run_id: 'task-check',
          item_index: 0,
          target_id: 'android-fake-1',
          target_name: 'Fake target',
          target_kind: 'android',
          target_transport: 'adb',
          status: 'passed',
          progress: 100,
          step_index: 1,
          step_total: 1,
          case_id: 'case-x',
          finish_reason: 'completed',
          error_code: null,
          error_message: null,
          created_at: 1,
          started_at: null,
          finished_at: 2,
          duration_ms: 1,
        };
        await expect(
          store.transaction((tx) => {
            tx.taskRuns.insert(run);
            tx.taskRunItems.insert(invalidItem);
          }),
        ).rejects.toMatchObject({
          safe: { details: { reason: 'state_store_constraint_failed' } },
        });
        expect(await store.transaction((tx) => tx.taskRuns.get('task-check'))).toBeNull();
      } finally {
        await store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Engine.dispose 在任务运行中停止调度、取消在途/排队项并等待状态落库后再关闭存储', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      const longDef = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '析构长时运行',
              target: 'original-target',
              timeout_ms: 30_000,
              steps: [{ action: 'wait_stable', quiet_ms: 8_000, timeout_ms: 12_000 }, { action: 'home' }],
            },
          },
          ctx,
        ),
      );
      // 启用一个计划并让 ticker 处于待命状态，验证 dispose 会清理计时器。
      await explorer.saveSchedule(
        {
          name: '析构待调度计划',
          rule: { frequency: 'daily', hour: 3, minute: 0 },
          source: { type: 'preset', preset: 'smoke' },
          enabled: true,
        },
        ctx,
      );
      const submitted = await drive(
        h,
        explorer.runTask({ target_ids: ['android-fake-1'], definition_id: longDef.item.definition_id }, ctx),
      );
      await pollUntil(
        h,
        () => h.stateStore.listRunningCases!(),
        (cases) => cases.some((item) => item.principal_id === 'explorer:task-user'),
        100,
        80,
      );
      // drive 会在 dispose 尚未结束时推进假时钟，避免 CaseService 的优雅等待在假时钟下空转。
      await drive(h, h.engine.dispose(), 300);
      expect(h.clock.pendingTimerCount()).toBe(0);
      const dbPath = path.join(h.dataDir, 'automation', 'state.sqlite3');
      const probe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const runRow = probe
          .prepare('SELECT status, finished_at FROM task_runs WHERE run_id = ?')
          .get(submitted.run_id) as unknown as { status: string; finished_at: number | null };
        expect(runRow.status).toBe('cancelled');
        expect(runRow.finished_at).not.toBeNull();
        const itemRows = probe
          .prepare('SELECT status, finished_at FROM task_run_items WHERE run_id = ?')
          .all(submitted.run_id) as unknown as Array<{ status: string; finished_at: number | null }>;
        expect(itemRows).toHaveLength(1);
        expect(itemRows[0]!.status).toBe('cancelled');
        expect(itemRows[0]!.finished_at).not.toBeNull();
        const remaining = probe
          .prepare(
            "SELECT (SELECT COUNT(*) FROM task_runs WHERE status IN ('queued','running')) AS runs, (SELECT COUNT(*) FROM task_run_items WHERE status IN ('queued','running')) AS items",
          )
          .get() as unknown as { runs: number; items: number };
        expect(remaining).toEqual({ runs: 0, items: 0 });
      } finally {
        probe.close();
      }
      // dispose 幂等：重复调用立即返回同一结果。
      await h.engine.dispose();
    } finally {
      await h.close();
    }
  });

  it('ExplorerHttpHost 通过真实路由暴露任务/计划：未认证拒绝、成功响应并返回内嵌明细的列表', async () => {
    const h = await newHarness();
    try {
      const routes = new Map<string, ExplorerFetchRoute>();
      const registry: ExplorerFetchRegistry = {
        register(route) {
          expect(routes.has(route.path)).toBe(false);
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      };
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 10_000,
        onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
      });
      const dispose = await host.start();
      try {
        expect(routes.size).toBe(50);
        for (const route of [
          '/tasks/list',
          '/tasks/get',
          '/tasks/run',
          '/tasks/cancel',
          '/tasks/config',
          '/tasks/config/save',
          '/schedules/list',
          '/schedules/save',
          '/schedules/delete',
          '/schedules/run',
          '/settings/safety',
          '/settings/safety/save',
          '/settings/safety/reset',
          '/evidence/artifact',
          '/device/performance',
        ]) {
          expect(routes.has(`/api/automation/explorer${route}`)).toBe(true);
        }
        const post = <T = Record<string, unknown>>(routePath: string, body: unknown, connection?: string) =>
          drive(
            h,
            (async () => {
              const route = routes.get(`/api/automation/explorer${routePath}`);
              if (!route) throw new Error(`route not registered: ${routePath}`);
              const headers: Record<string, string> = { 'content-type': 'application/json' };
              if (connection !== undefined) headers['x-automation-connection'] = connection;
              const response = await route.fetch(
                new Request(`http://127.0.0.1:3080/api/automation/explorer${routePath}`, {
                  method: 'POST',
                  headers,
                  body: JSON.stringify(body),
                }),
              );
              return {
                status: response.status,
                json: (await response.json()) as {
                  ok: boolean;
                  data?: T;
                  error?: { code: string; message: string; details?: Record<string, unknown> };
                },
              };
            })(),
          );

        // 未建立/未知连接在任何业务处理之前被拒绝。
        for (const routePath of ['/tasks/list', '/tasks/config', '/schedules/list', '/schedules/run']) {
          const denied = await post(
            routePath,
            routePath === '/schedules/run' ? { schedule_id: 'morning' } : {},
          );
          expect(denied.status).toBe(403);
          expect(denied.json).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
        }
        const unknown = await post('/tasks/list', {}, 'unknown-connection');
        expect(unknown.status).toBe(403);

        const connected = await post<{ connection_id: string }>('/connect', {});
        expect(connected.status).toBe(200);
        const connectionId = connected.json.data!.connection_id;

        const emptyList = await post<{
          items: TaskRunDetail[];
          total: number;
          returned: number;
          next_cursor?: string;
        }>('/tasks/list', { limit: 10 }, connectionId);
        expect(emptyList.status).toBe(200);
        expect(emptyList.json.data).toEqual({ items: [], total: 0, returned: 0 });
        const config = await post<{
          concurrency: number;
          max_concurrency: number;
          running_items: number;
          queued_items: number;
        }>('/tasks/config', {}, connectionId);
        expect(config.status).toBe(200);
        expect(config.json.data).toEqual({
          concurrency: 4,
          max_concurrency: 8,
          running_items: 0,
          queued_items: 0,
        });
        const savedConfig = await post<{ concurrency: number; max_concurrency: number }>(
          '/tasks/config/save',
          { concurrency: 3 },
          connectionId,
        );
        expect(savedConfig.status).toBe(200);
        expect(savedConfig.json.data).toMatchObject({ concurrency: 3, max_concurrency: 8 });
        const badConfig = await post('/tasks/config/save', { concurrency: 9 }, connectionId);
        expect(badConfig.status).toBe(400);
        expect(badConfig.json.error?.code).toBe('INVALID_ARGUMENT');
        expect((await post('/tasks/config/save', {}, connectionId)).status).toBe(400);

        const targets = await post<{ total: number }>('/targets', { refresh: true }, connectionId);
        expect(targets.status).toBe(200);
        expect(targets.json.data?.total).toBe(1);

        const ran = await post<TaskRunDetail>(
          '/tasks/run',
          { target_ids: ['android-fake-1'], name: 'HTTP 巡检' },
          connectionId,
        );
        expect(ran.status).toBe(200);
        expect(ran.json.data).toMatchObject({
          name: 'HTTP 巡检',
          status: 'queued',
          trigger: 'manual',
          source: { type: 'preset', preset: 'smoke' },
          total_items: 1,
          queued_items: 1,
          source_name: '快速巡检',
        });
        expect(ran.json.data?.items).toHaveLength(1);
        const runId = ran.json.data!.run_id;
        const badRun = await post('/tasks/run', { target_ids: ['missing-target'] }, connectionId);
        expect(badRun.status).toBe(404);
        expect(badRun.json.error?.code).toBe('TARGET_NOT_FOUND');
        expect((await post('/tasks/run', { target_ids: [] }, connectionId)).status).toBe(400);
        expect(
          (
            await post(
              '/tasks/run',
              { target_ids: ['android-fake-1'], preset: 'smoke', definition_id: 'some-def' },
              connectionId,
            )
          ).status,
        ).toBe(400);
        const got = await post<TaskRunDetail>('/tasks/get', { run_id: runId }, connectionId);
        expect(got.status).toBe(200);
        expect(got.json.data?.run_id).toBe(runId);
        expect(got.json.data?.items).toHaveLength(1);
        const missingGet = await post('/tasks/get', { run_id: 'task-9999' }, connectionId);
        expect(missingGet.status).toBe(404);
        expect(missingGet.json.error?.code).toBe('ELEMENT_NOT_FOUND');
        // 先取消手动 run 释放目标，再执行计划 run，避免两个真实用例在同一目标上争用独占租约。
        const cancelledManual = await post<TaskRunDetail>('/tasks/cancel', { run_id: runId }, connectionId);
        expect(cancelledManual.status).toBe(200);
        expect(cancelledManual.json.data?.status).toBe('cancelled');
        expect(cancelledManual.json.data?.items[0]?.status).toBe('cancelled');

        const schedules = await post<{ items: ScheduleView[]; now_ms: number }>(
          '/schedules/list',
          {},
          connectionId,
        );
        expect(schedules.status).toBe(200);
        expect(schedules.json.data?.items).toHaveLength(0);
        expect(schedules.json.data?.now_ms).toBe(h.clock.wall_now_ms());
        const createdSchedule = await post<ScheduleView>(
          '/schedules/save',
          {
            name: 'HTTP 新建计划',
            description: '通过真实路由新增',
            rule: { frequency: 'daily', hour: 6, minute: 30 },
            source: { type: 'preset', preset: 'smoke' },
            enabled: false,
          },
          connectionId,
        );
        expect(createdSchedule.status).toBe(200);
        const createdScheduleId = createdSchedule.json.data!.schedule_id;
        expect(createdScheduleId).toMatch(/^sched-/);
        const badSchedule = await post(
          '/schedules/save',
          { schedule_id: createdScheduleId, rule: { frequency: 'daily', hour: 24, minute: 0 } },
          connectionId,
        );
        expect(badSchedule.status).toBe(400);
        expect(badSchedule.json.error?.code).toBe('INVALID_ARGUMENT');
        const savedSchedule = await post<ScheduleView>(
          '/schedules/save',
          {
            schedule_id: createdScheduleId,
            name: 'HTTP 已编辑计划',
            rule: { frequency: 'weekdays', hour: 7, minute: 45 },
            enabled: true,
          },
          connectionId,
        );
        expect(savedSchedule.status).toBe(200);
        expect(savedSchedule.json.data?.name).toBe('HTTP 已编辑计划');
        expect(savedSchedule.json.data?.enabled).toBe(true);
        expect(savedSchedule.json.data?.next_run_at).not.toBeNull();
        expect(savedSchedule.json.data?.revision).toBe(2);
        const scheduleRun = await post<{ schedule: ScheduleView; run: TaskRunDetail }>(
          '/schedules/run',
          { schedule_id: createdScheduleId },
          connectionId,
        );
        expect(scheduleRun.status).toBe(200);
        expect(scheduleRun.json.data?.run).toMatchObject({
          trigger: 'schedule',
          schedule_id: createdScheduleId,
          source: { type: 'preset', preset: 'smoke' },
        });
        expect(scheduleRun.json.data?.schedule.last_run_id).toBe(scheduleRun.json.data?.run.run_id);
        expect(['queued', 'running']).toContain(scheduleRun.json.data?.schedule.last_status);

        // 追加约定：/tasks/list 的每条 run 都内嵌完整 items（本次两条 run 都必须带明细）。
        const listed = await post<{
          items: TaskRunDetail[];
          total: number;
          returned: number;
          next_cursor?: string;
        }>('/tasks/list', { limit: 10 }, connectionId);
        expect(listed.status).toBe(200);
        expect(listed.json.data?.total).toBe(2);
        expect(listed.json.data?.returned).toBe(2);
        expect(listed.json.data?.next_cursor).toBeUndefined();
        expect(listed.json.data?.items).toHaveLength(2);
        for (const run of listed.json.data!.items) {
          expect(Array.isArray(run.items)).toBe(true);
          expect(run.items.length).toBe(run.total_items);
          expect(run).toHaveProperty('progress');
          expect(run).toHaveProperty('passed_items');
          expect(run).toHaveProperty('failed_items');
          expect(run).toHaveProperty('cancelled_items');
          expect(run).toHaveProperty('running_items');
          expect(run).toHaveProperty('queued_items');
        }
        const paged = await post<{
          items: TaskRunDetail[];
          total: number;
          returned: number;
          next_cursor?: string;
        }>('/tasks/list', { limit: 1 }, connectionId);
        expect(paged.json.data?.returned).toBe(1);
        expect(paged.json.data?.total).toBe(2);
        expect(typeof paged.json.data?.next_cursor).toBe('string');
        const page2 = await post<{ items: TaskRunDetail[]; returned: number; next_cursor?: string }>(
          '/tasks/list',
          { limit: 1, cursor: paged.json.data!.next_cursor },
          connectionId,
        );
        expect(page2.status).toBe(200);
        expect(page2.json.data?.returned).toBe(1);
        expect(page2.json.data?.items[0]?.run_id).not.toBe(paged.json.data?.items[0]?.run_id);
        expect(page2.json.data?.next_cursor).toBeUndefined();
        const invalidCursor = await post('/tasks/list', { cursor: 'not-a-cursor' }, connectionId);
        expect(invalidCursor.status).toBe(400);

        // /tasks/cancel 对计划 run 同样等待真实 case 收尾并返回终态详情。
        const cancelledScheduleRun = await post<TaskRunDetail>(
          '/tasks/cancel',
          { run_id: scheduleRun.json.data!.run.run_id },
          connectionId,
        );
        expect(cancelledScheduleRun.status).toBe(200);
        expect(cancelledScheduleRun.json.data?.status).toBe('cancelled');
        // 计划删除同样走真实路由：revision 冲突返回 409，匹配后移除且重复删除幂等。
        const conflictDelete = await post(
          '/schedules/delete',
          { schedule_id: createdScheduleId, expected_revision: 1 },
          connectionId,
        );
        expect(conflictDelete.status).toBe(409);
        expect(conflictDelete.json.error?.details?.reason).toBe('revision_mismatch');
        const deletedSchedule = await post(
          '/schedules/delete',
          { schedule_id: createdScheduleId, expected_revision: 2 },
          connectionId,
        );
        expect(deletedSchedule.status).toBe(200);
        expect(deletedSchedule.json.data).toEqual({ schedule_id: createdScheduleId, removed: true });
        const deletedAgain = await post(
          '/schedules/delete',
          { schedule_id: createdScheduleId },
          connectionId,
        );
        expect(deletedAgain.status).toBe(200);
        expect(deletedAgain.json.data).toEqual({ schedule_id: createdScheduleId, removed: false });
        const missingCancel = await post('/tasks/cancel', { run_id: 'task-9999' }, connectionId);
        expect(missingCancel.status).toBe(404);
      } finally {
        await dispose();
      }
    } finally {
      await h.close();
    }
  });

  it('running 明细由 CaseService 真实步骤回调更新 case_id/步骤/进度，取消后进入终态', async () => {
    const h = await newHarness();
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await discover(h, ctx);
      const saved = await drive(
        h,
        explorer.saveCaseDefinition(
          {
            dsl: {
              dsl_version: 1,
              name: '进度观测用例',
              target: 'android-fake-1',
              timeout_ms: 120_000,
              evidence: { screenshots: 'none', structures: 'none', metrics: false },
              steps: [
                { action: 'wait_stable', quiet_ms: 50, timeout_ms: 5000 },
                { action: 'metrics', scope: 'target', duration_ms: 60_000, timeout_ms: 70_000 },
              ],
            },
          },
          ctx,
        ),
      );
      const submitted = await drive(
        h,
        explorer.runTask({ target_ids: ['android-fake-1'], definition_id: saved.item.definition_id }, ctx),
      );
      expect(submitted.status).toBe('queued');
      expect(submitted.items[0]).toMatchObject({ progress: 0, step_index: 0, step_total: 2, case_id: null });

      const observed = await waitForRun(
        h,
        ctx,
        submitted.run_id,
        (run) => {
          const item = run.items[0];
          return (
            run.status === 'running' &&
            item?.status === 'running' &&
            typeof item.case_id === 'string' &&
            item.case_id.length > 0 &&
            item.step_index >= 2 &&
            item.progress >= 50
          );
        },
        100,
        120,
      );
      const runningItem = observed.items[0]!;
      expect(runningItem.case_id).toMatch(/^case-/);
      expect(runningItem.step_total).toBe(2);
      expect(runningItem.step_index).toBe(2);
      expect(runningItem.progress).toBe(50);
      expect(observed.progress).toBe(50);
      expect(observed.running_items).toBe(1);
      // running 阶段就已落库真实 case_id，索引可读且不是完成时才伪造。
      const caseAtProgress = await h.engine.core.stateStore.getCase?.(runningItem.case_id!);
      expect(caseAtProgress?.status).toBe('running');

      const cancelled = await drive(h, explorer.cancelTask({ run_id: submitted.run_id }, ctx));
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.items[0]).toMatchObject({
        status: 'cancelled',
        progress: 100,
        case_id: runningItem.case_id,
        finish_reason: 'cancelled',
      });
      expect(cancelled.running_items).toBe(0);
      expect(cancelled.queued_items).toBe(0);
      expect(cancelled.progress).toBe(100);
    } finally {
      await h.close();
    }
  });
});
