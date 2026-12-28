import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { PLUGIN_VERSION } from '../../contracts/constants.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { AutomationError, isAutomationError } from '../../contracts/errors.js';
import type { ErrorCode, SafeDetail } from '../../contracts/errors.js';
import type {
  ActionOverlay,
  ArtifactUri,
  CaseId,
  EvidenceArtifactRecord,
  EvidenceManifest,
  EvidencePolicy,
  EvidenceReport,
  FailureContext,
  RedactionMeta,
} from '../../contracts/types.js';
import type {
  AbortEvidenceInput,
  ArtifactMeta,
  ArtifactPort,
  BeginEvidenceInput,
  FinalizeEvidenceInput,
  PutSafeRequest,
  ReadCaseEvidence,
  StoredArtifact,
} from '../../ports/artifact.js';
import type { Clock, LogFields, LoggerPort } from '../../ports/core.js';
import { parseActionOverlay } from '../../core/action-overlay.js';

/* -------------------------------------------------------------------------- */
/* Constants and pure validation helpers                                      */
/* -------------------------------------------------------------------------- */

const URI_SCHEME = 'automation://';
const EVIDENCE_URI_PREFIX = `${URI_SCHEME}evidence/`;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEQ_RE = /^[1-9][0-9]{0,15}$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const OS_METADATA = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const RESERVED_EVIDENCE_FILES = new Set(['report.json', 'manifest.json', 'incomplete.json', 'run.json']);
const MAX_REL_PATH_LEN = 512;
const MAX_REL_DEPTH = 8;
const MAX_JSON_DOC_BYTES = 32 * 1024 * 1024;
const MAX_ACTION_CHAIN = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ACTIVE_GLOBAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_ACTIVE_PER_TARGET_BYTES = 16 * 1024 * 1024;
const DEFAULT_ACTIVE_TTL_MS = 5 * 60 * 1000;

type MismatchReason =
  | 'missing'
  | 'size_mismatch'
  | 'sha256_mismatch'
  | 'unexpected_file'
  | 'invalid_path'
  | 'section_mismatch'
  | 'unparseable';

interface Mismatch {
  path: string;
  reason: MismatchReason;
}

type Phase = 'before' | 'after' | 'failure';
type StepStatus = 'passed' | 'failed' | 'not_run' | 'cancelled';

type ParsedUri =
  | {
      kind: 'frame';
      uri: string;
      target_key: string;
      epoch: string;
      seq: number;
      relPath: string;
    }
  | {
      kind: 'tree';
      uri: string;
      target_key: string;
      epoch: string;
      seq: number;
      relPath: string;
    }
  | {
      kind: 'preview';
      uri: string;
      target_key: string;
      epoch: string | undefined;
      seq: number | undefined;
      id: string;
      relPath: string;
    }
  | { kind: 'evidence-package'; uri: string; case_id: string }
  | { kind: 'evidence-file'; uri: string; case_id: string; path: string };

type ActiveParsed = Extract<ParsedUri, { kind: 'frame' | 'tree' | 'preview' }>;

type ResolveFailure = 'invalid_path' | 'missing' | 'symlink' | 'not_file' | 'outside_root';
type ResolveResult = { ok: true; fullPath: string; stat: Stats } | { ok: false; reason: ResolveFailure };
type JsonReadResult =
  { ok: true; value: unknown; bytes: Uint8Array } | { ok: false; missing: boolean; badJson: boolean };

interface ParsedPolicy {
  valid: boolean;
  value: EvidencePolicy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hashSha256(data: Uint8Array | string): string {
  return `sha256:${sha256Hex(data)}`;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function encodeUtf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

function decodeUtf8Strict(bytes: Uint8Array): string {
  return UTF8_FATAL_DECODER.decode(bytes);
}

function serializeJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  return `${text ?? 'null'}\n`;
}

function isReservedDeviceName(segment: string): boolean {
  // Windows 设备名对带扩展名的形式同样保留：以第一个点之前的基名比较。
  const base = (segment.split('.')[0] ?? '').replace(/[ .]+$/u, '');
  return RESERVED_DEVICE_RE.test(base);
}

function isValidId(raw: unknown): boolean {
  return typeof raw === 'string' && ID_RE.test(raw) && !isReservedDeviceName(raw);
}

function sanitizeId(raw: unknown, fallback: string): string {
  // 合法标识原样使用；含路径分隔符/穿越/保留名等不安全字符时取 sha256 摘要，绝不“清洗后拼接”。
  if (typeof raw === 'string' && isValidId(raw)) return raw;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = typeof raw === 'string' ? raw : String(raw);
  return `h${sha256Hex(text).slice(0, 32)}`;
}

function validateRelativePath(rel: unknown): string[] | null {
  if (typeof rel !== 'string') return null;
  if (rel.length === 0 || rel.length > MAX_REL_PATH_LEN) return null;
  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':')) return null;
  if (rel.startsWith('/') || rel.endsWith('/')) return null;
  if (/[\u0000-\u001f\u007f]/.test(rel)) return null;
  const segments = rel.split('/');
  if (segments.length === 0 || segments.length > MAX_REL_DEPTH) return null;
  for (const seg of segments) {
    if (!SEG_RE.test(seg)) return null;
    if (seg === '.' || seg === '..') return null;
    if (seg.endsWith('.')) return null;
    if (isReservedDeviceName(seg)) return null;
    const lower = seg.toLowerCase();
    // 原始/旧命名永不作为证据文件名，含 .raw/.parsed 一律拒绝。
    if (lower.includes('.raw') || lower.includes('.parsed')) return null;
    // 已知 OS 元数据不作为证据文件、不能被清单列出。
    if (OS_METADATA.has(lower)) return null;
  }
  return segments;
}

function parseArtifactUri(uri: unknown): ParsedUri | null {
  if (typeof uri !== 'string') return null;
  if (uri.length < URI_SCHEME.length + 2 || uri.length > 2048) return null;
  if (!uri.startsWith(URI_SCHEME)) return null;
  const rest = uri.slice(URI_SCHEME.length);
  if (rest.length === 0) return null;
  // 冻结语法：不允许 query/fragment/百分号编码/反斜杠/空白/控制字符；WHATWG URL 归一化一律不用。
  if (rest.includes('?') || rest.includes('#') || rest.includes('%') || rest.includes('\\')) return null;
  if (/[\u0000-\u0020\u007f]/.test(rest)) return null;
  const parts = rest.split('/');
  if (parts.some((part) => part.length === 0)) return null;
  const ns = parts[0];
  if (ns === 'frames') {
    if (parts.length !== 4) return null;
    const target = parts[1];
    const epoch = parts[2];
    const file = parts[3];
    if (target === undefined || epoch === undefined || file === undefined) return null;
    if (!isValidId(target) || !isValidId(epoch)) return null;
    const match = /^([1-9][0-9]{0,15})\.(jpg|png)$/.exec(file);
    if (!match) return null;
    const seq = Number(match[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    return {
      kind: 'frame',
      uri,
      target_key: target,
      epoch,
      seq,
      relPath: `frames/${target}/${epoch}/${file}`,
    };
  }
  if (ns === 'trees') {
    if (parts.length !== 4) return null;
    const target = parts[1];
    const epoch = parts[2];
    const file = parts[3];
    if (target === undefined || epoch === undefined || file === undefined) return null;
    if (!isValidId(target) || !isValidId(epoch)) return null;
    const match = /^([1-9][0-9]{0,15})\.safe\.json$/.exec(file);
    if (!match) return null;
    const seq = Number(match[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    return {
      kind: 'tree',
      uri,
      target_key: target,
      epoch,
      seq,
      relPath: `trees/${target}/${epoch}/${file}`,
    };
  }
  if (ns === 'previews') {
    // 同时接受 data-design 的 target/epoch/id.thumb.jpg 与本实现无 epoch 时的 target/id.thumb.jpg。
    let target: string | undefined;
    let epoch: string | undefined;
    let file: string | undefined;
    if (parts.length === 3) {
      target = parts[1];
      file = parts[2];
    } else if (parts.length === 4) {
      target = parts[1];
      epoch = parts[2];
      file = parts[3];
      if (!isValidId(epoch)) return null;
    } else {
      return null;
    }
    if (target === undefined || file === undefined || !isValidId(target)) return null;
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(?:thumb\.)?(jpg|png)$/.exec(file);
    if (!match) return null;
    const id = match[1];
    if (id === undefined || isReservedDeviceName(id)) return null;
    const numeric = SEQ_RE.test(id);
    if (numeric && !Number.isSafeInteger(Number(id))) return null;
    const seq = numeric ? Number(id) : undefined;
    const relPath =
      epoch !== undefined ? `previews/${target}/${epoch}/${file}` : `previews/${target}/${file}`;
    return { kind: 'preview', uri, target_key: target, epoch, seq, id, relPath };
  }
  if (ns === 'evidence') {
    if (parts.length < 2) return null;
    const caseId = parts[1];
    if (caseId === undefined || !isValidId(caseId)) return null;
    if (parts.length === 2) return { kind: 'evidence-package', uri, case_id: caseId };
    const relPath = parts.slice(2).join('/');
    if (!validateRelativePath(relPath)) return null;
    return { kind: 'evidence-file', uri, case_id: caseId, path: relPath };
  }
  return null;
}

function evidencePackageUri(caseId: string): string {
  return `${EVIDENCE_URI_PREFIX}${caseId}`;
}

function evidenceFileUri(caseId: string, relPath: string): string {
  return `${EVIDENCE_URI_PREFIX}${caseId}/${relPath}`;
}

function metaKindForPath(relPath: string): ArtifactMeta['kind'] {
  if (relPath === 'report.json') return 'report';
  if (relPath === 'summary.md') return 'summary';
  if (relPath === 'manifest.json') return 'manifest';
  if (relPath === 'health.json') return 'health';
  if (relPath === 'run.json') return 'run';
  if (relPath === 'incomplete.json') return 'incomplete';
  if (relPath === 'metrics.jsonl') return 'metrics';
  if (relPath === 'failure/context.json') return 'context';
  if (relPath.endsWith('.safe.json')) return 'tree';
  if (/\.(?:jpe?g|png|webp)$/i.test(relPath)) return 'frame';
  if (relPath.startsWith('previews/')) return 'preview';
  return 'context';
}

function metaKindForEvidence(recordKind: string, relPath: string): ArtifactMeta['kind'] {
  const kind = recordKind.toLowerCase();
  switch (kind) {
    case 'run':
    case 'run_marker':
      return 'run';
    case 'report':
      return 'report';
    case 'summary':
      return 'summary';
    case 'manifest':
      return 'manifest';
    case 'metrics':
      return 'metrics';
    case 'health':
      return 'health';
    case 'incomplete':
      return 'incomplete';
    case 'failure_context':
    case 'context':
      return 'context';
    case 'safe_tree':
    case 'tree':
      return 'tree';
    case 'preview':
      return 'preview';
    case 'frame':
    case 'screenshot':
    case 'step_screenshot':
    case 'failure_image':
    case 'frame_image':
      return 'frame';
    default:
      if (kind.includes('screenshot') || kind.includes('image')) return 'frame';
      if (kind.includes('tree')) return 'tree';
      return metaKindForPath(relPath);
  }
}

function recordKindForAttachment(
  relPath: string,
  mediaType: string,
  hint: ArtifactMeta['kind'] | undefined,
): string {
  if (hint !== undefined) {
    switch (hint) {
      case 'frame':
        return 'screenshot';
      case 'tree':
        return 'safe_tree';
      case 'context':
        return relPath === 'failure/context.json' ? 'failure_context' : 'context';
      default:
        return hint;
    }
  }
  if (relPath === 'run.json') return 'run_marker';
  if (relPath === 'report.json') return 'report';
  if (relPath === 'summary.md') return 'summary';
  if (relPath === 'health.json') return 'health';
  if (relPath === 'metrics.jsonl') return 'metrics';
  if (relPath === 'incomplete.json') return 'incomplete';
  if (relPath === 'failure/context.json') return 'failure_context';
  if (relPath.startsWith('trees/') || relPath.endsWith('.safe.json')) return 'safe_tree';
  if (relPath.startsWith('steps/') || relPath.startsWith('failure/') || mediaType.startsWith('image/'))
    return 'screenshot';
  if (relPath.startsWith('previews/')) return 'preview';
  return 'artifact';
}

function mimeForPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'application/x-ndjson';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function validateMediaType(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AutomationError('INVALID_ARGUMENT', '产物 media_type 无效', {
      retryable: false,
      details: { reason: 'invalid_media_type' },
    });
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 160 ||
    trimmed !== value ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new AutomationError('INVALID_ARGUMENT', '产物 media_type 无效', {
      retryable: false,
      details: { reason: 'invalid_media_type' },
    });
  }
  return trimmed;
}

function parseEvidencePolicy(value: unknown): ParsedPolicy | null {
  if (!isRecord(value)) return null;
  const screenshots = value.screenshots;
  const structures = value.structures;
  const metrics = value.metrics;
  const modeOk = (m: unknown): m is EvidencePolicy['screenshots'] =>
    m === 'on_failure' || m === 'each_step' || m === 'none';
  if (!modeOk(screenshots) || !modeOk(structures) || typeof metrics !== 'boolean') return null;
  const policy: EvidencePolicy = { screenshots, structures, metrics };
  return { valid: true, value: policy };
}

function isRedactionMeta(value: unknown): value is RedactionMeta {
  return isRecord(value) && value.applied === true;
}

function requireRedaction(value: unknown, stage: string): RedactionMeta {
  if (!isRedactionMeta(value)) {
    // fail-closed：缺少 applied:true 的脱敏元数据时拒绝把内容称为安全证据。
    throw new AutomationError('REDACTION_FAILED', '脱敏元数据无效', {
      retryable: false,
      details: { reason: 'redaction_meta_invalid', stage },
    });
  }
  return value;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrInside(parent: string, child: string): boolean {
  return path.relative(parent, child) === '' || isInside(parent, child);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function isFilesystemRoot(abs: string): boolean {
  return path.dirname(abs) === abs;
}

function parseJsonBytes(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    const text = decodeUtf8Strict(bytes);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    // 任何解析/解码错误都必须转成结构化的完整性结论，绝不把原始错误文本外泄。
    return { ok: false };
  }
}

/* -------------------------------------------------------------------------- */
/* Filesystem helpers                                                         */
/* -------------------------------------------------------------------------- */

async function realPathLoose(abs: string): Promise<string | null> {
  let current = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      if (tail.length === 0) return real;
      return path.join(real, ...tail.reverse());
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function existsNoFollow(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function fsyncDirBestEffort(dir: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch {
    // Windows 不允许对目录 fsync；按设计仅记录降级，不回滚已发布文件。
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不改变写入结论。
      }
    }
  }
}

/**
 * 同目录临时文件（.tmp-<uuid>）→ write → （可选）fsync → rename。临时文件带 0600；
 * 失败时清理本次临时文件，目标文件保持先前状态。活跃帧/预览缓存属于可重建
 * 的临时产物，跳过 fsync 避免阻塞全局写队列；证据文件仍使用默认持久化路径。
 */
async function atomicWriteFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
  opts: { durable?: boolean } = {},
): Promise<void> {
  const durable = opts.durable !== false;
  const target = path.join(dir, fileName);
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmp, 'wx', 0o600);
    await handle.writeFile(bytes);
    if (durable) await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await fs.rename(tmp, target);
    } catch (firstError) {
      const code = errnoCode(firstError);
      // Windows 上目标存在时替换 rename 偶尔返回 EPERM/EACCES；先确认目标是普通文件再 unlink 后重试。
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        let targetStat: Stats | null = null;
        try {
          targetStat = await fs.lstat(target);
        } catch {
          targetStat = null;
        }
        if (targetStat !== null && targetStat.isFile() && !targetStat.isSymbolicLink()) {
          try {
            await fs.unlink(target);
            await fs.rename(tmp, target);
          } catch {
            throw firstError;
          }
        } else {
          throw firstError;
        }
      } else {
        throw firstError;
      }
    }
    if (durable) await fsyncDirBestEffort(dir);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // 已失败路径上的关闭错误忽略。
      }
    }
    try {
      await fs.unlink(tmp);
    } catch {
      // 临时文件可能已 rename 或从未创建；清理失败不覆盖原始错误。
    }
    throw error;
  }
}

async function resolveFileNoSymlinks(rootDir: string, relPath: unknown): Promise<ResolveResult> {
  const segments = validateRelativePath(relPath);
  if (segments === null) return { ok: false, reason: 'invalid_path' };
  let current = rootDir;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) return { ok: false, reason: 'invalid_path' };
    current = path.join(current, segment);
    let stat: Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      // 缺失与不可访问分别结论：缺失可作为 missing；其他一律拒绝，绝不跟随重定向。
      return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'invalid_path' };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    const last = index === segments.length - 1;
    if (last) {
      if (!stat.isFile()) return { ok: false, reason: 'not_file' };
      let real: string;
      try {
        real = await fs.realpath(current);
      } catch {
        return { ok: false, reason: 'invalid_path' };
      }
      if (!isInside(rootDir, real)) return { ok: false, reason: 'outside_root' };
      if (process.platform === 'win32' ? real.toLowerCase() !== current.toLowerCase() : real !== current) {
        // 真实路径与逐段 lstat 的路径不一致（junction/大小写别名等）一律拒绝。
        return { ok: false, reason: 'invalid_path' };
      }
      return { ok: true, fullPath: current, stat };
    }
    if (!stat.isDirectory()) return { ok: false, reason: 'invalid_path' };
  }
  return { ok: false, reason: 'invalid_path' };
}

async function readJsonUnderCase(caseDir: string, relPath: string): Promise<JsonReadResult> {
  const resolved = await resolveFileNoSymlinks(caseDir, relPath);
  if (!resolved.ok) {
    return { ok: false, missing: resolved.reason === 'missing', badJson: false };
  }
  try {
    if (resolved.stat.size > MAX_JSON_DOC_BYTES) return { ok: false, missing: false, badJson: true };
    const bytes = asUint8ArrayView(await fs.readFile(resolved.fullPath));
    const parsed = parseJsonBytes(bytes);
    if (!parsed.ok) return { ok: false, missing: false, badJson: true };
    return { ok: true, value: parsed.value, bytes };
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { ok: false, missing: true, badJson: false };
    return { ok: false, missing: false, badJson: true };
  }
}

interface WalkEntry {
  rel: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
}

/** 无符号链接递归遍历；不跟随任何链接/重解析点。 */
async function walkTreeNoFollow(rootDir: string): Promise<WalkEntry[]> {
  const out: WalkEntry[] = [];
  async function visit(dir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      let stat: Stats;
      try {
        stat = await fs.lstat(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        out.push({ rel, kind: 'symlink', size: 0 });
      } else if (stat.isDirectory()) {
        out.push({ rel, kind: 'dir', size: 0 });
        await visit(full, rel);
      } else if (stat.isFile()) {
        out.push({ rel, kind: 'file', size: stat.size });
      } else {
        out.push({ rel, kind: 'other', size: 0 });
      }
    }
  }
  await visit(rootDir, '');
  return out;
}

async function directorySizeNoFollow(dir: string): Promise<number> {
  const entries = await walkTreeNoFollow(dir);
  let total = 0;
  for (const entry of entries) {
    if (entry.kind === 'file') total += entry.size;
  }
  return total;
}

/* -------------------------------------------------------------------------- */
/* Internal records                                                           */
/* -------------------------------------------------------------------------- */

interface ActiveEntry {
  uri: string;
  meta: ArtifactMeta;
  relPath: string;
  internalPath: string;
  targetKey: string;
  pinned: boolean;
  createdAtMs: number;
  lastAccessMs: number;
  expiresAtMs: number;
  sliding: boolean;
}

interface AttachmentRecord {
  path: string;
  uri: string;
  kind: string;
  mime: string;
  bytes: number;
  sha256: string;
  stale: boolean;
  metaKind: ArtifactMeta['kind'];
  created_at_ms: number;
  step?: number;
  phase?: Phase;
  tree_hash?: string;
  action_overlay?: ActionOverlay;
}

interface EvidenceCaseState {
  case_id: CaseId;
  caseDir: string;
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
  phase: 'open' | 'finalizing' | 'finalized' | 'aborted';
  attachments: Map<string, AttachmentRecord>;
  budgetBytes: number;
  finalizedReport?: EvidenceReport;
  finalizedManifest?: EvidenceManifest;
}

interface CaseDirInfo {
  case_id: string;
  dir: string;
  size: number;
  ts: number;
  protected: boolean;
}

export interface FsArtifactStoreOptions {
  clock?: Clock;
  logger?: LoggerPort;
  data_dir?: string;
  /** 可选缓存上限覆盖（测试/嵌入式场景）；缺省遵循文档的 64 MiB / 16 MiB / 5 min。 */
  active_cache?: {
    global_bytes?: number;
    per_target_bytes?: number;
    ttl_ms?: number;
  };
}

/* -------------------------------------------------------------------------- */
/* FsArtifactStore                                                            */
/* -------------------------------------------------------------------------- */

export class FsArtifactStore implements ArtifactPort {
  private readonly ctorClock: Clock | undefined;
  private readonly ctorLogger: LoggerPort | undefined;
  private readonly ctorDataDir: string | undefined;
  private readonly activeGlobalCap: number;
  private readonly activePerTargetCap: number;
  private readonly activeTtlMs: number;

  private clock: Clock | undefined;
  private logger: LoggerPort | undefined;

  private initialized = false;
  private dataDirReal: string | null = null;
  private activeRootReal: string | null = null;
  private evidenceRootReal: string | null = null;
  private maxTotalBytes = 0;
  private retentionMs = 0;
  private maxRunBytes = 0;
  private wallBaseMs = 0;
  private monoBaseMs = 0;

  private readonly activeEntries = new Map<string, ActiveEntry>();
  private readonly activeCases = new Set<CaseId>();
  private readonly cases = new Map<CaseId, EvidenceCaseState>();
  private activeAutoSeq = 0;

  private mutationTail: Promise<void> = Promise.resolve();

  constructor(opts: FsArtifactStoreOptions = {}) {
    this.ctorClock = opts.clock;
    this.ctorLogger = opts.logger;
    this.ctorDataDir = opts.data_dir;
    this.logger = opts.logger;
    const cache = isRecord(opts.active_cache) ? opts.active_cache : {};
    const positive = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
    this.activeGlobalCap = positive(cache['global_bytes'], DEFAULT_ACTIVE_GLOBAL_BYTES);
    this.activePerTargetCap = positive(cache['per_target_bytes'], DEFAULT_ACTIVE_PER_TARGET_BYTES);
    this.activeTtlMs = positive(cache['ttl_ms'], DEFAULT_ACTIVE_TTL_MS);
  }

  /* ----------------------------- public getters --------------------------- */

  get activeCaseIds(): ReadonlySet<CaseId> {
    return new Set(this.activeCases);
  }

  get evidenceRoot(): string | null {
    return this.evidenceRootReal;
  }

  /* ------------------------------- utilities ------------------------------ */

  private log(level: 'debug' | 'info' | 'warn' | 'error', event: string, fields: LogFields): void {
    try {
      this.logger?.log(level, event, fields);
    } catch {
      // 日志端口异常不能影响存储主流程。
    }
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    // 串行化所有变更操作：注册/淘汰/收尾/清理在进程内互斥，避免竞态撕裂证据。
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private wallNow(): number {
    if (this.clock !== undefined) return this.clock.wall_now_ms();
    if (this.wallBaseMs > 0) return Math.floor(this.wallBaseMs + (performance.now() - this.monoBaseMs));
    return 0;
  }

  private artifactNotFound(reason: string): AutomationError {
    return new AutomationError('ARTIFACT_NOT_FOUND', '产物不存在或已过期', {
      retryable: false,
      details: { reason },
    });
  }

  private rejectInvalidUri(): AutomationError {
    // 错误最小化：只记 reason 枚举，不回显 URI/路径。
    this.log('warn', 'artifact.rejected', { reason: 'invalid_uri' });
    return this.artifactNotFound('invalid_uri');
  }

  private evidenceNotFound(reason: string): AutomationError {
    return new AutomationError('EVIDENCE_NOT_FOUND', '证据不存在或不可用', {
      retryable: false,
      details: { reason },
    });
  }

  private integrityFailed(caseId: string, mismatches: readonly Mismatch[]): AutomationError {
    const details: Record<string, SafeDetail> = {
      case_id: caseId,
      mismatches: mismatches.slice(0, 200).map((m) => ({ path: m.path.slice(0, 256), reason: m.reason })),
    };
    return new AutomationError('EVIDENCE_INTEGRITY_FAILED', '证据完整性校验失败', {
      retryable: false,
      details,
    });
  }

  private invalidArgument(
    message: string,
    reason: string,
    extra?: Record<string, SafeDetail>,
  ): AutomationError {
    return new AutomationError('INVALID_ARGUMENT', message, {
      retryable: false,
      details: extra !== undefined ? { reason, ...extra } : { reason },
    });
  }

  private resourceLimit(
    message: string,
    reason: string,
    extra?: Record<string, SafeDetail>,
  ): AutomationError {
    return new AutomationError('RESOURCE_LIMIT', message, {
      details: extra !== undefined ? { reason, ...extra } : { reason },
    });
  }

  private wrapFsError(error: unknown, code: ErrorCode, message: string, reason: string): AutomationError {
    if (isAutomationError(error)) return error;
    const cause = errnoCode(error) ?? (error instanceof Error ? error.name : typeof error);
    return new AutomationError(code, message, {
      retryable: false,
      details: { reason },
      cause_code: cause,
    });
  }

  /* --------------------------------- init --------------------------------- */

  async init(ctx: {
    evidence_root: string | null;
    data_dir: string;
    max_total_mb: number;
    retention_days: number;
    max_run_bytes: number;
    now_wall_ms: number;
    clock?: import('../../ports/core.js').Clock;
  }): Promise<void> {
    return this.withLock(() => this.initInternal(ctx));
  }

  private async initInternal(ctx: {
    evidence_root: string | null;
    data_dir: string;
    max_total_mb: number;
    retention_days: number;
    max_run_bytes: number;
    now_wall_ms: number;
    clock?: Clock;
  }): Promise<void> {
    if (!isRecord(ctx)) {
      throw new AutomationError('CONFIG_INVALID', 'ArtifactStore 初始化参数无效', {
        retryable: false,
        details: { reason: 'invalid_init_context' },
      });
    }
    const cfgError = (reason: string): AutomationError =>
      new AutomationError('CONFIG_INVALID', 'ArtifactStore 初始化配置无效', {
        retryable: false,
        details: { reason },
      });
    const maxTotalMb = ctx.max_total_mb;
    const retentionDays = ctx.retention_days;
    const maxRunBytesRaw = ctx.max_run_bytes;
    if (typeof maxTotalMb !== 'number' || !Number.isFinite(maxTotalMb) || maxTotalMb <= 0)
      throw cfgError('invalid_max_total_mb');
    if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays <= 0)
      throw cfgError('invalid_retention_days');
    if (typeof maxRunBytesRaw !== 'number' || !Number.isFinite(maxRunBytesRaw) || maxRunBytesRaw <= 0)
      throw cfgError('invalid_max_run_bytes');
    const clock = ctx.clock ?? this.ctorClock;
    const nowWallRaw = ctx.now_wall_ms;
    let wallBase: number;
    if (typeof nowWallRaw === 'number' && Number.isFinite(nowWallRaw)) wallBase = Math.trunc(nowWallRaw);
    else if (clock !== undefined) wallBase = clock.wall_now_ms();
    else throw cfgError('invalid_now_wall_ms');

    const dataDirRaw =
      typeof ctx.data_dir === 'string' && ctx.data_dir.length > 0 ? ctx.data_dir : this.ctorDataDir;
    if (
      typeof dataDirRaw !== 'string' ||
      dataDirRaw.trim().length === 0 ||
      dataDirRaw.includes('\0') ||
      !path.isAbsolute(dataDirRaw)
    ) {
      throw cfgError('data_dir_unavailable');
    }
    const dataAbs = path.resolve(dataDirRaw);
    try {
      await fs.mkdir(dataAbs, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new AutomationError('CONFIG_INVALID', '数据目录不可用', {
        retryable: false,
        details: { reason: 'data_dir_unavailable' },
        cause_code: errnoCode(error) ?? 'mkdir_failed',
      });
    }
    let dataReal: string;
    try {
      const stat = await fs.stat(dataAbs);
      if (!stat.isDirectory()) throw cfgError('data_dir_not_directory');
      dataReal = await fs.realpath(dataAbs);
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('CONFIG_INVALID', '数据目录不可用', {
        retryable: false,
        details: { reason: 'data_dir_unavailable' },
        cause_code: errnoCode(error) ?? 'realpath_failed',
      });
    }

    let evidenceReal: string | null = null;
    if (ctx.evidence_root !== null && ctx.evidence_root !== undefined) {
      evidenceReal = await this.prepareEvidenceRoot(ctx.evidence_root, dataReal);
    }

    // activeRoot 位于 data_dir/automation/active；先确认 automation 目录不是被替换的符号链接。
    const automationDir = path.join(dataReal, 'automation');
    try {
      let autoStat: Stats | null = null;
      try {
        autoStat = await fs.lstat(automationDir);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
      if (autoStat !== null && (autoStat.isSymbolicLink() || !autoStat.isDirectory())) {
        throw new AutomationError('CONFIG_INVALID', '数据目录结构不安全', {
          retryable: false,
          details: { reason: 'data_dir_unsafe' },
        });
      }
      await fs.mkdir(automationDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('INTERNAL_ERROR', '活动产物目录不可用', {
        retryable: false,
        details: { reason: 'active_root_unavailable' },
        cause_code: errnoCode(error) ?? 'mkdir_failed',
      });
    }
    const activeAbs = path.join(automationDir, 'active');
    try {
      // 启动清空并重建活动缓存目录；显式配置的 activeRoot 不保留上次进程内容。
      await fs.rm(activeAbs, { recursive: true, force: true });
      await fs.mkdir(activeAbs, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new AutomationError('INTERNAL_ERROR', '活动产物目录初始化失败', {
        retryable: false,
        details: { reason: 'active_root_unavailable' },
        cause_code: errnoCode(error) ?? 'init_failed',
      });
    }
    let activeReal: string;
    try {
      activeReal = await fs.realpath(activeAbs);
      if (!isInside(dataReal, activeReal)) {
        throw new AutomationError('CONFIG_INVALID', '数据目录结构不安全', {
          retryable: false,
          details: { reason: 'data_dir_unsafe' },
        });
      }
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw new AutomationError('INTERNAL_ERROR', '活动产物目录初始化失败', {
        retryable: false,
        details: { reason: 'active_root_unavailable' },
        cause_code: errnoCode(error) ?? 'realpath_failed',
      });
    }

    // 所有校验与目录准备成功后才提交内存状态，避免部分初始化污染旧状态。
    this.clock = clock;
    this.logger = this.ctorLogger;
    this.dataDirReal = dataReal;
    this.activeRootReal = activeReal;
    this.evidenceRootReal = evidenceReal;
    this.maxTotalBytes = Math.floor(maxTotalMb * 1024 * 1024);
    this.retentionMs = Math.floor(retentionDays * DAY_MS);
    this.maxRunBytes = Math.floor(maxRunBytesRaw);
    this.wallBaseMs = wallBase;
    this.monoBaseMs = performance.now();
    this.activeEntries.clear();
    this.activeCases.clear();
    this.cases.clear();
    this.activeAutoSeq = 0;
    this.initialized = true;
  }

  private async prepareEvidenceRoot(raw: unknown, dataReal: string): Promise<string> {
    const cfgError = (reason: string): AutomationError =>
      new AutomationError('CONFIG_INVALID', '证据根配置无效', {
        retryable: false,
        details: { reason },
      });
    if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0'))
      throw cfgError('invalid_evidence_root');
    if (!path.isAbsolute(raw)) throw cfgError('evidence_root_not_absolute');
    const rawSegments = raw.split(/[\\/]+/);
    if (rawSegments.includes('..')) throw cfgError('evidence_root_not_normalized');
    const abs = path.resolve(raw);
    if (isFilesystemRoot(abs)) throw cfgError('evidence_root_is_filesystem_root');
    if (pathsOverlap(abs, dataReal)) throw cfgError('evidence_root_conflicts_with_data_dir');
    const looseReal = await realPathLoose(abs);
    if (looseReal !== null && pathsOverlap(looseReal, dataReal))
      throw cfgError('evidence_root_conflicts_with_data_dir');

    let existing: Stats | null = null;
    try {
      existing = await fs.lstat(abs);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw cfgError('evidence_root_unavailable');
    }
    if (existing !== null && !existing.isSymbolicLink() && !existing.isDirectory())
      throw cfgError('evidence_root_not_directory');
    if (existing !== null && existing.isSymbolicLink()) {
      // 证据根本身经符号链接给出时仅在首次解析规范化一次；后续访问只用真实路径。
      let targetStat: Stats;
      try {
        targetStat = await fs.stat(abs);
      } catch {
        throw cfgError('evidence_root_unavailable');
      }
      if (!targetStat.isDirectory()) throw cfgError('evidence_root_not_directory');
    }
    if (existing === null) {
      try {
        // 不存在则递归创建（0700）；不创建任何默认 cwd 目录。
        await fs.mkdir(abs, { recursive: true, mode: 0o700 });
      } catch (error) {
        throw new AutomationError('CONFIG_INVALID', '证据根不可用', {
          retryable: false,
          details: { reason: 'evidence_root_unavailable' },
          cause_code: errnoCode(error) ?? 'mkdir_failed',
        });
      }
    }
    let real: string;
    try {
      real = await fs.realpath(abs);
      const stat = await fs.stat(real);
      if (!stat.isDirectory()) throw cfgError('evidence_root_not_directory');
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw cfgError('evidence_root_unavailable');
    }
    if (isFilesystemRoot(real) || pathsOverlap(real, dataReal))
      throw cfgError('evidence_root_conflicts_with_data_dir');
    return real;
  }

  /* ------------------------------ URI putSafe ----------------------------- */

  async putSafe(req: PutSafeRequest): Promise<StoredArtifact> {
    // 字节哈希移到全局写锁之外，避免大截图阻塞其它证据写；metrics.jsonl 为追加
    // 语义，最终哈希依赖锁内合并后的字节，仍由 putEvidenceInternal 在锁内计算。
    const precomputedSha =
      isRecord(req) &&
      req.bytes instanceof Uint8Array &&
      !(req.scope === 'evidence' && req.name === 'metrics.jsonl')
        ? hashSha256(req.bytes)
        : undefined;
    return this.withLock(() => this.putSafeInternal(req, precomputedSha));
  }

  private async putSafeInternal(
    req: PutSafeRequest,
    precomputedSha?: string,
  ): Promise<StoredArtifact> {
    if (!this.initialized || this.activeRootReal === null) {
      throw new AutomationError('INTERNAL_ERROR', 'ArtifactStore 尚未初始化', {
        retryable: false,
        details: { reason: 'not_initialized' },
      });
    }
    if (!isRecord(req)) throw this.invalidArgument('产物写入请求无效', 'invalid_request');
    if (!(req.bytes instanceof Uint8Array)) throw this.invalidArgument('产物字节无效', 'invalid_bytes');
    // The caller hands over a safe image/tree buffer and does not mutate it
    // while putSafe runs; keep a plain Uint8Array view instead of cloning every
    // artifact just for defensive normalization.
    const data = asUint8ArrayView(req.bytes);
    const mediaType = validateMediaType(req.media_type);
    if (req.scope === 'frame' || req.scope === 'preview' || req.scope === 'tree') {
      return this.putActiveInternal(req, req.scope, mediaType, data, precomputedSha);
    }
    if (req.scope === 'evidence') {
      return this.putEvidenceInternal(req, mediaType, data, precomputedSha);
    }
    throw this.invalidArgument('产物 scope 无效', 'invalid_scope');
  }

  private activePathFor(relPath: string): string {
    const root = this.activeRootReal;
    if (root === null)
      throw new AutomationError('INTERNAL_ERROR', '活动产物目录不可用', { retryable: false });
    const full = path.join(root, ...relPath.split('/'));
    if (!isInside(root, full)) {
      throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
        retryable: false,
        details: { reason: 'path_outside_root' },
      });
    }
    return full;
  }

  private async ensureParentDirsUnder(root: string, relSegments: readonly string[]): Promise<string> {
    let current = root;
    for (let index = 0; index < relSegments.length - 1; index += 1) {
      const segment = relSegments[index];
      if (segment === undefined)
        throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', { retryable: false });
      current = path.join(current, segment);
      if (!isInside(root, current)) {
        throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
          retryable: false,
          details: { reason: 'path_outside_root' },
        });
      }
      let stat: Stats | null = null;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
      if (stat !== null) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
            retryable: false,
            details: { reason: 'symlink_not_allowed' },
          });
        }
      } else {
        try {
          await fs.mkdir(current, { mode: 0o700 });
        } catch (error) {
          if (errnoCode(error) !== 'EEXIST') throw error;
        }
        const created = await fs.lstat(current);
        if (created.isSymbolicLink() || !created.isDirectory()) {
          throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
            retryable: false,
            details: { reason: 'symlink_not_allowed' },
          });
        }
      }
    }
    const last = relSegments[relSegments.length - 1];
    if (last === undefined)
      throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', { retryable: false });
    return path.join(current, last);
  }

  private async putActiveInternal(
    req: PutSafeRequest,
    kind: 'frame' | 'preview' | 'tree',
    mediaType: string,
    data: Uint8Array,
    precomputedSha?: string,
  ): Promise<StoredArtifact> {
    const targetKey = sanitizeId(req.target_key, 'unknown');
    let epoch: string | undefined;
    if (kind === 'frame' || kind === 'tree') epoch = sanitizeId(req.epoch, 'ep0');
    else if (typeof req.epoch === 'string' && req.epoch.length > 0) epoch = sanitizeId(req.epoch, 'ep0');

    const requestedSeq =
      typeof req.seq === 'number' && Number.isSafeInteger(req.seq) && req.seq >= 1 ? req.seq : undefined;

    let relPath: string;
    let uri: string;
    let seqForMeta: number | undefined;
    let previewId: string | undefined;

    if (kind === 'frame') {
      const ext = mediaType === 'image/png' ? 'png' : 'jpg';
      let seq = requestedSeq ?? 0;
      if (seq === 0) {
        do {
          this.activeAutoSeq += 1;
          seq = this.activeAutoSeq;
          relPath = `frames/${targetKey}/${epoch ?? 'ep0'}/${seq}.${ext}`;
          uri = `${URI_SCHEME}${relPath}`;
        } while (this.activeEntries.has(uri));
      } else {
        relPath = `frames/${targetKey}/${epoch ?? 'ep0'}/${seq}.${ext}`;
        uri = `${URI_SCHEME}${relPath}`;
      }
      seqForMeta = seq;
    } else if (kind === 'tree') {
      let seq = requestedSeq ?? 0;
      if (seq === 0) {
        do {
          this.activeAutoSeq += 1;
          seq = this.activeAutoSeq;
          relPath = `trees/${targetKey}/${epoch ?? 'ep0'}/${seq}.safe.json`;
          uri = `${URI_SCHEME}${relPath}`;
        } while (this.activeEntries.has(uri));
      } else {
        relPath = `trees/${targetKey}/${epoch ?? 'ep0'}/${seq}.safe.json`;
        uri = `${URI_SCHEME}${relPath}`;
      }
      seqForMeta = seq;
    } else {
      const ext = mediaType === 'image/png' ? 'png' : 'jpg';
      const epochPart = epoch !== undefined ? `${epoch}/` : '';
      if (requestedSeq !== undefined) {
        previewId = String(requestedSeq);
        relPath = `previews/${targetKey}/${epochPart}${previewId}.thumb.${ext}`;
        uri = `${URI_SCHEME}${relPath}`;
      } else {
        const fromName = this.previewIdFromName(req.name);
        if (fromName !== undefined) {
          previewId = fromName;
          relPath = `previews/${targetKey}/${epochPart}${previewId}.thumb.${ext}`;
          uri = `${URI_SCHEME}${relPath}`;
        } else {
          do {
            this.activeAutoSeq += 1;
            previewId = `p${this.activeAutoSeq}`;
            relPath = `previews/${targetKey}/${epochPart}${previewId}.thumb.${ext}`;
            uri = `${URI_SCHEME}${relPath}`;
          } while (this.activeEntries.has(uri));
        }
      }
      seqForMeta =
        requestedSeq !== undefined
          ? requestedSeq
          : previewId !== undefined && SEQ_RE.test(previewId) && Number.isSafeInteger(Number(previewId))
            ? Number(previewId)
            : undefined;
    }

    const parsedSelf = parseArtifactUri(uri);
    if (
      parsedSelf === null ||
      (parsedSelf.kind !== kind &&
        parsedSelf.kind !== 'frame' &&
        parsedSelf.kind !== 'tree' &&
        parsedSelf.kind !== 'preview')
    ) {
      throw new AutomationError('INTERNAL_ERROR', '活动产物 URI 生成失败', { retryable: false });
    }
    if (parsedSelf.relPath !== relPath) {
      throw new AutomationError('INTERNAL_ERROR', '活动产物 URI 生成失败', { retryable: false });
    }

    if (
      data.length > this.activePerTargetCap ||
      data.length > this.activeGlobalCap ||
      data.length > Number.MAX_SAFE_INTEGER
    ) {
      throw this.resourceLimit('活动产物超过缓存上限', 'active_cache_limit');
    }

    const root = this.activeRootReal;
    if (root === null)
      throw new AutomationError('INTERNAL_ERROR', '活动产物目录不可用', { retryable: false });
    let fullPath: string;
    try {
      fullPath = await this.ensureParentDirsUnder(root, relPath.split('/'));
      let existingFinal: Stats | null = null;
      try {
        existingFinal = await fs.lstat(fullPath);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
      if (existingFinal !== null && (existingFinal.isSymbolicLink() || !existingFinal.isFile())) {
        throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
          retryable: false,
          details: { reason: 'symlink_not_allowed' },
        });
      }
      // 活跃产物可由下一次采集重建，放弃 fsync 换低延迟；rename 仍保证文件
      // 不会以半写入状态出现。
      await atomicWriteFile(path.dirname(fullPath), path.basename(fullPath), data, { durable: false });
    } catch (error) {
      throw this.wrapFsError(error, 'INTERNAL_ERROR', '安全产物写入失败', 'active_write_failed');
    }
    if (!isInside(root, fullPath)) {
      throw new AutomationError('PERMISSION_DENIED', '产物路径不安全', {
        retryable: false,
        details: { reason: 'path_outside_root' },
      });
    }

    const now = this.wallNow();
    const sha256 = precomputedSha ?? hashSha256(data);
    const pinned = kind !== 'preview';
    const explicitExpiry =
      typeof req.retention_expires_at_ms === 'number' &&
      Number.isFinite(req.retention_expires_at_ms) &&
      req.retention_expires_at_ms >= 0
        ? Math.trunc(req.retention_expires_at_ms)
        : undefined;
    const expiresAtMs = explicitExpiry ?? now + this.activeTtlMs;
    const meta: ArtifactMeta = {
      uri,
      sha256,
      bytes: data.length,
      media_type: mediaType,
      kind,
      target_label: targetKey,
      redacted: true,
      stale: req.meta?.stale === true,
      created_at_ms: now,
      retention_expires_at_ms: expiresAtMs,
      ...(epoch !== undefined ? { epoch } : {}),
      ...(seqForMeta !== undefined ? { seq: seqForMeta } : {}),
    };
    const entry: ActiveEntry = {
      uri,
      meta,
      relPath,
      internalPath: fullPath,
      targetKey,
      pinned,
      createdAtMs: now,
      lastAccessMs: now,
      expiresAtMs,
      sliding: !pinned && explicitExpiry === undefined,
    };
    // 同 URI 重写时以新字节/元数据整体替换登记项。
    this.activeEntries.delete(uri);
    this.activeEntries.set(uri, entry);
    const deleted = this.evictForLimits(entry);
    if (this.activeTotalsOver(entry)) {
      // 淘汰后仍无法满足上限（例如缓存被固定帧占满且新条目是未固定预览）：回滚新条目并明确拒绝。
      this.activeEntries.delete(uri);
      deleted.push(fullPath);
      await this.unlinkActivePaths(deleted);
      throw this.resourceLimit('活动产物缓存空间不足', 'active_cache_limit');
    }
    await this.unlinkActivePaths(deleted);
    return { meta: { ...entry.meta }, uri };
  }

  private evictForLimits(incoming: ActiveEntry): string[] {
    const deleted: string[] = [];
    while (this.activeTotalsOver(incoming)) {
      let targetTotal = 0;
      for (const entry of this.activeEntries.values()) {
        if (entry.targetKey === incoming.targetKey) targetTotal += entry.meta.bytes;
      }
      const targetOver = targetTotal > this.activePerTargetCap;
      const pool = [...this.activeEntries.values()].filter(
        (entry) => entry.uri !== incoming.uri && (!targetOver || entry.targetKey === incoming.targetKey),
      );
      if (pool.length === 0) break;
      const now = this.wallNow();
      // 淘汰优先级：已过期未固定 → 未固定 LRU → 非各 Target 最新的固定项 → 其余固定项（仅当新条目为固定项）。
      let victim = this.pickOldest(
        pool.filter((entry) => !entry.pinned && now >= entry.expiresAtMs),
        'access',
      );
      if (victim === undefined)
        victim = this.pickOldest(
          pool.filter((entry) => !entry.pinned),
          'access',
        );
      if (victim === undefined) {
        const newestByTarget = new Map<string, ActiveEntry>();
        for (const entry of this.activeEntries.values()) {
          if (!entry.pinned) continue;
          const prev = newestByTarget.get(entry.targetKey);
          if (
            prev === undefined ||
            entry.createdAtMs > prev.createdAtMs ||
            (entry.createdAtMs === prev.createdAtMs && entry.uri > prev.uri)
          ) {
            newestByTarget.set(entry.targetKey, entry);
          }
        }
        victim = this.pickOldest(
          pool.filter((entry) => entry.pinned && newestByTarget.get(entry.targetKey)?.uri !== entry.uri),
          'created',
        );
        if (victim === undefined && incoming.pinned) {
          victim = this.pickOldest(
            pool.filter((entry) => entry.pinned),
            'created',
          );
        }
      }
      if (victim === undefined) break;
      this.activeEntries.delete(victim.uri);
      deleted.push(victim.internalPath);
    }
    return deleted;
  }

  private activeTotalsOver(incoming: ActiveEntry): boolean {
    let total = 0;
    let targetTotal = 0;
    for (const entry of this.activeEntries.values()) {
      total += entry.meta.bytes;
      if (entry.targetKey === incoming.targetKey) targetTotal += entry.meta.bytes;
    }
    return total > this.activeGlobalCap || targetTotal > this.activePerTargetCap;
  }

  private pickOldest(entries: ActiveEntry[], field: 'access' | 'created'): ActiveEntry | undefined {
    let best: ActiveEntry | undefined;
    for (const entry of entries) {
      if (best === undefined) {
        best = entry;
        continue;
      }
      const a = field === 'access' ? entry.lastAccessMs : entry.createdAtMs;
      const b = field === 'access' ? best.lastAccessMs : best.createdAtMs;
      if (a < b || (a === b && entry.uri < best.uri)) best = entry;
    }
    return best;
  }

  private async unlinkActivePaths(paths: readonly string[]): Promise<void> {
    const root = this.activeRootReal;
    if (root === null) return;
    for (const target of paths) {
      // 只删除本存储生成且仍在 activeRoot 内的文件；失败保留忽略（注册项已移除）。
      if (!isInside(root, target)) continue;
      try {
        await fs.unlink(target);
      } catch {
        // 已删除/被并发读取占用：无关安全性，下一轮清理重试。
      }
    }
  }

  private async evictActiveEntry(uri: string): Promise<void> {
    const entry = this.activeEntries.get(uri);
    if (entry === undefined) return;
    this.activeEntries.delete(uri);
    await this.unlinkActivePaths([entry.internalPath]);
  }

  private async readActiveInternal(
    parsed: ActiveParsed,
    maxBytes: number | undefined,
  ): Promise<{ meta: ArtifactMeta; bytes: Uint8Array }> {
    const root = this.activeRootReal;
    if (root === null || !this.initialized) throw this.artifactNotFound('not_found');
    const entry = this.activeEntries.get(parsed.uri);
    if (entry === undefined) throw this.artifactNotFound('not_found');
    const now = this.wallNow();
    if (!entry.pinned && now >= entry.expiresAtMs) {
      await this.evictActiveEntry(parsed.uri);
      throw this.artifactNotFound('expired');
    }
    if (maxBytes !== undefined && entry.meta.bytes > maxBytes) {
      throw this.resourceLimit('产物超过输出上限', 'max_bytes_exceeded', {
        bytes: entry.meta.bytes,
        max_bytes: maxBytes,
      });
    }
    if (!isInside(root, entry.internalPath)) {
      await this.evictActiveEntry(parsed.uri);
      throw this.artifactNotFound('not_found');
    }
    let data: Uint8Array;
    try {
      const stat = await fs.lstat(entry.internalPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== entry.meta.bytes) {
        throw new Error('active_entry_changed');
      }
      // Node Buffer is a Uint8Array view; avoid copying the whole safe image.
      data = asUint8ArrayView(await fs.readFile(entry.internalPath));
    } catch {
      // 活动缓存被外部改动/删除：按不存在处理并移除登记，不返回被改内容。
      await this.evictActiveEntry(parsed.uri);
      throw this.artifactNotFound('not_found');
    }
    if (data.length !== entry.meta.bytes || hashSha256(data) !== entry.meta.sha256) {
      await this.evictActiveEntry(parsed.uri);
      throw this.artifactNotFound('integrity_failed');
    }
    entry.lastAccessMs = now;
    if (entry.sliding) {
      entry.expiresAtMs = now + this.activeTtlMs;
      entry.meta.retention_expires_at_ms = entry.expiresAtMs;
    }
    return { meta: { ...entry.meta }, bytes: data };
  }

  /* ------------------------------ evidence put ---------------------------- */

  private async putEvidenceInternal(
    req: PutSafeRequest,
    mediaType: string,
    data: Uint8Array,
    precomputedSha?: string,
  ): Promise<StoredArtifact> {
    if (this.evidenceRootReal === null) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不可用', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    if (typeof req.case_id !== 'string' || !isValidId(req.case_id)) {
      throw this.invalidArgument('证据 case_id 无效', 'invalid_case_id');
    }
    const caseId = req.case_id;
    const segments = validateRelativePath(req.name);
    if (segments === null) throw this.invalidArgument('证据路径不合法', 'invalid_path');
    const relPath = segments.join('/');
    if (RESERVED_EVIDENCE_FILES.has(relPath)) {
      throw this.invalidArgument('证据文件名由存储收尾阶段生成', 'reserved_name');
    }
    const state = this.cases.get(caseId);
    if (state === undefined) throw this.evidenceNotFound('not_found');
    if (state.phase === 'finalizing') throw this.evidenceNotFound('finalizing');
    if (state.phase === 'finalized') throw this.evidenceNotFound('finalized');
    if (state.phase !== 'open' || !this.activeCases.has(caseId)) throw this.evidenceNotFound('incomplete');

    let fullPath: string;
    try {
      const dir = await this.resolveCaseDir(caseId);
      if (!dir.ok) {
        if (dir.reason === 'missing') throw this.evidenceNotFound('not_found');
        throw new AutomationError('PERMISSION_DENIED', '证据目录不安全', {
          retryable: false,
          details: { reason: 'symlink_not_allowed' },
        });
      }
      state.caseDir = dir.caseDir;
      fullPath = await this.ensureParentDirsUnder(dir.caseDir, segments);
    } catch (error) {
      if (isAutomationError(error)) throw error;
      throw this.wrapFsError(error, 'PERMISSION_DENIED', '证据路径不可写', 'write_path_unsafe');
    }

    const existing = state.attachments.get(relPath);
    let combined = data;
    if (relPath === 'metrics.jsonl') {
      // metrics.jsonl 采用追加累计语义：把新行接在既有内容之后，行间补换行保证 JSONL 有效。
      let prevBytes: Uint8Array | null = null;
      try {
        const stat = await fs.lstat(fullPath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          prevBytes = asUint8ArrayView(await fs.readFile(fullPath));
        }
      } catch {
        prevBytes = null;
      }
      if (prevBytes !== null && prevBytes.length > 0) {
        const needsNewline = prevBytes[prevBytes.length - 1] !== 0x0a;
        const merged = new Uint8Array(prevBytes.length + (needsNewline ? 1 : 0) + data.length);
        merged.set(prevBytes, 0);
        let offset = prevBytes.length;
        if (needsNewline) {
          merged[offset] = 0x0a;
          offset += 1;
        }
        merged.set(data, offset);
        combined = merged;
      }
    }
    const oldBytes = existing?.bytes ?? 0;
    const nextBudget = state.budgetBytes - oldBytes + combined.length;
    if (nextBudget > this.maxRunBytes) {
      throw this.resourceLimit('证据附件超过单 case 预算', 'max_run_bytes_exceeded', {
        limit: this.maxRunBytes,
        used: state.budgetBytes,
        requested: combined.length,
      });
    }

    try {
      await atomicWriteFile(path.dirname(fullPath), path.basename(fullPath), combined);
    } catch (error) {
      throw this.wrapFsError(error, 'INTERNAL_ERROR', '证据附件写入失败', 'evidence_write_failed');
    }

    const meta = isRecord(req.meta) ? req.meta : {};
    const stepRaw = meta['step'];
    const step =
      typeof stepRaw === 'number' && Number.isSafeInteger(stepRaw) && stepRaw >= 1 ? stepRaw : existing?.step;
    const phaseRaw = meta['phase'];
    const phase: Phase | undefined =
      phaseRaw === 'before' || phaseRaw === 'after' || phaseRaw === 'failure' ? phaseRaw : existing?.phase;
    const treeHashRaw = meta['tree_hash'];
    const treeHash =
      typeof treeHashRaw === 'string' && treeHashRaw.length > 0 && treeHashRaw.length <= 256
        ? treeHashRaw
        : existing?.tree_hash;
    const stale = typeof meta['stale'] === 'boolean' ? meta['stale'] : (existing?.stale ?? false);
    const kind = recordKindForAttachment(relPath, mediaType, req.kind);
    const overlayRaw = meta['action_overlay'];
    let actionOverlay = existing?.action_overlay;
    if (overlayRaw !== undefined) {
      const parsed = parseActionOverlay(overlayRaw);
      if (parsed === null) throw this.invalidArgument('action_overlay 无效', 'invalid_action_overlay');
      // 叠加层只属于操作前截图；拒绝把它写入日志、结构或操作后截图，防止
      // 前端在错误文件上按旧坐标绘制。
      if (phase !== 'before' || !mediaType.startsWith('image/')) {
        throw this.invalidArgument('action_overlay 仅适用于操作前截图', 'invalid_action_overlay_target');
      }
      actionOverlay = parsed;
    }
    const record = this.makeAttachmentRecord(
      state,
      relPath,
      kind,
      mediaType,
      combined.length,
      precomputedSha ?? hashSha256(combined),
      {
        stale,
        ...(step !== undefined ? { step } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(treeHash !== undefined ? { tree_hash: treeHash } : {}),
        ...(actionOverlay !== undefined ? { action_overlay: actionOverlay } : {}),
        created_at_ms: this.wallNow(),
      },
    );
    state.attachments.set(relPath, record);
    state.budgetBytes = nextBudget;
    return { meta: this.metaForAttachmentRecord(state.case_id, record, this.retentionMs), uri: record.uri };
  }

  private previewIdFromName(name: unknown): string | undefined {
    if (typeof name !== 'string') return undefined;
    const trimmed = name.trim();
    if (trimmed.length === 0) return undefined;
    if (isValidId(trimmed)) return trimmed;
    const base = trimmed.replace(/\.(?:thumb\.)?(?:jpe?g|png)$/i, '');
    if (isValidId(base)) return base;
    const token = base.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (token.length > 0 && isValidId(token) && !token.startsWith('.')) return token;
    return undefined;
  }

  /* ------------------------------ evidence begin -------------------------- */

  async beginEvidence(input: BeginEvidenceInput): Promise<void> {
    return this.withLock(() => this.beginEvidenceInternal(input));
  }

  private async beginEvidenceInternal(input: BeginEvidenceInput): Promise<void> {
    if (!this.initialized) {
      throw new AutomationError('INTERNAL_ERROR', 'ArtifactStore 尚未初始化', {
        retryable: false,
        details: { reason: 'not_initialized' },
      });
    }
    if (this.evidenceRootReal === null) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不可用', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    if (!isRecord(input)) throw this.invalidArgument('证据启动参数无效', 'invalid_request');
    if (!isValidId(input.case_id)) throw this.invalidArgument('case_id 无效', 'invalid_case_id');
    const caseId = input.case_id;
    if (this.activeCases.has(caseId)) {
      throw this.resourceLimit('证据运行标识已在使用', 'case_exists');
    }
    const fail = (reason: string, extra?: Record<string, SafeDetail>): AutomationError =>
      this.invalidArgument('证据启动参数无效', reason, extra);
    if (typeof input.case_name_safe !== 'string') throw fail('invalid_case_name');
    if (typeof input.case_hash !== 'string' || input.case_hash.length === 0 || input.case_hash.length > 256)
      throw fail('invalid_case_hash');
    if (input.dsl_version !== 1) throw fail('invalid_dsl_version');
    if (typeof input.started_at !== 'number' || !Number.isFinite(input.started_at))
      throw fail('invalid_started_at');
    if (typeof input.plugin_version !== 'string' || input.plugin_version.length === 0)
      throw fail('invalid_plugin_version');
    if (typeof input.principal_id !== 'string' || input.principal_id.length === 0)
      throw fail('invalid_principal_id');
    if (input.target_id !== undefined && input.target_id !== null && typeof input.target_id !== 'string')
      throw fail('invalid_target_id');
    const policy = parseEvidencePolicy(input.evidence_policy);
    if (policy === null) throw fail('invalid_evidence_policy');
    const redaction = requireRedaction(input.redaction, 'begin');
    if (
      !isRecord(input.generator) ||
      typeof input.generator.name !== 'string' ||
      typeof input.generator.version !== 'string' ||
      input.generator.name.length === 0 ||
      input.generator.version.length === 0
    ) {
      throw fail('invalid_generator');
    }
    const generator = { name: input.generator.name, version: input.generator.version };

    const root = this.evidenceRootReal;
    const caseDir = path.join(root, caseId);
    if (!isInside(root, caseDir)) throw this.invalidArgument('case_id 无效', 'invalid_case_id');
    try {
      // 排他 mkdir：已存在则绝不覆盖历史，调用方换新 case_id 重试。
      await fs.mkdir(caseDir, { mode: 0o700 });
    } catch (error) {
      if (errnoCode(error) === 'EEXIST') throw this.resourceLimit('证据目录已存在', 'case_exists');
      throw new AutomationError('INTERNAL_ERROR', '证据目录创建失败', {
        retryable: false,
        details: { reason: 'case_dir_create_failed' },
        cause_code: errnoCode(error) ?? 'mkdir_failed',
      });
    }
    try {
      const dirStat = await fs.lstat(caseDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new AutomationError('PERMISSION_DENIED', '证据目录不安全', {
          retryable: false,
          details: { reason: 'symlink_not_allowed' },
        });
      }
      await fs.mkdir(path.join(caseDir, '.work'), { mode: 0o700 });
      const realCaseDir = await fs.realpath(caseDir);
      if (!isInside(root, realCaseDir)) {
        throw new AutomationError('PERMISSION_DENIED', '证据目录不安全', { retryable: false });
      }
      const runMarker: Record<string, unknown> = {
        schema_version: 1,
        case_id: caseId,
        case_name: input.case_name_safe,
        case_hash: input.case_hash,
        dsl_version: 1,
        state: 'in_progress',
        complete: false,
        started_at: input.started_at,
        plugin_version: input.plugin_version,
        principal_id: input.principal_id,
        target_id: input.target_id ?? null,
        evidence_policy: policy.value,
        redaction,
        generator,
      };
      const runBytes = encodeUtf8(serializeJson(runMarker));
      await atomicWriteFile(realCaseDir, 'run.json', runBytes);
      const now = this.wallNow();
      const state: EvidenceCaseState = {
        case_id: caseId,
        caseDir: realCaseDir,
        case_name_safe: input.case_name_safe,
        case_hash: input.case_hash,
        dsl_version: 1,
        started_at: input.started_at,
        plugin_version: input.plugin_version,
        principal_id: input.principal_id,
        evidence_policy: policy.value,
        redaction,
        generator,
        phase: 'open',
        attachments: new Map<string, AttachmentRecord>(),
        budgetBytes: 0,
        ...(input.target_id !== undefined && input.target_id !== null ? { target_id: input.target_id } : {}),
      };
      state.attachments.set(
        'run.json',
        this.makeAttachmentRecord(
          state,
          'run.json',
          'run_marker',
          'application/json',
          runBytes.length,
          hashSha256(runBytes),
          {
            stale: false,
            created_at_ms: now,
          },
        ),
      );
      this.cases.set(caseId, state);
      this.activeCases.add(caseId);
    } catch (error) {
      // 仅清理本函数刚排他创建的目录，避免留下无主半成品；绝不触碰历史目录。
      try {
        await fs.rm(caseDir, { recursive: true, force: true });
      } catch {
        // 清理失败不掩盖原始错误。
      }
      throw this.wrapFsError(error, 'INTERNAL_ERROR', '证据启动失败', 'begin_failed');
    }
  }

  /* ------------------------------ evidence finalize ----------------------- */

  async finalizeEvidence(req: FinalizeEvidenceInput): Promise<{
    report: StoredArtifact;
    manifest: StoredArtifact;
    files: StoredArtifact[];
    reportUri: ArtifactUri;
    manifestUri: ArtifactUri;
    evidenceUri: ArtifactUri;
  }> {
    return this.withLock(() => this.finalizeInternal(req));
  }

  private async finalizeInternal(req: FinalizeEvidenceInput): Promise<{
    report: StoredArtifact;
    manifest: StoredArtifact;
    files: StoredArtifact[];
    reportUri: ArtifactUri;
    manifestUri: ArtifactUri;
    evidenceUri: ArtifactUri;
  }> {
    if (!this.initialized) {
      throw new AutomationError('INTERNAL_ERROR', 'ArtifactStore 尚未初始化', {
        retryable: false,
        details: { reason: 'not_initialized' },
      });
    }
    if (this.evidenceRootReal === null) {
      throw new AutomationError('PERMISSION_DENIED', '证据根不可用', {
        retryable: false,
        details: { reason: 'evidence_root_unavailable' },
      });
    }
    if (!isRecord(req)) throw this.invalidArgument('证据收尾参数无效', 'invalid_request');
    if (!isValidId(req.case_id)) throw this.invalidArgument('case_id 无效', 'invalid_case_id');
    const caseId = req.case_id;
    const state = this.cases.get(caseId);
    if (state === undefined) throw this.evidenceNotFound('not_found');
    if (state.phase === 'finalized') throw this.evidenceNotFound('finalized');
    if (state.phase !== 'open' || !this.activeCases.has(caseId)) throw this.evidenceNotFound('not_active');

    // 同步切换到 finalizing：在此 await 之前的 putSafe 都被拒绝，停止新增附件。
    state.phase = 'finalizing';
    try {
      if (req.status !== 'passed' && req.status !== 'failed' && req.status !== 'cancelled') {
        throw this.invalidArgument('证据状态无效', 'invalid_status');
      }
      if (typeof req.finish_reason !== 'string' || req.finish_reason.length === 0) {
        throw this.invalidArgument('finish_reason 无效', 'invalid_finish_reason');
      }
      if (!(req.health_bytes instanceof Uint8Array))
        throw this.invalidArgument('health_bytes 无效', 'invalid_health_bytes');
      if (typeof req.summary_md !== 'string')
        throw this.invalidArgument('summary_md 无效', 'invalid_summary_md');
      if (!Array.isArray(req.steps)) throw this.invalidArgument('steps 无效', 'invalid_steps');
      if (!isRecord(req.report)) throw this.invalidArgument('report 字段无效', 'invalid_report');
      const reportBase = req.report;
      if (reportBase['case_id'] !== undefined && reportBase['case_id'] !== caseId) {
        throw this.invalidArgument('report.case_id 与收尾 case_id 不一致', 'case_id_mismatch');
      }
      if (!Array.isArray(req.action_chain))
        throw this.invalidArgument('action_chain 无效', 'invalid_action_chain');
      if (
        req.failure_context !== null &&
        req.failure_context !== undefined &&
        !isRecord(req.failure_context)
      ) {
        throw this.invalidArgument('failure_context 无效', 'invalid_failure_context');
      }
      const redaction = requireRedaction(req.redaction, 'finalize');
      if (req.omitted !== undefined && !Array.isArray(req.omitted))
        throw this.invalidArgument('omitted 无效', 'invalid_omitted');
      if (req.truncated !== undefined && !Array.isArray(req.truncated))
        throw this.invalidArgument('truncated 无效', 'invalid_truncated');

      const dir = await this.resolveCaseDir(caseId);
      if (!dir.ok) {
        if (dir.reason === 'missing') throw this.evidenceNotFound('not_found');
        throw new AutomationError('PERMISSION_DENIED', '证据目录不安全', {
          retryable: false,
          details: { reason: 'symlink_not_allowed' },
        });
      }
      const caseDir = dir.caseDir;
      state.caseDir = caseDir;

      // (a) 清理 .work 与遗留临时文件，case 目录此后只包含要清单化的最终文件。
      await this.cleanupTransientStrict(caseDir);

      // (b) 原子写 summary.md / health.json / failure/context.json（如失败上下文存在）。
      const now = this.wallNow();
      const summaryBytes = encodeUtf8(req.summary_md);
      const healthBytes = Uint8Array.from(req.health_bytes);
      const failureContextInput = req.failure_context ?? null;
      await this.writeFinalAttachment(
        state,
        caseDir,
        'summary.md',
        summaryBytes,
        'summary',
        'text/markdown',
        {},
      );
      await this.writeFinalAttachment(
        state,
        caseDir,
        'health.json',
        healthBytes,
        'health',
        'application/json',
        {},
      );
      if (failureContextInput !== null) {
        const contextBytes = encodeUtf8(serializeJson(failureContextInput));
        await this.writeFinalAttachment(
          state,
          caseDir,
          'failure/context.json',
          contextBytes,
          'failure_context',
          'application/json',
          {},
        );
      }

      // (c) 序列化最终 report 字节；manifest 需要预先知道 report 的 sha256/bytes。
      const report = this.buildReport(req, state, caseId, reportBase, redaction, failureContextInput, now);
      const reportBytes = encodeUtf8(serializeJson(report));
      const reportSha = hashSha256(reportBytes);
      const reportUri = evidenceFileUri(caseId, 'report.json');
      const manifestUri = evidenceFileUri(caseId, 'manifest.json');
      const evidenceUri = evidencePackageUri(caseId);

      // 收集 caseDir 内全部最终普通文件（不含待写的 report.json/manifest.json），并重新从磁盘计算哈希。
      const attachments = await this.collectFinalAttachments(caseDir, state, caseId, now);
      const attachmentPaths = new Set(attachments.map((a) => a.path));
      if (attachmentPaths.has('report.json')) {
        throw this.invalidArgument('report.json 不应预先存在于活动 case 目录', 'unexpected_report');
      }
      const reportPathSet = new Set<string>([...attachmentPaths, 'report.json']);
      // (d) 校验 report 内部引用，缺失引用在提交前失败并走 incomplete。
      const refMismatches = collectReportReferenceMismatches(report, caseId, reportPathSet);
      if (refMismatches.length > 0) {
        throw this.invalidArgument('报告引用了不存在的证据附件', 'artifact_reference_missing', {
          path: refMismatches[0]?.path ?? '',
        });
      }

      const reportRecord: AttachmentRecord = this.makeAttachmentRecord(
        state,
        'report.json',
        'report',
        'application/json',
        reportBytes.length,
        reportSha,
        { stale: false, created_at_ms: now },
      );
      const allRecords = [...attachments, reportRecord].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      const files: EvidenceArtifactRecord[] = allRecords.map((record) =>
        artifactRecordFromAttachment(caseId, record),
      );
      let totalBytes = 0;
      for (const file of files) totalBytes += file.bytes;
      const generatedAt = this.wallNow();
      const manifest: EvidenceManifest = {
        schema_version: 1,
        complete: true,
        case_id: caseId,
        case_status: req.status,
        generated_at: generatedAt,
        generator: { name: 'dsh-autotest', version: PLUGIN_VERSION },
        redaction,
        files,
        totals: { files: files.length, bytes: totalBytes },
        omitted: req.omitted !== undefined ? [...req.omitted] : [],
        truncated: req.truncated !== undefined ? [...req.truncated] : [],
      };
      const manifestBytes = encodeUtf8(serializeJson(manifest));

      // 提交点：先 manifest.json，最后 report.json；report 的原子写入成功即完成。
      await atomicWriteFile(caseDir, 'manifest.json', manifestBytes);
      await atomicWriteFile(caseDir, 'report.json', reportBytes);

      state.phase = 'finalized';
      state.finalizedReport = report;
      state.finalizedManifest = manifest;
      state.attachments.set('report.json', reportRecord);
      this.activeCases.delete(caseId);

      const filesStored: StoredArtifact[] = allRecords.map((record) => ({
        meta: this.metaForAttachmentRecord(caseId, record, this.retentionMs),
        uri: record.uri,
      }));
      const reportStored: StoredArtifact = {
        meta: this.metaForAttachmentRecord(caseId, reportRecord, this.retentionMs),
        uri: reportUri,
      };
      const manifestMeta: ArtifactMeta = {
        uri: manifestUri,
        sha256: hashSha256(manifestBytes),
        bytes: manifestBytes.length,
        media_type: 'application/json',
        kind: 'manifest',
        case_id: caseId,
        redacted: true,
        stale: false,
        created_at_ms: generatedAt,
        retention_expires_at_ms: generatedAt + this.retentionMs,
      };
      return {
        report: reportStored,
        manifest: { meta: manifestMeta, uri: manifestUri },
        files: filesStored,
        reportUri,
        manifestUri,
        evidenceUri,
      };
    } catch (error) {
      // 任何失败：绝不留下有效 report/manifest；清理后走 abort 逻辑写 incomplete.json，再抛原错误。
      const automationError = isAutomationError(error)
        ? error
        : new AutomationError('INTERNAL_ERROR', '证据收尾失败', {
            retryable: false,
            details: { reason: 'finalize_failed' },
            cause_code: errnoCode(error) ?? (error instanceof Error ? error.name : typeof error),
          });
      try {
        await this.abortInternal(
          caseId,
          {
            case_id: caseId,
            reason_code: automationError.safe.code,
            error: automationError.safe,
            finished_at: Math.trunc(this.wallNow()),
            evidence_policy: state.evidence_policy,
          },
          { finalizeFailure: true },
        );
      } catch {
        // abort 自身失败不掩盖原始收尾错误；activeCaseIds 仍在 abort 的 finally 中移除。
      }
      throw automationError;
    }
  }

  private buildReport(
    req: FinalizeEvidenceInput,
    state: EvidenceCaseState,
    caseId: string,
    reportBase: Record<string, unknown>,
    redaction: RedactionMeta,
    failureContextInput: FailureContext | null,
    now: number,
  ): EvidenceReport {
    const nonEmptyString = (value: unknown, fallback: string): string =>
      typeof value === 'string' && value.length > 0 ? value : fallback;
    const finiteNumber = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    const steps = req.steps;
    // 计数从 steps 推导，保证 summary 与执行结果一致（steps_not_run 命名遵循数据契约）。
    let stepsPassed = 0;
    let stepsFailed = 0;
    let stepsNotRun = 0;
    let stepsCancelled = 0;
    for (const step of steps) {
      const status: StepStatus | undefined = isRecord(step)
        ? (step['status'] as StepStatus | undefined)
        : undefined;
      if (status === 'passed') stepsPassed += 1;
      else if (status === 'failed') stepsFailed += 1;
      else if (status === 'not_run') stepsNotRun += 1;
      else if (status === 'cancelled') stepsCancelled += 1;
    }
    const rawChain = req.action_chain;
    const cappedChain = rawChain.slice(0, MAX_ACTION_CHAIN);
    const chainTruncated = req.action_chain_truncated === true || rawChain.length > MAX_ACTION_CHAIN;
    const failureContext: FailureContext | null = req.status === 'passed' ? null : failureContextInput;
    const errorValue: unknown = req.error !== undefined ? req.error : reportBase['error'];
    const startedAt = finiteNumber(reportBase['started_at'], state.started_at);
    const finishedAt = finiteNumber(reportBase['finished_at'], now);
    const durationMs = finiteNumber(reportBase['duration_ms'], Math.max(0, finishedAt - startedAt));
    const evidenceOverride =
      req.evidence_override !== undefined ? req.evidence_override : reportBase['evidence_override'];
    const report: EvidenceReport = {
      schema_version: 1,
      complete: true,
      case_id: caseId,
      case_name: nonEmptyString(reportBase['case_name'], state.case_name_safe),
      case_hash: nonEmptyString(reportBase['case_hash'], state.case_hash),
      dsl_version: 1,
      plugin_version: nonEmptyString(reportBase['plugin_version'], state.plugin_version),
      status: req.status,
      finish_reason: req.finish_reason,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      principal_id: nonEmptyString(reportBase['principal_id'], state.principal_id),
      summary: {
        steps_total: steps.length,
        steps_passed: stepsPassed,
        steps_failed: stepsFailed,
        steps_not_run: stepsNotRun,
        steps_cancelled: stepsCancelled,
      },
      steps: steps as EvidenceReport['steps'],
      action_chain: cappedChain as EvidenceReport['action_chain'],
      action_chain_truncated: chainTruncated,
      failure_context: failureContext,
      health_path: 'health.json',
      evidence: {
        status: 'complete',
        manifest_uri: evidenceFileUri(caseId, 'manifest.json'),
        report_path: 'report.json',
      },
      redaction,
    };
    if (typeof reportBase['dsh_version'] === 'string') report.dsh_version = reportBase['dsh_version'];
    const targetValue = reportBase['target'];
    if (isRecord(targetValue))
      report.target = targetValue as unknown as NonNullable<EvidenceReport['target']>;
    if (typeof reportBase['epoch'] === 'string') report.epoch = reportBase['epoch'];
    if (typeof reportBase['lease_id'] === 'string') report.lease_id = reportBase['lease_id'];
    if (evidenceOverride !== undefined && isRecord(evidenceOverride)) {
      report.evidence_override = evidenceOverride as Partial<EvidencePolicy>;
    }
    if (errorValue !== undefined) report.error = errorValue as NonNullable<EvidenceReport['error']>;
    const memorySummary = reportBase['memory_summary'];
    if (isRecord(memorySummary)) {
      report.memory_summary = memorySummary as unknown as NonNullable<EvidenceReport['memory_summary']>;
    }
    return report;
  }

  private makeAttachmentRecord(
    state: EvidenceCaseState,
    relPath: string,
    kind: string,
    mime: string,
    bytes: number,
    sha256: string,
    extra: {
      stale?: boolean;
      step?: number;
      phase?: Phase;
      tree_hash?: string;
      action_overlay?: ActionOverlay;
      created_at_ms?: number;
    },
  ): AttachmentRecord {
    const record: AttachmentRecord = {
      path: relPath,
      uri: evidenceFileUri(state.case_id, relPath),
      kind,
      mime,
      bytes,
      sha256,
      stale: extra.stale === true,
      metaKind: metaKindForEvidence(kind, relPath),
      created_at_ms: extra.created_at_ms ?? this.wallNow(),
    };
    if (extra.step !== undefined) record.step = extra.step;
    if (extra.phase !== undefined) record.phase = extra.phase;
    if (extra.tree_hash !== undefined) record.tree_hash = extra.tree_hash;
    if (extra.action_overlay !== undefined) record.action_overlay = extra.action_overlay;
    return record;
  }

  private metaForAttachmentRecord(
    caseId: string,
    record: AttachmentRecord,
    retentionMs: number,
  ): ArtifactMeta {
    return {
      uri: record.uri,
      sha256: record.sha256,
      bytes: record.bytes,
      media_type: record.mime,
      kind: metaKindForEvidence(record.kind, record.path),
      case_id: caseId,
      redacted: true,
      stale: record.stale,
      created_at_ms: record.created_at_ms,
      retention_expires_at_ms: record.created_at_ms + retentionMs,
    };
  }

  private async writeFinalAttachment(
    state: EvidenceCaseState,
    caseDir: string,
    relPath: string,
    bytes: Uint8Array,
    recordKind: string,
    mediaType: string,
    extra: { stale?: boolean; step?: number; phase?: Phase; tree_hash?: string; action_overlay?: ActionOverlay },
  ): Promise<AttachmentRecord> {
    const segments = validateRelativePath(relPath);
    if (segments === null) throw this.invalidArgument('证据路径不合法', 'invalid_path');
    let fullPath: string;
    try {
      fullPath = await this.ensureParentDirsUnder(caseDir, segments);
      let existingFinal: Stats | null = null;
      try {
        existingFinal = await fs.lstat(fullPath);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
      if (existingFinal !== null && (existingFinal.isSymbolicLink() || !existingFinal.isFile())) {
        throw new AutomationError('PERMISSION_DENIED', '证据路径不安全', {
          retryable: false,
          details: { reason: 'symlink_not_allowed' },
        });
      }
      await atomicWriteFile(path.dirname(fullPath), path.basename(fullPath), bytes);
    } catch (error) {
      throw this.wrapFsError(error, 'INTERNAL_ERROR', '证据收尾文件写入失败', 'finalize_write_failed');
    }
    const now = this.wallNow();
    const record = this.makeAttachmentRecord(
      state,
      relPath,
      recordKind,
      mediaType,
      bytes.length,
      hashSha256(bytes),
      {
        stale: extra.stale === true,
        ...(extra.step !== undefined ? { step: extra.step } : {}),
        ...(extra.phase !== undefined ? { phase: extra.phase } : {}),
        ...(extra.tree_hash !== undefined ? { tree_hash: extra.tree_hash } : {}),
        ...(extra.action_overlay !== undefined ? { action_overlay: extra.action_overlay } : {}),
        created_at_ms: now,
      },
    );
    state.attachments.set(relPath, record);
    return record;
  }

  private async cleanupTransientStrict(caseDir: string): Promise<void> {
    const workDir = path.join(caseDir, '.work');
    try {
      const stat = await fs.lstat(workDir);
      if (stat.isSymbolicLink()) await fs.unlink(workDir);
      else if (stat.isDirectory()) await fs.rm(workDir, { recursive: true, force: true });
      else await fs.unlink(workDir);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') {
        throw new AutomationError('INTERNAL_ERROR', '证据暂存区清理失败', {
          retryable: false,
          details: { reason: 'work_cleanup_failed' },
          cause_code: errnoCode(error) ?? 'rm_failed',
        });
      }
    }
    if (await existsNoFollow(workDir)) {
      throw new AutomationError('INTERNAL_ERROR', '证据暂存区未能清空', {
        retryable: false,
        details: { reason: 'work_cleanup_failed' },
      });
    }
    // 清理遗留 .tmp-* 临时文件（不深入 .work，.work 已删除）。
    const entries = await walkTreeNoFollow(caseDir);
    for (const entry of entries) {
      if (entry.kind === 'file' && path.posix.basename(entry.rel).startsWith('.tmp-')) {
        try {
          await fs.unlink(path.join(caseDir, ...entry.rel.split('/')));
        } catch {
          // 遗留临时文件无法清理时由后续收集校验判定失败，不静默视为已清理。
        }
      }
    }
  }

  private async collectFinalAttachments(
    caseDir: string,
    state: EvidenceCaseState,
    caseId: string,
    now: number,
  ): Promise<AttachmentRecord[]> {
    const entries = await walkTreeNoFollow(caseDir);
    const result: AttachmentRecord[] = [];
    for (const entry of entries) {
      const base = path.posix.basename(entry.rel);
      if (entry.kind === 'symlink' || entry.kind === 'other') {
        throw this.integrityFailed(caseId, [{ path: entry.rel, reason: 'invalid_path' }]);
      }
      if (entry.kind === 'dir') {
        // .work 仍存在说明暂存未清空；其他空/非空目录不是清单对象，但其下文件会单独遍历。
        if (entry.rel === '.work' || base === '.work' || base.startsWith('.tmp-')) {
          throw this.integrityFailed(caseId, [{ path: entry.rel, reason: 'unexpected_file' }]);
        }
        continue;
      }
      // 已知 OS 元数据永不进入清单；manifest 自身不列入；report 由本次提交字节生成。
      if (OS_METADATA.has(base.toLowerCase())) continue;
      if (entry.rel === 'manifest.json' || entry.rel === 'report.json') continue;
      if (base.startsWith('.tmp-'))
        throw this.integrityFailed(caseId, [{ path: entry.rel, reason: 'unexpected_file' }]);
      if (validateRelativePath(entry.rel) === null) {
        throw this.integrityFailed(caseId, [{ path: entry.rel, reason: 'invalid_path' }]);
      }
      let data: Uint8Array;
      try {
        data = asUint8ArrayView(await fs.readFile(path.join(caseDir, ...entry.rel.split('/'))));
      } catch (error) {
        throw new AutomationError('INTERNAL_ERROR', '证据附件读取失败', {
          retryable: false,
          details: { reason: 'finalize_collect_failed' },
          cause_code: errnoCode(error) ?? 'read_failed',
        });
      }
      const existing = state.attachments.get(entry.rel);
      const sha = hashSha256(data);
      if (existing !== undefined) {
        const updated: AttachmentRecord = {
          ...existing,
          bytes: data.length,
          sha256: sha,
          uri: evidenceFileUri(caseId, entry.rel),
        };
        result.push(updated);
      } else {
        const mime = mimeForPath(entry.rel);
        const kind = recordKindForAttachment(entry.rel, mime, undefined);
        result.push(
          this.makeAttachmentRecord(state, entry.rel, kind, mime, data.length, sha, {
            stale: false,
            created_at_ms: now,
          }),
        );
      }
    }
    result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return result;
  }

  /* ------------------------------ evidence abort -------------------------- */

  async abortEvidence(input: AbortEvidenceInput): Promise<void> {
    return this.withLock(async () => {
      try {
        if (!isRecord(input) || !isValidId(input.case_id)) return;
        await this.abortInternal(input.case_id, input, { finalizeFailure: false });
      } catch {
        // abort 必须安全：输入/磁盘异常不向调用方抛出，也不伪造 report。
      }
    });
  }

  private async abortInternal(
    caseId: string,
    input: AbortEvidenceInput,
    opts: { finalizeFailure: boolean },
  ): Promise<void> {
    try {
      if (!isValidId(caseId)) return;
      if (this.evidenceRootReal === null) return;
      const state = this.cases.get(caseId);
      if (!opts.finalizeFailure && state !== undefined && state.phase === 'finalized') return;
      const dir = await this.resolveCaseDir(caseId);
      if (!dir.ok) return;
      const caseDir = dir.caseDir;
      if (!opts.finalizeFailure && state === undefined) {
        // 非本进程活动写入器的目录：只要存在 complete:true 的 report，就不因 abort 破坏可能完整的证据。
        const reportRead = await readJsonUnderCase(caseDir, 'report.json');
        if (reportRead.ok && isRecord(reportRead.value) && reportRead.value['complete'] === true) return;
      }
      // 删除运行残留：.work 与 .tmp-*；保留已写安全附件。
      await this.cleanupTransientLoose(caseDir);
      for (const name of ['report.json', 'manifest.json']) {
        try {
          const stat = await fs.lstat(path.join(caseDir, name));
          if (stat.isFile() && !stat.isSymbolicLink()) await fs.unlink(path.join(caseDir, name));
        } catch {
          // 不存在/不是普通文件：不删除目录或链接目标，保持不完整判定。
        }
      }
      const partials = await this.listPartialArtifacts(caseDir);
      let caseHash: string | null = state?.case_hash ?? null;
      let policy: EvidencePolicy | undefined = input.evidence_policy ?? state?.evidence_policy;
      if (state === undefined) {
        const runRead = await readJsonUnderCase(caseDir, 'run.json');
        if (runRead.ok && isRecord(runRead.value)) {
          if (typeof runRead.value['case_hash'] === 'string') caseHash = runRead.value['case_hash'];
          if (policy === undefined) {
            const parsedPolicy = parseEvidencePolicy(runRead.value['evidence_policy']);
            if (parsedPolicy !== null) policy = parsedPolicy.value;
          }
        }
      }
      const reasonCode =
        typeof input.reason_code === 'string' && input.reason_code.length > 0
          ? input.reason_code
          : 'EVIDENCE_FAILED';
      const errorSafe = isRecord(input.error)
        ? input.error
        : { code: 'INTERNAL_ERROR', message: '证据运行未完成', retryable: false };
      const marker: Record<string, unknown> = {
        schema_version: 1,
        case_id: caseId,
        case_hash: caseHash,
        complete: false,
        state: 'incomplete',
        finished_at:
          typeof input.finished_at === 'number' && Number.isFinite(input.finished_at)
            ? Math.trunc(input.finished_at)
            : this.wallNow(),
        error: errorSafe,
        reason_code: reasonCode,
      };
      if (policy !== undefined) marker['evidence_policy'] = policy;
      marker['partial_artifacts'] = partials;
      await atomicWriteFile(caseDir, 'incomplete.json', encodeUtf8(serializeJson(marker)));
    } catch {
      // 尽力而为：写入 incomplete.json 失败不改变不完整判定（无 report 即为不完整）。
      this.log('warn', 'evidence.incomplete_write_failed', { reason: 'incomplete_marker_failed' });
    } finally {
      // 无论磁盘操作成败都从活动集合移除，避免清理器误以为仍在运行。
      if (this.activeCases.delete(caseId)) {
        this.log('debug', 'evidence.incomplete', { case_id: caseId });
      }
      const state = this.cases.get(caseId);
      if (state !== undefined && (state.phase === 'open' || state.phase === 'finalizing'))
        state.phase = 'aborted';
    }
  }

  private async cleanupTransientLoose(caseDir: string): Promise<void> {
    const workDir = path.join(caseDir, '.work');
    try {
      const stat = await fs.lstat(workDir);
      if (stat.isSymbolicLink()) await fs.unlink(workDir);
      else if (stat.isDirectory()) await fs.rm(workDir, { recursive: true, force: true });
      else await fs.unlink(workDir);
    } catch {
      // .work 不存在或暂无法删除：尽力而为。
    }
    try {
      const entries = await walkTreeNoFollow(caseDir);
      for (const entry of entries) {
        if (entry.kind === 'file' && path.posix.basename(entry.rel).startsWith('.tmp-')) {
          try {
            await fs.unlink(path.join(caseDir, ...entry.rel.split('/')));
          } catch {
            // 尽力清理。
          }
        }
      }
    } catch {
      // walk 失败不阻塞 abort 标记写入。
    }
  }

  private async listPartialArtifacts(caseDir: string): Promise<string[]> {
    const out: string[] = [];
    try {
      const entries = await walkTreeNoFollow(caseDir);
      for (const entry of entries) {
        if (entry.kind !== 'file') continue;
        const base = path.posix.basename(entry.rel);
        if (OS_METADATA.has(base.toLowerCase())) continue;
        if (entry.rel === 'incomplete.json' || entry.rel === 'report.json' || entry.rel === 'manifest.json')
          continue;
        if (base.startsWith('.tmp-')) continue;
        if (validateRelativePath(entry.rel) === null) continue;
        out.push(entry.rel);
      }
    } catch {
      // 列举失败时返回已收集的安全相对路径。
    }
    out.sort();
    return out;
  }

  /* --------------------------------- reads -------------------------------- */

  async read(
    uri: ArtifactUri,
    opts?: { max_bytes?: number },
  ): Promise<{ meta: ArtifactMeta; bytes: Uint8Array }> {
    const parsed = parseArtifactUri(uri);
    if (parsed === null) throw this.rejectInvalidUri();
    let maxBytes: number | undefined;
    if (opts !== undefined && opts.max_bytes !== undefined) {
      if (typeof opts.max_bytes !== 'number' || !Number.isFinite(opts.max_bytes) || opts.max_bytes < 0) {
        throw this.invalidArgument('max_bytes 无效', 'invalid_max_bytes');
      }
      maxBytes = Math.floor(opts.max_bytes);
    }
    if (parsed.kind === 'evidence-package') {
      throw this.artifactNotFound('not_a_file');
    }
    if (parsed.kind === 'evidence-file') {
      return this.readEvidenceFile(parsed.case_id, parsed.path, maxBytes);
    }
    return this.readActiveInternal(parsed, maxBytes);
  }

  async stat(uri: ArtifactUri): Promise<ArtifactMeta | null> {
    // 非字符串 URI 直接视为不存在，避免无效调用污染拒绝日志。
    if (typeof uri !== 'string') return null;
    try {
      const result = await this.read(uri);
      return result.meta;
    } catch (error) {
      // 不存在/过期/活动缓存被改按 null 处理；证据篡改仍以完整性错误上抛。
      if (isAutomationError(error) && error.safe.code === 'ARTIFACT_NOT_FOUND') return null;
      throw error;
    }
  }

  async exists(uri: ArtifactUri): Promise<boolean> {
    if (typeof uri !== 'string') return false;
    const parsed = parseArtifactUri(uri);
    if (parsed === null || parsed.kind === 'evidence-package') return false;
    if (parsed.kind === 'evidence-file') {
      // Evidence files are immutable and less hot; keep the full integrity check.
      try {
        return (await this.stat(uri)) !== null;
      } catch {
        return false;
      }
    }
    const root = this.activeRootReal;
    if (root === null || !this.initialized) return false;
    const entry = this.activeEntries.get(parsed.uri);
    if (entry === undefined) return false;
    const now = this.wallNow();
    if (!entry.pinned && now >= entry.expiresAtMs) {
      await this.evictActiveEntry(parsed.uri);
      return false;
    }
    if (!isInside(root, entry.internalPath)) {
      await this.evictActiveEntry(parsed.uri);
      return false;
    }
    try {
      const st = await fs.lstat(entry.internalPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size !== entry.meta.bytes) {
        await this.evictActiveEntry(parsed.uri);
        return false;
      }
    } catch {
      await this.evictActiveEntry(parsed.uri);
      return false;
    }
    return true;
  }

  private async resolveCaseDir(
    caseId: string,
  ): Promise<{ ok: true; caseDir: string } | { ok: false; reason: 'missing' | 'unsafe' }> {
    const root = this.evidenceRootReal;
    if (root === null) return { ok: false, reason: 'missing' };
    const full = path.join(root, caseId);
    if (!isInside(root, full)) return { ok: false, reason: 'unsafe' };
    let stat: Stats;
    try {
      stat = await fs.lstat(full);
    } catch (error) {
      return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'unsafe' };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: 'unsafe' };
    let real: string;
    try {
      real = await fs.realpath(full);
    } catch {
      return { ok: false, reason: 'unsafe' };
    }
    if (!isInside(root, real)) return { ok: false, reason: 'unsafe' };
    const parent = path.dirname(real);
    const sameParent =
      process.platform === 'win32' ? parent.toLowerCase() === root.toLowerCase() : parent === root;
    if (!sameParent) return { ok: false, reason: 'unsafe' };
    return { ok: true, caseDir: real };
  }

  private async readEvidenceFile(
    caseId: string,
    relPath: string,
    maxBytes: number | undefined,
  ): Promise<{ meta: ArtifactMeta; bytes: Uint8Array }> {
    if (this.evidenceRootReal === null) throw this.artifactNotFound('not_found');
    if (this.activeCases.has(caseId)) throw this.artifactNotFound('in_progress');
    const dir = await this.resolveCaseDir(caseId);
    if (!dir.ok) {
      if (dir.reason === 'unsafe')
        throw this.integrityFailed(caseId, [{ path: caseId, reason: 'invalid_path' }]);
      throw this.artifactNotFound('not_found');
    }
    const caseDir = dir.caseDir;
    // 仅完整证据可读：report.json 必须存在、可解析、complete:true 且 case_id 匹配。
    const reportRead = await readJsonUnderCase(caseDir, 'report.json');
    if (!reportRead.ok) {
      if (reportRead.missing) throw this.artifactNotFound('incomplete');
      throw this.integrityFailed(caseId, [
        { path: 'report.json', reason: reportRead.badJson ? 'unparseable' : 'invalid_path' },
      ]);
    }
    const reportVal = reportRead.value;
    if (!isRecord(reportVal)) {
      throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    if (reportVal['complete'] !== true) {
      if (reportVal['complete'] === false)
        throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
      throw this.artifactNotFound('incomplete');
    }
    if (reportVal['case_id'] !== caseId) {
      throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    const reportStatus = reportVal['status'];
    if (reportStatus !== 'passed' && reportStatus !== 'failed' && reportStatus !== 'cancelled') {
      throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    // report 是完成锚点：结构/内部引用字段不自洽时不向任何单产物读取返回成功。
    const reportErrors = validateReportStructure(reportVal, caseId);
    if (reportErrors.length > 0) throw this.integrityFailed(caseId, reportErrors);
    const manifestRead = await readJsonUnderCase(caseDir, 'manifest.json');
    if (!manifestRead.ok) {
      throw this.integrityFailed(caseId, [
        {
          path: 'manifest.json',
          reason: manifestRead.missing ? 'missing' : manifestRead.badJson ? 'unparseable' : 'invalid_path',
        },
      ]);
    }
    const structural = validateManifestStructure(manifestRead.value, caseId, reportStatus);
    if (structural.length > 0) throw this.integrityFailed(caseId, structural);
    const manifest = manifestRead.value as unknown as EvidenceManifest;

    if (relPath === 'manifest.json') {
      // manifest 自身不在 files 中；只有整包校验通过才返回其字节。
      const verified = await this.verifyCaseInternal(caseId);
      if (!verified.ok) throw this.artifactNotFound('incomplete');
      const again = await readJsonUnderCase(caseDir, 'manifest.json');
      if (!again.ok) {
        throw this.integrityFailed(caseId, [
          { path: 'manifest.json', reason: again.missing ? 'missing' : 'unparseable' },
        ]);
      }
      const bytes = again.bytes;
      if (maxBytes !== undefined && bytes.length > maxBytes) {
        throw this.resourceLimit('产物超过输出上限', 'max_bytes_exceeded', {
          bytes: bytes.length,
          max_bytes: maxBytes,
        });
      }
      const manifestValue = isRecord(again.value) ? again.value : {};
      const generatedAt =
        typeof manifestValue['generated_at'] === 'number' && Number.isFinite(manifestValue['generated_at'])
          ? manifestValue['generated_at']
          : this.wallNow();
      const meta: ArtifactMeta = {
        uri: evidenceFileUri(caseId, 'manifest.json'),
        sha256: hashSha256(bytes),
        bytes: bytes.length,
        media_type: 'application/json',
        kind: 'manifest',
        case_id: caseId,
        redacted: true,
        stale: false,
        created_at_ms: generatedAt,
        retention_expires_at_ms: generatedAt + this.retentionMs,
      };
      return { meta, bytes };
    }

    const record = manifest.files.find((file) => file.path === relPath);
    if (record === undefined) throw this.artifactNotFound('not_in_manifest');
    if (maxBytes !== undefined && record.bytes > maxBytes) {
      throw this.resourceLimit('产物超过输出上限', 'max_bytes_exceeded', {
        bytes: record.bytes,
        max_bytes: maxBytes,
      });
    }
    const resolved = await resolveFileNoSymlinks(caseDir, relPath);
    if (!resolved.ok) {
      throw this.integrityFailed(caseId, [
        { path: relPath, reason: resolved.reason === 'missing' ? 'missing' : 'invalid_path' },
      ]);
    }
    let bytes: Uint8Array;
    try {
      bytes = asUint8ArrayView(await fs.readFile(resolved.fullPath));
    } catch (error) {
      throw this.integrityFailed(caseId, [
        { path: relPath, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'invalid_path' },
      ]);
    }
    if (bytes.length !== record.bytes) {
      throw this.integrityFailed(caseId, [{ path: relPath, reason: 'size_mismatch' }]);
    }
    if (hashSha256(bytes) !== record.sha256) {
      throw this.integrityFailed(caseId, [{ path: relPath, reason: 'sha256_mismatch' }]);
    }
    const recordMeta = attachmentRecordFromManifest(record, manifest.generated_at);
    return { meta: this.metaForAttachmentRecord(caseId, recordMeta, this.retentionMs), bytes };
  }

  /* ------------------------------ verification ---------------------------- */

  async verifyCase(
    case_id: CaseId,
  ): Promise<{ ok: boolean; caseDir: string; report?: EvidenceReport; manifest?: EvidenceManifest }> {
    return this.verifyCaseInternal(case_id);
  }

  private async verifyCaseInternal(
    caseIdRaw: unknown,
  ): Promise<{ ok: boolean; caseDir: string; report?: EvidenceReport; manifest?: EvidenceManifest }> {
    if (typeof caseIdRaw !== 'string' || !isValidId(caseIdRaw)) return { ok: false, caseDir: '' };
    const caseId: string = caseIdRaw;
    if (this.evidenceRootReal === null) return { ok: false, caseDir: '' };
    const nominal = path.join(this.evidenceRootReal, caseId);
    const dir = await this.resolveCaseDir(caseId);
    if (!dir.ok) {
      if (dir.reason === 'unsafe')
        throw this.integrityFailed(caseId, [{ path: caseId, reason: 'invalid_path' }]);
      return { ok: false, caseDir: nominal };
    }
    const caseDir = dir.caseDir;
    const reportRead = await readJsonUnderCase(caseDir, 'report.json');
    if (!reportRead.ok) {
      if (reportRead.missing) return { ok: false, caseDir };
      throw this.integrityFailed(caseId, [
        { path: 'report.json', reason: reportRead.badJson ? 'unparseable' : 'invalid_path' },
      ]);
    }
    const reportVal = reportRead.value;
    if (!isRecord(reportVal)) {
      throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    if (reportVal['complete'] !== true) {
      // 没有有效完成标记：按不完整返回，调用方决定 EVIDENCE_NOT_FOUND。
      if (reportVal['complete'] === false) return { ok: false, caseDir };
      throw this.integrityFailed(caseId, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    const reportErrors = validateReportStructure(reportVal, caseId);
    if (reportErrors.length > 0) throw this.integrityFailed(caseId, reportErrors);
    const report = reportVal as unknown as EvidenceReport;

    const manifestRead = await readJsonUnderCase(caseDir, 'manifest.json');
    if (!manifestRead.ok) {
      throw this.integrityFailed(caseId, [
        {
          path: 'manifest.json',
          reason: manifestRead.missing ? 'missing' : manifestRead.badJson ? 'unparseable' : 'invalid_path',
        },
      ]);
    }
    const structural = validateManifestStructure(manifestRead.value, caseId, report.status);
    if (structural.length > 0) throw this.integrityFailed(caseId, structural);
    const manifest = manifestRead.value as unknown as EvidenceManifest;
    const mismatches: Mismatch[] = [];

    // 逐条校验清单文件：路径安全、无符号链接/重解析点、存在、大小与 sha256。
    const pathSet = new Set<string>();
    for (const file of manifest.files) {
      pathSet.add(file.path);
      const resolved = await resolveFileNoSymlinks(caseDir, file.path);
      if (!resolved.ok) {
        mismatches.push({
          path: file.path,
          reason: resolved.reason === 'missing' ? 'missing' : 'invalid_path',
        });
        continue;
      }
      let data: Uint8Array;
      try {
        data = asUint8ArrayView(await fs.readFile(resolved.fullPath));
      } catch (error) {
        mismatches.push({
          path: file.path,
          reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'invalid_path',
        });
        continue;
      }
      // 大小与哈希都报告，便于定位篡改类型；任一不符即失败。
      if (data.length !== file.bytes) mismatches.push({ path: file.path, reason: 'size_mismatch' });
      if (hashSha256(data) !== file.sha256) mismatches.push({ path: file.path, reason: 'sha256_mismatch' });
    }

    // report 内部引用：evidence 完成信息、health_path、steps[].artifacts 与 failure_context 路径。
    if (report.health_path !== 'health.json' || !pathSet.has('health.json')) {
      mismatches.push({ path: 'health.json', reason: 'section_mismatch' });
    }
    mismatches.push(...collectReportReferenceMismatches(report, caseId, pathSet));

    // 扫描实际目录：未列入清单的普通文件、残留 .work/.tmp-*、符号链接均为完整性失败。
    const entries = await walkTreeNoFollow(caseDir);
    for (const entry of entries) {
      const base = path.posix.basename(entry.rel);
      if (entry.kind === 'symlink' || entry.kind === 'other') {
        mismatches.push({ path: entry.rel, reason: 'invalid_path' });
        continue;
      }
      if (entry.kind === 'dir') {
        if (entry.rel === '.work' || base === '.work' || base.startsWith('.tmp-')) {
          mismatches.push({ path: entry.rel, reason: 'unexpected_file' });
        }
        continue;
      }
      if (OS_METADATA.has(base.toLowerCase())) continue;
      if (entry.rel === 'manifest.json') continue;
      if (!pathSet.has(entry.rel)) mismatches.push({ path: entry.rel, reason: 'unexpected_file' });
    }

    const deduped = dedupeMismatches(mismatches);
    if (deduped.length > 0) throw this.integrityFailed(caseId, deduped);
    return { ok: true, caseDir, report, manifest };
  }

  async readCase(case_id: CaseId): Promise<ReadCaseEvidence> {
    if (!isValidId(case_id)) throw this.evidenceNotFound('not_found');
    if (this.evidenceRootReal === null) throw this.evidenceNotFound('not_found');
    if (this.activeCases.has(case_id)) throw this.evidenceNotFound('in_progress');
    const dir = await this.resolveCaseDir(case_id);
    if (!dir.ok) {
      if (dir.reason === 'unsafe')
        throw this.integrityFailed(case_id, [{ path: case_id, reason: 'invalid_path' }]);
      throw this.evidenceNotFound('not_found');
    }
    const result = await this.verifyCaseInternal(case_id);
    if (result.ok && result.report !== undefined && result.manifest !== undefined) {
      return { report: result.report, manifest: result.manifest };
    }
    throw this.evidenceNotFound('incomplete');
  }

  async listForCase(
    case_id: CaseId,
    opts: { limit: number; kind?: ArtifactMeta['kind'] },
  ): Promise<{ items: ArtifactMeta[]; total: number; truncated: boolean }> {
    if (!isValidId(case_id)) throw this.evidenceNotFound('not_found');
    if (this.evidenceRootReal === null) throw this.evidenceNotFound('not_found');
    if (this.activeCases.has(case_id)) throw this.evidenceNotFound('in_progress');
    const dir = await this.resolveCaseDir(case_id);
    if (!dir.ok) {
      if (dir.reason === 'unsafe')
        throw this.integrityFailed(case_id, [{ path: case_id, reason: 'invalid_path' }]);
      throw this.evidenceNotFound('not_found');
    }
    const caseDir = dir.caseDir;
    const reportRead = await readJsonUnderCase(caseDir, 'report.json');
    if (!reportRead.ok) {
      if (reportRead.missing) throw this.evidenceNotFound('incomplete');
      throw this.integrityFailed(case_id, [
        { path: 'report.json', reason: reportRead.badJson ? 'unparseable' : 'invalid_path' },
      ]);
    }
    const reportVal = reportRead.value;
    if (!isRecord(reportVal))
      throw this.integrityFailed(case_id, [{ path: 'report.json', reason: 'section_mismatch' }]);
    if (reportVal['complete'] !== true) throw this.evidenceNotFound('incomplete');
    if (reportVal['case_id'] !== case_id) {
      throw this.integrityFailed(case_id, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    const status = reportVal['status'];
    if (status !== 'passed' && status !== 'failed' && status !== 'cancelled') {
      throw this.integrityFailed(case_id, [{ path: 'report.json', reason: 'section_mismatch' }]);
    }
    const manifestRead = await readJsonUnderCase(caseDir, 'manifest.json');
    if (!manifestRead.ok) {
      throw this.integrityFailed(case_id, [
        {
          path: 'manifest.json',
          reason: manifestRead.missing ? 'missing' : manifestRead.badJson ? 'unparseable' : 'invalid_path',
        },
      ]);
    }
    const structural = validateManifestStructure(manifestRead.value, case_id, status);
    if (structural.length > 0) throw this.integrityFailed(case_id, structural);
    const manifest = manifestRead.value as unknown as EvidenceManifest;
    const rawLimit =
      typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50;
    const limit = Math.min(200, Math.max(1, rawLimit));
    const kindFilter = opts?.kind;
    const generatedAt = manifest.generated_at;
    const allMetas: ArtifactMeta[] = [];
    for (const record of manifest.files) {
      const rec = attachmentRecordFromManifest(record, generatedAt);
      if (kindFilter !== undefined && rec.metaKind !== kindFilter) continue;
      const meta: ArtifactMeta = {
        uri: rec.uri,
        sha256: rec.sha256,
        bytes: rec.bytes,
        media_type: rec.mime,
        kind: rec.metaKind,
        case_id,
        redacted: true,
        stale: rec.stale,
        created_at_ms: generatedAt,
        retention_expires_at_ms: generatedAt + this.retentionMs,
      };
      allMetas.push(meta);
    }
    const total = allMetas.length;
    const items = allMetas.slice(0, limit);
    return { items, total, truncated: total > items.length };
  }

  async getFailureContext(case_id: CaseId): Promise<FailureContext | null> {
    try {
      const { report } = await this.readCase(case_id);
      return report.failure_context ?? null;
    } catch {
      return null;
    }
  }

  /* -------------------------------- cleanup ------------------------------- */

  async cleanup(opts: {
    now_ms: number;
    now_wall_ms: number;
    active_case_ids: readonly CaseId[];
    protected_uris?: readonly ArtifactUri[];
  }): Promise<{ removed_cases: number; freed_bytes: number; skipped_active: number }> {
    return this.withLock(() => this.cleanupInternal(opts));
  }

  private async cleanupInternal(opts: {
    now_ms: number;
    now_wall_ms: number;
    active_case_ids: readonly CaseId[];
    protected_uris?: readonly ArtifactUri[];
  }): Promise<{ removed_cases: number; freed_bytes: number; skipped_active: number }> {
    if (!this.initialized) return { removed_cases: 0, freed_bytes: 0, skipped_active: 0 };
    const now =
      typeof opts.now_wall_ms === 'number' && Number.isFinite(opts.now_wall_ms)
        ? opts.now_wall_ms
        : this.wallNow();
    // 仅用 now_wall_ms 判断证据保留期；now_ms 保留给调用方与活动缓存节流语义（同一墙钟口径）。
    void opts.now_ms;
    const protectedCaseIds = new Set<string>();
    if (Array.isArray(opts.active_case_ids)) {
      for (const id of opts.active_case_ids) if (typeof id === 'string') protectedCaseIds.add(id);
    }
    for (const id of this.activeCases) protectedCaseIds.add(id);
    const protectedUris = new Set<string>();
    if (Array.isArray(opts.protected_uris)) {
      for (const uri of opts.protected_uris) {
        if (typeof uri !== 'string') continue;
        protectedUris.add(uri);
        const parsed = parseArtifactUri(uri);
        if (parsed !== null && (parsed.kind === 'evidence-file' || parsed.kind === 'evidence-package')) {
          protectedCaseIds.add(parsed.case_id);
        }
      }
    }
    // 活动产物清理与证据清理互不影响；活动产物过期项在此同步回收。
    await this.cleanupActiveUnlocked(now, protectedUris);

    if (this.evidenceRootReal === null) return { removed_cases: 0, freed_bytes: 0, skipped_active: 0 };
    const root = this.evidenceRootReal;
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return { removed_cases: 0, freed_bytes: 0, skipped_active: 0 };
    }
    const cases: CaseDirInfo[] = [];
    let skippedActive = 0;
    for (const entry of entries) {
      const name = entry.name;
      if (name === '.trash') continue;
      if (!isValidId(name)) continue;
      const dir = path.join(root, name);
      let stat: Stats;
      try {
        stat = await fs.lstat(dir);
      } catch {
        continue;
      }
      // 符号链接/非目录绝不删除也绝不跟随。
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const size = await directorySizeNoFollow(dir);
      if (protectedCaseIds.has(name)) {
        skippedActive += 1;
        cases.push({ case_id: name, dir, size, ts: 0, protected: true });
        continue;
      }
      const ts = await this.readCaseRetentionTimestamp(dir, name);
      cases.push({ case_id: name, dir, size, ts, protected: false });
    }

    let total = 0;
    for (const info of cases) total += info.size;
    let removedCases = 0;
    let freedBytes = 0;
    const removedIds = new Set<string>();
    const failedIds = new Set<string>();

    const tryRemove = async (info: CaseDirInfo): Promise<boolean> => {
      if (info.protected || removedIds.has(info.case_id) || failedIds.has(info.case_id)) return false;
      if (this.activeCases.has(info.case_id) || protectedCaseIds.has(info.case_id)) {
        info.protected = true;
        return false;
      }
      const ok = await this.removeCaseDir(info);
      if (ok) {
        removedIds.add(info.case_id);
        total -= info.size;
        removedCases += 1;
        freedBytes += info.size;
        const state = this.cases.get(info.case_id);
        if (state === undefined || state.phase !== 'open') this.cases.delete(info.case_id);
      } else {
        failedIds.add(info.case_id);
      }
      return ok;
    };

    // 保留期：完成/开始时间超过 retention_days 的终态或陈旧不完整目录从最旧开始清理。
    const byAge = [...cases].sort(
      (a, b) => a.ts - b.ts || (a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0),
    );
    for (const info of byAge) {
      if (info.protected) continue;
      if (now - info.ts > this.retentionMs) await tryRemove(info);
    }
    // 容量：仅计 case 目录；从最旧的非活动 case 开始淘汰直到不超过 max_total_mb。
    while (total > this.maxTotalBytes) {
      const candidates = cases
        .filter((info) => !info.protected && !removedIds.has(info.case_id) && !failedIds.has(info.case_id))
        .sort((a, b) => a.ts - b.ts || (a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0));
      const victim = candidates[0];
      if (victim === undefined) break;
      const ok = await tryRemove(victim);
      if (!ok && !victim.protected) failedIds.add(victim.case_id);
    }
    await this.purgeTrash();
    this.log('info', 'cleanup.completed', {
      removed_cases: removedCases,
      freed_bytes: freedBytes,
      skipped_active: skippedActive,
    });
    return { removed_cases: removedCases, freed_bytes: freedBytes, skipped_active: skippedActive };
  }

  private async readCaseRetentionTimestamp(caseDir: string, caseId: string): Promise<number> {
    // 完成证据以 report.finished_at 为准；不完整优先 incomplete.finished_at，其次 run.started_at，最后目录 mtime。
    const reportRead = await readJsonUnderCase(caseDir, 'report.json');
    if (reportRead.ok && isRecord(reportRead.value)) {
      const value = reportRead.value;
      if (
        value['complete'] === true &&
        value['case_id'] === caseId &&
        typeof value['finished_at'] === 'number' &&
        Number.isFinite(value['finished_at'])
      ) {
        return value['finished_at'];
      }
    }
    const incompleteRead = await readJsonUnderCase(caseDir, 'incomplete.json');
    if (incompleteRead.ok && isRecord(incompleteRead.value)) {
      const finished = incompleteRead.value['finished_at'];
      if (typeof finished === 'number' && Number.isFinite(finished)) return finished;
    }
    const runRead = await readJsonUnderCase(caseDir, 'run.json');
    if (runRead.ok && isRecord(runRead.value)) {
      const started = runRead.value['started_at'];
      if (typeof started === 'number' && Number.isFinite(started)) return started;
    }
    try {
      const stat = await fs.stat(caseDir);
      return stat.mtimeMs;
    } catch {
      return 0;
    }
  }

  private async removeCaseDir(info: CaseDirInfo): Promise<boolean> {
    const root = this.evidenceRootReal;
    if (root === null) return false;
    try {
      if (this.activeCases.has(info.case_id)) return false;
      const srcStat = await fs.lstat(info.dir);
      if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) return false;
      const trashDir = path.join(root, '.trash');
      if (!isInside(root, trashDir) || !isInside(root, info.dir)) return false;
      await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
      const trashStat = await fs.lstat(trashDir);
      if (trashStat.isSymbolicLink() || !trashStat.isDirectory()) return false;
      const target = path.join(trashDir, `${info.case_id}-${randomUUID()}`);
      if (!isInside(trashDir, target)) return false;
      // 先原子移入隔离区（同卷 rename），再递归删除；删除失败留待下轮清理。
      await fs.rename(info.dir, target);
      try {
        await fs.rm(target, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // 残留 .trash 不参与容量/保留统计，purgeTrash 会在后续清理中重试。
      }
      return true;
    } catch {
      // 被占用/权限不足：跳过并等待下轮重试，不阻塞正常运行。
      return false;
    }
  }

  private async purgeTrash(): Promise<void> {
    const root = this.evidenceRootReal;
    if (root === null) return;
    const trashDir = path.join(root, '.trash');
    try {
      const stat = await fs.lstat(trashDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      const entries = await fs.readdir(trashDir);
      for (const name of entries) {
        const target = path.join(trashDir, name);
        if (!isInside(trashDir, target)) continue;
        try {
          const targetStat = await fs.lstat(target);
          if (targetStat.isSymbolicLink()) await fs.unlink(target);
          else await fs.rm(target, { recursive: true, force: true, maxRetries: 2 });
        } catch {
          // 占用中的残留下次重试。
        }
      }
    } catch {
      // .trash 不存在或不可读：忽略。
    }
  }

  /* ----------------------------- active cleanup --------------------------- */

  async cleanupActive(
    now_wall_ms?: number,
    protected_uris?: readonly ArtifactUri[],
  ): Promise<{ removed: number; freed_bytes: number }> {
    return this.withLock(() => this.cleanupActiveUnlocked(now_wall_ms, protected_uris));
  }

  private async cleanupActiveUnlocked(
    nowInput?: number,
    protectedUris?: Iterable<string>,
  ): Promise<{ removed: number; freed_bytes: number }> {
    const now = typeof nowInput === 'number' && Number.isFinite(nowInput) ? nowInput : this.wallNow();
    const protectedSet = new Set<string>();
    if (protectedUris !== undefined) for (const uri of protectedUris) protectedSet.add(uri);
    const victims: ActiveEntry[] = [];
    for (const entry of this.activeEntries.values()) {
      if (entry.pinned) continue;
      if (protectedSet.has(entry.uri)) continue;
      if (now >= entry.expiresAtMs) victims.push(entry);
    }
    let freed = 0;
    for (const entry of victims) {
      this.activeEntries.delete(entry.uri);
      freed += entry.meta.bytes;
    }
    await this.unlinkActivePaths(victims.map((entry) => entry.internalPath));
    return { removed: victims.length, freed_bytes: freed };
  }

  /* --------------------------------- dispose ------------------------------ */

  async dispose(): Promise<void> {
    return this.withLock(async () => {
      const root = this.activeRootReal;
      const paths = [...this.activeEntries.values()].map((entry) => entry.internalPath);
      this.activeEntries.clear();
      await this.unlinkActivePaths(paths);
      if (root !== null) {
        try {
          // 清空活动缓存目录；证据根与未完成证据完全不动。
          await fs.rm(root, { recursive: true, force: true });
        } catch {
          // 删除失败不影响 dispose 幂等返回。
        }
      }
      this.activeCases.clear();
      this.cases.clear();
      this.activeRootReal = null;
      this.initialized = false;
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Manifest / report structure validation                                     */
/* -------------------------------------------------------------------------- */

function validateReportStructure(report: Record<string, unknown>, caseId: string): Mismatch[] {
  const mismatches: Mismatch[] = [];
  const section = (name: string): void => {
    mismatches.push({ path: name, reason: 'section_mismatch' });
  };
  if (report['schema_version'] !== 1) section('report.json');
  if (report['case_id'] !== caseId) section('report.json');
  if (report['dsl_version'] !== 1) section('report.json');
  if (report['status'] !== 'passed' && report['status'] !== 'failed' && report['status'] !== 'cancelled')
    section('report.json');
  for (const key of ['case_name', 'case_hash', 'plugin_version', 'finish_reason', 'principal_id'] as const) {
    if (typeof report[key] !== 'string') {
      section('report.json');
      break;
    }
  }
  if (typeof report['started_at'] !== 'number' || !Number.isFinite(report['started_at']))
    section('report.json');
  if (typeof report['finished_at'] !== 'number' || !Number.isFinite(report['finished_at']))
    section('report.json');
  if (!isRecord(report['summary'])) section('report.json');
  if (!Array.isArray(report['steps'])) section('report.json');
  if (!Array.isArray(report['action_chain'])) section('report.json');
  // 可空字段允许缺省或 null；只有存在且类型错误时才判不自洽。
  if (
    report['failure_context'] !== undefined &&
    report['failure_context'] !== null &&
    !isRecord(report['failure_context'])
  ) {
    section('report.json');
  }
  if (report['health_path'] !== 'health.json') section('report.json');
  if (!isRedactionMeta(report['redaction'])) section('report.json');
  const evidence = report['evidence'];
  if (
    !isRecord(evidence) ||
    evidence['status'] !== 'complete' ||
    evidence['report_path'] !== 'report.json' ||
    evidence['manifest_uri'] !== evidenceFileUri(caseId, 'manifest.json')
  ) {
    section('report.json');
  }
  return mismatches;
}

function validateManifestStructure(manifest: unknown, caseId: string, reportStatus: string): Mismatch[] {
  const mismatches: Mismatch[] = [];
  const top = (): void => {
    mismatches.push({ path: 'manifest.json', reason: 'section_mismatch' });
  };
  if (!isRecord(manifest)) {
    mismatches.push({ path: 'manifest.json', reason: 'unparseable' });
    return mismatches;
  }
  if (manifest['schema_version'] !== 1) top();
  if (manifest['complete'] !== true) top();
  if (manifest['case_id'] !== caseId) top();
  const caseStatus = manifest['case_status'];
  if (caseStatus !== 'passed' && caseStatus !== 'failed' && caseStatus !== 'cancelled') top();
  else if (caseStatus !== reportStatus) top();
  if (typeof manifest['generated_at'] !== 'number' || !Number.isFinite(manifest['generated_at'])) top();
  if (!isRedactionMeta(manifest['redaction'])) top();
  const generator = manifest['generator'];
  if (
    !isRecord(generator) ||
    typeof generator['name'] !== 'string' ||
    typeof generator['version'] !== 'string'
  )
    top();
  // omitted/truncated 可缺省（默认 []），存在时必须是数组。
  if (
    manifest['omitted'] !== undefined &&
    manifest['omitted'] !== null &&
    !Array.isArray(manifest['omitted'])
  )
    top();
  if (
    manifest['truncated'] !== undefined &&
    manifest['truncated'] !== null &&
    !Array.isArray(manifest['truncated'])
  )
    top();
  const filesRaw = manifest['files'];
  if (!Array.isArray(filesRaw)) {
    top();
    return mismatches;
  }
  const seen = new Set<string>();
  let computedBytes = 0;
  for (const rawEntry of filesRaw) {
    if (!isRecord(rawEntry)) {
      mismatches.push({ path: 'manifest.json', reason: 'section_mismatch' });
      continue;
    }
    const entryPath = rawEntry['path'];
    const safePath = typeof entryPath === 'string' ? entryPath.slice(0, 256) : 'manifest.json';
    if (typeof entryPath !== 'string' || validateRelativePath(entryPath) === null) {
      mismatches.push({ path: safePath, reason: 'invalid_path' });
      continue;
    }
    if (entryPath === 'manifest.json') {
      mismatches.push({ path: 'manifest.json', reason: 'section_mismatch' });
      continue;
    }
    if (seen.has(entryPath)) {
      mismatches.push({ path: entryPath, reason: 'section_mismatch' });
      continue;
    }
    seen.add(entryPath);
    let entryOk = true;
    if (typeof rawEntry['kind'] !== 'string' || rawEntry['kind'].length === 0) entryOk = false;
    if (typeof rawEntry['mime'] !== 'string' || rawEntry['mime'].length === 0) entryOk = false;
    const bytes = rawEntry['bytes'];
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) entryOk = false;
    else computedBytes += bytes;
    const sha = rawEntry['sha256'];
    if (typeof sha !== 'string' || !HASH_RE.test(sha)) entryOk = false;
    if (rawEntry['redacted'] !== true) entryOk = false;
    if (rawEntry['stale'] !== undefined && typeof rawEntry['stale'] !== 'boolean') entryOk = false;
    if (
      rawEntry['step'] !== undefined &&
      !(
        typeof rawEntry['step'] === 'number' &&
        Number.isSafeInteger(rawEntry['step']) &&
        rawEntry['step'] >= 1
      )
    )
      entryOk = false;
    if (
      rawEntry['phase'] !== undefined &&
      rawEntry['phase'] !== 'before' &&
      rawEntry['phase'] !== 'after' &&
      rawEntry['phase'] !== 'failure'
    )
      entryOk = false;
    if (rawEntry['tree_hash'] !== undefined && typeof rawEntry['tree_hash'] !== 'string') entryOk = false;
    if (rawEntry['action_overlay'] !== undefined) {
      if (
        parseActionOverlay(rawEntry['action_overlay']) === null ||
        rawEntry['phase'] !== 'before' ||
        typeof rawEntry['mime'] !== 'string' ||
        !rawEntry['mime'].startsWith('image/')
      ) {
        entryOk = false;
      }
    }
    if (rawEntry['uri'] !== evidenceFileUri(caseId, entryPath)) entryOk = false;
    if (!entryOk) mismatches.push({ path: entryPath, reason: 'section_mismatch' });
  }
  if (!seen.has('report.json')) mismatches.push({ path: 'report.json', reason: 'section_mismatch' });
  const totals = manifest['totals'];
  if (!isRecord(totals) || totals['files'] !== filesRaw.length || totals['bytes'] !== computedBytes) {
    top();
  }
  return mismatches;
}

function dedupeMismatches(mismatches: readonly Mismatch[]): Mismatch[] {
  const seen = new Set<string>();
  const out: Mismatch[] = [];
  for (const mismatch of mismatches) {
    const key = `${mismatch.path}\u0000${mismatch.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mismatch);
  }
  return out;
}

function normalizeEvidenceRef(raw: unknown, caseId: string): { ok: true; path: string } | { ok: false } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) return { ok: false };
  if (raw.startsWith(URI_SCHEME)) {
    const parsed = parseArtifactUri(raw);
    if (parsed === null || parsed.kind !== 'evidence-file' || parsed.case_id !== caseId) return { ok: false };
    return { ok: true, path: parsed.path };
  }
  if (validateRelativePath(raw) === null) return { ok: false };
  return { ok: true, path: raw };
}

function collectReportReferenceMismatches(
  report: EvidenceReport,
  caseId: string,
  pathSet: ReadonlySet<string>,
): Mismatch[] {
  const refs: Array<{ raw: unknown; owner: string }> = [];
  if (Array.isArray(report.steps)) {
    for (const step of report.steps) {
      if (!isRecord(step)) continue;
      const artifacts = step['artifacts'];
      if (!Array.isArray(artifacts)) continue;
      for (const raw of artifacts) refs.push({ raw, owner: 'step' });
    }
  }
  const fc: unknown = report.failure_context;
  if (isRecord(fc)) {
    const artifactPaths = fc['artifact_paths'];
    if (isRecord(artifactPaths)) {
      refs.push({ raw: artifactPaths['last_static_image'], owner: 'failure' });
      refs.push({ raw: artifactPaths['last_static_tree'], owner: 'failure' });
    }
    const lastStatic = fc['last_static'];
    if (isRecord(lastStatic)) {
      refs.push({ raw: lastStatic['image_path'], owner: 'failure' });
      refs.push({ raw: lastStatic['tree_path'], owner: 'failure' });
    }
    const health = fc['health'];
    if (isRecord(health)) refs.push({ raw: health['health_path'], owner: 'failure' });
  }
  const mismatches: Mismatch[] = [];
  for (const ref of refs) {
    if (ref.raw === null || ref.raw === undefined) continue;
    const normalized = normalizeEvidenceRef(ref.raw, caseId);
    if (!normalized.ok) {
      mismatches.push({
        path: typeof ref.raw === 'string' ? ref.raw.slice(0, 256) : ref.owner,
        reason: 'section_mismatch',
      });
      continue;
    }
    if (!pathSet.has(normalized.path)) mismatches.push({ path: normalized.path, reason: 'section_mismatch' });
  }
  return mismatches;
}

function artifactRecordFromAttachment(caseId: string, record: AttachmentRecord): EvidenceArtifactRecord {
  const out: EvidenceArtifactRecord = {
    path: record.path,
    kind: record.kind,
    mime: record.mime,
    bytes: record.bytes,
    sha256: record.sha256,
    redacted: true,
    stale: record.stale,
    uri: evidenceFileUri(caseId, record.path),
  };
  if (record.step !== undefined) out.step = record.step;
  if (record.phase !== undefined) out.phase = record.phase;
  if (record.tree_hash !== undefined) out.tree_hash = record.tree_hash;
  if (record.action_overlay !== undefined) out.action_overlay = record.action_overlay;
  return out;
}

function attachmentRecordFromManifest(record: EvidenceArtifactRecord, generatedAt: number): AttachmentRecord {
  const out: AttachmentRecord = {
    path: record.path,
    uri: record.uri,
    kind: record.kind,
    mime: record.mime,
    bytes: record.bytes,
    sha256: record.sha256,
    stale: record.stale === true,
    metaKind: metaKindForEvidence(record.kind, record.path),
    created_at_ms: generatedAt,
  };
  if (record.step !== undefined) out.step = record.step;
  if (record.phase !== undefined) out.phase = record.phase;
  if (record.tree_hash !== undefined) out.tree_hash = record.tree_hash;
  if (record.action_overlay !== undefined) {
    const overlay = parseActionOverlay(record.action_overlay);
    if (overlay !== null) out.action_overlay = overlay;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createFsArtifactStore(opts: FsArtifactStoreOptions = {}): FsArtifactStore {
  return new FsArtifactStore(opts);
}

export default FsArtifactStore;
