import { AutomationError } from '../../src/contracts/errors.js';
import type {
  AdapterActOutcome,
  AdapterHealth,
  AdapterMetricsBatch,
  AdapterPort,
  AdapterProbe,
  AdapterSession,
  CapturePairProof,
  CaptureRequest,
  CoordinateModel,
  OpenSessionRequest,
  OperationContext,
  RawCapture,
  RawNode,
  RawStructure,
} from '../../src/contracts/raw.js';
import type {
  CapabilityName,
  FramePath,
  MetricsRequest,
  TargetDescriptor,
  TargetKind,
  Transport,
} from '../../src/contracts/types.js';
import type {
  Clock,
  HostPorts,
  IdPort,
  IdPrefix,
  LoggerPort,
  LogFields,
  ProcessPort,
  ProcessHandle,
  SecretsPort,
  TimerHandle,
  WorkspacePort,
} from '../../src/ports/core.js';
import { encodePng } from '../../src/core/image-codec.js';
import { sha256, sha256Jcs } from '../../src/core/canonical.js';
import { Redactor } from '../../src/core/redactor.js';
import type { DependencyServiceOptions } from '../../src/core/dependency-service.js';

/** 测试替身不依赖宿主机 SDK；构造测试引擎时注入全部就绪的探针，保证 Linux CI 与本地一致。 */
export const fakeDependencyOptions: DependencyServiceOptions = {
  probeAdb: () => true,
  probeModule: () => true,
  probeService: async () => true,
  probeIphoneControl: () => true,
};

export class FakeClock implements Clock {
  private mono: number;
  private readonly wallBase: number;
  private timers: Array<{ id: number; due: number; callback: () => void; cancelled: boolean }> = [];
  private nextId = 1;

  constructor(startWall = 1_700_000_000_000, startMono = 0) {
    this.wallBase = startWall - startMono;
    this.mono = startMono;
  }

  wall_now_ms(): number {
    return this.wallBase + this.mono;
  }

  mono_now_ms(): number {
    return this.mono;
  }

  setTimeout(callback: () => void, delay_ms: number): TimerHandle {
    const entry = { id: this.nextId++, due: this.mono + Math.max(0, delay_ms), callback, cancelled: false };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        this.timers = this.timers.filter((timer) => timer.id !== entry.id);
      },
    };
  }

  /** Advance synchronously and run every due timer at its exact timestamp. */
  advance(ms: number): void {
    const target = this.mono + Math.max(0, ms);
    for (;;) {
      this.timers = this.timers.filter((timer) => !timer.cancelled);
      this.timers.sort((a, b) => a.due - b.due || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.due > target) break;
      this.timers.shift();
      this.mono = Math.max(this.mono, next.due);
      next.callback();
    }
    this.mono = target;
  }

  async flush(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  }

  async advanceAsync(ms: number, flushRounds = 20): Promise<void> {
    this.advance(ms);
    await this.flush(flushRounds);
  }

  pendingTimerCount(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

export class FakeIds implements IdPort {
  private counter = 0;
  private readonly counters = new Map<string, number>();

  next(prefix: IdPrefix): string {
    this.counter += 1;
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    if (prefix === 'case' || prefix === 'case-run') {
      return `case-${String(n).padStart(4, '0')}`;
    }
    return `${prefix}-${String(n).padStart(4, '0')}`;
  }
}

export class FakeLogger implements LoggerPort {
  readonly entries: Array<{ level: string; event: string; fields: LogFields }> = [];
  log(level: 'debug' | 'info' | 'warn' | 'error', event: string, fields: LogFields): void {
    this.entries.push({ level, event, fields: { ...fields } });
  }
}

export class FakeWorkspace implements WorkspacePort {
  constructor(
    public workspace_root: string | null,
    public data_dir: string,
    public evidence_root: string | null = workspace_root ? `${workspace_root}/automation-evidence` : null,
  ) {}

  async getWorkspaceRoot(): Promise<string | null> {
    return this.workspace_root;
  }

  async getDataDir(): Promise<string> {
    return this.data_dir;
  }

  async resolveEvidenceRoot(configured: string | null): Promise<string> {
    if (configured) return configured;
    if (!this.evidence_root) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不可用', {
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    return this.evidence_root;
  }
}

export class FakeSecrets implements SecretsPort {
  constructor(private readonly values: Record<string, string> = {}) {}
  async get(ref: string): Promise<string | null> {
    return this.values[ref] ?? null;
  }
  async has(ref: string): Promise<boolean> {
    return ref in this.values;
  }
}

export class FakeProcessPort implements ProcessPort {
  spawned: Array<{ command: string; args: string[] }> = [];
  async spawnOwned(spec: { command: string; args: string[] }): Promise<ProcessHandle> {
    this.spawned.push({ command: spec.command, args: [...spec.args] });
    throw new Error('FakeProcessPort.spawnOwned is not expected in this test');
  }
  async httpFetch(): Promise<never> {
    throw new Error('FakeProcessPort.httpFetch is not expected in this test');
  }
}

export interface FakeScreen {
  width: number;
  height: number;
  color: [number, number, number];
  nodes: RawNode[];
  geometry: Record<string, unknown>;
  foreground?: string;
  url?: string;
}

export interface FakeAdapterOptions {
  adapter_id?: string;
  kind?: TargetKind;
  transport?: Transport;
  target_ids?: string[];
  /** 可选稳定设备 serial，供远程终端与通道合并测试模拟真实设备标识。 */
  serial?: string;
  /** 模拟 Appium 等 iOS 通道发现阶段拿不到前台 bundle（scope 无 package/app）。 */
  omitScopePackage?: boolean;
  capabilities?: CapabilityName[];
  available?: boolean;
  screen?: Partial<FakeScreen>;
  mutateOnAct?: boolean;
  pairProof?: (req: CaptureRequest, rawFp: string, token: string) => CapturePairProof;
}

export function rgbaSolid(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = rgb[0];
    rgba[i + 1] = rgb[1];
    rgba[i + 2] = rgb[2];
    rgba[i + 3] = 255;
  }
  return rgba;
}

export function defaultNodes(prefix = '登录'): RawNode[] {
  return [
    {
      node_id: 'n-button',
      frame_path: ['main'],
      role: 'button',
      name: `${prefix}按钮`,
      text: prefix,
      resource_id: 'btn_login',
      bounds: { x: 8, y: 8, w: 40, h: 20 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: false,
      sensitive: false,
      locator: { type: 'id', value: 'btn_login' },
    },
    {
      node_id: 'n-user',
      frame_path: ['main'],
      role: 'textbox',
      name: '用户名',
      resource_id: 'input_user',
      bounds: { x: 8, y: 32, w: 40, h: 16 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: true,
      sensitive: false,
      locator: { type: 'id', value: 'input_user' },
    },
    {
      node_id: 'n-pass',
      frame_path: ['main'],
      role: 'textbox',
      name: '密码',
      text: 'hunter2-secret',
      resource_id: 'input_pass',
      bounds: { x: 8, y: 52, w: 40, h: 16 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: true,
      sensitive: true,
      locator: { type: 'id', value: 'input_pass' },
    },
    {
      node_id: 'n-text',
      frame_path: ['main'],
      role: 'text',
      name: '提示',
      text: '欢迎使用',
      bounds: { x: 8, y: 72, w: 48, h: 12 },
      enabled: true,
      visible: true,
      clickable: false,
      inputable: false,
      sensitive: false,
      locator: { type: 'text', value: '欢迎使用' },
    },
  ];
}

/**
 * Deterministic in-memory reference adapter with scriptable screen, pair proof
 * and action outcomes. Test-only; not imported by production runtime modules.
 */
export class FakeAdapter implements AdapterPort {
  readonly adapter_id: string;
  readonly kind: TargetKind;
  readonly transport: Transport;
  private readonly targetIds: string[];
  private readonly serial: string | undefined;
  private readonly omitScopePackage: boolean;
  private readonly caps: CapabilityName[];
  available: boolean;
  screen: FakeScreen;
  mutateOnAct: boolean;
  pairProofOverride?: FakeAdapterOptions['pairProof'];
  private screenVersion = 0;
  private closedSessions = new Set<string>();
  private refCounter = 0;
  readonly sessions = new Map<string, AdapterSession>();
  readonly actCalls: Array<import('../../src/contracts/raw.js').ActionCommandDispatch> = [];
  readonly captureRequests: CaptureRequest[] = [];
  readonly openSessionRequests: OpenSessionRequest[] = [];
  actOutcomes: AdapterActOutcome[] = [];
  actError: unknown = null;
  captureError: unknown = null;
  metricsCalls = 0;
  healthCalls = 0;
  disposed = false;
  /** Optional async gate for deterministic concurrency tests. */
  actGate: Promise<void> | null = null;
  captureDelayGate: Promise<void> | null = null;
  private capturedWallBase = 0;

  constructor(options: FakeAdapterOptions = {}) {
    this.adapter_id = options.adapter_id ?? 'fake';
    this.kind = options.kind ?? 'android';
    this.transport = options.transport ?? 'adb';
    this.targetIds = options.target_ids ?? [`${this.kind}-fake-1`];
    this.serial = options.serial;
    this.omitScopePackage = options.omitScopePackage ?? false;
    this.caps = options.capabilities ?? [
      'screenshot',
      'ui_tree',
      'input',
      'gesture',
      'text_input',
      'set_text',
      'key_events',
      'launch',
      'foreground_app',
      'coordinate_transform',
      'metrics',
    ];
    this.available = options.available ?? true;
    this.mutateOnAct = options.mutateOnAct ?? false;
    this.pairProofOverride = options.pairProof;
    this.screen = {
      width: 64,
      height: 96,
      color: [32, 64, 128],
      nodes: defaultNodes(),
      geometry: { viewport: [64, 96], dpr: 1, rotation: 0 },
      foreground: 'com.example.app',
      ...options.screen,
    };
    if (options.screen?.nodes) this.screen.nodes = options.screen.nodes.map((node) => ({ ...node }));
  }

  private makeTarget(target_id: string): TargetDescriptor {
    return {
      target_id,
      kind: this.kind,
      transport: this.transport,
      display_name: 'Fake target',
      status: this.available ? 'ready' : 'unavailable',
      capabilities: [...this.caps],
      scope: {
        ...((this.kind === 'android' ||
          this.kind === 'harmony' ||
          this.kind === 'webview' ||
          this.kind === 'ios') &&
        !this.omitScopePackage
          ? {
              package: this.screen.foreground ?? 'com.example.app',
              app: this.screen.foreground ?? 'com.example.app',
              ...(this.serial !== undefined ? { serial: this.serial } : {}),
            }
          : {}),
        ...(this.serial !== undefined && this.omitScopePackage ? { serial: this.serial } : {}),
        ...(this.kind === 'web' || this.kind === 'webview'
          ? { origin: this.screen.url ? new URL(this.screen.url).origin : 'about:blank' }
          : {}),
      },
      metadata: {
        ...(this.screen.foreground && !this.omitScopePackage ? { package: this.screen.foreground } : {}),
        ...(this.screen.url ? { url_origin: new URL(this.screen.url).origin } : {}),
      },
    };
  }

  async probe(_ctx: OperationContext): Promise<AdapterProbe> {
    return {
      adapter_id: this.adapter_id,
      kind: this.kind,
      adapter_version: 'fake-1',
      available: this.available,
      ...(this.available
        ? {}
        : {
            unavailable_reason: new AutomationError('ADAPTER_UNAVAILABLE', 'Fake adapter unavailable').safe,
          }),
      capabilities: [...this.caps],
      probed_at_ms: Date.now(),
      declared_limits: { serialized_ops: true },
    };
  }

  async listTargets(_ctx: OperationContext): Promise<TargetDescriptor[]> {
    return this.targetIds.map((id) => this.makeTarget(id));
  }

  async openSession(req: OpenSessionRequest, ctx: OperationContext): Promise<AdapterSession> {
    void ctx;
    this.openSessionRequests.push(req);
    const prior = this.sessions.get(req.session_id);
    if (prior) return prior;
    const adapterSession: AdapterSession = {
      adapter_id: this.adapter_id,
      target_id: req.target.target_id,
      session_id: req.session_id,
      kind: this.kind,
      opaque: { fakeSession: this.refCounter++ },
    };
    this.sessions.set(req.session_id, adapterSession);
    return adapterSession;
  }

  async closeSession(session: AdapterSession): Promise<void> {
    this.closedSessions.add(session.session_id);
    this.sessions.delete(session.session_id);
  }

  async getCapabilities(session: AdapterSession): Promise<CapabilityName[]> {
    if (this.closedSessions.has(session.session_id)) return [];
    return [...this.caps];
  }

  private model(epoch: string, framePath: FramePath = ['main']): CoordinateModel {
    const geometryDigest = sha256Jcs({
      epochMarker: 'fake-geometry',
      ...this.screen.geometry,
      w: this.screen.width,
      h: this.screen.height,
    });
    const id = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    return {
      model_id: `cm-${geometryDigest.slice(7, 15)}`,
      epoch,
      frame_path: framePath,
      capture_space: {
        space_id: 'fake.capture_px',
        unit: 'px',
        origin: 'top_left',
        width: this.screen.width,
        height: this.screen.height,
        device_pixel_ratio: 1,
        rotation: 0,
        epoch,
        geometry_digest: geometryDigest,
      },
      local_space: { space_id: 'fake.local_css', unit: 'px', frame_path: framePath },
      local_to_capture: { ...id },
      capture_to_local: { ...id },
      action_spaces: [
        {
          name: 'adb.touch',
          space_id: 'fake.touch',
          capture_to_action: { ...id },
          bounds: { width: this.screen.width, height: this.screen.height },
        },
      ],
      geometry_digest: geometryDigest,
    };
  }

  async getCoordinateModel(session: AdapterSession, frame_path: FramePath): Promise<CoordinateModel> {
    return this.model(session.session_id, frame_path);
  }

  private structure(req: CaptureRequest): RawStructure {
    // 父 frame 先出现；节点里出现的子 frame 自动补齐 frame 描述，供 switch_context 与
    // 断言上下文测试使用。默认节点全在 main，不会改变既有测试的 frames 结构。
    const framePaths: FramePath[] = [['main']];
    for (const node of this.screen.nodes) {
      if (framePaths.some((path) => path.join('\u0000') === node.frame_path.join('\u0000'))) continue;
      framePaths.push([...node.frame_path]);
    }
    return {
      backend:
        this.kind === 'web'
          ? 'dom-aria'
          : this.kind === 'webview'
            ? 'cdp-dom'
            : this.kind === 'ios'
              ? 'wda'
              : 'uiautomator',
      structure_schema_version: '1',
      nodes: this.screen.nodes.map((node) => ({
        ...node,
        frame_path: [...node.frame_path],
        bounds: { ...node.bounds },
      })),
      frames: framePaths.map((framePath) => ({
        frame_path: [...framePath],
        bounds: { x: 0, y: 0, w: this.screen.width, h: this.screen.height },
        ...(this.screen.url ? { url: this.screen.url } : {}),
      })),
      facts: {
        ...(this.screen.foreground ? { foreground_app: this.screen.foreground } : {}),
        ...(this.screen.url ? { url: this.screen.url } : {}),
        orientation: 0,
        device_pixel_ratio: 1,
      },
      capture_seq: req.seq,
      raw_sha256: '',
    };
  }

  async capture(req: CaptureRequest, ctx: OperationContext): Promise<RawCapture> {
    if (this.captureDelayGate) await this.captureDelayGate;
    if (ctx.signal.aborted) throw new AutomationError('CANCELLED', 'capture cancelled');
    if (this.captureError) throw this.captureError;
    this.captureRequests.push({ ...req, need: { ...req.need } });
    if (this.captureRequests.length === 1) this.capturedWallBase = Date.now();
    const structure = this.structure(req);
    const rawFp = new Redactor({ policyVersion: 'fake-v1' }).rawFingerprint(structure);
    const rgba = rgbaSolid(this.screen.width, this.screen.height, this.screen.color);
    const png = encodePng(rgba, this.screen.width, this.screen.height);
    const model = this.model(req.epoch);
    const token = `fake-token-${this.screenVersion}`;
    const proof: CapturePairProof = (this.pairProofOverride
      ? this.pairProofOverride(req, rawFp, token)
      : null) ?? {
      kind: 'verified',
      pre_token: token,
      post_token: token,
      pre_raw_fingerprint: rawFp,
      post_raw_fingerprint: rawFp,
      delivered_raw_fingerprint: rawFp,
      captured_at_mono_ms: (req.started_at_mono_ms ?? 0) + 5,
      span_ms: 10,
      verifier:
        this.kind === 'web'
          ? 'dom-recheck'
          : this.kind === 'webview'
            ? 'cdp-dom-recheck'
            : 'uiautomator-redump',
    };
    return {
      session_id: req.session_id,
      epoch: req.epoch,
      seq: req.seq,
      image: req.need.image
        ? {
            bytes: png,
            mime: 'image/png',
            width: this.screen.width,
            height: this.screen.height,
            capture_seq: req.seq,
            captured_at_mono_ms: (req.started_at_mono_ms ?? 0) + 5,
            space: model.capture_space,
            sha256: sha256(png),
          }
        : null,
      structure: req.need.structure ? structure : null,
      pair: proof,
      coordinate_model: model,
      captured_at_mono_ms: (req.started_at_mono_ms ?? 0) + 5,
    };
  }

  async act(
    cmd: import('../../src/contracts/raw.js').ActionCommandDispatch,
    ctx: OperationContext,
  ): Promise<AdapterActOutcome> {
    this.actCalls.push(cmd);
    if (this.actGate) await this.actGate;
    if (this.actError) throw this.actError;
    if (ctx.signal.aborted)
      return {
        outcome: 'unknown',
        error: new AutomationError('ACTION_UNCERTAIN', 'cancelled after dispatch').safe,
      };
    // 租约绑定手动控制没有发布帧几何摘要；FakeAdapter 与真实适配器一致，
    // 不把旧帧摘要作为这类动作的拒绝条件，但仍记录调用供测试断言。
    if (!cmd.frame_independent && cmd.expected_geometry_digest !== this.model(cmd.epoch).geometry_digest) {
      return {
        outcome: 'not_applied',
        error: new AutomationError('STALE_REF', 'geometry changed before dispatch').safe,
      };
    }
    const scripted = this.actOutcomes.shift();
    if (scripted) return scripted;
    if (this.mutateOnAct && (cmd.action === 'click' || cmd.action === 'navigate' || cmd.action === 'input')) {
      this.emitChange({
        text: '已操作',
        color: [this.screen.color[0] ^ 80, this.screen.color[1] ^ 40, this.screen.color[2] ^ 20],
      });
    }
    const detail: Record<string, string | number | boolean | null | string[]> = { action: cmd.action };
    if (typeof cmd.params.key === 'string') detail.key = cmd.params.key;
    if (typeof cmd.params.package === 'string') detail.package = cmd.params.package;
    if (cmd.action === 'switch_context' && Array.isArray(cmd.params.frame_path)) {
      detail.frame_path = cmd.params.frame_path as string[];
    }
    return { outcome: 'applied', detail };
  }

  emitChange(patch: { text?: string; color?: [number, number, number]; nodes?: RawNode[] }): void {
    this.screenVersion += 1;
    if (patch.nodes) this.screen.nodes = patch.nodes.map((node) => ({ ...node }));
    else if (patch.text !== undefined) {
      this.screen.nodes = this.screen.nodes.map((node) =>
        node.node_id === 'n-text' && patch.text !== undefined
          ? { ...node, text: patch.text, name: patch.text }
          : { ...node },
      );
    }
    if (patch.color) this.screen.color = patch.color;
  }

  async metrics(req: MetricsRequest, _ctx: OperationContext): Promise<AdapterMetricsBatch> {
    this.metricsCalls += 1;
    return {
      captured_at_ms: Date.now(),
      items: [
        { name: 'battery_pct', value: 87, unit: 'pct', source: 'os' },
        { name: 'app.mem_bytes', value: 1024 * 1024 * 32, unit: 'bytes', source: 'adapter' },
        { name: 'app.cpu_pct', value: 3.5, unit: 'pct', source: 'adapter' },
      ],
      unavailable: [],
    };
  }

  async health(session: AdapterSession, _ctx?: OperationContext): Promise<AdapterHealth> {
    this.healthCalls += 1;
    return {
      available: this.available,
      connected: this.available && !this.closedSessions.has(session.session_id),
      degraded_capabilities: [],
      consecutive_errors: 0,
      owned_processes: [],
      sampled_at_ms: Date.now(),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

export function createHostPorts(opts: {
  clock: FakeClock;
  workspace: FakeWorkspace;
  logger?: LoggerPort;
  ids?: IdPort;
}): HostPorts {
  return {
    clock: opts.clock,
    ids: opts.ids ?? new FakeIds(),
    logger: opts.logger ?? new FakeLogger(),
    secrets: new FakeSecrets(),
    workspace: opts.workspace,
    process: new FakeProcessPort(),
  };
}

export type { Clock, LoggerPort, WorkspacePort };
