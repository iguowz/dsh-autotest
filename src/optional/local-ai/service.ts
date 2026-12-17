import { CANDIDATE_KEY_SALT, REDACTION_TEXT } from '../../contracts/constants.js';
import {
  AutomationError,
  isAutomationError,
  type SafeDetail,
  type SafeError,
} from '../../contracts/errors.js';
import type { SafeTreeNode, SafeTree, SummaryV1 } from './types.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
import { NEED } from '../../core/runtime-core.js';
import type { LocalAICacheEntry, LocalAIProviderStatus } from '../../contracts/types.js';
import type {
  LocalAIPort,
  LocalAISummarizeRequest,
  LocalAIProviderResponse,
  LocalAIVisionRequest,
} from '../../ports/local-ai.js';
import { isLoopbackEndpoint, endpointLabelOf } from './openai-compatible-client.js';
import { jcs, sanitizeUrl, sha256, sha256Hex, sha256Jcs, truncateText } from '../../core/canonical.js';
import { linkSignals, remainingMs } from '../../core/async.js';

export interface SummaryCandidate {
  ref: string | null;
  label: string;
  role: string;
  reason?: string;
  confidence?: number;
  source: 'structural' | 'ocr';
}

export interface SummaryOutput {
  target_id: string;
  session_id: string;
  epoch: string;
  seq: number;
  tree_hash: string;
  source: 'rules' | 'local_model' | 'cache' | 'ocr';
  degraded: string | null;
  confidence?: number;
  truncated: boolean;
  max_tokens: number;
  summary: string;
  candidates: SummaryCandidate[];
  provenance: {
    model?: string;
    model_version?: string;
    template_version: 'ui-summary-v1';
    schema_version: '1';
    ocr?: boolean;
  };
  cache_hit: boolean;
  elapsed_ms: number;
  warnings?: string[];
  [key: string]: unknown;
}

interface CandidateInfo {
  candidate_key: string;
  index: number;
  ref: string;
  label: string;
  role: string;
  safe: SafeTreeNode;
}

interface CachedSummaryValue {
  summary: string;
  candidates: Array<{
    candidate_key: string;
    label: string;
    role: string;
    reason?: string;
    confidence?: number;
  }>;
  confidence: number;
  truncated: boolean;
  model_id: string;
  model_version: string;
}

function invalidOutput(): never {
  throw new Error('invalid model output');
}

function hasForbiddenModelFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => hasForbiddenModelFields(item));
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (
        [
          'ref',
          'x',
          'y',
          'bounds',
          'coordinate',
          'coordinates',
          'action',
          'cmd_id',
          'lease_id',
          'principal',
          'principal_id',
          'owner',
        ].includes(key.toLowerCase())
      ) {
        return true;
      }
      if (hasForbiddenModelFields(item)) return true;
    }
  }
  return false;
}

/**
 * Local reasoning models occasionally wrap their whole answer in one Markdown
 * JSON fence even when instructed not to. Accept only a fence that encloses the
 * entire output (no prose before/after, no other language tag), then still run
 * the exact same strict schema validation. This is parsing tolerance, not
 * semantic relaxation; partial/unstructured output remains schema-invalid.
 */
function parseModelJson(raw: string): unknown {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (trimmed.startsWith('```')) {
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(trimmed);
    if (!fenced) return undefined;
    candidate = fenced[1]!.trim();
  }
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/** Strict validation of SummaryV1; returns degraded reason instead of throwing for model faults. */
export function validateSummaryV1(
  raw: string,
  allowedKeys: ReadonlySet<string>,
  minConfidence: number,
):
  | { ok: true; value: SummaryV1 }
  | {
      ok: false;
      degraded: 'local_ai_schema_invalid' | 'local_ai_invalid_output' | 'local_ai_low_confidence';
    } {
  const parsed = parseModelJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  const obj = parsed as Record<string, unknown>;
  const required = [
    'schema_version',
    'task',
    'summary',
    'candidates',
    'confidence',
    'truncated',
    'risk_notes',
  ];
  if (
    Object.keys(obj).some((key) => !required.includes(key)) ||
    required.some((key) => obj[key] === undefined)
  ) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (obj.schema_version !== '1' || obj.task !== 'summarize')
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (typeof obj.summary !== 'string' || obj.summary.length > 4000)
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (typeof obj.truncated !== 'boolean') return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (
    typeof obj.confidence !== 'number' ||
    !Number.isFinite(obj.confidence) ||
    obj.confidence < 0 ||
    obj.confidence > 1
  ) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (!Array.isArray(obj.risk_notes) || obj.risk_notes.length > 8)
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  for (const note of obj.risk_notes) {
    if (typeof note !== 'string' || note.length > 256)
      return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (!Array.isArray(obj.candidates) || obj.candidates.length > 20)
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (hasForbiddenModelFields(obj)) return { ok: false, degraded: 'local_ai_invalid_output' };
  const candidates: SummaryV1['candidates'] = [];
  const seen = new Set<string>();
  for (const item of obj.candidates) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    const entry = item as Record<string, unknown>;
    if (
      Object.keys(entry).some(
        (key) => !['candidate_key', 'label', 'role', 'reason', 'confidence'].includes(key),
      )
    ) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (
      typeof entry.candidate_key !== 'string' ||
      typeof entry.label !== 'string' ||
      typeof entry.role !== 'string'
    ) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (entry.label.length > 256 || entry.role.length > 64)
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    if (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > 256)) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (
      entry.confidence !== undefined &&
      (typeof entry.confidence !== 'number' ||
        !Number.isFinite(entry.confidence) ||
        entry.confidence < 0 ||
        entry.confidence > 1)
    ) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (!allowedKeys.has(entry.candidate_key) || seen.has(entry.candidate_key)) {
      return { ok: false, degraded: 'local_ai_invalid_output' };
    }
    seen.add(entry.candidate_key);
    const candidate: SummaryV1['candidates'][number] = {
      candidate_key: entry.candidate_key,
      label: entry.label,
      role: entry.role,
    };
    if (entry.reason !== undefined) candidate.reason = entry.reason as string;
    if (entry.confidence !== undefined) candidate.confidence = entry.confidence as number;
    candidates.push(candidate);
  }
  if (obj.confidence < minConfidence) return { ok: false, degraded: 'local_ai_low_confidence' };
  return {
    ok: true,
    value: {
      schema_version: '1',
      task: 'summarize',
      summary: obj.summary,
      candidates,
      confidence: obj.confidence,
      truncated: obj.truncated,
      risk_notes: obj.risk_notes as string[],
    },
  };
}

export interface OcrV1Candidate {
  label: string;
  role: string;
  reason?: string;
  confidence?: number;
}

export interface OcrV1 {
  schema_version: '1';
  task: 'ocr';
  summary: string;
  candidates: OcrV1Candidate[];
  confidence: number;
  truncated: boolean;
  risk_notes: string[];
}

export type OcrValidationResult =
  | { ok: true; value: OcrV1 }
  | {
      ok: false;
      degraded: 'local_ai_schema_invalid' | 'local_ai_invalid_output' | 'local_ai_low_confidence';
    };

export const LOCAL_AI_SAFE_TREE_MAX_NODES = 192;
export const LOCAL_AI_SAFE_TREE_MAX_BYTES = 128 * 1024;

/**
 * Deterministic input budget for model requests: keep preferred candidate
 * nodes first, then fill in document order up to the node and serialized-byte
 * limits. The original tree_hash stays the cache/provenance identity and
 * `truncated:true` tells the model the view is partial. The local rules summary
 * still uses the full SafeTree, so this only reduces model input tokens/latency.
 */
export function trimSafeTreeForModel(
  tree: SafeTree,
  preferredIndices: readonly number[] = [],
  maxNodes = LOCAL_AI_SAFE_TREE_MAX_NODES,
  maxBytes = LOCAL_AI_SAFE_TREE_MAX_BYTES,
): SafeTree {
  const total = tree.nodes.length;
  if (total === 0) return tree;
  const selected = new Set<number>();
  for (const index of preferredIndices) {
    if (Number.isInteger(index) && index >= 0 && index < total && selected.size < maxNodes)
      selected.add(index);
  }
  for (let index = 0; index < total && selected.size < maxNodes; index += 1) selected.add(index);
  const sorted = [...selected].sort((a, b) => a - b);
  const nodes = sorted.map((index) => tree.nodes[index]!);
  const wasTrimmed = nodes.length < total;
  let candidate: SafeTree = wasTrimmed ? { ...tree, nodes, truncated: true } : tree;
  // Byte budget includes the surrounding SafeTree metadata/frames. Drop the
  // last selected non-preferred nodes if needed, keeping at least one node.
  while (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes && nodes.length > 1) {
    let dropIndex = nodes.length - 1;
    while (dropIndex >= 0 && preferredIndices.includes(sorted[dropIndex]!)) dropIndex -= 1;
    if (dropIndex < 0) dropIndex = nodes.length - 1;
    nodes.splice(dropIndex, 1);
    candidate = { ...tree, nodes, truncated: true };
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes && nodes.length === 1) {
    candidate = { ...tree, nodes: [], truncated: true };
  }
  return candidate;
}

/**
 * Strict validation for the optional OCR/VLM fallback. OCR candidates never
 * carry candidate keys or refs; all of them are non-executable text hints.
 */
export function validateOcrV1(raw: string, minConfidence: number): OcrValidationResult {
  const parsed = parseModelJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  const obj = parsed as Record<string, unknown>;
  const required = [
    'schema_version',
    'task',
    'summary',
    'candidates',
    'confidence',
    'truncated',
    'risk_notes',
  ];
  if (
    Object.keys(obj).some((key) => !required.includes(key)) ||
    required.some((key) => obj[key] === undefined)
  ) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (obj.schema_version !== '1' || obj.task !== 'ocr')
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (typeof obj.summary !== 'string' || obj.summary.length > 4000) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (typeof obj.truncated !== 'boolean') return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (
    typeof obj.confidence !== 'number' ||
    !Number.isFinite(obj.confidence) ||
    obj.confidence < 0 ||
    obj.confidence > 1
  ) {
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (!Array.isArray(obj.risk_notes) || obj.risk_notes.length > 8)
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  for (const note of obj.risk_notes) {
    if (typeof note !== 'string' || note.length > 256)
      return { ok: false, degraded: 'local_ai_schema_invalid' };
  }
  if (!Array.isArray(obj.candidates) || obj.candidates.length > 20)
    return { ok: false, degraded: 'local_ai_schema_invalid' };
  if (hasForbiddenModelFields(obj)) return { ok: false, degraded: 'local_ai_invalid_output' };
  const candidates: OcrV1Candidate[] = [];
  for (const item of obj.candidates) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !['label', 'role', 'reason', 'confidence'].includes(key))) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (
      typeof entry.label !== 'string' ||
      entry.label.length > 256 ||
      typeof entry.role !== 'string' ||
      entry.role.length > 64
    ) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > 256)) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    if (
      entry.confidence !== undefined &&
      (typeof entry.confidence !== 'number' ||
        !Number.isFinite(entry.confidence) ||
        entry.confidence < 0 ||
        entry.confidence > 1)
    ) {
      return { ok: false, degraded: 'local_ai_schema_invalid' };
    }
    const candidate: OcrV1Candidate = { label: entry.label, role: entry.role };
    if (entry.reason !== undefined) candidate.reason = entry.reason as string;
    if (entry.confidence !== undefined) candidate.confidence = entry.confidence as number;
    candidates.push(candidate);
  }
  if (obj.confidence < minConfidence) return { ok: false, degraded: 'local_ai_low_confidence' };
  return {
    ok: true,
    value: {
      schema_version: '1',
      task: 'ocr',
      summary: obj.summary,
      candidates,
      confidence: obj.confidence,
      truncated: obj.truncated,
      risk_notes: obj.risk_notes as string[],
    },
  };
}

/**
 * Optional LocalAI orchestration: deterministic rule summaries are always built
 * first; model enhancement is cacheable and fail-open only for this auxiliary
 * feature. Model output never enters authorization, coordinates, or actions.
 */
export class LocalAIService {
  private cache = new Map<string, { entry: LocalAICacheEntry; valueSafe: CachedSummaryValue }>();
  private cacheBytes = 0;
  private hits = 0;
  private misses = 0;
  private inUse = 0;
  private consecutiveFailures = 0;
  private openUntilMono = 0;
  private halfOpenProbeInFlight = false;
  private lastError: SafeError | undefined;
  private lastOkAtMs: number | undefined;
  private statusCache: { status: LocalAIProviderStatus; untilMono: number } | null = null;
  private unloadTimer: import('../../ports/core.js').TimerHandle | null = null;
  private disposed = false;

  constructor(
    private readonly core: RuntimeCore,
    private readonly port: LocalAIPort | undefined,
  ) {}

  private get config() {
    return this.core.config;
  }

  private endpointLabel(): string {
    return endpointLabelOf(this.config.local_ai.endpoint);
  }

  private unavailableStatus(reason: string, cause?: string): LocalAIProviderStatus {
    return {
      available: false,
      provider: this.config.local_ai.provider,
      endpoint_label: this.endpointLabel(),
      text_model: this.config.local_ai.text_model,
      ...(this.config.local_ai.vision_model ? { vision_model: this.config.local_ai.vision_model } : {}),
      degraded: true,
      last_error: {
        code: 'LOCAL_AI_UNAVAILABLE',
        message: '本地模型服务当前不可用',
        retryable: true,
        details: { reason },
        ...(cause ? { cause_code: cause } : {}),
      },
    };
  }

  private updateOptionalHealth(status: { available: boolean; degraded: boolean }): void {
    this.core.optionalHealth.local_ai = {
      enabled: true,
      available: status.available,
      degraded: status.degraded,
    };
  }

  private async probeStatus(signal?: AbortSignal): Promise<LocalAIProviderStatus> {
    if (!this.port) {
      const status = this.unavailableStatus('local_ai_port_missing');
      this.updateOptionalHealth(status);
      return status;
    }
    const { ctx, dispose } = this.core.opCtx('system', this.config.local_ai.timeout_ms, signal);
    try {
      let status: LocalAIProviderStatus;
      if (this.port.probe) status = await this.port.probe(ctx);
      else status = await this.port.getStatus(ctx);
      if (status.available) {
        this.lastOkAtMs = this.core.clock.wall_now_ms();
      } else if (status.last_error) {
        this.lastError = status.last_error;
      }
      this.updateOptionalHealth(status);
      return status;
    } catch (error) {
      const auto = isAutomationError(error)
        ? error
        : new AutomationError('LOCAL_AI_UNAVAILABLE', '本地模型服务不可用', {
            details: { reason: 'status_probe_failed' },
          });
      const status = this.unavailableStatus(
        String(auto.safe.details?.reason ?? 'status_probe_failed'),
        auto.safe.cause_code,
      );
      this.lastError = status.last_error;
      this.updateOptionalHealth(status);
      return status;
    } finally {
      dispose();
    }
  }

  async status(_principal_id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const nowMono = this.core.clock.mono_now_ms();
    let status: LocalAIProviderStatus;
    if (this.statusCache && nowMono < this.statusCache.untilMono) {
      status = this.statusCache.status;
    } else {
      status = await this.probeStatus(signal);
      // Status probing is cached for 5 seconds by monotonic clock.
      this.statusCache = { status, untilMono: nowMono + 5_000 };
    }
    const circuitOpen = this.consecutiveFailures >= 3 && nowMono < this.openUntilMono;
    const degraded = !status.available || status.degraded || circuitOpen || this.consecutiveFailures > 0;
    const lastError = circuitOpen
      ? {
          code: 'LOCAL_AI_UNAVAILABLE' as const,
          message: '本地模型熔断器已打开',
          retryable: true,
          details: { reason: 'circuit_open', retry_after_ms: Math.max(0, this.openUntilMono - nowMono) },
        }
      : (this.lastError ?? status.last_error);
    const result: Record<string, unknown> = {
      enabled: true,
      available: status.available && !circuitOpen,
      provider: status.provider,
      endpoint_label: status.endpoint_label,
      text_model: status.text_model,
      degraded,
      ...(status.vision_model !== undefined ? { vision_model: status.vision_model } : {}),
      ...(lastError ? { last_error: lastError } : {}),
      ...(this.lastOkAtMs !== undefined ? { last_ok_at_ms: this.lastOkAtMs } : {}),
      cache: {
        entries: this.cache.size,
        max_entries: this.config.local_ai.cache_max_entries,
        hits: this.hits,
        misses: this.misses,
      },
      limiter: { in_use: this.inUse, max_concurrency: this.config.local_ai.max_concurrency },
      data_egress_risk:
        this.config.local_ai.allow_remote_endpoint && !isLoopbackEndpoint(this.config.local_ai.endpoint),
      schema_version: 1,
    };
    return result;
  }

  private buildCandidates(frame: import('../../core/element-resolver.js').StaticFrameRecord): {
    map: Map<string, CandidateInfo>;
    list: CandidateInfo[];
  } {
    const map = new Map<string, CandidateInfo>();
    const list: CandidateInfo[] = [];
    const treeHash = frame.treeHash;
    for (let index = 0; index < frame.safeTree.nodes.length && list.length < 64; index += 1) {
      const safe = frame.safeTree.nodes[index]!;
      if (!safe.visible) continue;
      if (!(safe.clickable || safe.inputable || safe.name || safe.text_masked)) continue;
      const node = frame.nodes[index]!;
      const ref = frame.refByNodeId.get(node.node_id);
      if (!ref) continue;
      const nodePath = `nodes/${index}`;
      const key = `ck:${sha256Hex(`${CANDIDATE_KEY_SALT}${jcs({ tree_hash: treeHash, node_path: nodePath })}`).slice(0, 16)}`;
      const label = truncateText(safe.text_masked ?? safe.name ?? safe.role, 200).value;
      const info: CandidateInfo = {
        candidate_key: key,
        index,
        ref,
        label,
        role: safe.role,
        safe,
      };
      map.set(key, info);
      list.push(info);
    }
    return { map, list };
  }

  private rulesOutput(
    frame: import('../../core/element-resolver.js').StaticFrameRecord,
    runtime: import('../../core/runtime-core.js').TargetRuntime,
    candidates: CandidateInfo[],
    maxTokens: number,
    degraded: string | null,
    elapsedMs: number,
    warnings?: string[],
  ): SummaryOutput {
    const budget = Math.min(4000, maxTokens * 4);
    const treeSummary = this.core.summaryBuilder.treeSummary(frame.safeTree, budget);
    const result: SummaryOutput = {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      seq: frame.seq,
      tree_hash: frame.treeHash,
      source: 'rules',
      degraded,
      truncated: treeSummary.truncated,
      max_tokens: maxTokens,
      summary: treeSummary.text,
      candidates: candidates.slice(0, 8).map((candidate) => ({
        ref: candidate.ref,
        label: candidate.label,
        role: candidate.role,
        reason: 'visible control or text from safe structure',
        source: 'structural' as const,
      })),
      provenance: { template_version: 'ui-summary-v1', schema_version: '1' },
      cache_hit: false,
      elapsed_ms: Math.max(0, Math.round(elapsedMs)),
    };
    if (warnings && warnings.length > 0) result.warnings = warnings;
    return result;
  }

  private cacheKey(
    frame: import('../../core/element-resolver.js').StaticFrameRecord,
    runtime: import('../../core/runtime-core.js').TargetRuntime,
  ): string {
    // Candidate keys are derived from tree_hash/node_path, matching the cache
    // version tuple; the executable ref is always re-resolved on the live frame.
    return sha256Jcs({
      target_id: runtime.target.target_id,
      tree_hash: frame.treeHash,
      task: 'summarize',
      model_version: this.config.local_ai.text_model,
      prompt_version: 'ui-summary-v1',
      output_schema_version: 'summary-v1',
      redaction_policy_version: this.config.derived.redaction_policy_version,
    });
  }

  private cacheGet(key: string, nowMono: number): CachedSummaryValue | null {
    const item = this.cache.get(key);
    if (!item) {
      this.misses += 1;
      return null;
    }
    if (item.entry.expires_at_mono_ms <= nowMono) {
      this.cacheBytes -= item.entry.bytes;
      this.cache.delete(key);
      this.misses += 1;
      return null;
    }
    item.entry.last_used_mono_ms = nowMono;
    item.entry.expires_at_mono_ms = nowMono + this.config.local_ai.cache_ttl_ms;
    this.hits += 1;
    return item.valueSafe;
  }

  private cachePut(
    key: string,
    value: CachedSummaryValue,
    target_id: string,
    tree_hash: string,
    modelVersion: string,
    nowMono: number,
  ): void {
    const serialized = JSON.stringify(value);
    const bytes = new TextEncoder().encode(serialized).length;
    if (bytes > 65_536) return;
    const previous = this.cache.get(key);
    if (previous) {
      this.cacheBytes -= previous.entry.bytes;
      this.cache.delete(key);
    }
    while (
      this.cache.size >= this.config.local_ai.cache_max_entries ||
      this.cacheBytes + bytes > this.config.local_ai.cache_max_bytes
    ) {
      // Evict expired first, then least-recently-used.
      let victim: string | null = null;
      let oldest = Infinity;
      for (const [candidateKey, item] of this.cache) {
        if (item.entry.expires_at_mono_ms <= nowMono) {
          victim = candidateKey;
          break;
        }
        if (item.entry.last_used_mono_ms < oldest) {
          oldest = item.entry.last_used_mono_ms;
          victim = candidateKey;
        }
      }
      if (!victim) break;
      const removed = this.cache.get(victim);
      if (removed) this.cacheBytes -= removed.entry.bytes;
      this.cache.delete(victim);
    }
    if (
      this.cache.size >= this.config.local_ai.cache_max_entries ||
      bytes > this.config.local_ai.cache_max_bytes
    )
      return;
    const entry: LocalAICacheEntry = {
      key,
      target_id,
      tree_hash,
      task: 'summarize',
      model_version: modelVersion,
      prompt_version: 'ui-summary-v1',
      output_schema_version: 'summary-v1',
      redaction_policy_version: this.config.derived.redaction_policy_version,
      schema_version: 1,
      value_safe_json: serialized,
      bytes,
      created_at_mono_ms: nowMono,
      expires_at_mono_ms: nowMono + this.config.local_ai.cache_ttl_ms,
      last_used_mono_ms: nowMono,
    };
    this.cache.set(key, { entry, valueSafe: value });
    this.cacheBytes += bytes;
  }

  private recordModelFailure(
    degraded: string,
    message = '本地模型增强不可用，已回退规则摘要',
    details: Record<string, SafeDetail> = {},
  ): void {
    this.consecutiveFailures += 1;
    const now = this.core.clock.mono_now_ms();
    if (this.consecutiveFailures >= 3) this.openUntilMono = now + 30_000;
    const safe: SafeError = {
      code: 'LOCAL_AI_UNAVAILABLE',
      message,
      retryable: true,
      // 保留底层失败的安全标识（不限原文/凭据），便于状态页区分限流、配置
      // 不兼容、Schema 校验失败与超时，而不是所有故障都只显示 unavailable。
      details: { reason: degraded, ...details },
    };
    this.lastError = safe;
    this.updateOptionalHealth({
      available: !(this.consecutiveFailures >= 3 && now < this.openUntilMono),
      degraded: true,
    });
  }

  private recordModelSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntilMono = 0;
    this.lastError = undefined;
    this.lastOkAtMs = this.core.clock.wall_now_ms();
    this.updateOptionalHealth({ available: true, degraded: false });
  }

  private scheduleUnload(): void {
    if (this.disposed || this.config.local_ai.idle_unload_ms <= 0) return;
    if (this.unloadTimer) this.unloadTimer.cancel();
    const generation = this.core.clock.mono_now_ms();
    this.unloadTimer = this.core.clock.setTimeout(() => {
      this.unloadTimer = null;
      if (this.disposed || this.inUse > 0 || !this.port) return;
      const { ctx, dispose } = this.core.opCtx('system', 1000);
      void this.port
        .unload(ctx)
        .catch(() => undefined)
        .finally(() => dispose());
    }, this.config.local_ai.idle_unload_ms);
    void generation;
  }

  private candidatesFromCached(
    value: CachedSummaryValue,
    map: Map<string, CandidateInfo>,
    secrets: readonly string[],
  ): SummaryCandidate[] {
    const result: SummaryCandidate[] = [];
    for (const candidate of value.candidates) {
      const info = map.get(candidate.candidate_key);
      if (!info) continue;
      const label = truncateText(this.core.redactor.redactText(candidate.label, secrets).text, 256).value;
      const role = truncateText(this.core.redactor.redactText(candidate.role, secrets).text, 64).value;
      const item: SummaryCandidate = {
        ref: info.ref,
        label,
        role,
        source: 'structural',
      };
      if (candidate.reason !== undefined) {
        item.reason = truncateText(this.core.redactor.redactText(candidate.reason, secrets).text, 256).value;
      }
      if (candidate.confidence !== undefined) item.confidence = candidate.confidence;
      result.push(item);
    }
    return result.slice(0, 8);
  }

  /**
   * Optional no-structure fallback: transcribe the already-redacted safe image
   * through the vision model. OCR candidates are non-executable text hints
   * (ref=null, source="ocr") and never enter authorization or action paths.
   */
  private async summarizeViaOcr(input: {
    frame: import('../../core/element-resolver.js').StaticFrameRecord;
    runtime: import('../../core/runtime-core.js').TargetRuntime;
    maxTokens: number;
    secrets: readonly string[];
    signal: AbortSignal;
    started: number;
  }): Promise<SummaryOutput> {
    const { frame, runtime, maxTokens, secrets, signal, started } = input;
    const unavailable = (reason: string): AutomationError =>
      new AutomationError('LOCAL_AI_UNAVAILABLE', '没有可用安全结构，且本地视觉/OCR 不可用', {
        retryable: true,
        details: { reason },
      });
    if (!this.port || !this.port.extractText || !this.config.local_ai.vision_model) {
      throw unavailable('no_safe_structure');
    }
    const nowMono = this.core.clock.mono_now_ms();
    if (this.consecutiveFailures >= 3 && nowMono < this.openUntilMono) {
      throw unavailable('circuit_open');
    }
    if (this.inUse >= this.config.local_ai.max_concurrency) {
      throw unavailable('concurrency_limit');
    }
    const probeExpiredCircuit = this.consecutiveFailures >= 3;
    if (probeExpiredCircuit) {
      if (this.halfOpenProbeInFlight) throw unavailable('circuit_open');
      this.halfOpenProbeInFlight = true;
    }
    let bytes: Uint8Array;
    try {
      const read = await this.core.artifacts.read(frame.imageArtifact, {
        max_bytes: Math.max(this.config.frame.max_image_bytes * 2, 16 * 1024 * 1024),
      });
      bytes = read.bytes;
    } catch {
      if (probeExpiredCircuit) this.halfOpenProbeInFlight = false;
      this.recordModelFailure('vision_image_unavailable');
      throw unavailable('vision_image_unavailable');
    }
    if (bytes.length === 0 || bytes.length > this.config.frame.max_image_bytes) {
      if (probeExpiredCircuit) this.halfOpenProbeInFlight = false;
      this.recordModelFailure('vision_image_unavailable');
      throw unavailable('vision_image_unavailable');
    }
    const request: LocalAIVisionRequest = {
      schema_version: '1',
      template_version: 'ui-ocr-v1',
      task: 'ocr',
      max_tokens: maxTokens,
      vision_model: this.config.local_ai.vision_model,
      image_mime: frame.imageMime,
      // 共享底层 ArrayBuffer 的视图编码，避免视觉请求前复制整张安全图。
      image_base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      signal,
    };
    this.inUse += 1;
    let response: LocalAIProviderResponse;
    const { ctx, dispose } = this.core.opCtx('system', this.config.local_ai.timeout_ms, signal, {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
    });
    try {
      response = await this.port.extractText(request, ctx);
    } catch (error) {
      const auto = isAutomationError(error)
        ? error
        : new AutomationError('LOCAL_AI_UNAVAILABLE', '本地视觉/OCR 推理失败', {
            details: { reason: 'inference_failed' },
          });
      const reason =
        auto.safe.details?.reason === 'timeout' || auto.safe.details?.reason === 'TimeoutError'
          ? 'local_ai_timeout'
          : 'local_ai_unavailable';
      this.recordModelFailure(reason);
      throw unavailable(reason);
    } finally {
      this.inUse -= 1;
      if (probeExpiredCircuit) this.halfOpenProbeInFlight = false;
      dispose();
    }
    const validation = validateOcrV1(response.raw_json, this.config.local_ai.min_confidence);
    if (!validation.ok) {
      this.recordModelFailure(validation.degraded);
      throw unavailable(validation.degraded);
    }
    const value = validation.value;
    const budget = Math.min(4000, maxTokens * 4);
    const redact = (text: string, max: number): string =>
      truncateText(this.core.redactor.redactText(text, secrets).text, max).value;
    const summary = truncateText(this.core.redactor.redactText(value.summary, secrets).text, budget);
    const candidates: SummaryCandidate[] = [];
    for (const candidate of value.candidates) {
      if (candidates.length >= 8) break;
      if (candidate.confidence !== undefined && candidate.confidence < this.config.local_ai.min_confidence)
        continue;
      const item: SummaryCandidate = {
        ref: null,
        label: redact(candidate.label, 256),
        role: redact(candidate.role, 64),
        source: 'ocr',
      };
      if (candidate.reason !== undefined) item.reason = redact(candidate.reason, 256);
      if (candidate.confidence !== undefined) item.confidence = candidate.confidence;
      candidates.push(item);
    }
    const out: SummaryOutput = {
      target_id: runtime.target.target_id,
      session_id: runtime.sessionId,
      epoch: runtime.epoch,
      seq: frame.seq,
      tree_hash: frame.treeHash,
      source: 'ocr',
      degraded: summary.truncated ? 'truncated' : null,
      confidence: value.confidence,
      truncated: value.truncated || summary.truncated,
      max_tokens: maxTokens,
      summary: summary.value,
      candidates,
      provenance: {
        model: response.model_id,
        model_version: response.model_version,
        template_version: 'ui-summary-v1',
        schema_version: '1',
        ocr: true,
      },
      cache_hit: false,
      elapsed_ms: Math.max(0, this.core.clock.mono_now_ms() - started),
    };
    if (value.risk_notes.length > 0) {
      out.warnings = value.risk_notes.slice(0, 8).map((note) => redact(note, 256));
    }
    this.recordModelSuccess();
    this.scheduleUnload();
    return out;
  }

  async summarize(
    principal_id: string,
    req: { target_id: string; max_tokens?: number },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) {
      throw new AutomationError('ADAPTER_UNAVAILABLE', '插件正在关闭', {
        retryable: false,
        details: { reason: 'disposing' },
      });
    }
    const maxTokens = req.max_tokens ?? 512;
    if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 2048) {
      throw new AutomationError('INVALID_ARGUMENT', 'max_tokens 必须为 64..2048', {
        retryable: false,
        details: { pointer: '/max_tokens' },
      });
    }
    if (maxTokens > this.config.local_ai.max_output_tokens) {
      throw new AutomationError('INVALID_ARGUMENT', 'max_tokens 超过 local_ai.max_output_tokens', {
        retryable: false,
        details: { pointer: '/max_tokens' },
      });
    }
    const started = this.core.clock.mono_now_ms();
    const runtime = this.core.requireAttachment(req.target_id, principal_id);
    const holder = this.core.acquireTransientHolder(runtime, principal_id, NEED.STATIC);
    try {
      // auto_summarize has an internal 10s frame budget independent of model timeout.
      const deadline = started + 10_000;
      const frame = await this.core.waitCurrentStatic(
        runtime,
        10_000,
        signal ?? new AbortController().signal,
      );
      void deadline;
      if (runtime.gate.currentStatic() !== frame) {
        throw new AutomationError('FRAME_STALE', '摘要提交前静止帧已失效', { retryable: true });
      }
      const safeTree: SafeTree = frame.safeTree;
      const secrets = this.core.inputRegistry.valuesFor(runtime.sessionId);
      if (!safeTree || safeTree.nodes.length === 0) {
        return (await this.summarizeViaOcr({
          frame,
          runtime,
          maxTokens,
          secrets,
          signal: signal ?? new AbortController().signal,
          started,
        })) as unknown as Record<string, unknown>;
      }
      const { map, list } = this.buildCandidates(frame);
      const allowedKeys = new Set(list.map((candidate) => candidate.candidate_key));
      const elapsed = (): number => Math.max(0, this.core.clock.mono_now_ms() - started);
      const degrade = (reason: string, details: Record<string, SafeDetail> = {}): SummaryOutput => {
        this.recordModelFailure(reason, undefined, details);
        return this.rulesOutput(frame, runtime, list, maxTokens, reason, elapsed());
      };
      if (!this.port) {
        this.recordModelFailure('local_ai_unavailable');
        return this.rulesOutput(
          frame,
          runtime,
          list,
          maxTokens,
          'local_ai_unavailable',
          elapsed(),
        ) as unknown as Record<string, unknown>;
      }
      const nowMono = this.core.clock.mono_now_ms();
      if (this.consecutiveFailures >= 3 && nowMono < this.openUntilMono) {
        return this.rulesOutput(frame, runtime, list, maxTokens, 'local_ai_unavailable', elapsed(), [
          'circuit_open',
        ]) as unknown as Record<string, unknown>;
      }
      const key = this.cacheKey(frame, runtime);
      const cached = this.cacheGet(key, nowMono);
      if (cached) {
        const candidates = this.candidatesFromCached(cached, map, secrets);
        const budget = Math.min(4000, maxTokens * 4);
        const safeSummary = truncateText(this.core.redactor.redactText(cached.summary, secrets).text, budget);
        const out: SummaryOutput = {
          target_id: runtime.target.target_id,
          session_id: runtime.sessionId,
          epoch: runtime.epoch,
          seq: frame.seq,
          tree_hash: frame.treeHash,
          source: 'cache',
          degraded: safeSummary.truncated ? 'truncated' : null,
          confidence: cached.confidence,
          truncated: cached.truncated || safeSummary.truncated,
          max_tokens: maxTokens,
          summary: safeSummary.value,
          candidates,
          provenance: {
            model: cached.model_id,
            model_version: cached.model_version,
            template_version: 'ui-summary-v1',
            schema_version: '1',
          },
          cache_hit: true,
          elapsed_ms: Math.round(elapsed()),
        };
        this.updateOptionalHealth({ available: true, degraded: false });
        return out as unknown as Record<string, unknown>;
      }
      if (this.inUse >= this.config.local_ai.max_concurrency) {
        return this.rulesOutput(frame, runtime, list, maxTokens, 'local_ai_unavailable', elapsed(), [
          'concurrency_limit',
        ]) as unknown as Record<string, unknown>;
      }
      const probeExpiredCircuit = this.consecutiveFailures >= 3;
      if (probeExpiredCircuit) {
        if (this.halfOpenProbeInFlight) {
          return this.rulesOutput(frame, runtime, list, maxTokens, 'local_ai_unavailable', elapsed(), [
            'circuit_open',
          ]) as unknown as Record<string, unknown>;
        }
        this.halfOpenProbeInFlight = true;
      }
      const safeFrame: import('../../contracts/types.js').SafeFrameView = {
        target_id: runtime.target.target_id,
        epoch: runtime.epoch,
        seq: frame.seq,
        tree_hash: frame.treeHash,
        safe_tree: trimSafeTreeForModel(
          safeTree,
          list.map((candidate) => candidate.index),
        ),
        image_uri: frame.imageArtifact,
      };
      const request: LocalAISummarizeRequest = {
        schema_version: '1',
        template_version: 'ui-summary-v1',
        task: 'summarize',
        max_tokens: maxTokens,
        safe_frame: safeFrame,
        candidate_keys: [...allowedKeys],
        candidate_offers: list.map((candidate) => ({
          candidate_key: candidate.candidate_key,
          label: candidate.label,
          role: candidate.role,
        })),
        signal: signal ?? new AbortController().signal,
      };
      this.inUse += 1;
      let response: LocalAIProviderResponse;
      const { ctx, dispose } = this.core.opCtx(principal_id, this.config.local_ai.timeout_ms, signal, {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
      });
      try {
        response = await this.port.summarize(request, ctx);
      } catch (error) {
        const auto = isAutomationError(error)
          ? error
          : new AutomationError('LOCAL_AI_UNAVAILABLE', '本地模型推理失败', {
              details: { reason: 'inference_failed' },
            });
        const reason =
          auto.safe.details?.reason === 'timeout' || auto.safe.details?.reason === 'TimeoutError'
            ? 'local_ai_timeout'
            : 'local_ai_unavailable';
        const failureDetails: Record<string, SafeDetail> = {};
        const underlying = auto.safe.details;
        if (underlying !== undefined) {
          for (const key of ['reason', 'cause_code', 'failure_code', 'http_status', 'finish_kind']) {
            const value = underlying[key];
            if (value !== undefined) failureDetails[`cause_${key}`] = value;
          }
        }
        if (auto.safe.cause_code !== undefined) failureDetails.cause_code = auto.safe.cause_code;
        return degrade(reason, failureDetails) as unknown as Record<string, unknown>;
      } finally {
        this.inUse -= 1;
        if (probeExpiredCircuit) this.halfOpenProbeInFlight = false;
        dispose();
      }
      const validation = validateSummaryV1(
        response.raw_json,
        allowedKeys,
        this.config.local_ai.min_confidence,
      );
      if (!validation.ok) {
        return degrade(validation.degraded) as unknown as Record<string, unknown>;
      }
      const value = validation.value;
      const budget = Math.min(4000, maxTokens * 4);
      let summaryRedacted: { text: string; masks: number };
      try {
        summaryRedacted = this.core.redactor.redactText(value.summary, secrets);
      } catch (error) {
        if (isAutomationError(error)) throw error;
        throw new AutomationError('REDACTION_FAILED', '模型输出脱敏失败', { retryable: false });
      }
      const truncatedSummary = truncateText(summaryRedacted.text, budget);
      const minConfidence = this.config.local_ai.min_confidence;
      const candidates: SummaryCandidate[] = [];
      const cachedCandidates: CachedSummaryValue['candidates'] = [];
      for (const candidate of value.candidates) {
        if (candidates.length >= 8) break;
        const info = map.get(candidate.candidate_key);
        if (!info) continue;
        if (candidate.confidence !== undefined && candidate.confidence < minConfidence) continue;
        const label = truncateText(this.core.redactor.redactText(candidate.label, secrets).text, 256).value;
        const role = truncateText(this.core.redactor.redactText(candidate.role, secrets).text, 64).value;
        const item: SummaryCandidate = { ref: info.ref, label, role, source: 'structural' };
        if (candidate.reason !== undefined) {
          item.reason = truncateText(
            this.core.redactor.redactText(candidate.reason, secrets).text,
            256,
          ).value;
        }
        if (candidate.confidence !== undefined) item.confidence = candidate.confidence;
        candidates.push(item);
        cachedCandidates.push({
          candidate_key: candidate.candidate_key,
          label,
          ...(item.reason !== undefined ? { reason: item.reason } : {}),
          role,
          ...(candidate.confidence !== undefined ? { confidence: candidate.confidence } : {}),
        });
      }
      const cachedValue: CachedSummaryValue = {
        summary: summaryRedacted.text,
        candidates: cachedCandidates,
        confidence: value.confidence,
        truncated: value.truncated,
        model_id: response.model_id,
        model_version: response.model_version,
      };
      this.cachePut(
        key,
        cachedValue,
        runtime.target.target_id,
        frame.treeHash,
        `${this.config.local_ai.text_model}@${response.model_version}`,
        this.core.clock.mono_now_ms(),
      );
      this.recordModelSuccess();
      this.scheduleUnload();
      const out: SummaryOutput = {
        target_id: runtime.target.target_id,
        session_id: runtime.sessionId,
        epoch: runtime.epoch,
        seq: frame.seq,
        tree_hash: frame.treeHash,
        source: 'local_model',
        degraded: truncatedSummary.truncated ? 'truncated' : null,
        confidence: value.confidence,
        truncated: value.truncated || truncatedSummary.truncated,
        max_tokens: maxTokens,
        summary: truncatedSummary.value,
        candidates,
        provenance: {
          model: response.model_id,
          model_version: response.model_version,
          template_version: 'ui-summary-v1',
          schema_version: '1',
        },
        cache_hit: false,
        elapsed_ms: Math.round(elapsed()),
      };
      if (value.risk_notes.length > 0) {
        out.warnings = value.risk_notes
          .slice(0, 8)
          .map((note) => truncateText(this.core.redactor.redactText(note, secrets).text, 256).value);
      }
      return out as unknown as Record<string, unknown>;
    } finally {
      this.core.releaseHolder(runtime, holder);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.unloadTimer) this.unloadTimer.cancel();
    this.unloadTimer = null;
    this.statusCache = null;
    this.cache.clear();
    this.cacheBytes = 0;
  }
}

export { REDACTION_TEXT, sanitizeUrl, remainingMs, linkSignals, sha256 };
export type { LocalAICacheEntry };
