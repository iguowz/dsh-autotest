import { describe, expect, it } from 'vitest';
import {
  MetricsRing,
  aggregateRing,
  latencyStats,
  nearestRank,
  percentileFromValues,
  type ActionMetricEntry,
  type AdapterMetricEntry,
  type FrameMetricEntry,
} from '../../src/core/metrics-ring.js';

function action(
  mono: number,
  status: ActionMetricEntry['status'],
  latency: number | null,
): ActionMetricEntry {
  const entry: ActionMetricEntry = { mono_ms: mono, action: 'click', status, latency_ms: latency };
  if (status === 'failed') entry.error_code = 'ACTION_TIMEOUT';
  return entry;
}

function metric(
  mono: number,
  name: string,
  value: number | null,
  extra: Partial<Pick<AdapterMetricEntry, 'unit' | 'source' | 'perf'>> = {},
): AdapterMetricEntry {
  return {
    mono_ms: mono,
    name,
    value,
    unit: extra.unit ?? 'pct',
    source: extra.source ?? 'adapter',
    perf: extra.perf ?? false,
  };
}

const emptyGate = { phase: 'empty' as const, currentSeq: null, frameAgeMs: null };

describe('nearest-rank percentiles', () => {
  it('returns null without samples', () => {
    expect(nearestRank([], 50)).toBeNull();
    expect(nearestRank([], 99)).toBeNull();
    expect(latencyStats([])).toEqual({ p50: null, p90: null, p95: null, p99: null, max: null, count: 0 });
  });

  it('uses ceil(q/100 * n) with one-based ranks and no interpolation', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(latencyStats(hundred)).toEqual({
      p50: 50,
      p90: 90,
      p95: 95,
      p99: 99,
      max: 100,
      count: 100,
    });
    // n=4: rank(50)=2, rank(90)=4, rank(95)=4, rank(99)=4.
    expect(latencyStats([40, 10, 30, 20])).toEqual({
      p50: 20,
      p90: 40,
      p95: 40,
      p99: 40,
      max: 40,
      count: 4,
    });
    expect(nearestRank([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
    expect(nearestRank([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 90)).toBe(90);
    expect(nearestRank([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
    expect(nearestRank([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 99)).toBe(100);
    expect(nearestRank([42], 50)).toBe(42);
    expect(nearestRank([42], 99)).toBe(42);
  });

  it('sorts a copy and does not mutate the caller samples', () => {
    const samples = [30, 10, 20];
    const stats = latencyStats(samples);
    expect(stats.p50).toBe(20);
    expect(samples).toEqual([30, 10, 20]);
  });

  it('clamps percentiles in percentileFromValues', () => {
    expect(percentileFromValues([3, 1, 2], 50)).toBe(2);
    expect(percentileFromValues([3, 1, 2], 0)).toBe(1);
    expect(percentileFromValues([3, 1, 2], -10)).toBe(1);
    expect(percentileFromValues([3, 1, 2], 150)).toBe(3);
    expect(percentileFromValues([], 50)).toBeNull();
  });
});

describe('MetricsRing bounded rings and windows', () => {
  it('starts empty with null history', () => {
    const ring = new MetricsRing();
    expect(ring.counts()).toEqual({ frames: 0, actions: 0, metrics: 0 });
    const snap = ring.snapshot(1_000, 500);
    expect(snap).toEqual({
      frames: [],
      actions: [],
      metrics: [],
      metricBuckets: [],
      frameBuckets: [],
      sampling: 'raw',
      historyStartMonoMs: null,
      windowCovered: false,
    });
  });

  it('overwrites the oldest frame and action entries beyond capacity', () => {
    const ring = new MetricsRing(3, 2);
    ring.recordFrame({ mono_ms: 100, kind: 'capture_attempt' });
    ring.recordFrame({ mono_ms: 200, kind: 'capture_ok' });
    ring.recordFrame({ mono_ms: 300, kind: 'dropped', reason: 'stale_epoch' });
    ring.recordFrame({ mono_ms: 400, kind: 'published' });
    expect(ring.counts().frames).toBe(3);

    ring.recordAction(action(100, 'applied', 5));
    ring.recordAction(action(200, 'failed', 10));
    ring.recordAction(action(300, 'uncertain', 20));
    ring.recordAction(action(400, 'applied', 30));
    expect(ring.counts().actions).toBe(3);

    const snap = ring.snapshot(400, 1_000);
    expect(snap.frames.map((entry) => entry.mono_ms)).toEqual([200, 300, 400]);
    expect(snap.frames.map((entry) => entry.kind)).toEqual(['capture_ok', 'dropped', 'published']);
    expect(snap.actions.map((entry) => entry.mono_ms)).toEqual([200, 300, 400]);
    expect(snap.actions.map((entry) => entry.status)).toEqual(['failed', 'uncertain', 'applied']);
  });

  it('keeps metric samples bounded by the provided capacity for each class', () => {
    const ring = new MetricsRing(2, 2);
    ring.recordMetric(metric(10, 'perf.one', 1, { perf: true }));
    ring.recordMetric(metric(20, 'perf.two', 2, { perf: true }));
    ring.recordMetric(metric(30, 'perf.three', 3, { perf: true }));
    expect(ring.counts().metrics).toBe(2);
    expect(ring.snapshot(100, 1_000).metrics.map((entry) => entry.mono_ms)).toEqual([20, 30]);

    const main = new MetricsRing(2, 2);
    main.recordMetric(metric(10, 'a', 1));
    main.recordMetric(metric(20, 'b', 2));
    main.recordMetric(metric(30, 'c', 3));
    expect(main.snapshot(100, 1_000).metrics.map((entry) => entry.name)).toEqual(['b', 'c']);
    const tiny = new MetricsRing(0, 0);
    tiny.recordMetric(metric(10, 'a', 1));
    tiny.recordMetric(metric(20, 'b', 2));
    expect(tiny.counts().metrics).toBe(1);
  });

  it('keeps main and perf metric rings independently bounded (known defect)', () => {
    // DEFECT: recordMetric stores both classes in one array and applies the
    // capacity of whichever class was recorded last to the whole combined
    // array. A perf sample therefore evicts main samples (and vice versa).
    const ring = new MetricsRing(4, 2);
    const perf = (mono: number, name: string): AdapterMetricEntry => ({
      mono_ms: mono,
      name,
      value: mono,
      unit: 'ms',
      source: 'adapter',
      perf: true,
    });
    const main = (mono: number, name: string): AdapterMetricEntry => ({
      mono_ms: mono,
      name,
      value: mono,
      unit: 'pct',
      source: 'adapter',
      perf: false,
    });
    ring.recordMetric(perf(1, 'p1'));
    ring.recordMetric(perf(2, 'p2'));
    ring.recordMetric(main(3, 'm1'));
    ring.recordMetric(main(4, 'm2'));
    ring.recordMetric(main(5, 'm3'));
    ring.recordMetric(perf(6, 'p3'));
    const names = ring.snapshot(10, 100).metrics.map((entry) => entry.name);
    expect(names.filter((name) => name.startsWith('m'))).toEqual(['m1', 'm2', 'm3']);
    expect(names.filter((name) => name.startsWith('p'))).toEqual(['p2', 'p3']);
  });

  it('filters snapshots on the inclusive [now-window, now] mono interval', () => {
    const ring = new MetricsRing(10, 10);
    ring.recordFrame({ mono_ms: 100, kind: 'capture_attempt' });
    ring.recordFrame({ mono_ms: 200, kind: 'capture_ok' });
    ring.recordFrame({ mono_ms: 300, kind: 'published' });
    ring.recordAction(action(100, 'applied', 1));
    ring.recordAction(action(300, 'applied', 3));
    ring.recordMetric(metric(150, 'alpha', 5));

    const atBoundary = ring.snapshot(300, 200);
    expect(atBoundary.frames.map((entry) => entry.mono_ms)).toEqual([100, 200, 300]);
    expect(atBoundary.actions.map((entry) => entry.mono_ms)).toEqual([100, 300]);
    expect(atBoundary.metrics.map((entry) => entry.mono_ms)).toEqual([150]);
    expect(atBoundary.historyStartMonoMs).toBe(100);
    expect(atBoundary.windowCovered).toBe(true);

    const later = ring.snapshot(200, 100);
    expect(later.frames.map((entry) => entry.mono_ms)).toEqual([100, 200]);
    expect(later.windowCovered).toBe(true);

    const uncovered = ring.snapshot(200, 150);
    expect(uncovered.frames.map((entry) => entry.mono_ms)).toEqual([100, 200]);
    expect(uncovered.windowCovered).toBe(false);

    const outside = ring.snapshot(500, 50);
    expect(outside.frames).toEqual([]);
    expect(outside.metrics).toEqual([]);
    expect(outside.windowCovered).toBe(true);
  });

  it('reports retained history after ring overflow (known defect: firstMonoMs is never refreshed)', () => {
    // DEFECT: MetricsRing.touch() only tracks the minimum mono ever seen. After
    // capacity eviction, historyStartMonoMs still names an evicted entry and
    // windowCovered can claim coverage the bounded ring no longer has.
    const ring = new MetricsRing(2, 2);
    ring.recordFrame({ mono_ms: 100, kind: 'capture_attempt' });
    ring.recordFrame({ mono_ms: 200, kind: 'capture_ok' });
    ring.recordFrame({ mono_ms: 300, kind: 'published' });
    const snap = ring.snapshot(300, 150);
    // Oldest retained sample is 200, so [150,300] is not fully covered.
    expect(snap.historyStartMonoMs).toBe(200);
    expect(snap.windowCovered).toBe(false);
  });

  it('keeps bounded 10-second real aggregates for long windows up to 24 hours', () => {
    const ring = new MetricsRing(3, 2);
    const start = 1_700_000_000_000; // 10 秒桶对齐
    let ok = 0;
    for (let bucket = 0; bucket < 8_640; bucket += 1) {
      const mono = start + bucket * 10_000;
      // 每个桶两个不同值，验证长期聚合按真实样本数加权而非桶均值再平均。
      ring.recordMetric({ ...metric(mono + 1_000, 'app.cpu_pct', 1), perf: true });
      ring.recordMetric({ ...metric(mono + 2_000, 'app.cpu_pct', 3), perf: true });
      ring.recordFrame({ mono_ms: mono + 3_000, kind: 'capture_attempt' });
      if (bucket % 2 === 0) {
        ring.recordFrame({ mono_ms: mono + 4_000, kind: 'capture_ok' });
        ok += 1;
      } else {
        ring.recordFrame({ mono_ms: mono + 4_000, kind: 'dropped', reason: 'stale_epoch' });
      }
    }
    const now = start + 8_640 * 10_000 - 1;
    const snap = ring.snapshot(now, 86_400_000);
    // 高分辨率环只保留最近 3 个事件，但长期窗口仍由真实聚合历史提供。
    expect(snap.sampling).toBe('history');
    expect(ring.counts()).toEqual({ frames: 3, actions: 0, metrics: 2 });
    expect(snap.metricBuckets?.length).toBeGreaterThanOrEqual(8_638);
    expect(snap.metricBuckets?.length).toBeLessThanOrEqual(8_642);
    expect(snap.frameBuckets?.length).toBe(snap.metricBuckets?.length);
    expect(snap.windowCovered).toBe(true);
    const cpu = snap.metricBuckets!.find((bucket) => bucket.name === 'app.cpu_pct')!;
    expect(cpu).toMatchObject({ count: 2, min: 1, max: 3, sum: 4, last: 3, unit: 'pct' });
    const agg = aggregateRing(snap, { phase: 'valid', currentSeq: 1, frameAgeMs: 100 }, 86_400_000);
    expect(agg.adapterMetrics).toEqual([
      {
        name: 'app.cpu_pct',
        unit: 'pct',
        source: 'adapter',
        samples: snap.metricBuckets!.length * 2,
        last: 3,
        min: 1,
        max: 3,
        avg: 2,
      },
    ]);
    expect(agg.frame.capture_attempts).toBe(snap.frameBuckets!.length);
    expect(agg.frame.capture_ok).toBe(ok);
    expect(agg.frame.dropped).toBe(snap.frameBuckets!.length - ok);
    expect(agg.frame.dropped_reasons).toEqual({ stale_epoch: snap.frameBuckets!.length - ok });
    expect(agg.insufficientSamples).toBe(false);

    // 再推进超过 24 小时：最旧桶被淘汰，长期历史数量仍然有界且不再覆盖 24h 窗口。
    const later = ring.snapshot(now + 86_400_000, 86_400_000);
    expect(later.metricBuckets?.length).toBeLessThanOrEqual(8_642);
    expect(later.windowCovered).toBe(false);
    ring.recordMetric({ ...metric(now + 86_400_000 + 10_000, 'app.cpu_pct', 5), perf: true });
    const pruned = ring.snapshot(now + 86_400_000 + 20_000, 86_400_000);
    expect(pruned.metricBuckets!.length).toBeLessThanOrEqual(8_642);
    expect(pruned.metricBuckets!.some((bucket) => bucket.mono_ms < start + 120_000)).toBe(false);
  });
});

describe('aggregateRing', () => {
  it('returns null counts and null latency for an empty ring instead of forging zeros', () => {
    const snap = new MetricsRing().snapshot(1_000, 1_000);
    const agg = aggregateRing(snap, emptyGate, 1_000);
    expect(agg.frame).toEqual({
      capture_attempts: null,
      capture_ok: null,
      dropped: null,
      dropped_reasons: {},
      pair_rejected: null,
      static_published: null,
      invalidated: null,
      sample_rate_hz: null,
      frame_age_ms: null,
      current_seq: null,
      phase: 'empty',
    });
    expect(agg.actions).toEqual({
      total: null,
      applied: null,
      failed: null,
      uncertain: null,
      latency_ms: null,
    });
    expect(agg.adapterMetrics).toEqual([]);
    expect(agg.insufficientSamples).toBe(true);
  });

  it('aggregates frame events, dropped reasons, action latency and adapter metrics', () => {
    const ring = new MetricsRing(100, 100);
    const frames: FrameMetricEntry[] = [
      { mono_ms: 100, kind: 'capture_attempt' },
      { mono_ms: 100, kind: 'capture_ok' },
      { mono_ms: 100, kind: 'dropped', reason: 'stale_epoch' },
      { mono_ms: 200, kind: 'capture_attempt' },
      { mono_ms: 200, kind: 'capture_ok' },
      { mono_ms: 200, kind: 'dropped', reason: 'stale_epoch' },
      { mono_ms: 200, kind: 'pair_rejected' },
      { mono_ms: 300, kind: 'capture_attempt' },
      { mono_ms: 300, kind: 'dropped' },
      { mono_ms: 300, kind: 'published' },
      { mono_ms: 300, kind: 'invalidated' },
    ];
    for (const entry of frames) ring.recordFrame(entry);
    ring.recordAction(action(100, 'applied', 10));
    ring.recordAction(action(150, 'applied', 30));
    ring.recordAction(action(200, 'failed', 20));
    ring.recordAction(action(250, 'uncertain', 40));
    ring.recordAction(action(260, 'cancelled_before_dispatch', 50));
    ring.recordMetric(metric(100, 'alpha', 10));
    ring.recordMetric(metric(200, 'alpha', 30));
    ring.recordMetric(metric(100, 'beta', 80, { unit: 'pct', source: 'os' }));
    ring.recordMetric(metric(200, 'beta', 20, { unit: 'pct', source: 'os' }));
    ring.recordMetric(metric(300, 'beta', null, { unit: 'ms', source: 'cdp', perf: true }));
    ring.recordMetric(metric(100, 'gamma', 1));
    ring.recordMetric(metric(200, 'gamma', 2));
    ring.recordMetric(metric(300, 'gamma', 2));
    ring.recordMetric(metric(150, 'delta', Number.NaN));

    const snap = ring.snapshot(300, 200);
    const agg = aggregateRing(snap, { phase: 'valid', currentSeq: 7, frameAgeMs: 42 }, 2_000);

    expect(agg.frame.capture_attempts).toBe(3);
    expect(agg.frame.capture_ok).toBe(2);
    expect(agg.frame.dropped).toBe(3);
    expect(agg.frame.dropped_reasons).toEqual({ stale_epoch: 2, unknown: 1 });
    expect(agg.frame.pair_rejected).toBe(1);
    expect(agg.frame.static_published).toBe(1);
    expect(agg.frame.invalidated).toBe(1);
    expect(agg.frame.sample_rate_hz).toBe(1);
    expect(agg.frame.frame_age_ms).toBe(42);
    expect(agg.frame.current_seq).toBe(7);
    expect(agg.frame.phase).toBe('valid');

    expect(agg.actions.total).toBe(5);
    expect(agg.actions.applied).toBe(2);
    expect(agg.actions.failed).toBe(1);
    expect(agg.actions.uncertain).toBe(1);
    expect(agg.actions.latency_ms).toEqual({ p50: 30, p90: 50, p95: 50, p99: 50, max: 50 });

    expect(agg.adapterMetrics.map((entry) => entry.name)).toEqual(['alpha', 'beta', 'gamma']);
    expect(agg.adapterMetrics[0]).toEqual({
      name: 'alpha',
      unit: 'pct',
      source: 'adapter',
      samples: 2,
      last: 30,
      min: 10,
      max: 30,
      avg: 20,
    });
    expect(agg.adapterMetrics[1]).toEqual({
      name: 'beta',
      unit: 'pct',
      source: 'os',
      samples: 2,
      last: 20,
      min: 20,
      max: 80,
      avg: 50,
    });
    expect(agg.adapterMetrics[2]).toEqual({
      name: 'gamma',
      unit: 'pct',
      source: 'adapter',
      samples: 3,
      last: 2,
      min: 1,
      max: 2,
      avg: 1.666667,
    });
    expect(agg.insufficientSamples).toBe(false);
  });

  it('reports null latency stats when actions have no latency samples', () => {
    const snap = {
      frames: [] as FrameMetricEntry[],
      actions: [action(100, 'applied', null)],
      metrics: [] as AdapterMetricEntry[],
      historyStartMonoMs: 100,
      windowCovered: true,
    };
    const agg = aggregateRing(snap, emptyGate, 1_000);
    expect(agg.actions.total).toBe(1);
    expect(agg.actions.applied).toBe(1);
    expect(agg.actions.latency_ms).toEqual({ p50: null, p90: null, p95: null, p99: null, max: null });
    expect(agg.insufficientSamples).toBe(true);
  });

  it('marks insufficient samples when the ring does not cover the window with fewer than two frames', () => {
    const snap = {
      frames: [{ mono_ms: 100, kind: 'capture_attempt' }] as FrameMetricEntry[],
      actions: [action(100, 'applied', 5)],
      metrics: [metric(100, 'alpha', 1)],
      historyStartMonoMs: 100,
      windowCovered: false,
    };
    const agg = aggregateRing(snap, emptyGate, 1_000);
    expect(agg.insufficientSamples).toBe(true);
    const covered = aggregateRing({ ...snap, windowCovered: true }, emptyGate, 1_000);
    expect(covered.insufficientSamples).toBe(false);
    // Two frames are enough to compute even when history does not cover the full window.
    const twoFrames = aggregateRing(
      {
        ...snap,
        frames: [
          { mono_ms: 100, kind: 'capture_attempt' },
          { mono_ms: 200, kind: 'capture_ok' },
        ],
      },
      emptyGate,
      1_000,
    );
    expect(twoFrames.insufficientSamples).toBe(false);
  });

  it('returns zero counts (not null) when frame events exist without a capture base', () => {
    const snap = {
      frames: [{ mono_ms: 100, kind: 'published' }] as FrameMetricEntry[],
      actions: [] as ActionMetricEntry[],
      metrics: [] as AdapterMetricEntry[],
      historyStartMonoMs: 100,
      windowCovered: true,
    };
    const agg = aggregateRing(snap, emptyGate, 1_000);
    expect(agg.frame.capture_attempts).toBe(0);
    expect(agg.frame.capture_ok).toBe(0);
    expect(agg.frame.static_published).toBe(1);
    expect(agg.frame.sample_rate_hz).toBeNull();
    expect(agg.insufficientSamples).toBe(true);
  });
});
