import { appendBranch } from '../../../services/chat/pureMessages.js'
import type { Message, Session } from '../../../services/contracts/chat.js'
import { describeError, messageFail, messageOk, type MessageResult } from '../domain/result.js'
import type { MessageClock } from '../ports/clock.js'
import type { SessionExistencePort } from '../ports/existence.js'

/**
 * 用例：把若干条消息追加到 `parentId` 之下，并选中这条新分支。
 *
 * 三件事里只有第一件不是纯逻辑：
 *   1. **会话存活**：会话已被删除时拒绝（否则消息落进一个谁也读不到的 id，下次载入就丢了）；
 *   2. id 冲突：新消息 id 与已有 id 重复会直接破坏树（可见路径遍历会走错）；
 *   3. `updatedAt` 推进：由注入的时钟给，不用存储侧时间。
 * 树本身的变换**复用** `pureMessages.appendBranch`，不在这里重写一份分支规则。
 */
export const appendMessage = async (
  ports: { sessions: SessionExistencePort; clock: MessageClock },
  input: { session: Session; parentId: string | null; messages: readonly Message[] }
): Promise<MessageResult<Session>> => {
  const first = input.messages[0]
  if (!first) {
    return messageFail('message-append-rejected', '没有要追加的消息', { sessionId: input.session.id })
  }
  const existing = new Set(input.session.messages.map((item) => item.id))
  const duplicate = input.messages.find((item) => existing.has(item.id))
  if (duplicate) {
    return messageFail('message-append-rejected', `消息 id 与已有消息冲突：${duplicate.id}`, {
      sessionId: input.session.id,
      messageId: duplicate.id,
    })
  }
  let alive: boolean
  try {
    alive = await ports.sessions.exists(input.session.id)
  } catch (error) {
    return messageFail('message-store-failed', `exists failed: ${describeError(error)}`, {
      sessionId: input.session.id,
    })
  }
  if (!alive) {
    return messageFail('session-gone', `会话 ${input.session.id} 已被删除，拒绝追加消息`, {
      sessionId: input.session.id,
    })
  }
  const next = appendBranch(input.session, input.parentId, [...input.messages])
  return messageOk({ ...next, updatedAt: ports.clock.now() })
}
