import type { SqliteDriverPort, SqliteTransactionScope } from './driver.js'

const indexTable = 'history_message_search_v1'
const dirtyTable = 'history_message_search_dirty_v1'
const keyTable = 'history_message_search_keys_v1'
const progressTable = 'history_message_search_build_v1'
const indexBatchSize = 64
const yieldToForeground = () => new Promise<void>((resolve) => setTimeout(resolve, 1))

const messageProjection = `SELECT k.rowid, m.session_id, m.id,
  CASE m.role WHEN 'user' THEN m.content ELSE coalesce((
    SELECT group_concat(text, '') FROM (
      SELECT json_extract(b.payload, '$.text') AS text
      FROM message_blocks b WHERE b.message_key = m.message_key AND b.kind = 'text'
      ORDER BY b.ordinal
    )
  ), '') END
  FROM messages m JOIN sessions s ON s.id = m.session_id JOIN ${keyTable} k ON k.message_key = m.message_key`

const writeIndex = `INSERT INTO ${indexTable}(rowid, session_id, message_id, body) ${messageProjection}`

const trigger = (table: string, event: string, rows: readonly string[], columns = '') => `
  CREATE TRIGGER ${dirtyTable}_${table}_${event} AFTER ${event}${columns} ON ${table} BEGIN
    ${rows.map((row) => `INSERT INTO ${dirtyTable}(message_key) VALUES (${row}.message_key)
      ON CONFLICT(message_key) DO NOTHING;`).join('\n')}
  END`

const schema = [
  `CREATE VIRTUAL TABLE ${indexTable} USING fts5(body, session_id UNINDEXED,
    message_id UNINDEXED, tokenize='trigram')`,
  `CREATE TABLE ${keyTable}(rowid INTEGER PRIMARY KEY, message_key TEXT NOT NULL UNIQUE)`,
  `CREATE TABLE ${dirtyTable}(message_key TEXT PRIMARY KEY NOT NULL)`,
  ...['messages', 'message_blocks'].flatMap((table) => [
    trigger(table, 'INSERT', ['new']),
    trigger(table, 'DELETE', ['old']),
    trigger(table, 'UPDATE', ['old', 'new'], table === 'messages'
      ? ' OF message_key, session_id, id, role, content'
      : ' OF message_key, ordinal, kind, payload'),
  ]),
  `CREATE TRIGGER ${dirtyTable}_sessions_delete BEFORE DELETE ON sessions BEGIN
    INSERT INTO ${dirtyTable}(message_key) SELECT message_key FROM messages WHERE session_id = old.id
    ON CONFLICT(message_key) DO NOTHING;
  END`,
  `CREATE TABLE ${progressTable}(id INTEGER PRIMARY KEY, cursor TEXT NOT NULL)`,
  `INSERT INTO ${progressTable}(id, cursor) VALUES (1, '')`,
]

export type IndexedHistoryMatch = {
  readonly sessionId: string
  readonly messageId: string | null
  readonly snippet: string
}

const unavailable = (error: unknown): boolean =>
  error instanceof Error && /no such (module: fts5|tokenizer: trigram)|表不存在：sqlite_master/i.test(error.message)

const refreshBatch = async (tx: SqliteTransactionScope): Promise<boolean> => {
  const dirty = await (await tx.prepare(`SELECT message_key FROM ${dirtyTable} ORDER BY message_key LIMIT ${indexBatchSize}`)).all()
  if (dirty.length === 0) return false
  const keys = dirty.map((row) => row.message_key)
  const bindings = keys.map(() => '?').join(', ')
  const filter = `message_key IN (${bindings})`
  const run = async (sql: string, params = keys) => (await tx.prepare(sql)).run(params)
  await run(`DELETE FROM ${indexTable} WHERE rowid IN (SELECT rowid FROM ${keyTable} WHERE ${filter})`)
  await run(`DELETE FROM ${keyTable} WHERE ${filter}`)
  await run(`INSERT INTO ${keyTable}(message_key) SELECT m.message_key FROM messages m
    JOIN sessions s ON s.id = m.session_id WHERE m.${filter}`)
  await run(`${writeIndex} WHERE m.${filter}`)
  await run(`DELETE FROM ${dirtyTable} WHERE ${filter}`)
  return true
}

const buildBatch = async (tx: SqliteTransactionScope): Promise<boolean> => {
  const progress = await (await tx.prepare(`SELECT cursor FROM ${progressTable} WHERE id = 1`)).get()
  if (typeof progress?.cursor !== 'string') return false
  const rows = await (await tx.prepare(`SELECT message_key FROM messages
    WHERE message_key > ? ORDER BY message_key LIMIT ${indexBatchSize}`)).all([progress.cursor])
  if (rows.length === 0) {
    await tx.exec(`DELETE FROM ${progressTable} WHERE id = 1`)
    return true
  }
  const end = rows[rows.length - 1].message_key
  await (await tx.prepare(`INSERT INTO ${dirtyTable}(message_key)
    SELECT message_key FROM messages WHERE message_key > ? AND message_key <= ?
    ON CONFLICT(message_key) DO NOTHING`)).run([progress.cursor, end])
  await (await tx.prepare(`UPDATE ${progressTable} SET cursor = ? WHERE id = 1`)).run([end])
  return true
}

/** Optional native index. Install on first search so unsupported hosts keep their existing search. */
export const createIndexedHistorySearch = (driver: SqliteDriverPort) => {
  let unsupported = false
  let schemaReady = false
  let backfillDone = false

  const ensureIndexReady = async (): Promise<boolean> => {
    if (schemaReady && backfillDone) return true
    const ready = await driver.transaction(async (tx) => {
      if (!schemaReady) {
        const installed = await (await tx.prepare('SELECT name FROM sqlite_master WHERE name = ?')).get([indexTable])
        if (installed === undefined) {
          for (const statement of schema) await tx.exec(statement)
          return false
        }
        schemaReady = true
      }
      if (await refreshBatch(tx)) return false
      if (!backfillDone) {
        const progress = await (await tx.prepare('SELECT name FROM sqlite_master WHERE name = ?')).get([progressTable])
        if (progress === undefined) {
          backfillDone = true
        } else if (await buildBatch(tx)) {
          return false
        } else {
          backfillDone = true
        }
      }
      return true
    }, { priority: 'background' })
    return ready
  }

  return async (query: string, limit = 50, offset = 0): Promise<readonly IndexedHistoryMatch[] | undefined> => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return []
    if (unsupported) return undefined
    try {
      while (!(await ensureIndexReady())) {
        await yieldToForeground()
      }
      // 索引就绪后若有新增脏队列先快速刷新，随后纯只读查询不再强占排他写事务，避免阻塞聊天落盘（P8）。
      for (;;) {
        const dirty = await (await driver.prepare(`SELECT 1 FROM ${dirtyTable} LIMIT 1`)).get()
        if (dirty === undefined) break
        const more = await driver.transaction((tx) => refreshBatch(tx), { priority: 'background' })
        if (!more) break
        await yieldToForeground()
      }
      const canMatch = Array.from(needle).length >= 3 && !needle.includes('\0')
      const where = canMatch ? `${indexTable} MATCH ?` : 'instr(lower(body), ?) > 0'
      const expression = canMatch ? `"${needle.replaceAll('"', '""')}"` : needle
      const rows = await (await driver.prepare(`WITH candidates AS (
        SELECT id AS session_id, NULL AS message_id, title AS body, 0 AS priority
        FROM sessions WHERE instr(lower(title), ?) > 0
        UNION ALL
        SELECT session_id, message_id, body, 1 FROM ${indexTable} WHERE ${where}
      ), best AS (
        SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY priority, message_id) AS choice
        FROM candidates
      )
      SELECT s.id AS session_id, best.message_id, best.body FROM best
      JOIN sessions s ON s.id = best.session_id WHERE choice = 1
      ORDER BY coalesce(s.pinned_at, 0) DESC, s.updated_at DESC, s.id LIMIT ? OFFSET ?`)).all([
        needle, expression, limit, offset,
      ])
      return rows.flatMap((row) => {
        if (typeof row.session_id !== 'string' || typeof row.body !== 'string') return []
        const index = Math.max(0, row.body.toLowerCase().indexOf(needle))
        const start = Math.max(0, index - 32)
        const end = index + needle.length + 48
        return [{
          sessionId: row.session_id,
          messageId: typeof row.message_id === 'string' ? row.message_id : null,
          snippet: `${start > 0 ? '…' : ''}${row.body.slice(start, end)}${end < row.body.length ? '…' : ''}`,
        }]
      })
    } catch (error) {
      if (!unavailable(error)) throw error
      unsupported = true
      return undefined
    }
  }
}
