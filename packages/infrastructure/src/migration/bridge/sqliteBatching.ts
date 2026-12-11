/**
 * D 线：目标库探测的**按批往返**底座（`sqliteTargetPorts.ts` 用它，不再逐条 `SELECT`）。
 *
 * ## 为什么单独一个文件
 *
 * `sqliteTargetPorts.ts` 里那段逻辑是「怎么判定」（存在性 / 摘要口径 / 哪条失败面必须抛），
 * 这里只回答「怎么把一批 id 变成一条 SQL」。两块分开，是为了让「批大小上限」这个数字只有一个定义点
 * —— 它同时被用例（对拍 / EXPLAIN QUERY PLAN）和生产读路径引用，抄成两份就会漂。
 *
 * ## 只做三件事
 *
 *  1. `uniqueIdsOrThrow`：**先**校验（空 id / 非法 id 拒绝）**再**去重，顺序仍是调用方给的顺序；
 *  2. `chunkIds`：按 {@link SQLITE_ID_BATCH_LIMIT} 切片，一片一条 SQL；
 *  3. `select*`：`WHERE … IN (?,?,…)` 的批量读，返回「id → 行」的映射（不在映射里 = 库里没有这一行）。
 *
 * ## 失败面（与旧逐条实现逐条对齐）
 *
 * 这里**不捕获任何异常**：一条批量 SQL 读失败就是整批失败，异常原样上抛给端口 →
 * 合并判定当场停，而不是「这一批里读不出来的那些当成目标库没有」。
 * 后者会把冲突判定退化成「全部新插入」，同一个 id 的两份不同内容互相覆盖（`nativePorts.ts` 合同第 2 条）。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'

/**
 * 一条 `IN (…)` 里最多绑多少个 `?`（**绑参个数**上限，不是「一批多少条业务数据」）。
 *
 * 定 256 的三条理由（换成别的数要能同时回答这三条）：
 *
 *  1. **驱动上限留余量**：SQLite 的 `SQLITE_MAX_VARIABLE_NUMBER` 在 3.32 之前默认是 **999**，
 *     之后是 32766。expo-sqlite 在 Android 上跟着系统 / 打包的 SQLite 走，没有可依赖的下界
 *     （本机实测 node:sqlite 3.51 能绑 32766，但真机不是这个版本）。256 落在最老默认值 999 的
 *     四分之一处，留足余量。
 *  2. **同仓口径**：`storage/sqlite/repository.ts` 的 `loadByKeys` 已经把「同一驱动上的批量 IN」
 *     定在 256（那里的注释是 `Stay below SQLite's portable bind-variable limit`）。
 *     探测端口跟仓储用同一个数，才不会出现「仓储敢绑 256、探测只敢绑 200」这种两套口径。
 *  3. **计划不退化**：实测 256 个 `?` 的 `IN` 仍然走主键索引（`SEARCH … USING COVERING INDEX …`），
 *     没有退化成全表扫 —— 证据在 `tests/unit/target-batching-parity.test.mjs` 的 EXPLAIN QUERY PLAN 断言里。
 */
export const SQLITE_ID_BATCH_LIMIT = 256

/** 空 id / 非法 id 的报错工厂（每条端口自己的文案不同，见 `sqliteTargetPorts.ts`）。 */
export type EmptyIdErrorOf = (id: unknown) => Error

/**
 * 校验 + 去重（保留**首次出现**的顺序）。
 *
 * 校验放在任何查询之前：旧实现是「边查边校验」，所以第 2 个 id 非法时第 1 个已经查过了。
 * 判定结果完全相同（都抛第一个非法 id 的那个错），差别只是没有白跑一次查询。
 * 去重是这一次改动里唯一新增的「少查」理由：同一个 id 在入参里重复出现时，旧实现会把它读两遍
 * （结果一样），现在只读一遍 —— 返回值仍然是同一个 id → 同一个对象，不是两份拷贝。
 */
export const uniqueIdsOrThrow = (ids: readonly string[], errorOf: EmptyIdErrorOf): readonly string[] => {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) {
      throw errorOf(id)
    }
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    unique.push(id)
  }
  return unique
}

/** 按批大小切片（顺序不变；空列表 → 空批列表，调用方据此跳过查询）。 */
export const chunkIds = (
  ids: readonly string[],
  limit: number = SQLITE_ID_BATCH_LIMIT,
): readonly (readonly string[])[] => {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`chunkIds 的批大小必须是正整数，实际 ${String(limit)}`)
  }
  const batches: (readonly string[])[] = []
  for (let offset = 0; offset < ids.length; offset += limit) {
    batches.push(ids.slice(offset, offset + limit))
  }
  return batches
}

/** `IN` 的占位符组：`(?, ?, ?)`。`count` 必须 > 0（空批不建 SQL，见 `chunkIds`）。 */
const inPlaceholders = (count: number): string => `(${Array.from({ length: count }, () => '?').join(', ')})`

/**
 * 这批 id 里哪些在 `sessions` 里有行。
 *
 * 只读主键：`sessions.id` 是 `TEXT NOT NULL PRIMARY KEY`，`IN` 走 `sqlite_autoindex_sessions_1`，
 * 所以这条查询只碰索引、不碰 `payload`（几万条会话的表上也是同一条计划）。
 * **不读 `SELECT *`**：会话内容仍然只从 `repository.loadSession` 拿（那是唯一被证明过的读路径）。
 */
export const selectExistingSessionIds = async (
  driver: SqliteDriverPort,
  ids: readonly string[],
): Promise<ReadonlySet<string>> => {
  const existing = new Set<string>()
  for (const batch of chunkIds(ids)) {
    const rows = await (
      await driver.prepare(`SELECT id FROM sessions WHERE id IN ${inPlaceholders(batch.length)}`)
    ).all(batch)
    for (const row of rows) {
      // `sessions.id` 是 TEXT NOT NULL，类型收窄不会命中；写出来是为了不回退成 `as string`。
      if (typeof row.id === 'string') {
        existing.add(row.id)
      }
    }
  }
  return existing
}

/** `file_objects` 的探测行：判「有没有」+ 判走哪条摘要口径所需的**最小**列。 */
export type FileObjectProbeEntry = {
  /** 非空 = 原件在内容寻址仓（`storage_path` 是仓对象的投影）；`undefined` = 兼容窗口的 `bytes` 列。 */
  readonly storagePath: string | undefined
  /** 登记值（**不是**现算的字节摘要）。列类型不对就留 `undefined`，由端口按旧口径判失败。 */
  readonly sha256: string | undefined
  /** 登记长度（内容仓回读时用来比长度）。同样只做「是不是 number」的形状判读。 */
  readonly byteLength: number | undefined
}

/**
 * `bytes` 那一次批量读回来的行：原始字节 + **同一次**读到的 `storage_path` / `sha256` / `byte_length`。
 *
 * 为什么把元数据再带一份：见 `selectFileObjectBytes` 的注释（读到一半被内容仓迁移搬走）。
 */
export type FileObjectBytesProbe = FileObjectProbeEntry & {
  /** `undefined` = 这一行的 `bytes` 不是 BLOB（真损坏）。 */
  readonly bytes: Uint8Array | undefined
}

/**
 * 这批 id 在 `file_objects` 里的探测行（不在映射里 = 没有这一行）。
 *
 * 一次拿齐「存在性 + `storage_path` + `sha256` + `byte_length`」，替代旧实现里
 * 「先 `SELECT storage_path, sha256, byte_length`（内容仓口径）再 `SELECT attachment_id`（补一次存在性）」
 * 的两到三次往返。`bytes` 列**故意不在这里读**：内容仓口径下它永远是 0 字节占位，
 * 而兼容窗口口径下它是真原件（可能很大），混在同一条查询里就会把「只想知道有没有」变成「全量搬字节」。
 */
export const selectFileObjectEntries = async (
  driver: SqliteDriverPort,
  ids: readonly string[],
): Promise<ReadonlyMap<string, FileObjectProbeEntry>> => {
  const entries = new Map<string, FileObjectProbeEntry>()
  for (const batch of chunkIds(ids)) {
    const rows = await (
      await driver.prepare(
        `SELECT attachment_id, storage_path, sha256, byte_length FROM file_objects WHERE attachment_id IN ${inPlaceholders(batch.length)}`,
      )
    ).all(batch)
    for (const row of rows) {
      if (typeof row.attachment_id !== 'string') {
        continue
      }
      entries.set(row.attachment_id, {
        storagePath: typeof row.storage_path === 'string' && row.storage_path !== '' ? row.storage_path : undefined,
        sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
        byteLength: typeof row.byte_length === 'number' ? row.byte_length : undefined,
      })
    }
  }
  return entries
}

/**
 * 这批 id 的 `file_objects.bytes`（兼容窗口口径的原件字节）。
 *
 * 映射里没有键 = 行不在了（这一轮里被别人删掉），按「没有」处理；
 * 有键但 `bytes` 是 `undefined` = **行在、字节不是 BLOB**（真损坏，端口必须抛）。
 * 两种情形必须能分开，所以返回 `Map` 而不是 `Record`。
 *
 * 为什么连 `storage_path` / `sha256` / `byte_length` 也再读一次（而不是复用元数据那一趟）：
 * 两次查询之间**内容仓迁移可能刚好把原件搬走**（`storage_path` 从空变成非空、`bytes` 被清成 0 字节占位）。
 * 只看元数据那一趟的旧结论，就会把占位字节当成真原件算出一个错的摘要 —— 那是静默的语义错误，
 * 比抛错糟得多。带着这三列回来，端口就能按旧实现（`readFileObjectBytes`）的结论收场：
 * 没绑定内容仓就抛，绑定了就回读仓。
 *
 * 不做拷贝（旧路径 `readFileObjectBytes` 会 `Uint8Array.from` 一份）：这里唯一的消费方是 sha256，
 * 不写、不回传，复制一份等于白搬一次大字节。
 */
export const selectFileObjectBytes = async (
  driver: SqliteDriverPort,
  ids: readonly string[],
): Promise<ReadonlyMap<string, FileObjectBytesProbe>> => {
  const blobs = new Map<string, FileObjectBytesProbe>()
  for (const batch of chunkIds(ids)) {
    const rows = await (
      await driver.prepare(
        `SELECT attachment_id, bytes, storage_path, sha256, byte_length FROM file_objects WHERE attachment_id IN ${inPlaceholders(batch.length)}`,
      )
    ).all(batch)
    for (const row of rows) {
      if (typeof row.attachment_id !== 'string') {
        continue
      }
      blobs.set(row.attachment_id, {
        bytes: row.bytes instanceof Uint8Array ? row.bytes : undefined,
        storagePath: typeof row.storage_path === 'string' && row.storage_path !== '' ? row.storage_path : undefined,
        sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
        byteLength: typeof row.byte_length === 'number' ? row.byte_length : undefined,
      })
    }
  }
  return blobs
}