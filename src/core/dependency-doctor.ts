import { existsSync, accessSync, statSync, constants as fsConstants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import type { ResolvedConfig } from '../contracts/config.js';
import { PLUGIN_VERSION } from '../contracts/constants.js';
import { resolvePlaywrightEntry } from './playwright-loader.js';
import { runtimeSafetyFor } from './runtime-safety.js';
import { defaultDataDirSource, resolveDefaultDataDir } from '../config/default-paths.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  category: 'runtime' | 'dependency' | 'tool' | 'feature' | 'config';
  status: DoctorStatus;
  required: boolean;
  summary: string;
  detail?: string;
}

export interface DoctorReport {
  plugin: 'dsh-autotest';
  version: string;
  ok: boolean;
  status: DoctorStatus;
  runtime: { node: string; platform: string; arch: string };
  summary: { total: number; pass: number; warn: number; fail: number };
  checks: DoctorCheck[];
}

export interface CommandProbeResult {
  ok: boolean;
  detail: string;
}

export interface DoctorInput {
  config: ResolvedConfig;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  env?: Record<string, string | undefined>;
  probe?: boolean;
  resolveModule?: (name: string) => boolean;
  commandProbe?: (command: string, args: readonly string[]) => CommandProbeResult;
}

const MIN_NODE = [26, 13, 1] as const;

function parseVersion(version: string): number[] {
  return version
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

/** 仅比较数值段，供运行时 Node 引擎门槛判断；不引入额外 semver 依赖。 */
export function nodeVersionAtLeast(version: string, minimum: readonly number[] = MIN_NODE): boolean {
  const current = parseVersion(version);
  for (let index = 0; index < minimum.length; index += 1) {
    const delta = (current[index] ?? 0) - (minimum[index] ?? 0);
    if (delta !== 0) return delta > 0;
  }
  return true;
}

function defaultModuleResolver(name: string): boolean {
  // Playwright 作为可选 peer 可能装在 DSH profile、全局目录或 link 的工作区，
  // 使用与运行时相同的多锚点解析，避免 doctor 与真实加载结论不一致。
  if (name === 'playwright') return resolvePlaywrightEntry() !== null;
  try {
    createRequire(import.meta.url).resolve(name);
    return true;
  } catch {
    return false;
  }
}

function defaultCommandProbe(command: string, args: readonly string[]): CommandProbeResult {
  try {
    const result = spawnSync(command, [...args], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    });
    if (result.error) return { ok: false, detail: result.error.message };
    if (result.status !== 0) {
      return {
        ok: false,
        detail: (result.stderr || result.stdout || `exit ${String(result.status)}`).trim().slice(0, 200),
      };
    }
    const first = (result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] ?? '';
    return { ok: true, detail: first.slice(0, 160) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'command probe failed' };
  }
}

/**
 * 把生效中的白名单/黑名单压缩成一行可读摘要：白名单为空时明确标注“无限制”，
 * 避免 doctor 只报告启动配置数量而让操作者误以为当前仍在严格白名单模式。
 */
function describeSafetyList(whitelist: readonly string[], blacklist: readonly string[]): string {
  if (whitelist.length === 0) {
    return blacklist.length === 0 ? '无限制' : `未设白名单（黑名单 ${blacklist.length} 项优先）`;
  }
  return blacklist.length === 0
    ? `白名单 ${whitelist.length} 项`
    : `白名单 ${whitelist.length} 项、黑名单 ${blacklist.length} 项（优先）`;
}

/**
 * 检查运行项目所需的本机依赖与可选能力。只读探测：不安装依赖、不改配置、不访问设备；
 * `probe=false` 时跳过外部命令执行，仍验证 Node、模块可解析、配置开关与目录可写性。
 */
export function collectDependencyReport(input: DoctorInput): DoctorReport {
  const nodeVersion = input.nodeVersion ?? process.versions.node;
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const env = input.env ?? process.env;
  const probe = input.probe !== false;
  const resolveModule = input.resolveModule ?? defaultModuleResolver;
  const commandProbe = input.commandProbe ?? defaultCommandProbe;
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck): void => {
    checks.push(check);
  };
  const nodeOk = nodeVersionAtLeast(nodeVersion, MIN_NODE);
  add({
    id: 'runtime.node',
    category: 'runtime',
    status: nodeOk ? 'pass' : 'fail',
    required: true,
    summary: `Node.js ${nodeVersion} ${nodeOk ? '满足' : '低于'} >=${MIN_NODE.join('.')}`,
  });
  const sqlite =
    typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('node:sqlite') !== undefined;
  add({
    id: 'runtime.sqlite',
    category: 'runtime',
    status: sqlite ? 'pass' : 'fail',
    required: true,
    summary: sqlite ? '内置 node:sqlite 可用' : '缺少内置 node:sqlite（需要较新的 Node.js）',
  });
  const requiredModules = ['@modelcontextprotocol/server'];
  for (const name of requiredModules) {
    const available = resolveModule(name);
    add({
      id: `dependency.${name}`,
      category: 'dependency',
      status: available ? 'pass' : 'fail',
      required: true,
      summary: `${name} ${available ? '可解析' : '缺失'}`,
    });
  }
  for (const name of ['@deepseek-ai/dsh-tools', 'playwright']) {
    const available = resolveModule(name);
    add({
      id: `dependency.${name}`,
      category: 'dependency',
      status: available ? 'pass' : 'warn',
      required: false,
      summary: `${name} ${available ? '可解析' : '未安装（可选 peer，按使用通道启用）'}`,
    });
  }
  if (probe) {
    const adb = input.config.targets.android.adb_path;
    const result = commandProbe(adb, ['version']);
    add({
      id: 'tool.adb',
      category: 'tool',
      status: result.ok ? 'pass' : 'fail',
      required: true,
      summary: `ADB 可执行文件 ${adb} ${result.ok ? '可用' : '不可用或未安装'}`,
      ...(result.detail.length > 0 ? { detail: result.detail } : {}),
    });
  } else {
    add({
      id: 'tool.adb',
      category: 'tool',
      status: 'warn',
      required: true,
      summary: '已跳过 ADB 外部探测（offline/probe=false）',
    });
  }
  // iphone-control 为可选 iOS CoreDevice MCP 渠道；探测其 CLI 可执行性，
  // 缺失只记 warn，不阻塞未使用该渠道的其它平台/自动化能力。
  if (probe) {
    const command = input.config.targets.iphone_control.command;
    const result = commandProbe(command, ['--version']);
    add({
      id: 'tool.iphone_control',
      category: 'tool',
      status: result.ok ? 'pass' : 'warn',
      required: false,
      summary: `iphone-control CLI ${command} ${result.ok ? '可用' : '未安装或不可用（可选 iOS CoreDevice 渠道）'}`,
      ...(result.detail.length > 0 ? { detail: result.detail } : {}),
    });
  } else {
    add({
      id: 'tool.iphone_control',
      category: 'tool',
      status: 'warn',
      required: false,
      summary: '已跳过 iphone-control 外部探测（offline/probe=false）',
    });
  }
  const config = input.config;
  const features: Array<[string, boolean]> = [
    ['local_ai', config.features.local_ai],
    ['target_explorer_ui', config.features.target_explorer_ui],
    ['mcp_bridge', config.features.mcp_bridge],
    ['uiautodev', config.targets.uiautodev.enabled],
    ['uiautomator2', config.targets.uiautomator2.enabled],
    ['ios', config.targets.ios.enabled],
    // iphone-control 是可选外部 MCP 渠道，默认关闭；doctor 只读报告配置开关状态。
    ['iphone_control', config.targets.iphone_control.enabled],
  ];
  for (const [name, enabled] of features) {
    add({
      id: `feature.${name}`,
      category: 'feature',
      status: 'pass',
      required: false,
      summary: `${name}: ${enabled ? 'enabled' : 'disabled'}`,
    });
  }
  add({
    id: 'config.safety',
    category: 'config',
    status: 'pass',
    required: false,
    // 工作台保存的安全策略覆盖会热更新共享 RuntimeSafety；doctor 必须报告
    // 当前生效策略而不是启动配置快照，否则白名单/无限制状态会与真实门禁不一致。
    summary: (() => {
      const effective = runtimeSafetyFor(config).snapshot();
      const android = describeSafetyList(
        effective.terminals.android.whitelist,
        effective.terminals.android.blacklist,
      );
      const web = describeSafetyList(effective.terminals.web.whitelist, effective.terminals.web.blacklist);
      const ios = describeSafetyList(effective.terminals.ios.whitelist, effective.terminals.ios.blacklist);
      return (
        `安全策略（${effective.customized ? '工作台自定义' : '启动配置'}）：` +
        `Android 包 ${android}；iOS Bundle ${ios}；Web 来源 ${web}；` +
        `安装 ${config.safety.allow_install ? '允许' : '禁止'}，卸载 ${config.safety.allow_uninstall ? '允许' : '禁止'}；` +
        `共享写 ${config.safety.allow_shared_writes ? '允许' : '禁止'}，系统键 ${effective.allow_system_keys ? '允许' : '禁止'}`
      );
    })(),
  });
  // 始终报告运行时真实会打开的数据目录（含 DSH profile 缺省值）并验证
  // 目录可写，避免 doctor 在未显式设置环境变量时遗漏最关键的状态存储故障。
  const resolvedDataDir = resolveDefaultDataDir(env);
  // 首次运行前数据目录及其子目录通常尚不存在；逐级找到最近的已存在父目录
  // 检查可写性，才是运行时 mkdir(recursive) 真正需要的条件。此前只检查
  // 直接父目录，会把全新 profile 误报为“数据目录不可写”并使 doctor 失败。
  let dataDirAncestor = resolvedDataDir;
  while (!existsSync(dataDirAncestor)) {
    const parent = path.dirname(dataDirAncestor);
    if (parent === dataDirAncestor) break;
    dataDirAncestor = parent;
  }
  let dataDirWritable = true;
  try {
    accessSync(dataDirAncestor, fsConstants.W_OK);
    // 数据目录本身若已存在却是一个普通文件，写权限通过也不能代表可当作目录
    // 打开；提前报告真实故障，避免启动时才以不透明错误失败。
    if (existsSync(resolvedDataDir) && !statSync(resolvedDataDir).isDirectory()) {
      dataDirWritable = false;
    }
  } catch {
    dataDirWritable = false;
  }
  add({
    id: 'config.data_dir',
    category: 'config',
    status: dataDirWritable ? 'pass' : 'fail',
    required: true,
    summary: `数据目录 ${resolvedDataDir}（来源 ${defaultDataDirSource(env)}）${dataDirWritable ? '可写' : '不可写'}`,
  });
  add({
    id: 'config.home',
    category: 'config',
    status: 'pass',
    required: false,
    summary: `平台 ${platform}/${arch} · 用户目录 ${os.homedir()}`,
  });
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) counts[check.status] += 1;
  const status: DoctorStatus = counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : 'pass';
  return {
    plugin: 'dsh-autotest',
    version: PLUGIN_VERSION,
    ok: counts.fail === 0,
    status,
    runtime: { node: nodeVersion, platform, arch },
    summary: { total: checks.length, ...counts },
    checks,
  };
}
