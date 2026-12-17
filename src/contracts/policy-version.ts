import { sha256Jcs } from '../core/canonical.js';

export const BUILTIN_REDACTION_RULE_VERSION = 'builtin-v1';

export interface RedactionPolicyVersionInput {
  redact_sensitive: boolean;
  sensitive_patterns: ReadonlyArray<{ name: string; pattern: string; flags?: 'i' }>;
}

/**
 * A policy change must invalidate LocalAI caches and be visible in evidence.
 * Only the policy shape enters the digest; no secret values are involved.
 */
export function redactionPolicyVersion(input: RedactionPolicyVersionInput): string {
  const digest = sha256Jcs({
    policy_schema_version: 1,
    redact_sensitive: input.redact_sensitive,
    ordered_patterns: input.sensitive_patterns,
    builtin_rule_version: BUILTIN_REDACTION_RULE_VERSION,
  });
  return `redact-v1-${digest.slice('sha256:'.length, 'sha256:'.length + 8)}`;
}
