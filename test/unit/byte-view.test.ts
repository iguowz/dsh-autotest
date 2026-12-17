import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { asUint8ArrayView } from '../../src/core/byte-view.js';

describe('asUint8ArrayView', () => {
  it('returns plain Uint8Array inputs unchanged', () => {
    const plain = new Uint8Array([1, 2, 3]);
    expect(asUint8ArrayView(plain)).toBe(plain);
  });

  it('wraps a Node Buffer as a plain Uint8Array view sharing the same memory', () => {
    const buffer = Buffer.from([1, 2, 3, 4]);
    const view = asUint8ArrayView(buffer);
    expect(view).toBeInstanceOf(Uint8Array);
    expect(view.constructor).toBe(Uint8Array);
    expect(view).not.toBe(buffer);
    expect(view.buffer).toBe(buffer.buffer);
    expect(view.byteOffset).toBe(buffer.byteOffset);
    expect(view.byteLength).toBe(buffer.byteLength);
    buffer[1] = 99;
    expect(view[1]).toBe(99);
    view[2] = 77;
    expect(buffer[2]).toBe(77);
  });

  it('preserves the byteOffset and length of Buffer subarrays', () => {
    const buffer = Buffer.from([1, 2, 3, 4, 5]);
    const sub = buffer.subarray(1, 4);
    const view = asUint8ArrayView(sub);
    expect(view.buffer).toBe(buffer.buffer);
    expect(view.byteOffset).toBe(sub.byteOffset);
    expect(Array.from(view)).toEqual([2, 3, 4]);
  });
});
