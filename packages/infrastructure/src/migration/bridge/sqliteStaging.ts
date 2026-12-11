/**
 * W17-Lane1：`StagingPort` 的**真实现**（SQLite，不是内存替身）。
 *
 * 为什么必须有个真实现：桥接链路原先只有合同（`ports.ts`）与用例替身
 * （`tests/helpers/bridge-staging.mjs`）。没有真实现的后果是 `runBridgeMigration` 在真机上
 * **根本没有可注入的 staging 端**，于是「把桥接接进启动流程」只能接一半：报告说迁移成功、
 * 主界面却是空的。这个文件把那一半补上。
 *
 * 落点与形状：
 *  · 落**主库所在的那条连接**（同一个 `SqliteDriverPort`），物理表统一 `bridge_stg_` 前缀。
 *    放在主库里而不是另开一个库文件，是因为「另开一个库」需要在壳层再造一个平台驱动器
 *    （`expo-sqlite` / 浏览器 WASM 各一份），而 staging 的合同里没有任何东西要求它必须是独立文件；
 *    放在主库里，进程被杀之后 staging 行随主库一起落盘，重放靠 `transaction` + 主键 upsert，
 *    与 `committed_at` 见证人同库同事务域，不会出现「staging 说提交了、见证人在另一边」。
 *  · 一行一个 `LegacyRow`，**整份规范化 JSON 存在 `payload` 列**。旧 store 的行是开放形状
 *    （未知字段必须原样保留），列式展开等于把「未来版本的旧壳加了字段」变成迁移失败；
 *    于是物理上只需要 (staging_table, row_key) + payload 三列，逻辑上仍然按表名分区。
 *  · `row_key` 取**该表主键字段**（`LEGACY_STORE_PRIMARY_KEYS` / 桥自己两张账的主键），
 *    于是 `putRows` 天然是按主键 upsert：同一份快照写两遍，行数与内容都不变。
 *
 * 三条硬口径（对应 ports.ts 里 `StagingPort` 的注释）：
 *  1. `transaction(work)` 整批回滚：回调抛错时这一批一个字节都不留（驱动语义，不自造）。
 *  2. 没有 delete / clear：失败只能重跑或恢复，**不许**「清表重来」——那会掩盖半迁移。
 *  3. `committed_at` 只能由 `commitStaging` 写；本文件不认识它，也不给它开后门。
 */
import type { SqliteDriverPort, SqliteTransactionScope } from '../../storage/sqlite/driver.js'
import { canonicalJson } from '../canonical.js'
import type { StagingPort, StagingTx } from './ports.js'
import { LEGACY_STORE_PRIMARY_KEYS, LEGACY_STORE_STAGING_TABLES, STAGING_TABLES, type LegacyRow } from './types.js'

/** 物理表名（全部带前缀，避免与产品表/未来表撞名）。 */
export const STAGING_ROWS_TABLE = 'bridge_stg_rows'
export const STAGING_ORIGINALS_TABLE = 'bridge_stg_originals'
export const STAGING_META_TABLE = 'bridge_stg_meta'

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
 *
 * 由 `LEGACY_STORE_PRIMARY_KEYS` + `LEGACY_STORE_STAGING_TABLES` 反推（不另抄一份清单：
 * 抄一份就等于给「表名映射改了、主键映射没跟上」留了个静默错位的口子），再补上桥自己的两张账：
 *  · `attachments`（桥的附件账）主键 `id`；
 *  · `settings` 主键 `key`。
 */
export const STAGING_PRIMARY_KEYS: Readonly<Record<string, string>> = (() => {
  const out: Record<string, string> = {}
  for (const [store, primaryKey] of Object.entries(LEGACY_STORE_PRIMARY_KEYS)) {
    // `legacyStagingTableOf` 的映射就是这张表；未登记 = 同名（v12 那四张）。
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

/** 规范化序列化：写进 `payload` 的唯一形态（同一份行两次写入必须逐字节相同）。 */
const payloadOf = (table: string, row: LegacyRow): string => {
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
   * 是否在创建时建表。默认 `true`；传 `false` 时由调用方自己先 `ensureStagingSchema`
   * （生产装配在 `applySqliteSchema` 之后统一建，用例里则直接依赖默认值）。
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

  const putRows = async (scope: SqlPreparer, table: string, rows: readonly LegacyRow[]): Promise<void> => {
    if (rows.length === 0) {
      return
    }
    // 一条 SQL 一个参数组：批内同一主键出现两次时，后者覆盖前者（与 upsert 语义一致）。
    const statement = await scope.prepare(
      `INSERT OR REPLACE INTO ${STAGING_ROWS_TABLE} (staging_table, row_key, payload) VALUES (?, ?, ?)`,
    )
    for (const row of rows) {
      await statement.run([table, stagingRowKeyOf(table, row), payloadOf(table, row)])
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
            const statement = await scope.prepare(
              `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES (?, ?)`,
            )
            await statement.run([key, value])
          },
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
      // Pull one row per query so that several large session rows cannot accumulate in JS.
      const first = await driver.prepare(
        `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC LIMIT 1`,
      )
      const next = await driver.prepare(
        `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key > ? ORDER BY row_key ASC LIMIT 1`,
      )
      let row = await first.get([table])
      while (row !== undefined) {
        const key = row.row_key
        if (typeof key !== 'string' || typeof row.payload !== 'string') {
          throw new Error('invalid staging row envelope')
        }
        yield parseRow(table, key, row.payload)
        row = await next.get([table, key])
      }
    },

    readAll: async (table) => {
      const rows = await (
        await driver.prepare(
          `SELECT row_key, payload FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? ORDER BY row_key ASC`,
        )
      ).all([table])
      // 按主键升序返回：IndexedDB 的 `getAll()` 本来也是「按主键升序」，于是「读出来的顺序」
      // 在真机与用例之间是同一个口径（对账里的 ids/signature 比较因此可复现）。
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

    // 连接由调用方持有（真机上还要处理前后台/加密密钥），staging 端不关别人的连接。
    close: async () => undefined,
  }
}
