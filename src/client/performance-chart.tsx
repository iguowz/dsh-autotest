/**
 * 设备性能时间序列的本地 SVG 折线图。
 *
 * 不引入任何图表依赖，也不依赖 index.tsx 的全局 CSS：颜色、字体、响应式尺寸
 * 全部内联在 SVG 上。文本默认使用 currentColor，因此浅色/深色主题下都能继承
 * 父容器文字颜色；折线颜色由调用方通过 color 指定。
 */
import {
  PERFORMANCE_CHART_MAX_POINTS,
  computePerformanceAxis,
  downsamplePerformancePoints,
  formatPerformanceValue,
  normalizePerformancePoints,
  performanceMetricLabel,
  type PerformanceSeries,
  type PerformanceSeriesPoint,
} from './performance-export';

export type { PerformanceSeries, PerformanceSeriesPoint } from './performance-export';

export interface PerformanceChartProps {
  series: PerformanceSeries;
  title: string;
  emptyLabel: string;
  color?: string;
  formatValue?: (value: number, unit: string) => string;
  testId?: string;
  height?: number;
  width?: number;
  ariaLabel?: string;
}

const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 220;
const MIN_WIDTH = 200;
const MIN_HEIGHT = 80;
const MAX_DIMENSION = 4096;
const DEFAULT_COLOR = '#2563eb';
// 样本较少时绘制圆点（<=40 个不会造成 DOM 负担）；点数再少时直接标注数值，强化少量样本的可读性。
const SAMPLE_DOT_LIMIT = 40;
const VALUE_LABEL_LIMIT = 4;

type TimeLabelAnchor = 'start' | 'middle' | 'end';

interface TimeTick {
  x: number;
  label: string;
  anchor: TimeLabelAnchor;
}

interface PlottedPoint {
  point: PerformanceSeriesPoint;
  x: number;
  y: number;
}

/** 尺寸清洗：缺省/非有限值回退默认尺寸，并把极端值钳制在可绘制的像素范围内（避免负的绘图区宽高）。 */
function clampDimension(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

/** 坐标保留两位小数：减少 SVG 路径字符串长度，同时保持亚像素精度。 */
function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * t_ms -> 本地时间 HH:MM:SS。
 * 非有限或超出 JS Date 可表示范围的 t_ms 无法换算成本地时间，返回占位符而不是抛出 RangeError。
 */
function formatLocalClock(tMs: number): string {
  const date = new Date(tMs);
  if (!Number.isFinite(date.getTime())) return '--:--:--';
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

/** 依据样本与单位构造纵轴时间/数值刻度：两轴均使用 SVG 的 viewBox 坐标，不依赖 CSS 像素。 */
export function PerformanceChart(props: PerformanceChartProps): JSX.Element {
  const { series, title, emptyLabel, color, formatValue, testId, height, width, ariaLabel } = props;

  const widthValue = clampDimension(width, DEFAULT_WIDTH, MIN_WIDTH, MAX_DIMENSION);
  const heightValue = clampDimension(height, DEFAULT_HEIGHT, MIN_HEIGHT, MAX_DIMENSION);
  const idPrefix = typeof testId === 'string' && testId !== '' ? testId : 'performance-chart';

  // 运行时 series 可能来自未完全校验的接口响应：按 unknown 方式读取字段，避免 null/畸形 points 让渲染崩溃。
  const safeSeries = series !== null && typeof series === 'object' ? series : undefined;
  const rawPoints: readonly PerformanceSeriesPoint[] =
    safeSeries !== undefined && Array.isArray(safeSeries.points) ? safeSeries.points : [];
  const unit = safeSeries !== undefined && typeof safeSeries.unit === 'string' ? safeSeries.unit : '';
  const name = safeSeries !== undefined && typeof safeSeries.name === 'string' ? safeSeries.name : '';
  const rawLabel =
    safeSeries !== undefined && typeof safeSeries.label === 'string' ? safeSeries.label.trim() : '';
  const seriesLabel = rawLabel !== '' ? rawLabel : performanceMetricLabel(name);
  const titleText = typeof title === 'string' ? title : '';
  const emptyText = typeof emptyLabel === 'string' ? emptyLabel : '';
  const customAriaLabel = typeof ariaLabel === 'string' && ariaLabel.trim() !== '' ? ariaLabel : undefined;

  // 清洗顺序：过滤非有限值 -> 排序去重 -> 仅在超过上限时做 LTTB 挑选（不合成新点）。
  const cleaned = normalizePerformancePoints(rawPoints);
  const points =
    cleaned.length > PERFORMANCE_CHART_MAX_POINTS
      ? downsamplePerformancePoints(cleaned, PERFORMANCE_CHART_MAX_POINTS)
      : cleaned;
  const isEmpty = points.length === 0;

  // 纵轴范围基于全部有效样本（而不是降采样后的点），避免 LTTB 漏掉极值时纵轴范围跳动或裁切真实峰值。
  const axis = computePerformanceAxis(cleaned, unit);
  const formatter = typeof formatValue === 'function' ? formatValue : formatPerformanceValue;
  const strokeColor = typeof color === 'string' && color.trim() !== '' ? color : DEFAULT_COLOR;

  const leftMargin = widthValue >= 360 ? 64 : 52;
  const rightMargin = 16;
  const topMargin = 34;
  const bottomMargin = 26;
  const plotLeft = leftMargin;
  const plotTop = topMargin;
  const plotRight = widthValue - rightMargin;
  const plotBottom = heightValue - bottomMargin;
  const plotWidth = Math.max(1, plotRight - plotLeft);
  const plotHeight = Math.max(1, plotBottom - plotTop);

  const firstPoint = points[0];
  const lastPoint = points[points.length - 1];
  const tMin = firstPoint !== undefined ? firstPoint.t_ms : 0;
  const tMax = lastPoint !== undefined ? lastPoint.t_ms : 0;
  const tSpan = tMax - tMin;
  // 时间跨度可能因极端数值不可表示（Infinity）：此时退化为按索引等距映射，仍然绘制真实样本的数值。
  const hasUsableTimeSpan = Number.isFinite(tSpan) && tSpan > 0;

  const xFor = (point: PerformanceSeriesPoint, index: number): number => {
    if (hasUsableTimeSpan) {
      const ratio = (point.t_ms - tMin) / tSpan;
      // 极端 t_ms 下 ratio 可能溢出为 NaN/Infinity：同样退回索引等距映射，而不是产出 NaN 路径坐标。
      if (Number.isFinite(ratio)) {
        return plotLeft + Math.min(1, Math.max(0, ratio)) * plotWidth;
      }
    }
    // 只有一个点或所有点同一时刻（理论上已被去重）时放在绘图区水平中点，至少保证点可见。
    if (points.length <= 1) return plotLeft + plotWidth / 2;
    return plotLeft + (index / (points.length - 1)) * plotWidth;
  };

  const axisSpan = axis.max - axis.min;
  const yFor = (value: number): number => {
    // 纵轴跨度异常（非有限/非正）时把样本放在绘图区中点：宁可展示平线，也不能输出 NaN 坐标。
    if (!Number.isFinite(axisSpan) || axisSpan <= 0) return plotTop + plotHeight / 2;
    const ratio = (value - axis.min) / axisSpan;
    const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    return plotTop + (1 - clamped) * plotHeight;
  };

  const plotted: PlottedPoint[] = points.map((point, index) => ({
    point,
    x: xFor(point, index),
    y: yFor(point.value),
  }));

  // 至少两个点才构造折线/面积；单点用独立的强调圆点 + 数值标签展示，避免出现只有 M 命令的空路径。
  let linePath = '';
  let areaPath = '';
  const firstPlotted = plotted[0];
  const lastPlotted = plotted[plotted.length - 1];
  if (plotted.length >= 2 && firstPlotted !== undefined && lastPlotted !== undefined) {
    linePath = plotted
      .map((item, index) => `${index === 0 ? 'M' : 'L'}${roundCoord(item.x)} ${roundCoord(item.y)}`)
      .join(' ');
    areaPath = `${linePath} L${roundCoord(lastPlotted.x)} ${roundCoord(plotBottom)} L${roundCoord(firstPlotted.x)} ${roundCoord(plotBottom)} Z`;
  }

  // 横轴时间标签：始终显示首尾真实时间；绘图区够宽且点数 >=3 时增加中点时间刻度（由时间区间求中，不是数据点）。
  const timeTicks: TimeTick[] = [];
  if (!isEmpty) {
    if (points.length === 1 || !hasUsableTimeSpan) {
      timeTicks.push({ x: plotLeft + plotWidth / 2, label: formatLocalClock(tMin), anchor: 'middle' });
      if (points.length > 1 && lastPoint !== undefined) {
        const lastTickX = plotLeft + plotWidth;
        timeTicks.splice(0, 1, { x: plotLeft, label: formatLocalClock(tMin), anchor: 'start' });
        timeTicks.push({ x: lastTickX, label: formatLocalClock(lastPoint.t_ms), anchor: 'end' });
      }
    } else {
      timeTicks.push({ x: plotLeft, label: formatLocalClock(tMin), anchor: 'start' });
      if (plotWidth >= 280 && points.length >= 3) {
        timeTicks.push({
          x: plotLeft + plotWidth / 2,
          label: formatLocalClock(tMin + tSpan / 2),
          anchor: 'middle',
        });
      }
      timeTicks.push({ x: plotLeft + plotWidth, label: formatLocalClock(tMax), anchor: 'end' });
    }
  }

  const showDots = !isEmpty && points.length <= SAMPLE_DOT_LIMIT;
  // 少量样本直接在点旁标注数值：点太少时折线趋势信息有限，标注具体值比只画线更有用。
  const showValueLabels = !isEmpty && points.length <= VALUE_LABEL_LIMIT && plotWidth >= 220;

  // 可访问名称：显式 ariaLabel 优先；否则拼接标题与 series 标签；空数据时补上 emptyLabel，让读屏用户得知“暂无数据”。
  const baseLabel = customAriaLabel ?? (seriesLabel !== '' ? `${titleText} - ${seriesLabel}` : titleText);
  const accessibleLabel =
    customAriaLabel !== undefined
      ? baseLabel
      : isEmpty && emptyText !== ''
        ? `${baseLabel} - ${emptyText}`
        : baseLabel;

  return (
    <svg
      role="img"
      aria-label={accessibleLabel}
      viewBox={`0 0 ${widthValue} ${heightValue}`}
      preserveAspectRatio="xMidYMid meet"
      data-testid={idPrefix}
      style={{
        display: 'block',
        width: '100%',
        height: 'auto',
        color: 'inherit',
        overflow: 'visible',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      }}
    >
      <title>{accessibleLabel}</title>
      <text
        x={plotLeft}
        y={18}
        fontSize={12}
        fontWeight={600}
        fill="currentColor"
        data-testid={`${idPrefix}-title`}
      >
        {titleText}
      </text>

      {isEmpty ? (
        // 空态：保留坐标基线与提示文案，不绘制任何折线/点，明确区分“0 个有效样本”和“数值为 0”。
        <g data-testid={`${idPrefix}-empty-state`}>
          <line
            x1={plotLeft}
            y1={plotBottom}
            x2={plotRight}
            y2={plotBottom}
            stroke="currentColor"
            strokeOpacity={0.18}
            strokeDasharray="4 4"
          />
          <text
            x={plotLeft + plotWidth / 2}
            y={plotTop + plotHeight / 2}
            textAnchor="middle"
            dominantBaseline="middle"
            fontSize={12}
            fill="currentColor"
            fillOpacity={0.62}
            data-testid={`${idPrefix}-empty`}
          >
            {emptyText}
          </text>
        </g>
      ) : (
        <>
          <g data-testid={`${idPrefix}-grid`}>
            {/* 横向网格线与纵轴刻度：刻度来自 computePerformanceAxis，百分比为固定刻度，其余自适应。 */}
            {axis.ticks.map((tick, index) => {
              const y = yFor(tick);
              return (
                <g key={`y-${tick}-${index}`}>
                  <line
                    x1={plotLeft}
                    y1={roundCoord(y)}
                    x2={plotRight}
                    y2={roundCoord(y)}
                    stroke="currentColor"
                    strokeOpacity={tick === 0 ? 0.26 : 0.12}
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                  <text
                    x={plotLeft - 8}
                    y={roundCoord(y + 3.5)}
                    textAnchor="end"
                    fontSize={10}
                    fill="currentColor"
                    fillOpacity={0.7}
                    data-testid={`${idPrefix}-y-tick`}
                  >
                    {formatter(tick, unit)}
                  </text>
                </g>
              );
            })}
          </g>

          {linePath !== '' && (
            <>
              {/* 面积仅作趋势背景，低透明度避免遮挡网格；单点或空数据不会渲染该路径。 */}
              <path
                d={areaPath}
                fill={strokeColor}
                fillOpacity={0.12}
                stroke="none"
                data-testid={`${idPrefix}-area`}
              />
              <path
                d={linePath}
                fill="none"
                stroke={strokeColor}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
                data-testid={`${idPrefix}-line`}
              />
            </>
          )}

          {showDots && (
            <g data-testid={`${idPrefix}-dots`}>
              {/* 点数少时显示数据点：单点加外圈强调；2..6 点略微放大；更多点缩小圆点减少遮挡。 */}
              {plotted.map((item, index) =>
                plotted.length === 1 ? (
                  <g key={`dot-${item.point.t_ms}-${index}`}>
                    <circle
                      cx={roundCoord(item.x)}
                      cy={roundCoord(item.y)}
                      r={7}
                      fill={strokeColor}
                      fillOpacity={0.18}
                    />
                    <circle
                      cx={roundCoord(item.x)}
                      cy={roundCoord(item.y)}
                      r={3.6}
                      fill={strokeColor}
                      data-testid={`${idPrefix}-dot`}
                    />
                  </g>
                ) : (
                  <circle
                    key={`dot-${item.point.t_ms}-${index}`}
                    cx={roundCoord(item.x)}
                    cy={roundCoord(item.y)}
                    r={plotted.length <= 6 ? 3.2 : 2.2}
                    fill={strokeColor}
                    data-testid={`${idPrefix}-dot`}
                  />
                ),
              )}
            </g>
          )}

          {showValueLabels &&
            plotted.map((item, index) => {
              // 标签优先放点上方；点贴近绘图区顶部时改放点下方，避免与标题重叠。
              const above = item.y - 9;
              const labelY = above >= plotTop + 4 ? above : Math.min(plotBottom - 3, item.y + 15);
              const anchor: TimeLabelAnchor =
                plotted.length === 1
                  ? 'middle'
                  : index === 0
                    ? 'start'
                    : index === plotted.length - 1
                      ? 'end'
                      : 'middle';
              return (
                <text
                  key={`value-${item.point.t_ms}-${index}`}
                  x={roundCoord(item.x)}
                  y={roundCoord(labelY)}
                  textAnchor={anchor}
                  fontSize={10}
                  fontWeight={600}
                  fill="currentColor"
                  data-testid={`${idPrefix}-value`}
                >
                  {formatter(item.point.value, unit)}
                </text>
              );
            })}

          <g data-testid={`${idPrefix}-x-ticks`}>
            {timeTicks.map((tick, index) => (
              <text
                key={`x-${tick.x}-${index}`}
                x={roundCoord(tick.x)}
                y={plotBottom + 17}
                textAnchor={tick.anchor}
                fontSize={10}
                fill="currentColor"
                fillOpacity={0.7}
                data-testid={`${idPrefix}-x-tick`}
              >
                {tick.label}
              </text>
            ))}
          </g>
        </>
      )}
    </svg>
  );
}
