import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../../src/config/validate-config.js';
import { sha256 } from '../../../src/core/canonical.js';
import { createLocalRuntime } from '../../../src/startup/local-runtime.js';
import { FakeAdapter } from '../../support/fakes.js';

const enabled = process.env.DSH_AUTO_LOCAL_AI_VISION_REAL === '1';
const endpoint = process.env.DSH_AUTO_LOCAL_AI_BASE_URL ?? 'http://127.0.0.1:8888/v1';
const visionModel = process.env.DSH_AUTO_LOCAL_AI_VISION_MODEL ?? 'mradermacher/UI-Venus-1.5-8B-GGUF';
const apiKey = process.env.DSH_AUTO_LOCAL_AI_API_KEY ?? '';
const reportPath = path.resolve('test-results', 'local-ai-vision-real-report.json');

describe.skipIf(!enabled)('LocalAI real vision OCR fallback (gated)', () => {
  it('returns a strict OcrV1 summary from the loaded local vision model when no safe structure is usable', async () => {
    if (apiKey.length === 0) {
      throw new Error('DSH_AUTO_LOCAL_AI_API_KEY is required when DSH_AUTO_LOCAL_AI_VISION_REAL=1');
    }
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-localai-vision-real-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: {
        endpoint,
        text_model: 'Qwythos-9B-GGUF',
        vision_model: visionModel,
        timeout_ms: 30_000,
        max_output_tokens: 1_536,
        idle_unload_ms: 60_000,
        max_concurrency: 1,
      },
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: ['com.example.app'] },
      frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
    });
    // A real rendered UI screenshot (720×1280) stands in for a device frame
    // whose accessibility tree is empty; only the vision fallback can read it.
    const fixtureImage = readFileSync(path.resolve('test/fixtures/vision/ui-sample.png'));
    const fixtureWidth = 720;
    const fixtureHeight = 1280;
    const adapter = new FakeAdapter({
      screen: { width: fixtureWidth, height: fixtureHeight, nodes: [], color: [24, 32, 48] },
    });
    const baseCapture = adapter.capture.bind(adapter);
    adapter.capture = async (req, ctx) => {
      const raw = await baseCapture(req, ctx);
      if (!raw.image) return raw;
      return {
        ...raw,
        image: {
          ...raw.image,
          bytes: fixtureImage,
          mime: 'image/png',
          width: fixtureWidth,
          height: fixtureHeight,
          sha256: sha256(fixtureImage),
        },
      };
    };
    const runtime = await createLocalRuntime(config, {
      workspace_root: root,
      data_dir: dataDir,
      env: { ...process.env, DSH_AUTO_LOCAL_AI_API_KEY: apiKey },
      adapters: [adapter],
    });
    try {
      const signal = new AbortController().signal;
      await runtime.engine.sessions.attach('vision', { target_id: 'android-fake-1' }, signal);
      const coreRuntime = runtime.engine.core.runtimes.get('android-fake-1')!;
      for (let i = 0; i < 200 && coreRuntime.gate.currentStatic() === null; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      const frame = coreRuntime.gate.currentStatic();
      expect(frame).not.toBeNull();
      expect(frame!.safeTree.nodes).toHaveLength(0);
      const started = Date.now();
      const result = await runtime.engine.localAI!.summarize(
        'vision',
        { target_id: 'android-fake-1', max_tokens: 1_536 },
        signal,
      );
      const wallMs = Date.now() - started;
      const candidates = result.candidates as Array<Record<string, unknown>>;
      const provenance = result.provenance as Record<string, unknown>;
      const report = {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        endpoint_label: endpoint.replace(/\/v1\/?$/, ''),
        vision_model: visionModel,
        requested_max_tokens: 1_536,
        wall_ms: wallMs,
        source: result.source,
        degraded: result.degraded,
        confidence: result.confidence,
        provenance,
        summary_chars: String(result.summary).length,
        candidate_count: candidates.length,
        candidates_non_executable:
          candidates.length > 0 &&
          candidates.every((candidate) => candidate.ref === null && candidate.source === 'ocr'),
        cache_hit: result.cache_hit,
        warnings: result.warnings ?? [],
      };
      await mkdir(path.dirname(reportPath), { recursive: true });
      await writeFile(reportPath, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ local_ai_vision_real: report }));
      expect(result.source).toBe('ocr');
      expect(result.degraded).toBeNull();
      expect(provenance).toMatchObject({ ocr: true, schema_version: '1' });
      expect(String(provenance.model)).toMatch(/UI-Venus/i);
      expect(typeof result.summary).toBe('string');
      expect(String(result.summary).length).toBeGreaterThan(0);
      expect(Array.isArray(candidates)).toBe(true);
      expect(candidates.every((candidate) => candidate.ref === null && candidate.source === 'ocr')).toBe(
        true,
      );
      expect(typeof result.confidence).toBe('number');
      expect(result.confidence as number).toBeGreaterThanOrEqual(0.6);
      expect(result.cache_hit).toBe(false);
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
