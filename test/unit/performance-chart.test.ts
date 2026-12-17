import { describe, expect, it, vi } from 'vitest';
import {
  PERFORMANCE_CHART_MAX_POINTS,
  PERFORMANCE_CSV_MIME,
  PERFORMANCE_JSON_MIME,
  buildPerformanceCsv,
  buildPerformanceJson,
  computePerformanceAxis,
  downsamplePerformancePoints,
  downloadTextFile,
  formatPerformanceValue,
  normalizePerformancePoints,
  performanceExportFilename,
  performanceMetricLabel,
  type PerformanceExportView,
  type PerformanceSeries,
  type PerformanceSeriesPoint,
} from '../../src/client/performance-export.js';

/**
 * 测试文件位于宿主 tsconfig（未开启 jsx，也未安装 @types/react）。这里用运行时动态说明符加载
 * React 与 .tsx 组件，避免静态 import 把 .tsx 拉进不编译 JSX 的 tsconfig.json 类型检查；
 * 组件自身仍由 tsconfig.client.json 与 eslint/prettier 完整校验。
 */
const chartSpecifier: string = '../../src/client/performance-chart';
const reactSpecifier: string = 'react';
const reactDomServerSpecifier: string = 'react-dom/server';

async function renderChart(props: Record<string, unknown>): Promise<string> {
  const [chartModule, reactModule, serverModule] = await Promise.all([
    import(chartSpecifier),
    import(reactSpecifier),
    import(reactDomServerSpecifier),
  ]);
  return serverModule.renderToStaticMarkup(
    reactModule.createElement(chartModule.PerformanceChart, props),
  ) as string;
}

/** 仅测试用的最小 RFC 4180 解析器：处理引号包裹、双写引号和 CRLF；BOM 先剥离。 */
function parseCsv(csv: string): string[][] {
  const text = csv.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\r' && text[index + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      index += 1;
    } else {
      cell += char;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function makePoints(count: number, startMs = 1_700_000_000_000, stepMs = 1000): PerformanceSeriesPoint[] {
  return Array.from({ length: count }, (_, index) => ({
    t_ms: startMs + index * stepMs,
    value: Math.sin(index / 10) * 50 + 50,
  }));
}

function localClock(ms: number): string {
  const date = new Date(ms);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

const CSV_HEADER = ['target_id', 'metric', 'label', 'unit', 'timestamp_ms', 'time_iso', 'value'];

describe('normalizePerformancePoints', () => {
  it('丢弃非有限/非数值样本，按 t_ms 升序排序，同时间戳保留最后出现的样本', () => {
    const dirty: unknown[] = [
      { t_ms: 300, value: 3 },
      { t_ms: 100, value: 1 },
      { t_ms: 200, value: Number.NaN },
      { t_ms: 100, value: 9 },
      { t_ms: Number.POSITIVE_INFINITY, value: 5 },
      { t_ms: 250, value: Number.NEGATIVE_INFINITY },
      null,
      { t_ms: '150', value: 1 },
      { t_ms: 400, value: '7' },
    ];
    expect(normalizePerformancePoints(dirty as PerformanceSeriesPoint[])).toEqual([
      { t_ms: 100, value: 9 },
      { t_ms: 300, value: 3 },
    ]);
  });

  it('容忍空/缺失/非数组输入', () => {
    expect(normalizePerformancePoints([])).toEqual([]);
    expect(normalizePerformancePoints(undefined)).toEqual([]);
    expect(normalizePerformancePoints(null)).toEqual([]);
    expect(normalizePerformancePoints('bad' as unknown as PerformanceSeriesPoint[])).toEqual([]);
  });

  it('不修改调用方传入的原始数组', () => {
    const original = [
      { t_ms: 300, value: 3 },
      { t_ms: 100, value: 1 },
    ];
    const snapshot = JSON.stringify(original);
    normalizePerformancePoints(original);
    expect(JSON.stringify(original)).toBe(snapshot);
  });
});

describe('downsamplePerformancePoints', () => {
  it('超过上限时用 LTTB 选点：保留首尾、严格递增、数量受控且全部来自真实样本', () => {
    const points = makePoints(1000);
    const downsampled = downsamplePerformancePoints(points, 240);
    expect(downsampled).toHaveLength(240);
    expect(PERFORMANCE_CHART_MAX_POINTS).toBe(240);
    expect(downsampled[0]).toEqual(points[0]);
    expect(downsampled[downsampled.length - 1]).toEqual(points[points.length - 1]);
    const originalKeys = new Set(points.map((point) => `${point.t_ms}:${point.value}`));
    for (const point of downsampled) {
      expect(originalKeys.has(`${point.t_ms}:${point.value}`)).toBe(true);
    }
    const times = downsampled.map((point) => point.t_ms);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(times).size).toBe(times.length);
  });

  it('保留尖峰样本（LTTB 用面积筛选而不是逐桶取平均）', () => {
    const points = makePoints(600).map((point, index) => ({ ...point, value: 10 }));
    points[300] = { t_ms: points[300]!.t_ms, value: 999 };
    const downsampled = downsamplePerformancePoints(points, 40);
    expect(downsampled).toHaveLength(40);
    expect(downsampled.some((point) => point.value === 999 && point.t_ms === points[300]!.t_ms)).toBe(true);
  });

  it('上限为 1/2 时分别保留最早一个点 / 首尾两个真实点', () => {
    const points = makePoints(30);
    expect(downsamplePerformancePoints(points, 1)).toEqual([points[0]]);
    expect(downsamplePerformancePoints(points, 2)).toEqual([points[0], points[points.length - 1]]);
  });

  it('上限足够大、非正或非有限时不做挑选，仅清洗排序', () => {
    const points = makePoints(12);
    expect(downsamplePerformancePoints(points, 240)).toHaveLength(12);
    expect(downsamplePerformancePoints(points, 12)).toEqual(points);
    expect(downsamplePerformancePoints(points, 0)).toEqual(points);
    expect(downsamplePerformancePoints(points, -5)).toEqual(points);
    expect(downsamplePerformancePoints(points, Number.NaN)).toEqual(points);
    expect(downsamplePerformancePoints(points, Number.POSITIVE_INFINITY)).toEqual(points);
  });

  it('对乱序输入先排序再降采样', () => {
    const sorted = makePoints(50);
    const shuffled = [...sorted].reverse();
    const downsampled = downsamplePerformancePoints(shuffled, 10);
    expect(downsampled).toHaveLength(10);
    expect(downsampled[0]).toEqual(sorted[0]);
    expect(downsampled[downsampled.length - 1]).toEqual(sorted[sorted.length - 1]);
  });
});

describe('formatPerformanceValue', () => {
  it('pct 显示百分数并裁掉尾零', () => {
    expect(formatPerformanceValue(42.34, 'pct')).toBe('42.3%');
    expect(formatPerformanceValue(100, 'pct')).toBe('100%');
    expect(formatPerformanceValue(0, 'pct')).toBe('0%');
    expect(formatPerformanceValue(-0.0001, 'pct')).toBe('0%');
  });

  it('bytes 自动按 1024 进制换算 B/KB/MB/GB', () => {
    expect(formatPerformanceValue(512, 'bytes')).toBe('512 B');
    expect(formatPerformanceValue(1536, 'bytes')).toBe('1.5 KB');
    expect(formatPerformanceValue(1024 * 1024, 'bytes')).toBe('1 MB');
    expect(formatPerformanceValue(1.5 * 1024 * 1024 * 1024, 'bytes')).toBe('1.5 GB');
    expect(formatPerformanceValue(-1536, 'bytes')).toBe('-1.5 KB');
  });

  it('fps 显示 Hz、ms 显示 ms、count 取整、未知单位保留原单位', () => {
    expect(formatPerformanceValue(59.94, 'fps')).toBe('59.9 Hz');
    expect(formatPerformanceValue(12.34, 'ms')).toBe('12.3 ms');
    expect(formatPerformanceValue(7.6, 'count')).toBe('8');
    expect(formatPerformanceValue(3.14159, 'px')).toBe('3.14 px');
    expect(formatPerformanceValue(2.5, '')).toBe('2.5');
    expect(formatPerformanceValue(Number.NaN, 'pct')).toBe('—');
    expect(formatPerformanceValue(Number.POSITIVE_INFINITY, 'bytes')).toBe('—');
  });
});

describe('computePerformanceAxis', () => {
  it('百分比在 0..100 内固定 0..100 刻度，越界时扩展范围', () => {
    expect(
      computePerformanceAxis(
        [
          { t_ms: 0, value: 12 },
          { t_ms: 1, value: 88 },
        ],
        'pct',
      ),
    ).toEqual({ min: 0, max: 100, ticks: [0, 25, 50, 75, 100] });
    const expanded = computePerformanceAxis(
      [
        { t_ms: 0, value: 10 },
        { t_ms: 1, value: 120 },
      ],
      'pct',
    );
    expect(expanded.min).toBeLessThanOrEqual(10);
    expect(expanded.max).toBeGreaterThanOrEqual(120);
    expect(expanded.ticks[0]).toBe(expanded.min);
    expect(expanded.ticks[expanded.ticks.length - 1]).toBe(expanded.max);
    expect(expanded.ticks.length).toBeGreaterThanOrEqual(2);
  });

  it('非百分比按数据自适应并向外取整到刻度', () => {
    expect(
      computePerformanceAxis(
        [
          { t_ms: 0, value: 1500 },
          { t_ms: 1, value: 4500 },
        ],
        'bytes',
      ),
    ).toEqual({ min: 1000, max: 5000, ticks: [1000, 2000, 3000, 4000, 5000] });
  });

  it('常量样本扩展上下界避免除零，且非负指标不把下界扩成负数', () => {
    const axis = computePerformanceAxis([{ t_ms: 0, value: 500 }], 'bytes');
    expect(axis.min).toBeLessThan(500);
    expect(axis.max).toBeGreaterThan(500);
    expect(axis.min).toBeGreaterThanOrEqual(0);
    expect(axis.ticks).toContain(500);
    expect(axis.ticks[axis.ticks.length - 1]).toBe(axis.max);
    const zeroAxis = computePerformanceAxis([{ t_ms: 0, value: 0 }], 'count');
    expect(zeroAxis.min).toBe(0);
    expect(zeroAxis.max).toBeGreaterThan(0);
    expect(zeroAxis.ticks[0]).toBe(0);
  });

  it('空或全非法输入返回可绘制的默认刻度', () => {
    expect(computePerformanceAxis([], 'pct')).toEqual({ min: 0, max: 100, ticks: [0, 25, 50, 75, 100] });
    expect(computePerformanceAxis([{ t_ms: 0, value: Number.NaN }], 'bytes')).toEqual({
      min: 0,
      max: 1,
      ticks: [0, 0.25, 0.5, 0.75, 1],
    });
  });

  it('count 指标使用整数刻度，避免小数刻度被取整格式化后出现重复标签', () => {
    const single = computePerformanceAxis([{ t_ms: 0, value: 1 }], 'count');
    expect(single.ticks).toEqual([0, 1, 2]);
    const ten = computePerformanceAxis(
      [
        { t_ms: 0, value: 0 },
        { t_ms: 1, value: 10 },
      ],
      'count',
    );
    expect(ten.ticks).toEqual([0, 3, 6, 9, 12]);
    for (const tick of ten.ticks) {
      expect(Number.isInteger(tick)).toBe(true);
      expect(formatPerformanceValue(tick, 'count')).toBe(String(tick));
    }
    expect(new Set(ten.ticks).size).toBe(ten.ticks.length);
  });

  it('忽略非有限值，不产生重复或无序刻度', () => {
    const axis = computePerformanceAxis(
      [
        { t_ms: 0, value: Number.NaN },
        { t_ms: 1, value: 1500 },
        { t_ms: 2, value: Number.POSITIVE_INFINITY },
        { t_ms: 3, value: 4500 },
      ],
      'bytes',
    );
    expect(axis).toEqual({ min: 1000, max: 5000, ticks: [1000, 2000, 3000, 4000, 5000] });
    expect(new Set(axis.ticks).size).toBe(axis.ticks.length);
    expect(axis.ticks).toEqual([...axis.ticks].sort((a, b) => a - b));
  });
});

describe('performanceMetricLabel', () => {
  it('已知后端指标映射为友好名，未知指标保留原名', () => {
    expect(performanceMetricLabel('app.cpu_pct')).toBe('CPU');
    expect(performanceMetricLabel('app.mem_bytes')).toBe('Memory');
    expect(performanceMetricLabel('battery_pct')).toBe('Battery');
    expect(performanceMetricLabel('frame.rate_hz')).toBe('Frame rate');
    expect(performanceMetricLabel('custom.metric')).toBe('custom.metric');
  });
});

describe('buildPerformanceCsv', () => {
  it('输出 BOM + 表头，一行一个真实样本，不补齐缺失时间、不插值', () => {
    const view: PerformanceExportView = {
      target_id: 'pixel-8',
      generated_at_ms: 1_700_000_010_000,
      series: [
        {
          name: 'app.cpu_pct',
          unit: 'pct',
          points: [
            { t_ms: 1_700_000_005_000, value: 55 },
            { t_ms: 1_700_000_000_000, value: 42.5 },
            { t_ms: 1_700_000_009_000, value: 61 },
          ],
        },
        {
          name: 'frame.rate_hz',
          unit: 'fps',
          label: '帧率',
          points: [
            { t_ms: 1_700_000_000_000, value: 59.94 },
            { t_ms: 1_700_000_008_000, value: 60 },
          ],
        },
      ],
    };
    const csv = buildPerformanceCsv(view);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(CSV_HEADER);
    const data = rows.slice(1);
    // 两个 series 的点没有互补时间：只导出 3 + 2 行真实样本，不合成 1700000001000 等缺失点。
    expect(data).toHaveLength(5);
    expect(data.map((row) => row[1])).toEqual([
      'app.cpu_pct',
      'app.cpu_pct',
      'app.cpu_pct',
      'frame.rate_hz',
      'frame.rate_hz',
    ]);
    expect(data[0]).toEqual([
      'pixel-8',
      'app.cpu_pct',
      'CPU',
      'pct',
      '1700000000000',
      '2023-11-14T22:13:20.000Z',
      '42.5',
    ]);
    expect(data.map((row) => row[4]).filter((_, index) => index < 3)).toEqual([
      '1700000000000',
      '1700000005000',
      '1700000009000',
    ]);
    expect(data[3]).toEqual([
      'pixel-8',
      'frame.rate_hz',
      '帧率',
      'fps',
      '1700000000000',
      '2023-11-14T22:13:20.000Z',
      '59.94',
    ]);
  });

  it('清洗乱序、重复与非有限样本且不修改输入', () => {
    const series: PerformanceSeries = {
      name: 'app.mem_bytes',
      unit: 'bytes',
      points: [
        { t_ms: 3000, value: 3 },
        { t_ms: 1000, value: 1 },
        { t_ms: 2000, value: Number.NaN },
        { t_ms: 1000, value: 10 },
        { t_ms: 2500, value: Number.POSITIVE_INFINITY },
      ],
    };
    const view: PerformanceExportView = { target_id: 'dev', series: [series] };
    const snapshot = JSON.stringify(view);
    const rows = parseCsv(buildPerformanceCsv(view));
    expect(rows.slice(1).map((row) => [row[4], row[6]])).toEqual([
      ['1000', '10'],
      ['3000', '3'],
    ]);
    expect(rows[1]![2]).toBe('Memory');
    expect(JSON.stringify(view)).toBe(snapshot);
  });

  it('缺省导出全部真实样本；显式 maxPoints 时只保留真实点并保持升序', () => {
    const points = Array.from({ length: 500 }, (_, index) => ({
      t_ms: 1_700_000_000_000 + index * 250,
      value: index,
    }));
    const view: PerformanceExportView = {
      target_id: 'dense',
      series: [{ name: 'custom.metric', unit: 'count', points }],
    };
    const fullRows = parseCsv(buildPerformanceCsv(view));
    expect(fullRows).toHaveLength(501);
    expect(fullRows[1]![2]).toBe('custom.metric');

    const cappedRows = parseCsv(buildPerformanceCsv(view, { maxPoints: 12 }));
    expect(cappedRows).toHaveLength(13);
    const allowed = new Set(points.map((point) => `${point.t_ms}:${point.value}`));
    const exportedTimes: number[] = [];
    for (const row of cappedRows.slice(1)) {
      expect(allowed.has(`${row[4]}:${row[6]}`)).toBe(true);
      exportedTimes.push(Number(row[4]));
    }
    expect(exportedTimes[0]).toBe(points[0]!.t_ms);
    expect(exportedTimes[exportedTimes.length - 1]).toBe(points[points.length - 1]!.t_ms);
    expect(exportedTimes).toEqual([...exportedTimes].sort((a, b) => a - b));

    // 非正/非法上限按“不限制”处理，不会静默丢样本。
    expect(parseCsv(buildPerformanceCsv(view, { maxPoints: 0 }))).toHaveLength(501);
    expect(parseCsv(buildPerformanceCsv(view, { maxPoints: Number.NaN }))).toHaveLength(501);
  });

  it('文本列做 CSV 引号转义与 Excel 公式注入防护，数值列不被文字污染', () => {
    const view: PerformanceExportView = {
      target_id: '=HYPERLINK("http://evil.example","x"),target',
      series: [
        {
          name: '@SUM(1+1)',
          label: '+cmd|" /C calc"!A0',
          unit: '-ms',
          points: [{ t_ms: 1000, value: -12.5 }],
        },
        {
          name: 'custom.newline',
          unit: 'count',
          label: '  =1+1',
          points: [{ t_ms: 2000, value: 2 }],
        },
      ],
    };
    const csv = buildPerformanceCsv(view);
    // 原始文本里的引号在 CSV 中被双写；解析后应还原出前置单引号的文本，同时保留原逗号/引号/换行内容。
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"",""x""),target"`);
    const rows = parseCsv(csv);
    const first = rows[1]!;
    expect(first[0]).toBe(`'=HYPERLINK("http://evil.example","x"),target`);
    expect(first[1]).toBe("'@SUM(1+1)");
    expect(first[2]).toBe('\'+cmd|" /C calc"!A0');
    expect(first[3]).toBe("'-ms");
    expect(first[6]).toBe('-12.5');
    const second = rows[2]!;
    expect(second[2]).toBe("'  =1+1");
    expect(second[6]).toBe('2');
  });

  it('带换行/制表符的文本仍可被正确解析为单个单元格', () => {
    const view: PerformanceExportView = {
      target_id: 'line1\nline2',
      series: [
        {
          name: 'custom.metric',
          unit: 'count',
          label: '\tindented',
          points: [{ t_ms: 5, value: 1 }],
        },
      ],
    };
    const rows = parseCsv(buildPerformanceCsv(view));
    expect(rows).toHaveLength(2);
    expect(rows[1]![0]).toBe('line1\nline2');
    expect(rows[1]![2]).toBe("'\tindented");
  });

  it('空视图、缺失 series 或畸形运行时输入只返回表头，不抛异常', () => {
    expect(parseCsv(buildPerformanceCsv({ target_id: 't' }))).toEqual([CSV_HEADER]);
    expect(
      parseCsv(buildPerformanceCsv({ target_id: 't', series: 'oops' } as unknown as PerformanceExportView)),
    ).toEqual([CSV_HEADER]);
    expect(parseCsv(buildPerformanceCsv(null as unknown as PerformanceExportView))).toEqual([CSV_HEADER]);
    const malformed = {
      target_id: 't',
      series: [
        null,
        { name: 'null-points', unit: 'pct', points: null },
        { name: 'string-points', unit: 'pct', points: 'oops' },
        {
          name: 'bad-points',
          unit: 'pct',
          points: [
            { t_ms: Number.NaN, value: 1 },
            { t_ms: 1, value: Number.POSITIVE_INFINITY },
          ],
        },
      ],
    } as unknown as PerformanceExportView;
    expect(parseCsv(buildPerformanceCsv(malformed))).toEqual([CSV_HEADER]);
  });

  it('时间戳超出 Date 可表示范围时保留原始 timestamp_ms，time_iso 留空而不崩溃', () => {
    const view: PerformanceExportView = {
      target_id: 't',
      series: [{ name: 'custom', unit: 'count', points: [{ t_ms: 1e20, value: 4 }] }],
    };
    const rows = parseCsv(buildPerformanceCsv(view));
    expect(rows[1]![4]).toBe('100000000000000000000');
    expect(rows[1]![5]).toBe('');
    expect(rows[1]![6]).toBe('4');
  });
});

describe('buildPerformanceJson', () => {
  it('以两空格缩进完整保留视图，不追加导出元数据、不裁剪 series', () => {
    const view = {
      target_id: 'pixel-8',
      generated_at_ms: 1_700_000_000_000,
      window_ms: 60_000,
      battery_pct: 88,
      adapter_metrics: [{ name: 'cpu', samples: 3 }],
      frame: { note: '中文 "quoted"', p95_ms: 18.5 },
      series: [
        {
          name: 'app.cpu_pct',
          unit: 'pct',
          points: [
            { t_ms: 1, value: 12.5 },
            { t_ms: 2, value: 13 },
          ],
        },
      ],
    };
    const json = buildPerformanceJson(view);
    expect(json).toBe(JSON.stringify(view, null, 2));
    expect(json).toContain('\n  "target_id": "pixel-8",');
    expect(JSON.parse(json)).toEqual(view);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('exported_at');
    expect(parsed).not.toHaveProperty('export_metadata');
  });

  it('undefined 等无 JSON 表示的值返回可解析的 "null"', () => {
    expect(buildPerformanceJson(undefined)).toBe('null');
    expect(buildPerformanceJson(null)).toBe('null');
    expect(buildPerformanceJson({ ok: true })).toBe('{\n  "ok": true\n}');
  });
});

describe('performanceExportFilename', () => {
  const localNow = new Date(2026, 0, 2, 3, 4, 5);

  it('按本地时间生成 YYYYMMDD-HHmmss 与正确扩展名，支持字符串或视图对象', () => {
    expect(performanceExportFilename('Pixel 8 Pro / usb:1', 'csv', localNow)).toBe(
      'autotest-performance-Pixel-8-Pro-usb-1-20260102-030405.csv',
    );
    expect(performanceExportFilename({ target_id: 'SM-G991B' }, 'json', localNow)).toBe(
      'autotest-performance-SM-G991B-20260102-030405.json',
    );
  });

  it('阻断路径分隔符、Windows 保留字符与 .. 路径段', () => {
    const traversal = performanceExportFilename('../../etc/passwd', 'csv', localNow);
    expect(traversal).toBe('autotest-performance-etc-passwd-20260102-030405.csv');
    expect(traversal).not.toContain('..');
    expect(traversal).not.toContain('/');
    const windows = performanceExportFilename('a\\b:c*d?e"f<g>h|i', 'json', localNow);
    expect(windows).toBe('autotest-performance-a-b-c-d-e-f-g-h-i-20260102-030405.json');
    expect(windows).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it('限制超长 target，空/纯符号/无法映射的 target 回退为 target', () => {
    const long = performanceExportFilename('x'.repeat(200), 'csv', localNow);
    expect(long).toBe(`autotest-performance-${'x'.repeat(48)}-20260102-030405.csv`);
    expect(long.length).toBeLessThanOrEqual(89);
    expect(performanceExportFilename('设备一', 'csv', localNow)).toBe(
      'autotest-performance-target-20260102-030405.csv',
    );
    expect(performanceExportFilename('', 'csv', localNow)).toBe(
      'autotest-performance-target-20260102-030405.csv',
    );
    expect(performanceExportFilename('...---___', 'json', localNow)).toBe(
      'autotest-performance-target-20260102-030405.json',
    );
    expect(performanceExportFilename({}, 'json', localNow)).toBe(
      'autotest-performance-target-20260102-030405.json',
    );
  });

  it('整个文件名只包含安全字符集合', () => {
    const filename = performanceExportFilename({ target_id: '设备 / Pixel:8 (USB) ?' }, 'csv', localNow);
    expect(filename).toMatch(/^[a-zA-Z0-9._-]+$/);
    expect(filename).not.toContain('..');
  });
});

describe('downloadTextFile', () => {
  it('无 document 的 SSR/Node 环境安全 no-op', () => {
    expect(typeof document).toBe('undefined');
    expect(() => downloadTextFile('a.csv', 'x', PERFORMANCE_CSV_MIME)).not.toThrow();
  });

  it('浏览器路径：Blob + object URL + 隐藏 anchor 点击后移除并回收 URL', async () => {
    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    const createdTags: string[] = [];
    const appended: unknown[] = [];
    let clicks = 0;
    let removes = 0;
    const fakeAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click() {
        clicks += 1;
      },
      remove() {
        removes += 1;
      },
    };
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    vi.stubGlobal('document', {
      body: {
        appendChild(node: unknown) {
          appended.push(node);
        },
      },
      createElement(tag: string) {
        createdTags.push(tag);
        return fakeAnchor;
      },
    });
    URL.createObjectURL = (blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:fake-performance-url';
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    try {
      downloadTextFile('autotest-performance-t.csv', '\uFEFFa,b\r\n', PERFORMANCE_CSV_MIME);
      expect(createdTags).toEqual(['a']);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]!.type).toBe(PERFORMANCE_CSV_MIME);
      // Node 的 Blob.text() 会按 TextDecoder 规则去掉 UTF-8 BOM，所以直接检查字节确认 BOM 已写入 Blob。
      const bytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)).toBe('\uFEFFa,b\r\n');
      expect(fakeAnchor.href).toBe('blob:fake-performance-url');
      expect(fakeAnchor.download).toBe('autotest-performance-t.csv');
      expect(fakeAnchor.style.display).toBe('none');
      expect(appended).toEqual([fakeAnchor]);
      expect(clicks).toBe(1);
      expect(removes).toBe(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(revokedUrls).toEqual(['blob:fake-performance-url']);
      expect(PERFORMANCE_JSON_MIME).toContain('application/json');
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      vi.unstubAllGlobals();
    }
  });
});

describe('PerformanceChart', () => {
  const t0 = new Date(2026, 0, 2, 3, 4, 5).getTime();

  it('渲染本地 SVG 折线图：role/aria-label/title/viewBox/testId，含网格、坐标、面积、折线与数据点', async () => {
    const series: PerformanceSeries = {
      name: 'app.mem_bytes',
      unit: 'bytes',
      label: '内存',
      points: [
        { t_ms: t0 + 3000, value: 3 * 1024 * 1024 },
        { t_ms: t0, value: 1 * 1024 * 1024 },
        { t_ms: t0 + 1000, value: 2 * 1024 * 1024 },
      ],
    };
    const html = await renderChart({
      series,
      title: '内存趋势',
      emptyLabel: '暂无数据',
      color: '#ff5500',
      testId: 'mem-chart',
    });
    expect(html).toContain('<svg');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="内存趋势 - 内存"');
    expect(html).toContain('<title>内存趋势 - 内存</title>');
    expect(html).toContain('data-testid="mem-chart"');
    expect(html).toContain('viewBox="0 0 640 220"');
    expect(html).toContain('width:100%');
    expect(html).toContain('data-testid="mem-chart-title"');
    expect(html).toContain('>内存趋势<');
    expect(html).toContain('data-testid="mem-chart-line"');
    expect(html).toContain('data-testid="mem-chart-area"');
    expect(html).toContain('stroke="#ff5500"');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('undefined');

    // 3 个有效点：3 个圆点 + 3 个数值标签（少量样本强提示）。
    expect(html.match(/data-testid="mem-chart-dot"/g) ?? []).toHaveLength(3);
    expect(html.match(/data-testid="mem-chart-value"/g) ?? []).toHaveLength(3);
    expect(html).toContain('>1 MB<');
    expect(html).toContain('>2 MB<');
    expect(html).toContain('>3 MB<');

    // 纵轴刻度来自自适应 axis（>=4 条）并使用内置字节格式化。
    const yTicks = html.match(/data-testid="mem-chart-y-tick"/g) ?? [];
    expect(yTicks.length).toBeGreaterThanOrEqual(4);
    expect(html).toMatch(/>\d+(\.\d)? MB</);

    // 横轴：首/中/尾三个本地时间 HH:MM:SS；中点刻度为时间区间中点。
    expect(html).toContain(`>${localClock(t0)}<`);
    expect(html).toContain(`>${localClock(t0 + 1500)}<`);
    expect(html).toContain(`>${localClock(t0 + 3000)}<`);
    expect(html.match(/data-testid="mem-chart-x-tick"/g) ?? []).toHaveLength(3);

    // 折线路径按时间升序从最早样本开始：第一个 M 的 x 即绘图区左边界（64），最后到达右边界（624）。
    const lineTag = /<path[^>]*data-testid="mem-chart-line"[^>]*>/.exec(html)?.[0] ?? '';
    const linePath = /\sd="([^"]+)"/.exec(lineTag)?.[1] ?? '';
    const commands = linePath.match(/[ML]-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?/g) ?? [];
    expect(commands).toHaveLength(3);
    expect(commands[0]).toMatch(/^M64 /);
    expect(commands[2]).toMatch(/^L624 /);
  });

  it('百分比纵轴使用固定 0..100 刻度', async () => {
    const html = await renderChart({
      series: {
        name: 'app.cpu_pct',
        unit: 'pct',
        points: [
          { t_ms: t0, value: 20 },
          { t_ms: t0 + 1000, value: 80 },
        ],
      },
      title: 'CPU',
      emptyLabel: '暂无数据',
      testId: 'cpu-pct',
    });
    for (const tick of ['0%', '25%', '50%', '75%', '100%']) {
      expect(html).toContain(`>${tick}<`);
    }
    expect(html).not.toContain('NaN');
  });

  it('0 个或全非法样本渲染空态提示，不画折线/面积并补全 aria-label', async () => {
    const empty = await renderChart({
      series: { name: 'battery_pct', unit: 'pct', points: [] },
      title: '电量',
      emptyLabel: '暂无性能数据',
      testId: 'battery-chart',
    });
    expect(empty).toContain('data-testid="battery-chart"');
    expect(empty).toContain('data-testid="battery-chart-empty"');
    expect(empty).toContain('>暂无性能数据<');
    expect(empty).toContain('aria-label="电量 - Battery - 暂无性能数据"');
    expect(empty).toContain('<title>电量 - Battery - 暂无性能数据</title>');
    expect(empty).not.toContain('battery-chart-line');
    expect(empty).not.toContain('battery-chart-area');
    expect(empty).not.toContain('battery-chart-dot');
    expect(empty).not.toContain('NaN');

    const invalid = await renderChart({
      series: {
        name: 'custom.metric',
        unit: 'count',
        points: [
          { t_ms: Number.NaN, value: 1 },
          { t_ms: 5, value: Number.POSITIVE_INFINITY },
        ],
      },
      title: '自定义',
      emptyLabel: '无样本',
      testId: 'invalid-chart',
    });
    expect(invalid).toContain('data-testid="invalid-chart-empty"');
    expect(invalid).toContain('>无样本<');
    expect(invalid).not.toContain('invalid-chart-line');
    expect(invalid).not.toContain('NaN');

    const missing = await renderChart({ title: '缺数据', emptyLabel: '无', testId: 'missing-chart' });
    expect(missing).toContain('data-testid="missing-chart-empty"');
    expect(missing).not.toContain('NaN');
  });

  it('单个点不渲染折线/面积，但绘制强调圆点、数值标签与时间刻度', async () => {
    const html = await renderChart({
      series: {
        name: 'battery_pct',
        unit: 'pct',
        label: '电量',
        points: [{ t_ms: t0, value: 42.36 }],
      },
      title: '电量趋势',
      emptyLabel: '暂无数据',
      testId: 'battery-chart',
    });
    expect(html).not.toContain('battery-chart-line');
    expect(html).not.toContain('battery-chart-area');
    expect(html).not.toContain('battery-chart-empty"');
    expect(html.match(/data-testid="battery-chart-dot"/g) ?? []).toHaveLength(1);
    expect(html).toContain('data-testid="battery-chart-value"');
    expect(html).toContain('>42.4%<');
    expect(html).toContain(`>${localClock(t0)}<`);
    expect(html).toContain('aria-label="电量趋势 - 电量"');
    expect(html).not.toContain('NaN');
  });

  it('两个点渲染 1 条折线（M+L）、面积、2 个点与 2 个值标签', async () => {
    const html = await renderChart({
      series: {
        name: 'frame.rate_hz',
        unit: 'fps',
        points: [
          { t_ms: t0, value: 59.94 },
          { t_ms: t0 + 2000, value: 60.02 },
        ],
      },
      title: '帧率',
      emptyLabel: '暂无数据',
      testId: 'fps-chart',
    });
    const lineTag = /<path[^>]*data-testid="fps-chart-line"[^>]*>/.exec(html)?.[0] ?? '';
    const linePath = /\sd="([^"]+)"/.exec(lineTag)?.[1] ?? '';
    expect(linePath.match(/[ML]/g) ?? []).toHaveLength(2);
    expect(html).toContain('data-testid="fps-chart-area"');
    expect(html.match(/data-testid="fps-chart-dot"/g) ?? []).toHaveLength(2);
    expect(html.match(/data-testid="fps-chart-value"/g) ?? []).toHaveLength(2);
    expect(html).toContain('>59.9 Hz<');
    expect(html).toContain('>60 Hz<');
    expect(html).not.toContain('NaN');
  });

  it('超过 240 个有效点时降采样：折线命令数不超过 240、隐藏圆点、不产生 NaN', async () => {
    const dense = Array.from({ length: 1000 }, (_, index) => ({
      t_ms: t0 + index * 100,
      value: Math.sin(index / 15) * 20 + 50,
    }));
    const html = await renderChart({
      series: { name: 'app.cpu_pct', unit: 'pct', points: dense },
      title: 'CPU 使用率',
      emptyLabel: '暂无数据',
      testId: 'cpu-chart',
    });
    const lineTag = /<path[^>]*data-testid="cpu-chart-line"[^>]*>/.exec(html)?.[0] ?? '';
    const linePath = /\sd="([^"]+)"/.exec(lineTag)?.[1] ?? '';
    const commandCount = (linePath.match(/[ML]/g) ?? []).length;
    expect(commandCount).toBe(PERFORMANCE_CHART_MAX_POINTS);
    expect(commandCount).toBeLessThan(dense.length);
    expect(html).not.toContain('data-testid="cpu-chart-dot"');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('undefined');
    // 密集时只有 1 个面积路径 + 1 个折线路径，不产生成百上千个圆点节点。
    expect(html.match(/<path /g) ?? []).toHaveLength(2);
  });

  it('乱序输入会在绘图前按时间排序', async () => {
    const html = await renderChart({
      series: {
        name: 'app.cpu_pct',
        unit: 'pct',
        points: [
          { t_ms: t0 + 2000, value: 70 },
          { t_ms: t0 + 1000, value: 60 },
          { t_ms: t0, value: 50 },
        ],
      },
      title: 'CPU',
      emptyLabel: '暂无',
      testId: 'sorted-chart',
    });
    const lineTag = /<path[^>]*data-testid="sorted-chart-line"[^>]*>/.exec(html)?.[0] ?? '';
    const linePath = /\sd="([^"]+)"/.exec(lineTag)?.[1] ?? '';
    const xs = [...linePath.matchAll(/[ML](-?\d+(?:\.\d+)?) /g)].map((match) => Number(match[1]));
    expect(xs).toHaveLength(3);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(xs[0]).toBe(64);
    expect(xs[2]).toBe(624);
  });

  it('支持自定义 formatValue、ariaLabel、testId 缺省值与尺寸/转义', async () => {
    const html = await renderChart({
      series: {
        name: 'custom.metric',
        unit: 'ms',
        points: [
          { t_ms: t0, value: 12.34 },
          { t_ms: t0 + 1000, value: 20 },
        ],
      },
      title: '<b>自定义</b>',
      emptyLabel: '无',
      formatValue: (value: number, unit: string) => `VAL(${value}${unit})`,
      color: '#123456',
      height: 200,
      width: 320,
      ariaLabel: '实时图：<自定义>',
    });
    expect(html).toContain('data-testid="performance-chart"');
    expect(html).toContain('data-testid="performance-chart-line"');
    expect(html).toContain('aria-label="实时图：&lt;自定义&gt;"');
    expect(html).toContain('<title>实时图：&lt;自定义&gt;</title>');
    expect(html).toContain('viewBox="0 0 320 200"');
    expect(html).toContain('stroke="#123456"');
    expect(html).toContain('VAL(12.34ms)');
    expect(html).toContain('VAL(20ms)');
    // 标题文本经过 React 转义，不注入真实标签。
    expect(html).toContain('&lt;b&gt;自定义&lt;/b&gt;');
    expect(html).not.toContain('<b>自定义</b>');
    expect(html).not.toContain('NaN');
  });

  it('异常宽高回退默认 viewBox，过小尺寸被钳制到最小可读范围', async () => {
    const fallback = await renderChart({
      series: { name: 'x', unit: 'count', points: [{ t_ms: t0, value: 1 }] },
      title: 'T',
      emptyLabel: 'E',
      width: Number.NaN,
      height: -10,
    });
    // width=NaN 不是有限数 -> 回退默认 640；height=-10 是有限数但过小 -> 钳制到最小高度 80。
    expect(fallback).toContain('viewBox="0 0 640 80"');
    const clamped = await renderChart({
      series: { name: 'x', unit: 'count', points: [{ t_ms: t0, value: 1 }] },
      title: 'T',
      emptyLabel: 'E',
      width: 100,
      height: 20,
    });
    expect(clamped).toContain('viewBox="0 0 200 80"');
    expect(clamped).not.toContain('NaN');
  });
});
