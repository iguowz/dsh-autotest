/**
 * 人工化输入辅助：为元素点击选择范围内的随机落点、为滑动生成带自然弧度与轻微
 * 抖动的折线路径。随机量可由动作标识做确定性种子，保证同一命令重试行为一致、
 * 测试可复现；种子缺省时每次使用新的随机源。
 */

export interface HumanPoint {
  x: number;
  y: number;
}

export interface HumanBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HumanScreen {
  width: number;
  height: number;
}

let fallbackCounter = 0;

/** 未提供动作种子时按进程内调用序号区分，避免依赖受限的全局随机源。 */
function fallbackSeed(): string {
  fallbackCounter += 1;
  return `humanize-fallback-${fallbackCounter}`;
}

/** FNV-1a 32-bit 哈希：把动作标识稳定映射为 PRNG 种子。 */
function hashSeed(seed: string): number {
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** mulberry32 确定性伪随机数生成器，返回 [0,1) 的浮点数。 */
export function actionRandom(seed: string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** 统一动作种子：同一动作/目标重试生成相同的人工化轨迹。 */
export function humanizeSeed(cmdId: string, action: string, targetKey = ''): string {
  return `${cmdId}|${action}|${targetKey}|humanize-v1`;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * 在元素 bounds 内选择随机点击点：
 * - 留出约 18% 且最多 8px 的内边距，避免点在控件边缘导致误触/命中相邻控件；
 * - 返回整数像素坐标并尽量保持在屏幕范围内；
 * - 极小控件（宽/高过小）退化为中心点，绝不产生越界坐标。
 */
export function humanizeClickPoint(
  bounds: HumanBounds,
  options: { seed?: string; screen?: HumanScreen } = {},
): HumanPoint {
  const left = bounds.x;
  const top = bounds.y;
  const width = bounds.w;
  const height = bounds.h;
  const center = {
    x: Math.floor(left + width / 2),
    y: Math.floor(top + height / 2),
  };
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return center;
  }
  const random = actionRandom(options.seed ?? fallbackSeed());
  const marginX = Math.max(0, Math.min(8, Math.floor(width * 0.18), Math.floor((width - 1) / 2)));
  const marginY = Math.max(0, Math.min(8, Math.floor(height * 0.18), Math.floor((height - 1) / 2)));
  const minX = Math.ceil(left + marginX);
  const maxX = Math.floor(left + width - 1 - marginX);
  const minY = Math.ceil(top + marginY);
  const maxY = Math.floor(top + height - 1 - marginY);
  let x = maxX >= minX ? clampInt(minX + random() * (maxX - minX + 1), minX, maxX) : center.x;
  let y = maxY >= minY ? clampInt(minY + random() * (maxY - minY + 1), minY, maxY) : center.y;
  if (options.screen !== undefined) {
    const maxScreenX = Math.max(0, options.screen.width - 1);
    const maxScreenY = Math.max(0, options.screen.height - 1);
    const clampedX = clampInt(x, 0, maxScreenX);
    const clampedY = clampInt(y, 0, maxScreenY);
    // 夹紧后若离开了元素范围，宁可使用夹紧后的中心，确保落点仍在控件与屏幕内。
    const inside =
      clampedX >= Math.floor(left) &&
      clampedX <= Math.floor(left + width - 1) &&
      clampedY >= Math.floor(top) &&
      clampedY <= Math.floor(top + height - 1);
    if (inside) {
      x = clampedX;
      y = clampedY;
    } else {
      x = clampInt(center.x, 0, maxScreenX);
      y = clampInt(center.y, 0, maxScreenY);
    }
  }
  return { x, y };
}

function clampPoint(point: HumanPoint, screen: HumanScreen | undefined): HumanPoint {
  if (screen === undefined) return point;
  return {
    x: Math.min(Math.max(0, point.x), Math.max(0, screen.width - 1)),
    y: Math.min(Math.max(0, point.y), Math.max(0, screen.height - 1)),
  };
}

export interface HumanSwipeOptions {
  seed?: string;
  screen?: HumanScreen;
  minSegments?: number;
  maxSegments?: number;
  /** 显式指定分段数（点数 = segments + 1）；未指定时按距离与默认密度计算。 */
  segments?: number;
}

/**
 * 计算滑动的默认分段数：提高采样密度让轨迹与证据叠加更细腻，同时限制上限
 * 以兼顾各通道单次手势的点数成本。
 */
export function humanizeSwipeSegmentCount(
  from: HumanPoint,
  to: HumanPoint,
  options: HumanSwipeOptions = {},
): number {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (!Number.isFinite(distance) || distance < 2) return 1;
  const minSegments = Math.max(2, options.minSegments ?? 10);
  const maxSegments = Math.max(minSegments, options.maxSegments ?? 24);
  return Math.max(minSegments, Math.min(maxSegments, Math.round(distance / 120) + minSegments));
}

/**
 * 生成带弧度与轻微抖动的滑动路径（首尾严格等于调用方给定的 from/to）：
 * 三次贝塞尔曲线 + 沿法线的横向轻微抖动，模拟手指滑动时不可避免的弯曲与偏差；
 * 中间点按屏幕范围夹紧，避免越界；距离过短时退化为首尾两点。
 */
export function humanizeSwipePath(
  from: HumanPoint,
  to: HumanPoint,
  options: HumanSwipeOptions = {},
): HumanPoint[] {
  const start = { x: from.x, y: from.y };
  const end = { x: to.x, y: to.y };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  if (!Number.isFinite(distance) || distance < 2) return [start, end];
  const random = actionRandom(options.seed ?? fallbackSeed());
  const segments =
    options.segments !== undefined
      ? Math.max(1, Math.floor(options.segments))
      : humanizeSwipeSegmentCount(from, to, options);
  const nx = -dy / distance;
  const ny = dx / distance;
  // 弧线朝移动方向的随机一侧弯曲；幅度随滑动距离增大但限制在 4..40px。
  const bendSign = random() < 0.5 ? -1 : 1;
  const bend = bendSign * Math.min(40, Math.max(4, distance * (0.025 + random() * 0.045)));
  const skew = (random() - 0.5) * 0.3;
  const control1 = {
    x: start.x + dx * (0.32 + skew) + nx * bend,
    y: start.y + dy * (0.32 + skew) + ny * bend,
  };
  const control2 = {
    x: start.x + dx * (0.68 + skew) + nx * bend * (0.55 + random() * 0.25),
    y: start.y + dy * (0.68 + skew) + ny * bend * (0.55 + random() * 0.25),
  };
  const cubic = (t: number): HumanPoint => {
    const u = 1 - t;
    return {
      x: u * u * u * start.x + 3 * u * u * t * control1.x + 3 * u * t * t * control2.x + t * t * t * end.x,
      y: u * u * u * start.y + 3 * u * u * t * control1.y + 3 * u * t * t * control2.y + t * t * t * end.y,
    };
  };
  const jitterAmplitude = Math.min(1.5, distance * 0.003);
  const points: HumanPoint[] = [start];
  for (let index = 1; index < segments; index += 1) {
    const t = index / segments;
    const point = cubic(t);
    // 中段抖动最明显、首尾收敛到 0，避免起止点漂移出用户指定的滑动范围。
    const envelope = Math.sin(Math.PI * t);
    const jitter = (random() - 0.5) * 2 * jitterAmplitude * envelope;
    points.push(clampPoint({ x: point.x + nx * jitter, y: point.y + ny * jitter }, options.screen));
  }
  points.push(end);
  return points;
}

export interface U2SwipePlan {
  segments: number;
  segmentSteps: number;
  estimated_ms: number;
}

/**
 * AndroidX UiDevice.swipe(points, segmentSteps) 的真机实测耗时模型：
 * - segmentSteps=1 走设备端快速路径，约 85~105ms，几乎不随点数增长；
 * - segmentSteps>=2 时每步（含 5ms 固定间隔与事件注入开销）实际约 12~16ms，
 *   且随分段数线性增长（旧实现按 5ms/步估算，300ms 手势会被拉长到 1s 以上）。
 */
function estimateU2SwipeMs(segments: number, steps: number): number {
  if (steps <= 1) return 90;
  const perMove = steps === 2 ? 12 : 16;
  return 40 + segments * steps * perMove;
}

/** 固定分段数时，选择使估计耗时最接近 durationMs 的每段步数。 */
function pickU2StepsFor(durationMs: number, segments: number): { steps: number; estimated_ms: number } {
  const target = Math.max(0, durationMs);
  let bestSteps = 1;
  let bestEstimate = estimateU2SwipeMs(segments, 1);
  let bestDiff = Math.abs(bestEstimate - target);
  // 步数上限做到估计耗时已明显超过目标即可；步数 1 与 >=2 两档分别估算。
  const maxSteps = Math.max(2, Math.ceil((target + 120) / (16 * segments)) + 4);
  for (let steps = 2; steps <= maxSteps; steps += 1) {
    const estimate = estimateU2SwipeMs(segments, steps);
    const diff = Math.abs(estimate - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestSteps = steps;
      bestEstimate = estimate;
    }
  }
  return { steps: bestSteps, estimated_ms: bestEstimate };
}

/**
 * 为 u2 多点滑动选择（分段数, 每段步数）：在估计时长处于目标容差内的方案里
 * 优先更多实际派发点，否则退回耗时最接近的方案，避免增加点数导致总时长失真。
 */
export function planU2Swipe(durationMs: number, maxSegments: number): U2SwipePlan {
  const target = Math.max(0, durationMs);
  const upper = Math.max(1, Math.min(64, Math.floor(maxSegments)));
  const lower = Math.min(upper, 4);
  const tolerance = Math.max(40, target * 0.2);
  let bestWithin: (U2SwipePlan & { diff: number }) | null = null;
  let bestAny: (U2SwipePlan & { diff: number }) | null = null;
  for (let segments = lower; segments <= upper; segments += 1) {
    const picked = pickU2StepsFor(target, segments);
    const diff = Math.abs(picked.estimated_ms - target);
    const candidate = {
      segments,
      segmentSteps: picked.steps,
      estimated_ms: picked.estimated_ms,
      diff,
    };
    if (diff <= tolerance) {
      if (
        bestWithin === null ||
        candidate.segments > bestWithin.segments ||
        (candidate.segments === bestWithin.segments && diff < bestWithin.diff)
      ) {
        bestWithin = candidate;
      }
    }
    if (
      bestAny === null ||
      diff < bestAny.diff ||
      (diff === bestAny.diff && candidate.segments > bestAny.segments)
    ) {
      bestAny = candidate;
    }
  }
  const chosen = bestWithin ?? bestAny!;
  return {
    segments: chosen.segments,
    segmentSteps: chosen.segmentSteps,
    estimated_ms: chosen.estimated_ms,
  };
}

/** u2 `swipePoints(points, segmentSteps)` 在固定点数下选择最接近目标时长的步数。 */
export function u2SwipeSegmentSteps(durationMs: number, pointCount: number): number {
  const segments = Math.max(1, Math.floor(pointCount) - 1);
  return pickU2StepsFor(Math.max(0, durationMs), segments).steps;
}
