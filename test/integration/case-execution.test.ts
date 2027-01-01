import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import type { CaseResult } from '../../src/contracts/types.js';
import { decodeImage } from '../../src/core/image-codec.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

async function driveCase(
  h: Harness,
  promise: Promise<CaseResult>,
  maxSteps = 800,
  advanceClock = true,
): Promise<CaseResult> {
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
    await settle(6);
    // Real evidence writes use fsync; after the case releases its resources there
    // is no reason to advance the fake clock while those real I/O promises settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 3));
    if (done) break;
    const runtime = h.engine.core.runtimes.get('android-fake-1');
    if (advanceClock && runtime?.state === 'active') h.clock.advance(100);
  }
  if (!done) throw new Error('case drive did not settle in fake-clock steps');
  if (failure !== undefined) throw failure;
  return value as CaseResult;
}

const FULL_CAPS = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'key_events',
  'launch',
  'install',
  'uninstall',
  'navigate',
  'with_origin',
  'frame_tree',
  'coordinate_transform',
  'foreground_app',
] as const;

describe('CaseRunner DSL execution and evidence modes', () => {
  it('executes every linear step action, assertion form and metrics step, producing complete redacted evidence', async () => {
    const apkDir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-case-apk-'));
    const apkPath = path.join(apkDir, 'app.apk');
    await writeFile(apkPath, 'dummy-apk');
    const h = await createTestHarness({
      adapter: { capabilities: [...FULL_CAPS] },
      config: {
        safety: { allow_install: true, allow_uninstall: true, allowed_apk_dirs: [apkDir] },
        targets: { android: { non_ascii_input: 'adb_keyboard' } },
      },
    });
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '全动作用例',
              description: '覆盖线性步骤矩阵',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'each_step', metrics: true },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'click',
                  action: 'click',
                  by: { type: 'id', value: 'btn_login' },
                  wait: { stable: false },
                },
                {
                  id: 'swipe',
                  action: 'swipe',
                  from: { x: 1, y: 2 },
                  to: { x: 9, y: 10 },
                  duration_ms: 100,
                  wait: { stable: false },
                },
                {
                  id: 'input',
                  action: 'input',
                  by: { type: 'id', value: 'input_user' },
                  text: 'abc123',
                  wait: { stable: false },
                },
                {
                  id: 'settext',
                  action: 'set_text',
                  by: { type: 'id', value: 'input_user' },
                  text: '中文😀',
                  wait: { stable: false },
                },
                { id: 'key', action: 'key', key: 'enter', wait: { stable: false } },
                { id: 'home', action: 'home', wait: { stable: false } },
                { id: 'back', action: 'back', wait: { stable: false } },
                {
                  id: 'launch',
                  action: 'launch',
                  app: 'com.example.app',
                  activity: '.MainActivity',
                  wait: { stable: false },
                },
                {
                  id: 'install',
                  action: 'install',
                  app: 'com.example.app',
                  apk_path: apkPath,
                  wait: { stable: false },
                },
                {
                  id: 'uninstall',
                  action: 'uninstall',
                  app: 'com.example.app',
                  keep_data: true,
                  wait: { stable: false },
                },
                {
                  id: 'navigate',
                  action: 'navigate',
                  url: 'https://example.com/next',
                  wait: { stable: false },
                },
                { id: 'switch', action: 'switch_context', frame_path: ['main'] },
                {
                  id: 'single',
                  action: 'assert',
                  that: 'element_exists',
                  by: { type: 'id', value: 'btn_login' },
                },
                {
                  id: 'batch',
                  action: 'assert',
                  assertions: [
                    {
                      id: 'a1',
                      that: 'text_contains',
                      by: { type: 'text', value: '欢迎使用' },
                      expected: '欢迎',
                    },
                    {
                      id: 'a2',
                      that: 'count',
                      by: { type: 'role', value: 'button' },
                      expected: 1,
                      op: 'gte',
                    },
                  ],
                  continue_on_failure: false,
                },
                { id: 'metrics', action: 'metrics', scope: 'target', duration_ms: 1000 },
              ],
            },
            evidence: { metrics: true },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(result.exit_code).toBe(0);
      expect(result.finish_reason).toBe('completed');
      expect(result.step_count).toBe(16);
      expect(result.passed_steps).toBe(16);
      expect(result.failed_steps).toBe(0);
      expect(result.not_run_steps).toBe(0);
      expect(result.failed_step).toBeNull();
      expect(result.steps[3]!.input_summary).toEqual({ text_length: 6, redacted: true });
      expect(result.steps[4]!.input_summary).toEqual({ text_length: 3, redacted: true });
      // 点击/滑动步骤保存与操作前帧同坐标空间的叠加几何：元素点击取 bounds 中心，
      // 滑动保留起止点与时长；非几何步骤不应凭空生成 overlay。
      expect(result.steps[0]!.action_overlay).toBeUndefined();
      expect(result.steps[1]!.action_overlay).toMatchObject({
        action: 'click',
        coordinate_space: 'image_px',
        click: { x: 28, y: 18 },
      });
      expect(result.steps[2]!.action_overlay).toMatchObject({
        action: 'swipe',
        coordinate_space: 'image_px',
        swipe: { from: { x: 1, y: 2 }, to: { x: 9, y: 10 }, duration_ms: 100 },
      });
      expect(result.steps[13]!.assertions?.[0]!.passed).toBe(true);
      expect(result.steps[14]!.assertions?.every((item) => item.passed)).toBe(true);
      expect(result.steps[15]!.metrics).toBeTruthy();
      expect(result.lease?.released).toBe(true);
      expect(result.evidence.evidence_status).toBe('complete');
      expect(result.evidence.complete).toBe(true);
      expect(result.evidence.artifact_count).toBeGreaterThan(10);
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths).toContain('steps/001_after.jpg');
      expect(paths).toContain('steps/002_before.jpg');
      const beforeFiles = read.manifest.files.filter(
        (file) => file.kind === 'frame' && file.phase === 'before',
      );
      expect(beforeFiles.every((file) => file.mime === 'image/jpeg')).toBe(true);
      expect(
        read.manifest.files.find((file) => file.path === 'steps/002_before.jpg')?.action_overlay,
      ).toEqual(result.steps[1]!.action_overlay);
      expect(
        read.manifest.files.find((file) => file.path === 'steps/003_before.jpg')?.action_overlay,
      ).toEqual(result.steps[2]!.action_overlay);
      // 操作后截图和未执行几何动作的步骤前截图不得携带叠加坐标。
      expect(
        read.manifest.files.find((file) => file.path === 'steps/002_after.jpg')?.action_overlay,
      ).toBeUndefined();
      expect(
        read.manifest.files.find((file) => file.path === 'steps/001_before.jpg')?.action_overlay,
      ).toBeUndefined();
      const treePath = paths.find((p) => p.startsWith('trees/') && p.endsWith('.safe.json'));
      expect(treePath).toBeTruthy();
      expect(paths).toContain('metrics.jsonl');
      expect(paths).toContain('report.json');
      expect(paths).toContain('summary.md');
      expect(paths).toContain('health.json');
      const treeText = new TextDecoder().decode(
        (await h.artifacts.read('automation://evidence/' + result.case_id + '/' + treePath!)).bytes,
      );
      expect(treeText).not.toContain('hunter2-secret');
      expect(treeText).toContain('[REDACTED]');
      const metricsText = new TextDecoder().decode(
        (await h.artifacts.read('automation://evidence/' + result.case_id + '/metrics.jsonl')).bytes,
      );
      expect(metricsText).toContain('"step":16');
      const reportText = new TextDecoder().decode(
        (await h.artifacts.read(result.evidence.report_uri!)).bytes,
      );
      expect(reportText).not.toContain('hunter2-secret');
      expect(reportText).not.toContain('中文😀');
      const evidence = await h.engine.evidence.getEvidence(
        'parent',
        { case_id: result.case_id },
        new AbortController().signal,
      );
      expect(evidence.integrity.verified).toBe(true);
      const timeline = evidence.timeline ?? [];
      const clickBefore = timeline.find(
        (item) => item.kind === 'image' && item.step === 2 && item.phase === 'before',
      );
      const swipeBefore = timeline.find(
        (item) => item.kind === 'image' && item.step === 3 && item.phase === 'before',
      );
      const clickAfter = timeline.find(
        (item) => item.kind === 'image' && item.step === 2 && item.phase === 'after',
      );
      expect(clickBefore?.action_overlay).toEqual(result.steps[1]!.action_overlay);
      expect(swipeBefore?.action_overlay).toEqual(result.steps[2]!.action_overlay);
      expect(clickAfter).toBeDefined();
      expect(clickAfter?.action_overlay).toBeUndefined();
      expect(
        evidence.artifacts.items.find((item) => item.path === clickBefore?.artifact_path)?.action_overlay,
      ).toEqual(result.steps[1]!.action_overlay);
      // The default listing cap is 50; this run has more artifacts because of each_step evidence.
      expect(evidence.artifacts.truncated).toBe(true);
      const all = await h.engine.evidence.getEvidence(
        'parent',
        { case_id: result.case_id, limit: 200 },
        new AbortController().signal,
      );
      expect(all.artifacts.truncated).toBe(false);
      expect(all.artifacts.items).toHaveLength(result.evidence.artifact_count!);
      const limited = await h.engine.evidence.getEvidence(
        'parent',
        { case_id: result.case_id, limit: 2 },
        new AbortController().signal,
      );
      expect(limited.artifacts.items).toHaveLength(2);
      expect(limited.artifacts.truncated).toBe(true);
      expect(h.adapter.actCalls.length).toBe(11);
    } finally {
      await h.close();
      await rm(apkDir, { recursive: true, force: true });
    }
  });

  it('waits for the first action frame before staging before evidence and overlay', async () => {
    const h = await createTestHarness({ adapter: { mutateOnAct: true } });
    try {
      // 闸门让首次采集晚于用例启动：复现真机/慢采集通道里第一个动作步骤开始时
      // 尚无任何可执行帧的场景，确保修复不是依赖偶然已发布的帧。
      let releaseCapture: () => void = () => {};
      h.adapter.captureDelayGate = new Promise<void>((resolve) => {
        releaseCapture = resolve;
      });
      const pending = h.engine.cases.run(
        'parent',
        {
          case: {
            dsl_version: 1,
            name: '首步动作操作前证据',
            target: 'android-fake-1',
            evidence: { screenshots: 'each_step', structures: 'each_step' },
            steps: [
              {
                id: 'first-click',
                action: 'click',
                by: { type: 'id', value: 'btn_login' },
                wait: { stable: true, quiet_ms: 100, timeout_ms: 5000 },
              },
            ],
          },
        },
        new AbortController().signal,
      );
      await settle(20);
      releaseCapture();
      const result = await driveCase(h, pending);
      expect(result.status).toBe('passed');
      const first = result.steps[0]!;
      expect(first.frame_seq_before).toEqual(expect.any(Number));
      expect(first.action_overlay).toMatchObject({ action: 'click' });
      const evidence = await h.engine.evidence.getEvidence(
        'parent',
        { case_id: result.case_id, limit: 200 },
        new AbortController().signal,
      );
      const before = evidence.artifacts.items.find((item) => item.path === 'steps/001_before.jpg');
      expect(before).toBeDefined();
      expect(before?.action_overlay).toEqual(first.action_overlay);
      expect(evidence.artifacts.items.some((item) => item.path === 'steps/001_after.jpg')).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('retries retryable read errors with the same step config, but never retries deterministic assertion failures', async () => {
    const h = await createTestHarness();
    try {
      const observation = h.engine.observation;
      const original = observation.assertBatch.bind(observation);
      let attempts = 0;
      observation.assertBatch = (async (...args: Parameters<typeof original>) => {
        attempts += 1;
        if (attempts === 1) {
          throw new AutomationError('FRAME_STALE', 'transient frame stale', { retryable: true });
        }
        return original(...args);
      }) as typeof observation.assertBatch;
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '读步骤重试',
              target: 'android-fake-1',
              steps: [
                {
                  action: 'assert',
                  retry: { max_attempts: 2, backoff_ms: 10 },
                  that: 'element_exists',
                  by: { type: 'id', value: 'btn_login' },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(attempts).toBe(2);
      expect(result.steps[0]!.attempts).toBe(2);
      expect(result.steps[0]!.status).toBe('passed');
    } finally {
      await h.close();
    }
  });

  it('stops on assertion failure, marks remaining assertions/steps not_run, and finalizes on_failure evidence with failure context', async () => {
    const h = await createTestHarness();
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '断言失败取证',
              target: 'android-fake-1',
              evidence: { screenshots: 'on_failure', structures: 'on_failure' },
              steps: [
                {
                  action: 'wait_stable',
                  quiet_ms: 0,
                },
                {
                  action: 'assert',
                  assertions: [
                    { id: 'fail', that: 'element_exists', by: { type: 'id', value: 'no_such_element' } },
                    { id: 'skipped', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                  ],
                  continue_on_failure: false,
                },
                { action: 'home' },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('failed');
      expect(result.exit_code).toBe(3);
      expect(result.finish_reason).toBe('assertion_failed');
      expect(result.error?.code).toBe('CASE_FAILED');
      expect(result.failed_step).toBe(2);
      expect(result.passed_steps).toBe(1);
      expect(result.failed_steps).toBe(1);
      expect(result.not_run_steps).toBe(1);
      expect(result.steps[1]!.assertions?.[0]).toMatchObject({ passed: false, reason: 'element_not_found' });
      expect(result.steps[1]!.assertions?.[1]).toMatchObject({ passed: false, reason: 'not_run' });
      expect(result.steps[2]!.status).toBe('not_run');
      expect(result.evidence.evidence_status).toBe('complete');
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths).toContain('failure/context.json');
      expect(paths).toContain('failure/last_static.jpg');
      expect(paths).toContain('failure/last_static.safe.json');
      expect(paths.some((p) => p.startsWith('steps/002_'))).toBe(true);
      expect(read.report.failure_context?.failed_step).toBe(2);
      expect(read.report.failure_context?.last_static?.available).toBe(true);
      const summary = new TextDecoder().decode(
        (await h.artifacts.read('automation://evidence/' + result.case_id + '/summary.md')).bytes,
      );
      expect(summary).toContain('assertion_failed');
      expect(summary).toContain('失败上下文');
    } finally {
      await h.close();
    }
  });

  it('cancels a running case via the caller signal with exit 5 and no unstarted steps', async () => {
    const h = await createTestHarness();
    try {
      const controller = new AbortController();
      const promise = h.engine.cases.run(
        'parent',
        {
          case: {
            dsl_version: 1,
            name: '取消用例',
            target: 'android-fake-1',
            steps: [{ action: 'wait_stable', quiet_ms: 1000, timeout_ms: 10_000 }, { action: 'home' }],
          },
        },
        controller.signal,
      );
      // Wait until attach completed and wait_stable has taken its STATIC holder,
      // then cancel while the step is waiting for a frame (no fake clock advance).
      let inStep = false;
      for (let i = 0; i < 300 && !inStep; i += 1) {
        await settle(10);
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        const rt = h.engine.core.runtimes.get('android-fake-1');
        inStep = rt?.state === 'active' && rt.holders.size >= 2;
      }
      expect(inStep).toBe(true);
      controller.abort(new Error('user cancelled'));
      const result = await driveCase(h, promise, 800, false);
      expect(result.status).toBe('cancelled');
      expect(result.exit_code).toBe(5);
      expect(result.finish_reason).toBe('cancelled');
      expect(result.error?.code).toBe('CASE_CANCELLED');
      expect(result.steps[0]!.status).toBe('cancelled');
      expect(result.steps[1]!.status).toBe('not_run');
      expect(result.evidence.evidence_status).toBe('complete');
      const read = await h.artifacts.readCase(result.case_id);
      expect(read.report.finish_reason).toBe('cancelled');
      expect(read.report.failure_context?.failed_step).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('reports startup failures as structured failed results with complete incomplete-context evidence', async () => {
    const h = await createTestHarness({ config: { safety: { allowed_packages: ['com.other.allowed'] } } });
    try {
      // The FakeAdapter target is bound to com.example.app, so attach is denied by policy.
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '启动失败',
              target: 'android-fake-1',
              steps: [{ action: 'home' }],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('failed');
      expect(result.finish_reason).toBe('startup_failed');
      expect(result.error?.code).toBe('PERMISSION_DENIED');
      expect(result.exit_code).toBe(3);
      expect(result.steps[0]!.status).toBe('not_run');
      expect(result.evidence.evidence_status).toBe('complete');
      const read = await h.artifacts.readCase(result.case_id);
      expect(read.report.failure_context).not.toBeNull();
      expect(read.report.failure_context?.last_static).toBeNull();
      expect(read.manifest.files.map((f) => f.path)).toContain('failure/context.json');
    } finally {
      await h.close();
    }
  });

  it('fails a step with CASE_TIMEOUT when its remaining budget cannot satisfy quiet_ms, and enforces total case timeout', async () => {
    const h = await createTestHarness();
    try {
      const stepTimeout = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '步骤超时',
              target: 'android-fake-1',
              steps: [{ action: 'wait_stable', quiet_ms: 5000, timeout_ms: 1000 }],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(stepTimeout.status).toBe('failed');
      expect(stepTimeout.exit_code).toBe(3);
      expect(stepTimeout.finish_reason).toBe('timeout');
      expect(stepTimeout.steps[0]!.error_code).toBe('CASE_TIMEOUT');
      expect(stepTimeout.evidence.evidence_status).toBe('complete');
      // A case with a step budget too short for its wait: fake clock is advanced by driveCase so timeout is reached.
      const caseTimeout = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '总超时',
              target: 'android-fake-1',
              timeout_ms: 1000,
              steps: [{ action: 'metrics', duration_ms: 5000 }, { action: 'home' }],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(caseTimeout.status).toBe('failed');
      expect(caseTimeout.finish_reason).toBe('timeout');
      expect(caseTimeout.steps[0]!.error_code).toBe('CASE_TIMEOUT');
      expect(caseTimeout.steps[1]!.status).toBe('not_run');
    } finally {
      await h.close();
    }
  });

  it('detects heartbeat lease loss during a long step, aborts it and finalizes with lease_lost', async () => {
    const h = await createTestHarness();
    try {
      const manager = h.engine.core.leaseManager;
      const originalRenew = manager.renew.bind(manager);
      let renewCalls = 0;
      manager.renew = ((input: Parameters<typeof originalRenew>[0]) => {
        renewCalls += 1;
        if (renewCalls >= 1) {
          throw new AutomationError('LEASE_EXPIRED', 'simulated lease loss', { retryable: false });
        }
        return originalRenew(input);
      }) as typeof manager.renew;
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '租约丢失',
              target: 'android-fake-1',
              steps: [{ action: 'metrics', duration_ms: 15_000 }, { action: 'home' }],
            },
          },
          new AbortController().signal,
        ),
        260,
      );
      expect(renewCalls).toBe(1);
      expect(result.status).toBe('failed');
      expect(result.finish_reason).toBe('lease_lost');
      expect(result.error?.code).toBe('LEASE_EXPIRED');
      expect(result.exit_code).toBe(4);
      expect(result.steps[0]!.error_code).toBe('LEASE_EXPIRED');
      expect(result.steps[1]!.status).toBe('not_run');
      expect(result.lease?.released).toBe(true);
      expect(result.evidence.evidence_status).toBe('complete');
      const read = await h.artifacts.readCase(result.case_id);
      expect(read.report.finish_reason).toBe('lease_lost');
    } finally {
      await h.close();
    }
  });

  it('supports evidence mode none without writing step artifacts', async () => {
    const h = await createTestHarness();
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '无步骤附件',
              target: 'android-fake-1',
              evidence: { screenshots: 'none', structures: 'none', metrics: false },
              steps: [
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                { action: 'metrics' },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths.some((p) => p.startsWith('steps/'))).toBe(false);
      expect(paths.some((p) => p.startsWith('trees/'))).toBe(false);
      expect(paths).not.toContain('metrics.jsonl');
      expect(paths).toContain('report.json');
    } finally {
      await h.close();
    }
  });

  it('reads and serializes a reused static frame only once for per-step evidence', async () => {
    const h = await createTestHarness();
    try {
      const readSpy = vi.spyOn(h.artifacts, 'read');
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '复用静态帧证据',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'each_step' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'input_user' } },
                { action: 'assert', that: 'element_exists', by: { type: 'text', value: '欢迎使用' } },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      const frameReads = readSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((uri) => uri.startsWith('automation://frames/'));
      expect(frameReads.length).toBeGreaterThan(0);
      expect(new Set(frameReads).size).toBe(frameReads.length);
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths.filter((filePath) => filePath.startsWith('steps/')).length).toBeGreaterThanOrEqual(2);
      expect(paths.filter((filePath) => filePath.startsWith('trees/')).length).toBeGreaterThanOrEqual(2);
    } finally {
      await h.close();
    }
  });

  it('fills an after screenshot from the live redacted frame when action post-wait times out', async () => {
    const h = await createTestHarness();
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '动作后实时快照补证',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'each_step' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'click',
                  action: 'click',
                  by: { type: 'id', value: 'btn_login' },
                  // 屏幕不变化且静默窗口远大于超时：动作已 applied，但不会
                  // 产生新的稳定帧，正是旧实现缺少 after 截图的场景。
                  wait: { stable: true, quiet_ms: 5000, timeout_ms: 200 },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(result.steps[1]!.status).toBe('passed');
      expect(result.steps[1]!.post_wait).toMatchObject({ stable: false, timed_out: true });
      expect(result.steps[1]!.frame_seq_after).toBeNull();
      expect(result.steps[1]!.action_overlay).toMatchObject({ action: 'click' });
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths).toContain('steps/002_before.jpg');
      expect(paths).toContain('steps/002_after.jpg');
      expect(paths).toContain('trees/002.after.safe.json');
      const after = read.manifest.files.find((file) => file.path === 'steps/002_after.jpg');
      expect(after).toMatchObject({ step: 2, phase: 'after', mime: 'image/jpeg' });
      expect(after?.action_overlay).toBeUndefined();
      const bytes = (await h.artifacts.read(after!.uri)).bytes;
      expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      const before = read.manifest.files.find((file) => file.path === 'steps/002_before.jpg');
      expect(before?.action_overlay).toEqual(result.steps[1]!.action_overlay);
      const report = JSON.parse(
        new TextDecoder().decode((await h.artifacts.read(result.evidence.report_uri!)).bytes),
      ) as { steps: Array<{ artifacts?: string[] }> };
      expect(report.steps[1]!.artifacts).toEqual(
        expect.arrayContaining(['steps/002_before.jpg', 'steps/002_after.jpg']),
      );
      const evidence = await h.engine.evidence.getEvidence(
        'parent',
        { case_id: result.case_id, limit: 200 },
        new AbortController().signal,
      );
      const afterItem = evidence.timeline?.find((item) => item.artifact_path === 'steps/002_after.jpg');
      expect(afterItem).toMatchObject({ step: 2, phase: 'after', kind: 'image' });
      expect(afterItem?.action_overlay).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('uses only post-dispatch frames for swipe after evidence and captures a fresh settled frame', async () => {
    const h = await createTestHarness();
    try {
      const originalAct = h.adapter.act.bind(h.adapter);
      h.adapter.act = async (cmd, ctx) => {
        if (cmd.action === 'swipe') {
          const runtime = h.engine.core.runtimes.get('android-fake-1')!;
          // 模拟动作进行中已采集到一张实时帧（旧实现会把它当作 after 截图）。
          h.engine.core.requestLiveObservation(runtime);
          await settle(8);
          await new Promise<void>((resolve) => setTimeout(resolve, 30));
          h.clock.advance(100);
          // 手势结束后界面才真正更新为新画面。
          h.adapter.emitChange({ color: [200, 10, 10] });
          return { outcome: 'applied', detail: { action: 'swipe' } };
        }
        return originalAct(cmd, ctx);
      };
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '滑动后截图时序',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'each_step' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'swipe',
                  action: 'swipe',
                  from: { x: 10, y: 20 },
                  to: { x: 50, y: 70 },
                  duration_ms: 200,
                  wait: { stable: false },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(result.steps[1]!.status).toBe('passed');
      expect(result.steps[1]!.action_overlay).toMatchObject({ action: 'swipe' });
      const read = await h.artifacts.readCase(result.case_id);
      const before = read.manifest.files.find((file) => file.path === 'steps/002_before.jpg');
      const after = read.manifest.files.find((file) => file.path === 'steps/002_after.jpg');
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      const beforeBytes = (await h.artifacts.read(before!.uri)).bytes;
      const afterBytes = (await h.artifacts.read(after!.uri)).bytes;
      // after 必须是滑动结束并更新后的新画面（颜色已变），而非动作前/动作中的帧。
      expect(Buffer.from(afterBytes).equals(Buffer.from(beforeBytes))).toBe(false);
      expect(after?.action_overlay).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('keeps sampling swipe after evidence until two consecutive frames match', async () => {
    const h = await createTestHarness();
    try {
      const originalAct = h.adapter.act.bind(h.adapter);
      const originalCapture = h.adapter.capture.bind(h.adapter);
      let animating = false;
      let realtimeCaptures = 0;
      h.adapter.act = async (cmd, ctx) => {
        if (cmd.action === 'swipe') {
          // 触摸事件注入结束瞬间页面仍处于跨页/惯性动画第一帧（黄色）。
          h.adapter.emitChange({ color: [240, 240, 10] });
          animating = true;
          return { outcome: 'applied', detail: { action: 'swipe' } };
        }
        return originalAct(cmd, ctx);
      };
      h.adapter.capture = async (req, ctx) => {
        const raw = await originalCapture(req, ctx);
        if (animating && req.need.pair === false) {
          realtimeCaptures += 1;
          // 每次补采后动画继续推进：黄 -> 绿 -> 红 -> 稳定红。
          if (realtimeCaptures === 1) h.adapter.emitChange({ color: [10, 240, 10] });
          else if (realtimeCaptures === 2) h.adapter.emitChange({ color: [240, 10, 10] });
        }
        return raw;
      };
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '滑动动画稳定后取证',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'on_failure' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'swipe',
                  action: 'swipe',
                  from: { x: 10, y: 20 },
                  to: { x: 50, y: 70 },
                  duration_ms: 200,
                  // 智能等待在动画早期即超时，模拟慢采集通道只采到单帧的情况。
                  wait: { stable: true, quiet_ms: 5000, timeout_ms: 200 },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(realtimeCaptures).toBeGreaterThanOrEqual(3);
      const read = await h.artifacts.readCase(result.case_id);
      const before = read.manifest.files.find((file) => file.path === 'steps/002_before.jpg');
      const after = read.manifest.files.find((file) => file.path === 'steps/002_after.jpg');
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      const beforePixels = decodeImage((await h.artifacts.read(before!.uri)).bytes);
      const afterPixels = decodeImage((await h.artifacts.read(after!.uri)).bytes);
      const center = (pixels: typeof afterPixels) => {
        const index = (Math.floor(pixels.height / 2) * pixels.width + Math.floor(pixels.width / 2)) * 4;
        return [pixels.rgba[index]!, pixels.rgba[index + 1]!, pixels.rgba[index + 2]!];
      };
      const settledColor = center(afterPixels);
      // after 必须是动画结束后的稳定红色，而不是中间的黄/绿帧或动作前画面。
      expect(settledColor[0]).toBeGreaterThan(180);
      expect(settledColor[1]).toBeLessThan(80);
      expect(settledColor[2]).toBeLessThan(80);
      expect(center(beforePixels)).not.toEqual(settledColor);
    } finally {
      await h.close();
    }
  });

  it('accepts small tree differences when confirming swipe after stability', async () => {
    const h = await createTestHarness();
    try {
      const originalAct = h.adapter.act.bind(h.adapter);
      const originalCapture = h.adapter.capture.bind(h.adapter);
      let animating = false;
      let realtimeCaptures = 0;
      h.adapter.act = async (cmd, ctx) => {
        if (cmd.action === 'swipe') {
          h.adapter.emitChange({ color: [240, 10, 10] });
          animating = true;
          return { outcome: 'applied', detail: { action: 'swipe' } };
        }
        return originalAct(cmd, ctx);
      };
      h.adapter.capture = async (req, ctx) => {
        const raw = await originalCapture(req, ctx);
        if (animating && req.need.pair === false) {
          realtimeCaptures += 1;
          // 每次补采后仅一个文本节点变化（类似时钟/计数跳动），画面不变。
          h.adapter.emitChange({ text: `时钟 ${realtimeCaptures}` });
        }
        return raw;
      };
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '滑动稳定放宽比较',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'on_failure' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'swipe',
                  action: 'swipe',
                  from: { x: 10, y: 20 },
                  to: { x: 50, y: 70 },
                  duration_ms: 200,
                  wait: { stable: false },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      // 放宽后两帧（画面相同、文本节点略变）即可判定稳定，不要求哈希完全一致。
      expect(realtimeCaptures).toBe(2);
      const read = await h.artifacts.readCase(result.case_id);
      const after = read.manifest.files.find((file) => file.path === 'steps/002_after.jpg');
      expect(after).toBeDefined();
      const pixels = decodeImage((await h.artifacts.read(after!.uri)).bytes);
      const offset = (Math.floor(pixels.height / 2) * pixels.width + Math.floor(pixels.width / 2)) * 4;
      expect(pixels.rgba[offset]!).toBeGreaterThan(180);
      expect(pixels.rgba[offset + 1]!).toBeLessThan(80);
    } finally {
      await h.close();
    }
  });

  it('settles smart post-action wait from fast live observations instead of waiting for a static frame', async () => {
    const h = await createTestHarness({ adapter: { mutateOnAct: true } });
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '动作后智能等待收敛',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'on_failure' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'click',
                  action: 'click',
                  by: { type: 'id', value: 'btn_login' },
                  wait: { stable: true, quiet_ms: 100, timeout_ms: 5000 },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(result.steps[1]!.status).toBe('passed');
      expect(result.steps[1]!.post_wait).toMatchObject({
        requested: true,
        stable: true,
        timed_out: false,
        strategy: 'smart',
        changed: true,
      });
      expect(result.steps[1]!.duration_ms).toBeLessThan(2500);
      expect(result.steps[1]!.action_overlay).toMatchObject({ action: 'click' });
      const read = await h.artifacts.readCase(result.case_id);
      const paths = read.manifest.files.map((file) => file.path);
      expect(paths).toContain('steps/002_after.jpg');
    } finally {
      await h.close();
    }
  });

  it('retries a failed post-action fast capture instead of waiting for the full timeout', async () => {
    const h = await createTestHarness({ adapter: { mutateOnAct: true } });
    const originalCapture = h.adapter.capture.bind(h.adapter);
    let failedFastCapture = false;
    h.adapter.capture = async (req, ctx) => {
      if (!failedFastCapture && req.need.pair === false) {
        failedFastCapture = true;
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'transient fast capture failure');
      }
      return originalCapture(req, ctx);
    };
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'parent',
          {
            case: {
              dsl_version: 1,
              name: '动作后快速采样失败重试',
              target: 'android-fake-1',
              evidence: { screenshots: 'each_step', structures: 'on_failure' },
              steps: [
                { id: 'wait', action: 'wait_stable', quiet_ms: 0 },
                {
                  id: 'click',
                  action: 'click',
                  by: { type: 'id', value: 'btn_login' },
                  wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(failedFastCapture).toBe(true);
      expect(result.status).toBe('passed');
      expect(result.steps[1]!.post_wait).toMatchObject({
        stable: true,
        timed_out: false,
        changed: true,
        strategy: 'smart',
      });
      expect(result.steps[1]!.duration_ms).toBeLessThan(2500);
    } finally {
      await h.close();
    }
  });
});
