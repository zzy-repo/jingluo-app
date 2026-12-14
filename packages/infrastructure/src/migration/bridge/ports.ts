/**
 * W8-12：桥接迁移的端口（依赖注入面）。
 *
 * 为什么整条路径都走注入：
 *  1. 08 §5.2 要求「在受控 WebView 里用原 origin 访问旧 IDB」——访问旧库这一段必须能被换掉
 *     （受控上下文 / 演练替身 / 单测的 fake-indexeddb），业务逻辑本身不该知道 IDB 存在；
 *  2. 时间、id、随机、校验、磁盘余量在这里都是**可插的**，于是「进程被杀」「磁盘不足」
 *     「原件缺失」三类要命场景可以在用例里精确制造，而不是靠祈祷；
 *  3. 本层不出现 `Date` / `Math.random` / 全局 `indexedDB` / `localStorage`，
 *     同一份逻辑既能跑在节点侧，也能跑在壳里。
 *
 * 端口只有合同，没有实现：IDB 版读端见 idbLegacySource.ts，staging 版由调用方注入
 * （真机是 SQLite 适配器；单测是内存替身）。
 */
import type { BridgeFailure, BridgeJournal, BridgeOutcome, BridgePhase, LegacyRow, TargetApplyResult } from './types.js'
import type { ByteChecksum, Clock, IdSource } from '../ports.js'

/**
 * 时间源 / 尝试 id 源：**不再本地重声明**。
 *
 * 桥接原先在这里各写了一遍 `Clock` / `IdSource`，与 boot 侧的 `ports.ts` 逐字重复 —— 两份声明
 * 形状一样，但「同一个端口类型有两份真源」意味着给其中一份加字段不会让另一份报错，
 * 迁移依赖（`BridgeDeps` / `MigrationDeps`）就会在两个切片之间悄悄漂移。现在两者都从切片公共层
 * `../ports.ts`（真源 `@jingluo/contracts/migration`）取，并且只做类型转发，运行期零成本。
 */
export type { Clock, IdSource } from '../ports.js'

/**
 * 校验和：桥接侧统一按**字节**签名（附件原件是字节，规范化 JSON 也先转成字节再算）。
 *
 * 这里保留 `Checksum` 这个名字只为不打断既有调用方（`bridge/index.ts` 对外公开过它），
 * 但它现在就是切片公共层的 `ByteChecksum` —— 与 boot 侧按文本签名的 `Checksum`
 * （`@jingluo/contracts/migration` 的 `sha256(text: string)`）**不是同一个类型**，
 * 语义差异见 `../ports.ts` 顶部的「为什么两套曾经分裂」。
 */
export type Checksum = ByteChecksum

/**
 * 旧库读端（只读）。
 *
 * 合同里**没有**任何写 / 删方法：桥接迁移不得改旧库（08 §5.2 第 5 步要求旧快照只读保留）。
 * `readOriginal` 返回 undefined 表示「这行在、字节读不出来」——由导出器判损坏，不在这里猜。
 */
export type LegacySourcePort = {
  version(): Promise<number>
  storeNames(): Promise<readonly string[]>
  readAll(store: string): Promise<readonly LegacyRow[]>
  readOriginal(fileId: string): Promise<Uint8Array | undefined>
  /** Sealed transport sources can rehash attachment files without materializing them. */
  hashOriginal?(fileId: string): Promise<{ sha256: string; byteLength: number } | undefined>
  close(): Promise<void>
}

/** 旧设置读端（旧壳的 localStorage 快照）。返回**原样字符串**，语义折算由导出器负责。 */
export type LegacySettingsPort = {
  readAll(): Promise<Readonly<Record<string, string>>>
}

/**
 * 一个 staging 事务里能做的事。
 *
 * `putRows` 必须是**按主键 upsert** 语义（不是 insert）：这就是「重复运行不产生重复记录」
 * 的落点，也是重放安全的唯一依据。合同里同样没有 delete/clear —— 失败只能重跑或恢复。
 */
export type StagingTx = {
  putRows(table: string, rows: readonly LegacyRow[]): Promise<void>
  putOriginal(fileId: string, bytes: Uint8Array): Promise<void>
  putMeta(key: string, value: string): Promise<void>
  /** 可选：批量写入多条元数据键值（与按序逐条 `putMeta` 等价，省去 N-1 次跨桥 SQL 往返）。 */
  putMetaBatch?(entries: readonly (readonly [key: string, value: string])[]): Promise<void>
}

/**
 * staging 写端（真机是 staging 目录里的 SQLite + 附件目录；单测是内存替身）。
 *
 * `transaction` 的失败语义必须是**整批回滚**：回调抛错时，这一批写入不得留下半截。
 * 已提交的前几批保留（重放靠 upsert 覆盖，不靠删表重来）。
 */
export type StagingPort = {
  transaction<T>(work: (tx: StagingTx) => Promise<T>): Promise<T>
  count(table: string): Promise<number>
  /** Iterate sealed staging rows in stable key order without loading the entire table. */
  iterateRows?(table: string): AsyncIterable<LegacyRow>
  findRow?(table: string, key: string): Promise<LegacyRow | undefined>
  readAll(table: string): Promise<readonly LegacyRow[]>
  readOriginal(fileId: string): Promise<Uint8Array | undefined>
  readMeta(key: string): Promise<string | undefined>
  /** 可选：按显式键集合批量读取 meta（有界窗口分页使用，避免一次性载入整张表）。 */
  readMetaBatch?(keys: readonly string[]): Promise<ReadonlyMap<string, string>>
  /** 可选：按前缀范围一次读出匹配的 meta 键值映射（走主键 B-Tree 范围扫描，避免几千次单键 SELECT）。 */
  readMetaPrefix?(prefix: string): Promise<ReadonlyMap<string, string>>
  close(): Promise<void>
}

/** 磁盘余量。返回可用字节数；查不出来必须抛错——不知道余量就开始写，等于赌不会满。 */
export type DiskSpacePort = {
  freeBytes(): Promise<number>
}

/**
 * 「staging → 主库」的搬运端口（W17-Lane1）。
 *
 * 为什么是**一个函数**而不是把 `SqliteDriverPort` 塞进 `BridgeDeps`：桥接引擎不该知道主库怎么开
 * （真机是 expo-sqlite，Web 是宿主快照驱动的内存库），它只需要「把 staging 里这些行搬进主库，
 * 失败就抛」。于是同一份引擎能在两种宿主上跑，用例也能注入一个「第二行必炸」的替身来验原子性。
 *
 * 合同：
 *  · 成功 = 全部行都已经在主库里，且**是一个事务**（中途失败整体回滚，不留半空库）；
 *  · 任何一行搬不过去 ⇒ 抛错（类型不限，引擎会把它记进 journal 并抛 `BridgeFailedError`）；
 *  · `committed_at` 已经在上一步写过（`commitStaging`），本端口不负责幂等账，只负责 upsert。
 */
export type TargetApplier = (input: {
  readonly staging: StagingPort
  readonly checksum: Checksum
  readonly now: () => number
}) => Promise<TargetApplyResult>

/** journal 的键值文本存储（`write` 必须是原子替换语义，不许留半截文件）。 */
export type JournalTextStore = {
  read(key: string): Promise<string | undefined>
  write(key: string, text: string): Promise<void>
}

/** 桥接迁移的全部依赖。测试逐个换成「会抛错 / 会冻住」的替身来注入崩溃。 */
export type BridgeDeps = {
  readonly hashStagedOriginal?: ReconcileDeps['hashStagedOriginal']
  /** Whether original attachment bytes live in an external pre-sealed store rather than `bridge_stg_originals`. */
  readonly sealedOriginalsExternal?: boolean
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly source: LegacySourcePort
  readonly settings: LegacySettingsPort
  readonly staging: StagingPort
  readonly disk: DiskSpacePort
  readonly journalStore: JournalTextStore
  /** 是否隔离损坏的旧缓存附件（保留全部会话消息与文件名元数据，损坏原件按 absent 降级登记）。 */
  readonly quarantineCorruptAttachments?: boolean
  /** 是否在导出阶段对历史悬空消息树指针、旧版异构 branchOf 及孤儿记忆执行确定性自愈。 */
  readonly sanitizeHistoricalRecords?: boolean
  /**
   * staging → 主库的搬运（W17-Lane1）。
   *
   * **不给就是拒绝迁移**（`apply-failed`），不是「只搬 staging、报成功就完事」——
   * 后者正是「应用报迁移成功、主界面一片空白」的来源。
   */
  readonly target?: TargetApplier
}

/** 导出器只需要读旧库、读设置、拿时间与校验。 */
export type ExportDeps = Pick<BridgeDeps, 'clock' | 'checksum' | 'source' | 'settings'> & {
  readonly quarantineCorruptAttachments?: boolean
  readonly sanitizeHistoricalRecords?: boolean
}

/** staging 写入只需要校验、源（重读原件）、staging 端本身、磁盘余量与时钟。 */
export type StageDeps = Pick<BridgeDeps, 'checksum' | 'source' | 'staging' | 'disk' | 'clock' | 'sealedOriginalsExternal'>

/** 对账只需要校验与 staging 端（基准来自快照）。 */
export type ReconcileDeps = Pick<BridgeDeps, 'checksum' | 'staging'> & {
  readonly hashStagedOriginal?: (fileId: string) => Promise<{ sha256: string; byteLength: number } | undefined>
}

/** journal 写入需要的形状（供索引层做类型约束）。 */
export type BridgeJournalState = { readonly journal: BridgeJournal }

/** 结局别名，便于调用方写 `BridgeOutcome` 而不是字符串字面量。 */
export type BridgeTerminalOutcome = Exclude<BridgeOutcome, 'running'>

/** 结束一次尝试时的输入。 */
export type FinishAttemptInput = {
  readonly outcome: BridgeTerminalOutcome
  readonly phase: BridgePhase
  readonly at: number
  readonly staged?: Readonly<Record<string, number>>
  readonly failure?: BridgeFailure
}
