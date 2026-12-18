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
  LocalAIVisionRequest,
} from '../../src/ports/local-ai.js';
import type { LocalAIProviderStatus } from '../../src/contracts/types.js';
import type { RawNode } from '../../src/contracts/raw.js';
import {
  FakeAdapter,
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeWorkspace,
  createHostPorts,
  defaultNodes,
  fakeDependencyOptions,
} from '../support/fakes.js';

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

class ScriptedPort implements LocalAIPort {
  summarizeCalls = 0;
  summarizeRequests: LocalAISummarizeRequest[] = [];
  statusCalls = 0;
  unloadCalls = 0;
  statusMode: 'ok' | 'unavailable' | 'throw' | 'auto-error' | 'probe' = 'ok';
  summarizeMode: 'ok' | 'timeout' | 'throw-generic' | 'risk' | 'low-candidate' | 'big' = 'ok';
  gate: Promise<void> | null = null;
  probe?: (ctx: unknown) => Promise<LocalAIProviderStatus>;
  visionCalls = 0;
  visionRequests: LocalAIVisionRequest[] = [];
  visionMode: 'ok' | 'mixed' | 'invalid' | 'low' | 'timeout' | 'invalid-json' | 'long' = 'ok';
  visionGate: Promise<void> | null = null;

  async extractText(req: LocalAIVisionRequest): Promise<LocalAIProviderResponse> {
    this.visionCalls += 1;
    this.visionRequests.push(req);
    if (this.visionGate) await this.visionGate;
    if (this.visionMode === 'timeout') {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', 'vision timeout', {
        details: { reason: 'TimeoutError' },
      });
    }
    if (this.visionMode === 'invalid-json') {
      return {
        raw_json: 'not-json',
        model_id: 'vision-model',
        model_version: 'vision-model@1',
        latency_ms: 2,
      };
    }
    if (this.visionMode === 'invalid') {
      return {
        raw_json: JSON.stringify({ schema_version: '2' }),
        model_id: 'vision-model',
        model_version: 'vision-model@1',
        latency_ms: 2,
      };
    }
    const confidence = this.visionMode === 'low' ? 0.1 : 0.92;
    const summary =
      this.visionMode === 'long'
        ? '长'.repeat(3800)
        : this.visionMode === 'mixed'
          ? '屏幕包含 Bearer abcdefgh12345678 提示'
          : '屏幕上可见登录按钮。';
    const candidates =
      this.visionMode === 'mixed'
        ? [
            { label: '登录按钮', role: 'button', reason: '主要操作', confidence: 0.9 },
            { label: '低置信标签', role: 'text', reason: '猜测', confidence: 0.2 },
            { label: 'Bearer abcdefgh12345678', role: 'text', confidence: 0.8 },
          ]
        : [{ label: '登录按钮', role: 'button', confidence: 0.9 }];
    return {
      raw_json: JSON.stringify({
        schema_version: '1',
        task: 'ocr',
        summary,
        candidates,
        confidence,
        truncated: false,
        risk_notes: this.visionMode === 'mixed' ? ['注意 Bearer abcdefgh12345678'] : [],
      }),
      model_id: 'vision-model',
      model_version: 'vision-model@1',
      latency_ms: 2,
    };
  }

  async getStatus(): Promise<LocalAIProviderStatus> {
    this.statusCalls += 1;
    if (this.statusMode === 'throw') throw new Error('status network failure');
    if (this.statusMode === 'auto-error') {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', 'probe auth rejected', {
        retryable: false,
        cause_code: 'AUTH',
        details: { reason: 'probe_auth_rejected' },
      });
    }
    if (this.statusMode === 'unavailable') {
      return {
        available: false,
        provider: 'openai_compatible',
        endpoint_label: 'http://127.0.0.1:11434',
        text_model: 'fake-model',
        vision_model: 'fake-vision',
        degraded: true,
        last_error: {
          code: 'LOCAL_AI_UNAVAILABLE',
          message: 'down',
          retryable: true,
          details: { reason: 'status_http_503' },
        },
      };
    }
    return {
      available: true,
      provider: 'openai_compatible',
      endpoint_label: 'http://127.0.0.1:11434',
      text_model: 'fake-model',
      vision_model: 'fake-vision',
      degraded: false,
      last_ok_at_ms: 1,
    };
  }

  async probeStatus(ctx: unknown): Promise<LocalAIProviderStatus> {
    this.statusCalls += 1;
    if (this.probe) return this.probe(ctx);
    return this.getStatus();
  }

  async summarize(req: LocalAISummarizeRequest): Promise<LocalAIProviderResponse> {
    this.summarizeCalls += 1;
    this.summarizeRequests.push(req);
    if (this.gate) await this.gate;
    if (this.summarizeMode === 'timeout') {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', 'timeout', { details: { reason: 'TimeoutError' } });
    }
    if (this.summarizeMode === 'throw-generic') throw new Error('generic inference error');
    const keys = req.candidate_keys;
    if (this.summarizeMode === 'big') {
      return {
        raw_json: JSON.stringify({
          schema_version: '1',
          task: 'summarize',
          summary: '长'.repeat(3900),
          candidates: [],
          confidence: 0.9,
          truncated: false,
          risk_notes: [],
        }),
        model_id: 'fake-model',
        model_version: 'v1',
        latency_ms: 2,
      };
    }
    const candidates = keys.slice(0, 2).map((key, index) => ({
      candidate_key: key,
      label: index === 0 ? '欢迎使用' : '登录按钮',
      role: index === 0 ? 'text' : 'button',
      ...(index === 1 ? { reason: '主要操作' } : {}),
      confidence: index === 1 && this.summarizeMode === 'low-candidate' ? 0.1 : 0.95,
    }));
    return {
      raw_json: JSON.stringify({
        schema_version: '1',
        task: 'summarize',
        summary: this.summarizeMode === 'risk' ? '摘要包含 Bearer abcdefgh12345678 内容' : '页面摘要',
        candidates,
        confidence: 0.93,
        truncated: false,
        risk_notes: this.summarizeMode === 'risk' ? ['注意 Bearer abcdefgh12345678 泄露'] : [],
      }),
      model_id: 'fake-model',
      model_version: 'v1',
      latency_ms: 2,
    };
  }

  async unload(): Promise<void> {
    this.unloadCalls += 1;
  }
  async dispose(): Promise<void> {}
}

describe('LocalAI service boundaries: status, cache, circuit, concurrency and redaction', () => {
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

  async function harness(
    port: LocalAIPort | undefined,
    overrides: Record<string, unknown> = {},
    screenNodes?: RawNode[],
  ) {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-lai-edge-'));
    const dataDir = path.join(tempRoot, 'data');
    const evidenceDir = path.join(tempRoot, 'evidence');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, dataDir, evidenceDir),
      logger,
      ids,
    });
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: {
        idle_unload_ms: 60000,
        timeout_ms: 200,
        min_confidence: 0.6,
        cache_ttl_ms: 60000,
        cache_max_entries: 16,
        cache_max_bytes: 1048576,
        max_concurrency: 1,
        max_output_tokens: 1024,
        vision_model: 'fake-vision',
        ...overrides,
      },
      evidence: { root_dir: evidenceDir },
      frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const adapter = new FakeAdapter(screenNodes ? { screen: { nodes: screenNodes } } : {});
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
      ...(port ? { localAI: port } : {}),
    });
    await engine.start();
    await engine.sessions.attach('p1', { target_id: 'android-fake-1' }, new AbortController().signal);
    const runtime = engine.core.runtimes.get('android-fake-1')!;
    for (let i = 0; i < 300 && !runtime.gate.currentStatic(); i += 1) {
      await settle(8);
      // 预览/静态帧发布包含真实证据写入，慢 CI 上给 poll 阶段留足真实时间再推进假时钟。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      clock.advance(100);
    }
    expect(runtime.gate.currentStatic()).not.toBeNull();
    return { engine, clock, adapter, runtime };
  }

  it('caches provider status, maps unavailable/exception probes safely, and reports remote egress risk', async () => {
    const down = new ScriptedPort();
    down.statusMode = 'unavailable';
    let h = await harness(down);
    const signal = new AbortController().signal;
    const s1 = await h.engine.localAI!.status('p1', signal);
    expect(s1).toMatchObject({
      enabled: true,
      available: false,
      degraded: true,
      vision_model: 'fake-vision',
    });
    expect((s1.last_error as { details: { reason: string } }).details.reason).toBe('status_http_503');
    const s2 = await h.engine.localAI!.status('p1', signal);
    expect(s2.available).toBe(false);
    expect(down.statusCalls).toBe(1);
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;

    const generic = new ScriptedPort();
    generic.statusMode = 'throw';
    h = await harness(generic);
    const g = await h.engine.localAI!.status('p1', signal);
    expect(g.available).toBe(false);
    expect((g.last_error as { details: { reason: string } }).details.reason).toBe('status_probe_failed');
    expect(h.engine.core.optionalHealth.local_ai).toMatchObject({
      enabled: true,
      available: false,
      degraded: true,
    });
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;

    const auto = new ScriptedPort();
    auto.statusMode = 'auto-error';
    h = await harness(auto);
    const a = await h.engine.localAI!.status('p1', signal);
    expect(a.last_error).toMatchObject({ cause_code: 'AUTH', details: { reason: 'probe_auth_rejected' } });
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;

    // A port with an explicit probe method is preferred over getStatus; no port degrades cleanly.
    const port = new ScriptedPort();
    port.probe = async () => {
      port.statusCalls += 1;
      return {
        available: true,
        provider: 'openai_compatible',
        endpoint_label: 'https://models.example.com',
        text_model: 'remote-model',
        degraded: false,
      };
    };
    h = await harness(port, { endpoint: 'https://models.example.com/v1', allow_remote_endpoint: true });
    const pr = await h.engine.localAI!.status('p1', signal);
    expect(pr.data_egress_risk).toBe(true);
    expect(pr.available).toBe(true);
    expect(pr.vision_model).toBeUndefined();
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;

    const noPort = await harness(undefined);
    const ns = await noPort.engine.localAI!.status('p1', signal);
    expect(ns.available).toBe(false);
    expect((ns.last_error as { details: { reason: string } }).details.reason).toBe('local_ai_port_missing');
    const rules = await noPort.engine.localAI!.summarize('p1', { target_id: 'android-fake-1' }, signal);
    expect(rules.source).toBe('rules');
    expect(rules.degraded).toBe('local_ai_unavailable');
  });

  it('rejects invalid max_tokens bounds and missing attachments before reading a frame', async () => {
    const port = new ScriptedPort();
    const h = await harness(port);
    const signal = new AbortController().signal;
    for (const max_tokens of [0, 63, 2049, 100.5, 2048, 1025]) {
      // 1025..2048 pass the generic range but exceed this harness max_output_tokens=1024.
      await expect(
        h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens }, signal),
      ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
    }
    expect(port.summarizeCalls).toBe(0);
    await expect(
      h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal),
    ).resolves.toMatchObject({ source: 'local_model' });
    const validOther = await h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1' }, signal);
    expect(validOther.source).toBe('cache');
    // After engine disposal the service rejects new work deterministically.
    await engine!.dispose();
    engine = null;
    await expect(
      h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1' }, signal),
    ).rejects.toMatchObject({
      safe: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'disposing' } },
    });
  });

  it('redacts model warnings and candidate fields, skips low-confidence candidates, and expires cache entries', async () => {
    const port = new ScriptedPort();
    port.summarizeMode = 'risk';
    const h = await harness(port);
    const signal = new AbortController().signal;
    // Seed an input secret so the registry-backed redaction can mask it too.
    const first = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(first.source).toBe('local_model');
    expect(first.warnings).toEqual(['注意 [REDACTED] 泄露']);
    expect(String(first.summary)).toContain('[REDACTED]');
    expect(JSON.stringify(first)).not.toContain('abcdefgh12345678');
    const cached = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(cached.source).toBe('cache');
    expect(cached.cache_hit).toBe(true);
    expect(port.summarizeCalls).toBe(1);
    // TTL expires on fake clock; cache miss calls provider again. This also passes the idle unload timer.
    h.clock.advance(60001);
    await settle();
    expect(port.unloadCalls).toBeGreaterThanOrEqual(1);
    port.summarizeMode = 'low-candidate';
    const after = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(after.source).toBe('local_model');
    expect((after.candidates as Array<{ role: string }>).map((c) => c.role)).toEqual(['text']);
    expect(port.summarizeCalls).toBe(2);
    // New static tree produces a new cache key; max_entries=2 still retains both.
    h.adapter.screen.nodes[0] = { ...h.adapter.screen.nodes[0]!, text: '新增文本' };
    h.adapter.emitChange({});
    for (let i = 0; i < 40 && h.runtime.gate.currentStatic()?.treeHash === String(after.tree_hash); i += 1) {
      await settle();
      // 新结构发布需要真实采集落盘，推进假时钟前确保慢 CI 的 I/O 已获得调度机会。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      h.clock.advance(100);
    }
    const otherTree = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(otherTree.source).toBe('local_model');
    const status = await h.engine.localAI!.status('p1', signal);
    expect((status.cache as { entries: number }).entries).toBeGreaterThanOrEqual(1);
    expect(status.limiter).toEqual({ in_use: 0, max_concurrency: 1 });
  });

  it('opens a circuit after three model failures, short-circuits further model calls, and limits concurrency', async () => {
    const port = new ScriptedPort();
    port.summarizeMode = 'timeout';
    const h = await harness(port);
    const signal = new AbortController().signal;
    for (let i = 0; i < 3; i += 1) {
      const r = await h.engine.localAI!.summarize(
        'p1',
        { target_id: 'android-fake-1', max_tokens: 256 },
        signal,
      );
      expect(r.source).toBe('rules');
      expect(r.degraded).toBe('local_ai_timeout');
    }
    expect(port.summarizeCalls).toBe(3);
    const status = await h.engine.localAI!.status('p1', signal);
    expect(status.available).toBe(false);
    expect(status.degraded).toBe(true);
    expect((status.last_error as { details: { reason: string } }).details.reason).toBe('circuit_open');
    const short = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(short.source).toBe('rules');
    expect(short.warnings).toEqual(['circuit_open']);
    expect(port.summarizeCalls).toBe(3);
    // Provider generic error and explicit TimeoutError both degrade without throwing.
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;
    const generic = new ScriptedPort();
    generic.summarizeMode = 'throw-generic';
    const h2 = await harness(generic);
    const g = await h2.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(g.source).toBe('rules');
    expect(g.degraded).toBe('local_ai_unavailable');
    await engine!.dispose();
    engine = null;
    await rm(tempRoot!, { recursive: true, force: true });
    tempRoot = null;
    const slow = new ScriptedPort();
    let release!: () => void;
    slow.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h3 = await harness(slow);
    const firstPromise = h3.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    for (let i = 0; i < 100 && slow.summarizeCalls === 0; i += 1) await settle(5);
    expect(slow.summarizeCalls).toBe(1);
    const second = await h3.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(second.source).toBe('rules');
    expect(second.warnings).toEqual(['concurrency_limit']);
    expect(slow.summarizeCalls).toBe(1);
    release();
    const first = await firstPromise;
    expect(first.source).toBe('local_model');
  });

  it('uses the vision model only when no SafeTree is usable, returning non-executable redacted OCR candidates', async () => {
    const port = new ScriptedPort();
    port.visionMode = 'mixed';
    const h = await harness(port, {}, []);
    expect(h.runtime.gate.currentStatic()?.safeTree.nodes).toHaveLength(0);
    const signal = new AbortController().signal;
    const result = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(result).toMatchObject({
      source: 'ocr',
      degraded: null,
      cache_hit: false,
      confidence: 0.92,
      truncated: false,
    });
    expect(result.provenance).toMatchObject({
      ocr: true,
      model: 'vision-model',
      model_version: 'vision-model@1',
    });
    expect(result.warnings).toEqual(['注意 [REDACTED]']);
    expect(String(result.summary)).toContain('[REDACTED]');
    expect(String(result.summary)).not.toContain('abcdefgh12345678');
    const candidates = result.candidates as Array<Record<string, unknown>>;
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.ref === null && c.source === 'ocr')).toBe(true);
    expect(candidates[0]).toMatchObject({
      label: '登录按钮',
      role: 'button',
      reason: '主要操作',
      confidence: 0.9,
    });
    expect(JSON.stringify(result)).not.toContain('abcdefgh12345678');
    expect(JSON.stringify(result)).not.toContain('低置信标签');
    expect(port.summarizeCalls).toBe(0);
    expect(port.visionCalls).toBe(1);
    const request = port.visionRequests[0]!;
    expect(request).toMatchObject({
      schema_version: '1',
      template_version: 'ui-ocr-v1',
      task: 'ocr',
      max_tokens: 256,
      vision_model: 'fake-vision',
      image_mime: 'image/jpeg',
    });
    expect(request.image_base64.length).toBeGreaterThan(100);
    expect(request.image_base64.startsWith('/9j/')).toBe(true);
    // OCR is not cached as structural evidence; a second call asks the vision route again.
    const second = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(second.source).toBe('ocr');
    expect(port.visionCalls).toBe(2);
  });

  it('truncates long OCR summaries to the token budget and reports degraded=truncated', async () => {
    const port = new ScriptedPort();
    port.visionMode = 'long';
    const h = await harness(port, {}, []);
    const result = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 64 },
      new AbortController().signal,
    );
    expect(result.source).toBe('ocr');
    expect(result.degraded).toBe('truncated');
    expect(result.truncated).toBe(true);
    expect(String(result.summary).length).toBeLessThanOrEqual(256);
  });

  it('fails closed with LOCAL_AI_UNAVAILABLE when OCR is missing, disabled, invalid, low-confidence, times out or the circuit opens', async () => {
    const summarizeEmpty = async (port: LocalAIPort, overrides: Record<string, unknown> = {}) => {
      const h = await harness(port, overrides, []);
      try {
        return await h.engine
          .localAI!.summarize(
            'p1',
            { target_id: 'android-fake-1', max_tokens: 256 },
            new AbortController().signal,
          )
          .then(
            () => null,
            (error: unknown) => error as AutomationError,
          );
      } finally {
        await engine!.dispose();
        engine = null;
        await rm(tempRoot!, { recursive: true, force: true });
        tempRoot = null;
      }
    };
    const noVision: LocalAIPort = new ScriptedPort();
    Object.defineProperty(noVision, 'extractText', { value: undefined });
    const cases: Array<[LocalAIPort, Record<string, unknown>, string]> = [
      [noVision, {}, 'no_safe_structure'],
      [new ScriptedPort(), { vision_model: '' }, 'no_safe_structure'],
    ];
    for (const mode of ['invalid-json', 'invalid', 'low', 'timeout'] as const) {
      const p = new ScriptedPort();
      p.visionMode = mode;
      cases.push([
        p,
        {},
        mode === 'invalid-json' || mode === 'invalid'
          ? 'local_ai_schema_invalid'
          : mode === 'low'
            ? 'local_ai_low_confidence'
            : 'local_ai_timeout',
      ]);
    }
    for (const [port, overrides, reason] of cases) {
      const error = await summarizeEmpty(port, overrides);
      expect(error).toBeInstanceOf(AutomationError);
      expect(error!.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
      expect(error!.safe.details?.reason).toBe(reason);
    }
    const circuitPort = new ScriptedPort();
    circuitPort.visionMode = 'timeout';
    const h = await harness(circuitPort, {}, []);
    const signal = new AbortController().signal;
    for (let i = 0; i < 3; i += 1) {
      await expect(
        h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal),
      ).rejects.toMatchObject({
        safe: { code: 'LOCAL_AI_UNAVAILABLE', details: { reason: 'local_ai_timeout' } },
      });
    }
    expect(circuitPort.visionCalls).toBe(3);
    const open = await h.engine
      .localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal)
      .then(
        () => null,
        (error: unknown) => error as AutomationError,
      );
    expect(open?.safe.details?.reason).toBe('circuit_open');
    expect(circuitPort.visionCalls).toBe(3);
  });

  it('bounds OCR concurrency without queueing unbounded vision requests', async () => {
    const port = new ScriptedPort();
    let release!: () => void;
    port.visionGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await harness(port, {}, []);
    const signal = new AbortController().signal;
    const firstPromise = h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    for (let i = 0; i < 150 && port.visionCalls === 0; i += 1) {
      await settle(8);
      // 等待后台异步 OCR 调用被真实调度，避免慢 CI 上轮询次数先耗尽。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
    }
    expect(port.visionCalls).toBe(1);
    const second = await h.engine
      .localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal)
      .then(
        () => null,
        (error: unknown) => error as AutomationError,
      );
    expect(second?.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(second?.safe.details?.reason).toBe('concurrency_limit');
    expect(port.visionCalls).toBe(1);
    release();
    const first = await firstPromise;
    expect(first.source).toBe('ocr');
  });

  it('allows only one half-open probe after the circuit cooldown expires', async () => {
    const port = new ScriptedPort();
    port.summarizeMode = 'timeout';
    const h = await harness(port, { max_concurrency: 2 });
    const signal = new AbortController().signal;
    for (let i = 0; i < 3; i += 1) {
      await h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal);
    }
    expect(port.summarizeCalls).toBe(3);
    // Move past the 30s cooldown, then hold the single probe open while another caller arrives.
    h.clock.advance(30_001);
    port.summarizeMode = 'ok';
    let release!: () => void;
    port.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = h.engine.localAI!.summarize('p1', { target_id: 'android-fake-1', max_tokens: 256 }, signal);
    for (let i = 0; i < 150 && port.summarizeCalls < 4; i += 1) {
      await settle(8);
      // 给半开探针的真实异步调度留出 poll 阶段，避免慢 CI 上误判探针未发起。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
    }
    expect(port.summarizeCalls).toBe(4);
    const during = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(during.source).toBe('rules');
    expect(during.warnings).toEqual(['circuit_open']);
    expect(port.summarizeCalls).toBe(4);
    release();
    const recovered = await probe;
    expect(recovered.source).toBe('local_model');
    // Successful half-open probe closes the circuit and fills the cache.
    const after = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 256 },
      signal,
    );
    expect(after.source).toBe('cache');
    expect(port.summarizeCalls).toBe(4);
  });

  it('bounds model input nodes/bytes and default state summaries on large safe trees without losing local rules', async () => {
    const template = defaultNodes()[0]!;
    const manyNodes: RawNode[] = Array.from({ length: 600 }, (_, index) => ({
      ...template,
      node_id: `generated-${index}`,
      resource_id: `row_${index}`,
      role: 'text',
      name: `行${index}`,
      text: `界面文本${index}`,
      clickable: index % 7 === 0,
      inputable: false,
      bounds: { x: 0, y: (index % 30) * 6, w: 60, h: 5 },
      frame_path: ['main'],
    }));
    const port = new ScriptedPort();
    const h = await harness(port, {}, manyNodes);
    const signal = new AbortController().signal;
    const staticFrame = h.runtime.gate.currentStatic()!;
    expect(staticFrame.safeTree.nodes.length).toBeGreaterThan(192);
    const state = await h.engine.observation.state('p1', { target_id: 'android-fake-1' }, signal);
    expect(String(state.tree_summary).length).toBeLessThanOrEqual(1_000);
    expect(state.tree_summary_truncated).toBe(true);
    const result = await h.engine.localAI!.summarize(
      'p1',
      { target_id: 'android-fake-1', max_tokens: 512 },
      signal,
    );
    expect(result.source).toBe('local_model');
    expect(port.summarizeRequests).toHaveLength(1);
    const request = port.summarizeRequests[0]!;
    expect(request.candidate_keys.length).toBeLessThanOrEqual(64);
    expect(request.candidate_keys.length).toBeGreaterThan(0);
    // 不透明候选键必须附带安全标签/角色映射，模型才能输出可解析的候选。
    expect(request.candidate_offers).toHaveLength(request.candidate_keys.length);
    expect(new Set(request.candidate_offers!.map((offer) => offer.candidate_key))).toEqual(
      new Set(request.candidate_keys),
    );
    for (const offer of request.candidate_offers!) {
      expect(typeof offer.label).toBe('string');
      expect(offer.label.length).toBeLessThanOrEqual(200);
      expect(offer.role.length).toBeGreaterThan(0);
    }
    expect(request.safe_frame.safe_tree.nodes.length).toBeLessThanOrEqual(192);
    expect(request.safe_frame.safe_tree.nodes.length).toBeGreaterThan(0);
    expect(request.safe_frame.safe_tree.truncated).toBe(true);
    expect(request.safe_frame.tree_hash).toBe(staticFrame.treeHash);
    expect(request.safe_frame.safe_tree.tree_hash).toBe(staticFrame.treeHash);
    expect(Buffer.byteLength(JSON.stringify(request.safe_frame), 'utf8')).toBeLessThanOrEqual(
      128 * 1024 + 4096,
    );
    // Candidate keys generated from the full tree remain unique and model output referencing one resolves.
    expect(new Set(request.candidate_keys).size).toBe(request.candidate_keys.length);
    expect(JSON.stringify(result.candidates)).toContain('ref');
    expect(JSON.stringify(result)).not.toContain('界面文本');
  });
});
