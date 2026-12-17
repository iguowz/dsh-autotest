import { DIFF_CONSTANTS } from '../contracts/constants.js';
import type { FrameDiff, Rect } from '../contracts/types.js';
import { round6 } from './canonical.js';

export interface LumaSnapshot {
  width: number;
  height: number;
  spaceId: string;
  geometryDigest: string;
  luma: Uint8Array;
}

function makeDiff(
  threshold: number,
  width: number,
  height: number,
  fields: Partial<
    Pick<
      FrameDiff,
      | 'changed'
      | 'local_only'
      | 'ratio'
      | 'regions'
      | 'visual_changed'
      | 'structural_changed'
      | 'geometry_changed'
      | 'regions_truncated'
      | 'region_area_ratio'
      | 'full_screen'
    >
  >,
): FrameDiff {
  const regions = fields.regions ?? [];
  const ratio = fields.ratio ?? 0;
  const regionAreaRatio = fields.region_area_ratio ?? 0;
  const visual = fields.visual_changed ?? false;
  const geometry = fields.geometry_changed ?? false;
  const structural = fields.structural_changed ?? false;
  const truncated = fields.regions_truncated ?? false;
  return {
    changed: fields.changed ?? (visual || structural || geometry),
    local_only:
      fields.local_only ??
      (visual &&
        !geometry &&
        regions.length <= DIFF_CONSTANTS.local_only_max_regions &&
        regionAreaRatio <= DIFF_CONSTANTS.local_only_max_area_ratio &&
        !truncated),
    ratio,
    regions,
    algorithm: 'block_luma_abs_v1',
    threshold,
    visual_changed: visual,
    structural_changed: structural,
    geometry_changed: geometry,
    regions_truncated: truncated,
    region_area_ratio: regionAreaRatio,
    full_screen: fields.full_screen ?? (geometry || regionAreaRatio > 0.25),
    pixel_count: Math.max(0, width * height),
    constants: DIFF_CONSTANTS,
  };
}

function overlapOrGap(a: Rect, b: Rect, gap: number): boolean {
  return a.x <= b.x + b.w + gap && b.x <= a.x + a.w + gap && a.y <= b.y + b.h + gap && b.y <= a.y + a.h + gap;
}

function mergeRects(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: right - x, h: bottom - y };
}

function sortRects(rects: Rect[]): Rect[] {
  return rects.sort((a, b) => a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h);
}

// 32-bit luma chunking relies on little-endian byte order; unusual hosts fall
// back to the portable byte loop so the diff invariant never depends on endianness.
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Portable scalar scan used for unaligned buffers and big-endian hosts. It
 * mirrors the block counting rules exactly and keeps the optimized word path
 * free of alignment assumptions.
 */
function scanChangedPixels(
  prevLuma: Uint8Array,
  currLuma: Uint8Array,
  w: number,
  h: number,
  nx: number,
  changedBlocks: Uint8Array,
): number {
  let changedPixels = 0;
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    const blockRow = (y >> 3) * nx;
    for (let x = 0; x < w; x += 1) {
      const i = row + x;
      const delta = currLuma[i]! - prevLuma[i]!;
      if (delta > 16 || delta < -16) {
        changedPixels += 1;
        const changedIndex = blockRow + (x >> 3);
        changedBlocks[changedIndex] = changedBlocks[changedIndex]! + 1;
      }
    }
  }
  return changedPixels;
}

function countChangedWord(
  prevWord: number,
  currWord: number,
  startColumn: number,
  blockRow: number,
  nx: number,
  changedBlocks: Uint8Array,
): number {
  let changed = 0;
  for (let shift = 0; shift < 32; shift += 8) {
    const delta = ((currWord >>> shift) & 0xff) - ((prevWord >>> shift) & 0xff);
    if (delta > 16 || delta < -16) {
      changed += 1;
      const changedIndex = blockRow + ((startColumn + (shift >>> 3)) >> 3);
      changedBlocks[changedIndex] = changedBlocks[changedIndex]! + 1;
    }
  }
  return changed;
}

/**
 * Aligned word scan for the hot path. Four luma bytes are compared with one
 * 32-bit XOR: unchanged words skip four pixel subtractions and block updates,
 * while changed words are decoded byte-by-byte so block counts and the strict
 * abs(delta) > 16 boundary stay bit-for-bit identical to the scalar scan.
 */
function scanChangedPixelsWordAligned(
  prevLuma: Uint8Array,
  currLuma: Uint8Array,
  w: number,
  h: number,
  nx: number,
  changedBlocks: Uint8Array,
): number {
  const prevWords = new Uint32Array(prevLuma.buffer, prevLuma.byteOffset, prevLuma.length >>> 2);
  const currWords = new Uint32Array(currLuma.buffer, currLuma.byteOffset, currLuma.length >>> 2);
  let changedPixels = 0;
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    const end = row + w;
    const blockRow = (y >> 3) * nx;
    let i = row;
    // Rows whose start is not word-aligned scan the short prefix one byte at
    // a time; this happens for odd widths and still reaches the word path.
    while (i < end && (i & 3) !== 0) {
      const delta = currLuma[i]! - prevLuma[i]!;
      if (delta > 16 || delta < -16) {
        changedPixels += 1;
        const changedIndex = blockRow + ((i - row) >> 3);
        changedBlocks[changedIndex] = changedBlocks[changedIndex]! + 1;
      }
      i += 1;
    }
    const wordEnd = i + ((end - i) & ~3);
    let k = i >>> 2;
    const kEnd = wordEnd >>> 2;
    // Consume two words (eight pixels) per loop so an unchanged strip with a
    // width divisible by eight needs one combined zero test per text block.
    for (; k + 1 < kEnd; k += 2, i += 8) {
      const prev0 = prevWords[k]!;
      const curr0 = currWords[k]!;
      const xor0 = prev0 ^ curr0;
      const prev1 = prevWords[k + 1]!;
      const curr1 = currWords[k + 1]!;
      const xor1 = prev1 ^ curr1;
      // Both words equal: no pixel can exceed the luma delta threshold.
      if ((xor0 | xor1) === 0) continue;
      const column = i - row;
      // Decode only words that actually differ; the sibling word may be equal
      // even when the combined zero test failed.
      if (xor0 !== 0) {
        changedPixels += countChangedWord(prev0, curr0, column, blockRow, nx, changedBlocks);
      }
      if (xor1 !== 0) {
        changedPixels += countChangedWord(prev1, curr1, column + 4, blockRow, nx, changedBlocks);
      }
    }
    // Odd trailing whole word after the paired loop.
    if (k < kEnd) {
      const prevWord = prevWords[k]!;
      const currWord = currWords[k]!;
      if ((prevWord ^ currWord) !== 0) {
        changedPixels += countChangedWord(prevWord, currWord, i - row, blockRow, nx, changedBlocks);
      }
      i += 4;
    }
    // Widths not divisible by four leave up to three tail bytes per row.
    while (i < end) {
      const delta = currLuma[i]! - prevLuma[i]!;
      if (delta > 16 || delta < -16) {
        changedPixels += 1;
        const changedIndex = blockRow + ((i - row) >> 3);
        changedBlocks[changedIndex] = changedBlocks[changedIndex]! + 1;
      }
      i += 1;
    }
  }
  return changedPixels;
}

/**
 * Deterministic block-luma absolute difference. Geometry incompatibility is
 * always a full-screen change; any visual change also invalidates static frames
 * at the gate, irrespective of the local_only hint.
 */
export function computeFrameDiff(
  prev: LumaSnapshot,
  curr: LumaSnapshot,
  opts: { threshold: number; structural_changed?: boolean },
): FrameDiff {
  const structural = opts.structural_changed ?? false;
  if (
    prev.width !== curr.width ||
    prev.height !== curr.height ||
    prev.spaceId !== curr.spaceId ||
    prev.geometryDigest !== curr.geometryDigest
  ) {
    return makeDiff(opts.threshold, curr.width, curr.height, {
      changed: true,
      geometry_changed: true,
      visual_changed: true,
      structural_changed: structural,
      ratio: 1,
      regions: curr.width > 0 && curr.height > 0 ? [{ x: 0, y: 0, w: curr.width, h: curr.height }] : [],
      local_only: false,
      regions_truncated: false,
      region_area_ratio: curr.width > 0 && curr.height > 0 ? 1 : 0,
      full_screen: true,
    });
  }
  const w = curr.width;
  const h = curr.height;
  if (w < 0 || h < 0 || !Number.isInteger(w) || !Number.isInteger(h))
    throw new RangeError('invalid luma dimensions');
  const total = w * h;
  if (prev.luma.length !== total || curr.luma.length !== total)
    throw new RangeError('luma buffer length mismatch');
  if (total === 0) {
    return makeDiff(opts.threshold, w, h, { changed: structural, structural_changed: structural });
  }
  const B = 8;
  const nx = (w + B - 1) >> 3;
  const ny = (h + B - 1) >> 3;
  const changedBlocks = new Uint8Array(nx * ny);
  const prevLuma = prev.luma;
  const currLuma = curr.luma;
  // Aligned little-endian buffers take the word-skip scan; unaligned views
  // (for example a subarray sliced at an odd byte offset) and big-endian
  // hosts use the scalar scan so results stay identical in every case.
  const changedPixels =
    LITTLE_ENDIAN && (prevLuma.byteOffset & 3) === 0 && (currLuma.byteOffset & 3) === 0 && total >= 4
      ? scanChangedPixelsWordAligned(prevLuma, currLuma, w, h, nx, changedBlocks)
      : scanChangedPixels(prevLuma, currLuma, w, h, nx, changedBlocks);
  const ratioRaw = changedPixels / total;
  const ratio = round6(ratioRaw);
  const visualChanged = ratioRaw > opts.threshold;
  if (!visualChanged) {
    return makeDiff(opts.threshold, w, h, {
      changed: structural,
      structural_changed: structural,
      visual_changed: false,
      ratio,
    });
  }
  const blocks = new Uint8Array(nx * ny);
  for (let by = 0; by < ny; by += 1) {
    const y0 = by * B;
    const y1 = Math.min(h, y0 + B);
    for (let bx = 0; bx < nx; bx += 1) {
      const x0 = bx * B;
      const x1 = Math.min(w, x0 + B);
      const pixels = (x1 - x0) * (y1 - y0);
      const count = changedBlocks[by * nx + bx]!;
      if (count * 20 >= pixels && count > 0) blocks[by * nx + bx] = 1;
    }
  }
  // Fixed scan order + explicit stack BFS. Neighbours are pushed up,left,right,down.
  const visited = new Uint8Array(nx * ny);
  let regions: Rect[] = [];
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [0, -1],
    [-1, 0],
    [1, 0],
    [0, 1],
  ];
  for (let by = 0; by < ny; by += 1) {
    for (let bx = 0; bx < nx; bx += 1) {
      const start = by * nx + bx;
      if (!blocks[start] || visited[start]) continue;
      visited[start] = 1;
      const stack: number[] = [start];
      let minX = bx;
      let maxX = bx;
      let minY = by;
      let maxY = by;
      while (stack.length > 0) {
        const cell = stack.pop()!;
        const cx = cell % nx;
        const cy = Math.floor(cell / nx);
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (const [dx, dy] of dirs) {
          const nxx = cx + dx;
          const nyy = cy + dy;
          if (nxx < 0 || nyy < 0 || nxx >= nx || nyy >= ny) continue;
          const ni = nyy * nx + nxx;
          if (blocks[ni] && !visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        }
      }
      const x0 = minX * B;
      const y0 = minY * B;
      const x1 = Math.min(w, (maxX + 1) * B);
      const y1 = Math.min(h, (maxY + 1) * B);
      regions.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
  // Greedy deterministic merge until no pair is within the merge gap.
  for (;;) {
    sortRects(regions);
    let merged = false;
    outer: for (let i = 0; i < regions.length; i += 1) {
      for (let j = i + 1; j < regions.length; j += 1) {
        if (overlapOrGap(regions[i]!, regions[j]!, DIFF_CONSTANTS.merge_gap_px)) {
          regions[i] = mergeRects(regions[i]!, regions[j]!);
          regions.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
    if (!merged) break;
  }
  sortRects(regions);
  let regionsTruncated = false;
  if (regions.length > DIFF_CONSTANTS.max_regions) {
    regionsTruncated = true;
    regions = [...regions]
      .sort((a, b) => b.w * b.h - a.w * a.h || a.y - b.y || a.x - b.x)
      .slice(0, DIFF_CONSTANTS.max_regions);
    sortRects(regions);
  }
  const regionAreaRatio = Math.min(1, regions.reduce((sum, r) => sum + r.w * r.h, 0) / total);
  const localOnly =
    regions.length <= DIFF_CONSTANTS.local_only_max_regions &&
    regionAreaRatio <= DIFF_CONSTANTS.local_only_max_area_ratio &&
    !regionsTruncated;
  return makeDiff(opts.threshold, w, h, {
    changed: true,
    visual_changed: true,
    structural_changed: structural,
    geometry_changed: false,
    ratio,
    regions,
    regions_truncated: regionsTruncated,
    region_area_ratio: regionAreaRatio,
    local_only: localOnly,
    full_screen: regionAreaRatio > 0.25,
  });
}

/** Compute 8-bit luma using the frozen integer formula. */
export function rgbaToLuma(
  rgba: Uint8Array,
  width: number,
  height: number,
  spaceId: string,
  geometryDigest: string,
): LumaSnapshot {
  if (rgba.length !== width * height * 4) throw new RangeError('RGBA buffer length mismatch');
  const luma = new Uint8Array(width * height);
  // Aligned little-endian RGBA can load one whole pixel per typed-array index,
  // avoiding four byte bounds checks while preserving the frozen integer
  // formula (alpha is never read). Unaligned views keep the portable loop.
  if (LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0 && luma.length >= 4) {
    const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, luma.length);
    for (let i = 0; i < luma.length; i += 1) {
      const pixel = pixels[i]!;
      luma[i] =
        (54 * (pixel & 0xff) + 183 * ((pixel >>> 8) & 0xff) + 19 * ((pixel >>> 16) & 0xff) + 128) >> 8;
    }
  } else {
    for (let i = 0, j = 0; i < luma.length; i += 1, j += 4) {
      luma[i] = (54 * rgba[j]! + 183 * rgba[j + 1]! + 19 * rgba[j + 2]! + 128) >> 8;
    }
  }
  return { width, height, spaceId, geometryDigest, luma };
}

export function zeroDiff(threshold: number, width: number, height: number): FrameDiff {
  return makeDiff(threshold, width, height, {});
}
