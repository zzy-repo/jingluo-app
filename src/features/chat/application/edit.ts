import { planEdit, type SendFile } from '../../../services/chat/pure/chatPlans.js'
import type { Session } from '../../../services/contracts/chat.js'
import { chatFail, type ChatResult } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import { executeRound, withRoundCancellation, type BeforeRoundSettles, type RoundOutcome } from './runRound.js'

/**
 * 用例：改一条提问，并**立刻按改后的提问重发一轮**（同父新增版本 + 新回答 + 落盘 + 流式）。
 *
 * 与 `regenerateRound` 逐项同构：同步登记占用 → 读会话 → 计划函数（拒绝就显式失败，不静默）→ `executeRound`
 * （先落盘再发请求 / 流式 / 收尾 / 再落盘 / 释放）。计划函数拒绝（目标不是 user、
 * 或 trim 后为空且没有附件）时返回 `chat-round-not-allowed`，界面据此保留编辑态并说明原因。
 */
export const editRound = (
  ports: ChatPorts,
  input: {
    sessionId: string
    session?: Session
    messageId: string
    content: string
    files?: readonly SendFile[]
    streamRoundId?: string
    billingRoundId?: string
    attempt?: number
    providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
    beforeSettles?: BeforeRoundSettles
    onInitialPersisted?: (plan: NonNullable<ReturnType<typeof planEdit>>) => void
  }
): Promise<ChatResult<RoundOutcome>> =>
  withRoundCancellation(ports, input.sessionId, async (cancel) => {
    let baseSession: Session
    if (input.session !== undefined && input.session.id === input.sessionId) {
      baseSession = input.session
    } else {
      const loaded = await loadSessionOrFail(ports, input.sessionId)
      if (!loaded.ok) {
        return loaded
      }
      baseSession = loaded.value
    }
    if (cancel.cancelled) {
      return chatFail('chat-round-stopped', '修改提问在准备阶段已被停止', input.sessionId)
    }
    const plan = planEdit(baseSession, input.messageId, input.content, ports.plan, input.files)
    if (!plan) {
      return chatFail(
        'chat-round-not-allowed',
        `消息 ${input.messageId} 不是可编辑的提问（或正文为空且没有附件）`,
        input.sessionId
      )
    }
    return executeRound(ports, plan, cancel, () => input.onInitialPersisted?.(plan), input.streamRoundId, undefined, {
      ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
      ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
      ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
    })
  })
