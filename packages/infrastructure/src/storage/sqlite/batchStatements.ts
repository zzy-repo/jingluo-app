/**
 * SQLite 事务内句柄缓存与多行批量插入原语（零平台依赖）。
 *
 * 位于 `storage/sqlite/` 底层，供 `repository.ts`、`attachmentRepository.ts` 与
 * `migration/bridge/preparedStatements.ts` 单向共用，避免分层反向依赖与代码重复。
 */
import {
  isSqliteError,
  type SqlValue,
  type SqliteStatement,
  type SqliteTransactionScope,
} from './driver.js'

/** 一条 `IN (…)` 里最多绑多少个 `?`（落在最老 SQLite 默认值 999 的 1/4 处）。 */
export const SQL_BIND_BATCH_LIMIT = 256

/**
 * 多行 `INSERT ... VALUES (...), (...)` 的单句绑定参数上限与单句累计字符/字节预算。
 * 同时约束参数个数与单条 SQL 负载体积（<= 512 Ki 码元/字节，UTF-8 严格 < 1.5 MiB），
 * 防止超长消息或大块文本在单次 JSI/JNI 绑定中产生数十 MiB 峰值。
 */
export const SQL_MULTI_ROW_INSERT_PARAM_LIMIT = 4500
export const SQL_MULTI_ROW_INSERT_CHAR_BUDGET = 384 * 1024

const scopeStatementCaches = new WeakMap<object, Map<string, Promise<SqliteStatement>>>()

export const prepareCached = (
  scope: Pick<SqliteTransactionScope, 'prepare'>,
  sql: string,
): Promise<SqliteStatement> => {
  let cache = scopeStatementCaches.get(scope)
  if (cache === undefined) {
    cache = new Map()
    scopeStatementCaches.set(scope, cache)
  }
  const hit = cache.get(sql)
  if (hit !== undefined) {
    return hit
  }
  const pending = scope.prepare(sql).catch((error: unknown) => {
    cache?.delete(sql)
    throw error
  })
  cache.set(sql, pending)
  return pending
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
const lowVarLimitFallbackScopes = new WeakSet<object>()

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

const isTooManySqlVariablesError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error)
  return /too many SQL variables|variable number must be between/i.test(msg)
}

const estimateRowUnits = (row: readonly SqlValue[]): number => {
  let units = 0
  for (const val of row) {
    if (typeof val === 'string') {
      units += val.length
    } else if (val instanceof Uint8Array) {
      units += val.byteLength
    } else {
      units += 16
    }
  }
  return units
}

export const runMultiRowInsert = async (
  scope: Pick<SqliteTransactionScope, 'prepare'>,
  sqlPrefix: string,
  columnCount: number,
  rows: readonly (readonly SqlValue[])[],
  paramLimit: number = SQL_MULTI_ROW_INSERT_PARAM_LIMIT,
): Promise<void> => {
  if (rows.length === 0) {
    return
  }
  if (columnCount <= 0) {
    throw new Error(`runMultiRowInsert: columnCount 必须为正整数（收到 ${columnCount}）`)
  }
  const oneTuple = tuplePlaceholderOf(columnCount)
  const runSingleRows = async (subset: readonly (readonly SqlValue[])[]): Promise<void> => {
    const stmt = await prepareCached(scope, `${sqlPrefix} ${oneTuple}`)
    for (const row of subset) {
      await stmt.run(row)
    }
  }
  if (rows.length === 1 || singleRowFallbackScopes.has(scope)) {
    await runSingleRows(rows)
    return
  }
  const effectiveLimit = lowVarLimitFallbackScopes.has(scope)
    ? Math.min(paramLimit, SQL_BIND_BATCH_LIMIT)
    : paramLimit
  const maxRowsPerStmt = Math.max(1, Math.floor(effectiveLimit / columnCount))
  if (maxRowsPerStmt === 1) {
    await runSingleRows(rows)
    return
  }
  let offset = 0
  while (offset < rows.length) {
    let end = offset
    let accumulatedUnits = 0
    while (end < rows.length && end - offset < maxRowsPerStmt) {
      const rowUnits = estimateRowUnits(rows[end]!)
      if (end > offset && accumulatedUnits + rowUnits > SQL_MULTI_ROW_INSERT_CHAR_BUDGET) {
        break
      }
      accumulatedUnits += rowUnits
      end += 1
    }
    const chunk = rows.slice(offset, end)
    offset = end
    if (chunk.length === 1 || singleRowFallbackScopes.has(scope)) {
      await runSingleRows(chunk)
      continue
    }
    const placeholders = Array.from({ length: chunk.length }, () => oneTuple).join(', ')
    const flatParams: SqlValue[] = new Array(chunk.length * columnCount)
    let cursor = 0
    for (const row of chunk) {
      for (const value of row) {
        flatParams[cursor++] = value
      }
    }
    try {
      const stmt = await prepareCached(scope, `${sqlPrefix} ${placeholders}`)
      await stmt.run(flatParams)
    } catch (error) {
      if (isSqliteError(error, 'sql-unsupported')) {
        singleRowFallbackScopes.add(scope)
        await runSingleRows(chunk)
        continue
      }
      if (!lowVarLimitFallbackScopes.has(scope) && effectiveLimit > SQL_BIND_BATCH_LIMIT && isTooManySqlVariablesError(error)) {
        lowVarLimitFallbackScopes.add(scope)
        await runMultiRowInsert(scope, sqlPrefix, columnCount, chunk, SQL_BIND_BATCH_LIMIT)
        continue
      }
      throw error
    }
  }
}

/** 批量 IN (...) 查询的单句绑定上限（控制在 128 键以内，防止单次结果集超大撑爆 Android CursorWindow / JSI）。 */
export const SQL_LARGE_IN_PARAM_LIMIT = 128

export const queryRowsByInClause = async (
  scope: Pick<SqliteTransactionScope, 'prepare'>,
  sqlPrefix: string,
  keys: readonly string[],
  sqlSuffix = '',
): Promise<Record<string, SqlValue>[]> => {
  if (keys.length === 0) {
    return []
  }
  const limit = lowVarLimitFallbackScopes.has(scope) ? Math.min(SQL_BIND_BATCH_LIMIT, SQL_LARGE_IN_PARAM_LIMIT) : SQL_LARGE_IN_PARAM_LIMIT
  const rows: Record<string, SqlValue>[] = []
  for (let offset = 0; offset < keys.length; offset += limit) {
    const chunk = keys.slice(offset, offset + limit)
    const placeholders = chunk.map(() => '?').join(', ')
    try {
      const stmt = await prepareCached(scope, `${sqlPrefix} IN (${placeholders})${sqlSuffix}`)
      for (const row of await stmt.all(chunk)) {
        rows.push(row)
      }
    } catch (error) {
      if (!lowVarLimitFallbackScopes.has(scope) && limit > SQL_BIND_BATCH_LIMIT && isTooManySqlVariablesError(error)) {
        lowVarLimitFallbackScopes.add(scope)
        for (const sub of chunksOf(chunk, SQL_BIND_BATCH_LIMIT)) {
          const subPlaceholders = sub.map(() => '?').join(', ')
          const stmt = await prepareCached(scope, `${sqlPrefix} IN (${subPlaceholders})${sqlSuffix}`)
          for (const row of await stmt.all(sub)) {
            rows.push(row)
          }
        }
        continue
      }
      throw error
    }
  }
  return rows
}
