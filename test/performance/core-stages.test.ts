import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RawNode, RawStructure } from '../../src/contracts/raw.js';
import type { SafeTree, SafeTreeNode } from '../../src/contracts/types.js';
import { computeFrameDiff, rgbaToLuma, type LumaSnapshot } from '../../src/core/frame-diff.js';
import { Redactor } from '../../src/core/redactor.js';
import { SummaryBuilder } from '../../src/core/summary-builder.js';
import { trimSafeTreeForModel } from '../../src/optional/local-ai/service.js';
import { buildEvidenceTimeline } from '../../src/optional/explorer/evidence-timeline.js';
import { buildPerformanceSeries } from '../../src/core/performance-series.js';
import type { AdapterMetricEntry, FrameMetricEntry } from '../../src/core/metrics-ring.js';
import { mapPreviewClientPoint } from '../../src/client/preview-geometry.js';
import { buildTreeRows, nodeCopyFields, visibleTreeRows } from '../../src/client/inspector-model.js';
import {
  projectSafeTree,
  searchFrameElements,
  selectStateElementIndices,
} from '../../src/core/element-lookup.js';
import {
  dedupePreviewElements,
  inferActionableLabels,
  previewElementPriority,
} from '../../src/core/element-preview.js';
import { ElementResolver, type StaticFrameRecord } from '../../src/core/element-resolver.js';
import { ElementMemoryService } from '../../src/core/element-memory.js';
import type { SnapshotNode } from '../../src/contracts/raw.js';
import { createTestHarness, type Harness } from '../support/engine-harness.js';
import { FakeAdapter, FakeClock, FakeIds, defaultNodes } from '../support/fakes.js';

const enabled = process.env.DSH_AUTO_PERF === '1';
const reportPath = path.resolve('test-results', 'performance-report.json');

interface BenchResult {
  name: string;
  iterations: number;
  warmup: number;
  median_ms: number;
  p95_ms: number;
  max_ms: number;
  ops_per_sec: number;
  budget_p95_ms: number;
}

function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index]!;
}

async function bench(
  name: string,
  iterations: number,
  warmup: number,
  budgetP95: number,
  fn: (index: number) => void | Promise<void>,
): Promise<BenchResult> {
  for (let i = 0; i < warmup; i += 1) await fn(i);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = percentile(samples, 0.5);
  const p95 = percentile(samples, 0.95);
  const result: BenchResult = {
    name,
    iterations,
    warmup,
    median_ms: Number(median.toFixed(3)),
    p95_ms: Number(p95.toFixed(3)),
    max_ms: Number(samples[samples.length - 1]!.toFixed(3)),
    ops_per_sec: Number((1000 / Math.max(0.001, median)).toFixed(2)),
    budget_p95_ms: budgetP95,
  };
  expect(p95, `${name} p95 ${p95.toFixed(2)}ms exceeds ${budgetP95}ms`).toBeLessThanOrEqual(budgetP95);
  return result;
}

function bigSafeTree(count: number): SafeTree {
  const nodes: SafeTreeNode[] = Array.from({ length: count }, (_, index) => ({
    frame_path: ['main'],
    role: index % 5 === 0 ? 'button' : 'text',
    name: `行${index}`,
    text_masked: `界面文本 ${index} ${'内容'.repeat(4)}`,
    bounds_rounded: { x: index % 30, y: index % 60, w: 20, h: 6 },
    visible: true,
    enabled: true,
    clickable: index % 5 === 0,
    inputable: false,
    sensitive: false,
  })) as SafeTreeNode[];
  return {
    schema_version: 1,
    backend: 'uiautomator',
    structure_schema_version: '1',
    nodes,
    frames: [],
    facts: { orientation: 0, device_pixel_ratio: 1 },
    tree_hash: 'sha256:perf-fixture',
    redaction: { applied: true, policy_version: 'perf-v1', text_masks: 0, image_masks: 0 },
  } as SafeTree;
}

function rawNodes(count: number): RawNode[] {
  const template = defaultNodes()[0]!;
  return Array.from({ length: count }, (_, index) => ({
    ...template,
    node_id: `perf-${index}`,
    resource_id: `perf_row_${index}`,
    name: `行${index}`,
    text: `界面文本 ${index}`,
    role: index % 7 === 0 ? 'button' : 'text',
    clickable: index % 7 === 0,
    inputable: false,
    bounds: { x: 0, y: (index % 40) * 5, w: 60, h: 5 },
    frame_path: ['main'],
  }));
}

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe.skipIf(!enabled)('performance gates: core stages (DSH_AUTO_PERF=1)', () => {
  let harness: Harness | null = null;
  const results: BenchResult[] = [];
  const info: Record<string, unknown> = {};

  beforeAll(async () => {
    harness = await createTestHarness();
  }, 60_000);

  afterAll(async () => {
    if (harness) await harness.close();
    const report = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      rss_bytes_at_end: process.memoryUsage().rss,
      results,
      info,
      scope: 'offline microbenchmarks; not an AC-10 long-run reference-environment report',
    };
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ performance_report: reportPath, results, info }));
  }, 60_000);

  it('bounds full-resolution block luma diff and improves over the naive row scan', async () => {
    const width = 1080;
    const height = 2280;
    const base = new Uint8Array(width * height);
    for (let i = 0; i < base.length; i += 1) base[i] = i % 251;
    const changed = base.slice();
    for (let y = 200; y < 260; y += 1) {
      for (let x = 300; x < 420; x += 1) changed[y * width + x] = (changed[y * width + x]! + 80) & 255;
    }
    const prev: LumaSnapshot = { width, height, spaceId: 'perf.px', geometryDigest: 'g1', luma: base };
    const curr: LumaSnapshot = { width, height, spaceId: 'perf.px', geometryDigest: 'g1', luma: changed };
    const diff = computeFrameDiff(prev, curr, { threshold: 0.001 });
    expect(diff.changed).toBe(true);
    expect(diff.regions.length).toBeGreaterThan(0);
    const optimized = await bench('frame_diff_1080x2280_region', 20, 3, 80, () => {
      const result = computeFrameDiff(prev, curr, { threshold: 0.001 });
      expect(result.changed).toBe(true);
    });
    results.push(optimized);
    // Unchanged frames dominate polling: verify the word-skip path stays cheap
    // without weakening the region-change assertion above.
    const unchanged = await bench('frame_diff_1080x2280_unchanged', 20, 3, 30, () => {
      const result = computeFrameDiff(prev, prev, { threshold: 0.001 });
      expect(result.changed).toBe(false);
    });
    results.push(unchanged);
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < rgba.length; i += 1) rgba[i] = (i * 13 + (i >> 7)) & 255;
    const luma = await bench('rgba_to_luma_1080x2280', 15, 2, 40, () => {
      const result = rgbaToLuma(rgba, width, height, 'perf.px', 'g1');
      expect(result.luma.length).toBe(width * height);
    });
    results.push(luma);
    // Baseline row-major scan with per-pixel floor division (not used in production).
    const naiveTimes: number[] = [];
    for (let iter = 0; iter < 12; iter += 1) {
      const start = performance.now();
      const nx = Math.ceil(width / 8);
      const ny = Math.ceil(height / 8);
      const counts = new Uint8Array(nx * ny);
      let changedPixels = 0;
      for (let y = 0; y < height; y += 1) {
        const row = y * width;
        for (let x = 0; x < width; x += 1) {
          const i = row + x;
          if (Math.abs(curr.luma[i]! - prev.luma[i]!) > 16) {
            changedPixels += 1;
            counts[Math.floor(y / 8) * nx + Math.floor(x / 8)]! += 1;
          }
        }
      }
      void counts;
      void changedPixels;
      naiveTimes.push(performance.now() - start);
    }
    naiveTimes.sort((a, b) => a - b);
    const naiveMedian = percentile(naiveTimes, 0.5);
    const speedup = naiveMedian / Math.max(0.001, optimized.median_ms);
    // The complete optimized call (including region extraction) must stay
    // meaningfully ahead of the reference pixel scan, not merely meet the p95 budget.
    expect(speedup).toBeGreaterThan(1.25);
    info.frameDiff = {
      optimized_median_ms: optimized.median_ms,
      unchanged_median_ms: unchanged.median_ms,
      naive_median_ms: Number(naiveMedian.toFixed(3)),
      speedup: Number(speedup.toFixed(2)),
      changed_regions: diff.regions.length,
    };
  });

  it('bounds redaction/raw-fingerprint work for a 300-node frame', async () => {
    const adapter = new FakeAdapter({ screen: { nodes: rawNodes(300) } });
    const clock = new FakeClock();
    const ids = new FakeIds();
    const ctx = {
      signal: new AbortController().signal,
      deadline: { mono_deadline_ms: clock.mono_now_ms() + 500_000 },
      trace: { principal_id: 'perf', request_id: ids.next('req') },
    };
    const targets = await adapter.listTargets(ctx as never);
    await adapter.openSession(
      { target: targets[0]!, session_id: 'perf-session', expected_scope: {} },
      ctx as never,
    );
    const raw = await adapter.capture(
      {
        session_id: 'perf-session',
        epoch: 'perf-epoch',
        seq: 1,
        need: { image: true, structure: true, pair: true },
        quiet_ms: 0,
        started_at_mono_ms: clock.mono_now_ms(),
      },
      ctx as never,
    );
    const structure = raw.structure as RawStructure;
    expect(structure.nodes).toHaveLength(300);
    const redactor = new Redactor({ policyVersion: 'perf-v1' });
    const result = await bench('redactor_300_nodes_capture', 20, 2, 150, () => {
      const redacted = redactor.redactCapture(raw, ['perf-secret-value']);
      expect(redacted.treeHash).toBeTruthy();
    });
    results.push(result);
    const fingerprint = redactor.rawFingerprint(structure);
    expect(fingerprint).toMatch(/^sha256:/);
  });

  it('bounds summary generation, model-input trimming and serialized payload size', async () => {
    const tree = bigSafeTree(2_000);
    const builder = new SummaryBuilder();
    const summary = await bench('summary_builder_2000_nodes_1000_chars', 40, 5, 40, () => {
      const result = builder.treeSummary(tree, 1_000);
      expect(result.text.length).toBeLessThanOrEqual(1_000);
    });
    results.push(summary);
    const preferred = Array.from({ length: 64 }, (_, index) => index * 29);
    const trimmed = await bench('localai_trim_2000_nodes', 60, 5, 50, () => {
      const result = trimSafeTreeForModel(tree, preferred);
      expect(result.nodes.length).toBeLessThanOrEqual(192);
    });
    results.push(trimmed);
    const safeFrameFullBytes = Buffer.byteLength(
      JSON.stringify({ safe_tree: tree, candidate_keys: preferred }),
      'utf8',
    );
    const modelInput = trimSafeTreeForModel(tree, preferred);
    const safeFrameTrimmedBytes = Buffer.byteLength(
      JSON.stringify({ safe_tree: modelInput, candidate_keys: preferred }),
      'utf8',
    );
    const reduction = 1 - safeFrameTrimmedBytes / safeFrameFullBytes;
    expect(reduction).toBeGreaterThan(0.85);
    expect(modelInput.truncated).toBe(true);
    info.localAiInput = {
      source_nodes: 2_000,
      model_nodes: modelInput.nodes.length,
      full_json_bytes: safeFrameFullBytes,
      trimmed_json_bytes: safeFrameTrimmedBytes,
      reduction_ratio: Number(reduction.toFixed(4)),
      default_rules_summary_chars: builder.treeSummary(tree, 1_000).text.length,
    };
  });

  it('bounds AI compact tree projection and deterministic element lookup on a 2000-node frame', async () => {
    const safeTree = bigSafeTree(2_000);
    const raw = rawNodes(2_000);
    const refByNodeId = new Map(raw.map((node, index) => [node.node_id, `e1-${index + 1}`]));
    const frame = {
      nodes: raw as SnapshotNode[],
      safeTree,
      refByNodeId,
      nodeIdByRef: new Map([...refByNodeId].map(([nodeId, ref]) => [ref, nodeId])),
      indexByRef: new Map(raw.map((_, index) => [`e1-${index + 1}`, index])),
    } as unknown as StaticFrameRecord;

    const search = await bench('ai_find_element_2000_nodes', 80, 8, 12, () => {
      const result = searchFrameElements(frame, { query: '行1999', actionable_only: false });
      expect(result.total).toBeGreaterThan(0);
      expect(result.hits[0]?.summary.name).toBe('行1999');
    });
    results.push(search);
    // 无关键词/角色过滤是状态摘要与列表页的常见入口：全部候选同分，最容易
    // 放大排序比较器内重复读取安全树的问题，因此单独设门禁防止性能回退。
    const unranked = await bench('ai_find_element_2000_nodes_no_query', 80, 8, 25, () => {
      const result = searchFrameElements(frame, {});
      expect(result.total).toBe(2_000);
    });
    results.push(unranked);
    const stateSelection = await bench('state_element_selection_2000_nodes', 80, 8, 15, () => {
      expect(selectStateElementIndices(frame, 20)).toHaveLength(20);
    });
    results.push(stateSelection);
    const resolver = new ElementResolver();
    // 强定位器走倒排索引：每次精确 id 查询不应再扫描 2000 个节点。
    const exactLookup = await bench('element_resolver_exact_id_2000_nodes', 80, 8, 10, () => {
      const result = resolver.match(frame, {
        by: { type: 'id', value: 'perf_row_1999' },
        frame_path: ['main'],
      });
      expect(result.total).toBe(1);
    });
    results.push(exactLookup);
    const tree = await bench('compact_safe_tree_2000_nodes', 80, 8, 25, () => {
      const projected = projectSafeTree(safeTree, {
        filter: 'actionable',
        maxNodes: 100,
        compact: true,
        nodes: raw,
        refByNodeId,
      });
      expect(projected.matched_nodes).toBeGreaterThan(0);
      expect(projected.nodes.length).toBeLessThanOrEqual(100);
      expect(projected.nodes[0]).not.toHaveProperty('xpath');
    });
    results.push(tree);
    const projected = projectSafeTree(safeTree, {
      filter: 'actionable',
      maxNodes: 100,
      compact: true,
      nodes: raw,
      refByNodeId,
    });
    info.aiLookup = {
      source_nodes: 2_000,
      compact_nodes: projected.nodes.length,
      full_tree_json_bytes: Buffer.byteLength(JSON.stringify(safeTree.nodes)),
      compact_tree_json_bytes: Buffer.byteLength(JSON.stringify(projected)),
      search_hit_top: '行1999',
    };
  });

  it('bounds read-only memory hint annotation for 50 remembered keys on a 2000-node frame', async () => {
    const safeTree = bigSafeTree(2_000);
    const raw = rawNodes(2_000);
    const refByNodeId = new Map(raw.map((node, index) => [node.node_id, `e1-${index + 1}`]));
    const frame = {
      nodes: raw as SnapshotNode[],
      safeTree,
      refByNodeId,
      nodeIdByRef: new Map([...refByNodeId].map(([nodeId, ref]) => [ref, nodeId])),
      indexByRef: new Map(raw.map((_, index) => [`e1-${index + 1}`, index])),
    } as unknown as StaticFrameRecord;
    const records = Array.from({ length: 50 }, (_, index) => ({
      memory_key: `perf.memory.${index}`,
      context_hash: 'perf-context',
      context: {
        terminal: 'serial:perf',
        kind: 'android',
        app: 'com.example.perf',
        page: null,
        frame_path: ['main'],
      },
      role: 'button',
      label: '行0',
      candidates: [{ locator: { type: 'id', value: 'perf_row_0' }, role: 'button' }],
      created_at: 1,
      last_used_at: index + 1,
      hits: index,
      misses: 0,
      last_failure_at: null,
      last_failure_reason: null,
    }));
    const fakeCore = {
      stateStore: {
        transaction: async <T>(fn: (tx: unknown) => T): Promise<T> =>
          fn({ elementMemory: { listByContext: () => records } }),
      },
      clock: { wall_now_ms: () => 1_000 },
      resolver: new ElementResolver(),
    };
    const memory = new ElementMemoryService(fakeCore as never);
    const target = {
      target_id: 'perf-target',
      kind: 'android',
      transport: 'adb',
      scope: { serial: 'perf', package: 'com.example.perf' },
    } as never;
    const hint = await bench('memory_hint_annotation_50_records_2000_nodes', 40, 4, 8, async () => {
      const map = await memory.hintsForFrame(target, frame, ['main'], new Set(['perf-0']));
      expect(map.get('perf-0')).toHaveLength(50);
    });
    results.push(hint);
  });

  it('bounds active artifact writes and evidence-store latency', async () => {
    const bytes = Buffer.from(PNG_1x1, 'base64');
    const result = await bench('artifact_put_safe_png', 20, 2, 800, async (index) => {
      const stored = await harness!.artifacts.putSafe({
        scope: 'frame',
        media_type: 'image/png',
        bytes,
        name: `perf-${Date.now()}-${index}.png`,
        target_key: 'perf-target',
        epoch: 'perf-epoch',
        seq: index + 1,
      });
      expect(stored.uri).toMatch(/^automation:\/\//);
    });
    results.push(result);
    info.rss_bytes = process.memoryUsage().rss;
  });

  it('bounds browser-side evidence timeline projection and pointer coordinate mapping', async () => {
    const steps = Array.from({ length: 100 }, (_, index) => ({
      index: index + 1,
      action: index % 3 === 0 ? 'wait_stable' : 'assert',
      status: index === 99 ? 'failed' : 'passed',
      attempts: 1,
      duration_ms: 25,
      error_code: index === 99 ? 'CASE_FAILED' : null,
      started_at_ms: 1_700_000_000_000 + index * 100,
      finished_at_ms: 1_700_000_000_050 + index * 100,
    }));
    const files = Array.from({ length: 200 }, (_, index) => {
      const step = Math.floor(index / 2) + 1;
      const image = index % 2 === 0;
      return {
        path: image
          ? `steps/${String(step).padStart(3, '0')}_after.jpg`
          : `trees/${String(step).padStart(3, '0')}.after.safe.json`,
        kind: image ? 'frame' : 'tree',
        mime: image ? 'image/jpeg' : 'application/json',
        bytes: 1024,
        step,
        phase: 'after' as const,
      };
    });
    const projection = await bench('evidence_timeline_100_steps_200_files', 100, 10, 20, () => {
      const timeline = buildEvidenceTimeline({
        started_at_ms: 1_700_000_000_000,
        finished_at_ms: 1_700_000_020_000,
        steps,
        files,
      });
      expect(timeline.length).toBe(300);
      expect(timeline.at(-1)?.step).toBe(100);
    });
    results.push(projection);
    const mapping = await bench('preview_pointer_mapping_1000_rotated_zoom', 100, 10, 20, () => {
      for (let i = 0; i < 1_000; i += 1) {
        const point = mapPreviewClientPoint({
          clientX: 300 + (i % 7),
          clientY: 300 - (i % 5),
          rectLeft: 0,
          rectTop: 150,
          rectWidth: 400,
          rectHeight: 200,
          clientWidth: 200,
          clientHeight: 400,
          zoom: 1.25,
          rotation: 90,
          captureWidth: 1080,
          captureHeight: 2280,
        });
        expect(point).not.toBeNull();
      }
    });
    results.push(mapping);
    const perfNow = 1_700_000_060_000;
    const perfMetrics: AdapterMetricEntry[] = Array.from({ length: 1_024 }, (_, index) => ({
      mono_ms: perfNow - (1_024 - index) * 100,
      name: ['app.cpu_pct', 'app.mem_bytes', 'battery_pct'][index % 3]!,
      value: index % 3 === 1 ? 32 * 1024 * 1024 + index : index % 3 === 2 ? 87 : 3.5,
      unit: index % 3 === 1 ? 'bytes' : 'pct',
      source: 'adapter',
      perf: false,
    }));
    const perfFrames: FrameMetricEntry[] = Array.from({ length: 1_024 }, (_, index) => ({
      mono_ms: perfNow - (1_024 - index) * 100,
      kind: index % 3 === 0 ? 'capture_attempt' : 'capture_ok',
    }));
    const series = await bench('performance_series_1024_samples_1024_frames', 100, 10, 30, () => {
      const projected = buildPerformanceSeries(
        { metrics: perfMetrics, frames: perfFrames },
        {
          window_start_mono_ms: perfNow - 60_000,
          window_end_mono_ms: perfNow,
          generated_at_ms: perfNow,
        },
      );
      expect(projected.map((entry) => entry.name)).toEqual([
        'app.cpu_pct',
        'app.mem_bytes',
        'battery_pct',
        'frame.rate_hz',
      ]);
      expect(projected.every((entry) => entry.points.length <= 240)).toBe(true);
    });
    results.push(series);
    info.workbenchStages = {
      timeline_entries: 300,
      projection_median_ms: projection.median_ms,
      pointer_mapping_1000_median_ms: mapping.median_ms,
      performance_series_1024_median_ms: series.median_ms,
    };
  });

  it('bounds hierarchy projection, collapse traversal and locator copy fields for 2000 nodes', async () => {
    // 模拟深度约 50 的真实长链森林：每个块根节点下逐级挂子节点。
    const nodes = Array.from({ length: 2_000 }, (_, index) => ({
      role: index % 7 === 0 ? 'button' : 'text',
      name: `节点 ${index}`,
      resource_id: `node_${index}`,
      xpath: `/hierarchy/node[1]${'/node[1]'.repeat(index % 50)}`,
      bounds_rounded: { x: index % 100, y: index % 200, w: 40, h: 20 },
      ...(index % 50 === 0 ? {} : { parent_index: index - 1 }),
    }));
    let rowsCount = 0;
    const treeBench = await bench('inspector_tree_2000_nodes_depth50', 80, 8, 50, () => {
      const rows = buildTreeRows(nodes);
      expect(rows).toHaveLength(2_000);
      expect(rows[49]?.depth).toBe(49);
      const collapsed = visibleTreeRows(rows, new Set([0, 50, 100]));
      expect(collapsed.length).toBeLessThan(2_000);
      const fields = nodeCopyFields(nodes[49]!);
      expect(fields.some((field) => field.field === 'xpath')).toBe(true);
      rowsCount = rows.length + collapsed.length + fields.length;
    });
    expect(rowsCount).toBeGreaterThan(0);
    results.push(treeBench);
    info.inspectorStages = {
      nodes: 2_000,
      max_depth: 49,
      tree_projection_median_ms: treeBench.median_ms,
    };
  });

  it('bounds preview element projection and label inference on a 2000-node tree', async () => {
    // 模拟真实页面：大量无标签容器 + 带文本子节点 + 可交互按钮；实时/静态
    // 预览投影都走 inferActionableLabels → 优先级排序 → 同 bounds 去重。
    const nodes = Array.from({ length: 2_000 }, (_, index) => {
      const parent = index === 0 ? undefined : Math.floor((index - 1) / 3);
      return {
        frame_path: ['main'],
        ...(parent !== undefined ? { parent_index: parent } : {}),
        role: index % 5 === 0 ? 'button' : 'text',
        ...(index % 2 === 0 ? { name: `行${index}` } : {}),
        text_masked: `界面文本 ${index} ${'内容'.repeat(2)}`,
        bounds_rounded: {
          x: (index % 20) * 40,
          y: (Math.floor(index / 20) % 25) * 60,
          w: 60,
          h: 24,
        },
        visible: true,
        enabled: true,
        clickable: index % 7 === 0,
        inputable: false,
        sensitive: false,
        depth: Math.min(15, Math.floor(Math.log2(index + 1))),
      };
    });
    let lastCount = 0;
    const projection = await bench('preview_projection_2000_nodes', 40, 5, 40, () => {
      const inferred = inferActionableLabels(nodes);
      const scored = nodes.map((node, index) => {
        const labeled =
          (node.name !== undefined && node.name.length > 0) ||
          node.text_masked.length > 0 ||
          inferred.has(index);
        const base = {
          index,
          priority: previewElementPriority({
            visible: node.visible,
            hasArea: node.bounds_rounded.w > 0 && node.bounds_rounded.h > 0,
            clickable: node.clickable,
            inputable: node.inputable,
            labeled,
            sensitive: node.sensitive,
          }),
          bounds: node.bounds_rounded,
          role: node.role,
          clickable: node.clickable,
          inputable: node.inputable,
          sensitive: node.sensitive,
          depth: node.depth,
        };
        const label = node.name ?? inferred.get(index);
        return label !== undefined ? { ...base, name: label } : base;
      });
      scored.sort((left, right) => left.priority - right.priority || left.index - right.index);
      const deduped = dedupePreviewElements(scored);
      lastCount = deduped.length;
    });
    expect(lastCount).toBeGreaterThan(0);
    expect(lastCount).toBeLessThanOrEqual(2_000);
    results.push(projection);
    info.previewStages = {
      nodes: 2_000,
      deduped_elements: lastCount,
      projection_median_ms: projection.median_ms,
    };
  });
});
