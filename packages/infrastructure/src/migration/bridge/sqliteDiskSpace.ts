/**
 * D 线：`DiskSpacePort` 的**真实现**（宿主读数 + SQLite 可复用页，双份来源）。
 *
 * ## 为什么这里不能只写「SQLite 实现」
 *
 * `ports.ts` 对 `DiskSpacePort` 的要求是「返回可用字节数；查不出来必须抛错 —— 不知道余量就开始写，
 * 等于赌不会满」。而**文件系统还剩多少字节根本不在 SQLite 端口里**：`SqliteDriverPort` 只有
 * `exec` / `prepare` / `transaction` / `close`，没有任何「磁盘余量」的概念。所以真实现必须是两段：
 *
 *  1. **宿主读数（真值方向）**：注入的 `probe()`（原生 = `readAvailableDiskSpaceBytes()`，即
 *     `expo-file-system` 的 `Paths.availableDiskSpace`；Web = `navigator.storage.estimate()`）。
 *     读不到（`null` / `undefined` / 非有限 / 负数）**一律抛**，不编一个数字替它。
 *  2. **SQLite 可复用页（零成本增量）**：`PRAGMA page_size × PRAGMA freelist_count` = 数据库文件里
 *     已经分配、可以原地重写的字节数。写 staging 行时这部分**不需要**新磁盘，所以把它加到宿主读数上
 *     是准确的「还能写多少」而不是乐观估计。这段是唯一真正落在 `SqliteDriverPort` 上的部分，
 *     读不出来就按 0 计（少算 = 失败关闭方向，绝不因为一个诊断查询把整笔事务炸掉）。
 *
 * 之前没有任何真实现：`nativeRuntime.ts` 里只有一个「永远抛」的 `unknownDiskSpace()` 兜底，
 * 于是原生宿主只要不自己写一份，迁移就永远是 `insufficient-space`。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import type { DiskSpacePort } from './ports.js'

/**
 * 宿主剩余空间读数。
 *
 * 返回 `null` / `undefined` = 这台宿主**不知道**（原生属性取不到、浏览器没有 `estimate`）。
 * 语义与 `readAvailableDiskSpaceBytes` 的注释一致：读不到就是不知道，不许编。
 */
export type FreeSpaceProbe = () => Promise<number | null | undefined>

export type SqliteDiskSpaceOptions = {
  /** 宿主读数。**不给 = 查不出余量**，`freeBytes()` 直接抛（失败关闭）。 */
  readonly probe?: FreeSpaceProbe
  /**
   * 是否把 SQLite 可复用页计入可用空间。默认 `true`（写进同一个库文件的 staging 行会先吃这部分）。
   * 置 `false` = 只信宿主读数的保守口径。
   */
  readonly includeReusablePages?: boolean
}

/** 读一个 PRAGMA 的**第一列**数值（列名大小写不保证，所以按位置取）。读不出来返回 `undefined`。 */
const pragmaNumber = async (
  driver: Pick<SqliteDriverPort, 'prepare'>,
  name: string,
): Promise<number | undefined> => {
  try {
    const row = await (await driver.prepare(`PRAGMA ${name}`)).get()
    if (row === undefined) {
      return undefined
    }
    const value = Object.values(row)[0]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    // 诊断性读取：读不到只是「少算一部分空间」，属于失败关闭方向，不因此让迁移整轮失败。
    return undefined
  }
}

/** `page_size × freelist_count`：库文件内可原地重写的字节数。 */
export const sqliteReusableBytes = async (driver: Pick<SqliteDriverPort, 'prepare'>): Promise<number> => {
  const pageSize = await pragmaNumber(driver, 'page_size')
  const freePages = await pragmaNumber(driver, 'freelist_count')
  if (pageSize === undefined || freePages === undefined) {
    return 0
  }
  const bytes = pageSize * freePages
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0
}

/** 校验宿主读数：不知道就抛（合同原文：「查不出来必须抛」）。 */
const requireFreeBytes = (raw: number | null | undefined): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new Error(
      `磁盘余量不可用（宿主返回 ${String(raw)}）：拒绝在「不知道还剩多少空间」的情况下开始迁移`,
    )
  }
  return Math.floor(raw)
}

/**
 * 真实现：宿主读数 + 库内可复用页。
 *
 * `freeBytes()` 在**没有**可用读数时抛错；`pipeline.ts` 会把它记成 `insufficient-space`，
 * 于是「查不出余量」与「余量不足」都是**拒绝开始**，不会写一个字。
 */
export const createSqliteDiskSpacePort = (
  driver: Pick<SqliteDriverPort, 'prepare'>,
  options: SqliteDiskSpaceOptions = {},
): DiskSpacePort => {
  const includeReusablePages = options.includeReusablePages !== false
  const probe = options.probe

  return {
    freeBytes: async () => {
      if (probe === undefined) {
        throw new Error(
          '磁盘余量不可用：SQLite 端口读不到文件系统剩余空间，宿主必须注入 FreeSpaceProbe（原生 readAvailableDiskSpaceBytes / Web navigator.storage.estimate）',
        )
      }
      const host = requireFreeBytes(await probe())
      const reusable = includeReusablePages ? await sqliteReusableBytes(driver) : 0
      const total = host + reusable
      return Number.isFinite(total) ? total : host
    },
  }
}

/**
 * 明确「这台宿主查不出余量」的端口：调用即抛。
 *
 * 为什么不返回 `Number.MAX_SAFE_INTEGER`：那正是本仓库反复出现的病灶 —— 把「不知道」写成
 * 「足够」，于是磁盘满在写入中途炸开，留下半迁移。查不出就必须是拒绝开始。
 */
export const createUnavailableDiskSpacePort = (reason: string): DiskSpacePort => ({
  freeBytes: async () => {
    throw new Error(`磁盘余量不可用：${reason}`)
  },
})
