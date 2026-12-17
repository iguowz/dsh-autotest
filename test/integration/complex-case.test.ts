import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCaseDefinition } from '../../src/core/case-dsl.js';
import type { CaseResult } from '../../src/contracts/types.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

async function driveCase(h: Harness, promise: Promise<CaseResult>, maxSteps = 2000): Promise<CaseResult> {
  let done = false;
  let value: CaseResult | undefined;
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
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    if (done) break;
    const runtime = h.engine.core.runtimes.get('android-fake-1');
    if (runtime?.state === 'active') h.clock.advance(100);
  }
  if (!done) throw new Error('complex case did not settle in fake-clock steps');
  if (failure !== undefined) throw failure;
  return value as CaseResult;
}

describe('复杂用例示例', () => {
  it('真机备忘录只读复杂巡检示例为合法 DSL v1（不点击破坏性操作）', async () => {
    const raw = await readFile(
      path.resolve('examples', 'cases', 'notepad-complex-readonly.dsl.json'),
      'utf8',
    );
    const normalized = validateCaseDefinition(JSON.parse(raw) as unknown);
    expect(normalized.target).toEqual({ kind: 'android', package: 'com.example.android.notepad' });
    expect(normalized.steps.length).toBe(9);
    expect(normalized.steps.map((step) => step.action)).toEqual([
      'wait_stable',
      'assert',
      'swipe',
      'wait_stable',
      'assert',
      'swipe',
      'wait_stable',
      'metrics',
      'assert',
    ]);
    expect(normalized.evidence).toEqual({
      screenshots: 'each_step',
      structures: 'on_failure',
      metrics: true,
    });
  });

  it('校验并真实执行复杂登录回归示例：多阶段断言、重试、输入脱敏、滑动、指标与时间线证据', async () => {
    const raw = await readFile(
      path.resolve('examples', 'cases', 'complex-autotest-regression.dsl.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    const normalized = validateCaseDefinition(parsed);
    expect(normalized.steps.length).toBe(13);
    const h = await createTestHarness({
      adapter: { mutateOnAct: true },
      config: { targets: { android: { non_ascii_input: 'adb_keyboard' } } },
    });
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run('parent-complex', { case: parsed }, new AbortController().signal),
      );
      expect(
        result.status,
        JSON.stringify(
          {
            finish: result.finish_reason,
            error: result.error,
            failed_step: result.failed_step,
            steps: result.steps.map((step) => ({
              id: step.id,
              status: step.status,
              error: step.error,
              assertions: step.assertions,
            })),
          },
          null,
          2,
        ),
      ).toBe('passed');
      expect(result.finish_reason).toBe('completed');
      expect(result.step_count).toBe(13);
      expect(result.passed_steps).toBe(13);
      expect(result.failed_steps).toBe(0);
      expect(result.not_run_steps).toBe(0);
      expect(result.failed_step).toBeNull();
      expect(result.evidence.evidence_status).toBe('complete');
      expect(result.evidence.complete).toBe(true);
      expect(result.lease?.released).toBe(true);
      expect(result.steps.map((step) => step.id)).toEqual([
        'ready-wait',
        'initial-contract',
        'click-login',
        'wait-after-click',
        'mutation-contract',
        'input-username',
        'wait-after-input',
        'replace-secret',
        'submit-enter',
        'swipe-up',
        'swipe-down',
        'collect-metrics',
        'final-contract',
      ]);
      for (const step of result.steps) {
        expect(step.status).toBe('passed');
        expect(typeof step.started_at_ms).toBe('number');
        expect(typeof step.finished_at_ms).toBe('number');
        expect(step.finished_at_ms!).toBeGreaterThanOrEqual(step.started_at_ms!);
      }
      // 初始/变更/最终三组批量断言全部真实评估，而不是仅检查步骤数量。
      expect(result.steps[1]!.assertions?.map((item) => item.passed)).toEqual([
        true,
        true,
        true,
        true,
        true,
        true,
      ]);
      expect(result.steps[4]!.assertions?.map((item) => item.passed)).toEqual([true, true]);
      expect(result.steps[12]!.assertions?.map((item) => item.passed)).toEqual([true, true, true]);
      expect(result.steps[11]!.metrics).toBeTruthy();

      const actions = h.adapter.actCalls.map((call) => call.action);
      expect(actions).toContain('click');
      expect(actions).toContain('input');
      expect(actions).toContain('set_text');
      expect(actions).toContain('key');
      expect(actions.filter((action) => action === 'swipe')).toHaveLength(2);
      expect(h.adapter.actCalls.find((call) => call.action === 'input')?.params.text).toBe('complex-user');

      const evidence = await h.engine.cases.getEvidence('parent-complex', {
        case_id: result.case_id,
      });
      expect(evidence.integrity.verified).toBe(true);
      expect(evidence.steps?.every((step) => step.status === 'passed')).toBe(true);
      expect(evidence.timeline_total).toBe(evidence.timeline?.length);
      const timeline = evidence.timeline ?? [];
      const images = timeline.filter((item) => item.kind === 'image');
      const logs = timeline.filter((item) => item.kind === 'log');
      expect(images.length).toBeGreaterThanOrEqual(13);
      expect(logs.length).toBeGreaterThanOrEqual(13);
      for (let index = 1; index < timeline.length; index += 1) {
        expect(timeline[index]!.at_ms).toBeGreaterThanOrEqual(timeline[index - 1]!.at_ms);
      }
      // 敏感输入仅以长度摘要存在，不进入报告、日志、时间线或脱敏附件。
      const serialized = JSON.stringify(evidence);
      expect(serialized).not.toContain('S3cret-Complex-Pass!');
      expect(serialized).not.toContain('complex-user');
      const reportText = new TextDecoder().decode(
        (await h.artifacts.read(result.evidence.report_uri!)).bytes,
      );
      expect(reportText).not.toContain('S3cret-Complex-Pass!');
      expect(reportText).not.toContain('complex-user');
      expect(reportText).toContain('mutation-contract');
      expect(reportText).toContain('final-contract');
    } finally {
      await h.close();
    }
  });
});
