/**
 * SQLite 版 B 类派生存储：`session_compactions`（上下文压缩纪元）的读写。
 *
 * 边界（方案 §3.1 数据所有权）：本文件**只**读写 `session_compactions` 一张表。
 * 绝不写 `sessions` / `messages` 等 A 类原文表 —— 「原文与派生严格分离」是这套设计的第一不变量
 * （派生可重建，原文不可改写）。用例 `tests/unit/c2-compaction-schema.test.mjs` 用「操作前后
 * 把 sessions/messages 整表快照逐字节比对」把这条钉住。
 *
 * 作用域（S06 / DS06 / DS07）：
 *   · 实例与账号作用域**一对一绑定**（`scopeId` 必填，账号切换必须换实例 —— 见 C2 报告「接线点」）；
 *   · 每个方法的入参 `scopeId` 必须与绑定值逐字一致，否则 `cross-scope`；
 *   · 同一个 `sessionId` 名下出现别的 scope 的行时也抛 `cross-scope`（**抛错而不是过滤**：
 *     返回空数组会把「作用域串了」洗成「这个会话没压缩过」，下一次重算会把别人的派生数据覆盖掉）。
 *
 * 删会话联动：本表 `session_id` 带 `REFERENCES sessions(id) ON DELETE CASCADE`，但**不依赖它**（#174）：
 * 写事务在真机上开在外键 off 的新连接上，级联不触发。A 类 `deleteSession` 显式 `DELETE FROM session_compactions`
 * （与 `session_memory` 同一口径），装配层另外调 `dropBySession` 拿删除条数进诊断。
 * `dropBySession` 是**显式**入口（Web/IDB 侧没有外键，装配层必须在同一条删除链路里调它），
 * 返回实际删除条数，便于上层把「清了几条派生」写进诊断。
 *
 * 两个「删派生数据而不删会话」的口子：
 *   · `dropBySession`：整会话归零（删会话链路用）；
 *   · `deleteEpochs`：按 epoch 精准删（S08 低空间回收用，配合 `listEvictable` 的结果）。
 * 两者都只删**本作用域本会话**的行，都返回实际删除条数。
 *
 * 不读时钟、不取随机：`createdAt` 由 epoch 自带，`epochId` 由上层生成。
 */
import type { CompactionEpoch } from '@jingluo/contracts/context'

import {
  COMPACTION_ROW_COLUMNS,
  CompactionStoreError,
  assertBoundScope,
  assertEpochsInScope,
  compactionParamsOf,
  compactionRowOf,
  epochOfRow,
  readyEpochs,
  requireScopeId,
  selectEvictableEpochIds,
  type CompactionRowValue,
  type CompactionStore,
} from '../compaction/shared.js'
import type { SqliteDriverPort } from './driver.js'

export type SqliteCompactionStoreOptions = {
  /** 已打开的连接（生命周期由调用方持有，见 `driver.ts` 的端口说明）。 */
  readonly driver: SqliteDriverPort
  /** 当前账号作用域。空串/缺省直接抛 `scope-required`。 */
  readonly scopeId: string
}

const SELECT_COLUMNS = COMPACTION_ROW_COLUMNS.join(', ')

/** `INSERT OR REPLACE` 而不是先查再插：同一个 `epochId` 重算后覆盖自己是幂等重建，不是新增一代。 */
const UPSERT_SQL = `INSERT OR REPLACE INTO session_compactions (${SELECT_COLUMNS}) VALUES (${COMPACTION_ROW_COLUMNS.map(() => '?').join(', ')})`

const SELECT_SESSION_SQL = `SELECT ${SELECT_COLUMNS} FROM session_compactions WHERE session_id = ? ORDER BY created_at, epoch_id`

const SELECT_SCOPE_SQL = `SELECT ${SELECT_COLUMNS} FROM session_compactions WHERE scope_id = ? ORDER BY created_at, epoch_id`

const UPDATE_STATUS_SQL =
  'UPDATE session_compactions SET status = ? WHERE scope_id = ? AND session_id = ? AND epoch_id = ?'

const DELETE_SESSION_SQL = 'DELETE FROM session_compactions WHERE scope_id = ? AND session_id = ?'

/**
 * 按 epoch 删（S08 回收）：`IN` 的占位符按 `epochIds.length` 动态拼，**id 一律走绑定参数**。
 * 为什么不把 id 拼进 SQL 字符串：那既是注入口，又让语句缓存彻底失效（每批一个不同的 SQL 文本），
 * 且 id 里一旦出现引号还得自己转义 —— 参数化是 08 §5.1 的硬要求，这里正是最容易被绕开的位置。
 */
const deleteEpochsSql = (count: number): string =>
  `DELETE FROM session_compactions WHERE scope_id = ? AND session_id = ? AND epoch_id IN (${Array.from(
    { length: count },
    () => '?',
  ).join(', ')})`

/**
 * 建一个绑定到某个账号作用域的存储实例。
 *
 * 用法（装配层）：
 *   `createSqliteCompactionStore({ driver, scopeId: currentAccountScopeId })`
 */
export const createSqliteCompactionStore = (
  options: SqliteCompactionStoreOptions,
): CompactionStore & { readonly scopeId: string } => {
  const { driver } = options
  const scopeId = requireScopeId(options.scopeId, 'createSqliteCompactionStore')

  /**
   * 读「这个 sessionId 名下的**全部**行（不分 scope）」。
   * 刻意不带 `scope_id = ?`：只有看见别的 scope 的行才能抛 `cross-scope`，
   * 一旦把它写成 `WHERE scope_id = ? AND session_id = ?`，串作用域就变成了静默返回空。
   */
  const epochsForSession = async (sessionId: string): Promise<readonly CompactionEpoch[]> => {
    const statement = await driver.prepare(SELECT_SESSION_SQL)
    const rows = await statement.all([sessionId])
    return rows.map((row) => epochOfRow(row))
  }

  const ownedEpochsForSession = async (sessionId: string): Promise<readonly CompactionEpoch[]> => {
    const epochs = await epochsForSession(sessionId)
    assertEpochsInScope(scopeId, epochs, sessionId)
    return epochs
  }

  const listBySession = async (
    requestedScopeId: string,
    sessionId: string,
  ): Promise<readonly CompactionEpoch[]> => {
    assertBoundScope(scopeId, requestedScopeId, 'listBySession')
    const epochs = await ownedEpochsForSession(sessionId)
    return readyEpochs(epochs)
  }

  const saveEpoch = async (epoch: CompactionEpoch): Promise<void> => {
    assertBoundScope(scopeId, epoch.scopeId, 'saveEpoch')
    // 写前也看一眼同名 session 的既有行：跨作用域写入必须在落盘**之前**拒绝，
    // 否则 PRIMARY KEY(scope_id, session_id, epoch_id) 会把两份账号的纪元当成两行静默共存。
    await ownedEpochsForSession(epoch.sessionId)
    const row = compactionRowOf(epoch)
    const statement = await driver.prepare(UPSERT_SQL)
    await statement.run(compactionParamsOf(row) as readonly CompactionRowValue[])
  }

  const markSuperseded = async (
    requestedScopeId: string,
    sessionId: string,
    epochIds: readonly string[],
  ): Promise<void> => {
    assertBoundScope(scopeId, requestedScopeId, 'markSuperseded')
    await ownedEpochsForSession(sessionId)
    if (epochIds.length === 0) {
      return
    }
    // 一次事务内改完：要么整代都标成 superseded，要么一条都不改（不会出现「一半被顶掉」的装配歧义）。
    await driver.transaction(async (scope) => {
      const update = await scope.prepare(UPDATE_STATUS_SQL)
      for (const epochId of epochIds) {
        // 不存在的 id 直接跳过（幂等重试 / 已被删的会话）：标不动不是错误，制造一条假错误才是。
        await update.run(['superseded', scopeId, sessionId, epochId])
      }
    })
  }

  /**
   * 显式删会话联动（`dropBySession`）：只删**本作用域**这一会话的行，返回实际删除条数。
   * 上层的删除链路应当在删掉 A 类会话行的同一个事务/同一条路径里调用它（接线点见 C2 报告）。
   */
  const dropBySession = async (requestedScopeId: string, sessionId: string): Promise<number> => {
    assertBoundScope(scopeId, requestedScopeId, 'dropBySession')
    await ownedEpochsForSession(sessionId)
    const statement = await driver.prepare(DELETE_SESSION_SQL)
    const result = await statement.run([scopeId, sessionId])
    return result.changes
  }

  /**
   * 按 epoch 删（`deleteEpochs`）：S08 低空间回收拿到 `listEvictable` 的 id 之后，只有这一个口子能删
   * （此前只能整会话 `dropBySession` —— 那是「删会话」，不是「回收派生数据」，口径完全不同）。
   *
   * 三条口径（与 IDB / Fake 逐字一致，合同用例三端同一套断言）：
   *   · 空清单**直接返回 0**：不 prepare、不下发 SQL —— 上层空手而来时，「删 0 条」的往返只是噪音；
   *   · 跨作用域**先抛错**（`ownedEpochsForSession` 的行级断言）：同名 session 在别的 scope 下有行时，
   *     宁可整批拒绝，也不许「删掉自己那半批」把串号洗成正常；
   *   · 返回 `changes`（实际删除条数），传入但不存在的 id 不计入。
   */
  const deleteEpochs = async (
    requestedScopeId: string,
    sessionId: string,
    epochIds: readonly string[],
  ): Promise<number> => {
    assertBoundScope(scopeId, requestedScopeId, 'deleteEpochs')
    if (epochIds.length === 0) {
      return 0
    }
    await ownedEpochsForSession(sessionId)
    const statement = await driver.prepare(deleteEpochsSql(epochIds.length))
    const result = await statement.run([scopeId, sessionId, ...epochIds])
    return result.changes
  }

  /**
   * S08 低空间回收：返回本作用域下**非活跃会话**的 epoch id（活跃会话一枚都不给）。
   * 回收顺序 = `createdAt`/`epochId` 升序（最旧的先被清）。
   */
  const listEvictable = async (
    requestedScopeId: string,
    activeSessionIds: readonly string[],
  ): Promise<readonly string[]> => {
    assertBoundScope(scopeId, requestedScopeId, 'listEvictable')
    const statement = await driver.prepare(SELECT_SCOPE_SQL)
    const rows = await statement.all([scopeId])
    const epochs = rows.map((row) => epochOfRow(row))
    return selectEvictableEpochIds(epochs, activeSessionIds)
  }

  return {
    scopeId,
    listBySession,
    saveEpoch,
    markSuperseded,
    dropBySession,
    deleteEpochs,
    listEvictable,
  }
}

/**
 * 供装配层做「读到更高版本就失败关闭」的一行断言（与 `sessions` / `messages` 同口径）。
 * 存储层自己不解释 version 语义，只把它交给 `assertSupportedSchemaVersion`。
 */
export const assertCompactionEpochSupported = (epoch: CompactionEpoch, supported: number): void => {
  if (epoch.schemaVersion > supported) {
    throw new CompactionStoreError(
      'corrupt-row',
      `压缩纪元 ${epoch.epochId} 的 schemaVersion=${epoch.schemaVersion} 高于本端支持的 ${supported}（失败关闭，不按旧语义解释）`,
    )
  }
}
