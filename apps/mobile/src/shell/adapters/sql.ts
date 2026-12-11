/**
 * `SqliteDriverPort` → `SqlExecutorPort` 的最小适配（W14-01 / S04）。
 *
 * 为什么需要这一层：`features/memory` 的 SQL 驱动端口是「一句 SQL + 位置参数」的窄面
 * （`exec` / `query` / 可选 `transaction`），而 `infrastructure/storage/sqlite` 给的是
 * 「prepare → statement.run/all」的驱动端口。两边形状不同，**不改任何一边**，
 * 在这里翻译一次，于是 memory 的派生存储能落在同一条真连接上。
 *
 * 三条纪律：
 *   · 参数一律按位置绑定（`?`）；不做命名参数，避免多一套绑定规则；
 *   · **不吞错**：驱动抛什么就抛什么（开库失败 / 约束冲突不能被当成「没有数据」）；
 *   · **事务内的语句必须落在事务上**（S04）：`SqlExecutorPort.transaction(work)` 的回调**不带**
 *     参数 —— `work` 里调的仍是本执行器的 `exec` / `query`。所以事务期间把本执行器的语句作用域
 *     切到驱动给的事务句柄上，`work` 结尾再切回来。旧实现只把 `driver.transaction` 转了一次，
 *     `work` 里的语句照旧落在**连接**上：真机上「BEGIN 挂在连接上、语句也落连接上」正是 P0-05
 *     那个假事务的形状，而 revision 计数也因此落在事务外面。切作用域是这一层唯一能做的事
 *     （端口形状不允许把 scope 传给 `work`）。
 *
 * 作用域切换的并发边界（如实说明）：这是「单个执行器实例上的环境变量」，靠驱动自身的
 * **单连接串行**保证安全 —— `driver.transaction` 在同一连接上串行执行事务体，第二笔事务的
 * 回调在第一笔结束之后才开始。所以同一实例上不会出现「两笔事务同时改作用域」。
 * 真正需要跨事务并行写的地方要各自拿一个执行器实例（`createSqlExecutor` 每个 feature 调一次）。
 *
 * **P0-FK**：事务改经 `runInTransaction` 开（不再直接 `driver.transaction`）。理由不是洁癖：
 * 真机的事务开在**新连接**上，那条连接 `PRAGMA foreign_keys` 是 off，级联不生效；统一入口会在
 * 事务内实测这个值并记录，`exec`/`query` 这一层也就没有「假设级联在」的余地（本适配器的语句
 * 全是显式删除：`DELETE FROM session_memory WHERE session_id = ?` 之类，不依赖级联）。
 */
import type {
  SqlParams,
  SqliteDriverPort,
  SqliteStatement,
  SqliteTransactionScope,
} from '@jingluo/infrastructure/storage/sqlite'
import { runInTransaction } from '@jingluo/infrastructure/storage/sqlite'
import type { SqlExecutorPort } from '../../../../../src/features/memory/index.js'

const toParams = (params: readonly unknown[] | undefined): SqlParams =>
  (params ?? []) as unknown as SqlParams

/** 语句作用域：连接本身与事务句柄在这一面上同形（只用到 `prepare`）。 */
type StatementScope = { prepare(sql: string): Promise<SqliteStatement> }

export const createSqlExecutor = (driver: SqliteDriverPort): SqlExecutorPort => {
  /** 当前语句作用域：平时是连接本身，事务体内临时切成驱动给的事务句柄。 */
  let scope: StatementScope = driver

  return {
    exec: async (sql, params) => {
      // 先把作用域取到本地变量再用：不在 `await` 期间读全局，缩小切换窗口。
      const target = scope
      const statement = await target.prepare(sql)
      await statement.run(toParams(params))
    },
    query: async <T,>(sql: string, params?: readonly unknown[]): Promise<readonly T[]> => {
      const target = scope
      const statement = await target.prepare(sql)
      return (await statement.all(toParams(params))) as unknown as readonly T[]
    },
    transaction: async <T,>(work: () => Promise<T>): Promise<T> =>
      runInTransaction(driver, async (tx: SqliteTransactionScope) => {
        const previous = scope
        scope = tx
        try {
          return await work()
        } finally {
          // 回滚 / 抛错也切回来：留着一个已经结束的事务句柄，后面的语句会直接炸。
          scope = previous
        }
      }),
  }
}
