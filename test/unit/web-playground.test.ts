import { describe, expect, it } from 'vitest';
import { createWebPlaygroundServer, runWebPlayground } from '../../src/transports/cli/web-playground.js';

describe('offline web playground server', () => {
  it('serves the five deterministic pages with loopback-only security headers and methods', async () => {
    const server = await createWebPlaygroundServer({ port: 0 });
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const root = await fetch(server.url);
      expect(root.status).toBe(200);
      expect(root.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(root.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await root.text()).toContain('浏览器自动化演练场');

      const pages: Array<[string, string[]]> = [
        ['/form', ['用户资料表单', 'id="full-name"', 'id="note"', 'id="agree"', 'id="submit-profile"']],
        ['/catalog', ['组件目录', 'fav-alpha', 'fav-beta', 'id="catalog-search"', 'id="fav-count"']],
        ['/frame', ['iframe 嵌套页面', 'id="outer-btn"', 'src="/frame-inner"']],
        ['/frame-inner', ['内嵌表单', 'id="frame-name"', 'id="frame-submit"', 'id="frame-result"']],
      ];
      for (const [pagePath, needles] of pages) {
        const response = await fetch(new URL(pagePath, server.url));
        expect(response.status).toBe(200);
        const text = await response.text();
        for (const needle of needles) expect(text).toContain(needle);
      }

      const favicon = await fetch(new URL('/favicon.ico', server.url));
      expect(favicon.status).toBe(204);
      const missing = await fetch(new URL('/missing', server.url));
      expect(missing.status).toBe(404);
      const post = await fetch(new URL('/form', server.url), { method: 'POST', body: '{}' });
      expect(post.status).toBe(405);
      expect(post.headers.get('allow')).toBe('GET, HEAD');
      const head = await fetch(new URL('/form', server.url), { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
    } finally {
      await server.close();
      await server.close();
    }
  });

  it('refuses non-loopback bindings and invalid ports', async () => {
    await expect(createWebPlaygroundServer({ host: '0.0.0.0' })).rejects.toThrow('回环地址');
    await expect(createWebPlaygroundServer({ host: '192.168.1.20' })).rejects.toThrow('回环地址');
    await expect(createWebPlaygroundServer({ port: -1 })).rejects.toThrow('port');
    await expect(createWebPlaygroundServer({ port: 70_000 })).rejects.toThrow('port');
  });

  it('exposes CLI help, validates arguments and exits cleanly on an aborted lifetime signal', async () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runWebPlayground(['--help'], {
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      }),
    ).toBe(0);
    expect(out.join('')).toContain('web-playground');
    expect(out.join('')).toContain('--port');

    expect(
      await runWebPlayground(['--port', 'abc'], {
        stdout: () => undefined,
        stderr: (text) => err.push(text),
      }),
    ).toBe(2);
    expect(err.join('')).toContain('--port');

    expect(
      await runWebPlayground(['--host', '0.0.0.0'], {
        stdout: () => undefined,
        stderr: (text) => err.push(text),
      }),
    ).toBe(2);
    expect(err.join('')).toContain('回环地址');

    const controller = new AbortController();
    controller.abort();
    const lifecycleOut: string[] = [];
    expect(
      await runWebPlayground(['--port', '0'], {
        signal: controller.signal,
        stdout: (text) => lifecycleOut.push(text),
        stderr: () => undefined,
      }),
    ).toBe(0);
    expect(lifecycleOut.join('')).toContain('web-playground listening on http://127.0.0.1:');
  });
});
