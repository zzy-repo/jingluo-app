/**
 * 会话作用域（scope）—— 记忆按会话隔离的**唯一表达方式**。
 *
 * 上游口径（#399 / #701）：记忆改为**按会话隔离存储**，每个会话只读自己那段；
 * 主键是 `sessionId:key` 复合，`sessionId` 索引只用于「按会话取全量 / 整批删除」。
 *
 * 三段代码把这件事写成结构而不是约定：
 * 1. `ScopedMemoryEntry.sessionId` 是记录的一部分：一条记忆**天生**知道自己属于谁。
 * 2. 端口（`ports/scopedStore.ts`）里每个方法都必须指名一个会话，**没有**跨会话方法，
 *    也没有「不传会话就读全部」的形态 —— 跨会话读取在类型上就写不出来。
 * 3. 运行时再兜一层：存储吐回一条别人的记录 → 抛 `cross-session-entry`（不是过滤掉）。
 *    过滤会让串号 bug 永远看不见，而串号的后果是「A 会话的记忆被 B 会话读到」，属于隐私事故。
 */
import { MemoryError } from './errors.js'
import type { SessionId } from './memoryRecord.js'

/**
 * 一条会话记忆（对应 `session_memory` 表的一行：`session_id` + `memory_key` 复合主键）。
 *
 * `content` 是原文/用户写入的记忆正文，`derivedSummary` 是派生摘要（可为空）。
 * 向量列（`vector BLOB`）不在这里建模：本工作包只覆盖「按会话隔离 + 容量 + 单条上限」，
 * 向量检索口径不在范围内。
 */
export type ScopedMemoryEntry = {
  readonly sessionId: SessionId
  readonly key: string
  readonly content: string
  readonly derivedSummary: string | null
  /** 写入时刻（毫秒）：容量淘汰按它排「最早写入的」 */
  readonly updatedAtMs: number
}

/** 复合主键的分隔符。选 `:` 是因为它不出现在会话 id / 记忆 key 的合法取值里（下面会校验）。 */
export const SCOPE_SEPARATOR = ':'

/** 会话 id 必须点名：没有会话就没有「按会话隔离」可言（fail-closed，不猜一个默认会话）。 */
export const requireSessionId = (sessionId: SessionId): SessionId => {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '记忆操作必须指名会话')
  }
  return sessionId
}

/** 记忆 key 必须点名：空 key 会把「同一会话的所有记忆」压成一个槽，后写覆盖先写。 */
export const requireMemoryKey = (key: string): string => {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new MemoryError('memory-key-required', '记忆条目必须有名（key 不能为空）')
  }
  return key
}

/**
 * 复合主键 `sessionId:key`。
 *
 * 为什么两侧都不许含分隔符：含了就**无法无歧义地拆回去**（`a:b` + `c` 与 `a` + `b:c` 同键）。
 * 与其留一个「看起来能拆、其实拆错」的键，不如当场拒绝（`composite-key-invalid`）。
 */
export const scopedKey = (sessionId: SessionId, key: string): string => {
  requireSessionId(sessionId)
  requireMemoryKey(key)
  if (sessionId.includes(SCOPE_SEPARATOR) || key.includes(SCOPE_SEPARATOR)) {
    throw new MemoryError(
      'composite-key-invalid',
      `会话 id / 记忆 key 不得包含 ${SCOPE_SEPARATOR}（复合主键无法无歧义拆分）`
    )
  }
  return `${sessionId}${SCOPE_SEPARATOR}${key}`
}

/** 把复合主键拆回 (sessionId, key)；拆不开（没有分隔符）即拒绝。 */
export const parseScopedKey = (composite: string): { sessionId: SessionId; key: string } => {
  const at = typeof composite === 'string' ? composite.indexOf(SCOPE_SEPARATOR) : -1
  if (at <= 0 || at === composite.length - 1) {
    throw new MemoryError('composite-key-invalid', `复合主键 ${String(composite)} 不是 sessionId:key 形态`)
  }
  return { sessionId: composite.slice(0, at), key: composite.slice(at + 1) }
}

/**
 * 作用域断言：这批记录必须**全部**属于 `sessionId`，否则抛 `cross-session-entry`。
 *
 * 调用点有两类：存储实现刚读出一批行之后（防止实现串号），以及写入前（防止写进别人的槽）。
 */
export const assertEntriesInScope = (
  sessionId: SessionId,
  entries: readonly ScopedMemoryEntry[]
): void => {
  requireSessionId(sessionId)
  for (const entry of entries) {
    if (entry.sessionId !== sessionId) {
      throw new MemoryError(
        'cross-session-entry',
        `会话 ${sessionId} 的范围内出现了 ${entry.sessionId} 的记忆（key=${entry.key}）`
      )
    }
  }
}
