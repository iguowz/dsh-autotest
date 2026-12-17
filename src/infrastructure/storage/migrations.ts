import { createHash } from 'node:crypto';

// v1 初始迁移的规范 DDL：与 docs/data-design.md §6.3 逐条对应。
// 这里保持静态字符串，便于启动时用 SHA-256 校验已应用迁移是否被改动。
export const INITIAL_SCHEMA_SQL = `
CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  checksum    TEXT NOT NULL,
  applied_at  INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE store_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE case_runs (
  case_id            TEXT NOT NULL PRIMARY KEY,
  case_hash          TEXT NOT NULL,
  case_name_safe     TEXT NOT NULL,
  dsl_version        INTEGER NOT NULL CHECK (dsl_version = 1),
  status             TEXT NOT NULL CHECK (status IN ('running','passed','failed','cancelled')),
  finish_reason      TEXT CHECK (finish_reason IS NULL OR finish_reason IN
                        ('completed','assertion_failed','step_error','startup_failed','lease_lost','timeout','cancelled',
                         'redaction_failed','evidence_failed','interrupted','process_interrupted')),
  error_safe_json    TEXT CHECK (error_safe_json IS NULL OR (json_valid(error_safe_json) AND length(CAST(error_safe_json AS BLOB)) <= 2048)),
  principal_id       TEXT NOT NULL,
  target_id          TEXT,
  target_kind        TEXT,
  epoch              TEXT,
  lease_id           TEXT,
  plugin_version     TEXT NOT NULL,
  dsh_version        TEXT,
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  duration_ms        INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  evidence_status    TEXT NOT NULL CHECK (evidence_status IN ('in_progress','complete','incomplete')),
  evidence_root      TEXT NOT NULL,
  evidence_rel_dir   TEXT NOT NULL,
  evidence_uri       TEXT NOT NULL,
  report_uri         TEXT,
  steps_total        INTEGER NOT NULL DEFAULT 0 CHECK (steps_total >= 0),
  steps_passed       INTEGER NOT NULL DEFAULT 0 CHECK (steps_passed >= 0),
  steps_failed       INTEGER NOT NULL DEFAULT 0 CHECK (steps_failed >= 0),
  steps_not_run      INTEGER NOT NULL DEFAULT 0 CHECK (steps_not_run >= 0),
  steps_cancelled    INTEGER NOT NULL DEFAULT 0 CHECK (steps_cancelled >= 0),
  CHECK (length(evidence_rel_dir) > 0 AND evidence_rel_dir NOT LIKE '%..%'),
  CHECK ((status = 'running') = (evidence_status = 'in_progress')),
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK ((evidence_status = 'complete') = (report_uri IS NOT NULL)),
  CHECK (status <> 'passed' OR (evidence_status = 'complete' AND finish_reason = 'completed')),
  CHECK (status = 'running' OR finish_reason IS NOT NULL)
) WITHOUT ROWID;

CREATE INDEX idx_case_runs_status_started ON case_runs(status, started_at);
CREATE INDEX idx_case_runs_finished ON case_runs(finished_at) WHERE finished_at IS NOT NULL;

CREATE TABLE commands (
  target_id               TEXT NOT NULL,
  principal_id            TEXT NOT NULL,
  cmd_id                  TEXT NOT NULL,
  fingerprint             TEXT NOT NULL,
  fingerprint_version     INTEGER NOT NULL CHECK (fingerprint_version = 1),
  status                  TEXT NOT NULL CHECK (status IN
                            ('accepted','prepared','dispatching','applied','failed','uncertain','cancelled_before_dispatch')),
  action                  TEXT NOT NULL,
  lease_id                TEXT NOT NULL,
  epoch                   TEXT,
  fence                   INTEGER CHECK (fence IS NULL OR fence >= 1),
  case_id                 TEXT,
  request_safe_json       TEXT NOT NULL CHECK (json_valid(request_safe_json)
                            AND length(CAST(request_safe_json AS BLOB)) <= 1024),
  result_safe_json        TEXT CHECK (result_safe_json IS NULL OR (json_valid(result_safe_json)
                            AND length(CAST(result_safe_json AS BLOB)) <= 2048)),
  error_code              TEXT,
  error_message_safe      TEXT CHECK (error_message_safe IS NULL OR length(CAST(error_message_safe AS BLOB)) <= 512),
  error_details_safe_json TEXT CHECK (error_details_safe_json IS NULL OR (json_valid(error_details_safe_json)
                            AND length(CAST(error_details_safe_json AS BLOB)) <= 1024)),
  created_at              INTEGER NOT NULL,
  prepared_at             INTEGER,
  dispatching_at          INTEGER,
  completed_at            INTEGER,
  recovered_at            INTEGER,
  PRIMARY KEY (target_id, principal_id, cmd_id),
  FOREIGN KEY (case_id) REFERENCES case_runs(case_id) ON DELETE SET NULL,
  CHECK (status NOT IN ('prepared','dispatching','applied','uncertain')
           OR (epoch IS NOT NULL AND fence IS NOT NULL AND prepared_at IS NOT NULL)),
  CHECK (status NOT IN ('dispatching','applied','uncertain') OR dispatching_at IS NOT NULL),
  CHECK (status <> 'cancelled_before_dispatch' OR dispatching_at IS NULL),
  CHECK (status <> 'prepared' OR dispatching_at IS NULL),
  CHECK ((status IN ('applied','failed','uncertain','cancelled_before_dispatch')) = (completed_at IS NOT NULL)),
  CHECK (status NOT IN ('applied','failed','uncertain','cancelled_before_dispatch') OR result_safe_json IS NOT NULL),
  CHECK (status NOT IN ('failed','uncertain','cancelled_before_dispatch') OR error_code IS NOT NULL),
  CHECK (status IN ('applied','dispatching') OR error_code IS NULL
           OR status IN ('failed','uncertain','cancelled_before_dispatch'))
) WITHOUT ROWID;

CREATE INDEX idx_commands_prune ON commands(completed_at) WHERE completed_at IS NOT NULL;
CREATE INDEX idx_commands_status_created ON commands(status, created_at);
CREATE INDEX idx_commands_case ON commands(case_id, created_at) WHERE case_id IS NOT NULL;

CREATE TABLE audit_records (
  audit_seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at        INTEGER NOT NULL,
  event_type         TEXT NOT NULL,
  actor_principal_id TEXT,
  actor_kind         TEXT,
  target_id          TEXT,
  session_id         TEXT,
  epoch              TEXT,
  lease_id           TEXT,
  fence              INTEGER,
  cmd_id             TEXT,
  case_id            TEXT,
  action             TEXT,
  outcome            TEXT NOT NULL CHECK (outcome IN ('ok','denied','error','cancelled','uncertain')),
  error_code         TEXT,
  duration_ms        INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  details_safe_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_safe_json)
                        AND length(CAST(details_safe_json AS BLOB)) <= 1024)
);

CREATE INDEX idx_audit_occurred ON audit_records(occurred_at);
CREATE INDEX idx_audit_cmd ON audit_records(cmd_id, occurred_at) WHERE cmd_id IS NOT NULL;
CREATE INDEX idx_audit_case ON audit_records(case_id, occurred_at) WHERE case_id IS NOT NULL;
CREATE INDEX idx_audit_target ON audit_records(target_id, occurred_at) WHERE target_id IS NOT NULL;
`;

// v2：跨会话的元素记忆。只保存脱敏后的上下文/定位器，不保存坐标或原始输入。
// 主键把语义键限定在特定终端、应用、页面与 frame 内，避免同名控件串用。
export const ELEMENT_MEMORY_SCHEMA_SQL = `
CREATE TABLE element_memory (
  memory_key          TEXT NOT NULL CHECK (length(memory_key) BETWEEN 1 AND 96),
  context_hash        TEXT NOT NULL CHECK (length(context_hash) = 64),
  context_safe_json   TEXT NOT NULL CHECK (json_valid(context_safe_json)
                        AND length(CAST(context_safe_json AS BLOB)) <= 1024),
  candidates_safe_json TEXT NOT NULL CHECK (json_valid(candidates_safe_json)
                        AND length(CAST(candidates_safe_json AS BLOB)) <= 2048),
  role                TEXT NOT NULL CHECK (length(role) <= 128),
  label_safe          TEXT CHECK (label_safe IS NULL OR length(CAST(label_safe AS BLOB)) <= 256),
  created_at          INTEGER NOT NULL,
  last_used_at        INTEGER NOT NULL,
  hits                INTEGER NOT NULL DEFAULT 0 CHECK (hits >= 0),
  PRIMARY KEY (memory_key, context_hash)
) WITHOUT ROWID;

CREATE INDEX idx_element_memory_context_used ON element_memory(context_hash, last_used_at DESC);
`;

// v5：元素记忆失败反馈。misses 为连续解析失败次数，达到阈值后软隔离；
// last_failure_at/reason 仅记录稳定元数据，便于 AI/工作台判断是否需要重新教学。
export const ELEMENT_MEMORY_OUTCOME_SCHEMA_SQL = `
ALTER TABLE element_memory ADD COLUMN misses INTEGER NOT NULL DEFAULT 0 CHECK (misses >= 0);
ALTER TABLE element_memory ADD COLUMN last_failure_at INTEGER;
ALTER TABLE element_memory ADD COLUMN last_failure_reason TEXT CHECK (last_failure_reason IS NULL OR length(last_failure_reason) <= 64);
`;

// v3：AutoTest 工作台的用户数据。用例定义与执行历史 case_runs 分表，避免
// 编辑/删除用例库条目破坏历史报告；工作台设置只保存非秘密 JSON。
export const WORKBENCH_SCHEMA_SQL = `
CREATE TABLE case_definitions (
  definition_id   TEXT PRIMARY KEY CHECK (length(definition_id) BETWEEN 1 AND 128),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  dsl_json        TEXT NOT NULL CHECK (json_valid(dsl_json)
                    AND length(CAST(dsl_json AS BLOB)) <= 262144),
  case_hash       TEXT NOT NULL CHECK (length(case_hash) BETWEEN 1 AND 128),
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  CHECK (updated_at >= created_at)
) WITHOUT ROWID;

CREATE INDEX idx_case_definitions_updated ON case_definitions(updated_at DESC, definition_id DESC);

CREATE TABLE workbench_settings (
  setting_key     TEXT PRIMARY KEY CHECK (length(setting_key) BETWEEN 1 AND 128),
  value_json      TEXT NOT NULL CHECK (json_valid(value_json)
                    AND length(CAST(value_json AS BLOB)) <= 8192),
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at      INTEGER NOT NULL,
  updated_by      TEXT NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 256)
) WITHOUT ROWID;
`;

// v4：AutoTest 真实任务运行与定时计划。主表保存安全投影后的计数/状态，列表读主表
// 后在服务层按当页 run_id 一次批量取明细；DDL CHECK 兜底枚举、范围与时间线不变量。
export const TASK_SCHEDULE_SCHEMA_SQL = `
CREATE TABLE task_runs (
  run_id            TEXT NOT NULL PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 64),
  name              TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  source_type       TEXT NOT NULL CHECK (source_type IN ('preset','definition')),
  source_id         TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  source_name       TEXT NOT NULL CHECK (length(source_name) BETWEEN 1 AND 200),
  trigger           TEXT NOT NULL CHECK (trigger IN ('manual','schedule')),
  schedule_id       TEXT CHECK (schedule_id IS NULL OR length(schedule_id) BETWEEN 1 AND 64),
  status            TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  total_items       INTEGER NOT NULL CHECK (total_items >= 0),
  passed_items      INTEGER NOT NULL DEFAULT 0 CHECK (passed_items >= 0),
  failed_items      INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
  cancelled_items   INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_items >= 0),
  running_items     INTEGER NOT NULL DEFAULT 0 CHECK (running_items >= 0),
  queued_items      INTEGER NOT NULL DEFAULT 0 CHECK (queued_items >= 0),
  progress          INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  created_at        INTEGER NOT NULL,
  started_at        INTEGER,
  finished_at       INTEGER,
  duration_ms       INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  cancel_requested  INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  principal_id      TEXT NOT NULL CHECK (length(principal_id) BETWEEN 1 AND 256),
  CHECK ((status IN ('queued','running')) = (finished_at IS NULL)),
  CHECK (status <> 'queued' OR started_at IS NULL),
  CHECK (status <> 'running' OR started_at IS NOT NULL),
  CHECK (trigger = 'schedule' OR schedule_id IS NULL),
  CHECK (trigger <> 'schedule' OR schedule_id IS NOT NULL),
  CHECK (source_type <> 'preset' OR source_id = 'smoke')
) WITHOUT ROWID;

CREATE INDEX idx_task_runs_created ON task_runs(created_at DESC, run_id DESC);
CREATE INDEX idx_task_runs_active ON task_runs(status, created_at) WHERE status IN ('queued','running');
CREATE INDEX idx_task_runs_schedule_active ON task_runs(schedule_id)
  WHERE schedule_id IS NOT NULL AND status IN ('queued','running');

CREATE TABLE task_run_items (
  run_id            TEXT NOT NULL,
  item_index        INTEGER NOT NULL CHECK (item_index >= 0),
  target_id         TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  target_name       TEXT NOT NULL CHECK (length(target_name) BETWEEN 1 AND 200),
  target_kind       TEXT,
  target_transport  TEXT,
  status            TEXT NOT NULL CHECK (status IN ('queued','running','passed','failed','cancelled','skipped')),
  progress          INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  step_index        INTEGER NOT NULL DEFAULT 0 CHECK (step_index >= 0),
  step_total        INTEGER NOT NULL DEFAULT 0 CHECK (step_total >= 0),
  case_id           TEXT,
  finish_reason     TEXT CHECK (finish_reason IS NULL OR length(finish_reason) <= 64),
  error_code        TEXT CHECK (error_code IS NULL OR length(error_code) <= 64),
  error_message     TEXT CHECK (error_message IS NULL OR length(CAST(error_message AS BLOB)) <= 512),
  created_at        INTEGER NOT NULL,
  started_at        INTEGER,
  finished_at       INTEGER,
  duration_ms       INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  PRIMARY KEY (run_id, item_index),
  FOREIGN KEY (run_id) REFERENCES task_runs(run_id) ON DELETE CASCADE,
  CHECK (status <> 'queued' OR started_at IS NULL),
  CHECK (status NOT IN ('running','passed','failed') OR started_at IS NOT NULL),
  CHECK ((status IN ('passed','failed','cancelled','skipped')) = (finished_at IS NOT NULL)),
  CHECK (step_index <= step_total)
) WITHOUT ROWID;

CREATE INDEX idx_task_run_items_status ON task_run_items(status, run_id, item_index);

CREATE TABLE workbench_schedules (
  schedule_id   TEXT NOT NULL PRIMARY KEY CHECK (length(schedule_id) BETWEEN 1 AND 64),
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description   TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  frequency     TEXT NOT NULL CHECK (frequency IN ('daily','weekdays')),
  hour          INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23),
  minute        INTEGER NOT NULL CHECK (minute BETWEEN 0 AND 59),
  source_type   TEXT NOT NULL CHECK (source_type IN ('preset','definition')),
  source_id     TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  next_run_at   INTEGER,
  last_run_at   INTEGER,
  last_run_id   TEXT,
  last_status   TEXT CHECK (last_status IS NULL OR length(last_status) <= 32),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK (updated_at >= created_at),
  CHECK (enabled = 1 OR next_run_at IS NULL),
  CHECK (source_type <> 'preset' OR source_id = 'smoke')
) WITHOUT ROWID;

CREATE INDEX idx_workbench_schedules_due ON workbench_schedules(enabled, next_run_at) WHERE enabled = 1;
`;

export interface StoreMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 内置迁移表按 version 严格递增；未来新增迁移只需追加条目，schema_migrations
// 的前缀校验与事务化应用框架会自动处理。
export const MIGRATIONS: readonly StoreMigration[] = [
  {
    version: 1,
    name: '0001_init',
    sql: INITIAL_SCHEMA_SQL,
    checksum: sha256Hex(INITIAL_SCHEMA_SQL),
  },
  {
    version: 2,
    name: '0002_element_memory',
    sql: ELEMENT_MEMORY_SCHEMA_SQL,
    checksum: sha256Hex(ELEMENT_MEMORY_SCHEMA_SQL),
  },
  {
    version: 3,
    name: '0003_workbench_data',
    sql: WORKBENCH_SCHEMA_SQL,
    checksum: sha256Hex(WORKBENCH_SCHEMA_SQL),
  },
  {
    version: 4,
    name: '0004_task_schedules',
    sql: TASK_SCHEDULE_SCHEMA_SQL,
    checksum: sha256Hex(TASK_SCHEDULE_SCHEMA_SQL),
  },
  {
    version: 5,
    name: '0005_element_memory_outcomes',
    sql: ELEMENT_MEMORY_OUTCOME_SCHEMA_SQL,
    checksum: sha256Hex(ELEMENT_MEMORY_OUTCOME_SCHEMA_SQL),
  },
];

export const MAX_SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
