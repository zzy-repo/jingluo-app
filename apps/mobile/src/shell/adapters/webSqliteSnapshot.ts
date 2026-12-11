/**
 * Web 宿主上的「SQLite 快照仓库」（Issue #155）：把整库 JSON 快照存进 IndexedDB 的一个键。
 *
 * 为什么复用 `ByteStore`（`filePortIdb.ts` 的 `createIdbByteStore`）而不是另写一份 IDB 代码：
 * 仓库里已经有一个「IDB 一个对象存储、键 → 字节」的实现，且它每次操作都自己开关连接、写事务
 * `oncomplete` 才算完成（故障可见）。快照就是一段 UTF-8 文本，编成字节存进去即可 ——
 * 再写第二份 IDB 打开/升级/事务代码，只会多一处「两边行为不一样」的地方。
 *
 * 为什么是 IndexedDB 而不是 localStorage：会话正文会长大，localStorage 的 5MB 配额按**整库**
 * 计算，写满时是 `QuotaExceededError`（写失败 = 用户看到「发消息失败」）。IDB 没有这个硬顶。
 *
 * 失败面：宿主没有 IDB（`factory` 为空）时 `createIdbByteStore` 每次操作都抛 `unavailable`，
 * 本适配器不吞它 —— 驱动会把这次写当成失败返回给上层，宁可报「存不下」，也不要假装存下了。
 */
import type { ByteStore } from '@jingluo/contracts/files'
import type { SqliteStatePersistence } from '@jingluo/infrastructure/storage/sqlite/persistentDriver'

/**
 * 快照在字节存储里的键。
 *
 * 命名沿用原生库文件名（`expoSqliteDriver({ databaseName: 'jingluo-main.db' })`），
 * 让「这份快照代表哪个库」在排查时一眼可读；后缀 `.snapshot.json` 明确它不是 SQLite 文件、
 * 不能被外部工具当数据库打开。
 */
export const WEB_SQLITE_SNAPSHOT_KEY = 'jingluo-main.db.snapshot.json'

const decode = (value: unknown): string | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value === 'string') {
    return value
  }
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value)
  }
  if (value instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(value))
  }
  // 类型对不上 = 这个键被别的代码写坏了。不猜、不当空库：让启动序列看到错误。
  throw new Error(
    `Web SQLite 快照的类型非法（期望 Uint8Array，实际 ${Object.prototype.toString.call(value)}）`
  )
}

export const createWebSqliteSnapshot = (
  store: ByteStore,
  key: string = WEB_SQLITE_SNAPSHOT_KEY
): SqliteStatePersistence => {
  const encoder = new TextEncoder()
  return {
    load: async (): Promise<string | null> => decode(await store.get(key)),
    save: async (text: string): Promise<void> => {
      await store.put(key, encoder.encode(text))
    },
  }
}
