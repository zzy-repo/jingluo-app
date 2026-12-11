import type { Session } from '../../../services/contracts/chat.js'
import { chatFail, chatOk, describeError, type ChatResult } from '../domain/result.js'
import type { ChatPorts } from './ports.js'

/**
 * 读一条会话。判定「不存在」的两条与 F01 的 openSession 同口径（记录缺失 / id 对不上），
 * 但返回 F03 自己的失败码：编排层不需要也不应该理解 F01 的失败词表。
 */
export const loadSessionOrFail = async (
  ports: ChatPorts,
  sessionId: string
): Promise<ChatResult<Session>> => {
  let session: Session | undefined
  try {
    session = await ports.store.loadSession(sessionId)
  } catch (error) {
    return chatFail('chat-store-failed', `loadSession failed: ${describeError(error)}`, sessionId)
  }
  if (!session || session.id !== sessionId) {
    return chatFail('chat-session-not-found', `会话 ${sessionId} 不在存储里`, sessionId)
  }
  return chatOk(session)
}
