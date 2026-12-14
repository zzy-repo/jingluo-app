/**
 * `@jingluo/infrastructure/storage/sqlite` 的公开入口（Phase 3 存储切片）。
 *
 * 已落在本包的真源：
 *   · `driver.ts`                     —— `SqliteDriverPort` 端口形状 + `SqliteError` / `isSqliteError`（零平台代码）
 *   · `batchStatements.ts`            —— 事务内句柄缓存 + 多行批量插入原语（零平台代码）
 *   · `memoryDriver.ts`               —— 内存 SQL 替身（**本入口不导出**：`MONO-NO-FAKE-IN-PROD` 把
 *                                        memoryDriver 判为测试替身，包内公开入口不许把它带给生产代码；
 *                                        用例直接加载本目录的 `memoryDriver.ts`）
 *   · `sql/{lexer,parser,ast,engine}.ts` —— 内存替身内部的 SQL 子集（内部实现，不经本文件导出）
 */
export * from './driver.js'
export * from './batchStatements.js'
export * from './billing.js'

/**
 * 单调 revision（P0-05 复审）：**所有核心写入共用的写入序号**，用于「备份采集期间有没有变」的判据。
 */
export * from '../revision.js'
