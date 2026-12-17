import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../config/validate-config.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import { collectDependencyReport } from '../../core/dependency-doctor.js';
import type { CliIo } from './run-case.js';

const DOCTOR_HELP = [
  'dsh-autotest doctor — 检查本机运行依赖与可选能力（只读，不安装/不改配置）',
  '',
  'Usage:',
  '  dsh-autotest doctor [--json] [--offline] [--config <path>]',
  '',
  'Options:',
  '  --json          输出机器可读 JSON 报告',
  '  --offline       跳过外部命令探测（ADB 等）',
  '  --config <path> 按指定插件配置检查启用的可选能力',
  '  --help, -h      显示帮助',
  '  --version       输出版本号',
  '',
  'Exit codes: 0 必需依赖通过（允许可选依赖 warn）；1 存在必需依赖失败；2 参数或配置错误。',
].join('\n');

export interface RunDoctorOptions {
  io?: CliIo;
  env?: Record<string, string | undefined>;
}

async function readConfig(path: string | undefined): Promise<ReturnType<typeof validateConfig>> {
  if (path === undefined) return validateConfig({});
  const text = await readFile(path, 'utf8');
  if (new TextEncoder().encode(text).length > 1024 * 1024) throw new Error('配置文件超过大小上限');
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置必须是 JSON 对象');
  }
  return validateConfig(parsed as Record<string, unknown>);
}

export async function runDoctor(argv: string[], options: RunDoctorOptions = {}): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  let values: { json?: boolean; offline?: boolean; config?: string; help?: boolean; version?: boolean };
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        json: { type: 'boolean' },
        offline: { type: 'boolean' },
        config: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
    values = parsed.values as typeof values;
  } catch {
    io.stdout(
      JSON.stringify({
        schema_version: 1,
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'doctor 参数非法',
          retryable: false,
          details: { reason: 'argument_parse_failed' },
        },
      }) + '\n',
    );
    return 2;
  }
  if (values.help) {
    io.stdout(DOCTOR_HELP + '\n');
    return 0;
  }
  if (values.version) {
    io.stdout(PLUGIN_VERSION + '\n');
    return 0;
  }
  let config: ReturnType<typeof validateConfig>;
  try {
    config = await readConfig(values.config);
  } catch (error) {
    const message = error instanceof Error ? error.message : '配置不可用';
    io.stdout(
      JSON.stringify({
        schema_version: 1,
        ok: false,
        error: {
          code: 'CONFIG_INVALID',
          message: `doctor 配置读取失败：${message}`,
          retryable: false,
          details: { reason: 'config_unavailable' },
        },
      }) + '\n',
    );
    return 2;
  }
  const report = collectDependencyReport({
    config,
    ...(options.env !== undefined ? { env: options.env } : {}),
    probe: values.offline !== true,
  });
  if (values.json) {
    io.stdout(JSON.stringify(report) + '\n');
  } else {
    const lines = [
      `${report.plugin} ${report.version} doctor · ${report.status.toUpperCase()} (${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail)`,
    ];
    for (const check of report.checks) {
      lines.push(
        `[${check.status.toUpperCase().padEnd(4)}] ${check.id}: ${check.summary}${check.detail ? ` — ${check.detail}` : ''}`,
      );
    }
    io.stdout(lines.join('\n') + '\n');
  }
  return report.ok ? 0 : 1;
}
