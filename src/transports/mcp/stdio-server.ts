import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  AutomationError,
  isAutomationError,
  toAutomationError,
  type SafeError,
} from '../../contracts/errors.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import type { Engine } from '../../core/engine.js';
import { listAutomationTools, type AutomationToolSpec } from '../dsh-tools/register.js';
import { automationMcpInstructions, automationMcpToolDefinition } from './schema.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-06-18' as const;

export interface McpStdioOptions {
  engine: Engine;
  config: ResolvedConfig;
  input: NodeJS.ReadableStream;
  output: { write(chunk: string): boolean };
  /** Bound by the transport; tool arguments can never override it. */
  principalId?: string;
  signal?: AbortSignal;
}

export interface McpStdioServer {
  done: Promise<void>;
  close(signal?: AbortSignal): void;
}

interface JsonRpcId {
  id: string | number | null;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRequestId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function safeErrorFrom(error: unknown): SafeError {
  if (isAutomationError(error)) return error.safe;
  if (error instanceof Error) {
    try {
      const parsed: unknown = JSON.parse(error.message);
      if (
        isRecord(parsed) &&
        typeof parsed.code === 'string' &&
        typeof parsed.message === 'string' &&
        typeof parsed.retryable === 'boolean'
      ) {
        return parsed as unknown as SafeError;
      }
    } catch {
      // Not a JSON SafeError envelope.
    }
  }
  return toAutomationError(error, 'INTERNAL_ERROR').safe;
}

/**
 * Optional MCP stdio bridge (P2). It never opens a network listener and reuses
 * the same tool descriptors / Engine services as DSH tools: every call runs
 * under the transport-bound `mcp:<connection>` principal and therefore goes
 * through the normal attach, lease, SafetyPolicy, idempotency and evidence paths.
 */
export function serveMcpStdio(options: McpStdioOptions): McpStdioServer {
  const principalId = options.principalId ?? `mcp:${randomUUID()}`;
  const rawPrincipalId = principalId.startsWith('mcp:') ? principalId.slice(4) : principalId;
  if (rawPrincipalId.length === 0) {
    throw new AutomationError('INVALID_ARGUMENT', 'MCP principal 不能为空', {
      retryable: false,
      details: { reason: 'principal_binding_missing' },
    });
  }
  const specs = new Map<string, { spec: AutomationToolSpec; name: string }>();
  for (const spec of listAutomationTools({ local_ai: options.config.features.local_ai })) {
    const name = `${options.config.tool_prefix}${spec.name}`;
    specs.set(name, { spec, name });
  }
  const rl = createInterface({ input: options.input, crlfDelay: Infinity });
  const controllers = new Map<string, AbortController>();
  const inflight = new Set<Promise<void>>();
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  // 输出流是外部管道（父进程退出/EPIPE 时 write 会同步抛错）。写失败不能
  // 让异常冒泡到 readline 事件：记录一次故障后关闭服务器、中止在途调用并
  // 让 done 正常收敛，父进程侧得到干净的 EOF 而不是插件崩溃栈。
  let server: McpStdioServer | null = null;
  const write = (message: unknown): void => {
    if (closed) return;
    try {
      options.output.write(JSON.stringify(message) + '\n');
    } catch {
      server?.close();
    }
  };
  const sendResult = (id: JsonRpcId['id'], result: unknown): void => {
    write({ jsonrpc: '2.0', id, result });
  };
  const sendError = (id: JsonRpcId['id'], code: number, message: string, data?: unknown): void => {
    write({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  };

  const toolList = [...specs.values()].map(({ spec, name }) => automationMcpToolDefinition(spec, name));

  const callTool = async (
    id: JsonRpcId['id'],
    params: unknown,
    controller: AbortController,
  ): Promise<void> => {
    const key = JSON.stringify(id);
    controllers.set(key, controller);
    const cleanup = (): void => {
      controllers.delete(key);
    };
    try {
      if (!isRecord(params) || typeof params.name !== 'string') {
        throw new RpcError(-32602, 'tools/call requires params.name');
      }
      const entry = specs.get(params.name);
      if (!entry) throw new RpcError(-32602, `Unknown tool: ${params.name}`);
      const args = params.arguments ?? {};
      if (!isRecord(args)) throw new RpcError(-32602, 'tools/call arguments must be an object');
      const result = await entry.spec.execute(
        args,
        {
          signal: controller.signal,
          agent: { id: rawPrincipalId },
          principal_kind: 'mcp',
        },
        options.engine,
      );
      if (controller.signal.aborted) return;
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      });
    } catch (error) {
      // A cancelled MCP request receives no response (only the notification does).
      if (controller.signal.aborted) return;
      if (error instanceof RpcError) {
        sendError(id, error.code, error.message, error.data);
        return;
      }
      const safe = safeErrorFrom(error);
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(safe) }],
        isError: true,
      });
    } finally {
      cleanup();
    }
  };

  const handleMessage = (message: unknown): void => {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id = isRecord(message) && (isRequestId(message.id) || message.id === null) ? message.id : null;
      sendError(id as JsonRpcId['id'], -32600, 'Invalid Request');
      return;
    }
    const id = isRequestId(message.id) ? message.id : undefined;
    const hasInvalidId = message.id !== undefined && !isRequestId(message.id);
    const params = message.params;
    switch (message.method) {
      case 'initialize': {
        if (id === undefined) return;
        if (hasInvalidId) {
          sendError(null, -32600, 'Invalid Request');
          return;
        }
        // MCP initialize 参数必须是对象，且携带协议版本、能力声明与客户端身份；
        // 非法参数返回标准 InvalidParams，不再默默回退到某个旧协议版本。
        if (
          !isRecord(params) ||
          typeof params.protocolVersion !== 'string' ||
          params.protocolVersion.length === 0 ||
          !isRecord(params.capabilities) ||
          !isRecord(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' ||
          typeof params.clientInfo.version !== 'string'
        ) {
          sendError(id, -32602, 'initialize requires protocolVersion, capabilities and clientInfo');
          return;
        }
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' &&
          (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-autotest', version: PLUGIN_VERSION, title: 'DSH AutoTest' },
          instructions: automationMcpInstructions(options.config.tool_prefix),
        });
        return;
      }
      case 'notifications/initialized':
        return;
      case 'notifications/cancelled': {
        if (!isRecord(params) || !isRequestId(params.requestId)) return;
        const controller = controllers.get(JSON.stringify(params.requestId));
        controller?.abort(new Error('mcp request cancelled'));
        return;
      }
      case 'ping': {
        if (id !== undefined) sendResult(id, {});
        return;
      }
      case 'tools/list': {
        if (id === undefined) return;
        sendResult(id, { tools: toolList });
        return;
      }
      case 'tools/call': {
        if (id === undefined) return;
        if (hasInvalidId) {
          sendError(null, -32600, 'Invalid Request');
          return;
        }
        const controller = new AbortController();
        const task = callTool(id, params, controller).catch((error: unknown) => {
          // callTool catches expected failures; this guards a broken output stream.
          const safe = safeErrorFrom(error);
          void safe;
        });
        inflight.add(task);
        void task.finally(() => inflight.delete(task));
        return;
      }
      default: {
        if (id === undefined) return;
        if (hasInvalidId) {
          sendError(null, -32600, 'Invalid Request');
          return;
        }
        sendError(id, -32601, `Method not found: ${message.method}`);
      }
    }
  };

  const onLine = (line: string): void => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) sendError(null, -32600, 'Invalid Request');
      for (const item of parsed) handleMessage(item);
      return;
    }
    handleMessage(parsed);
  };
  rl.on('line', onLine);
  rl.on('error', () => {
    // Input stream errors close the server like EOF; no stack or payload is echoed.
    rl.close();
  });
  const onExternalAbort = (): void => created.close(options.signal);
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const created: McpStdioServer = {
    done,
    close: (signal?: AbortSignal) => {
      if (closed) return;
      closed = true;
      options.signal?.removeEventListener('abort', onExternalAbort);
      rl.close();
      for (const controller of controllers.values()) {
        controller.abort(signal?.reason ?? new Error('mcp server closing'));
      }
      void Promise.allSettled([...inflight]).then(() => resolveDone());
    },
  };
  server = created;
  rl.on('close', () => created.close());
  return created;
}

export { SUPPORTED_PROTOCOL_VERSIONS };
