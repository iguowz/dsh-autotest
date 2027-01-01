import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { BUILTIN_WEB_TEMPLATES, buildBuiltinWebTemplateDsl } from '../../src/core/builtin-case-templates.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import { createWebPlaygroundServer } from '../../src/transports/cli/web-playground.js';
import { decodeImage } from '../../src/core/image-codec.js';

const enabled = process.env.DSH_AUTO_E2E === '1';

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectFiles(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe.skipIf(!enabled)('browser DSL cases against the offline playground (real Playwright)', () => {
  it('passes form, search/favorites and navigation/iframe scenarios with complete redacted evidence', async () => {
    const playground = await createWebPlaygroundServer({ port: 0 });
    const temp = await mkdtemp(path.join(tmpdir(), 'dsh-auto-web-cases-e2e-'));
    const evidenceRoot = path.join(temp, 'evidence');
    const config = validateConfig({
      targets: { web: { playwright: { headless: true } } },
      safety: { allowed_origins: [new URL(playground.url).origin] },
      evidence: { root_dir: evidenceRoot },
      frame: { static_quiet_ms: 120, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: temp,
      data_dir: path.join(temp, 'data'),
    });
    const signal = new AbortController().signal;
    try {
      const discovered = await runtime.engine.discovery.listTargets(
        { platform: 'web', timeout_ms: 20_000 },
        'e2e',
        signal,
      );
      const web = discovered.targets.find((target) => target.kind === 'web');
      expect(web).toBeDefined();
      expect(web?.transport).toBe('playwright');

      for (const template of BUILTIN_WEB_TEMPLATES) {
        const dsl = buildBuiltinWebTemplateDsl(template.id, {
          target: web!.target_id,
          baseUrl: playground.url,
        });
        const result = await runtime.engine.cases.run('e2e', { case: dsl }, signal);
        expect(result.status, `${template.id}: ${result.error?.message ?? ''}`).toBe('passed');
        expect(result.failed_step).toBeNull();
        expect(result.passed_steps).toBe(template.step_count);
        expect(result.evidence.complete).toBe(true);
        expect(result.evidence.artifact_count).toBeGreaterThan(0);
      }

      // Web 目标与 Android 共用同一套证据叠加：操作前截图记录真实点击/滑动
      // 几何，动作后稳定等待超时仍从实时安全帧补齐 after 截图。
      const overlayCase = await runtime.engine.cases.run(
        'e2e',
        {
          case: {
            dsl_version: 1,
            name: '浏览器证据点击与滑动叠加',
            target: web!.target_id,
            timeout_ms: 60_000,
            evidence: { screenshots: 'each_step', structures: 'each_step', metrics: false },
            steps: [
              {
                id: 'open',
                action: 'navigate',
                url: new URL('/catalog', playground.url).toString(),
                wait: { stable: true, quiet_ms: 200, timeout_ms: 10_000 },
              },
              { id: 'ready', action: 'wait_stable', quiet_ms: 200, timeout_ms: 8_000 },
              {
                id: 'click-fav',
                action: 'click',
                by: { type: 'test_id', value: 'fav-alpha' },
                wait: { stable: true, quiet_ms: 200, timeout_ms: 8_000 },
              },
              {
                id: 'swipe-left',
                action: 'swipe',
                from: { x: 640, y: 360 },
                to: { x: 320, y: 360 },
                duration_ms: 200,
                // 不改变页面且静默窗口远大于超时：动作成功但无新静止帧，
                // 用于验证浏览器通道同样能从实时帧补齐 after 证据。
                wait: { stable: true, quiet_ms: 5000, timeout_ms: 800 },
              },
            ],
          },
        },
        signal,
      );
      expect(
        overlayCase.status,
        JSON.stringify({
          error: overlayCase.error?.message,
          failed_step: overlayCase.failed_step,
          steps: overlayCase.steps.map((step) => ({
            index: step.index,
            id: step.id,
            status: step.status,
            error: step.error,
            post_wait: step.post_wait,
          })),
        }),
      ).toBe('passed');
      expect(overlayCase.failed_step).toBeNull();
      const clickOverlay = overlayCase.steps[2]!.action_overlay;
      const swipeOverlay = overlayCase.steps[3]!.action_overlay;
      expect(clickOverlay).toMatchObject({
        schema_version: 1,
        action: 'click',
        coordinate_space: 'image_px',
      });
      expect(swipeOverlay).toMatchObject({
        schema_version: 1,
        action: 'swipe',
        coordinate_space: 'image_px',
        swipe: { duration_ms: 200 },
      });
      expect(clickOverlay?.click).toBeDefined();
      expect(clickOverlay!.click!.x).toBeGreaterThan(0);
      expect(clickOverlay!.click!.x).toBeLessThan(clickOverlay!.image_width);
      expect(clickOverlay!.click!.y).toBeGreaterThan(0);
      expect(clickOverlay!.click!.y).toBeLessThan(clickOverlay!.image_height);
      // Web 捕获空间为 1280×720；验证滑动几何按比例映射到实际截图（含 DPR 缩放）。
      expect(swipeOverlay!.swipe!.from.x / swipeOverlay!.image_width).toBeCloseTo(0.5, 2);
      expect(swipeOverlay!.swipe!.from.y / swipeOverlay!.image_height).toBeCloseTo(0.5, 2);
      expect(swipeOverlay!.swipe!.to.x / swipeOverlay!.image_width).toBeCloseTo(0.25, 2);
      expect(swipeOverlay!.swipe!.to.y / swipeOverlay!.image_height).toBeCloseTo(0.5, 2);
      // 人工化滑动把实际派发的多点轨迹映射到截图空间：首尾对齐且中间点偏离直线。
      const swipePoints = swipeOverlay!.swipe!.points;
      expect(swipePoints).toBeDefined();
      expect(swipePoints!.length).toBeGreaterThan(2);
      expect(swipePoints![0]).toEqual(swipeOverlay!.swipe!.from);
      expect(swipePoints![swipePoints!.length - 1]).toEqual(swipeOverlay!.swipe!.to);
      const straightDx = swipeOverlay!.swipe!.to.x - swipeOverlay!.swipe!.from.x;
      const straightDy = swipeOverlay!.swipe!.to.y - swipeOverlay!.swipe!.from.y;
      const straightLength = Math.hypot(straightDx, straightDy);
      const maxDeviation = Math.max(
        ...swipePoints!
          .slice(1, -1)
          .map(
            (point) =>
              Math.abs(
                (point.x - swipeOverlay!.swipe!.from.x) * straightDy -
                  (point.y - swipeOverlay!.swipe!.from.y) * straightDx,
              ) / straightLength,
          ),
      );
      expect(maxDeviation).toBeGreaterThan(0.5);
      expect(overlayCase.steps[3]!.status).toBe('passed');

      const overlayEvidence = await runtime.engine.evidence.getEvidence(
        'e2e',
        { case_id: overlayCase.case_id, limit: 200 },
        signal,
      );
      const timeline = overlayEvidence.timeline ?? [];
      const clickBefore = timeline.find(
        (item) => item.kind === 'image' && item.step === 3 && item.phase === 'before',
      );
      const swipeBefore = timeline.find(
        (item) => item.kind === 'image' && item.step === 4 && item.phase === 'before',
      );
      const swipeAfter = timeline.find(
        (item) => item.kind === 'image' && item.step === 4 && item.phase === 'after',
      );
      expect(clickBefore?.action_overlay).toEqual(clickOverlay);
      expect(swipeBefore?.action_overlay).toEqual(swipeOverlay);
      expect(swipeAfter).toBeDefined();
      expect(swipeAfter?.action_overlay).toBeUndefined();
      const read = await runtime.engine.core.artifacts.readCase(overlayCase.case_id);
      const manifestPaths = read.manifest.files.map((file) => file.path);
      expect(manifestPaths).toContain('steps/003_before.jpg');
      expect(manifestPaths).toContain('steps/003_after.jpg');
      expect(manifestPaths).toContain('steps/004_before.jpg');
      expect(manifestPaths).toContain('steps/004_after.jpg');
      expect(manifestPaths).toContain('trees/004.after.safe.json');
      const clickArtifact = overlayEvidence.artifacts.items.find(
        (item) => item.path === clickBefore!.artifact_path,
      );
      const jpeg = await runtime.engine.core.artifacts.read(clickArtifact!.uri, {
        max_bytes: 16 * 1024 * 1024,
      });
      const decoded = decodeImage(jpeg.bytes, { maxPixels: 4_000_000 });
      expect(decoded.width).toBe(clickOverlay!.image_width);
      expect(decoded.height).toBe(clickOverlay!.image_height);

      // 输入秘密（Ada / final note / Beta）不得出现在任何证据文件中；文本回显只保留 [REDACTED]。
      const files = await collectFiles(evidenceRoot);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const text = await readFile(file, 'utf8').catch(() => '');
        expect(text, file).not.toContain('final note');
        expect(text, file).not.toContain('Ada');
        expect(text, file).not.toContain('Beta');
      }
    } finally {
      await runtime.close();
      await playground.close();
      await rm(temp, { recursive: true, force: true });
    }
  }, 180_000);
});
