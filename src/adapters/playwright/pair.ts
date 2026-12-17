import type { CapturePairProof } from '../../contracts/raw.js';

/**
 * Pure capture-pair proof evaluation for the Playwright adapter (detailed design §4.6).
 * The adapter never claims `atomic`; only a verified dom-recheck pair can become static.
 */

export type PairUnverifiedReason = 'token_changed' | 'hash_changed' | 'span_exceeded' | 'unsupported';
export type PairVerifier = 'dom-recheck' | 'cdp-dom-recheck' | 'uiautomator-redump' | 'wda-source-redump';

export interface PairAttemptObservation {
  pre_token: string;
  post_token: string;
  pre_raw_fingerprint: string;
  post_raw_fingerprint: string;
  delivered_raw_fingerprint: string;
  span_ms: number;
}

export interface PairEvaluationOptions {
  max_span_ms: number;
  captured_at_mono_ms: number;
  verifier?: PairVerifier;
  /** Set when a frame could not be serialized or the structure was truncated. */
  incomplete?: boolean;
}

export function unverifiedProof(reason: PairUnverifiedReason): CapturePairProof {
  return { kind: 'unverified', reason };
}

/**
 * Evaluate one capture attempt.
 * Priority follows §4.6: token mismatch is reported first, then fingerprint mismatch, then
 * span; a truncated/unserializable structure can never be verified.
 */
export function evaluatePairProof(
  observation: PairAttemptObservation,
  options: PairEvaluationOptions,
): CapturePairProof {
  if (options.incomplete) return unverifiedProof('unsupported');
  const {
    pre_token,
    post_token,
    pre_raw_fingerprint,
    post_raw_fingerprint,
    delivered_raw_fingerprint,
    span_ms,
  } = observation;
  if (pre_token.length === 0 || post_token.length === 0 || pre_token !== post_token) {
    return unverifiedProof('token_changed');
  }
  if (
    pre_raw_fingerprint.length === 0 ||
    post_raw_fingerprint.length === 0 ||
    delivered_raw_fingerprint.length === 0 ||
    pre_raw_fingerprint !== post_raw_fingerprint ||
    pre_raw_fingerprint !== delivered_raw_fingerprint
  ) {
    return unverifiedProof('hash_changed');
  }
  if (
    !Number.isFinite(span_ms) ||
    span_ms < 0 ||
    !Number.isFinite(options.max_span_ms) ||
    span_ms > options.max_span_ms
  ) {
    return unverifiedProof('span_exceeded');
  }
  return {
    kind: 'verified',
    pre_token,
    post_token,
    pre_raw_fingerprint,
    post_raw_fingerprint,
    delivered_raw_fingerprint,
    captured_at_mono_ms: options.captured_at_mono_ms,
    span_ms,
    verifier: options.verifier ?? 'dom-recheck',
  };
}

/** pair=true allows at most two bounded attempts; pair=false is a single attempt. */
export function maxPairAttempts(pairRequested: boolean): number {
  return pairRequested ? 2 : 1;
}
