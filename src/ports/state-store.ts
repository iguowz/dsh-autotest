import type {
  ActionName,
  AuditRecord,
  CaseId,
  CaseDefinitionRecord,
  CaseRun,
  CommandRecord,
  CommandScope,
  CommandStatus,
  ElementMemoryRecord,
  ErrorCode,
  ScheduleRecord,
  TaskRunItemRecord,
  TaskRunRecord,
  WorkbenchSettingRecord,
} from '../contracts/types.js';

export interface CommandAcceptInput {
  target_id: string;
  principal_id: string;
  cmd_id: string;
  fingerprint: string;
  fingerprint_version: 1;
  action: ActionName;
  lease_id: string;
  case_id?: CaseId | null;
  request_safe_json: string;
  created_at: number;
}

export interface CommandFinishPatch {
  status: 'applied' | 'failed' | 'uncertain' | 'cancelled_before_dispatch';
  completed_at: number;
  result_safe_json: string;
  error_code?: ErrorCode | null;
  error_message_safe?: string | null;
  error_details_safe_json?: string | null;
}

export interface CaseFinishPatch {
  status: 'passed' | 'failed' | 'cancelled';
  finish_reason: string;
  error_safe_json?: string | null;
  finished_at: number;
  duration_ms: number;
  evidence_status: 'complete' | 'incomplete';
  report_uri?: string | null;
  steps_total?: number;
  steps_passed?: number;
  steps_failed?: number;
  steps_not_run?: number;
  steps_cancelled?: number;
  target_id?: string | null;
  target_kind?: string | null;
  epoch?: string | null;
  lease_id?: string | null;
}

export interface AuditFilter {
  cmd_id?: string;
  case_id?: string;
  target_id?: string;
  limit?: number;
}

/** 跨终端/跨渠道元素记忆查询条件；字段缺省表示不过滤。 */
export interface ElementMemoryQuery {
  kind?: string;
  transport?: string;
  terminal?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface ElementMemoryFacet {
  kind: string;
  transport: string | null;
  terminal: string;
  count: number;
}

export interface StateStoreTx {
  commands: {
    get(scope: CommandScope): CommandRecord | null;
    accept(input: CommandAcceptInput): CommandRecord;
    markPrepared(
      scope: CommandScope,
      patch: { prepared_at_ms: number; epoch: string; fence: number; request_safe_json?: string },
    ): void;
    beginDispatch(scope: CommandScope, patch: { dispatched_at_ms: number }): void;
    finish(scope: CommandScope, patch: CommandFinishPatch, expected?: CommandStatus[]): void;
    cancelBeforeDispatch(scope: CommandScope, at_ms: number, timeout?: boolean): void;
    markInFlightUncertain(now_ms: number): number;
    completeResult(scope: CommandScope, resultSafeJson: string, expectedDispatchingAt?: number): void;
    prune(
      now_ms: number,
      retention_ms: number,
      max_entries: number,
      activeScopes?: readonly string[],
    ): number;
  };
  cases: {
    upsert(rec: CaseRun): void;
    finish(case_id: CaseId, patch: CaseFinishPatch): void;
    get(case_id: CaseId): CaseRun | null;
    list(opts: { limit: number; cursor?: string; status?: CaseRun['status'] }): {
      items: CaseRun[];
      next_cursor?: string;
    };
    pruneIndex(caseIds: readonly CaseId[]): number;
  };
  audit: {
    append(rec: AuditRecord, max_entries?: number): void;
    prune(now_ms: number, retention_ms?: number, max_entries?: number): number;
    query(filter: AuditFilter): AuditRecord[];
  };
  elementMemory: {
    get(memory_key: string, context_hash: string): ElementMemoryRecord | null;
    listByContext(context_hash: string, limit?: number): ElementMemoryRecord[];
    countByContext(context_hash: string): number;
    /** 列出同一稳定终端（serial/origin/target）跨页面保存的记忆，供工作台管理。 */
    listByTerminal(terminal: string, limit?: number): ElementMemoryRecord[];
    countByTerminal(terminal: string): number;
    /** 跨终端/渠道检索（SQL 层过滤），供工作台与 MCP 离线查询所有平台的记忆。 */
    query(opts: ElementMemoryQuery): { items: ElementMemoryRecord[]; total: number };
    /** 当前持久化记忆的渠道/终端计数，供筛选器汇总。 */
    facets(): ElementMemoryFacet[];
    save(record: ElementMemoryRecord): void;
    touch(memory_key: string, context_hash: string, at_ms: number): void;
    remove(memory_key: string, context_hash: string): boolean;
    /** Keep the newest max_entries rows (by last_used_at) and delete older overflow rows. */
    prune(max_entries: number): number;
  };
  caseDefinitions: {
    list(limit?: number): CaseDefinitionRecord[];
    count(): number;
    get(definition_id: string): CaseDefinitionRecord | null;
    put(record: CaseDefinitionRecord): void;
    remove(definition_id: string): boolean;
  };
  workbenchSettings: {
    get(setting_key: string): WorkbenchSettingRecord | null;
    put(record: WorkbenchSettingRecord): void;
  };
  /** 任务运行主表：列表/计数都读主表，避免列表查询对每条 run 再查明细。 */
  taskRuns: {
    insert(record: TaskRunRecord): void;
    /** 更新状态/计数等整行字段；服务在同一事务内先读后写，SQLite 串行事务避免丢失更新。 */
    put(record: TaskRunRecord): void;
    get(run_id: string): TaskRunRecord | null;
    list(opts: { limit: number; cursor?: string }): {
      items: TaskRunRecord[];
      total: number;
      next_cursor?: string;
    };
    /** 启动恢复用：所有非终态 run（queued/running）。 */
    listActive(): TaskRunRecord[];
    /** 计划防重叠：统计该计划仍在 queued/running 的 run 数。 */
    countActiveBySchedule(schedule_id: string): number;
    /** 全局配置用：聚合所有活跃 run 的 running/queued 明细计数。 */
    activeItemCounts(): { running_items: number; queued_items: number };
  };
  taskRunItems: {
    insert(record: TaskRunItemRecord): void;
    put(record: TaskRunItemRecord): void;
    listByRun(run_id: string): TaskRunItemRecord[];
    /** 按当前页 run_id 集合一次性取回明细，供任务列表避免 N+1。 */
    listByRuns(run_ids: readonly string[]): TaskRunItemRecord[];
  };
  /** 定时计划表；完全由用户通过工作台新增，启动时不再种入任何示例/默认计划。 */
  schedules: {
    list(): ScheduleRecord[];
    get(schedule_id: string): ScheduleRecord | null;
    put(record: ScheduleRecord): void;
    remove(schedule_id: string): boolean;
    count(): number;
  };
}

export interface StateStorePort {
  init(ctx: { data_dir: string; now_ms: number; now_wall_ms?: number }): Promise<void>;
  close(): Promise<void>;
  ready(): Promise<{ ok: boolean; reason?: string }>;
  transaction<T>(fn: (tx: StateStoreTx) => Promise<T> | T): Promise<T>;
  appendAudit(rec: AuditRecord): Promise<void>;
  // Direct helpers used by evidence reconciliation and observability without opening a multi-step transaction.
  getCommand?(scope: CommandScope): Promise<CommandRecord | null>;
  getCase?(case_id: CaseId): Promise<CaseRun | null>;
  listRunningCases?(): Promise<CaseRun[]>;
  listCases?(opts: {
    limit: number;
    cursor?: string;
    status?: CaseRun['status'];
  }): Promise<{ items: CaseRun[]; next_cursor?: string }>;
  pruneCommands?(now_ms: number, retention_ms: number, max_entries: number): Promise<number>;
  queryAudit?(filter: AuditFilter): Promise<AuditRecord[]>;
  health?(): Promise<{ ok: boolean; reason?: string }>;
}
