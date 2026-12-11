import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionMemoryPort } from '../ports/sessionMemory.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：删除会话 —— **连同该会话的记忆一起清理**（上游 #399 / #701 的联动口径）。
 *
 * 顺序是刻意固定的，每一步都为了一种失败态：
 * 1. **先 open**：删除一个不存在的 id 必须报出来，不能当成功（一次误删重试会被记成两次成功，
 *    问题在数据层再也查不出来）。
 * 2. **再清记忆**：清理失败 → **会话不删**，返回 `session-memory-clear-failed`。
 *    如果反过来先删会话，那一刻记忆还挂在会话 id 上，而会话没了就再也没有入口去清它 ——
 *    「会话没了、记忆还在、且再也清不掉」正是这一条要防的状态。
 * 3. **最后删会话**：这一步失败时记忆已经清空，是**明确的部分失败**
 *    （`session-delete-partial`，消息里带已清理条数），绝不是「成功」也不是「什么都没发生」。
 *    这一态可以重试删除（会话还在），且不会留下清不掉的记忆。
 *
 * 「同一事务语义」怎么表达：本用例只经端口（`SessionStorePort` / `SessionMemoryPort`）读写，
 * 不碰 SQL、不 import 任何存储实现；真正的跨表事务由装配层把两个端口实现成同一事务域来保证。
 * 用例这一层的承诺是**顺序与失败态**：任何一步失败都不会返回 ok。
 *
 * 跨域协调（附件原件回收 / 进行中请求中止 / 墓碑）不在这里：按 05 §4 的边界，
 * 那是装配层用会话删除事件去做的事，F01 只负责会话元数据与它自己的记忆段。
 */
export type DeleteSessionOutcome = {
  readonly id: string
  readonly memory: {
    /** 记忆是否真的清理过（端口缺省时为 false：**没接记忆就别说清过**） */
    readonly cleared: boolean
    /** 清掉的记忆条数（供上层提示「已清理 N 条」） */
    readonly droppedEntries: number
  }
}

export const checkSessionForDeletion = async (
  ports: { store: SessionStorePort },
  sessionId: string,
): Promise<SessionResult<string>> => {
  const opened = await openSession(ports, sessionId)
  if (opened.ok) {
    return sessionOk(sessionId)
  }

  // The summary projection can still identify an older session whose messages
  // cannot be decoded. Delete by that exact persisted ID without hydrating it.
  if (opened.error.code === 'session-store-failed') {
    try {
      const summaries = await ports.store.loadSessionSummaries()
      if (summaries.some((summary) => summary.id === sessionId)) {
        return sessionOk(sessionId)
      }
    } catch {
      return opened
    }
  }
  return opened
}

export const deleteSession = async (
  ports: { store: SessionStorePort; memory?: SessionMemoryPort },
  sessionId: string
): Promise<SessionResult<DeleteSessionOutcome>> => {
  const opened = await checkSessionForDeletion(ports, sessionId)
  if (!opened.ok) {
    return opened
  }

  const memory = ports.memory
  let droppedEntries = 0
  if (memory !== undefined) {
    try {
      droppedEntries = await memory.dropSession(sessionId)
    } catch (error) {
      return sessionFail(
        'session-memory-clear-failed',
        `dropSession memory failed, 会话未删除: ${describeError(error)}`,
        sessionId
      )
    }
  }

  try {
    await ports.store.deleteSession(sessionId)
  } catch (error) {
    return sessionFail(
      'session-delete-partial',
      `deleteSession failed after memory cleared (${droppedEntries} entries dropped), 会话仍在: ${describeError(error)}`,
      sessionId
    )
  }
  return sessionOk({
    id: sessionId,
    memory: { cleared: memory !== undefined, droppedEntries },
  })
}
