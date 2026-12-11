/**
 * `session_compactions` 的**表声明**（B 类派生：上下文压缩纪元）。
 *
 * 为什么这里只有「声明」而没有 DDL 真源：建库语句的真源在根
 * `./dbSchema.ts` 的 `SQLITE_SCHEMA_STATEMENTS`，版本登记在它的
 * `TABLE_SCHEMAS`（`packages/infrastructure` 不拥有「建库」这件事，也不认识 `schema_tables`）。
 * 本文件把「表名 / 独立 schema_version / 列 / 索引名 / 用途」冻结成可 import 的常量，
 * 让存储实现与用例都能断言「根 DDL 与包内声明是同一张表」：
 *
 *   · 列集合 = `COMPACTION_ROW_COLUMNS`（行编解码的唯一真源，`storage/compaction/shared.ts`）；
 *   · 根 DDL 一条不差地包含这些列 + 下面三个索引名；
 *   · 两处漂移由 `tests/unit/c2-compaction-schema.test.mjs` 当场判红。
 *
 * 独立 `schema_version = 1` 的理由（方案 §4.2 / §7 C2）：本表是**可重建的派生缓存**，
 * 与 A 类原文表（`sessions` / `messages`）的版本节奏必须解耦 —— 摘要算法升级要能单独
 * 演进这张表，而不牵动原文表的迁移链。
 */
import { COMPACTION_ROW_COLUMNS, SESSION_COMPACTIONS_SCHEMA_VERSION } from '../compaction/shared.js'

export { SESSION_COMPACTIONS_TABLE, SESSION_COMPACTIONS_SCHEMA_VERSION } from '../compaction/shared.js'

/** 这张表存什么（给下一个人看，不参与运行；与根 `TABLE_SCHEMAS` 的 `purpose` 同义）。 */
export const SESSION_COMPACTIONS_PURPOSE =
  '上下文压缩纪元（B 类派生）：按 (scopeId, sessionId) 隔离、绑定分支路径哈希 branchPathHash，删会话级联清理'

/**
 * 索引名 → 列。四条都要，少一条就有一条热路径退化成全表扫：
 *   · `scope_id`：按账号回收/切换时圈定作用域；
 *   · `(scope_id, session_id)`：装配上下文时「取出这个会话的全部纪元」；
 *   · `session_id`（**单列**）：跨作用域串号检测按 `WHERE session_id = ?` 单独查（刻意不带 scope_id，
 *     见 `sqlite/compactionStore.ts` 的 `SELECT_SESSION_SQL`）。它看着与上面那条重复，但复合索引以
 *     `scope_id` 为前导列，这个查询用不上前缀 —— 缺了它就是每次读写前都全表扫。IDB 侧 `by_session_id` 与它对齐；
 *   · `branch_path_hash`：校验「这枚纪元属于哪条分支路径」（方案 §6.1 第 2 步）。
 */
export const SESSION_COMPACTIONS_INDEXES: readonly {
  readonly name: string
  readonly columns: readonly string[]
}[] = [
  { name: 'idx_session_compactions_scope', columns: ['scope_id'] },
  { name: 'idx_session_compactions_session', columns: ['scope_id', 'session_id'] },
  { name: 'idx_session_compactions_session_only', columns: ['session_id'] },
  { name: 'idx_session_compactions_branch', columns: ['branch_path_hash'] },
]

/** 列清单（= 行编解码的列序）。列序是 `INSERT` 位置参数的顺序，不许重排。 */
export const SESSION_COMPACTIONS_COLUMNS: readonly string[] = COMPACTION_ROW_COLUMNS

/** 本表在 `TABLE_SCHEMAS` 里的登记项形状（根 schema 用同一份三元组）。 */
export const SESSION_COMPACTIONS_TABLE_SCHEMA = {
  table: 'session_compactions',
  version: SESSION_COMPACTIONS_SCHEMA_VERSION,
  purpose: SESSION_COMPACTIONS_PURPOSE,
} as const
