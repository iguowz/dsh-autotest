import { deflateSync, inflateSync } from 'node:zlib';
import { asUint8ArrayView } from './byte-view.js';

/**
 * Deterministic, dependency-free image primitives used by Redactor and FrameDiff
 * (detailed design §4.8 / §7.1).
 *
 * - PNG: 8-bit grayscale, grayscale+alpha, RGB and RGBA, non-interlaced, filters 0-4.
 * - JPEG: baseline sequential DCT (SOF0) with 1 or 3 components, YCbCr/RGB, DRI restarts.
 *   Progressive/arithmetic/hierarchical JPEGs are rejected with explicit errors.
 * - Encoding emits fresh baseline files only: no EXIF/ICC/XMP/COM metadata is copied or added.
 *
 * Only Node's built-in zlib is used; no third-party runtime dependency is involved.
 */

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface ImageLimits {
  maxPixels?: number;
  maxBytes?: number;
}

export type ImageMime = 'image/png' | 'image/jpeg';

/** Hard cap shared with MAX_CAPTURE_PIXELS in the design documents. */
const DEFAULT_MAX_PIXELS = 8_294_400;
const MAX_DIMENSION = 0x7fff_ffff;
const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function clampByte(value: number): number {
  // Clamp to the 8-bit range after rounding; every colour conversion funnels through here.
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value;
}

function clampInt(value: number, min: number, max: number): number {
  // Clamp quantized DCT coefficients to the baseline category limits so the bitstream stays decodable.
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) & 0xffff;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 + ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  );
}

function writeU32BE(target: Uint8Array, offset: number, value: number): void {
  // >>> keeps the value unsigned before splitting into bytes.
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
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

function resolveLimits(limits: ImageLimits | undefined): { maxPixels: number; maxBytes: number } {
  const maxPixels = limits?.maxPixels ?? DEFAULT_MAX_PIXELS;
  // Reject nonsensical limits instead of silently disabling the resource guard.
  if (!Number.isInteger(maxPixels) || maxPixels < 0) {
    throw new RangeError('limits.maxPixels must be a non-negative integer');
  }
  let maxBytes = Number.POSITIVE_INFINITY;
  if (limits?.maxBytes !== undefined) {
    // maxBytes is opt-in; without it the pixel limit still bounds decompression and allocations.
    const value = limits.maxBytes;
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError('limits.maxBytes must be a non-negative integer');
    }
    maxBytes = value;
  }
  return { maxPixels, maxBytes };
}

function assertRgbaBuffer(rgba: Uint8Array, width: number, height: number, allowZero: boolean): void {
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError('RGBA pixel buffer must be a Uint8Array');
  }
  const minDimension = allowZero ? 0 : 1;
  // Non-integer or negative dimensions would make row addressing and byte counts meaningless.
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < minDimension ||
    height < minDimension ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION
  ) {
    throw new RangeError(`invalid image dimensions ${width}x${height}`);
  }
  const expected = width * height * 4;
  // A length mismatch means the caller's geometry and pixel buffer disagree; refuse to guess.
  if (!Number.isSafeInteger(expected) || rgba.length !== expected) {
    throw new RangeError(
      `RGBA buffer length ${rgba.length} does not match ${width}x${height} pixels (expected ${expected} bytes)`,
    );
  }
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      // Standard reflected CRC-32 polynomial (0xEDB88320); shift right for LSB-first bytes.
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isPngTypeBytes(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const c = bytes[offset + i]!;
    if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) return false;
  }
  return true;
}

function pngTypeName(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  // Ties prefer left, then above, then upper-left, matching the PNG specification.
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface PngHeaderInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  channels: number;
}

function decodePng(bytes: Uint8Array, maxPixels: number): DecodedImage {
  const total = bytes.length;
  let offset = 8;
  let sawIhdr = false;
  let sawIend = false;
  let header: PngHeaderInfo | null = null;
  const idatParts: Uint8Array[] = [];
  let idatLength = 0;

  // Walk every chunk so CRCs and truncation are checked across the whole file, not just before IDAT.
  while (offset + 12 <= total) {
    const length = readU32BE(bytes, offset);
    if (length > MAX_DIMENSION) throw new Error('PNG chunk length exceeds the 2^31-1 limit');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > total) {
      throw new Error(`truncated PNG: chunk at offset ${offset} extends past the end of the input`);
    }
    if (!isPngTypeBytes(bytes, offset + 4)) {
      throw new Error(`invalid PNG chunk type at offset ${offset}`);
    }
    const type = pngTypeName(bytes, offset + 4);
    const storedCrc = readU32BE(bytes, dataEnd);
    const computedCrc = crc32(bytes, offset + 4, dataEnd);
    // CRC covers the chunk type and payload; any mismatch means corruption, even in ignored ancillary chunks.
    if (storedCrc !== computedCrc) {
      throw new Error(`PNG CRC mismatch in ${type} chunk at offset ${offset}`);
    }
    if (!sawIhdr) {
      // IHDR must be first and exactly 13 bytes; everything else before it is malformed.
      if (type !== 'IHDR') throw new Error(`PNG IHDR must be the first chunk, got ${type}`);
      if (length !== 13) throw new Error(`invalid PNG IHDR length ${length}`);
      const width = readU32BE(bytes, dataStart);
      const height = readU32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8]!;
      const colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filterMethod = bytes[dataStart + 11]!;
      const interlace = bytes[dataStart + 12]!;
      if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
        throw new Error(`invalid PNG dimensions ${width}x${height}`);
      }
      const pixels = width * height;
      // Check pixels before any decompression or RGBA allocation so decompression bombs are rejected early.
      if (pixels > maxPixels) throw new Error(`PNG pixel count ${pixels} exceeds the limit ${maxPixels}`);
      if (bitDepth !== 8)
        throw new Error(`unsupported PNG bit depth ${bitDepth} (only 8-bit channels are supported)`);
      let channels: number;
      // Only truecolour/greyscale without palette are supported; bit depth was validated above.
      if (colorType === 0) channels = 1;
      else if (colorType === 2) channels = 3;
      else if (colorType === 4) channels = 2;
      else if (colorType === 6) channels = 4;
      else
        throw new Error(
          `unsupported PNG color type ${colorType} (only grayscale, RGB and RGBA are supported)`,
        );
      if (compression !== 0) throw new Error(`unsupported PNG compression method ${compression}`);
      if (filterMethod !== 0) throw new Error(`unsupported PNG filter method ${filterMethod}`);
      // Adam7 needs a different row layout; reject it explicitly instead of decoding garbage.
      if (interlace === 1) throw new Error('interlaced PNG is not supported');
      if (interlace !== 0) throw new Error(`unsupported PNG interlace method ${interlace}`);
      header = { width, height, bitDepth, colorType, channels };
      sawIhdr = true;
    } else {
      if (type === 'IHDR') throw new Error('duplicate PNG IHDR chunk');
      if (type === 'IDAT') {
        idatParts.push(bytes.subarray(dataStart, dataEnd));
        idatLength += length;
      } else if (type === 'IEND') {
        if (length !== 0) throw new Error('invalid PNG IEND chunk length');
        sawIend = true;
        offset = dataEnd + 4;
        break;
      } else {
        const firstTypeByte = bytes[offset + 4]!;
        // Critical chunks we do not implement cannot be safely ignored; PLTE is harmless for truecolour.
        if ((firstTypeByte & 0x20) === 0 && type !== 'PLTE') {
          throw new Error(`unsupported critical PNG chunk ${type}`);
        }
      }
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || header === null) throw new Error('truncated PNG: missing IHDR chunk');
  if (!sawIend) throw new Error('truncated PNG: missing IEND chunk');
  if (idatLength === 0) throw new Error('PNG is missing IDAT image data');

  const { width, height, colorType, channels } = header;
  const pixelCount = width * height;
  const rowBytes = width * channels;
  const expectedRawLength = height * (rowBytes + 1);
  const compressed = idatParts.length === 1 ? idatParts[0]! : concatBytes(idatParts);
  let raw: Uint8Array;
  try {
    // maxOutputLength makes zlib fail if the stream expands beyond exactly the declared geometry.
    raw = asUint8ArrayView(inflateSync(compressed, { maxOutputLength: expectedRawLength }));
  } catch (error) {
    throw new Error(
      `PNG IDAT zlib decompression failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // A shorter stream is a truncated image; a longer one would mean dimensions and data disagree.
  if (raw.length !== expectedRawLength) {
    throw new Error(`PNG image data size mismatch: expected ${expectedRawLength} bytes, got ${raw.length}`);
  }

  // Unfilter in place into the front of the inflated buffer: filtered rows
  // lag the compacted output by y+1 bytes, so reads never overtake writes.
  // This removes another ~10MB allocation/copy per RGBA screenshot.
  const pixels = raw;
  const bpp = channels; // 8-bit samples, so bytes per pixel equals channel count.
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[src++]!;
    const rowStart = y * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const value = raw[src++]!;
      const left = i >= bpp ? pixels[rowStart + i - bpp]! : 0;
      const up = y > 0 ? pixels[rowStart - rowBytes + i]! : 0;
      const upLeft = i >= bpp && y > 0 ? pixels[rowStart - rowBytes + i - bpp]! : 0;
      let restored: number;
      switch (filterType) {
        case 0:
          restored = value;
          break;
        case 1:
          restored = value + left;
          break;
        case 2:
          restored = value + up;
          break;
        case 3:
          restored = value + ((left + up) >> 1);
          break;
        case 4:
          restored = value + paethPredictor(left, up, upLeft);
          break;
        default:
          // Unknown filter methods are not decodable; reject instead of producing corrupted pixels.
          throw new Error(`unsupported PNG filter type ${filterType} on row ${y}`);
      }
      pixels[rowStart + i] = restored & 0xff;
    }
  }

  if (colorType === 6) {
    // RGBA8 bytes are already laid out exactly as the decoded image; return a
    // view over the unfiltered prefix of the inflated buffer (zero-copy).
    return { width, height, rgba: pixels.subarray(0, height * rowBytes) };
  }
  const rgba = new Uint8Array(pixelCount * 4);
  // Expand grayscale / RGB to RGBA8 with an opaque alpha channel.
  for (let i = 0, j = 0, o = 0; i < pixelCount; i += 1, j += channels, o += 4) {
    if (colorType === 0) {
      const gray = pixels[j]!;
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = 255;
    } else if (colorType === 4) {
      const gray = pixels[j]!;
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = pixels[j + 1]!;
    } else {
      rgba[o] = pixels[j]!;
      rgba[o + 1] = pixels[j + 1]!;
      rgba[o + 2] = pixels[j + 2]!;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/**
 * Encode RGBA8 pixels as a standard non-interlaced PNG (colour type 6, no metadata chunks).
 * Filter type 0 is used on every row and zlib level 6 yields deterministic bytes.
 */
export function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  assertRgbaBuffer(rgba, width, height, false);
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y += 1) {
    const target = y * (rowBytes + 1);
    raw[target] = 0; // filter None keeps the encoder simple and fully deterministic
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), target + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // non-interlaced
  return concatBytes([
    Uint8Array.from(PNG_SIGNATURE),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', new Uint8Array(compressed)),
    makePngChunk('IEND', new Uint8Array(0)),
  ]);
}

// ---------------------------------------------------------------------------
// JPEG tables (ITU-T T.81 Annex K / JFIF)
// ---------------------------------------------------------------------------

/** Natural (row-major) index of each zig-zag position. */
const ZIGZAG: readonly number[] = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7,
  14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
];

const QUANT_LUMA: readonly number[] = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22,
  29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103,
  121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const QUANT_CHROMA: readonly number[] = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

// 17-entry arrays: index 0 is unused padding, indices 1..16 are the code counts per bit length.
const DC_LUMA_BITS: readonly number[] = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_CHROMA_BITS: readonly number[] = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const AC_LUMA_BITS: readonly number[] = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_CHROMA_BITS: readonly number[] = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];

const DC_VALUES: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const AC_LUMA_VALUES: readonly number[] = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71,
  0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
  0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37,
  0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83,
  0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3,
  0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

const AC_CHROMA_VALUES: readonly number[] = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22,
  0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1,
  0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36,
  0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
  0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a,
  0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba,
  0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

/** Forward and inverse DCT share the same orthonormal 1-D basis matrix. */
const DCT_BASIS: Float64Array = (() => {
  const basis = new Float64Array(64);
  for (let u = 0; u < 8; u += 1) {
    const scale = (u === 0 ? Math.SQRT1_2 : 1) / 2;
    for (let x = 0; x < 8; x += 1) {
      basis[u * 8 + x] = scale * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return basis;
})();

interface EncodedHuffmanTable {
  codes: Uint16Array;
  sizes: Uint8Array;
}

function buildEncodeHuffmanTable(bits: readonly number[], values: readonly number[]): EncodedHuffmanTable {
  const codes = new Uint16Array(256);
  const sizes = new Uint8Array(256);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = bits[len]!;
    for (let i = 0; i < count; i += 1) {
      const symbol = values[k]!;
      codes[symbol] = code;
      sizes[symbol] = len;
      code += 1;
      k += 1;
    }
    code <<= 1; // canonical Huffman: next length starts at twice the current code value
  }
  if (k !== values.length) throw new Error('internal JPEG Huffman table size mismatch');
  return { codes, sizes };
}

// These tables depend only on the fixed Annex K constants and are read-only
// during encoding; build them once instead of on every full-frame/thumbnail JPEG.
const JPEG_ENCODE_DC_LUMA = buildEncodeHuffmanTable(DC_LUMA_BITS, DC_VALUES);
const JPEG_ENCODE_AC_LUMA = buildEncodeHuffmanTable(AC_LUMA_BITS, AC_LUMA_VALUES);
const JPEG_ENCODE_DC_CHROMA = buildEncodeHuffmanTable(DC_CHROMA_BITS, DC_VALUES);
const JPEG_ENCODE_AC_CHROMA = buildEncodeHuffmanTable(AC_CHROMA_BITS, AC_CHROMA_VALUES);

function scaleQuantTable(base: readonly number[], quality: number): Int32Array {
  // libjpeg-compatible quality scaling, emitted in zig-zag order as DQT requires.
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - quality * 2;
  const table = new Int32Array(64);
  for (let k = 0; k < 64; k += 1) {
    const natural = base[ZIGZAG[k]!]!;
    const scaled = Math.floor((natural * scale + 50) / 100);
    table[k] = clampInt(scaled, 1, 255);
  }
  return table;
}

// Quality tables are read-only during encoding and repeatedly rebuilt for
// every full-frame/thumbnail JPEG; cache by quality (small bounded FIFO).
const JPEG_QUANT_CACHE = new Map<number, { luma: Int32Array; chroma: Int32Array }>();

function jpegQuantTables(quality: number): { luma: Int32Array; chroma: Int32Array } {
  let cached = JPEG_QUANT_CACHE.get(quality);
  if (cached === undefined) {
    cached = { luma: scaleQuantTable(QUANT_LUMA, quality), chroma: scaleQuantTable(QUANT_CHROMA, quality) };
    if (JPEG_QUANT_CACHE.size >= 16) {
      const oldest = JPEG_QUANT_CACHE.keys().next().value;
      if (oldest !== undefined) JPEG_QUANT_CACHE.delete(oldest);
    }
    JPEG_QUANT_CACHE.set(quality, cached);
  }
  return cached;
}

class ByteWriter {
  private readonly bytes: number[] = [];

  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }

  u16(value: number): void {
    this.bytes.push((value >>> 8) & 0xff, value & 0xff);
  }

  raw(values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i += 1) this.bytes.push(values[i]! & 0xff);
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** MSB-first bit writer with JPEG 0xFF byte stuffing. */
class JpegBitWriter {
  private buf: Uint8Array;
  private length = 0;
  private acc = 0;
  private accBits = 0;

  constructor(initialCapacity = 4096) {
    // Pre-size from the frame geometry so a 1080p JPEG does not repeatedly
    // allocate/copy 4KB→512KB growth buffers while entropy-coding.
    this.buf = new Uint8Array(Math.max(4096, Math.ceil(initialCapacity)));
  }

  private pushByte(value: number): void {
    if (this.length + 2 > this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.length] = value;
    this.length += 1;
    // A literal 0xFF in entropy-coded data must be followed by a stuffed 0x00 byte.
    if (value === 0xff) {
      this.buf[this.length] = 0x00;
      this.length += 1;
    }
  }

  writeBits(value: number, count: number): void {
    if (count === 0) return;
    this.acc = (this.acc << count) | (value & ((1 << count) - 1));
    this.accBits += count;
    while (this.accBits >= 8) {
      this.accBits -= 8;
      this.pushByte((this.acc >>> this.accBits) & 0xff);
    }
    this.acc &= (1 << this.accBits) - 1;
  }

  finish(): Uint8Array {
    if (this.accBits > 0) {
      // JPEG pads the final partial byte with 1 bits.
      const pad = 8 - this.accBits;
      this.pushByte(((this.acc << pad) | ((1 << pad) - 1)) & 0xff);
      this.accBits = 0;
      this.acc = 0;
    }
    // The writer is discarded right after finishing and encodeJpeg copies the
    // entropy stream into the final JPEG once; return a view to skip the
    // intermediate full-stream slice copy.
    return this.buf.subarray(0, this.length);
  }
}

function writeJpegHuffmanSymbol(writer: JpegBitWriter, table: EncodedHuffmanTable, symbol: number): void {
  const size = table.sizes[symbol]!;
  // A missing symbol would silently emit zero bits and corrupt the stream; fail loudly instead.
  if (size === 0) throw new Error(`internal JPEG Huffman symbol 0x${symbol.toString(16)} is missing`);
  writer.writeBits(table.codes[symbol]!, size);
}

function magnitudeBits(value: number): number {
  let magnitude = value < 0 ? -value : value;
  let bits = 0;
  while (magnitude > 0) {
    bits += 1;
    magnitude = Math.floor(magnitude / 2);
  }
  return bits;
}

function forwardDctQuantize(
  samples: Float64Array,
  quantZigzag: Int32Array,
  tmp: Float64Array,
  coeff: Float64Array,
  output: Int32Array,
): void {
  // Separable FDCT: rows first (v fixed), then columns (u fixed).
  for (let y = 0; y < 8; y += 1) {
    const row = y * 8;
    for (let u = 0; u < 8; u += 1) {
      let sum = 0;
      const bu = u * 8;
      for (let x = 0; x < 8; x += 1) sum += samples[row + x]! * DCT_BASIS[bu + x]!;
      tmp[row + u] = sum;
    }
  }
  for (let v = 0; v < 8; v += 1) {
    const bv = v * 8;
    for (let u = 0; u < 8; u += 1) {
      let sum = 0;
      for (let y = 0; y < 8; y += 1) sum += tmp[y * 8 + u]! * DCT_BASIS[bv + y]!;
      coeff[v * 8 + u] = sum;
    }
  }
  for (let k = 0; k < 64; k += 1) {
    const natural = ZIGZAG[k]!;
    let quantized = Math.round(coeff[natural]! / quantZigzag[k]!);
    // Baseline category limits: DC in [-1024,1023], AC magnitude <= 1023 (10 bits + sign).
    if (natural === 0) quantized = clampInt(quantized, -1024, 1023);
    else quantized = clampInt(quantized, -1023, 1023);
    output[k] = quantized;
  }
}

function loadJpegBlock(
  samples: Float64Array,
  plane: Uint8Array,
  planeWidth: number,
  planeHeight: number,
  x0: number,
  y0: number,
): void {
  // Edge-replicate samples outside the plane so partial MCUs at the right/bottom border encode cleanly.
  const interior = x0 + 8 <= planeWidth && y0 + 8 <= planeHeight;
  for (let y = 0; y < 8; y += 1) {
    const sy = interior ? y0 + y : Math.min(planeHeight - 1, y0 + y);
    const sourceRow = sy * planeWidth;
    for (let x = 0; x < 8; x += 1) {
      const sx = interior ? x0 + x : Math.min(planeWidth - 1, x0 + x);
      samples[y * 8 + x] = plane[sourceRow + sx]! - 128;
    }
  }
}

function encodeJpegBlock(
  writer: JpegBitWriter,
  quantized: Int32Array,
  dcTable: EncodedHuffmanTable,
  acTable: EncodedHuffmanTable,
  previousDc: number,
): number {
  const dcValue = quantized[0]!;
  const diff = dcValue - previousDc;
  const dcSize = magnitudeBits(diff);
  if (dcSize > 11) throw new Error('internal JPEG DC difference exceeds the baseline category range');
  writeJpegHuffmanSymbol(writer, dcTable, dcSize);
  if (dcSize > 0) writer.writeBits(diff >= 0 ? diff : diff + (1 << dcSize) - 1, dcSize);

  let run = 0;
  for (let k = 1; k < 64; k += 1) {
    const value = quantized[k]!;
    if (value === 0) {
      run += 1;
      continue;
    }
    // Runs longer than 15 zeros need a ZRL symbol before the remaining run and value.
    while (run > 15) {
      writeJpegHuffmanSymbol(writer, acTable, 0xf0);
      run -= 16;
    }
    const size = magnitudeBits(value);
    const symbol = (run << 4) | size;
    writeJpegHuffmanSymbol(writer, acTable, symbol);
    writer.writeBits(value >= 0 ? value : value + (1 << size) - 1, size);
    run = 0;
  }
  // Trailing zeros are represented by one EOB symbol; it is valid even when nothing was emitted yet.
  if (run > 0) writeJpegHuffmanSymbol(writer, acTable, 0x00);
  return dcValue;
}

function writeJpegDqt(out: ByteWriter, id: number, zigzagTable: Int32Array): void {
  out.u16(0xffdb);
  out.u16(2 + 1 + 64);
  out.u8(id);
  out.raw(zigzagTable);
}

function writeJpegDht(
  out: ByteWriter,
  classAndId: number,
  bits: readonly number[],
  values: readonly number[],
): void {
  out.u16(0xffc4);
  out.u16(2 + 1 + 16 + values.length);
  out.u8(classAndId);
  for (let len = 1; len <= 16; len += 1) out.u8(bits[len]!);
  out.raw(values);
}

/**
 * Encode RGBA8 pixels as a baseline JPEG (SOF0), default quality 85, 4:2:0 chroma subsampling.
 * Uses the standard Annex K quantisation/Huffman tables and emits only a fixed JFIF APP0 header.
 */
export function encodeJpeg(rgba: Uint8Array, width: number, height: number, quality = 85): Uint8Array {
  assertRgbaBuffer(rgba, width, height, false);
  if (!Number.isFinite(quality)) throw new RangeError('JPEG quality must be a finite number');
  const q = clampInt(Math.round(quality), 1, 100);
  const { luma: lumaQuant, chroma: chromaQuant } = jpegQuantTables(q);

  const pixelCount = width * height;
  const yPlane = new Uint8Array(pixelCount);
  const chromaWidth = Math.ceil(width / 2);
  const chromaHeight = Math.ceil(height / 2);
  const cbPlane = new Uint8Array(chromaWidth * chromaHeight);
  const crPlane = new Uint8Array(chromaWidth * chromaHeight);

  // Full-range ITU-R BT.601 (JFIF) RGB -> YCbCr, with clamped rounded samples.
  for (let i = 0, p = 0; i < pixelCount; i += 1, p += 4) {
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    yPlane[i] = clampByte(Math.round(0.299 * r + 0.587 * g + 0.114 * b));
  }
  // 4:2:0 chroma: each chroma sample is the box average of a 2x2 pixel group, edge-replicated at borders.
  for (let cy = 0; cy < chromaHeight; cy += 1) {
    for (let cx = 0; cx < chromaWidth; cx += 1) {
      let sumCb = 0;
      let sumCr = 0;
      for (let dy = 0; dy < 2; dy += 1) {
        const sy = Math.min(height - 1, cy * 2 + dy);
        for (let dx = 0; dx < 2; dx += 1) {
          const sx = Math.min(width - 1, cx * 2 + dx);
          const p = (sy * width + sx) * 4;
          const r = rgba[p]!;
          const g = rgba[p + 1]!;
          const b = rgba[p + 2]!;
          sumCb += 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          sumCr += 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      cbPlane[cy * chromaWidth + cx] = clampByte(Math.round(sumCb / 4));
      crPlane[cy * chromaWidth + cx] = clampByte(Math.round(sumCr / 4));
    }
  }

  const lumaDC = JPEG_ENCODE_DC_LUMA;
  const lumaAC = JPEG_ENCODE_AC_LUMA;
  const chromaDC = JPEG_ENCODE_DC_CHROMA;
  const chromaAC = JPEG_ENCODE_AC_CHROMA;

  // Baseline quality-85 entropy streams are typically ~0.1–0.25 byte/pixel;
  // reserving 0.2 byte/pixel avoids most growth copies without holding a full
  // 32-bit RGBA-sized buffer.
  const writer = new JpegBitWriter(Math.ceil(pixelCount * 0.2));
  const samples = new Float64Array(64);
  const tmp = new Float64Array(64);
  const coeff = new Float64Array(64);
  const quantized = new Int32Array(64);

  const mcuCols = Math.ceil(width / 16);
  const mcuRows = Math.ceil(height / 16);
  let previousY = 0;
  let previousCb = 0;
  let previousCr = 0;
  for (let my = 0; my < mcuRows; my += 1) {
    for (let mx = 0; mx < mcuCols; mx += 1) {
      // One 4:2:0 MCU: four luma blocks (row-major) followed by one Cb and one Cr block.
      for (let by = 0; by < 2; by += 1) {
        for (let bx = 0; bx < 2; bx += 1) {
          loadJpegBlock(samples, yPlane, width, height, mx * 16 + bx * 8, my * 16 + by * 8);
          forwardDctQuantize(samples, lumaQuant, tmp, coeff, quantized);
          previousY = encodeJpegBlock(writer, quantized, lumaDC, lumaAC, previousY);
        }
      }
      loadJpegBlock(samples, cbPlane, chromaWidth, chromaHeight, mx * 8, my * 8);
      forwardDctQuantize(samples, chromaQuant, tmp, coeff, quantized);
      previousCb = encodeJpegBlock(writer, quantized, chromaDC, chromaAC, previousCb);
      loadJpegBlock(samples, crPlane, chromaWidth, chromaHeight, mx * 8, my * 8);
      forwardDctQuantize(samples, chromaQuant, tmp, coeff, quantized);
      previousCr = encodeJpegBlock(writer, quantized, chromaDC, chromaAC, previousCr);
    }
  }
  const entropy = writer.finish();

  const header = new ByteWriter();
  header.u16(0xffd8); // SOI
  // Fixed JFIF 1.01 APP0: identifier + 1:1 aspect ratio + unitless 1x1 density, no thumbnail or user data.
  header.u16(0xffe0);
  header.u16(16);
  header.raw([0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  writeJpegDqt(header, 0, lumaQuant);
  writeJpegDqt(header, 1, chromaQuant);

  // SOF0: 8-bit precision, 3 components; Y uses 2x2 sampling (4:2:0), Cb/Cr use 1x1.
  header.u16(0xffc0);
  header.u16(8 + 3 * 3);
  header.u8(8);
  header.u16(height);
  header.u16(width);
  header.u8(3);
  header.u8(1);
  header.u8(0x22);
  header.u8(0);
  header.u8(2);
  header.u8(0x11);
  header.u8(1);
  header.u8(3);
  header.u8(0x11);
  header.u8(1);

  writeJpegDht(header, 0x00, DC_LUMA_BITS, DC_VALUES);
  writeJpegDht(header, 0x10, AC_LUMA_BITS, AC_LUMA_VALUES);
  writeJpegDht(header, 0x01, DC_CHROMA_BITS, DC_VALUES);
  writeJpegDht(header, 0x11, AC_CHROMA_BITS, AC_CHROMA_VALUES);

  // SOS: all three components, baseline spectral selection Ss=0, Se=63, Ah=Al=0.
  header.u16(0xffda);
  header.u16(6 + 2 * 3);
  header.u8(3);
  header.u8(1);
  header.u8(0x00);
  header.u8(2);
  header.u8(0x11);
  header.u8(3);
  header.u8(0x11);
  header.u8(0);
  header.u8(63);
  header.u8(0);

  return concatBytes([header.toUint8Array(), entropy, new Uint8Array([0xff, 0xd9])]);
}

// ---------------------------------------------------------------------------
// JPEG decoder (baseline SOF0)
// ---------------------------------------------------------------------------

interface JpegComponent {
  id: number;
  h: number;
  v: number;
  tq: number;
  width: number;
  height: number;
  blocksPerLine: number;
  blocksPerColumn: number;
  plane: Uint8Array;
  scanned: boolean;
}

interface JpegFrame {
  width: number;
  height: number;
  components: JpegComponent[];
  maxH: number;
  maxV: number;
}

interface JpegHuffmanTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valuePtr: Int32Array;
  values: Uint8Array;
}

interface JpegScanComponent {
  compIndex: number;
  dcTableId: number;
  acTableId: number;
}

function buildDecodeHuffmanTable(bits: Uint8Array, values: Uint8Array): JpegHuffmanTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valuePtr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = bits[len]!;
    if (count > 0) {
      // More codes than the available prefix space would make decoding ambiguous/corrupt.
      if (code + count > 1 << len) {
        throw new Error(`invalid JPEG Huffman table: oversubscribed at code length ${len}`);
      }
      minCode[len] = code;
      valuePtr[len] = k;
      k += count;
      code += count;
      maxCode[len] = code - 1;
    }
    code <<= 1;
  }
  if (k !== values.length) throw new Error('invalid JPEG Huffman table: symbol count mismatch');
  return { minCode, maxCode, valuePtr, values };
}

/** Bit reader over entropy-coded JPEG data; handles 0xFF00 stuffing and bounded marker errors. */
class JpegEntropyReader {
  pos: number;
  private readonly bytes: Uint8Array;
  private current = 0;
  private bitsLeft = 0;

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.pos = start;
  }

  private nextByte(): number {
    if (this.pos >= this.bytes.length) throw new Error('truncated JPEG entropy-coded data');
    const b = this.bytes[this.pos]!;
    this.pos += 1;
    if (b !== 0xff) return b;
    if (this.pos >= this.bytes.length) throw new Error('truncated JPEG entropy-coded data');
    let next = this.bytes[this.pos]!;
    this.pos += 1;
    // Fill 0xFF bytes before a marker are allowed; keep scanning until a non-0xFF byte appears.
    while (next === 0xff) {
      if (this.pos >= this.bytes.length) throw new Error('truncated JPEG entropy-coded data');
      next = this.bytes[this.pos]!;
      this.pos += 1;
    }
    if (next === 0x00) return 0xff; // byte stuffing
    // Any real marker inside a single scan means the entropy data ended too early for the declared MCUs.
    throw new Error(`unexpected JPEG marker 0xFF${next.toString(16).padStart(2, '0')} in entropy-coded data`);
  }

  readBit(): number {
    if (this.bitsLeft === 0) {
      this.current = this.nextByte();
      this.bitsLeft = 8;
    }
    this.bitsLeft -= 1;
    return (this.current >>> this.bitsLeft) & 1;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = (value << 1) | this.readBit();
    return value;
  }

  consumeRestart(expected: number): void {
    // Restart markers are byte-aligned; remaining padding bits are discarded.
    this.bitsLeft = 0;
    const bytes = this.bytes;
    let p = this.pos;
    if (p >= bytes.length) throw new Error('truncated JPEG: missing restart marker');
    if (bytes[p] !== 0xff) {
      throw new Error(`invalid JPEG restart marker at offset ${p}: expected 0xFF`);
    }
    while (p < bytes.length && bytes[p] === 0xff) p += 1;
    if (p >= bytes.length) throw new Error('truncated JPEG: missing restart marker');
    const marker = bytes[p]!;
    if (marker < 0xd0 || marker > 0xd7) {
      throw new Error(`expected JPEG restart marker RST${expected}, got 0xFF${marker.toString(16)}`);
    }
    const restart = marker - 0xd0;
    if (restart !== expected) {
      throw new Error(`unexpected JPEG restart marker RST${restart} (expected RST${expected})`);
    }
    this.pos = p + 1;
  }
}

function decodeHuffmanSymbol(reader: JpegEntropyReader, table: JpegHuffmanTable): number {
  let code = 0;
  for (let len = 1; len <= 16; len += 1) {
    code = (code << 1) | reader.readBit();
    const max = table.maxCode[len]!;
    if (max >= 0 && code <= max) {
      const index = table.valuePtr[len]! + (code - table.minCode[len]!);
      // A malformed prefix can produce an index outside the value list; do not read out of bounds.
      if (index < 0 || index >= table.values.length) {
        throw new Error('invalid JPEG Huffman code: decoded symbol index out of range');
      }
      return table.values[index]!;
    }
  }
  // No code matched within the maximum 16-bit length: the entropy stream is corrupt.
  throw new Error('invalid JPEG Huffman code');
}

function inverseDctToPlane(
  block: Float64Array,
  component: JpegComponent,
  x0: number,
  y0: number,
  tmp: Float64Array,
): void {
  if (x0 >= component.width || y0 >= component.height) return;
  const maxX = Math.min(8, component.width - x0);
  const maxY = Math.min(8, component.height - y0);

  let acAllZero = true;
  for (let i = 1; i < 64; i += 1) {
    if (block[i] !== 0) {
      acAllZero = false;
      break;
    }
  }
  // DC-only blocks (flat areas) decode to a constant, avoiding most of the transform work.
  if (acAllZero) {
    const value = clampByte(Math.round(block[0]! / 8 + 128));
    for (let y = 0; y < maxY; y += 1) {
      const row = (y0 + y) * component.width + x0;
      component.plane.fill(value, row, row + maxX);
    }
    return;
  }

  for (let v = 0; v < 8; v += 1) {
    for (let x = 0; x < maxX; x += 1) {
      let sum = 0;
      for (let u = 0; u < 8; u += 1) sum += block[v * 8 + u]! * DCT_BASIS[u * 8 + x]!;
      tmp[v * 8 + x] = sum;
    }
  }
  for (let y = 0; y < maxY; y += 1) {
    const row = (y0 + y) * component.width + x0;
    for (let x = 0; x < maxX; x += 1) {
      let sum = 0;
      for (let v = 0; v < 8; v += 1) sum += tmp[v * 8 + x]! * DCT_BASIS[v * 8 + y]!;
      component.plane[row + x] = clampByte(Math.round(sum + 128));
    }
  }
}

function decodeJpegBlock(
  reader: JpegEntropyReader,
  dcTable: JpegHuffmanTable,
  acTable: JpegHuffmanTable,
  quantZigzag: Int32Array,
  component: JpegComponent,
  blockCol: number,
  blockRow: number,
  previousDc: number,
  zig: Int32Array,
  block: Float64Array,
  idctTmp: Float64Array,
): number {
  zig.fill(0);
  const dcSize = decodeHuffmanSymbol(reader, dcTable);
  if (dcSize > 11) throw new Error(`invalid JPEG DC magnitude category ${dcSize}`);
  let diff = 0;
  if (dcSize > 0) {
    const bits = reader.readBits(dcSize);
    // JPEG amplitude encoding: values below half the range are negative (ones' complement style).
    diff = bits < 1 << (dcSize - 1) ? bits - (1 << dcSize) + 1 : bits;
  }
  const dc = previousDc + diff;
  if (dc > 0x7fffffff || dc < -0x80000000) throw new Error('JPEG DC predictor out of range');
  zig[0] = dc;

  let k = 1;
  // k only moves forward by at least one every loop iteration, so this loop is strictly bounded by 64.
  while (k < 64) {
    const symbol = decodeHuffmanSymbol(reader, acTable);
    const run = symbol >>> 4;
    const size = symbol & 15;
    if (size === 0) {
      if (run === 15) {
        k += 16; // ZRL: skip sixteen zero coefficients
        if (k > 64) throw new Error('invalid JPEG AC zero run length');
        continue;
      }
      if (run === 0) break; // EOB
      throw new Error(`invalid JPEG AC symbol 0x${symbol.toString(16)}`);
    }
    if (size > 10) throw new Error(`invalid JPEG AC magnitude category ${size}`);
    k += run;
    if (k >= 64) throw new Error('JPEG AC coefficient index out of range');
    const bits = reader.readBits(size);
    zig[k] = bits < 1 << (size - 1) ? bits - (1 << size) + 1 : bits;
    k += 1;
  }

  // Blocks beyond a component's nominal grid can appear with unusual sampling factors; consume but discard.
  if (blockCol >= component.blocksPerLine || blockRow >= component.blocksPerColumn) return dc;
  for (let i = 0; i < 64; i += 1) block[ZIGZAG[i]!] = zig[i]! * quantZigzag[i]!;
  inverseDctToPlane(block, component, blockCol * 8, blockRow * 8, idctTmp);
  return dc;
}

function decodeJpegScan(
  bytes: Uint8Array,
  start: number,
  scan: JpegScanComponent[],
  frame: JpegFrame,
  quantTables: ReadonlyArray<Int32Array | null>,
  dcTables: ReadonlyArray<JpegHuffmanTable | null>,
  acTables: ReadonlyArray<JpegHuffmanTable | null>,
  restartInterval: number,
): number {
  const reader = new JpegEntropyReader(bytes, start);
  const dcPred = new Int32Array(frame.components.length);
  const tables = scan.map((sc) => {
    const component = frame.components[sc.compIndex]!;
    const quant = quantTables[component.tq];
    if (!quant)
      throw new Error(`JPEG component ${component.id} references missing quantization table ${component.tq}`);
    const dc = dcTables[sc.dcTableId];
    if (!dc)
      throw new Error(`JPEG component ${component.id} references missing DC Huffman table ${sc.dcTableId}`);
    const ac = acTables[sc.acTableId];
    if (!ac)
      throw new Error(`JPEG component ${component.id} references missing AC Huffman table ${sc.acTableId}`);
    return { sc, component, quant, dc, ac };
  });

  const zig = new Int32Array(64);
  const block = new Float64Array(64);
  const idctTmp = new Float64Array(64);
  let restartCount = 0;

  if (scan.length === 1) {
    // Non-interleaved scan: data units are decoded in raster order for this single component.
    const only = tables[0]!;
    const totalBlocks = only.component.blocksPerLine * only.component.blocksPerColumn;
    for (let index = 0; index < totalBlocks; index += 1) {
      const bx = index % only.component.blocksPerLine;
      const by = Math.floor(index / only.component.blocksPerLine);
      dcPred[only.sc.compIndex] = decodeJpegBlock(
        reader,
        only.dc,
        only.ac,
        only.quant,
        only.component,
        bx,
        by,
        dcPred[only.sc.compIndex]!,
        zig,
        block,
        idctTmp,
      );
      const processed = index + 1;
      // A restart marker follows each complete interval except the last one.
      if (restartInterval > 0 && processed % restartInterval === 0 && processed < totalBlocks) {
        reader.consumeRestart(restartCount & 7);
        restartCount += 1;
        dcPred.fill(0);
      }
    }
  } else {
    // Interleaved scan: each MCU holds h*v blocks per component in component/row-major order.
    const mcuCols = Math.ceil(frame.width / (8 * frame.maxH));
    const mcuRows = Math.ceil(frame.height / (8 * frame.maxV));
    const totalMcus = mcuCols * mcuRows;
    for (let mcu = 0; mcu < totalMcus; mcu += 1) {
      const mcuRow = Math.floor(mcu / mcuCols);
      const mcuCol = mcu % mcuCols;
      for (const t of tables) {
        for (let j = 0; j < t.component.v; j += 1) {
          for (let i = 0; i < t.component.h; i += 1) {
            dcPred[t.sc.compIndex] = decodeJpegBlock(
              reader,
              t.dc,
              t.ac,
              t.quant,
              t.component,
              mcuCol * t.component.h + i,
              mcuRow * t.component.v + j,
              dcPred[t.sc.compIndex]!,
              zig,
              block,
              idctTmp,
            );
          }
        }
      }
      const processed = mcu + 1;
      if (restartInterval > 0 && processed % restartInterval === 0 && processed < totalMcus) {
        reader.consumeRestart(restartCount & 7);
        restartCount += 1;
        dcPred.fill(0);
      }
    }
  }
  for (const t of tables) t.component.scanned = true;
  return reader.pos;
}

function parseJpegDqt(
  bytes: Uint8Array,
  start: number,
  end: number,
  quantTables: Array<Int32Array | null>,
): void {
  let p = start;
  while (p < end) {
    const pqTq = bytes[p]!;
    p += 1;
    const precision = pqTq >>> 4;
    const id = pqTq & 15;
    if (precision > 1) throw new Error(`invalid JPEG quantization table precision ${precision}`);
    if (id > 3) throw new Error(`invalid JPEG quantization table id ${id}`);
    const bytesPerValue = precision === 0 ? 1 : 2;
    if (p + 64 * bytesPerValue > end) throw new Error('truncated JPEG DQT segment');
    const table = new Int32Array(64);
    for (let i = 0; i < 64; i += 1) {
      let value: number;
      if (precision === 0) {
        value = bytes[p]!;
        p += 1;
      } else {
        value = readU16BE(bytes, p);
        p += 2;
      }
      // Zero quantizers are invalid per T.81 and would cause division by zero in dequantization.
      if (value === 0) throw new Error('invalid JPEG quantization table: zero entry');
      table[i] = value;
    }
    quantTables[id] = table;
  }
}

function parseJpegDht(
  bytes: Uint8Array,
  start: number,
  end: number,
  dcTables: Array<JpegHuffmanTable | null>,
  acTables: Array<JpegHuffmanTable | null>,
): void {
  let p = start;
  while (p < end) {
    if (p + 17 > end) throw new Error('truncated JPEG DHT segment');
    const tcTh = bytes[p]!;
    p += 1;
    const tableClass = tcTh >>> 4;
    const id = tcTh & 15;
    if (tableClass > 1) throw new Error(`invalid JPEG Huffman table class ${tableClass}`);
    if (id > 3) throw new Error(`invalid JPEG Huffman table id ${id}`);
    const bits = new Uint8Array(17);
    let total = 0;
    for (let len = 1; len <= 16; len += 1) {
      bits[len] = bytes[p]!;
      total += bits[len]!;
      p += 1;
    }
    if (total > 256) throw new Error('invalid JPEG Huffman table: more than 256 symbols');
    if (p + total > end) throw new Error('truncated JPEG DHT segment');
    const values = bytes.slice(p, p + total);
    p += total;
    const table = buildDecodeHuffmanTable(bits, values);
    if (tableClass === 0) dcTables[id] = table;
    else acTables[id] = table;
  }
}

function parseJpegSof0(bytes: Uint8Array, start: number, end: number, maxPixels: number): JpegFrame {
  const precision = bytes[start]!;
  if (precision !== 8)
    throw new Error(`unsupported JPEG sample precision ${precision} (only 8-bit baseline is supported)`);
  const height = readU16BE(bytes, start + 1);
  const width = readU16BE(bytes, start + 3);
  const componentCount = bytes[start + 5]!;
  if (end - start !== 6 + 3 * componentCount) throw new Error('invalid JPEG SOF0 segment length');
  if (width === 0 || height === 0) throw new Error(`invalid JPEG dimensions ${width}x${height}`);
  const pixels = width * height;
  if (pixels > maxPixels) throw new Error(`JPEG pixel count ${pixels} exceeds the limit ${maxPixels}`);
  if (componentCount !== 1 && componentCount !== 3) {
    throw new Error(
      `unsupported JPEG component count ${componentCount} (only grayscale and YCbCr/RGB are supported)`,
    );
  }
  const rawComponents: Array<{ id: number; h: number; v: number; tq: number }> = [];
  let maxH = 1;
  let maxV = 1;
  let p = start + 6;
  for (let i = 0; i < componentCount; i += 1) {
    const id = bytes[p]!;
    const hv = bytes[p + 1]!;
    const tq = bytes[p + 2]!;
    p += 3;
    const h = hv >>> 4;
    const v = hv & 15;
    // Sampling factors are 1..4 in T.81; zero would make component geometry degenerate.
    if (h < 1 || h > 4 || v < 1 || v > 4) throw new Error(`invalid JPEG sampling factors ${h}x${v}`);
    if (tq > 3) throw new Error(`invalid JPEG quantization table selector ${tq}`);
    if (rawComponents.some((c) => c.id === id)) throw new Error(`duplicate JPEG component id ${id}`);
    if (h > maxH) maxH = h;
    if (v > maxV) maxV = v;
    rawComponents.push({ id, h, v, tq });
  }
  const components: JpegComponent[] = rawComponents.map((c) => {
    // Component sample dimensions follow the spec: ceil(X * Hi / Hmax), ceil(Y * Vi / Vmax).
    const componentWidth = Math.ceil((width * c.h) / maxH);
    const componentHeight = Math.ceil((height * c.v) / maxV);
    return {
      id: c.id,
      h: c.h,
      v: c.v,
      tq: c.tq,
      width: componentWidth,
      height: componentHeight,
      blocksPerLine: Math.ceil(componentWidth / 8),
      blocksPerColumn: Math.ceil(componentHeight / 8),
      plane: new Uint8Array(componentWidth * componentHeight),
      scanned: false,
    };
  });
  return { width, height, components, maxH, maxV };
}

function parseJpegSos(bytes: Uint8Array, start: number, end: number, frame: JpegFrame): JpegScanComponent[] {
  const componentCount = bytes[start]!;
  if (componentCount < 1 || componentCount > 4)
    throw new Error(`invalid JPEG scan component count ${componentCount}`);
  if (end - start !== 1 + 2 * componentCount + 3) throw new Error('invalid JPEG SOS segment length');
  const scan: JpegScanComponent[] = [];
  let p = start + 1;
  for (let i = 0; i < componentCount; i += 1) {
    const id = bytes[p]!;
    const tdTa = bytes[p + 1]!;
    p += 2;
    const compIndex = frame.components.findIndex((c) => c.id === id);
    if (compIndex < 0) throw new Error(`JPEG SOS references unknown component id ${id}`);
    if (scan.some((s) => s.compIndex === compIndex))
      throw new Error(`duplicate JPEG scan component id ${id}`);
    const dcTableId = tdTa >>> 4;
    const acTableId = tdTa & 15;
    if (dcTableId > 3 || acTableId > 3) throw new Error('invalid JPEG Huffman table selector in SOS');
    scan.push({ compIndex, dcTableId, acTableId });
  }
  const ss = bytes[p]!;
  const se = bytes[p + 1]!;
  const ahAl = bytes[p + 2]!;
  // Only baseline sequential scans (full 0..63, no successive approximation) are supported.
  if (ss !== 0 || se !== 63 || ahAl !== 0) {
    throw new Error(
      `unsupported JPEG scan parameters (Ss=${ss}, Se=${se}, AhAl=${ahAl}); only baseline sequential scans are supported`,
    );
  }
  return scan;
}

function jpegFrameToRgba(frame: JpegFrame, adobeTransform: number | null): DecodedImage {
  const { width, height, components, maxH, maxV } = frame;
  const rgba = new Uint8Array(width * height * 4);
  if (components.length === 1) {
    const c = components[0]!;
    for (let y = 0; y < height; y += 1) {
      const sy = Math.min(c.height - 1, Math.floor((y * c.v) / maxV));
      const sourceRow = sy * c.width;
      let o = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const sx = Math.min(c.width - 1, Math.floor((x * c.h) / maxH));
        const value = c.plane[sourceRow + sx]!;
        rgba[o] = value;
        rgba[o + 1] = value;
        rgba[o + 2] = value;
        rgba[o + 3] = 255;
        o += 4;
      }
    }
    return { width, height, rgba };
  }
  const [c0, c1, c2] = components as [JpegComponent, JpegComponent, JpegComponent];
  // Adobe APP14 transform 0 means the three components are RGB; otherwise (incl. no APP14) it is YCbCr.
  const rgbComponents = adobeTransform === 0;
  for (let y = 0; y < height; y += 1) {
    const sy0 = Math.min(c0.height - 1, Math.floor((y * c0.v) / maxV));
    const sy1 = Math.min(c1.height - 1, Math.floor((y * c1.v) / maxV));
    const sy2 = Math.min(c2.height - 1, Math.floor((y * c2.v) / maxV));
    const row0 = sy0 * c0.width;
    const row1 = sy1 * c1.width;
    const row2 = sy2 * c2.width;
    let o = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const v0 = c0.plane[row0 + Math.min(c0.width - 1, Math.floor((x * c0.h) / maxH))]!;
      const v1 = c1.plane[row1 + Math.min(c1.width - 1, Math.floor((x * c1.h) / maxH))]!;
      const v2 = c2.plane[row2 + Math.min(c2.width - 1, Math.floor((x * c2.h) / maxH))]!;
      if (rgbComponents) {
        rgba[o] = v0;
        rgba[o + 1] = v1;
        rgba[o + 2] = v2;
      } else {
        const cb = v1 - 128;
        const cr = v2 - 128;
        rgba[o] = clampByte(Math.round(v0 + 1.402 * cr));
        rgba[o + 1] = clampByte(Math.round(v0 - 0.344136 * cb - 0.714136 * cr));
        rgba[o + 2] = clampByte(Math.round(v0 + 1.772 * cb));
      }
      rgba[o + 3] = 255;
      o += 4;
    }
  }
  return { width, height, rgba };
}

function decodeJpeg(bytes: Uint8Array, maxPixels: number): DecodedImage {
  if (bytes.length < 4) throw new Error('truncated JPEG: missing SOI marker');
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('invalid JPEG: missing SOI marker');

  const quantTables: Array<Int32Array | null> = [null, null, null, null];
  const dcTables: Array<JpegHuffmanTable | null> = [null, null, null, null];
  const acTables: Array<JpegHuffmanTable | null> = [null, null, null, null];
  let frame: JpegFrame | null = null;
  let adobeTransform: number | null = null;
  let restartInterval = 0;
  let sawEoi = false;
  let sawScan = false;

  let pos = 2;
  // Every iteration consumes at least two bytes (marker prefix + marker) or advances past a segment,
  // so malformed input cannot trap this outer loop.
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) throw new Error(`invalid JPEG marker prefix at offset ${pos}`);
    let p = pos + 1;
    while (p < bytes.length && bytes[p] === 0xff) p += 1; // skip fill bytes
    if (p >= bytes.length) throw new Error('truncated JPEG: marker expected after 0xFF');
    const marker = bytes[p]!;
    pos = p + 1;
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    // SOI/TEM/restart markers are standalone and carry no length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00) throw new Error('invalid JPEG marker 0xFF00 outside entropy-coded data');
    if (pos + 2 > bytes.length) throw new Error('truncated JPEG segment header');
    const segmentLength = readU16BE(bytes, pos);
    if (segmentLength < 2 || pos + segmentLength > bytes.length) {
      throw new Error(`truncated or invalid JPEG segment length ${segmentLength} at offset ${pos}`);
    }
    const segmentStart = pos + 2;
    const segmentEnd = pos + segmentLength;

    switch (marker) {
      case 0xdb:
        parseJpegDqt(bytes, segmentStart, segmentEnd, quantTables);
        break;
      case 0xc4:
        parseJpegDht(bytes, segmentStart, segmentEnd, dcTables, acTables);
        break;
      case 0xdd:
        if (segmentLength !== 4) throw new Error('invalid JPEG DRI segment length');
        restartInterval = readU16BE(bytes, segmentStart);
        break;
      case 0xc0:
        if (frame) throw new Error('duplicate JPEG SOF0 frame header');
        frame = parseJpegSof0(bytes, segmentStart, segmentEnd, maxPixels);
        break;
      case 0xc2:
        throw new Error('progressive JPEG (SOF2) is not supported');
      case 0xc1:
      case 0xc3:
      case 0xc5:
      case 0xc6:
      case 0xc7:
      case 0xc9:
      case 0xca:
      case 0xcb:
      case 0xcd:
      case 0xce:
      case 0xcf:
        throw new Error(`unsupported JPEG frame type SOF${marker - 0xc0} (only baseline SOF0 is supported)`);
      case 0xc8:
        throw new Error('unsupported JPEG marker 0xFFC8');
      case 0xcc:
        throw new Error('arithmetic-coded JPEG is not supported');
      case 0xda: {
        if (!frame) throw new Error('JPEG SOS appears before the SOF frame header');
        const scan = parseJpegSos(bytes, segmentStart, segmentEnd, frame);
        pos = decodeJpegScan(
          bytes,
          segmentEnd,
          scan,
          frame,
          quantTables,
          dcTables,
          acTables,
          restartInterval,
        );
        sawScan = true;
        continue;
      }
      case 0xee: {
        // Adobe APP14: only the colour-transform byte matters; all other metadata is ignored.
        if (
          segmentEnd - segmentStart >= 12 &&
          bytes[segmentStart] === 0x41 && // 'A'
          bytes[segmentStart + 1] === 0x64 && // 'd'
          bytes[segmentStart + 2] === 0x6f && // 'o'
          bytes[segmentStart + 3] === 0x62 && // 'b'
          bytes[segmentStart + 4] === 0x65 // 'e'
        ) {
          adobeTransform = bytes[segmentStart + 11]!;
        }
        break;
      }
      default:
        // APPn, COM and other non-frame segments carry no decoder state; the length check above bounds them.
        break;
    }
    pos = segmentEnd;
  }

  if (!frame) throw new Error('JPEG contains no SOF frame header');
  if (!sawScan) throw new Error('JPEG contains no scan data');
  if (!sawEoi) throw new Error('truncated JPEG: missing EOI marker');
  for (const component of frame.components) {
    if (!component.scanned) throw new Error(`truncated JPEG: component ${component.id} has no scan data`);
  }
  return jpegFrameToRgba(frame, adobeTransform);
}

// ---------------------------------------------------------------------------
// Public decode + header probes
// ---------------------------------------------------------------------------

export function detectImageMime(bytes: Uint8Array): ImageMime | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length >= 8) {
    let png = true;
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== PNG_SIGNATURE[i]) {
        png = false;
        break;
      }
    }
    if (png) return 'image/png';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  return null;
}

/**
 * Decode a PNG or baseline JPEG into RGBA8. Pixel count is capped by `limits.maxPixels`
 * (default 8_294_400) and `limits.maxBytes`, when present, caps the input byte length.
 */
export function decodeImage(bytes: Uint8Array, limits?: ImageLimits): DecodedImage {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('decodeImage expects a Uint8Array');
  const { maxPixels, maxBytes } = resolveLimits(limits);
  if (bytes.length > maxBytes) {
    throw new RangeError(`image byte length ${bytes.length} exceeds the limit ${maxBytes}`);
  }
  const mime = detectImageMime(bytes);
  if (mime === 'image/png') return decodePng(bytes, maxPixels);
  if (mime === 'image/jpeg') return decodeJpeg(bytes, maxPixels);
  throw new Error('unsupported or unrecognized image format (expected PNG or JPEG)');
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 33) return null;
  if (!isPngTypeBytes(bytes, 12)) return null;
  if (readU32BE(bytes, 8) !== 13 || pngTypeName(bytes, 12) !== 'IHDR') return null;
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
  return { width, height };
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const total = bytes.length;
  let pos = 2;
  // Only marker headers are scanned; entropy-coded data is never decoded or allocated.
  while (pos + 1 < total) {
    if (bytes[pos] !== 0xff) return null;
    let p = pos + 1;
    while (p < total && bytes[p] === 0xff) p += 1;
    if (p >= total) return null;
    const marker = bytes[p]!;
    pos = p + 1;
    if (marker === 0xd9) return null; // EOI before any SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;
    if (pos + 2 > total) return null;
    const segmentLength = readU16BE(bytes, pos);
    if (segmentLength < 2 || pos + segmentLength > total) return null;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT
      marker !== 0xc8 && // JPG reserved
      marker !== 0xcc; // DAC
    if (isSof) {
      // Segment layout after the length field: precision(1), height(2), width(2), component count(1).
      if (segmentLength < 8) return null;
      const height = readU16BE(bytes, pos + 3);
      const width = readU16BE(bytes, pos + 5);
      if (width === 0 || height === 0) return null;
      return { width, height };
    }
    if (marker === 0xda) return null; // scan data before any frame header
    pos += segmentLength;
  }
  return null;
}

/**
 * Lightweight header-only dimension probe. Returns null for non-images or unparseable headers;
 * it never inflates or entropy-decodes the payload.
 */
export function imageDimensions(
  bytes: Uint8Array,
): { width: number; height: number; mime: ImageMime } | null {
  const mime = detectImageMime(bytes);
  if (mime === null) return null;
  if (mime === 'image/png') {
    const dims = pngDimensions(bytes);
    return dims ? { width: dims.width, height: dims.height, mime } : null;
  }
  const dims = jpegDimensions(bytes);
  return dims ? { width: dims.width, height: dims.height, mime } : null;
}

// ---------------------------------------------------------------------------
// Redaction masks and thumbnails
// ---------------------------------------------------------------------------

/**
 * Copy RGBA pixels and fill every visible part of each rectangle with opaque black (0,0,0,255).
 * Rectangles are rounded outward to whole pixels (floor left/top, ceil right/bottom), clipped to
 * the image, and counted only when at least one pixel is actually painted. By default the input
 * buffer is never modified; callers that own a freshly decoded buffer may pass
 * `{ in_place: true }` to avoid copying the whole RGBA frame before encoding. A mismatched
 * RGBA length raises RangeError.
 */
export function maskImageRegions(
  rgba: Uint8Array,
  width: number,
  height: number,
  rects: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
  opts?: { in_place?: boolean },
): { rgba: Uint8Array; masks: number } {
  assertRgbaBuffer(rgba, width, height, true);
  // Redactor owns the freshly decoded RGBA buffer and computes raw luma before
  // masking, so it can paint in place and skip a whole-frame (~10MB) copy.
  const out = opts?.in_place === true ? rgba : rgba.slice();
  let masks = 0;
  for (const rect of rects) {
    const { x, y, w, h } = rect;
    // Non-finite geometry cannot be rounded or clipped safely; fail closed rather than skip a mask.
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
      throw new RangeError('mask rectangle coordinates must be finite numbers');
    }
    // Zero/negative extents are empty rectangles and never mask any pixel.
    if (w <= 0 || h <= 0) continue;
    // Outward rounding guarantees every potentially touched source pixel is covered (no fractional leak).
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(width, Math.ceil(x + w));
    const y1 = Math.min(height, Math.ceil(y + h));
    // Rectangles fully outside the image or collapsed after clipping do not count as applied.
    if (x1 <= x0 || y1 <= y0) continue;
    masks += 1;
    for (let py = y0; py < y1; py += 1) {
      let index = (py * width + x0) * 4;
      const end = (py * width + x1) * 4;
      for (; index < end; index += 4) {
        out[index] = 0;
        out[index + 1] = 0;
        out[index + 2] = 0;
        out[index + 3] = 255;
      }
    }
  }
  return { rgba: out, masks };
}

/**
 * Nearest-neighbour thumbnail for an already-redacted image. The long edge is at most
 * `maxLongEdge`; images already within the bound are returned as an unchanged copy.
 */
export function resizeDecodedNearest(
  rgba: Uint8Array,
  width: number,
  height: number,
  maxLongEdge: number,
  opts?: { in_place?: boolean },
): { rgba: Uint8Array; width: number; height: number } {
  assertRgbaBuffer(rgba, width, height, false);
  if (!Number.isInteger(maxLongEdge) || maxLongEdge < 1) {
    throw new RangeError('maxLongEdge must be a positive integer');
  }
  const longEdge = Math.max(width, height);
  // No upscaling: once the image already fits, keep its exact dimensions and
  // return a defensive copy unless the caller owns a fresh decoded buffer.
  if (longEdge <= maxLongEdge) {
    return { rgba: opts?.in_place === true ? rgba : rgba.slice(), width, height };
  }
  let outWidth: number;
  let outHeight: number;
  if (width >= height) {
    outWidth = maxLongEdge;
    outHeight = Math.max(1, Math.min(maxLongEdge, Math.round((height * maxLongEdge) / width)));
  } else {
    outHeight = maxLongEdge;
    outWidth = Math.max(1, Math.min(maxLongEdge, Math.round((width * maxLongEdge) / height)));
  }
  const out = new Uint8Array(outWidth * outHeight * 4);
  for (let dy = 0; dy < outHeight; dy += 1) {
    // Sample at destination pixel centres; clamp guards against floating-point edge overshoot.
    const sy = Math.min(height - 1, Math.floor(((dy + 0.5) * height) / outHeight));
    for (let dx = 0; dx < outWidth; dx += 1) {
      const sx = Math.min(width - 1, Math.floor(((dx + 0.5) * width) / outWidth));
      const si = (sy * width + sx) * 4;
      const di = (dy * outWidth + dx) * 4;
      out[di] = rgba[si]!;
      out[di + 1] = rgba[si + 1]!;
      out[di + 2] = rgba[si + 2]!;
      out[di + 3] = rgba[si + 3]!;
    }
  }
  return { rgba: out, width: outWidth, height: outHeight };
}
