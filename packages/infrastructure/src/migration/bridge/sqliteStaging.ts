/**
 * W17-Lane1：`StagingPort` 的**真实现**（SQLite，不是内存替身）。
 *
 * 落点与形状：
 *  · 落**主库所在的那条连接**（同一个 `SqliteDriverPort`），物理表统一 `bridge_stg_` 前缀。
 *  · 一行一个 `LegacyRow`，**整份规范化 JSON 存在 `payload` 列**。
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

/** 游标分页读取每页最多扫描的主键数与单次 payload 字节预算（防多条 9 MiB 超大行同时进 JS 堆）。 */
const ITERATE_KEY_PAGE_SIZE = 64
const ITERATE_FALLBACK_KEY_BATCH = 16
const ITERATE_PAYLOAD_BUDGET_BYTES = 2 * 1024 * 1024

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

  const putRows = async (scope: SqlPreparer, table: string, rows: readonly LegacyRow[]): Promise<void> => {
    if (rows.length === 0) {
      return
    }
    // 先按原序逐行校验并序列化（保证任何坏行报错位置与旧实现完全相同）；
    // 同批出现重复主键时保留最后一条（与逐行 INSERT OR REPLACE 的最终表状态严格等价）。
    const deduped = new Map<string, string>()
    for (const row of rows) {
      const key = stagingRowKeyOf(table, row)
      const payload = payloadOf(table, row)
      if (deduped.has(key)) {
        deduped.delete(key)
      }
      deduped.set(key, payload)
    }
    const tuples: (readonly [string, string, string])[] = []
    for (const [key, payload] of deduped) {
      tuples.push([table, key, payload])
    }
    await runMultiRowInsert(
      scope,
      `INSERT OR REPLACE INTO ${STAGING_ROWS_TABLE} (staging_table, row_key, payload) VALUES`,
      3,
      tuples,
    )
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
    const tuples: (readonly [string, string])[] = []
    for (const [key, value] of deduped) {
      tuples.push([key, value])
    }
    await runMultiRowInsert(
      scope,
      `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES`,
      2,
      tuples,
    )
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
            const statement = await scope.prepare(
              `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES (?, ?)`,
            )
            await statement.run([key, value])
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
      return parseRow(table, key, row.payload)
    },

    iterateRows: async function* (table) {
      // 按主键游标分页 + 动态字节预算批量拉取：既消除 LIMIT 1 的 N 次跨桥往返，
      // 又保证遇到数 MiB 的超大单行会话时单次只拉 1 行，JS 堆内存峰值严格有界。
      let cursor: string | undefined
      for (;;) {
        let keyPage: { readonly key: string; readonly len: number }[] | undefined
        if (lengthFunctionSupported) {
          try {
            const sql =
              cursor === undefined
                ? `SELECT row_key, length(CAST(payload AS BLOB)) AS payload_len FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
                : `SELECT row_key, length(CAST(payload AS BLOB)) AS payload_len FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT ${ITERATE_KEY_PAGE_SIZE}`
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
            yield parseRow(table, key, row.payload)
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
      const rows = await (
        await driver.prepare(
          `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC`,
        )
      ).all([table])
      return rows.map((row) => {
        const key = typeof row.row_key === 'string' ? row.row_key : String(row.row_key ?? '')
        const payload = typeof row.payload === 'string' ? row.payload : ''
        return parseRow(table, key, payload)
      })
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
      return typeof row?.value === 'string' ? row.value : undefined
    },

    readMetaPrefix: async (prefix) => {
      const out = new Map<string, string>()
      const upper = prefixExclusiveUpperBound(prefix)
      const rows =
        upper !== undefined
          ? await (
              await driver.prepare(
                `SELECT key, value FROM ${STAGING_META_TABLE} WHERE key >= ? AND key < ? ORDER BY key ASC`,
              )
            ).all([prefix, upper])
          : await (await driver.prepare(`SELECT key, value FROM ${STAGING_META_TABLE} ORDER BY key ASC`)).all([])
      for (const row of rows) {
        if (typeof row.key === 'string' && typeof row.value === 'string' && row.key.startsWith(prefix)) {
          out.set(row.key, row.value)
        }
      }
      return out
    },

    close: async () => undefined,
  }
}
