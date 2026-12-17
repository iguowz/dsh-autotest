import { AutomationError, isAutomationError } from '../../contracts/errors.js';
import type { Clock, TimerHandle } from '../../ports/core.js';

const UTF8_DECODER = new TextDecoder();

/**
 * Minimal transport contract used by the CDP client. The default factory wraps
 * Node's global WebSocket; unit tests inject a deterministic in-memory transport.
 */
export interface CdpTransportOptions {
  url: string;
  signal?: AbortSignal;
  onEvent: (message: unknown) => void;
  onClose?: (info: { code?: number; reason?: string }) => void;
  onOpen?: () => void;
}

export interface CdpTransport {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type CdpTransportFactory = (options: CdpTransportOptions) => CdpTransport;

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
}

export interface CdpClientOptions {
  transport: CdpTransport;
  clock: Clock;
  onEvent?: (event: CdpEvent) => void;
  defaultTimeoutMs?: number;
}

interface PendingEntry {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: AutomationError) => void;
  cleanup: () => void;
}

/** Only these characters may appear in a DevTools target id used in a CDP path. */
const DEVTOOLS_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;

const CDP_UNAVAILABLE = 'WEBVIEW_CDP_UNAVAILABLE';

function cdpError(
  message: string,
  reason: string,
  extra?: Record<string, string | number | boolean | null>,
): AutomationError {
  return new AutomationError(CDP_UNAVAILABLE, message, {
    retryable: true,
    details: { reason, ...(extra ?? {}) },
  });
}

/**
 * Builds the loopback-only page WebSocket URL for a forwarded port. A remote
 * `webSocketDebuggerUrl` from /json/list is never used: the adapter always
 * constructs `ws://127.0.0.1:<forward-port>/devtools/page/<id>` itself.
 */
export function buildCdpPageUrl(port: number, devtoolsId: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw cdpError('WebView CDP 转发端口非法', 'invalid_forward_port');
  }
  if (!DEVTOOLS_ID_PATTERN.test(devtoolsId)) {
    throw cdpError('WebView CDP 目标标识非法', 'invalid_devtools_id');
  }
  return `ws://127.0.0.1:${port}/devtools/page/${encodeURIComponent(devtoolsId)}`;
}

/**
 * Default transport over Node's global WebSocket (Node >= 22 / 26). Messages
 * sent before the socket opens are queued; a closed socket fails closed.
 */
export function createWebSocketTransport(options: CdpTransportOptions): CdpTransport {
  const WebSocketCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw cdpError('当前运行时缺少 WebSocket，无法连接 WebView CDP', 'websocket_unavailable');
  }
  let socket: WebSocket;
  try {
    socket = new WebSocketCtor(options.url);
  } catch {
    throw cdpError('无法连接 WebView CDP', 'connect_failed');
  }
  let opened = false;
  let closed = false;
  const queue: string[] = [];
  const finishClose = (info: { code?: number; reason?: string }): void => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    options.onClose?.(info);
  };
  const onAbort = (): void => {
    if (closed) return;
    try {
      socket.close();
    } catch {
      // Closing an already-closing socket is harmless; close is reported below.
    }
    finishClose({ reason: 'aborted' });
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  socket.addEventListener('open', () => {
    if (closed) return;
    opened = true;
    options.onOpen?.();
    for (const data of queue.splice(0)) {
      if (closed) break;
      try {
        socket.send(data);
      } catch {
        finishClose({ reason: 'send_failed' });
      }
    }
  });
  socket.addEventListener('message', (event: MessageEvent) => {
    if (closed) return;
    const raw: unknown = event.data;
    let text: string | null = null;
    if (typeof raw === 'string') text = raw;
    else if (raw instanceof ArrayBuffer) text = UTF8_DECODER.decode(new Uint8Array(raw));
    else if (ArrayBuffer.isView(raw)) text = UTF8_DECODER.decode(raw as Uint8Array);
    if (text === null) return;
    try {
      options.onEvent(JSON.parse(text) as unknown);
    } catch {
      // Malformed frames from a broken local proxy are ignored; a closed socket is reported via close.
    }
  });
  socket.addEventListener('close', (event: CloseEvent) => {
    options.signal?.removeEventListener('abort', onAbort);
    finishClose({ code: event.code, reason: event.reason });
  });
  socket.addEventListener('error', () => {
    // Browsers follow an error with close; report immediately so pending CDP calls reject.
    finishClose({ reason: opened ? 'socket_error' : 'connect_failed' });
  });
  return {
    send(data: string): void {
      if (
        closed ||
        socket.readyState === WebSocketCtor.CLOSING ||
        socket.readyState === WebSocketCtor.CLOSED
      ) {
        throw cdpError('WebView CDP 连接已关闭', 'connection_closed');
      }
      if (!opened || socket.readyState === WebSocketCtor.CONNECTING) {
        if (queue.length > 2048) throw cdpError('WebView CDP 发送队列已满', 'send_queue_full');
        queue.push(data);
        return;
      }
      try {
        socket.send(data);
      } catch {
        throw cdpError('WebView CDP 发送失败', 'send_failed');
      }
    },
    close(code?: number, reason?: string): void {
      if (closed) return;
      closed = true;
      queue.length = 0;
      options.signal?.removeEventListener('abort', onAbort);
      try {
        socket.close(code, reason);
      } catch {
        // Already closed sockets need no further action.
      }
    },
  };
}

export const webSocketTransportFactory: CdpTransportFactory = createWebSocketTransport;

/**
 * Protocol client for a single CDP WebSocket. Requests use monotonically
 * increasing ids; every pending request is cleaned up on response, timeout,
 * abort, or connection close. Page events are delivered through onEvent.
 */
export class CdpClient {
  private readonly transport: CdpTransport;
  private readonly clock: Clock;
  private readonly onEvent: ((event: CdpEvent) => void) | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingEntry>();
  private nextId = 1;
  private closed = false;

  constructor(options: CdpClientOptions) {
    this.transport = options.transport;
    this.clock = options.clock;
    this.onEvent = options.onEvent;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Routes one decoded CDP message: a response resolves pending work, an event goes to onEvent. */
  handleMessage(raw: unknown): void {
    if (raw === null || typeof raw !== 'object') return;
    const message = raw as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id);
      // A late response for a timed-out/aborted request has no waiter left; drop it safely.
      if (!entry) return;
      this.pending.delete(message.id);
      entry.cleanup();
      const error = message.error;
      if (error !== undefined && error !== null) {
        const code = typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        entry.reject(
          cdpError('WebView CDP 命令失败', 'cdp_error', {
            method: entry.method,
            cdp_code: typeof code === 'number' && Number.isFinite(code) ? code : null,
          }),
        );
        return;
      }
      entry.resolve(message.result ?? {});
      return;
    }
    if (typeof message.method !== 'string') return;
    const params =
      message.params !== null && typeof message.params === 'object' && !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : {};
    try {
      this.onEvent?.({ method: message.method, params });
    } catch {
      // A failing listener must never break CDP response routing.
    }
  }

  /**
   * Sends one CDP command. `signal` cancellation and `timeoutMs` (clock-driven)
   * both remove the pending entry and reject with a structured AutomationError.
   */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(cdpError('WebView CDP 连接已关闭', 'connection_closed', { method }));
    }
    if (signal?.aborted) {
      return Promise.reject(
        new AutomationError('CANCELLED', '操作已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        }),
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const effectiveTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? timeoutMs
        : this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      let timer: TimerHandle | null = null;
      const onAbort = (): void => {
        settle(
          false,
          new AutomationError('CANCELLED', '操作已取消', {
            retryable: false,
            details: { reason: 'cancelled' },
          }),
        );
      };
      const cleanup = (): void => {
        if (timer) timer.cancel();
        timer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      let settled = false;
      const settle = (ok: boolean, value: unknown): void => {
        if (settled) return;
        settled = true;
        // The pending entry is registered under `id`; remove it before rejecting/resolving.
        if (this.pending.get(id)?.cleanup === cleanup) this.pending.delete(id);
        cleanup();
        if (ok) (resolve as (v: unknown) => void)(value);
        else reject(value as AutomationError);
      };
      this.pending.set(id, {
        method,
        resolve: (value) => settle(true, value),
        reject: (error) => settle(false, error),
        cleanup,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = this.clock.setTimeout(
        () => {
          settle(false, cdpError('WebView CDP 命令超时', 'cdp_timeout', { method }));
        },
        Math.max(0, effectiveTimeout),
      );
      try {
        this.transport.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        if (isAutomationError(error)) {
          settle(false, error);
        } else {
          settle(false, cdpError('WebView CDP 发送失败', 'send_failed', { method }));
        }
      }
    });
  }

  /**
   * Client-initiated close: rejects pending work and closes the transport.
   * Idempotent; a close reported by the transport afterwards is ignored.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failPending('client_closed');
    try {
      this.transport.close();
    } catch {
      // Transport already gone: nothing else to release.
    }
  }

  /**
   * Peer/transport-initiated close notification. Rejects all pending requests
   * without calling transport.close again (the socket is already closed).
   */
  handleTransportClose(reason = 'connection_closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.failPending(reason);
  }

  private failPending(reason: string): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(
        cdpError('WebView CDP 连接已断开', 'connection_closed', {
          method: entry.method,
          close_reason: reason,
        }),
      );
    }
  }
}
