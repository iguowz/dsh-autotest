import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type {
  CaseStepResult,
  EvidenceManifest,
  EvidencePolicy,
  EvidenceReport,
  FailureContext,
  RedactionMeta,
  SafeError,
} from '../../src/contracts/types.js';
import {
  FsArtifactStore,
  createFsArtifactStore,
  type FsArtifactStoreOptions,
} from '../../src/infrastructure/artifacts/fs-artifact-store.js';
import type {
  AbortEvidenceInput,
  ArtifactMeta,
  BeginEvidenceInput,
  FinalizeEvidenceInput,
} from '../../src/ports/artifact.js';
import type { Clock } from '../../src/ports/core.js';

const DAY = 24 * 60 * 60 * 1000;
const BASE_NOW = 1_700_000_000_000;
const CASE_HASH = `sha256:${'a'.repeat(64)}`;
const REDACTION: RedactionMeta = {
  applied: true,
  policy_version: 'redact-v1-test',
  text_masks: 0,
  image_masks: 0,
};
const POLICY: EvidencePolicy = { screenshots: 'each_step', structures: 'each_step', metrics: true };

const roots: string[] = [];

afterEach(async () => {
  // 每个用例独占临时目录；结束递归删除（符号链接只删链接本身）。
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
});

interface ClockState {
  now: number;
}

interface Harness {
  store: FsArtifactStore;
  root: string;
  dataDir: string;
  evidenceDir: string;
  clock: Clock;
  clockState: ClockState;
  initCtx: Parameters<FsArtifactStore['init']>[0];
}

function makeClock(start: number): { clock: Clock; state: ClockState } {
  const state: ClockState = { now: start };
  const clock: Clock = {
    wall_now_ms: () => state.now,
    mono_now_ms: () => state.now,
    setTimeout: () => ({ cancel: () => undefined }),
  };
  return { clock, state };
}

function bytesOf(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 37 + seed * 53 + 11) & 0xff;
  return out;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function sha256Of(data: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

async function tempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-fs-art-'));
  roots.push(root);
  return root;
}

async function createHarness(
  opts: {
    evidence_root?: string | null;
    max_total_mb?: number;
    retention_days?: number;
    max_run_bytes?: number;
    now?: number;
    active_cache?: FsArtifactStoreOptions['active_cache'];
  } = {},
): Promise<Harness> {
  const root = await tempRoot();
  const dataDir = path.join(root, 'data');
  const evidenceDir = path.join(root, 'evidence');
  const now = opts.now ?? BASE_NOW;
  const { clock, state } = makeClock(now);
  const initCtx: Parameters<FsArtifactStore['init']>[0] = {
    evidence_root: opts.evidence_root === undefined ? evidenceDir : opts.evidence_root,
    data_dir: dataDir,
    max_total_mb: opts.max_total_mb ?? 16,
    retention_days: opts.retention_days ?? 14,
    max_run_bytes: opts.max_run_bytes ?? 4 * 1024 * 1024,
    now_wall_ms: now,
    clock,
  };
  const store = new FsArtifactStore({
    clock,
    data_dir: dataDir,
    ...(opts.active_cache !== undefined ? { active_cache: opts.active_cache } : {}),
  });
  await store.init(initCtx);
  return { store, root, dataDir, evidenceDir, clock, clockState: state, initCtx };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, rel);
      else out.push(full);
    }
  }
  await walk(dir, '');
  return out;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const file of await listFiles(dir)) {
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile()) total += stat.size;
    } catch {
      // 忽略竞态消失的文件。
    }
  }
  return total;
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as T;
}

async function captureError(promise: Promise<unknown>): Promise<AutomationError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AutomationError) return error;
    throw error;
  }
  throw new Error('expected promise to reject with AutomationError');
}

function mismatchesOf(error: AutomationError): Array<{ path: string; reason: string }> {
  const list = error.safe.details?.['mismatches'];
  if (!Array.isArray(list)) return [];
  const out: Array<{ path: string; reason: string }> = [];
  for (const item of list) {
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const rec = item as unknown as Record<string, unknown>;
      if (typeof rec['path'] === 'string' && typeof rec['reason'] === 'string') {
        out.push({ path: rec['path'], reason: rec['reason'] });
      }
    }
  }
  return out;
}

function beginInput(caseId: string, overrides: Partial<BeginEvidenceInput> = {}): BeginEvidenceInput {
  return {
    case_id: caseId,
    case_name_safe: '登录回归',
    case_hash: CASE_HASH,
    dsl_version: 1,
    started_at: BASE_NOW - 1000,
    plugin_version: PLUGIN_VERSION,
    principal_id: 'principal-1',
    target_id: 'android-01',
    evidence_policy: { ...POLICY },
    redaction: { ...REDACTION },
    generator: { name: 'dsh-autotest', version: PLUGIN_VERSION },
    ...overrides,
  };
}

function passStep(index: number, artifacts?: string[]): CaseStepResult {
  const step: CaseStepResult = {
    index,
    id: `s${index}`,
    action: 'assert',
    status: 'passed',
    attempts: 1,
    duration_ms: 5,
    cmd_id: `cmd-${index}`,
    error_code: null,
    frame_seq_before: 1,
    frame_seq_after: 2,
  };
  if (artifacts !== undefined) step.artifacts = artifacts;
  return step;
}

function makeFinalize(
  caseId: string,
  overrides: Partial<FinalizeEvidenceInput> = {},
  times: { started_at?: number; finished_at?: number } = {},
): FinalizeEvidenceInput {
  const status = overrides.status ?? 'passed';
  const finishReason =
    overrides.finish_reason ??
    (status === 'passed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'step_error');
  const steps = overrides.steps ?? [];
  const startedAt = times.started_at ?? BASE_NOW - 2000;
  const finishedAt = times.finished_at ?? BASE_NOW;
  let passed = 0;
  for (const step of steps) if (step.status === 'passed') passed += 1;
  const reportBase: FinalizeEvidenceInput['report'] = {
    case_id: caseId,
    case_name: '登录回归',
    case_hash: CASE_HASH,
    dsl_version: 1,
    plugin_version: PLUGIN_VERSION,
    status,
    finish_reason: finishReason,
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: finishedAt - startedAt,
    principal_id: 'principal-1',
    summary: {
      steps_total: steps.length,
      steps_passed: passed,
      steps_failed: 0,
      steps_not_run: 0,
      steps_cancelled: 0,
    },
    steps,
  };
  return {
    case_id: caseId,
    status,
    finish_reason: finishReason,
    ...(overrides.report !== undefined
      ? { report: { ...reportBase, ...overrides.report } }
      : { report: reportBase }),
    steps,
    action_chain: overrides.action_chain ?? [
      { step: 1, cmd_id: 'cmd-1', action: 'assert', outcome: 'passed', at: finishedAt - 100 },
    ],
    action_chain_truncated: overrides.action_chain_truncated ?? false,
    failure_context: overrides.failure_context ?? null,
    health_bytes: overrides.health_bytes ?? bytesOf(64, 5),
    summary_md: overrides.summary_md ?? '# 结果\n',
    redaction: overrides.redaction ?? { ...REDACTION },
    ...(overrides.omitted !== undefined ? { omitted: overrides.omitted } : {}),
    ...(overrides.truncated !== undefined ? { truncated: overrides.truncated } : {}),
    ...(overrides.evidence_override !== undefined ? { evidence_override: overrides.evidence_override } : {}),
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
  };
}

function makeFailureContext(
  opts: { image_path?: string | null; tree_path?: string | null } = {},
): FailureContext {
  const imagePath = opts.image_path ?? null;
  const treePath = opts.tree_path ?? null;
  return {
    schema_version: 1,
    failed_step: 1,
    error: { code: 'CASE_FAILED', message: '步骤失败', retryable: false },
    last_static: {
      epoch: 'ep-1',
      seq: 9,
      tree_hash: `sha256:${'c'.repeat(64)}`,
      artifact_seq: 8,
      reused: false,
      stale: true,
      stale_reason: 'visual_changed',
      image_path: imagePath,
      tree_path: treePath,
      available: imagePath !== null || treePath !== null,
    },
    latest_dynamic_seq: 10,
    action_chain: [
      {
        step: 1,
        cmd_id: 'cmd-1',
        action: 'assert',
        outcome: 'failed',
        error_code: 'CASE_FAILED',
        at: BASE_NOW - 500,
      },
    ],
    action_chain_truncated: false,
    diff: null,
    health: { overall: 'healthy', reasons: [], health_path: 'health.json' },
    artifact_paths: { last_static_image: imagePath, last_static_tree: treePath },
  };
}

interface FinalizedSetup {
  h: Harness;
  caseId: string;
  caseDir: string;
  result: Awaited<ReturnType<FsArtifactStore['finalizeEvidence']>>;
  manifest: EvidenceManifest;
  report: EvidenceReport;
  startedAt: number;
  finishedAt: number;
  evidenceUri: string;
}

async function finalizeCaseAt(
  h: Harness,
  caseId: string,
  startedAt: number,
  finishedAt: number,
): Promise<void> {
  await h.store.beginEvidence(beginInput(caseId, { started_at: startedAt }));
  await h.store.putSafe({
    scope: 'evidence',
    case_id: caseId,
    name: 'steps/001_before.jpg',
    media_type: 'image/jpeg',
    bytes: bytesOf(24, 9),
    meta: { step: 1, phase: 'before' },
  });
  const steps = [passStep(1, ['steps/001_before.jpg'])];
  await h.store.finalizeEvidence(
    makeFinalize(caseId, { steps }, { started_at: startedAt, finished_at: finishedAt }),
  );
}

async function setupFinalized(caseId = 'case-0001', existing?: Harness): Promise<FinalizedSetup> {
  const h = existing ?? (await createHarness());
  const startedAt = BASE_NOW - 2000;
  const finishedAt = BASE_NOW;
  await h.store.beginEvidence(beginInput(caseId, { started_at: startedAt }));
  await h.store.putSafe({
    scope: 'evidence',
    case_id: caseId,
    name: 'steps/001_before.jpg',
    media_type: 'image/jpeg',
    bytes: bytesOf(240, 21),
    meta: { step: 1, phase: 'before' },
  });
  await h.store.putSafe({
    scope: 'evidence',
    case_id: caseId,
    name: 'trees/001.safe.json',
    media_type: 'application/json',
    bytes: encodeUtf8('{"safe":true}\n'),
    meta: { step: 1, phase: 'before', tree_hash: `sha256:${'c'.repeat(64)}` },
  });
  await h.store.putSafe({
    scope: 'evidence',
    case_id: caseId,
    name: 'metrics.jsonl',
    media_type: 'application/x-ndjson',
    bytes: encodeUtf8('{"step":1}\n'),
  });
  const steps = [passStep(1, ['steps/001_before.jpg', 'trees/001.safe.json', 'metrics.jsonl'])];
  const fin = makeFinalize(
    caseId,
    { steps, summary_md: '# 结果\n\n- 状态：passed\n' },
    { started_at: startedAt, finished_at: finishedAt },
  );
  const result = await h.store.finalizeEvidence(fin);
  const caseDir = path.join(h.evidenceDir, caseId);
  const manifest = await readJson<EvidenceManifest>(path.join(caseDir, 'manifest.json'));
  const report = await readJson<EvidenceReport>(path.join(caseDir, 'report.json'));
  return {
    h,
    caseId,
    caseDir,
    result,
    manifest,
    report,
    startedAt,
    finishedAt,
    evidenceUri: `automation://evidence/${caseId}`,
  };
}

/* ========================================================================== */
/* Active artifacts                                                           */
/* ========================================================================== */

describe('FsArtifactStore active artifacts', () => {
  it('registers frame/tree/preview with real URIs, metadata and content verification', async () => {
    const h = await createHarness();
    const jpeg = bytesOf(300, 1);
    const frame = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: jpeg,
      name: 'ignored.jpg',
      target_key: 'android-01',
      epoch: 'ep-7f3a',
      seq: 1019,
      meta: { stale: true, tree_hash: `sha256:${'d'.repeat(64)}` },
    });
    expect(frame.uri).toBe('automation://frames/android-01/ep-7f3a/1019.jpg');
    expect(frame.meta).toMatchObject({
      uri: frame.uri,
      sha256: sha256Of(jpeg),
      bytes: 300,
      media_type: 'image/jpeg',
      kind: 'frame',
      target_label: 'android-01',
      epoch: 'ep-7f3a',
      seq: 1019,
      redacted: true,
      stale: true,
      created_at_ms: BASE_NOW,
    });
    expect(typeof frame.meta.retention_expires_at_ms).toBe('number');
    expect(await h.store.stat(frame.uri)).toEqual(frame.meta);
    const read = await h.store.read(frame.uri);
    expect(read.meta).toEqual(frame.meta);
    expect(Buffer.from(read.bytes).equals(Buffer.from(jpeg))).toBe(true);
    const activeFiles = await listFiles(path.join(h.dataDir, 'automation', 'active'));
    expect(
      activeFiles.some((file) => file.endsWith(path.join('frames', 'android-01', 'ep-7f3a', '1019.jpg'))),
    ).toBe(true);

    const treeBytes = bytesOf(180, 2);
    const tree = await h.store.putSafe({
      scope: 'tree',
      media_type: 'application/json',
      bytes: treeBytes,
      name: '1019.safe.json',
      target_key: 'android-01',
      epoch: 'ep-7f3a',
      seq: 1019,
      meta: { tree_hash: `sha256:${'e'.repeat(64)}` },
    });
    expect(tree.uri).toBe('automation://trees/android-01/ep-7f3a/1019.safe.json');
    expect(tree.meta.kind).toBe('tree');
    expect(tree.meta.media_type).toBe('application/json');
    expect((await h.store.read(tree.uri)).bytes.length).toBe(180);
    expect(await h.store.stat(tree.uri)).toMatchObject({ kind: 'tree', uri: tree.uri });

    const preview = await h.store.putSafe({
      scope: 'preview',
      media_type: 'image/jpeg',
      bytes: bytesOf(120, 3),
      name: 'preview.jpg',
      target_key: 'android-01',
      seq: 1019,
    });
    expect(preview.uri).toBe('automation://previews/android-01/1019.thumb.jpg');
    expect(preview.meta.kind).toBe('preview');
    expect((await h.store.read(preview.uri)).meta.kind).toBe('preview');

    const previewWithEpoch = await h.store.putSafe({
      scope: 'preview',
      media_type: 'image/png',
      bytes: bytesOf(121, 4),
      name: 'whatever.png',
      target_key: 'android-01',
      epoch: 'ep-7f3a',
      seq: 55,
    });
    expect(previewWithEpoch.uri).toBe('automation://previews/android-01/ep-7f3a/55.thumb.png');
    expect((await h.store.read(previewWithEpoch.uri)).meta.epoch).toBe('ep-7f3a');

    const auto = await h.store.putSafe({
      scope: 'tree',
      media_type: 'application/json',
      bytes: bytesOf(10, 5),
      name: 'x.safe.json',
      target_key: 't-2',
      epoch: 'ep-1',
    });
    expect(auto.uri).toMatch(/^automation:\/\/trees\/t-2\/ep-1\/[1-9][0-9]*\.safe\.json$/);
    expect((await h.store.read(auto.uri)).bytes.length).toBe(10);
    expect((await h.store.stat(auto.uri))?.kind).toBe('tree');

    // 工厂与构造器同契约
    const factory = createFsArtifactStore();
    expect(factory).toBeInstanceOf(FsArtifactStore);
  });

  it('rebuilds and clears the active root at init', async () => {
    const root = await tempRoot();
    const dataDir = path.join(root, 'data');
    const old = path.join(dataDir, 'automation', 'active', 'old.bin');
    await fs.mkdir(path.dirname(old), { recursive: true });
    await fs.writeFile(old, 'old');
    const store = new FsArtifactStore();
    await store.init({
      evidence_root: path.join(root, 'evidence'),
      data_dir: dataDir,
      max_total_mb: 8,
      retention_days: 14,
      max_run_bytes: 1024 * 1024,
      now_wall_ms: 1000,
    });
    expect(await exists(old)).toBe(false);
    const stored = await store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(40, 7),
      name: 'x.jpg',
      target_key: 't1',
      epoch: 'e1',
      seq: 1,
    });
    expect(stored.uri).toBe('automation://frames/t1/e1/1.jpg');
    expect(await exists(path.join(dataDir, 'automation', 'active', 'frames', 't1', 'e1', '1.jpg'))).toBe(
      true,
    );
  });

  it('sanitizes unsafe target_key/epoch and rejects invalid or unknown URIs', async () => {
    const h = await createHarness();
    const frame = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(20, 1),
      name: 'x',
      target_key: '../evil/target',
      epoch: 'a\\b/c',
      seq: 7,
    });
    expect(frame.uri).toMatch(/^automation:\/\/frames\/h[0-9a-f]{32}\/h[0-9a-f]{32}\/7\.jpg$/);
    expect(frame.uri.includes('..')).toBe(false);
    expect((await h.store.read(frame.uri)).bytes.length).toBe(20);
    expect(await exists(path.join(h.dataDir, 'evil'))).toBe(false);

    const invalidUris = [
      'automation://frames/a/ep/01.jpg',
      'automation://frames/a/ep/0.jpg',
      'automation://frames/a/ep/1.jpg?x=1',
      'automation://frames/a/ep/1.jpg#frag',
      'automation://frames/a/ep/1.jpg/',
      'automation://frames/a/ep/1.raw.jpg',
      'automation://trees/a/ep/1.raw.json',
      'automation://trees/a/ep/1.safe.json?x=1',
      'automation://previews/a/1.jpg/extra',
      'automation://evidence/case-1/../x',
      'automation://evidence/case-1/%2e%2e/x',
      'automation://evidence/case-1/steps/%2e%2e.jpg',
      'http://frames/a/ep/1.jpg',
      'automation://unknown/a/b/c',
      'not-a-uri',
    ];
    for (const uri of invalidUris) {
      const error = await captureError(h.store.read(uri));
      expect(error.safe.code, uri).toBe('ARTIFACT_NOT_FOUND');
      expect(await h.store.stat(uri), uri).toBeNull();
      expect(error.safe.message).not.toContain('automation://');
    }
    expect(await h.store.stat(null as unknown as string)).toBeNull();
    expect((await captureError(h.store.read('automation://frames/t-e/unknown/3.jpg'))).safe.code).toBe(
      'ARTIFACT_NOT_FOUND',
    );
  });

  it('detects tampering/deletion of active cache files and drops the registration', async () => {
    const h = await createHarness();
    const preview = await h.store.putSafe({
      scope: 'preview',
      media_type: 'image/jpeg',
      bytes: bytesOf(100, 2),
      name: 'a.jpg',
      target_key: 't1',
      seq: 5,
    });
    const file = path.join(h.dataDir, 'automation', 'active', 'previews', 't1', '5.thumb.jpg');
    expect(await exists(file)).toBe(true);
    expect(await h.store.exists(preview.uri)).toBe(true);
    await fs.writeFile(file, bytesOf(100, 99));
    expect((await captureError(h.store.read(preview.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect(await h.store.stat(preview.uri)).toBeNull();
    expect(await h.store.exists(preview.uri)).toBe(false);

    const frame = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(80, 3),
      name: 'f.jpg',
      target_key: 't2',
      epoch: 'e2',
      seq: 1,
    });
    await fs.unlink(path.join(h.dataDir, 'automation', 'active', 'frames', 't2', 'e2', '1.jpg'));
    expect((await captureError(h.store.read(frame.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect(await h.store.stat(frame.uri)).toBeNull();
    expect(await h.store.exists(frame.uri)).toBe(false);
  });

  it('expires unpinned previews after 5 minutes (sliding) while pinned frames survive; cleanupActive reclaims', async () => {
    const h = await createHarness();
    const preview = await h.store.putSafe({
      scope: 'preview',
      media_type: 'image/jpeg',
      bytes: bytesOf(100, 4),
      name: 'p.jpg',
      target_key: 't1',
      seq: 11,
    });
    const frame = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(100, 5),
      name: 'f.jpg',
      target_key: 't1',
      epoch: 'e1',
      seq: 12,
    });
    h.clockState.now += 4 * 60 * 1000;
    expect((await h.store.read(preview.uri)).bytes.length).toBe(100);
    h.clockState.now += 4 * 60 * 1000;
    // 8 分钟前创建但 4 分钟前访问过：滑动 TTL 仍有效。
    expect((await h.store.read(preview.uri)).meta.kind).toBe('preview');
    h.clockState.now += 5 * 60 * 1000 + 1;
    const expired = await captureError(h.store.read(preview.uri));
    expect(expired.safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect(expired.safe.details?.['reason']).toBe('expired');
    expect(await h.store.stat(preview.uri)).toBeNull();
    // 固定帧不受未固定 TTL 影响。
    expect((await h.store.read(frame.uri)).meta.kind).toBe('frame');

    const preview2 = await h.store.putSafe({
      scope: 'preview',
      media_type: 'image/jpeg',
      bytes: bytesOf(50, 6),
      name: 'q.jpg',
      target_key: 't1',
      seq: 13,
    });
    h.clockState.now += 5 * 60 * 1000 + 1;
    const cleaned = await h.store.cleanupActive(h.clockState.now);
    expect(cleaned.removed).toBe(1);
    expect(cleaned.freed_bytes).toBe(50);
    expect((await captureError(h.store.read(preview2.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect((await h.store.read(frame.uri)).meta.kind).toBe('frame');
  });

  it('bounds the active cache with per-target/global limits, LRU eviction and newest-pinned retention', async () => {
    const h = await createHarness({
      active_cache: { global_bytes: 1000, per_target_bytes: 600, ttl_ms: 300_000 },
    });
    const put = (target: string, seq: number, scope: 'frame' | 'preview', size: number) =>
      h.store.putSafe({
        scope,
        media_type: 'image/jpeg',
        bytes: bytesOf(size, seq + size),
        name: `p-${seq}.jpg`,
        target_key: target,
        epoch: 'ep-1',
        seq,
      });
    const p1 = await put('t-a', 1, 'preview', 300);
    const p2 = await put('t-a', 2, 'preview', 300);
    const p3 = await put('t-a', 3, 'preview', 300);
    // per-target 600：放入 p3 后淘汰最旧未固定 p1。
    expect(await h.store.stat(p1.uri)).toBeNull();
    expect((await h.store.read(p2.uri)).meta.kind).toBe('preview');
    expect((await h.store.read(p3.uri)).meta.kind).toBe('preview');

    const f1 = await put('t-a', 10, 'frame', 400);
    // 固定帧优先于未固定预览：p2/p3 先被淘汰。
    expect(await h.store.stat(p2.uri)).toBeNull();
    expect(await h.store.stat(p3.uri)).toBeNull();
    expect((await h.store.read(f1.uri)).meta.kind).toBe('frame');

    const f2 = await put('t-a', 11, 'frame', 400);
    // 超限时淘汰较旧固定帧，保留最新帧 f2。
    expect(await h.store.stat(f1.uri)).toBeNull();
    expect((await h.store.read(f2.uri)).meta.kind).toBe('frame');

    const g1 = await put('t-b', 1, 'frame', 400);
    const g2 = await put('t-b', 2, 'frame', 400);
    expect(await h.store.stat(g1.uri)).toBeNull();
    expect((await h.store.read(g2.uri)).meta.kind).toBe('frame');

    // 全局 1000：A 的最新帧与 B 的最旧固定帧竞争时淘汰较旧者。
    const f3 = await put('t-a', 12, 'frame', 400);
    expect(await h.store.stat(f2.uri)).toBeNull();
    expect((await h.store.read(f3.uri)).meta.kind).toBe('frame');
    expect((await h.store.read(g2.uri)).meta.kind).toBe('frame');
    expect((await listFiles(path.join(h.dataDir, 'automation', 'active'))).length).toBe(2);
    expect((await h.store.cleanupActive(h.clockState.now)).removed).toBeGreaterThanOrEqual(0);

    // 超过单条 per-target 上限直接拒绝；固定项占满时新预览不能挤掉固定帧。
    const tooBig = await captureError(put('t-a', 99, 'preview', 700));
    expect(tooBig.safe.code).toBe('RESOURCE_LIMIT');
    const previewC = await captureError(put('t-b', 50, 'preview', 500));
    expect(previewC.safe.code).toBe('RESOURCE_LIMIT');
    expect((await h.store.read(g2.uri)).meta.kind).toBe('frame');
    const stats = await Promise.all([h.store.stat(f3.uri), h.store.stat(g2.uri)]);
    expect(stats.every((meta) => meta !== null)).toBe(true);
  });
});

/* ========================================================================== */
/* Evidence lifecycle                                                         */
/* ========================================================================== */

describe('FsArtifactStore evidence lifecycle', () => {
  it('begin → putSafe attachments → finalize: manifest excludes itself, includes report sha, report committed last', async () => {
    const h = await createHarness();
    const caseId = 'case-0001';
    const startedAt = BASE_NOW - 1000;
    await h.store.beginEvidence(beginInput(caseId, { started_at: startedAt }));
    expect([...h.store.activeCaseIds]).toEqual([caseId]);
    expect(h.store.evidenceRoot).toBe(await fs.realpath(h.evidenceDir));
    const caseDir = path.join(h.evidenceDir, caseId);
    const run = await readJson<Record<string, unknown>>(path.join(caseDir, 'run.json'));
    expect(run).toMatchObject({
      schema_version: 1,
      case_id: caseId,
      case_name: '登录回归',
      case_hash: CASE_HASH,
      dsl_version: 1,
      state: 'in_progress',
      complete: false,
      started_at: startedAt,
      plugin_version: PLUGIN_VERSION,
      principal_id: 'principal-1',
      target_id: 'android-01',
    });
    expect(run['evidence_policy']).toEqual(POLICY);
    expect(run['redaction']).toEqual(REDACTION);
    expect(run['generator']).toEqual({ name: 'dsh-autotest', version: PLUGIN_VERSION });
    expect((await fs.lstat(path.join(caseDir, '.work'))).isDirectory()).toBe(true);

    const jpeg = bytesOf(200, 11);
    const stepArt = await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_before.jpg',
      media_type: 'image/jpeg',
      bytes: jpeg,
      meta: { step: 1, phase: 'before', stale: false },
    });
    expect(stepArt.uri).toBe(`automation://evidence/${caseId}/steps/001_before.jpg`);
    expect(stepArt.meta).toMatchObject({
      case_id: caseId,
      kind: 'frame',
      media_type: 'image/jpeg',
      bytes: 200,
      sha256: sha256Of(jpeg),
      redacted: true,
      stale: false,
    });
    const treeBytes = encodeUtf8(JSON.stringify({ schema_version: 1, nodes: [], safe: true }));
    const treeArt = await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'trees/001.safe.json',
      media_type: 'application/json',
      bytes: treeBytes,
      meta: { step: 1, phase: 'before', tree_hash: `sha256:${'b'.repeat(64)}` },
    });
    expect(treeArt.meta.kind).toBe('tree');
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'metrics.jsonl',
      media_type: 'application/x-ndjson',
      bytes: encodeUtf8('{"step":1}\n'),
    });
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'metrics.jsonl',
      media_type: 'application/x-ndjson',
      bytes: encodeUtf8('{"step":2}\n'),
    });
    expect(await fs.readFile(path.join(caseDir, 'metrics.jsonl'), 'utf8')).toBe('{"step":1}\n{"step":2}\n');

    // 运行中的证据不对外可读，也不被当作完整证据返回。
    expect((await captureError(h.store.read(stepArt.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    const earlyRead = await captureError(h.store.readCase(caseId));
    expect(earlyRead.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(earlyRead.safe.details?.['reason']).toBe('in_progress');
    const early = await h.store.verifyCase(caseId);
    expect(early.ok).toBe(false);
    expect(early.caseDir).toBe(caseDir);

    const steps = [passStep(1, ['steps/001_before.jpg', 'trees/001.safe.json']), passStep(2, [])];
    const finishedAt = BASE_NOW;
    const fin = makeFinalize(
      caseId,
      {
        steps,
        action_chain: [
          { step: 1, cmd_id: 'cmd-1', action: 'assert', outcome: 'passed', at: finishedAt - 100 },
          { step: 2, action: 'assert', outcome: 'passed', at: finishedAt - 50 },
        ],
        omitted: [{ reason: 'case_budget', path_or_pattern: 'steps/002_before.jpg', step: 2 }],
        truncated: [{ path: 'trees/001.safe.json', reason: 'tree_truncated' }],
      },
      { started_at: startedAt, finished_at: finishedAt },
    );
    h.clockState.now += 5;
    const result = await h.store.finalizeEvidence(fin);
    expect([...h.store.activeCaseIds]).toEqual([]);
    expect(result.evidenceUri).toBe(`automation://evidence/${caseId}`);
    expect(result.reportUri).toBe(`automation://evidence/${caseId}/report.json`);
    expect(result.manifestUri).toBe(`automation://evidence/${caseId}/manifest.json`);
    expect(result.report.meta.kind).toBe('report');
    expect(result.manifest.meta.kind).toBe('manifest');
    expect(result.manifest.uri).toBe(result.manifestUri);

    const manifestRaw = await fs.readFile(path.join(caseDir, 'manifest.json'), 'utf8');
    const reportRaw = await fs.readFile(path.join(caseDir, 'report.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as EvidenceManifest;
    const report = JSON.parse(reportRaw) as EvidenceReport;
    expect(manifest).toMatchObject({
      schema_version: 1,
      complete: true,
      case_id: caseId,
      case_status: 'passed',
      generator: { name: 'dsh-autotest', version: PLUGIN_VERSION },
      redaction: REDACTION,
      omitted: [{ reason: 'case_budget', path_or_pattern: 'steps/002_before.jpg', step: 2 }],
      truncated: [{ path: 'trees/001.safe.json', reason: 'tree_truncated' }],
    });
    expect(manifest.generated_at).toBe(h.clockState.now);
    expect(result.manifest.meta.sha256).toBe(sha256Of(manifestRaw));
    expect(result.manifest.meta.bytes).toBe(Buffer.byteLength(manifestRaw));

    const paths = manifest.files.map((file) => file.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths).not.toContain('manifest.json');
    expect(paths).toEqual(
      expect.arrayContaining([
        'report.json',
        'summary.md',
        'health.json',
        'run.json',
        'metrics.jsonl',
        'steps/001_before.jpg',
        'trees/001.safe.json',
      ]),
    );
    const reportEntry = manifest.files.find((file) => file.path === 'report.json');
    expect(reportEntry).toMatchObject({
      kind: 'report',
      mime: 'application/json',
      bytes: Buffer.byteLength(reportRaw),
      sha256: sha256Of(reportRaw),
      redacted: true,
      uri: `automation://evidence/${caseId}/report.json`,
    });
    expect(manifest.totals).toEqual({
      files: manifest.files.length,
      bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
    });
    const stepEntry = manifest.files.find((file) => file.path === 'steps/001_before.jpg');
    expect(stepEntry).toMatchObject({
      kind: 'screenshot',
      mime: 'image/jpeg',
      step: 1,
      phase: 'before',
      redacted: true,
      stale: false,
      uri: `automation://evidence/${caseId}/steps/001_before.jpg`,
    });
    expect(manifest.files.find((file) => file.path === 'trees/001.safe.json')).toMatchObject({
      kind: 'safe_tree',
      step: 1,
      phase: 'before',
      tree_hash: `sha256:${'b'.repeat(64)}`,
    });
    expect(manifest.files.find((file) => file.path === 'metrics.jsonl')?.kind).toBe('metrics');
    expect(manifest.files.find((file) => file.path === 'run.json')?.kind).toBe('run_marker');

    expect(report).toMatchObject({
      schema_version: 1,
      complete: true,
      case_id: caseId,
      case_name: '登录回归',
      case_hash: CASE_HASH,
      dsl_version: 1,
      status: 'passed',
      finish_reason: 'completed',
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: 1000,
      health_path: 'health.json',
      evidence: {
        status: 'complete',
        manifest_uri: `automation://evidence/${caseId}/manifest.json`,
        report_path: 'report.json',
      },
      redaction: REDACTION,
      action_chain_truncated: false,
      failure_context: null,
    });
    expect(report.summary).toEqual({
      steps_total: 2,
      steps_passed: 2,
      steps_failed: 0,
      steps_not_run: 0,
      steps_cancelled: 0,
    });
    expect(report.steps).toHaveLength(2);
    expect(report.action_chain).toHaveLength(2);
    expect(report.failure_context).toBeNull();

    // .work 清空、无遗留临时文件；.trash 不参与完整性。
    expect(await exists(path.join(caseDir, '.work'))).toBe(false);
    expect((await listFiles(caseDir)).filter((file) => path.basename(file).startsWith('.tmp-'))).toEqual([]);
    expect(result.files.map((file) => file.uri).sort()).toEqual(
      manifest.files.map((file) => file.uri).sort(),
    );
    expect(result.files.some((file) => file.uri === result.manifestUri)).toBe(false);
    expect(result.files.some((file) => file.uri === result.reportUri)).toBe(true);
    expect(await exists(path.join(caseDir, 'incomplete.json'))).toBe(false);

    // 通过重新构造的 store 验证可脱离内存注册表读取（持久事实）。
    const store2 = new FsArtifactStore({ clock: h.clock });
    await store2.init({ ...h.initCtx, data_dir: h.dataDir, evidence_root: h.evidenceDir });
    const verified = await store2.verifyCase(caseId);
    expect(verified.ok).toBe(true);
    expect(verified.report).toEqual(report);
    expect(verified.manifest).toEqual(manifest);
  });

  it('verifies and serves completed evidence through verifyCase/readCase/read/stat/listForCase', async () => {
    const s = await setupFinalized();
    const { h, caseId, evidenceUri, manifest, report } = s;
    const verified = await h.store.verifyCase(caseId);
    expect(verified.ok).toBe(true);
    expect(verified.caseDir).toBe(s.caseDir);
    expect(verified.report).toEqual(report);
    expect(verified.manifest).toEqual(manifest);
    const readCase = await h.store.readCase(caseId);
    expect(readCase.report).toEqual(report);
    expect(readCase.manifest).toEqual(manifest);

    const imageUri = `${evidenceUri}/steps/001_before.jpg`;
    const expectedImage = manifest.files.find((file) => file.path === 'steps/001_before.jpg');
    const read = await h.store.read(imageUri);
    expect(read.meta).toMatchObject({
      uri: imageUri,
      kind: 'frame',
      media_type: 'image/jpeg',
      bytes: 240,
      case_id: caseId,
      redacted: true,
      stale: false,
      created_at_ms: manifest.generated_at,
    });
    expect(read.meta.sha256).toBe(expectedImage?.sha256);
    expect(Buffer.from(read.bytes).equals(Buffer.from(bytesOf(240, 21)))).toBe(true);
    expect(await h.store.stat(imageUri)).toEqual(read.meta);

    const expectKind = async (rel: string, kind: ArtifactMeta['kind']): Promise<void> => {
      const result = await h.store.read(`${evidenceUri}/${rel}`);
      expect(result.meta.kind, rel).toBe(kind);
      expect(result.meta.case_id).toBe(caseId);
      expect(await h.store.stat(`${evidenceUri}/${rel}`)).toEqual(result.meta);
    };
    await expectKind('report.json', 'report');
    await expectKind('summary.md', 'summary');
    await expectKind('health.json', 'health');
    await expectKind('run.json', 'run');
    await expectKind('trees/001.safe.json', 'tree');
    await expectKind('metrics.jsonl', 'metrics');

    const manifestRead = await h.store.read(`${evidenceUri}/manifest.json`);
    expect(manifestRead.meta.kind).toBe('manifest');
    expect(manifestRead.meta.bytes).toBe(s.result.manifest.meta.bytes);
    expect(manifestRead.meta.sha256).toBe(s.result.manifest.meta.sha256);
    expect(JSON.parse(new TextDecoder().decode(manifestRead.bytes))).toEqual(manifest);
    expect(await h.store.stat(evidenceUri)).toBeNull();
    expect((await captureError(h.store.read(evidenceUri))).safe.code).toBe('ARTIFACT_NOT_FOUND');

    expect((await captureError(h.store.read(`${evidenceUri}/steps/999_before.jpg`))).safe.code).toBe(
      'ARTIFACT_NOT_FOUND',
    );
    expect(await h.store.stat(`${evidenceUri}/steps/999_before.jpg`)).toBeNull();

    // max_bytes 输出限制
    const exact = await h.store.read(imageUri, { max_bytes: 240 });
    expect(exact.bytes.length).toBe(240);
    expect((await captureError(h.store.read(imageUri, { max_bytes: 239 }))).safe.code).toBe('RESOURCE_LIMIT');
    expect((await captureError(h.store.read(imageUri, { max_bytes: -1 }))).safe.code).toBe(
      'INVALID_ARGUMENT',
    );

    // listForCase：path 排序、分页、kind 过滤、limit 钳制到 1..200
    const all = await h.store.listForCase(caseId, { limit: 200 });
    expect(all.total).toBe(manifest.files.length);
    expect(all.items.map((item) => item.uri)).toEqual(manifest.files.map((file) => file.uri));
    expect(all.truncated).toBe(false);
    expect(
      all.items.every(
        (item) =>
          item.created_at_ms === manifest.generated_at && item.redacted === true && item.case_id === caseId,
      ),
    ).toBe(true);
    const page = await h.store.listForCase(caseId, { limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(manifest.files.length);
    expect(page.truncated).toBe(true);
    const frames = await h.store.listForCase(caseId, { limit: 50, kind: 'frame' });
    expect(frames.total).toBe(1);
    expect(frames.items[0]?.uri).toBe(imageUri);
    const trees = await h.store.listForCase(caseId, { limit: 50, kind: 'tree' });
    expect(trees.total).toBe(1);
    expect(trees.items[0]?.kind).toBe('tree');
    const reports = await h.store.listForCase(caseId, { limit: 50, kind: 'report' });
    expect(reports.total).toBe(1);
    expect(reports.items[0]?.uri).toBe(`${evidenceUri}/report.json`);
    const low = await h.store.listForCase(caseId, { limit: 0 });
    expect(low.items).toHaveLength(1);
    expect(low.truncated).toBe(true);
    const high = await h.store.listForCase(caseId, { limit: 9999 });
    expect(high.items).toHaveLength(manifest.files.length);
    expect(high.truncated).toBe(false);

    const unknownVerify = await h.store.verifyCase('case-unknown-0001');
    expect(unknownVerify.ok).toBe(false);
    expect(unknownVerify.caseDir).toBe(path.join(h.evidenceDir, 'case-unknown-0001'));
    const unknownRead = await captureError(h.store.readCase('case-unknown-0001'));
    expect(unknownRead.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(unknownRead.safe.details?.['reason']).toBe('not_found');
    const badIdVerify = await h.store.verifyCase('../escape');
    expect(badIdVerify).toEqual({ ok: false, caseDir: '' });
    const badIdRead = await captureError(h.store.readCase('../escape'));
    expect(badIdRead.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(badIdRead.safe.details?.['reason']).toBe('not_found');
  });

  it('persists before-shot action overlays, rejects misplacement and invalidates tampered manifests', async () => {
    const h = await createHarness();
    const caseId = 'case-overlay-0001';
    await h.store.beginEvidence(beginInput(caseId, { started_at: BASE_NOW - 2000 }));
    const click = {
      schema_version: 1 as const,
      action: 'click' as const,
      coordinate_space: 'image_px' as const,
      image_width: 64,
      image_height: 96,
      click: { x: 28, y: 18 },
    };
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_before.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(120, 51),
      meta: { step: 1, phase: 'before', action_overlay: click },
    });
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_after.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(120, 52),
      meta: { step: 1, phase: 'after' },
    });
    // 非法几何与错误的目标（操作后截图/非图片）必须在写入前拒绝。
    const invalidGeometry = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/002_before.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(30, 53),
        meta: {
          step: 2,
          phase: 'before',
          action_overlay: { ...click, click: { x: 65, y: 18 } },
        },
      }),
    );
    expect(invalidGeometry.safe.code).toBe('INVALID_ARGUMENT');
    expect(invalidGeometry.safe.details?.['reason']).toBe('invalid_action_overlay');
    const wrongPhase = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/002_after.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(30, 54),
        meta: { step: 2, phase: 'after', action_overlay: click },
      }),
    );
    expect(wrongPhase.safe.details?.['reason']).toBe('invalid_action_overlay_target');
    const wrongMedia = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'trees/001.safe.json',
        media_type: 'application/json',
        bytes: encodeUtf8('{"safe":true}\n'),
        meta: { step: 1, phase: 'before', action_overlay: click },
      }),
    );
    expect(wrongMedia.safe.details?.['reason']).toBe('invalid_action_overlay_target');

    const steps = [passStep(1, ['steps/001_before.jpg', 'steps/001_after.jpg'])];
    await h.store.finalizeEvidence(
      makeFinalize(caseId, { steps }, { started_at: BASE_NOW - 2000, finished_at: BASE_NOW }),
    );
    const caseDir = path.join(h.evidenceDir, caseId);
    const manifestPath = path.join(caseDir, 'manifest.json');
    const manifest = await readJson<EvidenceManifest>(manifestPath);
    expect(manifest.files.find((file) => file.path === 'steps/001_before.jpg')?.action_overlay).toEqual(
      click,
    );
    expect(
      manifest.files.find((file) => file.path === 'steps/001_after.jpg')?.action_overlay,
    ).toBeUndefined();
    const read = await h.store.readCase(caseId);
    expect(read.manifest.files.find((file) => file.path === 'steps/001_before.jpg')?.action_overlay).toEqual(
      click,
    );
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);

    // 篡改 manifest 把 overlay 挂到操作后截图或写入越界坐标，都必须使证据失效。
    const originalRaw = await fs.readFile(manifestPath, 'utf8');
    for (const tamper of [
      (copy: EvidenceManifest) => {
        const entry = copy.files.find((file) => file.path === 'steps/001_after.jpg')!;
        entry.action_overlay = click;
      },
      (copy: EvidenceManifest) => {
        const entry = copy.files.find((file) => file.path === 'steps/001_before.jpg')!;
        entry.action_overlay = { ...click, click: { x: -1, y: 10 } };
      },
    ]) {
      const copy = JSON.parse(originalRaw) as EvidenceManifest;
      tamper(copy);
      await fs.writeFile(manifestPath, JSON.stringify(copy, null, 2));
      const error = await captureError(h.store.verifyCase(caseId));
      expect(error.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
      expect(mismatchesOf(error).some((mismatch) => mismatch.reason === 'section_mismatch')).toBe(true);
    }
    await fs.writeFile(manifestPath, originalRaw);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);
  });

  it('writes failure/context.json on failed finalize and reports failure_context consistently', async () => {
    const h = await createHarness();
    const caseId = 'case-fail-0001';
    await h.store.beginEvidence(beginInput(caseId, { started_at: BASE_NOW - 3000 }));
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'failure/last_static.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(180, 31),
      meta: { step: 1, phase: 'failure', stale: true },
    });
    const failureContext = makeFailureContext({ image_path: 'failure/last_static.jpg' });
    const failedStep: CaseStepResult = {
      ...passStep(1, ['failure/last_static.jpg']),
      status: 'failed',
      error_code: 'CASE_FAILED',
      error: failureContext.error,
    };
    const fin = makeFinalize(
      caseId,
      {
        status: 'failed',
        finish_reason: 'step_error',
        steps: [failedStep],
        failure_context: failureContext,
        error: failureContext.error,
        summary_md: '# failed\n',
      },
      { started_at: BASE_NOW - 3000, finished_at: BASE_NOW },
    );
    const result = await h.store.finalizeEvidence(fin);
    expect(result.report.meta.kind).toBe('report');
    const caseDir = path.join(h.evidenceDir, caseId);
    const contextRaw = await fs.readFile(path.join(caseDir, 'failure', 'context.json'), 'utf8');
    expect(JSON.parse(contextRaw)).toEqual(failureContext);
    const manifest = await readJson<EvidenceManifest>(path.join(caseDir, 'manifest.json'));
    expect(manifest.case_status).toBe('failed');
    expect(manifest.files.find((file) => file.path === 'failure/context.json')).toMatchObject({
      kind: 'failure_context',
      mime: 'application/json',
      redacted: true,
    });
    expect(manifest.files.find((file) => file.path === 'failure/last_static.jpg')).toMatchObject({
      kind: 'screenshot',
      step: 1,
      phase: 'failure',
      stale: true,
    });
    const readCase = await h.store.readCase(caseId);
    expect(readCase.report.failure_context).toEqual(failureContext);
    expect(readCase.report.error).toEqual(failureContext.error);
    expect(readCase.manifest.case_status).toBe('failed');
    expect((await h.store.read(`automation://evidence/${caseId}/failure/context.json`)).meta.kind).toBe(
      'context',
    );
    const contexts = await h.store.listForCase(caseId, { limit: 50, kind: 'context' });
    expect(contexts.total).toBe(1);
    expect(contexts.items[0]?.uri).toBe(`automation://evidence/${caseId}/failure/context.json`);
    expect(await h.store.getFailureContext(caseId)).toEqual(failureContext);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);
  });

  it('rejects a finalized report that references a missing artifact and falls back to incomplete', async () => {
    const h = await createHarness();
    const caseId = 'case-badref-0001';
    await h.store.beginEvidence(beginInput(caseId));
    const steps = [passStep(1, ['steps/missing.jpg'])];
    const error = await captureError(h.store.finalizeEvidence(makeFinalize(caseId, { steps })));
    expect(error.safe.code).toBe('INVALID_ARGUMENT');
    expect([...h.store.activeCaseIds]).toEqual([]);
    const caseDir = path.join(h.evidenceDir, caseId);
    expect(await exists(path.join(caseDir, 'report.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'manifest.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'steps', 'missing.jpg'))).toBe(false);
    const incomplete = await readJson<Record<string, unknown>>(path.join(caseDir, 'incomplete.json'));
    expect(incomplete).toMatchObject({
      schema_version: 1,
      case_id: caseId,
      case_hash: CASE_HASH,
      complete: false,
      state: 'incomplete',
      reason_code: 'INVALID_ARGUMENT',
    });
    expect(incomplete['error']).toEqual(error.safe);
    expect((await h.store.verifyCase(caseId)).ok).toBe(false);
    const readCase = await captureError(h.store.readCase(caseId));
    expect(readCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(readCase.safe.details?.['reason']).toBe('incomplete');
    const readFile = await captureError(h.store.read(`automation://evidence/${caseId}/run.json`));
    expect(readFile.safe.code).toBe('ARTIFACT_NOT_FOUND');
  });

  it('aborts into incomplete.json without report/manifest and removes transient files', async () => {
    const h = await createHarness();
    const caseId = 'case-abort-0001';
    await h.store.beginEvidence(beginInput(caseId, { started_at: BASE_NOW - 500 }));
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_before.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(50, 3),
      meta: { step: 1, phase: 'before' },
    });
    const caseDir = path.join(h.evidenceDir, caseId);
    await fs.writeFile(path.join(caseDir, '.tmp-orphan'), 'x');
    await fs.mkdir(path.join(caseDir, '.work', 'nested'), { recursive: true });
    await fs.writeFile(path.join(caseDir, '.work', 'nested', 'tmp.bin'), 'y');

    const safeError: SafeError = { code: 'CANCELLED', message: '已取消', retryable: false };
    await h.store.abortEvidence({
      case_id: caseId,
      reason_code: 'CANCELLED',
      error: safeError,
      finished_at: BASE_NOW,
    });
    expect([...h.store.activeCaseIds]).toEqual([]);
    expect(await exists(path.join(caseDir, 'report.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'manifest.json'))).toBe(false);
    expect(await exists(path.join(caseDir, '.work'))).toBe(false);
    expect(await exists(path.join(caseDir, '.tmp-orphan'))).toBe(false);
    expect(await exists(path.join(caseDir, 'steps', '001_before.jpg'))).toBe(true);
    expect(await exists(path.join(caseDir, 'run.json'))).toBe(true);

    const incomplete = await readJson<Record<string, unknown>>(path.join(caseDir, 'incomplete.json'));
    expect(incomplete).toMatchObject({
      schema_version: 1,
      case_id: caseId,
      case_hash: CASE_HASH,
      state: 'incomplete',
      complete: false,
      finished_at: BASE_NOW,
      reason_code: 'CANCELLED',
      error: safeError,
      evidence_policy: POLICY,
    });
    expect(incomplete['partial_artifacts']).toEqual(['run.json', 'steps/001_before.jpg']);

    const verified = await h.store.verifyCase(caseId);
    expect(verified.ok).toBe(false);
    expect(verified.caseDir).toBe(caseDir);
    const readCase = await captureError(h.store.readCase(caseId));
    expect(readCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(readCase.safe.details?.['reason']).toBe('incomplete');
    const listed = await captureError(h.store.listForCase(caseId, { limit: 10 }));
    expect(listed.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(listed.safe.details?.['reason']).toBe('incomplete');
    expect(
      (await captureError(h.store.read(`automation://evidence/${caseId}/steps/001_before.jpg`))).safe.code,
    ).toBe('ARTIFACT_NOT_FOUND');
    expect(await h.store.stat(`automation://evidence/${caseId}/steps/001_before.jpg`)).toBeNull();

    // abort 幂等且对未知 case 安全（不创建目录）。
    const again: AbortEvidenceInput = {
      case_id: caseId,
      reason_code: 'CANCELLED',
      error: safeError,
      finished_at: BASE_NOW,
    };
    await expect(h.store.abortEvidence(again)).resolves.toBeUndefined();
    expect(await exists(path.join(caseDir, 'report.json'))).toBe(false);
    await expect(
      h.store.abortEvidence({
        case_id: 'case-unknown-0001',
        reason_code: 'CANCELLED',
        error: safeError,
        finished_at: BASE_NOW,
      }),
    ).resolves.toBeUndefined();
    expect(await exists(path.join(h.evidenceDir, 'case-unknown-0001'))).toBe(false);
    await expect(h.store.abortEvidence({ ...again, case_id: '../escape' })).resolves.toBeUndefined();
  });

  it('rolls back manifest and writes incomplete when the final report commit fails', async () => {
    const h = await createHarness();
    const caseId = 'case-commitfail-0001';
    await h.store.beginEvidence(beginInput(caseId));
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_before.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(60, 7),
      meta: { step: 1, phase: 'before' },
    });
    const caseDir = path.join(h.evidenceDir, caseId);
    // 让提交点 report.json 的原子写入失败：manifest.json 已先写，失败后必须被清除。
    await fs.mkdir(path.join(caseDir, 'report.json'));
    const steps = [passStep(1, ['steps/001_before.jpg'])];
    const error = await captureError(h.store.finalizeEvidence(makeFinalize(caseId, { steps })));
    expect(error.safe.code).toBe('INTERNAL_ERROR');
    expect([...h.store.activeCaseIds]).toEqual([]);
    expect(await exists(path.join(caseDir, 'manifest.json'))).toBe(false);
    expect((await fs.lstat(path.join(caseDir, 'report.json'))).isDirectory()).toBe(true);
    expect(await exists(path.join(caseDir, 'incomplete.json'))).toBe(true);
    const incomplete = await readJson<Record<string, unknown>>(path.join(caseDir, 'incomplete.json'));
    expect(incomplete['state']).toBe('incomplete');
    expect(incomplete['reason_code']).toBe('INTERNAL_ERROR');
    expect(incomplete['partial_artifacts']).toEqual(
      expect.arrayContaining(['run.json', 'steps/001_before.jpg']),
    );
    expect(await exists(path.join(caseDir, '.work'))).toBe(false);
    expect((await listFiles(caseDir)).filter((file) => path.basename(file).startsWith('.tmp-'))).toEqual([]);

    await fs.rm(path.join(caseDir, 'report.json'), { recursive: true, force: true });
    const verified = await h.store.verifyCase(caseId);
    expect(verified.ok).toBe(false);
    const readCase = await captureError(h.store.readCase(caseId));
    expect(readCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(readCase.safe.details?.['reason']).toBe('incomplete');
  });

  it('rejects invalid finalize input and leaves incomplete without report/manifest', async () => {
    const h = await createHarness();
    const caseId = 'case-badinput-0001';
    await h.store.beginEvidence(beginInput(caseId));
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/001_before.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(30, 3),
    });
    const fin = makeFinalize(caseId, { steps: [passStep(1, ['steps/001_before.jpg'])] });
    (fin as unknown as { health_bytes: unknown }).health_bytes = 'not-bytes';
    const error = await captureError(h.store.finalizeEvidence(fin));
    expect(error.safe.code).toBe('INVALID_ARGUMENT');
    expect([...h.store.activeCaseIds]).toEqual([]);
    const caseDir = path.join(h.evidenceDir, caseId);
    expect(await exists(path.join(caseDir, 'report.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'manifest.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'steps', '001_before.jpg'))).toBe(true);
    const incomplete = await readJson<Record<string, unknown>>(path.join(caseDir, 'incomplete.json'));
    expect(incomplete['reason_code']).toBe('INVALID_ARGUMENT');
    expect(incomplete['error']).toEqual(error.safe);
    // 已收尾/不存在 case 的 finalize 拒绝，绝不伪造成功。
    expect(
      (await captureError(h.store.finalizeEvidence(makeFinalize(caseId, { steps: [] })))).safe.code,
    ).toBe('EVIDENCE_NOT_FOUND');
    expect(
      (await captureError(h.store.finalizeEvidence(makeFinalize('case-unknown-0001', { steps: [] })))).safe
        .code,
    ).toBe('EVIDENCE_NOT_FOUND');
  });

  it('beginEvidence is exclusive (EEXIST) and never overwrites historical directories', async () => {
    const h = await createHarness();
    const caseId = 'case-dup-0001';
    await h.store.beginEvidence(beginInput(caseId));
    const caseDir = path.join(h.evidenceDir, caseId);
    const runBefore = await fs.readFile(path.join(caseDir, 'run.json'), 'utf8');
    const dup = await captureError(h.store.beginEvidence(beginInput(caseId)));
    expect(dup.safe.code).toBe('RESOURCE_LIMIT');
    expect(dup.safe.details?.['reason']).toBe('case_exists');
    expect([...h.store.activeCaseIds]).toEqual([caseId]);
    expect(await fs.readFile(path.join(caseDir, 'run.json'), 'utf8')).toBe(runBefore);

    const externalId = 'case-preexisting-0001';
    const externalDir = path.join(h.evidenceDir, externalId);
    await fs.mkdir(externalDir);
    await fs.writeFile(path.join(externalDir, 'keep.txt'), 'keep');
    const pre = await captureError(h.store.beginEvidence(beginInput(externalId)));
    expect(pre.safe.code).toBe('RESOURCE_LIMIT');
    expect(await fs.readFile(path.join(externalDir, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await exists(path.join(externalDir, 'run.json'))).toBe(false);
    expect([...h.store.activeCaseIds]).toEqual([caseId]);
  });
});

/* ========================================================================== */
/* Evidence integrity                                                         */
/* ========================================================================== */

describe('FsArtifactStore evidence integrity', () => {
  it('detects tampered report/attachment content and size, missing files, extra files and transient leftovers', async () => {
    const s = await setupFinalized('case-tamper-0001');
    const { h, caseId, caseDir, evidenceUri } = s;
    const imagePath = path.join(caseDir, 'steps', '001_before.jpg');
    const reportPath = path.join(caseDir, 'report.json');
    const originalImage = await fs.readFile(imagePath);
    const originalReport = await fs.readFile(reportPath);

    // 篡改 report（追加换行：大小与哈希均变）。
    await fs.appendFile(reportPath, '\n');
    let error = await captureError(h.store.verifyCase(caseId));
    expect(error.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect(error.safe.details?.['case_id']).toBe(caseId);
    expect(mismatchesOf(error)).toEqual(
      expect.arrayContaining([
        { path: 'report.json', reason: 'size_mismatch' },
        { path: 'report.json', reason: 'sha256_mismatch' },
      ]),
    );
    expect((await captureError(h.store.readCase(caseId))).safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect((await captureError(h.store.read(`${evidenceUri}/report.json`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    expect((await captureError(h.store.read(`${evidenceUri}/manifest.json`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    await fs.writeFile(reportPath, originalReport);

    // 篡改附件内容（同大小）：sha256_mismatch。
    const sameSize = bytesOf(240, 77);
    await fs.writeFile(imagePath, sameSize);
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toEqual([{ path: 'steps/001_before.jpg', reason: 'sha256_mismatch' }]);
    expect((await captureError(h.store.read(`${evidenceUri}/steps/001_before.jpg`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    expect((await captureError(h.store.readCase(caseId))).safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');

    // 篡改附件大小（不同大小）：size_mismatch + sha256_mismatch。
    await fs.writeFile(imagePath, bytesOf(241, 77));
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toEqual(
      expect.arrayContaining([
        { path: 'steps/001_before.jpg', reason: 'size_mismatch' },
        { path: 'steps/001_before.jpg', reason: 'sha256_mismatch' },
      ]),
    );
    await fs.writeFile(imagePath, originalImage);

    // 删除清单内文件：missing。
    const treePath = path.join(caseDir, 'trees', '001.safe.json');
    const originalTree = await fs.readFile(treePath);
    await fs.unlink(treePath);
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'trees/001.safe.json', reason: 'missing' });
    expect((await captureError(h.store.read(`${evidenceUri}/trees/001.safe.json`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    expect((await captureError(h.store.stat(`${evidenceUri}/trees/001.safe.json`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    await fs.writeFile(treePath, originalTree);

    // 额外普通文件：unexpected_file。
    const extraPath = path.join(caseDir, 'steps', 'extra.txt');
    await fs.writeFile(extraPath, 'extra');
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'steps/extra.txt', reason: 'unexpected_file' });
    expect((await captureError(h.store.readCase(caseId))).safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    await fs.unlink(extraPath);

    // .work / .tmp-* 残留一律完整性失败。
    await fs.mkdir(path.join(caseDir, '.work'));
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: '.work', reason: 'unexpected_file' });
    await fs.rmdir(path.join(caseDir, '.work'));
    const tmpFile = path.join(caseDir, 'steps', '.tmp-leftover');
    await fs.writeFile(tmpFile, 'tmp');
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'steps/.tmp-leftover', reason: 'unexpected_file' });
    await fs.unlink(tmpFile);

    // 已知 OS 元数据忽略且永不返回。
    await fs.writeFile(path.join(caseDir, '.DS_Store'), 'os');
    await fs.writeFile(path.join(caseDir, 'steps', 'Thumbs.db'), 'os');
    await fs.writeFile(path.join(caseDir, 'desktop.ini'), 'os');
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);
    const listed = await h.store.listForCase(caseId, { limit: 200 });
    expect(listed.items.some((item) => /DS_Store|Thumbs\.db|desktop\.ini/i.test(item.uri))).toBe(false);
    expect((await captureError(h.store.read(`${evidenceUri}/.DS_Store`))).safe.code).toBe(
      'ARTIFACT_NOT_FOUND',
    );
    expect((await h.store.read(`${evidenceUri}/manifest.json`)).meta.kind).toBe('manifest');
  });

  it('treats an incomplete report (complete:false) or missing report as ok:false/incomplete, not as integrity success', async () => {
    const s = await setupFinalized('case-incomplete-0002');
    const reportPath = path.join(s.caseDir, 'report.json');
    const originalReport = await fs.readFile(reportPath);
    const report = JSON.parse(originalReport.toString('utf8')) as Record<string, unknown>;
    report['complete'] = false;
    await fs.writeFile(reportPath, JSON.stringify(report));
    const verified = await s.h.store.verifyCase(s.caseId);
    expect(verified.ok).toBe(false);
    const readCase = await captureError(s.h.store.readCase(s.caseId));
    expect(readCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(readCase.safe.details?.['reason']).toBe('incomplete');
    expect((await captureError(s.h.store.read(`${s.evidenceUri}/steps/001_before.jpg`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    await fs.writeFile(reportPath, originalReport);
    await fs.unlink(reportPath);
    const verifiedMissing = await s.h.store.verifyCase(s.caseId);
    expect(verifiedMissing.ok).toBe(false);
    expect(verifiedMissing.caseDir).toBe(s.caseDir);
    expect((await captureError(s.h.store.readCase(s.caseId))).safe.details?.['reason']).toBe('incomplete');
    expect((await captureError(s.h.store.read(`${s.evidenceUri}/steps/001_before.jpg`))).safe.code).toBe(
      'ARTIFACT_NOT_FOUND',
    );
  });

  it('rejects manifest path traversal, absolute/backslash paths and malformed manifests in verifyCase/readCase/listForCase', async () => {
    const s = await setupFinalized('case-badmanifest-0001');
    const { h, caseId, caseDir } = s;
    const manifestPath = path.join(caseDir, 'manifest.json');
    const originalRaw = await fs.readFile(manifestPath, 'utf8');
    const base = JSON.parse(originalRaw) as EvidenceManifest;
    const writeManifest = async (mutator: (manifest: EvidenceManifest) => void): Promise<void> => {
      const copy = JSON.parse(JSON.stringify(base)) as EvidenceManifest;
      mutator(copy);
      await fs.writeFile(manifestPath, JSON.stringify(copy, null, 2));
    };

    const cases: Array<{
      name: string;
      mutate: (m: EvidenceManifest) => void;
      path?: string;
      reasons: string[];
    }> = [
      {
        name: 'parent traversal',
        mutate: (m) => {
          m.files[0]!.path = '../escape.txt';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'nested traversal',
        mutate: (m) => {
          m.files[0]!.path = 'steps/../../escape.txt';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'absolute posix',
        mutate: (m) => {
          m.files[0]!.path = '/etc/passwd';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'windows drive',
        mutate: (m) => {
          m.files[0]!.path = 'C:/Windows/win.ini';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'backslash',
        mutate: (m) => {
          m.files[0]!.path = 'steps\\001_before.jpg';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'reserved device',
        mutate: (m) => {
          m.files[0]!.path = 'steps/CON.txt';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'hidden segment',
        mutate: (m) => {
          m.files[0]!.path = 'steps/.hidden.jpg';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'raw naming',
        mutate: (m) => {
          m.files[0]!.path = 'steps/001.raw.jpg';
        },
        reasons: ['invalid_path'],
      },
      {
        name: 'manifest lists itself',
        mutate: (m) => {
          m.files.push({
            ...m.files[0]!,
            path: 'manifest.json',
            uri: `automation://evidence/${caseId}/manifest.json`,
          });
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'duplicate path',
        mutate: (m) => {
          m.files.push({ ...m.files[0]! });
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'missing report entry',
        mutate: (m) => {
          m.files = m.files.filter((file) => file.path !== 'report.json');
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'schema version',
        mutate: (m) => {
          (m as unknown as Record<string, unknown>)['schema_version'] = 2;
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'complete false',
        mutate: (m) => {
          (m as unknown as Record<string, unknown>)['complete'] = false;
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'case_status mismatch',
        mutate: (m) => {
          m.case_status = 'failed';
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'redaction not applied',
        mutate: (m) => {
          (m.redaction as unknown as Record<string, unknown>)['applied'] = false;
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'bad sha format',
        mutate: (m) => {
          m.files[0]!.sha256 = 'deadbeef';
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'uri not canonical',
        mutate: (m) => {
          m.files[0]!.uri = 'automation://evidence/other/text';
        },
        reasons: ['section_mismatch'],
      },
      {
        name: 'bad totals',
        mutate: (m) => {
          m.totals.bytes += 1;
        },
        reasons: ['section_mismatch'],
      },
    ];
    for (const testCase of cases) {
      await writeManifest(testCase.mutate);
      const error = await captureError(h.store.verifyCase(caseId));
      expect(error.safe.code, testCase.name).toBe('EVIDENCE_INTEGRITY_FAILED');
      const reasons = mismatchesOf(error).map((m) => m.reason);
      for (const reason of testCase.reasons) expect(reasons, testCase.name).toContain(reason);
      const readErr = await captureError(h.store.readCase(caseId));
      expect(readErr.safe.code, testCase.name).toBe('EVIDENCE_INTEGRITY_FAILED');
      const listErr = await captureError(h.store.listForCase(caseId, { limit: 10 }));
      expect(listErr.safe.code, testCase.name).toBe('EVIDENCE_INTEGRITY_FAILED');
    }
    await fs.writeFile(manifestPath, originalRaw);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);

    // 坏 JSON / 缺失 manifest：完整性失败。
    await fs.writeFile(manifestPath, '{not json');
    let error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'manifest.json', reason: 'unparseable' });
    expect((await captureError(h.store.listForCase(caseId, { limit: 10 }))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    await fs.unlink(manifestPath);
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'manifest.json', reason: 'missing' });
    await fs.writeFile(manifestPath, originalRaw);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);
  });

  it('detects report internal reference tampering even when manifest hashes are recomputed', async () => {
    const s = await setupFinalized('case-ref-0001');
    const { h, caseId, caseDir, evidenceUri } = s;
    const reportPath = path.join(caseDir, 'report.json');
    const manifestPath = path.join(caseDir, 'manifest.json');
    const originalReportRaw = await fs.readFile(reportPath, 'utf8');
    const originalManifestRaw = await fs.readFile(manifestPath, 'utf8');
    const report = JSON.parse(originalReportRaw) as EvidenceReport;
    report.steps[0]!.artifacts = ['steps/ghost.jpg'];
    const newReportRaw = `${JSON.stringify(report, null, 2)}\n`;
    await fs.writeFile(reportPath, newReportRaw);
    const manifest = JSON.parse(originalManifestRaw) as EvidenceManifest;
    const reportEntry = manifest.files.find((file) => file.path === 'report.json');
    if (reportEntry === undefined) throw new Error('missing report entry');
    manifest.totals.bytes += Buffer.byteLength(newReportRaw) - reportEntry.bytes;
    reportEntry.bytes = Buffer.byteLength(newReportRaw);
    reportEntry.sha256 = sha256Of(newReportRaw);
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    const error = await captureError(h.store.verifyCase(caseId));
    expect(error.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect(mismatchesOf(error)).toContainEqual({ path: 'steps/ghost.jpg', reason: 'section_mismatch' });
    expect((await captureError(h.store.readCase(caseId))).safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    // 恢复原状。
    await fs.writeFile(reportPath, originalReportRaw);
    await fs.writeFile(manifestPath, originalManifestRaw);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);

    // report.evidence 字段被篡改（同哈希重算）：section_mismatch。
    const report2 = JSON.parse(originalReportRaw) as EvidenceReport;
    (report2.evidence as unknown as Record<string, unknown>)['status'] = 'incomplete';
    const raw2 = `${JSON.stringify(report2, null, 2)}\n`;
    await fs.writeFile(reportPath, raw2);
    const manifest2 = JSON.parse(originalManifestRaw) as EvidenceManifest;
    const entry2 = manifest2.files.find((file) => file.path === 'report.json');
    if (entry2 === undefined) throw new Error('missing report entry');
    manifest2.totals.bytes += Buffer.byteLength(raw2) - entry2.bytes;
    entry2.bytes = Buffer.byteLength(raw2);
    entry2.sha256 = sha256Of(raw2);
    await fs.writeFile(manifestPath, JSON.stringify(manifest2, null, 2));
    const error2 = await captureError(h.store.verifyCase(caseId));
    expect(error2.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect((await captureError(h.store.read(`${evidenceUri}/report.json`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    await fs.writeFile(reportPath, originalReportRaw);
    await fs.writeFile(manifestPath, originalManifestRaw);

    // health_path 不在清单：section_mismatch（清单移除 health.json 并重算 totals）。
    const manifest3 = JSON.parse(originalManifestRaw) as EvidenceManifest;
    const healthEntry = manifest3.files.find((file) => file.path === 'health.json');
    if (healthEntry === undefined) throw new Error('missing health entry');
    manifest3.files = manifest3.files.filter((file) => file.path !== 'health.json');
    manifest3.totals.files -= 1;
    manifest3.totals.bytes -= healthEntry.bytes;
    await fs.writeFile(manifestPath, JSON.stringify(manifest3, null, 2));
    const error3 = await captureError(h.store.verifyCase(caseId));
    expect(error3.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect(mismatchesOf(error3)).toContainEqual({ path: 'health.json', reason: 'section_mismatch' });
    await fs.writeFile(manifestPath, originalManifestRaw);
    expect((await h.store.verifyCase(caseId)).ok).toBe(true);
  });

  it('rejects symlink/junction entries and symlinked listed files during verification', async () => {
    const s = await setupFinalized('case-link-0001');
    const { h, caseId, caseDir, evidenceUri } = s;
    const outside = await tempRoot();
    const linkPath = path.join(caseDir, 'linked-outside');
    try {
      await fs.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // 平台不允许创建链接时跳过（仍由 lstat/realpath 路径代码覆盖）。
    }
    let error = await captureError(h.store.verifyCase(caseId));
    expect(error.safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
    expect(mismatchesOf(error)).toContainEqual({ path: 'linked-outside', reason: 'invalid_path' });
    try {
      await fs.rmdir(linkPath);
    } catch {
      await fs.unlink(linkPath).catch(() => undefined);
    }

    const imagePath = path.join(caseDir, 'steps', '001_before.jpg');
    const original = await fs.readFile(imagePath);
    const outsideFile = path.join(outside, 'copy.jpg');
    await fs.writeFile(outsideFile, original);
    await fs.unlink(imagePath);
    try {
      await fs.symlink(outsideFile, imagePath, 'file');
    } catch {
      await fs.writeFile(imagePath, original);
      return;
    }
    error = await captureError(h.store.verifyCase(caseId));
    expect(mismatchesOf(error)).toContainEqual({ path: 'steps/001_before.jpg', reason: 'invalid_path' });
    expect((await captureError(h.store.read(`${evidenceUri}/steps/001_before.jpg`))).safe.code).toBe(
      'EVIDENCE_INTEGRITY_FAILED',
    );
    expect((await captureError(h.store.readCase(caseId))).safe.code).toBe('EVIDENCE_INTEGRITY_FAILED');
  });
});

/* ========================================================================== */
/* Paths, budgets, null root, init                                            */
/* ========================================================================== */

describe('FsArtifactStore evidence path safety and budgets', () => {
  it('rejects unsafe evidence names, reserved files, invalid bytes and invalid case ids', async () => {
    const h = await createHarness({ max_run_bytes: 400 });
    const caseId = 'case-path-0001';
    await h.store.beginEvidence(beginInput(caseId));
    const badNames = [
      '../evil.jpg',
      'a/../../b.jpg',
      '/abs.jpg',
      'C:/x.jpg',
      'a\\b.jpg',
      'CON',
      'con.txt',
      'nul.jpg',
      'foo/COM1.json',
      'foo/LPT9',
      'a//b.jpg',
      './a.jpg',
      '.hidden',
      'a/.b',
      'foo./x.jpg',
      'x:stream',
      'x.raw',
      'x.raw.json',
      'x.parsed.json',
      'report.json',
      'manifest.json',
      'incomplete.json',
      'run.json',
      'a/b/c/d/e/f/g/h/i.jpg',
      '',
      'a%2e.jpg',
      '.work/x',
      'Thumbs.db',
    ];
    for (const name of badNames) {
      const error = await captureError(
        h.store.putSafe({
          scope: 'evidence',
          case_id: caseId,
          name,
          media_type: 'image/jpeg',
          bytes: bytesOf(10, 1),
        }),
      );
      expect(error.safe.code, name).toBe('INVALID_ARGUMENT');
    }
    expect(await exists(path.join(h.evidenceDir, 'evil.jpg'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, caseId, 'evil.jpg'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, caseId, 'steps'))).toBe(false);

    const badBytes = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/ok.jpg',
        media_type: 'image/jpeg',
        bytes: 'nope' as unknown as Uint8Array,
      }),
    );
    expect(badBytes.safe.code).toBe('INVALID_ARGUMENT');
    const badCase = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: '../x',
        name: 'steps/ok.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(1, 1),
      }),
    );
    expect(badCase.safe.code).toBe('INVALID_ARGUMENT');
    const missingCase = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: 'case-unknown-0001',
        name: 'steps/ok.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(1, 1),
      }),
    );
    expect(missingCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    // 失败写入未污染预算/注册表/目录。
    const ok = await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/ok.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(300, 1),
    });
    expect(ok.meta.kind).toBe('frame');
    expect(ok.meta.case_id).toBe(caseId);
  });

  it('enforces max_run_bytes on evidence attachments without leaving partial files', async () => {
    const h = await createHarness({ max_run_bytes: 400 });
    const caseId = 'case-budget-0001';
    await h.store.beginEvidence(beginInput(caseId));
    const caseDir = path.join(h.evidenceDir, caseId);
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/a.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(250, 1),
    });
    const over = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/b.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(151, 2),
      }),
    );
    expect(over.safe.code).toBe('RESOURCE_LIMIT');
    expect(over.safe.details?.['reason']).toBe('max_run_bytes_exceeded');
    expect(await exists(path.join(caseDir, 'steps', 'b.jpg'))).toBe(false);
    expect(
      (await fs.readdir(path.join(caseDir, 'steps'))).filter((name) => name.startsWith('.tmp-')),
    ).toEqual([]);
    // 覆盖同名附件按“替换”调整预算（不重复累计）。
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/a.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(250, 3),
    });
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/c.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(150, 4),
    });
    const over2 = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/d.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(1, 5),
      }),
    );
    expect(over2.safe.code).toBe('RESOURCE_LIMIT');
    expect((await fs.lstat(path.join(caseDir, 'steps', 'a.jpg'))).size).toBe(250);

    await h.store.abortEvidence({
      case_id: caseId,
      reason_code: 'CANCELLED',
      error: { code: 'CANCELLED', message: '已取消', retryable: false },
      finished_at: BASE_NOW,
    });
    const afterAbort = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: caseId,
        name: 'steps/z.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(1, 1),
      }),
    );
    expect(afterAbort.safe.code).toBe('EVIDENCE_NOT_FOUND');
  });

  it('supports a null evidence root: active artifacts work, evidence writes are PERMISSION_DENIED', async () => {
    const h = await createHarness({ evidence_root: null });
    expect(h.store.evidenceRoot).toBeNull();
    const art = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(30, 1),
      name: 'f.jpg',
      target_key: 't1',
      epoch: 'e1',
      seq: 1,
    });
    expect((await h.store.read(art.uri)).bytes.length).toBe(30);

    const beginErr = await captureError(h.store.beginEvidence(beginInput('case-null-0001')));
    expect(beginErr.safe.code).toBe('PERMISSION_DENIED');
    expect(beginErr.safe.details?.['reason']).toBe('evidence_root_unavailable');
    const putErr = await captureError(
      h.store.putSafe({
        scope: 'evidence',
        case_id: 'case-null-0001',
        name: 'steps/a.jpg',
        media_type: 'image/jpeg',
        bytes: bytesOf(1, 1),
      }),
    );
    expect(putErr.safe.code).toBe('PERMISSION_DENIED');
    expect(putErr.safe.details?.['reason']).toBe('evidence_root_unavailable');
    expect(await h.store.verifyCase('case-null-0001')).toEqual({ ok: false, caseDir: '' });
    expect((await captureError(h.store.readCase('case-null-0001'))).safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect((await captureError(h.store.listForCase('case-null-0001', { limit: 10 }))).safe.code).toBe(
      'EVIDENCE_NOT_FOUND',
    );
    const cleanupResult = await h.store.cleanup({
      now_ms: h.clockState.now,
      now_wall_ms: h.clockState.now,
      active_case_ids: [],
    });
    expect(cleanupResult).toEqual({ removed_cases: 0, freed_bytes: 0, skipped_active: 0 });
    await expect(
      h.store.abortEvidence({
        case_id: 'case-null-0001',
        reason_code: 'CANCELLED',
        error: { code: 'CANCELLED', message: '已取消', retryable: false },
        finished_at: h.clockState.now,
      }),
    ).resolves.toBeUndefined();
    expect(h.store.evidenceRoot).toBeNull();
  });

  it('validates init roots: rejects overlap/nesting/filesystem root/invalid data dir', async () => {
    const root = await tempRoot();
    const dataDir = path.join(root, 'data');
    const base = {
      data_dir: dataDir,
      max_total_mb: 8,
      retention_days: 14,
      max_run_bytes: 1024,
      now_wall_ms: 1000,
    };
    const rejected: Array<{ name: string; evidence_root: string | null }> = [
      { name: 'inside data dir', evidence_root: path.join(dataDir, 'evidence') },
      { name: 'equal to data dir', evidence_root: dataDir },
      { name: 'data dir inside evidence root', evidence_root: root },
      { name: 'filesystem root', evidence_root: path.parse(dataDir).root },
      { name: 'relative path', evidence_root: 'relative/evidence' },
      {
        name: 'not normalized traversal',
        evidence_root: `${path.join(root, 'a')}${path.sep}..${path.sep}evidence`,
      },
    ];
    for (const entry of rejected) {
      const store = new FsArtifactStore();
      const error = await captureError(store.init({ ...base, evidence_root: entry.evidence_root }));
      expect(error.safe.code, entry.name).toBe('CONFIG_INVALID');
    }
    expect(await exists(path.join(dataDir, 'evidence'))).toBe(false);
    expect(await exists(path.join(root, 'evidence'))).toBe(false);
    expect(await exists(path.join(root, 'a'))).toBe(false);

    const filePath = path.join(root, 'not-a-dir');
    await fs.writeFile(filePath, 'x');
    const fileStore = new FsArtifactStore();
    const fileErr = await captureError(fileStore.init({ ...base, evidence_root: filePath }));
    expect(fileErr.safe.code).toBe('CONFIG_INVALID');

    const noDataStore = new FsArtifactStore();
    const noDataErr = await captureError(noDataStore.init({ ...base, data_dir: '', evidence_root: null }));
    expect(noDataErr.safe.code).toBe('CONFIG_INVALID');
    const badMb = new FsArtifactStore();
    const badMbErr = await captureError(badMb.init({ ...base, max_total_mb: 0, evidence_root: null }));
    expect(badMbErr.safe.code).toBe('CONFIG_INVALID');
    const badRetention = new FsArtifactStore();
    const badRetErr = await captureError(
      badRetention.init({ ...base, retention_days: -1, evidence_root: null }),
    );
    expect(badRetErr.safe.code).toBe('CONFIG_INVALID');
  });

  it('creates a missing evidence root recursively and canonicalizes a symlinked root once', async () => {
    const root = await tempRoot();
    const dataDir = path.join(root, 'data');
    const deep = path.join(root, 'nested', 'evidence');
    const store = new FsArtifactStore();
    await store.init({
      evidence_root: deep,
      data_dir: dataDir,
      max_total_mb: 8,
      retention_days: 14,
      max_run_bytes: 1024,
      now_wall_ms: 1000,
    });
    expect(store.evidenceRoot).toBe(await fs.realpath(deep));
    expect((await fs.lstat(deep)).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect((await fs.stat(deep)).mode & 0o777).toBe(0o700);
    }
    const realEvidence = path.join(root, 'real-evidence');
    await fs.mkdir(realEvidence);
    const alias = path.join(root, 'alias-evidence');
    try {
      await fs.symlink(realEvidence, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const store2 = new FsArtifactStore();
    await store2.init({
      evidence_root: alias,
      data_dir: path.join(root, 'data2'),
      max_total_mb: 8,
      retention_days: 14,
      max_run_bytes: 1024,
      now_wall_ms: 1000,
    });
    expect(store2.evidenceRoot).toBe(await fs.realpath(realEvidence));
  });
});

/* ========================================================================== */
/* Cleanup and dispose                                                        */
/* ========================================================================== */

describe('FsArtifactStore cleanup and dispose', () => {
  it('removes expired terminal cases oldest-first, protects active cases and protected_uris, and purges .trash', async () => {
    const now = BASE_NOW;
    const h = await createHarness({ now, retention_days: 1, max_total_mb: 100 });
    await finalizeCaseAt(h, 'case-old-0001', now - 3 * DAY, now - 2 * DAY);
    await finalizeCaseAt(h, 'case-new-0001', now - 2 * 3600_000, now - 3600_000);
    await h.store.beginEvidence(beginInput('case-active-0001', { started_at: now - 1000 }));
    await fs
      .mkdir(path.join(h.evidenceDir, '.trash', 'leftover-1'), { recursive: true })
      .catch(() => undefined);
    await fs
      .writeFile(path.join(h.evidenceDir, '.trash', 'leftover-1', 'x.bin'), 'junk')
      .catch(() => undefined);

    const res = await h.store.cleanup({ now_ms: now, now_wall_ms: now, active_case_ids: [] });
    expect(res.removed_cases).toBe(1);
    expect(res.freed_bytes).toBeGreaterThan(0);
    expect(res.skipped_active).toBe(1);
    expect(await exists(path.join(h.evidenceDir, 'case-old-0001'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, 'case-new-0001', 'report.json'))).toBe(true);
    expect(await exists(path.join(h.evidenceDir, 'case-active-0001', 'run.json'))).toBe(true);
    expect((await fs.readdir(path.join(h.evidenceDir, '.trash'))).length).toBe(0);
    expect([...h.store.activeCaseIds]).toEqual(['case-active-0001']);

    // 活动 case（内存 activeCaseIds 或 active_case_ids 入参）永不删除。
    const future = now + 2 * DAY;
    const protectedRes = await h.store.cleanup({
      now_ms: future,
      now_wall_ms: future,
      active_case_ids: ['case-new-0001'],
    });
    expect(protectedRes.removed_cases).toBe(0);
    expect(protectedRes.skipped_active).toBe(2);
    expect(await exists(path.join(h.evidenceDir, 'case-new-0001', 'report.json'))).toBe(true);

    // protected_uris 指向证据 URI 时同样保护整个 case。
    const uriProtected = await h.store.cleanup({
      now_ms: future,
      now_wall_ms: future,
      active_case_ids: [],
      protected_uris: ['automation://evidence/case-new-0001/report.json'],
    });
    expect(uriProtected.removed_cases).toBe(0);
    expect(uriProtected.skipped_active).toBe(2);
    expect(await exists(path.join(h.evidenceDir, 'case-new-0001', 'report.json'))).toBe(true);

    // 取消保护后按保留期清理；仍活动的 case-active-0001 保留。
    const res4 = await h.store.cleanup({ now_ms: future, now_wall_ms: future, active_case_ids: [] });
    expect(res4.removed_cases).toBe(1);
    expect(res4.skipped_active).toBe(1);
    expect(await exists(path.join(h.evidenceDir, 'case-new-0001'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, 'case-active-0001', 'run.json'))).toBe(true);
  });

  it('uses report.finished_at / incomplete.finished_at / run.started_at for retention timestamps', async () => {
    const now = BASE_NOW;
    const h = await createHarness({ now, retention_days: 1, max_total_mb: 100 });
    await finalizeCaseAt(h, 'case-aborted-0001', now - 5 * DAY, now - 5 * DAY);
    await h.store
      .beginEvidence(beginInput('case-aborted-0001', { started_at: now - 5 * DAY }))
      .catch(() => undefined);
    // 上面 begin 因目录存在而失败；直接以旧 started_at 构造一个已中止的旧不完整目录。
    const abortedId = 'case-aborted-0002';
    await h.store.beginEvidence(beginInput(abortedId, { started_at: now - 5 * DAY }));
    await h.store.abortEvidence({
      case_id: abortedId,
      reason_code: 'CANCELLED',
      error: { code: 'CANCELLED', message: '已取消', retryable: false },
      finished_at: now - 2 * DAY,
    });
    const freshAborted = 'case-fresh-0001';
    await h.store.beginEvidence(beginInput(freshAborted, { started_at: now - 1000 }));
    await h.store.abortEvidence({
      case_id: freshAborted,
      reason_code: 'CANCELLED',
      error: { code: 'CANCELLED', message: '已取消', retryable: false },
      finished_at: now - 1000,
    });

    const res = await h.store.cleanup({ now_ms: now, now_wall_ms: now, active_case_ids: [] });
    // case-aborted-0001 完成于 now-5d 已过期；case-aborted-0002 以 incomplete.finished_at=now-2d 判定过期。
    expect(res.removed_cases).toBe(2);
    expect(await exists(path.join(h.evidenceDir, 'case-aborted-0001'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, abortedId))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, freshAborted, 'incomplete.json'))).toBe(true);
  });

  it('removes stale incomplete directories after a restart, but keeps fresh ones', async () => {
    const now = BASE_NOW;
    const h = await createHarness({ now, retention_days: 1, max_total_mb: 100 });
    await h.store.beginEvidence(beginInput('case-crash-old-0001', { started_at: now - 2 * DAY }));
    await h.store.beginEvidence(beginInput('case-fresh-open-0001', { started_at: now - 1000 }));
    await h.store.dispose();
    const store2 = new FsArtifactStore({ clock: h.clock });
    await store2.init({
      evidence_root: h.evidenceDir,
      data_dir: h.dataDir,
      max_total_mb: 100,
      retention_days: 1,
      max_run_bytes: 1024 * 1024,
      now_wall_ms: now,
      clock: h.clock,
    });
    // 重启后无内存活跃写入器：旧目录按 run.started_at 判定过期，新目录保留。
    const res = await store2.cleanup({ now_ms: now, now_wall_ms: now, active_case_ids: [] });
    expect(res.removed_cases).toBe(1);
    expect(res.skipped_active).toBe(0);
    expect(await exists(path.join(h.evidenceDir, 'case-crash-old-0001'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, 'case-fresh-open-0001', 'run.json'))).toBe(true);
  });

  it('evicts the oldest non-active cases by total capacity (max_total_mb)', async () => {
    const now = BASE_NOW;
    const h = await createHarness({ now, retention_days: 3650, max_total_mb: 100 });
    await finalizeCaseAt(h, 'case-cap-0001', now - 5000, now - 4000);
    await finalizeCaseAt(h, 'case-cap-0002', now - 3000, now - 2000);
    await finalizeCaseAt(h, 'case-cap-0003', now - 1000, now);
    const ids = ['case-cap-0001', 'case-cap-0002', 'case-cap-0003'];
    const sizes: number[] = [];
    for (const id of ids) sizes.push(await dirSize(path.join(h.evidenceDir, id)));
    const size0 = sizes[0] ?? 0;
    const size1 = sizes[1] ?? 0;
    const size2 = sizes[2] ?? 0;
    const capBytes = size1 + size2 + 60; // 仅够两个最新 case
    expect(capBytes).toBeLessThan(size0 + size1 + size2);
    await h.store.dispose();
    const store2 = new FsArtifactStore({ clock: h.clock });
    await store2.init({
      evidence_root: h.evidenceDir,
      data_dir: h.dataDir,
      max_total_mb: capBytes / (1024 * 1024),
      retention_days: 3650,
      max_run_bytes: 1024 * 1024,
      now_wall_ms: now,
      clock: h.clock,
    });
    const res = await store2.cleanup({ now_ms: now, now_wall_ms: now, active_case_ids: [] });
    expect(res.removed_cases).toBe(1);
    expect(res.freed_bytes).toBe(size0);
    expect(await exists(path.join(h.evidenceDir, 'case-cap-0001'))).toBe(false);
    expect(await exists(path.join(h.evidenceDir, 'case-cap-0002', 'report.json'))).toBe(true);
    expect(await exists(path.join(h.evidenceDir, 'case-cap-0003', 'report.json'))).toBe(true);

    // 再清理一次不应继续误删仍在容量内的 case。
    const res2 = await store2.cleanup({ now_ms: now, now_wall_ms: now, active_case_ids: [] });
    expect(res2.removed_cases).toBe(0);
    expect(await exists(path.join(h.evidenceDir, 'case-cap-0002', 'report.json'))).toBe(true);
    expect(await exists(path.join(h.evidenceDir, 'case-cap-0003', 'report.json'))).toBe(true);
  });

  it('dispose is idempotent, clears active cache/active set, and never deletes unfinished evidence', async () => {
    const h = await createHarness();
    const frame = await h.store.putSafe({
      scope: 'frame',
      media_type: 'image/jpeg',
      bytes: bytesOf(40, 1),
      name: 'f.jpg',
      target_key: 't1',
      epoch: 'e1',
      seq: 1,
    });
    const caseId = 'case-dispose-0001';
    await h.store.beginEvidence(beginInput(caseId));
    await h.store.putSafe({
      scope: 'evidence',
      case_id: caseId,
      name: 'steps/a.jpg',
      media_type: 'image/jpeg',
      bytes: bytesOf(10, 1),
    });
    const activeRoot = path.join(h.dataDir, 'automation', 'active');
    expect((await listFiles(activeRoot)).length).toBe(1);
    await h.store.dispose();
    await h.store.dispose();
    expect([...h.store.activeCaseIds]).toEqual([]);
    expect(await exists(activeRoot)).toBe(false);
    expect((await captureError(h.store.read(frame.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect(await h.store.stat(frame.uri)).toBeNull();

    const caseDir = path.join(h.evidenceDir, caseId);
    expect(await exists(path.join(caseDir, 'run.json'))).toBe(true);
    expect(await exists(path.join(caseDir, 'steps', 'a.jpg'))).toBe(true);
    expect(await exists(path.join(caseDir, 'incomplete.json'))).toBe(false);
    expect(await exists(path.join(caseDir, 'report.json'))).toBe(false);
    expect((await h.store.verifyCase(caseId)).ok).toBe(false);
    const readCase = await captureError(h.store.readCase(caseId));
    expect(readCase.safe.code).toBe('EVIDENCE_NOT_FOUND');
    expect(readCase.safe.details?.['reason']).toBe('incomplete');

    // 重新 init 后可用，活动根重建为空，旧活动 URI 不再命中。
    await h.store.init({ ...h.initCtx, data_dir: h.dataDir, evidence_root: h.evidenceDir });
    expect(await exists(activeRoot)).toBe(true);
    expect((await listFiles(activeRoot)).length).toBe(0);
    expect((await captureError(h.store.read(frame.uri))).safe.code).toBe('ARTIFACT_NOT_FOUND');
    expect(await exists(path.join(caseDir, 'steps', 'a.jpg'))).toBe(true);
  });
});
