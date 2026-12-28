import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AutomationError } from '../../contracts/errors.js';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import type { Clock } from '../../ports/core.js';
import type { OperationContext } from '../../contracts/raw.js';

/**
 * iphone-control 的 MCP stdio 客户端封装。
 *
 * 适配器通过 `iphone-control mcp` 访问本机 daemon，不直接操作 CoreDevice；
 * 这里只管理本次插件自己 spawn 的子进程生命周期，绝不终止外部守护进程。
 * 连接在适配器范围内复用，读工具失败时可重连一次，写动作绝不自动重试。
 */
export interface IphoneControlMcpOptions {
  command: string;
  args: string[];
  timeout_ms: number;
  clock: Clock;
}

export interface IphoneControlToolCallOptions {
  /** 覆盖本次调用的超时（毫秒），仍受调用方 deadline 限制。 */
  timeout_ms?: number;
  /** 写动作：只派发一次，传输失败时不得重连重试。 */
  mutating?: boolean;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export class IphoneControlMcpClient {
  private readonly command: string;
  private readonly args: string[];
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connectPromise: Promise<Client> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: IphoneControlMcpOptions) {
    this.command = options.command;
    this.args = [...options.args];
    this.timeoutMs = options.timeout_ms;
    this.clock = options.clock;
  }

  get connected(): boolean {
    return this.client !== null && !this.disposed;
  }

  private async ensureConnected(ctx: OperationContext): Promise<Client> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', 'iphone-control 调用已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    if (this.client !== null) return this.client;
    if (this.connectPromise !== null) return this.connectPromise;

    const connecting = (async (): Promise<Client> => {
      const client = new Client({ name: 'dsh-autotest-iphone-control', version: PLUGIN_VERSION });
      const transport = new StdioClientTransport({
        command: this.command,
        args: this.args,
        // stderr 用 pipe 并立即消费，避免子进程输出阻塞；内容不写入日志/证据，防止泄漏用户输入。
        stderr: 'pipe',
        // 截图以 base64 通过 MCP stdio 返回，放宽默认消息缓冲，防止大图被传输层截断。
        maxBufferSize: 24 * 1024 * 1024,
      });
      transport.stderr?.on('data', () => undefined);
      transport.onerror = () => undefined;
      client.onerror = () => undefined;
      // 子进程退出或连接关闭时清空引用，下一次调用按需重连；只清理本次实例。
      client.onclose = () => {
        if (this.client === client) {
          this.client = null;
          this.transport = null;
        }
      };
      const controller = new AbortController();
      let timedOut = false;
      const remaining = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
      const timeout = Math.max(1, Math.min(this.timeoutMs, remaining > 0 ? remaining : 1));
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeout);
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await client.connect(transport, {
          signal: controller.signal,
          timeout,
          maxTotalTimeout: timeout,
        });
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', 'iphone-control 连接已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        if (this.disposed) {
          throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
            retryable: false,
            details: { reason: 'disposed' },
          });
        }
        this.client = client;
        this.transport = transport;
        return client;
      } catch (error) {
        // 连接失败的子进程必须立即关闭，避免遗留僵尸 MCP 进程。
        void client.close().catch(() => undefined);
        if (this.disposed) {
          throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
            retryable: false,
            details: { reason: 'disposed' },
          });
        }
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', 'iphone-control 连接已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        throw new AutomationError(
          'ADAPTER_UNAVAILABLE',
          timedOut ? '连接 iphone-control MCP 超时' : '无法连接 iphone-control MCP 服务',
          {
            retryable: true,
            details: { reason: timedOut ? 'mcp_connect_timeout' : 'mcp_connect_failed' },
            cause_code: errorName(error),
          },
        );
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
      }
    })();
    const tracked = connecting.finally(() => {
      if (this.connectPromise === tracked) this.connectPromise = null;
    });
    this.connectPromise = tracked;
    return tracked;
  }

  private dropConnection(client: Client): void {
    if (this.client === client) {
      this.client = null;
      this.transport = null;
    }
    void client.close().catch(() => undefined);
  }

  /**
   * 调用一个 MCP 工具。读工具（idempotent）在传输异常时最多重连重试一次，
   * 写工具仅派发一次；调用方取消或 deadline 到期会中止请求并抛出结构化错误。
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: OperationContext,
    options: IphoneControlToolCallOptions = {},
  ): Promise<CallToolResult> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control 适配器已释放', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (ctx.signal.aborted) {
      throw new AutomationError('CANCELLED', 'iphone-control 调用已取消', {
        retryable: false,
        details: { reason: 'cancelled' },
      });
    }
    const maxAttempts = options.mutating === true ? 1 : 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (ctx.signal.aborted) {
        throw new AutomationError('CANCELLED', 'iphone-control 调用已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        });
      }
      const remainingDeadline = ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
      if (remainingDeadline <= 0) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control MCP 调用超时', {
          retryable: true,
          details: { reason: 'mcp_timeout' },
        });
      }
      const timeout = Math.max(
        1,
        Math.min(options.timeout_ms ?? this.timeoutMs, remainingDeadline, 2_147_483_647),
      );
      const client = await this.ensureConnected(ctx);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeout);
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      try {
        return await client.callTool(
          { name, arguments: args },
          { signal: controller.signal, timeout, maxTotalTimeout: timeout },
        );
      } catch (error) {
        // 失败/超时后的 MCP 连接可能仍有一条挂起请求，丢弃并在下次读调用重连。
        this.dropConnection(client);
        if (ctx.signal.aborted) {
          throw new AutomationError('CANCELLED', 'iphone-control 调用已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          });
        }
        if (options.mutating === true || attempt === maxAttempts) {
          throw new AutomationError(
            'ADAPTER_UNAVAILABLE',
            timedOut ? 'iphone-control MCP 调用超时' : 'iphone-control MCP 调用失败',
            {
              retryable: true,
              details: { reason: timedOut ? 'mcp_timeout' : 'mcp_transport_error' },
              cause_code: errorName(error),
            },
          );
        }
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
      }
    }
    // 循环在最后一次失败时已抛出；保留兜底以满足类型收窄。
    throw new AutomationError('ADAPTER_UNAVAILABLE', 'iphone-control MCP 调用失败', {
      retryable: true,
      details: { reason: 'mcp_transport_error' },
    });
  }

  async dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = (async () => {
      if (this.connectPromise !== null) {
        await this.connectPromise.catch(() => undefined);
      }
      const client = this.client;
      this.client = null;
      this.transport = null;
      if (client !== null) {
        await client.close().catch(() => undefined);
      }
    })();
    return this.disposePromise;
  }
}
