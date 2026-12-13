import { appendBranch, getVisibleMessages } from '../../../services/chat/pureMessages.js'
import type { Session, UserMessage } from '../../../services/contracts/chat.js'
import { messageFail, messageOk, type MessageResult } from '../domain/result.js'
import type { MessageClock, MessageIdPort } from '../ports/clock.js'

/**
 * 用例：编辑一条提问（新增同父版本，**不覆盖**原消息）。
 *
 * 为什么不就地改：分支树里「版本」的语义是「同一个父节点下的另一条子消息」。
 * 就地改会让旧回答与后续对话失去它们对应的问题，用户也就再也切不回原提问
 * （与 store 的 `editMessage` / `pure/chatPlans.planEdit` 同一口径）。
 *
 * 拒绝条件与 planEdit 一致：目标不是用户消息、或 trim 后为空且没有附件。
 * 这里不生成回复 —— 是否立刻重发是 F03 chat 的编排，F02 只改消息树。
 */
export const editMessage = (
  ports: { clock: MessageClock; ids: MessageIdPort },
  input: { session: Session; messageId: string; content: string; files?: readonly UserMessage['files'][number][] }
): MessageResult<{ session: Session; message: UserMessage }> => {
  const path = getVisibleMessages(input.session)
  const previous = path.find((item) => item.id === input.messageId)
  if (previous?.role !== 'user') {
    return messageFail('message-not-found', `消息 ${input.messageId} 不是当前路径上的提问`, {
      sessionId: input.session.id,
      messageId: input.messageId,
    })
  }
  const text = input.content.trim()
  const files = input.files === undefined ? previous.files : [...input.files]
  if (!text && files.length === 0) {
    return messageFail('message-edit-rejected', '内容 trim 后为空且没有附件，拒绝新增版本', {
      sessionId: input.session.id,
      messageId: input.messageId,
    })
  }
  const message: UserMessage = {
    id: ports.ids.next(),
    role: 'user',
    content: text,
    // 附件缺省沿用原提问，支持编辑时携带新上传附件。
    files,
    createdAt: ports.clock.now(),
  }
  const next = appendBranch(input.session, previous.parentId ?? null, [message])
  return messageOk({ session: { ...next, updatedAt: ports.clock.now() }, message })
}
