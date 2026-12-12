import type { Cancellation } from '../ports/chatTransport.js'
import { planSend, type SendFile } from '../../../services/chat/pure/chatPlans.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { chatFail } from '../domain/result.js'
import type { ChatPorts } from './ports.js'
import { runRound, type BeforeRoundSettles, type RoundOutcome } from './runRound.js'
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
  const plan = planSend({ session: input.session, text: input.text, files: input.files }, ports.plan)
  return runRound(ports, plan, input.onQuestionPersisted, input.streamRoundId, input.cancellation, {
    ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
    ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    ...(input.providerKind === undefined ? {} : { providerKind: input.providerKind }),
    ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
  })
}
