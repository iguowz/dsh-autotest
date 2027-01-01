import { MAX_LIST_LIMIT, PLUGIN_VERSION } from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import type {
  MetricsScope,
  MetricsWindowResult,
  PerformanceSeriesView,
  TargetDescriptor,
  TargetHealth,
} from '../contracts/types.js';
import { aggregateRing, latencyStats, type MetricsRing } from './metrics-ring.js';
import { buildPerformanceSeries } from './performance-series.js';
import type { RuntimeCore, TargetRuntime } from './runtime-core.js';

function invalid(message: string, pointer: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details: { pointer } });
}

const KNOWN_METRICS = [
  'app.cpu_pct',
  'app.mem_bytes',
  'battery_pct',
  'page.js_heap_used_bytes',
  'page.layout_count',
  'page.script_duration_ms',
  'page.task_duration_ms',
];

interface CombinedSnapshot {
  frames: import('./metrics-ring.js').FrameMetricEntry[];
  actions: import('./metrics-ring.js').ActionMetricEntry[];
  metrics: import('./metrics-ring.js').AdapterMetricEntry[];
  metricBuckets: import('./metrics-ring.js').AdapterMetricBucket[];
  frameBuckets: import('./metrics-ring.js').FrameHistoryBucket[];
  sampling: 'raw' | 'history';
  historyStartMonoMs: number | null;
  windowCovered: boolean;
}

function emptySnapshot(): CombinedSnapshot {
  return {
    frames: [],
    actions: [],
    metrics: [],
    metricBuckets: [],
    frameBuckets: [],
    sampling: 'raw',
    historyStartMonoMs: null,
    windowCovered: false,
  };
}

function combineSnapshots(
  runtimes: readonly TargetRuntime[],
  ring: (runtime: TargetRuntime) => MetricsRing,
  nowMono: number,
  windowMs: number,
): CombinedSnapshot {
  const frames: CombinedSnapshot['frames'] = [];
  const actions: CombinedSnapshot['actions'] = [];
  const metrics: CombinedSnapshot['metrics'] = [];
  const metricBuckets: CombinedSnapshot['metricBuckets'] = [];
  const frameBuckets: CombinedSnapshot['frameBuckets'] = [];
  let history = false;
  let historyStart: number | null = null;
  let covered = runtimes.length > 0;
  let anyData = false;
  for (const runtime of runtimes) {
    const snap = ring(runtime).snapshot(nowMono, windowMs);
    frames.push(...snap.frames);
    actions.push(...snap.actions);
    metrics.push(...snap.metrics);
    metricBuckets.push(...(snap.metricBuckets ?? []));
    frameBuckets.push(...(snap.frameBuckets ?? []));
    if (snap.sampling === 'history') history = true;
    if (snap.historyStartMonoMs !== null) {
      historyStart =
        historyStart === null ? snap.historyStartMonoMs : Math.min(historyStart, snap.historyStartMonoMs);
      anyData = true;
    }
    if (!snap.windowCovered) covered = false;
  }
  return {
    frames,
    actions,
    metrics,
    metricBuckets,
    frameBuckets,
    sampling: history ? 'history' : 'raw',
    historyStartMonoMs: historyStart,
    windowCovered: covered && anyData,
  };
}

export class ObservabilityService {
  constructor(private readonly core: RuntimeCore) {}

  private get config() {
    return this.core.config;
  }

  private targetKnown(target_id: string): TargetDescriptor | undefined {
    return this.core.targets.get(target_id) ?? this.core.runtimes.get(target_id)?.target;
  }

  async metrics(
    _principal_id: string,
    req: { scope?: MetricsScope; target_id?: string; window_ms?: number },
    signal?: AbortSignal,
  ): Promise<MetricsWindowResult> {
    if (signal?.aborted) throw new AutomationError('CANCELLED', '指标查询已取消', { retryable: false });
    const scope = req.scope ?? 'target';
    if (!['target', 'app', 'transport', 'plugin'].includes(scope)) invalid('scope 非法', '/scope');
    const windowMs = req.window_ms ?? 60_000;
    if (!Number.isInteger(windowMs) || windowMs < 100 || windowMs > 86_400_000)
      invalid('window_ms 越界', '/window_ms');
    if (scope === 'plugin' && req.target_id !== undefined)
      invalid('plugin scope 禁止 target_id', '/target_id');
    if ((scope === 'target' || scope === 'app') && req.target_id === undefined)
      invalid(`${scope} scope 需要 target_id`, '/target_id');
    if (req.target_id !== undefined) {
      if (typeof req.target_id !== 'string' || req.target_id.length === 0)
        invalid('target_id 非法', '/target_id');
      if (!this.targetKnown(req.target_id)) {
        throw new AutomationError('TARGET_NOT_FOUND', '未知目标', { details: { reason: 'not_found' } });
      }
    }
    const effective = Math.min(windowMs, this.config.metrics.max_window_ms);
    const clamped = effective < windowMs;
    const nowMono = this.core.clock.mono_now_ms();
    const nowWall = this.core.clock.wall_now_ms();
    const base = {
      scope,
      ...(req.target_id !== undefined ? { target_id: req.target_id } : {}),
      window_ms: windowMs,
      effective_window_ms: effective,
      window_clamped: clamped,
      window_start_ms: nowWall - effective,
      window_end_ms: nowWall,
      generated_at_ms: nowWall,
    };
    if (scope === 'target') {
      const runtime = this.core.runtimes.get(req.target_id!);
      const snap = runtime ? runtime.metricsRing.snapshot(nowMono, effective) : emptySnapshot();
      const stats = runtime?.gate.stats();
      const age = runtime?.gate.currentStatic()
        ? Math.max(0, nowMono - runtime.gate.currentStatic()!.publishedAtMonoMs)
        : null;
      const agg = aggregateRing(
        snap,
        {
          phase: stats?.phase ?? 'empty',
          currentSeq: stats?.currentSeq ?? null,
          frameAgeMs: age,
        },
        effective,
      );
      const unavailable: string[] = [];
      if (agg.frame.capture_attempts === null) unavailable.push('frame');
      if (agg.actions.total === null) unavailable.push('actions');
      const hasAdapterSamples =
        snap.sampling === 'history' ? (snap.metricBuckets ?? []).length > 0 : snap.metrics.length > 0;
      if (!hasAdapterSamples) unavailable.push('adapter');
      const insufficient =
        agg.insufficientSamples ||
        agg.frame.capture_attempts === null ||
        (snap.sampling === 'raw' && agg.actions.total === null);
      const sessionState = runtime?.state ?? 'none';
      return {
        ...base,
        sample_counts: {
          frame_samples:
            snap.sampling === 'history'
              ? (snap.frameBuckets ?? []).reduce(
                  (total, bucket) =>
                    total + Object.values(bucket.counts).reduce((sum, amount) => sum + (amount ?? 0), 0),
                  0,
                )
              : snap.frames.length,
          action_samples: snap.actions.length,
          metric_samples:
            snap.sampling === 'history'
              ? (snap.metricBuckets ?? []).reduce((total, bucket) => total + bucket.count, 0)
              : snap.metrics.length,
        },
        insufficient_data: insufficient,
        unavailable_metrics: unavailable,
        frame: agg.frame,
        actions: agg.actions,
        queue: {
          write_depth: runtime?.queueDepth ?? 0,
          in_flight: runtime?.inFlightWrites ?? 0,
          pending_commands: runtime?.pendingCommands ?? 0,
          subscriber_count: runtime?.holders.size ?? 0,
          active_leases: this.core.leaseManager.activeCount(req.target_id!),
        },
        session: {
          state: sessionState,
          ...(runtime && runtime.state !== 'closed' ? { epoch: runtime.epoch } : {}),
        },
      };
    }
    if (scope === 'app') {
      const runtime = this.core.runtimes.get(req.target_id!);
      const snap = runtime ? runtime.metricsRing.snapshot(nowMono, effective) : emptySnapshot();
      const agg = aggregateRing(snap, { phase: 'empty', currentSeq: null, frameAgeMs: null }, effective);
      const items = agg.adapterMetrics;
      const present = new Set(items.map((item) => item.name));
      const unavailable = KNOWN_METRICS.filter((name) => !present.has(name));
      return {
        ...base,
        sample_counts: {
          frame_samples:
            snap.sampling === 'history'
              ? (snap.frameBuckets ?? []).reduce(
                  (total, bucket) =>
                    total + Object.values(bucket.counts).reduce((sum, amount) => sum + (amount ?? 0), 0),
                  0,
                )
              : snap.frames.length,
          action_samples: snap.actions.length,
          metric_samples:
            snap.sampling === 'history'
              ? (snap.metricBuckets ?? []).reduce((total, bucket) => total + bucket.count, 0)
              : snap.metrics.length,
        },
        insufficient_data: items.length === 0,
        unavailable_metrics: items.length === 0 ? unavailable : [],
        adapter: {
          items,
          unavailable,
        },
      };
    }
    if (scope === 'transport') {
      const selected = req.target_id
        ? [this.core.runtimes.get(req.target_id)].filter((r): r is TargetRuntime => r !== undefined)
        : [...this.core.runtimes.values()].filter((runtime) => runtime.state !== 'closed');
      const combined = combineSnapshots(selected, (runtime) => runtime.metricsRing, nowMono, effective);
      const agg = aggregateRing(combined, { phase: 'empty', currentSeq: null, frameAgeMs: null }, effective);
      const latencyValues = combined.metrics
        .filter(
          (entry) =>
            entry.value !== null && /(?:cmd|command).*latency|latency.*(?:cmd|command)/i.test(entry.name),
        )
        .map((entry) => entry.value!)
        .filter((value) => Number.isFinite(value));
      const commandLatency =
        latencyValues.length > 0
          ? (() => {
              const stats = latencyStats(latencyValues);
              return { p50: stats.p50, p90: stats.p90, p95: stats.p95, p99: stats.p99, max: stats.max };
            })()
          : null;
      const actionBase = combined.actions.length > 0;
      const owned = selected.flatMap((runtime) => runtime.lastHealth?.owned_processes ?? []);
      const unavailable: string[] = [];
      if (agg.adapterMetrics.length === 0) unavailable.push('adapter_items');
      if (!actionBase) unavailable.push('command_errors');
      if (commandLatency === null) unavailable.push('command_latency_ms');
      return {
        ...base,
        sample_counts: {
          frame_samples: combined.frames.length,
          action_samples: combined.actions.length,
          metric_samples: combined.metrics.length,
        },
        insufficient_data: agg.adapterMetrics.length === 0 && !actionBase,
        unavailable_metrics: unavailable,
        adapter: {
          command_latency_ms: commandLatency,
          command_errors: actionBase
            ? combined.actions.filter((a) => a.status === 'failed' || a.status === 'uncertain').length
            : null,
          owned_processes: owned,
          adapter_items: agg.adapterMetrics,
        },
      };
    }
    // plugin scope aggregates across currently live/idle sessions.
    const selected = [...this.core.runtimes.values()].filter((runtime) => runtime.state !== 'closed');
    const combined = combineSnapshots(selected, (runtime) => runtime.metricsRing, nowMono, effective);
    const agg = aggregateRing(combined, { phase: 'empty', currentSeq: null, frameAgeMs: null }, effective);
    const lat = latencyStats(
      combined.actions.map((entry) => entry.latency_ms).filter((value): value is number => value !== null),
    );
    const actionBase = combined.actions.length > 0;
    const unavailable: string[] = [];
    if (agg.frame.capture_attempts === null) unavailable.push('frame');
    if (!actionBase) unavailable.push('actions');
    if (agg.adapterMetrics.length === 0) unavailable.push('adapter');
    const healthTargets = await this.collectTargetHealths();
    return {
      ...base,
      sample_counts: {
        frame_samples: combined.frames.length,
        action_samples: combined.actions.length,
        metric_samples: combined.metrics.length,
      },
      insufficient_data:
        (combined.sampling === 'history'
          ? combined.frameBuckets.length === 0 || combined.metricBuckets.length === 0
          : combined.frames.length === 0 || combined.metrics.length === 0) ||
        (combined.sampling === 'raw' && !actionBase),
      unavailable_metrics: unavailable,
      frame: agg.frame,
      actions: actionBase
        ? {
            total: combined.actions.length,
            applied: combined.actions.filter((a) => a.status === 'applied').length,
            failed: combined.actions.filter((a) => a.status === 'failed').length,
            uncertain: combined.actions.filter((a) => a.status === 'uncertain').length,
            latency_ms: { p50: lat.p50, p90: lat.p90, p95: lat.p95, p99: lat.p99, max: lat.max },
          }
        : { total: null, applied: null, failed: null, uncertain: null, latency_ms: null },
      queue: {
        write_depth: selected.reduce((sum, runtime) => sum + runtime.queueDepth, 0),
        in_flight: selected.reduce((sum, runtime) => sum + runtime.inFlightWrites, 0),
        pending_commands: selected.reduce((sum, runtime) => sum + runtime.pendingCommands, 0),
        subscriber_count: selected.reduce((sum, runtime) => sum + runtime.holders.size, 0),
        active_leases: selected.reduce(
          (sum, runtime) => sum + this.core.leaseManager.activeCount(runtime.target.target_id),
          0,
        ),
      },
      adapter: {
        items: agg.adapterMetrics,
      },
      plugin: {
        active_sessions: selected.filter((runtime) => runtime.state === 'active').length,
        idle_sessions: selected.filter((runtime) => runtime.state === 'idle').length,
        target_count: this.core.targets.size,
        targets_healthy: healthTargets.filter((target) => target.status === 'healthy').length,
        targets_degraded: healthTargets.filter((target) => target.status === 'degraded').length,
        targets_unavailable: healthTargets.filter((target) => target.status === 'unavailable').length,
        owned_processes: selected.reduce(
          (sum, runtime) => sum + (runtime.lastHealth?.owned_processes?.length ?? 0),
          0,
        ),
        storage: {
          state_store: this.core.storageState.state_store,
          evidence: this.core.storageState.evidence,
        },
        memory: null,
      },
    };
  }

  /**
   * 设备性能时间序列：读取与 metrics() 相同的 MetricsRing 快照并投影成
   * 有界序列。与 metrics() 一样不注册 holder、不触发任何设备采样；只返回
   * 真实样本（或必要时按时间桶聚合的真实统计），未知目标显式报错。
   */
  performanceSeries(
    req: { target_id: string; window_ms?: number },
    signal?: AbortSignal,
  ): PerformanceSeriesView[] {
    if (signal?.aborted) throw new AutomationError('CANCELLED', '指标序列查询已取消', { retryable: false });
    if (typeof req.target_id !== 'string' || req.target_id.length < 1 || req.target_id.length > 512) {
      invalid('target_id 非法', '/target_id');
    }
    const windowMs = req.window_ms ?? 60_000;
    if (!Number.isInteger(windowMs) || windowMs < 100 || windowMs > 86_400_000) {
      invalid('window_ms 越界', '/window_ms');
    }
    if (!this.targetKnown(req.target_id)) {
      throw new AutomationError('TARGET_NOT_FOUND', '未知目标', { details: { reason: 'not_found' } });
    }
    const runtime = this.core.runtimes.get(req.target_id);
    if (!runtime) return [];
    const effective = Math.min(windowMs, this.config.metrics.max_window_ms);
    const nowMono = this.core.clock.mono_now_ms();
    const nowWall = this.core.clock.wall_now_ms();
    const snap = runtime.metricsRing.snapshot(nowMono, effective);
    return buildPerformanceSeries(snap, {
      window_start_mono_ms: nowMono - effective,
      window_end_mono_ms: nowMono,
      generated_at_ms: nowWall,
    });
  }

  private async collectTargetHealths(): Promise<TargetHealth[]> {
    const ids = this.knownHealthTargetIds();
    const nowMono = this.core.clock.mono_now_ms();
    return Promise.all(ids.map((target_id) => this.targetHealth(target_id, nowMono)));
  }

  /**
   * 健康列表包含当前发现的目标与仍存活（active/idle）的运行时目标。
   * 已关闭的运行时不再服务任何调用：如果目标也已从发现列表消失（设备拔出、
   * 页面关闭），它不应继续以“不可用目标”污染健康汇总；如果目标仍在发现
   * 列表中（例如空闲超时关闭会话），则只按发现到的目标本身报告健康状态。
   */
  private knownHealthTargetIds(): string[] {
    const ids = new Set<string>(this.core.targets.keys());
    for (const runtime of this.core.runtimes.values()) {
      if (runtime.state !== 'closed') ids.add(runtime.target.target_id);
    }
    return [...ids].sort();
  }

  private async targetHealth(target_id: string, nowMono: number): Promise<TargetHealth> {
    const rawRuntime = this.core.runtimes.get(target_id);
    // 已关闭的运行时等价于“当前没有会话”：仍按目标本身（若仍被发现）报告，
    // 不能把目标误标为不可用，也不能回放上一个会话的帧/错误统计。
    const runtime = rawRuntime !== undefined && rawRuntime.state !== 'closed' ? rawRuntime : undefined;
    const target = this.core.targets.get(target_id) ?? rawRuntime?.target;
    if (!target) {
      throw new AutomationError('TARGET_NOT_FOUND', '未知目标', { details: { reason: 'not_found' } });
    }
    let adapterId = this.core.targetAdapterIds.get(target_id);
    if (!adapterId && runtime) adapterId = runtime.adapterId;
    if (!adapterId) {
      try {
        adapterId = this.core.adapterForTarget(target).adapter_id;
      } catch {
        adapterId = undefined;
      }
    }
    const probe = adapterId ? this.core.probes.get(adapterId) : undefined;
    const available = probe ? probe.available : target.status === 'ready';
    const connected = runtime
      ? runtime.lastHealth
        ? runtime.lastHealth.connected
        : true
      : target.status === 'ready';
    const degradedCapabilities = runtime
      ? [
          ...new Set([...runtime.degradedCapabilities, ...(runtime.lastHealth?.degraded_capabilities ?? [])]),
        ].sort()
      : [];
    const ownedProcesses = runtime?.lastHealth?.owned_processes ?? [];
    const stats = runtime?.gate.stats();
    const current = runtime?.gate.currentStatic() ?? null;
    // 只有当前没有有效静止帧时，失效的最近静止帧才是 stale 诊断信息；
    // 不能同时返回 current_seq/valid:true 与 stale:true 自相矛盾。
    const lastStatic = current ? null : (runtime?.gate.lastStatic() ?? null);
    const reasons: string[] = [];
    let status: TargetHealth['status'];
    if (
      !available ||
      target.status === 'unauthorized' ||
      target.status === 'unavailable' ||
      (runtime?.lastHealth && !runtime.lastHealth.connected)
    ) {
      status = 'unavailable';
      if (target.status === 'unauthorized') reasons.push('TARGET_UNAUTHORIZED');
      else reasons.push('ADAPTER_UNAVAILABLE');
    } else {
      const failureReasons = runtime ? this.core.healthFailureReasons(runtime) : [];
      reasons.push(...failureReasons);
      if (runtime?.state === 'idle') reasons.push('SESSION_IDLE');
      const unstable =
        runtime?.state === 'active' &&
        !current &&
        runtime.lastUnstableSinceMonoMs !== undefined &&
        nowMono - runtime.lastUnstableSinceMonoMs > 5000;
      if (unstable) reasons.push('FRAME_UNSTABLE');
      // 可选模块（LocalAI 等）的可用性在 plugin.optional 中单独报告，不计入
      // 目标健康：目标适配器/会话本身健康时不应因未使用/未探测的可选服务
      // 被标成 degraded（否则每个目标都会被误报）。
      status = failureReasons.length > 0 || unstable ? 'degraded' : 'healthy';
    }
    const age = runtime && current ? Math.max(0, nowMono - current.publishedAtMonoMs) : null;
    const health: TargetHealth = {
      target_id,
      kind: target.kind,
      transport: target.transport,
      status,
      reasons: [...new Set(reasons)],
      adapter: {
        available,
        connected,
        degraded_capabilities: degradedCapabilities,
        consecutive_errors: runtime?.consecutiveErrors ?? 0,
        owned_processes: ownedProcesses,
      },
      session: {
        ...(runtime && runtime.state !== 'closed'
          ? { session_id: runtime.sessionId, epoch: runtime.epoch }
          : {}),
        state: runtime ? runtime.state : 'none',
        attached_principals: runtime?.attachments.size ?? 0,
        active_leases: runtime ? this.core.leaseManager.activeCount(target_id) : 0,
        in_flight_writes: runtime?.inFlightWrites ?? 0,
        queue_depth: runtime?.queueDepth ?? 0,
        pending_commands: runtime?.pendingCommands ?? 0,
      },
      frame: {
        current_seq: current?.seq ?? null,
        valid: Boolean(current),
        ...(lastStatic ? { stale: true, stale_reason: lastStatic.stale_reason } : {}),
        frame_age_ms: age,
        latest_dynamic_seq: runtime?.gate.latestDynamic()?.seq ?? null,
        dropped_frames: stats?.dropped ?? 0,
        pair_rejected: stats?.pairRejected ?? 0,
        capture_active: Boolean(runtime?.inFlight),
      },
    };
    if (runtime?.lastError)
      health.last_error = {
        code: runtime.lastError.code as TargetHealth['last_error'] extends { code: infer C } ? C : never,
        at_ms: runtime.lastError.at_ms,
      };
    if (status === 'unavailable')
      health.advice = 'auto_health 查看适配器状态；确认依赖与授权后重新 auto_attach';
    else if (status === 'degraded')
      health.advice = '检查 reasons 与 auto_metrics；必要时重新 attach 获取新 epoch';
    if (runtime) {
      const snap = runtime.metricsRing.snapshot(nowMono, 3_600_000);
      const resource: { battery_pct?: number | null; mem_bytes?: number | null; cpu_pct?: number | null } =
        {};
      const names: Array<[keyof typeof resource, string[]]> = [
        ['battery_pct', ['battery_pct']],
        ['mem_bytes', ['app.mem_bytes']],
        ['cpu_pct', ['app.cpu_pct']],
      ];
      let any = false;
      for (const [key, candidates] of names) {
        const entries = snap.metrics.filter(
          (entry) => candidates.includes(entry.name) && entry.value !== null,
        );
        if (entries.length > 0) {
          resource[key] = entries[entries.length - 1]!.value;
          any = true;
        }
      }
      if (any) health.resources = resource;
    }
    return health;
  }

  async health(
    _principal_id: string,
    req: { target_id?: string },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new AutomationError('CANCELLED', '健康查询已取消', { retryable: false });
    if (req.target_id !== undefined) {
      if (
        typeof req.target_id !== 'string' ||
        req.target_id.length === 0 ||
        !this.knownHealthTargetIds().includes(req.target_id)
      ) {
        throw new AutomationError('TARGET_NOT_FOUND', '未知目标', { details: { reason: 'not_found' } });
      }
    }
    let storageOk: boolean;
    try {
      const storeReady = await this.core.stateStore.ready();
      this.core.storageState.state_store = storeReady.ok ? 'ok' : 'unavailable';
      storageOk = storeReady.ok;
    } catch {
      this.core.storageState.state_store = 'unavailable';
      storageOk = false;
    }
    if (this.core.artifacts.evidenceRoot === null) {
      // Evidence root unavailable degrades evidence features but not the core read/observe path.
      this.core.storageState.evidence = 'degraded';
      this.core.pluginReasons.add('EVIDENCE_ROOT_UNAVAILABLE');
    }
    const nowMono = this.core.clock.mono_now_ms();
    let targets: TargetHealth[];
    let allTargetHealths: TargetHealth[];
    if (req.target_id !== undefined) {
      targets = [await this.targetHealth(req.target_id, nowMono)];
      allTargetHealths = targets;
    } else {
      // 一次完整采集同时服务于截断后的 targets 展示与整体状态汇总，
      // 避免重复遍历所有 target 计算两次健康。
      allTargetHealths = await this.collectTargetHealths();
      targets = allTargetHealths.slice(0, 50);
    }
    const allTargetCount = this.knownHealthTargetIds().length;
    const displayedIds = new Set(targets.map((target) => target.target_id));
    const allStatuses = allTargetHealths;
    const activeSessions = [...this.core.runtimes.values()].filter(
      (runtime) => runtime.state === 'active',
    ).length;
    const idleSessions = [...this.core.runtimes.values()].filter(
      (runtime) => runtime.state === 'idle',
    ).length;
    const pluginReasons = new Set(this.core.pluginReasons);
    if (!storageOk) pluginReasons.add('STORAGE_UNAVAILABLE');
    if (this.core.storageState.evidence === 'degraded') pluginReasons.add('EVIDENCE_WRITE_FAILED');
    if (this.core.storageState.audit !== 'ok') pluginReasons.add('AUDIT_DEGRADED');
    if (this.core.config.features.target_explorer_ui) {
      // Explorer UI is an optional independently verified feature; when unavailable
      // it only degrades health and never blocks core tools.
      const enabledExplorer = this.core.optionalHealth.explorer as { available?: boolean } | undefined;
      if (enabledExplorer && enabledExplorer.available === false) pluginReasons.add('OPTIONAL_DEGRADED');
    }
    let pluginStatus: 'healthy' | 'degraded' | 'unavailable' = 'healthy';
    // 插件级不可用只在“基础能力不可用”或“所有已发现目标都不可用”时判定；
    // 只要仍有可用目标（例如 Android 正常、部分 WebView 未开启调试），应区分
    // 为局部降级而非整体不可用。
    const anyUsableTarget = allStatuses.some((target) => target.status !== 'unavailable');
    if (!storageOk || (allStatuses.length > 0 && !anyUsableTarget)) pluginStatus = 'unavailable';
    else if (
      allStatuses.some((target) => target.status !== 'healthy') ||
      this.core.storageState.evidence === 'degraded' ||
      this.core.storageState.audit !== 'ok' ||
      pluginReasons.size > 0
    ) {
      pluginStatus = 'degraded';
    }
    const overall: 'healthy' | 'degraded' | 'unavailable' =
      pluginStatus === 'unavailable'
        ? 'unavailable'
        : pluginStatus === 'degraded' || targets.some((target) => target.status === 'degraded')
          ? 'degraded'
          : 'healthy';
    const ownedProcesses = [...this.core.runtimes.values()]
      .filter((runtime) => runtime.state !== 'closed')
      .reduce(
        (sum, runtime) =>
          sum + (runtime.lastHealth?.owned_processes?.filter((proc) => proc.state === 'running').length ?? 0),
        0,
      );
    return {
      status: overall,
      generated_at_ms: this.core.clock.wall_now_ms(),
      targets_total: allTargetCount,
      targets_returned: targets.length,
      targets_truncated:
        allTargetCount > displayedIds.size || (req.target_id === undefined && allTargetCount > 50),
      plugin: {
        status: pluginStatus,
        version: PLUGIN_VERSION,
        engine_state: this.core.stopping ? 'disposing' : 'running',
        active_sessions: activeSessions,
        idle_sessions: idleSessions,
        owned_processes: ownedProcesses,
        target_count: this.core.targets.size,
        reasons: [...pluginReasons],
        storage: {
          state_store: this.core.storageState.state_store,
          evidence: this.core.storageState.evidence,
        },
        audit: this.core.storageState.audit,
        optional: this.core.optionalHealth,
      },
      targets,
    };
  }
}

export { MAX_LIST_LIMIT };
