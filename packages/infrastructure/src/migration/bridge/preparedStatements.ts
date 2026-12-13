/**
 * E 线（导入提速）：**事务内的语句复用 + 批读 + 多行批量插入**。
 *
 * ## 为什么这是导入路径上最划算的一刀
 *
 * `targetApply` 原先每写一行就 `await scope.prepare(sql)` 再 `run(...)` —— 一次 prepare/run
 * 在真机上是 expo-sqlite 的异步桥调用（`prepare → bind → step → finalize`），不是本地函数调用。
 * 除了复用同一事务 scope 内的 `SqliteStatement` 句柄，对纯新行写入（`bridge_stg_rows`、`sessions`、
 * `messages`、`message_blocks`、`message_attachments`、`session_memory`）进一步合并成有界多行
 * `VALUES (?, …), (?, …)` 批量语句，可将几千次跨桥往返压缩为几十次。
 *
 * ## 为什么缓存的生命周期是「一个事务 scope」
 *
 * `SqliteTransactionScope.prepare` 造出来的句柄属于**那一条连接的那个事务**。跨事务缓存
 * 会在事务结束后继续持有句柄（真机上句柄可能已随 `COMMIT` 失效，或指向另一条新连接），
 * 所以这里**只**接受一个 `scope`、只活在这个 scope 的对象里，用完即随事务闭包一起被回收。
 *
 * 失败语义刻意保持「原样上抛」：prepare 失败与 run 失败都直接抛出，由事务整体回滚；
 * 唯一例外是内存替身 `memoryDriver` 的手写解析器只认单组 `VALUES (...)`（抛 `sql-unsupported`），
 * 遇到该特定错误码时自动在同一事务句柄上透明回退单行 `VALUES` 执行，真 SQLite 的约束/语法错误原样抛出。
 */
import {
  isSqliteError,
  type SqlParams,
  type SqlRow,
  type SqlValue,
  type SqliteRunResult,
  type SqliteStatement,
  type SqliteTransactionScope,
} from '../../storage/sqlite/driver.js'

/** 一条 `IN (…)` / `VALUES (…)` 里最多绑多少个 `?`（绑定变量个数上限，落在最老默认值 999 的 1/4 处）。 */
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

const singleRowFallbackScopes = new WeakSet<object>()

const tuplePlaceholderCache = new Map<number, string>()
const tuplePlaceholderOf = (columnCount: number): string => {
  const hit = tuplePlaceholderCache.get(columnCount)
  if (hit !== undefined) {
    return hit
  }
  const built = `(${Array.from({ length: columnCount }, () => '?').join(', ')})`
  tuplePlaceholderCache.set(columnCount, built)
  return built
}

/**
 * 有界多行 `INSERT ... VALUES (?, ...), (?, ...)` 批量写入。
 *
 * - `sqlPrefix` 形如 `'INSERT INTO messages (col1, col2) VALUES'`（不含末尾括号组）；
 * - 自动按 `Math.floor(SQL_BIND_BATCH_LIMIT / columnCount)` 控制单句绑定变量不超过 256；
 * - 若运行在不支持多组 `VALUES` 的 `memoryDriver` 上（抛 `sql-unsupported`），自动在当前 scope
 *   回落为逐行单组 `VALUES` 执行，真 SQLite（`expo-sqlite` / `node:sqlite` / `wa-sqlite`）直走批量通道。
 */
export const runMultiRowInsert = async (
  scope: Pick<SqliteTransactionScope, 'prepare'>,
  sqlPrefix: string,
  columnCount: number,
  rows: readonly (readonly SqlValue[])[],
): Promise<void> => {
  if (rows.length === 0) {
    return
  }
  if (columnCount <= 0) {
    throw new Error(`runMultiRowInsert: columnCount 必须为正整数（收到 ${columnCount}）`)
  }
  const oneTuple = tuplePlaceholderOf(columnCount)
  const runSingleRows = async (subset: readonly (readonly SqlValue[])[]): Promise<void> => {
    const stmt = await scope.prepare(`${sqlPrefix} ${oneTuple}`)
    for (const row of subset) {
      await stmt.run(row)
    }
  }
  if (rows.length === 1 || singleRowFallbackScopes.has(scope)) {
    await runSingleRows(rows)
    return
  }
  const maxRowsPerStmt = Math.max(1, Math.floor(SQL_BIND_BATCH_LIMIT / columnCount))
  if (maxRowsPerStmt === 1) {
    await runSingleRows(rows)
    return
  }
  for (let offset = 0; offset < rows.length; offset += maxRowsPerStmt) {
    const chunk = rows.slice(offset, offset + maxRowsPerStmt)
    if (chunk.length === 1 || singleRowFallbackScopes.has(scope)) {
      await runSingleRows(chunk)
      continue
    }
    const placeholders = Array.from({ length: chunk.length }, () => oneTuple).join(', ')
    const flatParams: SqlValue[] = []
    for (const row of chunk) {
      for (const value of row) {
        flatParams.push(value)
      }
    }
    try {
      const stmt = await scope.prepare(`${sqlPrefix} ${placeholders}`)
      await stmt.run(flatParams)
    } catch (error) {
      if (!isSqliteError(error, 'sql-unsupported')) {
        throw error
      }
      singleRowFallbackScopes.add(scope)
      await runSingleRows(chunk)
    }
  }
}

/**
 * 一次 `IN (?, ?, …)` 批读取回**已经存在的**那些 id。
 *
 * `sqlPrefix` 是「到 `IN` 关键字为止」的那一段（例如 `SELECT id FROM attachment_meta WHERE id IN `），
 * 本函数负责拼占位符、切批、收集结果。返回集合里没有的 id = 目标库没有这一行。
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