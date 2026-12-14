import type { Cancellation } from '../ports/chatTransport.js'
import { planSend, type SendFile } from '../../../services/chat/pure/chatPlans.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { chatFail } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import {
  executeRound,
  isRoundBaselineDriftFailure,
  runRound,
  withRoundCancellation,
  type BeforeRoundSettles,
  type RoundOutcome,
} from './runRound.js'
import type { ChatResult } from '../domain/result.js'

/**
 * 用例：发送一条提问（`session: null` 表示新建会话）。
 *
 * 空正文且无附件直接拒绝：这一条够不上「业务失败」，是输入不合法，
 * 让它走完整编排只会在存储里留一条空会话。
 * 会话是否已有流在跑由 registry.begin 拦（同步占用），不在这里先查后占。
 */
export const sendRound = async (
  ports: ChatPorts,
  input: {
    session: Session | null
    text: string
    files: readonly SendFile[]
    streamRoundId?: string
    billingRoundId?: string
    attempt?: number
    providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
    cancellation?: Cancellation
    /** Observe the initial durable write, independently of the model response. */
    onQuestionPersisted?: (persisted: { readonly session: Session; readonly reply: AssistantMessage }) => void
    beforeSettles?: BeforeRoundSettles
  }
): Promise<ChatResult<RoundOutcome>> => {
  if (input.text.trim() === '' && input.files.length === 0) {
    return chatFail('chat-empty-message', '既没有正文也没有附件，拒绝发送')
  }
  const roundMeta = {
    ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
    ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
    ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
  }
  if (input.session === null) {
    const plan = planSend({ session: null, text: input.text, files: input.files }, ports.plan)
    return runRound(ports, plan, input.onQuestionPersisted, input.streamRoundId, input.cancellation, roundMeta)
  }
  const providedSession = input.session
  return withRoundCancellation(ports, providedSession.id, async (cancel) => {
    if (cancel.cancelled || input.cancellation?.cancelled) {
      return chatFail('chat-round-stopped', '发送在准备阶段已被停止', providedSession.id)
    }
    const plan = planSend({ session: providedSession, text: input.text, files: input.files }, ports.plan)
    let initialPersisted = false
    const first = await executeRound(
      ports,
      plan,
      cancel,
      (persisted) => {
        initialPersisted = true
        input.onQuestionPersisted?.(persisted)
      },
      input.streamRoundId,
      input.cancellation,
      roundMeta,
    )
    if (initialPersisted || !isRoundBaselineDriftFailure(first) || cancel.cancelled || input.cancellation?.cancelled) {
      return first
    }
    // 首次保存遇到增量结构漂移（未发网络请求、未落盘）：重读 SQLite 权威会话并基于最新树重算一次，绝不覆写库内新消息。
    const loaded = await loadSessionOrFail(ports, providedSession.id)
    if (!loaded.ok) {
      return loaded.error.code === 'chat-session-not-found' ? loaded : first
    }
    if (cancel.cancelled || input.cancellation?.cancelled) {
      return chatFail('chat-round-stopped', '发送在准备阶段已被停止', providedSession.id)
    }
    const retryPlan = planSend({ session: loaded.value, text: input.text, files: input.files }, ports.plan)
    return executeRound(ports, retryPlan, cancel, input.onQuestionPersisted, input.streamRoundId, input.cancellation, roundMeta)
  })
}
