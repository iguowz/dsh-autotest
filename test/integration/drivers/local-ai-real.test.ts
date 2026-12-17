import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../../src/config/validate-config.js';
import { createLocalRuntime } from '../../../src/startup/local-runtime.js';
import { FakeAdapter } from '../../support/fakes.js';

const enabled = process.env.DSH_AUTO_LOCAL_AI_REAL === '1';
const endpoint = process.env.DSH_AUTO_LOCAL_AI_BASE_URL ?? 'http://127.0.0.1:8888/v1';
const model = process.env.DSH_AUTO_LOCAL_AI_MODEL ?? 'Qwythos-9B-GGUF';
const apiKey = process.env.DSH_AUTO_LOCAL_AI_API_KEY ?? '';
const reportPath = path.resolve('test-results', 'local-ai-real-report.json');

describe.skipIf(!enabled)('LocalAI real OpenAI-compatible endpoint (gated)', () => {
  it('reports real provider status and returns a schema-validated model summary from the loaded model', async () => {
    if (apiKey.length === 0) {
      throw new Error('DSH_AUTO_LOCAL_AI_API_KEY is required when DSH_AUTO_LOCAL_AI_REAL=1');
    }
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-localai-real-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: {
        endpoint,
        text_model: model,
        vision_model: '',
        timeout_ms: 30_000,
        max_output_tokens: 2_048,
        idle_unload_ms: 60_000,
      },
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: ['com.example.app'] },
      frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: root,
      data_dir: dataDir,
      env: { ...process.env, DSH_AUTO_LOCAL_AI_API_KEY: apiKey },
      adapters: [new FakeAdapter()],
    });
    try {
      const signal = new AbortController().signal;
      const status = await runtime.engine.localAI!.status('real-ai', signal);
      expect(status).toMatchObject({
        enabled: true,
        available: true,
        text_model: model,
        data_egress_risk: false,
      });
      await runtime.engine.sessions.attach('p1', { target_id: 'android-fake-1' }, signal);
      const coreRuntime = runtime.engine.core.runtimes.get('android-fake-1')!;
      for (let i = 0; i < 100 && coreRuntime.gate.currentStatic() === null; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(coreRuntime.gate.currentStatic()).not.toBeNull();
      const started = Date.now();
      const result = await runtime.engine.localAI!.summarize(
        'p1',
        { target_id: 'android-fake-1', max_tokens: 2_048 },
        signal,
      );
      const wallMs = Date.now() - started;
      const candidates = result.candidates as Array<Record<string, unknown>>;
      const provenance = result.provenance as Record<string, unknown>;
      const report = {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        endpoint_label: status.endpoint_label,
        model,
        requested_max_tokens: 2_048,
        wall_ms: wallMs,
        source: result.source,
        degraded: result.degraded,
        confidence: result.confidence,
        provenance,
        summary_chars: String(result.summary).length,
        candidate_count: candidates.length,
        candidate_has_ref: candidates.some((candidate) => typeof candidate.ref === 'string'),
        cache_hit: result.cache_hit,
        warnings: result.warnings ?? [],
      };
      await mkdir(path.dirname(reportPath), { recursive: true });
      await writeFile(reportPath, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ local_ai_real: report }));
      expect(result.source).toBe('local_model');
      expect(result.degraded).toBeNull();
      expect(result.cache_hit).toBe(false);
      expect(provenance).toMatchObject({
        template_version: 'ui-summary-v1',
        schema_version: '1',
      });
      expect(String(provenance.model)).toMatch(/Qwythos/i);
      expect(String(result.summary).length).toBeGreaterThan(0);
      expect(result.max_tokens).toBe(2_048);
      expect(String(result.summary).length).toBeLessThanOrEqual(4_000);
      expect(Array.isArray(candidates)).toBe(true);
      expect(typeof result.confidence).toBe('number');
      expect(result.confidence as number).toBeGreaterThanOrEqual(0.6);
      // A second request should hit the safe cache (same tree/version tuple).
      const second = await runtime.engine.localAI!.summarize(
        'p1',
        { target_id: 'android-fake-1', max_tokens: 2_048 },
        signal,
      );
      expect(second.source).toBe('cache');
      expect(second.cache_hit).toBe(true);
      expect(Date.now() - started).toBeLessThan(120_000);
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
