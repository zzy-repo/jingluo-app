import { isTitleAcceptable, normalizeTitle } from '../domain/session.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：重命名会话。
 *
 * 先 open 再 rename：不在存储里的 id 必须变成明确失败，而不是「写进一条谁也不认识的标题」
 * （IDB 的 put 会直接造出只有摘要、没有消息的孤儿记录）。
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
  const opened = await openSession(ports, sessionId)
  if (!opened.ok) {
    return opened
  }
  try {
    await ports.store.renameSession(sessionId, title)
  } catch (error) {
    return sessionFail('session-store-failed', `renameSession failed: ${describeError(error)}`, sessionId)
  }
  return sessionOk({ id: sessionId, title })
}
