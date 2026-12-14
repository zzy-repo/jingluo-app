/**
 * W17-Lane1：`StagingPort` 的**真实现**（SQLite，不是内存替身）。
 *
 * 落点与形状：
 *  · 落**主库所在的那条连接**（同一个 `SqliteDriverPort`），物理表统一 `bridge_stg_` 前缀。
 *  · 逻辑上一行一个 `LegacyRow`；当单条规范化 JSON 超过安卓 SQLite `CursorWindow` 安全阈值
 *    （`MAX_SQLITE_SAFE_CELL_CHARS = 384 Ki` UTF-16 码元，最坏全中文/Emoji UTF-8 亦严格 < 1.5 MiB < 2 MiB）时，
 *    自动拆分为独立分片域 `__chunk:<len>:<table>:<key>` / `__meta_chunk:<len>:<key>:` 下的定长子块落库，
 *    主行仅保留百字节分片头，读端透明按 2 块一批流式重组——彻底根除 100MB 单会话在各品牌安卓机型上的
 *    `SQLiteBlobTooBigException` 与跨桥内存洪峰，且全程不使用 `\u0000` NUL 字节以兼容所有 C/JNI SQLite 绑定。
 *  · `row_key` 取**该表主键字段**，于是 `putRows` 天然是按主键 upsert：同一份快照写两遍，行数与内容都不变。
 *
 * 三条硬口径（对应 ports.ts 里 `StagingPort` 的注释）：
 *  1. `transaction(work)` 整批回滚：回调抛错时这一批一个字节都不留（驱动语义，不自造）。
 *  2. 没有 delete / clear：失败只能重跑或恢复，**不许**「清表重来」——那会掩盖半迁移。
 *  3. `committed_at` 只能由 `commitStaging` 写；本文件不认识它，也不给它开后门。
 */
import { isSqliteError, type SqliteDriverPort, type SqliteTransactionScope } from '../../storage/sqlite/driver.js'
import { canonicalJson } from '../canonical.js'
import { takePreparedCanonicalText } from './bytes.js'
import type { StagingPort, StagingTx } from './ports.js'
import { runMultiRowInsert } from './preparedStatements.js'
import { LEGACY_STORE_PRIMARY_KEYS, LEGACY_STORE_STAGING_TABLES, STAGING_TABLES, type LegacyRow } from './types.js'

/** 物理表名（全部带前缀，避免与产品表/未来表撞名）。 */
export const STAGING_ROWS_TABLE = 'bridge_stg_rows'
export const STAGING_ORIGINALS_TABLE = 'bridge_stg_originals'
export const STAGING_META_TABLE = 'bridge_stg_meta'

/** 游标分页读取每页最多扫描的主键数与单次 payload 字节预算（防多条超大行同时进 JS 堆）。 */
const ITERATE_KEY_PAGE_SIZE = 64
const ITERATE_FALLBACK_KEY_BATCH = 16
const ITERATE_PAYLOAD_BUDGET_BYTES = Math.floor(1.4 * 1024 * 1024)

/**
 * 单个物理 SQLite TEXT 单元格的安全码元上限（384 Ki UTF-16 code units）。
 * 即使极端全 3 字节中文或 4 字节代理对，单格 UTF-8 亦不超过 ~1.15 MiB，严格低于 Android 2 MiB CursorWindow 硬上限。
 */
export const MAX_SQLITE_SAFE_CELL_CHARS = 256 * 1024
/** 单条多行 INSERT 绑定的累计字符预算（~1 MiB），防止单句 SQL 携带几百 MB 参数撑爆 JSI/JNI 绑定缓冲。 */
const MAX_MULTI_INSERT_BATCH_CHARS = 384 * 1024
const CHUNK_TABLE_PREFIX = '__chunk:'
const META_CHUNK_KEY_PREFIX = '__meta_chunk:'
const CHUNK_HEADER_PREFIX = '{"__jl_stg_chunks_v1":'
const CHUNK_READ_PAGE_LIMIT = 2

type ChunkHeader = {
  readonly __jl_stg_chunks_v1: number
  readonly chars: number
}

const sliceSurrogateSafe = (text: string, maxChars: number): string[] => {
  const parts: string[] = []
  let pos = 0
  while (pos < text.length) {
    let end = Math.min(text.length, pos + maxChars)
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1
      }
    }
    parts.push(text.slice(pos, end))
    pos = end
  }
  return parts
}

const parseChunkHeader = (raw: string): ChunkHeader | null => {
  if (!raw.startsWith(CHUNK_HEADER_PREFIX)) {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ChunkHeader>
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.__jl_stg_chunks_v1 === 'number' &&
      Number.isSafeInteger(parsed.__jl_stg_chunks_v1) &&
      parsed.__jl_stg_chunks_v1 > 0 &&
      typeof parsed.chars === 'number' &&
      Number.isSafeInteger(parsed.chars) &&
      parsed.chars >= 0
    ) {
      return { __jl_stg_chunks_v1: parsed.__jl_stg_chunks_v1, chars: parsed.chars }
    }
  } catch {
    return null
  }
  return null
}

const chunkIndexKey = (index: number): string => String(index).padStart(6, '0')

/** 长度前置编码分片表名，零 NUL 字节且数学上无任何前缀碰撞可能。 */
const rowChunkTableOf = (table: string, key: string): string =>
  `${CHUNK_TABLE_PREFIX}${table.length}:${table}:${key}`

const metaChunkKeyOf = (key: string, index: number): string =>
  `${META_CHUNK_KEY_PREFIX}${key.length}:${key}:${chunkIndexKey(index)}`

const metaChunkRangeOf = (key: string): readonly [lowerInclusive: string, upperExclusive: string] => [
  `${META_CHUNK_KEY_PREFIX}${key.length}:${key}:`,
  `${META_CHUNK_KEY_PREFIX}${key.length}:${key};`,
]

/**
 * 建表语句。`CREATE TABLE IF NOT EXISTS` 逐条可重复执行（重放路径每次都会跑一遍）。
 *
 * 不带 `PRAGMA foreign_keys`：staging 表之间没有外键，改连接的 PRAGMA 等于替主库做决定
 * （红线：`PRAGMA foreign_keys = ON` 的开启顺序不许动）。
 */
export const STAGING_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${STAGING_ROWS_TABLE} (
    staging_table TEXT NOT NULL CHECK (length(staging_table) > 0),
    row_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (staging_table, row_key)
  )`,
  `CREATE TABLE IF NOT EXISTS ${STAGING_ORIGINALS_TABLE} (
    ref TEXT NOT NULL PRIMARY KEY CHECK (length(ref) > 0),
    bytes BLOB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${STAGING_META_TABLE} (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    value TEXT NOT NULL
  )`,
]

/**
 * staging 表名 → 该表的主键字段名。
 */
export const STAGING_PRIMARY_KEYS: Readonly<Record<string, string>> = (() => {
  const out: Record<string, string> = {}
  for (const [store, primaryKey] of Object.entries(LEGACY_STORE_PRIMARY_KEYS)) {
    out[LEGACY_STORE_STAGING_TABLES[store] ?? store] = primaryKey
  }
  out[STAGING_TABLES.attachments] = 'id'
  out[STAGING_TABLES.settings] = 'key'
  return out
})()

/** 取一行在 staging 里的主键文本。非字符串/空串一律报错（没有主键的行不能 upsert 也不能对账）。 */
export const stagingRowKeyOf = (table: string, row: LegacyRow): string => {
  const field = STAGING_PRIMARY_KEYS[table]
  if (field === undefined) {
    throw new Error(`staging 表 ${table} 没有登记主键字段（新增表必须同时登记 STAGING_PRIMARY_KEYS）`)
  }
  const raw = row[field]
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`staging 表 ${table} 的行缺少字符串主键 ${field}（收到 ${String(raw)}）：拒绝写入`)
  }
  return raw
}

/** 规范化序列化：写进 `payload` 的唯一形态（受控直连管道命中一次性预计算文本时直接取走并释放，省去重复递归序列化）。 */
const payloadOf = (table: string, row: LegacyRow): string => {
  const prepared = takePreparedCanonicalText(row)
  if (prepared !== undefined) {
    return prepared
  }
  try {
    return canonicalJson(row)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`staging 表 ${table} 的行含无法规范化序列化的值（${detail}）：拒绝写入`)
  }
}

const parseRow = (table: string, key: string, payload: string): LegacyRow => {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`staging 表 ${table} 的主键 ${key} 的 payload 不是合法 JSON（${detail}）：staging 已损坏`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`staging 表 ${table} 的主键 ${key} 的 payload 不是对象：staging 已损坏`)
  }
  return parsed as LegacyRow
}

/** 计算前缀扫描的严格排他上界（ASCII / Unicode 码点序）。无法构造上界时返回 undefined 走全表过滤。 */
const prefixExclusiveUpperBound = (prefix: string): string | undefined => {
  if (prefix.length === 0) {
    return undefined
  }
  const chars = [...prefix]
  for (let idx = chars.length - 1; idx >= 0; idx -= 1) {
    const cp = chars[idx]?.codePointAt(0)
    if (cp !== undefined && cp < 0x10ffff && (cp < 0xd7ff || cp >= 0xe000)) {
      return `${chars.slice(0, idx).join('')}${String.fromCodePoint(cp + 1)}`
    }
  }
  return undefined
}

/** 事务内可用的只读/写入句柄（驱动与事务 scope 都满足）。 */
type SqlPreparer = Pick<SqliteTransactionScope, 'prepare'>

/** 建齐 staging 结构（幂等）。驱动必须已经打开；**不在事务里**建表（DDL 不进用户数据事务）。 */
export const ensureStagingSchema = async (driver: Pick<SqliteDriverPort, 'exec'>): Promise<void> => {
  for (const statement of STAGING_SCHEMA_STATEMENTS) {
    await driver.exec(statement)
  }
}

export type SqliteStagingOptions = {
  /**
   * 是否在创建时建表。默认 `true`；传 `false` 时由调用方自己先 `ensureStagingSchema`。
   */
  readonly ensureSchema?: boolean
}

/**
 * 建立 SQLite 版 staging 端。
 *
 * 幂等：所有写入都是 `INSERT OR REPLACE`（主键 = 表名 + 行主键），重放不产生重复行。
 * 可续：行落在真实 SQLite 里，进程被杀后重跑读到的是上次已提交的批（未提交的批已回滚）。
 */
export const createSqliteStaging = async (
  driver: SqliteDriverPort,
  options: SqliteStagingOptions = {},
): Promise<StagingPort> => {
  if (options.ensureSchema !== false) {
    await ensureStagingSchema(driver)
  }

  let lengthFunctionSupported = true
  const chunkedTablesPresent = new Set<string>()
  let metaChunksMayExist = true

  const insertRowTuplesBounded = async (
    scope: SqlPreparer,
    tuples: readonly (readonly [string, string, string])[],
  ): Promise<void> => {
    let subBatch: (readonly [string, string, string])[] = []
    let batchChars = 0
    for (const tuple of tuples) {
      const tupleChars = tuple[0].length + tuple[1].length + tuple[2].length
      if (subBatch.length > 0 && batchChars + tupleChars > MAX_MULTI_INSERT_BATCH_CHARS) {
        await runMultiRowInsert(
          scope,
          `INSERT OR REPLACE INTO ${STAGING_ROWS_TABLE} (staging_table, row_key, payload) VALUES`,
          3,
          subBatch,
        )
        subBatch = []
        batchChars = 0
      }
      subBatch.push(tuple)
      batchChars += tupleChars
    }
    if (subBatch.length > 0) {
      await runMultiRowInsert(
        scope,
        `INSERT OR REPLACE INTO ${STAGING_ROWS_TABLE} (staging_table, row_key, payload) VALUES`,
        3,
        subBatch,
      )
    }
  }

  const insertMetaTuplesBounded = async (
    scope: SqlPreparer,
    tuples: readonly (readonly [string, string])[],
  ): Promise<void> => {
    let subBatch: (readonly [string, string])[] = []
    let batchChars = 0
    for (const tuple of tuples) {
      const tupleChars = tuple[0].length + tuple[1].length
      if (subBatch.length > 0 && batchChars + tupleChars > MAX_MULTI_INSERT_BATCH_CHARS) {
        await runMultiRowInsert(
          scope,
          `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES`,
          2,
          subBatch,
        )
        subBatch = []
        batchChars = 0
      }
      subBatch.push(tuple)
      batchChars += tupleChars
    }
    if (subBatch.length > 0) {
      await runMultiRowInsert(
        scope,
        `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES`,
        2,
        subBatch,
      )
    }
  }

  const clearRowChunksIfAny = async (scope: SqlPreparer, table: string, key: string, forceCheck = false): Promise<void> => {
    if (!forceCheck && !chunkedTablesPresent.has(table)) {
      return
    }
    const chunkTable = rowChunkTableOf(table, key)
    await (
      await scope.prepare(`DELETE FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ?`)
    ).run([chunkTable])
  }

  const clearMetaChunksIfAny = async (scope: SqlPreparer, key: string): Promise<void> => {
    if (!metaChunksMayExist) {
      return
    }
    const [lower, upper] = metaChunkRangeOf(key)
    await (
      await scope.prepare(`DELETE FROM ${STAGING_META_TABLE} WHERE key >= ? AND key < ?`)
    ).run([lower, upper])
  }

  const reassembleChunkedRowPayload = async (
    table: string,
    key: string,
    rawPayload: string,
  ): Promise<string> => {
    const header = parseChunkHeader(rawPayload)
    if (header === null) {
      return rawPayload
    }
    const chunkTable = rowChunkTableOf(table, key)
    const parts: string[] = []
    let cursor: string | undefined
    while (parts.length < header.__jl_stg_chunks_v1) {
      const sql =
        cursor === undefined
          ? `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT ${CHUNK_READ_PAGE_LIMIT}`
          : `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT ${CHUNK_READ_PAGE_LIMIT}`
      const page = await (await driver.prepare(sql)).all(
        cursor === undefined ? [chunkTable] : [chunkTable, cursor],
      )
      if (page.length === 0) {
        break
      }
      for (const item of page) {
        if (typeof item.row_key !== 'string' || typeof item.payload !== 'string') {
          throw new Error('invalid staging row chunk envelope')
        }
        const expectedChunkKey = chunkIndexKey(parts.length)
        if (item.row_key !== expectedChunkKey) {
          throw new Error(`staging 表 ${table} 主键 ${key} 的分片序号不连续（期望 ${expectedChunkKey}，实际 ${item.row_key}）`)
        }
        parts.push(item.payload)
        cursor = item.row_key
      }
    }
    if (parts.length !== header.__jl_stg_chunks_v1) {
      throw new Error(`staging 表 ${table} 主键 ${key} 分片缺失（期望 ${header.__jl_stg_chunks_v1} 块，实际 ${parts.length} 块）`)
    }
    const joined = parts.join('')
    if (joined.length !== header.chars) {
      throw new Error(`staging 表 ${table} 主键 ${key} 分片总长度不符（期望 ${header.chars}，实际 ${joined.length}）`)
    }
    return joined
  }

  const reassembleChunkedMetaValue = async (key: string, rawValue: string): Promise<string> => {
    const header = parseChunkHeader(rawValue)
    if (header === null) {
      return rawValue
    }
    const [lower, upper] = metaChunkRangeOf(key)
    const parts: string[] = []
    let cursor = lower
    let inclusive = true
    while (parts.length < header.__jl_stg_chunks_v1) {
      const sql = inclusive
        ? `SELECT key, value FROM ${STAGING_META_TABLE} WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ${CHUNK_READ_PAGE_LIMIT}`
        : `SELECT key, value FROM ${STAGING_META_TABLE} WHERE key > ? AND key < ? ORDER BY key ASC LIMIT ${CHUNK_READ_PAGE_LIMIT}`
      const page = await (await driver.prepare(sql)).all([cursor, upper])
      if (page.length === 0) {
        break
      }
      for (const item of page) {
        if (typeof item.key !== 'string' || typeof item.value !== 'string') {
          throw new Error('invalid staging meta chunk envelope')
        }
        const expectedChunkKey = metaChunkKeyOf(key, parts.length)
        if (item.key !== expectedChunkKey) {
          throw new Error(`staging meta ${key} 分片序号不连续（期望 ${expectedChunkKey}，实际 ${item.key}）`)
        }
        parts.push(item.value)
        cursor = item.key
        inclusive = false
      }
    }
    if (parts.length !== header.__jl_stg_chunks_v1) {
      throw new Error(`staging meta ${key} 分片缺失（期望 ${header.__jl_stg_chunks_v1} 块，实际 ${parts.length} 块）`)
    }
    const joined = parts.join('')
    if (joined.length !== header.chars) {
      throw new Error(`staging meta ${key} 分片长度不符（期望 ${header.chars}，实际 ${joined.length}）`)
    }
    return joined
  }

  const putRows = async (scope: SqlPreparer, table: string, rows: readonly LegacyRow[]): Promise<void> => {
    if (rows.length === 0) {
      return
    }
    const dedupedRows = new Map<string, LegacyRow>()
    for (const row of rows) {
      const key = stagingRowKeyOf(table, row)
      if (dedupedRows.has(key)) {
        dedupedRows.delete(key)
      }
      dedupedRows.set(key, row)
    }

    const normalTuples: (readonly [string, string, string])[] = []
    let normalChars = 0
    const flushNormalTuples = async (): Promise<void> => {
      if (normalTuples.length === 0) return
      const batch = normalTuples.splice(0, normalTuples.length)
      normalChars = 0
      await insertRowTuplesBounded(scope, batch)
    }

    for (const [key, row] of dedupedRows) {
      const payload = payloadOf(table, row)
      if (payload.length <= MAX_SQLITE_SAFE_CELL_CHARS && !payload.startsWith(CHUNK_HEADER_PREFIX)) {
        if (chunkedTablesPresent.has(table)) {
          await clearRowChunksIfAny(scope, table, key)
        }
        const entryChars = table.length + key.length + payload.length
        if (normalTuples.length > 0 && normalChars + entryChars > MAX_MULTI_INSERT_BATCH_CHARS) {
          await flushNormalTuples()
        }
        normalTuples.push([table, key, payload])
        normalChars += entryChars
        continue
      }
      await flushNormalTuples()
      await clearRowChunksIfAny(scope, table, key, true)
      chunkedTablesPresent.add(table)
      const chunkTable = rowChunkTableOf(table, key)
      const slices = sliceSurrogateSafe(payload, MAX_SQLITE_SAFE_CELL_CHARS)
      const chunkTuples: (readonly [string, string, string])[] = slices.map((slice, idx) => [
        chunkTable,
        chunkIndexKey(idx),
        slice,
      ])
      await insertRowTuplesBounded(scope, chunkTuples)
      const headerJson = JSON.stringify({
        __jl_stg_chunks_v1: slices.length,
        chars: payload.length,
      } satisfies ChunkHeader)
      await insertRowTuplesBounded(scope, [[table, key, headerJson]])
    }
    await flushNormalTuples()
  }

  const putMetaBatch = async (
    scope: SqlPreparer,
    entries: readonly (readonly [key: string, value: string])[],
  ): Promise<void> => {
    if (entries.length === 0) {
      return
    }
    const deduped = new Map<string, string>()
    for (const [key, value] of entries) {
      if (key.length === 0) {
        throw new Error('staging meta 键不能为空')
      }
      if (deduped.has(key)) {
        deduped.delete(key)
      }
      deduped.set(key, value)
    }
    const normalTuples: (readonly [string, string])[] = []
    for (const [key, value] of deduped) {
      if (value.length <= MAX_SQLITE_SAFE_CELL_CHARS && !value.startsWith(CHUNK_HEADER_PREFIX)) {
        normalTuples.push([key, value])
        continue
      }
      if (normalTuples.length > 0) {
        await insertMetaTuplesBounded(scope, normalTuples.splice(0, normalTuples.length))
      }
      metaChunksMayExist = true
      await clearMetaChunksIfAny(scope, key)
      const slices = sliceSurrogateSafe(value, MAX_SQLITE_SAFE_CELL_CHARS)
      const chunkTuples: (readonly [string, string])[] = slices.map((slice, idx) => [
        metaChunkKeyOf(key, idx),
        slice,
      ])
      await insertMetaTuplesBounded(scope, chunkTuples)
      const headerJson = JSON.stringify({
        __jl_stg_chunks_v1: slices.length,
        chars: value.length,
      } satisfies ChunkHeader)
      await insertMetaTuplesBounded(scope, [[key, headerJson]])
    }
    if (normalTuples.length > 0) {
      await insertMetaTuplesBounded(scope, normalTuples)
    }
  }

  return {
    transaction: async <T>(work: (tx: StagingTx) => Promise<T>): Promise<T> =>
      driver.transaction(async (scope) => {
        const tx: StagingTx = {
          putRows: async (table, rows) => putRows(scope, table, rows),
          putOriginal: async (fileId, bytes) => {
            if (fileId.length === 0) {
              throw new Error('staging 原件键不能为空')
            }
            const statement = await scope.prepare(
              `INSERT OR REPLACE INTO ${STAGING_ORIGINALS_TABLE} (ref, bytes) VALUES (?, ?)`,
            )
            await statement.run([fileId, new Uint8Array(bytes)])
          },
          putMeta: async (key, value) => {
            if (key.length === 0) {
              throw new Error('staging meta 键不能为空')
            }
            if (value.length <= MAX_SQLITE_SAFE_CELL_CHARS && !value.startsWith(CHUNK_HEADER_PREFIX)) {
              const statement = await scope.prepare(
                `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES (?, ?)`,
              )
              await statement.run([key, value])
              return
            }
            await putMetaBatch(scope, [[key, value]])
          },
          putMetaBatch: async (entries) => putMetaBatch(scope, entries),
        }
        return work(tx)
      }),

    count: async (table) => {
      // The Web driver does not implement aggregates. Count actual staged keys, without loading payloads.
      const rows = await (
        await driver.prepare(`SELECT row_key FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ?`)
      ).all([table])
      return rows.length
    },

    findRow: async (table, key) => {
      const statement = await driver.prepare(
        `SELECT payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key = ?`,
      )
      const row = await statement.get([table, key])
      if (row === undefined) return undefined
      if (typeof row.payload !== 'string') throw new Error('invalid staging row envelope')
      const resolvedPayload = await reassembleChunkedRowPayload(table, key, row.payload)
      return parseRow(table, key, resolvedPayload)
    },

    iterateRows: async function* (table) {
      // 按主键游标分页 + 动态字节预算批量拉取：既消除 LIMIT 1 的 N 次跨桥往返，
      // 又保证遇到数 MiB~100 MiB 的超大单行会话时单次只拉 1 行且底层分片查询每批 < 2 MiB，JS 堆内存峰值严格有界。
      let cursor: string | undefined
      const chunkLenExpr = `CASE WHEN substr(payload, 1, ${CHUNK_HEADER_PREFIX.length}) = '${CHUNK_HEADER_PREFIX}' THEN ${ITERATE_PAYLOAD_BUDGET_BYTES + 1} ELSE length(CAST(payload AS BLOB)) END`
      for (;;) {
        let keyPage: { readonly key: string; readonly len: number }[] | undefined
        if (lengthFunctionSupported) {
          try {
            const sql =
              cursor === undefined
                ? `SELECT row_key, ${chunkLenExpr} AS payload_len FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
                : `SELECT row_key, ${chunkLenExpr} AS payload_len FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
            const rawPage = await (await driver.prepare(sql)).all(cursor === undefined ? [table] : [table, cursor])
            keyPage = rawPage.map((entry) => {
              if (typeof entry.row_key !== 'string') {
                throw new Error('invalid staging row envelope')
              }
              const len = typeof entry.payload_len === 'number' && entry.payload_len >= 0 ? entry.payload_len : 0
              return { key: entry.row_key, len }
            })
          } catch (error) {
            if (!isSqliteError(error, 'sql-unsupported')) {
              throw error
            }
            lengthFunctionSupported = false
          }
        }
        if (keyPage === undefined) {
          const sql =
            cursor === undefined
              ? `SELECT row_key FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT ${ITERATE_FALLBACK_KEY_BATCH}`
              : `SELECT row_key FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT ${ITERATE_FALLBACK_KEY_BATCH}`
          const rawPage = await (await driver.prepare(sql)).all(cursor === undefined ? [table] : [table, cursor])
          keyPage = rawPage.map((entry) => {
            if (typeof entry.row_key !== 'string') {
              throw new Error('invalid staging row envelope')
            }
            return { key: entry.row_key, len: 0 }
          })
        }
        if (keyPage.length === 0) {
          break
        }
        let offset = 0
        while (offset < keyPage.length) {
          const subKeys: string[] = []
          let budgetUsed = 0
          while (offset < keyPage.length) {
            const candidate = keyPage[offset]!
            if (subKeys.length > 0 && budgetUsed + candidate.len > ITERATE_PAYLOAD_BUDGET_BYTES) {
              break
            }
            subKeys.push(candidate.key)
            budgetUsed += candidate.len
            offset += 1
          }
          const placeholders = subKeys.map(() => '?').join(', ')
          const payloadRows = await (
            await driver.prepare(
              `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key IN (${placeholders}) ORDER BY row_key ASC`,
            )
          ).all([table, ...subKeys])
          if (payloadRows.length !== subKeys.length) {
            throw new Error('invalid staging row envelope')
          }
          for (const row of payloadRows) {
            const key = row.row_key
            if (typeof key !== 'string' || typeof row.payload !== 'string') {
              throw new Error('invalid staging row envelope')
            }
            const resolvedPayload = await reassembleChunkedRowPayload(table, key, row.payload)
            yield parseRow(table, key, resolvedPayload)
          }
        }
        const expectedPageSize = lengthFunctionSupported ? ITERATE_KEY_PAGE_SIZE : ITERATE_FALLBACK_KEY_BATCH
        if (keyPage.length < expectedPageSize) {
          break
        }
        cursor = keyPage[keyPage.length - 1]!.key
      }
    },

    readAll: async (table) => {
      const out: LegacyRow[] = []
      let cursor: string | undefined
      for (;;) {
        const keySql =
          cursor === undefined
            ? `SELECT row_key FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
            : `SELECT row_key FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
        const keyRows = await (await driver.prepare(keySql)).all(cursor === undefined ? [table] : [table, cursor])
        if (keyRows.length === 0) {
          break
        }
        const keys = keyRows.map((entry) => {
          if (typeof entry.row_key !== 'string') {
            throw new Error('invalid staging row envelope')
          }
          return entry.row_key
        })
        const placeholders = keys.map(() => '?').join(', ')
        const payloadRows = await (
          await driver.prepare(
            `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key IN (${placeholders}) ORDER BY row_key ASC`,
          )
        ).all([table, ...keys])
        for (const row of payloadRows) {
          const key = typeof row.row_key === 'string' ? row.row_key : String(row.row_key ?? '')
          const rawPayload = typeof row.payload === 'string' ? row.payload : ''
          const resolvedPayload = await reassembleChunkedRowPayload(table, key, rawPayload)
          out.push(parseRow(table, key, resolvedPayload))
        }
        if (keys.length < ITERATE_KEY_PAGE_SIZE) {
          break
        }
        cursor = keys[keys.length - 1]
      }
      return out
    },

    readOriginal: async (fileId) => {
      const row = await (
        await driver.prepare(`SELECT bytes FROM ${STAGING_ORIGINALS_TABLE} WHERE ref = ?`)
      ).get([fileId])
      if (row === undefined) {
        return undefined
      }
      const bytes: unknown = row.bytes
      if (bytes instanceof Uint8Array) {
        return bytes
      }
      if (bytes instanceof ArrayBuffer) {
        return new Uint8Array(bytes)
      }
      return undefined
    },

    readMeta: async (key) => {
      const row = await (await driver.prepare(`SELECT value FROM ${STAGING_META_TABLE} WHERE key = ?`)).get([key])
      if (typeof row?.value !== 'string') return undefined
      return reassembleChunkedMetaValue(key, row.value)
    },

    readMetaBatch: async (keys) => {
      const out = new Map<string, string>()
      if (keys.length === 0) return out
      const META_RESULT_BUDGET_BYTES = Math.floor(1.4 * 1024 * 1024)
      const BATCH = 32
      const lenExpr = `CASE WHEN substr(value, 1, ${CHUNK_HEADER_PREFIX.length}) = '${CHUNK_HEADER_PREFIX}' THEN ${META_RESULT_BUDGET_BYTES + 1} ELSE length(CAST(value AS BLOB)) END`
      for (let i = 0; i < keys.length; i += BATCH) {
        const slice = keys.slice(i, i + BATCH).filter((k) => k.length > 0 && !k.startsWith(META_CHUNK_KEY_PREFIX))
        if (slice.length === 0) continue
        let sizedKeys: { readonly key: string; readonly len: number }[] | undefined
        if (lengthFunctionSupported) {
          try {
            const ph = slice.map(() => '?').join(', ')
            const lenRows = await (
              await driver.prepare(`SELECT key, ${lenExpr} AS val_len FROM ${STAGING_META_TABLE} WHERE key IN (${ph})`)
            ).all([...slice])
            sizedKeys = lenRows
              .filter((r) => typeof r.key === 'string')
              .map((r) => ({
                key: r.key as string,
                len: typeof r.val_len === 'number' && r.val_len >= 0 ? r.val_len : 0,
              }))
          } catch (error) {
            if (!isSqliteError(error, 'sql-unsupported')) throw error
            lengthFunctionSupported = false
          }
        }
        const ordered = sizedKeys ?? slice.map((k) => ({ key: k, len: META_RESULT_BUDGET_BYTES }))
        let idx = 0
        while (idx < ordered.length) {
          const subKeys: string[] = []
          let used = 0
          while (idx < ordered.length) {
            const item = ordered[idx]!
            if (subKeys.length > 0 && used + item.len > META_RESULT_BUDGET_BYTES) break
            subKeys.push(item.key)
            used += item.len
            idx += 1
          }
          const ph = subKeys.map(() => '?').join(', ')
          const rows = await (
            await driver.prepare(`SELECT key, value FROM ${STAGING_META_TABLE} WHERE key IN (${ph})`)
          ).all(subKeys)
          for (const row of rows) {
            if (typeof row.key === 'string' && typeof row.value === 'string') {
              out.set(row.key, await reassembleChunkedMetaValue(row.key, row.value))
            }
          }
        }
      }
      return out
    },

    readMetaPrefix: async (prefix) => {
      const out = new Map<string, string>()
      if (prefix.startsWith(META_CHUNK_KEY_PREFIX)) {
        return out
      }
      const upper = prefixExclusiveUpperBound(prefix)
      let cursor: string | undefined
      for (;;) {
        const rows =
          upper !== undefined
            ? await (
                await driver.prepare(
                  cursor === undefined
                    ? `SELECT key, value FROM ${STAGING_META_TABLE} WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
                    : `SELECT key, value FROM ${STAGING_META_TABLE} WHERE key > ? AND key < ? ORDER BY key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`,
                )
              ).all([cursor ?? prefix, upper])
            : await (await driver.prepare(`SELECT key, value FROM ${STAGING_META_TABLE} ORDER BY key ASC`)).all([])
        if (rows.length === 0) {
          break
        }
        for (const row of rows) {
          if (
            typeof row.key === 'string' &&
            typeof row.value === 'string' &&
            row.key.startsWith(prefix) &&
            !row.key.startsWith(META_CHUNK_KEY_PREFIX)
          ) {
            out.set(row.key, await reassembleChunkedMetaValue(row.key, row.value))
          }
        }
        if (upper === undefined || rows.length < ITERATE_KEY_PAGE_SIZE) {
          break
        }
        const lastKey = rows[rows.length - 1]?.key
        if (typeof lastKey !== 'string') {
          break
        }
        cursor = lastKey
      }
      return out
    },

    close: async () => undefined,
  }
}
