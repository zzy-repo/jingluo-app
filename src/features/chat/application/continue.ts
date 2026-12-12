import { planContinue } from '../../../services/chat/pure/chatPlans.js'
import { getReplyText } from '../../../services/chat/pure/reply.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { chatFail, chatOk, type ChatResult } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import { executeRound, withRoundCancellation, type BeforeRoundSettles, type RoundOutcome } from './runRound.js'

/**
 * 用例：续写最后一条未完成的回答。
 *
 * 只续「路径上最后一条、且 canContinueReply 认可」的回答：原消息与开关保留，
 * 新流的内容追加到原块之后（`planContinue` 的既有语义，前缀通过 transport 的
 * `context.prefix` 交给适配层）。
 *
 * 可续写的业务判据由装配层注入，与纯计划函数 `ContinuePorts` 的约定一致。
 */
export const continueRound = (
  ports: ChatPorts,
  input: {
    sessionId: string
    session?: Session
    messageId: string
    streamRoundId?: string
    billingRoundId?: string
    attempt?: number
    providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
    beforeSettles?: BeforeRoundSettles
    onInitialPersisted?: (persisted: { readonly session: Session; readonly reply: AssistantMessage }) => void
  },
): Promise<ChatResult<RoundOutcome>> =>
  withRoundCancellation(
    ports,
    input.sessionId,
    async (cancel) => {
      let session: Session
      if (input.session !== undefined && input.session.id === input.sessionId) {
        session = input.session
      } else {
        const loaded = await loadSessionOrFail(ports, input.sessionId)
        if (!loaded.ok) {
          return loaded
        }
        session = loaded.value
      }
      const plan = planContinue(session, input.messageId, { ...ports.plan, canContinue: ports.canContinue })
      const previous = plan?.prefix
      if (plan && previous) {
        if (!cancel.cancelled) {
          return executeRound(ports, plan, cancel, input.onInitialPersisted, input.streamRoundId, undefined, {
            ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
            ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
            ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
            ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
          })
        }
        // 尚未写入 pending，直接交回已持久化的回复，包括原有的输出上限状态。
        if (previous.status === 'stopped' || previous.status === 'done') {
          return chatOk({ session, reply: previous, status: previous.status, hasText: getReplyText(previous) !== '' })
        }
      }
      return chatFail(
        'chat-round-not-allowed',
        `消息 ${input.messageId} 不是可续写的回答（未完成、非末条或被拒绝）`,
        input.sessionId,
      )
    },
    // 读库期间即可停止。取消后仍需等这轮释放占用，再接受下一次续写。
    { rejectWhileSettling: true },
  )
