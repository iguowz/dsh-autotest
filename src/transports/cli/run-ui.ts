import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../config/validate-config.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import { createLocalRuntime } from '../../startup/local-runtime.js';
import { startStandaloneUi } from '../../standalone/server.js';

const HELP = `dsh-autotest ui — 脱离 DSH 宿主的本地浏览器工作台

Usage:
  dsh-autotest ui [--config <path>] [--data-dir <dir>] [--port 43110] [--host 127.0.0.1] [--json]

仅绑定回环地址，不暴露公网。配置需启用 features.target_explorer_ui=true。
浏览器打开输出的 URL 即可使用设备总览、预览、用例、报告、记忆、任务、计划和文档；Ctrl+C 退出。`;

export async function runUi(
  argv: string[],
  io: { stdout: (text: string) => unknown; stderr: (text: string) => unknown } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  signal?: AbortSignal,
): Promise<number> {
  let runtime: Awaited<ReturnType<typeof createLocalRuntime>> | null = null;
  let ui: Awaited<ReturnType<typeof startStandaloneUi>> | null = null;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        host: { type: 'string', default: '127.0.0.1' },
        port: { type: 'string', default: '43110' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        version: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    });
    if (values.help) {
      io.stdout(HELP + '\n');
      return 0;
    }
    if (values.version) {
      io.stdout(PLUGIN_VERSION + '\n');
      return 0;
    }
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port 必须是 0–65535 的整数');
    let raw: Record<string, unknown> = { features: { target_explorer_ui: true } };
    if (values.config !== undefined) {
      const text = await readFile(values.config, 'utf8').catch(() => {
        throw new Error('无法读取配置文件');
      });
      if (new TextEncoder().encode(text).length > 1024 * 1024) throw new Error('配置超过 1 MiB 上限');
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('配置必须是 JSON 对象');
      raw = parsed as Record<string, unknown>;
    }
    const config = validateConfig(raw);
    if (config.features.target_explorer_ui !== true) {
      throw new Error('配置需启用 features.target_explorer_ui=true 才能启动独立工作台');
    }
    runtime = await createLocalRuntime(config, {
      workspace_root: process.cwd(),
      ...(values['data-dir'] !== undefined ? { data_dir: values['data-dir'] } : {}),
    });
    ui = await startStandaloneUi({
      engine: runtime.engine,
      config: runtime.engine.config,
      host: values.host,
      port,
    });
    io.stdout(
      values.json
        ? JSON.stringify({ ok: true, url: ui.url, host: ui.host, port: ui.port, version: PLUGIN_VERSION }) +
            '\n'
        : `dsh-autotest ${PLUGIN_VERSION} standalone UI\n${ui.url}\n仅回环访问；按 Ctrl+C 退出。\n`,
    );
    if (signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    return 0;
  } catch (error) {
    io.stderr(
      JSON.stringify({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: error instanceof Error ? error.message : 'ui failed' },
      }) + '\n',
    );
    return 2;
  } finally {
    if (ui !== null) await ui.close();
    if (runtime !== null) await runtime.close();
  }
}
