/**
 * 性能历史序列投影：只把既有 MetricsRing 的真实样本转换成有界时间序列，
 * 供页面绘图与数据导出。这里不采样、不插值、不伪造缺失点；聚合仅在样本数
 * 超过渲染/传输预算时按等宽时间桶计算真实均值、最小值和最大值。
 */
import type {
  AdapterMetricBucket,
  AdapterMetricEntry,
  FrameHistoryBucket,
  FrameMetricEntry,
} from './metrics-ring.js';
import type { PerformanceSeriesPoint, PerformanceSeriesView } from '../contracts/types.js';
import { round6 } from './canonical.js';

export const DEFAULT_PERFORMANCE_SERIES_POINTS = 240;

export interface PerformanceSeriesSource {
  frames: readonly FrameMetricEntry[];
  metrics: readonly AdapterMetricEntry[];
  /** 长窗口（超过 15 分钟）的真实 10 秒聚合历史；存在时优先于原始环。 */
  metricBuckets?: readonly AdapterMetricBucket[];
  frameBuckets?: readonly FrameHistoryBucket[];
}

export interface PerformanceSeriesWindow {
  /** 请求窗口的单调时钟下界。 */
  window_start_mono_ms: number;
  /** 当前（或本次快照对应的）单调时钟上界，用于换算 wall-clock 时间戳。 */
  window_end_mono_ms: number;
  /** 与 window_end_mono_ms 对应的墙钟毫秒，写入导出时间戳。 */
  generated_at_ms: number;
  max_points?: number;
}

function wallTime(monoMs: number, input: PerformanceSeriesWindow): number {
  // 单调时钟只用于计算相对窗口的偏移，墙钟基准来自同一快照的 generated_at；
  // 这样前端/CSV 拿到的是实际采集时刻，而不是随查询变化的相对秒数。
  return Math.round(input.generated_at_ms - (input.window_end_mono_ms - monoMs));
}

function normalizeMaxPoints(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_PERFORMANCE_SERIES_POINTS;
  return Math.max(2, Math.min(1024, Math.floor(value)));
}

function adapterSeries(
  name: string,
  entries: readonly AdapterMetricEntry[],
  input: PerformanceSeriesWindow,
  maxPoints: number,
): PerformanceSeriesView | null {
  const valid = entries.filter(
    (entry) => entry.value !== null && Number.isFinite(entry.value) && Number.isFinite(entry.mono_ms),
  );
  if (valid.length === 0) return null;
  valid.sort((left, right) => left.mono_ms - right.mono_ms);
  const unit = valid[valid.length - 1]!.unit;
  if (valid.length <= maxPoints) {
    // 样本量未超过预算时保留每个真实样本的精确值和采集时刻。
    return {
      name,
      unit,
      points: valid.map((entry) => ({ t_ms: wallTime(entry.mono_ms, input), value: entry.value! })),
      sample_count: valid.length,
      aggregated: false,
    };
  }
  const first = valid[0]!.mono_ms;
  const last = valid[valid.length - 1]!.mono_ms;
  const span = Math.max(1, last - first + 1);
  const bucketMs = Math.max(1, Math.ceil(span / maxPoints));
  const buckets = new Map<
    number,
    { sum: number; count: number; min: number; max: number; lastMono: number }
  >();
  for (const entry of valid) {
    const index = Math.floor((entry.mono_ms - first) / bucketMs);
    const value = entry.value!;
    const bucket = buckets.get(index);
    if (bucket === undefined) {
      buckets.set(index, { sum: value, count: 1, min: value, max: value, lastMono: entry.mono_ms });
    } else {
      bucket.sum += value;
      bucket.count += 1;
      bucket.min = Math.min(bucket.min, value);
      bucket.max = Math.max(bucket.max, value);
      bucket.lastMono = Math.max(bucket.lastMono, entry.mono_ms);
    }
  }
  const points: PerformanceSeriesPoint[] = [...buckets.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, bucket]) => ({
      t_ms: wallTime(bucket.lastMono, input),
      value: round6(bucket.sum / bucket.count),
      min: round6(bucket.min),
      max: round6(bucket.max),
      samples: bucket.count,
    }));
  // 只保留确实含样本的时间桶；不为了图表连续而补造零值或插值点。
  return { name, unit, points, sample_count: valid.length, aggregated: true };
}

/** 把 10 秒真实聚合桶投影为有界序列；超过预算时按样本数加权再聚合。 */
function adapterSeriesFromBuckets(
  name: string,
  buckets: readonly AdapterMetricBucket[],
  input: PerformanceSeriesWindow,
  maxPoints: number,
): PerformanceSeriesView | null {
  const valid = buckets
    .filter(
      (bucket) =>
        bucket.count > 0 &&
        Number.isFinite(bucket.sum) &&
        Number.isFinite(bucket.mono_ms) &&
        Number.isFinite(bucket.min) &&
        Number.isFinite(bucket.max) &&
        bucket.mono_ms >= input.window_start_mono_ms &&
        bucket.mono_ms <= input.window_end_mono_ms,
    )
    .sort((left, right) => left.mono_ms - right.mono_ms);
  if (valid.length === 0) return null;
  const unit = valid[valid.length - 1]!.unit;
  const totalSamples = valid.reduce((sum, bucket) => sum + bucket.count, 0);
  if (valid.length <= maxPoints) {
    return {
      name,
      unit,
      points: valid.map((bucket) => ({
        t_ms: wallTime(bucket.last_mono_ms, input),
        value: round6(bucket.sum / bucket.count),
        min: round6(bucket.min),
        max: round6(bucket.max),
        samples: bucket.count,
      })),
      sample_count: totalSamples,
      aggregated: true,
    };
  }
  const first = valid[0]!.mono_ms;
  const last = valid[valid.length - 1]!.mono_ms;
  const span = Math.max(1, last - first + 1);
  const bucketMs = Math.max(1, Math.ceil(span / maxPoints));
  const grouped = new Map<
    number,
    {
      sum: number;
      count: number;
      min: number;
      max: number;
      lastMono: number;
    }
  >();
  for (const bucket of valid) {
    const index = Math.floor((bucket.mono_ms - first) / bucketMs);
    const current = grouped.get(index);
    if (current === undefined) {
      grouped.set(index, {
        sum: bucket.sum,
        count: bucket.count,
        min: bucket.min,
        max: bucket.max,
        lastMono: bucket.last_mono_ms,
      });
    } else {
      current.sum += bucket.sum;
      current.count += bucket.count;
      current.min = Math.min(current.min, bucket.min);
      current.max = Math.max(current.max, bucket.max);
      current.lastMono = Math.max(current.lastMono, bucket.last_mono_ms);
    }
  }
  return {
    name,
    unit,
    points: [...grouped.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, group]) => ({
        t_ms: wallTime(group.lastMono, input),
        value: round6(group.sum / group.count),
        min: round6(group.min),
        max: round6(group.max),
        samples: group.count,
      })),
    sample_count: totalSamples,
    aggregated: true,
  };
}

/**
 * 帧率序列：按采集成功（capture_ok）事件的真实时间分桶计数，再除以该桶在
 * 窗口内的有效时长。从首个到最后一个帧事件之间的空桶也输出真实 0，便于看出
 * 采集停止；窗口外和无任何帧事件时不输出伪 0。
 */
function frameRateSeries(
  frames: readonly FrameMetricEntry[],
  input: PerformanceSeriesWindow,
  maxPoints: number,
): PerformanceSeriesView | null {
  const events = frames.filter(
    (entry) =>
      Number.isFinite(entry.mono_ms) &&
      entry.mono_ms >= input.window_start_mono_ms &&
      entry.mono_ms <= input.window_end_mono_ms,
  );
  if (events.length === 0) return null;
  const windowMs = Math.max(1, input.window_end_mono_ms - input.window_start_mono_ms);
  const bucketMs = Math.max(250, Math.ceil(windowMs / maxPoints));
  const bucketCount = Math.max(1, Math.ceil(windowMs / bucketMs));
  const indexOf = (monoMs: number): number =>
    Math.min(bucketCount - 1, Math.max(0, Math.floor((monoMs - input.window_start_mono_ms) / bucketMs)));
  let firstActive = Number.POSITIVE_INFINITY;
  let lastActive = Number.NEGATIVE_INFINITY;
  const okByBucket = new Map<number, number>();
  for (const event of events) {
    // 恰在窗口上界的样本落在最后一个桶内，不能算出越界桶导致 0 时长被跳过。
    const index = indexOf(event.mono_ms);
    firstActive = Math.min(firstActive, index);
    lastActive = Math.max(lastActive, index);
    if (event.kind === 'capture_ok') okByBucket.set(index, (okByBucket.get(index) ?? 0) + 1);
  }
  if (!Number.isFinite(firstActive) || !Number.isFinite(lastActive)) return null;
  const points: PerformanceSeriesPoint[] = [];
  let okSamples = 0;
  // 只遍历实际发生帧事件的范围；该范围由窗口宽度与 maxPoints 共同限制。
  for (let index = Math.max(0, firstActive); index <= lastActive; index += 1) {
    const bucketStart = input.window_start_mono_ms + index * bucketMs;
    const bucketEnd = Math.min(input.window_end_mono_ms, bucketStart + bucketMs);
    const overlapMs = bucketEnd - bucketStart;
    if (overlapMs <= 0) continue;
    const ok = okByBucket.get(index) ?? 0;
    okSamples += ok;
    points.push({
      t_ms: wallTime(bucketEnd, input),
      value: round6(ok / (overlapMs / 1000)),
      samples: ok,
    });
  }
  return {
    name: 'frame.rate_hz',
    unit: 'fps',
    points,
    sample_count: okSamples,
    aggregated: true,
  };
}

/** 长窗口帧率：以真实 capture_ok 计数桶重建有界 frame.rate_hz 序列。 */
function frameRateSeriesFromBuckets(
  buckets: readonly FrameHistoryBucket[],
  input: PerformanceSeriesWindow,
  maxPoints: number,
): PerformanceSeriesView | null {
  const events = buckets
    .filter(
      (bucket) =>
        Number.isFinite(bucket.mono_ms) &&
        bucket.mono_ms >= input.window_start_mono_ms &&
        bucket.mono_ms <= input.window_end_mono_ms,
    )
    .sort((left, right) => left.mono_ms - right.mono_ms);
  if (events.length === 0) return null;
  const windowMs = Math.max(1, input.window_end_mono_ms - input.window_start_mono_ms);
  const bucketMs = Math.max(1, Math.ceil(windowMs / maxPoints));
  const bucketCount = Math.max(1, Math.ceil(windowMs / bucketMs));
  const indexOf = (monoMs: number): number =>
    Math.min(bucketCount - 1, Math.max(0, Math.floor((monoMs - input.window_start_mono_ms) / bucketMs)));
  const okByBucket = new Map<number, number>();
  let firstActive = Number.POSITIVE_INFINITY;
  let lastActive = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    const index = indexOf(event.mono_ms);
    const ok = event.counts.capture_ok ?? 0;
    firstActive = Math.min(firstActive, index);
    lastActive = Math.max(lastActive, index);
    if (ok > 0) okByBucket.set(index, (okByBucket.get(index) ?? 0) + ok);
  }
  if (!Number.isFinite(firstActive) || !Number.isFinite(lastActive)) return null;
  const points: PerformanceSeriesPoint[] = [];
  let okSamples = 0;
  for (let index = Math.max(0, firstActive); index <= lastActive; index += 1) {
    const bucketStart = input.window_start_mono_ms + index * bucketMs;
    const bucketEnd = Math.min(input.window_end_mono_ms, bucketStart + bucketMs);
    const overlapMs = bucketEnd - bucketStart;
    if (overlapMs <= 0) continue;
    const ok = okByBucket.get(index) ?? 0;
    okSamples += ok;
    points.push({
      t_ms: wallTime(bucketEnd, input),
      value: round6(ok / (overlapMs / 1000)),
      samples: ok,
    });
  }
  return {
    name: 'frame.rate_hz',
    unit: 'fps',
    points,
    sample_count: okSamples,
    aggregated: true,
  };
}

/**
 * 将一次 MetricsRing 快照投影为稳定排序的序列数组。每个适配器指标保持原始
 * 名称（如 app.cpu_pct、app.mem_bytes、battery_pct）；帧率是事件计数的派生
 * 序列 frame.rate_hz。输出大小由 max_points 严格约束，供每 3 秒轮询安全使用。
 */
export function buildPerformanceSeries(
  source: PerformanceSeriesSource,
  window: PerformanceSeriesWindow,
): PerformanceSeriesView[] {
  const maxPoints = normalizeMaxPoints(window.max_points);
  const byName = new Map<string, AdapterMetricEntry[]>();
  const series: PerformanceSeriesView[] = [];
  if (source.metricBuckets !== undefined && source.metricBuckets.length > 0) {
    const bucketByName = new Map<string, AdapterMetricBucket[]>();
    for (const bucket of source.metricBuckets) {
      if (typeof bucket.name !== 'string' || bucket.name.length === 0 || bucket.name.length > 128) {
        continue;
      }
      const list = bucketByName.get(bucket.name);
      if (list !== undefined) list.push(bucket);
      else bucketByName.set(bucket.name, [bucket]);
    }
    for (const name of [...bucketByName.keys()].sort((left, right) => left.localeCompare(right))) {
      const projected = adapterSeriesFromBuckets(name, bucketByName.get(name)!, window, maxPoints);
      if (projected !== null) series.push(projected);
    }
    if (source.frameBuckets !== undefined && source.frameBuckets.length > 0) {
      const frameRate = frameRateSeriesFromBuckets(source.frameBuckets, window, maxPoints);
      if (frameRate !== null) series.push(frameRate);
    }
    return series;
  }
  for (const entry of source.metrics) {
    if (typeof entry.name !== 'string' || entry.name.length === 0 || entry.name.length > 128) continue;
    if (entry.value === null || !Number.isFinite(entry.value) || !Number.isFinite(entry.mono_ms)) continue;
    const list = byName.get(entry.name);
    if (list !== undefined) list.push(entry);
    else byName.set(entry.name, [entry]);
  }
  for (const name of [...byName.keys()].sort((left, right) => left.localeCompare(right))) {
    const entries = byName.get(name)!;
    const projected = adapterSeries(name, entries, window, maxPoints);
    if (projected !== null) series.push(projected);
  }
  const frameRate = frameRateSeries(source.frames, window, maxPoints);
  if (frameRate !== null) series.push(frameRate);
  return series;
}
