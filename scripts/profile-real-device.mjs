#!/usr/bin/env node
// 真机各阶段耗时采样：在已授权的 Android 测试设备上启动 Notepad，经真实
// LocalRuntime/AdbAdapter 执行发现、attach、waitStable、preview、query、lease、
// launch(act)、metrics、detach/close，并包装 adapter/redactor/artifact 关键方法
// 记录微阶段分布。只用于专用测试设备，不修改应用数据。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { validateConfig } from '../dist/config/validate-config.js';
import { createLocalRuntime } from '../dist/startup/local-runtime.js';

const workspace = process.cwd();
const packageName = process.env.DSH_AUTO_PROFILE_PACKAGE ?? 'com.example.android.notepad';
const serialFromEnv = process.env.DSH_AUTO_PROFILE_SERIAL ?? process.env.DSH_AUTO_ANDROID_SERIAL;
const transport = process.env.DSH_AUTO_PROFILE_TRANSPORT ?? 'adb';
const principal = 'device-profiler';
const runDir = path.join(workspace, 'test-results', `device-profile-${Date.now()}`);
const reportPath = path.join(workspace, 'test-results', `device-profile-report-${transport}.json`);

function adb(args, timeout = 30_000) {
  return execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function pickSerial() {
  if (serialFromEnv) return serialFromEnv;
  const listed = execFileSync('adb', ['devices', '-l'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const devices = listed
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === 'device');
  if (devices.length === 1) return devices[0][0];
  if (devices.length === 0) throw new Error('no authorized Android device in adb devices -l');
  throw new Error('multiple Android devices connected; set DSH_AUTO_PROFILE_SERIAL');
}

let serial = pickSerial();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const samples = new Map();
const capturePairs = new Map();
const adbCommandSamples = new Map();
function record(name, ms) {
  const list = samples.get(name) ?? [];
  list.push(Math.round(ms * 100) / 100);
  samples.set(name, list);
}
async function timed(name, fn) {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    record(name, performance.now() - started);
  }
}
function classifyAdb(args) {
  const text = args.join(' ');
  if (text.includes('sh -c')) return 'tree_fastpath';
  if (text.includes('exec-out screencap -p')) return 'screenshot';
  if (text.includes('shell wm size')) return 'geometry_wm_size';
  if (text.includes('shell dumpsys input')) return 'geometry_dumpsys_input';
  if (text.includes('shell dumpsys activity activities')) return 'foreground_activity';
  if (text.includes('shell dumpsys window')) return 'foreground_or_rotation_window';
  if (text.includes('uiautomator dump')) return 'tree_dump_legacy';
  if (text.includes('exec-out cat ')) return 'tree_cat_legacy';
  if (text.includes('shell rm -f ')) return 'cleanup_rm';
  if (text.includes(' get-state')) return 'get_state';
  if (text.includes(' devices -l')) return 'devices';
  if (text.includes('dumpsys meminfo')) return 'metrics_meminfo';
  if (text.includes('dumpsys cpuinfo')) return 'metrics_cpuinfo';
  if (text.includes('dumpsys battery')) return 'metrics_battery';
  if (text.includes('shell input ')) return 'input';
  if (text.includes('shell am start')) return 'launch';
  return 'other';
}
function recordAdbCommand(args, ms) {
  const name = classifyAdb(args);
  const list = adbCommandSamples.get(name) ?? [];
  list.push(Math.round(ms * 100) / 100);
  adbCommandSamples.set(name, list);
}
function instrument(target, method, name) {
  const original = target[method];
  if (typeof original !== 'function') return;
  target[method] = async function wrapped(...args) {
    const started = performance.now();
    try {
      return await original.apply(this, args);
    } finally {
      record(name, performance.now() - started);
    }
  };
}
function instrumentSync(target, method, name) {
  const original = target[method];
  if (typeof original !== 'function') return;
  target[method] = function wrappedSync(...args) {
    const started = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      record(name, performance.now() - started);
    }
  };
}
function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const avg = sorted.reduce((sum, value) => sum + value, 0) / Math.max(1, sorted.length);
  return {
    count: sorted.length,
    min: sorted[0] ?? null,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? null,
    avg: Math.round(avg * 100) / 100,
  };
}

let runtime = null;
let targetId = null;
let attached = false;
let report;
try {
  fs.mkdirSync(runDir, { recursive: true });
  // 授权测试设备专用：将 Notepad 带到前台（不重置应用数据）。
  adb(['shell', 'am', 'start', '-n', `${packageName}/.NotePadActivity`]);
  await sleep(1_500);
  const foreground = adb(['shell', 'dumpsys', 'activity', 'activities']);
  if (!foreground.includes(`${packageName}/.NotePadActivity`)) {
    throw new Error(`test app is not foreground: ${packageName}`);
  }

  const config = validateConfig({
    evidence: { root_dir: path.join(runDir, 'evidence'), retention_days: 1 },
    // 专用测试设备 profiling 允许 home 导航键以测量交互类动作的预检路径。
    safety: { allowed_packages: [packageName], allow_system_keys: true },
    frame: {
      pair_max_span_ms: 10_000,
      static_quiet_ms: 300,
      static_poll_interval_ms: 1_000,
      dynamic_interval_ms: 800,
    },
    session: { idle_timeout_ms: 120_000 },
    ...(transport === 'uiautodev'
      ? {
          targets: {
            uiautodev: {
              enabled: true,
              endpoint: process.env.DSH_AUTO_UIAUTODEV_ENDPOINT ?? 'http://127.0.0.1:33299',
              backend: 'a11y',
            },
          },
        }
      : {}),
  });
  const startedAt = performance.now();
  // createLocalRuntime 会构造全部 adapter、SQLite 并在返回前 start engine。
  runtime = await createLocalRuntime(config, {
    workspace_root: null,
    data_dir: path.join(runDir, 'data'),
  });
  record('stage.runtime_create', performance.now() - startedAt);

  const core = runtime.engine.core;
  const artifacts = runtime.engine.deps.artifacts;
  for (const adapter of core.adapters) {
    for (const method of [
      'listTargets',
      'openSession',
      'getCoordinateModel',
      'capture',
      'act',
      'metrics',
      'closeSession',
    ]) {
      instrument(adapter, method, `adapter.${adapter.adapter_id}.${method}`);
    }
    if (adapter.adapter_id === 'android-adb') {
      const originalRunAdb = adapter.runAdb;
      if (typeof originalRunAdb === 'function') {
        // runAdb 是私有传输入口；包装它即可按命令类别拆分真机 4s capture 的耗时构成。
        adapter.runAdb = async function wrappedRunAdb(...args) {
          const started = performance.now();
          try {
            return await originalRunAdb.apply(this, args);
          } finally {
            recordAdbCommand(Array.isArray(args[1]) ? args[1] : [], performance.now() - started);
          }
        };
      }
      const measuredCapture = adapter.capture;
      adapter.capture = async (...args) => {
        const result = await measuredCapture.apply(adapter, args);
        const key =
          result?.pair?.kind === 'verified'
            ? 'verified'
            : `${String(result?.pair?.kind)}:${String(result?.pair?.reason)}`;
        capturePairs.set(key, (capturePairs.get(key) ?? 0) + 1);
        return result;
      };
    }
    if (adapter.adapter_id === 'uiautodev-http' && typeof adapter.requestData === 'function') {
      const originalRequestData = adapter.requestData;
      adapter.requestData = async function wrappedRequestData(method, requestPath, ...rest) {
        const started = performance.now();
        try {
          return await originalRequestData.call(this, method, requestPath, ...rest);
        } finally {
          const pathText = String(requestPath);
          const category = pathText.includes('/uitree')
            ? 'uitree'
            : pathText.includes('/screenshot')
              ? 'screenshot'
              : pathText.includes('/window/size')
                ? 'window_size'
                : pathText.includes('/apps/current')
                  ? 'apps_current'
                  : pathText.includes('/presence')
                    ? 'presence'
                    : /^\/devices\/?$/.test(pathText)
                      ? 'devices'
                      : pathText === '/devices' || pathText.endsWith('/devices')
                        ? 'devices'
                        : 'other';
          record(`uiautodev.http.${category}`, performance.now() - started);
        }
      };
    }
  }
  // redactCapture 是同步 API，不能用 async wrapper 改变返回值。
  instrumentSync(core.redactor, 'redactCapture', 'redactor.redactCapture');
  instrument(artifacts, 'putSafe', 'artifacts.putSafe');
  instrument(artifacts, 'read', 'artifacts.read');
  instrument(artifacts, 'exists', 'artifacts.exists');

  const signal = new AbortController().signal;
  const discovery = await timed('stage.discovery.listTargets', () =>
    runtime.engine.discovery.listTargets({}, principal, signal),
  );
  const target = (discovery.targets ?? []).find(
    (entry) => entry.kind === 'android' && entry.status === 'ready' && entry.transport === transport,
  );
  if (!target) throw new Error('no ready ADB target discovered');
  targetId = target.target_id;

  await timed('stage.attach', () =>
    runtime.engine.sessions.attach(principal, { target_id: targetId, timeout_ms: 30_000 }, signal),
  );
  attached = true;
  await timed('stage.waitStable.cold', () =>
    runtime.engine.observation.waitStable(
      principal,
      { target_id: targetId, quiet_ms: 300, timeout_ms: 30_000 },
      signal,
    ),
  );
  await timed('stage.waitStable.warm', () =>
    runtime.engine.observation.waitStable(
      principal,
      { target_id: targetId, quiet_ms: 0, timeout_ms: 10_000 },
      signal,
    ),
  );

  await timed('stage.preview.thumb.cold', () =>
    runtime.engine.observation.preview(
      principal,
      { target_id: targetId, mode: 'thumb', wait_for_static: true, timeout_ms: 30_000 },
      signal,
    ),
  );
  for (let i = 0; i < 8; i += 1) {
    await timed('stage.preview.thumb.warm', () =>
      runtime.engine.observation.preview(
        principal,
        { target_id: targetId, mode: 'thumb', wait_for_static: false, timeout_ms: 10_000 },
        signal,
      ),
    );
  }
  await timed('stage.preview.full.cold', () =>
    runtime.engine.observation.preview(
      principal,
      { target_id: targetId, mode: 'full', wait_for_static: true, timeout_ms: 30_000 },
      signal,
    ),
  );
  for (let i = 0; i < 8; i += 1) {
    await timed('stage.preview.full.warm', () =>
      runtime.engine.observation.preview(
        principal,
        { target_id: targetId, mode: 'full', wait_for_static: false, timeout_ms: 10_000 },
        signal,
      ),
    );
  }

  for (let i = 0; i < 5; i += 1) {
    await timed('stage.query', () =>
      runtime.engine.observation.query(
        principal,
        {
          target_id: targetId,
          by: { type: 'accessibility_id', value: '新建' },
          limit: 10,
          timeout_ms: 10_000,
        },
        signal,
      ),
    );
  }

  for (let i = 0; i < 3; i += 1) {
    const lease = await timed('stage.lease.acquire', () =>
      runtime.engine.leases.lease(
        principal,
        {
          action: 'acquire',
          target_id: targetId,
          mode: 'exclusive',
          ttl_ms: 30_000,
          timeout_ms: 10_000,
        },
        signal,
      ),
    );
    const leaseId = String(lease.lease_id);
    await timed('stage.act.launch', () =>
      runtime.engine.interaction.act(
        principal,
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: `profile-launch-${i}`,
          action: 'launch',
          params: { package: packageName, activity: '.NotePadActivity' },
          wait: { stable: false },
          timeout_ms: 30_000,
        },
        signal,
      ),
    );
    await timed('stage.lease.release', () =>
      runtime.engine.leases.lease(
        principal,
        { action: 'release', target_id: targetId, lease_id: leaseId, timeout_ms: 10_000 },
        signal,
      ),
    );
  }

  // 统计来自真实 adapter 的指标环（frame/action/adapter metrics），便于对齐高延迟阶段。
  const metricsSnapshot = await timed('stage.observability.metrics', () =>
    runtime.engine.observability.metrics(
      principal,
      { scope: 'target', target_id: targetId, window_ms: 60_000 },
      signal,
    ),
  );

  // home 会走交互类动作的前台新鲜度+几何预检路径（launch 不走）；测量后应用回桌面。
  const homeLease = await timed('stage.lease.acquire', () =>
    runtime.engine.leases.lease(
      principal,
      {
        action: 'acquire',
        target_id: targetId,
        mode: 'exclusive',
        ttl_ms: 30_000,
        timeout_ms: 10_000,
      },
      signal,
    ),
  );
  const homeLeaseId = String(homeLease.lease_id);
  await timed('stage.act.home', () =>
    runtime.engine.interaction.act(
      principal,
      {
        target_id: targetId,
        lease_id: homeLeaseId,
        cmd_id: 'profile-home',
        action: 'home',
        wait: { stable: false },
        timeout_ms: 30_000,
      },
      signal,
    ),
  );
  await timed('stage.lease.release', () =>
    runtime.engine.leases.lease(
      principal,
      { action: 'release', target_id: targetId, lease_id: homeLeaseId, timeout_ms: 10_000 },
      signal,
    ),
  );

  await timed('stage.detach', () =>
    runtime.engine.sessions.detach(principal, { target_id: targetId, timeout_ms: 10_000 }, signal),
  );
  attached = false;
  await timed('stage.runtime.close', () => runtime.close());
  runtime = null;

  const stageStats = Object.fromEntries(
    [...samples.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, values]) => [name, summarize(values)]),
  );
  report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    device_serial: serial,
    device_package: packageName,
    transport,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    profile_dir: runDir,
    stages: stageStats,
    capture_pairs: Object.fromEntries(capturePairs),
    adb_commands: Object.fromEntries(
      [...adbCommandSamples.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, values]) => [name, summarize(values)]),
    ),
    metrics_snapshot: metricsSnapshot,
    scope: '真实 Android 设备/Notepad；wall time 含 Node 调度/事件循环；不可直接等同参考环境 AC-10 报告',
  };
} catch (error) {
  report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    device_serial: serial,
    device_package: packageName,
    profile_dir: runDir,
    error: String(error instanceof Error ? (error.stack ?? error.message) : error),
    stages: Object.fromEntries(
      [...samples.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, values]) => [name, summarize(values)]),
    ),
    capture_pairs: Object.fromEntries(capturePairs),
    adb_commands: Object.fromEntries(
      [...adbCommandSamples.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, values]) => [name, summarize(values)]),
    ),
    diagnostics: (() => {
      try {
        const runtimeEntry = targetId === null ? null : runtime?.engine?.core?.runtimes?.get(targetId);
        const now = runtime?.engine?.core?.clock?.mono_now_ms?.() ?? 0;
        return {
          frames: runtimeEntry?.metricsRing?.snapshot(now, 60_000)?.frames?.slice(-30) ?? [],
          logs: (runtime?.host?.logger?.entries ?? [])
            .filter((entry) => /capture|pair|frame|publish|gate|error|warn/i.test(entry.event))
            .slice(-40),
        };
      } catch {
        return null;
      }
    })(),
    scope: '真实 Android 设备/Notepad profiling run (failed before completion)',
  };
  process.exitCode = 1;
} finally {
  if (runtime !== null) {
    try {
      if (attached && targetId !== null) {
        await runtime.engine.sessions.detach(
          principal,
          { target_id: targetId, timeout_ms: 5_000 },
          new AbortController().signal,
        );
      }
    } catch {
      // best effort cleanup
    }
    try {
      await runtime.close();
    } catch {
      // best effort cleanup
    }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(
    JSON.stringify(
      { reportPath, device_serial: serial, package: packageName, stages: report.stages, error: report.error },
      null,
      2,
    ),
  );
}
