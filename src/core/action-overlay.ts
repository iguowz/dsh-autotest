import type { ActionName, ActionOverlay, ActionOverlayPoint, ResolvedTarget } from '../contracts/types.js';
import type { StaticFrameRecord } from './element-resolver.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positiveNumber(value: unknown): value is number {
  return finiteNumber(value) && value > 0 && value <= 100_000;
}

function roundCoordinate(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 校验并归一化落盘/读取的叠加几何；任何越界或畸形值都拒绝，不猜测坐标。 */
function pointInBounds(value: unknown, width: number, height: number): ActionOverlayPoint | null {
  if (!isRecord(value) || !finiteNumber(value.x) || !finiteNumber(value.y)) return null;
  if (value.x < 0 || value.y < 0 || value.x > width || value.y > height) return null;
  return { x: roundCoordinate(value.x), y: roundCoordinate(value.y) };
}

export function parseActionOverlay(value: unknown): ActionOverlay | null {
  if (!isRecord(value) || value.schema_version !== 1 || value.coordinate_space !== 'image_px') {
    return null;
  }
  if (value.action !== 'click' && value.action !== 'swipe') return null;
  const width = value.image_width;
  const height = value.image_height;
  if (!positiveNumber(width) || !positiveNumber(height)) return null;
  if (value.action === 'click') {
    // click 只接受合法点及 1/2 次点击；多击叠加由界面显示 ×count，不改变落点。
    const click = pointInBounds(value.click, width, height);
    if (click === null) return null;
    const countValue = isRecord(value.click) ? value.click.count : undefined;
    if (
      countValue !== undefined &&
      (typeof countValue !== 'number' || !Number.isInteger(countValue) || countValue < 1 || countValue > 2)
    ) {
      return null;
    }
    return {
      schema_version: 1,
      action: 'click',
      coordinate_space: 'image_px',
      image_width: width,
      image_height: height,
      click: { ...click, ...(countValue !== undefined ? { count: countValue } : {}) },
    };
  }
  // swipe 保留起止点与可选时长；路径越出截图范围属于不可信元数据。
  const swipe = isRecord(value.swipe) ? value.swipe : null;
  if (swipe === null) return null;
  const from = pointInBounds(swipe.from, width, height);
  const to = pointInBounds(swipe.to, width, height);
  if (from === null || to === null) return null;
  const duration = swipe.duration_ms;
  if (
    duration !== undefined &&
    (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 50 || duration > 5000)
  ) {
    return null;
  }
  // 实际轨迹点可选（兼容旧数据）：若提供必须是 2..64 个合法点，任一点越界
  // 或畸形都整条拒绝，避免把不可信几何画到证据截图上。
  let points: ActionOverlayPoint[] | undefined;
  if (swipe.points !== undefined) {
    if (!Array.isArray(swipe.points) || swipe.points.length < 2 || swipe.points.length > 64) {
      return null;
    }
    points = [];
    for (const rawPoint of swipe.points) {
      const point = pointInBounds(rawPoint, width, height);
      if (point === null) return null;
      points.push(point);
    }
  }
  return {
    schema_version: 1,
    action: 'swipe',
    coordinate_space: 'image_px',
    image_width: width,
    image_height: height,
    swipe: {
      from,
      to,
      ...(duration !== undefined ? { duration_ms: duration } : {}),
      ...(points !== undefined ? { points } : {}),
    },
  };
}

function scalePoint(
  x: number,
  y: number,
  captureWidth: number,
  captureHeight: number,
  imageWidth: number,
  imageHeight: number,
): ActionOverlayPoint | null {
  if (x < 0 || y < 0 || x > captureWidth || y > captureHeight) return null;
  // 先换算到实际发布的截图像素空间（部分通道会把截图缩放为安全尺寸），
  // 浏览器叠层因此可以直接使用 image_width/image_height 的 viewBox。
  const mappedX = Math.min(imageWidth, Math.max(0, (x * imageWidth) / captureWidth));
  const mappedY = Math.min(imageHeight, Math.max(0, (y * imageHeight) / captureHeight));
  return { x: roundCoordinate(mappedX), y: roundCoordinate(mappedY) };
}

/**
 * Build the safe click/swipe overlay from the resolved pre-action frame. The
 * geometry is derived from the same capture-space bounds the action resolver
 * used, then mapped to the stored evidence screenshot's pixel dimensions.
 */
export function actionOverlayFor(input: {
  action: ActionName;
  params: Record<string, unknown>;
  resolved: ResolvedTarget | null;
  frame: StaticFrameRecord | null;
  /** 适配器实际派发的滑动轨迹（捕获空间坐标，含首尾）。 */
  swipePath?: Array<{ x: number; y: number }>;
}): ActionOverlay | undefined {
  if (input.action !== 'click' && input.action !== 'swipe') return undefined;
  const frame = input.frame;
  if (frame === null) return undefined;
  const capture = frame.coordinateModel?.capture_space;
  if (capture === undefined || !positiveNumber(capture.width) || !positiveNumber(capture.height)) {
    return undefined;
  }
  const imageWidth = positiveNumber(frame.imageWidth) ? frame.imageWidth : capture.width;
  const imageHeight = positiveNumber(frame.imageHeight) ? frame.imageHeight : capture.height;
  const base = {
    schema_version: 1 as const,
    action: input.action,
    coordinate_space: 'image_px' as const,
    image_width: imageWidth,
    image_height: imageHeight,
  };
  if (input.action === 'click') {
    const resolved = input.resolved;
    let point: ActionOverlayPoint | null = null;
    if (
      resolved?.kind === 'point' &&
      resolved.locator?.type === 'point' &&
      finiteNumber(resolved.locator.x) &&
      finiteNumber(resolved.locator.y)
    ) {
      // 坐标点击直接使用用户给出的 capture_px 坐标。
      point = scalePoint(
        resolved.locator.x,
        resolved.locator.y,
        capture.width,
        capture.height,
        imageWidth,
        imageHeight,
      );
    } else if (resolved?.kind === 'element' && resolved.bounds_capture !== undefined) {
      // 元素点击以操作前帧中目标中心的投影作为标记位置；这与 ADB 适配器
      // 取 bounds 中心一致，并避免把元素 ID/文本写入证据元数据。
      const bounds = resolved.bounds_capture;
      if (![bounds.x, bounds.y, bounds.w, bounds.h].every(finiteNumber)) return undefined;
      point = scalePoint(
        bounds.x + bounds.w / 2,
        bounds.y + bounds.h / 2,
        capture.width,
        capture.height,
        imageWidth,
        imageHeight,
      );
    }
    if (point === null) return undefined;
    const count = input.params.count === 2 ? 2 : 1;
    return {
      ...base,
      click: { ...point, ...(count > 1 ? { count } : {}) },
    };
  }
  const fromRaw = isRecord(input.params.from) ? input.params.from : null;
  const toRaw = isRecord(input.params.to) ? input.params.to : null;
  if (fromRaw === null || toRaw === null) return undefined;
  if (
    !finiteNumber(fromRaw.x) ||
    !finiteNumber(fromRaw.y) ||
    !finiteNumber(toRaw.x) ||
    !finiteNumber(toRaw.y)
  ) {
    return undefined;
  }
  let from = scalePoint(fromRaw.x, fromRaw.y, capture.width, capture.height, imageWidth, imageHeight);
  let to = scalePoint(toRaw.x, toRaw.y, capture.width, capture.height, imageWidth, imageHeight);
  if (from === null || to === null) return undefined;
  // 若适配器回传了真实手势轨迹，逐点映射到截图空间并替换直线端点；轨迹畸形
  // 或越界时保留起止点直线，保证旧叠加能力不受影响。
  let points: ActionOverlayPoint[] | undefined;
  const rawPath = input.swipePath;
  if (Array.isArray(rawPath) && rawPath.length >= 2 && rawPath.length <= 64) {
    const mapped: ActionOverlayPoint[] = [];
    let valid = true;
    for (const point of rawPath) {
      if (!isRecord(point) || !finiteNumber(point.x) || !finiteNumber(point.y)) {
        valid = false;
        break;
      }
      const mappedPoint = scalePoint(
        point.x,
        point.y,
        capture.width,
        capture.height,
        imageWidth,
        imageHeight,
      );
      if (mappedPoint === null) {
        valid = false;
        break;
      }
      mapped.push(mappedPoint);
    }
    if (valid && mapped.length >= 2) {
      points = mapped;
      from = mapped[0]!;
      to = mapped[mapped.length - 1]!;
    }
  }
  const duration = input.params.duration_ms;
  return {
    ...base,
    swipe: {
      from,
      to,
      ...(typeof duration === 'number' && Number.isInteger(duration) ? { duration_ms: duration } : {}),
      ...(points !== undefined ? { points } : {}),
    },
  };
}
