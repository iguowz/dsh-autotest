import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

/**
 * Reproducible 30-minute AC-10 pre-run: launches an isolated DSH web profile
 * with the built dsh-autotest plugin and target_explorer_ui enabled, keeps a
 * real Explorer preview subscription refreshing at ~1 fps against the connected
 * Android device, periodically reconnects, and samples the DSH server process
 * RSS. Also measures a no-plugin DSH web profile RSS baseline.
 *
 * Prerequisites: DSH web installation (set DSH_WEB_BIN to its dsh executable if
 * it is not on PATH), pnpm install + pnpm build, local Chrome for Playwright,
 * and an ADB device with com.example.android.notepad in foreground.
 * Report: test-results/dsh-host-soak-report.json.
 *
 * RSS includes the whole DSH host process; plugin-only heap is not separable,
 * external adb/Chrome processes are excluded, and no GC is forced.
 */
const workspace = process.cwd();
const dsh = process.env.DSH_WEB_BIN ?? 'dsh';
const durationSec = Math.max(10, Math.min(7200, Number(process.env.DSH_HOST_SOAK_SECONDS ?? '1800')));
const settleMs = Number(process.env.DSH_HOST_SETTLE_MS ?? '12000');
const sampleMs = Number(process.env.DSH_HOST_SAMPLE_MS ?? '15000');
// 预跑默认按 Explorer 当前默认 8 fps 持续压测，仍可用 DSH_HOST_REFRESH_HZ
// 覆盖（0.2..15，与 ui.explorer.thumbnail_fps 及 Client tick 最小 50ms 同步）。
const refreshHz = Math.min(15, Math.max(0.2, Number(process.env.DSH_HOST_REFRESH_HZ ?? '8') || 8));
const refreshIntervalMs = Math.max(50, Math.round(1000 / refreshHz));
const inspectEnabled = process.env.DSH_HOST_INSPECT === '1';
const reportPath = path.resolve('test-results', 'dsh-host-soak-report.json');
const baseHome = path.join(workspace, '.tmp-dsh-host-base');
const workHome = path.join(workspace, '.tmp-dsh-host-work');

function rmrf(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Best effort; stale dirs are cleaned before next launch anyway.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runDsh(home, args, timeout = 120000) {
  return execFileSync(dsh, args, {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
}

function getListenerPid(port) {
  const out = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
  return Number(out.trim());
}

function sampleRssBytes(pid) {
  const out = execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`],
    { encoding: 'utf8', timeout: 30000 },
  );
  return Number(out.trim());
}

/**
 * Minimal Node inspector client. Only used when DSH_HOST_INSPECT=1: it lets
 * the sampler force HeapProfiler.collectGarbage and read process.memoryUsage()
 * of the DSH host process without adding any code to the plugin under test.
 */
class InspectorClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    if (typeof WebSocket !== 'function') throw new Error('global WebSocket unavailable');
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('inspector websocket error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof message.id !== 'number') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(String(message.error.message ?? 'inspector error')));
      else pending.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
  }
}

async function connectInspector(logPath, expectedPid) {
  const deadline = Date.now() + 8000;
  let urls = [];
  while (Date.now() < deadline) {
    try {
      const log = fs.readFileSync(logPath, 'utf8');
      urls = [...log.matchAll(/Debugger listening on (ws:\/\/[^\s]+)/g)].map((match) => match[1]);
    } catch {
      urls = [];
    }
    if (urls.length > 0) break;
    await sleep(200);
  }
  for (const url of urls) {
    try {
      const client = new InspectorClient(url);
      await client.connect();
      const evaluated = await client.send('Runtime.evaluate', {
        expression: 'process.pid',
        returnByValue: true,
      });
      if (Number(evaluated?.result?.value) === expectedPid) return client;
      client.close();
    } catch {
      // Try the next debugger URL; DSH may start helper node processes too.
    }
  }
  return null;
}

async function sampleInspectorHeap(client) {
  await client.send('HeapProfiler.collectGarbage');
  const evaluated = await client.send('Runtime.evaluate', {
    expression: 'JSON.stringify(process.memoryUsage())',
    returnByValue: true,
  });
  return JSON.parse(String(evaluated?.result?.value ?? '{}'));
}

function stopPid(pid) {
  if (!pid || !Number.isFinite(pid)) return;
  try {
    execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`],
      { encoding: 'utf8', timeout: 30000 },
    );
  } catch {
    // Already gone.
  }
}

function mb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

async function startDshServer(home, logName) {
  const logPath = path.resolve('test-results', logName);
  fs.writeFileSync(logPath, '');
  const child = spawn(dsh, ['web', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
    env: {
      ...process.env,
      DSH_HOME: home,
      ...(inspectEnabled
        ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, '--inspect=0'].filter(Boolean).join(' ') }
        : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: true,
  });
  let log = '';
  child.stdout.on('data', (chunk) => {
    const text = String(chunk);
    log += text;
    fs.appendFileSync(logPath, text);
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    log += text;
    fs.appendFileSync(logPath, text);
  });
  const deadline = Date.now() + 90000;
  let match = null;
  while (Date.now() < deadline) {
    match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/\S+)/);
    if (match) break;
    if (child.exitCode !== null) {
      throw new Error(`DSH server exited before URL: ${log.slice(-1000)}`);
    }
    await sleep(250);
  }
  if (!match) throw new Error(`DSH server URL timeout: ${log.slice(-1000)}`);
  const url = match[1];
  const port = Number(match[2]);
  const pid = getListenerPid(port);
  if (!Number.isFinite(pid) || pid <= 0) throw new Error(`no listener pid for port ${port}`);
  return { child, url, port, pid, logPath };
}

async function measureNoPluginBaseline() {
  rmrf(baseHome);
  runDsh(baseHome, ['web', '--help']);
  const server = await startDshServer(baseHome, 'dsh-host-base-server.log');
  try {
    await sleep(settleMs);
    const samples = [];
    for (let i = 0; i < 5; i += 1) {
      samples.push(sampleRssBytes(server.pid));
      await sleep(2000);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      rss_mb_samples: samples.map(mb),
      rss_mb_median: mb(sorted[Math.floor(sorted.length / 2)]),
      port: server.port,
    };
  } finally {
    stopPid(server.pid);
    await sleep(1000);
    rmrf(baseHome);
  }
}

async function installProfile() {
  rmrf(workHome);
  runDsh(workHome, ['web', '--help']);
  runDsh(workHome, ['plugin', '--profile', 'web', 'add', workspace]);
  const patchPath = path.join(workHome, 'profiles', 'web', 'cordis.patch.yml');
  fs.writeFileSync(
    patchPath,
    [
      '- id: dsh-autotest',
      '  config:',
      '    features:',
      '      target_explorer_ui: true',
      '    safety:',
      '      allowed_packages:',
      '        - com.example.android.notepad',
      '      allow_system_keys: true',
      '    frame:',
      '      pair_max_span_ms: 10000',
      '      static_quiet_ms: 300',
      '      static_poll_interval_ms: 1000',
      '      dynamic_interval_ms: 800',
      '    ui:',
      '      explorer:',
      `        thumbnail_fps: ${refreshHz}`,
      '',
    ].join('\n'),
  );
}

async function main() {
  let server = null;
  let browser = null;
  let serverPid = 0;
  let inspector = null;
  let rssSamples = [];
  const startedAt = Date.now();
  try {
    execFileSync('adb', ['shell', 'svc', 'power', 'stayon', 'true'], { timeout: 15000 });
    execFileSync('adb', ['shell', 'am', 'force-stop', 'com.example.android.notepad'], { timeout: 15000 });
    execFileSync('adb', ['shell', 'am', 'start', '-n', 'com.example.android.notepad/.NotePadActivity'], {
      timeout: 15000,
    });
    await sleep(2000);

    console.log('measuring no-plugin DSH baseline...');
    const noPlugin = await measureNoPluginBaseline();
    console.log('no-plugin baseline', JSON.stringify(noPlugin));

    await installProfile();
    server = await startDshServer(workHome, 'dsh-host-work-server.log');
    serverPid = server.pid;
    if (inspectEnabled) {
      inspector = await connectInspector(server.logPath, server.pid);
      console.log('inspector', inspector ? 'connected' : 'unavailable');
    }
    await sleep(settleMs);
    const pluginBaselineBytes = sampleRssBytes(serverPid);
    const pluginBaselineMem = inspector ? await sampleInspectorHeap(inspector).catch(() => null) : null;
    console.log(
      'plugin-enabled DSH baseline MB',
      mb(pluginBaselineBytes),
      'pid',
      serverPid,
      'port',
      server.port,
    );

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(0);
    page.on('pageerror', (error) => console.log('PAGE_ERROR', String(error)));
    const beforeDriver = sampleRssBytes(serverPid);

    // Sample RSS (and, with DSH_HOST_INSPECT=1, GC'd heap memoryUsage) while
    // the browser-side driver runs the preview loop. A recursive timeout keeps
    // inspector round trips from overlapping.
    let samplerActive = true;
    let samplerTimer = null;
    const t0 = Date.now();
    rssSamples = [{ t_ms: 0, rss_mb: mb(beforeDriver) }];
    const scheduleSample = () => {
      samplerTimer = setTimeout(async () => {
        if (!samplerActive) return;
        try {
          const rss = sampleRssBytes(serverPid);
          const mem = inspector ? await sampleInspectorHeap(inspector) : null;
          // GC 模式下统一用强制 GC 后的 RSS 作为样本口径，并保留 GC 前值对照；
          // 非 GC 模式保持原来的直接 RSS 采样。
          const rssForSample = mem?.rss ?? rss;
          rssSamples.push({
            t_ms: Date.now() - t0,
            rss_mb: mb(rssForSample),
            ...(mem
              ? {
                  rss_pre_gc_mb: mb(rss),
                  heap_used_mb: mb(mem.heapUsed),
                  heap_total_mb: mb(mem.heapTotal),
                  external_mb: mb(mem.external),
                  array_buffers_mb: mb(mem.arrayBuffers),
                }
              : {}),
          });
        } catch (error) {
          rssSamples.push({ t_ms: Date.now() - t0, rss_mb: null, error: String(error) });
        }
        if (samplerActive) scheduleSample();
      }, sampleMs);
    };
    scheduleSample();

    let driverResult;
    try {
      await page.goto(server.url, { waitUntil: 'domcontentloaded' });
      await sleep(3500);
      const continueButton = page.getByRole('button', { name: '继续', exact: true });
      if ((await continueButton.count()) > 0) {
        await continueButton.click();
        await sleep(800);
      }
      await page.keyboard.press('Escape');
      driverResult = await page.evaluate(
        async ({ durationMs, refreshIntervalMs }) => {
          const BASE = '/api/automation/explorer';
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const post = async (pathName, body, conn) => {
            const headers = { 'content-type': 'application/json' };
            if (conn) headers['x-automation-connection'] = conn;
            const response = await fetch(BASE + pathName, {
              method: 'POST',
              headers,
              body: JSON.stringify(body),
            });
            const text = await response.text();
            let json;
            try {
              json = JSON.parse(text);
            } catch {
              json = { raw: text.slice(0, 300) };
            }
            return { status: response.status, json };
          };
          const started = Date.now();
          const deadline = started + durationMs;
          let conn = null;
          let subId = null;
          let targetId = null;
          let cycles = 0;
          let refreshes = 0;
          let views = 0;
          let reconnects = 0;
          let errors = 0;
          const errorSamples = [];
          const openConnection = async () => {
            if (conn) {
              try {
                if (subId) await post('/preview/unsubscribe', { subscription_id: subId }, conn);
              } catch {
                // best effort before reconnect
              }
              try {
                await post('/disconnect', {}, conn);
              } catch {
                // best effort before reconnect
              }
            }
            const connected = await post('/connect', {});
            conn = connected.json.data.connection_id;
            const targets = await post('/targets', {}, conn);
            const ready = targets.json.data.items.filter((item) => item.status === 'ready');
            const target = ready.find((item) => String(item.target_id).includes('android')) ?? ready[0];
            if (!target) throw new Error('no ready target: ' + JSON.stringify(targets.json).slice(0, 300));
            targetId = target.target_id;
            const sub = await post(
              '/preview/subscribe',
              { target_id: targetId, mode: 'thumb', wait_ms: 1500 },
              conn,
            );
            subId = sub.json.data.subscription_id;
            let view = sub.json.data.view;
            const until = Date.now() + 30000;
            while (!view && Date.now() < until) {
              await sleep(500);
              const refreshed = await post('/preview/refresh', { subscription_ids: [subId] }, conn);
              view = refreshed.json.data?.items?.[0]?.view;
            }
            if (!view) throw new Error('preview did not materialize');
            return true;
          };
          try {
            await openConnection();
            let lastReconnectAt = Date.now();
            while (Date.now() < deadline) {
              const tickStarted = Date.now();
              if (tickStarted - lastReconnectAt >= 120000) {
                reconnects += 1;
                await openConnection();
                lastReconnectAt = Date.now();
              }
              const refreshed = await post('/preview/refresh', { subscription_ids: [subId] }, conn);
              refreshes += 1;
              if (refreshed.json?.data?.items?.[0]?.view) views += 1;
              cycles += 1;
              await sleep(Math.max(0, refreshIntervalMs - (Date.now() - tickStarted)));
            }
          } catch (error) {
            errors += 1;
            errorSamples.push(String(error));
          } finally {
            try {
              if (subId) await post('/preview/unsubscribe', { subscription_id: subId }, conn);
            } catch {
              // best effort
            }
            try {
              if (conn) await post('/disconnect', {}, conn);
            } catch {
              // best effort
            }
          }
          return {
            duration_ms: Date.now() - started,
            cycles,
            refreshes,
            views,
            reconnects,
            errors,
            error_samples: errorSamples.slice(0, 5),
            target_kind: 'android',
          };
        },
        { durationMs: durationSec * 1000, refreshIntervalMs },
      );
    } finally {
      samplerActive = false;
      if (samplerTimer) clearTimeout(samplerTimer);
    }
    await sleep(8000);
    const afterCleanupPreGc = sampleRssBytes(serverPid);
    const afterCleanupMem = inspector ? await sampleInspectorHeap(inspector).catch(() => null) : null;
    const afterCleanup = afterCleanupMem?.rss ?? afterCleanupPreGc;
    rssSamples.push({
      t_ms: Date.now() - t0,
      rss_mb: mb(afterCleanup),
      ...(afterCleanupMem
        ? {
            rss_pre_gc_mb: mb(afterCleanupPreGc),
            heap_used_mb: mb(afterCleanupMem.heapUsed),
            heap_total_mb: mb(afterCleanupMem.heapTotal),
            external_mb: mb(afterCleanupMem.external),
            array_buffers_mb: mb(afterCleanupMem.arrayBuffers),
          }
        : {}),
    });

    const values = rssSamples.map((s) => s.rss_mb).filter((value) => typeof value === 'number');
    const peak = Math.max(...values);
    // 驱动起点在 DSH Web UI 页面加载前；页面首次加载会带来一次性 RSS/缓冲区
    // 增长。用 60s 预热后的样本计算稳态漂移，避免把页面加载误判为长稳泄漏。
    const steadySamples = rssSamples.filter(
      (sample) => sample.t_ms >= 60000 && typeof sample.rss_mb === 'number',
    );
    const steadyAfter60s =
      steadySamples.length >= 2
        ? (() => {
            const first = steadySamples[0];
            const last = steadySamples[steadySamples.length - 1];
            const steadyRss = steadySamples.map((sample) => sample.rss_mb);
            const steadyHeap = steadySamples
              .map((sample) => sample.heap_used_mb)
              .filter((value) => typeof value === 'number');
            return {
              samples: steadySamples.length,
              first_t_ms: first.t_ms,
              last_t_ms: last.t_ms,
              rss_start_mb: first.rss_mb,
              rss_end_mb: last.rss_mb,
              rss_delta_mb: mb((last.rss_mb - first.rss_mb) * 1024 * 1024),
              rss_min_mb: Math.min(...steadyRss),
              rss_max_mb: Math.max(...steadyRss),
              ...(steadyHeap.length >= 2
                ? {
                    heap_used_start_mb: steadyHeap[0],
                    heap_used_end_mb: steadyHeap[steadyHeap.length - 1],
                    heap_used_delta_mb: mb((steadyHeap[steadyHeap.length - 1] - steadyHeap[0]) * 1024 * 1024),
                    heap_used_min_mb: Math.min(...steadyHeap),
                    heap_used_max_mb: Math.max(...steadyHeap),
                  }
                : {}),
            };
          })()
        : null;
    const dshVersion = (() => {
      try {
        return runDsh(workHome, ['--version'], 30000).trim().split(/\r?\n/).pop() ?? '';
      } catch {
        return '';
      }
    })();
    const report = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      dsh_version: dshVersion,
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
      actual_duration_ms: Date.now() - startedAt,
      requested_driver_ms: durationSec * 1000,
      refresh_hz: refreshHz,
      refresh_interval_ms: refreshIntervalMs,
      explorer: driverResult,
      rss_mb: {
        no_plugin_median: noPlugin.rss_mb_median,
        plugin_enabled_baseline: mb(pluginBaselineBytes),
        plugin_enabled_baseline_after_gc: pluginBaselineMem ? mb(pluginBaselineMem.rss) : null,
        driver_start: mb(beforeDriver),
        driver_end_after_cleanup: mb(afterCleanup),
        peak: peak,
        growth_start_to_end: mb(afterCleanup - beforeDriver),
        peak_growth_from_start: mb(Math.max(0, peak * 1024 * 1024 - beforeDriver)),
      },
      gc_heap: inspector
        ? {
            forced_gc: true,
            baseline: pluginBaselineMem
              ? {
                  heap_used_mb: mb(pluginBaselineMem.heapUsed),
                  heap_total_mb: mb(pluginBaselineMem.heapTotal),
                  external_mb: mb(pluginBaselineMem.external),
                  array_buffers_mb: mb(pluginBaselineMem.arrayBuffers),
                }
              : null,
            after_cleanup: afterCleanupMem
              ? {
                  heap_used_mb: mb(afterCleanupMem.heapUsed),
                  heap_total_mb: mb(afterCleanupMem.heapTotal),
                  external_mb: mb(afterCleanupMem.external),
                  array_buffers_mb: mb(afterCleanupMem.arrayBuffers),
                }
              : null,
          }
        : null,
      steady_after_60s: steadyAfter60s,
      sample_count: rssSamples.length,
      samples: rssSamples,
      boundary: inspector
        ? 'RSS/heap cover the whole DSH web host process (DSH UI/server bundles + plugin). HeapProfiler.collectGarbage is sent before every heap sample; plugin-only heap is still not separable; external adb/Chrome processes are excluded.'
        : 'RSS is the whole DSH web host process (DSH UI/server bundles + plugin). Plugin-only heap is not separable; external adb/Chrome processes are excluded. No GC is forced (set DSH_HOST_INSPECT=1 to force GC and collect heapUsage).',
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ dsh_host_soak: { ...report, samples: undefined } }));
  } finally {
    try {
      inspector?.close();
    } catch {
      // ignore
    }
    try {
      if (browser) await browser.close();
    } catch {
      // ignore
    }
    stopPid(serverPid || (server ? server.pid : 0));
    await sleep(800);
    rmrf(workHome);
    try {
      execFileSync('adb', ['shell', 'svc', 'power', 'stayon', 'false'], { timeout: 15000 });
    } catch {
      // ignore
    }
  }
}

await main();
