import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { createEngine, type Engine } from '../../src/core/engine.js';
import { SqliteStateStore } from '../../src/infrastructure/storage/sqlite-state-store.js';
import { FsArtifactStore } from '../../src/infrastructure/artifacts/fs-artifact-store.js';
import {
  FakeAdapter,
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeWorkspace,
  createHostPorts,
  fakeDependencyOptions,
} from '../support/fakes.js';

async function settle(rounds = 80): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitUntil(
  predicate: () => boolean,
  clock?: FakeClock,
  stepMs = 100,
  maxSteps = 80,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    await settle();
    // Coverage instrumentation + parallel suites occasionally starve this
    // fake-clock loop; a real turn lets queued adapter/file promises finish.
    // 慢 CI 上采集/证据写入是真实异步 I/O，推进假时钟前必须让出真实的 poll 阶段。
    await new Promise<void>((resolve) => setTimeout(resolve, 12));
    if (predicate()) return;
    if (clock) {
      clock.advance(stepMs);
      await settle();
    }
  }
  if (!predicate()) throw new Error('waitUntil condition was not reached');
}

describe('Engine integration smoke', () => {
  let engine: Engine | null = null;
  let tempRoot: string | null = null;

  afterEach(async () => {
    if (engine) {
      await engine.dispose();
      engine = null;
    }
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  async function createHarness(adapterOptions: ConstructorParameters<typeof FakeAdapter>[0] = {}) {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-engine-'));
    const dataDir = path.join(tempRoot, 'data');
    const evidenceDir = path.join(tempRoot, 'evidence');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const workspace = new FakeWorkspace(null, dataDir, evidenceDir);
    const host = createHostPorts({ clock, workspace, logger, ids });
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      frame: {
        static_quiet_ms: 50,
        static_poll_interval_ms: 100,
        dynamic_interval_ms: 100,
      },
      safety: {
        allowed_packages: ['com.example.app'],
        allowed_origins: ['https://example.com'],
        allow_system_keys: true,
      },
    });
    const adapter = new FakeAdapter(adapterOptions);
    const stateStore = new SqliteStateStore({ data_dir: dataDir, clock, logger });
    const artifacts = new FsArtifactStore({ clock, logger, data_dir: dataDir });
    engine = createEngine(config, {
      clock,
      ids,
      logger,
      host,
      adapters: [adapter],
      stateStore,
      artifacts,
      dependencyOptions: fakeDependencyOptions,
    });
    await engine.start();
    expect(engine.state).toBe('running');
    return {
      engine,
      clock,
      ids,
      logger,
      workspace,
      host,
      config,
      adapter,
      stateStore,
      artifacts,
      dataDir,
      evidenceDir,
    };
  }

  it('attaches, publishes a static frame, queries, asserts and leases', async () => {
    const h = await createHarness();
    const signal = new AbortController().signal;
    const targetId = 'android-fake-1';
    const attached = await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
    expect(attached.state).toBe('active');
    expect(attached.already_attached).toBe(false);
    const runtime = h.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock);
    const state = await h.engine.observation.state('p1', { target_id: targetId, include_tree: true }, signal);
    expect(state.observation).toBe('static');
    expect(state.valid).toBe(true);
    expect(typeof state.tree_hash).toBe('string');
    expect(state.elements_total).toBe(4);
    expect((state.tree as { nodes: unknown[] }).nodes.length).toBe(4);
    const tree = JSON.stringify(state);
    expect(tree).not.toContain('hunter2-secret');
    expect(tree).toContain('[REDACTED]');

    const queried = await h.engine.observation.query(
      'p1',
      { target_id: targetId, by: { type: 'text', value: '欢迎使用' } },
      signal,
    );
    expect(queried.total).toBe(1);
    const elements = queried.elements as Array<{ ref: string; role: string; tree_hash: string }>;
    expect(elements[0]!.ref).toMatch(/^e\d+-4$/);
    expect(elements[0]!.role).toBe('text');

    const assertion = await h.engine.assertions.assert(
      'p1',
      {
        target_id: targetId,
        assertions: [
          { that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
          { that: 'text_contains', by: { type: 'text', value: '欢迎使用' }, expected: '欢迎' },
          { that: 'element_visible', by: { type: 'id', value: 'input_pass' } },
          { that: 'foreground_app', expected: 'com.example.app' },
        ],
      },
      signal,
    );
    expect(assertion.passed).toBe(true);
    expect(assertion.total).toBe(4);

    const lease = await h.engine.leases.lease(
      'p1',
      { action: 'acquire', target_id: targetId, mode: 'exclusive', ttl_ms: 5000 },
      signal,
    );
    expect(lease.state).toBe('active');
    expect(typeof lease.lease_id).toBe('string');
    const inspected = await h.engine.leases.lease('p1', { action: 'inspect', target_id: targetId }, signal);
    expect(inspected.total).toBe(1);
    const renewed = await h.engine.leases.lease(
      'p1',
      { action: 'renew', target_id: targetId, lease_id: lease.lease_id as string, ttl_ms: 6000 },
      signal,
    );
    expect(renewed.remaining_ttl_ms).toBe(6000);
    const released = await h.engine.leases.lease(
      'p1',
      { action: 'release', target_id: targetId, lease_id: lease.lease_id as string },
      signal,
    );
    expect(released.released).toBe(true);
  });

  it('executes a write exactly once, waits for a new static frame, and records a replayable result', async () => {
    const h = await createHarness({ mutateOnAct: true });
    const signal = new AbortController().signal;
    const targetId = 'android-fake-1';
    await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
    const runtime = h.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock);
    const lease = await h.engine.leases.lease(
      'p1',
      { action: 'acquire', target_id: targetId, mode: 'exclusive', ttl_ms: 60000 },
      signal,
    );
    const initialSeq = runtime.gate.currentStatic()!.seq;
    const actPromise = h.engine.interaction.act(
      'p1',
      {
        target_id: targetId,
        lease_id: lease.lease_id as string,
        cmd_id: 'click-001',
        action: 'click',
        by: { type: 'id', value: 'btn_login' },
        wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
      },
      signal,
    );
    await waitUntil(() => h.adapter.actCalls.length === 1, h.clock);
    // Let the scheduler observe the changed screen and publish a new static.
    for (let i = 0; i < 8 && (runtime.gate.currentStatic()?.seq ?? 0) <= initialSeq; i += 1) {
      // 慢 CI 上静态帧发布可能落后于假时钟，推进前给真实采集与写盘留出 poll 阶段。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      h.clock.advance(100);
      await settle();
    }
    const result = await actPromise;
    expect(result.status).toBe('applied');
    expect(result.dispatched).toBe(true);
    expect(result.idempotent_replay).toBe(false);
    expect((result.after as { seq: number }).seq).toBeGreaterThan((result.before as { seq: number }).seq);
    expect(h.adapter.actCalls).toHaveLength(1);

    // Terminating the lease and detaching must not block cached idempotent replay.
    await h.engine.leases.lease(
      'p1',
      { action: 'release', target_id: targetId, lease_id: lease.lease_id as string },
      signal,
    );
    const replay = await h.engine.interaction.act(
      'p1',
      {
        target_id: targetId,
        lease_id: lease.lease_id as string,
        cmd_id: 'click-001',
        action: 'click',
        by: { type: 'id', value: 'btn_login' },
        wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
      },
      signal,
    );
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.status).toBe('applied');
    expect(h.adapter.actCalls).toHaveLength(1);
    await expect(
      h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: lease.lease_id as string,
          cmd_id: 'click-001',
          action: 'click',
          by: { type: 'id', value: 'btn_login' },
          params: { count: 2 },
          wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
        },
        signal,
      ),
    ).rejects.toMatchObject({ safe: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('runs a case with evidence, then serves verified evidence and summary', async () => {
    const h = await createHarness();
    const signal = new AbortController().signal;
    const targetId = 'android-fake-1';
    await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
    const runtime = h.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock);
    const runPromise = h.engine.cases.run(
      'p1',
      {
        case: {
          dsl_version: 1,
          name: '登录页基础回归',
          target: targetId,
          evidence: { screenshots: 'on_failure', structures: 'on_failure', metrics: false },
          steps: [
            { action: 'wait_stable', quiet_ms: 0 },
            {
              action: 'assert',
              assertions: [
                { that: 'text_contains', by: { type: 'text', value: '欢迎使用' }, expected: '欢迎' },
                { that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
              ],
            },
            { action: 'metrics', duration_ms: 1000 },
          ],
        },
      },
      signal,
    );
    let runDone = false;
    let result!: Awaited<typeof runPromise>;
    void runPromise
      .then((value) => {
        result = value;
        runDone = true;
      })
      .catch((error) => {
        runDone = true;
        throw error;
      });
    for (let i = 0; i < 40 && !runDone; i += 1) {
      await settle(30);
      // 与共享 harness 的假时钟驱动保持一致，避免 I/O 未完成时提前消耗用例超时预算。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      if (!runDone) h.clock.advance(100);
    }
    result = await runPromise;
    expect(result.status).toBe('passed');
    expect(result.exit_code).toBe(0);
    expect(result.evidence.evidence_status).toBe('complete');
    expect(result.evidence.report_uri).toBeTruthy();
    const evidence = await h.engine.evidence.getEvidence('p1', { case_id: result.case_id }, signal);
    expect(evidence.complete).toBe(true);
    expect(evidence.integrity.verified).toBe(true);
    expect(evidence.status).toBe('passed');
    expect(evidence.artifacts.total).toBeGreaterThan(3);
    const reportRead = await h.artifacts.read(evidence.uris.report);
    const reportText = new TextDecoder().decode(reportRead.bytes);
    expect(reportText).not.toContain('hunter2-secret');
    expect(reportText).not.toContain('data_base64');
    const summaryRead = await h.artifacts.read(evidence.uris.summary);
    expect(new TextDecoder().decode(summaryRead.bytes)).toContain('passed');
  });
});
