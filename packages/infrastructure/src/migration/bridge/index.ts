/**
 * W8-12：Capacitor IDB → SQLite 原地升级桥的对外入口（08 §5.2 / A12 / B09 / B10 / C01）。
 *
 * 三个入口各管一件事，不互相代替：
 *   · `planBridgeMigration`  只读：算出「该做什么」（首次 / 重放 / 已完成 / 拒绝）+ 体积与磁盘余量。
 *     它不写 staging、不动 journal，所以可以给「开始迁移」按钮做预检。
 *   · `runBridgeMigration`   真跑：导出 → staging（分批事务）→ 全量对账 → 提交 → journal。
 *     失败一律写 journal 再抛错；成功必须三件事同时成立（对账通过、staging 有 committed_at、
 *     journal 记为 succeeded/committed）。
 *   · `verifyBridgeMigration` 复核：重新导出旧库、重新对账、重新看 journal 与见证人。
 *     给「迁移后自检 / 事故取证」用；它不写任何东西。
 *
 * 顺序上的硬约束（每一条都对应一种真实的半迁移）：**
 *   1. journal 的 `running` 记录必须**早于**任何 staging 写入落盘；
 *   2. `committed_at` 必须**晚于**全部对账通过；
 *   3. journal 的 succeeded 必须**晚于** `committed_at`（先写见证，再写「我成功了」）。
 * 反过来任何一条，进程在两步之间被杀都会留下「说成功但其实没有」的记录。
 */

export { legacyPrimaryKeyOf } from './types.js'
export { BridgeFailedError, BridgeRefusedError } from './errors.js'
export { createIdbLegacySource } from './idbLegacySource.js'
// W11-02：真设备上「从旧 WebView 的 IDB 取数据」那一段（受控 WebView + 逐字段校验）。
export {
  buildLegacyIdbExtractionHtml,
  createWebViewIdbExtractor,
  LEGACY_IDB_BASELINE_STORES,
  LEGACY_IDB_MESSAGE_KIND,
  LEGACY_IDB_NAME,
  LEGACY_IDB_OPTIONAL_STORES,
  LEGACY_IDB_REQUIRED_STORES,
  LEGACY_IDB_SCHEMA_VERSION,
  LegacyIdbExtractError,
  legacyBridgePortsFromExport,
  legacySettingsFromExport,
  legacySourceFromExport,
  parseLegacyIdbMessage,
} from './webviewIdbExtractor.js'
export type {
  LegacyExport,
  LegacyExportBlob,
  LegacyExportStore,
  LegacyIdbExtractFailure,
  LegacyIdbExtractor,
  LegacyIdbExtractorOptions,
  TimeoutHandle,
  TimeoutPort,
  WebViewIdbHost,
} from './webviewIdbExtractor.js'
// W14-08：会话级分支来源的投影与三分账（`branchOf` → `sessions.branch_of_*` 两列）。
export {
  parseBranchOrigin,
  projectSessionBranches,
  summarizeSessionBranchLedger,
} from './sessionBranchProjection.js'
export type {
  BranchOriginRecord,
  SessionBranchAnomaly,
  SessionBranchLedger,
  SessionBranchOrigin,
  SessionBranchProjectionResult,
} from './sessionBranchProjection.js'
export { exportLegacySnapshot } from './exporter.js'
export { reconcileStaged } from './reconcile.js'
export { estimateStagingBytes, stageSnapshot, commitStaging } from './staging.js'
// W17-Lane1：staging 的真实现（SQLite）+ staging → 主库的搬运。
export { createSqliteStaging, ensureStagingSchema, STAGING_SCHEMA_STATEMENTS } from './sqliteStaging.js'

// ───────────────── D 线：桥接端口的**真库实现**（全部落在同一个 `SqliteDriverPort` 上） ─────────────────
// 之前这几个端口只有合同 + 用例里的手写替身：真机上「合并判定 / 读回校验 / journal / 磁盘余量」
// 没有任何可注入的实现。下面这些文件补上真实现，并把它们装成宿主一步可用的入口。
export {
  createSqliteTargetProbePort,
  createSqliteTargetReadBackPort,
  sqliteReadRepositoryOf,
} from './sqliteTargetPorts.js'
export type {
  SqliteFileDigestSource,
  SqliteReadRepository,
  SqliteTargetPortsOptions,
  SqliteTargetProbeOptions,
} from './sqliteTargetPorts.js'
export {
  BRIDGE_JOURNAL_SCHEMA_STATEMENTS,
  BRIDGE_JOURNAL_TABLE,
  createSqliteBridgeJournalStore,
  ensureBridgeJournalSchema,
} from './sqliteJournalStore.js'
export type { SqliteBridgeJournalStoreOptions } from './sqliteJournalStore.js'
export {
  createSqliteDiskSpacePort,
  createUnavailableDiskSpacePort,
  sqliteReusableBytes,
} from './sqliteDiskSpace.js'
export type { FreeSpaceProbe, SqliteDiskSpaceOptions } from './sqliteDiskSpace.js'
export {
  BRIDGE_LOCK_KEY,
  BRIDGE_LOCK_SCHEMA_STATEMENTS,
  BRIDGE_LOCK_TABLE,
  createSqliteLeaseLock,
  createSqliteMigrationLock,
  ensureBridgeLockSchema,
} from './sqliteMigrationLock.js'
export type { SqliteMigrationLockOptions } from './sqliteMigrationLock.js'
export {
  createSqliteBridgeHostPorts,
  createSqliteNativeBridgeRuntime,
  ensureSqliteBridgeSchema,
} from './sqliteHost.js'
export type {
  SqliteBridgeHostPorts,
  SqliteBridgeHostPortsOptions,
  SqliteNativeBridgeRuntimeOptions,
} from './sqliteHost.js'
export {
  applyStagedToTarget,
  BridgeApplyError,
  MESSAGE_KEY_SEPARATOR,
  messageKeyOf,
  SETTINGS_NOT_APPLIED_REASON,
} from './targetApply.js'
export type { TargetApplyDeps, TargetApplyResult } from './targetApply.js'
// W17-Lane1：把上面这些装成「一次调用」的运行时（壳只需要注入 IDBFactory / 驱动 / 文本存储）。
export { createBridgeRuntime, LEGACY_BRIDGE_DB_NAME, migrateLegacyIdbToMain } from './runtime.js'
export type { BridgeRuntime, BridgeRuntimeOptions, LegacyMigrationOutcome } from './runtime.js'

// ───────────── C 线：原生宿主装配 + 合并 + 读回校验 + 中断恢复 ─────────────
// 这几个文件是**加在** Web 装配旁边的，不替代它：`runtime.ts` 一行未改，
// `createBridgeRuntime` 继续服务 Web（有 IDBFactory 与 localStorage 的宿主）。
export { createNativeBridgeRuntime, migrateLegacySourceToMain } from './nativeRuntime.js'
export type { NativeBridgeRuntime, NativeBridgeRuntimeOptions, NativeMigrationOutcome } from './nativeRuntime.js'
export { applyMergedStagedToTarget, inspectAppliedTarget } from './mergedApply.js'
export { prepareManualBackupMerge } from './manualBackupMerge.js'
export type {
  AppliedTargetInspection,
  MergeReport,
  MergedApplyDeps,
  MergedApplyResult,
} from './mergedApply.js'
export {
  canonicalStableJson,
  contentDigestOf,
  legacyCopyIdOf,
  MergeConflictError,
  MergeShapeError,
  planAttachmentMerge,
  planSessionMerge,
  probeMapOf,
  remapSessionRow,
  stableValueOf,
} from './merge.js'
export type {
  AttachmentMergeDecision,
  AttachmentMergeInput,
  AttachmentMergePlan,
  MergeChecksum,
  SessionMergeDecision,
  SessionMergeInput,
  SessionMergePlan,
} from './merge.js'
export { BridgeReadBackError, createRepositoryReadBackPort, sessionDigestOf, verifyTargetReadBack } from './readBack.js'
export type {
  ReadBackCheck,
  ReadBackDeps,
  ReadBackExpectation,
  ReadBackOriginal,
  ReadBackReport,
  SessionReadRepository,
} from './readBack.js'
export type { TargetExistingRecord, TargetMergeProbePort, TargetReadBackPort } from './nativePorts.js'
export { createSerialMigrationLock, runExclusive } from './lock.js'
export type { MigrationLockPort, SerialMigrationLock } from './lock.js'
export { applyLegacySettingsMapping, NATIVE_SETTINGS_MAPPING } from './settingsMapping.js'
export type {
  LegacySettingRow,
  NativeSettingRoute,
  NativeSettingsWritePort,
  SettingsApplyReport,
} from './settingsMapping.js'
export {
  bridgeCompletionStatus,
  bridgeReplayAction,
  // 恢复路径要用：把「上次没写完结局」的那一条就地结束掉，而不是另起一条新尝试
  // （另起一条会让重放判定以为多迁了一轮，`attempts` 也就对不上真实次数）。
  emptyBridgeJournal,
  findBridgeAttempt,
  interruptedBridgeAttempt,
  lastBridgeAttempt,
  readBridgeJournal,
  serializeBridgeJournal,
  writeBridgeJournal,
  BRIDGE_JOURNAL_KEY,
  BRIDGE_JOURNAL_RETENTION,
} from './journal.js'
// `JournalTextStore` / `LegacySettingsPort` 是宿主装配必须拿到的两个端口类型（D 线的
// `sqliteHost.ts` 与 `apps/mobile/.../migrationBridgeSqlite.ts` 都要在签名里用到），
// 之前只有包内可见 —— 宿主只能靠 `as any` 绕，等于把合同丢了。
export type {
  BridgeDeps,
  Checksum,
  Clock,
  DiskSpacePort,
  IdSource,
  JournalTextStore,
  LegacySettingsPort,
  LegacySourcePort,
  StagingPort,
  TargetApplier,
} from './ports.js'
export {
  BRIDGE_SUPPORTED_SOURCE_VERSIONS,
  LEGACY_ALL_MIGRATED_STORES,
  LEGACY_MIGRATED_OPTIONAL_STORES,
  LEGACY_MIGRATED_STORES,
  LEGACY_SKIPPED_STORES,
  LEGACY_STORE_PRIMARY_KEYS,
  LEGACY_STORE_STAGING_TABLES,
  LEGACY_STORE_TARGET_TABLES,
  LEGACY_SESSION_BRANCH_FIELDS,
  RECONCILE_CHECKS,
  STAGING_META_KEYS,
} from './types.js'
export type {
  AttachmentRecord,
  CorruptAttachment,
  HealedMigrationAnomaly,
  HealedMigrationAnomalyKind,
  ReconcileCheck,
  ReconcileReport,
  SourceSnapshot,
  SnapshotStore,
} from './types.js'

// 预检 / 执行 / 复核三个入口的实现搬到了 pipeline.ts：
// runtime.ts 要用 plan/run，而它们原本定义在本文件里，于是「桶转出运行时」与
// 「运行时取 plan/run」互为反向（check:cycles 报的 index ↔ runtime，两条都是值边）。
// 现在桶与运行时都只指向 pipeline.ts，桶不再被内部实现反向依赖。
export * from './pipeline.js'
