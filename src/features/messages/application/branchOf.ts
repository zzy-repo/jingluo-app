import { getVisibleMessages } from '../../../services/chat/pureMessages.js'
import type { Message, Session } from '../../../services/contracts/chat.js'
import { messageFail, messageOk, type MessageResult } from '../domain/result.js'

/**
 * 用例：取某条消息所在的分支（根 → 该消息的祖先链）。
 *
 * 为什么不直接返回 `getVisibleMessages`：可见路径只覆盖「当前选中的那条」。
 * 展示历史版本、把某个旧回答拉进上下文、导出单条分支时，需要的是一条**被切走的**
 * 兄弟版本自己的祖先链 —— 那只能按 parentId 反向回溯。
 *
 * 防环：parentId 被写坏成互相指向时，回溯会死循环；用「链长不超过消息总数」兜住，
 * 超了就按断链处理（返回已收集的部分），绝不让一次展示把页面卡死。
 */
export const branchOf = (session: Session, messageId: string): MessageResult<Message[]> => {
  const visible = getVisibleMessages(session)
  const at = visible.findIndex((item) => item.id === messageId)
  if (at >= 0) {
    return messageOk(visible.slice(0, at + 1))
  }
  const byId = new Map(session.messages.map((item) => [item.id, item]))
  const chain: Message[] = []
  let cursor = byId.get(messageId)
  while (cursor && chain.length <= session.messages.length) {
    chain.unshift(cursor)
    const parentId = cursor.parentId
    cursor = parentId ? byId.get(parentId) : undefined
  }
  if (chain.length === 0) {
    return messageFail('message-not-found', `消息 ${messageId} 不在会话 ${session.id} 里`, {
      sessionId: session.id,
      messageId,
    })
  }
  return messageOk(chain)
}
