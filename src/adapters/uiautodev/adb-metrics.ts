/**
 * uiautodev 自身不暴露电量/CPU/内存读数；Android 设备在同机 ADB 可用时，
 * 通过只读 dumpsys 命令补充真实指标。失败或无前台包时返回 unavailable，不伪造 0。
 * 命令路径与参数全部来自受信任配置/会话状态，不接收原始模型输入。
 */
import type { ResolvedConfig } from '../../contracts/config.js';
import type { AdapterMetricsBatch, OperationContext } from '../../contracts/raw.js';
import type { Clock, HostPorts, ProcessHandle } from '../../ports/core.js';
import { parseBatteryLevel, parseCpuPercent, parseMeminfoBytes } from '../adb/adb-adapter.js';

const COMPANION_METRICS_TIMEOUT_MS = 2_500;
const COMPANION_METRICS_MAX_STDOUT = 512 * 1024;
const SAFE_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

export interface CompanionAdbMetricsInput {
  host: HostPorts;
  config: ResolvedConfig;
  clock: Clock;
  serial: string;
  foregroundPackage: string | null;
}

async function runCompanionAdb(
  input: CompanionAdbMetricsInput,
  args: string[],
  ctx: OperationContext,
): Promise<string | null> {
  if (ctx.signal.aborted) return null;
  if (input.serial.length === 0 || input.serial.length > 256) return null;
  const remaining = ctx.deadline.mono_deadline_ms - input.clock.mono_now_ms();
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  const timeoutMs = Math.max(1, Math.min(COMPANION_METRICS_TIMEOUT_MS, remaining));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const spawned: ProcessHandle = await input.host.process.spawnOwned({
      command: input.config.targets.android.adb_path,
      args: ['-s', input.serial, ...args],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (typeof spawned.collect !== 'function') {
      await spawned.killTree('SIGTERM').catch(() => undefined);
      return null;
    }
    const collected = spawned.collect(COMPANION_METRICS_MAX_STDOUT).then((result) => ({
      kind: 'done' as const,
      result,
    }));
    const timedOut = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      timer.unref?.();
    });
    const aborted = new Promise<{ kind: 'abort' }>((resolve) => {
      onAbort = () => resolve({ kind: 'abort' });
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.signal.aborted) resolve({ kind: 'abort' });
    });
    const outcome = await Promise.race([collected, timedOut, aborted]);
    if (outcome.kind !== 'done') {
      // 超时/取消必须终止 owned adb 子进程，避免监控轮询在后台堆积。
      await spawned.killTree('SIGKILL').catch(() => undefined);
      return null;
    }
    const exit = await spawned.waitExit(50);
    if (!exit.exited || exit.code !== 0) return null;
    return outcome.result.stdout;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort !== null) ctx.signal.removeEventListener('abort', onAbort);
  }
}

/** 读取一次真实电量/应用内存/应用 CPU；不可用的项以 null + unavailable 明确标记。 */
export async function collectCompanionAdbMetrics(
  input: CompanionAdbMetricsInput,
  ctx: OperationContext,
): Promise<AdapterMetricsBatch> {
  const items: AdapterMetricsBatch['items'] = [];
  const unavailable: string[] = [];
  const missing = (
    name: string,
    unit: AdapterMetricsBatch['items'][number]['unit'],
    source: AdapterMetricsBatch['items'][number]['source'],
  ): void => {
    items.push({ name, value: null, unit, source });
    unavailable.push(name);
  };
  const packageName =
    input.foregroundPackage !== null &&
    input.foregroundPackage.length <= 255 &&
    SAFE_PACKAGE.test(input.foregroundPackage)
      ? input.foregroundPackage
      : null;
  const [batteryText, memoryText, cpuText] = await Promise.all([
    runCompanionAdb(input, ['shell', 'dumpsys', 'battery'], ctx),
    packageName === null
      ? Promise.resolve(null)
      : runCompanionAdb(input, ['shell', 'dumpsys', 'meminfo', packageName], ctx),
    packageName === null
      ? Promise.resolve(null)
      : runCompanionAdb(input, ['shell', 'dumpsys', 'cpuinfo'], ctx),
  ]);
  const battery = batteryText === null ? null : parseBatteryLevel(batteryText);
  if (battery !== null) items.push({ name: 'battery_pct', value: battery, unit: 'pct', source: 'os' });
  else missing('battery_pct', 'pct', 'os');
  const memory = memoryText === null ? null : parseMeminfoBytes(memoryText);
  if (memory !== null) items.push({ name: 'app.mem_bytes', value: memory, unit: 'bytes', source: 'adapter' });
  else missing('app.mem_bytes', 'bytes', 'adapter');
  const cpu = cpuText === null || packageName === null ? null : parseCpuPercent(cpuText, packageName);
  if (cpu !== null) items.push({ name: 'app.cpu_pct', value: cpu, unit: 'pct', source: 'adapter' });
  else missing('app.cpu_pct', 'pct', 'adapter');
  return { captured_at_ms: input.clock.wall_now_ms(), items, unavailable };
}
