/**
 * E 线（导入提速）：**事务内的语句复用 + 批读 + 多行批量插入**。
 */
import type {
  SqlParams,
  SqlRow,
  SqliteRunResult,
  SqliteStatement,
  SqliteTransactionScope,
} from '../../storage/sqlite/driver.js'
import {
  chunksOf,
  prepareCached,
  runMultiRowInsert,
  SQL_BIND_BATCH_LIMIT,
  SQL_MULTI_ROW_INSERT_PARAM_LIMIT,
} from '../../storage/sqlite/batchStatements.js'

export {
  chunksOf,
  prepareCached,
  runMultiRowInsert,
  SQL_BIND_BATCH_LIMIT,
  SQL_MULTI_ROW_INSERT_PARAM_LIMIT,
}

/** 只要求 `prepare` 的协作者（`repository.ts` 的 `writeFileObjectRow` 就吃这个形状）。 */
export type SqlPreparerPort = {
  prepare(sql: string): Promise<SqliteStatement>
}

export type ScopeStatements = {
  readonly preparer: SqlPreparerPort
  prepare(sql: string): Promise<SqliteStatement>
  run(sql: string, params?: SqlParams): Promise<SqliteRunResult>
  all(sql: string, params?: SqlParams): Promise<SqlRow[]>
  get(sql: string, params?: SqlParams): Promise<SqlRow | undefined>
}

export const createScopeStatements = (scope: Pick<SqliteTransactionScope, 'prepare'>): ScopeStatements => {
  const prepare = (sql: string): Promise<SqliteStatement> => prepareCached(scope, sql)
  const preparer: SqlPreparerPort = { prepare }
  return {
    preparer,
    prepare,
    run: async (sql, params = []) => (await prepare(sql)).run(params),
    all: async (sql, params = []) => (await prepare(sql)).all(params),
    get: async (sql, params = []) => (await prepare(sql)).get(params),
  }
}

/**
 * 一次 `IN (?, ?, …)` 批读取回**已经存在的**那些 id。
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