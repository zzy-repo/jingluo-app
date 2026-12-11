import { createWriteQueue, type WritePriority } from './writeQueue.js'
/**
 * 内存 SQL 替身：`SqliteDriverPort` 的纯 JS 实现（**不是**真 SQLite，也不假装是）。
 *
 * 它的用途只有一个：让「仓储 × 真约束」这条链路在 CI 里能被合同用例逐条验证。
 * 真机接线（`expo-sqlite` / 原生驱动）属于 W8-16 / W8-17，本文件不引入任何平台依赖。
 *
 * 三件容易被做成 no-op、这里刻意做真的东西：
 *  1. **事务**：`transaction(work)` = BEGIN → work → COMMIT；work 抛错就整体回滚并抛原始错误。
 *     并发调用按发起顺序串行（真 SQLite 只有一个写者），所以「并发两份写谁最后生效」是可复现的。
 *  2. **回滚**：回滚恢复整库快照（表集合、行、索引、延迟外键队列），不存在「删了一半的表」这种中间态。
 *  3. **约束**：主键 / UNIQUE / NOT NULL / CHECK / 外键全在 `sql/engine.ts` 里真的判定，违例抛 `SqliteError`。
 *
 * 与真 SQLite 的已知差异（写在这里，避免下一个人误判「替身跑绿 = 真机没问题」）：
 *  · 无查询优化器：索引被真实维护（写入/更新/删除同步），但 SELECT 仍走全表扫描；
 *  · 强类型：声明 TEXT 的列拒收数字（真 SQLite 会按 affinity 转换）—— 宁可早失败，也不要静默换类型；
 *  · 不支持 JOIN / 聚合 / 子查询 / 触发器 / 视图 / ALTER，遇到抛 `sql-unsupported`；
 *  · 无磁盘：BLOB 在进程内存里，掉电/磁盘满/加密等真机故障面完全没覆盖（NOT_RUN）。
 */
import {
  SqliteError,
  type SqliteDriverPort,
  type SqlParams,
  type SqlRow,
  type SqliteRunResult,
  type SqliteStatement,
  type SqliteTransactionScope,
} from './driver.js'
import { MemorySqliteEngine } from './sql/engine.js'
import { parseSingleStatement, parseSql } from './sql/parser.js'

/** 内存驱动的诊断面：合同用例用它确认「约束/索引/事务真的在工作」，而不是靠看代码判断。 */
export type MemorySqliteDriver = SqliteDriverPort & {
  /** 只读引擎句柄（表清单、列清单、索引条目数）。改动数据必须走端口，不要直接调它。 */
  readonly engine: MemorySqliteEngine
  /** 当前是否处于事务中（回滚后必须为 false，用例据此断言没有残留事务）。 */
  inTransaction(): boolean
}

/**
 * 内存替身的「连接口径」开关。
 *
 * `transactionConnectionForeignKeys`：真机的写事务开在**一条新连接**上（expo-sqlite 的
 * `withExclusiveTransactionAsync` 走 `Transaction.createAsync` 的 `useNewConnection: true`），
 * 那条连接**没跑过**打开阶段的 `PRAGMA foreign_keys = ON`，而事务内设置该 PRAGMA 是 no-op
 * ⇒ 事务连接上的外键实际是 **off**。
 *   · `'inherit'`（默认）：事务沿用当前连接的开关（替身历史口径 —— CI 里外键因此是「开」的，
 *     所以「靠级联清子行」的写法在替身上曾经永远是绿的）；
 *   · `'off'`：**复刻真机形状** —— 主连接照旧 on（打开阶段设的），事务一开就切到 off，
 *     提交/回滚后恢复。要钉「级联不生效时不许留孤儿」的用例必须用这个口径。
 */
export type MemorySqliteDriverOptions = {
  readonly transactionConnectionForeignKeys?: 'inherit' | 'off'
}

export const createMemorySqliteDriver = (options: MemorySqliteDriverOptions = {}): MemorySqliteDriver => {
  const engine = new MemorySqliteEngine()
  const transactionForeignKeys = options.transactionConnectionForeignKeys ?? 'inherit'
  const setForeignKeys = (enabled: boolean): void => {
    engine.execute({ kind: 'pragma', name: 'foreign_keys', flag: enabled }, [])
  }
  let closed = false
  /** 串行队列的队尾：`transaction()` 排队执行，保证同一连接上的事务不交错。 */
  const writeQueue = createWriteQueue()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  const buildStatement = (sql: string): SqliteStatement => {
    // 解析放在这里（prepare 期）：语法错误在拿到句柄时就暴露，而不是等到某个分支第一次执行才发现。
    const statement = parseSingleStatement(sql)
    const all = async (params: SqlParams = []): Promise<SqlRow[]> => {
      assertOpen()
      if (statement.kind === 'pragma') {
        // `PRAGMA foreign_keys` 在真 SQLite 里是**只读查询**（返回一行一列）。替身以前只会「忽略」，
        // 于是驱动层「读回校验」在这边永远做不成 —— 那正是「以为外键开着」的第二个来源。
        if (statement.flag !== null) {
          throw new SqliteError('sql-unsupported', 'PRAGMA 写入请用 run()/exec()（all()/get() 只读）')
        }
        if (statement.name !== 'foreign_keys') {
          throw new SqliteError('sql-unsupported', `不支持的 PRAGMA ${statement.name}（只支持 foreign_keys）`)
        }
        return [{ foreign_keys: engine.foreignKeys ? 1 : 0 }]
      }
      if (statement.kind !== 'select') {
        throw new SqliteError('sql-unsupported', 'all()/get() 只能用于 SELECT（写语句用 run()）')
      }
      return engine.selectRows(statement, params)
    }
    return {
      sql,
      run: async (params: SqlParams = []): Promise<SqliteRunResult> => {
        assertOpen()
        return engine.execute(statement, params)
      },
      all,
      get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
        const rows = await all(params)
        return rows[0]
      },
    }
  }

  const exec = async (sql: string): Promise<void> => {
    assertOpen()
    for (const statement of parseSql(sql)) {
      engine.execute(statement, [])
    }
  }

  const prepare = async (sql: string): Promise<SqliteStatement> => {
    assertOpen()
    return buildStatement(sql)
  }

  const transaction = async <T>(work: (tx: SqliteTransactionScope) => Promise<T>, options: { readonly priority?: WritePriority } = {}): Promise<T> => {
    assertOpen()
    const run = async (): Promise<T> => {
      engine.execute({ kind: 'begin' }, [])
      // 真机口径（'off'）：事务连接是**新连接**，没跑过打开阶段那条 PRAGMA ⇒ 外键关着。
      // `foreign_keys` 是连接属性、不是事务数据，事务快照不会带它，所以这里自己记下主连接的值，
      // 提交/回滚后恢复（否则「事务里关了一次」会一直关到进程结束，替身反而比真机更松）。
      const connectionForeignKeys = engine.foreignKeys
      if (transactionForeignKeys === 'off') {
        setForeignKeys(false)
      }
      const scope: SqliteTransactionScope = {
        exec: async (sql: string): Promise<void> => {
          for (const statement of parseSql(sql)) {
            engine.execute(statement, [])
          }
        },
        prepare: async (sql: string): Promise<SqliteStatement> => buildStatement(sql),
      }
      try {
        const result = await work(scope)
        engine.execute({ kind: 'commit' }, [])
        return result
      } catch (error) {
        // 回滚失败不应该把原始错误盖掉：调用方要知道的是「为什么失败」。
        if (engine.inTransaction) {
          engine.execute({ kind: 'rollback' }, [])
        }
        throw error
      } finally {
        // 只在「本驱动自己切过」的口径下恢复：`inherit` 时事务体自己改的 PRAGMA 原样保留。
        if (transactionForeignKeys === 'off' && engine.foreignKeys !== connectionForeignKeys) {
          setForeignKeys(connectionForeignKeys)
        }
      }
    }
    const release = await writeQueue.acquire(options.priority)
    try {
      return await run()
    } finally {
      release()
    }
  }

  const close = async (): Promise<void> => {
    await writeQueue.close()
    closed = true
    engine.close()
  }

  return {
    engine,
    exec,
    prepare,
    transaction,
    close,
    inTransaction: () => engine.inTransaction,
  }
}
