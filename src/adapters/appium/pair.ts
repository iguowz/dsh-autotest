import type { CapturePairProof } from '../../contracts/raw.js';

/**
 * Frame-pair proof evaluation for the iOS Appium/WDA adapter (detailed design §4.6).
 * Appium/WDA cannot observe a physically atomic capture, so the adapter never
 * emits `atomic`: only `wda-source-redump` pairs whose window token and three
 * source fingerprints agree within the configured span may become verified.
 */

export type WdaPairUnverifiedReason = 'token_changed' | 'hash_changed' | 'span_exceeded' | 'unsupported';

export interface WdaPairObservation {
  /** Window/bundle token read before the first source dump; null when unavailable. */
  pre_token: string | null;
  /** Window/bundle token read after the post source dump; null when unavailable. */
  post_token: string | null;
  pre_raw_fingerprint: string | null;
  post_raw_fingerprint: string | null;
  delivered_raw_fingerprint: string | null;
  span_ms: number;
}

export interface WdaPairEvaluationOptions {
  max_span_ms: number;
  captured_at_mono_ms: number;
  /** True when either medium is missing, unparseable or truncated. */
  incomplete?: boolean;
}

/** Build an unverified proof; an unverified sample may only be a dynamic observation. */
export function wdaUnverifiedProof(reason: WdaPairUnverifiedReason): CapturePairProof {
  return { kind: 'unverified', reason };
}

/**
 * Evaluate one pairing attempt.
 * Ordering matters for diagnostics: a missing token means the pair cannot be
 * expressed at all, a changed token is reported before a changed fingerprint,
 * and the span bound is checked last (mirrors the Android uiautomator path).
 */
export function evaluateWdaSourcePairProof(
  observation: WdaPairObservation,
  options: WdaPairEvaluationOptions,
): CapturePairProof {
  // Truncated or missing media can never prove a static frame, regardless of hashes.
  if (options.incomplete === true) return wdaUnverifiedProof('unsupported');
  const {
    pre_token,
    post_token,
    pre_raw_fingerprint,
    post_raw_fingerprint,
    delivered_raw_fingerprint,
    span_ms,
  } = observation;
  if (pre_token === null || post_token === null || pre_token.length === 0 || post_token.length === 0) {
    return wdaUnverifiedProof('unsupported');
  }
  // A changed window/orientation/bundle token invalidates the pair even if the XML happened to match.
  if (pre_token !== post_token) return wdaUnverifiedProof('token_changed');
  if (
    pre_raw_fingerprint === null ||
    post_raw_fingerprint === null ||
    delivered_raw_fingerprint === null ||
    pre_raw_fingerprint.length === 0 ||
    post_raw_fingerprint.length === 0 ||
    delivered_raw_fingerprint.length === 0
  ) {
    return wdaUnverifiedProof('unsupported');
  }
  // All three dumps must carry the exact same raw fingerprint (pre == delivered == post).
  if (pre_raw_fingerprint !== post_raw_fingerprint || pre_raw_fingerprint !== delivered_raw_fingerprint) {
    return wdaUnverifiedProof('hash_changed');
  }
  if (
    !Number.isFinite(span_ms) ||
    span_ms < 0 ||
    !Number.isFinite(options.max_span_ms) ||
    span_ms > options.max_span_ms
  ) {
    return wdaUnverifiedProof('span_exceeded');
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
    verifier: 'wda-source-redump',
  };
}

/** pair=true allows at most two bounded attempts; pair=false is a single attempt. */
export function maxWdaPairAttempts(pairRequested: boolean): number {
  return pairRequested ? 2 : 1;
}
