import { describe, expect, it } from 'vitest';
import {
  buildEvidenceTimeline,
  type TimelineFileSource,
  type TimelineStepSource,
} from '../../src/optional/explorer/evidence-timeline.js';

type FilePhase = 'before' | 'after' | 'failure';

function imageFile(path: string, step: number | undefined, phase: FilePhase): TimelineFileSource {
  return {
    path,
    kind: 'frame',
    mime: 'image/jpeg',
    bytes: 100,
    ...(step !== undefined ? { step } : {}),
    phase,
  };
}

function jsonFile(
  path: string,
  kind: string,
  step: number | undefined,
  phase?: FilePhase,
): TimelineFileSource {
  return {
    path,
    kind,
    mime: 'application/json',
    bytes: 50,
    ...(step !== undefined ? { step } : {}),
    ...(phase !== undefined ? { phase } : {}),
  };
}

function stepResult(index: number, extra: Partial<TimelineStepSource> = {}): TimelineStepSource {
  return {
    index,
    action: 'assert',
    status: 'passed',
    attempts: 1,
    duration_ms: 100,
    error_code: null,
    ...extra,
  };
}

function globalFile(path: string, kind: string): TimelineFileSource {
  return {
    path,
    kind,
    mime: path.endsWith('.md') ? 'text/markdown' : 'application/json',
    bytes: 10,
  };
}

describe('evidence timeline projection', () => {
  it('orders before → step → after groups while keeping real-time display values', () => {
    const timeline = buildEvidenceTimeline({
      started_at_ms: 1_000,
      finished_at_ms: 3_000,
      steps: [
        {
          index: 1,
          action: 'click',
          status: 'passed',
          attempts: 1,
          duration_ms: 200,
          error_code: null,
          started_at_ms: 1_000,
          finished_at_ms: 1_200,
        },
        {
          index: 2,
          action: 'assert',
          status: 'failed',
          attempts: 1,
          duration_ms: 300,
          error_code: 'CASE_FAILED',
          started_at_ms: 1_300,
          finished_at_ms: 1_600,
        },
      ],
      files: [
        {
          path: 'steps/001_before.jpg',
          kind: 'frame',
          mime: 'image/jpeg',
          bytes: 10,
          step: 1,
          phase: 'before',
        },
        {
          path: 'steps/001_after.jpg',
          kind: 'frame',
          mime: 'image/jpeg',
          bytes: 11,
          step: 1,
          phase: 'after',
        },
        {
          path: 'trees/001_before.safe.json',
          kind: 'tree',
          mime: 'application/json',
          bytes: 12,
          step: 1,
          phase: 'before',
        },
        {
          path: 'steps/002_before.jpg',
          kind: 'frame',
          mime: 'image/jpeg',
          bytes: 13,
          step: 2,
          phase: 'before',
        },
        { path: 'failure/last_static.jpg', kind: 'frame', mime: 'image/jpeg', bytes: 14, phase: 'failure' },
        {
          path: 'failure/context.json',
          kind: 'context',
          mime: 'application/json',
          bytes: 15,
          phase: 'failure',
        },
        { path: 'metrics.jsonl', kind: 'metrics', mime: 'application/x-ndjson', bytes: 16 },
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual([
      'artifact:steps/001_before.jpg',
      'artifact:trees/001_before.safe.json',
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:steps/002_before.jpg',
      'step:2',
      'artifact:failure/last_static.jpg',
      'artifact:failure/context.json',
      'artifact:metrics.jsonl',
    ]);
    expect(timeline.filter((item) => item.kind === 'image')).toHaveLength(4);
    expect(timeline.find((item) => item.id === 'artifact:steps/001_after.jpg')).toMatchObject({
      at_ms: 1_200,
      step: 1,
      phase: 'after',
      media_type: 'image/jpeg',
    });
    expect(timeline.find((item) => item.id === 'step:2')).toMatchObject({
      kind: 'log',
      at_ms: 1_600,
      status: 'failed',
      artifact_path: null,
    });
  });

  it('falls back to action chain timings for legacy reports and omits not_run steps', () => {
    const timeline = buildEvidenceTimeline({
      started_at_ms: 10_000,
      finished_at_ms: 10_900,
      steps: [
        {
          index: 1,
          action: 'wait_stable',
          status: 'passed',
          attempts: 1,
          duration_ms: 200,
          error_code: null,
        },
        { index: 2, action: 'click', status: 'not_run', attempts: 0, duration_ms: 0, error_code: null },
      ],
      action_chain: [{ step: 1, action: 'wait_stable', outcome: 'passed', at: 10_500 }],
      files: [
        {
          path: 'steps/001_after.jpg',
          kind: 'frame',
          mime: 'image/jpeg',
          bytes: 20,
          step: 1,
          phase: 'after',
        },
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual(['step:1', 'artifact:steps/001_after.jpg']);
    expect(timeline[0]?.at_ms).toBe(10_500);
    expect(timeline[1]?.at_ms).toBe(10_500);
  });

  it('handles empty reports without inventing entries', () => {
    expect(buildEvidenceTimeline({ started_at_ms: 0, finished_at_ms: 0, steps: [], files: [] })).toEqual([]);
  });

  it('keeps each step group intact when timestamps tie, invert or are missing', () => {
    const timeline = buildEvidenceTimeline({
      started_at_ms: 50,
      finished_at_ms: 9_000,
      steps: [
        stepResult(1, { action: 'click', started_at_ms: 2_000, finished_at_ms: 2_100 }),
        stepResult(2, { action: 'input', started_at_ms: 2_000, finished_at_ms: 2_100 }),
        // 第 3 步时间戳比前两步更早（倒置）；第 4 步完全缺失时间戳。
        stepResult(3, { started_at_ms: 100, finished_at_ms: 100 }),
        stepResult(4, { action: 'wait_stable', duration_ms: 300 }),
      ],
      // 故意打乱附件输入顺序，并放入同一步骤的多个 before 附件。
      files: [
        imageFile('steps/004_before.jpg', 4, 'before'),
        imageFile('steps/003_after.jpg', 3, 'after'),
        jsonFile('trees/004.after.safe.json', 'tree', 4, 'after'),
        imageFile('steps/001_after.jpg', 1, 'after'),
        imageFile('steps/001_before_b.jpg', 1, 'before'),
        jsonFile('trees/001_before.safe.json', 'tree', 1, 'before'),
        imageFile('steps/002_before.jpg', 2, 'before'),
        imageFile('steps/001_before_a.jpg', 1, 'before'),
        jsonFile('trees/001.after.safe.json', 'tree', 1, 'after'),
        jsonFile('trees/003.after.safe.json', 'tree', 3, 'after'),
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual([
      // 第 1 步：before 图按路径稳定排序，再 before 结构，再步骤事件，再 after。
      'artifact:steps/001_before_a.jpg',
      'artifact:steps/001_before_b.jpg',
      'artifact:trees/001_before.safe.json',
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:trees/001.after.safe.json',
      // 第 2 步只有 before，不伪造 after。
      'artifact:steps/002_before.jpg',
      'step:2',
      // 第 3 步没有 before，仍保持 step 在 after 之前。
      'step:3',
      'artifact:steps/003_after.jpg',
      'artifact:trees/003.after.safe.json',
      // 第 4 步缺时间戳也必须排在第 3 步之后。
      'artifact:steps/004_before.jpg',
      'step:4',
      'artifact:trees/004.after.safe.json',
    ]);
    // 真实时间戳仍原样保留在条目上，只是不参与主排序。
    expect(timeline.find((item) => item.id === 'step:3')?.at_ms).toBe(100);
    expect(timeline.find((item) => item.id === 'step:1')?.at_ms).toBe(2_100);
    expect(timeline.find((item) => item.id === 'step:4')?.at_ms).toBe(9_000);
    expect(timeline.find((item) => item.id === 'artifact:steps/004_before.jpg')?.at_ms).toBe(8_700);
  });

  it('keeps per-step order for legacy reports that only have action-chain timings', () => {
    // 模拟真实旧报告的字段形态：steps 无 started_at_ms/finished_at_ms，只有
    // action_chain 的 at；长耗时步骤的推算起点会被钳制到报告开始时间。
    const timeline = buildEvidenceTimeline({
      started_at_ms: 1_000,
      finished_at_ms: 5_000,
      steps: [
        stepResult(1, { action: 'wait_stable', duration_ms: 3_000 }),
        stepResult(2, { action: 'click', duration_ms: 300 }),
        stepResult(3, { action: 'assert', duration_ms: 5_000 }),
      ],
      action_chain: [
        { step: 1, action: 'wait_stable', outcome: 'passed', at: 1_800 },
        { step: 2, action: 'click', outcome: 'passed', at: 2_100 },
        { step: 3, action: 'assert', outcome: 'passed', at: 4_000 },
      ],
      files: [
        imageFile('steps/003_after.jpg', 3, 'after'),
        imageFile('steps/002_before.jpg', 2, 'before'),
        jsonFile('trees/003.safe.json', 'tree', 3, 'before'),
        imageFile('steps/001_after.jpg', 1, 'after'),
        imageFile('steps/003_before.jpg', 3, 'before'),
        imageFile('steps/002_after.jpg', 2, 'after'),
        jsonFile('trees/001.after.safe.json', 'tree', 1, 'after'),
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual([
      // 第 1 步真实没有 before：仍先步骤事件再 after，且不会被第 3 步的
      // “执行前截图”（推算 at_ms=1000，早于第 1 步）抢到最前面。
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:trees/001.after.safe.json',
      'artifact:steps/002_before.jpg',
      'step:2',
      'artifact:steps/002_after.jpg',
      'artifact:steps/003_before.jpg',
      'artifact:trees/003.safe.json',
      'step:3',
      'artifact:steps/003_after.jpg',
    ]);
    expect(timeline.find((item) => item.id === 'artifact:steps/003_before.jpg')?.at_ms).toBe(1_000);
    expect(timeline.find((item) => item.id === 'step:1')?.at_ms).toBe(1_800);
    expect(timeline.find((item) => item.id === 'step:3')?.at_ms).toBe(4_000);
  });

  it('does not front-load every before shot for legacy reports without any timing metadata', () => {
    const timeline = buildEvidenceTimeline({
      started_at_ms: 10_000,
      finished_at_ms: 20_000,
      steps: [stepResult(1, { duration_ms: 4_000 }), stepResult(2, { duration_ms: 4_000 })],
      files: [
        imageFile('steps/002_after.jpg', 2, 'after'),
        imageFile('steps/001_before.jpg', 1, 'before'),
        imageFile('steps/002_before.jpg', 2, 'before'),
        imageFile('steps/001_after.jpg', 1, 'after'),
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual([
      'artifact:steps/001_before.jpg',
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:steps/002_before.jpg',
      'step:2',
      'artifact:steps/002_after.jpg',
    ]);
    // 旧字段回退逻辑保持不变：before 用推算起点，step/after 用回退完成时间。
    expect(timeline.find((item) => item.id === 'artifact:steps/001_before.jpg')?.at_ms).toBe(16_000);
    expect(timeline.find((item) => item.id === 'artifact:steps/002_before.jpg')?.at_ms).toBe(16_000);
    expect(timeline.find((item) => item.id === 'step:1')?.at_ms).toBe(20_000);
    expect(timeline.find((item) => item.id === 'step:2')?.at_ms).toBe(20_000);
  });

  it('anchors failure evidence after the failed step and puts global attachments last', () => {
    const timeline = buildEvidenceTimeline({
      started_at_ms: 1_000,
      finished_at_ms: 9_000,
      steps: [
        stepResult(1, { started_at_ms: 1_000, finished_at_ms: 2_000, duration_ms: 1_000 }),
        stepResult(2, {
          status: 'failed',
          error_code: 'CASE_FAILED',
          started_at_ms: 2_000,
          finished_at_ms: 3_000,
          duration_ms: 1_000,
        }),
        stepResult(3, { status: 'not_run', attempts: 0, duration_ms: 0 }),
      ],
      files: [
        globalFile('summary.md', 'summary'),
        jsonFile('failure/context.json', 'context', undefined),
        imageFile('steps/002_after.jpg', 2, 'after'),
        globalFile('metrics.jsonl', 'metrics'),
        jsonFile('trees/002.safe.json', 'tree', 2, 'before'),
        imageFile('failure/last_static.jpg', undefined, 'failure'),
        imageFile('steps/001_after.jpg', 1, 'after'),
        globalFile('health.json', 'health'),
        imageFile('steps/002_before.jpg', 2, 'before'),
        jsonFile('failure/last_static.safe.json', 'tree', undefined, 'failure'),
        jsonFile('trees/001.safe.json', 'tree', 1, 'before'),
        globalFile('run.json', 'run_marker'),
        imageFile('steps/001_before.jpg', 1, 'before'),
        jsonFile('trees/001.after.safe.json', 'tree', 1, 'after'),
        jsonFile('trees/002.after.safe.json', 'tree', 2, 'after'),
        globalFile('report.json', 'report'),
      ],
    });
    const ids = timeline.map((item) => item.id);
    expect(ids).toEqual([
      'artifact:steps/001_before.jpg',
      'artifact:trees/001.safe.json',
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:trees/001.after.safe.json',
      'artifact:steps/002_before.jpg',
      'artifact:trees/002.safe.json',
      'step:2',
      'artifact:steps/002_after.jpg',
      'artifact:trees/002.after.safe.json',
      // 失败现场紧跟失败步骤的 after 快照之后，先截图再结构/上下文。
      'artifact:failure/last_static.jpg',
      'artifact:failure/context.json',
      'artifact:failure/last_static.safe.json',
      // 全局附件统一在所有步骤组之后，按路径稳定排序。
      'artifact:health.json',
      'artifact:metrics.jsonl',
      'artifact:report.json',
      'artifact:run.json',
      'artifact:summary.md',
    ]);
    expect(ids).not.toContain('step:3');
    const afterTreeIndex = ids.indexOf('artifact:trees/002.after.safe.json');
    expect(ids.indexOf('artifact:failure/last_static.jpg')).toBe(afterTreeIndex + 1);
    expect(ids.indexOf('artifact:health.json')).toBeGreaterThan(ids.indexOf('artifact:failure/context.json'));
    expect(timeline.find((item) => item.id === 'artifact:failure/last_static.jpg')?.at_ms).toBe(3_000);
    expect(timeline.find((item) => item.id === 'artifact:metrics.jsonl')?.at_ms).toBe(9_000);
  });

  it('places unanchored failure evidence after all steps but before global attachments', () => {
    // 报告级失败但没有任何 failed/cancelled 步骤（如启动阶段失败）：failure 附件
    // 仍要有确定位置，不能掉到全局附件之后或丢失。
    const timeline = buildEvidenceTimeline({
      started_at_ms: 1_000,
      finished_at_ms: 2_000,
      steps: [
        stepResult(1, { started_at_ms: 1_000, finished_at_ms: 1_500, duration_ms: 500 }),
        stepResult(2, { status: 'not_run', attempts: 0, duration_ms: 0 }),
      ],
      files: [
        globalFile('report.json', 'report'),
        imageFile('failure/last_static.jpg', undefined, 'failure'),
        imageFile('steps/001_after.jpg', 1, 'after'),
        jsonFile('failure/context.json', 'context', undefined),
        globalFile('health.json', 'health'),
        imageFile('steps/001_before.jpg', 1, 'before'),
      ],
    });
    expect(timeline.map((item) => item.id)).toEqual([
      'artifact:steps/001_before.jpg',
      'step:1',
      'artifact:steps/001_after.jpg',
      'artifact:failure/last_static.jpg',
      'artifact:failure/context.json',
      'artifact:health.json',
      'artifact:report.json',
    ]);
  });

  it('projects a before-shot action overlay without copying it to other entries', () => {
    const overlay = {
      schema_version: 1 as const,
      action: 'swipe' as const,
      coordinate_space: 'image_px' as const,
      image_width: 64,
      image_height: 96,
      swipe: { from: { x: 1, y: 2 }, to: { x: 9, y: 10 }, duration_ms: 100 },
    };
    const timeline = buildEvidenceTimeline({
      started_at_ms: 1_000,
      finished_at_ms: 2_000,
      steps: [stepResult(1, { action: 'swipe', started_at_ms: 1_000, finished_at_ms: 1_500 })],
      files: [
        { ...imageFile('steps/001_before.jpg', 1, 'before'), action_overlay: overlay },
        imageFile('steps/001_after.jpg', 1, 'after'),
      ],
    });
    expect(timeline.find((item) => item.id === 'artifact:steps/001_before.jpg')?.action_overlay).toEqual(
      overlay,
    );
    expect(timeline.find((item) => item.id === 'artifact:steps/001_after.jpg')).not.toHaveProperty(
      'action_overlay',
    );
  });
});
