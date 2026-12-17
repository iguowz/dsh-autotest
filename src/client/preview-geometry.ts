/**
 * Inverse mapping from a browser pointer position to the captured screenshot
 * coordinate space. The preview stage applies `scale(zoom) rotate(rotation)`
 * around its center; the image's client box is the untransformed layout size,
 * while getBoundingClientRect() gives the transformed axis-aligned box whose
 * center still equals the transformed center.
 */
export interface PreviewPointMappingInput {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  clientWidth: number;
  clientHeight: number;
  zoom: number;
  rotation: number;
  captureWidth: number;
  captureHeight: number;
}

export interface PreviewPointMapping {
  x: number;
  y: number;
  localX: number;
  localY: number;
}

/**
 * 将采集空间中的元素矩形裁剪到截图可见范围。
 *
 * 真实设备的无障碍树会包含 0 宽/0 高甚至完全位于截图之外的布局节点；
 * 这些矩形仍可在结构树中只读查看，但不能直接绘制成叠加框或作为点击中心，
 * 否则会画出越界线条、撑出滚动条，甚至把点按派发到 (0,0)。
 */
export function clipPreviewRect(
  bounds: { x: number; y: number; w: number; h: number } | undefined,
  captureWidth: number,
  captureHeight: number,
): { x: number; y: number; w: number; h: number } | null {
  if (bounds === undefined) return null;
  const { x, y, w, h } = bounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    !Number.isFinite(captureWidth) ||
    !Number.isFinite(captureHeight) ||
    captureWidth <= 0 ||
    captureHeight <= 0 ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(captureWidth, x + w);
  const bottom = Math.min(captureHeight, y + h);
  // 完全在截图外或退化到零面积时没有可展示/可点击区域，不伪造最小框。
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

export function mapPreviewClientPoint(input: PreviewPointMappingInput): PreviewPointMapping | null {
  const {
    clientX,
    clientY,
    rectLeft,
    rectTop,
    rectWidth,
    rectHeight,
    clientWidth,
    clientHeight,
    zoom,
    rotation,
    captureWidth,
    captureHeight,
  } = input;
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rectLeft) ||
    !Number.isFinite(rectTop) ||
    !Number.isFinite(rectWidth) ||
    !Number.isFinite(rectHeight) ||
    !Number.isFinite(clientWidth) ||
    !Number.isFinite(clientHeight) ||
    !Number.isFinite(zoom) ||
    !Number.isFinite(rotation) ||
    !Number.isFinite(captureWidth) ||
    !Number.isFinite(captureHeight) ||
    rectWidth <= 0 ||
    rectHeight <= 0 ||
    clientWidth <= 0 ||
    clientHeight <= 0 ||
    zoom <= 0 ||
    captureWidth <= 0 ||
    captureHeight <= 0
  ) {
    return null;
  }
  const centerX = rectLeft + rectWidth / 2;
  const centerY = rectTop + rectHeight / 2;
  const dx = clientX - centerX;
  const dy = clientY - centerY;
  // Inverse rotation: rotate the pointer vector by -rotation before removing zoom.
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rotatedX = dx * cos - dy * sin;
  const rotatedY = dx * sin + dy * cos;
  const localX = clientWidth / 2 + rotatedX / zoom;
  const localY = clientHeight / 2 + rotatedY / zoom;
  if (localX < 0 || localY < 0 || localX > clientWidth || localY > clientHeight) return null;
  // Clamp the final pixel to the last valid capture coordinate. Edge clicks map
  // to the nearest pixel instead of producing an out-of-bounds coordinate.
  const x = Math.max(0, Math.min(captureWidth - 1, Math.round((localX / clientWidth) * captureWidth)));
  const y = Math.max(0, Math.min(captureHeight - 1, Math.round((localY / clientHeight) * captureHeight)));
  return { x, y, localX, localY };
}
