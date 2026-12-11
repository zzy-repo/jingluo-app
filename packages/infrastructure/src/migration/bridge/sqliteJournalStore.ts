/**
 * D 线：桥接迁移 journal 的**真实现**（落在主库那条 `SqliteDriverPort` 连接上）。
 *
 * ## 为什么 journal 必须与主库同库
 *
 * journal 记的是「这一轮走到哪、有没有提交」（`journal.ts`）。它和 `committed_at` 见证人、
 * 以及真正写进 `sessions` / `file_objects` 的行**必须在同一个事务域**里，否则进程被杀会留下
 * 「journal 说迁移成功、主库却一条会话都没有」或者反过来的两本账，而这两种账都只能靠人去查
 * 才能分辨。把 journal 放进主库文件、用一个只做单行 upsert 的表，账就只有一本。
 *
 * 之前它只有 `JournalTextStore` 合同 + 用例里的 `Map` 替身（`tests/helpers/native-migration-env.mjs`
 * 的 `memoryJournal()`）：真机上「写 journal」这件事根本没有落点。本文件补上那个落点。
 *
 * ## 三条硬口径
 *
 *  1. **原子替换**：`write` 是**一条** `INSERT … ON CONFLICT(key) DO UPDATE`（在事务里执行），
 *     不是「先删后插」。写失败（磁盘满 / 连接坏）时旧文本原样还在 —— journal 永远不会变成
 *     「空文件」或「半截 JSONL」，`readBridgeJournal` 也就不会把一次成功的恢复误判成损坏。
 *  2. **读不懂就抛**：`text` 列不是 TEXT（被外部改成 BLOB/数字）时抛错，不返回 `String(value)`
 *     之类的「尽力而为」——journal 的解析器（`journal.ts`）对损坏已经是拒绝语义，这里再把
 *     损坏伪装成合法文本，等于替它做了「补字段」。
 *  3. **没有删除路径**：合同（`JournalTextStore`）没有 delete/clear，本实现也不提供。
 *     重跑靠整份覆盖（journal 是「一次尝试一条记录、就地覆盖」，不是事件溯源）。
 *
 * 为什么表名前缀是 `bridge_journal`：与主库业务表（`settings` / `sessions` …）和其它切片
 * （`bridge_stg_*`）都不撞名，`CREATE TABLE IF NOT EXISTS` 可以逐次重放。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import type { JournalTextStore } from './ports.js'

/** 物理表名（带前缀，避免与产品表 / 未来表撞名）。 */
export const BRIDGE_JOURNAL_TABLE = 'bridge_journal'

/**
 * 建表语句。可重复执行（重放路径每次装配都会跑一遍）。
 *
 * `key` 是主键：journal 只有一条记录（`BRIDGE_JOURNAL_KEY`），但这里仍然按「键值文本存储」
 * 建表 —— 合同就是键值形状，未来要放第二个文本（例如救援页的说明快照）不用改表。
 */
export const BRIDGE_JOURNAL_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${BRIDGE_JOURNAL_TABLE} (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
]

/** 只需要 `exec` 的执行面（驱动与事务 scope 都满足；DDL 不进业务事务）。 */
export type BridgeJournalSchemaExecutor = {
  exec(sql: string): Promise<void>
}

/** 建表（幂等）。 */
export const ensureBridgeJournalSchema = async (executor: BridgeJournalSchemaExecutor): Promise<void> => {
  for (const statement of BRIDGE_JOURNAL_SCHEMA_STATEMENTS) {
    await executor.exec(statement)
  }
}

export type SqliteBridgeJournalStoreOptions = {
  /** 是否在创建时建表。默认 `true`；装配层统一建表时可以传 `false`。 */
  readonly ensureSchema?: boolean
  /** 写 `updated_at` 的时钟（注入而非读全局 `Date`：与整个桥接层同一条纪律）。 */
  readonly now?: () => number
}

/**
 * SQLite 版 `JournalTextStore`。
 *
 * 幂等 / 可续的落点：同一份 journal 写两遍，表里仍是**一行**、内容逐字节相同；
 * 进程被杀在两次写之间，读到的是上一次完整写入的那一份（不会有半截）。
 */
export const createSqliteBridgeJournalStore = async (
  driver: SqliteDriverPort,
  options: SqliteBridgeJournalStoreOptions = {},
): Promise<JournalTextStore> => {
  if (options.ensureSchema !== false) {
    await ensureBridgeJournalSchema(driver)
  }
  const now = options.now ?? (() => Date.now())

  return {
    read: async (key) => {
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('journal 键不能为空：拒绝在没有键的情况下读一份不知道属于谁的日志')
      }
      const row = await (await driver.prepare(`SELECT text FROM ${BRIDGE_JOURNAL_TABLE} WHERE key = ?`)).get([key])
      if (row === undefined) {
        return undefined
      }
      const text = row.text
      if (typeof text !== 'string') {
        throw new Error(
          `journal 记录 ${key} 的 text 列不是 TEXT（实际 ${typeof text}）：journal 已损坏，拒绝当成合法文本返回`,
        )
      }
      return text
    },

    write: async (key, text) => {
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('journal 键不能为空：拒绝写入一条不知道属于谁的日志')
      }
      if (typeof text !== 'string') {
        throw new Error(`journal 文本必须是字符串（收到 ${typeof text}）：拒绝写入不可解析的日志`)
      }
      await driver.transaction(async (scope) => {
        // 单条 upsert = 原子替换：不会出现「删了还没插」的窗口，旧文本在被覆盖前始终完整。
        const statement = await scope.prepare(
          `INSERT INTO ${BRIDGE_JOURNAL_TABLE} (key, text, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
        )
        await statement.run([key, text, now()])
      })
    },
  }
}
