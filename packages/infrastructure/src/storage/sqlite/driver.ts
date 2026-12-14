import type { WritePriority } from './writeQueue.js'
/**
 * SQLite 驱动端口（08 §5.1）—— **只有形状，没有平台实现**。
 *
 * 为什么端口单独一个文件：真机接线（`expo-sqlite` / `@op-engineering/op-sqlite`）属于 W8-16/W8-17，
 * 本包不可能在 CI 里跑真 SQLite；但「仓储代码必须能在没有真机的情况下被合同用例逐条验证」这件事
 * 必须现在就成立。所以这里只冻结三件事：值域（`SqlValue`）、执行面（`exec`/`prepare`/`transaction`/`close`）、
 * 失败面（`SqliteError` 的 code）。真机驱动照这份形状实现即可，仓储一行不用改。
 *
 * 刻意**不**出现在端口里的东西（做了就是给未来埋坑）：
 *  · 没有 `open()`：连接生命周期由调用方持有（真机上还要处理 app 前后台、磁盘满、加密密钥），
 *    端口只接受「已经打开的连接」。
 *  · 没有 query builder / ORM：参数化 SQL 是 08 §5.1 的硬要求，绕过它就没有注入防线可言。
 *  · 没有静默兜底：所有失败都是抛 `SqliteError`，不存在「返回空数组当没查到」的降级路径（数据安全优先）。
 */

// 注（P0-FK）：本文件除了端口形状，还持有「外键实测 + 统一事务入口」这一小块运行时代码 ——
// 它零依赖、零平台代码，放在端口旁边是为了让 `driver.transaction` 的调用方拿不到「级联一定在」的错觉。

/**
 * 允许绑定/返回的值。
 * 为什么没有 boolean / Date / Blob：SQLite 没有这两种类型 —— 布尔存 0/1（`CHECK (x IN (0, 1))` 兜住），
 * 时间存毫秒整数，字节存 BLOB（`Uint8Array`）。类型在端口上就对齐，仓储层不需要猜。
 */
export type SqlValue = string | number | null | Uint8Array

/** 位置参数（`?` 顺序绑定）。命名参数不提供：多一套绑定规则就多一处「绑定错位」的静默风险。 */
export type SqlParams = readonly SqlValue[]

/** 一行的列名 → 值。列名来自 SQL 里的标识符，值域与绑定值一致。 */
export type SqlRow = Readonly<Record<string, SqlValue>>

export type SqliteRunResult = {
  /** 受影响的函数（INSERT/UPDATE/DELETE）。SELECT 恒为 0。 */
  readonly changes: number
  /** 最近一次 INSERT 的行号；没有插入过就是 0（与 SQLite 的 last_insert_rowid 一致）。 */
  readonly lastInsertRowId: number
}

export type SqliteStatement = {
  /** 原始 SQL，便于报错时定位是哪条语句炸的。 */
  readonly sql: string
  run(params?: SqlParams): Promise<SqliteRunResult>
  all(params?: SqlParams): Promise<SqlRow[]>
  get(params?: SqlParams): Promise<SqlRow | undefined>
}

/**
 * 事务内可用的句柄：与驱动同形，但**没有** `transaction()` 与 `close()`
 * （不允许嵌套事务，也不允许在事务中途关连接 —— 这两件事在真机上分别对应
 *  savepoint 语义丢失与「半个事务的写入凭空消失」）。
 */
export type SqliteTransactionScope = {
  exec(sql: string): Promise<void>
  prepare(sql: string): Promise<SqliteStatement>
}

/**
 * 驱动端口。`transaction(work)` 的合同：
 *  · `work` 正常返回 → 提交；
 *  · `work` 抛错 → **整体回滚**，原始错误原样抛出（不允许吞掉或替换成「已回滚」）；
 *  · 同一连接上的事务串行执行（真 SQLite 只有一个写者），不允许并发交错写。
 */
export type SqliteDriverPort = {
  exec(sql: string): Promise<void>
  prepare(sql: string): Promise<SqliteStatement>
  transaction<T>(work: (tx: SqliteTransactionScope) => Promise<T>, options?: { readonly priority?: WritePriority }): Promise<T>
  close(): Promise<void>
}

/**
 * 失败分类。分成 code 而不是靠 message 匹配：用例要断言「哪一种失败」
 * （外键违例 vs 未知较新 schemaVersion），靠字符串匹配的断言过一版就会漂。
 */
export type SqliteErrorCode =
  | 'bind-invalid'
  | 'constraint-check'
  | 'constraint-foreign-key'
  | 'constraint-not-null'
  | 'constraint-primary-key'
  | 'constraint-unique'
  | 'driver-closed'
  | 'sql-unsupported'
  | 'state-transaction'

export class SqliteError extends Error {
  readonly code: SqliteErrorCode

  constructor(code: SqliteErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'SqliteError'
    this.code = code
  }
}

/** 守卫：`isSqliteError(error, 'constraint-foreign-key')`。缩小类型后调用方可安全读 code。 */
export const isSqliteError = (error: unknown, code?: SqliteErrorCode): error is SqliteError =>
  error instanceof SqliteError && (code === undefined || error.code === code)

// ───────────────────── 外键实测与统一事务入口（P0-FK） ─────────────────────
//
// 为什么端口文件里会出现「实现」：`PRAGMA foreign_keys` 是**连接级**属性，SQLite 默认关闭；
// 而真机的写事务开在**一条新连接**上（expo-sqlite 的 `withExclusiveTransactionAsync` →
// `Transaction.createAsync({ useNewConnection: true })`），那条连接没跑过打开阶段的
// `PRAGMA foreign_keys = ON`，事务内再设这个 PRAGMA 又是 no-op。于是：
//
//   **事务里 `ON DELETE CASCADE` 不能当真** —— 删父行不级联，子行原样留下（孤儿）。
//
// 下面这块把这件事从「口头约定」变成可观测事实，且成本只有每笔事务一次只读 PRAGMA：
//   · `probeForeignKeys` 在事务内**实测**（不看我们发过什么 PRAGMA，也不猜驱动实现）；
//   · `runInTransaction` 是全仓**唯一**允许上层用的事务入口：它把实测值直接交给事务体，
//     业务层因此没有「假设级联在」的余地（OFF 时也只能走显式清理）；
//   · OFF 观测进一张**有界**表，运行期与用例都能读（不刷屏、也不吞掉）。

/** 事务连接上 `PRAGMA foreign_keys` 的**实测**状态。只有两值：测不出来一律按 `'off'`（保守）。 */
export type SqliteForeignKeyState = 'on' | 'off'

/** 一次「事务连接上外键是关的」观测。 */
export type SqliteForeignKeysOffObservation = {
  readonly state: 'off'
  /** 哪条入口观测到的（`transaction` / `withExclusiveTransactionAsync` / `withTransactionAsync`）。 */
  readonly source: string
  /** 观测时刻（毫秒）。 */
  readonly at: number
}

/** 观测表容量：只留最近 N 条。诊断面不允许无界增长。 */
export const FOREIGN_KEYS_OFF_OBSERVATION_CAPACITY = 16

/** 读外键状态的语句文本：驱动、替身、用例共用一份，避免抄错（抄错就是「测了个空」）。 */
export const FOREIGN_KEYS_PRAGMA = 'PRAGMA foreign_keys'

const foreignKeysOffLog: SqliteForeignKeysOffObservation[] = []

/** 记一条 OFF 观测（超过容量丢最旧的）。生产驱动与替身都走这一处，口径只有一份。 */
export const recordForeignKeysOffObservation = (observation: SqliteForeignKeysOffObservation): void => {
  foreignKeysOffLog.push(observation)
  while (foreignKeysOffLog.length > FOREIGN_KEYS_OFF_OBSERVATION_CAPACITY) {
    foreignKeysOffLog.shift()
  }
}

/** 最近的 OFF 观测（拷贝：调用方改不动内部表）。 */
export const foreignKeysOffObservations = (): readonly SqliteForeignKeysOffObservation[] => [...foreignKeysOffLog]

/** 清空观测表（用例之间隔离）。 */
export const clearForeignKeysOffObservations = (): void => {
  foreignKeysOffLog.length = 0
}

/**
 * 读回的行 → 状态。
 *
 * 真机与替身都返回一行一列（`foreign_keys: 1 | 0`），但列名大小写不保证，所以取**第一列**。
 * 读不到行、或读出的不是 0/1，一律按 `'off'`：外键关着最坏是「业务层多删几行」，
 * 把它猜成开着才会留下孤儿（那正是这次要根治的故障形态）。
 */
export const foreignKeysStateOf = (rows: readonly SqlRow[]): SqliteForeignKeyState => {
  const first = rows[0]
  if (first === undefined) {
    return 'off'
  }
  const value = Object.values(first)[0]
  return value === 1 || value === '1' ? 'on' : 'off'
}

/**
 * 在给定执行面上**实测**外键状态。传入事务 scope = 量的是这条事务连接的状态（这才是关键那位）。
 *
 * 读失败不抛：这是一次诊断性读取，而业务写路径本身已经不依赖级联（OFF 也删得干净）。
 * 为了「量不出来」把整笔事务炸掉，等于让一个观测点决定数据能不能写。
 */
export const probeForeignKeys = async (
  scope: Pick<SqliteTransactionScope, 'prepare'>,
): Promise<SqliteForeignKeyState> => {
  try {
    const statement = await scope.prepare(FOREIGN_KEYS_PRAGMA)
    return foreignKeysStateOf(await statement.all())
  } catch {
    return 'off'
  }
}

export type RunInTransactionOptions = {
  /** 观测时钟（默认 `Date.now`）。注入是为了让用例断言得到稳定时刻。 */
  readonly now?: () => number
  /** OFF 时额外出一次回调（接线层可拿来上报）；观测表无论如何都会记。 */
  readonly onForeignKeysOff?: (observation: SqliteForeignKeysOffObservation) => void
  /** 可选写队列调度优先级（后台导入传 `'background'` 以避免阻塞前台 `'urgent'` 写入）。 */
  readonly priority?: WritePriority
}

/**
 * **全仓唯一的写事务入口**：`work` 拿到的 `foreignKeys` 是这次事务连接上**实测**的值。
 *
 * 为什么不许上层直接 `driver.transaction`：级联是否生效取决于这个实测值，而它既不是常量
 * （真机排他事务上是 off、单测替身默认是 on），也不在端口形状里 —— 只有进来量一次才知道。
 * 把它作为参数交给事务体，业务代码就没有「假设级联在」的余地；这也正是
 * `deleteSession` / `dropUnreferencedAttachments` 一律显式按序删子表的原因。
 *
 * 排他/非排他两条驱动分支都走这里：排他事务量与业务语句落在同一个 `txn` 上，非排他落在连接上。
 */
export const runInTransaction = async <T>(
  driver: SqliteDriverPort,
  work: (scope: SqliteTransactionScope, foreignKeys: SqliteForeignKeyState) => Promise<T>,
  options: RunInTransactionOptions = {},
): Promise<T> =>
  driver.transaction(async (scope) => {
    const foreignKeys = await probeForeignKeys(scope)
    if (foreignKeys === 'off') {
      const observation: SqliteForeignKeysOffObservation = {
        state: 'off',
        source: 'transaction',
        at: (options.now ?? Date.now)(),
      }
      recordForeignKeysOffObservation(observation)
      options.onForeignKeysOff?.(observation)
    }
    return work(scope, foreignKeys)
  }, options.priority === undefined ? undefined : { priority: options.priority })
