import type { Session } from '../../../services/contracts/chat.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：打开会话（带消息）。
 *
 * 判定「不存在」有两条，缺一条都会漏：
 *   1. 存储返回 undefined —— 常规情况；
 *   2. 存储返回了对象但 `id` 对不上 —— 被写坏的记录，或适配器把 `{}` 当结果交了出来。
 * 第 2 条是负向对照要挡的伪成功：以前这种对象会被当成「一个没有消息的空会话」渲染出去，
 * 用户发出下一条消息时才会发现历史全没了。
 */
export const openSession = async (
  ports: { store: SessionStorePort },
  sessionId: string
): Promise<SessionResult<Session>> => {
  let session: Session | undefined
  try {
    session = await ports.store.loadSession(sessionId)
  } catch (error) {
    return sessionFail('session-store-failed', `loadSession failed: ${describeError(error)}`, sessionId)
  }
  if (!session || session.id !== sessionId) {
    return sessionFail('session-not-found', `session ${sessionId} 不在存储里`, sessionId)
  }
  return sessionOk(session)
}
