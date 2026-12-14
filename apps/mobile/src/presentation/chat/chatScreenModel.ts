import { isQuotaExhaustedText } from '@jingluo/contracts/gatewayErrors'
import type { sendRound } from '../../../../../src/features/chat/index.js'
import {
  buildMessageVersions,
  canContinueReply,
  getReplyText,
  getVisibleMessages,
  type MessageVersions,
  type Session,
  type SessionSummary,
} from '../../../../../src/services/chat/index.js'

export type { Session, SessionSummary }
import { branchOriginOf } from './chatRichViewModel.js'
import type { RecoveryState } from './checkpointRecovery.js'
import { IDLE_RECOVERY } from './checkpointRecovery.js'
import {
  createChatState,
  reduceChat,
  selectComposerView,
  selectMessageItems,
  selectRestoreView,
  selectScrollView,
  type ChatError,
  type ChatEvent,
  type ChatMessageView,
  type ChatScrollView,
  type ChatState,
  type ComposerView,
  type MessageItemView,
  type MessageFileView,
  type MessageTokenUsageView,
  type MessageStatus,
  type RestoreView,
  type SendBlockedReason,
  type MessageRole,
} from './chatViewModel.js'

export type ChatSession = NonNullable<Parameters<typeof sendRound>[1]['session']>
export type ChatMessage = ChatSession['messages'][number]

export type ChatUserMessage = Extract<ChatMessage, { role: 'user' }>

export type ChatAttachment = ChatUserMessage['files'][number]

export const inactiveHistoryMatch = (
  session: ChatSession | null,
  visibleMessages: readonly { readonly id: string }[],
  target: string | null | undefined,
): ChatMessage | undefined => {
  if (!target || !session || visibleMessages.some(({ id }) => id === target)) return undefined
  return session.messages.find(({ id }) => id === target)
}

export const messageTextOf = (message: ChatMessage): string =>
  message.role === 'user' ? message.content : getReplyText(message)

const REPLY_STATUSES: readonly MessageStatus[] = ['pending', 'streaming', 'done', 'stopped', 'error']

export const toMessageFiles = (
  files: ChatUserMessage['files'] | null | undefined,
): readonly (MessageFileView & { readonly previewAttachmentId?: string })[] =>
  (files ?? []).map((file) => ({
    id: file.id,
    name: file.name,
    sizeBytes: file.size,
    kind: file.isImage ? 'image' : 'doc',
    state: 'done',
    ...(file.isImage ? { previewAttachmentId: file.id } : {}),
  }))

const statusOf = (message: ChatMessage): MessageStatus => {
  if (message.role === 'user') {
    return 'done'
  }
  const status = message.status as MessageStatus
  return REPLY_STATUSES.includes(status) ? status : 'error'
}

const toChatError = (error: NonNullable<Extract<ChatMessage, { role: 'assistant' }>['error']>): ChatError => {
  const code = error.kind === 'upload' ? 'chat-upload-error' : 'chat-round-error'
  const quotaExhausted =
    error.status === 402 ||
    error.upstreamCode === 'insufficient_quota' ||
    isQuotaExhaustedText(error.upstreamCode) ||
    isQuotaExhaustedText(error.code) ||
    isQuotaExhaustedText(error.message)
  return {
    code,
    retryable: quotaExhausted ? false : (error.retryable ?? true),
    message: error.message,
    // `ApiError.kind`：network / interrupted / idle / http / stream …（断网那一档靠它）
    kind: error.kind,
    // `ApiError.code`：connect_timeout / stream_empty / upstream_returned_html …（请求层判死的结论）
    ...(error.code === undefined ? {} : { apiCode: error.code }),
    // 上游 HTTP 状态码：401 / 402 / 429 / 5xx 唯一可靠的判据
    ...(error.status === undefined ? {} : { status: error.status }),
    // 上游响应体里的机器可读码（`invalid_api_key` / `insufficient_quota`）
    ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),

    ...(error.detail === undefined ? {} : { detail: error.detail }),
  }
}

const usageViewOf = (usage: {
  readonly input_tokens: number
  readonly cache_creation_input_tokens: number
  readonly cache_read_input_tokens: number
  readonly output_tokens: number
} | undefined): MessageTokenUsageView | null => {
  if (usage === undefined) return null
  const values = [
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
    usage.output_tokens,
  ]
  if (values.some((value) => !Number.isFinite(value) || value < 0) || values.every((value) => value === 0)) {
    // message_start 在服务器还未计数时可能带一组 0；它不是本轮最终实际用量。
    return null
  }
  return {
    inputTokens: usage.input_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
    cacheReadInputTokens: usage.cache_read_input_tokens,
    outputTokens: usage.output_tokens,
  }
}

type CachedVisibleProjection = {
  readonly id: string
  readonly rootMessageId: string | null | undefined
  readonly messagesRef: ChatSession['messages']
  readonly messagesLength: number
  readonly visibleMessages: readonly ChatMessage[]
  readonly visibleIds: ReadonlySet<string>
  readonly assistantById: ReadonlyMap<string, Extract<ChatMessage, { role: 'assistant' }>>
  messageItems?: readonly ChatMessageView[]
}

const visibleProjectionCache = new WeakMap<ChatSession, CachedVisibleProjection>()

const getVisibleProjection = (session: ChatSession): CachedVisibleProjection => {
  const hit = visibleProjectionCache.get(session)
  if (
    hit !== undefined &&
    hit.id === session.id &&
    hit.rootMessageId === session.rootMessageId &&
    hit.messagesRef === session.messages &&
    hit.messagesLength === session.messages.length
  ) {
    return hit
  }
  const visibleMessages = getVisibleMessages(session)
  const visibleIds = new Set<string>()
  const assistantById = new Map<string, Extract<ChatMessage, { role: 'assistant' }>>()
  for (let i = 0; i < visibleMessages.length; i += 1) {
    const msg = visibleMessages[i]!
    visibleIds.add(msg.id)
    if (msg.role === 'assistant') {
      assistantById.set(msg.id, msg)
    }
  }
  const created: CachedVisibleProjection = {
    id: session.id,
    rootMessageId: session.rootMessageId,
    messagesRef: session.messages,
    messagesLength: session.messages.length,
    visibleMessages,
    visibleIds,
    assistantById,
  }
  visibleProjectionCache.set(session, created)
  return created
}

export const visibleMessagesOf = (session: ChatSession): readonly ChatMessage[] =>
  getVisibleProjection(session).visibleMessages

export const hasVisibleMessageId = (session: ChatSession, messageId: string): boolean =>
  getVisibleProjection(session).visibleIds.has(messageId)

export const visibleAssistantMapOf = (
  session: ChatSession | null,
): ReadonlyMap<string, Extract<ChatMessage, { role: 'assistant' }>> =>
  session === null ? EMPTY_ASSISTANT_MAP : getVisibleProjection(session).assistantById

const EMPTY_ASSISTANT_MAP: ReadonlyMap<string, Extract<ChatMessage, { role: 'assistant' }>> = new Map()

export const toMessageItems = (session: ChatSession): readonly ChatMessageView[] => {
  const proj = getVisibleProjection(session)
  if (proj.messageItems === undefined) {
    proj.messageItems = projectMessageItems(proj.visibleMessages)
  }
  return proj.messageItems
}

export const projectMessageItems = (messages: readonly ChatSession['messages'][number][]): readonly ChatMessageView[] =>
  messages.map((message) => ({
    id: message.id,
    role: message.role as MessageRole,
    text: messageTextOf(message),
    status: statusOf(message),
    stopReason: message.role === 'assistant' ? (message.stopReason ?? null) : null,

    files: message.role === 'user' ? toMessageFiles(message.files) : [],

    error: message.role === 'assistant' && message.error !== undefined ? toChatError(message.error) : null,
    usage: message.role === 'assistant' ? usageViewOf(message.usage) : null,
  }))

export type BranchChip = {
  readonly messageId: string
  readonly index: number
  readonly total: number
  readonly siblingIds: readonly string[]
}

export const branchChipsOf = (
  session: ChatSession | null,
  previousVersions: ReadonlyMap<string, MessageVersions> = new Map(),
): readonly BranchChip[] =>
  buildBranchChipsWithVersions(session, previousVersions).chips

const buildBranchChipsWithVersions = (
  session: ChatSession | null,
  previousVersions: ReadonlyMap<string, MessageVersions>,
): { readonly chips: readonly BranchChip[]; readonly versions: ReadonlyMap<string, MessageVersions> } => {
  if (session === null) {
    return { chips: [], versions: new Map() }
  }
  const versions = buildMessageVersions(session, previousVersions)
  const visible = getVisibleProjection(session).visibleMessages
  const chips: BranchChip[] = []
  for (let i = 0; i < visible.length; i += 1) {
    const message = visible[i]!
    const version = versions.get(message.id)
    if (version === undefined || version.ids.length <= 1) {
      continue
    }
    chips.push({
      messageId: message.id,
      index: version.index + 1,
      total: version.ids.length,
      siblingIds: version.ids,
    })
  }
  return { chips, versions }
}

import type { ChatErrorExit } from './chatErrorText.js'

export type SendBlockState = {
  readonly code: string
  readonly message: string
  readonly actionLabel: string | null

  readonly action: ChatErrorExit | null
}

export type WorkbenchState = {
  readonly messageRenderKeys: ReadonlyMap<string, string>

  readonly chat: ChatState

  readonly session: ChatSession | null

  readonly loaded: boolean

  readonly sessionError: ChatError | null

  readonly recovery: RecoveryState
  readonly connectivity?: import('../../infrastructure/platform/lifecyclePort.js').ConnectivityHint

  readonly notice: ChatError | null

  readonly sendBlock: SendBlockState | null

  readonly editing: EditingState
}

export type EditingState = {
  readonly messageId: string | null
  readonly draft: string
}

export const IDLE_EDITING: EditingState = Object.freeze({ messageId: null, draft: '' })

export const createWorkbenchState = (): WorkbenchState => ({
  chat: createChatState(),
  messageRenderKeys: new Map(),
  session: null,
  loaded: false,
  sessionError: null,
  recovery: IDLE_RECOVERY,
  notice: null,
  sendBlock: null,
  editing: IDLE_EDITING,
})

export type WorkbenchEvent =

  | { readonly type: 'chat'; readonly event: ChatEvent }
  /** 盘上会话换了，且要**重灌**界面消息（初次打开 / 切分支 / 重试落地）。世代 +1 让在飞事件作废 */
  | {
      readonly type: 'snapshotLoaded'
      readonly session: ChatSession | null
      readonly sent?: { readonly userKey: string; readonly replyKey: string; readonly replyId: string }
      readonly regenerated?: { readonly replyKey: string; readonly replyId: string }
    }
  | { readonly type: 'editRoundPersisted'; readonly session: ChatSession; readonly requestId: string; readonly epoch: number }
  /** 盘上会话换了，但界面消息不动（一轮结束后落盘的新会话：分支结构可能变了） */
  | { readonly type: 'sessionRefreshed'; readonly session: ChatSession }
  | { readonly type: 'sessionFailed'; readonly error: ChatError }
  | { readonly type: 'recovery'; readonly state: RecoveryState }
  | { readonly type: 'connectivity'; readonly connectivity: NonNullable<WorkbenchState['connectivity']> }
  | { readonly type: 'notice'; readonly error: ChatError }
  | { readonly type: 'noticeDismissed' }
  /** 发送前守卫拦下（#131）：只弹 toast，动静不落到消息列表 */
  | { readonly type: 'sendBlocked'; readonly block: SendBlockState }
  | { readonly type: 'sendBlockDismissed' }
  /** 组合态按下了回车：不发送，但要让界面把原因显示出来（不许「点了没反应」） */
  | { readonly type: 'imeBlocked' }
  /** L4：进入就地编辑（`draft` = 这条提问当前的正文，与旧版 `setDraft(message.content)` 同一口径） */
  | { readonly type: 'editBegin'; readonly messageId: string; readonly draft: string }
  /** L4：编辑框里的正文变了 */
  | { readonly type: 'editDraftChange'; readonly text: string }
  /** L4：退出编辑态（取消，或提交后有结论） */
  | { readonly type: 'editEnd' }

export const reduceWorkbench = (state: WorkbenchState, event: WorkbenchEvent): WorkbenchState => {
  switch (event.type) {
    case 'chat':
      return {
        ...state,
        chat: reduceChat(state.chat, event.event),
        notice: event.event.type === 'beginRound' && state.chat.activeRequestId === null ? null : state.notice,
      }

    case 'snapshotLoaded': {
      const session = event.session
      const messages = session === null ? [] : toMessageItems(session)
      let messageRenderKeys = state.messageRenderKeys
      if (session === null || (state.session !== null && state.session.id !== session.id)) {
        messageRenderKeys = new Map()
      }
      if (event.sent !== undefined) {
        const { userKey, replyKey, replyId } = event.sent
        const replyIndex = messages.findIndex((message) => message.id === replyId && message.role === 'assistant')
        const user = messages[replyIndex - 1]
        if (user?.role === 'user') {
          // Keep FlashList identity across optimistic → persisted, independently of action IDs.
          const keys = new Map(messageRenderKeys)
          keys.set(user.id, userKey)
          keys.set(replyId, replyKey)
          messageRenderKeys = keys
        }
      }
      if (event.regenerated !== undefined) {
        const { replyKey, replyId } = event.regenerated
        messageRenderKeys = new Map(messageRenderKeys).set(replyId, replyKey)
      }
      return {
        ...state,
        session,
        messageRenderKeys,
        loaded: true,
        sessionError: null,

        editing: IDLE_EDITING,
        chat: {
          ...state.chat,
          messages,
          // 整段换血：清占用、清增量缓冲、世代 +1（旧请求的晚到事件一律被三重校验丢弃）
          activeRequestId: null,
          stream: null,
          epoch: state.chat.epoch + 1,
          error: null,
        },
      }
    }

    case 'editRoundPersisted':
      if (state.chat.activeRequestId !== event.requestId || state.chat.epoch !== event.epoch) return state
      return {
        ...state,
        session: event.session,
        editing: IDLE_EDITING,
        chat: { ...state.chat, messages: toMessageItems(event.session) },
      }

    case 'sessionRefreshed':
      return { ...state, session: event.session, loaded: true, sessionError: null }

    case 'sessionFailed':
      return { ...state, session: null, sessionError: event.error, editing: IDLE_EDITING }

    case 'connectivity':
      return state.connectivity === event.connectivity ? state : { ...state, connectivity: event.connectivity }

    case 'recovery':
      return { ...state, recovery: event.state }

    case 'notice':
      return { ...state, notice: event.error }

    case 'noticeDismissed':
      return { ...state, notice: null }

    case 'sendBlocked':

      return { ...state, sendBlock: event.block }

    case 'sendBlockDismissed':
      return state.sendBlock === null ? state : { ...state, sendBlock: null }

    case 'imeBlocked':
      return {
        ...state,
        chat: { ...state.chat, composer: { ...state.chat.composer, blockedReason: 'ime-composing' } },
      }

    case 'editBegin':
      return { ...state, editing: { messageId: event.messageId, draft: event.draft } }

    case 'editDraftChange':
      // 不在编辑态时收到草稿变化 = 串台事件：丢掉，不凭空开一个编辑态
      if (state.editing.messageId === null) {
        return state
      }

      return { ...state, editing: { ...state.editing, draft: event.text } }

    case 'editEnd':
      return { ...state, editing: IDLE_EDITING }

    default:
      return state
  }
}

export type AssemblyState = { readonly ready: boolean; readonly reason: string | null }

export const MISSING_PORTS_REASON =
  '聊天工作台的端口（用例 / 时钟 / ID / 会话读取）没有注入：根布局没有把装配好的容器交给 ChatScreenPortsProvider'

export type ComposerBlockedReason = SendBlockedReason | 'assembly-missing' | 'session-missing'

export type WorkbenchView = {
  readonly assembly: AssemblyState
  readonly title: string
  readonly historyPreview?: boolean
  readonly branchOrigin?: NonNullable<ReturnType<typeof branchOriginOf>>
  readonly messages: readonly MessageItemView[]
  readonly messageRenderKeys?: ReadonlyMap<string, string>
  readonly composer: ComposerView

  readonly blockedReason: ComposerBlockedReason | null
  readonly scroll: ChatScrollView
  readonly restore: RestoreView
  readonly error: ChatError | null

  readonly sendBlock: SendBlockState | null

  readonly guardChecking?: boolean
  readonly branches: readonly BranchChip[]
  readonly recovery: RecoveryState
  readonly connectivity?: import('../../infrastructure/platform/lifecyclePort.js').ConnectivityHint
  readonly streaming: boolean

  readonly liveReasoning?: { readonly id: string; readonly text: string; readonly createdAt: number }
  readonly streamingMessageId: string | null
  readonly empty: boolean

  readonly editing: EditingView

  readonly session: ChatSession | null

  readonly canContinueMessageId: string | null
}

export const hasMessageFiles = (state: ChatState, messageId: string): boolean =>
  state.messages.some((message) => message.id === messageId && (message.files?.length ?? 0) > 0)
export type EditingView = {
  readonly messageId: string | null
  readonly draft: string
  readonly canSend: boolean
}

const selectEditingView = (state: WorkbenchState, hasPendingEditFiles = false): EditingView => {
  const draft = state.editing.draft
  return {
    messageId: state.editing.messageId,
    draft,
    canSend:
      state.editing.messageId !== null &&
      (draft.trim() !== '' || hasPendingEditFiles || hasMessageFiles(state.chat, state.editing.messageId)) &&
      state.chat.activeRequestId === null,
  }
}

const streamingMessageIdOf = (state: ChatState): string | null => {
  if (state.activeRequestId === null) {
    return null
  }
  if (state.stream !== null) {
    return state.stream.messageId
  }
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message: ChatMessageView | undefined = state.messages[index]
    if (message !== undefined && (message.status === 'pending' || message.status === 'streaming')) {
      return message.id
    }
  }
  return null
}

export const selectWorkbench = (
  state: WorkbenchState,
  assembly: AssemblyState,
  messages = selectMessageItems(state.chat),
  sessionProjection = projectSession(state.session).projection,
  hasPendingFiles = false,
  hasPendingEditFiles = false
): WorkbenchView => {
  const composer = selectComposerView(state.chat, hasPendingFiles)
  // 顺序即优先级：装配 > 会话可用性 > 消息状态机。
  // 会话读不出来时，若还按「草稿为空」提示，用户会以为只是没写字 —— 真正的原因是会话没加载，
  // 所以会话级原因必须排在草稿级原因之前。
  const blockedReason: ComposerBlockedReason | null = !assembly.ready
    ? 'assembly-missing'
    : !state.loaded
      ? 'session-missing'
      : composer.blockedReason
  const branchOrigin = branchOriginOf(state.session)
  return {
    assembly,
    title: state.session?.title ?? '',
    ...(branchOrigin === undefined ? {} : { branchOrigin }),
    messages,
    messageRenderKeys: state.messageRenderKeys,
    composer,
    blockedReason,
    scroll: selectScrollView(state.chat),
    restore: selectRestoreView(state.chat),
    error: state.notice ?? state.chat.error ?? state.sessionError,
    sendBlock: state.sendBlock,
    ...sessionProjection,
    recovery: state.recovery,
    ...(state.connectivity === undefined ? {} : { connectivity: state.connectivity }),
    streaming: composer.streaming,
    streamingMessageId: streamingMessageIdOf(state.chat),
    empty: state.chat.messages.length === 0,
    editing: selectEditingView(state, hasPendingEditFiles),
    session: state.session,
  }
}

const continueTargetOf = (session: ChatSession | null): string | null => {
  if (session === null) {
    return null
  }
  const last = getVisibleProjection(session).visibleMessages.at(-1)
  if (last === undefined || last.role !== 'assistant') {
    return null
  }
  return canContinueReply(last) ? last.id : null
}

const projectSession = (
  session: ChatSession | null,
  previousVersions: ReadonlyMap<string, MessageVersions> = new Map(),
) => {
  const { chips, versions } = buildBranchChipsWithVersions(session, previousVersions)
  return {
    projection: {
      branches: chips,
      canContinueMessageId: continueTargetOf(session),
    },
    versions,
  }
}

export const createWorkbenchSelector = (assembly: AssemblyState) => {
  let previousMessages: ChatState['messages'] | undefined
  let previousSession: ChatSession | null = null
  let previousVersions: ReadonlyMap<string, MessageVersions> = new Map()
  let messages: WorkbenchView['messages'] = []
  let sessionProjection = projectSession(null).projection

  return (state: WorkbenchState, hasPendingFiles = false, hasPendingEditFiles = false): WorkbenchView => {
    if (state.chat.messages !== previousMessages) {
      messages = selectMessageItems(state.chat, previousMessages, messages)
      previousMessages = state.chat.messages
    }
    if (state.session !== previousSession) {
      if (state.session?.id !== previousSession?.id) {
        previousVersions = new Map()
      }
      const next = projectSession(state.session, previousVersions)
      sessionProjection = next.projection
      previousVersions = next.versions
      previousSession = state.session
    }
    return selectWorkbench(state, assembly, messages, sessionProjection, hasPendingFiles, hasPendingEditFiles)
  }
}

const branchChipsByMessage = new WeakMap<WorkbenchView['branches'], ReadonlyMap<string, BranchChip>>()

export const branchChipOf = (view: WorkbenchView, messageId: string): BranchChip | null => {
  const { branches } = view
  if (branches.length === 0) return null
  let index = branchChipsByMessage.get(branches)
  if (index === undefined) {
    const indexed = new Map<string, BranchChip>()
    for (const chip of branches) {
      if (!indexed.has(chip.messageId)) indexed.set(chip.messageId, chip)
    }
    branchChipsByMessage.set(branches, indexed)
    index = indexed
  }
  return index.get(messageId) ?? null
}
