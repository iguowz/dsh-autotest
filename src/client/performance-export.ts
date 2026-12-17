/**
 * 设备性能时间序列的清洗、格式化、坐标轴计算与导出工具。
 *
 * 本文件保持纯 TypeScript（除 downloadTextFile 的浏览器分支外不触碰 DOM），
 * 既给 performance-chart.tsx 复用，也可被详情面板直接用于 CSV / JSON 下载。
 * 导出的 CSV 只包含后端真实采集的样本：不补齐缺失时间点、不插值、不合成聚合值。
 */

export interface PerformanceSeriesPoint {
  t_ms: number;
  value: number;
}

export interface PerformanceSeries {
  name: string;
  label?: string;
  unit: string;
  points: PerformanceSeriesPoint[];
}

/**
 * 与 DevicePerformanceView 的结构兼容的最小视图契约。
 * frame/actions/queue 等未列出的字段不会被 CSV 读取，但会由 buildPerformanceJson 原样保留。
 */
export interface PerformanceExportView {
  target_id: string;
  generated_at_ms?: number;
  series?: PerformanceSeries[];
}

export interface PerformanceCsvOptions {
  /** 每个 series 最多导出的真实样本数；缺省不截断，显式传入时用 LTTB 只挑选原始点。 */
  maxPoints?: number;
}

export interface PerformanceAxisScale {
  min: number;
  max: number;
  ticks: number[];
}

export type PerformanceExportFormat = 'csv' | 'json';

/** 图表最多绘制的样本数；防止超长指标环生成过大的 SVG。 */
export const PERFORMANCE_CHART_MAX_POINTS = 240;

export const PERFORMANCE_CSV_MIME = 'text/csv;charset=utf-8';
export const PERFORMANCE_JSON_MIME = 'application/json;charset=utf-8';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

const CSV_HEADER = ['target_id', 'metric', 'label', 'unit', 'timestamp_ms', 'time_iso', 'value'] as const;

// 后端指标名 -> 面向用户的英文友好名；调用方提供 series.label 时优先使用调用方的本地化文案。
const KNOWN_METRIC_LABELS: Readonly<Record<string, string>> = {
  'app.cpu_pct': 'CPU',
  'app.mem_bytes': 'Memory',
  battery_pct: 'Battery',
  'frame.rate_hz': 'Frame rate',
  cpu: 'CPU',
  memory: 'Memory',
  battery: 'Battery',
  frame_rate: 'Frame rate',
};

type PerformanceUnitKind = 'pct' | 'bytes' | 'fps' | 'ms' | 'count' | 'other';

/** 把运行时传入的 unit 归一成有限种类；未知/非字符串 unit 走 other 分支，避免导出或绘图抛错。 */
function unitKind(unit: unknown): PerformanceUnitKind {
  if (typeof unit !== 'string') return 'other';
  switch (unit.trim().toLowerCase()) {
    case 'pct':
    case 'percent':
    case '%':
      return 'pct';
    case 'bytes':
    case 'byte':
    case 'b':
      return 'bytes';
    case 'fps':
    case 'hz':
      return 'fps';
    case 'ms':
      return 'ms';
    case 'count':
      return 'count';
    default:
      return 'other';
  }
}

/**
 * 定长小数并裁掉无意义的尾零。-0.0 会被归一成 "0"，
 * 避免图表纵轴/数值标签出现 "-0%" 这类误导显示。
 */
function formatDecimal(value: number, digits: number): string {
  if (!Number.isFinite(value)) return '—';
  const fixed = value.toFixed(digits);
  const trimmed = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
  return trimmed === '-0' ? '0' : trimmed;
}

/**
 * 内置数值格式化：百分比 x%、字节自动 B/KB/MB/GB/TB、帧率 Hz、毫秒 ms。
 * 自定义 formatValue 未提供时由 PerformanceChart 与纵轴刻度共用此函数。
 */
export function formatPerformanceValue(value: number, unit: string): string {
  // 非有限值没有可读数值：返回占位符而不是把 "NaN" 写进界面。
  if (!Number.isFinite(value)) return '—';
  switch (unitKind(unit)) {
    case 'pct':
      return `${formatDecimal(value, 1)}%`;
    case 'bytes': {
      // 1024 进制自动缩放；原始字节保留整数，其余单位最多一位小数，兼顾可读性与精度。
      let scaled = value;
      let index = 0;
      while (Math.abs(scaled) >= 1024 && index < BYTE_UNITS.length - 1) {
        scaled /= 1024;
        index += 1;
      }
      return `${formatDecimal(scaled, index === 0 ? 0 : 1)} ${BYTE_UNITS[index]}`;
    }
    case 'fps':
      // fps 即每秒帧数，显示为 Hz（与后端 frame.rate_hz 的单位语义一致）。
      return `${formatDecimal(value, 1)} Hz`;
    case 'ms':
      return `${formatDecimal(value, 1)} ms`;
    case 'count':
      return formatDecimal(value, 0);
    default: {
      // 未知单位：保留调用方原始 unit 文本，数值最多两位小数；空 unit 时只显示数字。
      const rawUnit = typeof unit === 'string' ? unit.trim() : '';
      const text = formatDecimal(value, 2);
      return rawUnit === '' ? text : `${text} ${rawUnit}`;
    }
  }
}

/** 已知指标名映射到友好显示名；未知指标保留原 name，保证任意 series 都可展示。 */
export function performanceMetricLabel(name: string): string {
  const key = typeof name === 'string' ? name : '';
  return KNOWN_METRIC_LABELS[key] ?? key;
}

/**
 * 清洗一个 series 的原始样本：
 * 1. 丢弃 null/非数值/NaN/±Infinity 的样本（否则会画出 NaN 路径或伪造出 0 值）；
 * 2. 按 t_ms 稳定升序排序（环形缓冲合并后可能乱序）；
 * 3. 同一 t_ms 只保留原始顺序中最后出现的样本，避免同一 x 上出现垂直线段与重复时间戳。
 */
export function normalizePerformancePoints(
  points: readonly PerformanceSeriesPoint[] | null | undefined,
): PerformanceSeriesPoint[] {
  if (!Array.isArray(points)) return [];
  const normalized: PerformanceSeriesPoint[] = [];
  for (const point of points) {
    // 运行时数据可能来自持久化/网络：逐项校验而不是只信任类型声明。
    if (point === null || typeof point !== 'object') continue;
    const t = point.t_ms;
    const value = point.value;
    if (
      typeof t !== 'number' ||
      typeof value !== 'number' ||
      !Number.isFinite(t) ||
      !Number.isFinite(value)
    ) {
      continue;
    }
    normalized.push({ t_ms: t, value });
  }
  // ES2019+ 的 Array.prototype.sort 是稳定排序，同 t_ms 样本会保留输入先后关系。
  normalized.sort((a, b) => a.t_ms - b.t_ms);
  const deduped: PerformanceSeriesPoint[] = [];
  for (const point of normalized) {
    const previous = deduped[deduped.length - 1];
    if (previous !== undefined && previous.t_ms === point.t_ms) {
      deduped[deduped.length - 1] = point;
    } else {
      deduped.push(point);
    }
  }
  return deduped;
}

/**
 * LTTB（Largest-Triangle-Three-Buckets）降采样，返回的每个点都来自输入样本。
 *
 * 与逐桶平均不同，LTTB 只做“挑选”不做“计算”，所以同一函数既能给图表限制 SVG
 * 规模，也能给 CSV 的 maxPoints 限流而不违反“不插值/不编造缺失点”的约束。
 * maxPoints 非有限或 <= 0 时视为不限制，不静默丢样本。
 */
export function downsamplePerformancePoints(
  points: readonly PerformanceSeriesPoint[],
  maxPoints: number,
): PerformanceSeriesPoint[] {
  const normalized = normalizePerformancePoints(points);
  if (!Number.isFinite(maxPoints)) return normalized;
  const limit = Math.floor(maxPoints);
  if (limit <= 0 || limit >= normalized.length) return normalized;
  if (limit === 1) return normalized.slice(0, 1);
  const first = normalized[0];
  const last = normalized[normalized.length - 1];
  if (first === undefined || last === undefined) return [];
  if (limit === 2) return [first, last];

  const sampled: PerformanceSeriesPoint[] = [first];
  const count = normalized.length;
  const bucketSize = (count - 2) / (limit - 2);
  let anchorIndex = 0;
  for (let bucket = 0; bucket < limit - 2; bucket += 1) {
    // 下一桶的质心作为三角形第三个顶点：用整段趋势而不是单点来评估“可见面积”，保留尖峰和拐点。
    const nextStart = Math.floor((bucket + 1) * bucketSize) + 1;
    const nextEnd = Math.min(Math.floor((bucket + 2) * bucketSize) + 1, count);
    let avgT = 0;
    let avgValue = 0;
    let avgCount = 0;
    for (let index = nextStart; index < nextEnd; index += 1) {
      const candidate = normalized[index];
      if (candidate === undefined) continue;
      avgT += candidate.t_ms;
      avgValue += candidate.value;
      avgCount += 1;
    }
    const hasNextBucket = avgCount > 0;
    const avgPoint = hasNextBucket ? { t: avgT / avgCount, v: avgValue / avgCount } : undefined;

    const candidateStart = Math.floor(bucket * bucketSize) + 1;
    const candidateEnd = Math.min(Math.floor((bucket + 1) * bucketSize) + 1, count - 1);
    // 极端浮点边界下候选桶可能为空：跳过该桶，绝不把最后一个点重复压入或读取越界索引。
    if (candidateStart >= candidateEnd) continue;
    const anchor = normalized[anchorIndex] ?? first;
    let chosenIndex = candidateStart;
    let maxArea = -1;
    for (let index = candidateStart; index < candidateEnd; index += 1) {
      const candidate = normalized[index];
      if (candidate === undefined) continue;
      // 没有下一桶时退化为“离锚点最远”的选择；正常路径用三角形面积（时间 × 数值）挑选最具代表性的点。
      const area =
        avgPoint === undefined
          ? Math.abs(candidate.value - anchor.value)
          : Math.abs(
              (anchor.t_ms - avgPoint.t) * (candidate.value - anchor.value) -
                (anchor.t_ms - candidate.t_ms) * (avgPoint.v - anchor.value),
            );
      if (area > maxArea) {
        maxArea = area;
        chosenIndex = index;
      }
    }
    const chosen = normalized[chosenIndex];
    if (chosen !== undefined) {
      sampled.push(chosen);
      anchorIndex = chosenIndex;
    }
  }
  sampled.push(last);
  return sampled;
}

/** 计算一个“好看”的刻度步长（1/2/2.5/5 × 10^n），使纵轴刻度数量保持在 4~6 个。 */
function niceStep(rawStep: number): number {
  if (!Number.isFinite(rawStep) || rawStep <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  let nice = 10;
  if (normalized <= 1) nice = 1;
  else if (normalized <= 2) nice = 2;
  else if (normalized <= 2.5) nice = 2.5;
  else if (normalized <= 5) nice = 5;
  return nice * magnitude;
}

/**
 * 根据样本与单位生成纵轴范围与刻度。
 * - 百分比：正常数据固定 0..100，便于 CPU/电量跨设备对比；若样本越界则扩展范围，不裁掉真实数据。
 * - 其他单位：自适应 min/max 并向外取整到刻度；所有值相同或只有一个点时人为扩展上下界，避免除零。
 * - 空样本：给出一组可绘制的默认刻度（图表通常直接显示空态，不绘制该轴）。
 */
export function computePerformanceAxis(
  points: readonly PerformanceSeriesPoint[],
  unit: string,
): PerformanceAxisScale {
  const kind = unitKind(unit);
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    // 轴函数可直接被外部调用：忽略非有限值，结果与 normalizePerformancePoints 的过滤语义一致。
    if (point === null || typeof point !== 'object' || !Number.isFinite(point.value)) continue;
    if (point.value < min) min = point.value;
    if (point.value > max) max = point.value;
  }
  const hasSamples = Number.isFinite(min) && Number.isFinite(max);
  if (kind === 'pct' && (!hasSamples || (min >= 0 && max <= 100))) {
    // 固定百分比刻度避免每次轮询刻度跳动，视觉上更容易比较趋势。
    return { min: hasSamples ? 0 : 0, max: 100, ticks: [0, 25, 50, 75, 100] };
  }
  if (!hasSamples) {
    // 非百分比且无有效样本：0..1 的四等分刻度仅作为可调用的默认返回值，不参与空态渲染。
    return { min: 0, max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  }
  let low = Math.min(min, max);
  let high = Math.max(min, max);
  if (low === high) {
    // 常量样本：围绕数值上下扩展 5%（至少 ±1）；非负指标不把下界扩到 0 以下，避免负的内存/帧率刻度。
    const padding = Math.max(Math.abs(low) * 0.05, 1);
    low -= padding;
    high += padding;
    if (min >= 0) low = Math.max(0, low);
  }
  let step = niceStep((high - low) / 4);
  // count 是整数指标：步长小于 1 时小数刻度会被 "0 位小数" 格式化成重复标签（如 0.5 与 1 都显示 "1"），
  // 因此把 count 步长向上取整到至少 1，保证每个纵轴刻度都是互不相同的整数。
  if (kind === 'count') step = Math.max(1, Math.ceil(step));
  // 先按步长向外取整，再生成刻度；toPrecision(12) 消除 0.1+0.2 类浮点尾差导致的轴标签噪音。
  const axisMin = Math.floor(low / step + 1e-12) * step;
  const axisMax = Math.ceil(high / step - 1e-12) * step;
  const ticks: number[] = [];
  const firstIndex = Math.round(axisMin / step);
  const lastIndex = Math.round(axisMax / step);
  // 最多 6 个刻度由 niceStep 保证；这里仍限制循环上界，防止外部传入极端范围时卡死渲染。
  const stepCount = Math.min(Math.max(lastIndex - firstIndex, 1), 8);
  for (let index = 0; index <= stepCount; index += 1) {
    const raw = (firstIndex + index) * step;
    // 接近 0 的浮点误差直接归零，避免出现 "-0" 或 "1.3877787807814457e-17" 这类刻度。
    const value = Math.abs(raw) < step * 1e-9 ? 0 : Number(raw.toPrecision(12));
    ticks.push(value);
  }
  const safeMin = Number.isFinite(axisMin) ? axisMin : low;
  const safeMax = Number.isFinite(axisMax) && axisMax > safeMin ? axisMax : high;
  return { min: safeMin, max: safeMax, ticks };
}

/** t_ms -> ISO 8601；超出 JS Date 可表示范围时返回空串，保留原始 timestamp_ms 数值列而不中断导出。 */
function performanceIsoTime(tMs: number): string {
  if (!Number.isFinite(tMs)) return '';
  const date = new Date(tMs);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString();
}

/**
 * 文本列转义：
 * - 公式注入防护：以 = + - @ 开头（允许前导空白）或以 Tab/CR/LF 开头的文本前置单引号，Excel 会按纯文本处理；
 * - 统一加双引号并双写内部引号，使逗号、换行、引号不会破坏列结构。
 * 只用于文本列；timestamp_ms/value 是纯数值列，不能加任何文字前缀。
 */
function csvTextCell(input: string): string {
  let text = typeof input === 'string' ? input : '';
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** 数值列直接输出 JS 最短往返表示，保持数值可被 Excel / pandas 解析为数字（负号是合法数字符号）。 */
function csvNumberCell(value: number): string {
  return Object.is(value, -0) ? '0' : String(value);
}

/** 规范化 CSV 的 maxPoints 选项：只有有限正整数才生效；非法值按“不限制”处理。 */
function resolvePointLimit(maxPoints: number | undefined): number | undefined {
  if (typeof maxPoints !== 'number' || !Number.isFinite(maxPoints)) return undefined;
  const limit = Math.floor(maxPoints);
  return limit > 0 ? limit : undefined;
}

/**
 * 生成设备性能时间序列 CSV。
 *
 * 列：target_id, metric, label, unit, timestamp_ms, time_iso, value
 * - 一行一个真实样本；metric 保留后端原始 name，label 为 series.label 或已知指标友好名；
 * - 每个 series 按 t_ms 升序；非法样本被过滤、同时间戳只留最后一个；
 * - 不导出汇总行、不补齐缺失时间点、不插值；
 * - 缺省导出全部有效样本；options.maxPoints 显式传入时用 LTTB 仅挑选真实点；
 * - 以 UTF-8 BOM 开头、CRLF 换行，方便 Excel 正确显示中文 label 并保持 RFC 4180 结构。
 */
export function buildPerformanceCsv(
  view: PerformanceExportView,
  options: PerformanceCsvOptions = {},
): string {
  const rows: string[] = [CSV_HEADER.join(',')];
  // view 来自网络/持久化，按 unknown 读取关键字段，畸形 series 不应让整个导出抛异常。
  const rawView: unknown = view;
  const record =
    rawView !== null && typeof rawView === 'object'
      ? (rawView as { target_id?: unknown; series?: unknown })
      : {};
  const rawTarget = record.target_id;
  const targetId = typeof rawTarget === 'string' ? rawTarget : rawTarget == null ? '' : String(rawTarget);
  const targetCell = csvTextCell(targetId);
  const seriesList: unknown[] = Array.isArray(record.series) ? record.series : [];
  const limit = resolvePointLimit(options.maxPoints);

  for (const rawSeries of seriesList) {
    // 非对象条目（后端数组里混入 null 等）没有可导出的样本，直接跳过该条目。
    if (rawSeries === null || typeof rawSeries !== 'object') continue;
    const series = rawSeries as { name?: unknown; label?: unknown; unit?: unknown; points?: unknown };
    const rawName = series.name;
    const name = typeof rawName === 'string' ? rawName : rawName == null ? '' : String(rawName);
    const unit = typeof series.unit === 'string' ? series.unit : '';
    const rawLabel =
      typeof series.label === 'string' && series.label.trim() !== '' ? series.label : undefined;
    const label = rawLabel ?? performanceMetricLabel(name);
    const rawPoints = Array.isArray(series.points) ? (series.points as PerformanceSeriesPoint[]) : [];
    const normalized = normalizePerformancePoints(rawPoints);
    // 超过上限才调用 LTTB；未超限原样导出全部真实样本，避免无意义的挑选。
    const points =
      limit === undefined || normalized.length <= limit
        ? normalized
        : downsamplePerformancePoints(normalized, limit);
    for (const point of points) {
      const iso = performanceIsoTime(point.t_ms);
      rows.push(
        [
          targetCell,
          csvTextCell(name),
          csvTextCell(label),
          csvTextCell(unit),
          csvNumberCell(point.t_ms),
          iso === '' ? '' : csvTextCell(iso),
          csvNumberCell(point.value),
        ].join(','),
      );
    }
  }
  // 空样本也保留 BOM + 表头 + 结尾 CRLF：Excel 打开不会报错，调用方也能明确知道导出成功但无数据。
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

/**
 * 纯 JSON 序列化：保留调用方传入的完整（已脱敏）视图，不裁剪 series、不追加导出元数据。
 * 固定 2 空格缩进；undefined/函数等不可序列化值时返回 "null"，保证返回值始终是可解析的 JSON 文本。
 */
export function buildPerformanceJson(view: unknown): string {
  const json = JSON.stringify(view, null, 2);
  return json === undefined ? 'null' : json;
}

/** 两位补零，用于文件名里的月/日/时/分/秒。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 生成本地时间戳片段 YYYYMMDD-HHmmss。
 * now 非法（例如测试/调用方传入 Invalid Date）时退回当前时间，避免生成 "NaNNaN..." 文件名。
 */
function formatLocalFileStamp(now: Date): string {
  const valid = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return `${valid.getFullYear()}${pad2(valid.getMonth() + 1)}${pad2(valid.getDate())}-${pad2(valid.getHours())}${pad2(valid.getMinutes())}${pad2(valid.getSeconds())}`;
}

/**
 * 生成安全导出文件名：autotest-performance-<sanitized-target>-<YYYYMMDD-HHmmss>.<csv|json>。
 * target 只保留 [a-zA-Z0-9._-]，其它字符折叠为 "-"，去掉首尾分隔符并限制为 48 字符；
 * 因此 / \ : * ? " < > |、控制字符、空格与 ".." 路径段都不可能出现在结果中。
 */
export function performanceExportFilename(
  viewOrTargetId: unknown,
  format: PerformanceExportFormat,
  now: Date = new Date(),
): string {
  let rawTarget = '';
  if (typeof viewOrTargetId === 'string') {
    rawTarget = viewOrTargetId;
  } else if (viewOrTargetId !== null && typeof viewOrTargetId === 'object') {
    const target = (viewOrTargetId as { target_id?: unknown }).target_id;
    // target_id 正常是字符串；兼容运行时数字 id，其余类型按“无 target”处理。
    if (typeof target === 'string') rawTarget = target;
    else if (typeof target === 'number' && Number.isFinite(target)) rawTarget = String(target);
  }
  // NFKD 把全角/带重音字符拆成 ASCII 近似，再按白名单替换；中文等无法映射的字符会变成 "-" 并在下一步裁剪。
  const folded = rawTarget.normalize('NFKD');
  let safe = folded
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .replace(/\.{2,}/g, '.');
  if (safe.length > 48) safe = safe.slice(0, 48).replace(/[._-]+$/g, '');
  // 清洗后为空（空 target、纯符号、纯中文等）时使用固定占位，保证文件名仍可识别。
  if (safe === '') safe = 'target';
  const extension = format === 'json' ? 'json' : 'csv';
  return `autotest-performance-${safe}-${formatLocalFileStamp(now)}.${extension}`;
}

/**
 * 浏览器端文本文件下载：Blob -> object URL -> 隐藏 anchor click -> 回收 URL。
 * 没有 document（SSR / 纯 Node 单元测试）或宿主未实现 createObjectURL 时安全 no-op，绝不访问 DOM。
 */
export function downloadTextFile(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  if (typeof URL.createObjectURL !== 'function') return;
  const safeName = typeof filename === 'string' && filename.trim() !== '' ? filename : 'download.txt';
  const effectiveMime = typeof mime === 'string' && mime.trim() !== '' ? mime : 'text/plain;charset=utf-8';
  const blob = new Blob([content], { type: effectiveMime });
  const url = URL.createObjectURL(blob);
  const host = document.body;
  // 文档尚无 body（极早期调用）时无法挂载 anchor：回收已创建的 URL，避免内存泄漏。
  if (host === null) {
    URL.revokeObjectURL(url);
    return;
  }
  const anchor = document.createElement('a');
  let appended = false;
  try {
    anchor.href = url;
    anchor.download = safeName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    // Firefox 只对已挂载到文档的 anchor 触发下载，所以先 append 再 click。
    host.appendChild(anchor);
    appended = true;
    anchor.click();
  } finally {
    // 无论 click 是否抛错都要移除隐藏节点；URL 延迟到下一个宏任务释放，避免部分浏览器在 click 同步返回时取消下载。
    if (appended) anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
