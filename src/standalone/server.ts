import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Engine } from '../core/engine.js';
import type { ResolvedConfig } from '../contracts/config.js';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../optional/explorer/http-host.js';
import { STANDALONE_HTML, STANDALONE_RENDER_JS } from './browser-shell.js';

export interface StandaloneUiOptions {
  engine: Engine;
  config: ResolvedConfig;
  host?: string;
  port?: number;
  /** 生产构建时 dist/standalone 与 server.js 同目录；测试可显式传入。 */
  assetsDir?: string;
}
export interface StandaloneUiHandle {
  url: string;
  host: string;
  port: number;
  connections: () => number;
  close: () => Promise<void>;
}
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * 为没有 DSH 宿主的客户端启动只绑定回环地址的本地工作台。
 * 复用真实 ExplorerHttpHost 的鉴权/租约/脱敏/证据实现，不提供绕过安全路径。
 */
export async function startStandaloneUi(options: StandaloneUiOptions): Promise<StandaloneUiHandle> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('独立工作台仅支持回环地址（127.0.0.1/localhost/::1），拒绝暴露到网络');
  }
  const explorer = options.engine.explorer;
  if (options.config.features.target_explorer_ui !== true || explorer === null) {
    throw new Error('配置必须启用 features.target_explorer_ui=true 才能启动独立工作台');
  }
  const assetsDir = options.assetsDir ?? path.dirname(fileURLToPath(import.meta.url));
  const vendor = await readFile(path.join(assetsDir, 'vendor.js'));
  const client = await readFile(path.join(assetsDir, 'client.js'));
  const routes = new Map<string, ExplorerFetchRoute>();
  const registry: ExplorerFetchRegistry = {
    register(route) {
      routes.set(route.path, route);
      return () => {
        routes.delete(route.path);
      };
    },
  };
  const explorerHost = new ExplorerHttpHost({
    explorer,
    registry,
    config: options.config,
    clock: options.engine.core.clock,
    onAvailabilityChange: (available, detail) => options.engine.setExplorerAvailability(available, detail),
  });
  const disposeRoutes = await explorerHost.start();
  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? '';
      const hostName = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      // 防 DNS rebinding：只接受回环 Host，并且跨源写请求的 Origin 必须同源。
      if (!LOOPBACK_HOSTS.has(hostName)) {
        res.statusCode = 403;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('forbidden host');
        return;
      }
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== `http://${hostHeader}`) {
        res.statusCode = 403;
        res.end('forbidden origin');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/automation/explorer')) {
        const route = routes.get(url.pathname);
        if (route === undefined) {
          res.statusCode = 404;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({ ok: false, error: { code: 'TARGET_NOT_FOUND', message: 'route not found' } }),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          const buffer = Buffer.from(chunk as Uint8Array);
          bytes += buffer.length;
          if (bytes > MAX_BODY_BYTES) {
            res.statusCode = 413;
            res.end('request body too large');
            return;
          }
          chunks.push(buffer);
        }
        const headers: Record<string, string> = {};
        for (const name of ['content-type', 'content-length', 'x-automation-connection']) {
          const value = req.headers[name];
          if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(',') : value;
        }
        const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
        const abort = new AbortController();
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        res.on('close', () => {
          abort.abort();
          if (!res.writableEnded) void reader?.cancel().catch(() => undefined);
        });
        const request = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
          method: req.method ?? 'GET',
          headers,
          signal: abort.signal,
          ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
        });
        const response = await route.fetch(request);
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        if (response.body === null) {
          res.end();
          return;
        }
        reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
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
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        res.end('method not allowed');
        return;
      }
      const send = (contentType: string, body: string | Buffer): void => {
        res.statusCode = 200;
        res.setHeader('content-type', contentType);
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('x-content-type-options', 'nosniff');
        res.end(req.method === 'HEAD' ? undefined : body);
      };
      if (url.pathname === '/') send('text/html; charset=utf-8', STANDALONE_HTML);
      else if (url.pathname === '/vendor.js') send('text/javascript; charset=utf-8', vendor);
      else if (url.pathname === '/client.js') send('text/javascript; charset=utf-8', client);
      else if (url.pathname === '/render.js') send('text/javascript; charset=utf-8', STANDALONE_RENDER_JS);
      else if (url.pathname === '/favicon.ico') {
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end('not found');
      }
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : 'internal error',
            },
          }),
        );
      } else if (!res.writableEnded) res.end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 0, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await disposeRoutes();
    throw error;
  }
  const address = server.address();
  const port = address !== null && typeof address === 'object' ? address.port : (options.port ?? 0);
  const displayHost = host === '::1' ? '[::1]' : host;
  let closing: Promise<void> | null = null;
  return {
    url: `http://${displayHost}:${port}/`,
    host,
    port,
    connections: () => explorerHost.connectionCount,
    close: () => {
      closing ??= (async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
        await disposeRoutes();
      })();
      return closing;
    },
  };
}
