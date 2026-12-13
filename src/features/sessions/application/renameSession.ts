import { isTitleAcceptable, normalizeTitle } from '../domain/session.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：重命名会话。
 *
 * 优先走 `loadSessionMeta` 单行主键存在性校验（O(1)，避免几千条消息的大会话在改名前
 * 先把整棵 `messages` / `message_blocks` 全量反序列化进内存）；
 * 若仓储未提供 `loadSessionMeta`，回退到 `openSession` 保证不在存储里的 id 明确失败而不造孤儿记录。
 */
export const renameSession = async (
  ports: { store: SessionStorePort },
  sessionId: string,
  rawTitle: string
): Promise<SessionResult<{ id: string; title: string }>> => {
  const title = normalizeTitle(rawTitle)
  if (!isTitleAcceptable(title)) {
    return sessionFail('session-title-empty', '标题 trim 后为空，拒绝写入', sessionId)
  }
  if (typeof ports.store.loadSessionMeta === 'function') {
    let meta: Awaited<ReturnType<NonNullable<SessionStorePort['loadSessionMeta']>>>
    try {
      meta = await ports.store.loadSessionMeta(sessionId)
    } catch (error) {
      return sessionFail('session-store-failed', `loadSessionMeta failed: ${describeError(error)}`, sessionId)
    }
    if (meta === undefined) {
      return sessionFail('session-not-found', `session ${sessionId} 不在存储里`, sessionId)
    }
  } else {
    const opened = await openSession(ports, sessionId)
    if (!opened.ok) {
      return opened
    }
  }
  try {
    await ports.store.renameSession(sessionId, title)
  } catch (error) {
    return sessionFail('session-store-failed', `renameSession failed: ${describeError(error)}`, sessionId)
  }
  return sessionOk({ id: sessionId, title })
}
