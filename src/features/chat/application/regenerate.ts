import { planRegenerate } from '../../../services/chat/pure/chatPlans.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { chatFail, type ChatResult } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import {
  executeRound,
  isRoundBaselineDriftFailure,
  withRoundCancellation,
  type BeforeRoundSettles,
  type RoundOutcome,
} from './runRound.js'

/**
 * 用例：重新生成某个回答（`messageId` 缺省 = 当前路径最后一条）。
 *
 * 与 store 的 `regenerateReply` 同一语义：在原问题下**新增一个回答版本**，
 * 不覆盖旧回答与后续对话。计划函数拒绝（目标不是 user 后面的 assistant）时
 * 返回 `chat-round-not-allowed`，不静默当作成功。
 */
export const regenerateRound = (
  ports: ChatPorts,
  input: {
    sessionId: string
    session?: Session
    messageId?: string
    streamRoundId?: string
    billingRoundId?: string
    attempt?: number
    providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
    beforeSettles?: BeforeRoundSettles
    onInitialPersisted?: (persisted: { readonly session: Session; readonly reply: AssistantMessage }) => void
  }
): Promise<ChatResult<RoundOutcome>> =>
  withRoundCancellation(ports, input.sessionId, async (cancel) => {
    const usedProvidedSession = input.session !== undefined && input.session.id === input.sessionId
    let baseSession: Session
    if (usedProvidedSession) {
      baseSession = input.session!
    } else {
      const loaded = await loadSessionOrFail(ports, input.sessionId)
      if (!loaded.ok) {
        return loaded
      }
      baseSession = loaded.value
    }
    if (cancel.cancelled) {
      return chatFail('chat-round-stopped', '重新生成在准备阶段已被停止', input.sessionId)
    }
    let plan = planRegenerate(baseSession, input.messageId, ports.plan)
    if (!plan && usedProvidedSession) {
      const loaded = await loadSessionOrFail(ports, input.sessionId)
      if (!loaded.ok) {
        return loaded
      }
      if (cancel.cancelled) {
        return chatFail('chat-round-stopped', '重新生成在准备阶段已被停止', input.sessionId)
      }
      plan = planRegenerate(loaded.value, input.messageId, ports.plan)
    }
    if (!plan) {
      return chatFail(
        'chat-round-not-allowed',
        `消息 ${input.messageId ?? '(末条)'} 不是可重新生成的回答`,
        input.sessionId
      )
    }
    const roundMeta = {
      ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
      ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
      ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
    }
    let initialPersisted = false
    const first = await executeRound(
      ports,
      plan,
      cancel,
      (persisted) => {
        initialPersisted = true
        input.onInitialPersisted?.(persisted)
      },
      input.streamRoundId,
      undefined,
      roundMeta,
    )
    if (initialPersisted || !isRoundBaselineDriftFailure(first) || cancel.cancelled) {
      return first
    }
    const loaded = await loadSessionOrFail(ports, input.sessionId)
    if (!loaded.ok) {
      return loaded.error.code === 'chat-session-not-found' ? loaded : first
    }
    if (cancel.cancelled) {
      return chatFail('chat-round-stopped', '重新生成在准备阶段已被停止', input.sessionId)
    }
    const retryPlan = planRegenerate(loaded.value, input.messageId, ports.plan)
    if (!retryPlan) {
      return chatFail(
        'chat-round-not-allowed',
        `消息 ${input.messageId ?? '(末条)'} 不是可重新生成的回答`,
        input.sessionId
      )
    }
    return executeRound(ports, retryPlan, cancel, input.onInitialPersisted, input.streamRoundId, undefined, roundMeta)
  })
