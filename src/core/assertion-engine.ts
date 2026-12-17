import { MAX_SAFE_TEXT_CHARS } from '../contracts/constants.js';
import type { Assertion, AssertionResult, CapabilityName } from '../contracts/types.js';
import { globMatchLinear, normalizeText, sanitizeUrl, sha256, truncateText } from './canonical.js';
import { ElementResolver, type MatchContext, type StaticFrameRecord } from './element-resolver.js';

export interface AssertionBatchResult {
  passed: boolean;
  total: number;
  passed_count: number;
  failed_count: number;
  error_count: number;
  not_run_count: number;
  results: AssertionResult[];
  frame: {
    target_id: string;
    session_id: string;
    epoch: string;
    seq: number;
    tree_hash: string;
  };
  eval_attempts: number;
  elapsed_ms: number;
}

export interface EvaluateBatchOptions {
  assertions: readonly Assertion[];
  frame_path?: string[];
  continue_on_failure: boolean;
  capabilities: readonly CapabilityName[];
  resolver?: ElementResolver;
}

function normalizeValue(value: string): string {
  return normalizeText(value);
}

function compareText(left: string, right: string, caseSensitive: boolean): string {
  const a = normalizeValue(left);
  const b = normalizeValue(right);
  if (caseSensitive) return a === b ? 'eq' : 'neq';
  return a.toLocaleLowerCase('und') === b.toLocaleLowerCase('und') ? 'eq' : 'neq';
}

function expectedDigest(expected: string | number, caseSensitive: boolean): string {
  const normalized = typeof expected === 'string' ? normalizeValue(expected) : String(expected);
  return sha256(caseSensitive ? normalized : normalized.toLocaleLowerCase('und'));
}

function countCompare(actual: number, op: NonNullable<Assertion['op']>, expected: number): boolean {
  switch (op) {
    case 'eq':
      return actual === expected;
    case 'gte':
      return actual >= expected;
    case 'lte':
      return actual <= expected;
    case 'gt':
      return actual > expected;
    case 'lt':
      return actual < expected;
  }
}

/**
 * Evaluates assertions synchronously against one immutable static snapshot.
 * Technical failures are per-item structured results; whole-frame failures are
 * handled by the caller's retry loop.
 */
export class AssertionEngine {
  private readonly resolver: ElementResolver;

  constructor(resolver = new ElementResolver()) {
    this.resolver = resolver;
  }

  evaluate(frame: StaticFrameRecord, opts: EvaluateBatchOptions): AssertionBatchResult {
    const results: AssertionResult[] = [];
    let stopped = false;
    for (let index = 0; index < opts.assertions.length; index += 1) {
      const assertion = opts.assertions[index]!;
      if (stopped) {
        results.push({
          index: index + 1,
          ...(assertion.id !== undefined ? { id: assertion.id } : {}),
          that: assertion.that,
          passed: false,
          reason: 'not_run',
          frame_seq: frame.seq,
          tree_hash: frame.treeHash,
        });
        continue;
      }
      const result = this.evaluateOne(frame, assertion, index + 1, opts);
      results.push(result);
      if (!result.passed && !opts.continue_on_failure) stopped = true;
    }
    const passedCount = results.filter((item) => item.passed).length;
    const failedCount = results.length - passedCount;
    const notRunCount = results.filter((item) => item.reason === 'not_run').length;
    const errorCount = results.filter((item) => !item.passed && item.error_code !== undefined).length;
    return {
      passed: failedCount === 0,
      total: results.length,
      passed_count: passedCount,
      failed_count: failedCount,
      error_count: errorCount,
      not_run_count: notRunCount,
      results,
      frame: {
        target_id: frame.targetId,
        session_id: frame.sessionId,
        epoch: frame.epoch,
        seq: frame.seq,
        tree_hash: frame.treeHash,
      },
      eval_attempts: 1,
      elapsed_ms: 0,
    };
  }

  private evaluateOne(
    frame: StaticFrameRecord,
    assertion: Assertion,
    index: number,
    opts: EvaluateBatchOptions,
  ): AssertionResult {
    const base = {
      index,
      ...(assertion.id !== undefined ? { id: assertion.id } : {}),
      that: assertion.that,
      frame_seq: frame.seq,
      tree_hash: frame.treeHash,
    };
    if (assertion.that === 'foreground_app') {
      if (!opts.capabilities.includes('foreground_app')) {
        return {
          ...base,
          passed: false,
          reason: 'capability_unsupported',
          error_code: 'CAPABILITY_UNSUPPORTED',
          actual_summary: null,
          expected_digest: expectedDigest(String(assertion.expected ?? ''), true),
        };
      }
      const actual = frame.foregroundApp ?? frame.safeTree.facts.foreground_app ?? null;
      const expected = String(assertion.expected ?? '');
      const passed = actual === expected;
      return {
        ...base,
        passed,
        reason: passed ? 'ok' : 'app_mismatch',
        actual_summary: actual,
        expected_digest: expectedDigest(expected, true),
      };
    }
    if (assertion.that === 'url_matches') {
      if (!opts.capabilities.includes('url') || !opts.capabilities.includes('with_origin')) {
        return {
          ...base,
          passed: false,
          reason: 'capability_unsupported',
          error_code: 'CAPABILITY_UNSUPPORTED',
          actual_summary: null,
          expected_digest: expectedDigest(String(assertion.expected ?? ''), true),
        };
      }
      const framePath =
        assertion.frame_path && assertion.frame_path.length > 0
          ? assertion.frame_path
          : opts.frame_path && opts.frame_path.length > 0
            ? opts.frame_path
            : ['main'];
      const url =
        frame.rawUrls.get(framePath.join('\u0000')) ??
        (framePath.join('\u0000') === 'main' ? frame.rawUrls.get('main') : undefined);
      const expected = String(assertion.expected ?? '');
      if (url === undefined) {
        return {
          ...base,
          passed: false,
          reason: 'frame_not_found',
          error_code: 'ELEMENT_NOT_FOUND',
          actual_summary: null,
          expected_digest: expectedDigest(expected, true),
        };
      }
      if (url.length > 8192) {
        return {
          ...base,
          passed: false,
          reason: 'url_too_long',
          actual_summary: truncateText(sanitizeUrl(url), MAX_SAFE_TEXT_CHARS).value,
          expected_digest: expectedDigest(expected, true),
        };
      }
      const passed = globMatchLinear(expected, url);
      return {
        ...base,
        passed,
        reason: passed ? 'ok' : 'url_mismatch',
        actual_summary: truncateText(sanitizeUrl(url), MAX_SAFE_TEXT_CHARS).value,
        expected_digest: expectedDigest(expected, true),
      };
    }

    if (!opts.capabilities.includes('ui_tree')) {
      return {
        ...base,
        passed: false,
        reason: 'capability_unsupported',
        error_code: 'CAPABILITY_UNSUPPORTED',
      };
    }
    if (!assertion.by) {
      return {
        ...base,
        passed: false,
        reason: 'value_mismatch',
        error_code: 'INVALID_ARGUMENT',
      };
    }
    // Default frame context: explicit assertion frame override, else batch default.
    const framePath =
      assertion.frame_path && assertion.frame_path.length > 0
        ? assertion.frame_path
        : opts.frame_path && opts.frame_path.length > 0
          ? opts.frame_path
          : ['main'];
    const match = this.resolver.match(frame, {
      by: assertion.by,
      frame_path: framePath,
      ...(assertion.within !== undefined ? { within: assertion.within } : {}),
      explicitFramePath: assertion.frame_path !== undefined,
    });
    if (match.error) {
      if (match.error.code === 'STALE_REF') {
        return {
          ...base,
          passed: false,
          reason: 'stale_ref',
          error_code: 'STALE_REF',
          matched_count: 0,
        };
      }
      if (match.error.code === 'CAPABILITY_UNSUPPORTED') {
        return {
          ...base,
          passed: false,
          reason: 'capability_unsupported',
          error_code: 'CAPABILITY_UNSUPPORTED',
        };
      }
      if (match.error.code === 'ELEMENT_NOT_FOUND') {
        return {
          ...base,
          passed: false,
          reason: 'frame_not_found',
          error_code: 'ELEMENT_NOT_FOUND',
          matched_count: 0,
        };
      }
      return {
        ...base,
        passed: false,
        reason: 'value_mismatch',
        error_code: 'INVALID_ARGUMENT',
      };
    }
    const matches = match.matches;
    switch (assertion.that) {
      case 'element_exists': {
        const passed = match.total >= 1;
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'element_not_found',
          matched_count: match.total,
          actual_summary: match.total,
        };
      }
      case 'element_not_exists': {
        const passed = match.total === 0;
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'element_not_found',
          matched_count: match.total,
          actual_summary: match.total,
        };
      }
      case 'element_visible': {
        const visibleCount = matches.filter(
          (item) => item.node.visible && item.node.bounds.w > 0 && item.node.bounds.h > 0,
        ).length;
        const passed = visibleCount >= 1;
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'element_not_found',
          matched_count: visibleCount,
          actual_summary: visibleCount,
        };
      }
      case 'element_enabled': {
        const enabledCount = matches.filter((item) => item.node.enabled).length;
        const passed = enabledCount >= 1;
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'element_not_found',
          matched_count: enabledCount,
          actual_summary: enabledCount,
        };
      }
      case 'count': {
        const expected = Number(assertion.expected);
        const op = assertion.op ?? 'eq';
        const passed = Number.isInteger(expected) && countCompare(match.total, op, expected);
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'count_mismatch',
          matched_count: match.total,
          actual_summary: match.total,
          expected_digest: expectedDigest(expected, true),
        };
      }
      case 'text_equals':
      case 'text_contains': {
        const expected = typeof assertion.expected === 'string' ? assertion.expected : '';
        const caseSensitive = assertion.case_sensitive !== false;
        const digest = expectedDigest(expected, caseSensitive);
        if (match.total !== 1) {
          return {
            ...base,
            passed: false,
            reason: 'match_count_not_one',
            matched_count: match.total,
            actual_summary: null,
            expected_digest: digest,
          };
        }
        const ctx = matches[0]! as MatchContext;
        if (ctx.safe.sensitive) {
          return {
            ...base,
            passed: false,
            reason: 'sensitive_value_redacted',
            matched_count: 1,
            actual_summary: '[REDACTED]',
            expected_digest: digest,
          };
        }
        const actualRaw = ctx.safe.text_masked ?? ctx.safe.name ?? '';
        const actualNorm = normalizeText(actualRaw);
        const expectedNorm = normalizeText(expected);
        const left = caseSensitive ? actualNorm : actualNorm.toLocaleLowerCase('und');
        const right = caseSensitive ? expectedNorm : expectedNorm.toLocaleLowerCase('und');
        let passed: boolean;
        if (assertion.that === 'text_equals') passed = left === right;
        else passed = expectedNorm.length > 0 && left.includes(right);
        return {
          ...base,
          passed,
          reason: passed ? 'ok' : 'value_mismatch',
          matched_count: 1,
          actual_summary: truncateText(actualRaw, MAX_SAFE_TEXT_CHARS).value,
          expected_digest: digest,
        };
      }
      default:
        return {
          ...base,
          passed: false,
          reason: 'value_mismatch',
          error_code: 'INVALID_ARGUMENT',
        };
    }
  }
}
