import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { collectCompanionAdbMetrics } from '../../src/adapters/uiautodev/adb-metrics.js';
import type { OperationContext } from '../../src/contracts/raw.js';
import type { ProcessHandle, ProcessPort, HostPorts } from '../../src/ports/core.js';
import { FakeClock, FakeIds, FakeLogger, FakeSecrets, FakeWorkspace } from '../support/fakes.js';

interface ScriptedResult {
  stdout?: string;
  code?: number;
  neverExit?: boolean;
}

class ScriptedProcess implements ProcessPort {
  readonly calls: Array<{ command: string; args: string[] }> = [];
  killed = 0;
  constructor(private readonly respond: (args: string[]) => ScriptedResult) {}

  async spawnOwned(spec: { command: string; args: string[] }): Promise<ProcessHandle> {
    this.calls.push({ command: spec.command, args: [...spec.args] });
    const result = this.respond(spec.args);
    return {
      pid: 4242,
      owned: true,
      killTree: async () => {
        this.killed += 1;
      },
      waitExit: async () => ({ exited: true, code: result.code ?? 0, signal: null }),
      collect: async () =>
        result.neverExit
          ? await new Promise<never>(() => undefined)
          : {
              stdout: result.stdout ?? '',
              stderr: '',
              stdout_bytes: (result.stdout ?? '').length,
              stderr_bytes: 0,
              truncated: false,
            },
    };
  }

  async httpFetch(): Promise<never> {
    throw new Error('unexpected httpFetch');
  }
}

function makeHost(clock: FakeClock, process: ProcessPort): HostPorts {
  return {
    clock,
    ids: new FakeIds(),
    logger: new FakeLogger(),
    secrets: new FakeSecrets(),
    workspace: new FakeWorkspace(null, '/tmp/unused-data'),
    process,
  } as unknown as HostPorts;
}

function makeContext(clock: FakeClock, timeoutMs = 1_000, signal?: AbortSignal): OperationContext {
  return {
    signal: signal ?? new AbortController().signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + timeoutMs },
    trace: { principal_id: 'p', request_id: 'req-companion-metrics' },
  };
}

const config = validateConfig({ targets: { android: { adb_path: 'C:\\adb-test\\adb.exe' } } });

describe('UIAutodev companion ADB metrics', () => {
  it('reads real battery, foreground app memory and CPU through read-only dumpsys commands', async () => {
    const clock = new FakeClock();
    const process = new ScriptedProcess((args) => {
      if (args.includes('battery')) return { stdout: '  level: 73\n  scale: 100\n' };
      if (args.includes('meminfo')) return { stdout: 'TOTAL PSS: 20480 TOTAL RSS: 22222\n' };
      if (args.includes('cpuinfo')) return { stdout: ' 12.5% 4321/com.example.app:ui\n' };
      return { code: 1 };
    });
    const result = await collectCompanionAdbMetrics(
      {
        host: makeHost(clock, process),
        config,
        clock,
        serial: 'SERIAL-1',
        foregroundPackage: 'com.example.app',
      },
      makeContext(clock),
    );
    expect(result.captured_at_ms).toBe(clock.wall_now_ms());
    expect(result.items).toEqual([
      { name: 'battery_pct', value: 73, unit: 'pct', source: 'os' },
      { name: 'app.mem_bytes', value: 20480 * 1024, unit: 'bytes', source: 'adapter' },
      { name: 'app.cpu_pct', value: 12.5, unit: 'pct', source: 'adapter' },
    ]);
    expect(result.unavailable).toEqual([]);
    expect(process.calls.map((call) => call.args)).toEqual([
      ['-s', 'SERIAL-1', 'shell', 'dumpsys', 'battery'],
      ['-s', 'SERIAL-1', 'shell', 'dumpsys', 'meminfo', 'com.example.app'],
      ['-s', 'SERIAL-1', 'shell', 'dumpsys', 'cpuinfo'],
    ]);
    expect(process.calls.every((call) => call.command === 'C:\\adb-test\\adb.exe')).toBe(true);
  });

  it('never passes an untrusted foreground package to adb and reports unavailable metrics as null', async () => {
    const clock = new FakeClock();
    const process = new ScriptedProcess((args) => {
      if (args.includes('battery')) return { code: 1 };
      throw new Error('should not invoke meminfo/cpuinfo for missing/invalid package');
    });
    const result = await collectCompanionAdbMetrics(
      {
        host: makeHost(clock, process),
        config,
        clock,
        serial: 'SERIAL-1',
        foregroundPackage: 'com.example.app; rm -rf /sdcard',
      },
      makeContext(clock),
    );
    expect(process.calls).toHaveLength(1);
    expect(process.calls[0]!.args).toEqual(['-s', 'SERIAL-1', 'shell', 'dumpsys', 'battery']);
    expect(result.items).toEqual([
      { name: 'battery_pct', value: null, unit: 'pct', source: 'os' },
      { name: 'app.mem_bytes', value: null, unit: 'bytes', source: 'adapter' },
      { name: 'app.cpu_pct', value: null, unit: 'pct', source: 'adapter' },
    ]);
    expect(result.unavailable).toEqual(['battery_pct', 'app.mem_bytes', 'app.cpu_pct']);
  });

  it('kills a hung owned adb command on deadline and keeps other metric samples independent', async () => {
    const clock = new FakeClock();
    const process = new ScriptedProcess((args) => {
      if (args.includes('battery')) return { stdout: 'level: 55\n' };
      if (args.includes('meminfo')) return { neverExit: true };
      return { stdout: '3.5% 99/com.example.app\n' };
    });
    const started = Date.now();
    const result = await collectCompanionAdbMetrics(
      {
        host: makeHost(clock, process),
        config,
        clock,
        serial: 'SERIAL-1',
        foregroundPackage: 'com.example.app',
      },
      makeContext(clock, 25),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(process.killed).toBeGreaterThanOrEqual(1);
    expect(result.items).toEqual([
      { name: 'battery_pct', value: 55, unit: 'pct', source: 'os' },
      { name: 'app.mem_bytes', value: null, unit: 'bytes', source: 'adapter' },
      { name: 'app.cpu_pct', value: 3.5, unit: 'pct', source: 'adapter' },
    ]);
    expect(result.unavailable).toEqual(['app.mem_bytes']);
  });
});
