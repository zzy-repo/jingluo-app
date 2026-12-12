import { createWriteQueue, type WritePriority } from './writeQueue.js'
/**
 * expo-sqlite 驱动（W11-01）：`SqliteDriverPort` 的**生产实现**，仓储一行不用改。
 *
 * W8-11 只冻结了端口形状 + 一个真约束的内存替身，真机上一张表都没建过。本文件把端口接到真
 * `expo-sqlite`（SQLite 3）上。五条「写错就静默出错」的地方刻意显式：
 *
 *  1. **外键真的开**：SQLite 默认 `foreign_keys=OFF`，而 `PRAGMA` 只作用于当前连接 —— 打开就设**并读回校验**；
 *     设不上就抛，绝不带着关闭的外键继续跑（那会让 schema 里所有 `ON DELETE` 变成注释）。
 *  2. **WAL 真的生效**：`journal_mode` 是持久化属性，但内存库 / 只读盘会退回 `delete` / `memory`；
 *     读回不是 `wal` 就抛 —— 「以为在 WAL 上其实不在」只在掉电那一刻暴露。
 *  3. **user_version 只认既有口径**：值取自 `BRIDGE_TARGET_SCHEMA_VERSION`（08 §5.2 桥接迁移里
 *     「SQLite 侧目标 schema 版本」，全仓唯一的**库级**版本口径），本文件不发明版本号。
 *     库里已标记**更高**版本 = 未知的更新数据 → 放弃打开（不降级、不覆盖写）。
 *  4. **事务用 expo-sqlite 的真事务 API**：优先 `withExclusiveTransactionAsync`，其次 `withTransactionAsync`；
 *     两者都没有就**抛**。绝不 `async (run) => run()` 冒充 —— 那种写法没有 BEGIN/ROLLBACK，
 *     失败时会留下半次写入，而这正是仓储层唯一指望驱动兜底的事。
 *  5. **事务里的每条语句都走回调给的 `txn`**（P0-05 根因）：有真事务 API 还不够 ——
 *     `withExclusiveTransactionAsync((txn) => …)` 的回调参数 `txn` **才是事务上下文**。旧实现在回调里
 *     继续闭包外层 `db`，等于「BEGIN 挂在连接上、语句也直接落连接上」，`ROLLBACK` 撤不掉已经写进
 *     连接的东西：**报错照抛、回滚照调用、库里留下半次写入**。上层「恢复 / 导入失败即回滚」的原子性
 *     假设因此是假的（这也正是 P0-05 在存储侧的根因之一）。现在的做法是把「执行上下文」做成
 *     **可替换的绑定**（`SqlExecutor` + `withExecutor(txn, fn)`）：语句只认被绑定的那一个执行面，
 *     事务体拿不到 `db`；而 `txn` 认不出来时**抛**，绝不 `?? db` 退回外层连接。
 *
 * 可测试性（硬要求）：`expo-sqlite` 的 import 全仓只出现在本文件，且句柄一律经注入的 `openDatabase`
 * 工厂拿。单测注入假模块即可断言「发了哪些 SQL / 绑了哪些参数 / 回滚有没有被调用 / **语句落在哪个执行面上**」，
 * 不需要原生运行时，也不会把「替身跑绿」当成「真机通过」。
 *
 * 未做的（写在这里，避免下一任误判）：没有真机 / 模拟器证据（本包跑不了原生 SQLite）；
 * 没有 `busy_timeout`、没有加密、没有 `prepareAsync` 的语句级复用（见报告「已知风险」）。
 */
import * as expoSQLite from 'expo-sqlite'

import { BRIDGE_TARGET_SCHEMA_VERSION } from '../../migration/bridge/types.js'
import {
  SqliteError,
  type SqlParams,
  type SqliteDriverPort,
  type SqliteRunResult,
  type SqlRow,
  type SqliteStatement,
  type SqliteTransactionScope,
  type SqlValue,
} from './driver.js'

/**
 * 写进 `PRAGMA user_version` 的库级版本。
 *
 * 为什么是这个常量：仓库里**只有** `BRIDGE_TARGET_SCHEMA_VERSION` 表达「SQLite 库整体是第几版」；
 * 每表版本是另一套（`schema_tables` / `TABLE_SCHEMAS`，当前全为 1），不能拿来当库级版本。
 * 本文件不新增版本数值：要升级得先改那份口径。
 */
export const SQLITE_DRIVER_USER_VERSION: number = BRIDGE_TARGET_SCHEMA_VERSION

/** 打开阶段在哪一步失败。运行期 SQL 失败不用它（原样抛调用方的错误，端口合同如此）。 */
export type ExpoSqliteOpenStage = 'open' | 'pragma' | 'verify'

/** 打开失败归因码：供启动诊断区分 open / pragma / verify，不再统一落成 unknown。 */
export type ExpoSqliteOpenErrorCode = `sqlite-${ExpoSqliteOpenStage}-failed`

/**
 * 打开失败：**不返回半可用连接**。
 * 分 stage 而不是靠 message 匹配 —— 用例要断言「是打开失败还是 PRAGMA 没生效」。
 */
export class ExpoSqliteOpenError extends Error {
  readonly code: ExpoSqliteOpenErrorCode
  readonly stage: ExpoSqliteOpenStage

  constructor(stage: ExpoSqliteOpenStage, detail: string) {
    super(`expo-sqlite 打开失败（${stage}）：${detail}`)
    this.name = 'ExpoSqliteOpenError'
    this.code = `sqlite-${stage}-failed`
    this.stage = stage
  }
}

/**
 * 驱动真正用到的 expo-sqlite 句柄面（结构最小集）。
 *
 * `getAllAsync` 故意返回 `unknown[]`：列值域由 SQLite 决定，转成 `SqlRow` 的**唯一**一处在这里，
 * 别在端口上假装「返回的就是 SqlRow」。
 */
export type ExpoSqliteHandle = {
  execAsync(source: string): Promise<void>
  runAsync(
    source: string,
    ...params: SqlValue[]
  ): Promise<{ readonly lastInsertRowId: number; readonly changes: number }>
  getAllAsync(source: string, ...params: SqlValue[]): Promise<unknown[]>
  /**
   * 真事务（排他）：事务期间本连接上的其他语句进不来。有就用它。
   *
   * 回调参数 `txn` 是**本次事务的执行面**：事务内的每条语句都必须经 `txn` 下发（P0-05）。
   * 类型写 `unknown` 是刻意的：它是外部实现给的、驱动必须在运行期校验后才认（见 `asExecutor`），
   * 不是「反正是 any，随便用」。
   */
  withExclusiveTransactionAsync?(task: (txn: unknown) => Promise<void>): Promise<void>
  /**
   * 真事务（非排他）：没有排他版时的退路。**不是**「有没有都行」——两者都没有就拒绝工作。
   *
   * 这个 API **不给 `txn`**：事务由连接本身持有（同一连接上 BEGIN…COMMIT），所以回调里用 `db`
   * 是正确绑定，**不是** P0-05 那个 bug（没有第二个对象可走）。差的是隔离级别 —— 语义对比见
   * `transaction()` 里两段注释。
   */
  withTransactionAsync?(task: () => Promise<void>): Promise<void>
  closeAsync(): Promise<void>
}

/**
 * 语句执行面：**连接**与**事务对象**在这一点上同形，切上下文只换这一个绑定。
 *
 * `withExclusiveTransactionAsync` 交给回调的 `txn` 与 `db` 结构相同、**对象不同**：
 * 在 `txn` 上执行才在事务里，在 `db` 上执行就落在连接上（回滚撤不到）。驱动只从两个来源取执行面
 * ——「连接本身」和「事务 API 的回调参数」，没有第三个来源，也不许 `?? db` 兜底。
 */
type SqlExecutor = {
  execAsync(source: string): Promise<void>
  runAsync(
    source: string,
    ...params: SqlValue[]
  ): Promise<{ readonly lastInsertRowId: number; readonly changes: number }>
  getAllAsync(source: string, ...params: SqlValue[]): Promise<unknown[]>
}

/** 打开工厂：生产缺省用 expo-sqlite 的 `openDatabaseAsync`；单测注入假模块。 */
export type OpenExpoSqliteDatabase = (databaseName: string) => Promise<ExpoSqliteHandle>

export type ExpoSqliteDriverOptions = {
  /** 数据库文件名（app 沙箱内）。**没有默认值**：文件名叫什么属于接线决策，驱动不猜。 */
  readonly databaseName: string
  /** Explicit Expo directory, when startup must inspect the same path before opening. */
  readonly directory?: string
  /** Marker paths must see the initialized schema on the actual handle before any writable PRAGMAs. */
  readonly expectInitialized?: boolean
  /** 注入点（单测用）。缺省 = 真 `expo-sqlite`。 */
  readonly openDatabase?: OpenExpoSqliteDatabase
}

/** 打开时要发的三条 PRAGMA，**顺序即语义**（先定日志模式，再开外键，最后写版本）。 */
const openPragmas = (userVersion: number, journalMode: 'wal' | 'memory'): readonly string[] => [
  `PRAGMA journal_mode = ${journalMode.toUpperCase()}`,
  'PRAGMA foreign_keys = ON',
  `PRAGMA user_version = ${userVersion}`,
]

/** 句柄必须有的方法：缺一个就等于拿到半个连接，直接拒绝。 */
const REQUIRED_HANDLE_METHODS = ['execAsync', 'runAsync', 'getAllAsync', 'closeAsync'] as const

/** 事务回调参数必须有的方法：缺一个就等于「事务对象没给全」，一样拒绝（不回退到 `db`）。 */
const REQUIRED_EXECUTOR_METHODS = ['execAsync', 'runAsync', 'getAllAsync'] as const

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** PRAGMA 的第一列（不依赖列名的字母大小写：真 SQLite 与替身返回的列名不保证一致）。 */
const firstColumn = (rows: readonly unknown[]): unknown => {
  const first = rows[0]
  if (first === null || typeof first !== 'object') {
    return undefined
  }
  return Object.values(first as Record<string, unknown>)[0]
}

/**
 * 打开连接 → 设 PRAGMA 并读回校验 → 返回端口实现。
 *
 * 任何一步失败都**抛**（`ExpoSqliteOpenError`），调用方拿不到实例：没有「先返回个能用的，回头再修」。
 */
export const getExpoSqliteDefaultDirectory = (): string | undefined => expoSQLite.defaultDatabaseDirectory

const DISPOSABLE_TEMP_DB_PATTERN = /^legacy-staged-[a-z0-9-]+\.db$/u

export const deleteTemporaryExpoSqliteDatabase = async (
  databaseName: string,
  options?: {
    readonly directory?: string
    readonly deleteDatabase?: (name: string, directory?: string) => Promise<void>
  },
): Promise<void> => {
  if (!DISPOSABLE_TEMP_DB_PATTERN.test(databaseName)) {
    throw new Error(`拒绝删除非临时暂存 SQLite 库：${databaseName}`)
  }
  const remove = options?.deleteDatabase ?? ((name: string, dir?: string) =>
    dir === undefined ? expoSQLite.deleteDatabaseAsync(name) : expoSQLite.deleteDatabaseAsync(name, dir))
  try {
    await remove(databaseName, options?.directory)
  } catch {
    /* missing temp file or host without file deletion is harmless after close */
  }
}

export const createExpoSqliteDriver = async (options: ExpoSqliteDriverOptions): Promise<SqliteDriverPort> => {
  const open = options.openDatabase ?? ((databaseName: string) =>
    options.directory === undefined
      ? expoSQLite.openDatabaseAsync(databaseName)
      : expoSQLite.openDatabaseAsync(databaseName, undefined, options.directory))

  let db: ExpoSqliteHandle
  try {
    db = await open(options.databaseName)
  } catch (error) {
    throw new ExpoSqliteOpenError('open', `打开 ${options.databaseName} 失败：${describeError(error)}`)
  }

  const missing = REQUIRED_HANDLE_METHODS.filter(
    (name) => typeof (db as unknown as Record<string, unknown>)[name] !== 'function',
  )
  if (missing.length > 0) {
    throw new ExpoSqliteOpenError('open', `句柄缺少方法 ${missing.join(' / ')}：不是可用的 expo-sqlite 数据库`)
  }

  const target = SQLITE_DRIVER_USER_VERSION

  const readPragma = async (sql: string): Promise<unknown> => {
    try {
      return firstColumn(await db.getAllAsync(sql))
    } catch (error) {
      throw new ExpoSqliteOpenError('verify', `读回 ${sql} 失败：${describeError(error)}`)
    }
  }

  if (options.expectInitialized === true) {
    try {
      // Expo's writable open can create a file if it disappears after the read-only check.
      // Do not write PRAGMAs or initialize schema on a newly created/replaced empty handle.
      await db.getAllAsync('SELECT id, payload FROM sessions LIMIT 1')
    } catch {
      await db.closeAsync().catch(() => undefined)
      throw new ExpoSqliteOpenError('verify', '已核验的主库在打开时没有可读会话表；没有初始化空白记录')
    }
  }

  // 版本先读后写：库已被更新版本标记过就放弃打开 —— 覆盖写等于把新数据静默改写成旧语义（C02）。
  const existingVersion = await readPragma('PRAGMA user_version')
  if (typeof existingVersion !== 'number' || !Number.isInteger(existingVersion) || existingVersion < 0) {
    throw new ExpoSqliteOpenError('verify', `PRAGMA user_version 读回非法值 ${String(existingVersion)}`)
  }
  if (existingVersion > target) {
    throw new ExpoSqliteOpenError(
      'verify',
      `库里 user_version=${existingVersion} 高于本版本支持的 ${target}：未知较新库必须失败关闭，不降级、不覆盖写`,
    )
  }

  const expectedJournalMode = options.databaseName === ':memory:' ? 'memory' : 'wal'
  for (const statement of openPragmas(target, expectedJournalMode)) {
    try {
      await db.execAsync(statement)
    } catch (error) {
      throw new ExpoSqliteOpenError('pragma', `${statement} 执行失败：${describeError(error)}`)
    }
  }

  const journalMode = await readPragma('PRAGMA journal_mode')
  if (typeof journalMode !== 'string' || journalMode.toLowerCase() !== expectedJournalMode) {
    await db.closeAsync().catch(() => undefined)
    throw new ExpoSqliteOpenError('verify', `journal_mode 读回 ${String(journalMode)}，期望 ${expectedJournalMode}`)
  }
  const foreignKeys = await readPragma('PRAGMA foreign_keys')
  if (typeof foreignKeys !== 'number' || foreignKeys !== 1) {
    throw new ExpoSqliteOpenError('verify', `foreign_keys 读回 ${String(foreignKeys)}，期望 1`)
  }
  const appliedVersion = await readPragma('PRAGMA user_version')
  if (appliedVersion !== target) {
    throw new ExpoSqliteOpenError('verify', `user_version 写后读回 ${String(appliedVersion)}，期望 ${target}`)
  }

  let closed = false
  /** 事务串行队列的队尾：真 SQLite 只有一个写者，同一连接上的两个事务不许交错。 */
  const writeQueue = createWriteQueue()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  /**
   * 把「事务 API 回调给的 `txn`」认成可用的执行面：**认不出就抛，绝不回退到 `db`**。
   *
   * 为什么必须显式校验而不是直接 `as`：句柄面上回调参数的类型是 `unknown`（各版本 / 替身未必同形），
   * 「拿不到就 `?? db`」看着最稳，实际是把 P0-05 那个假事务原样装回去 —— 静默、且只在回滚那一刻暴露。
   * 宁可整笔事务失败（调用方看到异常、可以选择不写库），也不留半次写入。
   */
  const asExecutor = (txn: unknown, how: string): SqlExecutor => {
    if (txn === null || typeof txn !== 'object') {
      throw new SqliteError(
        'state-transaction',
        `${how} 没有给出事务执行句柄（txn=${String(txn)}）：拒绝退回外层连接 —— 那样回滚撤不到事务内的写入`,
      )
    }
    const absent = REQUIRED_EXECUTOR_METHODS.filter(
      (name) => typeof (txn as unknown as Record<string, unknown>)[name] !== 'function',
    )
    if (absent.length > 0) {
      throw new SqliteError(
        'state-transaction',
        `${how} 的事务句柄缺少 ${absent.join(' / ')}：拒绝退回外层连接 —— 那样回滚撤不到事务内的写入`,
      )
    }
    return txn as SqlExecutor
  }

  /**
   * 语句**绑定在传入的 `executor` 上**（不再闭包外层 `db`）。
   *
   * 这是 P0-05 的修法核心：执行上下文是一个**参数**而不是「当时恰好可见的那个连接对象」。
   * 好处不只是正确 —— 事务外的语句句柄仍然绑 `db`，事务中在外面并发发起的语句不会被「当前事务」
   * 顺手接管（那会变成另一种串扰）。
   */
  const buildStatement = (executor: SqlExecutor, sql: string): SqliteStatement => {
    // expo-sqlite 的 `runAsync` / `getAllAsync` 内部就是「prepare → bind → step → finalize」，
    // 参数走绑定而不是拼串（注入防线在驱动这一层就成立）。这里不自己缓存语句句柄：
    // 端口上的 `SqliteStatement` 没有 finalize，缓存原生句柄等于把它泄露到 close()。
    const retryBusy = async <T>(op: () => Promise<T>): Promise<T> => {
      const delays = [12, 30, 70, 150]
      for (let attempt = 0; ; attempt += 1) {
        assertOpen()
        try {
          return await op()
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          const transientBusy = /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
          if (!transientBusy || closed || attempt >= delays.length) {
            throw error
          }
          await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]))
        }
      }
    }
    const select = async (params: SqlParams): Promise<SqlRow[]> => {
      const rows = await retryBusy(() => executor.getAllAsync(sql, ...params))
      return rows as SqlRow[]
    }
    const run = async (params: SqlParams = []): Promise<SqliteRunResult> => {
      const result = await retryBusy(() => executor.runAsync(sql, ...params))
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowId }
    }
    return {
      sql,
      run,
      all: async (params: SqlParams = []): Promise<SqlRow[]> => select(params),
      get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
        const rows = await select(params)
        return rows[0]
      },
    }
  }

  const execOn = async (executor: SqlExecutor, sql: string): Promise<void> => {
    assertOpen()
    await executor.execAsync(sql)
  }

  const prepareOn = async (executor: SqlExecutor, sql: string): Promise<SqliteStatement> => {
    assertOpen()
    return buildStatement(executor, sql)
  }

  /** 端口对外的非事务面：绑定 = 连接本身（**唯一**允许写死 `db` 的地方就是这里与打开阶段的 PRAGMA）。 */
  const exec = (sql: string): Promise<void> => execOn(db, sql)
  const prepare = (sql: string): Promise<SqliteStatement> => prepareOn(db, sql)

  /**
   * 在指定执行面上跑事务体：`scope` 的每个方法都绑定到 `executorInTx`，事务体**拿不到** `db`。
   *
   * 这是全文件**唯一**一处「切换执行上下文」的地方。旧实现没有这一层，`scope.exec` / `scope.prepare`
   * 直接闭包外层 `db`（P0-05 的错法：`await db.withExclusiveTransactionAsync(async () => { await task() })`
   * —— 回调参数 `txn` 根本没被接收），于是事务只存在于 API 的语义里，不存在于语句的去向里。
   */
  const withExecutor = async <T>(
    executorInTx: SqlExecutor,
    work: (scope: SqliteTransactionScope) => Promise<T>,
  ): Promise<T> =>
    work({
      exec: (sql: string) => execOn(executorInTx, sql),
      prepare: (sql: string) => prepareOn(executorInTx, sql),
    })

  const transaction = async <T>(work: (tx: SqliteTransactionScope) => Promise<T>, scheduling: { readonly priority?: WritePriority } = {}): Promise<T> => {
    assertOpen()
    const runWork = async (): Promise<T> => {
      /** 回调是否真的被执行过：事务 API 若「只调了一下就返回」，下面的检查会把它当失败而不是静默成功。 */
      let executed = false
      let value: T | undefined
      /** 事务体只经这条路径执行：执行面由事务 API 决定，调用方指定不了。 */
      const runIn = async (executorInTx: SqlExecutor): Promise<void> => {
        value = await withExecutor(executorInTx, work)
        executed = true
      }
      // Expo's exclusive API opens a second connection; it cannot see a private in-memory database.
      if (options.databaseName !== ':memory:' && typeof db.withExclusiveTransactionAsync === 'function') {
        // 排他（优先）：**回调给的 `txn` 才是本次事务的执行面**，所有语句必须走它。
        // 排他 = 事务期间本连接上的其他语句排队/进不来，能拿到独立的 `txn` 也正因此。
        await db.withExclusiveTransactionAsync(async (txn) => {
          await runIn(asExecutor(txn, 'withExclusiveTransactionAsync'))
        })
      } else if (typeof db.withTransactionAsync === 'function') {
        // 非排他（退路）：这个 API **不给 `txn`**，事务由连接本身持有（同一连接上 BEGIN…COMMIT），
        // 所以这里绑 `db` 是正确绑定，不是 P0-05 那个 bug —— 没有第二个对象可走。
        // 语义差在隔离：排他期间本连接上其他语句进不来；非排他期间它们可能插进事务中间，
        // 跟着一起被提交或回滚（所以拿到 `txn` 的实现一律走上面那条排他分支）。
        await db.withTransactionAsync(async () => {
          await runIn(db)
        })
      } else {
        throw new SqliteError(
          'sql-unsupported',
          'expo-sqlite 句柄没有真事务 API（withExclusiveTransactionAsync / withTransactionAsync 都缺），拒绝用直通写法冒充事务',
        )
      }
      if (!executed) {
        throw new SqliteError('state-transaction', '事务 API 没有执行回调就返回了：视为失败，不假定提交成功')
      }
      return value as T
    }

    const release = await writeQueue.acquire(scheduling.priority)
    try {
      return await runWork()
    } finally {
      release()
    }
  }

  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    await writeQueue.close()
    closed = true
    await db.closeAsync()
  }

  return { exec, prepare, transaction, close }
}
