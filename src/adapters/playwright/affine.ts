import type { Affine2D, FramePath, Rect } from '../../contracts/types.js';
import type { CaptureSpace, CoordinateModel } from '../../contracts/raw.js';
import { sha256Jcs } from '../../core/canonical.js';

/**
 * Pure geometry helpers for the Playwright adapter (detailed design §4.9).
 *
 * Coordinate spaces:
 *   - frame-local CSS px (origin = frame document top-left)
 *   - top-level viewport CSS px (origin = main frame viewport top-left)
 *   - capture px (`pw.viewport_device_px`, origin = screenshot top-left)
 *
 * The affine convention follows the contracts: x' = a*x + c*y + e; y' = b*x + d*y + f.
 */

export const PW_CAPTURE_SPACE_ID = 'pw.viewport_device_px';
export const PW_MOUSE_SPACE_ID = 'pw.viewport_css';
export const PW_KEYBOARD_SPACE_ID = 'pw.keyboard';

export function identityAffine(): Affine2D {
  return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

export function translationAffine(x: number, y: number): Affine2D {
  return { a: 1, b: 0, c: 0, d: 1, e: x, f: y };
}

export function scaleAffine(sx: number, sy: number = sx): Affine2D {
  return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
}

export function isFiniteAffine(matrix: Affine2D): boolean {
  return (
    Number.isFinite(matrix.a) &&
    Number.isFinite(matrix.b) &&
    Number.isFinite(matrix.c) &&
    Number.isFinite(matrix.d) &&
    Number.isFinite(matrix.e) &&
    Number.isFinite(matrix.f)
  );
}

/**
 * Compose two affines as `outer(inner(point))`.
 * This ordering lets the caller build frame-local -> top-level CSS -> capture px in reading order.
 */
export function composeAffine(outer: Affine2D, inner: Affine2D): Affine2D {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    e: outer.a * inner.e + outer.c * inner.f + outer.e,
    f: outer.b * inner.e + outer.d * inner.f + outer.f,
  };
}

/** Return the inverse affine, or null when the linear part is singular/non-finite. */
export function invertAffine(matrix: Affine2D): Affine2D | null {
  if (!isFiniteAffine(matrix)) return null;
  const det = matrix.a * matrix.d - matrix.b * matrix.c;
  // A zero/tiny determinant cannot map points uniquely; refusing is safer than guessing a direction.
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  // Normalize -0 to 0 so serialized/inspected affines stay canonical.
  const clean = (value: number): number => (value === 0 ? 0 : value);
  const inverse: Affine2D = {
    a: clean(matrix.d / det),
    b: clean(-matrix.b / det),
    c: clean(-matrix.c / det),
    d: clean(matrix.a / det),
    e: clean((matrix.c * matrix.f - matrix.d * matrix.e) / det),
    f: clean((matrix.b * matrix.e - matrix.a * matrix.f) / det),
  };
  return isFiniteAffine(inverse) ? inverse : null;
}

export function applyAffine(matrix: Affine2D, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.e,
    y: matrix.b * point.x + matrix.d * point.y + matrix.f,
  };
}

/** Axis-aligned bounding box of a rect after a general affine transform. */
export function transformRect(rect: Rect, matrix: Affine2D): Rect {
  const corners = [
    applyAffine(matrix, { x: rect.x, y: rect.y }),
    applyAffine(matrix, { x: rect.x + rect.w, y: rect.y }),
    applyAffine(matrix, { x: rect.x, y: rect.y + rect.h }),
    applyAffine(matrix, { x: rect.x + rect.w, y: rect.y + rect.h }),
  ];
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export interface Size {
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface CaptureMetrics {
  ok: boolean;
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  dpr: number;
  /** `screenshot` means the ratio came from the actual PNG dimensions; `viewport` means DPR-derived. */
  source: 'screenshot' | 'viewport';
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Derive capture-space scale factors.
 *
 * When a screenshot is supplied its real pixel dimensions win: displays with fractional DPR
 * can round viewport*DPR by one pixel, and the image (not the nominal expectation) defines
 * the capture space. Without an image, the nominal viewport*DPR is used.
 */
export function deriveCaptureMetrics(viewport: Size, dpr: number, image?: Size | null): CaptureMetrics {
  const validViewport = finitePositive(viewport.width) && finitePositive(viewport.height);
  const validDpr = finitePositive(dpr);
  if (image != null) {
    const validImage = finitePositive(image.width) && finitePositive(image.height);
    // Only an image with a positive viewport and DPR can yield a unique CSS<->capture mapping.
    if (!validViewport || !validDpr || !validImage) {
      return {
        ok: false,
        width: 0,
        height: 0,
        scaleX: 0,
        scaleY: 0,
        dpr: validDpr ? dpr : 0,
        source: 'screenshot',
      };
    }
    return {
      ok: true,
      width: image.width,
      height: image.height,
      scaleX: image.width / viewport.width,
      scaleY: image.height / viewport.height,
      dpr,
      source: 'screenshot',
    };
  }
  if (!validViewport || !validDpr) {
    return {
      ok: false,
      width: 0,
      height: 0,
      scaleX: 0,
      scaleY: 0,
      dpr: validDpr ? dpr : 0,
      source: 'viewport',
    };
  }
  const width = Math.max(1, Math.round(viewport.width * dpr));
  const height = Math.max(1, Math.round(viewport.height * dpr));
  return {
    ok: true,
    width,
    height,
    scaleX: width / viewport.width,
    scaleY: height / viewport.height,
    dpr,
    source: 'viewport',
  };
}

export interface FrameGeometry {
  frame_path: FramePath;
  url: string;
  title?: string;
  name?: string;
  /** Accumulated top-level viewport CSS offset of this frame's document origin. */
  offset: Point2D;
  scroll: Point2D;
  viewport: Size;
  dpr: number;
}

export interface GeometryState {
  epoch: string;
  frames: FrameGeometry[];
  capture: CaptureMetrics;
}

export interface GeometryDigestInput {
  epoch: string;
  capture_space: {
    space_id: string;
    unit: 'px';
    origin: 'top_left';
    width: number;
    height: number;
    device_pixel_ratio: number;
    rotation: 0 | 90 | 180 | 270;
  };
  viewport: Size;
  scrolls: Array<{ frame_path: string[]; x: number; y: number }>;
  dpr: number;
  rotation: 0 | 90 | 180 | 270;
  window_size: Size;
  frame_path: string[];
  frame_offsets: Array<{ frame_path: string[]; x: number; y: number }>;
  transform_matrix: Affine2D;
}

/**
 * geometry_digest = sha256(JCS({epoch, capture_space, geometry:{...}})) from §4.9.
 * The capture dimensions and the frame-local transform are included so any change that
 * affects pixel mapping changes the digest.
 */
export function computeGeometryDigest(input: GeometryDigestInput): string {
  return sha256Jcs({
    epoch: input.epoch,
    capture_space: input.capture_space,
    geometry: {
      viewport: input.viewport,
      scrolls: input.scrolls,
      dpr: input.dpr,
      rotation: input.rotation,
      window_size: input.window_size,
      frame_path: input.frame_path,
      frame_offsets: input.frame_offsets,
      transform_matrix: input.transform_matrix,
    },
  });
}

/**
 * Build the CoordinateModel for one frame path.
 * Returns null when the frame path is unknown or the capture transform is not derivable.
 */
export function buildCoordinateModelForFrame(
  state: GeometryState,
  framePath: FramePath,
): CoordinateModel | null {
  if (!state.capture.ok) return null;
  const main = state.frames[0];
  if (!main || main.frame_path.length !== 1 || main.frame_path[0] !== 'main') return null;
  const target = state.frames.find((frame) => sameFramePath(frame.frame_path, framePath));
  if (!target) return null;
  const scaleX = state.capture.scaleX;
  const scaleY = state.capture.scaleY;
  if (!finitePositive(scaleX) || !finitePositive(scaleY)) return null;
  if (!Number.isFinite(target.offset.x) || !Number.isFinite(target.offset.y)) return null;

  // local CSS -> top-level CSS (+ iframe content offsets) -> capture px (scale).
  const localToCapture: Affine2D = {
    a: scaleX,
    b: 0,
    c: 0,
    d: scaleY,
    e: target.offset.x * scaleX,
    f: target.offset.y * scaleY,
  };
  const captureToLocal = invertAffine(localToCapture);
  if (!captureToLocal) return null;

  const framePathArray = [...framePath];
  const captureSpaceBase = {
    space_id: PW_CAPTURE_SPACE_ID,
    unit: 'px' as const,
    origin: 'top_left' as const,
    width: state.capture.width,
    height: state.capture.height,
    device_pixel_ratio: main.dpr,
    rotation: 0 as const,
  };
  const geometryDigest = computeGeometryDigest({
    epoch: state.epoch,
    capture_space: captureSpaceBase,
    viewport: { width: main.viewport.width, height: main.viewport.height },
    scrolls: state.frames.map((frame) => ({
      frame_path: [...frame.frame_path],
      x: frame.scroll.x,
      y: frame.scroll.y,
    })),
    dpr: main.dpr,
    rotation: 0,
    window_size: { width: main.viewport.width, height: main.viewport.height },
    frame_path: framePathArray,
    frame_offsets: state.frames.map((frame) => ({
      frame_path: [...frame.frame_path],
      x: frame.offset.x,
      y: frame.offset.y,
    })),
    transform_matrix: localToCapture,
  });
  const captureSpace: CaptureSpace = {
    ...captureSpaceBase,
    epoch: state.epoch,
    geometry_digest: geometryDigest,
  };
  return {
    model_id: `pw-model:${framePathArray.join('/')}:${geometryDigest}`,
    epoch: state.epoch,
    frame_path: framePathArray,
    capture_space: captureSpace,
    local_space: {
      space_id: `pw.frame_css:${framePathArray.join('/')}`,
      unit: 'px',
      frame_path: framePathArray,
    },
    local_to_capture: localToCapture,
    capture_to_local: captureToLocal,
    action_spaces: [
      {
        name: 'pw.mouse',
        space_id: PW_MOUSE_SPACE_ID,
        // capture px -> viewport CSS px is the inverse of the capture scale (no offset).
        capture_to_action: scaleAffine(1 / scaleX, 1 / scaleY),
        bounds: { width: main.viewport.width, height: main.viewport.height },
      },
      {
        name: 'pw.keyboard',
        space_id: PW_KEYBOARD_SPACE_ID,
        capture_to_action: identityAffine(),
      },
    ],
    geometry_digest: geometryDigest,
  };
}

/**
 * Last-resort model for samples whose screenshot/viewport ratio cannot be derived.
 * It deliberately exposes no action spaces so no action can be dispatched from it; the
 * capture proof is marked unverified by the caller and coordinate_transform is degraded.
 */
export function buildUnavailableCoordinateModel(
  epoch: string,
  framePath: FramePath,
  dimensions?: { width?: number; height?: number; dpr?: number },
): CoordinateModel {
  const path = [...framePath];
  const width = finitePositive(dimensions?.width) ? dimensions!.width! : 0;
  const height = finitePositive(dimensions?.height) ? dimensions!.height! : 0;
  const dpr = finitePositive(dimensions?.dpr) ? dimensions!.dpr! : 0;
  const digest = sha256Jcs({ epoch, unavailable: true, frame_path: path, width, height, dpr });
  return {
    model_id: `pw-model:unavailable:${path.join('/')}:${digest}`,
    epoch,
    frame_path: path,
    capture_space: {
      space_id: PW_CAPTURE_SPACE_ID,
      unit: 'px',
      origin: 'top_left',
      width,
      height,
      device_pixel_ratio: dpr,
      rotation: 0,
      epoch,
      geometry_digest: digest,
    },
    local_space: { space_id: `pw.frame_css:${path.join('/')}`, unit: 'px', frame_path: path },
    local_to_capture: identityAffine(),
    capture_to_local: identityAffine(),
    // An empty action-space list is the explicit signal that point input is unavailable.
    action_spaces: [],
    geometry_digest: digest,
  };
}

export function sameFramePath(a: FramePath, b: FramePath): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isValidFramePathShape(path: unknown): path is string[] {
  if (!Array.isArray(path) || path.length === 0 || path[0] !== 'main') return false;
  for (let i = 1; i < path.length; i += 1) {
    if (typeof path[i] !== 'string' || !/^iframe-[0-9]+$/.test(path[i] as string)) return false;
  }
  return path.every((segment) => typeof segment === 'string');
}

/** Center tolerance from §2.4.2: max(1 px, 10% of the expected box's short side). */
export function boundsTolerance(expected: Rect): number {
  const minSide = Math.min(expected.w, expected.h);
  if (!Number.isFinite(minSide) || minSide <= 0) return 1;
  return Math.max(1, 0.1 * minSide);
}

export interface BoundsToleranceResult {
  ok: boolean;
  tolerance: number;
  center_dx: number;
  center_dy: number;
  width_delta: number;
  height_delta: number;
}

/**
 * Compare live capture-space bounds with the snapshot bounds used for action preparation.
 * Both center displacement and box dimensions must remain inside the same tolerance;
 * a moved or resized element therefore cannot be clicked with stale coordinates.
 */
export function boundsWithinTolerance(expected: Rect, live: Rect): BoundsToleranceResult {
  const tolerance = boundsTolerance(expected);
  const allFinite = [expected, live].every(
    (rect) =>
      Number.isFinite(rect.x) &&
      Number.isFinite(rect.y) &&
      Number.isFinite(rect.w) &&
      Number.isFinite(rect.h),
  );
  if (!allFinite) {
    return {
      ok: false,
      tolerance,
      center_dx: Infinity,
      center_dy: Infinity,
      width_delta: Infinity,
      height_delta: Infinity,
    };
  }
  const center_dx = Math.abs(live.x + live.w / 2 - (expected.x + expected.w / 2));
  const center_dy = Math.abs(live.y + live.h / 2 - (expected.y + expected.h / 2));
  const width_delta = Math.abs(live.w - expected.w);
  const height_delta = Math.abs(live.h - expected.h);
  const ok =
    center_dx <= tolerance && center_dy <= tolerance && width_delta <= tolerance && height_delta <= tolerance;
  return { ok, tolerance, center_dx, center_dy, width_delta, height_delta };
}

/** Clip a rectangle to [0,0,clipW,clipH]; returns null when the intersection has no area. */
export function clipRect(rect: Rect, clipW: number, clipH: number): Rect | null {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h) ||
    !Number.isFinite(clipW) ||
    !Number.isFinite(clipH)
  ) {
    return null;
  }
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(clipW, rect.x + rect.w);
  const bottom = Math.min(clipH, rect.y + rect.h);
  if (!(right > left && bottom > top)) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}
