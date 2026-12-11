export type MessageRole = 'user' | 'assistant'
export type MessageStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export interface MessageTokenUsageView {
  readonly inputTokens: number
  readonly cacheCreationInputTokens: number
  readonly cacheReadInputTokens: number
  readonly outputTokens: number
}

export const STREAM_FLUSH_MIN_MS = 30

export const STREAM_FLUSH_MAX_MS = 60
/** 距底部多少像素算"还在底部"；留一点余量，否则手指微抖就弹「回到底部」 */
export const JUMP_TO_BOTTOM_THRESHOLD_PX = 64

export type SendBlockedReason = 'ime-composing' | 'streaming' | 'empty'

export interface MessageFileView {
  readonly id: string
  readonly name: string
  readonly sizeBytes?: number
  readonly kind: 'image' | 'doc'
  readonly uri?: string
  readonly state: 'pending' | 'done' | 'failed'
  readonly failureReason?: string
}

export interface ChatMessageView {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  readonly stopReason: string | null

  readonly optimisticStartedAtMs?: number

  readonly files?: readonly MessageFileView[]

  readonly error?: ChatError | null

  readonly usage?: MessageTokenUsageView | null
}

export interface StreamBuffer {
  readonly messageId: string
  readonly requestId: string
  readonly epoch: number

  readonly text: string

  readonly firstDeltaAtMs: number
  readonly lastFlushAtMs: number
}

export interface ChatErrorDetails {
  readonly kind?: string

  readonly apiCode?: string

  readonly status?: number

  readonly upstreamCode?: string

  readonly detail?: string
}

export interface ChatError extends ChatErrorDetails {
  readonly code: string
  readonly retryable: boolean
  readonly message: string
}

export interface RestorePreview {
  readonly sessionId: string
  readonly messageCount: number
  readonly bytesApprox: number
  readonly checkpointAtMs: number

  readonly truncated: boolean
}

export type RestorePhase = 'idle' | 'confirming' | 'applying' | 'applied'

export interface RestoreState {
  readonly phase: RestorePhase
  readonly preview: RestorePreview | null
  readonly truncatedAcknowledged: boolean
  readonly blockedReason: 'truncated-needs-ack' | null
}

export interface ViewportState {
  readonly offsetY: number
  readonly contentHeight: number
  readonly viewportHeight: number

  readonly pinnedToBottom: boolean

  readonly scrolledAwayAtMs: number | null
}

export interface ComposerState {
  readonly draft: string
  readonly composing: boolean
  readonly blockedReason: SendBlockedReason | null
  readonly lastSubmitAtMs: number | null
}

export interface ChatMetrics {
  readonly ignoredEvents: number

  readonly flushes: number
}

export interface ChatState {
  readonly messages: readonly ChatMessageView[]
  readonly activeRequestId: string | null

  readonly epoch: number
  readonly stream: StreamBuffer | null
  readonly error: ChatError | null
  readonly restore: RestoreState
  readonly viewport: ViewportState
  readonly composer: ComposerState
  readonly metrics: ChatMetrics
}

export type ChatEvent =
  | { readonly type: 'draftChange'; readonly text: string; readonly composing: boolean }
  | {
      readonly type: 'submit'
      readonly nowMs: number
      readonly requestId: string
      readonly userMessageId: string
      readonly assistantMessageId: string
      readonly text: string

      readonly files?: readonly MessageFileView[]
    }
  | {
      readonly type: 'delta'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly text: string
    }
  | { readonly type: 'tick'; readonly nowMs: number; readonly immediate?: boolean }
  /**
   * W11-06：一轮落定后，用**盘上那条回复**的正文覆盖界面正文（增量的合并刷新只负责“看着在长”，
   * 终态文字以落盘为准）。只在消息存在时生效，不改状态机、不改任何位置字段。
   */
  | { readonly type: 'replyText'; readonly messageId: string; readonly text: string }
  /**
   * L4：就地编辑的**兜底**落点 —— 装配层没有提供「修改提问」的用例时，只把这条提问的正文
   * 换成用户改完的文字（内存视图）。这条事件**不代表已落盘**：调用方必须同时把「没有落库通道」
   * 作为提示显示出来，不许静默当成保存成功。
   */
  | { readonly type: 'editText'; readonly messageId: string; readonly text: string }
  /**
   * L4 编辑：确认后**立刻**把这条提问之后的内容清掉（旧回答与后续轮次）。
   *
   * 为什么需要它：编辑这条路以前只有一个出口 —— 整轮落定后的 `snapshotLoaded` 整段重灌。
   * 于是按了确认之后，旧回答还挂在原地，直到模型把新回答全部写完才「一起」换掉，
   * 用户看到的就是「点了没反应、卡在那儿」。清掉之后界面当场进入「正在回答」，
   * 模型结果照旧由落定后的整段重灌接上（盘上会话才是唯一真源）。
   */
  | { readonly type: 'truncateAfter'; readonly messageId: string }
  /** 占用一轮。重试时在原提问下投影一条待生成的新回复，落盘仍由用例负责。 */
  | {
      readonly type: 'beginRound'
      readonly requestId: string
      readonly epoch: number
      readonly continuationId?: string
      readonly continueTargetId?: string
      readonly retry?: { readonly targetId: string; readonly replyId: string; readonly nowMs: number }
    }
  | {
      readonly type: 'finish'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly stopReason: 'end' | 'length' | 'user'
    }
  | {
      readonly type: 'stop'
      readonly nowMs: number
      readonly requestId: string
      readonly settledText?: string
      readonly visiblePrefix?: string
    }
  | {
      readonly type: 'fail'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly error: ChatError
    }
  /** 用例拒绝时解开占用，重试还要恢复临时投影之前的消息。 */
  | {
      readonly type: 'releaseRound'
      readonly requestId: string
      readonly epoch: number
      readonly restoreMessages?: readonly ChatMessageView[]
    }
  | {
      readonly type: 'scroll'
      readonly offsetY: number
      readonly contentHeight: number
      readonly viewportHeight: number
      readonly nowMs: number
    }
  | { readonly type: 'jumpToBottom'; readonly nowMs: number }
  | { readonly type: 'restorePreview'; readonly preview: RestorePreview }
  | { readonly type: 'restoreConfirm'; readonly acknowledgeTruncation: boolean }
  | { readonly type: 'restoreResult'; readonly messages: readonly ChatMessageView[] }
  | { readonly type: 'restoreFailed'; readonly error: ChatError }
  | { readonly type: 'restoreCancel' }
  | { readonly type: 'dismissError' }

const TERMINAL: readonly MessageStatus[] = ['done', 'stopped', 'error']

const isTerminal = (status: MessageStatus): boolean => TERMINAL.includes(status)

const replaceMessage = (
  messages: readonly ChatMessageView[],
  id: string,
  next: (message: ChatMessageView) => ChatMessageView,
): readonly ChatMessageView[] => messages.map((message) => (message.id === id ? next(message) : message))

const ignoreEvent = (state: ChatState): ChatState => ({
  ...state,
  metrics: { ...state.metrics, ignoredEvents: state.metrics.ignoredEvents + 1 },
})

export const createChatState = (overrides: Partial<ChatState> = {}): ChatState => ({
  messages: [],
  activeRequestId: null,
  epoch: 0,
  stream: null,
  error: null,
  restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null },
  viewport: { offsetY: 0, contentHeight: 0, viewportHeight: 0, pinnedToBottom: true, scrolledAwayAtMs: null },
  composer: { draft: '', composing: false, blockedReason: null, lastSubmitAtMs: null },
  metrics: { ignoredEvents: 0, flushes: 0 },
  ...overrides,
})

export const shouldFlushStream = (stream: StreamBuffer | null, nowMs: number): boolean =>
  stream !== null && stream.text !== '' && nowMs - stream.firstDeltaAtMs >= STREAM_FLUSH_MIN_MS

const commitStream = (state: ChatState, nowMs: number): ChatState => {
  const stream = state.stream
  if (stream === null || stream.text === '') {
    return state
  }
  return {
    ...state,
    messages: replaceMessage(state.messages, stream.messageId, (message) => ({
      ...message,
      text: message.text + stream.text,
      status: message.status === 'pending' ? 'streaming' : message.status,
    })),
    stream: { ...stream, text: '', lastFlushAtMs: nowMs },
    metrics: { ...state.metrics, flushes: state.metrics.flushes + 1 },
  }
}

const settle = (
  state: ChatState,
  messageId: string,
  status: MessageStatus,
  nowMs: number,
  stopReason: string | null,
  error: ChatError | null,
  settledText?: string,
  visiblePrefix?: string,
): ChatState => {
  const flushed = settledText !== undefined ? state : commitStream(state, nowMs)
  return {
    ...flushed,
    messages: replaceMessage(flushed.messages, messageId, (message) => ({
      ...message,
      ...(settledText !== undefined
        ? { text: settledText }
        : visiblePrefix !== undefined && message.text.startsWith(visiblePrefix)
          ? { text: visiblePrefix }
          : {}),
      status,
      stopReason,

      // 落定当次与从盘上重灌之后，界面上看到的是同一件事
      error: status === 'error' ? error : null,
    })),
    stream: null,
    activeRequestId: null,
    error,
  }
}

export const reduceChat = (state: ChatState, event: ChatEvent): ChatState => {
  switch (event.type) {
    case 'draftChange': {
      return {
        ...state,
        composer: {
          ...state.composer,
          draft: event.text,
          composing: event.composing,
          blockedReason: null,
        },
      }
    }

    case 'submit': {
      // INVARIANT I5：组合态（拼音未上屏）一律不发 —— 这是"半截拼音被发出去"的唯一守门点
      if (state.composer.composing) {
        return { ...state, composer: { ...state.composer, blockedReason: 'ime-composing' } }
      }
      if (state.activeRequestId !== null) {
        return { ...state, composer: { ...state.composer, blockedReason: 'streaming' } }
      }
      const text = event.text.trim()
      if (text === '' && (event.files?.length ?? 0) === 0) {
        return { ...state, composer: { ...state.composer, blockedReason: 'empty' } }
      }
      const nextEpoch = state.epoch + 1
      return {
        ...state,
        messages: [
          ...state.messages,
          { id: event.userMessageId, role: 'user', text, status: 'done', stopReason: null, files: event.files ?? [] },
          { id: event.assistantMessageId, role: 'assistant', text: '', status: 'pending', stopReason: null, error: null, optimisticStartedAtMs: event.nowMs },
        ],
        activeRequestId: event.requestId,
        epoch: nextEpoch,
        stream: null,
        error: null,
        composer: { draft: '', composing: false, blockedReason: null, lastSubmitAtMs: event.nowMs },
      }
    }

    case 'delta': {
      const target = state.messages.find((message) => message.id === event.messageId)
      // INVARIANT I2：三重校验。任何一项不匹配都算"晚到/串台"事件，丢弃并留痕
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      if (state.stream !== null && state.stream.messageId !== event.messageId) {
        return ignoreEvent(state)
      }
      const pending = state.stream
      const stream: StreamBuffer =
        pending === null || pending.text === ''
          ? {
              messageId: event.messageId,
              requestId: event.requestId,
              epoch: event.epoch,
              text: event.text,
              firstDeltaAtMs: event.nowMs,
              lastFlushAtMs: pending?.lastFlushAtMs ?? event.nowMs,
            }
          : { ...pending, text: pending.text + event.text }
      const messages =
        target.status === 'pending'
          ? replaceMessage(state.messages, event.messageId, (message) => ({ ...message, status: 'streaming' }))
          : state.messages
      return { ...state, messages, stream }
    }

    case 'tick': {
      return event.immediate === true || shouldFlushStream(state.stream, event.nowMs)
        ? commitStream(state, event.nowMs)
        : state
    }

    case 'replyText': {
      // 落盘正文是权威值：把消息正文改成它，并清掉同一条消息里还没提交的增量
      // （否则收尾时会把同一段文字再拼一遍）。消息不存在时不猜，计入丢弃数。
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined) {
        return ignoreEvent(state)
      }
      const stream =
        state.stream !== null && state.stream.messageId === event.messageId
          ? { ...state.stream, text: '' }
          : state.stream
      return {
        ...state,
        messages: replaceMessage(state.messages, event.messageId, (message) => ({ ...message, text: event.text })),
        stream,
      }
    }

    case 'editText': {
      // 兜底路径：消息不存在时不猜（与 replyText 同一口径），存在就只换正文
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined) {
        return ignoreEvent(state)
      }
      return {
        ...state,
        messages: replaceMessage(state.messages, event.messageId, (message) => ({
          ...message,
          text: event.text,
        })),
      }
    }

    case 'truncateAfter': {
      const at = state.messages.findIndex((message) => message.id === event.messageId)
      if (at < 0) {
        return ignoreEvent(state)
      }
      return { ...state, messages: state.messages.slice(0, at + 1), stream: null }
    }

    case 'beginRound': {
      // 已经有一轮在跑就不占用（与 submit 的并发口径一致），不许覆盖别人的请求
      if (state.activeRequestId !== null) {
        return ignoreEvent(state)
      }
      const round = { ...state, activeRequestId: event.requestId, epoch: event.epoch, stream: null, error: null }
      const continueId = event.continuationId ?? event.continueTargetId
      if (continueId !== undefined) {
        return {
          ...round,
          messages: replaceMessage(round.messages, continueId, (message) => ({
            ...message, status: 'pending', stopReason: null, error: null,
          })),
        }
      }
      if (event.retry === undefined) return round

      const { targetId, replyId, nowMs } = event.retry
      const at = state.messages.findIndex((message) => message.id === targetId && message.role === 'assistant')
      if (at < 0 || state.messages[at - 1]?.role !== 'user') return round

      return {
        ...round,
        messages: [
          ...state.messages.slice(0, at),
          { id: replyId, role: 'assistant', text: '', status: 'pending', stopReason: null, error: null, optimisticStartedAtMs: nowMs },
        ],
        stream: {
          messageId: replyId,
          requestId: event.requestId,
          epoch: event.epoch,
          text: '',
          firstDeltaAtMs: nowMs,
          lastFlushAtMs: nowMs,
        },
      }
    }

    case 'finish': {
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      const status: MessageStatus = event.stopReason === 'user' ? 'stopped' : 'done'
      return settle(state, event.messageId, status, event.nowMs, event.stopReason, null)
    }

    case 'stop': {
      if (state.activeRequestId !== event.requestId) {
        return ignoreEvent(state)
      }
      const messageId = state.stream?.messageId ?? state.messages.find((m) => m.status === 'streaming' || m.status === 'pending')?.id
      if (messageId === undefined) {
        return { ...state, activeRequestId: null, stream: null }
      }
      // 用户停止不是错误：若指定了 settledText / visiblePrefix，以屏幕已展示内容收尾；否则保留已收到的内容
      return settle(state, messageId, 'stopped', event.nowMs, 'user', null, event.settledText, event.visiblePrefix)
    }

    case 'fail': {
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      return settle(state, event.messageId, 'error', event.nowMs, event.error.code, event.error)
    }

    case 'releaseRound': {
      const stoppedRetry = event.restoreMessages !== undefined && state.activeRequestId === null
      if (state.epoch !== event.epoch || (state.activeRequestId !== event.requestId && !stoppedRetry)) {
        return ignoreEvent(state)
      }
      return { ...state, messages: event.restoreMessages ?? state.messages, activeRequestId: null, stream: null }
    }

    case 'scroll': {
      const distance = event.contentHeight - (event.offsetY + event.viewportHeight)
      const pinned = distance <= JUMP_TO_BOTTOM_THRESHOLD_PX
      const viewport = state.viewport
      if (viewport.offsetY === event.offsetY && viewport.contentHeight === event.contentHeight &&
        viewport.viewportHeight === event.viewportHeight && viewport.pinnedToBottom === pinned) {
        return state
      }
      return {
        ...state,
        viewport: {
          offsetY: event.offsetY,
          contentHeight: event.contentHeight,
          viewportHeight: event.viewportHeight,
          pinnedToBottom: pinned,
          scrolledAwayAtMs: pinned ? null : (state.viewport.scrolledAwayAtMs ?? event.nowMs),
        },
      }
    }

    case 'jumpToBottom': {
      const offsetY = Math.max(0, state.viewport.contentHeight - state.viewport.viewportHeight)
      return {
        ...state,
        viewport: { ...state.viewport, offsetY, pinnedToBottom: true, scrolledAwayAtMs: null },
      }
    }

    case 'restorePreview': {
      return {
        ...state,
        restore: { phase: 'confirming', preview: event.preview, truncatedAcknowledged: false, blockedReason: null },
      }
    }

    case 'restoreConfirm': {
      const preview = state.restore.preview
      if (preview === null || state.restore.phase !== 'confirming') {
        return ignoreEvent(state)
      }
      // 截断快照会丢内容：没有显式承认就必须停下（失败关闭，不许"先恢复再说"）
      if (preview.truncated && !event.acknowledgeTruncation) {
        return { ...state, restore: { ...state.restore, blockedReason: 'truncated-needs-ack' } }
      }
      return {
        ...state,
        restore: { ...state.restore, phase: 'applying', truncatedAcknowledged: event.acknowledgeTruncation, blockedReason: null },
      }
    }

    case 'restoreResult': {
      if (state.restore.phase !== 'applying') {
        return ignoreEvent(state)
      }
      // 恢复成功 = 整段会话换血：世代 +1，任何飞行中的旧请求事件都会因 epoch 不匹配被丢弃
      return {
        ...state,
        messages: event.messages,
        restore: { phase: 'applied', preview: null, truncatedAcknowledged: false, blockedReason: null },
        activeRequestId: null,
        epoch: state.epoch + 1,
        stream: null,
        error: null,
      }
    }

    case 'restoreFailed': {
      if (state.restore.phase !== 'applying') {
        return ignoreEvent(state)
      }
      return {
        ...state,
        restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null },
        error: event.error,
      }
    }

    case 'restoreCancel': {
      return { ...state, restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null } }
    }

    case 'dismissError': {
      return { ...state, error: null }
    }

    default:
      return ignoreEvent(state)
  }
}

// ───────────────────────────── selectors（组件只做渲染，取数全在这里） ─────────────────────────────

export interface MessageItemView {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  readonly statusLabel: string | null
  readonly optimisticStartedAtMs?: number

  readonly error: ChatError | null

  readonly files: readonly MessageFileView[]

  readonly usage?: MessageTokenUsageView | null
}

export const projectMessageItem = (message: ChatMessageView): MessageItemView => ({
  id: message.id,
  role: message.role,
  text: message.text,
  status: message.status,
  statusLabel: message.status === 'error' ? 'chat.message.failed' : null,
  ...(message.optimisticStartedAtMs === undefined ? {} : { optimisticStartedAtMs: message.optimisticStartedAtMs }),
  error: message.error ?? null,
  files: message.files ?? [],
  usage: message.role === 'assistant' ? message.usage ?? null : null,
})

export const selectMessageItems = (
  state: ChatState,
  previousMessages?: ChatState['messages'],
  previousItems?: readonly MessageItemView[],
): readonly MessageItemView[] => {
  if (previousMessages === undefined || previousItems === undefined) return state.messages.map(projectMessageItem)
  return state.messages.map((message, index) => {
    const previous = previousItems[index]
    return message === previousMessages[index] && previous !== undefined ? previous : projectMessageItem(message)
  })
}

export type MessageTokenUsageLabels = {
  readonly tokenUsage?: string
  readonly tokenUsageUnavailable?: string
  readonly tokenUsagePending?: string
  readonly tokenUsageInput?: string
  readonly tokenUsageOutput?: string
  readonly tokenUsageTotal?: string
  readonly tokenUsageCacheRead?: string
  readonly tokenUsageCacheWrite?: string
  readonly tokenUsageClose?: string
}

export const formatMessageTokenUsageLine = (
  item: Pick<MessageItemView, 'status' | 'usage'>,
  labels: MessageTokenUsageLabels,
): string => {
  const copy = {
    usage: labels.tokenUsage ?? 'Actual usage',
    unavailable: labels.tokenUsageUnavailable ?? 'Usage unavailable',
    pending: labels.tokenUsagePending ?? 'Available when generation finishes',
    input: labels.tokenUsageInput ?? 'Input',
    output: labels.tokenUsageOutput ?? 'Output',
    total: labels.tokenUsageTotal ?? 'Total',
    cacheRead: labels.tokenUsageCacheRead ?? 'Cache read',
    cacheWrite: labels.tokenUsageCacheWrite ?? 'Cache write',
  }
  if (item.status === 'pending' || item.status === 'streaming') {
    return `${copy.usage} · ${copy.pending}`
  }
  const usage = item.usage
  if (usage === undefined || usage === null) {
    return `${copy.usage} · ${copy.unavailable}`
  }
  const total =
    usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens + usage.outputTokens
  const cache = usage.cacheCreationInputTokens > 0 || usage.cacheReadInputTokens > 0
    ? ` · ${copy.cacheRead} ${usage.cacheReadInputTokens} · ${copy.cacheWrite} ${usage.cacheCreationInputTokens}`
    : ''
  return `${copy.usage} · ${copy.input} ${usage.inputTokens} · ${copy.output} ${usage.outputTokens} · ${copy.total} ${total}${cache}`
}

export interface ComposerView {
  readonly draft: string
  readonly composing: boolean
  readonly streaming: boolean
  readonly canSend: boolean
  readonly blockedReason: SendBlockedReason | null
}

export const selectComposerView = (state: ChatState, hasPendingFiles = false): ComposerView => {
  const streaming = state.activeRequestId !== null
  const blockedReason: SendBlockedReason | null = state.composer.composing
    ? 'ime-composing'
    : streaming
      ? 'streaming'
      : state.composer.draft.trim() === '' && !hasPendingFiles
        ? 'empty'
        : null
  return {
    draft: state.composer.draft,
    composing: state.composer.composing,
    streaming,
    canSend: blockedReason === null,
    blockedReason,
  }
}

export interface ChatScrollView {
  readonly pinnedToBottom: boolean
  readonly showJumpToBottom: boolean
}

export const selectScrollView = (state: ChatState): ChatScrollView => ({
  pinnedToBottom: state.viewport.pinnedToBottom,
  showJumpToBottom: !state.viewport.pinnedToBottom && state.messages.length > 0,
})

export interface RestoreView {
  readonly phase: RestorePhase
  readonly preview: RestorePreview | null
  readonly needsTruncationAck: boolean
  readonly blockedReason: 'truncated-needs-ack' | null
}

export const selectRestoreView = (state: ChatState): RestoreView => ({
  phase: state.restore.phase,
  preview: state.restore.preview,
  needsTruncationAck: state.restore.preview?.truncated === true && !state.restore.truncatedAcknowledged,
  blockedReason: state.restore.blockedReason,
})
