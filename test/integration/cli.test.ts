import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { Engine } from '../../src/core/engine.js';
import { runCli } from '../../src/transports/cli/run-case.js';
import { createTestHarness, waitUntil, type Harness } from '../support/engine-harness.js';

describe('CLI run-case', () => {
  let harness: Harness | null = null;
  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = null;
    }
  });

  async function prepare(): Promise<{
    casePath: string;
    output: string[];
    errors: string[];
    io: { stdout(text: string): void; stderr(text: string): void };
  }> {
    harness = await createTestHarness();
    await harness.engine.sessions.attach('p1', { target_id: 'android-fake-1' }, new AbortController().signal);
    const runtime = harness.engine.core.runtimes.get('android-fake-1')!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness!.clock);
    const casePath = path.join(harness.tempRoot, 'case.json');
    const output: string[] = [];
    const errors: string[] = [];
    return {
      casePath,
      output,
      errors,
      io: { stdout: (text) => output.push(text), stderr: (text) => errors.push(text) },
    };
  }

  function factoryFor(h: Harness): () => Promise<{ engine: Harness['engine']; close: () => Promise<void> }> {
    let closed = false;
    return async () => ({
      engine: h.engine,
      close: async () => {
        if (closed) return;
        closed = true;
        await h.close();
        harness = null;
      },
    });
  }

  it('prints help and version without creating a runtime', async () => {
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => undefined };
    let started = false;
    const createRuntime = async (): Promise<never> => {
      started = true;
      throw new Error('must not start');
    };
    expect(await runCli(['--help'], { io, createRuntime })).toBe(0);
    expect(out.join('')).toContain('Usage:');
    out.length = 0;
    expect(await runCli(['--version'], { io, createRuntime })).toBe(0);
    // 版本号从运行时常量与 package.json 对照，避免升级发布时测试硬编码过期。
    const packageVersion = (
      JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as { version: string }
    ).version;
    expect(PLUGIN_VERSION).toBe(packageVersion);
    expect(out.join('').trim()).toBe(packageVersion);
    expect(started).toBe(false);
  });

  it('rejects missing commands, bad JSON, invalid config and unreadable cases with exit code 2', async () => {
    const out: string[] = [];
    const errors: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => errors.push(t) };
    let started = false;
    const createRuntime = async (): Promise<never> => {
      started = true;
      throw new Error('must not start');
    };
    expect(await runCli([], { io, createRuntime })).toBe(2);
    expect(JSON.parse(out.pop()!).error.code).toBe('INVALID_ARGUMENT');
    const root = harness
      ? ''
      : await (async () => {
          harness = await createTestHarness();
          return harness.tempRoot;
        })();
    const casePath = path.join(root, 'case.json');
    await writeFile(casePath, '{"dsl_version":1,"name":"x","target":"t","steps":[{"action":"wait_stable"}]}');
    const badConfig = path.join(root, 'bad-config.json');
    await writeFile(badConfig, JSON.stringify({ unknown: true }));
    expect(await runCli(['run-case', casePath, '--config', badConfig], { io, createRuntime })).toBe(2);
    expect(JSON.parse(out.pop()!).error.code).toBe('CONFIG_INVALID');
    const malformed = path.join(root, 'malformed.json');
    await writeFile(malformed, '{not json');
    expect(await runCli(['run-case', malformed], { io, createRuntime })).toBe(2);
    expect(JSON.parse(out.pop()!).error.code).toBe('INVALID_ARGUMENT');
    expect(await runCli(['run-case', path.join(root, 'missing.json')], { io, createRuntime })).toBe(2);
    expect(JSON.parse(out.pop()!).error.code).toBe('INVALID_ARGUMENT');
    expect(started).toBe(false);
  });

  it('runs a passing case, prints the result envelope with exit 0 and closed the runtime', async () => {
    const prepared = await prepare();
    const h = harness!;
    await writeFile(
      prepared.casePath,
      JSON.stringify({
        dsl_version: 1,
        name: 'CLI 回归',
        target: 'android-fake-1',
        steps: [
          { action: 'wait_stable', quiet_ms: 0 },
          { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
        ],
      }),
    );
    const code = await runCli(['run-case', prepared.casePath], {
      io: prepared.io,
      createRuntime: factoryFor(h),
    });
    expect(code).toBe(0);
    const envelope = JSON.parse(prepared.output.join(''));
    expect(envelope.ok).toBe(true);
    expect(envelope.status).toBe('passed');
    expect(envelope.exit_code).toBe(0);
    expect(envelope.evidence.evidence_status).toBe('complete');
    expect(prepared.errors).toEqual([]);
  });

  it('returns exit 3 for a step assertion failure and still writes complete evidence', async () => {
    const prepared = await prepare();
    const h = harness!;
    await writeFile(
      prepared.casePath,
      JSON.stringify({
        dsl_version: 1,
        name: 'CLI 断言失败',
        target: 'android-fake-1',
        steps: [{ action: 'assert', that: 'element_exists', by: { type: 'id', value: 'missing_element' } }],
      }),
    );
    const code = await runCli(['run-case', prepared.casePath], {
      io: prepared.io,
      createRuntime: factoryFor(h),
    });
    expect(code).toBe(3);
    const envelope = JSON.parse(prepared.output.join(''));
    expect(envelope.ok).toBe(false);
    expect(envelope.status).toBe('failed');
    expect(envelope.finish_reason).toBe('assertion_failed');
    expect(envelope.exit_code).toBe(3);
    expect(envelope.evidence.evidence_status).toBe('complete');
  });

  it('returns exit 2 for a structurally invalid DSL object and does not create evidence', async () => {
    const prepared = await prepare();
    const h = harness!;
    await writeFile(
      prepared.casePath,
      JSON.stringify({
        dsl_version: 2,
        name: 'bad',
        target: 'android-fake-1',
        steps: [{ action: 'wait_stable' }],
      }),
    );
    const code = await runCli(['run-case', prepared.casePath], {
      io: prepared.io,
      createRuntime: factoryFor(h),
    });
    expect(code).toBe(2);
    const envelope = JSON.parse(prepared.output.join(''));
    expect(envelope.error.code).toBe('CASE_INVALID');
    expect(envelope.error.details.pointer).toBe('/dsl_version');
  });

  it('rejects a non-object evidence config before applying --evidence-root', async () => {
    harness = await createTestHarness();
    const root = harness.tempRoot;
    const casePath = path.join(root, 'case.json');
    await writeFile(
      casePath,
      JSON.stringify({ dsl_version: 1, name: 'x', target: 't', steps: [{ action: 'wait_stable' }] }),
    );
    const configPath = path.join(root, 'bad-evidence-config.json');
    await writeFile(configPath, JSON.stringify({ evidence: [] }));
    const out: string[] = [];
    let started = false;
    const code = await runCli(
      ['run-case', casePath, '--config', configPath, '--evidence-root', path.join(root, 'ev')],
      {
        io: { stdout: (t) => out.push(t), stderr: () => undefined },
        createRuntime: async () => {
          started = true;
          throw new Error('must not start');
        },
      },
    );
    expect(code).toBe(2);
    expect(started).toBe(false);
    expect(JSON.parse(out.join('')).error).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { pointer: '/evidence' },
    });
  });

  it('maps a runtime infrastructure error from cases.run to exit code 4 and closes the runtime', async () => {
    harness = await createTestHarness();
    const casePath = path.join(harness.tempRoot, 'case.json');
    await writeFile(
      casePath,
      JSON.stringify({ dsl_version: 1, name: 'x', target: 't', steps: [{ action: 'wait_stable' }] }),
    );
    const out: string[] = [];
    let closed = false;
    const fakeEngine = {
      cases: {
        run: async () => {
          throw new AutomationError('ADAPTER_UNAVAILABLE', '通道不可用', { retryable: false });
        },
      },
    } as unknown as Engine;
    const code = await runCli(['run-case', casePath], {
      io: { stdout: (t) => out.push(t), stderr: () => undefined },
      createRuntime: async () => ({
        engine: fakeEngine,
        close: async () => {
          closed = true;
        },
      }),
    });
    expect(code).toBe(4);
    expect(closed).toBe(true);
    expect(JSON.parse(out.join('')).error.code).toBe('ADAPTER_UNAVAILABLE');
  });
});
