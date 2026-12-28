import type { CapturePairProof } from '../../contracts/raw.js';

/**
 * iphone-control 的配对证明。
 *
 * CoreDevice 工具是分开的 list_elements / screenshot / list_elements 三次 MCP 调用，
 * 服务端无法提供跨越图像与 UI 树的物理原子快照，因此绝不声明 atomic；只有
 * pre/delivered/post 三份元素树指纹与几何 token 完全一致且跨度有界时，
 * 才生成 `iphone-control-redump` verified proof。
 */
export type IphonePairUnverifiedReason = 'token_changed' | 'hash_changed' | 'span_exceeded' | 'unsupported';

export interface IphonePairObservation {
  pre_token: string | null;
  post_token: string | null;
  pre_raw_fingerprint: string | null;
  post_raw_fingerprint: string | null;
  delivered_raw_fingerprint: string | null;
  span_ms: number;
}

export interface IphonePairEvaluationOptions {
  max_span_ms: number;
  captured_at_mono_ms: number;
  incomplete?: boolean;
}

export function iphoneUnverifiedProof(reason: IphonePairUnverifiedReason): CapturePairProof {
  return { kind: 'unverified', reason };
}

export function evaluateIphonePairProof(
  observation: IphonePairObservation,
  options: IphonePairEvaluationOptions,
): CapturePairProof {
  if (options.incomplete === true) return iphoneUnverifiedProof('unsupported');
  const {
    pre_token,
    post_token,
    pre_raw_fingerprint,
    post_raw_fingerprint,
    delivered_raw_fingerprint,
    span_ms,
  } = observation;
  if (pre_token === null || post_token === null || pre_token.length === 0 || post_token.length === 0) {
    return iphoneUnverifiedProof('unsupported');
  }
  if (pre_token !== post_token) return iphoneUnverifiedProof('token_changed');
  if (
    pre_raw_fingerprint === null ||
    post_raw_fingerprint === null ||
    delivered_raw_fingerprint === null ||
    pre_raw_fingerprint.length === 0 ||
    post_raw_fingerprint.length === 0 ||
    delivered_raw_fingerprint.length === 0
  ) {
    return iphoneUnverifiedProof('unsupported');
  }
  if (pre_raw_fingerprint !== post_raw_fingerprint || pre_raw_fingerprint !== delivered_raw_fingerprint) {
    return iphoneUnverifiedProof('hash_changed');
  }
  if (
    !Number.isFinite(span_ms) ||
    span_ms < 0 ||
    !Number.isFinite(options.max_span_ms) ||
    span_ms > options.max_span_ms
  ) {
    return iphoneUnverifiedProof('span_exceeded');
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
    verifier: 'iphone-control-redump',
  };
}

export function maxIphonePairAttempts(pairRequested: boolean): number {
  return pairRequested ? 2 : 1;
}
