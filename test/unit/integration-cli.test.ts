import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import {
  INTEGRATION_CONFIG_PATH,
  PLATFORMS,
  planIntegration,
  renderMcpFile,
  type ClientId,
  type IntegrationOptions,
} from '../../src/transports/cli/run-integrate.js';
import { runIntegrate } from '../../src/transports/cli/run-integrate.js';

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-autotest-integrate-'));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const clients = Object.keys(PLATFORMS) as ClientId[];
const options: IntegrationOptions = {
  clients,
  launcher: 'npx',
  skillContent: '# skill\n',
  version: PLUGIN_VERSION,
};

describe('multi-client integration generator', () => {
  it('covers every requested client and deduplicates the shared .mcp.json', () => {
    expect(clients).toEqual([
      'workbuddy',
      'codex',
      'claude',
      'pi',
      'opencode',
      'qoder',
      'hermes',
      'reasonix',
    ]);
    const files = planIntegration(options);
    expect(files.filter((file) => file.relativePath === '.mcp.json')).toHaveLength(1);
    expect(files.filter((file) => file.relativePath.endsWith('SKILL.md'))).toHaveLength(8);
    expect(files.find((file) => file.relativePath === INTEGRATION_CONFIG_PATH)?.content).toContain(
      '"mcp_bridge": true',
    );
    expect(renderMcpFile('opencode', options)).toContain('"type": "local"');
    // 接入配置应跟随运行时常量版本，避免发布新版本后断言过期。
    expect(renderMcpFile('claude', options)).toContain(`"dsh-autotest@${PLUGIN_VERSION}"`);
    expect(renderMcpFile('codex', { ...options, launcher: 'bin' })).toContain('command = "dsh-autotest"');
    expect(renderMcpFile('hermes', options)).toContain('mcp_servers:');
  });
  it('writes project-scoped files, preserves other MCP servers, and is idempotent', async () => {
    const root = await tempRoot();
    await writeFile(
      path.join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { existing: { command: 'other' } } }),
    );
    let out = '';
    let err = '';
    const io = { stdout: (s: string) => (out += s), stderr: (s: string) => (err += s) };
    expect(await runIntegrate(['claude', 'opencode', 'codex', 'hermes', '--root', root], io, root)).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(await readFile(path.join(root, '.mcp.json'), 'utf8'))).toEqual({
      mcpServers: {
        existing: { command: 'other' },
        'dsh-autotest': {
          command: 'npx',
          args: [
            '-y',
            `dsh-autotest@${PLUGIN_VERSION}`,
            'mcp-serve',
            '--config',
            '.dsh-autotest/config.json',
          ],
        },
      },
    });
    expect(await readFile(path.join(root, '.claude/skills/dsh-autotest/SKILL.md'), 'utf8')).toContain(
      'name: dsh-autotest',
    );
    expect(JSON.parse(await readFile(path.join(root, 'opencode.json'), 'utf8'))).toHaveProperty(
      'mcp.dsh-autotest.type',
      'local',
    );
    expect(await readFile(path.join(root, '.codex/config.toml'), 'utf8')).toContain(
      '[mcp_servers.dsh-autotest]',
    );
    expect(await readFile(path.join(root, '.hermes/config.yaml'), 'utf8')).toContain('command: "npx"');
    out = '';
    expect(await runIntegrate(['claude', '--root', root], io, root)).toBe(0);
    expect(out).toContain('[unchanged]');
    expect(out).toContain('[unchanged] .claude/skills/dsh-autotest/SKILL.md');
  });
  it('refuses conflicting files without --force and supports listing/errors', async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, '.claude/skills/dsh-autotest'), { recursive: true });
    await writeFile(path.join(root, '.claude/skills/dsh-autotest/SKILL.md'), 'custom skill');
    let err = '';
    const io = { stdout: () => undefined, stderr: (s: string) => (err += s) };
    expect(await runIntegrate(['claude', '--root', root], io, root)).toBe(2);
    expect(err).toContain('已存在且不会被自动覆盖');
    err = '';
    expect(await runIntegrate(['unknown', '--root', root], io, root)).toBe(2);
    expect(err).toContain('未知 client');
    let out = '';
    expect(
      await runIntegrate(['--list'], { stdout: (s: string) => (out += s), stderr: io.stderr }, root),
    ).toBe(0);
    expect(out).toContain('opencode');
    expect(out).toContain('Reasonix');
  });
});
