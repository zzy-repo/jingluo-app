/**
 * W10-04：删除墓碑的**落盘后端**（DS06 / DS07 / 10 §5.6）。
 *
 * 为什么必须是落盘而不是内存变量：W9-03 把「墓碑 → 恢复判定」接进了生产链路，但墓碑的来源一直是
 * 调用方手里的一个数组（默认还是空集）。内存墓碑的生命周期只有一次页面存活 —— 用户删了会话、
 * 关掉页面、再打开恢复页，墓碑就"没发生过"，旧快照里的会话照样被装回来（B12 的失效形态）。
 * 所以墓碑要跟着删除一起落盘，恢复时从盘上读，并且**读不出来不许当成"没有删除记录"**。
 *
 * 为什么是独立数据库 `chat-demo-deletion` 而不是往 `chat-demo-protection` 里加一张表：
 * `chat-demo-protection` 现在是 v1，加表就得 bump 版本号；任何还按 v1 打开的调用方
 * （`openProtectionRaw` / 其它进程里活着的旧页面）会在升级瞬间被 `VersionError` 打死（W9-03 的结论）。
 * 独立库 = 独立的版本轴，互不影响；`chat-demo`（现场库）更不碰，DB_VERSION 不动。
 *
 * 口径三条：
 *   1. **写入前校验**：走 `deletionContract.objectTombstone` / `scopeTombstone` / `readTombstone`，
 *      形状/版本/scope 不合法一律抛（不写半条、不猜字段）；
 *   2. **读取后重校验**：盘上字节可能来自旧版本、被截断、被手改 —— 每一条都重走 `readTombstone`，
 *      一条坏记录就让整次读取抛错（`TombstoneStoreError`）。调用方据此拒绝恢复，
 *      而不是把"读不出来"折成"本机没有墓碑"；
 *   3. **按 key 幂等**：同一 scope 的同一对象重复删除只覆盖那一条记录（删除事实以最后一次为准），
 *      不会长出重复条目把判定拖成线性扫描。
 *
 * 本模块不读时钟（`deletedAt` 由删除层注入）、不决定"删什么"（闭包回收在 `deletionContract`）。
 */

import { openDB, type IDBPDatabase } from 'idb'

import {
  objectTombstone,
  readTombstone,
  type DeletionReason,
  type DeletionTombstone,
} from './deletionContract.js'

/** 墓碑库名：与 `chat-demo` / `chat-demo-protection` 分开，独立版本轴。 */
export const TOMBSTONE_DB_NAME = 'chat-demo-deletion'
export const TOMBSTONE_DB_VERSION = 1
const TOMBSTONE_STORE = 'tombstones'

export type TombstoneStoreCode = 'indexeddb-unavailable' | 'tombstone-unreadable' | 'tombstone-write-failed'

/** 墓碑后端的失败：`code` 说明是哪一类（调用方据此给出"删不掉 / 判不了"以外的具体理由）。 */
export class TombstoneStoreError extends Error {
  readonly code: TombstoneStoreCode

  constructor(code: TombstoneStoreCode, detail: string) {
    super(`deletion tombstone store (${code}): ${detail}`)
    this.name = 'TombstoneStoreError'
    this.code = code
  }
}

/** 盘上一条记录：key 只是索引，墓碑本体在同一条里（读回时不依赖 key 重建语义）。 */
type StoredTombstone = { key: string; tombstone: DeletionTombstone }

/** 记录 key：scope 墓碑按 scope 唯一；对象墓碑按 (scope, object) 唯一。 */
const keyOf = (tombstone: DeletionTombstone): string =>
  tombstone.kind === 'scope'
    ? `scope|${tombstone.scopeId}`
    : `object|${tombstone.scopeId}|${tombstone.objectId ?? ''}`

export type TombstoneStoreHandle = {
  close(): void
  /** 追加墓碑（先校验后写；同一 key 覆盖为该对象的最新删除事实）。返回写入后的规范化记录。 */
  append(raw: readonly unknown[]): Promise<DeletionTombstone[]>
  /** 读回全部墓碑（逐条重校验）。任何一条读不懂 ⇒ 抛 `tombstone-unreadable`。 */
  readAll(): Promise<DeletionTombstone[]>
}

const openTombstoneDb = async (): Promise<IDBPDatabase> => {
  if (typeof indexedDB === 'undefined') {
    throw new TombstoneStoreError('indexeddb-unavailable', 'indexedDB is not available in this host')
  }
  return openDB(TOMBSTONE_DB_NAME, TOMBSTONE_DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(TOMBSTONE_STORE)) {
        db.createObjectStore(TOMBSTONE_STORE, { keyPath: 'key' })
      }
    },
  })
}

/** 读一条盘上记录并重校验。字段缺失 / 版本未知 / scope 未知都抛错（不"按现有字段尽量读"）。 */
const decodeRecord = (raw: unknown): DeletionTombstone => {
  if (raw === null || typeof raw !== 'object') {
    throw new TombstoneStoreError('tombstone-unreadable', 'stored tombstone record is not an object')
  }
  const record = raw as { key?: unknown; tombstone?: unknown }
  if (typeof record.key !== 'string' || record.key === '') {
    throw new TombstoneStoreError('tombstone-unreadable', 'stored tombstone record has no key')
  }
  try {
    const tombstone = readTombstone(record.tombstone)
    // key 与本体必须自洽：key 被手改过时（把 A 的墓碑挪到 B 名下）读回来就是错的归属。
    if (keyOf(tombstone) !== record.key) {
      throw new TombstoneStoreError('tombstone-unreadable', `tombstone key mismatch at "${record.key}"`)
    }
    return tombstone
  } catch (err) {
    if (err instanceof TombstoneStoreError) {
      throw err
    }
    throw new TombstoneStoreError('tombstone-unreadable', err instanceof Error ? err.message : String(err))
  }
}

/**
 * 打开墓碑库。读也是同一个入口 —— 首次读会建出空库（空的墓碑库 = 如实声明"本机没有删除记录"），
 * 与现场库不同：现场库读空会被当成"历史空"从而毁数据，墓碑库读空只是"没删过"。
 */
export const openTombstoneStore = async (): Promise<TombstoneStoreHandle> => {
  const db = await openTombstoneDb()
  return {
    close: () => db.close(),
    append: async (raw) => {
      // 先在内存里全部校验通过再落盘：一条坏墓碑不该让前几条已经写进去了。
      const tombstones = raw.map((entry) => readTombstone(entry))
      if (tombstones.length === 0) {
        return []
      }
      try {
        const tx = db.transaction(TOMBSTONE_STORE, 'readwrite')
        for (const tombstone of tombstones) {
          const record: StoredTombstone = { key: keyOf(tombstone), tombstone }
          await tx.store.put(record)
        }
        await tx.done
        return tombstones
      } catch (err) {
        throw new TombstoneStoreError('tombstone-write-failed', err instanceof Error ? err.message : String(err))
      }
    },
    readAll: async () => {
      const records: unknown[] = await db.getAll(TOMBSTONE_STORE)
      return records.map(decodeRecord)
    },
  }
}

/**
 * 便捷入口：写入若干墓碑后立刻关连接。删除层（会话永久删除 / 闭包回收 / 注销）可以直接调它，
 * 不必自己管连接生命周期。写入的 `deletedAt` 与 `scopeId` 必须由调用方给出（本层不猜）。
 */
export const recordTombstones = async (raw: readonly unknown[]): Promise<DeletionTombstone[]> => {
  const store = await openTombstoneStore()
  try {
    return await store.append(raw)
  } finally {
    store.close()
  }
}

/** 一次对象删除 = 一条墓碑。`collected` 是闭包回收一并带走的对象（见 `deletionContract`）。 */
export const recordObjectDeletion = async (input: {
  objectId: string
  scopeId: unknown
  deletedAt: number
  reason?: DeletionReason
  collected?: readonly string[]
}): Promise<DeletionTombstone[]> =>
  recordTombstones([
    objectTombstone({
      objectId: input.objectId,
      reason: input.reason ?? 'session-delete',
      deletedAt: input.deletedAt,
      scopeId: input.scopeId,
      collected: input.collected ?? [],
    }),
  ])

/**
 * 恢复判定用的读取入口：读全部墓碑（逐条重校验）。
 * 读不出来**必须抛** —— 折成空集就等于把"本机删除记录坏掉了"说成"本机没删过东西"，随即复活数据。
 */
export const readPersistedTombstones = async (): Promise<DeletionTombstone[]> => {
  const store = await openTombstoneStore()
  try {
    return await store.readAll()
  } finally {
    store.close()
  }
}
