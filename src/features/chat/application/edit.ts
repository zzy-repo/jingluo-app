import { planEdit } from '../../../services/chat/pure/chatPlans.js'
import { chatFail, type ChatResult } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import { runRound, type BeforeRoundSettles, type RoundOutcome } from './runRound.js'

/**
 * 用例：改一条提问，并**立刻按改后的提问重发一轮**（同父新增版本 + 新回答 + 落盘 + 流式）。
 *
 * 为什么这个用例必须存在（而不是「F02 改消息树 + 界面自己决定要不要重发」）：
 *   · 旧版编辑提问的入口只有一个 —— `services/chat/orchestrators/streamOrchestrator.ts:377`
 *     的 `editMessage`，它做的是 `planEdit` + `commitRound`：`planEdit`
 *     （`pure/chatPlans.ts:149`）一次就产出「提问的新版本 + 一条 pending 回复」两条消息，
 *     `commitRound` 再落盘 + `streamReply`。也就是说「编辑」在原产品里**从来不是纯改文本**，
 *     它等于「改完立刻再问一次」。只搬 F02 那一半，用户看到的就是「改完的提问进去了，
 *     但没有任何回答、也没有任何东西在生成」—— 按了发送却像没发出去。
 *   · 只靠 F03 已有的三个计划函数凑不出这件事：`planRegenerate` 要求目标位置上是一条
 *     assistant（改完只剩提问，必被拒），`planSend` 会在可见路径**末尾**再追加一条新提问
 *     （同一句话出现两遍），`planContinue` 要求末条是可续写的回答。所以必须在用例层补齐。
 *
 * 与 `regenerateRound` 逐项同构：读会话 → 计划函数（拒绝就显式失败，不静默）→ `runRound`
 * （占用 / 先落盘再发请求 / 流式 / 收尾 / 再落盘 / 释放）。计划函数拒绝（目标不是 user、
 * 或 trim 后为空且没有附件）时返回 `chat-round-not-allowed`，界面据此保留编辑态并说明原因。
 */
export const editRound = async (
  ports: ChatPorts,
  input: {
    sessionId: string
    messageId: string
    content: string
    streamRoundId?: string
    billingRoundId?: string
    attempt?: number
    providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
    beforeSettles?: BeforeRoundSettles
    onInitialPersisted?: (plan: NonNullable<ReturnType<typeof planEdit>>) => void
  }
): Promise<ChatResult<RoundOutcome>> => {
  const loaded = await loadSessionOrFail(ports, input.sessionId)
  if (!loaded.ok) {
    return loaded
  }
  const plan = planEdit(loaded.value, input.messageId, input.content, ports.plan)
  if (!plan) {
    return chatFail(
      'chat-round-not-allowed',
      `消息 ${input.messageId} 不是可编辑的提问（或正文为空且没有附件）`,
      input.sessionId
    )
  }
  return runRound(ports, plan, () => input.onInitialPersisted?.(plan), input.streamRoundId, undefined, {
    ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
    ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
    ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
  })
}
