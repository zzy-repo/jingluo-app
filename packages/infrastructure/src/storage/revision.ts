/**
 * 单调 revision（P0-05 复审第 1 条 + S04 事务一致性修复）：**所有核心写入共用的一个递增记号**。
 *
 * ── 为什么不能再拿 `PRAGMA data_version` + 各表最新时间戳判「备份期间有没有变」 ──────────────
 * 旧判据是两半拼起来的：`PRAGMA data_version`（只反映**别的连接**的提交）+ 六张表的
 * `MAX(时间戳)`（`ORDER BY <ts> DESC LIMIT 1`）。它有三处**结构性**漏洞，不是调参能补的：
 *   1. **同一连接内的写入不改变 `data_version`**。本机 app 只有一个连接，改标题、写草稿、
 *      删会话全部走它 —— 关键的那一半判据对「本进程的写入」整个失灵；
 *   2. **删掉非最新行不改变最新时间戳**。`messages` 里删一条中间消息、`attachments` 里删一条
 *      旧附件，`ORDER BY created_at DESC LIMIT 1` 读到的还是同一行 ⇒ 判据说「没变」，
 *      而快照已经跨在删除前后两侧；
 *   3. **原地部分更新（不改时间戳列）也不改变最新时间戳**，同理漏判。此外旧判据只点了六张表，
 *      `message_blocks` / `message_attachments` / `attachment_meta` / `file_objects` /
 *      `attachment_texts`（附件三表 + 原件表）根本没在采集点里 —— 附件写入可以在「判据不变」的
 *      情况下发生。
 *
 * ── S04 修掉的那个洞：`revision+1` 曾经是**事务外的独立写** ────────────────────────────────
 * 上一版把 bump 放在业务 SQL **之前**、并且走的是连接本身（不在调用方的事务里）。于是有并发窗口：
 * 计数器已经 +1，业务 SQL 还没执行 / 执行失败 / 整个事务回滚 —— 数据没变而 revision 涨了，
 * 快照据此判「无变化」，把撕裂的数据当成稳定的一代落盘。
 *
 * 现在的顺序是**一个事务里的四步**，任一步失败连 revision 一起回滚：
 *
 *     BEGIN → 业务 SQL（含 outbox / journal） → revision.val + 1 → COMMIT
 *
 *   · bump 挪到**事务体内最后一步**（`transaction()` 里 `work` 正常返回之后、驱动提交之前），
 *     所以「数据落了但计数没落」与「计数涨了但数据没落」两个方向都不可能出现；
 *   · 事务里是**读后写**（`SELECT value` 再 `INSERT OR REPLACE value + 1`）：仓内 SQL 引擎没有
 *     聚合、也不支持 `SET value = value + 1`，自增只能在 JS 里算；放进事务里之后它不再是竞态，
 *     因为同一连接上的写事务本来就串行（真 SQLite 只有一个写者）；
 *   · 一个事务只记一次：写十条语句也只 bump 一次（`dirty` 标记），不再是「每条写语句一次」。
 *
 * ── 事务外写怎么办（`outsideTransaction`）──────────────────────────────────────────────────
 * 判据要成立，前提是**没有任何核心写入绕过「写 + 计数同一个事务」这条路径**。所以经包装驱动
 * 下发的写语句若不在事务里，两种策略二选一（`createRevisionStore({ outsideTransaction })`）：
 *
 *   · `'wrap'`（**生产缺省**）：自动开一个事务把它包住 —— `BEGIN → 写 → revision+1 → COMMIT`。
 *     取舍：散写（迁移 journal、设置写入、一次性 UPDATE）自动变原子，老调用点一行不用改；
 *     代价是每条散写多一次事务往返，且「多条散写之间的原子性」仍然不成立（那要调用方自己开事务）。
 *   · `'reject'`：抛 `SqliteError('state-transaction')`，message 带 `outside-transaction-write`。
 *     取舍：调用点必须显式开事务，写路径「看得见」；代价是老散写全部要改，改造没做完就直接不可用。
 *     这条留给「要求显式事务」的场景与用例（证明拒绝确实发生、且零写入）。
 *
 * ── 事务内复用，绝不嵌套 ───────────────────────────────────────────────────────────────────
 * 已经在事务里时，一切都复用**当前那个事务对象**：
 *   · `transaction()` 重入 ⇒ 直接把当前 scope 交给 `work`，**不再 BEGIN**（真机排他事务再开一个
 *     会自我死锁：外层等内层，而内层排在外层后面）；
 *   · 经外层驱动句柄下发的写（`driver.prepare(...).run()` / `driver.exec()`）落在事务进行中时，
 *     同样复用当前 scope，**不会**自己再包一个事务，也不会落到「没有计数」的连接上。
 *   这是「单连接单写者」的语义：事务体内 `await` 文件 IO 期间别的逻辑发起的写会**并进**这笔事务
 *   （一起提交、一起回滚），不会被拒、也不会另开一笔 —— 安全方向：它永远不可能落在没有计数的路径上。
 *
 * ── 绕过包装驱动直接写原始连接：门禁拦下 ────────────────────────────────────────────────────
 * `raw` 是**只读视图**（SELECT / PRAGMA / DDL 放行，`INSERT / UPDATE / DELETE / REPLACE` 抛
 * `state-transaction`）。装配层只把 `driver` 交给各 feature，原始连接只留给读口与诊断；
 * 万一有人拿 `raw` 写库，会在**当场**炸掉，而不是让 revision 静默漏记一次改动。
 * （把 `raw` 再传回 `createRevisionStore` 时构造器会解开视图，门禁不会套两层。）
 *
 * ── 快照侧：主判据是事务内的 revision，data_version 降为补充信号 ───────────────────────────
 *   · `read()` 把「计数器 + `PRAGMA data_version`」放进**同一个读事务**里取，返回
 *     `'<值>|<data_version>'`：采集前读一次、采集后读一次，不相等就重采。
 *   · `readConsistent(work)` 给「一次事务里既读数据又读 revision」的调用方：`work` 拿到的 scope
 *     与 revision 属于同一个快照，不存在「读到 A 代数据、B 代 revision」。
 *   · `PRAGMA data_version` 只是**补充信号**（真 SQLite 上它反映别的连接的提交；内存替身没有这条
 *     PRAGMA，如实记 `no-pragma`，不编数字顶上）。主判据是 revision：它由本进程的写入维护，
 *     并且与业务写入同生共死。
 */
import { createWriteQueue, type WritePriority } from './sqlite/writeQueue.js'
import {
  SqliteError,
  type SqlParams,
  type SqliteDriverPort,
  type SqliteRunResult,
  type SqliteStatement,
  type SqliteTransactionScope,
} from './sqlite/driver.js'

/** revision 表名（单行表，`id` 恒为 1）。 */
export const REVISION_TABLE = 'revision'

/** revision 行的主键（只有这一行；业务代码不得删它 —— 删了下次 bump 会从 1 重新数）。 */
export const REVISION_ROW_ID = 1

/** 事务外写的处理策略（见文件头「事务外写怎么办」）。 */
export type OutsideTransactionPolicy = 'wrap' | 'reject'

/** `reject` 策略下错误 message 里的机器可读标记（`SqliteError.code` 仍是既有的 `state-transaction`）。 */
export const OUTSIDE_TRANSACTION_WRITE = 'outside-transaction-write'

/**
 * 是否「改数据」的语句：只认 `INSERT / UPDATE / DELETE / REPLACE`。
 * DDL（`CREATE` / `ALTER` / `PRAGMA` / 事务控制）不算 —— 建表不改变**已有数据**的内容，
 * 而 revision 的用途恰恰是「数据内容有没有变」。
 *
 * 已知边界：`exec()` 一次下发多语句时只看**第一条**（`'PRAGMA …; UPDATE …'` 认不出来）。
 * 写入一律走 `prepare().run()` 或事务，这条边界在仓内没有落点；要收紧得先拆多语句 exec。
 */
const isWriteStatement = (sql: string): boolean =>
  /^[\s(]*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)

/** 只认「能 prepare」的那一面：连接本身与事务句柄在这一点上同形。 */
type PreparedScope = { prepare(sql: string): Promise<SqliteStatement> }

/** 读一行 → 单调整数（读不到 / 形状不认识 ⇒ 从 0 起算，绝不抛「读不懂就当没变」）。 */
const readCounter = async (scope: PreparedScope): Promise<number> => {
  const statement = await scope.prepare(`SELECT value FROM ${REVISION_TABLE} WHERE id = ?`)
  const rows = await statement.all([REVISION_ROW_ID])
  const raw = rows[0]?.value
  const value = typeof raw === 'number' ? raw : Number(raw ?? 0)
  return Number.isFinite(value) ? value : 0
}

/**
 * 在给定作用域里把 revision +1 并落库。
 *
 * 传进来的永远是**当前事务的句柄**（或 `bump()` 自己开的那笔事务的句柄）：bump 必须与业务写入
 * 同生共死，所以它拿不到「连接本身」这个入口 —— 那正是上一版的漏洞所在。
 */
const bumpIn = async (scope: PreparedScope): Promise<void> => {
  const next = (await readCounter(scope)) + 1
  const statement = await scope.prepare(
    `INSERT OR REPLACE INTO ${REVISION_TABLE} (id, value) VALUES (?, ?)`,
  )
  await statement.run([REVISION_ROW_ID, next])
}

/** 补充信号：别的连接提交过 ⇒ 真 SQLite 上这个值会变（同连接写入**不会**，所以它单独不够）。 */
const readDataVersion = async (scope: PreparedScope): Promise<string> => {
  try {
    const statement = await scope.prepare('PRAGMA data_version')
    const rows = await statement.all([])
    const first = Object.values((rows[0] ?? {}) as Record<string, unknown>)[0]
    return typeof first === 'number' && Number.isFinite(first) ? String(first) : 'no-data'
  } catch {
    // 内存替身 / 老宿主没有这条 PRAGMA：如实记，不编一个数字顶上。
    return 'no-pragma'
  }
}

/**
 * 门禁视图（按底层驱动记忆化）：同一个库只有一个视图 —— 视图套视图既没意义，也让
 * 「把 raw 再传给 createRevisionStore」的解包无从下手。
 */
const guardedViews = new WeakMap<SqliteDriverPort, SqliteDriverPort>()
/** 视图 → 底层驱动。构造时解开，于是内部读写永远走真连接，不会被自己的门禁挡住。 */
const underlyingDriver = new WeakMap<SqliteDriverPort, SqliteDriverPort>()

const denyRawWrite = (how: string, sql: string): never => {
  throw new SqliteError(
    'state-transaction',
    `raw 只读门禁：${how} 拒绝下发写语句（${sql}）—— 写入必须经包装后的 driver，否则这次改动不进 revision`,
  )
}

/** 事务内的只读视图：写语句一律拒（读语句原样透传）。 */
const readOnlyScope = (tx: SqliteTransactionScope): SqliteTransactionScope => ({
  exec: async (sql: string): Promise<void> => {
    if (isWriteStatement(sql)) {
      denyRawWrite('raw.transaction().exec', sql)
    }
    return tx.exec(sql)
  },
  prepare: async (sql: string): Promise<SqliteStatement> => {
    if (isWriteStatement(sql)) {
      denyRawWrite('raw.transaction().prepare', sql)
    }
    return tx.prepare(sql)
  },
})

/** `RevisionStore.raw`：只读门禁视图（读口 / 诊断能用，写库当场抛）。 */
const readOnlyView = (driver: SqliteDriverPort): SqliteDriverPort => {
  const existing = guardedViews.get(driver)
  if (existing !== undefined) {
    return existing
  }
  const view: SqliteDriverPort = {
    exec: async (sql: string): Promise<void> => {
      if (isWriteStatement(sql)) {
        denyRawWrite('raw.exec', sql)
      }
      return driver.exec(sql)
    },
    prepare: async (sql: string): Promise<SqliteStatement> => {
      if (isWriteStatement(sql)) {
        denyRawWrite('raw.prepare', sql)
      }
      return driver.prepare(sql)
    },
    transaction: async <T>(work: (scope: SqliteTransactionScope) => Promise<T>): Promise<T> =>
      driver.transaction(async (tx) => work(readOnlyScope(tx))),
    close: (): Promise<void> => driver.close(),
  }
  guardedViews.set(driver, view)
  underlyingDriver.set(view, driver)
  return view
}

/** 一次一致性读的结果：`revision` 与 `value` 来自同一个读事务（同一代快照）。 */
export type RevisionSnapshot<T> = {
  /** 本次读事务里读到的 revision（单调值，字符串形态）。 */
  readonly revision: string
  /** 跨连接补充信号（真 SQLite 有；内存替身记 `no-pragma`）。 */
  readonly dataVersion: string
  readonly value: T
}

export type RevisionStore = {
  /**
   * 包装后的驱动：**装配层必须把它（而不是原始驱动）交给各 feature**，
   * 否则那条写入路径不计入 revision（`raw` 上的门禁会在写库时当场炸）。
   */
  readonly driver: SqliteDriverPort
  /**
   * 隔离驱动：每次写/事务独立通过 `base.transaction` 串行排队，从不复用并发呼叫方的 `active`
   * 事务句柄（用于设置/遥测/计费等彼此独立的表，彻底避免跨任务句柄在关闭后被复用）。
   */
  readonly isolatedDriver: SqliteDriverPort
  /** 建表（幂等；`CREATE TABLE IF NOT EXISTS`，第二次调用下发 0 条 DDL）。 */
  ensure(): Promise<void>
  /** An independent transaction whose bound statements never join another operation. */
  isolatedTransaction?<T>(
    work: (scope: SqliteTransactionScope, revision: number) => Promise<T>,
    options?: { readonly priority?: WritePriority },
  ): Promise<T>
  /**
   * 读当前 revision（字符串形态 `<值>|<data_version>`，比较用等值即可）。
   * 采集前读一次、采集后读一次：不相等 ⇒ 采集期间有写入 ⇒ 重采（上限后 `stale` 失败关闭）。
   * 两个分量在**同一个读事务**里取，所以拿到的不是「A 代的计数 + B 代的 data_version」。
   */
  read(): Promise<string>
  /**
   * 一致性读：`work` 与 revision 在**同一个读事务**里执行 —— 采集数据与判据同属一个快照。
   * 这是「读 revision 与采集数据在同一读事务内」的正规入口；只读，不会推进 revision。
   */
  readConsistent<T>(
    work: (scope: SqliteTransactionScope, revision: string) => Promise<T>,
  ): Promise<RevisionSnapshot<T>>
  /** 手工记一次（重启后的对账 / 迁移收口用）。与 bump 本身在同一笔事务里提交。 */
  bump(): Promise<void>
  /** 原始驱动（**只读视图**：读口 / 诊断用；写入必须走 {@link RevisionStore.driver}）。 */
  readonly raw: SqliteDriverPort
  /** 事务外写的处理策略（`wrap` = 自动包事务，`reject` = 显式拒绝）。 */
  readonly outsideTransaction: OutsideTransactionPolicy
  /** 当前是否有本包装器开启的事务在进行（诊断 / 用例断言「没有嵌套」用）。 */
  inTransaction(): boolean
}

export type RevisionStoreInput = {
  readonly driver: SqliteDriverPort
  /**
   * 事务外写的处理策略，缺省 `'wrap'`（理由与代价见文件头「事务外写怎么办」）。
   * 生产取缺省：仓储里既有大量单条散写，拒绝会让它们整体不可用。
   */
  readonly outsideTransaction?: OutsideTransactionPolicy
}

/**
 * 造一个 revision 计数器（表 + 写入拦截 + 事务内自增）。**同一个库只造一个**：
 * 两个包装器各自计数会让「一次写入记两次」，虽然仍然单调，但会让采集期间的重采次数虚高。
 */
export const createRevisionStore = (input: RevisionStoreInput): RevisionStore => {
  // 传进来的可能是 base 驱动，也可能是别处 `raw` 的只读视图：门禁不是链，解开就好。
  const base = underlyingDriver.get(input.driver) ?? input.driver
  const policy: OutsideTransactionPolicy = input.outsideTransaction ?? 'wrap'
  let ensureOnce: Promise<void> | null = null
  /** 当前由 `driver.transaction` 开启的写入事务作用域（非 null ⇒ 写事务重入复用；只读事务与隔离写绝不劫持）。 */
  let active: SqliteTransactionScope | null = null
  /** 当前由 `read()` / `readConsistent()` 开启的只读快照作用域（仅嵌套只读复用，绝不与写事务共享句柄）。 */
  let activeRead: SqliteTransactionScope | null = null
  /** 串行化真正落到底层 `base.transaction` 的物理事务（支持 urgent 抢占等待中的 background 导入事务）。 */
  const physicalTxQueue = createWriteQueue()

  const enqueuePhysicalTransaction = async <T>(
    run: () => Promise<T>,
    priority: WritePriority = 'urgent',
  ): Promise<T> => {
    const release = await physicalTxQueue.acquire(priority)
    try {
      return await run()
    } finally {
      release()
    }
  }

  const ensure = (): Promise<void> => {
    if (active !== null || activeRead !== null) {
      // 事务里不建表：DDL 混进写入事务，回滚时连表一起没了（下一次 bump 又撞「表不存在」）。
      // 事务入口已经 ensure 过，这里直接返回。
      return Promise.resolve()
    }
    if (ensureOnce === null) {
      ensureOnce = base
        .exec(
          `CREATE TABLE IF NOT EXISTS ${REVISION_TABLE} (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`,
        )
        .catch((error: unknown) => {
          // 建表失败不能缓存成「已完成」：下一次读写要重试，也别把失败伪装成成功。
          ensureOnce = null
          throw error
        })
    }
    return ensureOnce
  }

  /**
   * 事务体：`BEGIN → 业务 SQL（含 outbox/journal）→ revision+1 → COMMIT`。
   *
   * `dirty` 只在事务内**真的执行过**写语句时置位，bump 放在 `work` 正常返回之后 ——
   * 于是「事务回滚」与「revision 回滚」是同一次回滚，不存在中间态。
   */
  const startTransaction = async <T>(
    work: (scope: SqliteTransactionScope) => Promise<T>,
    inherit: boolean,
    mode: 'read' | 'write' = 'write',
    priority?: WritePriority,
  ): Promise<T> =>
    enqueuePhysicalTransaction(async () => {
      await ensure()
      return base.transaction(async (tx) => {
      let dirty = false
      const scope: SqliteTransactionScope = {
        exec: async (sql: string): Promise<void> => {
          if (isWriteStatement(sql)) {
            dirty = true
          }
          return tx.exec(sql)
        },
        prepare: async (sql: string): Promise<SqliteStatement> => {
          const statement = await tx.prepare(sql)
          if (!isWriteStatement(sql)) {
            return statement
          }
          return {
            sql: statement.sql,
            run: async (params?: SqlParams): Promise<SqliteRunResult> => {
              // 置位在执行前：写失败时这笔事务反正整体回滚；反过来「记了却没写」只会多采一轮，
              // 是安全方向（少记才是撕裂的方向）。
              dirty = true
              return statement.run(params)
            },
            all: async (): Promise<never> => {
              throw new SqliteError('sql-unsupported', `事务内的写语句不能用 all()：${sql}`)
            },
            get: async (): Promise<never> => {
              throw new SqliteError('sql-unsupported', `事务内的写语句不能用 get()：${sql}`)
            },
          }
        },
      }
      if (inherit && mode === 'write') { active = scope }
      if (inherit && mode === 'read') { activeRead = scope }
      try {
        const value = await work(scope)
        // 业务写入全部成功之后、提交之前：计数与数据同生共死。
        if (mode === 'write' && dirty) {
          await bumpIn(tx)
        }
        return value
      } finally {
        if (inherit && mode === 'read') { activeRead = null }
        if (inherit && mode === 'write') { active = null }
      }
      }, priority === undefined ? undefined : { priority })
    }, priority ?? 'urgent')

  const transaction = async <T>(work: (scope: SqliteTransactionScope) => Promise<T>): Promise<T> => {
    await ensure()
    // Existing compound writers reuse an active scope. Isolated callers always queue on the base driver.
    return active === null ? startTransaction(work, true) : work(active)
  }

  /**
   * 事务外写：复用 / 自动包 / 拒绝。
   *
   * 事务进行中（`active !== null`）一律复用当前 scope —— 既不另开事务（嵌套 = 死锁），
   * 也不会让这笔写落在「没有计数」的连接上。
   */
  const outsideWrite = async <T>(
    how: string,
    run: (scope: SqliteTransactionScope) => Promise<T>,
  ): Promise<T> => {
    const inFlight = active
    if (inFlight !== null) {
      return run(inFlight)
    }
    if (policy === 'reject') {
      throw new SqliteError(
        'state-transaction',
        `${OUTSIDE_TRANSACTION_WRITE}: ${how} 不在事务里，拒绝执行（outsideTransaction='reject'）—— 请用 driver.transaction 包住写入`,
      )
    }
    return transaction(run)
  }

  const driver: SqliteDriverPort = {
    exec: async (sql: string): Promise<void> => {
      await ensure()
      if (!isWriteStatement(sql)) {
        return base.exec(sql)
      }
      return outsideWrite(`exec(${sql})`, (scope) => scope.exec(sql))
    },
    prepare: async (sql: string): Promise<SqliteStatement> => {
      await ensure()
      const statement = await base.prepare(sql)
      if (!isWriteStatement(sql)) {
        return statement
      }
      return {
        sql: statement.sql,
        run: (params?: SqlParams): Promise<SqliteRunResult> =>
          outsideWrite(`prepare(${sql}).run()`, async (scope) => {
            // 语句必须绑到本次事务的执行面才回得去：外层连接上跑的语句在排他事务里会等着
            // 事务结束再执行 —— 那就跑到事务外面去了（P0-05 的同一个坑）。
            const inTx = await scope.prepare(sql)
            return inTx.run(params)
          }),
        all: async (): Promise<never> => {
          throw new SqliteError('sql-unsupported', `写语句不能用 all()：${sql}`)
        },
        get: async (): Promise<never> => {
          throw new SqliteError('sql-unsupported', `写语句不能用 get()：${sql}`)
        },
      }
    },
    transaction,
    close: (): Promise<void> => base.close(),
  }

  const readTransaction = async <T>(work: (scope: SqliteTransactionScope) => Promise<T>): Promise<T> => {
    await ensure()
    return activeRead === null ? startTransaction(work, true, 'read') : work(activeRead)
  }

  const isolatedOutsideWrite = async <T>(
    how: string,
    run: (scope: SqliteTransactionScope) => Promise<T>,
  ): Promise<T> => {
    if (policy === 'reject') {
      throw new SqliteError(
        'state-transaction',
        `${OUTSIDE_TRANSACTION_WRITE}: ${how} 不在事务里，拒绝执行（outsideTransaction='reject'）—— 请用 driver.transaction 包住写入`,
      )
    }
    return startTransaction(run, false, 'write')
  }

  const isolatedDriver: SqliteDriverPort = {
    exec: async (sql: string): Promise<void> => {
      await ensure()
      if (!isWriteStatement(sql)) {
        return base.exec(sql)
      }
      return isolatedOutsideWrite(`exec(${sql})`, (scope) => scope.exec(sql))
    },
    prepare: async (sql: string): Promise<SqliteStatement> => {
      await ensure()
      if (!isWriteStatement(sql)) {
        return base.prepare(sql)
      }
      return {
        sql,
        run: (params?: SqlParams): Promise<SqliteRunResult> =>
          isolatedOutsideWrite(`prepare(${sql}).run()`, async (scope) => {
            const inTx = await scope.prepare(sql)
            return inTx.run(params)
          }),
        all: async (): Promise<never> => {
          throw new SqliteError('sql-unsupported', `写语句不能用 all()：${sql}`)
        },
        get: async (): Promise<never> => {
          throw new SqliteError('sql-unsupported', `写语句不能用 get()：${sql}`)
        },
      }
    },
    transaction: (work) => startTransaction(work, false, 'write'),
    close: (): Promise<void> => base.close(),
  }

  return {
    driver,
    isolatedDriver,
    raw: readOnlyView(base),
    outsideTransaction: policy,
    isolatedTransaction: (work, options) =>
      startTransaction(async (scope) => work(scope, await readCounter(scope)), false, 'write', options?.priority),
    inTransaction: () => active !== null || activeRead !== null,
    ensure,
    bump: async () => {
      await ensure()
      const inFlight = active
      if (inFlight !== null) {
        await bumpIn(inFlight)
        return
      }
      await enqueuePhysicalTransaction(async () => {
        await ensure()
        await base.transaction(async (tx) => {
          await bumpIn(tx)
        })
      })
    },
    read: async () => {
      await ensure()
      const pair = await readTransaction(async (scope) => {
        const revision = await readCounter(scope)
        const dataVersion = await readDataVersion(scope)
        return { revision, dataVersion }
      })
      return `${pair.revision}|${pair.dataVersion}`
    },
    readConsistent: async <T>(
      work: (scope: SqliteTransactionScope, revision: string) => Promise<T>,
    ): Promise<RevisionSnapshot<T>> => {
      await ensure()
      return readTransaction(async (scope) => {
        // 先读判据、再读数据，两步在同一个读事务里：读事务的快照在第一次读时定住，
        // 所以 work 读到的数据与这里读到的 revision 属于同一代。
        const revision = String(await readCounter(scope))
        const dataVersion = await readDataVersion(scope)
        const value = await work(scope, revision)
        return { revision, dataVersion, value }
      })
    },
  }
}
