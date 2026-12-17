import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  decodeImage,
  detectImageMime,
  encodeJpeg,
  encodePng,
  imageDimensions,
  maskImageRegions,
  resizeDecodedNearest,
} from '../../src/core/image-codec.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function u32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function testCrc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c ^= data[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Uint8Array.from(type, (c) => c.charCodeAt(0));
  const body = concatBytes(typeBytes, data);
  return concatBytes(u32(data.length), body, u32(testCrc32(body)));
}

function pngHeader(width: number, height: number, bitDepth = 8, colorType = 6, interlace = 0): Uint8Array {
  return concatBytes(u32(width), u32(height), new Uint8Array([bitDepth, colorType, 0, 0, interlace]));
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Build PNG-filtered scanlines from unfiltered samples using a per-row filter selector. */
function filterScan(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  filterAt: (row: number) => number,
): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y += 1) {
    const filter = filterAt(y);
    const base = y * (rowBytes + 1);
    out[base] = filter;
    for (let i = 0; i < rowBytes; i += 1) {
      const current = samples[y * rowBytes + i]!;
      const left = i >= bpp ? samples[y * rowBytes + i - bpp]! : 0;
      const up = y > 0 ? samples[(y - 1) * rowBytes + i]! : 0;
      const upLeft = i >= bpp && y > 0 ? samples[(y - 1) * rowBytes + i - bpp]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) predicted = paeth(left, up, upLeft);
      out[base + 1 + i] = (current - predicted) & 0xff;
    }
  }
  return out;
}

function assemblePng(ihdr: Uint8Array, compressed: Uint8Array, extras?: Uint8Array[]): Uint8Array {
  return concatBytes(
    Uint8Array.from(PNG_SIG),
    pngChunk('IHDR', ihdr),
    ...(extras ?? []),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  );
}

function pngChunkTypes(bytes: Uint8Array): string[] {
  const types: string[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length =
      ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
      0;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    types.push(type);
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  return types;
}

function rgbaPixels(
  width: number,
  height: number,
  fn: (x: number, y: number) => readonly [number, number, number, number],
): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fn(x, y);
      const i = (y * width + x) * 4;
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
    }
  }
  return out;
}

function rgbaAt(rgba: Uint8Array, width: number, x: number, y: number): number[] {
  const i = (y * width + x) * 4;
  return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, rgba[i + 3]!];
}

function pixelAt(image: { width: number; height: number; rgba: Uint8Array }, x: number, y: number): number[] {
  return rgbaAt(image.rgba, image.width, x, y);
}

function meanAbsError(actual: Uint8Array, expected: Uint8Array): number {
  expect(actual.length).toBe(expected.length);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < actual.length; i += 1) {
    // Alpha is compared separately (JPEG decodes to opaque alpha); compare RGB channels here.
    if (i % 4 === 3) continue;
    sum += Math.abs(actual[i]! - expected[i]!);
    count += 1;
  }
  return sum / count;
}

function gradientPixels(width: number, height: number): Uint8Array {
  const dx = Math.max(1, width - 1);
  const dy = Math.max(1, height - 1);
  return rgbaPixels(width, height, (x, y) => [
    Math.round(20 + (x / dx) * 200),
    Math.round(30 + (y / dy) * 180),
    Math.round(60 + ((x + y) / (dx + dy)) * 150),
    255,
  ]);
}

const solidColor = (width: number, height: number, color: readonly [number, number, number, number]) =>
  rgbaPixels(width, height, () => color);

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, 'base64'));
}

function findMarker(bytes: Uint8Array, marker: number): number {
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === marker) return i;
  }
  return -1;
}

// Independent JPEG fixtures produced offline with Pillow 12.3.0 (libjpeg-turbo); no network or
// external fixture files are needed at test time.
const FIXTURE_420_16X16 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzXT/DvT93+ldHp/h3p+7/AErvdP8ADvT93+ldFp/h3p+7/SuTizi/4veOvg7N/h1P/9k=';
const FIXTURE_444_13X9 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAJAA0DAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDgvDXwa+5/on/jtZfXPM+c4Y422949Y0n4Nf6CP9E/Sl9cP3vKONv3PxHfeGeqV5J/DPDH2T1jSf8AjyFSfveUfwT/2Q==';
const FIXTURE_422_14X9 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCAAJAA4DASEAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDBsPAHT91+ldFZ+APk/wBV+lHFfEvvPU6+D8+91anY2Hauis/uV+a8V/Ez4Tg/4Uf/2Q==';
const FIXTURE_GRAY_11X7 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/wAALCAAHAAsBASIA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AOI+AunD/R+B2r7E0XTh/ZVvwPuV/9k=';
const FIXTURE_PROGRESSIVE_16X16 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABQYH/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgT/2gAMAwEAAhADEAAAARXJHZ4X/8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQABBQIf/8QAHREAAQIHAAAAAAAAAAAAAAAAEgADBRUxQlGBkf/aAAgBAwEBPwGIuTYbR3XmF//EABwRAAEDBQAAAAAAAAAAAAAAABIABBEFFSExYf/aAAgBAgEBPwGtNrcGSKeahf/EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEABj8CH//EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEAAT8hH//aAAwDAQACAAMAAAAQs//EABoRAAEFAQAAAAAAAAAAAAAAADEAESFBcYH/2gAIAQMBAT8QpD6hw2iv/8QAGREAAQUAAAAAAAAAAAAAAAAAEQABIYGx/9oACAECAQE/EM8IWOSV/8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQABPxAf/9k=';
const FIXTURE_RESTART_13X9 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAJAA0DAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwDjvDXwz+7/AKP+lZ/Wjw8g4r294//Q1tJ+Gf8Ao3/Hv+lZfWT9Hyziv918R//R9H8M/wANeSfhuQdD/9L6O0n/AI9q8c4Mt/hH/9k=';

// Reference pixels decoded by libjpeg (Pillow) to validate our independent decoder.
const FIXTURE_REF: Record<string, Array<{ x: number; y: number; rgb: readonly [number, number, number] }>> = {
  '420_16x16': [
    { x: 0, y: 0, rgb: [21, 31, 188] },
    { x: 15, y: 0, rgb: [191, 34, 79] },
    { x: 0, y: 15, rgb: [72, 206, 143] },
    { x: 15, y: 15, rgb: [242, 209, 32] },
    { x: 8, y: 8, rgb: [140, 125, 106] },
  ],
  '444_13x9': [
    { x: 0, y: 0, rgb: [11, 19, 30] },
    { x: 12, y: 0, rgb: [222, 21, 99] },
    { x: 0, y: 8, rgb: [9, 228, 126] },
    { x: 12, y: 8, rgb: [223, 228, 196] },
    { x: 6, y: 4, rgb: [122, 123, 117] },
  ],
  '422_14x9': [
    { x: 0, y: 0, rgb: [28, 24, 207] },
    { x: 13, y: 0, rgb: [203, 28, 97] },
    { x: 0, y: 8, rgb: [28, 223, 147] },
    { x: 13, y: 8, rgb: [206, 227, 36] },
    { x: 7, y: 4, rgb: [127, 124, 115] },
  ],
  gray_11x7: [
    { x: 0, y: 0, rgb: [9, 9, 9] },
    { x: 10, y: 0, rgb: [209, 209, 209] },
    { x: 0, y: 6, rgb: [33, 33, 33] },
    { x: 10, y: 6, rgb: [233, 233, 233] },
    { x: 5, y: 3, rgb: [121, 121, 121] },
  ],
};

const PATTERN_420 = (x: number, y: number): readonly [number, number, number] => [
  20 + x * 12 + y * 3,
  30 + y * 12,
  200 - x * 8 - y * 4,
];
const PATTERN_444 = (x: number, y: number): readonly [number, number, number] => [
  10 + x * 18,
  20 + y * 26,
  30 + x * 6 + y * 12,
];
const PATTERN_422 = (x: number, y: number): readonly [number, number, number] => [
  20 + x * 15,
  25 + y * 25,
  220 - x * 10 - y * 8,
];
const PATTERN_GRAY = (x: number, y: number): readonly [number, number, number] => {
  const g = 10 + x * 20 + y * 4;
  return [g, g, g];
};

// ---------------------------------------------------------------------------
// PNG encode / decode
// ---------------------------------------------------------------------------

describe('image-codec: PNG', () => {
  it('round-trips non-square RGBA8 with alpha, is deterministic and emits only standard chunks', () => {
    const width = 13;
    const height = 7;
    const alpha = [0, 1, 64, 128, 254, 255] as const;
    const rgba = rgbaPixels(width, height, (x, y) => [
      (x * 17 + y * 5) % 256,
      (x * 3 + y * 29) % 256,
      (x * 11 + y * 7) % 256,
      alpha[(x + y) % alpha.length]!,
    ]);
    const encoded = encodePng(rgba, width, height);
    expect(Array.from(encoded.subarray(0, 8))).toEqual([...PNG_SIG]);
    expect(pngChunkTypes(encoded)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(detectImageMime(encoded)).toBe('image/png');
    expect(imageDimensions(encoded)).toEqual({ width, height, mime: 'image/png' });

    const decoded = decodeImage(encoded);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(decoded.rgba).toEqual(rgba);
    // Transparency and semi-transparency survive untouched (no premultiplication).
    expect(pixelAt(decoded, 0, 0)[3]).toBe(0);
    expect(pixelAt(decoded, 1, 0)[3]).toBe(1);
    expect(pixelAt(decoded, 3, 0)[3]).toBe(128);

    // Determinism: same pixels -> byte-identical PNG. Decoding twice is identical too.
    expect(encodePng(rgba, width, height)).toEqual(encoded);
    expect(decodeImage(encoded).rgba).toEqual(decoded.rgba);

    // 1x1 with partial alpha is the smallest valid case.
    const single = new Uint8Array([10, 20, 30, 40]);
    const singlePng = encodePng(single, 1, 1);
    expect(imageDimensions(singlePng)).toEqual({ width: 1, height: 1, mime: 'image/png' });
    expect(decodeImage(singlePng).rgba).toEqual(single);
  });

  it('reconstructs all PNG filter types 0-4 on non-square RGBA, RGB and grayscale+alpha images', () => {
    const cases: Array<{ width: number; height: number; colorType: number; bpp: number }> = [
      { width: 7, height: 5, colorType: 6, bpp: 4 },
      { width: 9, height: 6, colorType: 2, bpp: 3 },
      { width: 5, height: 5, colorType: 4, bpp: 2 },
    ];
    for (const { width, height, colorType, bpp } of cases) {
      const samples = new Uint8Array(width * height * bpp);
      for (let i = 0; i < samples.length; i += 1) samples[i] = (i * 37 + (i >> 3) * 11 + 7) & 0xff;
      // Row filters 0,1,2,3,4,... force every reconstruction branch across row/bpp edges.
      const filtered = filterScan(samples, width, height, bpp, (row) => row % 5);
      const compressed = new Uint8Array(deflateSync(filtered));
      const png = assemblePng(pngHeader(width, height, 8, colorType), compressed);
      const decoded = decodeImage(png);
      expect(decoded.width).toBe(width);
      expect(decoded.height).toBe(height);
      const pixelCount = width * height;
      if (colorType === 6) {
        expect(decoded.rgba).toEqual(samples);
      } else if (colorType === 2) {
        for (let i = 0; i < pixelCount; i += 1) {
          expect(Array.from(decoded.rgba.subarray(i * 4, i * 4 + 4))).toEqual([
            samples[i * 3]!,
            samples[i * 3 + 1]!,
            samples[i * 3 + 2]!,
            255,
          ]);
        }
      } else {
        for (let i = 0; i < pixelCount; i += 1) {
          const gray = samples[i * 2]!;
          expect(Array.from(decoded.rgba.subarray(i * 4, i * 4 + 4))).toEqual([
            gray,
            gray,
            gray,
            samples[i * 2 + 1]!,
          ]);
        }
      }
    }
  });

  it('expands 8-bit grayscale and RGB PNGs to RGBA8 with opaque alpha', () => {
    const width = 6;
    const height = 4;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i += 1) gray[i] = (i * 23 + 5) & 0xff;
    const grayPng = assemblePng(
      pngHeader(width, height, 8, 0),
      new Uint8Array(deflateSync(filterScan(gray, width, height, 1, (row) => row % 5))),
    );
    const decodedGray = decodeImage(grayPng);
    for (let i = 0; i < gray.length; i += 1) {
      expect(Array.from(decodedGray.rgba.subarray(i * 4, i * 4 + 4))).toEqual([
        gray[i]!,
        gray[i]!,
        gray[i]!,
        255,
      ]);
    }

    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < rgb.length; i += 1) rgb[i] = (i * 19 + 3) & 0xff;
    const rgbPng = assemblePng(
      pngHeader(width, height, 8, 2),
      new Uint8Array(deflateSync(filterScan(rgb, width, height, 3, (row) => row % 5))),
    );
    const decodedRgb = decodeImage(rgbPng);
    for (let i = 0; i < width * height; i += 1) {
      expect(Array.from(decodedRgb.rgba.subarray(i * 4, i * 4 + 4))).toEqual([
        rgb[i * 3]!,
        rgb[i * 3 + 1]!,
        rgb[i * 3 + 2]!,
        255,
      ]);
    }
  });

  it('ignores ancillary chunks and accepts IDAT split across multiple chunks', () => {
    const width = 8;
    const height = 5;
    const rgba = rgbaPixels(width, height, (x, y) => [x * 20, y * 30, 100, 255]);
    const filtered = filterScan(rgba, width, height, 4, () => 0);
    const compressed = new Uint8Array(deflateSync(filtered));
    const middle = Math.floor(compressed.length / 2);
    const textPayload = Uint8Array.from('Comment\0generated test chunk', (c) => c.charCodeAt(0));
    const png = concatBytes(
      Uint8Array.from(PNG_SIG),
      pngChunk('IHDR', pngHeader(width, height)),
      pngChunk('tEXt', textPayload),
      pngChunk('IDAT', compressed.subarray(0, middle)),
      pngChunk('IDAT', compressed.subarray(middle)),
      pngChunk('IEND', new Uint8Array(0)),
    );
    expect(decodeImage(png).rgba).toEqual(rgba);

    // Unknown critical chunks (uppercase first letter) must be rejected rather than skipped.
    const unknown = Uint8Array.from('ABCD', (c) => c.charCodeAt(0));
    const criticalPng = concatBytes(
      Uint8Array.from(PNG_SIG),
      pngChunk('IHDR', pngHeader(width, height)),
      pngChunk('ABCD', new Uint8Array(0)),
      pngChunk('IDAT', compressed),
      pngChunk('IEND', new Uint8Array(0)),
    );
    expect(unknown.length).toBe(4);
    expect(() => decodeImage(criticalPng)).toThrow(/unsupported critical PNG chunk ABCD/);
  });

  it('rejects unsupported PNG bit depth, color type and interlace modes explicitly', () => {
    const compressed = new Uint8Array(deflateSync(new Uint8Array(16)));
    const withHeader = (header: Uint8Array) => assemblePng(header, compressed);
    expect(() => decodeImage(withHeader(pngHeader(2, 2, 16, 0)))).toThrow(/unsupported PNG bit depth 16/);
    expect(() => decodeImage(withHeader(pngHeader(2, 2, 8, 3)))).toThrow(/unsupported PNG color type 3/);
    expect(() => decodeImage(withHeader(pngHeader(2, 2, 8, 6, 1)))).toThrow(
      /interlaced PNG is not supported/,
    );
    expect(() => decodeImage(withHeader(pngHeader(2, 2, 8, 6, 2)))).toThrow(
      /unsupported PNG interlace method 2/,
    );
  });

  it('rejects PNG CRC corruption, truncation, bad filters, bad zlib data and missing chunks', () => {
    const rgba = rgbaPixels(7, 5, (x, y) => [x * 30, y * 40, 90, 255]);
    const valid = encodePng(rgba, 7, 5);

    // Corrupt payload bytes without updating CRC -> CRC mismatch in that chunk.
    const badCrc = valid.slice();
    badCrc[20] = badCrc[20]! ^ 0x01;
    expect(() => decodeImage(badCrc)).toThrow(/PNG CRC mismatch in IHDR/);

    // Corrupt the stored CRC of a valid payload -> CRC mismatch.
    const badStoredCrc = valid.slice();
    badStoredCrc[valid.length - 1] = badStoredCrc[valid.length - 1]! ^ 0xff;
    expect(() => decodeImage(badStoredCrc)).toThrow(/PNG CRC mismatch in IEND/);

    for (const cut of [0, 4, 8, 20, 33, valid.length - 12, valid.length - 4, valid.length - 1]) {
      expect(() => decodeImage(valid.subarray(0, cut))).toThrow();
    }
    expect(valid[8]).toBe(0);
    expect(valid.length).toBeGreaterThan(40);

    const raw = filterScan(rgba, 7, 5, 4, () => 0);
    raw[0] = 7; // unsupported filter type on the first row
    const badFilter = assemblePng(pngHeader(7, 5), new Uint8Array(deflateSync(raw)));
    expect(() => decodeImage(badFilter)).toThrow(/unsupported PNG filter type 7 on row 0/);

    const badZlib = assemblePng(pngHeader(7, 5), new Uint8Array([1, 2, 3, 4]));
    expect(() => decodeImage(badZlib)).toThrow(/PNG IDAT zlib decompression failed/);

    // Valid zlib stream that inflates to fewer bytes than the header requires.
    const shortRaw = filterScan(rgba, 7, 5, 4, () => 0).subarray(0, 5 * 29 - 1);
    const shortPng = assemblePng(pngHeader(7, 5), new Uint8Array(deflateSync(shortRaw)));
    expect(() => decodeImage(shortPng)).toThrow(/PNG image data size mismatch/);

    // Inflating beyond the declared geometry is cut off by maxOutputLength.
    const longRaw = new Uint8Array(5 * 29 + 8);
    const longPng = assemblePng(pngHeader(7, 5), new Uint8Array(deflateSync(longRaw)));
    expect(() => decodeImage(longPng)).toThrow(/PNG IDAT zlib decompression failed|size mismatch/);

    const noIend = concatBytes(
      Uint8Array.from(PNG_SIG),
      pngChunk('IHDR', pngHeader(1, 1)),
      pngChunk('IDAT', new Uint8Array(deflateSync(new Uint8Array(5)))),
    );
    expect(() => decodeImage(noIend)).toThrow(/truncated PNG: missing IEND chunk/);

    const noIdat = concatBytes(
      Uint8Array.from(PNG_SIG),
      pngChunk('IHDR', pngHeader(1, 1)),
      pngChunk('IEND', new Uint8Array(0)),
    );
    expect(() => decodeImage(noIdat)).toThrow(/missing IDAT image data/);
  });

  it('enforces the default 8_294_400 pixel cap, override limits, maxBytes and RGBA shape checks', () => {
    const rgba = rgbaPixels(4, 4, () => [1, 2, 3, 255]);
    const png = encodePng(rgba, 4, 4);
    const overByOne = 4 * 4 - 1;
    expect(() => decodeImage(png, { maxPixels: overByOne })).toThrow(
      new RegExp(`PNG pixel count 16 exceeds the limit ${overByOne}`),
    );
    expect(decodeImage(png, { maxPixels: 16 }).rgba).toEqual(rgba);
    expect(() => decodeImage(png, { maxBytes: png.length - 1 })).toThrow(
      /image byte length .* exceeds the limit/,
    );
    expect(decodeImage(png, { maxBytes: png.length }).width).toBe(4);
    expect(() => decodeImage(png, { maxPixels: -1 })).toThrow(RangeError);
    expect(() => decodeImage(png, { maxBytes: 1.5 })).toThrow(RangeError);

    // Header-only PNGs exercise the pixel guard before any compressed payload is required to exist.
    const headerOnly = (width: number, height: number) =>
      concatBytes(
        Uint8Array.from(PNG_SIG),
        pngChunk('IHDR', pngHeader(width, height)),
        pngChunk('IEND', new Uint8Array(0)),
      );
    const atLimit = 8_294_400;
    expect(() => decodeImage(headerOnly(2880, 2881))).toThrow(/exceeds the limit 8294400/);
    // Exactly at the cap the pixel check passes and decoding proceeds to the next validation error.
    expect(() => decodeImage(headerOnly(2880, 2880))).toThrow(/missing IDAT image data/);

    expect(() => encodePng(rgba.subarray(1), 4, 4)).toThrow(RangeError);
    expect(() => encodePng(rgba, 5, 4)).toThrow(RangeError);
    expect(() => encodePng(rgba, 0, 0)).toThrow(RangeError);
    expect(() => encodePng(rgba, -1, 4)).toThrow(RangeError);
    expect(() => encodePng(rgba, 4.5, 4)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// JPEG encode / decode
// ---------------------------------------------------------------------------

describe('image-codec: JPEG encoder', () => {
  it('round-trips solid and gradient images at aligned, unaligned and non-square sizes', () => {
    const sizes: Array<[number, number]> = [
      [1, 1],
      [7, 5],
      [8, 8],
      [16, 16],
      [17, 9],
      [9, 17],
      [31, 23],
      [32, 24],
      [33, 8],
    ];
    for (const [width, height] of sizes) {
      const solid = solidColor(width, height, [210, 70, 30, 255]);
      const encodedSolid = encodeJpeg(solid, width, height);
      expect(detectImageMime(encodedSolid)).toBe('image/jpeg');
      expect(imageDimensions(encodedSolid)).toEqual({ width, height, mime: 'image/jpeg' });
      const decodedSolid = decodeImage(encodedSolid);
      expect(decodedSolid.width).toBe(width);
      expect(decodedSolid.height).toBe(height);
      expect(decodedSolid.rgba.length).toBe(width * height * 4);
      expect(meanAbsError(decodedSolid.rgba, solid)).toBeLessThan(5);
      for (let i = 3; i < decodedSolid.rgba.length; i += 4) expect(decodedSolid.rgba[i]).toBe(255);

      const gradient = gradientPixels(width, height);
      const encoded = encodeJpeg(gradient, width, height);
      expect(imageDimensions(encoded)).toEqual({ width, height, mime: 'image/jpeg' });
      const decoded = decodeImage(encoded);
      expect(decoded.width).toBe(width);
      expect(decoded.height).toBe(height);
      expect(meanAbsError(decoded.rgba, gradient)).toBeLessThan(10);
      // Grayscale gradients with low chroma keep solid-area colors close after 4:2:0 subsampling.
      if (width >= 16 && height >= 16) {
        expect(meanAbsError(decoded.rgba, gradient)).toBeLessThan(6);
      }
    }
  });

  it('emits baseline SOF0 4:2:0 structure, no EXIF/ICC metadata, and deterministic bytes', () => {
    const width = 19;
    const height = 11;
    const rgba = gradientPixels(width, height);
    const encoded = encodeJpeg(rgba, width, height);
    expect(encoded[0]).toBe(0xff);
    expect(encoded[1]).toBe(0xd8);
    expect(Array.from(encoded.subarray(encoded.length - 2))).toEqual([0xff, 0xd9]);

    const sof = findMarker(encoded, 0xc0);
    expect(sof).toBeGreaterThan(0);
    expect(encoded[sof + 2]).toBe(0x00);
    expect(encoded[sof + 3]).toBe(0x11); // SOF0 payload is 15 bytes (3 components)
    expect(encoded[sof + 4]).toBe(8); // 8-bit precision
    expect(encoded[sof + 5]! * 256 + encoded[sof + 6]!).toBe(height);
    expect(encoded[sof + 7]! * 256 + encoded[sof + 8]!).toBe(width);
    expect(encoded[sof + 9]).toBe(3);
    expect(Array.from(encoded.subarray(sof + 10, sof + 19))).toEqual([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    // No progressive SOF2 or EXIF/ICC/COM metadata markers are emitted.
    expect(findMarker(encoded, 0xc2)).toBe(-1);
    const latin1 = Buffer.from(encoded).toString('latin1');
    expect(latin1).not.toContain('Exif');
    expect(latin1).not.toContain('ICC_PROFILE');
    expect(latin1).not.toContain('http://ns.adobe.com');
    expect(latin1).not.toContain('Photoshop');
    expect(encoded[2]).toBe(0xff);
    expect(encoded[3]).toBe(0xe0);
    expect(findMarker(encoded, 0xda)).toBeGreaterThan(sof);

    // Same pixels + same quality => byte-identical output; default quality is 85.
    expect(encodeJpeg(rgba, width, height)).toEqual(encoded);
    expect(encodeJpeg(rgba, width, height, 85)).toEqual(encoded);
    expect(encodeJpeg(rgba, width, height, 40)).not.toEqual(encoded);

    // Higher quality reduces quantisation error and usually increases size.
    const low = encodeJpeg(rgba, width, height, 25);
    const high = encodeJpeg(rgba, width, height, 95);
    expect(meanAbsError(decodeImage(high).rgba, rgba)).toBeLessThan(
      meanAbsError(decodeImage(low).rgba, rgba),
    );
    expect(high.length).toBeGreaterThan(low.length);

    expect(() => encodeJpeg(rgba, width, height, Number.NaN)).toThrow(RangeError);
  });
});

describe('image-codec: JPEG decoder', () => {
  it('decodes external Pillow JPEG fixtures for YCbCr 4:2:0, 4:2:2, 4:4:4 and grayscale', () => {
    const fixtures: Array<{
      key: keyof typeof FIXTURE_REF;
      base64: string;
      width: number;
      height: number;
      pattern: (x: number, y: number) => readonly [number, number, number];
      maxMae: number;
      tolerance: number;
    }> = [
      {
        key: '420_16x16',
        base64: FIXTURE_420_16X16,
        width: 16,
        height: 16,
        pattern: PATTERN_420,
        maxMae: 5,
        tolerance: 12,
      },
      {
        key: '444_13x9',
        base64: FIXTURE_444_13X9,
        width: 13,
        height: 9,
        pattern: PATTERN_444,
        maxMae: 4,
        tolerance: 8,
      },
      {
        key: '422_14x9',
        base64: FIXTURE_422_14X9,
        width: 14,
        height: 9,
        pattern: PATTERN_422,
        maxMae: 5,
        tolerance: 12,
      },
      {
        key: 'gray_11x7',
        base64: FIXTURE_GRAY_11X7,
        width: 11,
        height: 7,
        pattern: PATTERN_GRAY,
        maxMae: 3,
        tolerance: 5,
      },
    ];
    for (const fixture of fixtures) {
      const bytes = fromBase64(fixture.base64);
      expect(detectImageMime(bytes)).toBe('image/jpeg');
      expect(imageDimensions(bytes)).toEqual({
        width: fixture.width,
        height: fixture.height,
        mime: 'image/jpeg',
      });
      const decoded = decodeImage(bytes);
      expect(decoded.width).toBe(fixture.width);
      expect(decoded.height).toBe(fixture.height);
      expect(decoded.rgba.length).toBe(fixture.width * fixture.height * 4);
      for (let i = 3; i < decoded.rgba.length; i += 4) expect(decoded.rgba[i]).toBe(255);

      const original = rgbaPixels(fixture.width, fixture.height, (x, y) => [...fixture.pattern(x, y), 255]);
      expect(meanAbsError(decoded.rgba, original)).toBeLessThan(fixture.maxMae);

      // Spot-check against libjpeg-decoded reference pixels; allows for chroma upsampling differences.
      for (const sample of FIXTURE_REF[fixture.key]!) {
        const actual = pixelAt(decoded, sample.x, sample.y);
        for (let channel = 0; channel < 3; channel += 1) {
          expect(Math.abs(actual[channel]! - sample.rgb[channel]!)).toBeLessThanOrEqual(fixture.tolerance);
        }
      }
    }
  });

  it('honours DRI/RST restart markers', () => {
    const restartBytes = fromBase64(FIXTURE_RESTART_13X9);
    expect(findMarker(restartBytes, 0xdd)).toBeGreaterThan(0);
    const dri = findMarker(restartBytes, 0xdd);
    expect(restartBytes[dri + 4]! * 256 + restartBytes[dri + 5]!).toBe(1);
    expect(findMarker(restartBytes, 0xd0)).toBeGreaterThan(0);
    const decodedRestart = decodeImage(restartBytes);
    expect(decodedRestart.width).toBe(13);
    expect(decodedRestart.height).toBe(9);
    const original = rgbaPixels(13, 9, (x, y) => [...PATTERN_444(x, y), 255]);
    expect(meanAbsError(decodedRestart.rgba, original)).toBeLessThan(6);
    // Restart intervals reset predictors but must not change the picture: compare to the non-restart fixture.
    const withoutRestart = decodeImage(fromBase64(FIXTURE_444_13X9));
    expect(meanAbsError(decodedRestart.rgba, withoutRestart.rgba)).toBeLessThan(8);
  });

  it('rejects progressive and other non-baseline JPEG frame types explicitly', () => {
    const progressive = fromBase64(FIXTURE_PROGRESSIVE_16X16);
    expect(detectImageMime(progressive)).toBe('image/jpeg');
    expect(imageDimensions(progressive)).toEqual({ width: 16, height: 16, mime: 'image/jpeg' });
    expect(() => decodeImage(progressive)).toThrow(/progressive JPEG \(SOF2\) is not supported/);

    const baseline = encodeJpeg(gradientPixels(16, 16), 16, 16);
    const extended = baseline.slice();
    const sof = findMarker(extended, 0xc0);
    extended[sof + 1] = 0xc1; // declare extended sequential SOF1 while keeping the rest identical
    expect(() => decodeImage(extended)).toThrow(/unsupported JPEG frame type SOF1/);
  });

  it('throws bounded errors for truncated, oversized and corrupt JPEG input', () => {
    const width = 17;
    const height = 9;
    const encoded = encodeJpeg(gradientPixels(width, height), width, height);

    for (const cut of [
      0,
      1,
      2,
      3,
      20,
      100,
      200,
      encoded.length - 3,
      encoded.length - 2,
      encoded.length - 1,
    ]) {
      expect(() => decodeImage(encoded.subarray(0, cut))).toThrow();
    }

    // limits.maxPixels for JPEG is enforced while parsing SOF0, before any block is decoded.
    expect(() => decodeImage(encoded, { maxPixels: width * height - 1 })).toThrow(
      new RegExp(`JPEG pixel count ${width * height} exceeds the limit ${width * height - 1}`),
    );
    expect(decodeImage(encoded, { maxPixels: width * height }).width).toBe(width);
    expect(() => decodeImage(encoded, { maxBytes: encoded.length - 1 })).toThrow(
      /image byte length .* exceeds/,
    );

    // Patch SOF0 dimensions to exceed the default 8_294_400 cap: the guard must fire before entropy decoding.
    const huge = encoded.slice();
    const sof = findMarker(huge, 0xc0);
    huge[sof + 5] = 0x20; // height = 8192
    huge[sof + 6] = 0x00;
    huge[sof + 7] = 0x20; // width = 8192
    huge[sof + 8] = 0x00;
    expect(() => decodeImage(huge)).toThrow(/JPEG pixel count 67108864 exceeds the limit 8294400/);

    // Corrupt the first entropy byte: its Huffman prefix cannot match any code and must throw, not loop.
    const sos = findMarker(encoded, 0xda);
    const scanStart = sos + 2 + ((encoded[sos + 2]! << 8) | encoded[sos + 3]!);
    for (let i = sos; i < scanStart; i += 1) expect(encoded[i]).toBeTypeOf('number');
    const corruptScan = encoded.slice();
    corruptScan[scanStart] = 0xff;
    corruptScan[scanStart + 1] = 0xd9; // marker where entropy data is required
    expect(() => decodeImage(corruptScan)).toThrow(/JPEG|marker|truncated/);
  });

  it('decodes a minimal handcrafted grayscale JPEG and rejects invalid Huffman codes/tables', () => {
    // Helpers to build tiny baseline grayscale JPEGs with custom DHT/entropy payloads.
    const segment = (marker: number, payload: number[]): number[] => [
      0xff,
      marker,
      ((payload.length + 2) >> 8) & 0xff,
      (payload.length + 2) & 0xff,
      ...payload,
    ];
    const build = (scanBytes: number[], dhtExtra?: number[][]): Uint8Array => {
      const bytes: number[] = [0xff, 0xd8];
      // DQT: 8-bit table id 0, all 64 quantizers = 1 (stored zig-zag order).
      bytes.push(...segment(0xdb, [0x00, ...new Array<number>(64).fill(1)]));
      // SOF0: 8-bit grayscale 8x8, one component (id 1, 1x1 sampling, quant table 0).
      bytes.push(...segment(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]));
      // DHT header: one code at length 1 then 15 zero counts.
      const singleCodeCounts = [1, ...new Array<number>(15).fill(0)];
      // DC table 0: exactly one 1-bit code ('0') mapped to DC category 0.
      bytes.push(...segment(0xc4, [0x00, ...singleCodeCounts, 0x00]));
      // AC table 0: exactly one 1-bit code ('0') mapped to EOB (symbol 0x00).
      bytes.push(...segment(0xc4, [0x10, ...singleCodeCounts, 0x00]));
      for (const payload of dhtExtra ?? []) bytes.push(...segment(0xc4, payload));
      // SOS: one component, both tables 0, baseline spectral selection.
      bytes.push(...segment(0xda, [1, 1, 0x00, 0, 63, 0]));
      bytes.push(...scanBytes);
      bytes.push(0xff, 0xd9);
      return Uint8Array.from(bytes);
    };

    // Entropy "0" (DC category 0) + "0" (EOB) + 1-bit padding = 0b00111111 -> one flat mid-gray block.
    const valid = build([0x3f]);
    const decoded = decodeImage(valid);
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(8);
    expect(Array.from(decoded.rgba.subarray(0, 4))).toEqual([128, 128, 128, 255]);
    expect(pixelAt(decoded, 7, 7)).toEqual([128, 128, 128, 255]);

    // First bit is '1', but the only code is '0': after 16 bits no code matches -> explicit Huffman error.
    expect(() => decodeImage(build([0x80, 0x00]))).toThrow(/invalid JPEG Huffman code/);

    // A DHT claiming three 1-bit codes is oversubscribed (can only hold two prefixes).
    expect(() => decodeImage(build([0x3f], [[0x00, 3, ...new Array<number>(15).fill(0), 0, 0, 0]]))).toThrow(
      /oversubscribed/,
    );
  });
});

// ---------------------------------------------------------------------------
// Header probes
// ---------------------------------------------------------------------------

describe('image-codec: MIME and dimension detection', () => {
  it('detects MIME from signatures and returns null for unknown/truncated signatures', () => {
    const png = encodePng(
      rgbaPixels(3, 2, () => [0, 0, 0, 255]),
      3,
      2,
    );
    const jpeg = encodeJpeg(gradientPixels(3, 2), 3, 2);
    expect(detectImageMime(png)).toBe('image/png');
    expect(detectImageMime(jpeg)).toBe('image/jpeg');
    expect(detectImageMime(png.subarray(0, 8))).toBe('image/png');
    expect(detectImageMime(png.subarray(0, 7))).toBeNull();
    expect(detectImageMime(jpeg.subarray(0, 2))).toBe('image/jpeg');
    expect(detectImageMime(new Uint8Array([0xff]))).toBeNull();
    expect(detectImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull();
    expect(detectImageMime(new Uint8Array(0))).toBeNull();
  });

  it('reads dimensions from headers without decoding the whole file', () => {
    const width = 37;
    const height = 21;
    const png = encodePng(
      rgbaPixels(width, height, (x, y) => [x, y, 0, 255]),
      width,
      height,
    );
    const pngHeaderOnly = png.subarray(0, 33); // signature + 25-byte IHDR chunk, no IDAT/IEND
    expect(imageDimensions(pngHeaderOnly)).toEqual({ width, height, mime: 'image/png' });
    expect(() => decodeImage(pngHeaderOnly)).toThrow(/missing IEND/);

    const jpeg = encodeJpeg(gradientPixels(width, height), width, height);
    const sof = findMarker(jpeg, 0xc0);
    const sofLength = (jpeg[sof + 2]! << 8) | jpeg[sof + 3]!;
    const jpegHeaderOnly = jpeg.subarray(0, sof + 2 + sofLength);
    expect(imageDimensions(jpegHeaderOnly)).toEqual({ width, height, mime: 'image/jpeg' });
    expect(() => decodeImage(jpegHeaderOnly)).toThrow();

    // Progressive JPEGs still expose their dimensions through the lightweight probe.
    expect(imageDimensions(fromBase64(FIXTURE_PROGRESSIVE_16X16))).toEqual({
      width: 16,
      height: 16,
      mime: 'image/jpeg',
    });

    // Malformed or incomplete headers return null instead of guessing.
    expect(imageDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(imageDimensions(Uint8Array.from(PNG_SIG))).toBeNull();
    expect(imageDimensions(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00]))).toBeNull();
    expect(imageDimensions(png.subarray(0, 20))).toBeNull();

    // Unrecognized formats never decode.
    expect(() => decodeImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toThrow(
      /unsupported or unrecognized image format/,
    );
    expect(() => decodeImage(new Uint8Array(0))).toThrow(/unsupported or unrecognized image format/);
  });
});

// ---------------------------------------------------------------------------
// Masks and thumbnails
// ---------------------------------------------------------------------------

describe('image-codec: maskImageRegions', () => {
  const width = 10;
  const height = 8;
  const makeImage = () => rgbaPixels(width, height, (x, y) => [10 + x, 20 + y, 30 + x + y, 40 + x + y]);

  it('outward-rounds rectangles, clips to image bounds, counts only effective rects and never mutates input', () => {
    const rgba = makeImage();
    const snapshot = rgba.slice();
    const rects = [
      { x: 1.2, y: 2.1, w: 2.5, h: 1.1 }, // -> x 1..3, y 2..3
      { x: -1.5, y: -2, w: 3, h: 4 }, // -> clipped x 0..1, y 0..1
      { x: 8, y: 6, w: 5, h: 5 }, // -> clipped x 8..9, y 6..7
      { x: 2.5, y: 1.5, w: 1, h: 1 }, // -> x 2..3, y 1..2
      { x: 10, y: 0, w: 2, h: 2 }, // entirely outside right
      { x: 0, y: 8, w: 2, h: 2 }, // entirely outside bottom
      { x: -5, y: 0, w: 2, h: 2 }, // entirely outside left
      { x: 0, y: -5, w: 2, h: 2 }, // entirely outside top
      { x: 0, y: 0, w: 0, h: 5 }, // empty width
      { x: 0, y: 0, w: 5, h: -2 }, // negative height
      { x: 9.9, y: 7.9, w: 100, h: 100 }, // visible sliver at bottom-right
    ];
    const result = maskImageRegions(rgba, width, height, rects);
    expect(result.masks).toBe(5);
    expect(result.rgba).not.toBe(rgba);
    expect(rgba).toEqual(snapshot); // original pixels untouched

    const masked = new Set<string>();
    const addRect = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) masked.add(`${x},${y}`);
    };
    addRect(1, 2, 4, 4);
    addRect(0, 0, 2, 2);
    addRect(8, 6, 10, 8);
    addRect(2, 1, 4, 3);
    addRect(9, 7, 10, 8);

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pixel = rgbaAt(result.rgba, width, x, y);
        if (masked.has(`${x},${y}`)) {
          expect(pixel).toEqual([0, 0, 0, 255]);
        } else {
          const expectedIndex = (y * width + x) * 4;
          expect(pixel).toEqual(Array.from(snapshot.subarray(expectedIndex, expectedIndex + 4)));
        }
      }
    }

    // Deterministic and independent copies on repeat calls.
    const again = maskImageRegions(rgba, width, height, rects);
    expect(again.masks).toBe(result.masks);
    expect(again.rgba).toEqual(result.rgba);
    expect(again.rgba).not.toBe(result.rgba);
  });

  it('masks every pixel a fractional rectangle touches and supports full-frame coverage', () => {
    const rgba = makeImage();
    const tiny = maskImageRegions(rgba, width, height, [{ x: 3.01, y: 4.01, w: 0.1, h: 0.1 }]);
    expect(tiny.masks).toBe(1);
    for (let i = 0; i < tiny.rgba.length; i += 4) {
      const pixelIndex = i / 4;
      const x = pixelIndex % width;
      const y = Math.floor(pixelIndex / width);
      if (x === 3 && y === 4) expect(Array.from(tiny.rgba.subarray(i, i + 4))).toEqual([0, 0, 0, 255]);
      else expect(tiny.rgba[i]).toBe(rgba[i]);
    }

    const whole = maskImageRegions(rgba, width, height, [{ x: -100.25, y: -50.5, w: 500.75, h: 400.25 }]);
    expect(whole.masks).toBe(1);
    for (let i = 0; i < whole.rgba.length; i += 4) {
      expect(Array.from(whole.rgba.subarray(i, i + 4))).toEqual([0, 0, 0, 255]);
    }
    // A full mask over already-black pixels still counts as an effective rectangle.
    const doubleMask = maskImageRegions(whole.rgba, width, height, [{ x: 0, y: 0, w: 1, h: 1 }]);
    expect(doubleMask.masks).toBe(1);
    expect(rgbaAt(doubleMask.rgba, width, 0, 0)).toEqual([0, 0, 0, 255]);
  });

  it('validates RGBA length/dimensions and fails closed on non-finite geometry', () => {
    const rgba = makeImage();
    expect(() => maskImageRegions(rgba.subarray(0, rgba.length - 4), width, height, [])).toThrow(RangeError);
    expect(() => maskImageRegions(rgba, width + 1, height, [])).toThrow(RangeError);
    expect(() => maskImageRegions(rgba, width, height, [{ x: Number.NaN, y: 0, w: 1, h: 1 }])).toThrow(
      RangeError,
    );
    expect(() => maskImageRegions(rgba, width, height, [{ x: 0, y: 0, w: Infinity, h: 1 }])).toThrow(
      RangeError,
    );
    // An empty rectangle list returns an unchanged, separate copy and zero masks.
    const untouched = maskImageRegions(rgba, width, height, []);
    expect(untouched.masks).toBe(0);
    expect(untouched.rgba).toEqual(rgba);
    expect(untouched.rgba).not.toBe(rgba);
  });

  it('in_place paints the caller-owned buffer without allocating a replacement', () => {
    const rgba = makeImage();
    const result = maskImageRegions(rgba, width, height, [{ x: 1, y: 2, w: 2, h: 2 }], {
      in_place: true,
    });
    expect(result.masks).toBe(1);
    expect(result.rgba).toBe(rgba);
    const image = { rgba: result.rgba, width, height };
    expect(pixelAt(image, 1, 2)).toEqual([0, 0, 0, 255]);
    expect(pixelAt(image, 0, 0)).toEqual([10, 20, 30, 40]);
  });
});

describe('image-codec: resizeDecodedNearest', () => {
  it('returns a defensive copy by default and reuses an owned small buffer with in_place', () => {
    const source = rgbaPixels(2, 2, (x, y) => [x, y, 0, 255]);
    const copied = resizeDecodedNearest(source, 2, 2, 4);
    expect(copied.rgba).not.toBe(source);
    expect(copied.rgba).toEqual(source);
    const reused = resizeDecodedNearest(source, 2, 2, 4, { in_place: true });
    expect(reused.rgba).toBe(source);
    expect(reused.width).toBe(2);
    expect(reused.height).toBe(2);
  });

  it('nearest-neighbour downscales to the long-edge bound and keeps aspect ratio', () => {
    const source = rgbaPixels(4, 2, (x, y) => [x * 50, y * 100, x + y, 200 + x * 10 + y]);
    const resized = resizeDecodedNearest(source, 4, 2, 2);
    expect(resized.width).toBe(2);
    expect(resized.height).toBe(1);
    expect(resized.rgba).not.toBe(source);
    // Center-sampling mapping: dx=0 -> sx=1, dx=1 -> sx=3, dy=0 -> sy=1.
    expect(pixelAt(resized, 0, 0)).toEqual([50, 100, 2, 211]);
    expect(pixelAt(resized, 1, 0)).toEqual([150, 100, 4, 231]);

    const wide = rgbaPixels(5, 3, (x, y) => [x * 40, y * 80, 7, 255]);
    const wideResized = resizeDecodedNearest(wide, 5, 3, 2);
    expect(wideResized.width).toBe(2);
    expect(wideResized.height).toBe(1);
    expect(pixelAt(wideResized, 0, 0)).toEqual([40, 80, 7, 255]); // (sx=1, sy=1)
    expect(pixelAt(wideResized, 1, 0)).toEqual([120, 80, 7, 255]); // (sx=3, sy=1)

    const portrait = rgbaPixels(3, 5, (x, y) => [x, y * 30, 0, 255]);
    const portraitResized = resizeDecodedNearest(portrait, 3, 5, 3);
    expect(portraitResized.width).toBe(2);
    expect(portraitResized.height).toBe(3);
    expect(Math.max(portraitResized.width, portraitResized.height)).toBeLessThanOrEqual(3);
    // Nearest mapping for portrait: sy = floor((dy+0.5)*5/3) -> 0,2,4 ; sx = floor((dx+0.5)*3/2) -> 0,2.
    expect(pixelAt(portraitResized, 0, 0)).toEqual([0, 0, 0, 255]);
    expect(pixelAt(portraitResized, 1, 2)).toEqual([2, 120, 0, 255]);

    // Deterministic output.
    expect(resizeDecodedNearest(source, 4, 2, 2).rgba).toEqual(resized.rgba);
  });

  it('does not upscale and returns a defensive copy when already within the bound', () => {
    const source = rgbaPixels(4, 2, (x, y) => [x * 10, y * 20, 5, 255]);
    const same = resizeDecodedNearest(source, 4, 2, 4);
    expect(same.width).toBe(4);
    expect(same.height).toBe(2);
    expect(same.rgba).toEqual(source);
    expect(same.rgba).not.toBe(source);
    same.rgba[0] = 99;
    expect(source[0]).toBe(0);

    const largerBound = resizeDecodedNearest(source, 4, 2, 100);
    expect(largerBound.width).toBe(4);
    expect(largerBound.height).toBe(2);
    expect(largerBound.rgba).toEqual(source);
  });

  it('rejects mismatched buffers, non-positive bounds and invalid dimensions', () => {
    const source = rgbaPixels(4, 2, () => [0, 0, 0, 255]);
    expect(() => resizeDecodedNearest(source.subarray(1), 4, 2, 2)).toThrow(RangeError);
    expect(() => resizeDecodedNearest(source, 4, 2, 0)).toThrow(RangeError);
    expect(() => resizeDecodedNearest(source, 4, 2, -3)).toThrow(RangeError);
    expect(() => resizeDecodedNearest(source, 4, 2, 2.5)).toThrow(RangeError);
    expect(() => resizeDecodedNearest(new Uint8Array(0), 0, 0, 2)).toThrow(RangeError);
    expect(() => resizeDecodedNearest(source, 4, 0, 2)).toThrow(RangeError);
  });
});
