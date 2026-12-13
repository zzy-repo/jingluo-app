import { appendBranch, getVisibleMessages } from '../pureMessages.js'
import { getReplyText } from './reply.js'
import type { AssistantMessage, FileAttachment, Message, Session, UserMessage } from '../types.js'

/**
 * 聊天用例的「计划函数」（P2-7e）：把 sendMessage / regenerateReply / editMessage /
 * continueReply / retryUpload 里「由当前会话算出下一版会话与本轮请求」的纯逻辑从 store 里拿出来。
 *
 * 不碰 zustand、IndexedDB、pendingFiles、persist、streamReply；时间、随机 id、设置、默认模型
 * 全部由调用方注入，并且只在 plan 内需要时才读——读取顺序与抽取前的 store 一致
 * （createReply：先读设置，再取 id、时间、默认模型）。
 * 守卫（导入中 / 删除中 / 流式中）与副作用（updateSession → persist → streamReply）留在 store。
 */
export type Clock = { now(): number }
export type Ids = { next(): string }
export type SettingsPort = { read(): { thinking: boolean; search: boolean; reasoning?: AssistantMessage['reasoning'] } }
export type ModelPort = { current(): string }
export type PlanPorts = { clock: Clock; ids: Ids; settings: SettingsPort; model: ModelPort }
/** `canContinueReply` 在 reply.ts（依赖链带 i18n），pure/ 不能直接导入，由调用方注入 */
export type ContinuePorts = PlanPorts & { canContinue: (reply: AssistantMessage) => boolean }

/** 一轮请求的计划：`session` 是落库后的新会话；其余字段交给 streamReply */
export type RoundPlan = {
  session: Session
  previousSession?: Session
  history: Message[]
  question: UserMessage
  reply: AssistantMessage
  prefix?: AssistantMessage
  billingRoundId?: string
  attempt?: number
  providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
}

/** 发送时的附件：多出来的字段（如 blob）不会进入消息 */
export type SendFile = FileAttachment & { serverId: string }

const mapSendFile = ({ id, serverId, name, size, isImage, mimeType, parserVersion }: SendFile): UserMessage['files'][number] => ({
  id,
  serverId,
  name,
  size,
  isImage,
  mimeType,
  // 此版本是正文读槽的键，不是临时发送字段；老消息仍保留「无版本」语义。
  ...(parserVersion === undefined ? {} : { parserVersion }),
})

/**
 * 按当前开关创建回复：快速/专家模式（settings.chatMode）对应 thinking，
 * 智能搜索控制 deepseek_web_search。模式一并写进回复快照，请求体由 streamReply 组装。
 */
export const createReply = ({ clock, ids, settings, model }: PlanPorts): AssistantMessage => {
  const { thinking, search, reasoning } = settings.read()
  return {
    id: ids.next(),
    role: 'assistant',
    createdAt: clock.now(),
    model: model.current(),
    thinking,
    ...(reasoning === undefined ? {} : { reasoning }),
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 与 store 的 updateReply 同一规则：按 id 换掉回复，保留它在树里的 parentId / selectedChildId */
const replaceReply = (session: Session, reply: AssistantMessage): Session => ({
  ...session,
  messages: session.messages.map((message) =>
    message.id === reply.id
      ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
      : message
  ),
})

/**
 * CC-2（审计 02-chat-core P3）：可见路径末尾若是一条「中断收尾且一个字都没有」的助手消息
 * （崩溃 / 杀进程留下的空壳，`settleInterrupted` 会把它落成 stopped），它**不能**当新提问的父节点。
 *
 * 否则那条空回复会永久卡在对话中间，之后每一问都挂在它下面 —— 用户在界面上既删不掉、也看不懂。
 * 把它换成它自己的父节点：新提问成了空壳的兄弟，空壳留着但不被选中，可见路径直接跳过它
 * （树结构一个字都没改，附件 / 版本 / 分支语义都不受影响）。
 */
const isBlankInterruptedReply = (message: Message): boolean =>
  message.role === 'assistant' && message.status === 'stopped' && getReplyText(message).trim() === ''

const parentForNextQuestion = (history: readonly Message[]): string | null => {
  const last = history.at(-1)
  if (last === undefined) {
    return null
  }
  return isBlankInterruptedReply(last) ? (last.parentId ?? null) : last.id
}

/**
 * 发送：`session` 为 null 表示新建会话（`created` 即空会话骨架，由 store 先登记进列表与缓存）。
 * 调用顺序：时间 → 新会话 id → 提问 id → createReply（设置 → id → 时间 → 模型）。
 */
export const planSend = (
  input: { session: Session | null; text: string; files: readonly SendFile[] },
  ports: PlanPorts
): RoundPlan & { created: Session | null } => {
  const now = ports.clock.now()
  const created: Session | null = input.session
    ? null
    : {
        id: ports.ids.next(),
        title: '',
        createdAt: now,
        updatedAt: now,
        messages: [],
        rootMessageId: null,
      }
  const base = input.session ?? (created as Session)
  const history = getVisibleMessages(base)
  const question: UserMessage = {
    id: ports.ids.next(),
    role: 'user',
    content: input.text,
    files: input.files.map(mapSendFile),
    createdAt: now,
  }
  const reply = createReply(ports)
  const session: Session = {
    ...appendBranch(base, parentForNextQuestion(history), [question, reply]),
    updatedAt: now,
  }
  return { created, session, ...(input.session === null ? {} : { previousSession: input.session }), history, question, reply }
}

/** 重新生成：在原问题下新增一个回答版本；`messageId` 缺省为当前路径最后一条。 */
export const planRegenerate = (
  session: Session,
  messageId: string | undefined,
  ports: PlanPorts
): RoundPlan | null => {
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return null
  }
  const history = path.slice(0, index - 1)
  const reply = createReply(ports)
  return {
    previousSession: session,
    session: { ...appendBranch(session, question.id, [reply]), updatedAt: ports.clock.now() },
    history,
    question,
    reply,
  }
}

/** 编辑提问：仅 user 消息；trim 后为空且无文件则拒绝；缺省沿用原文件，支持传入新附件列表；新增同父版本。 */
export const planEdit = (
  session: Session,
  messageId: string,
  content: string,
  ports: PlanPorts,
  overrideFiles?: readonly SendFile[]
): RoundPlan | null => {
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  if (previous?.role !== 'user') {
    return null
  }
  const text = content.trim()
  const files = overrideFiles === undefined ? previous.files : overrideFiles.map(mapSendFile)
  if (!text && files.length === 0) {
    return null
  }
  const question: UserMessage = {
    id: ports.ids.next(),
    role: 'user',
    content: text,
    files,
    createdAt: ports.clock.now(),
  }
  const reply = createReply(ports)
  return {
    previousSession: session,
    session: {
      ...appendBranch(session, path[index - 1]?.id ?? null, [question, reply]),
      updatedAt: ports.clock.now(),
    },
    history: path.slice(0, index),
    question,
    reply,
  }
}

/**
 * 继续：只续路径上最后一条、可续写的回答；原消息与开关保留，缺省的 model / thinking / search
 * 用当前默认值回填，stopReason / stopDetails / error 清掉。设置总是先读一次，模型只在缺省时才取。
 */
export const planContinue = (
  session: Session,
  messageId: string,
  ports: ContinuePorts
): RoundPlan | null => {
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !ports.canContinue(previous)
  ) {
    return null
  }
  const { thinking, search } = ports.settings.read()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? ports.model.current(),
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  return {
    previousSession: session,
    session: { ...replaceReply(session, reply), updatedAt: ports.clock.now() },
    history: path.slice(0, -2),
    question,
    reply,
    prefix: previous,
  }
}

/** 附件补传失败后重试：仅 error.kind==='upload' 的回答；保留回答位置，清掉 error。 */
export const planRetryUpload = (session: Session, messageId: string): RoundPlan | null => {
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return null
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  return {
    session: replaceReply(session, reply),
    history: path.slice(0, index - 1),
    question,
    reply,
  }
}
