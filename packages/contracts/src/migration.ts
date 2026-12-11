/**
 * P3-b：迁移 journal 的端口（依赖注入面）。
 *
 * 硬约束（任务书 + 03 架构 D02）：本目录不直接引用 `Date` / `Math.random` / 定时器 / `window` /
 * `localStorage` / `indexedDB`。时间、id、校验、键值存储、源库、目标库、快照全部经端口注入，
 * 这样同一份逻辑既能跑在 fake（单测）也能跑在 WebView（未来接线 WP），且崩溃点是测试可插的。
 *
 * 端口只有「合同」，没有任何实现；实现见 idbPorts.ts（注入 IDBFactory）与各用例里的替身。
 */

/** 时间源。所有 `at` 字段都来自它，实现里不许出现 `Date.now()`。 */
export type Clock = { now(): number }

/** 尝试 id 源（真实实现用 crypto.randomUUID；单测用确定性序列）。 */
export type IdSource = { next(): string }

/** 校验和（08 §5.1「校验」）：真实实现用 WebCrypto SHA-256，单测用确定性替身。 */
export type Checksum = { sha256(text: string): Promise<string> }

/**
 * 键值文本存储（journal 与状态文件）。`write` 必须是**原子替换**语义：
 * 真实实现（AppFileSystem / IndexedDB 单键 put）要么写成功要么保留旧值，不许半截文件。
 */
export type TextStore = {
  read(key: string): Promise<string | undefined>
  write(key: string, text: string): Promise<void>
}

/** 存储元数据（第二见证人）：目标库里的 `meta.committed_at` 一类事实。 */
export type StorageWitness = {
  /** 有值 = 目标库自己说「已切换」。 */
  committedAt?: string
  /** 迁移来源版本（与 journal/状态文件的 fromVersion 对照）。 */
  migratedFrom?: string
  /** 目标库里有没有业务数据（比一行元数据更强的事实，见 state.ts 的收敛规则）。 */
  hasData?: boolean
  /** 目标库根本不存在。 */
  absent?: boolean
  /** 库在但打不开/读不了 —— 不等于「没有 committed」。 */
  unavailable?: boolean
  unavailableReason?: string
}

/** 操作前快照（08 §5.2 第 1 步 / DS02）：没有它不得开始破坏性迁移。 */
export type SnapshotPort = {
  capture(label: string): Promise<{ snapshotId: string; verified: boolean }>
}

/** 源数据（旧 IndexedDB，v12–v15）。只读：本目录不提供任何写/清源库的方法。 */
export type SourcePort = {
  /** 旧库的 schema 版本（`db.version`）。 */
  version(): Promise<number>
  storeNames(): Promise<readonly string[]>
  count(store: string): Promise<number>
  readAll(store: string): Promise<readonly Record<string, unknown>[]>
  close(): Promise<void>
}

/**
 * 目标库（staging → 提交）。同样**没有** clear/delete：迁移失败只能重跑或恢复，
 * 不能靠清空目标库「重来」（10 §5.8；任务书「不许清库、空库覆盖、强制重置」）。
 */
export type TargetPort = {
  /** 建立目标 schema（幂等：已存在即跳过）。 */
  ensureStore(name: string, keyPath: string): Promise<void>
  /** 按主键 put 整批记录（幂等：同一主键重复写不产生副本，满足「重复运行不产生重复记录」）。 */
  writeAll(name: string, rows: readonly Record<string, unknown>[]): Promise<void>
  count(name: string): Promise<number>
  /** 目标库现有主键集合（对账用：条数相同但主键不同同样是失败）。 */
  readIds(name: string): Promise<readonly string[]>
  /** 读第二见证人（meta）。 */
  witness(): Promise<StorageWitness>
  /** 提交：写 `meta.committed_at` / `meta.migrated_from`。必须是最后一步。 */
  markCommitted(input: { fromVersion: number; toVersion: number; at: number }): Promise<void>
  close(): Promise<void>
}

/** 迁移编排所需的全部依赖。测试逐个换成会抛错/会「死」的替身来注入崩溃。 */
export type MigrationDeps = {
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly journalStore: TextStore
  readonly stateStore: TextStore
  readonly snapshot: SnapshotPort
  readonly source: SourcePort
  readonly target: TargetPort
}

/** Native publication of a private recovery database. Publish must never replace a live database. */
export type LegacyBackupDatabasePublication = {
  inspectBackupRestoreTarget(path: string, schemaVersion: number): Promise<unknown>
  createBackupRestoreStage(path: string): Promise<string>
  publishBackupRestoreStage(path: string, stage: string, schemaVersion: number): Promise<void>
  discardBackupRestoreStage(path: string, stage: string): Promise<void>
}
