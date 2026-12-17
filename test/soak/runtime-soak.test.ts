import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { createLocalRuntime } from '../../src/startup/local-runtime.js';
import { FakeAdapter } from '../support/fakes.js';

/**
 * Long-running runtime soak (gated): drives real timers, SQLite, artifacts,
 * capture loops, leases, actions, case execution and repeated Explorer
 * connections against the offline reference adapter. It reports real
 * wall-clock iterations and memory so AC-10-style reference runs can point at
 * test-results/soak-report.json. Kept out of the default suite because even
 * the minimum 60 s run would dominate a normal test pass.
 */
const enabled = process.env.DSH_AUTO_SOAK === '1';
const rawSeconds = Number(process.env.DSH_AUTO_SOAK_SECONDS ?? '60');
const soakSeconds = Number.isFinite(rawSeconds) ? Math.max(10, Math.min(7200, Math.floor(rawSeconds))) : 60;
const maxRssGrowthMb = Number(process.env.DSH_AUTO_SOAK_MAX_RSS_GROWTH_MB ?? '128');
const maxHeapGrowthMb = Number(process.env.DSH_AUTO_SOAK_MAX_HEAP_GROWTH_MB ?? '96');
const targetId = 'android-fake-1';
const principal = 'soak';
const reportPath = path.resolve('test-results', 'soak-report.json');

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

function memorySnapshot(): { rss: number; heapUsed: number; external: number; arrayBuffers: number } {
  const memory = process.memoryUsage();
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
  };
}

async function directorySize(dir: string): Promise<{ files: number; bytes: number }> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    return { files: 0, bytes: 0 };
  }
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    try {
      const info = await stat(full);
      files += 1;
      bytes += info.size;
    } catch {
      // Evidence pruned between listing and stat is not a soak failure.
    }
  }
  return { files, bytes };
}

describe.skipIf(!enabled)('runtime soak (DSH_AUTO_SOAK=1, gated)', () => {
  it(
    `keeps memory, holders and attachments bounded for ${soakSeconds}s of observe/act/explorer/case cycles`,
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-soak-'));
      const dataDir = path.join(root, 'data');
      const evidenceDir = path.join(root, 'evidence');
      const config = validateConfig({
        features: { target_explorer_ui: true },
        evidence: { root_dir: evidenceDir },
        session: { idle_timeout_ms: 3_600_000, preview_ttl_ms: 5_000 },
        safety: { allowed_packages: ['com.example.app'] },
        frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100 },
      });
      const adapter = new FakeAdapter({ mutateOnAct: true });
      const runtime = await createLocalRuntime(config, {
        workspace_root: root,
        data_dir: dataDir,
        adapters: [adapter],
        env: { ...process.env },
      });
      const engine = runtime.engine;
      const explorer = engine.explorer!;
      const signal = new AbortController().signal;
      const startedAt = Date.now();
      const deadline = startedAt + soakSeconds * 1000;
      try {
        await engine.sessions.attach(principal, { target_id: targetId }, signal);
        const coreRuntime = engine.core.runtimes.get(targetId)!;
        await engine.observation.state(
          principal,
          { target_id: targetId, include_image: false, include_tree: false, timeout_ms: 5_000 },
          signal,
        );
        const baselineHolders = coreRuntime.holders.size;
        const baselineAttachments = coreRuntime.attachments.size;
        expect(baselineAttachments).toBe(1);

        /**
         * One workload cycle: preview subscription lifecycle, lease, click,
         * settle observation, and (periodically) a tiny case run. Leases and
         * Explorer connections are released in finally paths so a leaked
         * holder causes this loop to fail instead of silently accumulating.
         */
        const runCycle = async (cycle: number): Promise<boolean> => {
          const connectionId = `soak-${cycle}`;
          const ctx = {
            signal,
            principal: `explorer:${connectionId}`,
            connection_id: connectionId,
          };
          const opened = await explorer.openPreview(
            { target_id: targetId, mode: 'thumb', wait_ms: 1_500 },
            ctx,
          );
          const materialized = opened.view !== null;
          await explorer.refreshPreviews([opened.subscription_id], ctx);
          await explorer.disconnectConnection(connectionId);
          if (coreRuntime.holders.size !== baselineHolders) {
            throw new Error(
              `holder leak after explorer cycle ${cycle}: ${coreRuntime.holders.size} != ${baselineHolders}`,
            );
          }
          const lease = await engine.core.lease(
            principal,
            { action: 'acquire', target_id: targetId, mode: 'exclusive', ttl_ms: 10_000 },
            signal,
          );
          const leaseId = String(lease.lease_id);
          try {
            const acted = await engine.interaction.act(
              principal,
              {
                cmd_id: engine.core.ids.next('req'),
                target_id: targetId,
                lease_id: leaseId,
                action: 'click',
                by: { type: 'id', value: 'btn_login' },
                wait: { stable: false },
              },
              signal,
            );
            if (acted.status !== 'applied') {
              throw new Error(`soak click status ${String(acted.status)} at cycle ${cycle}`);
            }
            const state = await engine.observation.state(
              principal,
              { target_id: targetId, include_image: false, include_tree: false, timeout_ms: 5_000 },
              signal,
            );
            if (state.target_id !== targetId) {
              throw new Error(`soak state lost target at cycle ${cycle}`);
            }
          } finally {
            await engine.core.lease(
              principal,
              { action: 'release', target_id: targetId, lease_id: leaseId },
              signal,
            );
          }
          if (cycle > 0 && cycle % 20 === 10) {
            const resolved = await engine.cases.run(
              principal,
              {
                case: {
                  dsl_version: 1,
                  name: 'soak-assert',
                  target: targetId,
                  steps: [
                    { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                  ],
                },
              },
              signal,
            );
            if (resolved.status !== 'passed') {
              throw new Error(`soak case ${resolved.status} at cycle ${cycle}`);
            }
          }
          if (coreRuntime.holders.size !== baselineHolders) {
            throw new Error(
              `holder leak after action cycle ${cycle}: ${coreRuntime.holders.size} != ${baselineHolders}`,
            );
          }
          if (coreRuntime.attachments.size !== baselineAttachments) {
            throw new Error(
              `attachment leak after cycle ${cycle}: ${coreRuntime.attachments.size} != ${baselineAttachments}`,
            );
          }
          return materialized;
        };

        // Warm up V8/SQLite caches before taking the memory baseline.
        for (let warm = 0; warm < 3 && Date.now() < deadline; warm += 1) await runCycle(warm);
        const baseline = memorySnapshot();
        let peak = { ...baseline };
        let iterations = 0;
        let explorerViews = 0;
        let casesRun = 0;
        let cycle = 3;
        while (Date.now() < deadline) {
          if (await runCycle(cycle)) explorerViews += 1;
          iterations += 1;
          if (cycle % 20 === 10) casesRun += 1;
          const sample = memorySnapshot();
          peak = {
            rss: Math.max(peak.rss, sample.rss),
            heapUsed: Math.max(peak.heapUsed, sample.heapUsed),
            external: Math.max(peak.external, sample.external),
            arrayBuffers: Math.max(peak.arrayBuffers, sample.arrayBuffers),
          };
          cycle += 1;
        }
        const end = memorySnapshot();
        const dbInfo = await stat(path.join(dataDir, 'automation', 'state.sqlite3')).catch(() => null);
        const evidence = await directorySize(evidenceDir);
        const report = {
          schema_version: 1,
          generated_at: new Date().toISOString(),
          requested_duration_s: soakSeconds,
          actual_duration_ms: Date.now() - startedAt,
          iterations,
          explorer_views_materialized: explorerViews,
          cases_run: casesRun,
          baseline_mb: {
            rss: mb(baseline.rss),
            heap_used: mb(baseline.heapUsed),
            external: mb(baseline.external),
            array_buffers: mb(baseline.arrayBuffers),
          },
          end_mb: {
            rss: mb(end.rss),
            heap_used: mb(end.heapUsed),
            external: mb(end.external),
            array_buffers: mb(end.arrayBuffers),
          },
          peak_mb: {
            rss: mb(peak.rss),
            heap_used: mb(peak.heapUsed),
            external: mb(peak.external),
            array_buffers: mb(peak.arrayBuffers),
          },
          growth_mb: {
            rss_end: mb(end.rss - baseline.rss),
            rss_peak: mb(peak.rss - baseline.rss),
            heap_end: mb(end.heapUsed - baseline.heapUsed),
            heap_peak: mb(peak.heapUsed - baseline.heapUsed),
          },
          thresholds_mb: { rss_growth: maxRssGrowthMb, heap_growth: maxHeapGrowthMb },
          holders: { baseline: baselineHolders, end: coreRuntime.holders.size },
          attachments: { baseline: baselineAttachments, end: coreRuntime.attachments.size },
          runtime_state: coreRuntime.state,
          state_db_bytes: dbInfo?.size ?? null,
          evidence_files: evidence.files,
          evidence_bytes: evidence.bytes,
          node_version: process.version,
          platform: process.platform,
          arch: process.arch,
        };
        await mkdir(path.dirname(reportPath), { recursive: true });
        await writeFile(reportPath, JSON.stringify(report, null, 2));
        console.log(JSON.stringify({ soak: report }));
        expect(iterations).toBeGreaterThan(0);
        expect(casesRun).toBeGreaterThan(0);
        expect(coreRuntime.state).toBe('active');
        expect(coreRuntime.holders.size).toBe(baselineHolders);
        expect(coreRuntime.attachments.size).toBe(baselineAttachments);
        expect(report.growth_mb.rss_end).toBeLessThanOrEqual(maxRssGrowthMb);
        expect(report.growth_mb.heap_end).toBeLessThanOrEqual(maxHeapGrowthMb);
      } finally {
        await runtime.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    (soakSeconds + 120) * 1000,
  );
});
