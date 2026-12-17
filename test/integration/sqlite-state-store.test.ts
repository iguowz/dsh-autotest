import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { AutomationError } from '../../src/contracts/errors.js';
import type { AuditRecord, CaseRun, CommandScope, ElementMemoryRecord } from '../../src/contracts/types.js';
import type { Clock } from '../../src/ports/core.js';
import type { CommandAcceptInput, StateStoreTx } from '../../src/ports/state-store.js';
import { INITIAL_SCHEMA_SQL, MIGRATIONS, sha256Hex } from '../../src/infrastructure/storage/migrations.js';
import {
  SqliteStateStore,
  createSqliteStateStore,
  type SqliteStateStoreOptions,
} from '../../src/infrastructure/storage/sqlite-state-store.js';

const BASE_NOW = 1_700_000_000_000;

interface TestClock {
  clock: Clock;
  now(): number;
  set(value: number): void;
  advance(delta: number): void;
}

interface TestEnv {
  store: SqliteStateStore;
  dir: string;
  clock: TestClock;
}

function createTestClock(start = BASE_NOW): TestClock {
  let current = start;
  return {
    clock: {
      wall_now_ms: () => current,
      mono_now_ms: () => current,
      // 测试不依赖真实定时器；仅实现 Clock 端口契约。
      setTimeout: (callback, delay_ms) => {
        const timer = setTimeout(callback, delay_ms);
        return {
          cancel: () => {
            clearTimeout(timer);
          },
        };
      },
    },
    now: () => current,
    set: (value) => {
      current = value;
    },
    advance: (delta) => {
      current += delta;
    },
  };
}

const tempDirs: string[] = [];
const trackedStores: SqliteStateStore[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-sqlite-'));
  tempDirs.push(dir);
  return dir;
}

function trackStore(store: SqliteStateStore): SqliteStateStore {
  trackedStores.push(store);
  return store;
}

interface OpenOptions {
  dir?: string;
  clock?: TestClock;
  bootId?: string;
  auditMaxEntries?: number;
  auditRetentionMs?: number;
  now?: number;
}

async function openStore(options: OpenOptions = {}): Promise<TestEnv> {
  const dir = options.dir ?? makeTempDir();
  const clock = options.clock ?? createTestClock(options.now ?? BASE_NOW);
  const store = trackStore(
    new SqliteStateStore({
      data_dir: dir,
      clock: clock.clock,
      bootId: options.bootId ?? 'boot-test',
      ...(options.auditMaxEntries !== undefined ? { auditMaxEntries: options.auditMaxEntries } : {}),
      ...(options.auditRetentionMs !== undefined ? { auditRetentionMs: options.auditRetentionMs } : {}),
    }),
  );
  await store.init({ data_dir: dir, now_ms: clock.now() });
  return { store, dir, clock };
}

function newStore(
  dir: string,
  clock: TestClock,
  extra: Partial<SqliteStateStoreOptions> = {},
): SqliteStateStore {
  return trackStore(
    new SqliteStateStore({ data_dir: dir, clock: clock.clock, bootId: 'boot-test', ...extra }),
  );
}

async function captureInitError(store: SqliteStateStore, dir: string, now: number): Promise<AutomationError> {
  try {
    await store.init({ data_dir: dir, now_ms: now });
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    return error as AutomationError;
  }
  throw new Error('expected init to fail');
}

function reasonOf(error: AutomationError): unknown {
  return error.safe.details?.['reason'];
}

function scopeFor(cmd_id: string, target_id = 'android-01', principal_id = 'dsh:sess-1'): CommandScope {
  return { target_id, principal_id, cmd_id };
}

const SCOPE: CommandScope = scopeFor('cmd-001');
const REQUEST_SAFE =
  '{"action":"click","by":{"locator":null,"frame_path":[],"within":null},"params":{},"wait":{"stable":true,"quiet_ms":0,"timeout_ms":5000}}';
const PRE_DISPATCH_RESULT = '{"dispatched":false,"phase":"pre_dispatch","reason_code":"PERMISSION_DENIED"}';
const APPLIED_RESULT =
  '{"dispatched":true,"frames":{"before":null,"after":null},"wait":{"stabilized":false,"timed_out":false}}';
const APPLIED_ENRICHED =
  '{"dispatched":true,"frames":{"before":null,"after":null},"wait":{"stabilized":true,"timed_out":false}}';

function acceptInput(overrides: Partial<CommandAcceptInput> = {}): CommandAcceptInput {
  return {
    target_id: SCOPE.target_id,
    principal_id: SCOPE.principal_id,
    cmd_id: SCOPE.cmd_id,
    fingerprint: `sha256:${'a'.repeat(64)}`,
    fingerprint_version: 1,
    action: 'click',
    lease_id: 'lease-1',
    request_safe_json: REQUEST_SAFE,
    created_at: 1000,
    ...overrides,
  };
}

function makeCase(overrides: Partial<CaseRun> = {}): CaseRun {
  return {
    case_id: 'case-20261215-0001',
    case_hash: `sha256:${'b'.repeat(64)}`,
    case_name_safe: '登录页回归',
    dsl_version: 1,
    status: 'running',
    finish_reason: null,
    error_safe_json: null,
    principal_id: 'dsh:sess-1',
    target_id: 'android-01',
    target_kind: 'android',
    epoch: null,
    lease_id: null,
    plugin_version: '0.1.0',
    dsh_version: '0.3.0-rc.2',
    started_at: 1000,
    finished_at: null,
    duration_ms: null,
    evidence_status: 'in_progress',
    evidence_root: 'automation-evidence',
    evidence_rel_dir: 'case-20261215-0001',
    evidence_uri: 'automation://evidence/case-20261215-0001',
    report_uri: null,
    steps_total: 0,
    steps_passed: 0,
    steps_failed: 0,
    steps_not_run: 0,
    steps_cancelled: 0,
    ...overrides,
  };
}

function makeAudit(index: number, overrides: Partial<AuditRecord> = {}): AuditRecord {
  return {
    occurred_at: BASE_NOW + index,
    principal_id: 'dsh:sess-1',
    target_id: 'android-01',
    event_type: 'command.applied',
    outcome: 'ok',
    details_safe: { index },
    ...overrides,
  };
}

async function acceptAndPrepare(env: TestEnv, scope: CommandScope, at = 1100): Promise<void> {
  await env.store.transaction((tx) => {
    tx.commands.accept(acceptInput({ ...scope, created_at: at - 100 }));
    tx.commands.markPrepared(scope, { prepared_at_ms: at, epoch: 'ep-1', fence: 1 });
  });
}

async function acceptPrepareDispatch(env: TestEnv, scope: CommandScope, at = 1200): Promise<void> {
  await env.store.transaction((tx) => {
    tx.commands.accept(acceptInput({ ...scope, created_at: at - 200 }));
    tx.commands.markPrepared(scope, { prepared_at_ms: at - 100, epoch: 'ep-1', fence: 1 });
    tx.commands.beginDispatch(scope, { dispatched_at_ms: at });
  });
}

async function createAppliedAt(env: TestEnv, scope: CommandScope, completed_at: number): Promise<void> {
  await env.store.transaction((tx) => {
    tx.commands.accept(acceptInput({ ...scope, created_at: completed_at - 30 }));
    tx.commands.markPrepared(scope, { prepared_at_ms: completed_at - 20, epoch: 'ep-1', fence: 1 });
    tx.commands.beginDispatch(scope, { dispatched_at_ms: completed_at - 10 });
    tx.commands.finish(scope, {
      status: 'applied',
      completed_at,
      result_safe_json: APPLIED_RESULT,
    });
  });
}

afterEach(async () => {
  for (const store of trackedStores.splice(0)) {
    try {
      await store.close();
    } catch {
      // 清理阶段忽略已关闭/已损坏实例的关闭错误。
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上偶发 SQLite 文件句柄延迟释放，清理失败不使断言结果失真。
    }
  }
});

describe('SqliteStateStore 打开、迁移与 PRAGMA', () => {
  it('创建真实 SQLite 文件、应用 0001_init 迁移、配置 §6.2 参数并写入 store_meta', async () => {
    const env = await openStore({ bootId: 'boot-abc' });
    const stateDir = path.join(env.dir, 'automation');
    const dbPath = path.join(stateDir, 'state.sqlite3');
    const lockPath = path.join(stateDir, 'state.lock');
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(await env.store.ready()).toEqual({ ok: true });
    expect(await env.store.health()).toEqual({ ok: true });

    const probe = new DatabaseSync(dbPath);
    try {
      const journal = probe.prepare('PRAGMA journal_mode').get() as unknown as { journal_mode: string };
      expect(journal.journal_mode).toBe('wal');
      const autoVacuum = probe.prepare('PRAGMA auto_vacuum').get() as unknown as { auto_vacuum: number };
      expect(autoVacuum.auto_vacuum).toBe(2);
      const userVersion = probe.prepare('PRAGMA user_version').get() as unknown as { user_version: number };
      expect(userVersion.user_version).toBe(5);

      const migrations = probe
        .prepare('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version')
        .all() as unknown as Array<{ version: number; name: string; checksum: string; applied_at: number }>;
      expect(migrations).toHaveLength(5);
      expect(migrations[0]).toMatchObject({ version: 1, name: '0001_init', applied_at: BASE_NOW });
      expect(migrations[0]?.checksum).toBe(MIGRATIONS[0]?.checksum);
      expect(migrations[1]).toMatchObject({ version: 2, name: '0002_element_memory', applied_at: BASE_NOW });
      expect(migrations[1]?.checksum).toBe(MIGRATIONS[1]?.checksum);
      expect(migrations[2]).toMatchObject({ version: 3, name: '0003_workbench_data', applied_at: BASE_NOW });
      expect(migrations[2]?.checksum).toBe(MIGRATIONS[2]?.checksum);
      expect(migrations[3]).toMatchObject({ version: 4, name: '0004_task_schedules', applied_at: BASE_NOW });
      expect(migrations[3]?.checksum).toBe(MIGRATIONS[3]?.checksum);
      expect(migrations[0]?.checksum).toBe(sha256Hex(INITIAL_SCHEMA_SQL));
      expect(migrations[0]?.checksum).toBe(
        createHash('sha256').update(INITIAL_SCHEMA_SQL, 'utf8').digest('hex'),
      );

      const tables = (
        probe
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as unknown as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      for (const table of [
        'schema_migrations',
        'store_meta',
        'case_runs',
        'commands',
        'audit_records',
        'element_memory',
        'case_definitions',
        'workbench_settings',
        'task_runs',
        'task_run_items',
        'workbench_schedules',
      ]) {
        expect(tables).toContain(table);
      }
      const indexes = (
        probe
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
          .all() as unknown as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      for (const index of [
        'idx_case_runs_status_started',
        'idx_case_runs_finished',
        'idx_commands_prune',
        'idx_commands_status_created',
        'idx_commands_case',
        'idx_audit_occurred',
        'idx_audit_cmd',
        'idx_audit_case',
        'idx_audit_target',
        'idx_element_memory_context_used',
        'idx_case_definitions_updated',
        'idx_task_runs_created',
        'idx_task_runs_active',
        'idx_task_runs_schedule_active',
        'idx_task_run_items_status',
        'idx_workbench_schedules_due',
      ]) {
        expect(indexes).toContain(index);
      }

      const meta = Object.fromEntries(
        (
          probe.prepare('SELECT key, value FROM store_meta ORDER BY key').all() as unknown as Array<{
            key: string;
            value: string;
          }>
        ).map((row) => [row.key, row.value]),
      );
      expect(meta['store_format']).toBe('1');
      expect(meta['created_at']).toBe(String(BASE_NOW));
      expect(meta['last_boot_id']).toBe('boot-abc');
      expect(meta['last_recovery_at']).toBe(String(BASE_NOW));
    } finally {
      probe.close();
    }

    // 连接级 PRAGMA 只能从 Store 自己的连接确认，确保 synchronous=FULL 等未被默认值覆盖。
    const db = (env.store as unknown as { db: DatabaseSync }).db;
    const pragmaValue = (name: string): number => {
      const row = db.prepare(`PRAGMA ${name}`).get() as unknown as Record<string, unknown>;
      return Number(Object.values(row)[0]);
    };
    expect(pragmaValue('synchronous')).toBe(2);
    expect(pragmaValue('foreign_keys')).toBe(1);
    expect(pragmaValue('busy_timeout')).toBe(5000);
    expect(pragmaValue('wal_autocheckpoint')).toBe(1000);
    expect(pragmaValue('journal_size_limit')).toBe(67108864);
    expect(pragmaValue('temp_store')).toBe(2);

    if (process.platform !== 'win32') {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    }

    // 同一实例重复 init 幂等；重复初始化不得重建库或丢失数据。
    await env.store.appendAudit(makeAudit(0));
    await env.store.init({ data_dir: env.dir, now_ms: env.clock.now() });
    expect(await env.store.queryAudit({})).toHaveLength(1);
    await env.store.close();
    expect(existsSync(lockPath)).toBe(false);

    const reopened = await openStore({ dir: env.dir, clock: env.clock, bootId: 'boot-second' });
    expect(await reopened.store.queryAudit({})).toHaveLength(1);
    const probe2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const migrations2 = probe2.prepare('SELECT version FROM schema_migrations').all() as unknown as Array<{
        version: number;
      }>;
      expect(migrations2).toHaveLength(5);
      const bootRow = probe2
        .prepare("SELECT value FROM store_meta WHERE key = 'last_boot_id'")
        .get() as unknown as {
        value: string;
      };
      expect(bootRow.value).toBe('boot-second');
      const createdRow = probe2
        .prepare("SELECT value FROM store_meta WHERE key = 'created_at'")
        .get() as unknown as {
        value: string;
      };
      expect(createdRow.value).toBe(String(BASE_NOW));
    } finally {
      probe2.close();
    }
  });

  it('拒绝更高 schema 版本、迁移 checksum 不一致与损坏文件，并给出安全 reason', async () => {
    // 更高 user_version：模拟降级回滚代码后打开新库。
    {
      const env = await openStore();
      await env.store.close();
      const dbPath = path.join(env.dir, 'automation', 'state.sqlite3');
      const raw = new DatabaseSync(dbPath);
      raw.exec('PRAGMA user_version = 6');
      raw.close();
      const failed = newStore(env.dir, env.clock);
      const error = await captureInitError(failed, env.dir, env.clock.now());
      expect(reasonOf(error)).toBe('unsupported_schema_version');
      expect(error.safe.code).toBe('INTERNAL_ERROR');
      expect(await failed.ready()).toMatchObject({ ok: false });
    }

    // schema_migrations 中多出未来版本同样拒绝。
    {
      const env = await openStore();
      await env.store.close();
      const dbPath = path.join(env.dir, 'automation', 'state.sqlite3');
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (6, ?, ?, ?)')
        .run('0006_future', 'deadbeef', BASE_NOW);
      raw.exec('PRAGMA user_version = 6');
      raw.close();
      const failed = newStore(env.dir, env.clock);
      const error = await captureInitError(failed, env.dir, env.clock.now());
      expect(reasonOf(error)).toBe('unsupported_schema_version');
    }

    // 已应用迁移 checksum 被篡改。
    {
      const env = await openStore();
      await env.store.close();
      const dbPath = path.join(env.dir, 'automation', 'state.sqlite3');
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1").run();
      raw.close();
      const failed = newStore(env.dir, env.clock);
      const error = await captureInitError(failed, env.dir, env.clock.now());
      expect(reasonOf(error)).toBe('migration_checksum_mismatch');
      expect(error.safe.retryable).toBe(false);
    }

    // 已应用迁移 name 被篡改也按校验和不一致拒绝。
    {
      const env = await openStore();
      await env.store.close();
      const dbPath = path.join(env.dir, 'automation', 'state.sqlite3');
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE schema_migrations SET name = 'other_name' WHERE version = 1").run();
      raw.close();
      const failed = newStore(env.dir, env.clock);
      const error = await captureInitError(failed, env.dir, env.clock.now());
      expect(reasonOf(error)).toBe('migration_checksum_mismatch');
    }

    // 非 SQLite 文件（损坏/被覆盖）→ state_store_corrupt。
    {
      const dir = makeTempDir();
      const clock = createTestClock();
      const stateDir = path.join(dir, 'automation');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(path.join(stateDir, 'state.sqlite3'), 'this is not a sqlite database file at all');
      const failed = newStore(dir, clock);
      const error = await captureInitError(failed, dir, clock.now());
      expect(reasonOf(error)).toBe('state_store_corrupt');
      // 失败后不得遗留本实例持有的锁。
      expect(existsSync(path.join(stateDir, 'state.lock'))).toBe(false);
    }
  });
});

describe('SqliteStateStore 单写者锁', () => {
  it('同进程/跨实例并发打开仅一个成功；关闭后可重新获取', async () => {
    const dir = makeTempDir();
    const clock = createTestClock();
    const first = newStore(dir, clock, { bootId: 'boot-a' });
    await first.init({ data_dir: dir, now_ms: clock.now() });
    const lockPath = path.join(dir, 'automation', 'state.lock');
    expect(existsSync(lockPath)).toBe(true);

    const second = newStore(dir, clock, { bootId: 'boot-b' });
    const error = await captureInitError(second, dir, clock.now());
    expect(reasonOf(error)).toBe('state_store_busy');
    // 第二个实例失败不得破坏第一个实例的锁/连接。
    expect(existsSync(lockPath)).toBe(true);
    expect(await first.ready()).toEqual({ ok: true });

    await first.close();
    expect(existsSync(lockPath)).toBe(false);
    await second.init({ data_dir: dir, now_ms: clock.now() });
    expect(await second.ready()).toEqual({ ok: true });
    await second.close();

    // 同时发起两个 init：一个成功、另一个 busy。
    const a = newStore(dir, clock, { bootId: 'boot-a2' });
    const b = newStore(dir, clock, { bootId: 'boot-b2' });
    const results = await Promise.allSettled([
      a.init({ data_dir: dir, now_ms: clock.now() }),
      b.init({ data_dir: dir, now_ms: clock.now() }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(AutomationError);
    expect(reasonOf(rejected[0]?.reason as AutomationError)).toBe('state_store_busy');
    for (const store of [a, b]) {
      try {
        await store.close();
      } catch {
        // 失败实例 close 是 no-op。
      }
    }
  });

  it('回收已退出 pid 的陈旧锁、同进程模拟残留锁与损坏锁内容', async () => {
    // 已退出 pid 的旧锁。
    {
      const dir = makeTempDir();
      const clock = createTestClock();
      const stateDir = path.join(dir, 'automation');
      mkdirSync(stateDir, { recursive: true });
      const lockPath = path.join(stateDir, 'state.lock');
      writeFileSync(
        lockPath,
        JSON.stringify({
          version: 1,
          pid: 2_147_483_600,
          instance_id: 'dead-instance',
          boot_id: 'dead-boot',
          hostname: os.hostname(),
          started_at: 1,
        }),
      );
      const store = newStore(dir, clock);
      await store.init({ data_dir: dir, now_ms: clock.now() });
      expect(await store.ready()).toEqual({ ok: true });
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
      expect(current['pid']).toBe(process.pid);
      expect(current['instance_id']).not.toBe('dead-instance');
      await store.close();
      expect(existsSync(lockPath)).toBe(false);
    }

    // 同进程 pid 但并非当前持有者（模拟崩溃残留/复用的 pid）。
    {
      const dir = makeTempDir();
      const clock = createTestClock();
      const stateDir = path.join(dir, 'automation');
      mkdirSync(stateDir, { recursive: true });
      const lockPath = path.join(stateDir, 'state.lock');
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, boot_id: 'old', instance_id: 'stale-same-pid' }),
      );
      const store = newStore(dir, clock);
      await store.init({ data_dir: dir, now_ms: clock.now() });
      expect(await store.ready()).toEqual({ ok: true });
      await store.close();
      expect(existsSync(lockPath)).toBe(false);
    }

    // 空/损坏锁内容按陈旧锁回收。
    {
      const dir = makeTempDir();
      const clock = createTestClock();
      const stateDir = path.join(dir, 'automation');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(path.join(stateDir, 'state.lock'), '{not valid json');
      const store = newStore(dir, clock);
      await store.init({ data_dir: dir, now_ms: clock.now() });
      expect(await store.ready()).toEqual({ ok: true });
      await store.close();
    }
  });
});

describe('SqliteStateStore commands 状态机', () => {
  it('覆盖 accepted → prepared → dispatching → applied/failed/uncertain 、取消与准备失败，并检查 CAS', async () => {
    const env = await openStore();
    const store = env.store;

    // 1) accepted → prepared → dispatching → applied + completeResult
    const sApplied = scopeFor('cmd-applied');
    await store.transaction((tx) => {
      const accepted = tx.commands.accept(acceptInput({ ...sApplied, created_at: 1000 }));
      expect(accepted.status).toBe('accepted');
      expect(accepted.epoch).toBeNull();
      expect(accepted.fence).toBeNull();
      expect(accepted.result_safe_json).toBeNull();
      // 重复 accept 回读原记录，不覆盖。
      const duplicate = tx.commands.accept(
        acceptInput({
          ...sApplied,
          fingerprint: `sha256:${'f'.repeat(64)}`,
          created_at: 9999,
          request_safe_json: '{}',
        }),
      );
      expect(duplicate.fingerprint).toBe(accepted.fingerprint);
      expect(duplicate.created_at).toBe(1000);
      expect(duplicate.request_safe_json).toBe(REQUEST_SAFE);

      tx.commands.markPrepared(sApplied, { prepared_at_ms: 1100, epoch: 'ep-1', fence: 3 });
      const prepared = tx.commands.get(sApplied);
      expect(prepared).toMatchObject({
        status: 'prepared',
        epoch: 'ep-1',
        fence: 3,
        prepared_at: 1100,
        dispatching_at: null,
        completed_at: null,
      });
      tx.commands.beginDispatch(sApplied, { dispatched_at_ms: 1200 });
      const dispatching = tx.commands.get(sApplied);
      expect(dispatching).toMatchObject({ status: 'dispatching', dispatching_at: 1200, completed_at: null });
      tx.commands.finish(sApplied, {
        status: 'applied',
        completed_at: 1300,
        result_safe_json: APPLIED_RESULT,
      });
      const applied = tx.commands.get(sApplied);
      expect(applied).toMatchObject({
        status: 'applied',
        completed_at: 1300,
        result_safe_json: APPLIED_RESULT,
        error_code: null,
        error_message_safe: null,
        error_details_safe_json: null,
      });
      // 结果补全必须匹配 dispatching_at；不改变状态与时间线。
      tx.commands.completeResult(sApplied, APPLIED_ENRICHED, 1200);
      const enriched = tx.commands.get(sApplied);
      expect(enriched?.result_safe_json).toBe(APPLIED_ENRICHED);
      expect(enriched?.status).toBe('applied');
      expect(enriched?.completed_at).toBe(1300);
      expect(enriched?.dispatching_at).toBe(1200);
    });
    // 补全错误 dispatching_at / 非 applied 状态必须拒绝且不改写。
    await expect(
      store.transaction((tx) => tx.commands.completeResult(sApplied, APPLIED_RESULT, 1201)),
    ).rejects.toBeInstanceOf(AutomationError);
    expect((await store.getCommand(sApplied))?.result_safe_json).toBe(APPLIED_ENRICHED);

    // 2) dispatching → failed
    const sFailed = scopeFor('cmd-failed');
    await acceptPrepareDispatch(env, sFailed, 2200);
    await store.transaction((tx) => {
      tx.commands.finish(
        sFailed,
        {
          status: 'failed',
          completed_at: 2300,
          result_safe_json: PRE_DISPATCH_RESULT,
          error_code: 'ACTION_TIMEOUT',
          error_message_safe: '适配器确认未执行',
          error_details_safe_json: '{"reason":"adapter_rejected"}',
        },
        ['dispatching'],
      );
    });
    expect(await store.getCommand(sFailed)).toMatchObject({
      status: 'failed',
      completed_at: 2300,
      error_code: 'ACTION_TIMEOUT',
      error_message_safe: '适配器确认未执行',
      error_details_safe_json: '{"reason":"adapter_rejected"}',
    });

    // 3) dispatching → uncertain
    const sUncertain = scopeFor('cmd-uncertain');
    await acceptPrepareDispatch(env, sUncertain, 3200);
    await store.transaction((tx) => {
      tx.commands.finish(sUncertain, {
        status: 'uncertain',
        completed_at: 3300,
        result_safe_json: '{"dispatched":true,"confirmation":"unknown","manual_reconcile_required":true}',
        error_code: 'ACTION_UNCERTAIN',
        error_message_safe: '结果不确定',
        error_details_safe_json: '{"dispatch":"attempted","confirmation":"unknown"}',
      });
    });
    expect(await store.getCommand(sUncertain)).toMatchObject({ status: 'uncertain', completed_at: 3300 });

    // 4) accepted → cancelled_before_dispatch（普通取消）
    const sCancel = scopeFor('cmd-cancel');
    await store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...sCancel, created_at: 4000 }));
      tx.commands.cancelBeforeDispatch(sCancel, 4100);
    });
    expect(await store.getCommand(sCancel)).toMatchObject({
      status: 'cancelled_before_dispatch',
      completed_at: 4100,
      dispatching_at: null,
      error_code: 'CANCELLED',
      result_safe_json: '{"dispatched":false}',
    });

    // 5) prepared → cancelled_before_dispatch（owner 超时）
    const sCancelTimeout = scopeFor('cmd-cancel-timeout');
    await acceptAndPrepare(env, sCancelTimeout, 5100);
    await store.transaction((tx) => {
      tx.commands.cancelBeforeDispatch(sCancelTimeout, 5200, true);
    });
    expect(await store.getCommand(sCancelTimeout)).toMatchObject({
      status: 'cancelled_before_dispatch',
      completed_at: 5200,
      error_code: 'ACTION_TIMEOUT',
      result_safe_json: '{"dispatched":false}',
    });
    const cancelledRecord = await store.getCommand(sCancelTimeout);
    expect(cancelledRecord?.error_message_safe).not.toBeNull();
    expect(cancelledRecord?.dispatching_at).toBeNull();

    // 6) accepted → failed（准备阶段失败，无 epoch/fence/prepared_at）
    const sPrepFailAccepted = scopeFor('cmd-prep-fail-accepted');
    await store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...sPrepFailAccepted, created_at: 6000 }));
      tx.commands.finish(sPrepFailAccepted, {
        status: 'failed',
        completed_at: 6100,
        result_safe_json: PRE_DISPATCH_RESULT,
        error_code: 'PERMISSION_DENIED',
        error_message_safe: '策略拒绝',
        error_details_safe_json: '{"reason":"policy"}',
      });
    });
    expect(await store.getCommand(sPrepFailAccepted)).toMatchObject({
      status: 'failed',
      epoch: null,
      fence: null,
      prepared_at: null,
      dispatching_at: null,
      completed_at: 6100,
      error_code: 'PERMISSION_DENIED',
    });

    // 7) prepared → failed（准备阶段失败）
    const sPrepFailPrepared = scopeFor('cmd-prep-fail-prepared');
    await acceptAndPrepare(env, sPrepFailPrepared, 7100);
    await store.transaction((tx) => {
      tx.commands.finish(
        sPrepFailPrepared,
        {
          status: 'failed',
          completed_at: 7200,
          result_safe_json: PRE_DISPATCH_RESULT,
          error_code: 'FRAME_STALE',
        },
        ['accepted', 'prepared'],
      );
    });
    expect(await store.getCommand(sPrepFailPrepared)).toMatchObject({
      status: 'failed',
      epoch: 'ep-1',
      fence: 1,
      dispatching_at: null,
      completed_at: 7200,
      error_code: 'FRAME_STALE',
    });

    // 终态行数校验：以上 7 条记录全部满足终态不变量。
    await store.transaction((tx) => {
      for (const scope of [
        sApplied,
        sFailed,
        sUncertain,
        sCancel,
        sCancelTimeout,
        sPrepFailAccepted,
        sPrepFailPrepared,
      ]) {
        const rec = tx.commands.get(scope);
        expect(rec).not.toBeNull();
        expect(rec?.completed_at).not.toBeNull();
        expect(rec?.result_safe_json).not.toBeNull();
      }
    });
  });

  it('拒绝非法跳转、错误的 expected 状态与过期 tx，并正确回滚', async () => {
    const env = await openStore();
    const store = env.store;
    const scope = scopeFor('cmd-illegal');
    await store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...scope, created_at: 1000 }));
    });

    // accepted 不能直接 applied / uncertain，也不能跳过 prepared 直接 beginDispatch。
    await expect(
      store.transaction((tx) =>
        tx.commands.finish(scope, {
          status: 'applied',
          completed_at: 1100,
          result_safe_json: APPLIED_RESULT,
        }),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_invalid_transition' } } });
    await expect(
      store.transaction((tx) =>
        tx.commands.finish(scope, {
          status: 'uncertain',
          completed_at: 1100,
          result_safe_json: '{"dispatched":false}',
          error_code: 'ACTION_UNCERTAIN',
        }),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    await expect(
      store.transaction((tx) => tx.commands.beginDispatch(scope, { dispatched_at_ms: 1100 })),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_cas_conflict' } } });
    expect(await store.getCommand(scope)).toMatchObject({ status: 'accepted', dispatching_at: null });

    // accepted → prepared 只能成功一次。
    await store.transaction((tx) => {
      tx.commands.markPrepared(scope, { prepared_at_ms: 1200, epoch: 'ep-1', fence: 2 });
    });
    await expect(
      store.transaction((tx) =>
        tx.commands.markPrepared(scope, { prepared_at_ms: 1300, epoch: 'ep-2', fence: 3 }),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_cas_conflict' } } });
    expect(await store.getCommand(scope)).toMatchObject({ status: 'prepared', epoch: 'ep-1', fence: 2 });

    // prepared → dispatching 后，重复 beginDispatch 失败；取消已派发命令失败。
    await store.transaction((tx) => tx.commands.beginDispatch(scope, { dispatched_at_ms: 1400 }));
    await expect(
      store.transaction((tx) => tx.commands.beginDispatch(scope, { dispatched_at_ms: 1500 })),
    ).rejects.toBeInstanceOf(AutomationError);
    await expect(
      store.transaction((tx) => tx.commands.cancelBeforeDispatch(scope, 1500)),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCommand(scope)).toMatchObject({
      status: 'dispatching',
      dispatching_at: 1400,
      completed_at: null,
    });

    // expected 与当前状态不符 → CAS 冲突，不写 result。
    await expect(
      store.transaction((tx) =>
        tx.commands.finish(
          scope,
          { status: 'applied', completed_at: 1600, result_safe_json: APPLIED_RESULT },
          ['prepared'],
        ),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_cas_conflict' } } });
    expect((await store.getCommand(scope))?.status).toBe('dispatching');

    // 合法 applied 后，终态不可再被改写/二次补全失败。
    await store.transaction((tx) => {
      tx.commands.finish(scope, { status: 'applied', completed_at: 1700, result_safe_json: APPLIED_RESULT }, [
        'dispatching',
      ]);
    });
    await expect(
      store.transaction((tx) =>
        tx.commands.finish(scope, {
          status: 'failed',
          completed_at: 1800,
          result_safe_json: PRE_DISPATCH_RESULT,
          error_code: 'INTERNAL_ERROR',
        }),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    await expect(
      store.transaction((tx) => tx.commands.cancelBeforeDispatch(scope, 1800)),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCommand(scope)).toMatchObject({ status: 'applied', completed_at: 1700 });

    // 未知 scope 的状态迁移均抛错。
    await expect(
      store.transaction((tx) =>
        tx.commands.markPrepared(scopeFor('missing'), { prepared_at_ms: 1, epoch: 'ep', fence: 1 }),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_not_found' } } });
    await expect(
      store.transaction((tx) => tx.commands.cancelBeforeDispatch(scopeFor('missing'), 1)),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_not_found' } } });

    // 回调抛业务错误必须回滚整个事务并保留原始错误。
    const boom = new Error('boom');
    const rollbackScope = scopeFor('cmd-rollback');
    await expect(
      store.transaction((tx) => {
        tx.commands.accept(acceptInput({ ...rollbackScope, created_at: 2000 }));
        expect(tx.commands.get(rollbackScope)).not.toBeNull();
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await store.getCommand(rollbackScope)).toBeNull();

    // 事务结束后的 tx 对象不可再用。
    let leakedTx: StateStoreTx | null = null;
    await store.transaction((tx) => {
      leakedTx = tx;
    });
    expect(() => leakedTx?.commands.get(scope)).toThrow();

    // 嵌套 transaction / 在事务内调用 Store 级辅助方法应明确失败而不是死锁。
    await expect(
      store.transaction(async (tx) => {
        expect(() => tx.commands.get(scope)).not.toThrow();
        await expect(store.appendAudit(makeAudit(0))).rejects.toMatchObject({
          safe: { details: { reason: 'nested_store_operation' } },
        });
        return 1;
      }),
    ).resolves.toBe(1);
  });

  it('completeResult 缺失/错误 expectedDispatchingAt 与错误字段约束', async () => {
    const env = await openStore();
    const scope = scopeFor('cmd-complete-missing');
    await acceptPrepareDispatch(env, scope, 1200);
    // 非 applied 状态补全失败。
    await expect(
      env.store.transaction((tx) => tx.commands.completeResult(scope, APPLIED_ENRICHED, 1200)),
    ).rejects.toMatchObject({ safe: { details: { reason: 'command_cas_conflict' } } });
    await env.store.transaction((tx) => {
      tx.commands.finish(scope, { status: 'applied', completed_at: 1300, result_safe_json: APPLIED_RESULT });
    });
    // 省略 expectedDispatchingAt 时也可补全。
    await env.store.transaction((tx) => {
      tx.commands.completeResult(scope, APPLIED_ENRICHED);
    });
    expect((await env.store.getCommand(scope))?.result_safe_json).toBe(APPLIED_ENRICHED);
    // 错误 expectedDispatchingAt 被拒绝且保留补全后的结果。
    await expect(
      env.store.transaction((tx) => tx.commands.completeResult(scope, APPLIED_RESULT, 9999)),
    ).rejects.toBeInstanceOf(AutomationError);
    expect((await env.store.getCommand(scope))?.result_safe_json).toBe(APPLIED_ENRICHED);
  });
});

describe('SqliteStateStore 启动恢复与不确定态', () => {
  it('重开文件自动把所有非终态转 uncertain（不重放/保留终态），恢复幂等', async () => {
    const env = await openStore({ bootId: 'boot-one' });
    const store1 = env.store;
    const sAccepted = scopeFor('cmd-accepted');
    const sPrepared = scopeFor('cmd-prepared');
    const sDispatching = scopeFor('cmd-dispatching');
    const sApplied = scopeFor('cmd-applied-done');
    const sCancelled = scopeFor('cmd-cancelled-done');

    await store1.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...sAccepted, created_at: 1000 }));
      tx.commands.accept(acceptInput({ ...sPrepared, created_at: 1000 }));
      tx.commands.markPrepared(sPrepared, { prepared_at_ms: 1010, epoch: 'ep-1', fence: 1 });
      tx.commands.accept(acceptInput({ ...sDispatching, created_at: 1000 }));
      tx.commands.markPrepared(sDispatching, { prepared_at_ms: 1010, epoch: 'ep-1', fence: 1 });
      tx.commands.beginDispatch(sDispatching, { dispatched_at_ms: 1020 });
      tx.commands.accept(acceptInput({ ...sApplied, created_at: 1000 }));
      tx.commands.markPrepared(sApplied, { prepared_at_ms: 1010, epoch: 'ep-1', fence: 1 });
      tx.commands.beginDispatch(sApplied, { dispatched_at_ms: 1020 });
      tx.commands.finish(sApplied, {
        status: 'applied',
        completed_at: 1030,
        result_safe_json: APPLIED_RESULT,
      });
      tx.commands.accept(acceptInput({ ...sCancelled, created_at: 1000 }));
      tx.commands.cancelBeforeDispatch(sCancelled, 1040);
    });

    const recoveryAt = BASE_NOW + 60_000;
    env.clock.set(recoveryAt);
    await store1.close();

    const reopened = await openStore({ dir: env.dir, clock: env.clock, bootId: 'boot-two' });
    const store2 = reopened.store;
    for (const [scope, original] of [
      [sAccepted, 'accepted'],
      [sPrepared, 'prepared'],
      [sDispatching, 'dispatching'],
    ] as const) {
      const rec = await store2.getCommand(scope);
      expect(rec).not.toBeNull();
      expect(rec).toMatchObject({
        status: 'uncertain',
        error_code: 'ACTION_UNCERTAIN',
        completed_at: recoveryAt,
        recovered_at: recoveryAt,
      });
      expect(rec?.error_message_safe).not.toBeNull();
      expect(rec?.error_message_safe?.length).toBeLessThanOrEqual(512);
      expect(JSON.parse(rec?.error_details_safe_json ?? 'null')).toEqual({
        reason: 'process_interrupted',
        recovered_from: original,
      });
      expect(JSON.parse(rec?.result_safe_json ?? 'null')).toEqual({
        dispatched: original === 'dispatching',
        confirmation: 'unknown',
        manual_reconcile_required: true,
        recovered_from: original,
      });
      // DDL 要求 uncertain 有 dispatching_at；只有原 dispatching 保留真实派发边界时间。
      expect(rec?.dispatching_at).not.toBeNull();
      if (original === 'dispatching') expect(rec?.dispatching_at).toBe(1020);
    }

    // 终态保持原样，绝不重放或覆盖。
    expect(await store2.getCommand(sApplied)).toMatchObject({
      status: 'applied',
      completed_at: 1030,
      recovered_at: null,
      result_safe_json: APPLIED_RESULT,
    });
    expect(await store2.getCommand(sCancelled)).toMatchObject({
      status: 'cancelled_before_dispatch',
      completed_at: 1040,
      recovered_at: null,
    });

    // 再次重开：已 uncertain 的行不被二次改写（recovered_at/completed_at 保持不变）。
    const thirdAt = BASE_NOW + 120_000;
    env.clock.set(thirdAt);
    await store2.close();
    const reopenedAgain = await openStore({ dir: env.dir, clock: env.clock, bootId: 'boot-three' });
    const store3 = reopenedAgain.store;
    const recoveredAgain = await store3.getCommand(sDispatching);
    expect(recoveredAgain).toMatchObject({
      status: 'uncertain',
      completed_at: recoveryAt,
      recovered_at: recoveryAt,
    });
    const appliedAgain = await store3.getCommand(sApplied);
    expect(appliedAgain).toMatchObject({ status: 'applied', completed_at: 1030, recovered_at: null });
    await store3.transaction((tx) => {
      expect(tx.commands.markInFlightUncertain(thirdAt)).toBe(0);
    });

    // 显式调用 markInFlightUncertain 将当前非终态转 uncertain，并返回受影响数。
    const sLive = scopeFor('cmd-live');
    await store3.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...sLive, created_at: thirdAt }));
    });
    const count = await store3.transaction((tx) => tx.commands.markInFlightUncertain(thirdAt + 1000));
    expect(count).toBe(1);
    expect(await store3.getCommand(sLive)).toMatchObject({
      status: 'uncertain',
      completed_at: thirdAt + 1000,
      recovered_at: thirdAt + 1000,
      error_code: 'ACTION_UNCERTAIN',
    });
    expect(JSON.parse((await store3.getCommand(sLive))?.result_safe_json ?? 'null')).toMatchObject({
      dispatched: false,
      recovered_from: 'accepted',
    });
    await store3.transaction((tx) => {
      expect(tx.commands.markInFlightUncertain(thirdAt + 2000)).toBe(0);
    });
    expect(await store3.getCommand(sLive)).toMatchObject({ recovered_at: thirdAt + 1000 });
  });
});

describe('SqliteStateStore commands.prune', () => {
  it('仅删除过期/超量终态行，保留非终态，并尊重 activeScopes 三种格式', async () => {
    const env = await openStore();
    const now = BASE_NOW;
    const oldA = scopeFor('cmd-old-a');
    const oldB = scopeFor('cmd-old-b');
    const recent = scopeFor('cmd-recent');
    const activeOld = scopeFor('cmd-active-old', 'android-02', 'dsh:sess-2');
    const live = scopeFor('cmd-live');
    await createAppliedAt(env, oldA, now - 5000);
    await createAppliedAt(env, oldB, now - 4000);
    await createAppliedAt(env, recent, now - 500);
    await createAppliedAt(env, activeOld, now - 9000);
    await env.store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...live, created_at: now - 10 }));
    });

    // activeScopes 以 NUL 分隔保护最旧终态行，使其不被保留期清理。
    const activeNul = `${activeOld.target_id}\u0000${activeOld.principal_id}\u0000${activeOld.cmd_id}`;
    const removed1 = await env.store.transaction((tx) => tx.commands.prune(now, 1000, 1000, [activeNul]));
    // oldA/oldB 过期被删；activeOld 过期但在 activeScopes 保护下保留。
    expect(removed1).toBe(2);
    expect(await env.store.getCommand(oldA)).toBeNull();
    expect(await env.store.getCommand(oldB)).toBeNull();
    expect(await env.store.getCommand(activeOld)).not.toBeNull();
    // JSON 与竖线分隔格式同样生效。
    const activeJson = JSON.stringify({
      target_id: activeOld.target_id,
      principal_id: activeOld.principal_id,
      cmd_id: activeOld.cmd_id,
    });
    const activePipe = `${activeOld.target_id}|${activeOld.principal_id}|${activeOld.cmd_id}`;
    const removedJson = await env.store.transaction((tx) => tx.commands.prune(now, 1000, 1000, [activeJson]));
    expect(removedJson).toBe(0);
    const removedPipe = await env.store.transaction((tx) => tx.commands.prune(now, 1000, 1000, [activePipe]));
    expect(removedPipe).toBe(0);
    expect(await env.store.getCommand(activeOld)).not.toBeNull();
    // 不传 activeScopes 时过期终态被删，非终态 live 永不被删。
    const removed3 = await env.store.transaction((tx) => tx.commands.prune(now, 1000, 1000));
    expect(removed3).toBe(1);
    expect(await env.store.getCommand(activeOld)).toBeNull();
    expect(await env.store.getCommand(recent)).not.toBeNull();
    expect(await env.store.getCommand(live)).toMatchObject({ status: 'accepted' });
  });

  it('超过 max_entries 时按 completed_at ASC 删除最旧终态，跳过非终态', async () => {
    const env = await openStore();
    const now = BASE_NOW;
    const scopes = [1, 2, 3, 4].map((n) => scopeFor(`cmd-cap-${n}`));
    // 四个终态，completed_at 依次递增；全部在保留期内。
    for (let i = 0; i < scopes.length; i += 1) {
      const scope = scopes[i];
      if (scope === undefined) throw new Error('scope missing');
      await createAppliedAt(env, scope, now - 400 + i * 100);
    }
    const live = scopeFor('cmd-cap-live');
    await env.store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...live, created_at: now - 50 }));
    });
    const removed = await env.store.pruneCommands(now, 10_000, 2);
    expect(removed).toBe(2);
    expect(await env.store.getCommand(scopes[0] as CommandScope)).toBeNull();
    expect(await env.store.getCommand(scopes[1] as CommandScope)).toBeNull();
    expect(await env.store.getCommand(scopes[2] as CommandScope)).not.toBeNull();
    expect(await env.store.getCommand(scopes[3] as CommandScope)).not.toBeNull();
    expect(await env.store.getCommand(live)).toMatchObject({ status: 'accepted' });

    // 加入 activeScopes：保护最旧终态，淘汰其余直至不超过上限。
    const oldestRemaining = scopes[2] as CommandScope;
    const activeKey = `${oldestRemaining.target_id}\u0000${oldestRemaining.principal_id}\u0000${oldestRemaining.cmd_id}`;
    const removed2 = await env.store.transaction((tx) => tx.commands.prune(now, 10_000, 1, [activeKey]));
    expect(removed2).toBe(1);
    expect(await env.store.getCommand(oldestRemaining)).not.toBeNull();
    expect(await env.store.getCommand(scopes[3] as CommandScope)).toBeNull();
    expect(await env.store.getCommand(live)).not.toBeNull();
  });
});

describe('SqliteStateStore case_runs 索引', () => {
  it('upsert/get/list（稳定游标与状态过滤）、finish 合并字段与 DDL CHECK 拒绝非法组合', async () => {
    const env = await openStore();
    const store = env.store;
    const c1 = makeCase({ case_id: 'case-20261215-0001', started_at: 1000 });
    const c2 = makeCase({
      case_id: 'case-20261215-0002',
      started_at: 2000,
      status: 'failed',
      finish_reason: 'step_error',
      error_safe_json: '{"code":"CASE_FAILED","message":"步骤失败","retryable":false}',
      finished_at: 2500,
      duration_ms: 500,
      evidence_status: 'complete',
      evidence_rel_dir: 'case-20261215-0002',
      evidence_uri: 'automation://evidence/case-20261215-0002',
      report_uri: 'automation://evidence/case-20261215-0002/report.json',
      steps_total: 2,
      steps_passed: 1,
      steps_failed: 1,
    });
    const c3 = makeCase({
      case_id: 'case-20261215-0003',
      started_at: 3000,
      status: 'cancelled',
      finish_reason: 'cancelled',
      finished_at: 3500,
      duration_ms: 500,
      evidence_status: 'incomplete',
      evidence_rel_dir: 'case-20261215-0003',
      evidence_uri: 'automation://evidence/case-20261215-0003',
      steps_total: 2,
      steps_cancelled: 1,
      steps_not_run: 1,
    });
    await store.transaction((tx) => {
      tx.cases.upsert(c1);
      tx.cases.upsert(c2);
      tx.cases.upsert(c3);
    });
    expect(await store.getCase(c1.case_id)).toEqual(c1);
    expect(await store.getCase(c2.case_id)).toEqual(c2);
    expect(await store.listRunningCases()).toEqual([c1]);

    // 稳定排序 started_at DESC, case_id DESC；limit=2 返回下一页游标。
    const page1 = await store.listCases({ limit: 2 });
    expect(page1.items.map((item) => item.case_id)).toEqual([c3.case_id, c2.case_id]);
    expect(page1.next_cursor).toBeTypeOf('string');
    const page2 = await store.listCases({
      limit: 2,
      ...(page1.next_cursor !== undefined ? { cursor: page1.next_cursor } : {}),
    });
    expect(page2.items.map((item) => item.case_id)).toEqual([c1.case_id]);
    expect('next_cursor' in page2).toBe(false);
    const failedOnly = await store.transaction((tx) => tx.cases.list({ limit: 10, status: 'failed' }));
    expect(failedOnly.items.map((item) => item.case_id)).toEqual([c2.case_id]);
    expect('next_cursor' in failedOnly).toBe(false);
    await expect(store.listCases({ limit: 2, cursor: 'not-a-valid-cursor' })).rejects.toMatchObject({
      safe: { details: { reason: 'invalid_cursor' } },
    });

    // upsert 更新已有行（末态字段必须自洽）。
    await store.transaction((tx) => {
      tx.cases.upsert({ ...c1, steps_total: 5, case_name_safe: '更新后的名称' });
    });
    expect(await store.getCase(c1.case_id)).toMatchObject({ steps_total: 5, case_name_safe: '更新后的名称' });

    // finish：运行中 → passed，缺省字段从现有行补齐；终态与证据字段同事务更新。
    const passReport = 'automation://evidence/case-20261215-0001/report.json';
    await store.transaction((tx) => {
      tx.cases.finish(c1.case_id, {
        status: 'passed',
        finish_reason: 'completed',
        finished_at: 1600,
        duration_ms: 600,
        evidence_status: 'complete',
        report_uri: passReport,
        steps_passed: 5,
      });
    });
    const finished = await store.getCase(c1.case_id);
    expect(finished).toMatchObject({
      status: 'passed',
      finish_reason: 'completed',
      evidence_status: 'complete',
      report_uri: passReport,
      finished_at: 1600,
      duration_ms: 600,
      steps_total: 5,
      steps_passed: 5,
      principal_id: 'dsh:sess-1',
      target_id: 'android-01',
      target_kind: 'android',
      error_safe_json: null,
      evidence_root: 'automation-evidence',
    });
    // 已终态不能被二次 finish。
    await expect(
      store.transaction((tx) =>
        tx.cases.finish(c1.case_id, {
          status: 'failed',
          finish_reason: 'interrupted',
          finished_at: 1700,
          duration_ms: 1,
          evidence_status: 'incomplete',
        }),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'case_state_conflict' } } });

    // passed 但证据 incomplete 必须被 CHECK 拒绝，事务回滚保持 running。
    const cBadEvidence = makeCase({ case_id: 'case-bad-evidence', started_at: 4000 });
    await store.transaction((tx) => tx.cases.upsert(cBadEvidence));
    await expect(
      store.transaction((tx) =>
        tx.cases.finish(cBadEvidence.case_id, {
          status: 'passed',
          finish_reason: 'completed',
          finished_at: 4500,
          duration_ms: 500,
          evidence_status: 'incomplete',
        }),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCase(cBadEvidence.case_id)).toMatchObject({
      status: 'running',
      evidence_status: 'in_progress',
    });

    // passed + complete 但 report_uri 缺失也被 CHECK 拒绝。
    const cMissingReport = makeCase({ case_id: 'case-missing-report', started_at: 4100 });
    await store.transaction((tx) => tx.cases.upsert(cMissingReport));
    await expect(
      store.transaction((tx) =>
        tx.cases.finish(cMissingReport.case_id, {
          status: 'passed',
          finish_reason: 'completed',
          finished_at: 4600,
          duration_ms: 500,
          evidence_status: 'complete',
        }),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCase(cMissingReport.case_id)).toMatchObject({ status: 'running' });

    // passed + complete + report_uri，但 finish_reason 非 completed 也被拒绝。
    await expect(
      store.transaction((tx) =>
        tx.cases.finish(cMissingReport.case_id, {
          status: 'passed',
          finish_reason: 'step_error',
          finished_at: 4600,
          duration_ms: 500,
          evidence_status: 'complete',
          report_uri: 'automation://evidence/case-missing-report/report.json',
        }),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCase(cMissingReport.case_id)).toMatchObject({ status: 'running' });

    // 失败终态：未提供字段从现有行补齐（steps/error 可继承），evidence incomplete 自动清空 report_uri。
    const cFail = makeCase({
      case_id: 'case-fail-merge',
      started_at: 5000,
      steps_total: 4,
      steps_passed: 2,
      error_safe_json: '{"code":"CASE_FAILED","message":"步骤失败","retryable":false}',
    });
    await store.transaction((tx) => tx.cases.upsert(cFail));
    await store.transaction((tx) => {
      tx.cases.finish(cFail.case_id, {
        status: 'failed',
        finish_reason: 'step_error',
        finished_at: 5500,
        duration_ms: 500,
        evidence_status: 'incomplete',
        target_id: 'web-01',
        target_kind: 'web',
        epoch: 'ep-2',
        lease_id: 'lease-2',
      });
    });
    expect(await store.getCase(cFail.case_id)).toMatchObject({
      status: 'failed',
      finish_reason: 'step_error',
      evidence_status: 'incomplete',
      report_uri: null,
      finished_at: 5500,
      duration_ms: 500,
      steps_total: 4,
      steps_passed: 2,
      steps_failed: 0,
      steps_not_run: 0,
      steps_cancelled: 0,
      error_safe_json: cFail.error_safe_json,
      target_id: 'web-01',
      target_kind: 'web',
      epoch: 'ep-2',
      lease_id: 'lease-2',
    });

    // 非法 upsert（passed+incomplete / 路径含 ..）由 CHECK 拒绝且事务回滚。
    await expect(
      store.transaction((tx) =>
        tx.cases.upsert(
          makeCase({
            case_id: 'case-bad-upsert',
            status: 'passed',
            finish_reason: 'completed',
            finished_at: 6000,
            duration_ms: 10,
            evidence_status: 'incomplete',
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    expect(await store.getCase('case-bad-upsert')).toBeNull();
    await expect(
      store.transaction((tx) =>
        tx.cases.upsert(makeCase({ case_id: 'case-bad-dir', evidence_rel_dir: '../escape' })),
      ),
    ).rejects.toBeInstanceOf(AutomationError);
    await expect(
      store.transaction((tx) =>
        tx.cases.finish('case-missing', {
          status: 'failed',
          finish_reason: 'step_error',
          finished_at: 1,
          duration_ms: 0,
          evidence_status: 'incomplete',
        }),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'case_not_found' } } });
  });

  it('pruneIndex 删除用例索引并触发 commands.case_id 外键 SET NULL', async () => {
    const env = await openStore();
    const store = env.store;
    const c1 = makeCase({ case_id: 'case-prune-0001', started_at: 1000 });
    await store.transaction((tx) => tx.cases.upsert(c1));
    const scope = scopeFor('cmd-with-case');
    await store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...scope, created_at: 1000, case_id: c1.case_id }));
    });
    expect((await store.getCommand(scope))?.case_id).toBe(c1.case_id);
    const removed = await store.transaction((tx) => tx.cases.pruneIndex([c1.case_id, 'case-not-exist']));
    expect(removed).toBe(1);
    expect(await store.getCase(c1.case_id)).toBeNull();
    expect((await store.getCommand(scope))?.case_id).toBeNull();
    expect(await store.transaction((tx) => tx.cases.pruneIndex([c1.case_id]))).toBe(0);
  });
});

describe('SqliteStateStore 审计 append/prune/query 与轮转', () => {
  it('映射 AuditRecord、按 occurred_at ASC/audit_seq ASC 排序，并支持过滤与 limit', async () => {
    const env = await openStore();
    const store = env.store;
    const a1 = makeAudit(0, {
      occurred_at: BASE_NOW + 10,
      principal_id: 'dsh:sess-1',
      target_id: 'android-01',
      cmd_id: 'cmd-001',
      case_id: 'case-1',
      event_type: 'command.applied',
      outcome: 'ok',
      action: 'click',
      duration_ms: 12,
      details_safe: { by_type: 'ref', ok: true, n: 3, nested: { a: [1, null] } },
    });
    const a2 = makeAudit(1, {
      occurred_at: BASE_NOW + 30,
      principal_id: 'system',
      target_id: 'web-01',
      cmd_id: 'cmd-002',
      event_type: 'lease.acquired',
      outcome: 'denied',
      error_code: 'PERMISSION_DENIED',
    });
    const a3 = makeAudit(2, {
      occurred_at: BASE_NOW + 20,
      principal_id: 'dsh:sess-1',
      target_id: 'android-01',
      cmd_id: 'cmd-001',
      case_id: 'case-2',
      event_type: 'case.finished',
      outcome: 'failed',
      details_safe: { reason: 'step_error' },
    });
    await store.transaction((tx) => {
      tx.audit.append(a1);
      tx.audit.append(a2);
      tx.audit.append(a3);
    });
    const all = await store.queryAudit({});
    // occurred_at 升序，而非插入顺序；同一时间的 audit_seq 顺序后续验证。
    expect(all.map((r) => r.occurred_at)).toEqual([BASE_NOW + 10, BASE_NOW + 20, BASE_NOW + 30]);
    expect(all[0]).toMatchObject({
      schema_version: 1,
      occurred_at: BASE_NOW + 10,
      at_ms: BASE_NOW + 10,
      principal_id: 'dsh:sess-1',
      target_id: 'android-01',
      cmd_id: 'cmd-001',
      case_id: 'case-1',
      event_type: 'command.applied',
      kind: 'action',
      outcome: 'ok',
      action: 'click',
      duration_ms: 12,
      details_safe: { by_type: 'ref', ok: true, n: 3, nested: { a: [1, null] } },
    });
    expect(all[0]?.audit_id).toBeTypeOf('string');
    // a3 的 contracts outcome='failed' 按最小适配落库为 DDL 允许的 'error'。
    expect(all[1]).toMatchObject({ event_type: 'case.finished', kind: 'case', outcome: 'error' });
    expect(all[2]).toMatchObject({
      event_type: 'lease.acquired',
      kind: 'lease',
      outcome: 'denied',
      error_code: 'PERMISSION_DENIED',
      principal_id: 'system',
    });

    expect((await store.queryAudit({ cmd_id: 'cmd-001' })).map((r) => r.occurred_at)).toEqual([
      BASE_NOW + 10,
      BASE_NOW + 20,
    ]);
    expect((await store.queryAudit({ case_id: 'case-2' })).map((r) => r.event_type)).toEqual([
      'case.finished',
    ]);
    expect((await store.queryAudit({ target_id: 'web-01' })).map((r) => r.event_type)).toEqual([
      'lease.acquired',
    ]);
    expect(await store.queryAudit({ cmd_id: 'nope' })).toEqual([]);
    expect((await store.queryAudit({ limit: 2 })).map((r) => r.occurred_at)).toEqual([
      BASE_NOW + 10,
      BASE_NOW + 20,
    ]);

    // 同一 occurred_at 按 audit_seq 升序。
    const sameAt = makeAudit(0, {
      occurred_at: BASE_NOW + 40,
      cmd_id: 'same',
      details_safe: { marker: 'first' },
    });
    await store.appendAudit(sameAt);
    await store.appendAudit({ ...sameAt, details_safe: { marker: 'second' } });
    const sameRows = await store.queryAudit({ cmd_id: 'same' });
    expect(sameRows.map((r) => r.details_safe['marker'])).toEqual(['first', 'second']);
    expect(Number(sameRows[0]?.audit_id?.split('-')[1])).toBeLessThan(
      Number(sameRows[1]?.audit_id?.split('-')[1]),
    );

    // 'failed' 是 contracts 类型独有值，DDL CHECK 无此值：最小适配为落库/回读 'error'。
    await store.appendAudit(
      makeAudit(0, { occurred_at: BASE_NOW + 50, event_type: 'command.failed', outcome: 'failed' }),
    );
    const failedRows = await store.queryAudit({});
    expect(failedRows[failedRows.length - 1]?.outcome).toBe('error');

    // 默认 limit 50、最大 500。
    await store.transaction((tx) => {
      for (let i = 0; i < 510; i += 1) {
        tx.audit.append(
          makeAudit(0, { occurred_at: BASE_NOW + 1000 + i, cmd_id: 'bulk', details_safe: { i } }),
        );
      }
    });
    expect(await store.queryAudit({ cmd_id: 'bulk' })).toHaveLength(50);
    expect(await store.queryAudit({ cmd_id: 'bulk', limit: 100 })).toHaveLength(100);
    expect(await store.queryAudit({ cmd_id: 'bulk', limit: 1000 })).toHaveLength(500);
  });

  it('并发 appendAudit 全部落库且单调有序；append 满额按最旧轮转、保留期到期清理', async () => {
    const env = await openStore({ auditMaxEntries: 3, auditRetentionMs: 1000 });
    const store = env.store;
    // 并发独立追加 4 条：队列串行，最终仅保留最新 3 条（按 occurred_at 最旧淘汰）。
    await Promise.all(
      [0, 1, 2, 3].map((i) =>
        store.appendAudit(
          makeAudit(0, { occurred_at: BASE_NOW + i, cmd_id: `concurrent-${i}`, details_safe: { i } }),
        ),
      ),
    );
    const rows = await store.queryAudit({});
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.details_safe['i'])).toEqual([1, 2, 3]);
    // 高精度并发：再并行追加 20 条且各自标记 cmd_id，所有写入都成功且总行数不超过上限。
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.appendAudit(makeAudit(0, { occurred_at: BASE_NOW + 100 + i, cmd_id: `batch-${i}` })),
      ),
    );
    const afterBatch = await store.queryAudit({ limit: 10 });
    expect(afterBatch).toHaveLength(3);
    expect(afterBatch.map((r) => r.occurred_at)).toEqual([BASE_NOW + 117, BASE_NOW + 118, BASE_NOW + 119]);
    // audit_seq 单调递增。
    const seqs = afterBatch.map((r) => Number(r.audit_id?.split('-')[1]));
    expect(seqs[0]).toBeLessThan(seqs[1] as number);
    expect(seqs[1]).toBeLessThan(seqs[2] as number);

    // 事务内 append 可覆盖 max_entries（同轮转规则）。
    await store.transaction((tx) => {
      tx.audit.append(makeAudit(0, { occurred_at: BASE_NOW + 200, cmd_id: 'override' }), 2);
    });
    const afterOverride = await store.queryAudit({ limit: 10 });
    expect(afterOverride).toHaveLength(2);
    expect(afterOverride[1]?.cmd_id).toBe('override');

    // 保留期：推进时钟超出 retention + 新记录 occurred_at，旧的过期记录在追加前被批量删除。
    env.clock.set(BASE_NOW + 10_000);
    await store.appendAudit(makeAudit(0, { occurred_at: BASE_NOW + 10_000, cmd_id: 'fresh' }));
    const afterRetention = await store.queryAudit({ limit: 10 });
    expect(afterRetention.map((r) => r.cmd_id)).toEqual(['fresh']);
    expect(env.clock.now()).toBe(BASE_NOW + 10_000);
  });

  it('tx.audit.prune/query 与独立 pruneAudit：按保留期与条数限制清理并返回删除数', async () => {
    const env = await openStore({ auditMaxEntries: 10, auditRetentionMs: 100_000 });
    const store = env.store;
    await store.transaction((tx) => {
      for (const offset of [0, 100, 200, 300]) {
        tx.audit.append(makeAudit(0, { occurred_at: BASE_NOW + offset, cmd_id: `prune-${offset}` }), 10);
      }
    });
    // now = BASE_NOW+350, retention = 250 → 删除 occurred_at < BASE_NOW+100 的记录（1 条）。
    const pruned1 = await store.transaction((tx) => tx.audit.prune(BASE_NOW + 350, 250, 10));
    expect(pruned1).toBe(1);
    expect((await store.queryAudit({})).map((r) => r.cmd_id)).toEqual([
      'prune-100',
      'prune-200',
      'prune-300',
    ]);
    // 保留期很大但 max_entries=2 → 按 occurred_at ASC 删除最旧 1 条。
    const pruned2 = await store.transaction((tx) => tx.audit.prune(BASE_NOW + 350, 100_000, 2));
    expect(pruned2).toBe(1);
    expect((await store.queryAudit({})).map((r) => r.cmd_id)).toEqual(['prune-200', 'prune-300']);
    // 独立 pruneAudit 使用 Store 默认 retention/max_entries。
    await store.appendAudit(makeAudit(0, { occurred_at: BASE_NOW + 400, cmd_id: 'extra' }));
    await store.appendAudit(makeAudit(0, { occurred_at: BASE_NOW + 500, cmd_id: 'extra2' }));
    const pruned3 = await store.pruneAudit(BASE_NOW + 500, 100_000, 10);
    expect(pruned3).toBe(0);
    const pruned4 = await store.pruneAudit(BASE_NOW + 500, 100_000, 2);
    expect(pruned4).toBe(2);
    expect(await store.queryAudit({})).toHaveLength(2);
  });
});

describe('SqliteStateStore element_memory', () => {
  it('persists context/candidates, counts hits, lists by context and survives reopen', async () => {
    const env = await openStore();
    const hash = 'a'.repeat(64);
    const record: ElementMemoryRecord = {
      memory_key: 'login.submit',
      context_hash: hash,
      context: {
        terminal: 'serial:COL-AL10',
        kind: 'android',
        app: 'com.example.app',
        page: 'checkout',
        frame_path: ['main'],
      },
      role: 'button',
      label: '提交',
      candidates: [
        { locator: { type: 'id', value: 'btn_submit' }, role: 'button' },
        { locator: { type: 'text', value: '提交' }, role: 'button' },
      ],
      created_at: BASE_NOW,
      last_used_at: BASE_NOW,
      hits: 0,
    };
    await env.store.transaction((tx) => tx.elementMemory.save(record));
    await env.store.transaction((tx) => tx.elementMemory.touch('login.submit', hash, BASE_NOW + 50));
    const read = await env.store.transaction((tx) => tx.elementMemory.get('login.submit', hash));
    expect(read).toEqual({
      ...record,
      last_used_at: BASE_NOW + 50,
      hits: 1,
      misses: 0,
      last_failure_at: null,
      last_failure_reason: null,
    });
    const listed = await env.store.transaction((tx) => tx.elementMemory.listByContext(hash, 5));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.candidates).toEqual(record.candidates);

    await env.store.close();
    const reopened = await openStore({ dir: env.dir, clock: env.clock });
    const afterReopen = await reopened.store.transaction((tx) => tx.elementMemory.get('login.submit', hash));
    expect(afterReopen).toMatchObject({
      memory_key: 'login.submit',
      context_hash: hash,
      context: record.context,
      role: 'button',
      label: '提交',
      hits: 1,
    });
    await reopened.store.transaction((tx) => {
      expect(tx.elementMemory.remove('login.submit', hash)).toBe(true);
      expect(tx.elementMemory.get('login.submit', hash)).toBeNull();
    });
  });

  it('rejects oversized context/candidate JSON and keeps the table intact', async () => {
    const env = await openStore();
    const hash = 'b'.repeat(64);
    const base: ElementMemoryRecord = {
      memory_key: 'login.submit',
      context_hash: hash,
      context: {
        terminal: 'serial:COL-AL10',
        kind: 'android',
        app: 'com.example.app',
        page: null,
        frame_path: ['main'],
      },
      role: 'button',
      label: '提交',
      candidates: [],
      created_at: BASE_NOW,
      last_used_at: BASE_NOW,
      hits: 0,
    };
    await expect(
      env.store.transaction((tx) =>
        tx.elementMemory.save({
          ...base,
          candidates: [{ locator: { type: 'text', value: 'x'.repeat(3000) }, role: 'button' }],
        }),
      ),
    ).rejects.toMatchObject({ safe: { code: 'INTERNAL_ERROR' } });
    expect(await env.store.transaction((tx) => tx.elementMemory.get('login.submit', hash))).toBeNull();
  });

  it('counts per context and prunes the least-recently-used rows beyond the global cap', async () => {
    const env = await openStore();
    const hashA = 'c'.repeat(64);
    const hashB = 'd'.repeat(64);
    const make = (key: string, hash: string, used: number): ElementMemoryRecord => ({
      memory_key: key,
      context_hash: hash,
      context: {
        terminal: 'serial:COL-AL10',
        kind: 'android',
        app: 'com.example.app',
        page: null,
        frame_path: ['main'],
      },
      role: 'button',
      label: key,
      candidates: [{ locator: { type: 'text', value: key }, role: 'button' }],
      created_at: BASE_NOW,
      last_used_at: used,
      hits: 0,
    });
    await env.store.transaction((tx) => {
      tx.elementMemory.save(make('old.a', hashA, BASE_NOW + 1));
      tx.elementMemory.save(make('mid.a', hashA, BASE_NOW + 2));
      tx.elementMemory.save(make('new.b', hashB, BASE_NOW + 3));
      expect(tx.elementMemory.countByContext(hashA)).toBe(2);
      expect(tx.elementMemory.countByContext(hashB)).toBe(1);
      // Keep only the newest two entries across all contexts.
      expect(tx.elementMemory.prune(2)).toBe(1);
      expect(tx.elementMemory.prune(2)).toBe(0);
      expect(tx.elementMemory.get('old.a', hashA)).toBeNull();
      expect(tx.elementMemory.get('mid.a', hashA)).not.toBeNull();
      expect(tx.elementMemory.get('new.b', hashB)).not.toBeNull();
      expect(tx.elementMemory.prune(0)).toBe(2);
      expect(tx.elementMemory.countByContext(hashA)).toBe(0);
    });
    await env.store.close();
  });
});

describe('SqliteStateStore 并发、关闭与输入校验', () => {
  it('异步事务回调内 await 期间不交错其他事务，读改写不丢更新', async () => {
    const env = await openStore();
    const store = env.store;
    const running = makeCase({ case_id: 'case-concurrent', started_at: BASE_NOW, steps_total: 0 });
    await store.transaction((tx) => tx.cases.upsert(running));
    const workers = 12;
    await Promise.all(
      Array.from({ length: workers }, () =>
        store.transaction(async (tx) => {
          const current = tx.cases.get(running.case_id);
          expect(current).not.toBeNull();
          // 在事务内 await：没有串行队列时其他事务会读到旧值并造成丢失更新。
          await Promise.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
          const next: CaseRun = {
            ...(current as CaseRun),
            steps_total: (current as CaseRun).steps_total + 1,
          };
          tx.cases.upsert(next);
          tx.audit.append(
            makeAudit(0, {
              occurred_at: BASE_NOW + next.steps_total,
              case_id: running.case_id,
              details_safe: { steps_total: next.steps_total },
            }),
          );
        }),
      ),
    );
    expect((await store.getCase(running.case_id))?.steps_total).toBe(workers);
    const audits = await store.transaction((tx) => tx.audit.query({ case_id: running.case_id, limit: 100 }));
    expect(audits).toHaveLength(workers);
    expect(audits.map((r) => r.details_safe['steps_total'])).toEqual(
      Array.from({ length: workers }, (_, i) => i + 1),
    );

    // 进行中的事务未完成前，排队的 Store 级读与 appendAudit 不得插队执行。
    const order: string[] = [];
    const gateControl: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolve) => {
      gateControl.release = resolve;
    });
    const scope = scopeFor('cmd-gate');
    const txPromise = store.transaction(async (tx) => {
      order.push('tx-start');
      tx.commands.accept(acceptInput({ ...scope, created_at: BASE_NOW }));
      await gate;
      order.push('tx-end');
    });
    const readPromise = store.getCommand(scope).then((result) => {
      order.push('read');
      return result;
    });
    const auditPromise = store
      .appendAudit(makeAudit(0, { occurred_at: BASE_NOW + 1, cmd_id: 'gate-audit' }))
      .then(() => {
        order.push('audit');
      });
    // 让队列启动事务直到挂起点（不使用真实 sleep）。
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['tx-start']);
    expect(gateControl.release).not.toBeNull();
    gateControl.release?.();
    await Promise.all([txPromise, readPromise, auditPromise]);
    expect(order).toEqual(['tx-start', 'tx-end', 'read', 'audit']);
    expect((await store.getCommand(scope))?.status).toBe('accepted');
  });

  it('close 幂等、关闭后拒绝所有操作并释放锁；关闭后可重新 init', async () => {
    const env = await openStore();
    const store = env.store;
    const lockPath = path.join(env.dir, 'automation', 'state.lock');
    const scope = scopeFor('cmd-close');
    await store.transaction((tx) => {
      tx.commands.accept(acceptInput({ ...scope, created_at: BASE_NOW }));
    });
    const close1 = store.close();
    const close2 = store.close();
    expect(close1).toBe(close2);
    await Promise.all([close1, close2]);
    await store.close();
    expect(existsSync(lockPath)).toBe(false);
    expect(await store.ready()).toMatchObject({ ok: false, reason: 'state_store_closed' });
    expect(await store.health()).toMatchObject({ ok: false, reason: 'state_store_closed' });
    await expect(store.transaction((tx) => tx.commands.get(scope))).rejects.toMatchObject({
      safe: { details: { reason: 'state_store_closed' } },
    });
    await expect(store.appendAudit(makeAudit(0))).rejects.toBeInstanceOf(AutomationError);
    await expect(store.getCommand(scope)).rejects.toBeInstanceOf(AutomationError);
    await expect(store.queryAudit({})).rejects.toBeInstanceOf(AutomationError);
    await expect(store.listCases({ limit: 1 })).rejects.toBeInstanceOf(AutomationError);
    await expect(store.pruneCommands(BASE_NOW, 1000, 100)).rejects.toBeInstanceOf(AutomationError);

    // 同一实例 close 后可重新 init；原数据仍在。
    await store.init({ data_dir: env.dir, now_ms: env.clock.now() });
    expect(await store.ready()).toEqual({ ok: true });
    // 重新 init 视同一次新的启动恢复：遗留的非终态 accepted 转 uncertain，数据未丢失。
    const afterReinit = await store.getCommand(scope);
    expect(afterReinit).toMatchObject({ status: 'uncertain', error_code: 'ACTION_UNCERTAIN' });
    expect(JSON.parse(afterReinit?.result_safe_json ?? 'null')).toMatchObject({
      dispatched: false,
      recovered_from: 'accepted',
    });
  });

  it('JSON 大小/语法/消息长度在写入前被拒，事务回滚不留半成品', async () => {
    const env = await openStore();
    const store = env.store;

    // request_safe_json 超 1024 字节。
    const bigRequest = JSON.stringify({ action: 'click', pad: 'x'.repeat(1100) });
    await expect(
      store.transaction((tx) => {
        tx.commands.accept(acceptInput({ cmd_id: 'cmd-big-request', request_safe_json: bigRequest }));
      }),
    ).rejects.toMatchObject({ safe: { details: { reason: 'state_store_limit_exceeded' } } });
    expect(await store.getCommand(scopeFor('cmd-big-request'))).toBeNull();

    // 非法 JSON。
    await expect(
      store.transaction((tx) => {
        tx.commands.accept(acceptInput({ cmd_id: 'cmd-bad-json', request_safe_json: '{broken' }));
      }),
    ).rejects.toMatchObject({ safe: { details: { reason: 'invalid_json' } } });
    expect(await store.getCommand(scopeFor('cmd-bad-json'))).toBeNull();

    // error_message_safe 超过 512 字节：拒绝并回滚，状态保持 dispatching。
    const scope = scopeFor('cmd-msg-limit');
    await acceptPrepareDispatch(env, scope, 1200);
    await expect(
      store.transaction((tx) => {
        tx.commands.finish(scope, {
          status: 'failed',
          completed_at: 1300,
          result_safe_json: PRE_DISPATCH_RESULT,
          error_code: 'INTERNAL_ERROR',
          error_message_safe: '错'.repeat(200),
        });
      }),
    ).rejects.toMatchObject({ safe: { details: { reason: 'state_store_limit_exceeded' } } });
    expect((await store.getCommand(scope))?.status).toBe('dispatching');

    // result_safe_json 超 2048 字节。
    const bigResult = JSON.stringify({ dispatched: true, pad: 'y'.repeat(2100) });
    await expect(
      store.transaction((tx) => {
        tx.commands.finish(scope, { status: 'applied', completed_at: 1300, result_safe_json: bigResult });
      }),
    ).rejects.toMatchObject({ safe: { details: { reason: 'state_store_limit_exceeded' } } });
    expect((await store.getCommand(scope))?.status).toBe('dispatching');

    // 非法 result JSON。
    await expect(
      store.transaction((tx) => {
        tx.commands.finish(scope, { status: 'applied', completed_at: 1300, result_safe_json: '{nope' });
      }),
    ).rejects.toMatchObject({ safe: { details: { reason: 'invalid_json' } } });
    expect((await store.getCommand(scope))?.status).toBe('dispatching');

    // 审计 details_safe_json ≤ 1024 字节。
    await expect(
      store.appendAudit(makeAudit(0, { details_safe: { big: 'z'.repeat(1100) } })),
    ).rejects.toMatchObject({
      safe: { details: { reason: 'state_store_limit_exceeded' } },
    });
    expect(await store.queryAudit({})).toEqual([]);

    // case error_safe_json ≤ 2048 字节，超限在写入前拒绝。
    await expect(
      store.transaction((tx) =>
        tx.cases.upsert(
          makeCase({ case_id: 'case-big-error', error_safe_json: JSON.stringify({ pad: 'q'.repeat(2100) }) }),
        ),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'state_store_limit_exceeded' } } });
    expect(await store.getCase('case-big-error')).toBeNull();

    // 非 JSON 的 case error_safe_json 拒绝。
    await expect(
      store.transaction((tx) =>
        tx.cases.upsert(makeCase({ case_id: 'case-bad-error', error_safe_json: '{bad' })),
      ),
    ).rejects.toMatchObject({ safe: { details: { reason: 'invalid_json' } } });
    expect(await store.getCase('case-bad-error')).toBeNull();
  });

  it('工厂函数与默认选项可创建并初始化 Store', async () => {
    const dir = makeTempDir();
    const clock = createTestClock();
    const store = trackStore(createSqliteStateStore({ data_dir: dir, clock: clock.clock }));
    await store.init({ data_dir: dir, now_ms: clock.now() });
    expect(await store.ready()).toEqual({ ok: true });
    await store.close();
  });
});
