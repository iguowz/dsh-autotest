import { AutomationError } from '../../contracts/errors.js';
import type { OperationContext } from '../../contracts/raw.js';
import type { Clock, HttpResponse, ProcessPort } from '../../ports/core.js';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Minimal W3C WebDriver/Appium HTTP helper for the optional iOS adapter.
 * All network I/O goes through the injected ProcessPort.httpFetch; no
 * third-party HTTP client or runtime dependency is used.
 *
 * Error text classification only: response bodies (which may contain device
 * text or credentials echoed by a driver) never enter SafeError messages.
 */

export type WebDriverFetch = ProcessPort['httpFetch'];
export interface AppiumHttpTransport {
  httpFetch: WebDriverFetch;
}

export interface WebDriverHttpInit {
  transport: AppiumHttpTransport;
  clock: Clock;
  default_timeout_ms: number;
}

export interface WebDriverRequestOptions {
  ctx?: OperationContext;
  /** Extra signal (e.g. MetricsRequest.signal); combined with ctx.signal via AbortSignal.any. */
  signal?: AbortSignal;
  body?: unknown;
  /** Upper bound on the request timeout in addition to the config default and ctx.deadline. */
  timeout_ms?: number;
  /** Whether an empty 2xx body is acceptable (DELETE/204). */
  allow_empty?: boolean;
  /** Maximum accepted response body size. */
  max_bytes?: number;
}

export interface WebDriverRawResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

const MAX_DEFAULT_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Strip trailing slashes so base + path joins deterministically. */
export function joinWebDriverUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Classify a driver error token without echoing arbitrary server text. */
export function sanitizeWebDriverErrorCode(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_: -]/g, '_');
  return normalized.slice(0, 64);
}

/**
 * Read abort state through a function: after awaiting httpFetch the signals may
 * have been aborted even though an earlier synchronous check narrowed them.
 */
function anyAborted(ctx: OperationContext | undefined, externalSignal: AbortSignal | undefined): boolean {
  return ctx?.signal.aborted === true || externalSignal?.aborted === true;
}

function cancelledError(): AutomationError {
  return new AutomationError('CANCELLED', 'WebDriver 请求已取消', {
    retryable: false,
    details: { reason: 'cancelled' },
  });
}

export class WebDriverHttp {
  private readonly transport: AppiumHttpTransport;
  private readonly clock: Clock;
  private readonly defaultTimeoutMs: number;

  constructor(init: WebDriverHttpInit) {
    this.transport = init.transport;
    this.clock = init.clock;
    this.defaultTimeoutMs = Math.max(1, Math.floor(init.default_timeout_ms));
  }

  /** Remaining budget before ctx.deadline; Infinity without a context. */
  remainingMs(ctx: OperationContext | undefined): number {
    if (!ctx) return Number.POSITIVE_INFINITY;
    return ctx.deadline.mono_deadline_ms - this.clock.mono_now_ms();
  }

  /**
   * Issue one HTTP request. Cancellation maps to CANCELLED; timeouts, network
   * failures and non-2xx responses map to ADAPTER_UNAVAILABLE with safe reasons.
   */
  async request(
    baseUrl: string,
    method: string,
    path: string,
    options: WebDriverRequestOptions = {},
  ): Promise<WebDriverRawResponse> {
    const ctx = options.ctx;
    const externalSignal = options.signal;
    // Check cancellation before allocating anything so aborted calls never touch the network.
    if (anyAborted(ctx, externalSignal)) throw cancelledError();

    const cap = options.timeout_ms ?? this.defaultTimeoutMs;
    let timeout = Math.min(this.defaultTimeoutMs, Math.max(1, cap));
    const remaining = this.remainingMs(ctx);
    if (remaining <= 0) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 请求超时', {
        retryable: true,
        details: { reason: 'timeout' },
      });
    }
    if (Number.isFinite(remaining)) timeout = Math.min(timeout, Math.max(1, Math.floor(remaining)));
    timeout = Math.max(1, Math.floor(timeout));

    let signal: AbortSignal;
    if (ctx === undefined && externalSignal === undefined) {
      // Cleanup requests (closeSession/dispose) use an un-aborted signal of their own.
      signal = new AbortController().signal;
    } else if (ctx === undefined) {
      signal = externalSignal!;
    } else if (externalSignal === undefined || externalSignal === ctx.signal) {
      signal = ctx.signal;
    } else {
      signal = AbortSignal.any([ctx.signal, externalSignal]);
    }

    let bodyBytes: Uint8Array | undefined;
    if (options.body !== undefined) {
      try {
        bodyBytes = UTF8_ENCODER.encode(JSON.stringify(options.body));
      } catch {
        // Request bodies are built by the adapter itself; an unserializable body is a programming error.
        throw new AutomationError('INTERNAL_ERROR', 'WebDriver 请求体无法序列化', {
          retryable: false,
          details: { reason: 'request_encode_failed' },
        });
      }
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (bodyBytes !== undefined) headers['content-type'] = 'application/json; charset=utf-8';

    let response: HttpResponse;
    try {
      response = await this.transport.httpFetch({
        url: joinWebDriverUrl(baseUrl, path),
        method,
        headers,
        ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
        signal,
        timeout_ms: timeout,
      });
    } catch (error) {
      throw this.classifyFetchError(error, ctx, externalSignal);
    }
    // NOTE: a response that arrives after cancellation is returned to the caller on purpose.
    // openSession must be able to read the freshly created sessionId and delete that session;
    // every other caller re-checks ctx.signal before it uses or dispatches further work.

    const maxBytes = options.max_bytes ?? MAX_DEFAULT_RESPONSE_BYTES;
    if (response.body.length > maxBytes) {
      throw new AutomationError('RESOURCE_LIMIT', 'WebDriver 响应体超过上限', {
        retryable: false,
        details: { reason: 'response_too_large', limit_bytes: maxBytes },
      });
    }
    if (response.status < 200 || response.status >= 300) {
      const retryable = response.status >= 500 || response.status === 429;
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 请求返回非成功状态', {
        retryable,
        details: { reason: 'http_status', http_status: response.status },
      });
    }
    return { status: response.status, headers: response.headers, body: response.body };
  }

  /**
   * Issue a request and parse a JSON WebDriver envelope. Invalid JSON, invalid UTF-8
   * and W3C error payloads delivered with a 2xx status are rejected with ADAPTER_UNAVAILABLE.
   */
  async requestJson(
    baseUrl: string,
    method: string,
    path: string,
    options: WebDriverRequestOptions = {},
  ): Promise<unknown> {
    const response = await this.request(baseUrl, method, path, options);
    if (response.body.length === 0) {
      if (options.allow_empty === true) return undefined;
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 响应为空', {
        retryable: true,
        details: { reason: 'invalid_json' },
      });
    }
    let text: string;
    try {
      text = UTF8_DECODER.decode(response.body);
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 响应不是有效 UTF-8', {
        retryable: true,
        details: { reason: 'invalid_json' },
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 响应不是有效 JSON', {
        retryable: true,
        details: { reason: 'invalid_json' },
      });
    }
    // Some drivers answer HTTP 200 with a W3C error object; never treat that as success.
    if (typeof parsed === 'object' && parsed !== null) {
      const value = (parsed as Record<string, unknown>).value;
      if (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as Record<string, unknown>).error === 'string'
      ) {
        throw new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 返回错误响应', {
          retryable: false,
          details: {
            reason: 'webdriver_error',
            webdriver_error: sanitizeWebDriverErrorCode((value as Record<string, unknown>).error as string),
          },
        });
      }
    }
    return parsed;
  }

  private classifyFetchError(
    error: unknown,
    ctx: OperationContext | undefined,
    externalSignal: AbortSignal | undefined,
  ): AutomationError {
    // Cancellation by the caller's own signal is distinct from an internal timeout.
    if (anyAborted(ctx, externalSignal)) return cancelledError();
    if (error instanceof AutomationError) {
      if (
        error.safe.code === 'CANCELLED' ||
        error.safe.code === 'RESOURCE_LIMIT' ||
        error.safe.code === 'ADAPTER_UNAVAILABLE' ||
        error.safe.code === 'COORDINATE_UNAVAILABLE'
      ) {
        return error;
      }
      return new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 请求失败', {
        retryable: true,
        details: { reason: 'transport_error' },
        cause_code: error.safe.code,
      });
    }
    const name = error instanceof Error ? error.name : 'unknown';
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    // The host httpFetch enforces timeout by aborting its controller (DOMException AbortError)
    // or by passing an "http timeout" reason; both are internal timeouts, not user cancellation.
    if (
      name === 'AbortError' ||
      name === 'TimeoutError' ||
      message.includes('timeout') ||
      message.includes('timed out')
    ) {
      return new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 请求超时', {
        retryable: true,
        details: { reason: 'timeout' },
      });
    }
    return new AutomationError('ADAPTER_UNAVAILABLE', 'WebDriver 请求失败：无法连接服务', {
      retryable: true,
      details: { reason: 'network_error' },
      cause_code: name.slice(0, 64),
    });
  }
}

/** Return a plain WebDriver `value` from an envelope `{value: ...}` or the object itself. */
export function webDriverValue(json: unknown): unknown {
  if (typeof json === 'object' && json !== null && Object.prototype.hasOwnProperty.call(json, 'value')) {
    return (json as Record<string, unknown>).value;
  }
  return json;
}

/** True when an error is a definite server-side rejection (as opposed to transport uncertainty). */
export function isWebDriverRejected(error: unknown): boolean {
  if (!(error instanceof AutomationError)) return false;
  const reason = error.safe.details?.reason;
  return reason === 'http_status' || reason === 'webdriver_error';
}

/** Safe http status detail for rejection errors, if present. */
export function webDriverHttpStatus(error: unknown): number | null {
  if (!(error instanceof AutomationError)) return null;
  const status = error.safe.details?.http_status;
  return typeof status === 'number' ? status : null;
}
