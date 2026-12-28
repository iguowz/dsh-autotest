import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  AutomationError,
  exitCodeForError,
  isAutomationError,
  toAutomationError,
  type SafeError,
} from '../../contracts/errors.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import type { EvidencePolicy } from '../../contracts/types.js';
import { validateConfig } from '../../config/validate-config.js';
import { validateEvidenceRuntimeOverride } from '../../core/case-dsl.js';
import type { Engine } from '../../core/engine.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliRuntimeHandle {
  engine: Engine;
  close(): Promise<void>;
}

export interface CliRuntimeRequest {
  config: ResolvedConfig;
  data_dir?: string;
}

export type CliRuntimeFactory = (request: CliRuntimeRequest) => Promise<CliRuntimeHandle>;

export interface RunCliOptions {
  io?: CliIo;
  createRuntime: CliRuntimeFactory;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
}

const HELP = [
  'dsh-autotest — host-driven multi-channel UI automation',
  '',
  'Usage:',
  '  dsh-autotest run-case <case.json> [options]',
  '  dsh-autotest doctor [--json] [--offline] [--config <path>]',
  '  dsh-autotest mcp-serve [--config <path>] (features.mcp_bridge=true; stdio only)',
  '  dsh-autotest integrate <client...> [--list] [--root <dir>] [--launcher npx|bin] [--force] [--json]',
  '  dsh-autotest ui [--config <path>] [--data-dir <dir>] [--port 43110] [--host 127.0.0.1] [--json]',
  '  dsh-autotest web-playground [--port 43179] [--host 127.0.0.1]',
  '',
  'Options:',
  '  --case <path>            Case DSL v1 JSON file (alternative to positional path)',
  '  --config <path>          Plugin configuration JSON file',
  '  --evidence-root <dir>    Explicit absolute evidence directory (overrides evidence.root_dir)',
  '  --data-dir <dir>         Plugin data directory for state/active artifacts',
  '  --evidence <json|path>   Runtime evidence mode override {screenshots?,structures?,metrics?}',
  '  --help                   Show this help',
  '  --version                Print version',
  '',
  'Exit codes: 0 passed with complete evidence; 2 startup input/config error;',
  '3 case step/assertion failure; 4 infrastructure/runtime/uncertain/evidence error;',
  '5 cancelled; 1 unexpected internal error.',
].join('\n');

function errorEnvelope(error: SafeError): { schema_version: 1; ok: false; error: SafeError } {
  return { schema_version: 1, ok: false, error };
}

function startupError(
  code: SafeError['code'],
  message: string,
  details?: Record<string, string | number | boolean | null>,
): AutomationError {
  return new AutomationError(code, message, {
    retryable: false,
    ...(details ? { details } : {}),
  });
}

async function readTextFile(path: string, limit: number, label: string): Promise<string> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    throw startupError('INVALID_ARGUMENT', `无法读取${label}`, { reason: 'file_unreadable', pointer: label });
  }
  if (new TextEncoder().encode(content).length > limit) {
    throw startupError('INVALID_ARGUMENT', `${label}超过大小上限`, {
      reason: 'file_too_large',
      pointer: label,
    });
  }
  return content;
}

function parseJsonObject(
  text: string,
  code: 'CONFIG_INVALID' | 'INVALID_ARGUMENT',
  label: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw startupError(code, `${label}不是合法 JSON`, { reason: 'invalid_json' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw startupError(code, `${label}必须是 JSON 对象`, { reason: 'not_object' });
  }
  return parsed as Record<string, unknown>;
}

export async function runCli(argv: string[], options: RunCliOptions): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  const writeJson = (value: unknown): void => {
    io.stdout(JSON.stringify(value) + '\n');
  };
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        case: { type: 'string' },
        config: { type: 'string' },
        'evidence-root': { type: 'string' },
        'data-dir': { type: 'string' },
        evidence: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
  } catch (error) {
    const safe: SafeError = {
      code: 'INVALID_ARGUMENT',
      message: 'CLI 参数非法',
      retryable: false,
      details: { reason: 'argument_parse_failed' },
      ...(error instanceof Error ? { cause_code: error.name } : {}),
    };
    writeJson(errorEnvelope(safe));
    return exitCodeForError(safe.code, true);
  }
  const { values, positionals } = parsedArgs;
  if (values.help) {
    io.stdout(HELP + '\n');
    return 0;
  }
  if (values.version) {
    io.stdout(PLUGIN_VERSION + '\n');
    return 0;
  }
  let handle: CliRuntimeHandle | null = null;
  try {
    if (positionals[0] !== 'run-case') {
      throw startupError('INVALID_ARGUMENT', '缺少 run-case 子命令', { reason: 'missing_command' });
    }
    const casePath = (values.case as string | undefined) ?? positionals[1];
    if (!casePath) throw startupError('INVALID_ARGUMENT', '缺少用例 JSON 文件路径', { pointer: '/case' });
    if (positionals.length > 2)
      throw startupError('INVALID_ARGUMENT', '存在多余的位置参数', { reason: 'extra_positionals' });

    // Validate CLI options before any runtime/evidence side effect.
    let rawConfig: Record<string, unknown> = {};
    if (values.config !== undefined) {
      const configText = await readTextFile(String(values.config), 1024 * 1024, '配置文件');
      rawConfig = parseJsonObject(configText, 'CONFIG_INVALID', '配置');
    }
    if (values['evidence-root'] !== undefined) {
      const rawEvidence = rawConfig.evidence;
      // evidence 覆盖必须保留原配置的类型校验语义：若原值是 null/数组/标量，
      // 直接展开会掩盖配置错误并悄悄覆盖，因此先按配置契约拒绝。
      if (
        rawEvidence !== undefined &&
        (rawEvidence === null || typeof rawEvidence !== 'object' || Array.isArray(rawEvidence))
      ) {
        throw startupError('CONFIG_INVALID', '配置 evidence 必须是普通对象', {
          pointer: '/evidence',
        });
      }
      const existingEvidence = (rawEvidence as Record<string, unknown> | undefined) ?? {};
      rawConfig = {
        ...rawConfig,
        evidence: { ...existingEvidence, root_dir: String(values['evidence-root']) },
      };
    }
    const config = validateConfig(rawConfig);
    const caseText = await readTextFile(casePath, 262_144, '用例文件');
    const caseObj = parseJsonObject(caseText, 'INVALID_ARGUMENT', '用例文件');
    // Reject malformed override before engine startup; DSL validation is done
    // again by CaseService with its authoritative CASE_INVALID code.
    let evidenceOverride: Partial<EvidencePolicy> | undefined;
    if (values.evidence !== undefined) {
      const raw = String(values.evidence);
      let overrideObj: Record<string, unknown>;
      if (raw.trimStart().startsWith('{')) {
        overrideObj = parseJsonObject(raw, 'INVALID_ARGUMENT', 'evidence 覆盖');
      } else {
        overrideObj = parseJsonObject(
          await readTextFile(raw, 64 * 1024, 'evidence 覆盖文件'),
          'INVALID_ARGUMENT',
          'evidence 覆盖',
        );
      }
      try {
        evidenceOverride = validateEvidenceRuntimeOverride(overrideObj);
      } catch (error) {
        const auto = toAutomationError(error, 'INVALID_ARGUMENT');
        throw new AutomationError('INVALID_ARGUMENT', auto.safe.message, {
          retryable: false,
          details: auto.safe.details ?? {},
        });
      }
    }
    if (options.signal?.aborted) {
      throw new AutomationError('CANCELLED', 'CLI 已取消', { retryable: false });
    }
    handle = await options.createRuntime({
      config,
      ...(values['data-dir'] !== undefined ? { data_dir: String(values['data-dir']) } : {}),
    });
    const result = await handle.engine.cases.run(
      'cli:local',
      { case: caseObj, ...(evidenceOverride !== undefined ? { evidence: evidenceOverride } : {}) },
      options.signal,
    );
    writeJson({ schema_version: 1, ok: result.status === 'passed' && result.evidence.complete, ...result });
    return result.exit_code;
  } catch (error) {
    const auto = toAutomationError(error, 'INTERNAL_ERROR');
    const safe = auto.safe;
    writeJson(errorEnvelope(safe));
    io.stderr(`dsh-autotest: ${safe.code}: ${safe.message}\n`);
    // 运行时已创建后发生的错误（cases.run/证据/基础设施）不能按启动期参数
    // 错误映射，否则 ADAPTER_UNAVAILABLE/EVIDENCE_* 等会误报退出码 2；
    // 但 DSL/CASE_INVALID 与配置输入错误仍属于 CLI 退出码 2 的输入错误契约。
    const inputError =
      safe.code === 'CASE_INVALID' || safe.code === 'CONFIG_INVALID' || safe.code === 'INVALID_ARGUMENT';
    return exitCodeForError(safe.code, handle === null || inputError);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Cleanup failure does not mask the already determined case result.
      }
    }
  }
}

export { isAutomationError };
