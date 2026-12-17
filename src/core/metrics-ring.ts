import type { ActionName, MetricsWindowResult } from '../contracts/types.js';
import type { Clock } from '../ports/core.js';
import { clamp, round6 } from './canonical.js';

export type FrameMetricKind =
  'capture_attempt' | 'capture_ok' | 'dropped' | 'pair_rejected' | 'published' | 'invalidated';

export interface FrameMetricEntry {
  mono_ms: number;
  kind: FrameMetricKind;
  reason?: string;
}

export interface ActionMetricEntry {
  mono_ms: number;
  action: ActionName;
  status: 'applied' | 'failed' | 'uncertain' | 'cancelled_before_dispatch';
  latency_ms: number | null;
  error_code?: string;
}

export interface AdapterMetricEntry {
  mono_ms: number;
  name: string;
  value: number | null;
  unit: 'count' | 'ms' | 'pct' | 'bytes' | 'fps' | 'ratio';
  source: 'adapter' | 'os' | 'cdp' | 'playwright';
  perf: boolean;
}

/** 长期窗口的统一时间桶宽度：10 秒可覆盖 24 小时而保持有界内存。 */
export const METRIC_HISTORY_BUCKET_MS = 10_000;
/** 长期历史只保留最近 24 小时，与性能窗口上限一致。 */
export const METRIC_HISTORY_RETENTION_MS = 86_400_000;
/** 超过 15 分钟的窗口改用真实聚合历史，避免受高分辨率环容量限制。 */
export const METRIC_HISTORY_WINDOW_THRESHOLD_MS = 15 * 60_000;
const MAX_HISTORY_BUCKETS = Math.ceil(METRIC_HISTORY_RETENTION_MS / METRIC_HISTORY_BUCKET_MS) + 2;

/** 一个长期时间桶内某指标的确定性聚合，所有字段均来自真实样本。 */
export interface AdapterMetricBucket {
  mono_ms: number;
  last_mono_ms: number;
  name: string;
  unit: AdapterMetricEntry['unit'];
  source: AdapterMetricEntry['source'];
  sum: number;
  count: number;
  min: number;
  max: number;
  last: number;
}

/** 帧事件长期时间桶：按事件种类计数，保留 dropped 的脱敏原因分布。 */
export interface FrameHistoryBucket {
  mono_ms: number;
  counts: Partial<Record<FrameMetricKind, number>>;
  dropped_reasons: Record<string, number>;
}

interface MetricHistoryAccum {
  sum: number;
  count: number;
  min: number;
  max: number;
  last: number;
  last_mono_ms: number;
  unit: AdapterMetricEntry['unit'];
  source: AdapterMetricEntry['source'];
}

interface FrameHistoryAccum {
  counts: Partial<Record<FrameMetricKind, number>>;
  dropped_reasons: Record<string, number>;
}

export function nearestRank(sortedValues: readonly number[], percentile: number): number | null {
  const n = sortedValues.length;
  if (n === 0) return null;
  const rank = Math.max(1, Math.ceil((percentile / 100) * n));
  return sortedValues[Math.min(n, rank) - 1] ?? null;
}

export function latencyStats(samples: readonly number[]): {
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  count: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: nearestRank(sorted, 50),
    p90: nearestRank(sorted, 90),
    p95: nearestRank(sorted, 95),
    p99: nearestRank(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1]! : null,
    count: sorted.length,
  };
}

/**
 * Bounded per-target telemetry rings. Samples are aggregated by monotonic time
 * on read; no user text or raw UI data can enter this structure.
 */
export class MetricsRing {
  private frames: FrameMetricEntry[] = [];
  private actions: ActionMetricEntry[] = [];
  private mainMetrics: AdapterMetricEntry[] = [];
  private perfMetrics: AdapterMetricEntry[] = [];
  private mainCap: number;
  private perfCap: number;
  // 高分辨率环继续服务短窗口与实时诊断；长期聚合独立累积，避免为了
  // 24 小时窗口把 100ms 性能采样全量留在内存里。
  private readonly metricHistory = new Map<string, Map<number, MetricHistoryAccum>>();
  private readonly frameHistory = new Map<number, FrameHistoryAccum>();
  private lastHistoryPruneMs = Number.NEGATIVE_INFINITY;

  constructor(ringCapacity = 1024, perfRingCapacity = 256) {
    this.mainCap = Math.max(1, ringCapacity);
    this.perfCap = Math.max(1, perfRingCapacity);
  }

  recordFrame(entry: FrameMetricEntry): void {
    this.frames.push(entry);
    if (this.frames.length > this.mainCap) this.frames.splice(0, this.frames.length - this.mainCap);
    if (Number.isFinite(entry.mono_ms)) {
      const bucket = Math.floor(entry.mono_ms / METRIC_HISTORY_BUCKET_MS) * METRIC_HISTORY_BUCKET_MS;
      let accum = this.frameHistory.get(bucket);
      if (accum === undefined) {
        accum = { counts: {}, dropped_reasons: {} };
        this.frameHistory.set(bucket, accum);
      }
      accum.counts[entry.kind] = (accum.counts[entry.kind] ?? 0) + 1;
      if (entry.kind === 'dropped') {
        const reason = entry.reason ?? 'unknown';
        accum.dropped_reasons[reason] = (accum.dropped_reasons[reason] ?? 0) + 1;
      }
      this.pruneHistory(entry.mono_ms);
    }
  }

  recordAction(entry: ActionMetricEntry): void {
    this.actions.push(entry);
    if (this.actions.length > this.mainCap) this.actions.splice(0, this.actions.length - this.mainCap);
  }

  recordMetric(entry: AdapterMetricEntry): void {
    // Default and performance metric classes have independent capacities so a
    // burst of high-frequency samples can never evict default metric history.
    const ring = entry.perf ? this.perfMetrics : this.mainMetrics;
    const cap = entry.perf ? this.perfCap : this.mainCap;
    ring.push(entry);
    if (ring.length > cap) ring.splice(0, ring.length - cap);
    // 性能采样与默认采样都进入同一个长期桶；聚合不受高分辨率环容量影响。
    if (Number.isFinite(entry.mono_ms) && entry.value !== null && Number.isFinite(entry.value)) {
      const bucket = Math.floor(entry.mono_ms / METRIC_HISTORY_BUCKET_MS) * METRIC_HISTORY_BUCKET_MS;
      let byBucket = this.metricHistory.get(entry.name);
      if (byBucket === undefined) {
        byBucket = new Map();
        this.metricHistory.set(entry.name, byBucket);
      }
      const existing = byBucket.get(bucket);
      if (existing === undefined) {
        byBucket.set(bucket, {
          sum: entry.value,
          count: 1,
          min: entry.value,
          max: entry.value,
          last: entry.value,
          last_mono_ms: entry.mono_ms,
          unit: entry.unit,
          source: entry.source,
        });
      } else {
        existing.sum += entry.value;
        existing.count += 1;
        existing.min = Math.min(existing.min, entry.value);
        existing.max = Math.max(existing.max, entry.value);
        if (entry.mono_ms >= existing.last_mono_ms) {
          existing.last = entry.value;
          existing.last_mono_ms = entry.mono_ms;
        }
        existing.unit = entry.unit;
        existing.source = entry.source;
      }
      this.pruneHistory(entry.mono_ms);
    }
  }

  private pruneHistory(nowMonoMs: number): void {
    if (nowMonoMs - this.lastHistoryPruneMs < METRIC_HISTORY_BUCKET_MS) return;
    this.lastHistoryPruneMs = nowMonoMs;
    // 多保留一个桶宽度，确保恰好落在 24 小时下界的桶仍可读取；随后按数量
    // 硬上限再删最旧桶，防止单调时钟异常时内存无界增长。
    const oldest = nowMonoMs - METRIC_HISTORY_RETENTION_MS - METRIC_HISTORY_BUCKET_MS;
    for (const byBucket of this.metricHistory.values()) {
      for (const bucket of byBucket.keys()) if (bucket < oldest) byBucket.delete(bucket);
    }
    for (const bucket of this.frameHistory.keys()) {
      if (bucket < oldest) this.frameHistory.delete(bucket);
    }
    while (this.frameHistory.size > MAX_HISTORY_BUCKETS) {
      const first = this.frameHistory.keys().next().value as number | undefined;
      if (first === undefined) break;
      this.frameHistory.delete(first);
    }
    for (const [name, byBucket] of this.metricHistory) {
      while (byBucket.size > MAX_HISTORY_BUCKETS) {
        const first = byBucket.keys().next().value as number | undefined;
        if (first === undefined) break;
        byBucket.delete(first);
      }
      if (byBucket.size === 0) this.metricHistory.delete(name);
    }
  }

  snapshot(
    nowMono: number,
    windowMs: number,
  ): {
    frames: FrameMetricEntry[];
    actions: ActionMetricEntry[];
    metrics: AdapterMetricEntry[];
    metricBuckets?: AdapterMetricBucket[];
    frameBuckets?: FrameHistoryBucket[];
    sampling?: 'raw' | 'history';
    historyStartMonoMs: number | null;
    windowCovered: boolean;
  } {
    const start = nowMono - windowMs;
    const combinedMetrics = [...this.mainMetrics, ...this.perfMetrics].sort((a, b) => a.mono_ms - b.mono_ms);
    // Coverage is based on the OLDEST RETAINED samples, not the oldest sample
    // ever seen before bounded-ring eviction.
    const historyMode = windowMs > METRIC_HISTORY_WINDOW_THRESHOLD_MS;
    const metricBuckets: AdapterMetricBucket[] = [];
    const frameBuckets: FrameHistoryBucket[] = [];
    let historyStartMonoMs: number | null = null;
    if (historyMode) {
      for (const [name, byBucket] of this.metricHistory) {
        for (const [bucketMono, accum] of byBucket) {
          // 只纳入完整落在窗口内的桶，避免把窗口起点之前最多 10 秒的样本算进来。
          if (bucketMono < start || bucketMono > nowMono) continue;
          metricBuckets.push({
            mono_ms: bucketMono,
            last_mono_ms: accum.last_mono_ms,
            name,
            unit: accum.unit,
            source: accum.source,
            sum: accum.sum,
            count: accum.count,
            min: accum.min,
            max: accum.max,
            last: accum.last,
          });
          historyStartMonoMs =
            historyStartMonoMs === null ? bucketMono : Math.min(historyStartMonoMs, bucketMono);
        }
      }
      for (const [bucketMono, accum] of this.frameHistory) {
        if (bucketMono < start || bucketMono > nowMono) continue;
        frameBuckets.push({
          mono_ms: bucketMono,
          counts: { ...accum.counts },
          dropped_reasons: { ...accum.dropped_reasons },
        });
        historyStartMonoMs =
          historyStartMonoMs === null ? bucketMono : Math.min(historyStartMonoMs, bucketMono);
      }
      metricBuckets.sort(
        (left, right) => left.mono_ms - right.mono_ms || left.name.localeCompare(right.name),
      );
      frameBuckets.sort((left, right) => left.mono_ms - right.mono_ms);
    }
    if (!historyMode) {
      const monoTimes = [
        ...this.frames.map((entry) => entry.mono_ms),
        ...this.actions.map((entry) => entry.mono_ms),
        ...combinedMetrics.map((entry) => entry.mono_ms),
      ];
      historyStartMonoMs = monoTimes.length > 0 ? Math.min(...monoTimes) : null;
    }
    // 历史桶按 10 秒对齐，最早可用桶最多比请求下界晚一个桶宽度仍视为覆盖。
    const windowCovered =
      historyStartMonoMs !== null &&
      historyStartMonoMs <= start + (historyMode ? METRIC_HISTORY_BUCKET_MS : 0);
    return {
      frames: this.frames.filter((e) => e.mono_ms >= start && e.mono_ms <= nowMono),
      actions: this.actions.filter((e) => e.mono_ms >= start && e.mono_ms <= nowMono),
      metrics: combinedMetrics.filter((e) => e.mono_ms >= start && e.mono_ms <= nowMono),
      metricBuckets: historyMode ? metricBuckets : [],
      frameBuckets: historyMode ? frameBuckets : [],
      sampling: historyMode ? 'history' : 'raw',
      historyStartMonoMs,
      windowCovered,
    };
  }

  counts(): { frames: number; actions: number; metrics: number } {
    return {
      frames: this.frames.length,
      actions: this.actions.length,
      metrics: this.mainMetrics.length + this.perfMetrics.length,
    };
  }
}

export interface AggregationResult {
  frame: {
    capture_attempts: number | null;
    capture_ok: number | null;
    dropped: number | null;
    dropped_reasons: Record<string, number>;
    pair_rejected: number | null;
    static_published: number | null;
    invalidated: number | null;
    sample_rate_hz: number | null;
    frame_age_ms: number | null;
    current_seq: number | null;
    phase: 'empty' | 'valid' | 'invalidated';
  };
  actions: {
    total: number | null;
    applied: number | null;
    failed: number | null;
    uncertain: number | null;
    latency_ms: {
      p50: number | null;
      p90: number | null;
      p95: number | null;
      p99: number | null;
      max: number | null;
    } | null;
  };
  adapterMetrics: Array<{
    name: string;
    unit: string;
    source: string;
    samples: number;
    last: number;
    min: number;
    max: number;
    avg: number;
  }>;
  insufficientSamples: boolean;
}

/** Aggregates one target ring snapshot according to nearest-rank percentiles. */
export function aggregateRing(
  snap: ReturnType<MetricsRing['snapshot']>,
  gate: { phase: 'empty' | 'valid' | 'invalidated'; currentSeq: number | null; frameAgeMs: number | null },
  effectiveWindowMs: number,
): AggregationResult {
  const history = snap.sampling === 'history';
  const frameBuckets = snap.frameBuckets ?? [];
  const metricBuckets = snap.metricBuckets ?? [];
  const frameCounts = new Map<FrameMetricKind, number>();
  const droppedReasons: Record<string, number> = {};
  if (history) {
    for (const bucket of frameBuckets) {
      for (const [kind, amount] of Object.entries(bucket.counts) as Array<[FrameMetricKind, number]>) {
        frameCounts.set(kind, (frameCounts.get(kind) ?? 0) + amount);
      }
      for (const [reason, amount] of Object.entries(bucket.dropped_reasons)) {
        droppedReasons[reason] = (droppedReasons[reason] ?? 0) + amount;
      }
    }
  } else {
    for (const entry of snap.frames) {
      frameCounts.set(entry.kind, (frameCounts.get(entry.kind) ?? 0) + 1);
      if (entry.kind === 'dropped') {
        const reason = entry.reason ?? 'unknown';
        droppedReasons[reason] = (droppedReasons[reason] ?? 0) + 1;
      }
    }
  }
  const hasFrameBase =
    (frameCounts.get('capture_attempt') ?? 0) > 0 || (frameCounts.get('capture_ok') ?? 0) > 0;
  const count = (kind: FrameMetricKind): number | null => {
    if (!hasFrameBase && (history ? frameBuckets.length === 0 : snap.frames.length === 0)) {
      return null;
    }
    return frameCounts.get(kind) ?? 0;
  };
  const actionBase = snap.actions.length > 0;
  const latencySamples = snap.actions
    .map((entry) => entry.latency_ms)
    .filter((value): value is number => value !== null && value !== undefined);
  const lat = latencyStats(latencySamples);
  let adapterMetrics: AggregationResult['adapterMetrics'];
  if (history) {
    const byName = new Map<
      string,
      {
        sum: number;
        count: number;
        min: number;
        max: number;
        lastMono: number;
        last: number;
        unit: string;
        source: string;
      }
    >();
    for (const bucket of metricBuckets) {
      if (bucket.count <= 0 || !Number.isFinite(bucket.sum)) continue;
      const current = byName.get(bucket.name);
      if (current === undefined) {
        byName.set(bucket.name, {
          sum: bucket.sum,
          count: bucket.count,
          min: bucket.min,
          max: bucket.max,
          lastMono: bucket.last_mono_ms,
          last: bucket.last,
          unit: bucket.unit,
          source: bucket.source,
        });
      } else {
        current.sum += bucket.sum;
        current.count += bucket.count;
        current.min = Math.min(current.min, bucket.min);
        current.max = Math.max(current.max, bucket.max);
        if (bucket.last_mono_ms >= current.lastMono) {
          current.lastMono = bucket.last_mono_ms;
          current.last = bucket.last;
          current.unit = bucket.unit;
          current.source = bucket.source;
        }
      }
    }
    adapterMetrics = [...byName.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, stats]) => ({
        name,
        unit: stats.unit,
        source: stats.source,
        samples: stats.count,
        last: stats.last,
        min: stats.min,
        max: stats.max,
        avg: round6(stats.sum / stats.count),
      }));
  } else {
    const byName = new Map<string, AdapterMetricEntry[]>();
    for (const entry of snap.metrics) {
      if (entry.value === null || !Number.isFinite(entry.value)) continue;
      const list = byName.get(entry.name) ?? [];
      list.push(entry);
      byName.set(entry.name, list);
    }
    adapterMetrics = [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entries]) => {
        const values = entries.map((entry) => entry.value!).filter((value) => Number.isFinite(value));
        const sum = values.reduce((acc, value) => acc + value, 0);
        const lastEntry = entries.reduce((latest, current) =>
          current.mono_ms >= latest.mono_ms ? current : latest,
        );
        return {
          name,
          unit: lastEntry.unit,
          source: lastEntry.source,
          samples: values.length,
          last: values[values.length - 1]!,
          min: Math.min(...values),
          max: Math.max(...values),
          avg: round6(sum / values.length),
        };
      });
  }
  return {
    frame: {
      capture_attempts: count('capture_attempt'),
      capture_ok: count('capture_ok'),
      dropped: count('dropped'),
      dropped_reasons: droppedReasons,
      pair_rejected: count('pair_rejected'),
      static_published: count('published'),
      invalidated: count('invalidated'),
      sample_rate_hz: hasFrameBase
        ? round6(((frameCounts.get('capture_ok') ?? 0) / Math.max(1, effectiveWindowMs)) * 1000)
        : null,
      frame_age_ms: gate.frameAgeMs,
      current_seq: gate.currentSeq,
      phase: gate.phase,
    },
    actions: {
      total: actionBase ? snap.actions.length : null,
      applied: actionBase ? snap.actions.filter((a) => a.status === 'applied').length : null,
      failed: actionBase ? snap.actions.filter((a) => a.status === 'failed').length : null,
      uncertain: actionBase ? snap.actions.filter((a) => a.status === 'uncertain').length : null,
      latency_ms: actionBase
        ? { p50: lat.p50, p90: lat.p90, p95: lat.p95, p99: lat.p99, max: lat.max }
        : null,
    },
    adapterMetrics,
    insufficientSamples: history
      ? frameBuckets.length === 0 || metricBuckets.length === 0
      : snap.frames.length === 0 ||
        snap.actions.length === 0 ||
        (!snap.windowCovered && snap.frames.length < 2) ||
        snap.metrics.length === 0,
  };
}

export function percentileFromValues(values: readonly number[], p: number): number | null {
  return nearestRank(
    [...values].sort((a, b) => a - b),
    clamp(p, 0, 100),
  );
}

export type { MetricsWindowResult };
