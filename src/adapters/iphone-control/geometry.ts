import type { Affine2D, FramePath } from '../../contracts/types.js';
import type { CaptureSpace, CoordinateModel } from '../../contracts/raw.js';
import { jcs, sha256 } from '../../core/canonical.js';

/**
 * iphone-control 的坐标几何。
 *
 * iphone_screenshot 返回按 point 尺寸缩放的 JPEG，iphone_list_elements/tap/swipe
 * 使用的也都是全屏 point 坐标。适配器以实际解码后的截图尺寸作为 capture space，
 * 通过结构化几何中的 point_width/point_height 推导 point↔capture 比例，
 * 结构 bounds 与动作坐标都必须经过该映射，绝不假定 Retina 倍率固定。
 */
export const IPHONE_CONTROL_CAPTURE_SPACE = 'iphone.screenshot_points';
export const IPHONE_CONTROL_LOCAL_SPACE = 'iphone.local';
export const IPHONE_CONTROL_POINT_SPACE = 'iphone.points';

export interface IphoneSize {
  width: number;
  height: number;
}

export interface IphoneCaptureGeometry {
  space_id: typeof IPHONE_CONTROL_CAPTURE_SPACE;
  width: number;
  height: number;
  point_width: number;
  point_height: number;
  device_pixel_ratio: number;
  rotation: 0;
  scale_x: number;
  scale_y: number;
  action_affine: Affine2D | null;
  action_bounds: IphoneSize | null;
  usable: boolean;
}

export function roundIphoneGeometryNumber(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function positiveFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 从截图实际像素尺寸和 screenshot structuredContent 推导几何。
 * structuredContent 缺省或字段不完整时，按 iphone-control 文档约定采用
 * “截图像素即 point”的等价映射；任何非均匀比例只保留 capture-space bounds，
 * 不生成动作空间（宁可 COORDINATE_UNAVAILABLE 也不猜测坐标）。
 */
export function deriveIphoneGeometry(input: {
  pixels: IphoneSize;
  structured?: Record<string, unknown> | null;
}): IphoneCaptureGeometry {
  const width = Math.round(input.pixels.width);
  const height = Math.round(input.pixels.height);
  const structured = input.structured ?? {};
  const pointWidth = positiveFinite(structured.point_width) ?? positiveFinite(structured.width) ?? width;
  const pointHeight = positiveFinite(structured.point_height) ?? positiveFinite(structured.height) ?? height;
  const scaleX = width / pointWidth;
  const scaleY = height / pointHeight;
  const uniform =
    Number.isFinite(scaleX) &&
    Number.isFinite(scaleY) &&
    scaleX > 0 &&
    scaleY > 0 &&
    Math.abs(scaleX - scaleY) <= 0.02 * Math.max(scaleX, scaleY);
  if (!uniform) {
    return {
      space_id: IPHONE_CONTROL_CAPTURE_SPACE,
      width,
      height,
      point_width: roundIphoneGeometryNumber(pointWidth),
      point_height: roundIphoneGeometryNumber(pointHeight),
      device_pixel_ratio: roundIphoneGeometryNumber(scaleX),
      rotation: 0,
      scale_x: scaleX,
      scale_y: scaleY,
      action_affine: null,
      action_bounds: null,
      usable: false,
    };
  }
  return {
    space_id: IPHONE_CONTROL_CAPTURE_SPACE,
    width,
    height,
    point_width: roundIphoneGeometryNumber(pointWidth),
    point_height: roundIphoneGeometryNumber(pointHeight),
    device_pixel_ratio: roundIphoneGeometryNumber(scaleX),
    rotation: 0,
    scale_x: scaleX,
    scale_y: scaleY,
    action_affine: {
      a: 1 / scaleX,
      b: 0,
      c: 0,
      d: 1 / scaleY,
      e: 0,
      f: 0,
    },
    action_bounds: {
      width: roundIphoneGeometryNumber(pointWidth),
      height: roundIphoneGeometryNumber(pointHeight),
    },
    usable: true,
  };
}

/** geometry digest 覆盖所有影响 capture<->point 映射的字段，几何变化会淘汰旧 ref。 */
export function iphoneGeometryDigest(geometry: IphoneCaptureGeometry): string {
  return sha256(
    jcs({
      space: geometry.space_id,
      width: geometry.width,
      height: geometry.height,
      point_width: geometry.point_width,
      point_height: geometry.point_height,
      rotation: geometry.rotation,
      scale_x: roundIphoneGeometryNumber(geometry.scale_x, 6),
      scale_y: roundIphoneGeometryNumber(geometry.scale_y, 6),
      dpr: roundIphoneGeometryNumber(geometry.device_pixel_ratio, 6),
      bounds: geometry.action_bounds,
      usable: geometry.usable,
    }),
  );
}

export function buildIphoneCoordinateModel(args: {
  epoch: string;
  framePath: FramePath;
  geometry: IphoneCaptureGeometry;
}): CoordinateModel {
  const { epoch, framePath, geometry } = args;
  const geometryDigest = iphoneGeometryDigest(geometry);
  const captureSpace: CaptureSpace = {
    space_id: geometry.space_id,
    unit: 'px',
    origin: 'top_left',
    width: geometry.width,
    height: geometry.height,
    device_pixel_ratio: geometry.device_pixel_ratio,
    rotation: geometry.rotation,
    epoch,
    geometry_digest: geometryDigest,
  };
  const actionSpaces: CoordinateModel['action_spaces'] = [];
  if (geometry.usable && geometry.action_affine !== null && geometry.action_bounds !== null) {
    actionSpaces.push({
      name: IPHONE_CONTROL_POINT_SPACE,
      space_id: IPHONE_CONTROL_POINT_SPACE,
      capture_to_action: geometry.action_affine,
      bounds: geometry.action_bounds,
    });
  }
  return {
    model_id: `iphone-cm-${geometryDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
    epoch,
    frame_path: [...framePath],
    capture_space: captureSpace,
    local_space: { space_id: IPHONE_CONTROL_LOCAL_SPACE, unit: 'px', frame_path: [...framePath] },
    local_to_capture: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    capture_to_local: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    action_spaces: actionSpaces,
    geometry_digest: geometryDigest,
  };
}

export function applyIphoneAffine(
  matrix: Affine2D,
  point: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.e,
    y: matrix.b * point.x + matrix.d * point.y + matrix.f,
  };
}

/** 将 capture 像素点映射回 iphone-control 的全屏 point 坐标。 */
export function mapIphoneCapturePointToPoint(
  geometry: IphoneCaptureGeometry,
  point: { x: number; y: number },
): { x: number; y: number } | null {
  if (!geometry.usable || geometry.action_affine === null || geometry.action_bounds === null) return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  if (point.x < 0 || point.y < 0 || point.x >= geometry.width || point.y >= geometry.height) return null;
  const mapped = applyIphoneAffine(geometry.action_affine, point);
  if (!Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) return null;
  const bounds = geometry.action_bounds;
  if (mapped.x < 0 || mapped.y < 0 || mapped.x > bounds.width || mapped.y > bounds.height) return null;
  return {
    x: roundIphoneGeometryNumber(mapped.x, 2),
    y: roundIphoneGeometryNumber(mapped.y, 2),
  };
}

/** 结构 bounds 从 point 空间映射到 capture 像素空间，并裁剪到屏幕范围。 */
export function mapIphonePointRectToCapture(
  geometry: IphoneCaptureGeometry,
  rect: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
  const x = rect.x * geometry.scale_x;
  const y = rect.y * geometry.scale_y;
  const w = rect.w * geometry.scale_x;
  const h = rect.h * geometry.scale_y;
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(geometry.width, x + w);
  const y1 = Math.min(geometry.height, y + h);
  return {
    x: roundIphoneGeometryNumber(x0, 2),
    y: roundIphoneGeometryNumber(y0, 2),
    w: roundIphoneGeometryNumber(Math.max(0, x1 - x0), 2),
    h: roundIphoneGeometryNumber(Math.max(0, y1 - y0), 2),
  };
}

/** 从 point 中心点与宽高得到 point 空间的 rect（左上角布局）。 */
export function iphoneElementRect(el: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  return {
    x: el.x - el.width / 2,
    y: el.y - el.height / 2,
    w: el.width,
    h: el.height,
  };
}
