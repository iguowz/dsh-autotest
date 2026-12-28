import { createHash } from 'node:crypto';
import { REDACTION_TEXT } from '../contracts/constants.js';
import type { JsonObject, SafeRecord } from '../contracts/types.js';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * RFC 8785-compatible canonical JSON for the value domain used by this plugin.
 * Numbers are finite JSON numbers; object keys are sorted by UTF-16 code units.
 */
export function jcs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number cannot be canonicalized');
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported canonical JSON value: ${typeof value}`);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256(data: string | Uint8Array): string {
  return `sha256:${sha256Hex(data)}`;
}

export function sha256Jcs(value: unknown): string {
  return sha256(jcs(value));
}

export function normalizeText(value: string): string {
  return value.normalize('NFC').trim();
}

export function truncateText(value: string, max: number): { value: string; truncated: boolean } {
  if (value.length <= max) return { value, truncated: false };
  if (max <= 0) return { value: '', truncated: true };
  return { value: value.slice(0, Math.max(0, max - 1)) + '…', truncated: true };
}

/** 预排序去重后的秘密列表：同一帧内多个节点/标识复用，避免逐字段重复排序。 */
export type PreparedSecrets = readonly string[];

export function prepareSecretsForMasking(secrets: readonly string[]): PreparedSecrets {
  if (secrets.length === 0) return [];
  return [...new Set(secrets.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
}

export function maskPreparedSecretsInText(
  text: string,
  unique: PreparedSecrets,
): { text: string; count: number } {
  if (unique.length === 0) return { text, count: 0 };
  // Replace longest-first with an opaque sentinel that cannot contain or be
  // contained in a secret. This preserves the documented overlap precedence
  // (longer secret wins) while preventing shorter secrets from matching the
  // literal "[REDACTED]" marker inserted for a longer one.
  let marker: string;
  const combined = text + unique.join('');
  let codePoint = 0xe000;
  while (codePoint <= 0xf8ff && combined.includes(String.fromCharCode(codePoint))) {
    codePoint += 1;
  }
  if (codePoint <= 0xf8ff) marker = String.fromCharCode(codePoint);
  else marker = '\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007';
  const sentinel = marker.repeat(8);
  let result = text;
  let count = 0;
  for (const secret of unique) {
    let index = result.indexOf(secret);
    while (index !== -1) {
      result = result.slice(0, index) + sentinel + result.slice(index + secret.length);
      count += 1;
      index = result.indexOf(secret, index + sentinel.length);
    }
  }
  return { text: result.split(sentinel).join(REDACTION_TEXT), count };
}

export function maskSecretsInText(text: string, secrets: readonly string[]): { text: string; count: number } {
  // Most frames carry no registered input yet; avoid allocating/sorting an
  // empty secret set on every text and identifier redaction call.
  if (secrets.length === 0) return { text, count: 0 };
  return maskPreparedSecretsInText(text, prepareSecretsForMasking(secrets));
}

export function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const scheme = url.protocol;
    if (scheme !== 'http:' && scheme !== 'https:') {
      // Non-network documents never expose their path or opaque payload.
      if (scheme === 'about:' && url.href === 'about:blank') return 'about:blank';
      return `${scheme}//[redacted]`;
    }
    const path = url.pathname || '/';
    const names = [...new Set(url.searchParams.keys())];
    const query = names.length
      ? '?' + names.map((name) => `${encodeURIComponent(name)}=${REDACTION_TEXT}`).join('&')
      : '';
    return `${url.protocol}//${url.host}${path}${query}`;
  } catch {
    return '[REDACTED_URL]';
  }
}

export function originOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Linear O(n*m) full-string glob matching where only `*` is special. */
export function globMatchLinear(pattern: string, text: string): boolean {
  const p = [...pattern];
  const t = [...text];
  let pi = 0;
  let ti = 0;
  let star = -1;
  let match = 0;
  while (ti < t.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi;
      match = ti;
      pi += 1;
    } else if (pi < p.length && p[pi] === t[ti]) {
      pi += 1;
      ti += 1;
    } else if (star !== -1) {
      pi = star + 1;
      match += 1;
      ti = match;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function safeRecord(value: Record<string, unknown>): SafeRecord {
  const result: SafeRecord = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      result[key] = item;
    }
  }
  return result;
}

export function stableStringifyForFingerprint(value: unknown): string {
  return jcs(value as JsonObject);
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

export function jsonPointer(path: readonly (string | number)[]): string {
  if (path.length === 0) return '';
  return '/' + path.map((segment) => String(segment).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');
}
