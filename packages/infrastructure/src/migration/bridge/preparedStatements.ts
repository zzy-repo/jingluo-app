/**
 * E 线（导入提速）：**事务内的语句复用 + 批读**。
 *
 * ## 为什么这是导入路径上最划算的一刀
 *
 * `targetApply` 原先每写一行就 `await scope.prepare(sql)` 再 `run(...)` —— 一次 prepare
 * 是一次**驱动往返**（真机上是 expo-sqlite / op-sqlite 的异步桥调用，不是本地函数调用）。
 * 一次导入里「同一句 SQL」会被重复 prepare 成百上千次（`DELETE FROM message_blocks WHERE message_key = ?`
 * 每条消息一次、`INSERT INTO message_blocks …` 每个块一次），而 SQL 文本与参数语义完全没变。
 * 把「每行 prepare + run」换成「每个**不同的 SQL 文本** prepare 一次 + 多次 run」，
 * 语句执行次数不变、prepare 次数从 `O(行数)` 降到 `O(不同 SQL 的条数)`。
 *
 * ## 为什么缓存的生命周期是「一个事务 scope」
 *
 * `SqliteTransactionScope.prepare` 造出来的句柄属于**那一条连接的那个事务**。跨事务缓存
 * 会在事务结束后继续持有句柄（真机上句柄可能已随 `COMMIT` 失效，或指向另一条新连接），
 * 那是「偶发 `driver-closed` / 写到上一条连接」这类最难查的故障。所以这里**只**接受一个
 * `scope`、只活在这个 scope 的对象里，用完即随事务闭包一起被回收。
 *
 * 失败语义刻意保持「原样上抛」：prepare 失败（语法/不支持）与 run 失败都直接抛出，
 * 由事务整体回滚；本模块**不**捕获、不降级、不返回空结果。
 *
 * ## 批读的上限为什么是 256
 *
 * `IN (?, ?, …)` 的 `?` 个数是**绑定变量个数**，不是「一批多少条业务数据」。SQLITE_MAX_VARIABLE_NUMBER
 * 在 3.32 之前的默认值是 **999**（之后是 32766），而真机上的 SQLite 版本跟着系统 / 打包走，
 * 没有可依赖的下界。256 落在最老默认值的四分之一处，留足余量；它与 `storage/sqlite/repository.ts`
 * 的 `loadByKeys`、`sqliteBatching.ts`（D 线的探测批量）取的是同一个口径 —— 三个地方数一样，
 * 才不会出现「仓储敢绑 256、这里只敢绑 200」这种两套标准。
 */
import type {
  SqlParams,
  SqlRow,
  SqliteRunResult,
  SqliteStatement,
  SqliteTransactionScope,
} from '../../storage/sqlite/driver.js'

/** 一条 `IN (…)` / `VALUES (…)` 里最多绑多少个 `?`（绑定变量个数上限，理由见文件头）。 */
export const SQL_BIND_BATCH_LIMIT = 256

/** 只要求 `prepare` 的协作者（`repository.ts` 的 `writeFileObjectRow` 就吃这个形状）。 */
export type SqlPreparerPort = {
  prepare(sql: string): Promise<SqliteStatement>
}

/**
 * 一个事务 scope 上的执行面：同一句 SQL 只 prepare 一次，其余方法直接在该句柄上执行。
 *
 * `preparer` 是给**别人的**函数用的同一个执行面（它们自己的实现里写着 `await scope.prepare(...)`），
 * 传它进去等于把这份复用借给它们，而不需要改它们的代码。
 */
export type ScopeStatements = {
  readonly preparer: SqlPreparerPort
  prepare(sql: string): Promise<SqliteStatement>
  run(sql: string, params?: SqlParams): Promise<SqliteRunResult>
  all(sql: string, params?: SqlParams): Promise<SqlRow[]>
  get(sql: string, params?: SqlParams): Promise<SqlRow | undefined>
}

export const createScopeStatements = (scope: Pick<SqliteTransactionScope, 'prepare'>): ScopeStatements => {
  /**
   * 缓存的是 **Promise** 而不是句柄：同一句 SQL 的两次 prepare 并发发起时（`await` 之前）
   * 只有一个真的发出去，第二个复用同一个 Promise。缓存解析失败（语法错）的 Promise 也是刻意的：
   * 那意味着整笔事务当场失败，没有「换个参数重试同一句坏 SQL」的路径。
   */
  const cache = new Map<string, Promise<SqliteStatement>>()
  const prepare = (sql: string): Promise<SqliteStatement> => {
    const hit = cache.get(sql)
    if (hit !== undefined) {
      return hit
    }
    const pending = scope.prepare(sql)
    cache.set(sql, pending)
    return pending
  }

  const preparer: SqlPreparerPort = { prepare }
  return {
    preparer,
    prepare,
    run: async (sql, params = []) => (await prepare(sql)).run(params),
    all: async (sql, params = []) => (await prepare(sql)).all(params),
    get: async (sql, params = []) => (await prepare(sql)).get(params),
  }
}

/** 按固定大小切片（保序）。 */
export const chunksOf = <T>(items: readonly T[], size: number): readonly (readonly T[])[] => {
  if (size <= 0) {
    throw new Error(`切片大小必须是正数（收到 ${size}）`)
  }
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size))
  }
  return out
}

/**
 * 一次 `IN (?, ?, …)` 批读取回**已经存在的**那些 id。
 *
 * `sqlPrefix` 是「到 `IN` 关键字为止」的那一段（例如 `SELECT id FROM attachment_meta WHERE id IN `），
 * 本函数负责拼占位符、切批、收集结果。返回集合里没有的 id = 目标库没有这一行。
 *
 * 为什么要一个函数而不是三处各写一遍：`IN` 的占位符拼法写错就是「静默读不到」——
 * 判定会退化成「全部当成新插入」，同 id 的两份不同内容互相覆盖。拼接只有一份才不会漂。
 */
export const selectExistingIds = async (
  statements: Pick<ScopeStatements, 'all'>,
  sqlPrefix: string,
  column: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> => {
  const found = new Set<string>()
  for (const chunk of chunksOf(ids, SQL_BIND_BATCH_LIMIT)) {
    if (chunk.length === 0) {
      continue
    }
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await statements.all(`${sqlPrefix}(${placeholders})`, chunk)
    for (const row of rows) {
      const value = row[column]
      if (typeof value === 'string' && value.length > 0) {
        found.add(value)
      }
    }
  }
  return found
}