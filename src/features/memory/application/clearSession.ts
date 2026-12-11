/**
 * 清理一个会话的派生记忆：**只删派生**，原文一个字不动。
 *
 * 清理完再数一遍原文，是这条用例唯一诚实的证据：只断言「drop 被调过」证明不了原文还在。
 * 返回值把两个数字都带出来，调用方（设置页的「清空记忆」）可以直接展示
 * 「删了 N 条摘要，M 条消息未受影响」。
 */
import { MemoryError } from '../domain/errors.js'
import type { SessionId } from '../domain/memoryRecord.js'
import type { MemoryDeps } from '../ports/index.js'

export type ClearSessionResult = {
  readonly sessionId: SessionId
  readonly droppedEntries: number
  /** 清理之后仍然读得到的原文条数：派生删掉不影响它 */
  readonly originalTurnsIntact: number
}

export const clearSession = async (
  deps: MemoryDeps,
  sessionId: SessionId
): Promise<ClearSessionResult> => {
  if (sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '清理记忆必须指名会话')
  }

  const dropped = await deps.store.drop(sessionId)
  const originals = await deps.transcript.listTurns(sessionId)
  return { sessionId, droppedEntries: dropped, originalTurnsIntact: originals.length }
}
