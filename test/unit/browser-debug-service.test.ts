import { describe, expect, it } from 'vitest';
import { BrowserDebugService } from '../../src/optional/explorer/browser-debug-service.js';

function harness() {
  const launches: Array<Record<string, unknown>> = [];
  const contexts: Array<Record<string, unknown>> = [];
  let closed = 0;
  let currentUrl = 'about:blank';
  const fake = {
    devices: {
      'iPhone 13': {
        viewport: { width: 390, height: 664 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      },
    },
    chromium: {
      launch: async (options: Record<string, unknown>) => {
        launches.push(options);
        return {
          newContext: async (options: Record<string, unknown>) => {
            contexts.push(options);
            return {
              newPage: async () => ({
                goto: async (url: string) => {
                  currentUrl = url;
                },
                url: () => currentUrl,
                viewportSize: () => options.viewport ?? { width: 1280, height: 720 },
                screenshot: async () => Buffer.from('jpeg-bytes'),
              }),
            };
          },
          close: async () => {
            closed += 1;
          },
        };
      },
    },
  };
  const core = { clock: { wall_now_ms: () => 1234 }, logger: { log: () => undefined } };
  return {
    service: new BrowserDebugService(core as never, async () => fake),
    launches,
    contexts,
    closed: () => closed,
  };
}

describe('Playwright browser debug service', () => {
  it('opens visible Chromium on about:blank without any lease or navigation', async () => {
    const h = harness();
    const session = await h.service.open('explorer:p', {});
    expect(h.launches).toEqual([{ headless: false, browser: 'chromium' }]);
    expect(h.contexts).toEqual([{}]);
    expect(session).toMatchObject({
      url: 'about:blank',
      device: null,
      viewport: { width: 1280, height: 720 },
    });
    expect(h.service.status().sessions).toHaveLength(1);
  });
  it('supports auto URL, mobile device descriptor and custom viewport override', async () => {
    const h = harness();
    expect((await h.service.listDevices())[0]).toMatchObject({ name: 'iPhone 13', isMobile: true });
    const session = await h.service.open('explorer:p', { url: 'https://example.com/', device: 'iPhone 13' });
    expect(session).toMatchObject({
      url: 'https://example.com/',
      device: 'iPhone 13',
      viewport: { width: 390, height: 664 },
    });
    expect(h.contexts[0]).toMatchObject({
      viewport: { width: 390, height: 664 },
      isMobile: true,
      hasTouch: true,
    });
    const custom = await h.service.open('explorer:p', { viewport_width: 430, viewport_height: 932 });
    expect(custom).toMatchObject({ viewport: { width: 430, height: 932 } });
    expect(h.contexts[1]).toMatchObject({ viewport: { width: 430, height: 932 } });
  });
  it('validates URLs, device names, viewport bounds and unknown fields', async () => {
    const h = harness();
    await expect(h.service.open('explorer:p', { url: 'file:///etc/passwd' })).rejects.toMatchObject({
      safe: { details: { pointer: '/url' } },
    });
    await expect(h.service.open('explorer:p', { url: 'https://u:p@example.com' })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT' },
    });
    await expect(h.service.open('explorer:p', { device: 'No Such Phone' })).rejects.toMatchObject({
      safe: { details: { pointer: '/device' } },
    });
    await expect(h.service.open('explorer:p', { viewport_width: 400 })).rejects.toMatchObject({
      safe: { details: { pointer: '/viewport_width' } },
    });
    await expect(
      h.service.open('explorer:p', { viewport_width: 100, viewport_height: 900 }),
    ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
    await expect(h.service.open('explorer:p', { command: 'calc.exe' })).rejects.toMatchObject({
      safe: { details: { pointer: '/command' } },
    });
  });
  it('captures JPEG screenshots only from existing sessions and cleans up on close/dispose', async () => {
    const h = harness();
    const opened = await h.service.open('explorer:p', {});
    const id = String(opened.session_id);
    const shot = await h.service.screenshot({ session_id: id });
    expect(shot).toMatchObject({ media_type: 'image/jpeg' });
    expect(Buffer.from(String(shot.data_base64), 'base64').toString()).toBe('jpeg-bytes');
    await expect(h.service.screenshot({ session_id: 'missing' })).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
    expect(await h.service.close({ session_id: id })).toEqual({ session_id: id, closed: true });
    expect(h.closed()).toBe(1);
    await expect(h.service.screenshot({ session_id: id })).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
    await h.service.open('explorer:p', {});
    await h.service.dispose();
    expect(h.closed()).toBe(2);
    expect(h.service.status().sessions).toEqual([]);
  });
});
