import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { Engine } from '../../core/engine.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import { isAutomationError, type SafeError } from '../../contracts/errors.js';
import { ToolTransportError, listAutomationTools } from '../dsh-tools/register.js';
import {
  automationMcpInstructions,
  automationMcpToolDefinition,
  passthroughInputSchema,
  type AutomationMcpAnnotations,
} from './schema.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface LocalMcpHttpServer {
  /** 仅绑定 127.0.0.1 的随机端口；URL 与 bearer token 只交给同进程的 mcp-manager。 */
  url: string;
  headers: { Authorization: string };
  close: () => Promise<void>;
}

function safeErrorFrom(error: unknown): SafeError {
  if (isAutomationError(error)) return error.safe;
  // The DSH tool wrapper preserves the structured SafeError on ToolTransportError;
  // unwrap it here so MCP clients receive the real code/details/retryability
  // instead of losing every domain failure to a generic INTERNAL_ERROR.
  if (error instanceof ToolTransportError) return error.safe;
  return {
    code: 'INTERNAL_ERROR',
    message: '工具执行失败',
    retryable: false,
  };
}

function createServer(
  engine: Engine,
  config: ResolvedConfig,
  principalId: string,
  activeBySocket: Map<object, Map<string, AbortController>>,
  socketContext: AsyncLocalStorage<{ socket: object }>,
): McpServer {
  const server = new McpServer(
    { name: 'dsh-autotest', version: PLUGIN_VERSION, title: 'DSH AutoTest' },
    { instructions: automationMcpInstructions(config.tool_prefix) },
  );
  // The SDK's overload types require its branded Standard Schema generic; the
  // runtime contract used here is deliberately small and shared with stdio.
  const registerTool = server.registerTool.bind(server) as unknown as (
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: unknown;
      outputSchema: unknown;
      annotations: AutomationMcpAnnotations;
    },
    callback: (args: unknown, context: { mcpReq: { id?: unknown; signal: AbortSignal } }) => Promise<unknown>,
  ) => unknown;
  for (const spec of listAutomationTools({ local_ai: config.features.local_ai })) {
    const name = `${config.tool_prefix}${spec.name}`;
    const definition = automationMcpToolDefinition(spec, name);
    registerTool(
      name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: passthroughInputSchema(definition.inputSchema),
        outputSchema: passthroughInputSchema(definition.outputSchema),
        annotations: definition.annotations,
      },
      async (args, context) => {
        const controller = new AbortController();
        const requestSignal = context.mcpReq.signal;
        // MCP cancellation notifications (and HTTP disconnect) abort the SDK
        // request signal. Forward it to the Engine so long waits/cases stop
        // promptly instead of running until their own multi-minute deadline.
        const forwardAbort = (): void => {
          if (!controller.signal.aborted) controller.abort(requestSignal.reason);
        };
        if (requestSignal.aborted) forwardAbort();
        else requestSignal.addEventListener('abort', forwardAbort, { once: true });
        const socket = socketContext.getStore()?.socket;
        const callKey = String(context.mcpReq.id);
        if (socket !== undefined) {
          let socketCalls = activeBySocket.get(socket);
          if (socketCalls === undefined) {
            socketCalls = new Map();
            activeBySocket.set(socket, socketCalls);
          }
          socketCalls.set(callKey, controller);
        }
        try {
          if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
            const safe = {
              code: 'INVALID_ARGUMENT',
              message: '工具参数必须为对象',
              retryable: false,
              details: { pointer: '/arguments' },
            };
            return { isError: true, content: [{ type: 'text', text: JSON.stringify(safe) }] };
          }
          const input = (args ?? {}) as Record<string, unknown>;
          const result = await spec.execute(
            input,
            {
              signal: controller.signal,
              agent: { id: principalId.split(':').slice(1).join(':') || 'dsh-autotest' },
              principal_kind: 'mcp',
            },
            engine,
          );
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          const safe = safeErrorFrom(error);
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(safe) }],
          };
        } finally {
          requestSignal.removeEventListener('abort', forwardAbort);
          if (socket !== undefined) {
            const socketCalls = activeBySocket.get(socket);
            if (socketCalls?.get(callKey) === controller) socketCalls.delete(callKey);
            if (socketCalls !== undefined && socketCalls.size === 0) activeBySocket.delete(socket);
          }
        }
      },
    );
  }
  return server;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(header, 'utf8');
  if (expected.length !== actual.length) {
    // 固定长度摘要后再比较，避免长度差提前返回泄露 token 长度；
    timingSafeEqual(
      createHash('sha256').update(expected).digest(),
      createHash('sha256').update(actual).digest(),
    );
    return false;
  }
  return timingSafeEqual(expected, actual);
}

function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        resolve(null);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

/**
 * 在 DSH Host 进程内启动一个仅回环、随机端口、随机 bearer token 的 MCP
 * Streamable HTTP 端点。它与原生 DSH 工具复用同一个 Engine（同一租约/会话/
 * 命令账本/证据），不会像独立 stdio 子进程那样抢占 state.lock 或产生双引擎。
 */
export async function startLocalMcpHttpServer(options: {
  engine: Engine;
  config: ResolvedConfig;
  principalId?: string;
}): Promise<LocalMcpHttpServer> {
  const { engine, config } = options;
  const principalId = options.principalId ?? 'mcp:dsh-autotest';
  const token = randomBytes(32).toString('base64url');
  let port = 0;
  // Legacy stateless HTTP serves each POST with a separate protocol instance, so
  // a notifications/cancelled POST needs a bridge to the in-flight tool. Request
  // ids are client-local: scope them by TCP socket first, and only fall back to a
  // globally unique id match. Ambiguous ids across clients are ignored rather
  // than letting one client cancel another client's call.
  const activeBySocket = new Map<object, Map<string, AbortController>>();
  const socketContext = new AsyncLocalStorage<{ socket: object }>();
  const handler = createMcpHandler(
    () => createServer(engine, config, principalId, activeBySocket, socketContext),
    { legacy: 'stateless' },
  );
  const server = http.createServer(async (req, res) => {
    const inbound = new AbortController();
    let cancelReader: (() => void) | null = null;
    // A client that disconnects (or aborts a request stream) must propagate
    // cancellation into the MCP handler and any tool currently awaiting it.
    const onResponseClose = (): void => {
      if (!res.writableEnded) {
        inbound.abort();
        cancelReader?.();
      }
    };
    res.once('close', onResponseClose);
    try {
      if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      if (!bearerMatches(req.headers.authorization, token)) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const method = req.method ?? 'GET';
      let body: Buffer | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const read = await readBody(req);
        if (read === null) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'payload_too_large' }));
          return;
        }
        body = read;
        try {
          const parsed: unknown = JSON.parse(body.toString('utf8'));
          const messages = Array.isArray(parsed) ? parsed : [parsed];
          for (const message of messages) {
            if (message === null || typeof message !== 'object') continue;
            const record = message as Record<string, unknown>;
            if (record.method !== 'notifications/cancelled') continue;
            const params = record.params;
            if (params === null || typeof params !== 'object') continue;
            const requestId = (params as Record<string, unknown>).requestId;
            if (typeof requestId !== 'string' && typeof requestId !== 'number') continue;
            const key = String(requestId);
            let controller = activeBySocket.get(req.socket)?.get(key);
            if (controller === undefined) {
              let unique: AbortController | undefined;
              let matches = 0;
              for (const calls of activeBySocket.values()) {
                const candidate = calls.get(key);
                if (candidate !== undefined) {
                  unique = candidate;
                  matches += 1;
                }
              }
              if (matches === 1) controller = unique;
            }
            controller?.abort(new Error('MCP request cancelled'));
          }
        } catch {
          // Malformed JSON is left for the MCP handler to reject normally.
        }
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        else if (typeof value === 'string') headers.set(key, value);
      }
      const request = new Request(`http://127.0.0.1:${String(port)}/mcp`, {
        method,
        headers,
        signal: inbound.signal,
        ...(body !== undefined && body.length > 0
          ? { body: new Uint8Array(body) as unknown as BodyInit }
          : {}),
      });
      const response = await socketContext.run({ socket: req.socket }, () => handler.fetch(request));
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      const reader = response.body?.getReader();
      if (reader === undefined) {
        res.end();
        return;
      }
      cancelReader = (): void => {
        void reader.cancel().catch(() => undefined);
      };
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (res.destroyed || res.writableEnded) break;
        res.write(Buffer.from(chunk.value));
      }
      if (!res.writableEnded) res.end();
    } catch {
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else {
        // Headers (and possibly part of a streaming body) are already on the
        // wire; appending a JSON error would corrupt that stream.
        res.destroy();
      }
    } finally {
      res.off('close', onResponseClose);
      cancelReader = null;
    }
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('无法解析 MCP HTTP 端口'));
        return;
      }
      port = address.port;
      resolve();
    });
  });
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
    close: async () => {
      for (const calls of activeBySocket.values()) {
        for (const controller of calls.values()) controller.abort(new Error('MCP server closing'));
      }
      activeBySocket.clear();
      await handler.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // 连接由内部 mcp-manager 的客户端持有；关闭服务器时避免等待 keep-alive 超时。
        server.closeAllConnections?.();
      });
    },
  };
}
