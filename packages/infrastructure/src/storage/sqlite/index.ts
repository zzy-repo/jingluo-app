/**
 * `@jingluo/infrastructure/storage/sqlite` 的公开入口（Phase 3 存储切片）。
 *
 * 已落在本包的真源：
 *   · `driver.ts`                     —— `SqliteDriverPort` 端口形状 + `SqliteError` / `isSqliteError`（零平台代码）
 *   · `memoryDriver.ts`               —— 内存 SQL 替身（**本入口不导出**：`MONO-NO-FAKE-IN-PROD` 把
 *                                        memoryDriver 判为测试替身，包内公开入口不许把它带给生产代码；
 *                                        用例直接加载本目录的 `memoryDriver.ts`）
 *   · `sql/{lexer,parser,ast,engine}.ts` —— 内存替身内部的 SQL 子集（内部实现，不经本文件导出）
 *
 * 存储搬迁之后，`schema`（现名 `dbSchema.ts`）/ `repository.ts` / `expoSqliteDriver.ts` / `persistentDriver.ts` 也已落在本目录，
 * 以子路径导出（`@jingluo/infrastructure/storage/sqlite/{repository,dbSchema,expoSqliteDriver,persistentDriver}`），
 * 不并入本入口：本入口刻意只放端口形状，避免把平台驱动（expo-sqlite）带给只要类型的调用方。
 * 根 `src/infrastructure/storage/` 整个目录已删除（含原 `memoryDriver.ts` 等一行门面）。
 */
export * from './driver.js'
export * from './billing.js'

/**
 * 单调 revision（P0-05 复审）：**所有核心写入共用的写入序号**，用于「备份采集期间有没有变」的判据。
 * 放在这里而不是新开一个 `./storage/revision` 子路径：它本来就是驱动端口上的一层包装
 * （`createRevisionStore({ driver }).driver`），跟着驱动入口走，调用方不必多记一个子路径。
 */
export * from '../revision.js'
