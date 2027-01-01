import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../../src/optional/explorer/http-host.js';
import { createTestHarness } from '../support/engine-harness.js';
import { defaultNodes } from '../support/fakes.js';
import { DshLocalModelCatalog } from '../../src/optional/local-ai/dsh-model-catalog.js';
import { LOCAL_MODEL_SETTING_KEY } from '../../src/optional/local-ai/model-selection.js';
import { runtimeSafetyFor } from '../../src/core/runtime-safety.js';
import type { ProcessHandle } from '../../src/ports/core.js';

const enabled = process.env.DSH_AUTO_E2E === '1';

function buildIfNeeded(): void {
  const shell = process.platform === 'win32';
  if (!existsSync(path.resolve('dist', 'client.js'))) {
    const built = spawnSync('pnpm', ['build'], { shell, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`pnpm build failed: ${built.stderr || built.stdout}`);
  }
  const vendor = spawnSync('pnpm', ['exec', 'vite', 'build', '--config', 'vite.harness.config.mjs'], {
    shell,
    encoding: 'utf8',
  });
  if (vendor.status !== 0) throw new Error(`vite harness build failed: ${vendor.stderr || vendor.stdout}`);
}

async function waitUntil(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('waitUntil timed out');
}

function parseCssRgb(color: string): [number, number, number, number] | null {
  const value = color.trim();
  const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
  if (rgb) {
    const parts = rgb[1]!.split(/[\s,/]+/).filter((part) => part.length > 0);
    if (parts.length < 3) return null;
    const channels = parts.slice(0, 4).map((part) => Number(part.replace('%', '')));
    if (channels.some((channel) => !Number.isFinite(channel))) return null;
    return [channels[0]!, channels[1]!, channels[2]!, channels[3] ?? 1];
  }
  // CSS Color 4 的 color(srgb ... / alpha) 是 color-mix 的计算值格式。
  const srgb = /^color\(srgb\s+([^)]+)\)$/.exec(value);
  if (srgb) {
    const parts = srgb[1]!.split('/');
    const channels = parts[0]!.trim().split(/\s+/).map(Number);
    const alpha = parts[1] !== undefined ? Number(parts[1].trim()) : 1;
    if (channels.length < 3 || channels.some((channel) => !Number.isFinite(channel))) return null;
    if (!Number.isFinite(alpha)) return null;
    return [
      Math.min(1, Math.max(0, channels[0]!)) * 255,
      Math.min(1, Math.max(0, channels[1]!)) * 255,
      Math.min(1, Math.max(0, channels[2]!)) * 255,
      alpha,
    ];
  }
  return null;
}

function contrastRatio(foreground: string, background: string): number | null {
  const fg = parseCssRgb(foreground);
  const bg = parseCssRgb(background);
  // 透明背景无法判断真实对比度，视为未通过而不是用黑色假装可读。
  if (fg === null || bg === null || fg[3] < 1 || bg[3] < 1) return null;
  const luminance = (rgb: [number, number, number]): number => {
    const channels = rgb.map((channel) => {
      const normalized = channel / 255;
      return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  };
  const lighter = Math.max(luminance([fg[0], fg[1], fg[2]]), luminance([bg[0], bg[1], bg[2]]));
  const darker = Math.min(luminance([fg[0], fg[1], fg[2]]), luminance([bg[0], bg[1], bg[2]]));
  return (lighter + 0.05) / (darker + 0.05);
}

const RENDER_JS = `
(function () {
  var vendor = window.HarnessVendor;
  function requireFn(id) {
    if (id === 'react') return vendor.React;
    if (id === 'react/jsx-runtime') return vendor.jsxRuntime;
    if (id === 'react-dom') return vendor.ReactDOM;
    if (id === 'react-dom/client') return vendor.ReactDOMClient;
    throw new Error('Harness: unknown module ' + id);
  }
  var mod = window.__pluginDefinition.factory(requireFn);
  var dictionaries = {};
  var registrations = [];
  window.__lang = 'zh';
  var ctx = {
    effect: function (fn) { return fn(); },
    locale: {
      register: function (ns, dicts) { dictionaries[ns] = dicts; return function () {}; },
      bind: function (ns) {
        return function (key, vars) {
          var d = dictionaries[ns] || {};
          var dict = d[window.__lang] || d.zh || {};
          var text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
          if (vars) Object.keys(vars).forEach(function (k) {
            text = text.split('{' + k + '}').join(String(vars[k]));
          });
          return text;
        };
      },
    },
    slots: {
      inject: function (name, callback) { return callback(); },
      register: function (options, component) {
        registrations.push({ options: options, component: component });
        return function () {};
      },
    },
  };
  mod.apply(ctx);
  window.__harness = { registered: registrations, module: mod };
  var main = null;
  var icon = null;
  var conversationView = null;
  registrations.forEach(function (r) {
    if (r.options.name === 'main') main = r;
    if (r.options.name === 'sidebar.panellist') icon = r;
    if (r.options.name === 'conversation.view') conversationView = r;
  });
  if (!main) throw new Error('Harness: main slot was not registered');
  if (!icon) throw new Error('Harness: sidebar.panellist slot was not registered');
  window.__harness.meta = {
    mainKey: main.options.key,
    iconId: icon.options.id,
    iconLabel: icon.options.label(),
    conversationView: conversationView
      ? {
          id: conversationView.options.id,
          order: conversationView.options.order,
          label: conversationView.options.label(),
        }
      : null,
  };
  function makeT() {
    return ctx.locale.bind('dsh-autotest.explorer');
  }
  var rootEl = document.getElementById('root');
  var root = vendor.ReactDOMClient.createRoot(rootEl);
  root.render(vendor.React.createElement(main.component, { t: makeT() }));
  window.__setLang = function (lang) {
    window.__lang = lang;
    root.render(vendor.React.createElement(main.component, { t: makeT() }));
  };
  window.__unmount = function () { root.unmount(); };
})();
`;

const HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Explorer panel harness</title>
<style>
:root{--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#f6f7f9;--dsw-alias-bg-layer-2:#eef0f3;--dsw-alias-border-l1:#e2e4e8;--dsw-alias-border-l2:#c7cbd2;--dsw-alias-label-primary:#1f2328;--dsw-alias-label-secondary:#5c636d;--dsw-alias-brand-primary:#2f6feb;--dsw-alias-state-success-primary:#1a7f37;--dsw-alias-state-error-primary:#cf222e;--dsw-alias-state-warn-primary:#9a6700;}
html,body,#root{margin:0;height:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;}
</style></head>
<body><div id="root"></div>
<script src="/vendor.js"></script>
<script>window.__pluginDefinition=null;window.__ModuleLoader__={load:function(def){window.__pluginDefinition=def;}};</script>
<script src="/client.js"></script>
<script src="/render.js"></script>
</body></html>`;

describe.skipIf(!enabled)('AutoTest workbench browser panel (gated DSH_AUTO_E2E=1)', () => {
  it('renders the real client bundle, drives previews/leases/actions/evidence through the Host routes, and cleans up', async () => {
    buildIfNeeded();
    const h = await createTestHarness({
      adapter: {
        mutateOnAct: true,
        serial: 'E2E-SERIAL-1',
        screen: {
          nodes: [
            ...defaultNodes().map((node, index) => {
              if (index === 0) {
                return {
                  ...node,
                  xpath: '/node[1]',
                  css_path: 'body > button:nth-of-type(1)',
                };
              }
              if (index === 1) {
                return {
                  ...node,
                  parent_id: 'n-button',
                  xpath: '/node[1]/node[2]',
                  css_path: 'body > input:nth-of-type(1)',
                };
              }
              if (index === 2) {
                return { ...node, parent_id: 'n-user', xpath: '/node[1]/node[2]/node[3]' };
              }
              return node;
            }),
            {
              node_id: 'n-hidden-overlay',
              frame_path: ['main'],
              role: 'text',
              name: '隐藏浮层',
              text: '隐藏浮层',
              bounds: { x: 0, y: 0, w: 32, h: 16 },
              enabled: true,
              visible: false,
              clickable: false,
              inputable: false,
              sensitive: false,
              locator: { type: 'text', value: '隐藏浮层' },
            },
            {
              node_id: 'n-tiny-icon',
              frame_path: ['main'],
              role: 'image',
              name: '小图标',
              bounds: { x: 2, y: 2, w: 4, h: 4 },
              enabled: true,
              visible: true,
              clickable: false,
              inputable: false,
              sensitive: false,
              locator: { type: 'text', value: '小图标' },
            },
            {
              node_id: 'n-outside-folder',
              frame_path: ['main'],
              role: 'linearlayout',
              name: '越界文件夹',
              text: '越界文件夹',
              bounds: { x: 80, y: 10, w: 0, h: 20 },
              enabled: true,
              visible: true,
              clickable: true,
              inputable: false,
              sensitive: false,
              locator: { type: 'text', value: '越界文件夹' },
            },
          ],
        },
      },
      config: {
        features: { target_explorer_ui: true },
        session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
      },
      modelCatalog: new DshLocalModelCatalog(
        {
          listProviders: () => [{ id: 'unsloth', name: 'Unsloth E2E' }],
          listModels: async () => [
            { id: 'e2e-model-a', name: 'E2E Model A', inputModalities: ['text'] as const },
            { id: 'e2e-model-b', name: 'E2E Model B', inputModalities: ['text'] as const },
          ],
          stream: async function* () {
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
        {
          describe: () => [
            { ns: 'llm-pi-ai', value: { providers: { unsloth: { baseURL: 'http://127.0.0.1:8888/v1' } } } },
          ],
        },
      ),
    });
    let pumpError: unknown = null;
    const pump = setInterval(() => {
      try {
        h.clock.advance(100);
      } catch (error) {
        pumpError = error;
      }
    }, 60);
    const routes = new Map<string, ExplorerFetchRoute>();
    const registry: ExplorerFetchRegistry = {
      register(route) {
        routes.set(route.path, route);
        return () => {
          routes.delete(route.path);
        };
      },
    };
    const host = new ExplorerHttpHost({
      explorer: h.engine.explorer!,
      registry,
      config: h.config,
      clock: h.clock,
      onAvailabilityChange: (available, detail) => h.engine.setExplorerAvailability(available, detail),
    });
    await host.start();

    // 真实任务取消路径需要一份足够长的合法用例，通过用例库“运行”入口下发；
    // 直接保存定义避免占用 UI CRUD 断言，同时仍由真实 CaseService 执行。
    await h.engine.explorer!.saveCaseDefinition(
      {
        dsl: {
          dsl_version: 1,
          name: 'E2E 长时任务',
          target: 'android-fake-1',
          timeout_ms: 120_000,
          evidence: { screenshots: 'none', structures: 'none', metrics: false },
          steps: [{ action: 'metrics', scope: 'target', duration_ms: 60_000, timeout_ms: 70_000 }],
        },
      },
      {
        signal: new AbortController().signal,
        principal: { id: 'e2e-setup' },
        connection_id: 'e2e-setup',
      },
    );

    // Prepare one completed case so the Evidence tab has a real report to view.
    const caseResult = await h.engine.cases.run(
      'parent-user',
      {
        case: {
          dsl_version: 1,
          name: 'Explorer 证据用例',
          target: 'android-fake-1',
          evidence: { screenshots: 'each_step', structures: 'on_failure' },
          steps: [
            { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
            { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'input_user' } },
          ],
        },
      },
      new AbortController().signal,
    );
    assert.equal(caseResult.status, 'passed');

    // 第二个用例专门验证操作前截图上的点击落点/滑动路径叠加；使用真实
    // CaseService 执行并写入真实证据，UI 只读取服务端投影的 image_px 几何。
    // 滑动步骤模拟适配器回传真实多点轨迹，验证详情页按实际点绘制曲线。
    const originalAct = h.adapter.act.bind(h.adapter);
    h.adapter.act = async (cmd, ctx) => {
      if (cmd.action === 'swipe') {
        return {
          outcome: 'applied',
          detail: { action: 'swipe' },
          swipe_path_capture: [
            { x: 10, y: 20 },
            { x: 20, y: 25 },
            { x: 35, y: 45 },
            { x: 50, y: 70 },
          ],
        };
      }
      return originalAct(cmd, ctx);
    };
    const overlayCaseResult = await h.engine.cases.run(
      'parent-user',
      {
        case: {
          dsl_version: 1,
          name: 'Explorer 叠加证据用例',
          target: 'android-fake-1',
          evidence: { screenshots: 'each_step', structures: 'on_failure' },
          steps: [
            { action: 'wait_stable', quiet_ms: 0 },
            { action: 'click', by: { type: 'id', value: 'btn_login' } },
            {
              action: 'swipe',
              from: { x: 10, y: 20 },
              to: { x: 50, y: 70 },
              duration_ms: 200,
            },
          ],
        },
      },
      new AbortController().signal,
    );
    h.adapter.act = originalAct;
    assert.equal(overlayCaseResult.status, 'passed');

    const vendor = readFileSync(path.resolve('.client-build', 'harness', 'vendor.js'));
    const client = readFileSync(path.resolve('dist', 'client.js'));
    // 模拟用户当前停留在未授权应用：首次自动租约申请被真实 HTTP 403 拒绝，
    // 解锁后不点击任何按钮，客户端必须自行重试并恢复持有租约。
    let blockAutoLease = false;
    let blockedLeaseAttempts = 0;
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname.startsWith('/api/automation/explorer')) {
          const route = routes.get(url.pathname);
          if (!route) {
            res.statusCode = 404;
            res.end('route not found');
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
          const headers: Record<string, string> = {};
          for (const name of ['content-type', 'content-length', 'x-automation-connection']) {
            const value = req.headers[name];
            if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(',') : value;
          }
          const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
          // 预览/stream 是长连接：把客户端断开传给 route 的取消信号，并把
          // ReadableStream 分块写回，不能像普通 JSON 那样 arrayBuffer 缓冲
          // 到流结束（浏览器会永远等不到第一帧）。
          const abort = new AbortController();
          let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
          res.on('close', () => {
            abort.abort();
            if (!res.writableEnded) void activeReader?.cancel().catch(() => undefined);
          });
          const request = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
            method: req.method ?? 'GET',
            headers,
            signal: abort.signal,
            ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
          });
          let response: Response;
          if (
            blockAutoLease &&
            url.pathname.endsWith('/lease/acquire') &&
            !runtimeSafetyFor(h.config).isPackageAllowed('android', 'com.example.foreign')
          ) {
            blockedLeaseAttempts += 1;
            response = new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: 'PERMISSION_DENIED',
                  message: '当前前台包 com.example.foreign 不在 allowed_packages 白名单内',
                  retryable: false,
                  hint: '将当前前台应用包名加入 safety.allowed_packages，或切换到已允许的应用后重试',
                  details: { reason: 'package_not_allowed', package: 'com.example.foreign' },
                },
              }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            );
          } else {
            response = await route.fetch(request);
          }
          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          if (response.body === null) {
            res.end();
            return;
          }
          activeReader = response.body.getReader();
          for (;;) {
            const { done, value } = await activeReader.read();
            if (done || abort.signal.aborted) break;
            if (value !== undefined && value.length > 0) {
              await new Promise<void>((resolve) => {
                if (res.destroyed) {
                  resolve();
                  return;
                }
                res.write(value, () => resolve());
              });
            }
          }
          if (!res.writableEnded) res.end();
          return;
        }
        if (url.pathname === '/vendor.js') {
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.end(vendor);
          return;
        }
        if (url.pathname === '/client.js') {
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.end(client);
          return;
        }
        if (url.pathname === '/render.js') {
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.end(RENDER_JS);
          return;
        }
        if (url.pathname === '/favicon.ico') {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (url.pathname === '/') {
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end(HTML);
          return;
        }
        res.statusCode = 404;
        res.end('not found');
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      // 复制定位信息按钮真实使用 Clipboard API；测试授权与普通浏览器点击权限一致。
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      const browserErrors: string[] = [];
      // 仅非法 DSL 的负向用例预期一次 HTTP 400；其余控制台错误都必须为空。
      let expectBadRequest = false;
      // 自动租约失败恢复用例会主动注入 403 白名单拒绝，只在该窗口内忽略。
      let expectForbidden = false;
      page.on('pageerror', (error) => browserErrors.push(String(error)));
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        if (expectBadRequest && message.text().includes('status of 400')) return;
        if (expectForbidden && message.text().includes('status of 403')) return;
        browserErrors.push(message.text());
      });
      await page.goto(baseUrl, { waitUntil: 'load' });
      try {
        await page.waitForSelector('h1.autotest-title', { timeout: 10_000 });
      } catch (error) {
        throw new Error(
          `AutoTest panel did not render: errors=${JSON.stringify(browserErrors)} body=${JSON.stringify(
            (await page.locator('body').innerText()).slice(0, 600),
          )} (${String(error)})`,
        );
      }
      assert.equal(await page.locator('h1.autotest-title').innerText(), 'AutoTest');

      const harnessMeta = await page.evaluate(
        () => (window as unknown as { __harness: { meta: unknown } }).__harness.meta,
      );
      expect(harnessMeta).toEqual({
        mainKey: 'dsh-autotest',
        iconId: 'dsh-autotest',
        iconLabel: 'AutoTest',
        conversationView: { id: 'autotest', order: 15, label: 'AutoTest' },
      });

      // Modern workbench shell: top bar actions, env chips, KPI strip, navigation.
      await page.waitForSelector('.autotest-deviceCard', { timeout: 15_000 });
      const spawnedProcesses: Array<{ command: string; args: string[] }> = [];
      const hostProcess = h.host.process as unknown as {
        spawnOwned: (spec: { command: string; args: string[] }) => Promise<ProcessHandle>;
      };
      hostProcess.spawnOwned = async (spec) => {
        spawnedProcesses.push({ command: spec.command, args: [...spec.args] });
        const output = spec.args[0] === 'connect' ? `connected to ${spec.args[1] ?? ''}\n` : 'Pixel-E2E\n';
        return {
          pid: 6000 + spawnedProcesses.length,
          owned: true,
          killTree: async () => undefined,
          waitExit: async () => ({ exited: true, code: 0, signal: null }),
          collect: async () => ({
            stdout: output,
            stderr: '',
            stdout_bytes: output.length,
            stderr_bytes: 0,
            truncated: false,
          }),
        };
      };
      const shell = await page.evaluate(() => ({
        navs: [...document.querySelectorAll('.autotest-navItem')].map((item) => item.textContent ?? ''),
        kpis: [...document.querySelectorAll('.autotest-kpi')].map((item) => item.textContent ?? ''),
        env: document.querySelector('.autotest-envChips')?.textContent ?? '',
        searchPlaceholder: document.querySelector('input[type="search"]')?.getAttribute('placeholder'),
        hasConnect: [...document.querySelectorAll('button')].some((button) =>
          (button.textContent ?? '').includes('接入设备'),
        ),
        hasSettings: document.querySelector('.autotest-settingsBtn') !== null,
        cardCount: document.querySelectorAll('.autotest-deviceCard').length,
      }));
      assert.equal(shell.cardCount, 1);
      assert.ok(shell.navs.some((text) => text.includes('设备总览')));
      assert.ok(shell.navs.some((text) => text.includes('测试任务')));
      assert.ok(shell.navs.some((text) => text.includes('报告中心')));
      assert.ok(shell.navs.some((text) => text.includes('定时计划')));
      assert.ok(shell.navs.some((text) => text.includes('用例库')));
      assert.ok(shell.navs.some((text) => text.includes('元素记忆')));
      assert.ok(shell.navs.some((text) => text.includes('环境配置')));
      // 每个侧边导航项（包括元素记忆）都必须渲染语义图标，不能再出现空白占位。
      assert.equal(await page.locator('.autotest-navItem svg').count(), shell.navs.length);
      assert.ok(shell.kpis.some((text) => text.includes('在线设备')));
      assert.ok(shell.kpis.some((text) => text.includes('运行中任务')));
      assert.ok(shell.kpis.some((text) => text.includes('今日通过率')));
      assert.ok(shell.kpis.some((text) => text.includes('平均耗时')));
      assert.ok(shell.env.includes('LOCAL'));
      assert.ok(shell.env.includes('并发上限 4'));
      assert.ok(shell.env.includes('集群'));
      assert.ok((shell.searchPlaceholder ?? '').includes('搜索设备'));
      assert.equal(shell.hasConnect, true);
      assert.equal(shell.hasSettings, true);
      // 按钮密度真实调整：标准→宽松→紧凑→标准，常用主按钮高度随密度改变。
      const rootShell = page.locator('[data-testid="autotest-root"]');
      const connectHeight = async (): Promise<number> =>
        Math.round((await page.locator('.autotest-connectBtn').boundingBox())?.height ?? 0);
      assert.equal(await rootShell.getAttribute('data-density'), 'standard');
      const standardHeight = await connectHeight();
      await page.locator('[data-testid="autotest-density-cycle"]').click();
      assert.equal(await rootShell.getAttribute('data-density'), 'relaxed');
      const relaxedHeight = await connectHeight();
      assert.ok(relaxedHeight > standardHeight, `${relaxedHeight} !> ${standardHeight}`);
      await page.locator('[data-testid="autotest-density-cycle"]').click();
      assert.equal(await rootShell.getAttribute('data-density'), 'compact');
      const compactHeight = await connectHeight();
      assert.ok(compactHeight < standardHeight, `${compactHeight} !< ${standardHeight}`);
      await page.locator('[data-testid="autotest-density-cycle"]').click();
      assert.equal(await rootShell.getAttribute('data-density'), 'standard');
      // 界面语言：显式英文/中文立即切换，再恢复跟随 DSH；偏好写入本地存储。
      const languageSelect = page.locator('[data-testid="autotest-language-select"]');
      await languageSelect.selectOption('en');
      assert.ok((await page.locator('.autotest-topActions').innerText()).includes('Interface density'));
      await languageSelect.selectOption('zh');
      assert.ok((await page.locator('.autotest-topActions').innerText()).includes('界面密度'));
      await languageSelect.selectOption('dsh');
      assert.equal(await languageSelect.inputValue(), 'dsh');
      // 项目文档不占导航项：点击左上角品牌区进入，展示项目介绍、API 与 MCP 契约。
      assert.equal(await page.locator('.autotest-navItem').filter({ hasText: '项目文档' }).count(), 0);
      await page.locator('[data-testid="autotest-brand-docs"]').click();
      await page.waitForSelector('[data-testid="autotest-docs"]');
      const docsText = await page.locator('[data-testid="autotest-docs"]').innerText();
      assert.ok(docsText.includes('项目介绍 · API · MCP'));
      assert.ok(docsText.includes('/api/automation/explorer'));
      assert.ok(docsText.includes('auto_find_element'));
      assert.ok(docsText.includes('dsh-autotest mcp-serve'));
      await page.locator('.autotest-navItem').filter({ hasText: '设备总览' }).click();
      await page.waitForSelector('[data-testid="autotest-root"]');
      await page.screenshot({ path: 'test-results/autotest-overview-zh.png', fullPage: true });
      // 其他 DSH 插件可能注入通用 .at-* 全局样式；AutoTest 使用独立命名空间，
      // 不能被 .at-right{position:fixed} 之类的规则把右侧“已选设备”栏顶出布局。
      const collisionStyle = await page.addStyleTag({
        content:
          '.at-root{contain:layout;overflow:hidden}.at-right{position:fixed;inset:0 0 0 auto;width:min(54%,38rem);height:100%;display:flex;flex-direction:column;overflow:hidden}',
      });
      const isolatedLayout = await page.evaluate(() => {
        const root = document.querySelector('.autotest-root')?.getBoundingClientRect();
        const body = document.querySelector('.autotest-body')?.getBoundingClientRect();
        const main = document.querySelector('.autotest-main')?.getBoundingClientRect();
        const right = document.querySelector('.autotest-right')?.getBoundingClientRect();
        return {
          rightPosition: document.querySelector('.autotest-right')
            ? getComputedStyle(document.querySelector('.autotest-right')!).position
            : '',
          rootRight: root?.right ?? 0,
          bodyBottom: body?.bottom ?? 0,
          mainRight: main?.right ?? 0,
          mainTop: main?.top ?? 0,
          rightLeft: right?.left ?? 0,
          rightRight: right?.right ?? 0,
          rightTop: right?.top ?? 0,
          rightBottom: right?.bottom ?? 0,
        };
      });
      expect(isolatedLayout.rightPosition).not.toBe('fixed');
      expect(isolatedLayout.rightRight).toBeLessThanOrEqual(isolatedLayout.rootRight + 1);
      expect(isolatedLayout.rightLeft).toBeGreaterThanOrEqual(isolatedLayout.mainRight);
      expect(isolatedLayout.rightTop).toBeGreaterThanOrEqual(isolatedLayout.mainTop);
      expect(isolatedLayout.rightBottom).toBeLessThanOrEqual(isolatedLayout.bodyBottom + 1);
      await collisionStyle.evaluate((node) => {
        node.parentNode?.removeChild(node);
      });
      // Compact workspace (like DSH main column with the right timeline open):
      // keep nav + main + confirmation rail in three columns and collapse nav to icons.
      await page.setViewportSize({ width: 1000, height: 1000 });
      await page.waitForTimeout(200);
      const compactLayout = await page.evaluate(() => {
        const body = document.querySelector('.autotest-body');
        const nav = document.querySelector('.autotest-sideNav');
        const right = document.querySelector('.autotest-right');
        return {
          columns: body ? getComputedStyle(body).gridTemplateColumns.split(' ').length : 0,
          navWidth: nav ? Math.round(nav.getBoundingClientRect().width) : 0,
          rightVisible: right ? right.getBoundingClientRect().width > 200 : false,
          navLabelDisplay: nav
            ? getComputedStyle(nav.querySelector('.autotest-navLabel') ?? nav).display
            : 'missing',
        };
      });
      expect(compactLayout.columns).toBe(3);
      expect(compactLayout.navWidth).toBeLessThan(80);
      expect(compactLayout.rightVisible).toBe(true);
      expect(compactLayout.navLabelDisplay).toBe('none');
      await page.screenshot({ path: 'test-results/autotest-overview-compact.png', fullPage: true });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.waitForTimeout(150);

      const card = page.locator('.autotest-deviceCard').first();
      const cardText = await card.innerText();
      assert.ok(cardText.includes('Fake target'));
      assert.ok(cardText.includes('android-fake-1'));
      assert.ok(cardText.includes('空闲'));
      // Hover-only secondary operations appear on focus/hover.
      assert.equal(await card.locator('.autotest-cardActions').count(), 1);

      // Top-bar primary action triggers a fresh discovery and writes the live log.
      await page.locator('.autotest-connectBtn').click();
      await page.waitForFunction(() => document.body.innerText.includes('设备列表已刷新'), null, {
        timeout: 10_000,
      });

      // Workflow: check device -> confirm on right -> real queued case -> done.
      await page.locator('.autotest-deviceCard input[type="checkbox"]').check();
      await page.waitForFunction(() => document.body.innerText.includes('已选 1 / 1 台就绪设备'));
      const rightText = await page.locator('.autotest-right').innerText();
      assert.ok(rightText.includes('Fake target'));
      await page.locator('.autotest-runActions .autotest-btnPrimary').click();
      await page.waitForFunction(() => document.body.innerText.includes('已分发'), null, {
        timeout: 5_000,
      });
      await page.waitForFunction(() => document.body.innerText.includes('全部完成'), null, {
        timeout: 25_000,
      });
      await page.locator('.autotest-navItem').filter({ hasText: '测试任务' }).click();
      await page.waitForSelector('.autotest-runCard[data-run-status="completed"]', { timeout: 15_000 });
      const completedRunText = await page.locator('.autotest-runCard').first().innerText();
      assert.ok(completedRunText.includes('快速巡检'));
      assert.ok(completedRunText.includes('已完成'));
      assert.ok(completedRunText.includes('手动触发'));
      assert.ok(completedRunText.includes('通过 1'));
      assert.equal(
        (await page.locator('.autotest-runCard').first().getAttribute('data-run-id')) !== null,
        true,
      );
      await page.screenshot({ path: 'test-results/autotest-tasks-zh.png', fullPage: true });

      // 用例库选定真实用例可下发；长时用例经真实取消路径停止并落库。
      await page.locator('.autotest-navItem').filter({ hasText: '用例库' }).click();
      await page.waitForSelector('.autotest-caseDefItem[data-definition-id]');
      const longCaseItem = page.locator('.autotest-caseDefItem').filter({ hasText: 'E2E 长时任务' });
      await longCaseItem.getByRole('button', { name: /^运行 E2E 长时任务$/ }).click();
      await page.waitForFunction(
        () => {
          const labels = [...document.querySelectorAll('.autotest-activeItem')].map(
            (item) => item.textContent ?? '',
          );
          return labels.length > 0;
        },
        null,
        { timeout: 5_000 },
      );
      await page.locator('.autotest-navItem').filter({ hasText: '设备总览' }).click();
      await page.waitForSelector('.autotest-deviceCard');
      await page.locator('.autotest-deviceCard input[type="checkbox"]').check();
      await page.waitForSelector('.autotest-right .autotest-activeItem');
      await page.locator('.autotest-runActions .autotest-btnDanger').click();
      await page.waitForFunction(() => document.body.innerText.includes('已请求停止'), null, {
        timeout: 5_000,
      });
      await page.locator('.autotest-navItem').filter({ hasText: '测试任务' }).click();
      await page.waitForSelector('.autotest-runCard[data-run-status="cancelled"]', { timeout: 15_000 });

      // Device detail: live MJPEG image, zoom, rotation, lease, controlled actions.
      await page.locator('.autotest-navItem').filter({ hasText: '设备总览' }).click();
      await page.waitForSelector('.autotest-deviceCard');
      blockAutoLease = true;
      blockedLeaseAttempts = 0;
      expectForbidden = true;
      // 次级操作仅在卡片悬停/聚焦时展开，先悬停显示再点击“远程调试”。
      await page.locator('.autotest-deviceCard').first().hover();
      await page.locator('.autotest-cardActions .autotest-btnSmallPrimary').click();
      await page.waitForSelector('img.autotest-stageImg', { timeout: 15_000 });
      await page.waitForFunction(
        () => {
          const image = document.querySelector('img.autotest-stageImg') as HTMLImageElement | null;
          return image !== null && image.complete && image.naturalWidth > 0;
        },
        null,
        { timeout: 20_000 },
      );
      await page.waitForFunction(() => document.body.innerText.includes('静止帧'), null, {
        timeout: 15_000,
      });
      const stageSrc = await page.locator('img.autotest-stageImg').getAttribute('src');
      assert.ok((stageSrc ?? '').includes('/preview/stream?'));
      assert.ok((await page.locator('.autotest-detailTitle').innerText()).includes('Fake target'));
      // 首次自动申请被未授权前台拒绝时，必须给出具体包名与可操作提示；
      // 解锁后由后台退避重试自动拿到租约，不需要用户再点“重新自动申请”。
      await page.waitForFunction(
        () =>
          document.body.innerText.includes('自动申请租约失败，将自动重试') &&
          document.body.innerText.includes('com.example.foreign') &&
          document.body.innerText.includes('allowed_packages'),
        null,
        { timeout: 15_000 },
      );
      await waitUntil(() => blockedLeaseAttempts >= 1, 10_000);
      assert.equal(h.engine.core.leaseManager.activeCount('android-fake-1'), 0);
      // 白名单拦截提示提供一键修复：保存当前终端白名单后立即重试自动租约。
      const quickWhitelist = page.locator('[data-testid="autotest-lease-whitelist-add"]');
      await quickWhitelist.waitFor({ timeout: 10_000 });
      assert.equal(await quickWhitelist.getAttribute('data-package'), 'com.example.foreign');
      await quickWhitelist.click();
      await waitUntil(
        () => runtimeSafetyFor(h.config).isPackageAllowed('android', 'com.example.foreign'),
        10_000,
      );
      assert.equal(runtimeSafetyFor(h.config).isPackageAllowed('android', 'com.example.app'), true);
      const savedPolicy = await h.engine.core.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('safety_policy'),
      );
      const parsedPolicy = JSON.parse(savedPolicy!.value_json) as {
        allow_system_keys: boolean;
        terminals: { android: { whitelist: string[]; blacklist: string[] } };
      };
      assert.ok(parsedPolicy.terminals.android.whitelist.includes('com.example.foreign'));
      assert.ok(parsedPolicy.terminals.android.whitelist.includes('com.example.app'));
      assert.equal(parsedPolicy.allow_system_keys, true);
      blockAutoLease = false;
      // 进入远程调试自动申请独占租约；有租约时状态必须从空闲变为受控中。
      await page.waitForFunction(() => document.body.innerText.includes('本页面持有一个有效租约'), null, {
        timeout: 15_000,
      });
      await page.waitForTimeout(500);
      expectForbidden = false;
      await page.waitForSelector('img.autotest-stageImg.isActionable', { timeout: 15_000 });
      const autoLeaseTitle = await page.locator('.autotest-detailTitle').innerText();
      assert.ok(autoLeaseTitle.includes('受控中'), autoLeaseTitle);
      assert.ok(!autoLeaseTitle.includes('空闲'), autoLeaseTitle);
      assert.equal(await quickWhitelist.count(), 0);
      await waitUntil(() => h.engine.core.leaseManager.activeCount('android-fake-1') > 0, 10_000);
      // DSH 面板的真正滚动容器：根元素独立滚动，不能被宿主裁剪后无法上下滑动。
      // 新布局在 1000px 高视口下已自适应完整显示；缩小视口高度制造溢出，
      // 验证根元素自身仍可滚动而不是被宿主裁剪。
      await page.setViewportSize({ width: 1440, height: 680 });
      await page.waitForTimeout(250);
      const scrollMetrics = await page.evaluate(() => {
        const root = document.querySelector('.autotest-root') as HTMLElement | null;
        if (!root) return null;
        return {
          overflowY: getComputedStyle(root).overflowY,
          scrollHeight: root.scrollHeight,
          clientHeight: root.clientHeight,
        };
      });
      assert.ok(scrollMetrics !== null);
      assert.equal(scrollMetrics!.overflowY, 'auto');
      assert.ok(scrollMetrics!.scrollHeight > scrollMetrics!.clientHeight, JSON.stringify(scrollMetrics));
      await page.locator('.autotest-detailHero').hover();
      await page.mouse.wheel(0, 500);
      await page.waitForTimeout(200);
      const scrolledTop = await page
        .locator('.autotest-root')
        .evaluate((element) => (element as HTMLElement).scrollTop);
      assert.ok(scrolledTop > 0, `root did not scroll: ${scrolledTop}`);
      await page.locator('.autotest-root').evaluate((element) => element.scrollTo(0, 0));
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.waitForTimeout(250);

      // 主动释放：立即撤销租约且不自动重申请，状态恢复空闲；手动可再次申请。
      await page.getByRole('button', { name: '释放租约', exact: true }).click();
      await page.waitForFunction(() => !document.body.innerText.includes('本页面持有一个有效租约'), null, {
        timeout: 10_000,
      });
      await waitUntil(() => h.engine.core.leaseManager.activeCount('android-fake-1') === 0, 10_000);
      await page.waitForTimeout(750);
      assert.equal(await page.locator('.autotest-leaseBox .autotest-okText').count(), 0);
      assert.equal(h.engine.core.leaseManager.activeCount('android-fake-1'), 0);
      await page.waitForFunction(
        () => document.querySelector('.autotest-detailTitle')?.textContent?.includes('空闲'),
        null,
        { timeout: 10_000 },
      );
      await page.getByRole('button', { name: '申请独占租约', exact: true }).click();
      await page.waitForFunction(() => document.body.innerText.includes('本页面持有一个有效租约'), null, {
        timeout: 10_000,
      });
      await page.waitForSelector('img.autotest-stageImg.isActionable', { timeout: 15_000 });
      assert.ok((await page.locator('.autotest-detailTitle').innerText()).includes('受控中'));
      // 界面内租约长期有效：等待超过一个 25s 自动续期周期，剩余 TTL 必须被续回接近 120s。
      const readOwnLeaseSeconds = async (): Promise<number> => {
        const text = await page
          .locator('.autotest-controlPanel .autotest-panelHead .autotest-metaChip')
          .last()
          .innerText();
        const match = /(\d+(?:\.\d+)?)\s*s/.exec(text);
        return match ? Number(match[1]) : Number.NaN;
      };
      const leaseSecondsBeforeRenew = await readOwnLeaseSeconds();
      assert.ok(
        leaseSecondsBeforeRenew > 100 && leaseSecondsBeforeRenew <= 120,
        `unexpected initial TTL ${leaseSecondsBeforeRenew}`,
      );
      await page.waitForTimeout(26_000);
      const leaseSecondsAfterRenew = await readOwnLeaseSeconds();
      assert.ok(
        leaseSecondsAfterRenew > 100,
        `lease was not renewed automatically: ${leaseSecondsBeforeRenew} -> ${leaseSecondsAfterRenew}`,
      );
      assert.ok((await page.locator('.autotest-detailTitle').innerText()).includes('受控中'));
      assert.ok((await page.locator('.autotest-zoomValue').innerText()).includes('100%'));
      await page.getByRole('button', { name: '放大画面' }).click();
      assert.ok((await page.locator('.autotest-zoomValue').innerText()).includes('125%'));
      const zoomedStyle = await page.locator('.autotest-stage').getAttribute('style');
      assert.ok((zoomedStyle ?? '').includes('scale(1.25)'));
      await page.getByRole('button', { name: '向右旋转' }).click();
      const rotatedStyle = await page.locator('.autotest-stage').getAttribute('style');
      assert.ok((rotatedStyle ?? '').includes('rotate(90deg)'));
      await page.getByRole('button', { name: '重置视图' }).click();
      const resetStyle = await page.locator('.autotest-stage').getAttribute('style');
      assert.ok((resetStyle ?? '').includes('scale(1)'));
      assert.ok((resetStyle ?? '').includes('rotate(0deg)'));
      await page.screenshot({ path: 'test-results/autotest-detail-zh.png', fullPage: true });

      // 结构树：真实父子层级缩进、搜索保留祖先路径、折叠展开、选中高亮与复制。
      await page.getByRole('tab', { name: /结构树/ }).click();
      await page.waitForSelector('.autotest-treeRow', { timeout: 10_000 });
      assert.equal(await page.locator('.autotest-treeRow').count(), 4);
      assert.deepEqual(
        await page
          .locator('.autotest-treeRow')
          .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-depth'))),
        ['0', '1', '2', '0'],
      );
      assert.equal(await page.locator('.autotest-treeRow [aria-expanded]').count(), 2);
      assert.equal(await page.locator('.autotest-treeRow').filter({ hasText: '隐藏浮层' }).count(), 0);
      await page
        .locator('.autotest-treeFilters label')
        .filter({ hasText: '隐藏不可见' })
        .locator('input[type="checkbox"]')
        .click();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 5);
      assert.equal(await page.locator('.autotest-treeRow').filter({ hasText: '隐藏浮层' }).count(), 1);
      await page
        .locator('.autotest-treeFilters label')
        .filter({ hasText: '隐藏小像素' })
        .locator('input[type="checkbox"]')
        .click();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 7);
      assert.equal(await page.locator('.autotest-treeRow').filter({ hasText: '小图标' }).count(), 1);
      assert.equal(await page.locator('.autotest-treeRow').filter({ hasText: '越界文件夹' }).count(), 1);
      await page.locator('.autotest-treeSearch').fill('用户名');
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 2);
      assert.equal(await page.locator('.autotest-treeRow[data-matched="true"]').count(), 1);
      assert.ok(
        (await page.locator('.autotest-treeRow[data-matched="true"]').innerText()).includes('用户名'),
      );
      assert.equal(
        await page.locator('.autotest-treeRow[data-matched="true"]').getAttribute('data-depth'),
        '1',
      );
      assert.ok(
        (await page.locator('.autotest-treeRow[data-matched="false"]').innerText()).includes('登录按钮'),
      );
      await page.locator('.autotest-treeSearch').fill('');
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 7);
      // 折叠隐藏后代；再次展开恢复完整层级。
      const rootToggle = page.locator('.autotest-treeRow[data-tree-index="0"] .autotest-treeToggle');
      await rootToggle.click();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 5);
      assert.equal(await page.locator('.autotest-treeRow[data-tree-index="1"]').count(), 0);
      await rootToggle.click();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-treeRow').length === 7);

      await page.locator('.autotest-treeRow[data-tree-index="1"]').click();
      await page.waitForSelector('.autotest-treeRow.isSelected[data-tree-index="1"]');
      await page.waitForSelector('[data-testid="autotest-tree-copy"]');
      const treeSelectedBox = await page.evaluate(() => {
        const image = document.querySelector('img.autotest-stageImg')?.getBoundingClientRect();
        const box = document.querySelector('.autotest-box.isSelected')?.getBoundingClientRect();
        if (!image || !box) return null;
        return {
          x: (box.left - image.left) / image.width,
          y: (box.top - image.top) / image.height,
          w: box.width / image.width,
          h: box.height / image.height,
        };
      });
      assert.ok(treeSelectedBox !== null, 'selected tree node must highlight the preview');
      assert.ok(Math.abs(treeSelectedBox!.x - 8 / 64) < 0.04, JSON.stringify(treeSelectedBox));
      assert.ok(Math.abs(treeSelectedBox!.y - 32 / 96) < 0.04, JSON.stringify(treeSelectedBox));
      assert.ok(Math.abs(treeSelectedBox!.w - 40 / 64) < 0.04, JSON.stringify(treeSelectedBox));
      assert.ok(Math.abs(treeSelectedBox!.h - 16 / 96) < 0.04, JSON.stringify(treeSelectedBox));
      const readClipboard = async (): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
      const treeCopy = page.locator('[data-testid="autotest-tree-copy"]');
      await treeCopy.locator('[data-copy-field="name"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="autotest-tree-copy"] [data-copy-field="name"]')
          ?.classList.contains('isCopied'),
      );
      assert.equal(await readClipboard(), '用户名');
      await treeCopy.locator('[data-copy-field="resource_id"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="autotest-tree-copy"] [data-copy-field="resource_id"]')
          ?.classList.contains('isCopied'),
      );
      assert.equal(await readClipboard(), 'input_user');
      await treeCopy.locator('[data-copy-field="xpath"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="autotest-tree-copy"] [data-copy-field="xpath"]')
          ?.classList.contains('isCopied'),
      );
      assert.equal(await readClipboard(), '/node[1]/node[2]');

      // 界面元素同样可复制文本、Resource ID 与 XPath，并同步结构树选中。
      await page.getByRole('tab', { name: /界面元素/ }).click();
      await page.waitForSelector('.autotest-element', { timeout: 10_000 });
      // 元素方框默认勾选；界面元素列表直接展示可点击/可输入标签。
      assert.equal(await page.getByTestId('autotest-toggle-ref-boxes').isChecked(), true);
      // 操作模式/取色检查/显示元素方框位于预览头部最左侧。
      assert.equal(
        await page.evaluate(
          () =>
            document
              .querySelector('.autotest-viewerSummary')
              ?.firstElementChild?.classList.contains('autotest-modeSwitch') === true,
        ),
        true,
      );
      const loginElement = page.locator('.autotest-element').filter({ hasText: '登录按钮' });
      assert.equal(await loginElement.locator('[data-flag="clickable"]').count(), 1);
      assert.equal(await loginElement.locator('[data-flag="inputable"]').count(), 0);
      const usernameElement = page.locator('.autotest-element').filter({ hasText: '用户名' });
      assert.equal(await usernameElement.locator('[data-flag="inputable"]').count(), 1);
      // 界面元素筛选：可点击、可输入、含标签。
      await page.getByTestId('autotest-element-filter-clickable').check();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.autotest-element').length > 0 &&
          [...document.querySelectorAll('.autotest-element')].every(
            (element) => element.getAttribute('data-clickable') === 'true',
          ),
      );
      await page.getByTestId('autotest-element-filter-inputable').check();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.autotest-element').length > 0 &&
          [...document.querySelectorAll('.autotest-element')].every(
            (element) => element.getAttribute('data-inputable') === 'true',
          ),
      );
      assert.equal(await page.locator('.autotest-element').filter({ hasText: '登录按钮' }).count(), 0);
      await page.getByTestId('autotest-element-filter-has-label').check();
      assert.equal(await page.getByTestId('autotest-element-filter-has-label').isChecked(), true);
      // 取消筛选恢复完整列表，继续后面的选择与复制验证。
      await page.getByTestId('autotest-element-filter-clickable').uncheck();
      await page.getByTestId('autotest-element-filter-inputable').uncheck();
      await page.getByTestId('autotest-element-filter-has-label').uncheck();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-element').length > 0);
      await page.locator('.autotest-element').filter({ hasText: '用户名' }).click();
      await page.waitForSelector('[data-testid="autotest-element-copy"]');
      // 选中界面元素后预览区必须渲染对应位置的高亮方框（不依赖 ref 是否稳定）。
      const selectedHighlight = await page.evaluate(() => {
        const image = document.querySelector('img.autotest-stageImg')?.getBoundingClientRect();
        const box = document
          .querySelector('[data-testid="autotest-selected-element-highlight"]')
          ?.getBoundingClientRect();
        if (!image || !box) return null;
        return {
          x: (box.left - image.left) / image.width,
          y: (box.top - image.top) / image.height,
          w: box.width / image.width,
          h: box.height / image.height,
        };
      });
      assert.ok(selectedHighlight !== null, 'selected element must highlight the preview');
      assert.ok(Math.abs(selectedHighlight!.x - 8 / 64) < 0.04, JSON.stringify(selectedHighlight));
      assert.ok(Math.abs(selectedHighlight!.y - 32 / 96) < 0.04, JSON.stringify(selectedHighlight));
      assert.ok(Math.abs(selectedHighlight!.w - 40 / 64) < 0.04, JSON.stringify(selectedHighlight));
      assert.ok(Math.abs(selectedHighlight!.h - 16 / 96) < 0.04, JSON.stringify(selectedHighlight));
      const elementCopy = page.locator('[data-testid="autotest-element-copy"]');
      // 可复制定位信息位于界面检查模块顶部（元素列表之前）。
      assert.equal(
        await page.evaluate(() => {
          const panel = document.querySelector('.autotest-inspectorPanel');
          const copy = panel?.querySelector('[data-testid="autotest-element-copy"]');
          const list = panel?.querySelector('.autotest-elementList');
          return (
            copy !== null &&
            copy !== undefined &&
            list !== null &&
            list !== undefined &&
            (copy.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
          );
        }),
        true,
      );
      await elementCopy.locator('[data-copy-field="resource_id"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="autotest-element-copy"] [data-copy-field="resource_id"]')
          ?.classList.contains('isCopied'),
      );
      assert.equal(await readClipboard(), 'input_user');
      await elementCopy.locator('[data-copy-field="xpath"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="autotest-element-copy"] [data-copy-field="xpath"]')
          ?.classList.contains('isCopied'),
      );
      assert.equal(await readClipboard(), '/node[1]/node[2]');
      await page.screenshot({ path: 'test-results/autotest-element-copy-zh.png', fullPage: true });
      await page.getByRole('tab', { name: /结构树/ }).click();
      await page.waitForSelector('.autotest-treeRow.isSelected[data-tree-index="1"]');
      await page.screenshot({ path: 'test-results/autotest-tree-zh.png', fullPage: true });

      // 取色/检查模式：点击画面读取颜色、匹配元素与几何层级，且不派发设备动作。
      await page.getByRole('button', { name: '取色/检查' }).click();
      await page.waitForSelector('.autotest-inspectPanel');
      const inspectCallsBefore = h.adapter.actCalls.length;
      const stageBox = await page.locator('img.autotest-stageImg').boundingBox();
      assert.ok(stageBox !== null && stageBox.width > 0 && stageBox.height > 0);
      await page.locator('img.autotest-stageImg').click({
        position: { x: stageBox!.width * (28 / 64), y: stageBox!.height * (18 / 96) },
      });
      await page.waitForSelector('[data-testid="autotest-hierarchy"] li', { timeout: 10_000 });
      const pickedColor = await page.locator('[data-testid="autotest-picked-color"]').innerText();
      assert.ok(/^#[0-9a-f]{6} · rgb\(\d+, \d+, \d+\)$/.test(pickedColor), pickedColor);
      const hierarchyText = await page.locator('[data-testid="autotest-hierarchy"]').innerText();
      assert.ok(hierarchyText.includes('button'));
      assert.ok(hierarchyText.includes('登录按钮'));
      assert.equal(h.adapter.actCalls.length, inspectCallsBefore);
      await page.screenshot({ path: 'test-results/autotest-inspect-zh.png', fullPage: true });
      await page.getByRole('button', { name: '操作模式' }).click();
      await page.waitForSelector('.autotest-inspectPanel', { state: 'detached' });

      assert.ok(
        (await page.locator('.autotest-controlPanel').innerText()).includes('本页面持有一个有效租约'),
      );
      await page.waitForSelector('img.autotest-stageImg.isActionable', { timeout: 10_000 });

      // 操作模式：直接点击预览屏幕即派发真实点按；overlay 不得拦截指针。
      // 夹具画面为 64x96，点击 (28,18) 应映射到采集空间对应坐标。
      const directBox = await page.locator('img.autotest-stageImg').boundingBox();
      assert.ok(directBox !== null && directBox.width > 0 && directBox.height > 0);
      const directClicksBefore = h.adapter.actCalls.filter((call) => call.action === 'click').length;
      await page.locator('img.autotest-stageImg').click({
        position: {
          x: directBox!.width * (28 / 64),
          y: directBox!.height * (18 / 96),
        },
      });
      await waitUntil(
        () => h.adapter.actCalls.filter((call) => call.action === 'click').length > directClicksBefore,
      );
      const directClick = h.adapter.actCalls.filter((call) => call.action === 'click').at(-1)!;
      assert.equal(directClick.target.kind, 'point');
      const directPoint = directClick.target.locator as { type: string; x: number; y: number };
      assert.ok(Math.abs(directPoint.x - 28) <= 1, JSON.stringify(directPoint));
      assert.ok(Math.abs(directPoint.y - 18) <= 1, JSON.stringify(directPoint));
      await page.waitForFunction(() => document.body.innerText.includes('已操作'), null, {
        timeout: 10_000,
      });

      // 同一操作模式下按住拖动映射为真实 swipe；仍受同一租约与门闩约束。
      await page.waitForSelector('img.autotest-stageImg.isActionable', { timeout: 15_000 });
      const dragBox = await page.locator('img.autotest-stageImg').boundingBox();
      assert.ok(dragBox !== null && dragBox.width > 0 && dragBox.height > 0);
      const dragCallsBefore = h.adapter.actCalls.filter((call) => call.action === 'swipe').length;
      await page.mouse.move(dragBox!.x + dragBox!.width * 0.5, dragBox!.y + dragBox!.height * 0.7);
      await page.mouse.down();
      await page.mouse.move(dragBox!.x + dragBox!.width * 0.5, dragBox!.y + dragBox!.height * 0.3, {
        steps: 4,
      });
      await page.mouse.up();
      await waitUntil(
        () => h.adapter.actCalls.filter((call) => call.action === 'swipe').length > dragCallsBefore,
      );
      const directSwipe = h.adapter.actCalls.filter((call) => call.action === 'swipe').at(-1)!;
      const swipeFrom = directSwipe.params.from as { x: number; y: number };
      const swipeTo = directSwipe.params.to as { x: number; y: number };
      assert.ok(swipeFrom.y > swipeTo.y, JSON.stringify(directSwipe.params));
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll('.autotest-keyBtn')].find(
            (candidate) => candidate.textContent?.trim() === 'Enter',
          ) as HTMLButtonElement | undefined;
          return button !== undefined && !button.disabled;
        },
        null,
        { timeout: 15_000 },
      );
      await page.getByRole('tab', { name: /界面元素/ }).click();
      await page.waitForSelector('.autotest-element', { timeout: 10_000 });
      assert.ok((await page.locator('.autotest-element').count()) > 0);
      await page.waitForSelector('.autotest-box', { timeout: 10_000 });
      // 零宽/越界节点即使拿到稳定 ref，也只能只读查看，不能绘制越界框或
      // 作为元素动作落点；先等它成为稳定的实时元素再验证客户端门控。
      const outsideFolder = page.locator('.autotest-element').filter({ hasText: '越界文件夹' });
      await page.waitForFunction(
        () => {
          const folder = [...document.querySelectorAll('.autotest-element')].find((element) =>
            element.textContent?.includes('越界文件夹'),
          );
          return (
            folder !== undefined &&
            (folder.getAttribute('data-element-ref') ?? '').length > 0 &&
            folder.getAttribute('data-readonly') === 'false'
          );
        },
        null,
        { timeout: 15_000 },
      );
      const outsideFolderRef = await outsideFolder.getAttribute('data-element-ref');
      assert.ok(outsideFolderRef !== null && outsideFolderRef.length > 0);
      assert.equal(await page.locator(`.autotest-box[data-element-ref="${outsideFolderRef}"]`).count(), 0);
      const hiddenOverlayRef = await page
        .locator('.autotest-element')
        .filter({ hasText: '隐藏浮层' })
        .getAttribute('data-element-ref');
      if (hiddenOverlayRef !== null && hiddenOverlayRef.length > 0) {
        assert.equal(await page.locator(`.autotest-box[data-element-ref="${hiddenOverlayRef}"]`).count(), 0);
      }
      const overlayBounds = await page.evaluate(() => {
        const img = document.querySelector('img.autotest-stageImg')?.getBoundingClientRect();
        const viewport = document.querySelector('.autotest-viewport');
        if (!img || !viewport) return null;
        return {
          image: { left: img.left, top: img.top, right: img.right, bottom: img.bottom },
          overflow:
            viewport.scrollWidth > viewport.clientWidth + 1 ? viewport.scrollWidth - viewport.clientWidth : 0,
          boxes: [...document.querySelectorAll('.autotest-box')].map((element) => {
            const box = element.getBoundingClientRect();
            return {
              ref: element.getAttribute('data-element-ref') ?? '',
              left: box.left,
              top: box.top,
              right: box.right,
              bottom: box.bottom,
              width: box.width,
              height: box.height,
            };
          }),
        };
      });
      assert.ok(overlayBounds !== null);
      assert.ok(overlayBounds!.boxes.length > 0);
      assert.equal(overlayBounds!.overflow, 0);
      for (const box of overlayBounds!.boxes) {
        assert.ok(box.width > 0 && box.height > 0, JSON.stringify(box));
        assert.ok(
          box.left >= overlayBounds!.image.left - 1 &&
            box.top >= overlayBounds!.image.top - 1 &&
            box.right <= overlayBounds!.image.right + 1 &&
            box.bottom <= overlayBounds!.image.bottom + 1,
          JSON.stringify({ box, image: overlayBounds!.image }),
        );
      }
      await outsideFolder.click();
      assert.equal(await page.getByRole('button', { name: '点击选中元素', exact: true }).isDisabled(), true);
      const noAreaHint = await page
        .locator('[data-testid="autotest-element-actions-disabled-hint"]')
        .innerText();
      assert.ok(noAreaHint.includes('没有可见的可点击区域'), noAreaHint);
      await page.locator('.autotest-element').filter({ hasText: '用户名' }).click();

      await page.getByRole('button', { name: '点击选中元素', exact: true }).click();
      await waitUntil(() => h.adapter.actCalls.some((call) => call.action === 'click'));
      await page.waitForFunction(() => document.body.innerText.includes('已操作'), null, {
        timeout: 10_000,
      });

      await page.locator('.autotest-element').filter({ hasText: '用户名' }).click();
      const secretInput = 'auto-test-secret-xyz';
      const seqBeforeInput = await page
        .locator('.autotest-viewerSummary .autotest-metaChip')
        .filter({ hasText: '序号' })
        .innerText();
      await page.locator('#autotest-input').fill(secretInput);
      const inputButton = page.getByRole('button', { name: '输入到选中元素', exact: true });
      const inputDisabled = await inputButton.isDisabled();
      if (inputDisabled) {
        throw new Error(
          `input button disabled: body=${JSON.stringify((await page.locator('body').innerText()).slice(-1200))}`,
        );
      }
      await inputButton.click();
      try {
        await waitUntil(() =>
          h.adapter.actCalls.some((call) => call.action === 'input' && call.params.text === secretInput),
        );
      } catch (error) {
        throw new Error(
          `input wait failed: calls=${JSON.stringify(
            h.adapter.actCalls.map((call) => ({ action: call.action, params: call.params })),
          )} toast=${JSON.stringify(await page.locator('.autotest-toast').allInnerTexts())} logs=${JSON.stringify(
            (await page.locator('body').innerText()).slice(-1600),
          )} (${String(error)})`,
        );
      }
      await page.getByRole('button', { name: '实时日志', exact: true }).click();
      await page.waitForSelector('.autotest-right.isDrawer .autotest-logList');
      const logText = await page.locator('.autotest-logList').innerText();
      assert.ok(!logText.includes(secretInput));
      assert.ok(!(await page.locator('body').innerText()).includes(secretInput));
      await page
        .locator('.autotest-right.isDrawer .autotest-drawerHead')
        .getByRole('button', { name: '关闭' })
        .click();
      await page.waitForSelector('.autotest-right.isDrawer', { state: 'detached' });

      // 输入动作会改变界面并立即使旧静止帧失效；等新的静止帧重新发布后
      // 再发送按键，避免真实用户也会遇到的 FRAME_STALE 竞态（日志会提示）。
      await page.waitForFunction(
        (previousSeq) => {
          const seqChip = [...document.querySelectorAll('.autotest-viewerSummary .autotest-metaChip')].find(
            (element) => element.textContent?.includes('序号'),
          )?.textContent;
          const tier = document.querySelector('.autotest-tier')?.textContent ?? '';
          return (
            seqChip !== undefined &&
            seqChip !== previousSeq &&
            tier.includes('静止帧') &&
            document.querySelectorAll('.autotest-box').length > 0
          );
        },
        seqBeforeInput,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll('.autotest-keyBtn')].find(
            (candidate) => candidate.textContent?.trim() === 'Enter',
          ) as HTMLButtonElement | undefined;
          return button !== undefined && !button.disabled;
        },
        null,
        { timeout: 10_000 },
      );
      await page
        .locator('.autotest-keyBtn')
        .filter({ hasText: /^Enter$/ })
        .click();
      try {
        await waitUntil(() =>
          h.adapter.actCalls.some((call) => call.action === 'key' && call.params.key === 'enter'),
        );
      } catch (error) {
        throw new Error(
          `key wait failed: calls=${JSON.stringify(
            h.adapter.actCalls.map((call) => ({ action: call.action, params: call.params })),
          )} logs=${JSON.stringify(
            (await page.locator('.autotest-logList').innerText()).slice(-800),
          )} body=${JSON.stringify((await page.locator('body').innerText()).slice(-1000))} (${String(error)})`,
        );
      }

      // 手动上下滑动：经同一租约/ActionService 派发采集坐标 swipe。
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll('.autotest-keyBtn')].find((candidate) =>
            candidate.textContent?.includes('上滑'),
          ) as HTMLButtonElement | undefined;
          return button !== undefined && !button.disabled;
        },
        null,
        { timeout: 15_000 },
      );
      await page.locator('.autotest-keyBtn').filter({ hasText: '上滑' }).click();
      await waitUntil(() =>
        h.adapter.actCalls.some(
          (call) =>
            call.action === 'swipe' &&
            (call.params.from as { y: number }).y > (call.params.to as { y: number }).y,
        ),
      );
      await page.locator('.autotest-keyBtn').filter({ hasText: '下滑' }).click();
      await waitUntil(() =>
        h.adapter.actCalls.some(
          (call) =>
            call.action === 'swipe' &&
            (call.params.from as { y: number }).y < (call.params.to as { y: number }).y,
        ),
      );

      // 视频/游戏式持续整屏运动但界面元素结构稳定：ref 与可执行坐标框应
      // 按元素稳定性重新签发，元素动作可直接派发，不依赖画面静止。
      let volatileText = false;
      const originalMotionCapture = h.adapter.capture.bind(h.adapter);
      let motionCaptureTick = 0;
      // 在每个真实采集前切换高对比度整屏色，保证每个样本 diff 都变化而
      // 不会因偶然亮度接近误发布 static；元素内容只在指定阶段变化。
      h.adapter.capture = async (req, ctx) => {
        motionCaptureTick += 1;
        const color: [number, number, number] = motionCaptureTick % 2 === 0 ? [250, 250, 250] : [0, 0, 0];
        if (volatileText) {
          // 仅提示文本每帧变化，按钮等其余元素主内容不变：验证逐元素只读。
          h.adapter.emitChange({
            nodes: h.adapter.screen.nodes.map((node) =>
              node.node_id === 'n-text'
                ? { ...node, name: `动态提示${motionCaptureTick}`, text: `内容${motionCaptureTick}` }
                : node,
            ),
            color,
          });
        } else {
          h.adapter.emitChange({ color });
        }
        return originalMotionCapture(req, ctx);
      };
      try {
        // 顶部不再显示“稳定元素可执行”提示标签：直接等待可执行实时元素的方框出现。
        await page.waitForFunction(() => document.querySelectorAll('.autotest-box').length > 0, null, {
          timeout: 10_000,
        });
        assert.equal(await page.locator('[data-testid="autotest-live-structure-readonly"]').count(), 0);
        // 等待 UI 已消费到当前实时快照（而不是上一次 static/旧实时视图），
        // 再读取按钮 ref；否则会把刷新延迟误判成移动后 ref 变化。
        let liveRefForMotion = '';
        await waitUntil(() => {
          const runtime = h.engine.core.runtimes.get('android-fake-1')!;
          const ref = runtime.gate.currentExecutableFrame()?.refByNodeId.get('n-button');
          if (runtime.gate.currentStatic() !== null || ref === undefined) return false;
          liveRefForMotion = ref;
          return true;
        });
        await page.waitForFunction(
          (ref) => {
            const element = document.querySelector(`.autotest-element[data-element-ref="${ref}"]`);
            return element?.textContent?.includes('登录按钮') === true;
          },
          liveRefForMotion,
          { timeout: 10_000 },
        );
        // 之前已输入过敏感文本，用户名输入框此时按脱敏规则显示为 [REDACTED]；
        // 选择始终可辨识的登录按钮验证稳定元素动作。
        const motionTarget = page.locator('.autotest-element').filter({ hasText: '登录按钮' });
        await motionTarget.waitFor({ state: 'visible', timeout: 10_000 });
        const motionRefBefore = await motionTarget.getAttribute('data-element-ref');
        assert.ok(motionRefBefore !== null && motionRefBefore.length > 0);
        // 高帧率运动时列表会随预览刷新重渲染；若 Playwright 的可操作性重试遇到
        // DOM 替换，改为在页面内对同一可见按钮派发一次 click，避免测试竞态。
        await motionTarget.click({ timeout: 8_000 }).catch(async () => {
          await page.evaluate(() => {
            const target = [...document.querySelectorAll('.autotest-element')].find((node) =>
              node.textContent?.includes('登录按钮'),
            );
            if (!(target instanceof HTMLElement)) throw new Error('登录按钮 element is not rendered');
            target.click();
          });
        });
        const motionClickButton = page.getByRole('button', { name: '点击选中元素', exact: true });
        assert.equal(await motionClickButton.isDisabled(), false);
        const motionClicksBefore = h.adapter.actCalls.filter((call) => call.action === 'click').length;
        await motionClickButton.click();
        await waitUntil(
          () => h.adapter.actCalls.filter((call) => call.action === 'click').length > motionClicksBefore,
        );
        const motionClick = h.adapter.actCalls.filter((call) => call.action === 'click').at(-1)!;
        assert.equal(motionClick.target.kind, 'point');
        const motionPoint = motionClick.target.locator as { type: string; x: number; y: number };
        assert.ok(Math.abs(motionPoint.x - 28) <= 1, JSON.stringify(motionPoint));
        assert.ok(Math.abs(motionPoint.y - 18) <= 1, JSON.stringify(motionPoint));

        // 主内容不变、位置整体下移右移：登录按钮仍沿用同一 ref（无“只读”标记），
        // 可执行框随当前 bounds 更新，点击动作使用移动后的新坐标。
        h.adapter.emitChange({
          nodes: h.adapter.screen.nodes.map((node) => ({
            ...node,
            bounds: { ...node.bounds, x: node.bounds.x + 4, y: node.bounds.y + 6 },
          })),
        });
        await page.waitForFunction(
          () =>
            [...document.querySelectorAll('.autotest-element')].some(
              (node) => node.textContent?.includes('登录按钮') && node.textContent?.includes('12,14 40×20'),
            ),
          null,
          { timeout: 10_000 },
        );
        const movedLoginText = await page
          .locator('.autotest-element')
          .filter({ hasText: '登录按钮' })
          .innerText();
        assert.ok(!movedLoginText.includes('只读'), movedLoginText);
        const motionRefAfter = await page
          .locator('.autotest-element')
          .filter({ hasText: '登录按钮' })
          .getAttribute('data-element-ref');
        assert.equal(motionRefAfter, motionRefBefore);
        await page.waitForFunction(
          () => {
            const button = [...document.querySelectorAll('button')].find(
              (candidate) => candidate.textContent?.trim() === '点击选中元素',
            ) as HTMLButtonElement | undefined;
            return button !== undefined && !button.disabled;
          },
          null,
          { timeout: 10_000 },
        );
        const movedClicksBefore = h.adapter.actCalls.filter((call) => call.action === 'click').length;
        await motionClickButton.click();
        await waitUntil(
          () => h.adapter.actCalls.filter((call) => call.action === 'click').length > movedClicksBefore,
        );
        const movedClick = h.adapter.actCalls.filter((call) => call.action === 'click').at(-1)!;
        const movedPoint = movedClick.target.locator as { type: string; x: number; y: number };
        assert.ok(Math.abs(movedPoint.x - 32) <= 1, JSON.stringify(movedPoint));
        assert.ok(Math.abs(movedPoint.y - 24) <= 1, JSON.stringify(movedPoint));

        // 仅提示文本每帧变化：该元素不再视为稳定（read-only 属性标记），登录按钮继续可执行。
        volatileText = true;
        await page.waitForFunction(
          () => {
            const node = [...document.querySelectorAll('.autotest-element')].find((item) =>
              item.textContent?.includes('动态提示'),
            );
            return node !== undefined && node.getAttribute('data-readonly') === 'true';
          },
          null,
          { timeout: 10_000 },
        );
        const stableLoginAgain = await page
          .locator('.autotest-element')
          .filter({ hasText: '登录按钮' })
          .innerText();
        assert.ok(!stableLoginAgain.includes('只读'), stableLoginAgain);
        await page.waitForFunction(
          () => {
            const button = [...document.querySelectorAll('button')].find(
              (candidate) => candidate.textContent?.trim() === '点击选中元素',
            ) as HTMLButtonElement | undefined;
            return button !== undefined && !button.disabled;
          },
          null,
          { timeout: 10_000 },
        );
      } finally {
        h.adapter.capture = originalMotionCapture;
      }

      // 租约内手动控制不随帧失效而禁用：阻止新帧发布并让当前静止帧失效后，
      // 上/下滑、Home、返回、按键与坐标点击仍必须真实派发到设备适配器。
      let releaseStaleCapture!: () => void;
      const staleCaptureGate = new Promise<void>((resolve) => {
        releaseStaleCapture = resolve;
      });
      const staleRuntime = h.engine.core.runtimes.get('android-fake-1')!;
      h.adapter.captureDelayGate = staleCaptureGate;
      await page.waitForTimeout(350);
      staleRuntime.gate.invalidateFor('visual_changed');
      try {
        await waitUntil(() => staleRuntime.gate.currentStatic() === null, 5_000);
        await page.waitForSelector('.autotest-previewFoot .autotest-warnText', { timeout: 10_000 });
        const staleFooterText = await page
          .locator('.autotest-previewFoot .autotest-warnText')
          .first()
          .innerText();
        assert.ok(
          !/(awaiting_static|frame_superseded|visual_changed|structure_changed|geometry_changed)/.test(
            staleFooterText,
          ),
          staleFooterText,
        );
        assert.match(staleFooterText, /帧:\s*画面仍在变化/);
        assert.ok(staleRuntime.gate.lastStatic() !== null);
        // 显式失效且已阻止新样本发布时，缺少连续元素稳定证据：元素回到
        // 只读展示，同时可执行坐标框和 ref 必须撤下。
        await page.waitForFunction(
          () =>
            document.querySelectorAll('.autotest-element').length > 0 &&
            document.querySelectorAll('.autotest-box:not(.autotest-selectedBox)').length === 0 &&
            document.querySelector('.autotest-element[data-readonly="true"]') !== null,
          null,
          { timeout: 10_000 },
        );
        await page.waitForSelector('[data-testid="autotest-element-actions-disabled-hint"]');
        assert.equal(await page.locator('.autotest-element').first().getAttribute('data-readonly'), 'true');
        // 只读/元素未稳定时的坐标不得作为“点击选中元素”的动作依据；输入
        // 动作同样禁用，而物理按键/手动坐标点击仍由租约控制保持可用。
        for (const label of ['输入到选中元素', '替换选中元素文本', '点击选中元素']) {
          assert.equal(
            await page.getByRole('button', { name: label, exact: true }).isDisabled(),
            true,
            `${label} should be disabled for read-only preview elements`,
          );
        }
        await page.waitForSelector('img.autotest-stageImg.isActionable', { timeout: 10_000 });
        const staleControls = await page.locator('.autotest-keyBtn').evaluateAll((buttons) =>
          buttons.map((button) => ({
            text: button.textContent?.trim() ?? '',
            disabled: (button as HTMLButtonElement).disabled,
          })),
        );
        for (const label of ['上滑', '下滑', 'Home', '返回', 'Enter']) {
          const control = staleControls.find((button) => button.text.includes(label));
          assert.ok(control !== undefined, `missing control ${label}: ${JSON.stringify(staleControls)}`);
          assert.equal(control!.disabled, false, `stale frame disabled ${label}`);
        }
        const staleActStart = h.adapter.actCalls.length;
        await page.locator('.autotest-keyBtn').filter({ hasText: 'Home' }).click();
        await waitUntil(() => h.adapter.actCalls.slice(staleActStart).some((call) => call.action === 'home'));
        await page.locator('.autotest-keyBtn').filter({ hasText: '返回' }).click();
        await waitUntil(() => h.adapter.actCalls.slice(staleActStart).some((call) => call.action === 'back'));
        await page.locator('.autotest-keyBtn').filter({ hasText: '上滑' }).click();
        await waitUntil(() =>
          h.adapter.actCalls.slice(staleActStart).some((call) => call.action === 'swipe'),
        );
        await page
          .locator('.autotest-keyBtn')
          .filter({ hasText: /^Enter$/ })
          .click();
        await waitUntil(() => h.adapter.actCalls.slice(staleActStart).some((call) => call.action === 'key'));
        const staleClickBox = await page.locator('img.autotest-stageImg').boundingBox();
        assert.ok(staleClickBox !== null && staleClickBox.width > 0 && staleClickBox.height > 0);
        await page.locator('img.autotest-stageImg').click({
          position: { x: staleClickBox!.width * 0.4, y: staleClickBox!.height * 0.4 },
        });
        await waitUntil(() =>
          h.adapter.actCalls.slice(staleActStart).some((call) => call.action === 'click'),
        );
        const staleCalls = h.adapter.actCalls.slice(staleActStart);
        assert.ok(staleCalls.some((call) => call.action === 'swipe' && call.frame_independent === true));
        assert.ok(staleCalls.every((call) => call.frame_independent === true));
        assert.ok(staleCalls.every((call) => call.expected_geometry_digest === ''));
        assert.equal(staleRuntime.gate.currentStatic(), null);
        await page.screenshot({
          path: 'test-results/autotest-stale-frame-controls-zh.png',
          fullPage: true,
        });
      } finally {
        h.adapter.captureDelayGate = null;
        releaseStaleCapture();
      }
      await waitUntil(() => staleRuntime.gate.currentStatic() !== null, 15_000);
      await page.waitForSelector('.autotest-previewFoot .autotest-warnText', {
        state: 'detached',
        timeout: 15_000,
      });

      // 设备终端：仅在持有租约时经 adb -s serial shell 执行，结果渲染到终端面板。
      await page.getByRole('tab', { name: /设备终端/ }).click();
      await page.waitForSelector('.autotest-terminalPanel');
      await page.locator('#autotest-terminal-command').fill('getprop ro.product.model');
      await page
        .locator('.autotest-terminalPanel')
        .getByRole('button', { name: '执行', exact: true })
        .click();
      try {
        await page.waitForSelector('.autotest-terminalEntry .autotest-terminalPre', { timeout: 10_000 });
      } catch (error) {
        throw new Error(
          `terminal output wait failed: entries=${JSON.stringify(
            await page.locator('.autotest-terminalOutput').innerText(),
          )} spawned=${JSON.stringify(spawnedProcesses)} logs=${JSON.stringify(
            (await page.locator('.autotest-logList').innerText()).slice(-1200),
          )} lease=${JSON.stringify(await page.locator('.autotest-controlPanel').innerText()).slice(
            0,
            800,
          )} (${String(error)})`,
        );
      }
      assert.ok((await page.locator('.autotest-terminalPre').first().innerText()).includes('Pixel-E2E'));
      assert.ok(
        spawnedProcesses.some(
          (entry) =>
            JSON.stringify(entry.args) ===
            JSON.stringify(['-s', 'E2E-SERIAL-1', 'shell', 'getprop ro.product.model']),
        ),
        JSON.stringify(spawnedProcesses),
      );

      // 设备信息：电量与性能来自真实指标环，未伪造数据；窗口切换重新查询只读聚合。
      await page.getByRole('tab', { name: /设备信息/ }).click();
      await page.waitForSelector('[data-testid="autotest-battery-card"]');
      await page.waitForFunction(
        () => {
          const text = (selector: string): string => document.querySelector(selector)?.textContent ?? '';
          return (
            text('[data-testid="autotest-battery-value"]').includes('87%') &&
            text('[data-perf-metric="cpu"] .autotest-perfValue').includes('3.5%') &&
            text('[data-perf-metric="memory"] .autotest-perfValue').includes('32 MB')
          );
        },
        null,
        { timeout: 15_000 },
      );
      const infoText = await page.locator('.autotest-infoPanel').innerText();
      assert.ok(infoText.includes('电池电量'));
      assert.ok(infoText.includes('应用 CPU'));
      assert.ok(infoText.includes('应用内存'));
      assert.ok(infoText.includes('动作统计'));
      assert.ok(infoText.includes('队列与在途'));
      // 性能窗口必须提供 30 分钟、1 小时、12 小时、24 小时，并按选择实时重查。
      for (const [windowMs, label] of [
        ['1800000', '30 分钟'],
        ['3600000', '1 小时'],
        ['43200000', '12 小时'],
        ['86400000', '24 小时'],
      ] as const) {
        const button = page.locator(`[data-perf-window="${windowMs}"]`);
        assert.equal(await button.count(), 1, `missing performance window ${label}`);
        assert.ok((await button.innerText()).includes(label));
      }
      await page.locator('[data-perf-window="86400000"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-perf-window="86400000"]')?.classList.contains('isActive') === true &&
          document
            .querySelector('[data-perf-metric="cpu"] .autotest-perfValue')
            ?.textContent?.includes('3.5%') === true,
        null,
        { timeout: 10_000 },
      );
      // 过滤按钮带有 .16s 颜色过渡；等过渡结束再读取最终计算色，避免把
      // 过渡中间帧误判为最终对比度。
      await page.waitForTimeout(250);
      // 选中时间后必须始终能读到按钮文字：曾经通用激活态的白字被后置的
      // 浅色筛选背景覆盖，浅色主题下选中的时间按钮看起来是空白。
      const activeWindowStyle = await page.evaluate(() => {
        const element = document.querySelector('[data-perf-window="86400000"]');
        if (!(element instanceof HTMLElement)) return null;
        const style = getComputedStyle(element);
        return {
          text: element.textContent ?? '',
          color: style.color,
          backgroundColor: style.backgroundColor,
        };
      });
      assert.ok(activeWindowStyle !== null);
      assert.ok(activeWindowStyle!.text.includes('24 小时'), activeWindowStyle!.text);
      const activeWindowContrast = contrastRatio(
        activeWindowStyle!.color,
        activeWindowStyle!.backgroundColor,
      );
      assert.ok(
        activeWindowContrast !== null && activeWindowContrast >= 4.5,
        `active performance window has unreadable colors: ${JSON.stringify({ ...activeWindowStyle, activeWindowContrast })}`,
      );
      await page.locator('[data-perf-window="1800000"]').click();
      await page.waitForFunction(
        () => document.querySelector('[data-perf-window="1800000"]')?.classList.contains('isActive') === true,
      );
      await page.locator('[data-perf-window="300000"]').click();
      await page.waitForFunction(() =>
        document.querySelector('[data-perf-window="300000"]')?.classList.contains('isActive'),
      );
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-perf-metric="cpu"] .autotest-perfValue')
            ?.textContent?.includes('3.5%'),
        null,
        { timeout: 10_000 },
      );
      // 性能图：CPU/内存/电量/帧率四张 SVG 折线图必须由指标环真实样本绘制，
      // 空序列显示空态；同一组序列还可经 CSV/JSON 本地下载导出。
      for (const chart of ['cpu', 'memory', 'battery', 'frame_rate']) {
        await page.waitForSelector(
          `[data-testid="autotest-chart-${chart}-line"], [data-testid="autotest-chart-${chart}-dot"]`,
          { state: 'attached', timeout: 15_000 },
        );
      }
      const chartsText = await page.locator('[data-testid="autotest-performance-charts"]').innerText();
      for (const title of ['应用 CPU', '应用内存', '电池电量', '采集帧率']) {
        assert.ok(chartsText.includes(title), `missing chart ${title}: ${chartsText}`);
      }
      // 图表放大：默认卡片已明显大于旧版紧凑尺寸，且单图可展开为全宽大图。
      const cpuCard = page.locator('[data-perf-chart="cpu"]');
      const cpuBefore = await cpuCard.boundingBox();
      assert.ok(cpuBefore !== null, 'CPU chart card missing');
      assert.ok(cpuBefore!.height >= 170, `CPU chart too small: ${cpuBefore!.height}`);
      await page.locator('[data-testid="autotest-chart-expand-cpu"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-perf-chart="cpu"]')?.classList.contains('isExpanded') === true &&
          document
            .querySelector('[data-testid="autotest-chart-expand-cpu"]')
            ?.getAttribute('aria-expanded') === 'true',
        null,
        { timeout: 5_000 },
      );
      const cpuExpanded = await cpuCard.boundingBox();
      assert.ok(
        cpuExpanded !== null && cpuExpanded!.height > cpuBefore!.height + 30,
        `chart did not grow: ${JSON.stringify({ cpuBefore, cpuExpanded })}`,
      );
      const expandedViewBox = await page
        .locator('[data-testid="autotest-chart-cpu"]')
        .getAttribute('viewBox');
      assert.equal(expandedViewBox, '0 0 900 360');
      await page.locator('[data-testid="autotest-chart-expand-cpu"]').click();
      await page.waitForFunction(
        () => document.querySelector('[data-perf-chart="cpu"]')?.classList.contains('isExpanded') === false,
        null,
        { timeout: 5_000 },
      );
      const [csvDownload] = await Promise.all([
        page.waitForEvent('download', { timeout: 10_000 }),
        page.locator('[data-testid="autotest-export-csv"]').click(),
      ]);
      assert.match(csvDownload.suggestedFilename(), /^autotest-performance-android-fake-1-\d{8}-\d{6}\.csv$/);
      const csvPath = await csvDownload.path();
      assert.ok(csvPath !== null);
      const csvText = readFileSync(csvPath!, 'utf8');
      assert.ok(csvText.includes('target_id,metric,label,unit,timestamp_ms,time_iso,value'));
      for (const metricName of ['app.cpu_pct', 'app.mem_bytes', 'battery_pct', 'frame.rate_hz']) {
        assert.ok(csvText.includes(metricName), `CSV missing ${metricName}`);
      }
      assert.ok(csvText.includes('"battery_pct","Battery","pct"'));
      assert.ok(/,"app\.cpu_pct",.*,3\.5\r?\n/.test(csvText), csvText.slice(0, 600));
      const [jsonDownload] = await Promise.all([
        page.waitForEvent('download', { timeout: 10_000 }),
        page.locator('[data-testid="autotest-export-json"]').click(),
      ]);
      assert.match(
        jsonDownload.suggestedFilename(),
        /^autotest-performance-android-fake-1-\d{8}-\d{6}\.json$/,
      );
      const jsonPath = await jsonDownload.path();
      assert.ok(jsonPath !== null);
      const exportedJson = JSON.parse(readFileSync(jsonPath!, 'utf8')) as {
        target_id: string;
        series: Array<{ name: string; points: Array<{ value: number }> }>;
      };
      assert.equal(exportedJson.target_id, 'android-fake-1');
      for (const metricName of ['app.cpu_pct', 'app.mem_bytes', 'battery_pct', 'frame.rate_hz']) {
        assert.ok(
          exportedJson.series.some((entry) => entry.name === metricName),
          `JSON missing ${metricName}`,
        );
      }
      assert.ok(
        exportedJson.series
          .find((entry) => entry.name === 'battery_pct')!
          .points.every((point) => point.value === 87),
      );
      await page.screenshot({ path: 'test-results/autotest-device-info-zh.png', fullPage: true });

      // Projection overlay reuses the live stream and its reading controls.
      await page.getByRole('button', { name: '投屏', exact: true }).click();
      await page.waitForSelector('.autotest-mirrorBox', { timeout: 5_000 });
      await page.waitForFunction(
        () => {
          const image = document.querySelector('.autotest-mirrorImg') as HTMLImageElement | null;
          return image !== null && image.complete && image.naturalWidth > 0;
        },
        null,
        { timeout: 15_000 },
      );
      await page.getByRole('button', { name: '关闭投屏' }).click();
      await page.waitForSelector('.autotest-mirrorBox', { state: 'detached', timeout: 5_000 });

      // 退出远程调试：未主动释放的托管租约必须自动归还，控制附件解除，总览立即恢复空闲。
      assert.ok((await page.locator('.autotest-detailTitle').innerText()).includes('受控中'));
      assert.ok(h.engine.core.leaseManager.activeCount('android-fake-1') > 0);
      await page.getByRole('button', { name: /返回设备总览/ }).click();
      await page.waitForSelector('.autotest-deviceCard');
      await waitUntil(() => h.engine.core.leaseManager.activeCount('android-fake-1') === 0, 10_000);
      await page.waitForFunction(
        () => {
          const card = document.querySelector('.autotest-deviceCard');
          return card !== null && card.textContent?.includes('空闲') === true;
        },
        null,
        { timeout: 10_000 },
      );

      // 远程连接：输入 host:port，经 ADB connect 后刷新目标且同一设备仍只展示一次。
      await page.getByRole('button', { name: /远程连接/ }).click();
      await page.waitForSelector('.autotest-remoteBox');
      await page.locator('#autotest-remote-endpoint').fill('192.168.1.50:5555');
      await page.locator('.autotest-remoteBox').getByRole('button', { name: '连接', exact: true }).click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('.autotest-remoteBox')
            ?.textContent?.includes('远程设备 192.168.1.50:5555 已连接'),
        null,
        { timeout: 10_000 },
      );
      assert.ok(
        spawnedProcesses.some(
          (entry) => JSON.stringify(entry.args) === JSON.stringify(['connect', '192.168.1.50:5555']),
        ),
        JSON.stringify(spawnedProcesses),
      );
      await page.waitForFunction(() => document.querySelectorAll('.autotest-deviceCard').length === 1, null, {
        timeout: 10_000,
      });
      assert.equal(await page.locator('.autotest-deviceCard').count(), 1);
      await page.locator('.autotest-remoteBox .autotest-mirrorHead button').click();
      await page.waitForSelector('.autotest-remoteBox', { state: 'detached' });

      // 元素记忆：新增、查看、编辑（含 key 重命名）、二次确认删除。
      await page.locator('.autotest-navItem').filter({ hasText: '元素记忆' }).click();
      await page.waitForSelector('.autotest-memoryPanel');
      await page.getByRole('button', { name: /新增记忆/ }).click();
      await page.waitForSelector('.autotest-memoryEditor');
      await page.locator('#autotest-memory-key').fill('login_submit');
      await page.locator('#autotest-memory-role').fill('button');
      await page.locator('#autotest-memory-label').fill('登录');
      await page.locator('#autotest-memory-app').fill('com.example.app');
      await page.locator('#autotest-memory-page').fill('Login');
      await page.locator('.autotest-candidateRow input[aria-label="定位值"]').fill('btn_login');
      await page.getByRole('button', { name: '保存记忆', exact: true }).click();
      await page.waitForSelector('.autotest-memoryItem[data-memory-key="login_submit"]', { timeout: 10_000 });
      assert.ok((await page.locator('.autotest-memoryItem').innerText()).includes('登录'));
      assert.ok((await page.locator('.autotest-memoryItem').innerText()).includes('id:btn_login'));
      await page
        .locator('.autotest-memoryItem[data-memory-key="login_submit"]')
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await page.waitForSelector('.autotest-memoryEditor');
      await page.locator('#autotest-memory-key').fill('login_submit_v2');
      await page.locator('#autotest-memory-label').fill('提交登录');
      await page.getByRole('button', { name: '保存记忆', exact: true }).click();
      await page.waitForSelector('.autotest-memoryItem[data-memory-key="login_submit_v2"]', {
        timeout: 10_000,
      });
      assert.equal(await page.locator('.autotest-memoryItem[data-memory-key="login_submit"]').count(), 0);
      assert.ok((await page.locator('.autotest-memoryItem').innerText()).includes('提交登录'));
      // Other callers (Agent/MCP) hitting the same memory must appear without a
      // manual refresh, including hits and the previously invisible last-used time.
      const memoryContextHash = await page
        .locator('.autotest-memoryItem[data-memory-key="login_submit_v2"]')
        .getAttribute('data-context-hash');
      assert.ok(memoryContextHash !== null);
      await h.engine.memory.touch('login_submit_v2', memoryContextHash!);
      await page.waitForFunction(
        () =>
          document
            .querySelector('.autotest-memoryItem[data-memory-key="login_submit_v2"]')
            ?.textContent?.includes('命中次数: 1') === true &&
          document
            .querySelector('.autotest-memoryItem[data-memory-key="login_submit_v2"]')
            ?.textContent?.includes('最近使用:') === true,
        null,
        { timeout: 12_000 },
      );
      // 单个记忆导出：真实下载 CSV，包含当前生效的已脱敏记忆数据与命中计数。
      const memoryDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-memories"]').first().selectOption('csv');
      const memoryCsv = readFileSync((await (await memoryDownload).path())!, 'utf8');
      assert.ok(memoryCsv.includes('login_submit_v2'));
      assert.ok(memoryCsv.includes('提交登录'));
      assert.ok(memoryCsv.includes('"1"') || memoryCsv.includes(',1,'));
      const memoryHtmlDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-memories"]').first().selectOption('html');
      const memoryHtml = readFileSync((await (await memoryHtmlDownload).path())!, 'utf8');
      assert.ok(memoryHtml.includes('table-layout:fixed'));
      assert.ok(memoryHtml.includes('<colgroup>'));
      assert.ok(memoryHtml.includes('login_submit_v2'));
      assert.ok(!memoryHtml.includes('<script'));
      await page
        .locator('.autotest-memoryItem[data-memory-key="login_submit_v2"]')
        .getByRole('button', { name: '删除', exact: true })
        .click();
      await page
        .locator('.autotest-memoryItem[data-memory-key="login_submit_v2"]')
        .getByRole('button', { name: '确认删除', exact: true })
        .click();
      await page.waitForFunction(() => document.querySelectorAll('.autotest-memoryItem').length === 0, null, {
        timeout: 10_000,
      });
      assert.ok((await page.locator('.autotest-memoryPanel').innerText()).includes('该设备还没有元素记忆'));

      // Reports: real cases chart -> standalone evidence detail -> timeline images/logs -> overview.
      await page.locator('.autotest-navItem').filter({ hasText: '报告中心' }).click();
      await page.waitForSelector('.autotest-chart', { timeout: 10_000 });
      const chartPanelText = await page.locator('.autotest-chartPanel').innerText();
      assert.ok(chartPanelText.includes('100%'));
      // 批量报告导出与单个 HTML 分享（无文件分享能力时降级为下载同一份离线 HTML）。
      const reportsDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-reports-batch"]').selectOption('json');
      const reportsFetch = JSON.parse(readFileSync((await (await reportsDownload).path())!, 'utf8')) as {
        generator: string;
        tables: Array<{
          title: string;
          columns: Array<{ key: string }>;
          rows: Array<Record<string, unknown>>;
        }>;
      };
      assert.equal(reportsFetch.generator, 'dsh-autotest');
      assert.ok((reportsFetch.tables[0]?.rows.length ?? 0) >= 1);
      assert.ok(reportsFetch.tables.some((table) => table.title.includes('步骤')));
      assert.ok(reportsFetch.tables.some((table) => table.title.includes('证据详情')));
      assert.ok(reportsFetch.tables.some((table) => table.title.includes('证据附件')));
      const reportTitles = reportsFetch.tables.flatMap((table) => table.columns.map((column) => column.key));
      assert.ok(reportTitles.includes('evidence_count'));
      assert.ok(!reportTitles.includes('assertions'));
      assert.ok(!reportTitles.includes('metrics'));
      const shareDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-reports"]').first().selectOption('share');
      const sharedHtml = readFileSync((await (await shareDownload).path())!, 'utf8');
      assert.ok(sharedHtml.includes('<!doctype html>'));
      assert.ok(sharedHtml.includes('dsh-autotest'));
      assert.ok(!sharedHtml.includes('<script'));
      assert.ok(sharedHtml.includes('证据详情'));
      assert.ok(sharedHtml.includes('证据附件'));
      const simpleDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-reports"]').first().selectOption('simple:json');
      const simple = JSON.parse(readFileSync((await (await simpleDownload).path())!, 'utf8')) as {
        title: string;
        tables: Array<{ columns: Array<{ key: string }>; rows: unknown[] }>;
      };
      assert.equal(simple.tables.length, 1);
      assert.ok(simple.title.includes('简版报告'));
      assert.ok(simple.tables[0]!.rows.length >= 1);
      assert.ok(!simple.tables[0]!.columns.some((column) => column.key === 'evidence_count'));
      assert.ok((await (await simpleDownload).suggestedFilename()).includes('-simple-'));
      await page.waitForFunction(() => document.body.innerText.includes('Explorer 证据用例'), null, {
        timeout: 10_000,
      });
      // 报告列表不再内嵌证据；明确提示并点击进入独立详情页。
      assert.ok((await page.locator('.autotest-casePanel').innerText()).includes('独立证据详情页'));
      await page.screenshot({ path: 'test-results/autotest-reports-zh.png', fullPage: true });
      await page.locator('.autotest-caseItem').filter({ hasText: 'Explorer 证据用例' }).click();
      await page.waitForSelector('[data-testid="autotest-evidence-page"]', { timeout: 15_000 });
      await page.waitForSelector('[data-testid="autotest-evidence-timeline"]', { timeout: 15_000 });
      const evidenceHeroText = await page.locator('.autotest-evidenceHero').innerText();
      assert.ok(evidenceHeroText.includes('Explorer 证据用例'));
      assert.ok(evidenceHeroText.includes('android-fake-1'));
      assert.ok(evidenceHeroText.includes('证据完整'));
      assert.ok(evidenceHeroText.includes('通过'));
      assert.equal(await page.locator('.autotest-kpis').count(), 0, '独立详情隐藏无关全局 KPI');
      assert.equal(await page.locator('.autotest-right').count(), 0, '独立详情不保留全局右栏');
      // 时间线包含每一步截图与执行日志，默认自动预览第一张截图。
      const timelineImageCount = await page
        .locator('.autotest-timelineItem[data-timeline-kind="image"]')
        .count();
      const timelineLogCount = await page.locator('.autotest-timelineItem[data-timeline-kind="log"]').count();
      assert.ok(timelineImageCount >= 1, `timeline images=${timelineImageCount}`);
      assert.ok(timelineLogCount >= 2, `timeline logs=${timelineLogCount}`);
      const timelineText = await page.locator('[data-testid="autotest-evidence-timeline"]').innerText();
      assert.ok(timelineText.includes('assert'));
      assert.ok(timelineText.includes('steps/001_before.jpg'));
      assert.ok(timelineText.includes('执行前截图 → 执行步骤 → 执行后截图'));
      assert.ok(timelineText.includes('步骤 1'));
      assert.ok(timelineText.includes('步骤 2'));
      // 每一步必须严格按“步骤前截图 → 执行步骤 → 步骤后截图”展示，不能被附件或
      // 时间戳顺序打乱；两个断言步骤分别验证后，运行级附件在其后。
      const timelineOrder = await page
        .locator('[data-testid="autotest-evidence-timeline"] .autotest-timelineItem')
        .evaluateAll((items) =>
          items.map((item) => ({
            step: item.getAttribute('data-timeline-step') ?? '',
            phase: item.getAttribute('data-timeline-phase') ?? '',
          })),
        );
      assert.deepEqual(
        timelineOrder.filter((item) => item.step === '1').map((item) => item.phase),
        ['before', 'step', 'after'],
      );
      assert.deepEqual(
        timelineOrder.filter((item) => item.step === '2').map((item) => item.phase),
        ['before', 'step', 'after'],
      );
      const stepOneStart = timelineOrder.findIndex((item) => item.step === '1');
      const stepTwoStart = timelineOrder.findIndex((item) => item.step === '2');
      assert.ok(stepOneStart >= 0 && stepTwoStart > stepOneStart);
      assert.ok(timelineOrder.slice(stepTwoStart).some((item) => item.step === 'run'));
      await page.waitForSelector('.autotest-evidenceArtifactView img.autotest-artifactImage', {
        timeout: 10_000,
      });
      await page.screenshot({
        path: 'test-results/autotest-evidence-timeline-zh.png',
        fullPage: true,
      });
      // 筛选图片：只剩图片条目，查看器显示真实截图并可打开原始尺寸。
      await page
        .locator('.autotest-timelineToolbar .autotest-filterChip')
        .filter({ hasText: '图片' })
        .click();
      await page.waitForFunction(
        (expected) => document.querySelectorAll('.autotest-timelineItem').length === expected,
        timelineImageCount,
      );
      assert.equal(await page.locator('.autotest-timelineItem[data-timeline-kind="log"]').count(), 0);
      await page.locator('.autotest-evidenceArtifactView img.autotest-artifactImage').click();
      await page.waitForSelector('.autotest-lightbox');
      await page.locator('.autotest-lightboxClose').click();
      await page.waitForSelector('.autotest-lightbox', { state: 'detached' });
      // 筛选日志：点击步骤执行日志查看结构化详情，再点击 report.json 查看原文。
      await page
        .locator('.autotest-timelineToolbar .autotest-filterChip')
        .filter({ hasText: '日志' })
        .click();
      await page.waitForFunction(
        (expected) => document.querySelectorAll('.autotest-timelineItem').length === expected,
        timelineLogCount,
      );
      await page.locator('.autotest-timelineItem').filter({ hasText: '步骤 1' }).first().click();
      await page.waitForSelector('[data-testid="autotest-step-detail"]', { timeout: 10_000 });
      assert.ok((await page.locator('[data-testid="autotest-step-detail"]').innerText()).includes('assert'));
      await page.locator('.autotest-timelineItem').filter({ hasText: 'report.json' }).click();
      await page.waitForSelector('.autotest-evidenceArtifactView .autotest-pre', { timeout: 10_000 });
      assert.ok((await page.locator('.autotest-evidenceArtifactView .autotest-pre').innerText()).length > 10);
      assert.ok(
        !(await page.locator('.autotest-evidenceArtifactView .autotest-pre').innerText()).includes(
          '[REDACTED]',
        ),
      );
      // 概览页保留步骤表、动作链、完整性与全部附件入口。
      await page.getByRole('tab', { name: '概览与步骤' }).click();
      await page.waitForSelector('[data-testid="autotest-evidence-overview"]');
      await page.waitForSelector('.autotest-stepsTable tbody tr');
      assert.equal(await page.locator('.autotest-stepsTable tbody tr').count(), 2);
      assert.ok((await page.locator('.autotest-evidenceOverview').innerText()).includes('assert'));
      assert.ok((await page.locator('.autotest-evidenceOverview').innerText()).includes('通过'));
      await page.screenshot({
        path: 'test-results/autotest-evidence-overview-zh.png',
        fullPage: true,
      });
      await page.waitForSelector('.autotest-artifactItem', { timeout: 10_000 });
      await page.locator('.autotest-artifactItem').filter({ hasText: 'report.json' }).click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('.autotest-evidenceArtifactView .autotest-pre')
            ?.textContent?.includes('assert') === true,
        null,
        { timeout: 10_000 },
      );
      await page.getByRole('button', { name: /返回报告中心/ }).click();
      await page.waitForSelector('.autotest-casePanel', { timeout: 10_000 });
      const kpisAfterCase = await page.locator('.autotest-kpis').innerText();
      assert.ok(kpisAfterCase.includes('100%'));

      // 叠加证据：打开含点击/滑动的用例，操作前截图应绘制服务端给出的落点/路径。
      await page.locator('.autotest-caseItem').filter({ hasText: 'Explorer 叠加证据用例' }).click();
      await page.waitForSelector('[data-testid="autotest-evidence-page"]', { timeout: 15_000 });
      await page.waitForSelector('[data-testid="autotest-evidence-timeline"]', { timeout: 15_000 });
      await page
        .locator('.autotest-timelineItem[data-timeline-step="2"][data-timeline-phase="before"]')
        .click();
      await page.waitForSelector('[data-testid="autotest-action-overlay"]', { timeout: 10_000 });
      const clickLegend = await page.locator('[data-testid="autotest-action-overlay"]').innerText();
      assert.ok(clickLegend.includes('点击位置：(28, 18)'), `click legend=${clickLegend}`);
      assert.equal(await page.locator('.autotest-evidenceImageStage .autotest-actionOverlay').count(), 1);
      const clickGeometry = await page.locator('.autotest-evidenceImageStage').evaluate((stage) => {
        const svg = stage.querySelector('svg.autotest-actionOverlay');
        const img = stage.querySelector('img.autotest-artifactImage');
        if (!svg || !img) return null;
        const sr = svg.getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        return {
          viewBox: svg.getAttribute('viewBox'),
          circles: [...svg.querySelectorAll('circle')].map((circle) => ({
            cx: Number(circle.getAttribute('cx')),
            cy: Number(circle.getAttribute('cy')),
          })),
          svgRect: { x: sr.x, y: sr.y, width: sr.width, height: sr.height },
          imgRect: { x: ir.x, y: ir.y, width: ir.width, height: ir.height },
        };
      });
      assert.ok(clickGeometry !== null);
      assert.equal(clickGeometry.viewBox, '0 0 64 96');
      assert.ok(clickGeometry.circles.some((circle) => circle.cx === 28 && circle.cy === 18));
      // 叠加 SVG 必须与截图的展示边界完全重合，否则标记会偏离真实点击点。
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        assert.ok(
          Math.abs(clickGeometry.svgRect[key] - clickGeometry.imgRect[key]) < 0.5,
          `overlay rect ${key}: svg=${clickGeometry.svgRect[key]} img=${clickGeometry.imgRect[key]}`,
        );
      }
      await page.locator('.autotest-evidenceArtifactView img.autotest-artifactImage').click();
      await page.waitForSelector('.autotest-lightbox');
      assert.equal(await page.locator('.autotest-lightbox .autotest-actionOverlay').count(), 1);
      await page.locator('.autotest-lightboxClose').click();
      await page.waitForSelector('.autotest-lightbox', { state: 'detached' });
      // 滑动步骤：显示起点、终点与时长，并按实际多点轨迹绘制折线与采样点。
      await page
        .locator('.autotest-timelineItem[data-timeline-step="3"][data-timeline-phase="before"]')
        .click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="autotest-action-overlay"]')
            ?.textContent?.includes('滑动路径') === true,
        null,
        { timeout: 10_000 },
      );
      const swipeLegend = await page.locator('[data-testid="autotest-action-overlay"]').innerText();
      assert.ok(
        swipeLegend.includes('滑动路径：(10, 20) → (50, 70) · 200 ms'),
        `swipe legend=${swipeLegend}`,
      );
      const swipeGeometry = await page
        .locator('.autotest-evidenceImageStage .autotest-actionOverlay')
        .evaluate((svg) => ({
          polylines: [...svg.querySelectorAll('polyline')].map(
            (polyline) => polyline.getAttribute('points') ?? '',
          ),
          circles: [...svg.querySelectorAll('circle')].map((circle) => ({
            cx: Number(circle.getAttribute('cx')),
            cy: Number(circle.getAttribute('cy')),
          })),
          arrow: svg.querySelector('polygon')?.getAttribute('points') ?? '',
        }));
      assert.ok(swipeGeometry.polylines.length >= 1);
      assert.ok(
        swipeGeometry.polylines.every((points) => points === '10,20 20,25 35,45 50,70'),
        `polylines=${JSON.stringify(swipeGeometry.polylines)}`,
      );
      for (const point of [
        { x: 10, y: 20 },
        { x: 20, y: 25 },
        { x: 35, y: 45 },
      ]) {
        assert.ok(
          swipeGeometry.circles.some((circle) => circle.cx === point.x && circle.cy === point.y),
          `missing circle ${JSON.stringify(point)} circles=${JSON.stringify(swipeGeometry.circles)}`,
        );
      }
      assert.ok(swipeGeometry.arrow.startsWith('50,70'));
      // 操作后截图不得显示上一动作的叠加层。
      await page
        .locator('.autotest-timelineItem[data-timeline-step="3"][data-timeline-phase="after"]')
        .click();
      await page.waitForFunction(
        () =>
          document.querySelector('.autotest-evidenceArtifactView img.autotest-artifactImage') !== null &&
          document.querySelector('[data-testid="autotest-action-overlay"]') === null &&
          document.querySelector('.autotest-evidenceImageStage .autotest-actionOverlay') === null,
        null,
        { timeout: 10_000 },
      );
      await page.getByRole('button', { name: /返回报告中心/ }).click();
      await page.waitForSelector('.autotest-casePanel', { timeout: 10_000 });

      // Schedules: no mock/seed records. Create -> edit -> enable -> run -> delete
      // all go through the Host-persisted API and survive navigation.
      await page.locator('.autotest-navItem').filter({ hasText: '定时计划' }).click();
      await page.waitForFunction(() => document.body.innerText.includes('暂无定时计划'), null, {
        timeout: 10_000,
      });
      expect(await page.locator('.autotest-scheduleCard').count()).toBe(0);
      await page.locator('[data-testid="autotest-schedule-add"]').click();
      await page.waitForSelector('[data-testid="autotest-schedule-editor"]');
      await page.locator('#autotest-schedule-name').fill('E2E 定时巡检');
      try {
        await page.locator('#autotest-schedule-description').fill('E2E 新建的真实计划', {
          timeout: 5_000,
        });
      } catch (error) {
        const editorDebug = await page.evaluate(() => {
          const input = document.querySelector('#autotest-schedule-description') as HTMLInputElement | null;
          const rect = input?.getBoundingClientRect();
          return {
            editorCount: document.querySelectorAll('[data-testid="autotest-schedule-editor"]').length,
            inputPresent: input !== null,
            inputRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
            inputDisabled: input?.disabled ?? null,
            inputDisplay: input ? getComputedStyle(input).display : null,
            inputVisibility: input ? getComputedStyle(input).visibility : null,
            editorText:
              document.querySelector('[data-testid="autotest-schedule-editor"]')?.textContent ?? null,
            bodyTail: document.body.innerText.slice(-1200),
          };
        });
        throw new Error(
          `schedule description fill failed: ${JSON.stringify(editorDebug)} (${String(error)})`,
        );
      }
      await page.locator('#autotest-schedule-frequency').selectOption('daily');
      await page.locator('#autotest-schedule-hour').fill('08');
      await page.locator('#autotest-schedule-minute').fill('15');
      await page.locator('[data-testid="autotest-schedule-save"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.autotest-scheduleCard').length === 1 &&
          document.querySelector('.autotest-scheduleCard')?.textContent?.includes('E2E 定时巡检') === true &&
          document.querySelector('.autotest-scheduleCard')?.textContent?.includes('每日 08:15') === true,
        null,
        { timeout: 10_000 },
      );
      const firstSchedule = page.locator('.autotest-scheduleCard').first();
      // Edit through the real form: name, rule and weekday frequency are persisted.
      await firstSchedule.locator('[data-testid="autotest-schedule-edit"]').click();
      await page.waitForSelector('[data-testid="autotest-schedule-editor"]');
      await page.locator('#autotest-schedule-name').fill('E2E 定时巡检（已编辑）');
      await page.locator('#autotest-schedule-frequency').selectOption('weekdays');
      await page.locator('#autotest-schedule-hour').fill('09');
      await page.locator('#autotest-schedule-minute').fill('30');
      await page.locator('[data-testid="autotest-schedule-save"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.autotest-scheduleCard').length === 1 &&
          document
            .querySelector('.autotest-scheduleCard')
            ?.textContent?.includes('E2E 定时巡检（已编辑）') === true &&
          document.querySelector('.autotest-scheduleCard')?.textContent?.includes('工作日 09:30') === true,
        null,
        { timeout: 10_000 },
      );
      const editedSchedule = page.locator('.autotest-scheduleCard').first();
      const scheduleSwitch = editedSchedule.locator('.autotest-switch');
      assert.equal(await scheduleSwitch.getAttribute('aria-checked'), 'false');
      await scheduleSwitch.click();
      await page.waitForFunction(
        () =>
          document.querySelector('.autotest-scheduleCard .autotest-switch')?.getAttribute('aria-checked') ===
          'true',
        null,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () =>
          /下次执行: \d{2}-\d{2} \d{2}:\d{2}/.test(
            document.querySelector('.autotest-scheduleCard')?.textContent ?? '',
          ),
        null,
        { timeout: 10_000 },
      );
      assert.ok((await page.locator('.autotest-logList').innerText()).includes('定时计划'));
      await editedSchedule.getByRole('button', { name: /立即运行/ }).click();
      await page.waitForFunction(() => document.body.innerText.includes('已从计划'), null, {
        timeout: 10_000,
      });
      await page.locator('.autotest-navItem').filter({ hasText: '测试任务' }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('.autotest-runCard')].some(
            (card) =>
              card.textContent?.includes('定时触发') && card.getAttribute('data-run-status') === 'completed',
          ),
        null,
        { timeout: 25_000 },
      );
      // Persisted schedule state survives navigation and a fresh list request.
      await page.locator('.autotest-navItem').filter({ hasText: '定时计划' }).click();
      await page.waitForSelector('.autotest-scheduleCard');
      await page.waitForFunction(
        () =>
          document.querySelector('.autotest-scheduleCard .autotest-switch')?.getAttribute('aria-checked') ===
          'true',
        null,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => document.querySelector('.autotest-scheduleCard')?.textContent?.includes('已完成') === true,
        null,
        { timeout: 10_000 },
      );
      await page.screenshot({ path: 'test-results/autotest-schedules-zh.png', fullPage: true });
      // Delete with explicit confirmation; refresh proves the removal was persisted.
      const scheduleToDelete = page.locator('.autotest-scheduleCard').first();
      await scheduleToDelete.locator('[data-testid="autotest-schedule-delete"]').click();
      await scheduleToDelete.locator('[data-testid="autotest-schedule-delete-confirm"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.autotest-scheduleCard').length === 0 &&
          document.body.innerText.includes('暂无定时计划'),
        null,
        { timeout: 10_000 },
      );
      await page.locator('.autotest-navItem').filter({ hasText: '测试任务' }).click();
      await page.waitForSelector('.autotest-runCard');
      await page.locator('.autotest-navItem').filter({ hasText: '定时计划' }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('.autotest-scheduleCard').length === 0,
        null,
        {
          timeout: 10_000,
        },
      );

      // Case library links back to real execution evidence.
      await page.locator('.autotest-navItem').filter({ hasText: '用例库' }).click();
      await page.waitForSelector('.autotest-templateCard', { timeout: 10_000 });
      assert.ok((await page.locator('.autotest-templateCard').first().innerText()).includes('快速巡检'));
      await page.waitForFunction(() => document.body.innerText.includes('Explorer 证据用例'));
      const casesDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-cases-batch"]').selectOption('excel');
      const casesExcel = readFileSync((await (await casesDownload).path())!, 'utf8');
      assert.ok(casesExcel.includes('<?mso-application progid="Excel.Sheet"?>'));
      assert.ok(casesExcel.includes('E2E 长时任务'));
      assert.ok(casesExcel.includes('快速巡检'));
      const casesHtmlDownload = page.waitForEvent('download', { timeout: 10_000 });
      await page.locator('[data-testid="autotest-export-cases"]').last().selectOption('html');
      const casesHtml = readFileSync((await (await casesHtmlDownload).path())!, 'utf8');
      assert.ok(casesHtml.includes('table-layout:fixed'));
      assert.ok(casesHtml.includes('<colgroup>'));
      assert.ok(
        casesHtml.includes('<details class="code-block" open><summary>dsl · 快速巡检</summary><pre>'),
      );
      assert.ok(casesHtml.includes('wait_stable'));

      // 用例库 CRUD：新增 → 编辑 → 非法 DSL 拒绝且不覆盖 → 二次确认删除。
      await page.getByRole('button', { name: /新增用例/ }).click();
      await page.waitForSelector('#autotest-case-dsl');
      const createDsl = {
        dsl_version: 1,
        name: 'E2E 用例库用例',
        target: 'android-fake-1',
        steps: [{ action: 'wait_stable', quiet_ms: 300, timeout_ms: 5000 }],
      };
      await page.locator('#autotest-case-dsl').fill(JSON.stringify(createDsl, null, 2));
      await page.getByRole('button', { name: '保存用例', exact: true }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('.autotest-caseDefItem')].some((item) =>
            item.textContent?.includes('E2E 用例库用例'),
          ),
        null,
        { timeout: 10_000 },
      );
      const createdDef = page.locator('.autotest-caseDefItem').filter({ hasText: 'E2E 用例库用例' });
      assert.ok((await createdDef.innerText()).includes('1 步'));
      assert.ok((await createdDef.innerText()).includes('修订 r1'));
      await createdDef.getByRole('button', { name: '编辑', exact: true }).click();
      await page.waitForSelector('#autotest-case-dsl');
      const updateDsl = {
        ...createDsl,
        name: 'E2E 用例库用例（已编辑）',
        steps: [
          ...createDsl.steps,
          { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
        ],
      };
      await page.locator('#autotest-case-dsl').fill(JSON.stringify(updateDsl, null, 2));
      await page.getByRole('button', { name: '保存用例', exact: true }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('.autotest-caseDefItem')].some((item) =>
            item.textContent?.includes('E2E 用例库用例（已编辑）'),
          ),
        null,
        { timeout: 10_000 },
      );
      const editedDef = page.locator('.autotest-caseDefItem').filter({ hasText: 'E2E 用例库用例（已编辑）' });
      assert.ok((await editedDef.innerText()).includes('2 步'));
      assert.ok((await editedDef.innerText()).includes('修订 r2'));
      // 非法 DSL 由宿主 Case DSL 校验器拒绝，编辑器保持打开并保留原用例。
      await editedDef.getByRole('button', { name: '编辑', exact: true }).click();
      await page.waitForSelector('#autotest-case-dsl');
      expectBadRequest = true;
      await page
        .locator('#autotest-case-dsl')
        .fill(
          JSON.stringify(
            { dsl_version: 1, name: '坏用例', target: 'android-fake-1', steps: [{ action: 'nope' }] },
            null,
            2,
          ),
        );
      await page.getByRole('button', { name: '保存用例', exact: true }).click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('.autotest-caseEditor .autotest-bannerWarn')
            ?.textContent?.includes('CASE_INVALID'),
        null,
        { timeout: 10_000 },
      );
      expectBadRequest = false;
      await page.locator('.autotest-caseEditor').getByRole('button', { name: '取消', exact: true }).click();
      await page.waitForSelector('.autotest-caseEditor', { state: 'detached' });
      assert.ok((await editedDef.innerText()).includes('修订 r2'));
      await editedDef.getByRole('button', { name: '删除', exact: true }).click();
      await editedDef.getByRole('button', { name: '确认删除', exact: true }).click();
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll('.autotest-caseDefItem')].some((item) =>
            item.textContent?.includes('E2E 用例库用例'),
          ),
        null,
        { timeout: 10_000 },
      );
      assert.equal(await page.locator('.autotest-caseDefItem').count(), 1);
      assert.ok((await page.locator('.autotest-caseLibraryPanel').innerText()).includes('E2E 长时任务'));

      // Environment settings: connect metadata and reactive concurrency display.
      await page.locator('.autotest-settingsBtn').click();
      await page.waitForSelector('.autotest-settingsGrid', { timeout: 10_000 });
      await page.waitForSelector('#autotest-model-provider', { timeout: 10_000 });
      const settingsText = await page.locator('.autotest-main').innerText();
      assert.ok(settingsText.includes('本机单实例'));
      assert.ok(settingsText.includes('并发上限'));
      assert.ok(settingsText.includes('本地模型（DSH）'));
      // 只读运行状态与可编辑设置分区展示，避免展示项/输入项混排。
      assert.ok(settingsText.includes('当前运行状态'));
      assert.ok(settingsText.includes('可编辑设置'));
      const settingsOrder = await page.evaluate(() => {
        const top = (selector: string): number =>
          document.querySelector(selector)?.getBoundingClientRect().top ?? -1;
        return {
          readonlyHeading: top('.autotest-groupReadonly'),
          readonlyFirst: top('.autotest-envReadonly'),
          editableHeading: top('.autotest-groupEditable'),
          editableFirst: top('.autotest-envEditable'),
          editableLast: Math.max(
            ...[...document.querySelectorAll('.autotest-envEditable')].map(
              (node) => node.getBoundingClientRect().bottom,
            ),
          ),
          readonlyLast: Math.max(
            ...[...document.querySelectorAll('.autotest-envReadonly')].map(
              (node) => node.getBoundingClientRect().bottom,
            ),
          ),
        };
      });
      assert.ok(
        settingsOrder.readonlyHeading >= 0 && settingsOrder.readonlyFirst > settingsOrder.readonlyHeading,
      );
      assert.ok(settingsOrder.editableHeading > settingsOrder.readonlyLast);
      assert.ok(settingsOrder.editableFirst > settingsOrder.editableHeading);
      assert.equal(await page.locator('#autotest-model-provider').inputValue(), 'unsloth');
      await page.locator('#autotest-model-text').selectOption('e2e-model-b');
      await page.getByRole('button', { name: '保存模型设置', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.autotest-toast')?.textContent?.includes('本地模型设置已保存'),
        null,
        { timeout: 10_000 },
      );
      let persistedModel: string | null = null;
      const modelDeadline = Date.now() + 5_000;
      while (persistedModel === null && Date.now() < modelDeadline) {
        const record = await h.engine.core.stateStore.transaction((tx) =>
          tx.workbenchSettings.get(LOCAL_MODEL_SETTING_KEY),
        );
        persistedModel = record === null ? null : JSON.parse(record.value_json).model;
        if (persistedModel === null) await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(persistedModel, 'e2e-model-b');
      // 模拟人工输入开关：默认勾选，保存后真实持久化并热更新适配器。
      assert.ok(settingsText.includes('模拟人工'));
      await page.waitForSelector('[data-testid="autotest-humanize-toggle"]', { timeout: 10_000 });
      assert.equal(await page.locator('[data-testid="autotest-humanize-toggle"]').isChecked(), true);
      await page.locator('[data-testid="autotest-humanize-toggle"]').uncheck();
      await page.locator('[data-testid="autotest-humanize-save"]').click();
      const readPersistedHumanize = async (): Promise<boolean | null> => {
        const record = await h.engine.core.stateStore.transaction((tx) =>
          tx.workbenchSettings.get('humanize_settings_v1'),
        );
        return record === null
          ? null
          : ((JSON.parse(record.value_json) as { humanize?: boolean }).humanize ?? null);
      };
      let persistedHumanize: boolean | null = null;
      const humanizeDeadline = Date.now() + 5_000;
      while (persistedHumanize !== false && Date.now() < humanizeDeadline) {
        persistedHumanize = await readPersistedHumanize();
        if (persistedHumanize !== false) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
      }
      assert.equal(persistedHumanize, false);
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="autotest-humanize-state"]')?.textContent?.includes('关闭') ===
          true,
        null,
        { timeout: 5_000 },
      );
      await page.locator('[data-testid="autotest-humanize-toggle"]').check();
      await page.locator('[data-testid="autotest-humanize-save"]').click();
      const restoreHumanizeDeadline = Date.now() + 5_000;
      while (persistedHumanize !== true && Date.now() < restoreHumanizeDeadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        persistedHumanize = await readPersistedHumanize();
      }
      assert.equal(persistedHumanize, true);
      // 环境配置端点表单：保存后持久化并热更新到运行配置。
      await page.locator('#autotest-appium-url').fill('http://127.0.0.1:4724');
      await page.locator('#autotest-wda-url').fill('http://127.0.0.1:8101');
      await page.locator('[data-testid="autotest-endpoint-save"]').click();
      await page.waitForFunction(
        () => document.querySelector('.autotest-toast')?.textContent?.includes('端点配置已保存并生效'),
        null,
        { timeout: 10_000 },
      );
      const endpointRecord = await h.engine.core.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('endpoint_settings_v1'),
      );
      assert.ok(endpointRecord !== null);
      const savedEndpoints = JSON.parse(endpointRecord.value_json) as { appium_url: string; wda_url: string };
      assert.equal(savedEndpoints.appium_url, 'http://127.0.0.1:4724');
      assert.equal(savedEndpoints.wda_url, 'http://127.0.0.1:8101');
      // 恢复默认值，避免影响后续不相关断言。
      await page.locator('#autotest-appium-url').fill('http://127.0.0.1:4723');
      await page.locator('#autotest-wda-url').fill('http://127.0.0.1:8100');
      await page.locator('[data-testid="autotest-endpoint-save"]').click();
      await page.waitForFunction(
        () => document.querySelector('.autotest-toast')?.textContent?.includes('端点配置已保存并生效'),
        null,
        { timeout: 10_000 },
      );
      await page.locator('.autotest-segment').filter({ hasText: /^2$/ }).click();
      await page.waitForFunction(() =>
        (document.querySelector('.autotest-envChips')?.textContent ?? '').includes('并发上限 2'),
      );
      let persistedConcurrency: number | null = null;
      const concurrencyDeadline = Date.now() + 5_000;
      while (persistedConcurrency === null && Date.now() < concurrencyDeadline) {
        const record = await h.engine.core.stateStore.transaction((tx) =>
          tx.workbenchSettings.get('task_concurrency'),
        );
        persistedConcurrency = record === null ? null : (JSON.parse(record.value_json) as number);
        if (persistedConcurrency === null) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
      }
      assert.equal(persistedConcurrency, 2);

      // Per-terminal safety policy: multiple entries, blacklist priority and
      // system-key toggle save through the real HTTP channel and apply immediately.
      await page.waitForSelector('#autotest-safety-android-whitelist', { timeout: 10_000 });
      assert.equal(await page.locator('.autotest-policyTerminal').count(), 3);
      await page.locator('#autotest-safety-android-whitelist').fill('com.example.app, com.example.extra');
      await page.locator('[data-testid="autotest-safety-add-android-whitelist"]').click();
      await page.locator('#autotest-safety-android-blacklist').fill('com.example.extra');
      await page.locator('[data-testid="autotest-safety-add-android-blacklist"]').click();
      await page
        .locator('#autotest-safety-web-whitelist')
        .fill('https://allowed.test https://*.blocked.test');
      await page.locator('[data-testid="autotest-safety-add-web-whitelist"]').click();
      await page.locator('#autotest-safety-web-blacklist').fill('https://*.blocked.test');
      await page.locator('[data-testid="autotest-safety-add-web-blacklist"]').click();
      // Harness baseline enables system keys; switch it off first to prove the
      // toggle is persisted and applied rather than merely echoing the default.
      assert.equal(await page.locator('[data-testid="autotest-safety-system-keys"]').isChecked(), true);
      await page.locator('[data-testid="autotest-safety-system-keys"]').uncheck();
      await page.locator('[data-testid="autotest-safety-save"]').click();
      await page.waitForFunction(
        () => document.querySelector('.autotest-toast')?.textContent?.includes('安全策略已保存并立即生效'),
        null,
        { timeout: 10_000 },
      );
      const runtimeSafety = runtimeSafetyFor(h.config);
      assert.equal(runtimeSafety.allowSystemKeys(), false);
      assert.equal(runtimeSafety.isPackageAllowed('android', 'com.example.app'), true);
      // Same entry on both lists: blacklist wins.
      assert.equal(runtimeSafety.isPackageAllowed('android', 'com.example.extra'), false);
      assert.equal(runtimeSafety.isOriginAllowed('https://allowed.test/x'), true);
      assert.equal(runtimeSafety.isOriginAllowed('https://sub.blocked.test/x'), false);
      const persistedSafety = await h.engine.core.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('safety_policy'),
      );
      assert.ok(persistedSafety !== null);
      assert.equal(JSON.parse(persistedSafety!.value_json).allow_system_keys, false);
      const safetyCardText = await page.locator('[data-testid="autotest-safety-policy"]').innerText();
      assert.ok(safetyCardText.includes('已自定义'));
      assert.ok(safetyCardText.includes('com.example.extra'));
      // Toggle back on and save again: the runtime reflects the new value.
      await page.locator('[data-testid="autotest-safety-system-keys"]').check();
      await page.locator('[data-testid="autotest-safety-save"]').click();
      const enableDeadline = Date.now() + 5_000;
      while (!runtimeSafety.allowSystemKeys() && Date.now() < enableDeadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(runtimeSafety.allowSystemKeys(), true);
      await page.screenshot({ path: 'test-results/autotest-settings-zh.png', fullPage: true });

      // Reset restores the startup config baseline immediately.
      await page.locator('[data-testid="autotest-safety-reset"]').click();
      await page.waitForFunction(
        () => document.querySelector('.autotest-toast')?.textContent?.includes('已恢复启动配置默认策略'),
        null,
        { timeout: 10_000 },
      );
      // Harness baseline has allow_system_keys=true, so reset restores that config default.
      assert.equal(runtimeSafety.allowSystemKeys(), true);
      assert.equal(runtimeSafety.isPackageAllowed('android', 'com.example.extra'), false);
      const resetRecord = await h.engine.core.stateStore.transaction((tx) =>
        tx.workbenchSettings.get('safety_policy'),
      );
      assert.equal(JSON.parse(resetRecord!.value_json), null);

      // Locale switch still renders AutoTest, both dictionaries cover the shell.
      await page.evaluate(() => (window as unknown as { __setLang: (lang: string) => void }).__setLang('en'));
      await page.waitForFunction(
        () => document.querySelector('.autotest-navItem')?.textContent?.includes('Devices') === true,
        null,
        { timeout: 5_000 },
      );
      assert.equal(await page.locator('h1.autotest-title').innerText(), 'AutoTest');
      assert.ok((await page.locator('.autotest-kpis').innerText()).includes('Online devices'));
      await page.screenshot({ path: 'test-results/autotest-settings-en.png', fullPage: true });

      // 手机浏览器视口：单列布局、无横向溢出、触摸滚动容器可用；进入详情仍自动取得租约。
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      await page.locator('.autotest-navItem').first().click();
      await page.waitForSelector('.autotest-deviceCard', { timeout: 10_000 });
      const mobileOverview = await page.evaluate(() => {
        const root = document.querySelector('.autotest-root') as HTMLElement | null;
        const body = document.querySelector('.autotest-body') as HTMLElement | null;
        const nav = document.querySelector('.autotest-sideNav') as HTMLElement | null;
        return {
          overflowY: root ? getComputedStyle(root).overflowY : '',
          documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
          rootOverflow: root ? root.scrollWidth - root.clientWidth : 999,
          bodyColumns: body ? getComputedStyle(body).gridTemplateColumns.split(' ').length : 0,
          navPosition: nav ? getComputedStyle(nav).position : '',
          navWidth: nav?.getBoundingClientRect().width ?? 0,
        };
      });
      assert.equal(mobileOverview.overflowY, 'auto');
      assert.ok(mobileOverview.documentOverflow <= 1, JSON.stringify(mobileOverview));
      assert.ok(mobileOverview.rootOverflow <= 1, JSON.stringify(mobileOverview));
      assert.equal(mobileOverview.bodyColumns, 1);
      assert.equal(mobileOverview.navPosition, 'static');
      assert.ok(mobileOverview.navWidth > 320, JSON.stringify(mobileOverview));
      await page.screenshot({ path: 'test-results/autotest-mobile-overview-en.png', fullPage: true });

      await page.locator('.autotest-deviceCard').first().hover();
      await page.locator('.autotest-cardActions .autotest-btnSmallPrimary').click();
      await page.waitForSelector('img.autotest-stageImg', { timeout: 15_000 });
      await waitUntil(() => h.engine.core.leaseManager.activeCount('android-fake-1') > 0, 15_000);
      const mobileDetail = await page.evaluate(() => {
        const root = document.querySelector('.autotest-root') as HTMLElement | null;
        const workbench = document.querySelector('.autotest-detailWorkbench') as HTMLElement | null;
        return {
          overflowY: root ? getComputedStyle(root).overflowY : '',
          scrollable: root ? root.scrollHeight > root.clientHeight : false,
          columns: workbench ? getComputedStyle(workbench).gridTemplateColumns.split(' ').length : 0,
          rootOverflow: root ? root.scrollWidth - root.clientWidth : 999,
        };
      });
      assert.equal(mobileDetail.overflowY, 'auto');
      assert.ok(mobileDetail.scrollable, JSON.stringify(mobileDetail));
      assert.equal(mobileDetail.columns, 1);
      assert.ok(mobileDetail.rootOverflow <= 1, JSON.stringify(mobileDetail));
      const mobileScrollBefore = await page
        .locator('.autotest-root')
        .evaluate((element) => (element as HTMLElement).scrollTop);
      await page.locator('.autotest-detailHero').hover();
      await page.mouse.wheel(0, 520);
      await page.waitForTimeout(250);
      const mobileScrollAfter = await page
        .locator('.autotest-root')
        .evaluate((element) => (element as HTMLElement).scrollTop);
      assert.ok(mobileScrollAfter > mobileScrollBefore, `${mobileScrollBefore} -> ${mobileScrollAfter}`);
      await page.screenshot({ path: 'test-results/autotest-mobile-detail-en.png', fullPage: true });

      // 界面销毁（切换 DSH 视图/卸载组件）时 Host 断开连接并回收托管租约；此处保持详情打开。
      assert.ok(h.engine.core.leaseManager.activeCount('android-fake-1') > 0);
      await page.evaluate(() => {
        (window as unknown as { __unmount: () => void }).__unmount();
      });
      const deadline = Date.now() + 15_000;
      while (host.connectionCount > 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(host.connectionCount, 0);
      const leaseDeadline = Date.now() + 10_000;
      while (h.engine.core.leaseManager.activeCount('android-fake-1') > 0 && Date.now() < leaseDeadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(h.engine.core.leaseManager.activeCount('android-fake-1'), 0);
      const runtime = h.engine.core.runtimes.get('android-fake-1');
      const holdersDeadline = Date.now() + 10_000;
      while ((runtime?.holders.size ?? 0) > 0 && Date.now() < holdersDeadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(runtime?.holders.size ?? 0, 0);

      expect(browserErrors).toEqual([]);
      if (pumpError !== null) throw pumpError;
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await host.dispose();
      clearInterval(pump);
      await h.close();
    }
  }, 180_000);
});
