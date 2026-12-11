import { createWriteQueue, type WritePriority } from './writeQueue.js'
/**
 * 可持久化的 SQLite 驱动：**内存引擎 + 宿主存储快照**（Issue #155）。
 *
 * 为什么需要它：浏览器里没有一把能用的真 SQLite —— `expo-sqlite` 的 Web 实现要 worker + wasm，
 * 实测打开库就失败（`journal_mode`），于是 Web 装配分支只能用 `createMemorySqliteDriver()`。
 * 内存驱动写得再真（约束、事务、回滚都真判），**它也没有盘**：会话写完就只存在于这个进程里，
 * 页面一刷新就一条不剩 —— 这不是「写失败」，也不是「读失败」，是**根本没有持久层**。
 *
 * 本文件补的就是这一层，并且刻意不引入第二套数据模型：
 *   · 写：每次**真正改动数据**的调用（`exec` / 语句 `run()` / 提交成功的事务）之后，
 *     把整库倒成一份 JSON 快照交给宿主存储（`save`）；
 *   · 读：第一次用到驱动时先把快照装回引擎（`load`），其后所有 SQL 语义仍由内存引擎真判；
 *   · 语义不变：约束、事务边界、失败面（`SqliteError`）一律沿用内存引擎，
 *     落盘失败时，在写锁内恢复写前内存状态，再抛出原始错误。
 *
 * 三条设计纪律：
 *  1. **写穿（write-through）**：改动数据的调用要等落盘完成才返回。理由与 `KeyValueStore` 的
 *     `guardWrite` 同源：对外说「发成功了」，就必须已经在盘上；否则报成功而丢数据，是最坏的一种。
 *  2. **写有顺序**：本实例的写入串行排队（urgent可越过尚未开始的background，每8次让行），事务回调、落盘和失败回滚都在同一个写锁内完成。
 *  3. **不猜**：快照读不出来（JSON 坏、版本不符）就抛错，由启动序列决定怎么处理；
 *     不静默当空库启动 —— 那等于替用户删了数据。
 *
 * 多标签页（PER-01 修复）：同一站点的多个标签页共用**同一个**快照键，各自持有一份内存库。以前每个标签页
 * 只在首次用到时装载一次，之后每次写都把「自己内存里的整库」写回，后写的把先写的整库覆盖 —— 另一个标签页
 * 新建的会话刷新后整条消失。现在每次**写**（`exec` / 语句 `run` / 事务）都是：
 *   抢跨标签页独占锁（Web Locks）→ 读存储里的快照文本 → 与本实例「上次装载/落盘的文本」不同就先重载
 *   （别的标签页写过）→ 再执行本次写 → 落盘 → 放锁。
 * 没有 Web Locks 的宿主退化为进程内互斥 + 同样的「写前比对并重载」：窗口比有锁时大（两个标签页恰好在
 * 同一毫秒级窗口内交错 load/save 仍可能互相覆盖），但不会再出现「整个会话期间都不看存储」的覆盖。
 * 存储里的快照读不出来（JSON 坏）时本次写**失败**且不覆盖它 —— 不替用户删数据。
 * 快照文本格式一字未改（旧快照照常装回，没有新字段，不需要迁移）。
 *
 * 取舍（如实）：读（`all` / `get`）不抢锁也不重载，所以一个长期开着的标签页看到的可能是旧视图，直到它自己
 * 下一次写（写前会重载）或页面刷新；这只影响「看见」，不影响「丢数据」。事务体运行期间持有锁 —— 事务体内
 * 不要再经外层 `driver.exec` / 语句句柄写（会自锁），要用事务给的 `scope`（仓储本来就是这样）。
 *
 * 仍未覆盖：大库的写放大（每次改动都序列化整库，PER-04）、加密与磁盘满。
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
// ⚠ 关于这条 import 的事实（审阅时请别按文件名误判）：`memoryDriver` 在这里**不是测试替身**，而是 Web 端
// 真实使用的 SQL 引擎外壳 —— 本驱动用 `inner.engine.dumpState()/loadState()` 把内存库写穿到 IDB 快照
// （用户的 `jingluo-main.db.snapshot.json` 就走这条路径）。`scripts/check-mono-boundaries.mjs` 的
// FAKE_PATTERN 按文件名把 `memoryDriver` 判为替身，但它对相对说明符先走 MONO-CROSS-PKG-REL 分支 `continue`，
// 所以这条相对 import 目前**不会**被 MONO-NO-FAKE-IN-PROD 检出（已知盲区，见 AGENTS.md「Phase 5 收口状态」）；
// 本文件没有登记任何门禁例外。若将来盲区被补上，应把「引擎外壳」与「内存实现」按职责分开命名后再放行，
// 而不是在门禁里给本文件开例外（技术债，owner：存储基础设施）。
import { createMemorySqliteDriver } from './memoryDriver.js'
import type { EngineDump } from './sql/engine.js'

/** Web Locks 的最小形状（`navigator.locks` 天然满足；单测注入假实现）。 */
export type SnapshotLockManager = {
  request<T>(name: string, options: { readonly mode: 'exclusive' }, callback: (lock: unknown) => Promise<T>): Promise<T>
}

/** 跨标签页写锁的名字（只是锁名，不是存储键；与快照键无关）。 */
export const SNAPSHOT_WRITE_LOCK_NAME = 'jingluo-main.db.snapshot.write'

export type SqliteWriteMetric = Readonly<{ kind: 'queue' | 'write'; queueMs: number; writeMs: number; operation: string }>

export type PersistentSqliteDriverOptions = {
  /** 跨标签页锁。缺省取 `globalThis.navigator.locks`；传 `null` = 明确不用（退化为进程内互斥）。 */
  readonly locks?: SnapshotLockManager | null
  /** Optional timings for foreground write queue delay and snapshot persistence work. */
  readonly writeMetrics?: Readonly<{ observe(event: SqliteWriteMetric): void }>
}

const defaultLocks = (): SnapshotLockManager | null => {
  const nav = (globalThis as { navigator?: { locks?: SnapshotLockManager } }).navigator
  return nav?.locks !== undefined && typeof nav.locks.request === 'function' ? nav.locks : null
}

/**
 * 快照的宿主存储面。实现由装配层注入（Web = IndexedDB 的一个键；CI = 内存字符串）。
 * 只有两个动作：读出全部 / 覆盖写入。**没有**「部分更新」——整库快照本来就只有整体语义。
 */
export type SqliteStatePersistence = {
  /** 读上一次的快照；`null` = 这个宿主还没有快照（首次启动），不是错误。 */
  load(): Promise<string | null>
  /** 覆盖写入快照。失败要抛（调用方会把它当成这次写操作的失败）。 */
  save(text: string): Promise<void>
}

export type PersistentSqliteDriver = SqliteDriverPort & {
  readonly writeMetrics?: PersistentSqliteDriverOptions['writeMetrics']
  /** 装载完成（首次用到驱动时触发，也可由启动序列显式等待）。 */
  ready(): Promise<void>
  /** 立即落盘（关闭前、或宿主切后台前用）。没有未落盘的改动时是 no-op。 */
  flush(): Promise<void>
}

export const createPersistentSqliteDriver = (
  persistence: SqliteStatePersistence,
  options: PersistentSqliteDriverOptions = {},
): PersistentSqliteDriver => {
  /** 当前内存引擎。别的标签页写过之后会被**整体换掉**（`loadState` 只接受空库），所以是 `let`。 */
  let inner = createMemorySqliteDriver()
  let ready: Promise<void> | null = null
  let closed = false
  /** 本实例**上次装载 / 落盘**的快照文本：既是「没变就不重复写」的指纹，也是「别人有没有写过」的比对基准。 */
  let lastSavedText: string | null = null
  const locks = options.locks === undefined ? defaultLocks() : options.locks
  /** 进程内互斥的队尾（无 Web Locks 时是唯一的互斥；有锁时也保证本实例内的写不交错）。 */
  const writeQueue = createWriteQueue()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  const parseDump = (text: string): EngineDump => {
    try {
      return JSON.parse(text) as EngineDump
    } catch (error) {
      // 坏快照不静默当空库：那等于替用户把会话删了。抛出去，让调用方看到失败。
      throw new SqliteError(
        'sql-unsupported',
        `持久化快照无法解析（${error instanceof Error ? error.message : String(error)}）：拒绝以空库启动 / 覆盖它，避免看起来像「数据丢了」`,
      )
    }
  }

  /** 用快照整体替换内存引擎。 */
  const replaceEngine = async (dump: EngineDump): Promise<void> => {
    const next = createMemorySqliteDriver()
    next.engine.loadState(dump)
    const previous = inner
    inner = next
    await previous.close()
  }

  const adopt = async (text: string): Promise<void> => {
    await replaceEngine(parseDump(text))
    lastSavedText = text
  }

  /**
   * 装载快照。第一次调用把 `persistence.load()` 的结果装进引擎，之后的调用复用同一个 promise
   * （并发首次调用不会读两遍，也不会把同一份快照装两次）。
   */
  const ensureReady = (): Promise<void> => {
    if (ready === null) {
      ready = (async () => {
        const text = await persistence.load()
        if (text === null || text === '') {
          return
        }
        await adopt(text)
      })()
      // 失败后允许重试：把缓存清掉，下一次调用重新装载（否则一次瞬时读取失败会把整个会话生命周期钉死）
      void ready.catch(() => {
        ready = null
      })
    }
    return ready
  }

  /** 写前同步：存储里的快照与我上次装载/落盘的不同 = 别的标签页写过 ⇒ 先重载，再在它之上写。 */
  const syncFromStore = async (): Promise<void> => {
    const text = await persistence.load()
    if (text === null || text === '' || text === lastSavedText) {
      return
    }
    await adopt(text)
  }

  const observeWrite = (event: SqliteWriteMetric): void => {
    try {
      // Metrics must never affect persistence or retain the write queue.
      void Promise.resolve(options.writeMetrics?.observe(event)).catch(() => undefined)
    } catch { /* Synchronous observer failures are also isolated. */ }
  }

  /** 把当前内存整库倒成快照写进宿主存储（内容没变就不写）。必须在写锁内调用。 */
  const persist = async (): Promise<void> => {
    if (closed) {
      return
    }
    const startedAt = Date.now()
    const text = JSON.stringify(inner.engine.dumpState())
    if (text === lastSavedText) {
      return
    }
    await persistence.save(text)
    lastSavedText = text
    observeWrite({ kind: 'write', queueMs: 0, writeMs: Date.now() - startedAt, operation: 'sqlite-snapshot' })
  }

  /**
   * 一次「写」的完整临界区：进程内互斥 → 跨标签页独占锁 → 写前同步 → 本次写 → 落盘。
   * `work` 返回 `dirty`：没改数据就不落盘。
   */
  const guardedWrite = async <T>(work: () => Promise<{ readonly value: T; readonly dirty: boolean }>, priority: WritePriority = 'urgent'): Promise<T> => {
    assertOpen()
    await ensureReady()
    assertOpen()
    const queuedAt = Date.now()
    const release = await writeQueue.acquire(priority)
    try {
      const queueMs = Date.now() - queuedAt
      observeWrite({ kind: 'queue', queueMs, writeMs: 0, operation: 'sqlite-write' })
      const critical = async (): Promise<T> => {
        await syncFromStore()
        const beforeWrite = inner.engine.dumpState()
        const { value, dirty } = await work()
        if (dirty) {
          try {
            await persist()
          } catch (error) {
            await replaceEngine(beforeWrite)
            throw error
          }
        }
        return value
      }
      return locks === null ? await critical() : await locks.request(SNAPSHOT_WRITE_LOCK_NAME, { mode: 'exclusive' }, critical)
    } finally {
      release()
    }
  }

  const exec = (sql: string): Promise<void> =>
    guardedWrite(async () => {
      await inner.exec(sql)
      return { value: undefined, dirty: true }
    })

  /** 语句句柄**不绑定**具体引擎：重载会换引擎，所以每次执行时才取当前引擎 prepare。 */
  const statement = (sql: string): SqliteStatement => ({
    sql,
    run: (params: SqlParams = []): Promise<SqliteRunResult> =>
      guardedWrite(async () => ({ value: await (await inner.prepare(sql)).run(params), dirty: true })),
    all: async (params: SqlParams = []): Promise<SqlRow[]> => {
      assertOpen()
      await ensureReady()
      assertOpen()
      return await (await inner.prepare(sql)).all(params)
    },
    get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
      assertOpen()
      await ensureReady()
      assertOpen()
      return await (await inner.prepare(sql)).get(params)
    },
  })

  const transaction = <T>(work: (tx: SqliteTransactionScope) => Promise<T>, options: { readonly priority?: WritePriority } = {}): Promise<T> =>
    guardedWrite(async () => {
      let dirty = false
      const scope: SqliteTransactionScope = {
        exec: async (sql: string): Promise<void> => {
          dirty = true
          // 事务内直接打引擎（不经过外层 `exec`）：快照统一在**提交成功之后**落一次
          await inner.exec(sql)
        },
        prepare: async (sql: string): Promise<SqliteStatement> => {
          const base = await inner.prepare(sql)
          return {
            sql: base.sql,
            run: async (params: SqlParams = []): Promise<SqliteRunResult> => {
              dirty = true
              return await base.run(params)
            },
            all: (params?: SqlParams) => base.all(params),
            get: (params?: SqlParams) => base.get(params),
          }
        },
      }
      const value = await inner.transaction(async () => await work(scope))
      return { value, dirty }
    }, options.priority)

  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    await flush().catch(() => undefined)
    await writeQueue.close()
    closed = true
    await inner.close()
  }

  const flush = (): Promise<void> => guardedWrite(async () => ({ value: undefined, dirty: true }))

  return {
    exec,
    prepare: async (sql: string): Promise<SqliteStatement> => {
      assertOpen()
      await ensureReady()
      assertOpen()
      return statement(sql)
    },
    transaction,
    close,
    ready: ensureReady,
    flush,
    ...(options.writeMetrics === undefined ? {} : { writeMetrics: options.writeMetrics }),
  }
}
