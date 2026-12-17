import { describe, expect, it } from 'vitest';
import { clipPreviewRect, mapPreviewClientPoint } from '../../src/client/preview-geometry.js';

const base = {
  clientWidth: 200,
  clientHeight: 400,
  captureWidth: 400,
  captureHeight: 800,
};

describe('preview pointer coordinate mapping', () => {
  it('maps unscaled and zoomed pointer positions from the transformed bounding box center', () => {
    expect(
      mapPreviewClientPoint({
        ...base,
        clientX: 150,
        clientY: 150,
        rectLeft: 100,
        rectTop: 50,
        rectWidth: 200,
        rectHeight: 400,
        zoom: 1,
        rotation: 0,
      }),
    ).toMatchObject({ x: 100, y: 200, localX: 50, localY: 100 });

    // scale(2) makes the transformed box 400x800 around the same center (200, 250).
    expect(
      mapPreviewClientPoint({
        ...base,
        clientX: 300,
        clientY: 50,
        rectLeft: 0,
        rectTop: -150,
        rectWidth: 400,
        rectHeight: 800,
        zoom: 2,
        rotation: 0,
      }),
    ).toMatchObject({ x: 300, y: 200, localX: 150, localY: 100 });
  });

  it('inverse-rotates 90-degree pointer coordinates before mapping to capture space', () => {
    // Local point (150, 100) is offset (50, -100) from center. Rotating +90deg
    // around the center yields client offset (100, 50) => client (300, 300).
    expect(
      mapPreviewClientPoint({
        ...base,
        clientX: 300,
        clientY: 300,
        rectLeft: 0,
        rectTop: 150,
        rectWidth: 400,
        rectHeight: 200,
        zoom: 1,
        rotation: 90,
      }),
    ).toMatchObject({ x: 300, y: 200, localX: 150, localY: 100 });
  });

  it('returns null outside the image and clamps edge coordinates to valid pixels', () => {
    expect(
      mapPreviewClientPoint({
        ...base,
        clientX: 0,
        clientY: 0,
        rectLeft: 100,
        rectTop: 50,
        rectWidth: 200,
        rectHeight: 400,
        zoom: 1,
        rotation: 0,
      }),
    ).toBeNull();
    expect(
      mapPreviewClientPoint({
        ...base,
        clientX: 300,
        clientY: 450,
        rectLeft: 100,
        rectTop: 50,
        rectWidth: 200,
        rectHeight: 400,
        zoom: 1,
        rotation: 0,
      }),
    ).toMatchObject({ x: 399, y: 799 });
  });
});

describe('preview element rectangle clipping', () => {
  it('keeps full and partially visible boxes inside the capture rectangle', () => {
    expect(clipPreviewRect({ x: 8, y: 16, w: 40, h: 20 }, 100, 200)).toEqual({
      x: 8,
      y: 16,
      w: 40,
      h: 20,
    });
    expect(clipPreviewRect({ x: -10, y: -4, w: 30, h: 20 }, 100, 200)).toEqual({
      x: 0,
      y: 0,
      w: 20,
      h: 16,
    });
    expect(clipPreviewRect({ x: 90, y: 190, w: 30, h: 40 }, 100, 200)).toEqual({
      x: 90,
      y: 190,
      w: 10,
      h: 10,
    });
  });

  it('rejects zero-area, out-of-capture, non-finite and non-positive-space boxes', () => {
    expect(clipPreviewRect({ x: 80, y: 10, w: 0, h: 20 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: 80, y: 10, w: 20, h: 0 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: 100, y: 10, w: 20, h: 20 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: -20, y: 10, w: 20, h: 20 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: Number.NaN, y: 1, w: 10, h: 10 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: 1, y: 1, w: Number.POSITIVE_INFINITY, h: 10 }, 100, 200)).toBeNull();
    expect(clipPreviewRect({ x: 1, y: 1, w: 10, h: 10 }, 0, 200)).toBeNull();
    expect(clipPreviewRect(undefined, 100, 200)).toBeNull();
  });
});
