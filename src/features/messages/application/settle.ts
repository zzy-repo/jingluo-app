import { settleReply as settleReplyImpl, getReplyText } from '../../../services/chat/pure/reply.js'
import type { AssistantMessage } from '../../../services/contracts/chat.js'
import type { MessageClock } from '../ports/clock.js'

/** 一轮的终态：只有这三种能落盘（pending / streaming 是过程中的状态）。 */
export type SettledStatus = 'done' | 'stopped' | 'error'

export type SettleOutcome = {
  reply: AssistantMessage
  status: SettledStatus
  /** 本轮是否有可展示的正文（被拒绝/空回答时调用方据此决定提示，不靠再读一遍 blocks） */
  hasText: boolean
}

/**
 * 用例：给回复收尾（写终态、封口未结束的思考块、按 stopReason 决定要不要保留内容）。
 *
 * **实现复用** `services/chat/reply.ts` 的 `settleReply`：拒绝回答时丢掉思考与正文、
 * 未封口的思考块补 endedAt —— 这些是线上已经验过的语义，不能在这里另写一份。
 * 这里额外给出 `hasText`，因为「这一轮到底有没有内容」是 F03 收尾时必须判的事，
 * 让调用方自己去拼 blocks 就会各写一遍（并各自漏掉 isTemplate 等口径）。
 */
export const settleReply = (
  ports: { clock: MessageClock },
  input: { reply: AssistantMessage; status: SettledStatus; error?: AssistantMessage['error'] }
): SettleOutcome => {
  const reply = settleReplyImpl(input.reply, input.status, ports.clock.now(), input.error)
  return { reply, status: input.status, hasText: getReplyText(reply) !== '' }
}
