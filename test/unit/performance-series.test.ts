import { describe, expect, it } from 'vitest';
import { buildPerformanceSeries } from '../../src/core/performance-series.js';
import type {
  AdapterMetricBucket,
  AdapterMetricEntry,
  FrameHistoryBucket,
  FrameMetricEntry,
} from '../../src/core/metrics-ring.js';

function metric(
  mono_ms: number,
  name: string,
  value: number | null,
  unit: AdapterMetricEntry['unit'] = 'pct',
): AdapterMetricEntry {
  return { mono_ms, name, value, unit, source: 'adapter', perf: false };
}

function frame(mono_ms: number, kind: FrameMetricEntry['kind']): FrameMetricEntry {
  return { mono_ms, kind };
}

const baseWindow = {
  window_start_mono_ms: 0,
  window_end_mono_ms: 5_000,
  generated_at_ms: 10_000,
};

describe('performance series projection', () => {
  it('keeps every real adapter sample and wall-clock timestamp when within budget', () => {
    const series = buildPerformanceSeries(
      {
        frames: [],
        metrics: [
          metric(1_000, 'app.cpu_pct', 3.5),
          metric(2_000, 'app.mem_bytes', 33_554_432, 'bytes'),
          metric(3_000, 'app.cpu_pct', null),
          metric(4_000, 'app.cpu_pct', 7.25),
          metric(5_000, 'battery_pct', 87),
          metric(Number.NaN, 'app.cpu_pct', 99),
        ],
      },
      baseWindow,
    );
    expect(series.map((entry) => entry.name)).toEqual(['app.cpu_pct', 'app.mem_bytes', 'battery_pct']);
    const cpu = series[0]!;
    expect(cpu.sample_count).toBe(2);
    expect(cpu.aggregated).toBe(false);
    expect(cpu.points).toEqual([
      { t_ms: 6_000, value: 3.5 },
      { t_ms: 9_000, value: 7.25 },
    ]);
    expect(series[1]!.points).toEqual([{ t_ms: 7_000, value: 33_554_432 }]);
    expect(series[1]!.unit).toBe('bytes');
    expect(series[2]!.points).toEqual([{ t_ms: 10_000, value: 87 }]);
  });

  it('downsamples only beyond the point budget with real bucket min/max/avg and sample counts', () => {
    const metrics: AdapterMetricEntry[] = [];
    for (let index = 0; index < 10; index += 1) {
      metrics.push(metric(index * 100, 'app.cpu_pct', index));
    }
    const series = buildPerformanceSeries({ frames: [], metrics }, { ...baseWindow, max_points: 3 });
    const cpu = series.find((entry) => entry.name === 'app.cpu_pct')!;
    expect(cpu.aggregated).toBe(true);
    expect(cpu.sample_count).toBe(10);
    expect(cpu.points.length).toBeLessThanOrEqual(3);
    expect(cpu.points.reduce((sum, point) => sum + (point.samples ?? 0), 0)).toBe(10);
    expect(cpu.points[0]).toMatchObject({ value: 1.5, min: 0, max: 3, samples: 4 });
    expect(cpu.points.at(-1)).toMatchObject({ value: 8, min: 7, max: 9, samples: 3 });
    expect(cpu.points).toHaveLength(3);
    for (const point of cpu.points) {
      expect(Number.isFinite(point.t_ms)).toBe(true);
      expect(point.min!).toBeLessThanOrEqual(point.max!);
      expect(point.value).toBeGreaterThanOrEqual(point.min!);
      expect(point.value).toBeLessThanOrEqual(point.max!);
    }
  });

  it('derives frame rate from capture_ok events and emits real zero buckets between them', () => {
    const series = buildPerformanceSeries(
      {
        metrics: [],
        frames: [
          frame(500, 'capture_attempt'),
          frame(600, 'capture_ok'),
          frame(700, 'capture_ok'),
          frame(8_000, 'capture_attempt'),
          frame(8_100, 'capture_ok'),
          frame(9_900, 'pair_rejected'),
          frame(12_000, 'capture_ok'),
        ],
      },
      { ...baseWindow, window_end_mono_ms: 10_000, generated_at_ms: 20_000, max_points: 4 },
    );
    const rate = series.find((entry) => entry.name === 'frame.rate_hz')!;
    expect(rate.unit).toBe('fps');
    expect(rate.aggregated).toBe(true);
    expect(rate.sample_count).toBe(3);
    // 窗口 10s / 4 点 = 2.5s 桶；两段真实活动之间的空桶输出 0，不补窗口外数据。
    expect(rate.points).toEqual([
      { t_ms: 12_500, value: 0.8, samples: 2 },
      { t_ms: 15_000, value: 0, samples: 0 },
      { t_ms: 17_500, value: 0, samples: 0 },
      { t_ms: 20_000, value: 0.4, samples: 1 },
    ]);
  });

  it('does not invent frame-rate points or metrics when there are no samples', () => {
    expect(buildPerformanceSeries({ frames: [], metrics: [] }, baseWindow)).toEqual([]);
    const outside = buildPerformanceSeries(
      { frames: [frame(20_000, 'capture_ok')], metrics: [] },
      baseWindow,
    );
    expect(outside).toEqual([]);
    const nullOnly = buildPerformanceSeries(
      { frames: [frame(1_000, 'published')], metrics: [metric(1_000, 'app.cpu_pct', null)] },
      baseWindow,
    );
    // 只有 published 事件没有 capture_ok 数据，但该时段确实有帧活动：速率是真实 0。
    expect(nullOnly).toHaveLength(1);
    expect(nullOnly[0]!.name).toBe('frame.rate_hz');
    expect(nullOnly[0]!.points.every((point) => point.value === 0)).toBe(true);
  });

  it('counts a capture event exactly on the window upper bound inside the last bucket', () => {
    const boundary = buildPerformanceSeries(
      { frames: [frame(5_000, 'capture_ok')], metrics: [] },
      { ...baseWindow, max_points: 240 },
    );
    const rate = boundary.find((entry) => entry.name === 'frame.rate_hz')!;
    expect(rate.points.length).toBeGreaterThan(0);
    expect(rate.points.at(-1)).toMatchObject({ t_ms: 10_000, samples: 1 });
    expect(rate.points.at(-1)!.value).toBeGreaterThan(0);
    expect(rate.sample_count).toBe(1);
  });

  it('projects 24-hour history buckets to at most max_points using weighted samples and real min/max', () => {
    const start = 1_700_000_000_000;
    const duration = 86_400_000;
    const metricBuckets: AdapterMetricBucket[] = [];
    const frameBuckets: FrameHistoryBucket[] = [];
    // 一天 8640 个 10 秒真实桶；每桶 2 个样本，值随桶号变化。
    for (let index = 0; index < 8_640; index += 1) {
      const mono = start + index * 10_000;
      const value = index % 100;
      metricBuckets.push({
        mono_ms: mono,
        last_mono_ms: mono + 9_000,
        name: 'app.cpu_pct',
        unit: 'pct',
        source: 'adapter',
        sum: value * 2,
        count: 2,
        min: value,
        max: value + 1,
        last: value + 1,
      });
      frameBuckets.push({
        mono_ms: mono,
        counts: {
          capture_attempt: 10,
          capture_ok: index % 2 === 0 ? 8 : 4,
          ...(index % 2 === 0 ? {} : { dropped: 6 }),
        },
        dropped_reasons: index % 2 === 0 ? {} : { stale_epoch: 6 },
      });
    }
    const series = buildPerformanceSeries(
      { frames: [], metrics: [], metricBuckets, frameBuckets },
      {
        window_start_mono_ms: start,
        window_end_mono_ms: start + duration,
        generated_at_ms: start + duration,
        max_points: 240,
      },
    );
    const cpu = series.find((entry) => entry.name === 'app.cpu_pct')!;
    expect(cpu.aggregated).toBe(true);
    expect(cpu.sample_count).toBe(8_640 * 2);
    expect(cpu.points.length).toBeLessThanOrEqual(240);
    expect(cpu.points.reduce((total, point) => total + (point.samples ?? 0), 0)).toBe(17_280);
    for (const point of cpu.points) {
      expect(point.value).toBeGreaterThanOrEqual(point.min!);
      expect(point.value).toBeLessThanOrEqual(point.max!);
      expect(point.samples).toBeGreaterThan(0);
    }
    const rate = series.find((entry) => entry.name === 'frame.rate_hz')!;
    expect(rate.sample_count).toBe(4_320 * 8 + 4_320 * 4);
    expect(rate.points.length).toBeLessThanOrEqual(240);
    expect(rate.points.some((point) => point.value > 0)).toBe(true);
  });
});
