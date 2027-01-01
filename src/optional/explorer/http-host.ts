import { randomUUID } from 'node:crypto';
import type { ResolvedConfig } from '../../contracts/config.js';
import {
  AutomationError,
  isAutomationError,
  toAutomationError,
  type ErrorCode,
  type SafeError,
} from '../../contracts/errors.js';
import type { Clock, TimerHandle } from '../../ports/core.js';
import type {
  ExplorerConnContext,
  ExplorerService,
  PreviewRefreshItem,
  PreviewView,
} from './explorer-service.js';

export type ExplorerFetchMethod = 'GET' | 'HEAD' | 'POST';

/**
 * Structural subset of the DSH Host Connection exact-Fetch registry. The
 * registry admits only owner Peers and applies the Host's origin/credential
 * fence before invoking `fetch`, so this module never re-implements auth.
 */
export interface ExplorerFetchRoute {
  readonly path: string;
  readonly methods: readonly ExplorerFetchMethod[];
  readonly requestBody: 'buffered' | 'streaming';
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface ExplorerFetchRegistry {
  register(route: ExplorerFetchRoute): (() => Promise<void> | void) | void;
}

export interface ExplorerHttpHostOptions {
  explorer: ExplorerService;
  registry: ExplorerFetchRegistry;
  config: ResolvedConfig;
  clock: Pick<Clock, 'mono_now_ms' | 'wall_now_ms' | 'setTimeout'>;
  basePath?: string;
  /** Time without any request after which a connection is torn down. */
  idleTimeoutMs?: number;
  onAvailabilityChange?: (available: boolean, detail?: string) => void;
  onError?: (error: unknown) => void;
  newId?: () => string;
}

interface ConnectionState {
  id: string;
  abort: AbortController;
  lastSeenMonoMs: number;
  closed: boolean;
}

interface SessionEnvelopeSuccess<T> {
  ok: true;
  data: T;
}

interface SessionEnvelopeFailure {
  ok: false;
  error: SafeError;
}

type JsonEnvelope<T> = SessionEnvelopeSuccess<T> | SessionEnvelopeFailure;

interface PreviewPayload {
  subscription_id: string;
  ttl_ms: number;
  expires_at_mono_ms: number;
  version: number;
  changed: boolean;
  view: PreviewView | null;
}

const MAX_BODY_BYTES = 256 * 1024;
const CONNECTION_HEADER = 'x-automation-connection';
const DEFAULT_BASE_PATH = '/api/automation/explorer';
const SWEEP_INTERVAL_MAX_MS = 15_000;
const SWEEP_INTERVAL_MIN_MS = 500;
const MAX_IDLE_MULTIPLIER = 2;

function jsonResponse<T>(status: number, body: JsonEnvelope<T>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

function ok<T>(data: T): Response {
  return jsonResponse(200, { ok: true, data });
}

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'CONFIG_INVALID':
    case 'CASE_INVALID':
      return 400;
    case 'PERMISSION_DENIED':
    case 'REDACTION_FAILED':
      return 403;
    case 'TARGET_NOT_FOUND':
    case 'SESSION_NOT_FOUND':
    case 'ARTIFACT_NOT_FOUND':
    case 'EVIDENCE_NOT_FOUND':
    case 'ELEMENT_NOT_FOUND':
      return 404;
    case 'LEASE_CONFLICT':
    case 'IDEMPOTENCY_CONFLICT':
    case 'ACTION_UNCERTAIN':
    case 'EVIDENCE_INTEGRITY_FAILED':
      return 409;
    case 'STALE_REF':
    case 'LEASE_EXPIRED':
    case 'FRAME_STALE':
      return 410;
    case 'ACTION_TIMEOUT':
    case 'STABILITY_TIMEOUT':
    case 'CASE_TIMEOUT':
      return 504;
    case 'ADAPTER_UNAVAILABLE':
    case 'LOCAL_AI_UNAVAILABLE':
    case 'WEBVIEW_CDP_UNAVAILABLE':
      return 503;
    case 'RESOURCE_LIMIT':
      return 429;
    case 'CANCELLED':
    case 'CASE_CANCELLED':
      return 499;
    default:
      return 500;
  }
}

function failureResponse(error: unknown): Response {
  const safe = isAutomationError(error) ? error.safe : toAutomationError(error, 'INTERNAL_ERROR').safe;
  return jsonResponse(statusForCode(safe.code), { ok: false, error: safe });
}

function badArgument(message: string, pointer: string): AutomationError {
  return new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  body: Record<string, unknown>,
  key: string,
  opts: { allowEmpty?: boolean; maxLength?: number } = {},
): string {
  const value = body[key];
  if (typeof value !== 'string') throw badArgument(`${key} 必须为字符串`, `/${key}`);
  if (opts.allowEmpty !== true && value.length === 0) {
    throw badArgument(`${key} 不能为空`, `/${key}`);
  }
  if (opts.maxLength !== undefined && value.length > opts.maxLength) {
    throw badArgument(`${key} 超出长度上限`, `/${key}`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  opts: { maxLength?: number } = {},
): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw badArgument(`${key} 必须为字符串`, `/${key}`);
  if (opts.maxLength !== undefined && value.length > opts.maxLength) {
    throw badArgument(`${key} 超出长度上限`, `/${key}`);
  }
  return value;
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw badArgument(`${key} 必须为布尔值`, `/${key}`);
  return value;
}

function optionalInteger(
  body: Record<string, unknown>,
  key: string,
  opts: { min?: number; max?: number } = {},
): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value)) {
    throw badArgument(`${key} 必须为整数`, `/${key}`);
  }
  if (opts.min !== undefined && value < opts.min) throw badArgument(`${key} 越界`, `/${key}`);
  if (opts.max !== undefined && value > opts.max) throw badArgument(`${key} 越界`, `/${key}`);
  return value;
}

function optionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw badArgument(`${key} 必须为字符串数组`, `/${key}`);
  }
  return value as string[];
}

/**
 * Host side of the optional Target Explorer UI. It speaks the same
 * ExplorerService as any future transport: connections get their own
 * principal, every request is validated, errors keep the shared SafeError
 * envelope, and the exact Fetch routes are registered on DSH's owner-only API
 * channel (no listener of our own, no client-supplied principal).
 */
export class ExplorerHttpHost {
  private readonly basePath: string;
  private readonly idleTimeoutMs: number;
  private readonly connections = new Map<string, ConnectionState>();
  private readonly disposers: Array<() => Promise<void> | void> = [];
  private sweepTimer: TimerHandle | null = null;
  private disposed = false;
  private started = false;

  constructor(private readonly options: ExplorerHttpHostOptions) {
    this.basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
    const configured = options.config.session.preview_ttl_ms;
    const fallback = Math.max(120_000, configured * MAX_IDLE_MULTIPLIER);
    this.idleTimeoutMs = options.idleTimeoutMs ?? Math.max(30_000, Math.min(fallback, 10 * 60_000));
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  /** Register all routes and return the single cleanup routine. */
  async start(): Promise<() => Promise<void>> {
    if (this.started) return () => this.dispose();
    this.started = true;
    const postRoutes: Array<{
      path: string;
      handler: (body: Record<string, unknown>, request: Request) => Promise<Response>;
    }> = [
      { path: '/connect', handler: (body) => this.handleConnect(body) },
      { path: '/disconnect', handler: (body, request) => this.handleDisconnect(body, request) },
      { path: '/targets', handler: (body, request) => this.handleTargets(body, request) },
      { path: '/preview/subscribe', handler: (body, request) => this.handlePreviewSubscribe(body, request) },
      { path: '/preview/refresh', handler: (body, request) => this.handlePreviewRefresh(body, request) },
      { path: '/preview/renew', handler: (body, request) => this.handlePreviewRenew(body, request) },
      {
        path: '/preview/unsubscribe',
        handler: (body, request) => this.handlePreviewUnsubscribe(body, request),
      },
      { path: '/leases', handler: (body, request) => this.handleLeases(body, request) },
      { path: '/lease/acquire', handler: (body, request) => this.handleLeaseAcquire(body, request) },
      { path: '/lease/renew', handler: (body, request) => this.handleLeaseRenew(body, request) },
      { path: '/lease/release', handler: (body, request) => this.handleLeaseRelease(body, request) },
      { path: '/control/release', handler: (body, request) => this.handleControlRelease(body, request) },
      { path: '/act', handler: (body, request) => this.handleAct(body, request) },
      { path: '/cases', handler: (body, request) => this.handleCases(body, request) },
      { path: '/memory/list', handler: (body, request) => this.handleMemoryList(body, request) },
      { path: '/memory/save', handler: (body, request) => this.handleMemorySave(body, request) },
      { path: '/memory/delete', handler: (body, request) => this.handleMemoryDelete(body, request) },
      {
        path: '/case-library/list',
        handler: (body, request) => this.handleCaseLibraryList(body, request),
      },
      {
        path: '/case-library/get',
        handler: (body, request) => this.handleCaseLibraryGet(body, request),
      },
      {
        path: '/case-library/save',
        handler: (body, request) => this.handleCaseLibrarySave(body, request),
      },
      {
        path: '/case-library/delete',
        handler: (body, request) => this.handleCaseLibraryDelete(body, request),
      },
      { path: '/terminal/exec', handler: (body, request) => this.handleTerminalExec(body, request) },
      {
        path: '/device/connect',
        handler: (body, request) => this.handleDeviceConnect(body, request),
      },
      {
        path: '/browser/debug/devices',
        handler: (_body, request) => this.handleBrowserDebugDevices(request),
      },
      { path: '/browser/debug/open', handler: (body, request) => this.handleBrowserDebugOpen(body, request) },
      { path: '/browser/debug/status', handler: (_body, request) => this.handleBrowserDebugStatus(request) },
      {
        path: '/browser/debug/screenshot',
        handler: (body, request) => this.handleBrowserDebugScreenshot(body, request),
      },
      {
        path: '/browser/debug/inspect',
        handler: (body, request) => this.handleBrowserDebugInspect(body, request),
      },
      {
        path: '/browser/debug/act',
        handler: (body, request) => this.handleBrowserDebugAct(body, request),
      },
      {
        path: '/browser/debug/navigate',
        handler: (body, request) => this.handleBrowserDebugNavigate(body, request),
      },
      {
        path: '/browser/debug/close',
        handler: (body, request) => this.handleBrowserDebugClose(body, request),
      },
      {
        // AutoTest 设备电量/性能只读入口：沿用同一连接鉴权与安全错误信封，
        // 只读取既有 MetricsRing 快照，不触发采样、不修改设备状态。
        path: '/device/performance',
        handler: (body, request) => this.handleDevicePerformance(body, request),
      },
      {
        path: '/settings/model',
        handler: (_body, request) => this.handleModelSettingsGet(request),
      },
      {
        path: '/settings/model/save',
        handler: (body, request) => this.handleModelSettingsSave(body, request),
      },
      {
        path: '/settings/safety',
        handler: (_body, request) => this.handleSafetyPolicyGet(request),
      },
      {
        path: '/settings/safety/save',
        handler: (body, request) => this.handleSafetyPolicySave(body, request),
      },
      {
        path: '/settings/safety/reset',
        handler: (_body, request) => this.handleSafetyPolicyReset(request),
      },
      { path: '/settings/endpoints', handler: (_body, request) => this.handleEndpointSettingsGet(request) },
      {
        path: '/settings/endpoints/save',
        handler: (body, request) => this.handleEndpointSettingsSave(body, request),
      },
      { path: '/settings/humanize', handler: (_body, request) => this.handleHumanizeSettingsGet(request) },
      {
        path: '/settings/humanize/save',
        handler: (body, request) => this.handleHumanizeSettingsSave(body, request),
      },
      { path: '/evidence', handler: (body, request) => this.handleEvidence(body, request) },
      {
        path: '/evidence/artifact',
        handler: (body, request) => this.handleEvidenceArtifact(body, request),
      },
      // AutoTest 真实任务与定时计划 API：均为追加路由，沿用同一连接鉴权与安全错误信封。
      { path: '/tasks/list', handler: (body, request) => this.handleTasksList(body, request) },
      { path: '/tasks/get', handler: (body, request) => this.handleTasksGet(body, request) },
      { path: '/tasks/run', handler: (body, request) => this.handleTasksRun(body, request) },
      { path: '/tasks/cancel', handler: (body, request) => this.handleTasksCancel(body, request) },
      { path: '/tasks/config', handler: (body, request) => this.handleTasksConfig(body, request) },
      {
        path: '/tasks/config/save',
        handler: (body, request) => this.handleTasksConfigSave(body, request),
      },
      {
        path: '/schedules/list',
        handler: (body, request) => this.handleSchedulesList(body, request),
      },
      {
        path: '/schedules/save',
        handler: (body, request) => this.handleSchedulesSave(body, request),
      },
      {
        path: '/schedules/delete',
        handler: (body, request) => this.handleSchedulesDelete(body, request),
      },
      { path: '/schedules/run', handler: (body, request) => this.handleSchedulesRun(body, request) },
    ];
    try {
      for (const route of postRoutes) {
        const disposer = this.options.registry.register({
          path: `${this.basePath}${route.path}`,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: (request) => this.runPost(request, route.handler),
        });
        if (disposer) this.disposers.push(disposer);
      }
      const artifactDisposer = this.options.registry.register({
        path: `${this.basePath}/artifact`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => this.runArtifact(request),
      });
      if (artifactDisposer) this.disposers.push(artifactDisposer);
      const streamDisposer = this.options.registry.register({
        path: `${this.basePath}/preview/stream`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => this.runPreviewStream(request),
      });
      if (streamDisposer) this.disposers.push(streamDisposer);
    } catch (error) {
      await this.disposeRoutes();
      this.started = false;
      throw error;
    }
    this.scheduleSweep();
    this.options.onAvailabilityChange?.(true);
    return () => this.dispose();
  }

  private async disposeRoutes(): Promise<void> {
    while (this.disposers.length > 0) {
      const disposer = this.disposers.pop();
      if (!disposer) continue;
      try {
        await disposer();
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  private scheduleSweep(): void {
    if (this.disposed) return;
    const interval = Math.max(
      SWEEP_INTERVAL_MIN_MS,
      Math.min(SWEEP_INTERVAL_MAX_MS, Math.floor(this.idleTimeoutMs / 4)),
    );
    this.sweepTimer = this.options.clock.setTimeout(() => {
      this.sweepTimer = null;
      if (this.disposed) return;
      this.sweepIdleConnections();
      this.scheduleSweep();
    }, interval);
  }

  private sweepIdleConnections(): void {
    const now = this.options.clock.mono_now_ms();
    for (const connection of [...this.connections.values()]) {
      if (now - connection.lastSeenMonoMs < this.idleTimeoutMs) continue;
      // No request for the whole idle window means the page is gone (or
      // asleep). Release its previews/control attachments to stop capture.
      void this.closeConnection(connection.id, 'connection_idle_timeout');
    }
  }

  private newId(): string {
    return this.options.newId ? this.options.newId() : randomUUID();
  }

  private touch(connection: ConnectionState): void {
    connection.lastSeenMonoMs = this.options.clock.mono_now_ms();
  }

  private async closeConnection(id: string, reason: string): Promise<boolean> {
    const connection = this.connections.get(id);
    if (!connection) return false;
    this.connections.delete(id);
    connection.closed = true;
    try {
      // Abort in-flight host work for this connection before releasing its
      // subscriptions and control attachments.
      connection.abort.abort(new Error(reason));
      await this.options.explorer.disconnectConnection(id);
    } catch (error) {
      this.options.onError?.(error);
    }
    return true;
  }

  private contextFor(connection: ConnectionState): ExplorerConnContext {
    return {
      signal: connection.abort.signal,
      principal: connection.id,
      connection_id: connection.id,
    };
  }

  private requireConnection(request: Request): ConnectionState {
    const id = request.headers.get(CONNECTION_HEADER);
    if (id === null || id.length === 0) {
      throw new AutomationError('PERMISSION_DENIED', '缺少 Explorer 连接标识，请先建立连接', {
        retryable: false,
        details: { reason: 'connection_required' },
      });
    }
    const connection = this.connections.get(id);
    if (!connection || connection.closed) {
      throw new AutomationError('PERMISSION_DENIED', 'Explorer 连接不存在或已过期', {
        retryable: false,
        details: { reason: 'connection_unknown' },
      });
    }
    this.touch(connection);
    return connection;
  }

  private async readJsonBody(
    request: Request,
    opts: { allowEmpty?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const declared = request.headers.get('content-length');
    if (declared !== null) {
      const bytes = Number(declared);
      if (Number.isFinite(bytes) && bytes > MAX_BODY_BYTES) {
        throw new AutomationError('RESOURCE_LIMIT', '请求体过大', {
          retryable: false,
          details: { reason: 'body_too_large', limit_bytes: MAX_BODY_BYTES },
        });
      }
    }
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      throw new AutomationError('RESOURCE_LIMIT', '请求体过大', {
        retryable: false,
        details: { reason: 'body_too_large', limit_bytes: MAX_BODY_BYTES },
      });
    }
    if (text.length === 0) {
      if (opts.allowEmpty) return {};
      throw badArgument('请求体不能为空', '/');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw badArgument('请求体不是合法 JSON', '/');
    }
    if (!isRecord(parsed)) throw badArgument('请求体必须为 JSON 对象', '/');
    return parsed;
  }

  private async runPost(
    request: Request,
    handler: (body: Record<string, unknown>, request: Request) => Promise<Response>,
  ): Promise<Response> {
    try {
      // sendBeacon posts a text/plain body without custom headers; the route
      // itself is already owner-authenticated, so JSON parsing is sufficient.
      const allowEmpty = new URL(request.url).pathname.endsWith('/disconnect');
      const body = await this.readJsonBody(request, { allowEmpty });
      return await handler(body, request);
    } catch (error) {
      return failureResponse(error);
    }
  }

  private async handleConnect(_body: Record<string, unknown>): Promise<Response> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'Explorer 服务已停止', {
        retryable: true,
        details: { reason: 'disposed' },
      });
    }
    const id = this.newId();
    const connection: ConnectionState = {
      id,
      abort: new AbortController(),
      lastSeenMonoMs: this.options.clock.mono_now_ms(),
      closed: false,
    };
    this.connections.set(id, connection);
    const explorerConfig = this.options.config.ui.explorer;
    return ok({
      connection_id: id,
      config: {
        thumbnail_fps: explorerConfig.thumbnail_fps,
        full_preview_on_demand: explorerConfig.full_preview_on_demand,
        max_targets_grid: explorerConfig.max_targets_grid,
        allow_shared_writes: this.options.config.safety.allow_shared_writes,
        preview_ttl_ms: this.options.config.session.preview_ttl_ms,
        idle_timeout_ms: this.idleTimeoutMs,
      },
      server_time_ms: this.options.clock.wall_now_ms(),
    });
  }

  private async handleDisconnect(body: Record<string, unknown>, request: Request): Promise<Response> {
    const fromHeader = request.headers.get(CONNECTION_HEADER);
    const fromBody = optionalString(body, 'connection_id');
    const id = fromHeader ?? fromBody;
    if (!id) throw badArgument('缺少连接标识', '/connection_id');
    const disconnected = await this.closeConnection(id, 'client_disconnect');
    return ok({ disconnected });
  }

  private async handleTargets(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const platform = optionalString(body, 'platform');
    const transport = optionalString(body, 'transport');
    const cursor = optionalString(body, 'cursor');
    const limit = optionalInteger(body, 'limit', { min: 1, max: 100 });
    const refresh = optionalBoolean(body, 'refresh');
    const result = await this.options.explorer.listTargets(
      {
        ...(platform !== undefined ? { platform: platform as never } : {}),
        ...(transport !== undefined ? { transport: transport as never } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(refresh !== undefined ? { refresh } : {}),
      },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handlePreviewSubscribe(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = requireString(body, 'target_id', { maxLength: 512 });
    const mode = requireString(body, 'mode');
    if (mode !== 'thumb' && mode !== 'full') throw badArgument('mode 必须为 thumb 或 full', '/mode');
    const includeTree = optionalBoolean(body, 'include_tree');
    const framePath = optionalStringArray(body, 'frame_path');
    const waitMs = optionalInteger(body, 'wait_ms', { min: 0, max: 10_000 }) ?? 1_500;
    const ctx = this.contextFor(connection);
    const result = await this.options.explorer.openPreview(
      {
        target_id: targetId,
        mode,
        ...(includeTree !== undefined ? { include_tree: includeTree } : {}),
        ...(framePath !== undefined ? { frame_path: framePath } : {}),
        wait_ms: waitMs,
      },
      ctx,
    );
    const payload: PreviewPayload = {
      subscription_id: result.subscription_id,
      ttl_ms: result.ttl_ms,
      expires_at_mono_ms: result.expires_at_mono_ms,
      version: result.version,
      changed: result.changed,
      view: result.view,
    };
    return ok(payload);
  }

  private async handlePreviewRefresh(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const ids = body['subscription_ids'];
    if (!Array.isArray(ids) || ids.length > 64 || ids.some((id) => typeof id !== 'string')) {
      throw badArgument('subscription_ids 必须为不超过 64 项的字符串数组', '/subscription_ids');
    }
    const ctx = this.contextFor(connection);
    // The panel opts into compact polling: unchanged items omit the large
    // element/tree arrays while legacy callers still receive full views.
    const compact = optionalBoolean(body, 'compact') ?? false;
    const result = await this.options.explorer.refreshPreviews(ids as string[], ctx, {
      ...(compact ? { compact: true } : {}),
    });
    const now = this.options.clock.mono_now_ms();
    const items: Array<PreviewRefreshItem> = [];
    for (const item of result.items) {
      let normalized = item;
      // Sliding renewal keeps a actively polled preview alive without a
      // second round trip; a tab that stops polling still expires at TTL.
      if (item.expires_at_mono_ms - now < item.ttl_ms / 2) {
        try {
          const renewed = await this.options.explorer.renewPreview(item.subscription_id, ctx);
          normalized = {
            ...item,
            ttl_ms: renewed.ttl_ms,
            expires_at_mono_ms: renewed.expires_at_mono_ms,
          };
        } catch {
          // TTL raced with expiry; the refresh result/error below still tells
          // the client to drop or re-subscribe this preview.
        }
      }
      items.push(normalized);
    }
    return ok({ items, errors: result.errors });
  }

  private async handlePreviewRenew(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const subscriptionId = requireString(body, 'subscription_id', { maxLength: 256 });
    const result = await this.options.explorer.renewPreview(subscriptionId, this.contextFor(connection));
    return ok(result);
  }

  private async handlePreviewUnsubscribe(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const subscriptionId = requireString(body, 'subscription_id', { maxLength: 256 });
    await this.options.explorer.unsubscribePreview(subscriptionId, this.contextFor(connection));
    return ok({ unsubscribed: true });
  }

  private async handleLeases(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = requireString(body, 'target_id', { maxLength: 512 });
    const result = await this.options.explorer.inspectLeases(targetId, this.contextFor(connection));
    return ok({ ...result, allow_shared_writes: this.options.config.safety.allow_shared_writes });
  }

  private async handleLeaseAcquire(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = requireString(body, 'target_id', { maxLength: 512 });
    const mode = requireString(body, 'mode');
    if (mode !== 'exclusive' && mode !== 'shared') {
      throw badArgument('mode 必须为 exclusive 或 shared', '/mode');
    }
    const ttl = optionalInteger(body, 'ttl_ms', { min: 1_000, max: 3_600_000 });
    const result = await this.options.explorer.acquireLease(
      { target_id: targetId, mode, ...(ttl !== undefined ? { ttl_ms: ttl } : {}) },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleLeaseRenew(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const leaseId = requireString(body, 'lease_id', { maxLength: 256 });
    const ttl = optionalInteger(body, 'ttl_ms', { min: 1_000, max: 3_600_000 });
    if (ttl === undefined) throw badArgument('ttl_ms 必须提供', '/ttl_ms');
    const result = await this.options.explorer.renewLease(leaseId, ttl, this.contextFor(connection));
    return ok(result);
  }

  private async handleLeaseRelease(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const leaseId = requireString(body, 'lease_id', { maxLength: 256 });
    const result = await this.options.explorer.releaseLease(leaseId, this.contextFor(connection));
    return ok(result);
  }

  private async handleControlRelease(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = requireString(body, 'target_id', { maxLength: 512 });
    const result = await this.options.explorer.releaseControl(targetId, this.contextFor(connection));
    return ok(result);
  }

  private async handleAct(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    // Validate only the outer shape; ActionService validates the full action
    // schema, lease ownership, safety policy and idempotency exactly as it
    // does for agent tools. A wire cmd_id is stripped by ExplorerService.act.
    requireString(body, 'target_id', { maxLength: 512 });
    requireString(body, 'lease_id', { maxLength: 256 });
    requireString(body, 'action', { maxLength: 64 });
    const { cmd_id: _ignored, ...rest } = body;
    const result = await this.options.explorer.act(
      rest as unknown as Parameters<ExplorerService['act']>[0],
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleCases(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const limit = optionalInteger(body, 'limit', { min: 1, max: 200 });
    const cursor = optionalString(body, 'cursor');
    const result = await this.options.explorer.listCases(
      { ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor } : {}) },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleEvidence(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const caseId = requireString(body, 'case_id', { maxLength: 512 });
    const artifactPath = optionalString(body, 'artifact_path', { maxLength: 1_024 });
    const result = await this.options.explorer.getEvidence(
      { case_id: caseId, ...(artifactPath !== undefined ? { artifact_path: artifactPath } : {}) },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleEvidenceArtifact(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const caseId = requireString(body, 'case_id', { maxLength: 512 });
    const artifactPath = requireString(body, 'path', { maxLength: 1_024 });
    const result = await this.options.explorer.getEvidenceArtifact(
      { case_id: caseId, path: artifactPath },
      this.contextFor(connection),
    );
    return ok(result);
  }

  // 工作台用户数据 API：沿用与 /act 相同的连接鉴权与安全错误信封，
  // 字段级校验（DSL/记忆候选/上下文）统一由 WorkbenchService 执行。
  private async handleMemoryList(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = optionalString(body, 'target_id', { maxLength: 512 });
    const query = optionalString(body, 'query', { maxLength: 200 });
    const limit = optionalInteger(body, 'limit', { min: 1, max: 500 });
    const offset = optionalInteger(body, 'offset', { min: 0, max: 1_000_000 });
    const framePath = optionalStringArray(body, 'frame_path');
    const kind = optionalString(body, 'kind', { maxLength: 32 });
    const transport = optionalString(body, 'transport', { maxLength: 32 });
    const terminal = optionalString(body, 'terminal', { maxLength: 256 });
    const result = await this.options.explorer.listMemory(
      {
        ...(targetId !== undefined && targetId.length > 0 ? { target_id: targetId } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(framePath !== undefined ? { frame_path: framePath } : {}),
        ...(kind !== undefined && kind.length > 0 ? { kind } : {}),
        ...(transport !== undefined && transport.length > 0 ? { transport } : {}),
        ...(terminal !== undefined && terminal.length > 0 ? { terminal } : {}),
      },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleMemorySave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.saveMemory(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleMemoryDelete(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.deleteMemory(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleCaseLibraryList(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const limit = optionalInteger(body, 'limit', { min: 1, max: 200 });
    const query = optionalString(body, 'query', { maxLength: 200 });
    const result = await this.options.explorer.listCaseDefinitions(
      { ...(limit !== undefined ? { limit } : {}), ...(query !== undefined ? { query } : {}) },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleCaseLibraryGet(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.getCaseDefinition(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleCaseLibrarySave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.saveCaseDefinition(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleCaseLibraryDelete(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.deleteCaseDefinition(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleTerminalExec(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.executeTerminal(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleBrowserDebugDevices(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.listBrowserDebugDevices(this.contextFor(connection)));
  }
  private async handleBrowserDebugOpen(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.openBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleBrowserDebugStatus(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.getBrowserDebugStatus(this.contextFor(connection)));
  }
  private async handleBrowserDebugScreenshot(
    body: Record<string, unknown>,
    request: Request,
  ): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.screenshotBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleBrowserDebugClose(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.closeBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleBrowserDebugInspect(
    body: Record<string, unknown>,
    request: Request,
  ): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.inspectBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleBrowserDebugAct(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.actBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleBrowserDebugNavigate(
    body: Record<string, unknown>,
    request: Request,
  ): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.navigateBrowserDebug(body, this.contextFor(connection)));
  }
  private async handleDeviceConnect(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.connectRemoteDevice(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleDevicePerformance(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const targetId = requireString(body, 'target_id', { maxLength: 512 });
    const windowMs = optionalInteger(body, 'window_ms', { min: 100, max: 86_400_000 });
    const result = await this.options.explorer.getDevicePerformance(
      { target_id: targetId, ...(windowMs !== undefined ? { window_ms: windowMs } : {}) },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleModelSettingsGet(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.getLocalModelSettings(this.contextFor(connection));
    return ok(result);
  }

  private async handleModelSettingsSave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.saveLocalModelSettings(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleSafetyPolicyGet(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.getSafetyPolicy(this.contextFor(connection));
    return ok(result);
  }

  private async handleSafetyPolicySave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.saveSafetyPolicy(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleSafetyPolicyReset(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.resetSafetyPolicy(this.contextFor(connection));
    return ok(result);
  }

  private async handleEndpointSettingsGet(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.getEndpointSettings(this.contextFor(connection)));
  }

  private async handleEndpointSettingsSave(
    body: Record<string, unknown>,
    request: Request,
  ): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.saveEndpointSettings(body, this.contextFor(connection)));
  }

  private async handleHumanizeSettingsGet(request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.getHumanizeSettings(this.contextFor(connection)));
  }

  private async handleHumanizeSettingsSave(
    body: Record<string, unknown>,
    request: Request,
  ): Promise<Response> {
    const connection = this.requireConnection(request);
    return ok(await this.options.explorer.saveHumanizeSettings(body, this.contextFor(connection)));
  }

  // AutoTest 任务/计划路由：连接校验与参数外形校验在 HTTP 层完成，来源/DSL/计划语义
  // 由 TaskService 统一校验并持久化；断连不会取消已提交的任务。
  private async handleTasksList(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const limit = optionalInteger(body, 'limit', { min: 1, max: 100 });
    const cursor = optionalString(body, 'cursor', { maxLength: 1024 });
    const result = await this.options.explorer.listTasks(
      {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async handleTasksGet(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const runId = requireString(body, 'run_id', { maxLength: 64 });
    const result = await this.options.explorer.getTask({ run_id: runId }, this.contextFor(connection));
    return ok(result);
  }

  private async handleTasksRun(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    // target_ids 数组/来源互斥/name 长度等由 TaskService 校验并返回带 pointer 的安全错误。
    const result = await this.options.explorer.runTask(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleTasksCancel(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const runId = requireString(body, 'run_id', { maxLength: 64 });
    const result = await this.options.explorer.cancelTask({ run_id: runId }, this.contextFor(connection));
    return ok(result);
  }

  private async handleTasksConfig(_body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.getTaskConfig(this.contextFor(connection));
    return ok(result);
  }

  private async handleTasksConfigSave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const concurrency = optionalInteger(body, 'concurrency', { min: 1, max: 8 });
    if (concurrency === undefined) throw badArgument('concurrency 必须提供', '/concurrency');
    const result = await this.options.explorer.saveTaskConfig({ concurrency }, this.contextFor(connection));
    return ok(result);
  }

  private async handleSchedulesList(_body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.listSchedules(this.contextFor(connection));
    return ok(result);
  }

  private async handleSchedulesSave(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.saveSchedule(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleSchedulesDelete(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const result = await this.options.explorer.deleteSchedule(body, this.contextFor(connection));
    return ok(result);
  }

  private async handleSchedulesRun(body: Record<string, unknown>, request: Request): Promise<Response> {
    const connection = this.requireConnection(request);
    const scheduleId = requireString(body, 'schedule_id', { maxLength: 64 });
    const result = await this.options.explorer.runScheduleNow(
      { schedule_id: scheduleId },
      this.contextFor(connection),
    );
    return ok(result);
  }

  private async runArtifact(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const uri = url.searchParams.get('uri');
      const connectionId = url.searchParams.get('connection');
      if (!uri || !connectionId) throw badArgument('缺少 uri 或 connection', '/uri');
      const connection = this.connections.get(connectionId);
      if (!connection || connection.closed) {
        throw new AutomationError('ARTIFACT_NOT_FOUND', '预览图像不存在或连接已过期', {
          retryable: false,
          details: { reason: 'connection_unknown' },
        });
      }
      this.touch(connection);
      const image = await this.options.explorer.readPreviewImage(uri, this.contextFor(connection));
      // Buffer/Uint8Array from the artifact reader is already the response
      // body; do not copy the whole screenshot again just to wrap it.
      return new Response(image.bytes as unknown as BodyInit, {
        status: 200,
        headers: {
          'content-type': image.media_type,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (error) {
      return failureResponse(error);
    }
  }

  /**
   * 已鉴权的 GET MJPEG 图片流：一个预览订阅对应一个长连接，客户端断开、
   * 订阅过期或 Host 释放连接时都必须停止生成器并让底层响应结束。
   * 浏览器 <img> 原生解析 multipart/x-mixed-replace，无需逐帧 JSON/base64。
   */
  private async runPreviewStream(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const subscriptionId = url.searchParams.get('subscription_id');
      const connectionId = url.searchParams.get('connection');
      if (!subscriptionId || !connectionId)
        throw badArgument('缺少 subscription_id 或 connection', '/subscription_id');
      const connection = this.connections.get(connectionId);
      if (!connection || connection.closed) {
        throw new AutomationError('PERMISSION_DENIED', 'Explorer 连接不存在或已过期', {
          retryable: false,
          details: { reason: 'connection_unknown' },
        });
      }
      this.touch(connection);
      const baseCtx = this.contextFor(connection);
      const streamAbort = new AbortController();
      const signal = AbortSignal.any([request.signal, baseCtx.signal, streamAbort.signal]);
      const ctx: ExplorerConnContext = { ...baseCtx, signal };
      // 在返回 200 前先同步校验订阅归属，权限错误仍按正常 JSON 错误响应。
      this.options.explorer.validatePreviewStream(subscriptionId, ctx);
      const iterator = this.options.explorer
        .streamPreview(subscriptionId, ctx, signal)
        [Symbol.asyncIterator]();
      const boundary = `dsh-${this.newId()
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 32)}`;
      const encoder = new TextEncoder();
      // 每写完一帧立刻追加下一个 boundary 起始行：浏览器 multipart 图片
      // 解码器需要看到当前 part 的边界才会立即绘制，不能等下一帧（界面
      // 稳定时下一帧可能很久才来）。下一帧只写 header+data，复用这个边界。
      const suffix = encoder.encode(`\r\n--${boundary}\r\n`);
      const firstBoundary = encoder.encode(`--${boundary}\r\n`);
      let firstPart = true;
      let closed = false;
      const closeIterator = (): void => {
        if (closed) return;
        closed = true;
        streamAbort.abort();
        void iterator.return?.(undefined).catch(() => undefined);
      };
      const body = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            for (;;) {
              if (signal.aborted) {
                closeIterator();
                controller.close();
                return;
              }
              let next: IteratorResult<import('./explorer-service.js').PreviewStreamEvent>;
              try {
                next = await iterator.next();
              } catch (error) {
                if (signal.aborted) {
                  closeIterator();
                  controller.close();
                  return;
                }
                throw error;
              }
              if (next.done) {
                controller.close();
                return;
              }
              this.touch(connection);
              if (next.value.kind === 'heartbeat') {
                // 心跳不写额外字节，只续活动时间；再次 pull 会等待新帧。
                return;
              }
              const frame = next.value.frame;
              const header = encoder.encode(
                `Content-Type: ${frame.image.mime}\r\n` +
                  `Content-Length: ${frame.image.data.byteLength}\r\n` +
                  `X-Frame-Seq: ${frame.seq}\r\n` +
                  `X-Frame-Tier: ${frame.tier}\r\n` +
                  `\r\n`,
              );
              // 分块入队避免把整张 JPEG 再复制一遍；Content-Length 让
              // multipart 消费方正确切帧，浏览器会连续覆盖同一 <img>。
              if (firstPart) controller.enqueue(firstBoundary);
              firstPart = false;
              controller.enqueue(header);
              controller.enqueue(frame.image.data);
              controller.enqueue(suffix);
              return;
            }
          } catch (error) {
            if (!signal.aborted) {
              closed = true;
              controller.error(error);
            } else {
              closeIterator();
              controller.close();
            }
          }
        },
        cancel: () => {
          closeIterator();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
          'cache-control': 'private, no-store, no-cache, must-revalidate',
          pragma: 'no-cache',
          // DSH WebServer 的压缩中间件对 SSE 显式跳过；multipart 流同样
          // 必须关闭压缩，否则代理会把多帧缓冲到连接结束才开始发送。
          'content-encoding': 'identity',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (error) {
      return failureResponse(error);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sweepTimer) {
      this.sweepTimer.cancel();
      this.sweepTimer = null;
    }
    for (const id of [...this.connections.keys()]) {
      await this.closeConnection(id, 'host_disposed');
    }
    await this.disposeRoutes();
    if (this.started) this.options.onAvailabilityChange?.(false, 'explorer_host_disposed');
    this.started = false;
  }
}
