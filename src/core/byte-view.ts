/**
 * Return a plain Uint8Array view over the same bytes. Node's Buffer is a
 * Uint8Array subclass backed by a pooled ArrayBuffer; returning it directly is
 * zero-copy but changes constructor/deep-equality semantics for API consumers.
 * Constructing a plain view uses (buffer, byteOffset, byteLength) and therefore
 * also copies nothing.
 */
export function asUint8ArrayView(bytes: Uint8Array): Uint8Array {
  if (bytes.constructor === Uint8Array) return bytes;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
