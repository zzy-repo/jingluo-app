import { selectVersion as selectVersionPure } from '../../../services/chat/pureMessages.js'
import type { Session } from '../../../services/contracts/chat.js'
import { messageFail, messageOk, type MessageResult } from '../domain/result.js'
import type { MessageClock } from '../ports/clock.js'

/**
 * 用例：切换当前路径上某个节点的兄弟版本（恢复该版本原本选中的后续分支）。
 *
 * 失败关闭：纯函数在「id 不存在 / 不是当前路径上的兄弟版本」时**原样返回入参**，
 * 那在调用方看来和「切换成功」长得一样。这里把它翻译成 `message-not-found`，
 * 因为「点了切换但界面没变」正是最难查的那种假成功。
 */
export const selectMessageVersion = (
  ports: { clock: MessageClock },
  input: { session: Session; messageId: string }
): MessageResult<Session> => {
  const next = selectVersionPure(input.session, input.messageId)
  if (next === input.session) {
    return messageFail('message-not-found', `消息 ${input.messageId} 不是可切换的兄弟版本`, {
      sessionId: input.session.id,
      messageId: input.messageId,
    })
  }
  return messageOk({ ...next, updatedAt: ports.clock.now() })
}
