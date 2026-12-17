// 存储基础设施目录的公开出口：组合根优先从这里导入，避免依赖具体拆分文件。
export { SqliteStateStore, createSqliteStateStore } from './sqlite-state-store.js';
export type { SqliteStateStoreOptions } from './sqlite-state-store.js';
export { INITIAL_SCHEMA_SQL, MIGRATIONS, MAX_SCHEMA_VERSION, sha256Hex } from './migrations.js';
export type { StoreMigration } from './migrations.js';
