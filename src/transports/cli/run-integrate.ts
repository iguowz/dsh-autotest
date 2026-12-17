import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PLUGIN_VERSION } from '../../contracts/constants.js';

export type ClientId = 'workbuddy' | 'codex' | 'claude' | 'pi' | 'opencode' | 'qoder' | 'hermes' | 'reasonix';
type ConfigKind = 'mcpServers' | 'opencode' | 'toml' | 'yaml';
interface PlatformSpec {
  label: string;
  mcpPath: string;
  mcpKind: ConfigKind;
  skillPath: string;
}
export const PLATFORMS: Record<ClientId, PlatformSpec> = {
  workbuddy: {
    label: 'WorkBuddy',
    mcpPath: '.workbuddy/mcp.json',
    mcpKind: 'mcpServers',
    skillPath: '.workbuddy/skills/dsh-autotest/SKILL.md',
  },
  codex: {
    label: 'Codex',
    mcpPath: '.codex/config.toml',
    mcpKind: 'toml',
    skillPath: '.agents/skills/dsh-autotest/SKILL.md',
  },
  claude: {
    label: 'Claude Code',
    mcpPath: '.mcp.json',
    mcpKind: 'mcpServers',
    skillPath: '.claude/skills/dsh-autotest/SKILL.md',
  },
  pi: {
    label: 'Pi Coding Agent',
    mcpPath: '.mcp.json',
    mcpKind: 'mcpServers',
    skillPath: '.pi/skills/dsh-autotest/SKILL.md',
  },
  opencode: {
    label: 'OpenCode',
    mcpPath: 'opencode.json',
    mcpKind: 'opencode',
    skillPath: '.opencode/skills/dsh-autotest/SKILL.md',
  },
  qoder: {
    label: 'Qoder',
    mcpPath: '.mcp.json',
    mcpKind: 'mcpServers',
    skillPath: '.qoder/skills/dsh-autotest/SKILL.md',
  },
  hermes: {
    label: 'Hermes',
    mcpPath: '.hermes/config.yaml',
    mcpKind: 'yaml',
    skillPath: '.hermes/skills/dsh-autotest/SKILL.md',
  },
  reasonix: {
    label: 'Reasonix',
    mcpPath: '.mcp.json',
    mcpKind: 'mcpServers',
    skillPath: '.reasonix/skills/dsh-autotest/SKILL.md',
  },
};
export interface IntegrationFile {
  relativePath: string;
  content: string;
  /** json-merge 仅写入自己的键，不覆盖用户其他 MCP server；其它格式冲突时拒绝覆盖。 */
  strategy: 'json-merge' | 'exclusive' | 'identical';
  client: ClientId | 'core';
}
export interface IntegrationOptions {
  clients: readonly ClientId[];
  launcher?: 'npx' | 'bin';
  skillContent: string;
  version?: string;
}
export function isClientId(value: string): value is ClientId {
  return Object.hasOwn(PLATFORMS, value);
}
export const INTEGRATION_CONFIG_PATH = '.dsh-autotest/config.json';
export function mcpCommand(options: IntegrationOptions): { command: string; args: string[] } {
  const version = options.version ?? PLUGIN_VERSION;
  return options.launcher === 'bin'
    ? { command: 'dsh-autotest', args: ['mcp-serve', '--config', INTEGRATION_CONFIG_PATH] }
    : {
        command: 'npx',
        args: ['-y', `dsh-autotest@${version}`, 'mcp-serve', '--config', INTEGRATION_CONFIG_PATH],
      };
}
export function renderMcpFile(client: ClientId, options: IntegrationOptions): string {
  const spec = PLATFORMS[client];
  const command = mcpCommand(options);
  if (spec.mcpKind === 'mcpServers') {
    return JSON.stringify({ mcpServers: { 'dsh-autotest': command } }, null, 2) + '\n';
  }
  if (spec.mcpKind === 'opencode') {
    return (
      JSON.stringify(
        {
          mcp: {
            'dsh-autotest': { type: 'local', command: [command.command, ...command.args], enabled: true },
          },
        },
        null,
        2,
      ) + '\n'
    );
  }
  if (spec.mcpKind === 'toml') {
    return `# dsh-autotest managed project MCP configuration\n[mcp_servers.dsh-autotest]\ncommand = ${JSON.stringify(command.command)}\nargs = [${command.args.map((arg) => JSON.stringify(arg)).join(', ')}]\nstartup_timeout_sec = 20\ntool_timeout_sec = 60\n`;
  }
  return `# dsh-autotest managed project MCP configuration\nmcp_servers:\n  dsh-autotest:\n    command: ${JSON.stringify(command.command)}\n    args:\n${command.args.map((arg) => `      - ${JSON.stringify(arg)}`).join('\n')}\n    enabled: true\n`;
}
export function planIntegration(options: IntegrationOptions): IntegrationFile[] {
  const files = new Map<string, IntegrationFile>();
  files.set(INTEGRATION_CONFIG_PATH, {
    relativePath: INTEGRATION_CONFIG_PATH,
    content: JSON.stringify({ features: { mcp_bridge: true } }, null, 2) + '\n',
    strategy: 'json-merge',
    client: 'core',
  });
  for (const client of options.clients) {
    const spec = PLATFORMS[client];
    const mcp: IntegrationFile = {
      relativePath: spec.mcpPath,
      content: renderMcpFile(client, options),
      strategy: spec.mcpKind === 'mcpServers' || spec.mcpKind === 'opencode' ? 'json-merge' : 'exclusive',
      client,
    };
    const previous = files.get(spec.mcpPath);
    // 多个客户端共享 .mcp.json 时只写一次；opencode 使用独立结构，不能混入共享文件。
    if (previous === undefined || previous.content !== mcp.content) {
      files.set(spec.mcpPath, previous ?? mcp);
    }
    files.set(`${client}:skill`, {
      relativePath: spec.skillPath,
      content: options.skillContent,
      strategy: 'identical',
      client,
    });
  }
  // 共享 .mcp.json 的不同客户端内容相同；Map 用合成 key 保存额外技能路径。
  return [...files.values()];
}
function mergeJson(
  existing: Record<string, unknown>,
  client: ClientId | 'core',
  patch: Record<string, unknown>,
  force: boolean,
): Record<string, unknown> {
  if (client === 'core') {
    const features = existing.features;
    const current =
      features !== null && typeof features === 'object' && !Array.isArray(features)
        ? (features as Record<string, unknown>)
        : {};
    if (current.mcp_bridge === false && !force)
      throw new Error('配置已存在且 features.mcp_bridge=false；请确认后使用 --force');
    return { ...existing, features: { ...current, mcp_bridge: true } };
  }
  const key = client === 'opencode' ? 'mcp' : 'mcpServers';
  const container = existing[key];
  const current =
    container !== null && typeof container === 'object' && !Array.isArray(container)
      ? (container as Record<string, unknown>)
      : {};
  const incoming = (patch[key] as Record<string, unknown>)['dsh-autotest'];
  if (
    current['dsh-autotest'] !== undefined &&
    JSON.stringify(current['dsh-autotest']) !== JSON.stringify(incoming) &&
    !force
  ) {
    throw new Error(`${key}.dsh-autotest 已存在且配置不同；请确认后使用 --force`);
  }
  return { ...existing, [key]: { ...current, 'dsh-autotest': incoming } };
}
const HELP = `dsh-autotest integrate — 为其他 AI 客户端生成项目级 MCP 与 Skill 接入文件

Usage:
  dsh-autotest integrate [client...] [--root <dir>] [--launcher npx|bin] [--force] [--json] [--list]

Clients: workbuddy codex claude pi opencode qoder hermes reasonix
默认写入当前项目根目录，不修改全局配置；共享 .mcp.json 会安全合并，其他已有配置默认拒绝覆盖。`;
export interface IntegrationIo {
  stdout: (text: string) => unknown;
  stderr: (text: string) => unknown;
}
export async function runIntegrate(
  argv: string[],
  io: IntegrationIo = {
    stdout: (s: string) => process.stdout.write(s),
    stderr: (s: string) => process.stderr.write(s),
  },
  cwd = process.cwd(),
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        root: { type: 'string' },
        launcher: { type: 'string', default: 'npx' },
        force: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    if (values.help || values.list) {
      io.stdout(
        values.list
          ? Object.entries(PLATFORMS)
              .map(([id, spec]) => `${id}\t${spec.label}\tMCP ${spec.mcpPath}\tSkill ${spec.skillPath}`)
              .join('\n') + '\n'
          : HELP + '\n',
      );
      return 0;
    }
    const clients = positionals.flatMap((item) => item.split(',')).filter((item) => item !== '');
    if (clients.length === 0) throw new Error('请指定至少一个 client，或使用 --list');
    if (values.launcher !== 'npx' && values.launcher !== 'bin')
      throw new Error('--launcher 必须是 npx 或 bin');
    const invalid = clients.filter((item) => !isClientId(item));
    if (invalid.length > 0) throw new Error(`未知 client: ${invalid.join(', ')}`);
    const root = path.resolve(cwd, values.root ?? '.');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const skillContent = await readFile(path.resolve(here, '../../../skills/dsh-autotest/SKILL.md'), 'utf8');
    const options: IntegrationOptions = {
      clients: clients as ClientId[],
      launcher: values.launcher,
      skillContent,
    };
    const results: Array<{ path: string; status: 'written' | 'unchanged' | 'would-write' }> = [];
    for (const file of planIntegration(options)) {
      const target = path.resolve(root, file.relativePath);
      if (!target.startsWith(root + path.sep)) throw new Error('拒绝写入项目根目录之外');
      let existing: string | null = null;
      try {
        existing = await readFile(target, 'utf8');
      } catch {
        /* 文件不存在时按新建处理 */
      }
      if (existing === file.content) {
        results.push({ path: file.relativePath, status: 'unchanged' });
        continue;
      }
      let output = file.content;
      if (
        file.strategy === 'json-merge' ||
        (file.strategy === 'identical' && file.relativePath.endsWith('.json'))
      ) {
        if (existing !== null) {
          const parsed: unknown = JSON.parse(existing);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            throw new Error(`${file.relativePath} 不是 JSON 对象`);
          output =
            JSON.stringify(
              mergeJson(
                parsed as Record<string, unknown>,
                file.client,
                JSON.parse(file.content) as Record<string, unknown>,
                values.force,
              ),
              null,
              2,
            ) + '\n';
        } else if (file.strategy === 'identical') {
          continue;
        }
      } else if (existing !== null && !values.force) {
        throw new Error(`${file.relativePath} 已存在且不会被自动覆盖；请确认后使用 --force`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, output, 'utf8');
      results.push({ path: file.relativePath, status: 'written' });
    }
    if (values.json) io.stdout(JSON.stringify({ ok: true, root, clients, files: results }, null, 2) + '\n');
    else
      io.stdout(
        `dsh-autotest integrate · ${clients.join(', ')}\n${results.map((item) => `[${item.status}] ${item.path}`).join('\n')}\n下一步：按客户端要求信任项目，并确认 dsh-autotest doctor 通过。\n`,
      );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'integration failed';
    io.stderr(JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENT', message } }) + '\n');
    return 2;
  }
}
// 仅在测试/用户界面需要的轻量元数据。
export function platformList(): Array<{ id: ClientId; label: string }> {
  return Object.entries(PLATFORMS).map(([id, spec]) => ({ id: id as ClientId, label: spec.label }));
}
