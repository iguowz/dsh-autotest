import type {
  ActionOverlay,
  ArtifactUri,
  CaseId,
  CaseStepResult,
  Epoch,
  EvidenceManifest,
  EvidencePolicy,
  EvidenceReport,
  FailureContext,
  RedactionMeta,
  SafeError,
} from '../contracts/types.js';

export interface ArtifactMeta {
  uri: ArtifactUri;
  sha256: string;
  bytes: number;
  media_type: string;
  kind:
    | 'frame'
    | 'preview'
    | 'tree'
    | 'report'
    | 'summary'
    | 'manifest'
    | 'metrics'
    | 'health'
    | 'run'
    | 'incomplete'
    | 'context';
  case_id?: CaseId;
  target_label?: string;
  epoch?: Epoch;
  seq?: number;
  redacted: true;
  stale?: boolean;
  created_at_ms: number;
  retention_expires_at_ms?: number;
}

export interface PutSafeRequest {
  scope: 'frame' | 'preview' | 'tree' | 'evidence';
  media_type: string;
  /** Caller must not mutate these bytes before putSafe resolves; stores may retain a zero-copy view. */
  bytes: Uint8Array;
  name: string;
  case_id?: CaseId;
  target_key?: string;
  epoch?: Epoch;
  seq?: number;
  meta?: {
    stale?: boolean;
    step?: number;
    phase?: 'before' | 'after' | 'failure';
    tree_hash?: string;
    action_overlay?: ActionOverlay;
  };
  retention_expires_at_ms?: number;
  /** Evidence scope only: preserve exact relative path in the case directory. */
  kind?: ArtifactMeta['kind'];
}

export interface StoredArtifact {
  meta: ArtifactMeta;
  uri: ArtifactUri;
}

export interface BeginEvidenceInput {
  case_id: CaseId;
  case_name_safe: string;
  case_hash: string;
  dsl_version: 1;
  started_at: number;
  plugin_version: string;
  principal_id: string;
  target_id?: string;
  evidence_policy: EvidencePolicy;
  redaction: RedactionMeta;
  generator: { name: string; version: string };
}

export interface FinalizeEvidenceInput {
  case_id: CaseId;
  status: 'passed' | 'failed' | 'cancelled';
  finish_reason: string;
  report: Omit<
    EvidenceReport,
    | 'schema_version'
    | 'complete'
    | 'evidence'
    | 'health_path'
    | 'redaction'
    | 'action_chain'
    | 'action_chain_truncated'
    | 'failure_context'
  >;
  steps: CaseStepResult[];
  action_chain: FailureContext['action_chain'];
  action_chain_truncated: boolean;
  failure_context: FailureContext | null;
  health_bytes: Uint8Array;
  summary_md: string;
  redaction: RedactionMeta;
  omitted?: EvidenceManifest['omitted'];
  truncated?: EvidenceManifest['truncated'];
  workspace_root?: string;
  evidence_override?: Partial<EvidencePolicy>;
  error?: SafeError | null;
}

export interface AbortEvidenceInput {
  case_id: CaseId;
  reason_code: string;
  error: SafeError;
  finished_at: number;
  evidence_policy?: EvidencePolicy;
}

export interface ReadCaseEvidence {
  report: EvidenceReport;
  manifest: EvidenceManifest;
}

export interface ArtifactPort {
  init(ctx: {
    evidence_root: string | null;
    data_dir: string;
    max_total_mb: number;
    retention_days: number;
    max_run_bytes: number;
    now_wall_ms: number;
    clock?: import('./core.js').Clock;
  }): Promise<void>;
  beginEvidence(input: BeginEvidenceInput): Promise<void>;
  readonly activeCaseIds: ReadonlySet<CaseId>;
  readonly evidenceRoot: string | null;
  putSafe(req: PutSafeRequest): Promise<StoredArtifact>;
  finalizeEvidence(req: FinalizeEvidenceInput): Promise<{
    report: StoredArtifact;
    manifest: StoredArtifact;
    files: StoredArtifact[];
    reportUri: ArtifactUri;
    manifestUri: ArtifactUri;
    evidenceUri: ArtifactUri;
  }>;
  abortEvidence(input: AbortEvidenceInput): Promise<void>;
  getFailureContext?(case_id: CaseId): Promise<FailureContext | null>;
  read(uri: ArtifactUri, opts?: { max_bytes?: number }): Promise<{ meta: ArtifactMeta; bytes: Uint8Array }>;
  stat(uri: ArtifactUri): Promise<ArtifactMeta | null>;
  /** 轻量存在性检查：活动产物只做 lstat/元数据校验，不读取整文件。 */
  exists?(uri: ArtifactUri): Promise<boolean>;
  verifyCase(
    case_id: CaseId,
  ): Promise<{ ok: boolean; caseDir: string; report?: EvidenceReport; manifest?: EvidenceManifest }>;
  readCase(case_id: CaseId): Promise<ReadCaseEvidence>;
  listForCase(
    case_id: CaseId,
    opts: { limit: number; kind?: ArtifactMeta['kind'] },
  ): Promise<{ items: ArtifactMeta[]; total: number; truncated: boolean }>;
  cleanup(opts: {
    now_ms: number;
    now_wall_ms: number;
    active_case_ids: readonly CaseId[];
    protected_uris?: readonly ArtifactUri[];
  }): Promise<{ removed_cases: number; freed_bytes: number; skipped_active: number }>;
  dispose(): Promise<void>;
}
