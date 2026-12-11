/**
 * `@jingluo/infrastructure/storage/tombstone` 的公开入口（S06）。
 *
 * 落地清单：
 *   · `schema.ts`                     —— 原生表结构与建表（`CREATE TABLE IF NOT EXISTS`，可重复执行）
 *   · `sqliteTombstoneRepository.ts`   —— SQLite 墓碑仓储（同事务写入 / 逐条重校验 / scope+object 双判定）
 *   · `legacyMigration.ts`             —— 旧 IDB 墓碑迁移（只读旧源、主键判重、登记与写入同事务）
 *   · `scopeOwnership.ts`              —— 主库归属登记（单库强制 scope 的判定材料；未登记 ≠ 当前账号）
 *
 * 平台库（idb / expo-sqlite）都**不**出现在本目录：Web 的 IDB 墓碑仍是
 * `src/services/chat/protection/tombstoneStore.ts`（未改动），它通过端口以「旧源」的身份参与迁移。
 * 这里只有 SQL 与契约，因此 CI（内存 SQL 驱动）能逐条驱动，不需要真机。
 */
export * from './schema.js'
export * from './sqliteTombstoneRepository.js'
export * from './legacyMigration.js'
export * from './scopeOwnership.js'
