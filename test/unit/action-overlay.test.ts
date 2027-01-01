import { describe, expect, it } from 'vitest';
import { actionOverlayFor, parseActionOverlay } from '../../src/core/action-overlay.js';
import type { ResolvedTarget } from '../../src/contracts/types.js';
import type { StaticFrameRecord } from '../../src/core/element-resolver.js';

function frame(
  captureWidth: number,
  captureHeight: number,
  imageWidth = captureWidth,
  imageHeight = captureHeight,
): StaticFrameRecord {
  return {
    imageWidth,
    imageHeight,
    coordinateModel: {
      capture_space: {
        space_id: 'capture',
        unit: 'px',
        width: captureWidth,
        height: captureHeight,
      },
    },
  } as unknown as StaticFrameRecord;
}

const pointTarget: ResolvedTarget = {
  kind: 'point',
  locator: { type: 'point', x: 500, y: 1000 },
};

describe('action overlay geometry', () => {
  it('maps a point click from capture space to screenshot pixels', () => {
    const overlay = actionOverlayFor({
      action: 'click',
      params: {},
      resolved: pointTarget,
      frame: frame(1080, 2400, 540, 1200),
    });
    expect(overlay).toEqual({
      schema_version: 1,
      action: 'click',
      coordinate_space: 'image_px',
      image_width: 540,
      image_height: 1200,
      click: { x: 250, y: 500 },
    });
  });

  it('marks the centre of a resolved element and keeps a double click count', () => {
    const overlay = actionOverlayFor({
      action: 'click',
      params: { count: 2 },
      resolved: {
        kind: 'element',
        bounds_capture: { x: 10, y: 20, w: 100, h: 40 },
      },
      frame: frame(200, 200, 100, 100),
    });
    expect(overlay?.click).toEqual({ x: 30, y: 20, count: 2 });
  });

  it('keeps a swipe path and duration after scaling', () => {
    const overlay = actionOverlayFor({
      action: 'swipe',
      params: { from: { x: 100, y: 200 }, to: { x: 900, y: 1000 }, duration_ms: 400 },
      resolved: null,
      frame: frame(1000, 2000, 500, 1000),
    });
    expect(overlay?.swipe).toEqual({
      from: { x: 50, y: 100 },
      to: { x: 450, y: 500 },
      duration_ms: 400,
    });
  });

  it('renders actual dispatched swipe points mapped into screenshot pixels', () => {
    const overlay = actionOverlayFor({
      action: 'swipe',
      params: { from: { x: 100, y: 200 }, to: { x: 900, y: 1000 }, duration_ms: 400 },
      resolved: null,
      frame: frame(1000, 2000, 500, 1000),
      swipePath: [
        { x: 100, y: 200 },
        { x: 500, y: 300 },
        { x: 700, y: 600 },
        { x: 900, y: 1000 },
      ],
    });
    expect(overlay?.swipe).toEqual({
      from: { x: 50, y: 100 },
      to: { x: 450, y: 500 },
      duration_ms: 400,
      points: [
        { x: 50, y: 100 },
        { x: 250, y: 150 },
        { x: 350, y: 300 },
        { x: 450, y: 500 },
      ],
    });
    // 轨迹点越界时回退起止点直线，不生成带坏点的叠加。
    const fallback = actionOverlayFor({
      action: 'swipe',
      params: { from: { x: 100, y: 200 }, to: { x: 900, y: 1000 } },
      resolved: null,
      frame: frame(1000, 2000, 500, 1000),
      swipePath: [
        { x: 100, y: 200 },
        { x: -5, y: 300 },
        { x: 900, y: 1000 },
      ],
    });
    expect(fallback?.swipe).toEqual({
      from: { x: 50, y: 100 },
      to: { x: 450, y: 500 },
    });
  });

  it('omits overlays for non-geometric actions, missing frames and invalid geometry', () => {
    expect(
      actionOverlayFor({ action: 'input', params: {}, resolved: pointTarget, frame: frame(100, 100) }),
    ).toBeUndefined();
    expect(
      actionOverlayFor({ action: 'click', params: {}, resolved: pointTarget, frame: null }),
    ).toBeUndefined();
    expect(
      actionOverlayFor({
        action: 'swipe',
        params: { from: { x: -1, y: 0 }, to: { x: 10, y: 10 } },
        resolved: null,
        frame: frame(100, 100),
      }),
    ).toBeUndefined();
    expect(
      actionOverlayFor({
        action: 'click',
        params: {},
        resolved: { kind: 'element', bounds_capture: { x: 0, y: 0, w: 0, h: 0 } },
        frame: frame(100, 100),
      }),
    ).toMatchObject({ click: { x: 0, y: 0 } });
    expect(
      actionOverlayFor({
        action: 'click',
        params: {},
        resolved: { kind: 'focus' },
        frame: frame(100, 100),
      }),
    ).toBeUndefined();
  });
});

describe('action overlay parser', () => {
  const click = {
    schema_version: 1,
    action: 'click',
    coordinate_space: 'image_px',
    image_width: 540,
    image_height: 1200,
    click: { x: 10.126, y: 20.004, count: 2 },
  };

  it('normalizes valid click and swipe overlays', () => {
    expect(parseActionOverlay(click)).toEqual({
      ...click,
      click: { x: 10.13, y: 20, count: 2 },
    });
    const swipe = {
      schema_version: 1,
      action: 'swipe',
      coordinate_space: 'image_px',
      image_width: 100,
      image_height: 200,
      swipe: { from: { x: 0, y: 0 }, to: { x: 100, y: 200 }, duration_ms: 300 },
    };
    expect(parseActionOverlay(swipe)).toEqual(swipe);
    const curved = {
      ...swipe,
      swipe: {
        ...swipe.swipe,
        points: [
          { x: 0, y: 0 },
          { x: 40.555, y: 120.126 },
          { x: 100, y: 200 },
        ],
      },
    };
    expect(parseActionOverlay(curved)).toEqual({
      ...curved,
      swipe: {
        ...curved.swipe,
        points: [
          { x: 0, y: 0 },
          { x: 40.56, y: 120.13 },
          { x: 100, y: 200 },
        ],
      },
    });
  });

  it('rejects malformed, out-of-bounds and untrusted overlay metadata', () => {
    for (const invalid of [
      null,
      {},
      { ...click, schema_version: 2 },
      { ...click, coordinate_space: 'capture_px' },
      { ...click, action: 'input' },
      { ...click, image_width: 0 },
      { ...click, image_width: -1 },
      { ...click, click: { x: 541, y: 10 } },
      { ...click, click: { x: 10, y: -1 } },
      { ...click, click: { x: 10, y: 10, count: 3 } },
      { ...click, click: { x: 10, y: 10, count: 1.5 } },
      {
        ...click,
        action: 'swipe',
        click: undefined,
        swipe: { from: { x: 0, y: 0 }, to: { x: 10, y: 10 }, duration_ms: 10 },
      },
      {
        ...click,
        action: 'swipe',
        click: undefined,
        swipe: { from: { x: 0, y: 0 }, to: { x: 10, y: 10 }, duration_ms: 6000 },
      },
      {
        ...click,
        action: 'swipe',
        click: undefined,
        swipe: { from: { x: 0, y: 0 }, to: { x: 100, y: 200 }, points: [{ x: 0, y: 0 }] },
      },
      {
        ...click,
        action: 'swipe',
        click: undefined,
        swipe: {
          from: { x: 0, y: 0 },
          to: { x: 100, y: 200 },
          points: [
            { x: 0, y: 0 },
            { x: 600, y: 250 },
          ],
        },
      },
    ]) {
      expect(parseActionOverlay(invalid)).toBeNull();
    }
  });
});
