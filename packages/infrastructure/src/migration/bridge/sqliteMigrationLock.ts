/**
 * D 线：**跨进程**互斥的实现（主库里的租约表），以及「进程内队列 + 跨进程租约」的合成端口。
 *
 * ## 为什么 `lock.ts` 不够
 *
 * `lock.ts` 的默认实现是**进程内** FIFO 队列（它自己的文件头也写明了这一点：跨进程的文件锁
 * 「属于宿主装配的事」）。可现实里同一份 `jingluo-main.db` 会被不止一个 JS 运行时打开：
 * 宿主 RN 实例、启动期 WebView（Capacitor 壳）/ Web 页面（同一个 Web 存储目录）、
 * 以及救援/重试路径所在的另一个运行时。两条迁移任务如果各拿一把进程内锁，等于**没有锁**：
 * 两边都读到「目标库还没有这条会话」，然后各自写入，后写的那份按主键 upsert 覆盖先写的
 * （`created_at` / `updated_at` / `file_objects` 行全部错位，见 `lock.ts` 文件头）。
 *
 * ## 实现：主库里一张租约表
 *
 * `bridge_lock` 的 `key` 是主键，`owner` 是「谁持有」，`expires_at` 是租约到期时刻。
 * 抢锁是**一条** upsert：
 *
 * ```sql
 * INSERT INTO bridge_lock (key, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)
 *   ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, …
 *   WHERE bridge_lock.expires_at <= ?      -- ← 只允许抢「已过期」的锁
 * ```
 *
 * 它在 SQLite 里是一条原子语句：跨连接（= 跨进程）由 SQLite 的文件级写锁仲裁，
 * 抢到的那一方 `changes === 1`，另一方 `changes === 0`。
 *
 * 三条与数据安全直接相关的取舍：
 *
 *  1. **租约而不是永久锁**：进程被 kill 时不会留下「永远解不开的锁」（那会让用户再也迁不了）。
 *     代价是「被杀进程的锁在租约到期前仍占着」——表现为下一个进程**等一会儿再抛错**，
 *     而不是同时写库。宁可迁移晚几分钟，也不能两份写入交错。
 *  2. **等不到就抛**：`waitMs` 内抢不到 ⇒ 抛错（调用方应报「另一个实例正在迁移」）。
 *     绝不「拿不到锁就硬跑」。
 *  3. **进程内仍先排队**：`createSqliteMigrationLock` 前面套一层 `createSerialMigrationLock`。
 *     同进程的三个调用方（启动 / 重试 / 后台补迁）因此是**排队**（第二个进去时目标库已提交，
 *     会得到 `already-migrated`），而不是第二条直接抛错。跨进程才用租约去争。
 *
 * ## 已知边界（写进报告，不当成已解决）
 *
 *  · `MigrationLockPort.release` 是**同步**签名（`() => void`），所以释放租约只能 fire-and-forget：
 *    释放失败时租约要等到 `expiresAt` 才失效，其它进程在此期间会等一轮再抛错。安全的失败方向
 *    （不会双写），但会表现为「重试要等一会儿」。
 *  · 宿主用 `expo-sqlite` 的排他事务时，抢锁语句与业务写入可能落在不同连接上；租约表保证的是
 *    「同一时刻只有一个迁移在跑」，不保证「写入与抢锁同事务」——后者由 `pipeline.ts` 的顺序约束
 *    （先写 journal running、再 staging、再 committed_at）与按主键 upsert 兜住。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { createSerialMigrationLock, type MigrationLockPort } from './lock.js'

/** 物理表名（带前缀，与 `bridge_stg_*` / `bridge_journal` 同族）。 */
export const BRIDGE_LOCK_TABLE = 'bridge_lock'

/** 默认锁键：一条固定键就够（全局只有一个迁移入口）。 */
export const BRIDGE_LOCK_KEY = 'bridge-migration'

export const BRIDGE_LOCK_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${BRIDGE_LOCK_TABLE} (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    owner TEXT NOT NULL CHECK (length(owner) > 0),
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
]

/** 建表（幂等）。 */
export const ensureBridgeLockSchema = async (executor: { exec(sql: string): Promise<void> }): Promise<void> => {
  for (const statement of BRIDGE_LOCK_SCHEMA_STATEMENTS) {
    await executor.exec(statement)
  }
}

export type SqliteMigrationLockOptions = {
  readonly driver: SqliteDriverPort
  /** 锁键（默认 {@link BRIDGE_LOCK_KEY}）。 */
  readonly key?: string
  /** 持有者标识。默认随机；用例注入固定值以便断言「谁持有」。 */
  readonly owner?: string
  /** 租约时长（毫秒，默认 10 分钟）。进程被杀后最多这么久别人才能接手。 */
  readonly leaseMs?: number
  /** 最多等多久（毫秒，默认 30 秒）。`0` = 不等待，抢不到立即抛。 */
  readonly waitMs?: number
  /** 轮询间隔（毫秒，默认 250）。 */
  readonly pollMs?: number
  readonly now?: () => number
  /** 等待用的 sleep（注入是为了让用例不必真的等 250ms）。 */
  readonly sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

let ownerCounter = 0
const defaultOwner = (): string => {
  ownerCounter += 1
  const uuid = globalThis.crypto?.randomUUID?.()
  return `${typeof uuid === 'string' ? uuid : 'bridge-owner'}-${ownerCounter}`
}

/**
 * 只有跨进程租约的端口（不含进程内队列）。
 *
 * 直接用它的前提是「一个进程里只会有一个调用方」；否则请用 {@link createSqliteMigrationLock}。
 */
export const createSqliteLeaseLock = (options: SqliteMigrationLockOptions): MigrationLockPort => {
  const driver = options.driver
  const key = options.key ?? BRIDGE_LOCK_KEY
  const owner = options.owner ?? defaultOwner()
  const leaseMs = options.leaseMs ?? 10 * 60 * 1000
  const waitMs = options.waitMs ?? 30 * 1000
  const pollMs = options.pollMs ?? 250
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep

  const tryAcquire = async (at: number): Promise<boolean> => {
    const statement = await driver.prepare(
      `INSERT INTO ${BRIDGE_LOCK_TABLE} (key, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
         WHERE ${BRIDGE_LOCK_TABLE}.expires_at <= ?`,
    )
    const result = await statement.run([key, owner, at, at + leaseMs, at])
    return result.changes === 1
  }

  return {
    acquire: async () => {
      const startedAt = now()
      for (;;) {
        let acquired = false
        try {
          acquired = await tryAcquire(now())
        } catch (error) {
          // 另一个连接正持有写锁（SQLITE_BUSY）也算「没抢到」：这本来就是互斥的表现。
          // 但只有**写冲突类**的错能这样处理；其它错（表不存在 / 语法错）必须立刻冒泡，
          // 否则会变成一个永远在等、永远等不到的循环。
          const message = error instanceof Error ? error.message : String(error)
          if (!/busy|locked/i.test(message)) {
            throw error
          }
        }
        if (acquired) {
          let released = false
          return () => {
            if (released) {
              return
            }
            released = true
            // 见文件头「已知边界」：release 是同步签名，删除只能发起后不等待。
            void (async () => {
              try {
                const statement = await driver.prepare(
                  `DELETE FROM ${BRIDGE_LOCK_TABLE} WHERE key = ? AND owner = ?`,
                )
                await statement.run([key, owner])
              } catch {
                // 释放失败 ⇒ 租约到期后自然失效。不把错误抛回业务（此时业务已经做完了）。
              }
            })()
          }
        }
        if (now() - startedAt >= waitMs) {
          throw new Error(
            `另一个实例正在进行迁移（${BRIDGE_LOCK_TABLE}.${key} 的租约还没过期）：本次不开始，避免两份写入交错`,
          )
        }
        await sleep(pollMs)
      }
    },
  }
}

/**
 * 宿主应该用的互斥端口：**进程内排队 + 跨进程租约**。
 *
 * 顺序不可颠倒：先拿进程内队列（同进程的调用方按先来后到排队、不会有人被抛错），
 * 再去争外部租约（跨进程只让一个进去）。反过来会让同进程的两个调用方互相抛错。
 */
export const createSqliteMigrationLock = (options: SqliteMigrationLockOptions): MigrationLockPort => {
  const serial = createSerialMigrationLock()
  const lease = createSqliteLeaseLock(options)
  return {
    acquire: async () => {
      const releaseSerial = await serial.acquire()
      // 租约抢不到（别的进程在跑）时**必须**先交还进程内队列，否则同进程后续调用会永久卡住。
      const releaseLease = await lease.acquire().catch((error: unknown) => {
        releaseSerial()
        throw error
      })
      return () => {
        releaseLease()
        releaseSerial()
      }
    },
  }
}
