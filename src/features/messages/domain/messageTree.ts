import type { Message, Session } from '../../../services/contracts/chat.js'

/**
 * 按 id 换掉一条消息，**保留它在树上的位置**。
 *
 * 为什么这条规则要单独存在：流式更新回复时只允许改回复内容（blocks / status / usage），
 * `parentId` 与 `selectedChildId` 必须保持它被挂上去那一刻的值。少了这条约束，一次 delta
 * 就能把用户切好的分支改成另一条 —— 表现是「聊着聊着历史跳到了另一版回答」，
 * 而数据层看起来完全合法。store 侧 `updateReply` 与 `pure/chatPlans.replaceReply` 是同一口径，
 * 这里是它们的公开版本，供 F03 收尾时复用（不再各写一份）。
 */
export const replaceMessage = (session: Session, message: Message): Session => ({
  ...session,
  messages: session.messages.map((item) =>
    item.id === message.id
      ? { ...message, parentId: item.parentId, selectedChildId: item.selectedChildId }
      : item
  ),
})
