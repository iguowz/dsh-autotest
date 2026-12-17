import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { AutomationError, toAutomationError } from '../../contracts/errors.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import { validateConfig } from '../../config/validate-config.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import { serveMcpStdio } from '../mcp/stdio-server.js';
import type { CliRuntimeFactory, CliRuntimeHandle } from './run-case.js';

export interface McpCliIo {
  stdin: NodeJS.ReadableStream;
  stdout: { write(chunk: string): boolean };
  stderr(text: string): void;
}

export interface RunMcpOptions {
  createRuntime: CliRuntimeFactory;
  io?: McpCliIo;
  signal?: AbortSignal;
}

const MCP_HELP = [
  'dsh-autotest mcp-serve — optional MCP bridge over stdio (no network listener)',
  '',
  'Usage:',
  '  dsh-autotest mcp-serve [options]',
  '',
  'Requires features.mcp_bridge=true in the configuration file.',
  'Options:',
  '  --config <path>          Plugin configuration JSON file',
  '  --data-dir <dir>         Plugin data directory for state/active artifacts',
  '  --evidence-root <dir>    Explicit absolute evidence directory (overrides evidence.root_dir)',
  '  --help                   Show this help',
  '  --version                Print version',
  '',
  'Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio).',
  'Principal: generated per connection as mcp:<uuid>; never accepted from tool arguments.',
].join('\n');

function writeStartupError(io: McpCliIo, error: unknown): void {
  const safe = toAutomationError(error, 'INTERNAL_ERROR').safe;
  io.stderr(JSON.stringify({ schema_version: 1, ok: false, error: safe }) + '\n');
}

async function loadConfig(
  path: string | undefined,
  evidenceRoot: string | undefined,
): Promise<ResolvedConfig> {
  let raw: Record<string, unknown> = {};
  if (path !== undefined) {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      throw new AutomationError('INVALID_ARGUMENT', '无法读取配置', {
        retryable: false,
        details: { reason: 'config_unavailable', pointer: '/config' },
      });
    }
    if (new TextEncoder().encode(text).length > 1024 * 1024) {
      throw new AutomationError('CONFIG_INVALID', '配置超过大小上限', {
        retryable: false,
        details: { reason: 'config_too_large' },
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AutomationError('CONFIG_INVALID', '配置不是合法 JSON', {
        retryable: false,
        details: { reason: 'invalid_json' },
      });
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AutomationError('CONFIG_INVALID', '配置必须是 JSON 对象', {
        retryable: false,
        details: { reason: 'not_object' },
      });
    }
    raw = parsed as Record<string, unknown>;
  }
  if (evidenceRoot !== undefined) {
    const evidence = raw.evidence;
    raw = {
      ...raw,
      evidence: {
        ...(evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence) ? evidence : {}),
        root_dir: evidenceRoot,
      },
    };
  }
  return validateConfig(raw);
}

/**
 * Optional MCP stdio entry. It refuses to start unless the explicit
 * features.mcp_bridge flag is enabled; when enabled it writes only JSON-RPC
 * frames to stdout and keeps diagnostics on stderr.
 */
export async function runMcpServe(argv: string[], options: RunMcpOptions): Promise<number> {
  const io: McpCliIo = options.io ?? {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: (text) => process.stderr.write(text),
  };
  let runtime: CliRuntimeHandle | null = null;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        options: {
          config: { type: 'string' },
          'data-dir': { type: 'string' },
          'evidence-root': { type: 'string' },
          help: { type: 'boolean', default: false },
          version: { type: 'boolean', default: false },
        },
        allowPositionals: false,
      });
    } catch (error) {
      throw new AutomationError('INVALID_ARGUMENT', 'MCP 桥接参数非法', {
        retryable: false,
        details: { reason: 'invalid_cli_arguments' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
    if (parsed.values.help === true) {
      io.stdout.write(MCP_HELP + '\n');
      return 0;
    }
    if (parsed.values.version === true) {
      io.stdout.write(PLUGIN_VERSION + '\n');
      return 0;
    }
    const config = await loadConfig(parsed.values.config, parsed.values['evidence-root']);
    if (!config.features.mcp_bridge) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'MCP 桥接未启用', {
        retryable: false,
        details: { reason: 'mcp_bridge_disabled' },
      });
    }
    runtime = await options.createRuntime({
      config,
      ...(parsed.values['data-dir'] !== undefined ? { data_dir: parsed.values['data-dir'] } : {}),
    });
    const server = serveMcpStdio({
      engine: runtime.engine,
      config,
      input: io.stdin,
      output: io.stdout,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    await server.done;
    await runtime.close();
    runtime = null;
    return 0;
  } catch (error) {
    writeStartupError(io, error);
    if (runtime) {
      await runtime.close().catch(() => undefined);
    }
    return 2;
  }
}
