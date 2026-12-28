import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { validateConfig } from '../../src/config/validate-config.js';
import { collectDependencyReport, nodeVersionAtLeast } from '../../src/core/dependency-doctor.js';
import { runtimeSafetyFor } from '../../src/core/runtime-safety.js';
import { runDoctor } from '../../src/transports/cli/run-doctor.js';
import { DEPENDENCY_GUIDES, DEPENDENCY_LABELS, recommendedFor } from '../../src/core/dependency-policy.js';
import { DEPENDENCY_IDS } from '../../src/core/authorization-service.js';

describe('dependency doctor', () => {
  const config = validateConfig({});
  const resolveAll = () => true;
  const adbOk = () => ({ ok: true, detail: 'Android Debug Bridge version 1.0.41' });

  it('compares minimum Node versions numerically', () => {
    expect(nodeVersionAtLeast('26.13.1')).toBe(true);
    expect(nodeVersionAtLeast('v27.0.0')).toBe(true);
    expect(nodeVersionAtLeast('26.9.9')).toBe(false);
    expect(nodeVersionAtLeast('22.99.0')).toBe(false);
  });

  it('reports required dependency failures and optional peer warnings distinctly', () => {
    const report = collectDependencyReport({
      config,
      nodeVersion: '22.0.0',
      probe: true,
      resolveModule: (name) => name !== '@deepseek-ai/dsh-tools',
      commandProbe: () => ({ ok: false, detail: 'ENOENT' }),
    });
    expect(report.ok).toBe(false);
    expect(report.status).toBe('fail');
    expect(report.checks.find((item) => item.id === 'runtime.node')).toMatchObject({ status: 'fail' });
    expect(report.checks.find((item) => item.id === 'tool.adb')).toMatchObject({ status: 'fail' });
    expect(report.checks.find((item) => item.id === 'dependency.@deepseek-ai/dsh-tools')).toMatchObject({
      status: 'warn',
      required: false,
    });
  });

  it('passes with healthy runtime/modules/ADB and can skip external commands offline', () => {
    const healthy = collectDependencyReport({
      config,
      nodeVersion: '26.13.1',
      probe: true,
      resolveModule: resolveAll,
      commandProbe: adbOk,
    });
    expect(healthy.ok).toBe(true);
    expect(healthy.status).toBe('pass');
    expect(healthy.checks.find((item) => item.id === 'tool.adb')?.detail).toContain('Android Debug Bridge');
    const offline = collectDependencyReport({
      config: validateConfig({ features: { local_ai: true, target_explorer_ui: true, mcp_bridge: true } }),
      nodeVersion: '26.13.1',
      probe: false,
      resolveModule: resolveAll,
      commandProbe: () => {
        throw new Error('offline must not execute commands');
      },
    });
    expect(offline.ok).toBe(true);
    expect(offline.checks.find((item) => item.id === 'tool.adb')?.status).toBe('warn');
    expect(offline.checks.find((item) => item.id === 'feature.local_ai')?.summary).toContain('enabled');
    expect(offline.checks.find((item) => item.id === 'config.safety')?.summary).toContain(
      'Android 包 无限制',
    );
  });

  it('includes iphone-control in dependency policy and probes its CLI without blocking other channels', () => {
    // iOS 的 CoreDevice MCP 渠道必须能被 auto_setup_dependency 识别和引导。
    expect(DEPENDENCY_IDS).toContain('iphone-control');
    expect(DEPENDENCY_LABELS['iphone-control']).toContain('iphone-control');
    expect(DEPENDENCY_GUIDES['iphone-control']).toContain('iphone-control');
    expect(recommendedFor('ios')).toContain('iphone-control');
    expect(recommendedFor('ios', 'iphone-control')).toEqual(['iphone-control']);
    expect(recommendedFor('android')).not.toContain('iphone-control');

    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const healthy = collectDependencyReport({
      config: validateConfig({ targets: { iphone_control: { enabled: true } } }),
      nodeVersion: '26.13.1',
      probe: true,
      resolveModule: resolveAll,
      commandProbe: (command, args) => {
        calls.push({ command, args });
        return command === 'iphone-control' ? { ok: true, detail: 'iphone-control 1.0.0' } : adbOk();
      },
    });
    expect(healthy.checks.find((item) => item.id === 'tool.iphone_control')).toMatchObject({
      status: 'pass',
      required: false,
    });
    expect(calls).toContainEqual({ command: 'iphone-control', args: ['--version'] });

    const missing = collectDependencyReport({
      config: validateConfig({}),
      nodeVersion: '26.13.1',
      probe: true,
      resolveModule: resolveAll,
      commandProbe: (command) => (command === 'iphone-control' ? { ok: false, detail: 'ENOENT' } : adbOk()),
    });
    // 缺失可选 iphone-control 只 warn，不使必需依赖健康的 doctor 失败。
    expect(missing.ok).toBe(true);
    expect(missing.checks.find((item) => item.id === 'tool.iphone_control')).toMatchObject({
      status: 'warn',
      required: false,
    });
  });

  it('reports effective workbench safety overrides instead of startup whitelist counts', () => {
    const effectiveConfig = validateConfig({
      safety: { allowed_packages: ['com.startup.app'], allowed_origins: ['https://startup.test'] },
    });
    const safety = runtimeSafetyFor(effectiveConfig);
    safety.replace({
      allow_system_keys: true,
      terminals: {
        android: {
          whitelist: ['com.live.a', 'com.live.b'],
          blacklist: ['com.live.b'],
        },
        web: {
          whitelist: [],
          blacklist: ['https://*.blocked.test'],
        },
        ios: { whitelist: ['com.live.ios'], blacklist: [] },
      },
    });
    const report = collectDependencyReport({
      config: effectiveConfig,
      nodeVersion: '26.13.1',
      probe: false,
      resolveModule: resolveAll,
    });
    const check = report.checks.find((item) => item.id === 'config.safety');
    expect(check?.summary).toContain('工作台自定义');
    expect(check?.summary).toContain('Android 包 白名单 2 项、黑名单 1 项（优先）');
    expect(check?.summary).toContain('iOS Bundle 白名单 1 项');
    expect(check?.summary).toContain('Web 来源 未设白名单（黑名单 1 项优先）');
    expect(check?.summary).toContain('系统键 允许');
    expect(check?.summary).not.toContain('来源 1 个');
  });

  it('reports the effective profile-scoped data directory and its source', () => {
    const profileDir = path.join(os.tmpdir(), 'dsh-autotest-doctor-profile');
    const report = collectDependencyReport({
      config,
      nodeVersion: '26.13.1',
      probe: false,
      resolveModule: resolveAll,
      env: { DSH_PROFILE_DIR: profileDir },
    });
    const check = report.checks.find((item) => item.id === 'config.data_dir');
    expect(check).toMatchObject({ status: 'pass', required: true });
    expect(check?.summary).toContain(path.join(path.resolve(profileDir), 'data', 'dsh-autotest'));
    expect(check?.summary).toContain('DSH_PROFILE_DIR');
  });

  it('emits token-friendly CLI JSON with exit code reflecting required checks only', async () => {
    let stdout = '';
    const code = await runDoctor(['--json', '--offline'], {
      env: {},
      io: { stdout: (text) => (stdout += text), stderr: () => undefined },
    });
    expect(code).toBe(0);
    const report = JSON.parse(stdout) as {
      plugin: string;
      ok: boolean;
      checks: unknown[];
      summary: { pass: number };
    };
    expect(report.plugin).toBe('dsh-autotest');
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(5);
    let help = '';
    expect(
      await runDoctor(['--help'], {
        io: { stdout: (text) => (help += text), stderr: () => undefined },
      }),
    ).toBe(0);
    expect(help).toContain('dsh-autotest doctor');
  });
});
