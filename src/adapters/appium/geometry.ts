import type { Affine2D, FramePath } from '../../contracts/types.js';
import type { CaptureSpace, CoordinateModel } from '../../contracts/raw.js';
import { jcs, sha256 } from '../../core/canonical.js';

/**
 * Coordinate-space derivation for the iOS Appium/WDA adapter.
 *
 * WDA/XCUITest reports element bounds and accepts W3C Actions coordinates in
 * screen points, while `GET /screenshot` returns the native framebuffer in
 * pixels (Retina scale). The adapter therefore derives an explicit capture
 * space from the actual image size and the window rect:
 *
 * - image == window rect      -> `wda.screen_point`, capture_to_action = window translation (identity at 0,0)
 * - image == uniform scale * window -> `wda.screenshot_px`, capture_to_action = 1/scale (+ window origin)
 * - aspect/scale mismatch or missing window -> no action space (COORDINATE_UNAVAILABLE), never guessed
 *
 * Structure bounds are converted into this capture space before they leave
 * the adapter, so Redactor masks sensitive rects in image pixels correctly.
 */

export const WDA_SCREEN_POINT_SPACE = 'wda.screen_point';
export const WDA_SCREENSHOT_PX_SPACE = 'wda.screenshot_px';
export const WDA_POINTER_SPACE = 'wda.pointer';
export const WDA_LOCAL_SPACE = 'wda.local';

export type WdaRotation = 0 | 90 | 180 | 270;
export type WdaSpaceId = typeof WDA_SCREEN_POINT_SPACE | typeof WDA_SCREENSHOT_PX_SPACE;

export interface WdaWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WdaSize {
  width: number;
  height: number;
}

export interface WdaCaptureGeometry {
  space_id: WdaSpaceId;
  width: number;
  height: number;
  device_pixel_ratio: number;
  rotation: WdaRotation;
  /** Window rect in screen points, or null when it could not be determined. */
  window: WdaWindowRect | null;
  /** Actual screenshot pixel dimensions, or null before any screenshot was seen. */
  pixels: WdaSize | null;
  /** Capture px per screen point (1 when the capture space is screen points). */
  scale_x: number;
  scale_y: number;
  /** Capture space -> W3C Actions screen points; null when no unique mapping exists. */
  action_affine: Affine2D | null;
  action_bounds: WdaSize | null;
  /** True only when a capture point can be mapped deterministically into W3C Actions coordinates. */
  usable: boolean;
}

/** Round coordinate math so floating noise never leaks into digests or request bodies. */
export function roundGeometryNumber(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Map the WebDriver `/orientation` string onto the design's rotation enumerations. */
export function rotationFromOrientation(value: unknown): WdaRotation | null {
  if (typeof value !== 'string') return null;
  switch (value.trim().toUpperCase()) {
    case 'PORTRAIT':
    case 'PORTRAIT_UP':
      return 0;
    case 'LANDSCAPE':
    case 'LANDSCAPE_LEFT':
      return 90;
    case 'PORTRAIT_UPSIDEDOWN':
    case 'PORTRAIT_DOWN':
      return 180;
    case 'LANDSCAPE_RIGHT':
      return 270;
    default:
      return null;
  }
}

/** Validate and normalize a `/window/rect` value (screen points). */
export function normalizeWdaWindowRect(value: unknown): WdaWindowRect | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const width = record.width;
  const height = record.height;
  const x = record.x === undefined ? 0 : record.x;
  const y = record.y === undefined ? 0 : record.y;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    x: roundGeometryNumber(x, 2),
    y: roundGeometryNumber(y, 2),
    width: roundGeometryNumber(width, 2),
    height: roundGeometryNumber(height, 2),
  };
}

/**
 * Derive the capture geometry from what is actually known. Missing or
 * inconsistent inputs degrade to an unavailable action space rather than a guess.
 */
export function deriveWdaGeometry(input: {
  window: WdaWindowRect | null;
  rotation: WdaRotation;
  pixels: WdaSize | null;
}): WdaCaptureGeometry {
  const rotation = input.rotation;
  const window = normalizeWdaWindowRect(input.window);
  const pixels =
    input.pixels !== null &&
    Number.isFinite(input.pixels.width) &&
    Number.isFinite(input.pixels.height) &&
    input.pixels.width > 0 &&
    input.pixels.height > 0
      ? { width: Math.round(input.pixels.width), height: Math.round(input.pixels.height) }
      : null;

  if (window !== null && pixels !== null) {
    const sx = pixels.width / window.width;
    const sy = pixels.height / window.height;
    const exact = pixels.width === window.width && pixels.height === window.height;
    if (exact) {
      // The screenshot and XCUITest bounds already share one point space: identity mapping.
      return {
        space_id: WDA_SCREEN_POINT_SPACE,
        width: pixels.width,
        height: pixels.height,
        device_pixel_ratio: 1,
        rotation,
        window,
        pixels,
        scale_x: 1,
        scale_y: 1,
        action_affine: { a: 1, b: 0, c: 0, d: 1, e: window.x, f: window.y },
        action_bounds: { width: window.width, height: window.height },
        usable: true,
      };
    }
    const uniform = Math.abs(sx - sy) <= 0.02 * Math.max(sx, sy);
    if (uniform) {
      // Retina-scale or resized screenshot: capture in pixels, act in points via exact inverse scale.
      return {
        space_id: WDA_SCREENSHOT_PX_SPACE,
        width: pixels.width,
        height: pixels.height,
        device_pixel_ratio: roundGeometryNumber(sx),
        rotation,
        window,
        pixels,
        scale_x: sx,
        scale_y: sy,
        action_affine: {
          a: 1 / sx,
          b: 0,
          c: 0,
          d: 1 / sy,
          e: window.x,
          f: window.y,
        },
        action_bounds: { width: window.width, height: window.height },
        usable: true,
      };
    }
    // Non-uniform mismatch: bounds can still be placed in the image for redaction but
    // there is no trustworthy way to derive W3C pointer coordinates.
    return {
      space_id: WDA_SCREENSHOT_PX_SPACE,
      width: pixels.width,
      height: pixels.height,
      device_pixel_ratio: roundGeometryNumber(sx),
      rotation,
      window,
      pixels,
      scale_x: sx,
      scale_y: sy,
      action_affine: null,
      action_bounds: null,
      usable: false,
    };
  }

  if (window !== null) {
    // No screenshot seen yet: points are the only known space; structure + actions are 1:1 in points.
    return {
      space_id: WDA_SCREEN_POINT_SPACE,
      width: window.width,
      height: window.height,
      device_pixel_ratio: 1,
      rotation,
      window,
      pixels: null,
      scale_x: 1,
      scale_y: 1,
      action_affine: { a: 1, b: 0, c: 0, d: 1, e: window.x, f: window.y },
      action_bounds: { width: window.width, height: window.height },
      usable: true,
    };
  }

  return {
    // Neither window nor pixels known: explicitly unavailable, never a placeholder size.
    space_id: WDA_SCREEN_POINT_SPACE,
    width: 0,
    height: 0,
    device_pixel_ratio: 1,
    rotation,
    window: null,
    pixels,
    scale_x: 1,
    scale_y: 1,
    action_affine: null,
    action_bounds: null,
    usable: false,
  };
}

/**
 * Geometry digest covering every value that affects capture<->action mapping:
 * space id, capture size, scale, rotation and window rect. Any change retires
 * old refs (core compares only this digest).
 */
export function wdaGeometryDigest(geometry: WdaCaptureGeometry): string {
  return sha256(
    jcs({
      space: geometry.space_id,
      width: geometry.width,
      height: geometry.height,
      rotation: geometry.rotation,
      scale_x: roundGeometryNumber(geometry.scale_x, 6),
      scale_y: roundGeometryNumber(geometry.scale_y, 6),
      dpr: roundGeometryNumber(geometry.device_pixel_ratio, 6),
      window: geometry.window,
      bounds: geometry.action_bounds,
      usable: geometry.usable,
    }),
  );
}

/** Build the public CoordinateModel for one frame path (always `['main']` for WDA). */
export function buildWdaCoordinateModel(args: {
  epoch: string;
  framePath: FramePath;
  geometry: WdaCaptureGeometry;
}): CoordinateModel {
  const { epoch, framePath, geometry } = args;
  const geometryDigest = wdaGeometryDigest(geometry);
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
      name: 'wda.pointer',
      space_id: WDA_POINTER_SPACE,
      capture_to_action: geometry.action_affine,
      bounds: geometry.action_bounds,
    });
  }
  return {
    model_id: `ios-cm-${geometryDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`,
    epoch,
    frame_path: [...framePath],
    capture_space: captureSpace,
    local_space: { space_id: geometry.space_id, unit: 'px', frame_path: [...framePath] },
    local_to_capture: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    capture_to_local: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    action_spaces: actionSpaces,
    geometry_digest: geometryDigest,
  };
}

/** Apply an affine matrix in the design's convention: x' = a*x + c*y + e, y' = b*x + d*y + f. */
export function applyWdaAffine(matrix: Affine2D, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.e,
    y: matrix.b * point.x + matrix.d * point.y + matrix.f,
  };
}

/**
 * Map a capture-space point into W3C Actions viewport coordinates.
 * Returns null when no action space exists or the mapped point escapes the window.
 */
export function mapWdaCapturePointToAction(
  geometry: WdaCaptureGeometry,
  point: { x: number; y: number },
): { x: number; y: number } | null {
  if (!geometry.usable || geometry.action_affine === null || geometry.action_bounds === null) return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const mapped = applyWdaAffine(geometry.action_affine, point);
  if (!Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) return null;
  const bounds = geometry.action_bounds;
  if (mapped.x < 0 || mapped.y < 0 || mapped.x > bounds.width || mapped.y > bounds.height) return null;
  return { x: roundGeometryNumber(mapped.x, 2), y: roundGeometryNumber(mapped.y, 2) };
}

/** Round 2 decimals for capture-space rect values emitted in RawStructure. */
export function roundWdaRectValue(value: number): number {
  return roundGeometryNumber(value, 2);
}
