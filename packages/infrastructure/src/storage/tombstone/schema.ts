/**
 * S06：删除墓碑的**原生表结构**（SQLite）。
 *
 * 为什么墓碑要有自己的表而不是复用 IDB 那套：原生环境没有 IndexedDB，`tombstoneStore.ts`
 * 在真机上第一条语句就 `indexeddb-unavailable` —— 于是「删掉的会话还会被旧快照装回来」
 * （B12）在移动端从来没被真正堵住过。Web 保留 IDB 实现不动，原生这一侧用同一份
 * `@jingluo/contracts/storage` 的行契约落到 SQLite，两端共用删除语义（`deletionContract`）。
 *
 * 三条口径：
 *   1. **主键就是判重键**：`(scope_id, kind, object_id)`。重复删除只覆盖同一行，不会长出
 *      重复条目把判定拖成线性扫描；两次迁移也不会写出第二条。
 *   2. **scope 墓碑没有 object_id**：列是 `NOT NULL`，用空串占位（SQLite 的主键不接受 NULL，
 *      写 NULL 会让「同一 scope 只有一条 scope 墓碑」这条不变式失效）。读取侧一律映射回 `null`。
 *   3. **每张表带 schema_version**：不认识的新版本必须拒绝读（猜字段 = 给复活留后门），
 *      迁移登记表单独一张，迁移与墓碑写入才能在同一个事务里提交。
 */

/** 墓碑表名（与 IDB 的 store 名不同：这里是 SQLite 表）。 */
export const TOMBSTONE_TABLE = 'deletion_tombstones'
/** 迁移登记表：每次「从旧后端搬一批墓碑」留一条，用来做幂等。 */
export const TOMBSTONE_MIGRATION_TABLE = 'tombstone_migrations'

/**
 * 建表语句。必须可以在**已经建过**的库上重复执行（`IF NOT EXISTS`）：
 * 主库的 schema 由 `applySqliteSchema` 管，墓碑表由本模块懒建 —— 两条轴互不阻塞，
 * 也就不会出现「加一张表就得 bump 主库版本、还按旧版本打开的调用方当场 VersionError」。
 */
export const TOMBSTONE_SCHEMA_STATEMENTS: readonly string[] = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${TOMBSTONE_TABLE} (
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('object', 'scope')),
    object_id TEXT NOT NULL,
    object_type TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (scope_id, kind, object_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deletion_tombstones_scope ON ${TOMBSTONE_TABLE}(scope_id)`,
  `CREATE TABLE IF NOT EXISTS ${TOMBSTONE_MIGRATION_TABLE} (
    source_id TEXT NOT NULL,
    migrated_at INTEGER NOT NULL,
    accepted INTEGER NOT NULL CHECK (accepted >= 0),
    rejected INTEGER NOT NULL CHECK (rejected >= 0),
    digest TEXT NOT NULL,
    PRIMARY KEY (source_id)
  )`,
])

/** 只需要 `exec` 的执行面（驱动与事务 scope 都满足；建表不进业务事务）。 */
export type TombstoneSchemaExecutor = {
  exec(sql: string): Promise<void>
}

/** 建表（幂等）。 */
export const applyTombstoneSchema = async (executor: TombstoneSchemaExecutor): Promise<void> => {
  for (const sql of TOMBSTONE_SCHEMA_STATEMENTS) {
    await executor.exec(sql)
  }
}
