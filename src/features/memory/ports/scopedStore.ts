/**
 * 会话记忆的存储端口（`session_memory` 表的端口形态）。
 *
 * **这是安全边界，不是约定**：端口里每一个方法都必须指名一个会话，
 * 而且没有任何方法能一次读到两条会话的记忆 ——
 * - 没有 `readAll()`（不带会话的「读全部」）；
 * - 没有 `listSessions()` / `countAll()`；
 * - 没有「清空整个库」。
 * 于是「把 A 会话的记忆读进 B 会话」在类型层面就写不出来；运行时再由
 * `assertEntriesInScope` 兜一层（实现串号时抛 `cross-session-entry`，而不是过滤掉）。
 *
 * 但**有** `writeAll(sessionId, entries)`：容量淘汰要求「先算后写」一次落盘，
 * 分两步（先删后写）中途失败会留下「少了一半记忆」的中间态。
 * 它的作用域仍然是单个会话 —— 传进来的 entries 只要有一条属于别人就抛错。
 */
import type { ScopedMemoryEntry } from '../domain/scope.js'
import type { SessionId } from '../domain/memoryRecord.js'

export type ScopedMemoryStorePort = {
  /** 该会话的全部记忆（按 `updatedAtMs` 升序：最早写入在前，容量淘汰与展示都按这个顺序） */
  readAll(sessionId: SessionId): Promise<readonly ScopedMemoryEntry[]>
  /** 该会话的某一条；没有就是 `undefined`（**不会**跨会话查找） */
  read(sessionId: SessionId, key: string): Promise<ScopedMemoryEntry | undefined>
  /** 整份替换该会话的记忆（容量淘汰后一次落盘）；entries 必须全部属于该会话 */
  writeAll(sessionId: SessionId, entries: readonly ScopedMemoryEntry[]): Promise<void>
  /**
   * 清掉该会话的全部记忆，返回删掉的条数。
   * 删会话时由 `SessionMemoryPort.dropSession` 调到（见 sessions 模块的删除联动）。
   */
  dropSession(sessionId: SessionId): Promise<number>
}
