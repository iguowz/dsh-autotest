import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DIFF_CONSTANTS } from '../../src/contracts/constants.js';
import { computeFrameDiff, rgbaToLuma, zeroDiff, type LumaSnapshot } from '../../src/core/frame-diff.js';

function snapshot(
  width: number,
  height: number,
  fill = 100,
  spaceId = 'space-a',
  geometryDigest = 'geo-a',
): LumaSnapshot {
  return { width, height, spaceId, geometryDigest, luma: new Uint8Array(width * height).fill(fill) };
}

function withPixels(
  base: LumaSnapshot,
  pixels: ReadonlyArray<readonly [number, number, number]>,
): LumaSnapshot {
  const next: LumaSnapshot = { ...base, luma: base.luma.slice() };
  for (const [x, y, value] of pixels) next.luma[y * next.width + x] = value;
  return next;
}

/** Paint a rectangular group of 8px blocks in one snapshot at a constant luma. */
function paintBlocks(
  target: LumaSnapshot,
  bx: number,
  by: number,
  widthBlocks: number,
  value = 220,
  blockPx = 8,
): void {
  for (let y = by * blockPx; y < Math.min(target.height, (by + 1) * blockPx); y += 1) {
    for (let x = bx * blockPx; x < Math.min(target.width, (bx + widthBlocks) * blockPx); x += 1) {
      target.luma[y * target.width + x] = value;
    }
  }
}

describe('computeFrameDiff', () => {
  it('reports no change for identical luma buffers with frozen metadata', () => {
    const a = snapshot(32, 32, 90);
    const b = snapshot(32, 32, 90);
    const diff = computeFrameDiff(a, b, { threshold: 0.02 });
    expect(diff).toEqual({
      changed: false,
      local_only: false,
      ratio: 0,
      regions: [],
      algorithm: 'block_luma_abs_v1',
      threshold: 0.02,
      visual_changed: false,
      structural_changed: false,
      geometry_changed: false,
      regions_truncated: false,
      region_area_ratio: 0,
      full_screen: false,
      pixel_count: 1024,
      constants: DIFF_CONSTANTS,
    });
  });

  it('treats ratio == threshold as unchanged and only > threshold as visual change', () => {
    const prev = snapshot(10, 10, 10);
    const curr = withPixels(prev, [
      [0, 0, 200],
      [9, 9, 200],
    ]);
    // 2 changed pixels / 100 total = exactly 0.02.
    const equal = computeFrameDiff(prev, curr, { threshold: 0.02 });
    expect(equal.ratio).toBe(0.02);
    expect(equal.visual_changed).toBe(false);
    expect(equal.changed).toBe(false);
    expect(equal.regions).toEqual([]);
    expect(equal.local_only).toBe(false);

    const below = computeFrameDiff(prev, curr, { threshold: 0.019999 });
    expect(below.visual_changed).toBe(true);
    expect(below.changed).toBe(true);
    expect(below.ratio).toBe(0.02);

    const structuralAtBoundary = computeFrameDiff(prev, curr, { threshold: 0.02, structural_changed: true });
    expect(structuralAtBoundary.visual_changed).toBe(false);
    expect(structuralAtBoundary.changed).toBe(true);
    expect(structuralAtBoundary.structural_changed).toBe(true);
  });

  it('ignores pixel deltas at or below the 16-level threshold', () => {
    const prev = snapshot(16, 16, 50);
    const boundary = withPixels(prev, [[0, 0, 66]]);
    const equalDiff = computeFrameDiff(prev, boundary, { threshold: 0.0001 });
    expect(equalDiff.ratio).toBe(0);
    expect(equalDiff.visual_changed).toBe(false);

    const above = withPixels(prev, [[0, 0, 67]]);
    const aboveDiff = computeFrameDiff(prev, above, { threshold: 0.0001 });
    expect(aboveDiff.ratio).toBeGreaterThan(0);
    expect(aboveDiff.visual_changed).toBe(true);
  });

  it('rounds ratio to 6 decimals while comparing the unrounded ratio', () => {
    const prev = snapshot(32, 32, 10);
    const curr = withPixels(prev, [[5, 5, 200]]);
    const diff = computeFrameDiff(prev, curr, { threshold: 0.0001 });
    expect(diff.visual_changed).toBe(true);
    expect(diff.ratio).toBe(0.000977);
    expect(diff.pixel_count).toBe(1024);
  });

  it('marks structural-only changes without claiming a visual change or full-screen change', () => {
    const s = snapshot(24, 24, 60);
    const diff = computeFrameDiff(s, s, { threshold: 0.02, structural_changed: true });
    expect(diff.changed).toBe(true);
    expect(diff.structural_changed).toBe(true);
    expect(diff.visual_changed).toBe(false);
    expect(diff.geometry_changed).toBe(false);
    expect(diff.local_only).toBe(false);
    expect(diff.full_screen).toBe(false);
    expect(diff.regions).toEqual([]);
    expect(diff.ratio).toBe(0);
  });

  it('returns an empty non-structural diff for zero-sized images', () => {
    const empty = snapshot(0, 0, 0);
    const unchanged = computeFrameDiff(empty, empty, { threshold: 0.1 });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.visual_changed).toBe(false);
    expect(unchanged.pixel_count).toBe(0);
    expect(unchanged.regions).toEqual([]);

    const structural = computeFrameDiff(empty, empty, { threshold: 0.1, structural_changed: true });
    expect(structural.changed).toBe(true);
    expect(structural.structural_changed).toBe(true);
    expect(structural.visual_changed).toBe(false);
  });

  it.each([
    ['width', snapshot(8, 8, 10), snapshot(16, 8, 10)],
    ['height', snapshot(8, 8, 10), snapshot(8, 16, 10)],
    ['spaceId', snapshot(8, 8, 10, 'space-a'), snapshot(8, 8, 10, 'space-b')],
    ['geometryDigest', snapshot(8, 8, 10, 'space-a', 'geo-a'), snapshot(8, 8, 10, 'space-a', 'geo-b')],
  ])('takes the full-screen geometry branch when %s mismatches', (_label, prev, curr) => {
    const diff = computeFrameDiff(prev, curr, { threshold: 0.9, structural_changed: true });
    expect(diff.geometry_changed).toBe(true);
    expect(diff.visual_changed).toBe(true);
    expect(diff.changed).toBe(true);
    expect(diff.structural_changed).toBe(true);
    expect(diff.ratio).toBe(1);
    expect(diff.regions).toEqual([{ x: 0, y: 0, w: curr.width, h: curr.height }]);
    expect(diff.local_only).toBe(false);
    expect(diff.regions_truncated).toBe(false);
    expect(diff.region_area_ratio).toBe(1);
    expect(diff.full_screen).toBe(true);
    expect(diff.pixel_count).toBe(curr.width * curr.height);
    expect(diff.threshold).toBe(0.9);
  });

  it('keeps the geometry branch full-screen even for zero-sized current images', () => {
    const diff = computeFrameDiff(snapshot(8, 8, 10), snapshot(0, 0, 10), { threshold: 0.9 });
    expect(diff.geometry_changed).toBe(true);
    expect(diff.full_screen).toBe(true);
    expect(diff.ratio).toBe(1);
    expect(diff.regions).toEqual([]);
    expect(diff.region_area_ratio).toBe(0);
    expect(diff.local_only).toBe(false);
    expect(diff.structural_changed).toBe(false);
  });

  it('flags a single changed block as local_only with exact bounds', () => {
    const prev = snapshot(64, 64, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(curr, 1, 2, 1);
    const diff = computeFrameDiff(prev, curr, { threshold: 0.01 });
    expect(diff.visual_changed).toBe(true);
    expect(diff.changed).toBe(true);
    expect(diff.ratio).toBe(64 / 4096);
    expect(diff.regions).toEqual([{ x: 8, y: 16, w: 8, h: 8 }]);
    expect(diff.region_area_ratio).toBe(64 / 4096);
    expect(diff.regions_truncated).toBe(false);
    expect(diff.local_only).toBe(true);
    expect(diff.full_screen).toBe(false);
  });

  it('keeps block coordinates exact for paired words, trailing words and row tails', () => {
    // Width 13 exercises word-aligned rows as well as a 1-3 byte row prefix
    // and a row tail, while 40 rows provide both odd and even word counts.
    const width = 13;
    const height = 40;
    const prev = snapshot(width, height, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    for (let y = 0; y < 8; y += 1) {
      for (let x = 8; x < 13; x += 1) curr.luma[y * width + x] = 220;
    }
    for (let y = 24; y < 32; y += 1) {
      for (let x = 0; x < 8; x += 1) curr.luma[y * width + x] = 220;
    }
    const diff = computeFrameDiff(prev, curr, { threshold: 0.001 });
    // Only blocks whose changed pixels reach 5% of their clipped area survive:
    // the right partial block in rows 0..7 (5x8) and the left full block in
    // rows 24..31 (8x8), separated by more than the merge gap.
    expect(diff.regions).toEqual([
      { x: 8, y: 0, w: 5, h: 8 },
      { x: 0, y: 24, w: 8, h: 8 },
    ]);
    expect(diff.ratio).toBe((5 * 8 + 8 * 8) / (width * height));
    expect(diff.local_only).toBe(true);
  });

  it('matches the aligned result when either luma view starts at an unaligned byte offset', () => {
    const width = 13;
    const height = 9;
    const basePrev = new Uint8Array(width * height).fill(40);
    const baseCurr = basePrev.slice();
    // Changes in the first row prefix, an interior word and the final row tail.
    baseCurr[0] = 200;
    baseCurr[5] = 210;
    baseCurr[width - 1] = 220;
    baseCurr[width * 4 + 1] = 230;
    baseCurr[baseCurr.length - 1] = 240;
    const expected = computeFrameDiff(
      { ...snapshot(width, height), luma: basePrev },
      { ...snapshot(width, height), luma: baseCurr },
      { threshold: 0.0001 },
    );
    // A one-byte prefix forces the portable scalar fallback in both snapshots;
    // a different but still word-aligned prefix exercises the word path.
    const shiftedPrev = new Uint8Array(width * height + 1);
    shiftedPrev.set(basePrev, 1);
    const shiftedCurr = new Uint8Array(width * height + 1);
    shiftedCurr.set(baseCurr, 1);
    const unaligned = computeFrameDiff(
      { ...snapshot(width, height), luma: shiftedPrev.subarray(1) },
      { ...snapshot(width, height), luma: shiftedCurr.subarray(1) },
      { threshold: 0.0001 },
    );
    expect(unaligned).toEqual(expected);
    const alignedPrev = new Uint8Array(width * height + 4);
    alignedPrev.set(basePrev, 4);
    const alignedCurr = new Uint8Array(width * height + 4);
    alignedCurr.set(baseCurr, 4);
    const aligned = computeFrameDiff(
      { ...snapshot(width, height), luma: alignedPrev.subarray(4) },
      { ...snapshot(width, height), luma: alignedCurr.subarray(4) },
      { threshold: 0.0001 },
    );
    expect(aligned).toEqual(expected);
  });

  it('disables local_only when more than 4 regions exist even if total area is tiny', () => {
    const prev = snapshot(64, 64, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    for (const [bx, by] of [
      [0, 0],
      [3, 0],
      [6, 0],
      [0, 3],
      [3, 3],
    ] as const)
      paintBlocks(curr, bx, by, 1);
    const diff = computeFrameDiff(prev, curr, { threshold: 0.02 });
    expect(diff.regions).toHaveLength(5);
    expect(diff.region_area_ratio).toBe((5 * 64) / 4096);
    expect(diff.region_area_ratio).toBeLessThan(0.25);
    expect(diff.local_only).toBe(false);
    expect(diff.full_screen).toBe(false);
    expect(diff.regions_truncated).toBe(false);
  });

  it('sets full_screen and drops local_only when merged region area exceeds 25%', () => {
    const prev = snapshot(64, 64, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    for (let by = 0; by < 6; by += 1) paintBlocks(curr, 0, by, 6);
    const diff = computeFrameDiff(prev, curr, { threshold: 0.02 });
    expect(diff.regions).toEqual([{ x: 0, y: 0, w: 48, h: 48 }]);
    expect(diff.region_area_ratio).toBe(2304 / 4096);
    expect(diff.full_screen).toBe(true);
    expect(diff.local_only).toBe(false);
    expect(diff.ratio).toBe(2304 / 4096);
  });

  it('merges adjacent blocks and regions separated by an 8px gap, but not 16px', () => {
    const prev = snapshot(64, 32, 20);

    const adjacent: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(adjacent, 1, 1, 1);
    paintBlocks(adjacent, 2, 1, 1);
    expect(computeFrameDiff(prev, adjacent, { threshold: 0.01 }).regions).toEqual([
      { x: 8, y: 8, w: 16, h: 8 },
    ]);

    const gap8: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(gap8, 0, 0, 1);
    paintBlocks(gap8, 2, 0, 1);
    const gap8Diff = computeFrameDiff(prev, gap8, { threshold: 0.01 });
    expect(gap8Diff.regions).toEqual([{ x: 0, y: 0, w: 24, h: 8 }]);
    expect(gap8Diff.region_area_ratio).toBe(192 / 2048);

    const gap16: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(gap16, 0, 0, 1);
    paintBlocks(gap16, 3, 0, 1);
    const gap16Diff = computeFrameDiff(prev, gap16, { threshold: 0.01 });
    expect(gap16Diff.regions).toEqual([
      { x: 0, y: 0, w: 8, h: 8 },
      { x: 24, y: 0, w: 8, h: 8 },
    ]);
  });

  it('merges diagonally separated blocks into their bounding rectangle', () => {
    const prev = snapshot(64, 32, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(curr, 0, 0, 1);
    paintBlocks(curr, 1, 1, 1);
    const diff = computeFrameDiff(prev, curr, { threshold: 0.01 });
    expect(diff.regions).toEqual([{ x: 0, y: 0, w: 16, h: 16 }]);
    expect(diff.region_area_ratio).toBe(256 / 2048);
  });

  it('truncates to the 16 largest regions by area and truncates the kept list deterministically', () => {
    const width = 512;
    const height = 512;
    const prev = snapshot(width, height, 10);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    const widths = [3, 2, 2, ...Array.from({ length: 16 }, () => 1)];
    const allRegions: Array<{ x: number; y: number; w: number; h: number }> = [];
    let cursor = 0;
    let row = 0;
    for (const widthBlocks of widths) {
      if (cursor + widthBlocks > 60) {
        row += 1;
        cursor = 0;
      }
      const bx = cursor;
      const by = row * 3;
      paintBlocks(curr, bx, by, widthBlocks);
      allRegions.push({ x: bx * 8, y: by * 8, w: widthBlocks * 8, h: 8 });
      cursor += widthBlocks + 3;
    }
    expect(allRegions).toHaveLength(19);

    const diff = computeFrameDiff(prev, curr, { threshold: 0.0001 });
    expect(diff.regions_truncated).toBe(true);
    expect(diff.regions).toHaveLength(DIFF_CONSTANTS.max_regions);
    expect(diff.local_only).toBe(false);
    expect(diff.full_screen).toBe(false);

    const expected = [...allRegions]
      .sort((a, b) => b.w * b.h - a.w * a.h || a.y - b.y || a.x - b.x)
      .slice(0, DIFF_CONSTANTS.max_regions)
      .sort((a, b) => a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h);
    expect(diff.regions).toEqual(expected);
    expect(diff.regions.some((r) => r.w === 24 && r.h === 8)).toBe(true);
    expect(diff.regions.filter((r) => r.w === 16 && r.h === 8)).toHaveLength(2);
    expect(diff.regions.filter((r) => r.w === 8 && r.h === 8)).toHaveLength(13);
    expect(diff.region_area_ratio).toBe((192 + 2 * 128 + 13 * 64) / (width * height));
  });

  it('does not set regions_truncated for exactly 16 regions', () => {
    const prev = snapshot(512, 512, 10);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    for (let i = 0; i < 16; i += 1) {
      const bx = (i % 5) * 4;
      const by = Math.floor(i / 5) * 4;
      paintBlocks(curr, bx, by, 1);
    }
    const diff = computeFrameDiff(prev, curr, { threshold: 0.0001 });
    expect(diff.regions).toHaveLength(16);
    expect(diff.regions_truncated).toBe(false);
    expect(diff.local_only).toBe(false);
  });

  it('is deterministic across repeated calls and symmetric under prev/curr swap', () => {
    const prev = snapshot(64, 48, 20);
    const curr: LumaSnapshot = { ...prev, luma: prev.luma.slice() };
    paintBlocks(curr, 0, 0, 2);
    paintBlocks(curr, 4, 3, 1);
    const first = computeFrameDiff(prev, curr, { threshold: 0.02 });
    const second = computeFrameDiff(prev, curr, { threshold: 0.02 });
    expect(second).toEqual(first);
    const reversed = computeFrameDiff(curr, prev, { threshold: 0.02 });
    expect(reversed.ratio).toBe(first.ratio);
    expect(reversed.visual_changed).toBe(first.visual_changed);
    expect(reversed.changed).toBe(first.changed);
    expect(reversed.regions).toEqual(first.regions);
    expect(reversed.region_area_ratio).toBe(first.region_area_ratio);
    expect(reversed.local_only).toBe(first.local_only);
    expect(reversed.full_screen).toBe(first.full_screen);
  });

  it('satisfies ratio symmetry, threshold monotonicity and determinism properties', () => {
    const lumaArray = fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 256, maxLength: 256 });
    const threshold = fc.double({ min: 0, max: 0.5, noNaN: true });
    fc.assert(
      fc.property(lumaArray, lumaArray, threshold, threshold, (a, b, t1, t2) => {
        const prev: LumaSnapshot = {
          width: 16,
          height: 16,
          spaceId: 's',
          geometryDigest: 'g',
          luma: Uint8Array.from(a),
        };
        const curr: LumaSnapshot = {
          width: 16,
          height: 16,
          spaceId: 's',
          geometryDigest: 'g',
          luma: Uint8Array.from(b),
        };
        const forward = computeFrameDiff(prev, curr, { threshold: t1 });
        const backward = computeFrameDiff(curr, prev, { threshold: t1 });
        expect(backward.ratio).toBe(forward.ratio);
        expect(backward.visual_changed).toBe(forward.visual_changed);
        expect(backward.regions).toEqual(forward.regions);
        expect(computeFrameDiff(prev, curr, { threshold: t1 })).toEqual(forward);

        const low = Math.min(t1, t2);
        const high = Math.max(t1, t2);
        const atLow = computeFrameDiff(prev, curr, { threshold: low });
        const atHigh = computeFrameDiff(prev, curr, { threshold: high });
        expect(atLow.ratio).toBe(atHigh.ratio);
        if (atHigh.visual_changed) expect(atLow.visual_changed).toBe(true);
        if (!atLow.visual_changed) expect(atHigh.visual_changed).toBe(false);
        expect(atLow.ratio).toBeGreaterThanOrEqual(0);
        expect(atLow.ratio).toBeLessThanOrEqual(1);
      }),
      { seed: 20261215, numRuns: 60 },
    );
  });

  it('rejects mismatched luma buffer lengths and invalid dimensions', () => {
    const good = snapshot(8, 8, 10);
    const short = { ...snapshot(8, 8, 10), luma: new Uint8Array(63) };
    expect(() => computeFrameDiff(short, good, { threshold: 0.1 })).toThrow(RangeError);
    expect(() => computeFrameDiff(good, short, { threshold: 0.1 })).toThrow(/luma buffer length mismatch/);

    const negative: LumaSnapshot = {
      width: -1,
      height: 4,
      spaceId: 'space-a',
      geometryDigest: 'geo-a',
      luma: new Uint8Array(0),
    };
    expect(() => computeFrameDiff(negative, negative, { threshold: 0.1 })).toThrow(/invalid luma dimensions/);
    const fractional = { ...snapshot(4, 4, 0), width: 4.5 };
    expect(() => computeFrameDiff(fractional, fractional, { threshold: 0.1 })).toThrow(RangeError);
  });

  it('zeroDiff produces an unchanged full metadata diff', () => {
    const diff = zeroDiff(0.1, 5, 6);
    expect(diff).toEqual({
      changed: false,
      local_only: false,
      ratio: 0,
      regions: [],
      algorithm: 'block_luma_abs_v1',
      threshold: 0.1,
      visual_changed: false,
      structural_changed: false,
      geometry_changed: false,
      regions_truncated: false,
      region_area_ratio: 0,
      full_screen: false,
      pixel_count: 30,
      constants: DIFF_CONSTANTS,
    });
  });
});

describe('rgbaToLuma', () => {
  it('computes the frozen integer luma formula per pixel and ignores alpha', () => {
    const rgba = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 0, 255, 12, 34, 56, 200,
    ]);
    const result = rgbaToLuma(rgba, 3, 2, 'space-x', 'geo-x');
    expect(result.width).toBe(3);
    expect(result.height).toBe(2);
    expect(result.spaceId).toBe('space-x');
    expect(result.geometryDigest).toBe('geo-x');
    expect(result.luma).toBeInstanceOf(Uint8Array);
    expect([...result.luma]).toEqual([
      (54 * 255 + 128) >> 8,
      (183 * 255 + 128) >> 8,
      (19 * 255 + 128) >> 8,
      (54 * 255 + 183 * 255 + 19 * 255 + 128) >> 8,
      0,
      (54 * 12 + 183 * 34 + 19 * 56 + 128) >> 8,
    ]);
    expect([...result.luma].slice(0, 4)).toEqual([54, 182, 19, 255]);
  });

  it('throws a RangeError when the RGBA buffer does not match dimensions', () => {
    expect(() => rgbaToLuma(new Uint8Array(15), 2, 2, 's', 'g')).toThrow(RangeError);
    expect(() => rgbaToLuma(new Uint8Array(0), 1, 1, 's', 'g')).toThrow(/RGBA buffer length mismatch/);
    expect([...rgbaToLuma(new Uint8Array(0), 0, 0, 's', 'g').luma]).toEqual([]);
  });

  it('produces identical luma for unaligned RGBA views and small buffers', () => {
    const width = 5;
    const height = 3;
    const base = new Uint8Array(width * height * 4);
    for (let i = 0; i < base.length; i += 1) base[i] = (i * 37 + 11) & 255;
    const expected = rgbaToLuma(base, width, height, 's', 'g').luma;
    const padded = new Uint8Array(base.length + 1);
    padded.set(base, 1);
    // Odd byte offset covers the portable scalar fallback for full frames.
    const unaligned = rgbaToLuma(padded.subarray(1), width, height, 's', 'g').luma;
    expect([...unaligned]).toEqual([...expected]);
    // Less than four pixels hits the portable fallback even at offset zero.
    const single = new Uint8Array([12, 34, 56, 255]);
    expect([...rgbaToLuma(single, 1, 1, 's', 'g').luma]).toEqual([(54 * 12 + 183 * 34 + 19 * 56 + 128) >> 8]);
  });
});
