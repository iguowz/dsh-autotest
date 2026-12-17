import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../../../src/config/validate-config.js';
import { createLocalRuntime, type LocalRuntime } from '../../../src/startup/local-runtime.js';
import type { CaseResult } from '../../../src/contracts/types.js';

const execFileAsync = promisify(execFile);
const enabled = process.env.DSH_AUTO_IT_DRIVERS === '1';
const PACKAGE = process.env.DSH_AUTO_ANDROID_PACKAGE ?? 'com.example.android.notepad';
// Evidence/data must live outside the plugin install directory (the repo root).
const S1_ROOT = process.env.DSH_AUTO_S1_ROOT ?? path.join(tmpdir(), 'dsh-autotest-s1-real');
const EVIDENCE_ROOT = path.join(S1_ROOT, 'evidence');
const DATA_DIR = path.join(S1_ROOT, 'data');

async function adb(serial: string, args: string[], timeout = 20_000): Promise<string> {
  const { stdout } = await execFileAsync('adb', ['-s', serial, ...args], {
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

async function findSerial(): Promise<string> {
  const explicit = process.env.DSH_AUTO_ANDROID_SERIAL;
  if (explicit) {
    const state = (await adb(explicit, ['get-state'])).trim();
    if (state !== 'device') throw new Error(`configured Android device is not ready: ${state}`);
    return explicit;
  }
  const out = await execFileAsync('adb', ['devices', '-l'], { windowsHide: true, encoding: 'utf8' });
  const deviceSerials = out.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((tokens) => tokens.length >= 2 && tokens[1] === 'device')
    .map((tokens) => tokens[0]!);
  if (deviceSerials.length === 0) throw new Error('no authorized Android device in `adb devices -l`');
  if (deviceSerials.length > 1) {
    throw new Error(
      'multiple Android devices connected; set DSH_AUTO_ANDROID_SERIAL to choose one explicitly',
    );
  }
  return deviceSerials[0]!;
}

async function contentDescSet(serial: string): Promise<Set<string>> {
  await adb(serial, ['shell', 'uiautomator', 'dump', '/sdcard/dsh_s1_probe.xml']);
  const xml = await adb(serial, ['exec-out', 'cat', '/sdcard/dsh_s1_probe.xml']);
  await adb(serial, ['shell', 'rm', '-f', '/sdcard/dsh_s1_probe.xml']);
  const set = new Set<string>();
  for (const match of xml.matchAll(/<node[^>]*>/g)) {
    const desc = / content-desc="([^"]*)"/.exec(match[0])?.[1];
    if (desc) set.add(desc);
  }
  return set;
}

describe.skipIf(!enabled)('S1 real Android device (authorized drivers suite)', () => {
  let serial = '';
  let runtime: LocalRuntime | null = null;
  let caseResult: CaseResult | null = null;

  beforeAll(async () => {
    serial = await findSerial();
    // Authorized setup on the dedicated test device only: restart the test app
    // and return to its main list so the scenario starts deterministically.
    await adb(serial, ['shell', 'am', 'force-stop', PACKAGE]);
    await adb(serial, ['shell', 'am', 'start', '-n', `${PACKAGE}/.NotePadActivity`]);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    let descriptions = await contentDescSet(serial);
    for (let i = 0; i < 4 && !descriptions.has('新建'); i += 1) {
      await adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      descriptions = await contentDescSet(serial);
    }
    expect(descriptions.has('新建')).toBe(true);
  }, 240_000);

  afterAll(async () => {
    if (runtime) {
      await runtime.close();
      runtime = null;
    }
  }, 120_000);

  it('runs the S1 Notepad loop on the real device and archives verified safe evidence', async () => {
    const config = validateConfig({
      evidence: { root_dir: EVIDENCE_ROOT, retention_days: 7 },
      safety: { allowed_packages: [PACKAGE, 'com.huawei.android.launcher'] },
      frame: {
        pair_max_span_ms: 10_000,
        static_quiet_ms: 300,
        static_poll_interval_ms: 1_000,
        dynamic_interval_ms: 800,
      },
      session: { idle_timeout_ms: 120_000 },
    });
    runtime = await createLocalRuntime(config, { workspace_root: null, data_dir: DATA_DIR });
    const signal = new AbortController().signal;
    const discovered = await runtime.engine.discovery.listTargets({}, 's1-real', signal);
    const target = discovered.targets.find((entry) => entry.kind === 'android' && entry.status === 'ready');
    expect(target).toBeTruthy();
    const targetId = target!.target_id;
    const noteTitle = `DSH S1 ${Date.now().toString(36).toUpperCase()}`;
    const result = await runtime.engine.cases.run(
      's1-real',
      {
        case: {
          dsl_version: 1,
          name: 'S1 真机备忘录闭环',
          description: '真实 Android 设备：静止帧、新建笔记、输入、保存、断言、指标与脱敏证据',
          target: targetId,
          timeout_ms: 180_000,
          evidence: { screenshots: 'each_step', structures: 'each_step', metrics: true },
          steps: [
            { id: 'wait-static', action: 'wait_stable', quiet_ms: 500, timeout_ms: 30_000 },
            {
              id: 'launch',
              action: 'launch',
              app: PACKAGE,
              activity: '.NotePadActivity',
              wait: { stable: false },
            },
            {
              id: 'new-note',
              action: 'click',
              by: { type: 'accessibility_id', value: '新建' },
              wait: { stable: true, quiet_ms: 500, timeout_ms: 40_000 },
            },
            {
              id: 'enter-title',
              action: 'input',
              by: { type: 'text', value: '标题' },
              text: noteTitle,
              wait: { stable: false },
            },
            {
              id: 'save',
              action: 'click',
              by: { type: 'accessibility_id', value: '完成' },
              wait: { stable: true, quiet_ms: 500, timeout_ms: 40_000 },
            },
            {
              id: 'assert-saved',
              action: 'assert',
              that: 'element_exists',
              by: { type: 'accessibility_id', value: '删除' },
            },
            { id: 'metrics', action: 'metrics', scope: 'target', duration_ms: 1_000 },
          ],
        },
        evidence: { metrics: true },
      },
      signal,
    );
    caseResult = result;
    if (result.status !== 'passed') {
      console.error(
        'S1_CASE_FAILED',
        JSON.stringify({
          status: result.status,
          finish_reason: result.finish_reason,
          error: result.error,
          steps: result.steps.map((step) => ({
            id: step.id,
            status: step.status,
            error: step.error,
            error_code: step.error_code,
          })),
          evidence: result.evidence,
        }),
      );
    }
    expect(result.status).toBe('passed');
    expect(result.exit_code).toBe(0);
    expect(result.finish_reason).toBe('completed');
    expect(result.step_count).toBe(7);
    expect(result.passed_steps).toBe(7);
    expect(result.steps.every((step) => step.status === 'passed')).toBe(true);
    expect(result.steps[2]!.cmd_id).toBeTruthy();
    expect(result.steps[4]!.status).toBe('passed');
    expect(result.evidence.evidence_status).toBe('complete');
    expect(result.evidence.complete).toBe(true);
    expect(result.evidence.artifact_count).toBeGreaterThan(6);
    // The entered input is registered as a secret: no safe response or evidence artifact may echo it.
    expect(JSON.stringify(result)).not.toContain(noteTitle);
    expect(result.steps[3]!.input_summary).toMatchObject({ redacted: true, text_length: noteTitle.length });
    const evidence = await runtime.engine.evidence.getEvidence(
      's1-real',
      { case_id: result.case_id, limit: 200 },
      signal,
    );
    expect(evidence.integrity.verified).toBe(true);
    expect(evidence.artifacts.truncated).toBe(false);
    const read = await runtime.engine.core.artifacts.readCase(result.case_id);
    const paths = read.manifest.files.map((file) => file.path);
    expect(paths).toContain('report.json');
    expect(paths).toContain('summary.md');
    expect(paths.some((path) => path.startsWith('steps/'))).toBe(true);
    expect(paths.some((path) => path.startsWith('trees/'))).toBe(true);
    expect(paths).toContain('metrics.jsonl');
    for (const artifactPath of ['report.json', 'summary.md', 'health.json']) {
      const record = read.manifest.files.find((file) => file.path === artifactPath);
      expect(record).toBeTruthy();
      const artifact = await runtime.engine.core.artifacts.read(record!.uri);
      const text = Buffer.from(artifact.bytes).toString('utf8');
      expect(text).not.toContain(noteTitle);
    }
    console.log(
      JSON.stringify({
        s1: 'passed',
        serial,
        target_id: targetId,
        case_id: result.case_id,
        evidence_dir: EVIDENCE_ROOT,
        artifacts: result.evidence.artifact_count,
        note_title_redacted: true,
      }),
    );
  }, 300_000);
});
