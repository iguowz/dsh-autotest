import { randomUUID } from 'node:crypto';
import { AutomationError } from '../../contracts/errors.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
interface DebugSession {
  id: string;
  browser: any;
  context: any;
  page: any;
  url: string;
  device: string | null;
  browserName: string;
  viewport: { width: number; height: number };
  created_at: number;
}
export interface BrowserDeviceInfo {
  name: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
}
function invalid(pointer: string, message: string): AutomationError {
  return new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details: { pointer } });
}
/**
 * 独立的用户可视浏览器调试会话：由用户从 Web 终端点击启动，打开浏览器不需要写租约；
 * 它只负责人工调试与投屏，不派发自动化的受控动作，也不复用/绕过引擎写租约。
 */
export class BrowserDebugService {
  private readonly sessions = new Map<string, DebugSession>();
  private devicesPromise: Promise<BrowserDeviceInfo[]> | null = null;
  constructor(
    private readonly core: RuntimeCore,
    private readonly playwrightLoader: () => Promise<any> = () => import('playwright'),
  ) {}
  private async playwright(): Promise<any> {
    try {
      return await this.playwrightLoader();
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Playwright 未安装，无法打开远程调试浏览器', {
        retryable: false,
        details: { reason: 'playwright_unavailable' },
        hint: '请按环境配置的依赖指引安装 Playwright 与 Chromium',
      });
    }
  }
  async listDevices(): Promise<BrowserDeviceInfo[]> {
    this.devicesPromise ??= (async () => {
      const pw = await this.playwright();
      const devices = pw.devices ?? {};
      return Object.entries(devices)
        .map(([name, raw]) => {
          const d = raw as Record<string, unknown>;
          const viewport = d.viewport as { width?: unknown; height?: unknown } | undefined;
          if (!viewport || typeof viewport.width !== 'number' || typeof viewport.height !== 'number')
            return null;
          return {
            name,
            viewport: { width: viewport.width, height: viewport.height },
            deviceScaleFactor: typeof d.deviceScaleFactor === 'number' ? d.deviceScaleFactor : 1,
            isMobile: d.isMobile === true,
            hasTouch: d.hasTouch === true,
          } satisfies BrowserDeviceInfo;
        })
        .filter((item): item is BrowserDeviceInfo => item !== null)
        .sort((a, b) => a.name.localeCompare(b.name));
    })().catch((error) => {
      this.devicesPromise = null;
      throw error;
    });
    return this.devicesPromise;
  }
  async open(principal: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const allowed = new Set(['url', 'device', 'viewport_width', 'viewport_height', 'browser']);
    for (const key of Object.keys(req))
      if (!allowed.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    let url = typeof req.url === 'string' ? req.url.trim() : '';
    if (url === '') url = 'about:blank';
    if (url !== 'about:blank') {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw invalid('/url', '自动访问链接必须是合法 URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        throw invalid('/url', '仅允许 http/https 链接或留空打开空白页');
      if (parsed.username !== '' || parsed.password !== '') throw invalid('/url', '链接不得包含凭据');
    }
    const device = typeof req.device === 'string' && req.device.trim() !== '' ? req.device.trim() : null;
    const browserName =
      typeof req.browser === 'string' && req.browser.trim() !== '' ? req.browser.trim() : 'chromium';
    if (!['chromium', 'chrome', 'msedge', 'firefox', 'webkit'].includes(browserName)) {
      throw invalid('/browser', 'browser 仅支持 chromium/chrome/msedge/firefox/webkit');
    }
    let viewport: { width: number; height: number } | null = null;
    const hasW = req.viewport_width !== undefined;
    const hasH = req.viewport_height !== undefined;
    if (hasW !== hasH) throw invalid('/viewport_width', '自定义分辨率必须同时提供宽和高');
    if (hasW && hasH) {
      const width = req.viewport_width;
      const height = req.viewport_height;
      if (
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 240 ||
        width > 4096 ||
        height < 240 ||
        height > 4096
      ) {
        throw invalid('/viewport_width', '分辨率必须是 240..4096 的整数');
      }
      viewport = { width, height };
    }
    const pw = await this.playwright();
    let contextOptions: Record<string, unknown> = {};
    if (device !== null) {
      const descriptor = pw.devices?.[device] as Record<string, unknown> | undefined;
      if (!descriptor || typeof descriptor !== 'object')
        throw invalid('/device', `未知的 Playwright 设备机型：${device}`);
      contextOptions = { ...descriptor };
    }
    if (viewport !== null) contextOptions.viewport = viewport;
    let browser: any = null;
    try {
      const api = browserName === 'firefox' ? pw.firefox : browserName === 'webkit' ? pw.webkit : pw.chromium;
      if (!api || typeof api.launch !== 'function') throw new Error('browser_unavailable');
      browser = await api.launch(
        browserName === 'chrome' || browserName === 'msedge'
          ? { headless: false, channel: browserName }
          : browserName === 'chromium'
            ? { headless: false, browser: 'chromium' }
            : { headless: false },
      );
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      if (url !== 'about:blank') await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const actualViewport = page.viewportSize?.() ?? viewport ?? { width: 1280, height: 720 };
      const id = `browser-${randomUUID()}`;
      const session: DebugSession = {
        id,
        browser,
        browserName,
        context,
        page,
        url,
        device,
        viewport: actualViewport,
        created_at: this.core.clock.wall_now_ms(),
      };
      this.sessions.set(id, session);
      this.core.logger.log('info', 'explorer.browser_debug_opened', {
        principal,
        device,
        width: actualViewport.width,
        height: actualViewport.height,
      });
      return {
        session_id: id,
        url: page.url?.() ?? url,
        device,
        viewport: actualViewport,
        created_at: session.created_at,
      };
    } catch (error) {
      try {
        await browser?.close?.();
      } catch {
        /* 启动失败尽力关闭已创建浏览器 */
      }
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法打开远程调试浏览器', {
        retryable: true,
        details: { reason: 'browser_debug_launch_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  status(): Record<string, unknown> {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        session_id: s.id,
        url: s.page.url?.() ?? s.url,
        device: s.device,
        viewport: s.viewport,
        created_at: s.created_at,
      })),
    };
  }
  requireSession(
    req: Record<string, unknown>,
    permitted: ReadonlySet<string> = new Set(['session_id']),
  ): DebugSession {
    for (const key of Object.keys(req))
      if (!permitted.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    if (typeof req.session_id !== 'string' || req.session_id.length === 0 || req.session_id.length > 128)
      throw invalid('/session_id', '需要有效的调试会话 ID');
    const session = this.sessions.get(req.session_id);
    if (!session)
      throw new AutomationError('SESSION_NOT_FOUND', '浏览器调试会话不存在或已关闭', {
        retryable: false,
        details: { reason: 'browser_debug_session_closed' },
      });
    return session;
  }
  async screenshot(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    try {
      const buffer = await session.page.screenshot({ type: 'jpeg', quality: 65, timeout: 5_000 });
      const viewport = session.page.viewportSize?.() ?? session.viewport;
      return {
        session_id: session.id,
        media_type: 'image/jpeg',
        data_base64: Buffer.from(buffer).toString('base64'),
        viewport,
        url: session.page.url?.() ?? session.url,
        captured_at: this.core.clock.wall_now_ms(),
      };
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '浏览器投屏截图失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_capture_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  /** 读取当前调试浏览器 DOM 的可视元素与结构树摘要；方框坐标基于实时截图 viewport。 */
  async inspect(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    try {
      const data = await session.page.evaluate(() => {
        for (const old of document.querySelectorAll('[data-dsh-autotest-ref]'))
          old.removeAttribute('data-dsh-autotest-ref');
        const interactiveTags = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'SUMMARY']);
        const elements: Array<Record<string, unknown>> = [];
        const nodes: Array<Record<string, unknown>> = [];
        const all = Array.from(document.querySelectorAll('body *'));
        let seq = 0;
        for (const raw of all) {
          if (!(raw instanceof HTMLElement)) continue;
          const tag = raw.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK')
            continue;
          const rect = raw.getBoundingClientRect();
          if (rect.width < 1 || rect.height < 1) continue;
          const style = getComputedStyle(raw);
          if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)
            continue;
          if (rect.right < 0 || rect.bottom < 0 || rect.left > innerWidth || rect.top > innerHeight) continue;
          const role =
            raw.getAttribute('role') ||
            (tag === 'A'
              ? 'link'
              : tag === 'BUTTON'
                ? 'button'
                : tag === 'INPUT' || tag === 'TEXTAREA'
                  ? 'textbox'
                  : tag === 'SELECT'
                    ? 'combobox'
                    : tag.toLowerCase());
          const name = (
            raw.getAttribute('aria-label') ||
            raw.getAttribute('title') ||
            (tag === 'INPUT' || tag === 'TEXTAREA' ? raw.getAttribute('placeholder') : '') ||
            (raw.innerText || '').replace(/\s+/g, ' ').trim()
          ).slice(0, 160);
          const clickable =
            interactiveTags.has(tag) ||
            raw.getAttribute('role') === 'button' ||
            raw.getAttribute('role') === 'link' ||
            raw.getAttribute('tabindex') !== null ||
            style.cursor === 'pointer' ||
            typeof raw.onclick === 'function';
          const inputable =
            tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || raw.isContentEditable;
          const clickableResolved = Boolean(clickable || inputable);
          // 只为真实可交互或语义可见的元素分配 ref，避免普通布局容器产生大量噪声方框。
          if (!clickableResolved && !name) continue;
          const ref = `wref-${++seq}`;
          raw.setAttribute('data-dsh-autotest-ref', ref);
          const bounds = {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          };
          const readOnly = !clickableResolved;
          elements.push({
            ref,
            role,
            name,
            text: name,
            bounds,
            visible: true,
            clickable: clickableResolved,
            inputable,
            read_only: readOnly,
            sensitive: false,
          });
          nodes.push({
            ref,
            role,
            name,
            bounds_rounded: bounds,
            visible: true,
            clickable: clickableResolved,
            inputable,
            read_only: readOnly,
            sensitive: false,
          });
          if (elements.length >= 250) break;
        }
        return {
          elements,
          nodes,
          url: location.href,
          title: document.title,
          viewport: { width: innerWidth, height: innerHeight },
        };
      });
      return {
        session_id: session.id,
        ...data,
        total_nodes: data.nodes.length,
        truncated: data.elements.length >= 250,
      };
    } catch (error) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '读取调试浏览器页面结构失败，浏览器可能已关闭', {
        retryable: true,
        details: { reason: 'browser_debug_inspect_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  /** 向当前调试页面派发真实鼠标/键盘输入（仅调试会话，不经过自动化写租约）。 */
  async act(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const permitted = new Set(['session_id', 'action', 'x', 'y', 'text', 'key', 'ref']);
    for (const key of Object.keys(req))
      if (!permitted.has(key)) throw invalid(`/${key}`, `不支持的字段 ${key}`);
    const session = this.requireSession(req, permitted);
    const action = req.action;
    if (action !== 'click' && action !== 'type' && action !== 'press')
      throw invalid('/action', 'action 仅支持 click/type/press');
    try {
      if (action === 'click') {
        const x = req.x;
        const y = req.y;
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
          throw invalid('/x', 'click 需要有效坐标');
        const vp = session.page.viewportSize?.() ?? session.viewport;
        if (x < 0 || y < 0 || x > vp.width || y > vp.height) throw invalid('/x', '点击坐标超出当前页面视口');
        await session.page.mouse.click(x, y);
      } else if (action === 'type') {
        if (typeof req.text !== 'string' || req.text.length === 0)
          throw invalid('/text', 'type 需要非空文本');
        if (typeof req.ref === 'string' && req.ref.length > 0) {
          if (!/^wref-\d+$/.test(req.ref)) throw invalid('/ref', '无效的调试元素 ref');
          await session.page.locator(`[data-dsh-autotest-ref="${req.ref}"]`).first().fill(req.text);
        } else {
          await session.page.keyboard.type(req.text);
        }
      } else {
        if (typeof req.key !== 'string' || req.key.length === 0 || req.key.length > 32)
          throw invalid('/key', 'press 需要有效按键');
        await session.page.keyboard.press(req.key);
      }
      return { session_id: session.id, applied: true, action };
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '调试浏览器输入派发失败', {
        retryable: true,
        details: { reason: 'browser_debug_act_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  async close(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.requireSession(req);
    this.sessions.delete(session.id);
    try {
      await session.browser.close();
    } catch {
      /* 用户可能已手动关闭浏览器 */
    }
    return { session_id: session.id, closed: true };
  }
  async dispose(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      all.map(async (s) => {
        try {
          await s.browser.close();
        } catch {
          /* 关闭清理尽力而为 */
        }
      }),
    );
  }
}
