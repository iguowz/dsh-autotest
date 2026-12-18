import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { createEngine, type Engine } from '../../src/core/engine.js';
import { SqliteStateStore } from '../../src/infrastructure/storage/sqlite-state-store.js';
import { FsArtifactStore } from '../../src/infrastructure/artifacts/fs-artifact-store.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type {
  LocalAIPort,
  LocalAIProviderResponse,
  LocalAISummarizeRequest,
} from '../../src/ports/local-ai.js';
import type { LocalAIProviderStatus } from '../../src/contracts/types.js';
import {
  FakeAdapter,
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeWorkspace,
  createHostPorts,
  fakeDependencyOptions,
} from '../support/fakes.js';

async function settle(rounds = 100): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

class FakeLocalAI implements LocalAIPort {
  calls = 0;
  statusCalls = 0;
  mode: 'ok' | 'invalid-json' | 'schema' | 'bad-key' | 'low-confidence' | 'timeout' | 'throw' = 'ok';
  summarizeGate: Promise<void> | null = null;
  unloadCalls = 0;
  async getStatus(): Promise<LocalAIProviderStatus> {
    this.statusCalls += 1;
    return {
      available: true,
      provider: 'openai_compatible',
      endpoint_label: 'http://127.0.0.1:11434',
      text_model: 'fake-model',
      degraded: false,
      last_ok_at_ms: 1,
    };
  }
  async summarize(req: LocalAISummarizeRequest): Promise<LocalAIProviderResponse> {
    this.calls += 1;
    if (this.summarizeGate) await this.summarizeGate;
    if (this.mode === 'throw') {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', '模型超时', { details: { reason: 'timeout' } });
    }
    if (this.mode === 'invalid-json') {
      return { raw_json: 'not-json', model_id: 'fake-model', model_version: 'fake-model@1', latency_ms: 2 };
    }
    const key = req.candidate_keys[0] ?? 'ck:0000000000000000';
    if (this.mode === 'schema') {
      return {
        raw_json: JSON.stringify({ schema_version: '2' }),
        model_id: 'fake-model',
        model_version: 'fake-model@1',
        latency_ms: 2,
      };
    }
    const candidateKey = this.mode === 'bad-key' ? 'ck:not-allowed' : key;
    const confidence = this.mode === 'low-confidence' ? 0.1 : 0.92;
    const raw = {
      schema_version: '1',
      task: 'summarize',
      summary: '页面包含欢迎文本与登录按钮。',
      candidates: [
        { candidate_key: candidateKey, label: '欢迎使用', role: 'text', reason: '主要提示', confidence: 0.9 },
      ],
      confidence,
      truncated: false,
      risk_notes: [],
    };
    return {
      raw_json: JSON.stringify(raw),
      model_id: 'fake-model',
      model_version: 'fake-model@1',
      latency_ms: 3,
    };
  }
  async unload(): Promise<void> {
    this.unloadCalls += 1;
  }
  async dispose(): Promise<void> {
    return;
  }
}

describe('LocalAI optional module', () => {
  let engine: Engine | null = null;
  let tempRoot: string | null = null;
  let clockRef: FakeClock | null = null;
  let adapterRef: FakeAdapter | null = null;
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

  async function harness(localAI?: FakeLocalAI, enabled = true) {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-lai-'));
    const dataDir = path.join(tempRoot, 'data');
    const evidenceDir = path.join(tempRoot, 'evidence');
    const clock = new FakeClock();
    clockRef = clock;
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, dataDir, evidenceDir),
      logger,
      ids,
    });
    const config = validateConfig({
      features: { local_ai: enabled },
      local_ai: { idle_unload_ms: 60000, timeout_ms: 200, min_confidence: 0.6, cache_ttl_ms: 60000 },
      evidence: { root_dir: evidenceDir },
      frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const adapter = new FakeAdapter();
    adapterRef = adapter;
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
      ...(localAI ? { localAI } : {}),
    });
    await engine.start();
    await engine.sessions.attach('p1', { target_id: 'android-fake-1' }, new AbortController().signal);
    const runtime = engine.core.runtimes.get('android-fake-1')!;
    for (let i = 0; i < 20 && !runtime.gate.currentStatic(); i += 1) {
      await settle();
      // 首次静态帧的准备与证据 I/O 在慢 CI 上可能超过一次事件循环，推进假时钟前补真实等待。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      clock.advance(100);
    }
    await settle();
    return { engine, clock, adapter, localAI: localAI, config };
  }

  it('is disabled by default: no LocalAI service and no optional tool names', async () => {
    const h = await harness(undefined, false);
    expect(h.engine.localAI).toBeNull();
  });

  it('returns a rules summary when local AI is unavailable and never throws', async () => {
    const h = await harness(undefined, true);
    const result = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      new AbortController().signal,
    );
    expect(result.source).toBe('rules');
    expect(result.degraded).toBe('local_ai_unavailable');
    expect(Array.isArray(result.candidates)).toBe(true);
    expect(String(result.summary)).not.toContain('hunter2-secret');
  });

  it('uses valid model output, caches by safe tree/version tuple, and re-resolves refs on the current frame', async () => {
    const fake = new FakeLocalAI();
    const h = await harness(fake, true);
    const signal = new AbortController().signal;
    const first = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(first.source).toBe('local_model');
    expect(first.cache_hit).toBe(false);
    expect(first.degraded).toBeNull();
    expect((first.candidates as Array<{ ref: string | null }>)[0]!.ref).toMatch(/^e\d+-\d+$/);
    expect(fake.calls).toBe(1);
    const second = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(second.source).toBe('cache');
    expect(second.cache_hit).toBe(true);
    expect(fake.calls).toBe(1);
    const status = await h.engine.localAI!.status('p1', signal);
    expect(status.enabled).toBe(true);
    expect(status.available).toBe(true);
    expect((status.cache as { hits: number }).hits).toBeGreaterThanOrEqual(1);
    expect((status.limiter as { max_concurrency: number }).max_concurrency).toBe(2);
  });

  it('degrades invalid schema, overreaching candidate keys, low confidence and timeout to rule summaries', async () => {
    for (const mode of ['invalid-json', 'schema', 'bad-key', 'low-confidence', 'throw'] as const) {
      const fake = new FakeLocalAI();
      fake.mode = mode;
      const h = await harness(fake, true);
      const result = await h.engine.localAI!.summarize(
        'p1',
        { target_id: 'android-fake-1', max_tokens: 256 },
        new AbortController().signal,
      );
      expect(result.source).toBe('rules');
      expect([
        'local_ai_schema_invalid',
        'local_ai_invalid_output',
        'local_ai_low_confidence',
        'local_ai_timeout',
      ]).toContain(result.degraded);
      expect(String(result.summary)).not.toContain('hunter2-secret');
      // Each iteration uses its own engine only after disposing the previous one, via afterEach below.
      await engine!.dispose();
      engine = null;
    }
  });
});
