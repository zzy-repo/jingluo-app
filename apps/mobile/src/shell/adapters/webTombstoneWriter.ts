/**
 * 删除会话的墓碑写入端 —— **Web 宿主**实现（#159）。
 *
 * 会话整屏（`app/(screen)/sessions.tsx`）的「删除」要求 `tombstones` 端口（`useSessionsScreen.ts:81`
 * `delete: [..., 'tombstones', ...]`）。过去壳装配故意不接，理由是「移动端没有 idb，写进别处等于空实现骗
 * `wired`」（见 `sessionsScreenWiring.ts` 旧注释）。但 Web 构建（`expo export`）的宿主就是浏览器：
 * IndexedDB 真实存在，`src/services/chat/protection/tombstoneStore.ts` 的 `recordTombstones` 正是 W10-04
 * 交付的**生产写端**（`deletionTombstoneWiring.ts` 头注释：「生产 = `tombstoneStore.recordTombstones`」），
 * 写入的 `chat-demo-deletion` 库就是恢复链路（`restoreIdb` / `backup.openRestoreRuntime`）读墓碑的那一个。
 *
 * 所以：有 IndexedDB 的宿主 → 接这条真写端（动态 import，原生包不带 idb）；没有（原生）→ 返回 `null`，
 * 端口保持缺失，界面照旧如实说「该功能暂不可用」。**不**用内存数组 / 设置键值表冒充落盘。
 */
import type { TombstoneWriterPort } from '../deletionTombstoneWiring.js'

type HostWithIndexedDb = { readonly indexedDB?: unknown }

/** 宿主有没有 IndexedDB（浏览器 / RNW 有；Hermes / 原生没有） */
export const hostHasIndexedDb = (host: HostWithIndexedDb = globalThis as HostWithIndexedDb): boolean =>
  host.indexedDB !== undefined && host.indexedDB !== null

/**
 * 解析当前宿主的墓碑写端；没有就 `null`（调用方据此不挂 `tombstones` 端口）。
 * `load` 只在真的要写时才被调用（动态 import），默认指向 `tombstoneStore.recordTombstones`。
 */
export const resolveTombstoneWriter = (
  host: HostWithIndexedDb = globalThis as HostWithIndexedDb,
  load: () => Promise<TombstoneWriterPort> = async () =>
    (await import('../../../../../src/services/chat/protection/tombstoneStore.js')).recordTombstones
): TombstoneWriterPort | null => {
  if (!hostHasIndexedDb(host)) {
    return null
  }
  return async (raw) => {
    const write = await load()
    return write(raw)
  }
}
