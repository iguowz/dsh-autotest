import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { AutomationError } from '../../contracts/errors.js';
import type {
  Clock,
  HostPorts,
  HttpResponse,
  IdPort,
  IdPrefix,
  LoggerPort,
  LogFields,
  ProcessHandle,
  ProcessPort,
  SecretsPort,
  TimerHandle,
  WorkspacePort,
} from '../../ports/core.js';

/** Production monotonic/wall clock. Core code only ever sees the Clock port. */
export class SystemClock implements Clock {
  private readonly origin = process.hrtime.bigint();
  private readonly originWall = Date.now();

  wall_now_ms(): number {
    return Date.now();
  }

  mono_now_ms(): number {
    // Engine-facing millisecond contracts (timeouts, deadlines, Step budgets)
    // require integers; truncate sub-millisecond precision while remaining
    // monotonic.
    return Math.floor(Number(process.hrtime.bigint() - this.origin) / 1_000_000 + this.originWall);
  }

  setTimeout(callback: () => void, delay_ms: number): TimerHandle {
    const timer = setTimeout(callback, Math.max(0, delay_ms));
    // Cancellation through TimerHandle owns the lifetime. Do not unref: a CLI
    // or standalone run may otherwise exit while an awaited operation is
    // waiting solely on an engine/capture deadline.
    return { cancel: () => clearTimeout(timer) };
  }
}

/** Cryptographically opaque, non-parseable identifiers with stable prefixes. */
export class CryptoIdGenerator implements IdPort {
  private counter = 0;

  next(prefix: IdPrefix): string {
    this.counter += 1;
    if (prefix === 'case') {
      // Lowercase hex fits the case_id path grammar and is created by the server.
      return `case-${randomBytes(16).toString('hex')}`;
    }
    if (prefix === 'case-run') return `case-${randomBytes(16).toString('hex')}`;
    return `${prefix}-${randomBytes(16).toString('hex')}`;
  }
}

export class BufferedLogger implements LoggerPort {
  private readonly maxEntries: number;
  private readonly sink: (line: string) => void;
  private readonly entries: Array<{ level: string; event: string; fields: LogFields }> = [];

  constructor(opts: { maxEntries?: number; sink?: (line: string) => void } = {}) {
    this.maxEntries = opts.maxEntries ?? 2000;
    this.sink = opts.sink ?? ((line) => process.stderr.write(line + '\n'));
  }

  log(level: 'debug' | 'info' | 'warn' | 'error', event: string, fields: LogFields): void {
    // Only stable identifiers/counters are permitted in fields; callers never
    // pass raw UI text, input values, or credentials. Stringify defensively and
    // cap field lengths so a broken caller cannot flood logs.
    const safe: LogFields = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (typeof value === 'string') {
        safe[key] = value.length > 256 ? value.slice(0, 253) + '...' : value;
      } else {
        safe[key] = value;
      }
    }
    this.entries.push({ level, event, fields: safe });
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    if (level === 'error' || level === 'warn') {
      try {
        this.sink(JSON.stringify({ level, event, ...safe }));
      } catch {
        // Logging failure must never break the engine.
      }
    }
  }

  snapshotEntries(): ReadonlyArray<{ level: string; event: string; fields: LogFields }> {
    return [...this.entries];
  }
}

export class InMemorySecrets implements SecretsPort {
  private readonly values: Map<string, string>;

  constructor(values: Record<string, string> = {}) {
    this.values = new Map(Object.entries(values));
  }

  async get(ref: string): Promise<string | null> {
    return this.values.get(ref) ?? null;
  }

  async has(ref: string): Promise<boolean> {
    return this.values.has(ref);
  }
}

/** Minimal surface of the DSH credentials service that LocalAI needs. */
export interface CredentialResolverLike {
  resolve(ref: string): Promise<{ value?: unknown } | undefined | null>;
}

// Logical secret names consumed by this plugin map to explicit host
// credential/environment references; arbitrary refs are never resolved.
const SECRET_REF_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  'local_ai.api_key': ['DSH_AUTO_LOCAL_AI_API_KEY', 'LOCAL_AI_API_KEY'],
  'uiautodev.token': ['UIAUTODEV_TOKEN', 'UIAUTODEV_API_TOKEN'],
};

/**
 * Bridges the DSH credentials service (or, for standalone CLI runs, the launch
 * environment) to HostSecretsPort. Values are resolved per operation and never
 * cached/logged. A mounted credentials service is authoritative; launch
 * environment fallback applies only when no service is available.
 */
export class HostCredentialSecrets implements SecretsPort {
  constructor(
    private readonly credentials: CredentialResolverLike | null,
    private readonly env: Readonly<Record<string, string | undefined>> = {},
  ) {}

  async get(ref: string): Promise<string | null> {
    const candidates = SECRET_REF_CANDIDATES[ref];
    if (!candidates) return null;
    for (const name of candidates) {
      let raw: unknown;
      if (this.credentials) {
        const hit = await this.credentials.resolve(name);
        raw = hit?.value;
      } else {
        raw = this.env[name];
      }
      if (typeof raw === 'string') {
        const value = raw.trim();
        if (value.length > 0) return value;
      }
    }
    return null;
  }

  async has(ref: string): Promise<boolean> {
    return (await this.get(ref)) !== null;
  }
}

export class NodeWorkspacePort implements WorkspacePort {
  constructor(
    private readonly opts: {
      workspace_root: string | null;
      data_dir: string;
      evidence_root?: string | null;
      plugin_dir?: string | null;
    },
  ) {}

  async getWorkspaceRoot(): Promise<string | null> {
    return this.opts.workspace_root ? path.resolve(this.opts.workspace_root) : null;
  }

  async getDataDir(): Promise<string> {
    return path.resolve(this.opts.data_dir);
  }

  async resolveEvidenceRoot(configured: string | null): Promise<string> {
    let resolved: string;
    if (configured !== null && configured !== '') {
      if (!path.isAbsolute(configured) || configured.includes('..') || configured.includes('\0')) {
        throw new AutomationError('PERMISSION_DENIED', 'evidence.root_dir 非法', {
          retryable: false,
          details: { reason: 'evidence_root_unavailable' },
        });
      }
      resolved = path.resolve(configured);
    } else {
      const ws = this.opts.workspace_root;
      if (!ws) {
        // Never silently write to process.cwd(), temp, or the plugin install dir.
        throw new AutomationError('PERMISSION_DENIED', '未配置或解析到合法工作区，拒绝写入证据', {
          retryable: false,
          details: { reason: 'evidence_root_unavailable' },
        });
      }
      resolved = path.join(path.resolve(ws), 'automation-evidence');
    }
    const dataDir = path.resolve(this.opts.data_dir);
    const pluginDir = this.opts.plugin_dir ? path.resolve(this.opts.plugin_dir) : null;
    if (resolved === path.dirname(resolved)) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不能是文件系统根', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    if (isNested(resolved, dataDir) || isNested(dataDir, resolved)) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不能与插件数据目录互相嵌套', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    if (pluginDir && (isNested(resolved, pluginDir) || isNested(pluginDir, resolved))) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不能与插件安装目录互相嵌套', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    return resolved;
  }
}

function isNested(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const DEFAULT_STREAM_LIMIT = 1024 * 1024;

/** Owned child-process handle with bounded byte collection. */
class NodeProcessHandle implements ProcessHandle {
  readonly pid: number;
  readonly owned = true as const;
  private readonly child: ChildProcessWithoutNullStreams;
  private exited = false;
  private exitInfo: { code: number | null; signal: string | null } = { code: null, signal: null };
  private readonly exitWaiters: Array<
    (info: { exited: boolean; code: number | null; signal: string | null }) => void
  > = [];
  private readonly stdoutChunks: Buffer[] = [];
  private readonly stderrChunks: Buffer[] = [];
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private readonly maxBytes: number;
  private readonly exitPromise: Promise<void>;

  constructor(child: ChildProcessWithoutNullStreams, maxBytes = DEFAULT_STREAM_LIMIT) {
    this.child = child;
    this.pid = child.pid ?? 0;
    this.maxBytes = maxBytes;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.stdoutBytes >= this.maxBytes) return;
      const remaining = this.maxBytes - this.stdoutBytes;
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      // Retain the stream chunk view; collect() concatenates at most once.
      this.stdoutChunks.push(part);
      this.stdoutBytes += part.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderrBytes >= this.maxBytes) return;
      const remaining = this.maxBytes - this.stderrBytes;
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      this.stderrChunks.push(part);
      this.stderrBytes += part.length;
    });
    this.exitPromise = new Promise<void>((resolve) => {
      const finish = (code: number | null, signal: string | null): void => {
        if (this.exited) return;
        this.exited = true;
        this.exitInfo = { code, signal };
        for (const waiter of this.exitWaiters.splice(0)) waiter({ exited: true, ...this.exitInfo });
        resolve();
      };
      child.once('exit', (code, signal) => finish(code, signal));
      child.once('error', () => finish(null, null));
    });
    // Avoid unhandled rejection and allow the event loop to drain.
    void this.exitPromise;
  }

  async waitExit(
    timeout_ms: number,
  ): Promise<{ exited: boolean; code: number | null; signal: string | null }> {
    if (this.exited) return { exited: true, ...this.exitInfo };
    return new Promise((resolve) => {
      let settled = false;
      const waiter = (info: { exited: boolean; code: number | null; signal: string | null }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(info);
      };
      this.exitWaiters.push(waiter);
      const timer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          const idx = this.exitWaiters.indexOf(waiter);
          if (idx >= 0) this.exitWaiters.splice(idx, 1);
          resolve({ exited: this.exited, ...this.exitInfo });
        },
        Math.max(0, timeout_ms),
      );
      timer.unref?.();
    });
  }

  async killTree(signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
    if (this.exited || !this.pid) return;
    if (process.platform === 'win32') {
      // taskkill's /T terminates only this owned process tree. /F is required
      // on Windows because there is no graceful SIGTERM delivery for console apps.
      await new Promise<void>((resolve) => {
        try {
          const killer = spawn('taskkill', ['/PID', String(this.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.once('exit', () => resolve());
          killer.once('error', () => {
            try {
              this.child.kill();
            } catch {
              // Process already exited.
            }
            resolve();
          });
        } catch {
          try {
            this.child.kill();
          } catch {
            // Process already exited.
          }
          resolve();
        }
      });
      return;
    }
    try {
      this.child.kill(signal);
    } catch {
      // Process already exited.
    }
  }

  async collect(maxBytes?: number): Promise<{
    stdout: string;
    stderr: string;
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
  }> {
    await this.exitPromise;
    const limit = maxBytes ?? this.maxBytes;
    const stdoutBuffer =
      this.stdoutChunks.length === 0
        ? Buffer.alloc(0)
        : this.stdoutChunks.length === 1
          ? this.stdoutChunks[0]!
          : Buffer.concat(this.stdoutChunks);
    const stderrBuffer =
      this.stderrChunks.length === 0
        ? Buffer.alloc(0)
        : this.stderrChunks.length === 1
          ? this.stderrChunks[0]!
          : Buffer.concat(this.stderrChunks);
    const out = stdoutBuffer.subarray(0, limit);
    const err = stderrBuffer.subarray(0, limit);
    return {
      stdout: out.toString('utf8'),
      stderr: err.toString('utf8'),
      stdout_bytes: this.stdoutBytes,
      stderr_bytes: this.stderrBytes,
      truncated: this.stdoutBytes > limit || this.stderrBytes > limit,
    };
  }

  get stdout(): AsyncIterable<Uint8Array> | undefined {
    return this.child.stdout;
  }

  get stderr(): AsyncIterable<Uint8Array> | undefined {
    return this.child.stderr;
  }
}

export class NodeProcessPort implements ProcessPort {
  async spawnOwned(spec: {
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: 'ignore' | 'pipe';
    stdout?: 'pipe' | 'ignore';
    stderr?: 'pipe' | 'ignore';
  }): Promise<ProcessHandle> {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      stdio: [
        spec.stdin === 'pipe' ? 'pipe' : 'ignore',
        spec.stdout === 'ignore' ? 'ignore' : 'pipe',
        spec.stderr === 'ignore' ? 'ignore' : 'pipe',
      ],
      windowsHide: true,
      // Never spawn through a shell: argv is passed directly to the OS.
      shell: false,
    });
    return new NodeProcessHandle(child as ChildProcessWithoutNullStreams);
  }

  async httpFetch(req: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal: AbortSignal;
    timeout_ms: number;
  }): Promise<HttpResponse> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(req.signal.reason);
    if (req.signal.aborted) controller.abort(req.signal.reason);
    else req.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('http timeout')), Math.max(1, req.timeout_ms));
    timer.unref?.();
    try {
      const init: RequestInit = {
        method: req.method,
        signal: controller.signal,
        redirect: 'follow',
      };
      if (req.headers) init.headers = req.headers;
      if (req.body) {
        // fetch accepts ArrayBufferView directly; wrapping with
        // `new Uint8Array(req.body)` would copy every JSON-RPC/HTTP body.
        init.body = req.body as unknown as BodyInit;
      }
      const response = await fetch(req.url, init);
      const contentLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > 16 * 1024 * 1024) {
        throw new AutomationError('RESOURCE_LIMIT', 'HTTP 响应体超过上限', {
          details: { reason: 'http_response_too_large' },
        });
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.length > 16 * 1024 * 1024) {
        throw new AutomationError('RESOURCE_LIMIT', 'HTTP 响应体超过上限', {
          details: { reason: 'http_response_too_large' },
        });
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      // Headers.forEach 只保留最后一个 Set-Cookie（fetch 合并时丢弃其余项），
      // 会破坏 uiautodev 等需要同时保存 ua_sid 与 ua_nickname 的匿名会话；
      // 用 getSetCookie() 取完整列表并以换行拼接，供调用方逐个解析。
      const setCookies =
        typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
      if (setCookies.length > 0) headers['set-cookie'] = setCookies.join('\n');
      return { status: response.status, headers, body: buffer };
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onAbort);
    }
  }
}

export function createNodeHostPorts(opts: {
  workspace_root: string | null;
  data_dir: string;
  evidence_root?: string | null;
  plugin_dir?: string | null;
  secrets?: Record<string, string>;
  logger?: LoggerPort;
}): HostPorts {
  return {
    clock: new SystemClock(),
    ids: new CryptoIdGenerator(),
    logger: opts.logger ?? new BufferedLogger(),
    secrets: new InMemorySecrets(opts.secrets),
    workspace: new NodeWorkspacePort(opts),
    process: new NodeProcessPort(),
  };
}
