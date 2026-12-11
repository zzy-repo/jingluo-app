# `packages/infrastructure/src/storage/sqlite`（Phase 3 迁入）

本目录是原 `src/infrastructure/storage/sqlite`（已删除）的**真源**。存储搬迁之后全部落地：
`driver.ts`（端口形状 + `SqliteError`）、`memoryDriver.ts` 与 `sql/{lexer,parser,ast,engine}.ts`（内存 SQL 替身）、
`dbSchema.ts`（建库 DDL / 表版本 / 加列迁移；原根 `schema.ts`，改名是因为本目录已有表声明用的 `schema.ts`）、
`repository.ts`（会话仓储）、`expoSqliteDriver.ts`（expo-sqlite 真驱动）、`persistentDriver.ts`（Web 快照驱动）。
下方「文件」「跨工作包待办」两节保留原生目录全貌，读的时候以本段为准。

---

# `src/infrastructure/storage/sqlite`

**Phase 3 存储切片之后，本目录只剩门面与三块尚未下沉的实现**；文档真源已迁到
[`packages/infrastructure/src/storage/sqlite/README.md`](../../../../packages/infrastructure/src/storage/sqlite/README.md)。

| 本目录文件 | 现状 |
| --- | --- |
| `driver.ts` / `memoryDriver.ts` / `sql/*.ts` | 一行 `export *` 门面 → `packages/infrastructure/src/storage/sqlite/`（真源） |
| `schema.ts` / `repository.ts` / `expoSqliteDriver.ts` / `expo-sqlite.d.ts` | 仍是真源，未迁（用例 `w14-08` / `contract-c10` / `w11-01` 把路径与源码结构钉在根 `src`） |
