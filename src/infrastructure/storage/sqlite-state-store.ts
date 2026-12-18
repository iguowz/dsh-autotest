import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

import { AutomationError } from '../../contracts/errors.js';
import type { ErrorCode, SafeDetail } from '../../contracts/errors.js';
import { AUDIT_MAX_ENTRIES, AUDIT_RETENTION_MS, DEFAULT_LIST_LIMIT } from '../../contracts/constants.js';
import type {
  ActionName,
  AuditRecord,
  CaseDefinitionRecord,
  CaseId,
  CaseRun,
  CommandRecord,
  CommandScope,
  CommandStatus,
  ElementMemoryContext,
  ElementMemoryRecord,
  ScheduleRecord,
  TaskRunItemRecord,
  TaskRunRecord,
  TaskSource,
  WorkbenchSettingRecord,
} from '../../contracts/types.js';
import type {
  AuditFilter,
  CaseFinishPatch,
  CommandAcceptInput,
  CommandFinishPatch,
  ElementMemoryFacet,
  ElementMemoryQuery,
  StateStorePort,
  StateStoreTx,
} from '../../ports/state-store.js';
import type { Clock, LoggerPort, TimerHandle } from '../../ports/core.js';
import { MAX_SCHEMA_VERSION, MIGRATIONS } from './migrations.js';
import { acquireStateLock } from './file-lock.js';
import type { StateLockHandle } from './file-lock.js';
import { storeAutomationError, storeClosedError } from './store-errors.js';

// ---------------------------------------------------------------------------
// 常量与外部辅助
// ---------------------------------------------------------------------------

const SYSTEM_CLOCK: Clock = {
  wall_now_ms: (): number => Date.now(),
  mono_now_ms: (): number => performance.now(),
  setTimeout: (callback: () => void, delay_ms: number): TimerHandle => {
    // 默认时钟只作为未注入 Clock 时的兜底；生产路径必须由组合根注入。
    const timer = setTimeout(callback, delay_ms);
    return {
      cancel: (): void => {
        clearTimeout(timer);
      },
    };
  },
};

const STATE_DB_FILE = 'state.sqlite3';
const STATE_LOCK_FILE = 'state.lock';

const REQUEST_SAFE_MAX_BYTES = 1024;
const RESULT_SAFE_MAX_BYTES = 2048;
const ERROR_MESSAGE_MAX_BYTES = 512;
const ERROR_DETAILS_MAX_BYTES = 1024;
const CASE_ERROR_MAX_BYTES = 2048;
const AUDIT_DETAILS_MAX_BYTES = 1024;

const RECOVERY_ERROR_MESSAGE =
  '进程中断导致命令结果不确定；禁止自动重放，请重新观察后再决定是否以新的 cmd_id 重试。';
const CANCELLED_ERROR_MESSAGE = '命令在派发前已取消，未派发。';
const TIMEOUT_CANCELLED_ERROR_MESSAGE = '命令在派发前等待超时，已撤销，未派发。';
// DDL 同时约束 uncertain 必须有 epoch/fence/prepared_at/dispatching_at；对 accepted/prepared 的启动恢复
// 这些冻结计划字段原本为空，只能写入保留语义的占位值以满足规范 DDL（真实是否派发见 result_safe.dispatched）。
const RECOVERY_PLACEHOLDER_EPOCH = 'recovered_uncertain';

type StoreState = 'new' | 'opening' | 'open' | 'closing' | 'closed';
type DbAuditOutcome = 'ok' | 'denied' | 'error' | 'cancelled' | 'uncertain';
type SqlValue = string | number | null;

interface TxGuard {
  active: boolean;
}

interface AppliedMigrationRow {
  version: number;
  name: string;
  checksum: string;
  applied_at: number;
}

interface CommandRow {
  target_id: string;
  principal_id: string;
  cmd_id: string;
  fingerprint: string;
  fingerprint_version: number;
  status: string;
  action: string;
  lease_id: string;
  epoch: string | null;
  fence: number | null;
  case_id: string | null;
  request_safe_json: string;
  result_safe_json: string | null;
  error_code: string | null;
  error_message_safe: string | null;
  error_details_safe_json: string | null;
  created_at: number;
  prepared_at: number | null;
  dispatching_at: number | null;
  completed_at: number | null;
  recovered_at: number | null;
}

interface CaseRow {
  case_id: string;
  case_hash: string;
  case_name_safe: string;
  dsl_version: number;
  status: string;
  finish_reason: string | null;
  error_safe_json: string | null;
  principal_id: string;
  target_id: string | null;
  target_kind: string | null;
  epoch: string | null;
  lease_id: string | null;
  plugin_version: string;
  dsh_version: string | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  evidence_status: string;
  evidence_root: string;
  evidence_rel_dir: string;
  evidence_uri: string;
  report_uri: string | null;
  steps_total: number;
  steps_passed: number;
  steps_failed: number;
  steps_not_run: number;
  steps_cancelled: number;
}

interface ElementMemoryRow {
  memory_key: string;
  context_hash: string;
  context_safe_json: string;
  candidates_safe_json: string;
  role: string;
  label_safe: string | null;
  created_at: number;
  last_used_at: number;
  hits: number;
  misses: number;
  last_failure_at: number | null;
  last_failure_reason: string | null;
}

interface CaseDefinitionRow {
  definition_id: string;
  name: string;
  dsl_json: string;
  case_hash: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface WorkbenchSettingRow {
  setting_key: string;
  value_json: string;
  revision: number;
  updated_at: number;
  updated_by: string;
}

interface TaskRunRow {
  run_id: string;
  name: string;
  source_type: string;
  source_id: string;
  source_name: string;
  trigger: string;
  schedule_id: string | null;
  status: string;
  total_items: number;
  passed_items: number;
  failed_items: number;
  cancelled_items: number;
  running_items: number;
  queued_items: number;
  progress: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
  cancel_requested: number;
  principal_id: string;
}

interface TaskRunItemRow {
  run_id: string;
  item_index: number;
  target_id: string;
  target_name: string;
  target_kind: string | null;
  target_transport: string | null;
  status: string;
  progress: number;
  step_index: number;
  step_total: number;
  case_id: string | null;
  finish_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
}

interface ScheduleRow {
  schedule_id: string;
  name: string;
  description: string;
  enabled: number;
  frequency: string;
  hour: number;
  minute: number;
  source_type: string;
  source_id: string;
  revision: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_status: string | null;
  created_at: number;
  updated_at: number;
}

interface AuditRow {
  audit_seq: number;
  occurred_at: number;
  event_type: string;
  actor_principal_id: string | null;
  actor_kind: string | null;
  target_id: string | null;
  session_id: string | null;
  epoch: string | null;
  lease_id: string | null;
  fence: number | null;
  cmd_id: string | null;
  case_id: string | null;
  action: string | null;
  outcome: string;
  error_code: string | null;
  duration_ms: number | null;
  details_safe_json: string;
}

interface CaseCursorValue {
  started_at: number;
  case_id: string;
}

interface TaskRunCursorValue {
  created_at: number;
  run_id: string;
}

export interface SqliteStateStoreOptions {
  /** 插件数据目录；状态库固定落在 `<data_dir>/automation/` 下。 */
  data_dir?: string | undefined;
  /** 注入墙钟；清理轮转使用 wall_now_ms。未注入时使用系统时钟兜底。 */
  clock?: Clock | undefined;
  logger?: LoggerPort | undefined;
  bootId?: string | undefined;
  auditMaxEntries?: number | undefined;
  auditRetentionMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// 纯校验辅助
// ---------------------------------------------------------------------------

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  // 非正数/非整数视为未配置；配置层应先拒绝非法值，这里只做安全兜底避免无界增长。
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) return Math.floor(value);
  return fallback;
}

function nonNegativeNumberOr(value: number | undefined, fallback: number): number {
  // 审计保留期允许 0（仅由显式 prune/配置使用），负数回退默认值。
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return fallback;
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function invalidStoreInput(reason: string, message: string, column?: string): AutomationError {
  // 入参不合法属于调用方契约问题，抛出 INVALID_ARGUMENT 并附稳定子原因，绝不写坏 DDL CHECK。
  const details: Record<string, SafeDetail> = { reason };
  if (column !== undefined) details['column'] = column;
  return new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details });
}

function limitExceeded(column: string, maxBytes: number): AutomationError {
  // 安全投影超限必须拒绝而不是截断（截断可能把敏感/误导性前缀落库）。
  return new AutomationError('RESOURCE_LIMIT', '状态库字段超过长度上限', {
    retryable: false,
    details: { reason: 'state_store_limit_exceeded', column, max_bytes: maxBytes },
  });
}

function assertJsonColumn(value: unknown, maxBytes: number, column: string): string {
  // 先校验类型与 UTF-8 字节数，再用 JSON.parse 验证语法；SQLite 端仍有 json_valid CHECK 兜底。
  if (typeof value !== 'string') {
    throw invalidStoreInput('invalid_store_input', '状态库 JSON 字段必须为字符串', column);
  }
  if (utf8ByteLength(value) > maxBytes) throw limitExceeded(column, maxBytes);
  try {
    JSON.parse(value);
  } catch {
    throw invalidStoreInput('invalid_json', '状态库 JSON 字段不是合法 JSON', column);
  }
  return value;
}

function assertOptionalJsonColumn(value: unknown, maxBytes: number, column: string): string | null {
  // null/undefined 表示该列可空；其余值按 JSON 列严格校验。
  if (value === null || value === undefined) return null;
  return assertJsonColumn(value, maxBytes, column);
}

function assertOptionalMessage(value: unknown, column: string): string | null {
  // 与 DDL 的 length(CAST(error_message_safe AS BLOB)) <= 512 保持一致。
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw invalidStoreInput('invalid_store_input', '错误消息字段必须为字符串', column);
  }
  if (utf8ByteLength(value) > ERROR_MESSAGE_MAX_BYTES) throw limitExceeded(column, ERROR_MESSAGE_MAX_BYTES);
  return value;
}

function asFiniteNumber(value: unknown, column: string): number {
  // 时间与计数写入 SQLite INTEGER；非有限数值提前拒绝，避免绑定异常或语义漂移。
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidStoreInput('invalid_store_input', '状态库数值字段必须为有限数字', column);
  }
  return value;
}

function normalizeCursorLimit(limit: unknown): number {
  // 列表默认 20、上限 500；避免调用方传入 0/NaN 导致无限查询或无意义空页。
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  const floored = Math.floor(limit);
  if (floored <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(floored, 500);
}

function normalizeAuditLimit(limit: unknown): number {
  // 审计查询默认 50、最大 500（数据设计明确要求）。
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return 50;
  const floored = Math.floor(limit);
  if (floored <= 0) return 1;
  return Math.min(floored, 500);
}

function encodeCaseCursor(cursor: CaseCursorValue): string {
  // 分页游标只编码稳定排序键 (started_at, case_id)，不包含任何业务敏感数据。
  return Buffer.from(JSON.stringify({ s: cursor.started_at, id: cursor.case_id }), 'utf8').toString(
    'base64url',
  );
}

function decodeCaseCursor(cursor: unknown): CaseCursorValue {
  // 游标损坏时明确拒绝，不静默从头开始（否则可能重复返回/掩盖分页错误）。
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw invalidStoreInput('invalid_cursor', '分页游标无效');
  }
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not object');
    const obj = parsed as Record<string, unknown>;
    const startedAt = obj['s'];
    const caseId = obj['id'];
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || typeof caseId !== 'string') {
      throw new Error('bad fields');
    }
    return { started_at: startedAt, case_id: caseId };
  } catch {
    throw invalidStoreInput('invalid_cursor', '分页游标无效');
  }
}

function encodeTaskRunCursor(cursor: TaskRunCursorValue): string {
  // 任务列表按 (created_at DESC, run_id DESC) 键集分页，游标只暴露稳定排序键。
  return Buffer.from(JSON.stringify({ t: cursor.created_at, id: cursor.run_id }), 'utf8').toString(
    'base64url',
  );
}

function decodeTaskRunCursor(cursor: unknown): TaskRunCursorValue {
  // 游标损坏时明确拒绝，避免静默从头返回导致客户端重复合并任务。
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw invalidStoreInput('invalid_cursor', '分页游标无效');
  }
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not object');
    const obj = parsed as Record<string, unknown>;
    const createdAt = obj['t'];
    const runId = obj['id'];
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || typeof runId !== 'string') {
      throw new Error('bad fields');
    }
    return { created_at: createdAt, run_id: runId };
  } catch {
    throw invalidStoreInput('invalid_cursor', '分页游标无效');
  }
}

function mapTaskSourceColumns(source: TaskSource): { type: 'preset' | 'definition'; id: string } {
  // 来源只保存枚举类型 + 稳定 ID（preset 固定 smoke / definition_id），不落 JSON 或任意内容。
  return source.type === 'preset'
    ? { type: 'preset', id: source.preset }
    : { type: 'definition', id: source.definition_id };
}

function taskSourceFromColumns(type: string, id: string): TaskSource {
  // 仅 preset smoke 被 DDL CHECK 允许；其余按 definition 来源回读，保持判别联合形状。
  return type === 'preset' ? { type: 'preset', preset: 'smoke' } : { type: 'definition', definition_id: id };
}

function mapTaskRunRow(row: TaskRunRow): TaskRunRecord {
  return {
    run_id: row.run_id,
    name: row.name,
    source: taskSourceFromColumns(row.source_type, row.source_id),
    source_name: row.source_name,
    trigger: row.trigger as TaskRunRecord['trigger'],
    schedule_id: row.schedule_id,
    status: row.status as TaskRunRecord['status'],
    total_items: row.total_items,
    passed_items: row.passed_items,
    failed_items: row.failed_items,
    cancelled_items: row.cancelled_items,
    running_items: row.running_items,
    queued_items: row.queued_items,
    progress: row.progress,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_ms: row.duration_ms,
    cancel_requested: row.cancel_requested === 1,
    principal_id: row.principal_id,
  };
}

function mapTaskRunItemRow(row: TaskRunItemRow): TaskRunItemRecord {
  return {
    run_id: row.run_id,
    item_index: row.item_index,
    target_id: row.target_id,
    target_name: row.target_name,
    target_kind: row.target_kind,
    target_transport: row.target_transport,
    status: row.status as TaskRunItemRecord['status'],
    progress: row.progress,
    step_index: row.step_index,
    step_total: row.step_total,
    case_id: row.case_id,
    finish_reason: row.finish_reason,
    error_code: row.error_code,
    error_message: row.error_message,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_ms: row.duration_ms,
  };
}

function mapScheduleRow(row: ScheduleRow): ScheduleRecord {
  return {
    schedule_id: row.schedule_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    rule: {
      frequency: row.frequency as ScheduleRecord['rule']['frequency'],
      hour: row.hour,
      minute: row.minute,
    },
    source: taskSourceFromColumns(row.source_type, row.source_id),
    revision: row.revision,
    next_run_at: row.next_run_at,
    last_run_at: row.last_run_at,
    last_run_id: row.last_run_id,
    last_status: row.last_status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapCommandRow(row: CommandRow): CommandRecord {
  // 列名到 port DTO 的显式映射；不使用展开避免未来加列意外泄漏内部字段。
  return {
    target_id: row.target_id,
    principal_id: row.principal_id,
    cmd_id: row.cmd_id,
    fingerprint: row.fingerprint,
    fingerprint_version: row.fingerprint_version as 1,
    status: row.status as CommandStatus,
    action: row.action as ActionName,
    lease_id: row.lease_id,
    epoch: row.epoch,
    fence: row.fence,
    case_id: row.case_id,
    request_safe_json: row.request_safe_json,
    result_safe_json: row.result_safe_json,
    error_code: row.error_code as ErrorCode | null,
    error_message_safe: row.error_message_safe,
    error_details_safe_json: row.error_details_safe_json,
    created_at: row.created_at,
    prepared_at: row.prepared_at,
    dispatching_at: row.dispatching_at,
    completed_at: row.completed_at,
    recovered_at: row.recovered_at,
  };
}

function mapCaseRow(row: CaseRow): CaseRun {
  // evidence_root/evidence_rel_dir 属于 port DTO 字段；对外是否暴露由上层决定，这里完整回读。
  return {
    case_id: row.case_id,
    case_hash: row.case_hash,
    case_name_safe: row.case_name_safe,
    dsl_version: row.dsl_version as 1,
    status: row.status as CaseRun['status'],
    finish_reason: row.finish_reason,
    error_safe_json: row.error_safe_json,
    principal_id: row.principal_id,
    target_id: row.target_id,
    target_kind: row.target_kind as CaseRun['target_kind'],
    epoch: row.epoch,
    lease_id: row.lease_id,
    plugin_version: row.plugin_version,
    dsh_version: row.dsh_version,
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_ms: row.duration_ms,
    evidence_status: row.evidence_status as CaseRun['evidence_status'],
    evidence_root: row.evidence_root,
    evidence_rel_dir: row.evidence_rel_dir,
    evidence_uri: row.evidence_uri,
    report_uri: row.report_uri,
    steps_total: row.steps_total,
    steps_passed: row.steps_passed,
    steps_failed: row.steps_failed,
    steps_not_run: row.steps_not_run,
    steps_cancelled: row.steps_cancelled,
  };
}

function mapElementMemoryRow(row: ElementMemoryRow): ElementMemoryRecord {
  // 写入前由 ActionService 校验/裁剪并由 DDL 约束 JSON 大小；回读时保持与写入同一形状。
  return {
    memory_key: row.memory_key,
    context_hash: row.context_hash,
    context: JSON.parse(row.context_safe_json) as ElementMemoryContext,
    role: row.role,
    label: row.label_safe,
    candidates: JSON.parse(row.candidates_safe_json) as ElementMemoryRecord['candidates'],
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    hits: row.hits,
    misses: row.misses,
    last_failure_at: row.last_failure_at,
    last_failure_reason: row.last_failure_reason,
  };
}

function mapCaseDefinitionRow(row: CaseDefinitionRow): CaseDefinitionRecord {
  return {
    definition_id: row.definition_id,
    name: row.name,
    dsl_json: row.dsl_json,
    case_hash: row.case_hash,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapWorkbenchSettingRow(row: WorkbenchSettingRow): WorkbenchSettingRecord {
  return {
    setting_key: row.setting_key,
    value_json: row.value_json,
    revision: row.revision,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function toDbAuditOutcome(outcome: AuditRecord['outcome']): DbAuditOutcome {
  // DDL §6.3 的 audit_records.outcome CHECK 只有 5 个值（无 failed）；contracts 类型多出
  // 'failed'。为严格遵守 DDL，落库时把 'failed' 归并到最接近的 'error'；其他值原样写入。
  switch (outcome) {
    case 'ok':
    case 'denied':
    case 'error':
    case 'cancelled':
    case 'uncertain':
      return outcome;
    case 'failed':
      return 'error';
    default:
      throw invalidStoreInput('invalid_audit_outcome', '审计 outcome 不在允许集合内');
  }
}

function deriveAuditKind(eventType: string): NonNullable<AuditRecord['kind']> {
  // DB 未单独存事件类别；按详细设计的事件名前缀派生，保持导出记录可读且无需新增列。
  if (eventType.startsWith('lease.')) return 'lease';
  if (eventType.startsWith('case.')) return 'case';
  if (
    eventType.startsWith('evidence.') ||
    eventType.startsWith('redaction.') ||
    eventType.startsWith('cleanup.')
  ) {
    return 'evidence';
  }
  if (
    eventType.startsWith('session.') ||
    eventType.startsWith('attach.') ||
    eventType.startsWith('detach.')
  ) {
    return 'session';
  }
  return 'action';
}

function isAuditKind(value: unknown): value is NonNullable<AuditRecord['kind']> {
  // 读取 actor_kind 时只接受合法枚举，防止历史/手工写入的任意文本误当类别输出。
  return (
    value === 'action' || value === 'lease' || value === 'case' || value === 'evidence' || value === 'session'
  );
}

function mapAuditRow(row: AuditRow): AuditRecord {
  // details_safe_json 必须是安全对象；即使历史数据损坏也返回空对象而非把原始字符串当对象泄漏。
  let details: Record<string, SafeDetail> = {};
  try {
    const parsed: unknown = JSON.parse(row.details_safe_json);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      details = parsed as Record<string, SafeDetail>;
    }
  } catch {
    details = {};
  }
  const eventType = row.event_type;
  // types.ts 的 kind 为可选事件类别：写入时把显式 kind 存进 actor_kind 列；缺省则按事件名前缀派生。
  const kind = isAuditKind(row.actor_kind) ? row.actor_kind : deriveAuditKind(eventType);
  const record: AuditRecord = {
    audit_id: `audit-${String(row.audit_seq)}`,
    schema_version: 1,
    occurred_at: row.occurred_at,
    at_ms: row.occurred_at,
    principal_id: row.actor_principal_id ?? 'system',
    event_type: eventType,
    kind,
    outcome: row.outcome as AuditRecord['outcome'],
    details_safe: details,
  };
  // exactOptionalPropertyTypes 下可选字段仅在 DB 值非 null 时赋值，不写显式 undefined。
  if (row.target_id !== null) record.target_id = row.target_id;
  if (row.session_id !== null) record.session_id = row.session_id;
  if (row.epoch !== null) record.epoch = row.epoch;
  if (row.lease_id !== null) record.lease_id = row.lease_id;
  if (row.cmd_id !== null) record.cmd_id = row.cmd_id;
  if (row.case_id !== null) record.case_id = row.case_id;
  if (row.action !== null) record.action = row.action;
  if (row.error_code !== null) record.error_code = row.error_code;
  if (row.duration_ms !== null) record.duration_ms = row.duration_ms;
  return record;
}

function buildActiveScopeKeys(activeScopes: readonly string[] | undefined): Set<string> {
  const keys = new Set<string>();
  if (activeScopes === undefined) return keys;
  const addParts = (target: unknown, principal: unknown, cmd: unknown): void => {
    if (typeof target !== 'string' || typeof principal !== 'string' || typeof cmd !== 'string') return;
    keys.add(`${target}\u0000${principal}\u0000${cmd}`);
    keys.add(`${target}|${principal}|${cmd}`);
    keys.add(JSON.stringify({ target_id: target, principal_id: principal, cmd_id: cmd }));
  };
  for (const entry of activeScopes as readonly unknown[]) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.startsWith('{')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            addParts(
              obj['target_id'] ?? obj['target'],
              obj['principal_id'] ?? obj['principal'],
              obj['cmd_id'] ?? obj['cmd'],
            );
            continue;
          }
        } catch {
          // 非 JSON 字符串继续按分隔符解析，不因单个坏条目丢弃全部活跃保护。
        }
      }
      if (trimmed.includes('\u0000')) {
        const parts = trimmed.split('\u0000');
        if (parts.length === 3) addParts(parts[0], parts[1], parts[2]);
        continue;
      }
      if (trimmed.includes('|')) {
        const parts = trimmed.split('|');
        if (parts.length === 3) addParts(parts[0], parts[1], parts[2]);
        continue;
      }
      // 仅给出单值（如只传 cmd_id 的旧调用方）：按 cmd_id 匹配所有 scope。
      keys.add(`cmd:${trimmed}`);
    } else if (typeof entry === 'object' && entry !== null) {
      const obj = entry as Record<string, unknown>;
      addParts(
        obj['target_id'] ?? obj['target'],
        obj['principal_id'] ?? obj['principal'],
        obj['cmd_id'] ?? obj['cmd'],
      );
    }
  }
  return keys;
}

function isRowActive(
  keys: Set<string>,
  row: { target_id: string; principal_id: string; cmd_id: string },
): boolean {
  // 逐种格式检查，兼容上层传 NUL 分隔、竖线分隔、JSON 对象字符串或普通对象。
  if (keys.size === 0) return false;
  return (
    keys.has(`${row.target_id}\u0000${row.principal_id}\u0000${row.cmd_id}`) ||
    keys.has(`${row.target_id}|${row.principal_id}|${row.cmd_id}`) ||
    keys.has(
      JSON.stringify({ target_id: row.target_id, principal_id: row.principal_id, cmd_id: row.cmd_id }),
    ) ||
    keys.has(`cmd:${row.cmd_id}`)
  );
}

function bestEffortChmod(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Windows 不支持完整 POSIX 权限位；POSIX 上对不存在的 WAL/SHM 也允许失败。
  }
}

function applyDbFilePermissions(dbPath: string): void {
  // SQLite 主库及 WAL/SHM 尽力收紧到 0600，不依赖调用方 umask。
  bestEffortChmod(dbPath, 0o600);
  bestEffortChmod(`${dbPath}-wal`, 0o600);
  bestEffortChmod(`${dbPath}-shm`, 0o600);
}

function isSqliteError(error: unknown): error is Error & { code: string; errcode?: number } {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code?: unknown }).code === 'ERR_SQLITE_ERROR'
  );
}

function mapSqliteError(error: unknown): unknown {
  // 非 SQLite 错误（包括事务回调主动抛出的业务错误）保持原样，便于上层识别/重试。
  if (error instanceof AutomationError) return error;
  if (!isSqliteError(error)) return error;
  const message = typeof error.message === 'string' ? error.message : '';
  const primary = typeof error.errcode === 'number' ? error.errcode & 0xff : 0;
  if (primary === 5 || primary === 6 || /database is locked|database table is locked/i.test(message)) {
    return storeAutomationError('state_store_busy', '状态库忙，稍后重试');
  }
  if (primary === 11 || primary === 26 || /file is not a database|malformed|corrupt/i.test(message)) {
    return storeAutomationError('state_store_corrupt', '状态库文件损坏');
  }
  if (primary === 19) {
    return storeAutomationError('state_store_constraint_failed', '状态库约束校验失败');
  }
  if (primary === 8 || primary === 10 || primary === 13) {
    return storeAutomationError('state_store_unavailable', '状态库存储不可用');
  }
  return storeAutomationError('state_store_commit_failed', '状态库操作失败');
}

function normalizeInitError(error: unknown): AutomationError {
  // 初始化阶段所有失败都必须转成带安全 reason 的 INTERNAL_ERROR，阻止激活并避免泄漏路径。
  if (error instanceof AutomationError) return error;
  if (isSqliteError(error)) {
    const mapped = mapSqliteError(error);
    if (mapped instanceof AutomationError) return mapped;
  }
  return storeAutomationError('state_store_unavailable', '状态库初始化失败');
}

// ---------------------------------------------------------------------------
// SqliteStateStore
// ---------------------------------------------------------------------------

/**
 * 基于 node:sqlite 的单写者状态库。
 *
 * 设计要点：
 * - 一个 Store 一个同步写连接，所有公开操作经 promise 队列串行；事务使用 BEGIN IMMEDIATE。
 * - 事务回调允许 async，但整个回调期间独占队列，其他事务/辅助读写不会交错。
 * - 状态迁移全部使用 `WHERE status = <expected>` 的 CAS 并校验 changes === 1。
 * - 审计写入独立排队；事务内审计必须使用 tx.audit.append（不会被业务回滚一起带走）。
 */
export class SqliteStateStore implements StateStorePort {
  private readonly defaultDataDir: string | undefined;
  private readonly clock: Clock;
  private readonly logger: LoggerPort | undefined;
  private readonly bootId: string;
  private readonly auditMaxEntries: number;
  private readonly auditRetentionMs: number;

  private db: DatabaseSync | null = null;
  private lock: StateLockHandle | null = null;
  private state: StoreState = 'new';
  private queue: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | null = null;
  private dbPath: string | null = null;
  private readonly txContext = new AsyncLocalStorage<boolean>();

  constructor(options: SqliteStateStoreOptions = {}) {
    this.defaultDataDir = options.data_dir;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger;
    this.bootId = options.bootId ?? crypto.randomUUID();
    this.auditMaxEntries = positiveIntegerOr(options.auditMaxEntries, AUDIT_MAX_ENTRIES);
    this.auditRetentionMs = nonNegativeNumberOr(options.auditRetentionMs, AUDIT_RETENTION_MS);
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  async init(ctx: { data_dir: string; now_ms: number; now_wall_ms?: number }): Promise<void> {
    // 同一实例重复 init 幂等返回；正在打开/关闭时拒绝重入，避免重复持有锁。
    if (this.state === 'open') return;
    if (this.state === 'opening' || this.state === 'closing') {
      throw storeAutomationError('state_store_busy', '状态库正在打开或关闭');
    }
    const dataDir =
      typeof ctx.data_dir === 'string' && ctx.data_dir.length > 0 ? ctx.data_dir : this.defaultDataDir;
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw storeAutomationError('state_store_unavailable', '未配置状态库数据目录');
    }
    const now =
      typeof ctx.now_wall_ms === 'number' && Number.isFinite(ctx.now_wall_ms)
        ? ctx.now_wall_ms
        : typeof ctx.now_ms === 'number' && Number.isFinite(ctx.now_ms)
          ? ctx.now_ms
          : this.clock.wall_now_ms();

    this.state = 'opening';
    this.closePromise = null;
    this.queue = Promise.resolve();

    const stateDir = path.join(dataDir, 'automation');
    const dbPath = path.join(stateDir, STATE_DB_FILE);
    const lockPath = path.join(stateDir, STATE_LOCK_FILE);
    let lock: StateLockHandle | null = null;
    let db: DatabaseSync | null = null;
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      bestEffortChmod(stateDir, 0o700);
      lock = acquireStateLock(lockPath, { bootId: this.bootId, startedAt: now });
      try {
        db = new DatabaseSync(dbPath, { timeout: 5000, enableForeignKeyConstraints: true });
      } catch (error) {
        throw normalizeInitError(error);
      }
      applyDbFilePermissions(dbPath);
      this.configureAndMigrate(db, now, stateDir);
      applyDbFilePermissions(dbPath);
      this.db = db;
      this.lock = lock;
      this.dbPath = dbPath;
      this.state = 'open';
      this.log('debug', 'state_store.opened', { boot_id: this.bootId });
    } catch (error) {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // 打开失败的连接无需再抛关闭异常。
        }
      }
      if (lock !== null) {
        try {
          lock.release();
        } catch {
          // 释放锁失败不覆盖真实初始化错误；陈旧锁仍可由下次启动回收。
        }
      }
      this.db = null;
      this.lock = null;
      this.dbPath = null;
      this.state = 'closed';
      const normalized = normalizeInitError(error);
      this.log('warn', 'state_store.open_failed', {
        boot_id: this.bootId,
        reason: String(normalized.safe.details?.['reason'] ?? 'state_store_unavailable'),
      });
      throw normalized;
    }
  }

  close(): Promise<void> {
    // close 幂等：重复调用返回同一个 Promise；已关闭/未初始化直接解析。
    if (this.closePromise !== null) return this.closePromise;
    if (this.state === 'closed' || this.state === 'new') {
      this.state = 'closed';
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.state = 'closing';
    const finalize = async (): Promise<void> => {
      const db = this.db;
      const lock = this.lock;
      this.db = null;
      this.lock = null;
      if (db !== null) {
        try {
          // 关闭前尽力把 WAL 合并回主库（有界异常忽略，不阻断释放锁）。
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {
          // checkpoint 失败不影响关闭与锁释放。
        }
        try {
          db.close();
        } catch {
          // 连接已损坏/已关闭时忽略，继续释放锁。
        }
      }
      if (lock !== null) {
        try {
          lock.release();
        } catch {
          // 锁文件已不存在等情形视为已释放。
        }
      }
      if (this.dbPath !== null) applyDbFilePermissions(this.dbPath);
      this.state = 'closed';
      this.log('debug', 'state_store.closed', { boot_id: this.bootId });
    };
    this.closePromise = this.enqueue(finalize).catch(() => {
      // 关闭流程的意外异常不再向调用方抛出；仍确保状态落为 closed。
      this.state = 'closed';
    });
    return this.closePromise;
  }

  async ready(): Promise<{ ok: boolean; reason?: string }> {
    // 关闭/未初始化时返回 ok:false。打开时已执行过 quick_check；这里只做
    // O(1) 的连接与 schema 版本探针，避免 auto_health 每次调用都对大库做
    // 全页扫描（PRAGMA quick_check 的耗时随数据库体积增长，且会占用单写队列）。
    if (this.state !== 'open' || this.db === null) {
      return {
        ok: false,
        reason:
          this.state === 'new' || this.state === 'opening'
            ? 'state_store_not_initialized'
            : 'state_store_closed',
      };
    }
    try {
      const ok = await this.enqueue(() => {
        const db = this.db;
        if (db === null) return false;
        try {
          const row = db.prepare('SELECT 1 AS ok').get() as unknown as { ok?: unknown } | undefined;
          return row?.ok === 1 && this.readUserVersion(db) === MAX_SCHEMA_VERSION;
        } catch {
          return false;
        }
      });
      if (ok) return { ok: true };
      return { ok: false, reason: 'state_store_corrupt' };
    } catch {
      return { ok: false, reason: 'state_store_corrupt' };
    }
  }

  health(): Promise<{ ok: boolean; reason?: string }> {
    return this.ready();
  }

  // -------------------------------------------------------------------------
  // 队列与事务
  // -------------------------------------------------------------------------

  private enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    // 用已决 promise 链串行化：即使前一个任务失败，后续任务仍会执行。
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private enqueueOpen<T>(task: () => T | Promise<T>): Promise<T> {
    // 公共辅助方法不得在事务回调内调用（同队列会自锁）；明确引导使用 tx 接口。
    if (this.txContext.getStore() === true) {
      return Promise.reject(
        storeAutomationError('nested_store_operation', '事务回调内请使用 tx 接口，不能调用 Store 级方法'),
      );
    }
    if (this.state !== 'open') return Promise.reject(storeClosedError(this.state));
    return this.enqueue(task);
  }

  transaction<T>(fn: (tx: StateStoreTx) => Promise<T> | T): Promise<T> {
    // 同一连接不支持嵌套 BEGIN；在事务回调内再次 transaction 直接拒绝，避免队列死锁。
    if (this.txContext.getStore() === true) {
      return Promise.reject(storeAutomationError('nested_transaction', '不支持在事务回调内再次开启事务'));
    }
    if (this.state !== 'open') return Promise.reject(storeClosedError(this.state));
    return this.enqueue(async () => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        throw mapSqliteError(error);
      }
      const guard: TxGuard = { active: true };
      const tx = this.createTx(db, guard);
      try {
        // AsyncLocalStorage 仅用于识别“回调内部再调用 Store 级方法”的死锁风险。
        const result = await this.txContext.run(true, () => fn(tx));
        guard.active = false;
        try {
          db.exec('COMMIT');
        } catch (error) {
          throw mapSqliteError(error);
        }
        return result;
      } catch (error) {
        guard.active = false;
        // 任何失败（含回调业务异常/SQLITE 约束失败/COMMIT 失败）都必须回滚未提交写入。
        if (db.isTransaction) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // 回滚失败时保留原始错误，连接状态由后续健康检查体现。
          }
        }
        throw mapSqliteError(error);
      }
    });
  }

  private createTx(db: DatabaseSync, guard: TxGuard): StateStoreTx {
    // 每个 tx 方法先检查 active，防止调用方在提交/回滚后继续使用过期 tx 对象。
    const active = <T>(fn: () => T): T => {
      if (!guard.active) {
        throw storeAutomationError('transaction_inactive', '事务已结束，tx 接口不可再使用');
      }
      return fn();
    };
    return {
      commands: {
        get: (scope) => active(() => this.commandGetSync(db, scope)),
        accept: (input) => active(() => this.commandAcceptSync(db, input)),
        markPrepared: (scope, patch) => active(() => this.commandMarkPreparedSync(db, scope, patch)),
        beginDispatch: (scope, patch) => active(() => this.commandBeginDispatchSync(db, scope, patch)),
        finish: (scope, patch, expected) => active(() => this.commandFinishSync(db, scope, patch, expected)),
        cancelBeforeDispatch: (scope, at_ms, timeout = false) =>
          active(() => this.commandCancelBeforeDispatchSync(db, scope, at_ms, timeout)),
        markInFlightUncertain: (now_ms) => active(() => this.markInFlightUncertainSync(db, now_ms)),
        completeResult: (scope, resultSafeJson, expectedDispatchingAt) =>
          active(() => this.commandCompleteResultSync(db, scope, resultSafeJson, expectedDispatchingAt)),
        prune: (now_ms, retention_ms, max_entries, activeScopes) =>
          active(() => this.commandPruneSync(db, now_ms, retention_ms, max_entries, activeScopes)),
      },
      cases: {
        upsert: (rec) => active(() => this.caseUpsertSync(db, rec)),
        finish: (case_id, patch) => active(() => this.caseFinishSync(db, case_id, patch)),
        get: (case_id) => active(() => this.caseGetSync(db, case_id)),
        list: (opts) => active(() => this.caseListSync(db, opts)),
        pruneIndex: (caseIds) => active(() => this.casePruneIndexSync(db, caseIds)),
      },
      audit: {
        append: (rec, max_entries) => active(() => this.auditAppendSync(db, rec, max_entries)),
        prune: (now_ms, retention_ms, max_entries) =>
          active(() =>
            this.auditPruneSync(
              db,
              now_ms,
              retention_ms ?? this.auditRetentionMs,
              max_entries ?? this.auditMaxEntries,
              0,
            ),
          ),
        query: (filter) => active(() => this.auditQuerySync(db, filter)),
      },
      elementMemory: {
        get: (key, hash) => active(() => this.elementMemoryGetSync(db, key, hash)),
        listByContext: (hash, limit) => active(() => this.elementMemoryListByContextSync(db, hash, limit)),
        countByContext: (hash) => active(() => this.elementMemoryCountByContextSync(db, hash)),
        listByTerminal: (terminal, limit) =>
          active(() => this.elementMemoryListByTerminalSync(db, terminal, limit)),
        countByTerminal: (terminal) => active(() => this.elementMemoryCountByTerminalSync(db, terminal)),
        query: (opts) => active(() => this.elementMemoryQuerySync(db, opts)),
        facets: () => active(() => this.elementMemoryFacetsSync(db)),
        save: (record) => active(() => this.elementMemorySaveSync(db, record)),
        touch: (key, hash, at_ms) => active(() => this.elementMemoryTouchSync(db, key, hash, at_ms)),
        remove: (key, hash) => active(() => this.elementMemoryRemoveSync(db, key, hash)),
        prune: (max_entries) => active(() => this.elementMemoryPruneSync(db, max_entries)),
      },
      caseDefinitions: {
        list: (limit) => active(() => this.caseDefinitionListSync(db, limit)),
        count: () => active(() => this.caseDefinitionCountSync(db)),
        get: (definition_id) => active(() => this.caseDefinitionGetSync(db, definition_id)),
        put: (record) => active(() => this.caseDefinitionPutSync(db, record)),
        remove: (definition_id) => active(() => this.caseDefinitionRemoveSync(db, definition_id)),
      },
      workbenchSettings: {
        get: (setting_key) => active(() => this.workbenchSettingGetSync(db, setting_key)),
        put: (record) => active(() => this.workbenchSettingPutSync(db, record)),
      },
      taskRuns: {
        insert: (record) => active(() => this.taskRunInsertSync(db, record)),
        put: (record) => active(() => this.taskRunPutSync(db, record)),
        get: (run_id) => active(() => this.taskRunGetSync(db, run_id)),
        list: (opts) => active(() => this.taskRunListSync(db, opts)),
        listActive: () => active(() => this.taskRunListActiveSync(db)),
        countActiveBySchedule: (schedule_id) =>
          active(() => this.taskRunCountActiveByScheduleSync(db, schedule_id)),
        activeItemCounts: () => active(() => this.taskRunActiveItemCountsSync(db)),
      },
      taskRunItems: {
        insert: (record) => active(() => this.taskRunItemInsertSync(db, record)),
        put: (record) => active(() => this.taskRunItemPutSync(db, record)),
        listByRun: (run_id) => active(() => this.taskRunItemListByRunSync(db, run_id)),
        listByRuns: (run_ids) => active(() => this.taskRunItemListByRunsSync(db, run_ids)),
      },
      schedules: {
        list: () => active(() => this.scheduleListSync(db)),
        get: (schedule_id) => active(() => this.scheduleGetSync(db, schedule_id)),
        put: (record) => active(() => this.schedulePutSync(db, record)),
        remove: (schedule_id) => active(() => this.scheduleRemoveSync(db, schedule_id)),
        count: () => active(() => this.scheduleCountSync(db)),
      },
    };
  }

  // -------------------------------------------------------------------------
  // 打开参数、迁移与恢复
  // -------------------------------------------------------------------------

  private applyPragmas(db: DatabaseSync): void {
    // 先设 busy_timeout，后续切 WAL/建表等操作在锁竞争时才有 5s 等待上限。
    db.exec('PRAGMA busy_timeout = 5000');
    const journal = db.prepare('PRAGMA journal_mode = WAL').get() as unknown as
      { journal_mode?: string } | undefined;
    if (journal?.journal_mode?.toLowerCase() !== 'wal') {
      throw storeAutomationError('state_store_unavailable', '状态库无法启用 WAL 模式');
    }
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA wal_autocheckpoint = 1000');
    db.exec('PRAGMA journal_size_limit = 67108864');
    db.exec('PRAGMA temp_store = MEMORY');
  }

  private quickCheck(db: DatabaseSync): boolean {
    try {
      const rows = db.prepare('PRAGMA quick_check').all() as unknown as Array<{ quick_check?: unknown }>;
      return rows.length === 1 && rows[0]?.quick_check === 'ok';
    } catch {
      return false;
    }
  }

  private readUserVersion(db: DatabaseSync): number {
    const row = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined;
    const value = Number(row?.user_version ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  private tableExists(db: DatabaseSync, name: string): boolean {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as unknown as { name?: string } | undefined;
    return row?.name === name;
  }

  private ensureIncrementalAutoVacuum(db: DatabaseSync): void {
    const before = db.prepare('PRAGMA auto_vacuum').get() as unknown as { auto_vacuum?: unknown } | undefined;
    if (Number(before?.auto_vacuum ?? 0) === 2) return;
    try {
      // auto_vacuum 必须在建表前设置，已有库则通过 VACUUM 写入库头生效。
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec('VACUUM');
    } catch (error) {
      throw normalizeInitError(error);
    }
    const after = db.prepare('PRAGMA auto_vacuum').get() as unknown as { auto_vacuum?: unknown } | undefined;
    if (Number(after?.auto_vacuum ?? 0) !== 2) {
      throw storeAutomationError('state_store_unavailable', '状态库无法启用增量 auto_vacuum');
    }
  }

  private backupBeforeMigration(db: DatabaseSync, fromVersion: number, now: number, stateDir: string): void {
    // 仅在已有迁移历史且要升级时备份（v1 初始建库无需备份）；保留最近 2 份。
    try {
      const backupDir = path.join(stateDir, 'backups');
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      bestEffortChmod(backupDir, 0o700);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const backupName = `state-v${String(fromVersion)}-${String(now)}.sqlite3`;
      const backupPath = path.join(backupDir, backupName);
      db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
      bestEffortChmod(backupPath, 0o600);
      const existing = fs
        .readdirSync(backupDir)
        .filter((name) => /^state-v\d+-\d+\.sqlite3$/.test(name))
        .sort();
      while (existing.length > 2) {
        const oldest = existing.shift();
        if (oldest === undefined) break;
        try {
          fs.unlinkSync(path.join(backupDir, oldest));
        } catch {
          // 备份清理失败不阻断升级。
        }
      }
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw storeAutomationError('migration_failed', '状态库迁移前备份失败');
    }
  }

  private configureAndMigrate(db: DatabaseSync, now: number, stateDir: string): void {
    try {
      this.applyPragmas(db);
    } catch (error) {
      throw normalizeInitError(error);
    }
    if (!this.quickCheck(db)) {
      throw storeAutomationError('state_store_corrupt', '状态库完整性检查失败');
    }

    let userVersion: number;
    let hasMigrationsTable: boolean;
    let applied: AppliedMigrationRow[] = [];
    try {
      userVersion = this.readUserVersion(db);
      hasMigrationsTable = this.tableExists(db, 'schema_migrations');
      if (hasMigrationsTable) {
        applied = db
          .prepare('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
          .all() as unknown as AppliedMigrationRow[];
      }
    } catch (error) {
      throw normalizeInitError(error);
    }

    // 更高版本（降级运行）一律拒绝，不尝试写库或降级迁移。
    if (userVersion > MAX_SCHEMA_VERSION) {
      throw storeAutomationError('unsupported_schema_version', '状态库 schema 版本高于当前代码支持范围');
    }
    for (const row of applied) {
      if (typeof row.version !== 'number' || row.version > MAX_SCHEMA_VERSION) {
        throw storeAutomationError('unsupported_schema_version', '状态库 schema 版本高于当前代码支持范围');
      }
    }
    // 已应用迁移必须是内置迁移表的前缀，且 name/checksum 完全一致。
    for (let i = 0; i < applied.length; i += 1) {
      const row = applied[i];
      const expected = MIGRATIONS[i];
      if (row === undefined) continue;
      if (expected === undefined) {
        if (row.version > MAX_SCHEMA_VERSION) {
          throw storeAutomationError('unsupported_schema_version', '状态库 schema 版本高于当前代码支持范围');
        }
        throw storeAutomationError('migration_checksum_mismatch', '已应用迁移与内置迁移表不一致');
      }
      if (row.version !== expected.version) {
        if (row.version > MAX_SCHEMA_VERSION) {
          throw storeAutomationError('unsupported_schema_version', '状态库 schema 版本高于当前代码支持范围');
        }
        throw storeAutomationError('migration_checksum_mismatch', '已应用迁移与内置迁移表不一致');
      }
      if (row.name !== expected.name || row.checksum !== expected.checksum) {
        throw storeAutomationError('migration_checksum_mismatch', '已应用迁移校验和不一致');
      }
    }
    if (applied.length === 0 && userVersion > 0) {
      // 存在版本号却没有任何迁移记录，说明库元数据被破坏或非本插件库。
      throw storeAutomationError('state_store_corrupt', '状态库迁移元数据不一致');
    }

    this.ensureIncrementalAutoVacuum(db);

    const pending = MIGRATIONS.slice(applied.length);
    if (pending.length > 0) {
      if (applied.length > 0)
        this.backupBeforeMigration(db, applied[applied.length - 1]?.version ?? 0, now, stateDir);
      for (const migration of pending) {
        try {
          db.exec('BEGIN IMMEDIATE');
          db.exec(migration.sql);
          db.prepare(
            'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
          ).run(migration.version, migration.name, migration.checksum, now);
          // PRAGMA 不支持绑定参数；version 来自内置静态表的安全整数。
          db.exec(`PRAGMA user_version = ${String(migration.version)}`);
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // 保留 migration_failed 原始原因。
            }
          }
          throw storeAutomationError('migration_failed', '状态库迁移失败', { version: migration.version });
        }
      }
    } else if (userVersion !== MAX_SCHEMA_VERSION) {
      // 已通过校验且无待应用迁移；同步落后的 user_version（兼容手工构造/旧版本遗留）。
      db.exec(`PRAGMA user_version = ${String(MAX_SCHEMA_VERSION)}`);
    }

    if (!this.quickCheck(db)) {
      throw storeAutomationError('state_store_corrupt', '状态库迁移后完整性检查失败');
    }
    if (this.readUserVersion(db) !== MAX_SCHEMA_VERSION || !this.tableExists(db, 'store_meta')) {
      throw storeAutomationError('migration_failed', '状态库迁移后版本校验失败');
    }

    try {
      // 启动恢复与元数据写入同一短事务：在接收新写前把所有非终态命令转为 uncertain。
      db.exec('BEGIN IMMEDIATE');
      db.prepare(
        "INSERT INTO store_meta (key, value) VALUES ('store_format', '1') ON CONFLICT(key) DO NOTHING",
      ).run();
      db.prepare(
        "INSERT INTO store_meta (key, value) VALUES ('created_at', ?) ON CONFLICT(key) DO NOTHING",
      ).run(String(now));
      db.prepare(
        "INSERT INTO store_meta (key, value) VALUES ('last_boot_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(this.bootId);
      this.markInFlightUncertainSync(db, now);
      db.prepare(
        "INSERT INTO store_meta (key, value) VALUES ('last_recovery_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(now));
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 保留原始错误。
        }
      }
      if (error instanceof AutomationError) throw error;
      throw storeAutomationError('migration_failed', '状态库启动恢复失败');
    }
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, string | number | boolean | null>,
  ): void {
    // 日志失败绝不能影响状态库主流程；字段只允许安全 ID/原因。
    if (this.logger === undefined) return;
    try {
      this.logger.log(level, event, fields);
    } catch {
      // 忽略日志设施异常。
    }
  }

  // -------------------------------------------------------------------------
  // commands 同步实现
  // -------------------------------------------------------------------------

  private commandGetSync(db: DatabaseSync, scope: CommandScope): CommandRecord | null {
    const row = db
      .prepare(
        `SELECT target_id, principal_id, cmd_id, fingerprint, fingerprint_version, status, action, lease_id,
                epoch, fence, case_id, request_safe_json, result_safe_json, error_code, error_message_safe,
                error_details_safe_json, created_at, prepared_at, dispatching_at, completed_at, recovered_at
         FROM commands WHERE target_id = ? AND principal_id = ? AND cmd_id = ?`,
      )
      .get(scope.target_id, scope.principal_id, scope.cmd_id) as unknown as CommandRow | undefined;
    return row === undefined ? null : mapCommandRow(row);
  }

  private throwCommandCas(db: DatabaseSync, scope: CommandScope, expectedDesc: string): never {
    // CAS 失败时回读当前状态，reason 只暴露安全枚举，不泄漏请求内容。
    const current = this.commandGetSync(db, scope);
    if (current === null) {
      throw storeAutomationError('command_not_found', '命令记录不存在', { expected: expectedDesc });
    }
    throw storeAutomationError('command_cas_conflict', '命令状态迁移冲突', {
      expected: expectedDesc,
      current_status: current.status,
    });
  }

  private commandAcceptSync(db: DatabaseSync, input: CommandAcceptInput): CommandRecord {
    const request = assertJsonColumn(input.request_safe_json, REQUEST_SAFE_MAX_BYTES, 'request_safe_json');
    const created_at = asFiniteNumber(input.created_at, 'created_at');
    const scope: CommandScope = {
      target_id: input.target_id,
      principal_id: input.principal_id,
      cmd_id: input.cmd_id,
    };
    // 幂等重放/并发唯一冲突：先回读已存在记录，让调用方按 fingerprint 重判，不覆盖既有状态。
    const existing = this.commandGetSync(db, scope);
    if (existing !== null) return existing;
    try {
      db.prepare(
        `INSERT INTO commands
          (target_id, principal_id, cmd_id, fingerprint, fingerprint_version, status, action, lease_id, case_id,
           request_safe_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?)`,
      ).run(
        input.target_id,
        input.principal_id,
        input.cmd_id,
        input.fingerprint,
        input.fingerprint_version,
        input.action,
        input.lease_id,
        input.case_id ?? null,
        request,
        created_at,
      );
    } catch (error) {
      // 唯一键竞争（另一连接/旧实现）时回读重判；其他约束错误继续抛出并回滚事务。
      if (isSqliteError(error)) {
        const after = this.commandGetSync(db, scope);
        if (after !== null) return after;
      }
      throw error;
    }
    const inserted = this.commandGetSync(db, scope);
    if (inserted === null) throw storeAutomationError('command_not_found', '命令写入后无法回读');
    return inserted;
  }

  private commandMarkPreparedSync(
    db: DatabaseSync,
    scope: CommandScope,
    patch: { prepared_at_ms: number; epoch: string; fence: number; request_safe_json?: string },
  ): void {
    const preparedAt = asFiniteNumber(patch.prepared_at_ms, 'prepared_at_ms');
    // epoch/fence 是冻结派发计划的一部分；DDL 要求 prepared 起非空且 fence >= 1。
    if (typeof patch.epoch !== 'string' || patch.epoch.length === 0) {
      throw invalidStoreInput('invalid_store_input', 'epoch 不能为空', 'epoch');
    }
    if (!Number.isInteger(patch.fence) || patch.fence < 1) {
      throw invalidStoreInput('invalid_store_input', 'fence 必须为正整数', 'fence');
    }
    let result;
    if (patch.request_safe_json === undefined) {
      result = db
        .prepare(
          `UPDATE commands SET status = 'prepared', epoch = ?, fence = ?, prepared_at = ?
           WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = 'accepted'`,
        )
        .run(patch.epoch, patch.fence, preparedAt, scope.target_id, scope.principal_id, scope.cmd_id);
    } else {
      const request = assertJsonColumn(patch.request_safe_json, REQUEST_SAFE_MAX_BYTES, 'request_safe_json');
      result = db
        .prepare(
          `UPDATE commands SET status = 'prepared', epoch = ?, fence = ?, prepared_at = ?, request_safe_json = ?
           WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = 'accepted'`,
        )
        .run(
          patch.epoch,
          patch.fence,
          preparedAt,
          request,
          scope.target_id,
          scope.principal_id,
          scope.cmd_id,
        );
    }
    if (Number(result.changes) !== 1) this.throwCommandCas(db, scope, 'accepted');
  }

  private commandBeginDispatchSync(
    db: DatabaseSync,
    scope: CommandScope,
    patch: { dispatched_at_ms: number },
  ): void {
    const dispatchedAt = asFiniteNumber(patch.dispatched_at_ms, 'dispatched_at_ms');
    const result = db
      .prepare(
        `UPDATE commands SET status = 'dispatching', dispatching_at = ?
         WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = 'prepared'`,
      )
      .run(dispatchedAt, scope.target_id, scope.principal_id, scope.cmd_id);
    // 只有 prepared→dispatching 的 CAS 成功才返回；调用方必须在之后才调用 Adapter。
    if (Number(result.changes) !== 1) this.throwCommandCas(db, scope, 'prepared');
  }

  private commandFinishSync(
    db: DatabaseSync,
    scope: CommandScope,
    patch: CommandFinishPatch,
    expected?: CommandStatus[],
  ): void {
    const current = this.commandGetSync(db, scope);
    if (current === null) {
      throw storeAutomationError('command_not_found', '命令记录不存在');
    }
    if (expected !== undefined && !expected.includes(current.status)) {
      throw storeAutomationError('command_cas_conflict', '命令状态迁移冲突', {
        expected: expected.join('/'),
        current_status: current.status,
      });
    }
    const target = patch.status;
    // 状态机分支：仅 dispatching 可进入 applied/uncertain；failed 允许准备阶段或派发阶段。
    if (target === 'applied') {
      if (current.status !== 'dispatching') {
        throw storeAutomationError('command_invalid_transition', '仅 dispatching 命令可进入 applied', {
          from: current.status,
          to: target,
        });
      }
    } else if (target === 'uncertain') {
      if (current.status !== 'dispatching') {
        throw storeAutomationError('command_invalid_transition', '仅 dispatching 命令可进入 uncertain', {
          from: current.status,
          to: target,
        });
      }
    } else if (target === 'failed') {
      if (
        current.status !== 'accepted' &&
        current.status !== 'prepared' &&
        current.status !== 'dispatching'
      ) {
        throw storeAutomationError('command_invalid_transition', '命令当前状态不能进入 failed', {
          from: current.status,
          to: target,
        });
      }
    } else if (target === 'cancelled_before_dispatch') {
      // 取消有独立方法；finish 仅兼容 port 联合类型里显式传入的派发前取消，且不得从 dispatching 取消。
      if (current.status !== 'accepted' && current.status !== 'prepared') {
        throw storeAutomationError('command_invalid_transition', '仅 accepted/prepared 命令可在派发前取消', {
          from: current.status,
          to: target,
        });
      }
    } else {
      throw storeAutomationError('command_invalid_transition', 'finish 不支持的目标状态');
    }

    const completedAt = asFiniteNumber(patch.completed_at, 'completed_at');
    const resultJson = assertJsonColumn(patch.result_safe_json, RESULT_SAFE_MAX_BYTES, 'result_safe_json');

    let errorCode: string | null;
    let errorMessage: string | null;
    let errorDetails: string | null;
    if (target === 'applied') {
      // applied 是成功终态：清空所有错误字段，避免遗留“成功但带错误”的矛盾记录。
      errorCode = null;
      errorMessage = null;
      errorDetails = null;
    } else {
      const suppliedCode =
        typeof patch.error_code === 'string' && patch.error_code.length > 0 ? patch.error_code : null;
      if (!suppliedCode && target === 'uncertain') errorCode = 'ACTION_UNCERTAIN' as ErrorCode;
      else if (!suppliedCode && target === 'cancelled_before_dispatch') errorCode = 'CANCELLED' as ErrorCode;
      else if (!suppliedCode) errorCode = 'INTERNAL_ERROR' as ErrorCode;
      else errorCode = suppliedCode;
      errorMessage = assertOptionalMessage(patch.error_message_safe, 'error_message_safe');
      errorDetails = assertOptionalJsonColumn(
        patch.error_details_safe_json,
        ERROR_DETAILS_MAX_BYTES,
        'error_details_safe_json',
      );
    }

    const result = db
      .prepare(
        `UPDATE commands
         SET status = ?, result_safe_json = ?, error_code = ?, error_message_safe = ?,
             error_details_safe_json = ?, completed_at = ?
         WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = ?`,
      )
      .run(
        target,
        resultJson,
        errorCode,
        errorMessage,
        errorDetails,
        completedAt,
        scope.target_id,
        scope.principal_id,
        scope.cmd_id,
        current.status,
      );
    // CAS 影响行数必须为 1；失败视为不变量破坏，抛错由上层熔断写路径。
    if (Number(result.changes) !== 1) this.throwCommandCas(db, scope, current.status);
  }

  private commandCancelBeforeDispatchSync(
    db: DatabaseSync,
    scope: CommandScope,
    at_ms: number,
    timeout: boolean,
  ): void {
    const completedAt = asFiniteNumber(at_ms, 'at_ms');
    const errorCode = timeout ? 'ACTION_TIMEOUT' : 'CANCELLED';
    const message = timeout ? TIMEOUT_CANCELLED_ERROR_MESSAGE : CANCELLED_ERROR_MESSAGE;
    const result = db
      .prepare(
        `UPDATE commands
         SET status = 'cancelled_before_dispatch', result_safe_json = '{"dispatched":false}',
             error_code = ?, error_message_safe = ?, error_details_safe_json = NULL, completed_at = ?
         WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status IN ('accepted','prepared')`,
      )
      .run(errorCode, message, completedAt, scope.target_id, scope.principal_id, scope.cmd_id);
    // 已 dispatching 的命令不能撤回；CAS 失败即抛错，绝不把已派发记录改写为取消。
    if (Number(result.changes) !== 1) this.throwCommandCas(db, scope, 'accepted/prepared');
  }

  private markInFlightUncertainSync(db: DatabaseSync, now_ms: number): number {
    const now = asFiniteNumber(now_ms, 'now_ms');
    const rows = db
      .prepare(
        "SELECT target_id, principal_id, cmd_id, status FROM commands WHERE status IN ('accepted','prepared','dispatching')",
      )
      .all() as unknown as Array<{ target_id: string; principal_id: string; cmd_id: string; status: string }>;
    const update = db.prepare(
      `UPDATE commands
       SET status = 'uncertain', epoch = COALESCE(epoch, ?), fence = COALESCE(fence, 1),
           prepared_at = COALESCE(prepared_at, ?), dispatching_at = COALESCE(dispatching_at, ?),
           error_code = 'ACTION_UNCERTAIN', error_message_safe = ?, error_details_safe_json = ?,
           result_safe_json = ?, completed_at = ?, recovered_at = ?
       WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = ?`,
    );
    let count = 0;
    for (const row of rows) {
      const original = row.status;
      // accepted/prepared 在派发边界前（dispatched=false），dispatching 才可能已送达适配器（dispatched=true）。
      const resultSafe = JSON.stringify({
        dispatched: original === 'dispatching',
        confirmation: 'unknown',
        manual_reconcile_required: true,
        recovered_from: original,
      });
      const errorDetails = JSON.stringify({ reason: 'process_interrupted', recovered_from: original });
      // DDL 要求 uncertain 必须有 epoch/fence/prepared_at/dispatching_at；accepted/prepared 恢复时这些冻结字段
      // 原本缺失，只能补写占位值/恢复时间以满足约束，真实是否派发以 result_safe.dispatched=false 为准。
      const changed = update.run(
        RECOVERY_PLACEHOLDER_EPOCH,
        now,
        now,
        RECOVERY_ERROR_MESSAGE,
        errorDetails,
        resultSafe,
        now,
        now,
        row.target_id,
        row.principal_id,
        row.cmd_id,
        original,
      );
      if (Number(changed.changes) !== 1) {
        throw storeAutomationError('command_cas_conflict', '命令启动恢复状态迁移冲突');
      }
      count += 1;
    }
    return count;
  }

  private commandCompleteResultSync(
    db: DatabaseSync,
    scope: CommandScope,
    resultSafeJson: string,
    expectedDispatchingAt?: number,
  ): void {
    const resultJson = assertJsonColumn(resultSafeJson, RESULT_SAFE_MAX_BYTES, 'result_safe_json');
    let changed;
    if (expectedDispatchingAt === undefined) {
      changed = db
        .prepare(
          `UPDATE commands SET result_safe_json = ?
           WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = 'applied'`,
        )
        .run(resultJson, scope.target_id, scope.principal_id, scope.cmd_id);
    } else {
      const expectedAt = asFiniteNumber(expectedDispatchingAt, 'expectedDispatchingAt');
      changed = db
        .prepare(
          `UPDATE commands SET result_safe_json = ?
           WHERE target_id = ? AND principal_id = ? AND cmd_id = ? AND status = 'applied' AND dispatching_at = ?`,
        )
        .run(resultJson, scope.target_id, scope.principal_id, scope.cmd_id, expectedAt);
    }
    // 结果补全仅允许 applied 且（可选）匹配派发时间；不改变状态/时间线，不做二次补全。
    if (Number(changed.changes) !== 1) this.throwCommandCas(db, scope, 'applied');
  }

  private commandPruneSync(
    db: DatabaseSync,
    now_ms: number,
    retention_ms: number,
    max_entries: number,
    activeScopes?: readonly string[],
  ): number {
    const now = asFiniteNumber(now_ms, 'now_ms');
    const retention = asFiniteNumber(retention_ms, 'retention_ms');
    const maxEntries = asFiniteNumber(max_entries, 'max_entries');
    const cutoff = now - Math.max(0, retention);
    const activeKeys = buildActiveScopeKeys(activeScopes);
    const selectTerminal = db.prepare(
      `SELECT target_id, principal_id, cmd_id, completed_at FROM commands
       WHERE completed_at IS NOT NULL ORDER BY completed_at ASC, target_id ASC, principal_id ASC, cmd_id ASC`,
    );
    const deleteOne = db.prepare(
      'DELETE FROM commands WHERE target_id = ? AND principal_id = ? AND cmd_id = ?',
    );
    let removed = 0;

    // 第一轮：仅删除超过保留期的终态行；activeScopes 保护仍在内存中持有 Promise/补全的条目。
    const expired = db
      .prepare(
        `SELECT target_id, principal_id, cmd_id, completed_at FROM commands
         WHERE completed_at IS NOT NULL AND completed_at < ?
         ORDER BY completed_at ASC, target_id ASC, principal_id ASC, cmd_id ASC`,
      )
      .all(cutoff) as unknown as Array<{
      target_id: string;
      principal_id: string;
      cmd_id: string;
      completed_at: number;
    }>;
    for (const row of expired) {
      if (isRowActive(activeKeys, row)) continue;
      const changed = deleteOne.run(row.target_id, row.principal_id, row.cmd_id);
      removed += Number(changed.changes);
    }

    // 第二轮：终态总数仍超上限时按 completed_at ASC 淘汰最旧的非活跃终态行。
    const remaining = selectTerminal.all() as unknown as Array<{
      target_id: string;
      principal_id: string;
      cmd_id: string;
      completed_at: number;
    }>;
    const cap = Math.max(0, Math.floor(maxEntries));
    if (remaining.length > cap) {
      let needToDelete = remaining.length - cap;
      for (const row of remaining) {
        if (needToDelete <= 0) break;
        if (isRowActive(activeKeys, row)) continue;
        const changed = deleteOne.run(row.target_id, row.principal_id, row.cmd_id);
        const delta = Number(changed.changes);
        removed += delta;
        needToDelete -= delta;
      }
    }
    return removed;
  }

  // -------------------------------------------------------------------------
  // case_runs 同步实现
  // -------------------------------------------------------------------------

  private caseGetSync(db: DatabaseSync, case_id: CaseId): CaseRun | null {
    const row = db.prepare('SELECT * FROM case_runs WHERE case_id = ?').get(case_id) as unknown as
      CaseRow | undefined;
    return row === undefined ? null : mapCaseRow(row);
  }

  private caseUpsertSync(db: DatabaseSync, rec: CaseRun): void {
    const errorSafe = assertOptionalJsonColumn(rec.error_safe_json, CASE_ERROR_MAX_BYTES, 'error_safe_json');
    try {
      db.prepare(
        `INSERT INTO case_runs
          (case_id, case_hash, case_name_safe, dsl_version, status, finish_reason, error_safe_json, principal_id,
           target_id, target_kind, epoch, lease_id, plugin_version, dsh_version, started_at, finished_at, duration_ms,
           evidence_status, evidence_root, evidence_rel_dir, evidence_uri, report_uri,
           steps_total, steps_passed, steps_failed, steps_not_run, steps_cancelled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(case_id) DO UPDATE SET
           case_hash = excluded.case_hash,
           case_name_safe = excluded.case_name_safe,
           dsl_version = excluded.dsl_version,
           status = excluded.status,
           finish_reason = excluded.finish_reason,
           error_safe_json = excluded.error_safe_json,
           principal_id = excluded.principal_id,
           target_id = excluded.target_id,
           target_kind = excluded.target_kind,
           epoch = excluded.epoch,
           lease_id = excluded.lease_id,
           plugin_version = excluded.plugin_version,
           dsh_version = excluded.dsh_version,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           duration_ms = excluded.duration_ms,
           evidence_status = excluded.evidence_status,
           evidence_root = excluded.evidence_root,
           evidence_rel_dir = excluded.evidence_rel_dir,
           evidence_uri = excluded.evidence_uri,
           report_uri = excluded.report_uri,
           steps_total = excluded.steps_total,
           steps_passed = excluded.steps_passed,
           steps_failed = excluded.steps_failed,
           steps_not_run = excluded.steps_not_run,
           steps_cancelled = excluded.steps_cancelled`,
      ).run(
        rec.case_id,
        rec.case_hash,
        rec.case_name_safe,
        rec.dsl_version,
        rec.status,
        rec.finish_reason,
        errorSafe,
        rec.principal_id,
        rec.target_id,
        rec.target_kind,
        rec.epoch,
        rec.lease_id,
        rec.plugin_version,
        rec.dsh_version,
        rec.started_at,
        rec.finished_at,
        rec.duration_ms,
        rec.evidence_status,
        rec.evidence_root,
        rec.evidence_rel_dir,
        rec.evidence_uri,
        rec.report_uri,
        rec.steps_total,
        rec.steps_passed,
        rec.steps_failed,
        rec.steps_not_run,
        rec.steps_cancelled,
      );
    } catch (error) {
      // DDL CHECK（如 passed 但证据不完整）在此失败并回滚；转成稳定 reason 供调用方判定。
      throw mapSqliteError(error);
    }
  }

  private caseFinishSync(db: DatabaseSync, case_id: CaseId, patch: CaseFinishPatch): void {
    const existing = this.caseGetSync(db, case_id);
    if (existing === null) {
      throw storeAutomationError('case_not_found', '用例索引不存在');
    }
    if (existing.status !== 'running') {
      throw storeAutomationError('case_state_conflict', '仅 running 用例可收尾', {
        current_status: existing.status,
      });
    }
    // 缺省字段从现有行补齐；显式 null 则清空（用 !== undefined 区分“未提供”与“显式 null”）。
    const errorSafe = assertOptionalJsonColumn(
      patch.error_safe_json !== undefined ? patch.error_safe_json : existing.error_safe_json,
      CASE_ERROR_MAX_BYTES,
      'error_safe_json',
    );
    // incomplete 的证据没有有效 report.json，必须 report_uri=NULL；未显式提供时按证据状态归一。
    const reportUri =
      patch.report_uri !== undefined
        ? patch.report_uri
        : patch.evidence_status === 'complete'
          ? existing.report_uri
          : null;
    const merged: CaseRun = {
      ...existing,
      status: patch.status,
      finish_reason: patch.finish_reason,
      error_safe_json: errorSafe,
      target_id: patch.target_id !== undefined ? patch.target_id : existing.target_id,
      target_kind: (patch.target_kind !== undefined
        ? patch.target_kind
        : existing.target_kind) as CaseRun['target_kind'],
      epoch: patch.epoch !== undefined ? patch.epoch : existing.epoch,
      lease_id: patch.lease_id !== undefined ? patch.lease_id : existing.lease_id,
      finished_at: asFiniteNumber(patch.finished_at, 'finished_at'),
      duration_ms: asFiniteNumber(patch.duration_ms, 'duration_ms'),
      evidence_status: patch.evidence_status,
      report_uri: reportUri,
      steps_total: patch.steps_total ?? existing.steps_total,
      steps_passed: patch.steps_passed ?? existing.steps_passed,
      steps_failed: patch.steps_failed ?? existing.steps_failed,
      steps_not_run: patch.steps_not_run ?? existing.steps_not_run,
      steps_cancelled: patch.steps_cancelled ?? existing.steps_cancelled,
    };
    try {
      const changed = db
        .prepare(
          `UPDATE case_runs
           SET status = ?, finish_reason = ?, error_safe_json = ?, target_id = ?, target_kind = ?, epoch = ?,
               lease_id = ?, finished_at = ?, duration_ms = ?, evidence_status = ?, report_uri = ?,
               steps_total = ?, steps_passed = ?, steps_failed = ?, steps_not_run = ?, steps_cancelled = ?
           WHERE case_id = ? AND status = 'running'`,
        )
        .run(
          merged.status,
          merged.finish_reason,
          merged.error_safe_json,
          merged.target_id,
          merged.target_kind,
          merged.epoch,
          merged.lease_id,
          merged.finished_at,
          merged.duration_ms,
          merged.evidence_status,
          merged.report_uri,
          merged.steps_total,
          merged.steps_passed,
          merged.steps_failed,
          merged.steps_not_run,
          merged.steps_cancelled,
          case_id,
        );
      if (Number(changed.changes) !== 1) {
        throw storeAutomationError('case_state_conflict', '用例终态更新 CAS 失败');
      }
    } catch (error) {
      // passed 必须 evidence_status=complete/report_uri 非空/finish_reason=completed（DDL CHECK）；
      // 以及 passed 但证据不完整等非法组合都会在 SQLite 层被拒绝并回滚。
      throw mapSqliteError(error);
    }
  }

  private caseListSync(
    db: DatabaseSync,
    opts: { limit: number; cursor?: string; status?: CaseRun['status'] },
  ): { items: CaseRun[]; next_cursor?: string } {
    const limit = normalizeCursorLimit(opts.limit);
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (opts.status !== undefined) {
      conditions.push('status = ?');
      params.push(opts.status);
    }
    if (opts.cursor !== undefined) {
      const cursor = decodeCaseCursor(opts.cursor);
      // 与 ORDER BY started_at DESC, case_id DESC 对应的键集分页条件，避免 offset 分页在并发插入时漂移。
      conditions.push('(started_at < ? OR (started_at = ? AND case_id < ?))');
      params.push(cursor.started_at, cursor.started_at, cursor.case_id);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM case_runs ${where} ORDER BY started_at DESC, case_id DESC LIMIT ?`)
      .all(...params, limit + 1) as unknown as CaseRow[];
    const mapped = rows.slice(0, limit).map(mapCaseRow);
    const result: { items: CaseRun[]; next_cursor?: string } = { items: mapped };
    if (rows.length > limit) {
      const last = mapped[mapped.length - 1];
      if (last !== undefined) {
        result.next_cursor = encodeCaseCursor({ started_at: last.started_at, case_id: last.case_id });
      }
    }
    return result;
  }

  private casePruneIndexSync(db: DatabaseSync, caseIds: readonly CaseId[]): number {
    const del = db.prepare('DELETE FROM case_runs WHERE case_id = ?');
    let removed = 0;
    for (const caseId of caseIds) {
      // 删除索引行时 commands.case_id 由外键 ON DELETE SET NULL 自动清空（foreign_keys=ON）。
      const changed = del.run(caseId);
      removed += Number(changed.changes);
    }
    return removed;
  }

  // -------------------------------------------------------------------------
  // element_memory 同步实现
  // -------------------------------------------------------------------------

  private elementMemoryGetSync(
    db: DatabaseSync,
    memory_key: string,
    context_hash: string,
  ): ElementMemoryRecord | null {
    const row = db
      .prepare('SELECT * FROM element_memory WHERE memory_key = ? AND context_hash = ?')
      .get(memory_key, context_hash) as unknown as ElementMemoryRow | undefined;
    return row === undefined ? null : mapElementMemoryRow(row);
  }

  private elementMemoryListByContextSync(
    db: DatabaseSync,
    context_hash: string,
    limit?: number,
  ): ElementMemoryRecord[] {
    const cap = Math.max(1, Math.min(100, Math.floor(limit ?? 20)));
    const rows = db
      .prepare(
        'SELECT * FROM element_memory WHERE context_hash = ? ORDER BY last_used_at DESC, memory_key ASC LIMIT ?',
      )
      .all(context_hash, cap) as unknown as ElementMemoryRow[];
    return rows.map(mapElementMemoryRow);
  }

  private elementMemoryCountByContextSync(db: DatabaseSync, context_hash: string): number {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM element_memory WHERE context_hash = ?')
      .get(context_hash) as unknown as { n: number };
    return Number(row.n);
  }

  private elementMemorySaveSync(db: DatabaseSync, record: ElementMemoryRecord): void {
    try {
      db.prepare(
        `INSERT INTO element_memory
          (memory_key, context_hash, context_safe_json, candidates_safe_json, role, label_safe,
           created_at, last_used_at, hits, misses, last_failure_at, last_failure_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_key, context_hash) DO UPDATE SET
           context_safe_json = excluded.context_safe_json,
           candidates_safe_json = excluded.candidates_safe_json,
           role = excluded.role,
           label_safe = excluded.label_safe,
           last_used_at = excluded.last_used_at,
           hits = excluded.hits,
           misses = excluded.misses,
           last_failure_at = excluded.last_failure_at,
           last_failure_reason = excluded.last_failure_reason`,
      ).run(
        record.memory_key,
        record.context_hash,
        JSON.stringify(record.context),
        JSON.stringify(record.candidates),
        record.role,
        record.label,
        record.created_at,
        record.last_used_at,
        record.hits,
        record.misses ?? 0,
        record.last_failure_at ?? null,
        record.last_failure_reason ?? null,
      );
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private elementMemoryTouchSync(
    db: DatabaseSync,
    memory_key: string,
    context_hash: string,
    at_ms: number,
  ): void {
    db.prepare(
      'UPDATE element_memory SET hits = hits + 1, last_used_at = ? WHERE memory_key = ? AND context_hash = ?',
    ).run(at_ms, memory_key, context_hash);
  }

  private elementMemoryRemoveSync(db: DatabaseSync, memory_key: string, context_hash: string): boolean {
    const changed = db
      .prepare('DELETE FROM element_memory WHERE memory_key = ? AND context_hash = ?')
      .run(memory_key, context_hash);
    return Number(changed.changes) > 0;
  }

  private elementMemoryPruneSync(db: DatabaseSync, max_entries: number): number {
    const cap = Math.max(0, Math.floor(asFiniteNumber(max_entries, 'max_entries')));
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM element_memory').get() as unknown as {
      n: number;
    };
    const excess = Number(countRow.n) - cap;
    if (excess <= 0) return 0;
    const changed = db
      .prepare(
        `DELETE FROM element_memory
          WHERE (last_used_at, memory_key, context_hash) IN (
            SELECT last_used_at, memory_key, context_hash
              FROM element_memory
             ORDER BY last_used_at ASC, memory_key ASC, context_hash ASC
             LIMIT ?
          )`,
      )
      .run(excess);
    return Number(changed.changes);
  }

  private elementMemoryListByTerminalSync(
    db: DatabaseSync,
    terminal: string,
    limit?: number,
  ): ElementMemoryRecord[] {
    const cap = Math.max(1, Math.min(500, Math.floor(limit ?? 100)));
    const rows = db
      .prepare(
        `SELECT * FROM element_memory
          WHERE json_extract(context_safe_json, '$.terminal') = ?
          ORDER BY last_used_at DESC, memory_key ASC, context_hash ASC LIMIT ?`,
      )
      .all(terminal, cap) as unknown as ElementMemoryRow[];
    return rows.map(mapElementMemoryRow);
  }

  private elementMemoryCountByTerminalSync(db: DatabaseSync, terminal: string): number {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM element_memory WHERE json_extract(context_safe_json, '$.terminal') = ?",
      )
      .get(terminal) as unknown as { n: number };
    return Number(row.n);
  }

  /**
   * 跨终端/渠道查询：kind/transport/terminal 在 SQLite JSON 字段上过滤，query 对
   * 安全键/角色/标签/应用/页面/frame/终端/渠道做大小写不敏感子串匹配；只返回
   * 已有安全列，不读取/写出原始文本或输入值。分页参数有界，避免一次拉空全表。
   */
  private elementMemoryFilterSync(opts: ElementMemoryQuery): { where: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts.kind) {
      clauses.push("json_extract(context_safe_json, '$.kind') = ?");
      params.push(opts.kind);
    }
    if (opts.transport) {
      clauses.push("json_extract(context_safe_json, '$.transport') = ?");
      params.push(opts.transport);
    }
    if (opts.terminal) {
      clauses.push("json_extract(context_safe_json, '$.terminal') = ?");
      params.push(opts.terminal);
    }
    const needle = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
    if (needle.length > 0) {
      const pattern = `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      clauses.push(
        `lower(COALESCE(memory_key, '') || ' ' || COALESCE(role, '') || ' ' ||
          COALESCE(label_safe, '') || ' ' || COALESCE(json_extract(context_safe_json, '$.app'), '') || ' ' ||
          COALESCE(json_extract(context_safe_json, '$.page'), '') || ' ' ||
          COALESCE(json_extract(context_safe_json, '$.frame_path'), '') || ' ' ||
          COALESCE(json_extract(context_safe_json, '$.terminal'), '') || ' ' ||
          COALESCE(json_extract(context_safe_json, '$.kind'), '') || ' ' ||
          COALESCE(json_extract(context_safe_json, '$.transport'), '')) LIKE ? ESCAPE '\\'`,
      );
      params.push(pattern);
    }
    return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  private elementMemoryQuerySync(
    db: DatabaseSync,
    opts: ElementMemoryQuery,
  ): { items: ElementMemoryRecord[]; total: number } {
    const { where, params } = this.elementMemoryFilterSync(opts);
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS n FROM element_memory ${where}`)
      .get(...params) as unknown as { n: number };
    const rows = db
      .prepare(
        `SELECT * FROM element_memory ${where}
         ORDER BY last_used_at DESC, memory_key ASC, context_hash ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ElementMemoryRow[];
    return { items: rows.map(mapElementMemoryRow), total: Number(totalRow.n) };
  }

  private elementMemoryFacetsSync(db: DatabaseSync): ElementMemoryFacet[] {
    const rows = db
      .prepare(
        `SELECT COALESCE(json_extract(context_safe_json, '$.kind'), 'unknown') AS kind,
                json_extract(context_safe_json, '$.transport') AS transport,
                COALESCE(json_extract(context_safe_json, '$.terminal'), 'unknown') AS terminal,
                COUNT(*) AS n
         FROM element_memory
         GROUP BY kind, transport, terminal
         ORDER BY kind ASC, transport ASC, terminal ASC`,
      )
      .all() as unknown as Array<{ kind: string; transport: string | null; terminal: string; n: number }>;
    return rows.map((row) => ({
      kind: row.kind,
      transport: row.transport ?? null,
      terminal: row.terminal,
      count: Number(row.n),
    }));
  }

  // -------------------------------------------------------------------------
  // case_definitions / workbench_settings 同步实现
  // -------------------------------------------------------------------------

  private caseDefinitionListSync(db: DatabaseSync, limit?: number): CaseDefinitionRecord[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit ?? 100)));
    const rows = db
      .prepare('SELECT * FROM case_definitions ORDER BY updated_at DESC, definition_id DESC LIMIT ?')
      .all(cap) as unknown as CaseDefinitionRow[];
    return rows.map(mapCaseDefinitionRow);
  }

  private caseDefinitionCountSync(db: DatabaseSync): number {
    const row = db.prepare('SELECT COUNT(*) AS n FROM case_definitions').get() as unknown as {
      n: number;
    };
    return Number(row.n);
  }

  private caseDefinitionGetSync(db: DatabaseSync, definition_id: string): CaseDefinitionRecord | null {
    const row = db
      .prepare('SELECT * FROM case_definitions WHERE definition_id = ?')
      .get(definition_id) as unknown as CaseDefinitionRow | undefined;
    return row === undefined ? null : mapCaseDefinitionRow(row);
  }

  private caseDefinitionPutSync(db: DatabaseSync, record: CaseDefinitionRecord): void {
    try {
      db.prepare(
        `INSERT INTO case_definitions
          (definition_id, name, dsl_json, case_hash, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(definition_id) DO UPDATE SET
           name = excluded.name,
           dsl_json = excluded.dsl_json,
           case_hash = excluded.case_hash,
           revision = excluded.revision,
           updated_at = excluded.updated_at`,
      ).run(
        record.definition_id,
        record.name,
        record.dsl_json,
        record.case_hash,
        record.revision,
        record.created_at,
        record.updated_at,
      );
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private caseDefinitionRemoveSync(db: DatabaseSync, definition_id: string): boolean {
    const changed = db.prepare('DELETE FROM case_definitions WHERE definition_id = ?').run(definition_id);
    return Number(changed.changes) > 0;
  }

  private workbenchSettingGetSync(db: DatabaseSync, setting_key: string): WorkbenchSettingRecord | null {
    const row = db
      .prepare('SELECT * FROM workbench_settings WHERE setting_key = ?')
      .get(setting_key) as unknown as WorkbenchSettingRow | undefined;
    return row === undefined ? null : mapWorkbenchSettingRow(row);
  }

  private workbenchSettingPutSync(db: DatabaseSync, record: WorkbenchSettingRecord): void {
    try {
      db.prepare(
        `INSERT INTO workbench_settings
          (setting_key, value_json, revision, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET
           value_json = excluded.value_json,
           revision = excluded.revision,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(record.setting_key, record.value_json, record.revision, record.updated_at, record.updated_by);
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  // -------------------------------------------------------------------------
  // task_runs / task_run_items / workbench_schedules 同步实现（migration v4）
  // -------------------------------------------------------------------------

  private taskRunWriteSync(db: DatabaseSync, rec: TaskRunRecord, upsert: boolean): void {
    const source = mapTaskSourceColumns(rec.source);
    const sql = `INSERT INTO task_runs
        (run_id, name, source_type, source_id, source_name, trigger, schedule_id, status,
         total_items, passed_items, failed_items, cancelled_items, running_items, queued_items,
         progress, created_at, started_at, finished_at, duration_ms, cancel_requested, principal_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ${
         upsert
           ? `ON CONFLICT(run_id) DO UPDATE SET
                name = excluded.name,
                source_type = excluded.source_type,
                source_id = excluded.source_id,
                source_name = excluded.source_name,
                trigger = excluded.trigger,
                schedule_id = excluded.schedule_id,
                status = excluded.status,
                total_items = excluded.total_items,
                passed_items = excluded.passed_items,
                failed_items = excluded.failed_items,
                cancelled_items = excluded.cancelled_items,
                running_items = excluded.running_items,
                queued_items = excluded.queued_items,
                progress = excluded.progress,
                started_at = excluded.started_at,
                finished_at = excluded.finished_at,
                duration_ms = excluded.duration_ms,
                cancel_requested = excluded.cancel_requested,
                principal_id = excluded.principal_id`
           : ''
       }`;
    try {
      db.prepare(sql).run(
        rec.run_id,
        rec.name,
        source.type,
        source.id,
        rec.source_name,
        rec.trigger,
        rec.schedule_id,
        rec.status,
        rec.total_items,
        rec.passed_items,
        rec.failed_items,
        rec.cancelled_items,
        rec.running_items,
        rec.queued_items,
        rec.progress,
        rec.created_at,
        rec.started_at,
        rec.finished_at,
        rec.duration_ms,
        rec.cancel_requested ? 1 : 0,
        rec.principal_id,
      );
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private taskRunInsertSync(db: DatabaseSync, record: TaskRunRecord): void {
    // 插入只用于新建 run；重复 run_id 走约束失败而不静默覆盖提交快照。
    this.taskRunWriteSync(db, record, false);
  }

  private taskRunPutSync(db: DatabaseSync, record: TaskRunRecord): void {
    // 状态/计数更新保留 created_at，其余字段由服务在事务内基于最新行重算后写回。
    this.taskRunWriteSync(db, record, true);
  }

  private taskRunGetSync(db: DatabaseSync, run_id: string): TaskRunRecord | null {
    const row = db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(run_id) as unknown as
      TaskRunRow | undefined;
    return row === undefined ? null : mapTaskRunRow(row);
  }

  private taskRunListSync(
    db: DatabaseSync,
    opts: { limit: number; cursor?: string },
  ): { items: TaskRunRecord[]; total: number; next_cursor?: string } {
    const limit = normalizeCursorLimit(opts.limit);
    const params: SqlValue[] = [];
    let where = '';
    if (opts.cursor !== undefined) {
      const cursor = decodeTaskRunCursor(opts.cursor);
      // 与 ORDER BY created_at DESC, run_id DESC 对应的键集分页，避免新提交导致页码漂移。
      where = 'WHERE (created_at < ? OR (created_at = ? AND run_id < ?))';
      params.push(cursor.created_at, cursor.created_at, cursor.run_id);
    }
    const rows = db
      .prepare(`SELECT * FROM task_runs ${where} ORDER BY created_at DESC, run_id DESC LIMIT ?`)
      .all(...params, limit + 1) as unknown as TaskRunRow[];
    const mapped = rows.slice(0, limit).map(mapTaskRunRow);
    const totalRow = db.prepare('SELECT COUNT(*) AS n FROM task_runs').get() as unknown as { n: number };
    const result: { items: TaskRunRecord[]; total: number; next_cursor?: string } = {
      items: mapped,
      total: Number(totalRow.n),
    };
    if (rows.length > limit) {
      const last = mapped[mapped.length - 1];
      if (last !== undefined) {
        result.next_cursor = encodeTaskRunCursor({ created_at: last.created_at, run_id: last.run_id });
      }
    }
    return result;
  }

  private taskRunListActiveSync(db: DatabaseSync): TaskRunRecord[] {
    // 启动恢复只扫描索引覆盖的 queued/running run，避免全表扫描。
    const rows = db
      .prepare(
        "SELECT * FROM task_runs WHERE status IN ('queued','running') ORDER BY created_at ASC, run_id ASC",
      )
      .all() as unknown as TaskRunRow[];
    return rows.map(mapTaskRunRow);
  }

  private taskRunCountActiveByScheduleSync(db: DatabaseSync, schedule_id: string): number {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM task_runs WHERE schedule_id = ? AND status IN ('queued','running')")
      .get(schedule_id) as unknown as { n: number };
    return Number(row.n);
  }

  private taskRunActiveItemCountsSync(db: DatabaseSync): { running_items: number; queued_items: number } {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(running_items), 0) AS running_items, COALESCE(SUM(queued_items), 0) AS queued_items
           FROM task_runs WHERE status IN ('queued','running')`,
      )
      .get() as unknown as { running_items: number; queued_items: number };
    return { running_items: Number(row.running_items), queued_items: Number(row.queued_items) };
  }

  private taskRunItemWriteSync(db: DatabaseSync, rec: TaskRunItemRecord, upsert: boolean): void {
    const sql = `INSERT INTO task_run_items
        (run_id, item_index, target_id, target_name, target_kind, target_transport, status, progress,
         step_index, step_total, case_id, finish_reason, error_code, error_message, created_at,
         started_at, finished_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ${
         upsert
           ? `ON CONFLICT(run_id, item_index) DO UPDATE SET
                target_id = excluded.target_id,
                target_name = excluded.target_name,
                target_kind = excluded.target_kind,
                target_transport = excluded.target_transport,
                status = excluded.status,
                progress = excluded.progress,
                step_index = excluded.step_index,
                step_total = excluded.step_total,
                case_id = excluded.case_id,
                finish_reason = excluded.finish_reason,
                error_code = excluded.error_code,
                error_message = excluded.error_message,
                started_at = excluded.started_at,
                finished_at = excluded.finished_at,
                duration_ms = excluded.duration_ms`
           : ''
       }`;
    try {
      db.prepare(sql).run(
        rec.run_id,
        rec.item_index,
        rec.target_id,
        rec.target_name,
        rec.target_kind,
        rec.target_transport,
        rec.status,
        rec.progress,
        rec.step_index,
        rec.step_total,
        rec.case_id,
        rec.finish_reason,
        rec.error_code,
        rec.error_message,
        rec.created_at,
        rec.started_at,
        rec.finished_at,
        rec.duration_ms,
      );
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private taskRunItemInsertSync(db: DatabaseSync, record: TaskRunItemRecord): void {
    this.taskRunItemWriteSync(db, record, false);
  }

  private taskRunItemPutSync(db: DatabaseSync, record: TaskRunItemRecord): void {
    this.taskRunItemWriteSync(db, record, true);
  }

  private taskRunItemListByRunSync(db: DatabaseSync, run_id: string): TaskRunItemRecord[] {
    const rows = db
      .prepare('SELECT * FROM task_run_items WHERE run_id = ? ORDER BY item_index ASC')
      .all(run_id) as unknown as TaskRunItemRow[];
    return rows.map(mapTaskRunItemRow);
  }

  private taskRunItemListByRunsSync(db: DatabaseSync, run_ids: readonly string[]): TaskRunItemRecord[] {
    // 记录去重后一次性取回整页明细（主键前缀 run_id 命中 PRIMARY KEY），列表不再逐 run 查询。
    const unique = [...new Set(run_ids)];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT * FROM task_run_items WHERE run_id IN (${placeholders}) ORDER BY run_id ASC, item_index ASC`,
      )
      .all(...unique) as unknown as TaskRunItemRow[];
    return rows.map(mapTaskRunItemRow);
  }

  private scheduleListSync(db: DatabaseSync): ScheduleRecord[] {
    const rows = db
      .prepare('SELECT * FROM workbench_schedules ORDER BY created_at ASC, schedule_id ASC')
      .all() as unknown as ScheduleRow[];
    return rows.map(mapScheduleRow);
  }

  private scheduleGetSync(db: DatabaseSync, schedule_id: string): ScheduleRecord | null {
    const row = db
      .prepare('SELECT * FROM workbench_schedules WHERE schedule_id = ?')
      .get(schedule_id) as unknown as ScheduleRow | undefined;
    return row === undefined ? null : mapScheduleRow(row);
  }

  private schedulePutSync(db: DatabaseSync, record: ScheduleRecord): void {
    const source = mapTaskSourceColumns(record.source);
    try {
      db.prepare(
        `INSERT INTO workbench_schedules
          (schedule_id, name, description, enabled, frequency, hour, minute, source_type, source_id,
           revision, next_run_at, last_run_at, last_run_id, last_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(schedule_id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           enabled = excluded.enabled,
           frequency = excluded.frequency,
           hour = excluded.hour,
           minute = excluded.minute,
           source_type = excluded.source_type,
           source_id = excluded.source_id,
           revision = excluded.revision,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_run_id = excluded.last_run_id,
           last_status = excluded.last_status,
           updated_at = excluded.updated_at`,
      ).run(
        record.schedule_id,
        record.name,
        record.description,
        record.enabled ? 1 : 0,
        record.rule.frequency,
        record.rule.hour,
        record.rule.minute,
        source.type,
        source.id,
        record.revision,
        record.next_run_at,
        record.last_run_at,
        record.last_run_id,
        record.last_status,
        record.created_at,
        record.updated_at,
      );
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private scheduleCountSync(db: DatabaseSync): number {
    const row = db.prepare('SELECT COUNT(*) AS n FROM workbench_schedules').get() as unknown as {
      n: number;
    };
    return Number(row.n);
  }

  private scheduleRemoveSync(db: DatabaseSync, schedule_id: string): boolean {
    const changed = db.prepare('DELETE FROM workbench_schedules WHERE schedule_id = ?').run(schedule_id);
    return Number(changed.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // audit 同步实现
  // -------------------------------------------------------------------------

  private auditPruneSync(
    db: DatabaseSync,
    now_ms: number,
    retention_ms: number,
    max_entries: number,
    reserve_slots: number,
  ): number {
    const now = asFiniteNumber(now_ms, 'now_ms');
    const retention = Math.max(0, Math.floor(asFiniteNumber(retention_ms, 'retention_ms')));
    const cap = Math.max(1, Math.floor(asFiniteNumber(max_entries, 'max_entries')));
    let removed = 0;
    // 先按保留期清理（严格早于 cutoff），再按条数上限从最旧删除。
    const cutoff = now - retention;
    const expired = db.prepare('DELETE FROM audit_records WHERE occurred_at < ?').run(cutoff);
    removed += Number(expired.changes);
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM audit_records').get() as unknown as
      { n?: number } | undefined;
    const count = Number(countRow?.n ?? 0);
    if (count + reserve_slots > cap) {
      const excess = count + reserve_slots - cap;
      const deleted = db
        .prepare(
          `DELETE FROM audit_records WHERE audit_seq IN (
             SELECT audit_seq FROM audit_records ORDER BY occurred_at ASC, audit_seq ASC LIMIT ?
           )`,
        )
        .run(excess);
      removed += Number(deleted.changes);
    }
    return removed;
  }

  private auditAppendSync(db: DatabaseSync, rec: AuditRecord, maxEntriesOverride?: number): void {
    if (typeof rec.occurred_at !== 'number' || !Number.isFinite(rec.occurred_at)) {
      throw invalidStoreInput('invalid_store_input', '审计 occurred_at 必须为有限数字', 'occurred_at');
    }
    if (typeof rec.event_type !== 'string' || rec.event_type.length === 0) {
      throw invalidStoreInput('invalid_store_input', '审计 event_type 不能为空', 'event_type');
    }
    if (typeof rec.principal_id !== 'string' || rec.principal_id.length === 0) {
      throw invalidStoreInput('invalid_store_input', '审计 principal_id 不能为空', 'principal_id');
    }
    const outcome = toDbAuditOutcome(rec.outcome);
    let detailsText: string;
    try {
      // details_safe 由调用方保证只含安全值；这里只序列化并校验大小，不再做脱敏。
      detailsText = JSON.stringify(rec.details_safe ?? {});
    } catch {
      throw invalidStoreInput('invalid_store_input', '审计 details_safe 无法序列化', 'details_safe_json');
    }
    if (typeof detailsText !== 'string') detailsText = '{}';
    const detailsSafe = assertJsonColumn(detailsText, AUDIT_DETAILS_MAX_BYTES, 'details_safe_json');

    const maxEntries = positiveIntegerOr(maxEntriesOverride, this.auditMaxEntries);
    // 以新事件的 occurred_at 作为本轮保留期基线：生产调用方用 Clock.wall_now_ms 生成 occurred_at，
    // 两者等价；而独立审计/测试只提供事件时间时不会被墙钟差误判为过期。
    const now = rec.occurred_at;
    // 预留 1 个槽位给即将插入的记录，保证插入后总数不超过上限且最旧优先淘汰。
    this.auditPruneSync(db, now, this.auditRetentionMs, maxEntries, 1);
    db.prepare(
      `INSERT INTO audit_records
        (occurred_at, event_type, actor_principal_id, actor_kind, target_id, session_id, epoch, lease_id, fence,
         cmd_id, case_id, action, outcome, error_code, duration_ms, details_safe_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rec.occurred_at,
      rec.event_type,
      rec.principal_id,
      rec.kind ?? null,
      rec.target_id ?? null,
      rec.session_id ?? null,
      rec.epoch ?? null,
      rec.lease_id ?? null,
      null,
      rec.cmd_id ?? null,
      rec.case_id ?? null,
      rec.action ?? null,
      outcome,
      rec.error_code ?? null,
      rec.duration_ms ?? null,
      detailsSafe,
    );
  }

  private auditQuerySync(db: DatabaseSync, filter: AuditFilter): AuditRecord[] {
    const limit = normalizeAuditLimit(filter.limit);
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (filter.cmd_id !== undefined) {
      conditions.push('cmd_id = ?');
      params.push(filter.cmd_id);
    }
    if (filter.case_id !== undefined) {
      conditions.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.target_id !== undefined) {
      conditions.push('target_id = ?');
      params.push(filter.target_id);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT audit_seq, occurred_at, event_type, actor_principal_id, actor_kind, target_id, session_id, epoch,
                lease_id, fence, cmd_id, case_id, action, outcome, error_code, duration_ms, details_safe_json
         FROM audit_records ${where}
         ORDER BY occurred_at ASC, audit_seq ASC LIMIT ?`,
      )
      .all(...params, limit) as unknown as AuditRow[];
    return rows.map(mapAuditRow);
  }

  // -------------------------------------------------------------------------
  // 公共异步写入/读取辅助（全部进入串行队列）
  // -------------------------------------------------------------------------

  appendAudit(rec: AuditRecord): Promise<void> {
    return this.enqueueOpen(async () => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      try {
        db.exec('BEGIN IMMEDIATE');
        try {
          this.auditAppendSync(db, rec, this.auditMaxEntries);
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // 保留原始错误。
            }
          }
          throw error;
        }
      } catch (error) {
        throw mapSqliteError(error);
      }
    });
  }

  getCommand(scope: CommandScope): Promise<CommandRecord | null> {
    return this.enqueueOpen(() => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      return this.commandGetSync(db, scope);
    });
  }

  getCase(case_id: CaseId): Promise<CaseRun | null> {
    return this.enqueueOpen(() => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      return this.caseGetSync(db, case_id);
    });
  }

  listRunningCases(): Promise<CaseRun[]> {
    return this.enqueueOpen(() => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      const rows = db
        .prepare("SELECT * FROM case_runs WHERE status = 'running' ORDER BY started_at ASC, case_id ASC")
        .all() as unknown as CaseRow[];
      return rows.map(mapCaseRow);
    });
  }

  listCases(opts: {
    limit: number;
    cursor?: string;
    status?: CaseRun['status'];
  }): Promise<{ items: CaseRun[]; next_cursor?: string }> {
    return this.enqueueOpen(() => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      return this.caseListSync(db, opts);
    });
  }

  pruneCommands(now_ms: number, retention_ms: number, max_entries: number): Promise<number> {
    return this.enqueueOpen(async () => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      try {
        db.exec('BEGIN IMMEDIATE');
        const removed = this.commandPruneSync(db, now_ms, retention_ms, max_entries);
        db.exec('COMMIT');
        return removed;
      } catch (error) {
        if (db.isTransaction) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // 保留原始错误。
          }
        }
        throw mapSqliteError(error);
      }
    });
  }

  pruneAudit(now_ms: number, retention_ms?: number, max_entries?: number): Promise<number> {
    return this.enqueueOpen(async () => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      try {
        db.exec('BEGIN IMMEDIATE');
        const removed = this.auditPruneSync(
          db,
          now_ms,
          retention_ms ?? this.auditRetentionMs,
          max_entries ?? this.auditMaxEntries,
          0,
        );
        db.exec('COMMIT');
        return removed;
      } catch (error) {
        if (db.isTransaction) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // 保留原始错误。
          }
        }
        throw mapSqliteError(error);
      }
    });
  }

  queryAudit(filter: AuditFilter): Promise<AuditRecord[]> {
    return this.enqueueOpen(() => {
      const db = this.db;
      if (db === null) throw storeClosedError('closed');
      return this.auditQuerySync(db, filter);
    });
  }
}

// 工厂便于组合根在不暴露具体构造细节的前提下创建 Store。
export function createSqliteStateStore(options: SqliteStateStoreOptions = {}): SqliteStateStore {
  return new SqliteStateStore(options);
}

export default SqliteStateStore;
