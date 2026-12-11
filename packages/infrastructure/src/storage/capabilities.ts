/**
 * 存储后端的能力描述（仅类型与现有实现的声明值）。
 * 合同套件按这些字段决定哪些用例适用；字段集合必须与 tests/helpers/repository-contract.mjs 的 CAP_KEYS 一致。
 */
export type RepositoryCapabilities = {
  /** 单次 saveSession（会话 + 摘要 + 附件）是否原子：失败时不留半记录。 */
  readonly transactions: boolean
  /** 是否支持 revision（乐观并发）；false 表示整会话覆盖写，无版本号。 */
  readonly revision: boolean
  /** 同一会话并发写的冲突策略：'last-write-wins' = 后发起者整体覆盖；'revision-check' = 旧 revision 被拒。 */
  readonly writeConflict: 'last-write-wins' | 'revision-check'
  /** loadSessionSummaries 的顺序保证；'unspecified' 时调用方必须自行排序。 */
  readonly summaryOrder: 'id-asc' | 'unspecified'
}

/** `chat/db.ts`（IndexedDB）的现状：事务原子、无 revision、整会话后写覆盖、摘要按主键 id 升序。 */
export const IDB_SESSION_REPOSITORY_CAPABILITIES: RepositoryCapabilities = {
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  summaryOrder: 'id-asc',
}

/** 已登记的已知缺陷编号（合同套件里同名 KD-* 用例断言现状；修复后须同步删除登记）。 */
export type KnownDefectId = never

/**
 * `chat/db.ts` 当前登记的已知缺陷：**无**。
 * `KD-FILE-ORPHAN-ON-REPLACE`（替换会话时旧附件变孤儿）已在 W4-D 修复——
 * `saveSession` 在同一事务内对「旧 fileIds − 新 fileIds」逐个用 `fileIds` 多值索引
 * `count(id)` 确认无其他会话引用后才删原件，共用引用一个不删。案例见
 * `tests/unit/w4d-file-orphan-gc.test.mjs`。
 */
export const IDB_KNOWN_DEFECTS: readonly KnownDefectId[] = []
