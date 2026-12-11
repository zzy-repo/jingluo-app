// 把 node:sqlite（真 SQLite，Node ≥ 22.5）适配成 SqliteDriverPort，供「需要真 SQLite 语义」的用例使用
// （内存替身不支持 ALTER / PRAGMA table_info / ON CONFLICT，覆盖不到老库升级与 KV upsert）。
//
// 这只是测试辅助：不含任何仓储逻辑，事务就是 BEGIN / COMMIT / ROLLBACK。
import { DatabaseSync } from 'node:sqlite'

const toRow = (row) => {
  if (row === undefined) return undefined
  const out = {}
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === 'bigint' ? Number(value) : value
  }
  return out
}

export const createNodeSqliteDriver = (database = new DatabaseSync(':memory:')) => {
  const db = database
  const prepare = async (sql) => {
    const stmt = db.prepare(sql)
    return {
      sql,
      run: async (params = []) => {
        const r = stmt.run(...params)
        return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) }
      },
      all: async (params = []) => stmt.all(...params).map(toRow),
      get: async (params = []) => toRow(stmt.get(...params)),
    }
  }
  const driver = {
    db,
    exec: async (sql) => {
      db.exec(sql)
    },
    prepare,
    transaction: async (work) => {
      db.exec('BEGIN')
      try {
        const value = await work({ exec: driver.exec, prepare })
        db.exec('COMMIT')
        return value
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close: async () => {
      db.close()
    },
  }
  return driver
}
