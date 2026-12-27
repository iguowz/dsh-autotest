import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Real DSH local-profile contract smoke (HOST gate). It never touches the
 * user's daily profile: DSH_AUTO_HOST_PROFILE points to a dedicated smoke
 * workspace and the suite recreates its own DSH_HOME under that path.
 * Run with: DSH_AUTO_HOST=1 DSH_AUTO_HOST_PROFILE=<dir> pnpm test:host
 */
const enabled = process.env.DSH_AUTO_HOST === '1';
const dsh = process.env.DSH_WEB_BIN ?? 'dsh';
const workspace = process.cwd();
const profileWorkspace = process.env.DSH_AUTO_HOST_PROFILE;
const resolvedProfileWorkspace = profileWorkspace ? path.resolve(profileWorkspace) : '';
const profileDirInput =
  path.basename(resolvedProfileWorkspace) === 'web' &&
  path.basename(path.dirname(resolvedProfileWorkspace)) === 'profiles';
// 兼容文档所说的“专用 profile 路径”（.../profiles/web）与专用工作区目录。
const home = resolvedProfileWorkspace
  ? profileDirInput
    ? path.dirname(path.dirname(resolvedProfileWorkspace))
    : path.join(resolvedProfileWorkspace, 'home')
  : '';
const patchPath = home ? path.join(home, 'profiles', 'web', 'cordis.patch.yml') : '';

function runDsh(args: string[], timeout = 120_000): string {
  return execFileSync(dsh, args, {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function stopChild(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        timeout: 15_000,
        windowsHide: true,
      });
    } catch {
      // already exited
    }
  } else {
    child.kill('SIGTERM');
  }
}

interface StartedServer {
  child: ChildProcess;
  url: string;
  log: string;
}

async function startServer(): Promise<StartedServer> {
  const child = spawn(dsh, ['web', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  let log = '';
  child.stdout?.on('data', (chunk) => {
    log += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    log += String(chunk);
  });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const match = log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/);
    if (match) return { child, url: match[1]!.replace(/\/$/, ''), log };
    if (child.exitCode !== null) {
      throw new Error(`DSH server exited before URL (code=${child.exitCode}): ${log.slice(-1200)}`);
    }
    await sleep(250);
  }
  stopChild(child);
  throw new Error(`DSH server URL timeout: ${log.slice(-1200)}`);
}

async function connectExplorer(page: import('playwright').Page): Promise<{
  status: number;
  json: Record<string, unknown> | null;
}> {
  return await page.evaluate(async () => {
    const response = await fetch('/api/automation/explorer/connect', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const text = await response.text();
    let json: Record<string, unknown> | null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  });
}

const validPatch = [
  '- id: dsh-autotest',
  '  config:',
  '    features:',
  '      target_explorer_ui: true',
  '    safety:',
  '      allowed_packages: []',
  '    ui:',
  '      explorer:',
  '        thumbnail_fps: 2',
  '        full_preview_on_demand: false',
  '',
].join('\n');

describe.skipIf(!enabled)('DSH local profile host smoke (HOST gate)', () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    if (!profileWorkspace || !home) {
      throw new Error(
        'DSH_AUTO_HOST_PROFILE is required: point it to a dedicated smoke workspace (never your daily DSH profile)',
      );
    }
    const dailyHome = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh');
    const forbiddenProfile = path.join(dailyHome, 'profiles', 'web');
    if (
      resolvedProfileWorkspace === path.resolve(forbiddenProfile) ||
      path.resolve(home) === path.resolve(dailyHome) ||
      path.parse(path.resolve(home)).root === path.resolve(home)
    ) {
      throw new Error(
        'DSH_AUTO_HOST_PROFILE must point to a dedicated smoke workspace/profile, never the daily ~/.dsh profile',
      );
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(home), { recursive: true });
    runDsh(['web', '--help']);
    runDsh(['plugin', '--profile', 'web', 'add', workspace]);
    fs.writeFileSync(patchPath, validPatch, 'utf8');
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  }, 180_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
  });

  it('loads the built plugin in a dedicated profile, validates config changes and uninstalls cleanly', async () => {
    const version = execFileSync(dsh, ['--version'], {
      env: { ...process.env, DSH_HOME: home },
      encoding: 'utf8',
      timeout: 30_000,
      shell: process.platform === 'win32',
    })
      .trim()
      .split(/\r?\n/)
      .pop();
    // HOST 门禁必须明确当前支持的宿主版本线，升级 DSH 后同步更新，不能宽容旧版本。
    expect(version).toMatch(/^0\.4\./);

    let server = await startServer();
    try {
      const page = await browser!.newPage();
      await page.goto(server.url, { waitUntil: 'domcontentloaded' });
      await sleep(1000);
      const connected = await connectExplorer(page);
      expect(connected.status).toBe(200);
      expect(connected.json).toMatchObject({ ok: true });
      const connectData = connected.json?.data as
        { connection_id?: string; config?: Record<string, unknown> } | undefined;
      expect(connectData?.config).toMatchObject({
        thumbnail_fps: 2,
        full_preview_on_demand: false,
      });
      const connectionId = connectData?.connection_id;
      expect(connectionId).toBeTruthy();

      // Real Host routes are registered and can list targets without requiring
      // any daily-profile state or hardware.
      const targets = await page.evaluate(async (id) => {
        const response = await fetch('/api/automation/explorer/targets', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-automation-connection': id,
          },
          body: '{}',
        });
        return { status: response.status, json: (await response.json()) as Record<string, unknown> };
      }, connectionId!);
      expect(targets.status).toBe(200);
      expect(targets.json).toMatchObject({ ok: true });
      const afterDisconnect = await page.evaluate(async (id) => {
        await fetch('/api/automation/explorer/disconnect', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-automation-connection': id,
          },
          body: '{}',
        });
        const response = await fetch('/api/automation/explorer/targets', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-automation-connection': id,
          },
          body: '{}',
        });
        let json: Record<string, unknown> | null;
        try {
          json = (await response.json()) as Record<string, unknown>;
        } catch {
          json = null;
        }
        return { status: response.status, json };
      }, connectionId!);
      // 断开连接后旧 connection_id 必须立即失效，Host 不再接受其请求。
      expect(afterDisconnect.status !== 200 || afterDisconnect.json?.ok !== true).toBe(true);
      await page.close();
    } finally {
      stopChild(server.child);
      await sleep(1000);
    }

    // Invalid config must fail activation; Explorer route must not come up.
    fs.writeFileSync(
      patchPath,
      validPatch.replace(
        '    safety:\n      allowed_packages: []',
        '    safety:\n      redact_sensitive: false\n      allowed_packages: []',
      ),
      'utf8',
    );
    let invalidStarted: StartedServer | null = null;
    try {
      invalidStarted = await startServer();
    } catch {
      // Host may refuse to boot on invalid plugin config; that is a valid fail-closed outcome.
    }
    if (invalidStarted !== null) {
      try {
        const page = await browser!.newPage();
        await page.goto(invalidStarted.url, { waitUntil: 'domcontentloaded' });
        await sleep(1000);
        const connected = await connectExplorer(page);
        expect(connected.status !== 200 || connected.json?.ok === false).toBe(true);
        await page.close();
      } finally {
        stopChild(invalidStarted.child);
        await sleep(1000);
      }
    }

    // Restore valid config, then remove the local package and verify the Host
    // no longer registers the Explorer route after a clean restart.
    fs.writeFileSync(patchPath, validPatch, 'utf8');
    runDsh(['plugin', '--profile', 'web', 'remove', 'dsh-autotest']);
    server = await startServer();
    try {
      const page = await browser!.newPage();
      await page.goto(server.url, { waitUntil: 'domcontentloaded' });
      await sleep(1000);
      const connected = await connectExplorer(page);
      expect(connected.status !== 200 || connected.json?.ok === false).toBe(true);
      await page.close();
    } finally {
      stopChild(server.child);
      await sleep(1000);
    }
  }, 300_000);
});
