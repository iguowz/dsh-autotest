import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { BUILTIN_WEB_TEMPLATES, buildBuiltinWebTemplateDsl } from '../../src/core/builtin-case-templates.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import { createWebPlaygroundServer } from '../../src/transports/cli/web-playground.js';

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
