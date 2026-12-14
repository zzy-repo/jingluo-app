import { readInterruptedCheckpoints, type CheckpointRecoveryPort } from './checkpointRecovery.js'
import type { SendGuardVerdict } from './sendGuard.js'
import { humanizeChatError, type ChatErrorCategory, type ChatErrorTier } from './chatErrorText.js'
import {
  createWorkbenchSelector,
  createWorkbenchState,
  hasMessageFiles,
  hasVisibleMessageId,
  reduceWorkbench,
  toMessageItems,
  MISSING_PORTS_REASON,
  type AssemblyState,
  type ChatSession,
  type WorkbenchEvent,
  type WorkbenchView,
} from './chatScreenModel.js'
import type { ChatError, ChatErrorDetails, MessageFileView, MessageItemView, MessageTokenUsageView } from './chatViewModel.js'
import { STREAM_FLUSH_MIN_MS, selectMessageItems, type ChatEvent } from './chatViewModel.js'
import { createStreamCadence, logStreamCadence } from '../../infrastructure/streamCadence.js'
import { IDLE_IME, stepIme, type ImeState } from './imeGuard.js'
import { createPresentationScheduler } from './whalefall/presentationScheduler.js'
import { isWhaleFallRendererEnabled } from './whalefall/rendererFeatureFlag.js'
import { roundDiagnosticRegistry, type RoundTransportMeta } from './roundDiagnosticMeta.js'

/** WhaleFall 2.1 流式呈现帧预算：16ms 对齐 60fps rAF（保留 chatViewModel.STREAM_FLUSH_MIN_MS 既有契约常量不变） */
export const WHALEFALL_STREAM_FRAME_MS = 16

export type Clock = { now(): number }
export type IdSource = { next(): string }

export type RoundCorrelation = {
  readonly billingRoundId: string
  readonly attempt: number
}

export type ClientTelemetryPort = {
  readonly record: (event: string, detail: Readonly<Record<string, unknown>>) => void
  readonly recordPriority?: (event: string, detail: Readonly<Record<string, unknown>>) => void
}

export type RoundResultView =
  | {
      readonly ok: true
      readonly session: ChatSession
      readonly replyId: string

      readonly text: string
      readonly status: 'done' | 'stopped' | 'error'
      readonly errorMessage: string | null
      readonly persistenceNotice?: string

      readonly failure?: ChatErrorDetails
      readonly usage?: MessageTokenUsageView | null
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message: string
      readonly retryable: boolean
      readonly usage?: MessageTokenUsageView | null
    }

export type StopResultView = { readonly ok: boolean; readonly message: string | null }
export type VersionSwitchResultView =
  | { readonly ok: true; readonly session: ChatSession }
  | { readonly ok: false; readonly code: string; readonly message: string }

export type SessionLoadResultView =
  | { readonly ok: true; readonly session: ChatSession | null }
  | { readonly ok: false; readonly code: string; readonly message: string }

export type RoundStreamEvent = { readonly kind: 'delta' | 'reasoning'; readonly text: string }
export type ActiveRoundStreamState = {
  readonly sessionId: string
  readonly roundId: string
  readonly text: string
  readonly reasoning: string
  readonly startedAt: number
}
export type ChatRoundStreamPort = {
  subscribe(listener: (event: RoundStreamEvent) => void, roundId: string, sessionId: string | null): () => void

  getActiveRound?(sessionId: string): ActiveRoundStreamState | undefined

  isSessionActive?(sessionId: string): boolean

  subscribeCompletion?(sessionId: string, listener: (roundId: string) => void): () => void
}

export type PresentationWaiter = (text: string) => Promise<void>

export type ChatScreenUseCases = {
  readonly send: (
    text: string,
    streamRoundId: string,
    onQuestionPersisted?: (persisted?: { readonly session: ChatSession; readonly reply: ChatSession['messages'][number] }) => void,
    correlation?: RoundCorrelation,
    beforeSettles?: PresentationWaiter,
  ) => Promise<RoundResultView>
  readonly stop: (
    stopInput?: string | { readonly requestId?: string; readonly settledText?: string; readonly visiblePrefix?: string },
  ) => Promise<StopResultView>
  readonly regenerate: (
    messageId: string,
    streamRoundId: string,
    correlation?: RoundCorrelation,
    beforeSettles?: PresentationWaiter,
  ) => Promise<RoundResultView>
  /**
   * Issue #78：「继续生成」用例（旧版 `continueReply`）。**可选**：装配层没接时
   * 界面如实提示「续写还没接线」，不把按钮做成点了没反应。
   */
  readonly continueGeneration?: (
    messageId: string,
    streamRoundId: string,
    correlation?: RoundCorrelation,
    beforeSettles?: PresentationWaiter,
  ) => Promise<RoundResultView>
  readonly switchVersion: (messageId: string) => Promise<VersionSwitchResultView>
  readonly load: () => Promise<SessionLoadResultView>

  readonly edit?: (input: {
    readonly streamRoundId: string
    readonly messageId: string
    readonly content: string
    readonly billingRoundId?: string
    readonly attempt?: number
    readonly beforeSettles?: PresentationWaiter
    readonly onInitialPersisted?: (session: ChatSession, replyId: string) => void
  }) => Promise<RoundResultView>
}

export type PreloadedChatSession = {
  peek(): ChatSession | null | undefined

  consume(): void

  readonly refreshOnBoot?: boolean
}

const sessionsEqualShallow = (a: ChatSession | null, b: ChatSession): boolean => {
  if (a === b) return true
  if (a === null || a.id !== b.id || a.title !== b.title || a.updatedAt !== b.updatedAt ||
      a.pinnedAt !== b.pinnedAt || a.rootMessageId !== b.rootMessageId || a.messages.length !== b.messages.length) {
    return false
  }
  for (let i = 0; i < a.messages.length; i += 1) {
    const left = a.messages[i]!
    const right = b.messages[i]!
    if (left === right) continue
    if (left.id !== right.id || left.role !== right.role || left.selectedChildId !== right.selectedChildId) return false
    if (left.role === 'assistant' && right.role === 'assistant') {
      if (left.status !== right.status || left.blocks.length !== right.blocks.length) return false
      const leftLast = left.blocks.at(-1)
      const rightLast = right.blocks.at(-1)
      if (leftLast?.type !== rightLast?.type) return false
      if (leftLast !== undefined && rightLast !== undefined && 'text' in leftLast && 'text' in rightLast && leftLast.text !== rightLast.text) {
        return false
      }
    }
  }
  return true
}

export type ChatScreenPorts = {
  readonly sessionId: string
  readonly preloadedSession?: PreloadedChatSession
  readonly loadRecentHistory?: () => Promise<{ readonly title: string; readonly messages: readonly MessageItemView[] } | undefined>

  readonly loadOlderHistoryPage?: () => Promise<readonly MessageItemView[]>
  readonly useCases: ChatScreenUseCases
  readonly clock: Clock
  readonly ids: IdSource

  readonly sendGuard?: { readonly check: () => Promise<SendGuardVerdict> }
  /** Synchronous gate for write mutations (retry / edit / continue) during forced-update read-only mode. */
  readonly beforeMutate?: () => SendGuardVerdict

  readonly checkpoints?: CheckpointRecoveryPort
  readonly lifecycle?: import('../../infrastructure/platform/lifecyclePort.js').LifecyclePort

  readonly stream?: ChatRoundStreamPort
  readonly takeRoundTransportMeta?: (roundId: string) => RoundTransportMeta | undefined

  readonly schedule?: (intervalMs: number, tick: () => void) => () => void

  readonly insets?: { readonly top: number; readonly bottom: number }

  readonly onSessionMissing?: (missingSessionId: string) => void

  readonly log?: (event: string, detail: Readonly<Record<string, unknown>>) => void

  readonly telemetry?: ClientTelemetryPort

  readonly flushStreamingCheckpoint?: () => Promise<void>

  readonly draft?: {
    readonly load: () => Promise<import('../../shell/adapters/composerDraftStore.js').ComposerDraft | null>
    readonly restoreAttachments: (attachments: import('../../shell/adapters/composerDraftStore.js').ComposerDraft['attachments']) => void
    readonly save: (
      text: string,
      editing?: import('../../shell/adapters/composerDraftStore.js').ComposerEditingDraft,
    ) => Promise<void>
    readonly adoptSession?: (
      sessionId: string,
      text: string,
      editing?: import('../../shell/adapters/composerDraftStore.js').ComposerEditingDraft,
    ) => Promise<void>
  }
  readonly pendingFiles?: () => readonly MessageFileView[]
  readonly hasPendingFiles?: () => boolean
  readonly subscribePendingFiles?: (listener: () => void) => () => void
  readonly hasPendingEditFiles?: () => boolean
  readonly subscribePendingEditFiles?: (listener: () => void) => () => void
  readonly clearPendingEditFiles?: () => void
  readonly subscribeSessionMeta?: (
    listener: (event: {
      readonly sessionId: string
      readonly patch: { readonly title?: string; readonly pinnedAt?: number; readonly hasPinnedAt?: boolean }
    }) => void,
  ) => () => void
}

export type ChatScreenActions = {
  draftChange(text: string): void
  compositionStart(): void
  compositionEnd(): void
  submit(onSubmitted?: () => void): void

  dismissSendBlock(): void
  stop(visiblePrefix?: string): void
  setPresentationWaiter?(waiter: PresentationWaiter | null): void
  retry(messageId?: string): void

  continueGeneration(messageId: string): void
  switchVersion(messageId: string): void
  scroll(offsets: { offsetY: number; contentHeight: number; viewportHeight: number }): void
  jumpToBottom(): void

  loadOlderHistoryPage(): Promise<readonly MessageItemView[]>
  dismissError(): void

  cancelQueuedHistoryAction?: () => void
  beginEdit(messageId: string): void

  changeEditDraft(text: string): void

  cancelEdit(): void

  commitEdit(messageId: string, text: string): void
}

export type ChatScreenCore = {
  readonly getLiveReasoning: () => WorkbenchView['liveReasoning']
  readonly getLiveMessage: () => MessageItemView | null
  readonly subscribeLiveMessage: (listener: () => void) => () => void
  readonly getSnapshot: () => WorkbenchView
  readonly subscribe: (listener: () => void) => () => void
  readonly boot: () => Promise<void>
  readonly actions: ChatScreenActions
  readonly dispose: () => void
}

export const retryTargetOf = (
  messages: readonly Pick<MessageItemView, 'id' | 'role' | 'status'>[]
): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'assistant' && (message.status === 'error' || message.status === 'stopped')) {
      return message.id
    }
  }
  return null
}

const toChatError = (error: unknown, fallbackCode: string): ChatError => ({
  code: fallbackCode,
  retryable: true,
  message: error instanceof Error ? error.message : String(error),
})

const SEND_GUARD_TIMEOUT_MS = 5_000

export const createChatScreenCore = (ports: ChatScreenPorts | null): ChatScreenCore => {
  const assembly: AssemblyState =
    ports === null ? { ready: false, reason: MISSING_PORTS_REASON } : { ready: true, reason: null }

  const preload = ports?.preloadedSession?.peek()
  const hasPreload = preload !== undefined
  let state = hasPreload
    ? reduceWorkbench(createWorkbenchState(), { type: 'snapshotLoaded', session: preload })
    : createWorkbenchState()
  let ime: ImeState = IDLE_IME
  const selectSnapshot = createWorkbenchSelector(assembly)
  const hasPendingFiles = (): boolean => ports?.hasPendingFiles?.() ?? (ports?.pendingFiles?.().length ?? 0) > 0
  const hasPendingEditFiles = (): boolean => ports?.hasPendingEditFiles?.() ?? false
  let snapshot = selectSnapshot(state, hasPendingFiles(), hasPendingEditFiles())
  let recentHistory: Awaited<ReturnType<NonNullable<ChatScreenPorts['loadRecentHistory']>>>
  // During staged loading, only the first interaction can wait for authoritative data.
  let waitingForHistory = !hasPreload && ports?.loadRecentHistory !== undefined
  let afterHistoryLoaded: (() => void) | undefined
  const awaitHistory = (action: () => void): boolean => {
    if (!waitingForHistory) return false
    afterHistoryLoaded ??= action
    return true
  }
  const listeners = new Set<() => void>()
  const liveListeners = new Set<() => void>()
  let liveMessage: MessageItemView | null = null
  let presentationWaiter: PresentationWaiter | null = null
  let finishPresentation: (() => void) | undefined
  let stoppedRequest: { requestId: string; epoch: number; messageId: string; visiblePrefix: string } | null = null
  let liveReasoning: WorkbenchView['liveReasoning']
  let unsubscribeStream: (() => void) | null = null
  let unsubscribeCompletion: (() => void) | null = null
  let cancelTick: (() => void) | null = null
  let activeRoundScheduler: {
    readonly requestId: string
    stopImmediately(): string
    finishAndDrain(): Promise<void>
    dispose(): void
  } | null = null
  const stoppedSettledByRequestId = new Map<string, string>()
  let draftSaveTimer: ReturnType<typeof setTimeout> | null = null
  let draftSaveDirty = false
  let onEditingCleared: (() => void) | null = null
  let disposed = false
  let settleSendGuard: (() => boolean) | null = null

  const dispatchSendBlocked = (verdict: Extract<SendGuardVerdict, { readonly ok: false }>): void => {
    emitTelemetry('chat.guard.blocked', {
      code: verdict.telemetryCode ?? verdict.code,
      ...(verdict.action === null ? {} : { action: verdict.action }),
    })
    dispatch({
      type: 'sendBlocked',
      block: {
        code: verdict.code,
        message: verdict.message,
        actionLabel: verdict.actionLabel,
        action: verdict.action,
      },
    })
  }
  const guardMutation = (): boolean => {
    const verdict = ports?.beforeMutate?.()
    if (verdict && !verdict.ok) {
      dispatchSendBlocked(verdict)
      return false
    }
    return true
  }

  let roundInFlight: Promise<void> | null = null
  const trackRound = (round: Promise<void>): void => {
    roundInFlight = round
    const clear = (): void => {
      if (roundInFlight === round) {
        roundInFlight = null
      }
    }
    void round.then(clear, clear)
  }

  let sessionResyncInFlight: Promise<void> | undefined
  const resyncSessionFromStore = (options?: { readonly preserveUi?: boolean }): Promise<void> => {
    if (ports === null || disposed || state.session === null) {
      return Promise.resolve()
    }
    if (sessionResyncInFlight !== undefined) {
      return sessionResyncInFlight
    }
    const targetSessionId = state.session.id
    const baselineSession = state.session
    const preserveUi = options?.preserveUi === true
    sessionResyncInFlight = Promise.resolve()
      .then(() => ports.useCases.load())
      .then((loaded) => {
        if (
          disposed ||
          !loaded.ok ||
          loaded.session === null ||
          state.session?.id !== targetSessionId ||
          state.chat.activeRequestId !== null ||
          roundInFlight !== null ||
          state.session !== baselineSession
        ) {
          return
        }
        if (sessionsEqualShallow(state.session, loaded.session)) {
          return
        }
        const keepEditing =
          state.editing.messageId !== null && hasVisibleMessageId(loaded.session, state.editing.messageId)
        if (preserveUi || keepEditing) {
          dispatch({ type: 'sessionRefreshed', session: loaded.session })
        } else {
          dispatch({ type: 'snapshotLoaded', session: loaded.session })
        }
      })
      .catch(() => undefined)
      .finally(() => {
        sessionResyncInFlight = undefined
      })
    return sessionResyncInFlight
  }

  const emit = (liveOnly = false): void => {
    if (liveOnly && recentHistory === undefined) {
      // 流式增量高频帧只刷新 liveMessage，跳过全量 selectSnapshot 的 O(M) 映射与数组重组（P9）。
      const targetId = state.chat.stream?.messageId ?? liveReasoning?.id ?? snapshot.streamingMessageId
      if (targetId !== null) {
        const current = state.chat.messages.find((item) => item.id === targetId)
        if (current !== undefined) {
          const prev = liveMessage?.id === targetId
            ? liveMessage
            : snapshot.messages.find((item) => item.id === targetId)
          if (prev !== undefined) {
            liveMessage =
              prev.text === current.text && prev.status === current.status
                ? prev
                : { ...prev, text: current.text, status: current.status }
            for (const listener of Array.from(liveListeners)) listener()
            return
          }
        }
      }
    }
    const selected = selectSnapshot(state, hasPendingFiles(), hasPendingEditFiles())
    const guardChecking = settleSendGuard !== null
    const baseSnapshot = recentHistory !== undefined
      ? { ...selected, ...recentHistory, historyPreview: true, empty: recentHistory.messages.length === 0 }
      : liveReasoning !== undefined && selected.streamingMessageId === liveReasoning.id
        ? { ...selected, liveReasoning }
        : selected
    const nextSnapshot = guardChecking ? { ...baseSnapshot, guardChecking: true } : baseSnapshot
    liveMessage = nextSnapshot.messages.find(message => message.id === nextSnapshot.streamingMessageId) ?? null
    for (const listener of Array.from(liveListeners)) listener()
    if (liveOnly) return
    snapshot = nextSnapshot
    for (const listener of Array.from(listeners)) {
      listener()
    }
  }
  const dispatch = (event: WorkbenchEvent): void => {
    const previousChat = state.chat
    const previousEditingId = state.editing.messageId
    state = reduceWorkbench(state, event)
    if (previousEditingId !== null && state.editing.messageId === null) {
      onEditingCleared?.()
    }
    if (event.type === 'chat' && event.event.type === 'scroll' && previousChat === state.chat) return
    if (event.type === 'chat' && (event.event.type === 'delta' || event.event.type === 'tick')
      && previousChat.messages === state.chat.messages
      && previousChat.stream?.messageId === state.chat.stream?.messageId) {
      // Buffered text and idle ticks do not change the rendered snapshot.
      return
    }
    emit(event.type === 'chat' && (event.event.type === 'delta' || event.event.type === 'tick'))
  }
  const chat = (event: ChatEvent): void => {
    dispatch({ type: 'chat', event })
  }

  const syncComposing = (composing: boolean): void => {
    ime = { ...ime, composing }
    chat({ type: 'draftChange', text: state.chat.composer.draft, composing })
  }

  const blockWhileSettling = (): boolean => {
    // 真在流式时由 ViewModel 以 `streaming` 挡（口径不变）；这里只管「界面已停、引擎还没停」那一档
    if (state.chat.activeRequestId !== null || roundInFlight === null) {
      return false
    }
    dispatch({
      type: 'notice',
      error: { code: 'chat-round-settling', retryable: true, message: '上一条还在收尾，请稍候再发' },
    })
    return true
  }

  const logFailure = (event: string, detail: Readonly<Record<string, unknown>>): void => {
    if (ports !== null && ports.log !== undefined) {
      ports.log(event, detail)
      return
    }
    console.warn(`[chat] ${event}`, detail)
  }

  const emitTelemetry = (
    event: string,
    detail: Readonly<Record<string, unknown>>,
    priority = false,
  ): void => {
    if (ports === null) return
    try {
      const telemetry = ports.telemetry
      if (telemetry !== undefined) {
        if (priority) {
          ;(telemetry.recordPriority ?? telemetry.record)(event, detail)
        } else {
          telemetry.record(event, detail)
        }
      }
    } catch {
      // Telemetry failures must never disrupt chat flow.
    }
    try {
      ports.log?.(event, detail)
    } catch {
      // Logging failures must never disrupt chat flow.
    }
  }

  const failedRoundByMessageId = new Map<string, RoundCorrelation>()

  const utf8ByteLength = (text: string): number =>
    text === '' ? 0 : new TextEncoder().encode(text).byteLength

  const extractNonZeroUsage = (
    result: RoundResultView | undefined,
  ): { readonly totalTokens: number } | null => {
    if (result === undefined) return null
    const fromView = result.usage
    if (fromView !== undefined && fromView !== null) {
      const total =
        fromView.inputTokens +
        fromView.cacheCreationInputTokens +
        fromView.cacheReadInputTokens +
        fromView.outputTokens
      if (Number.isFinite(total) && total > 0) {
        return { totalTokens: total }
      }
    }
    if (!result.ok) return null
    const reply = result.session.messages.find((item) => item.id === result.replyId)
    if (reply === undefined || reply.role !== 'assistant' || reply.usage === undefined) return null
    const raw = reply.usage as {
      readonly input_tokens?: unknown
      readonly cache_creation_input_tokens?: unknown
      readonly cache_read_input_tokens?: unknown
      readonly output_tokens?: unknown
    }
    const counts = [
      raw.input_tokens,
      raw.cache_creation_input_tokens,
      raw.cache_read_input_tokens,
      raw.output_tokens,
    ]
    if (counts.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) return null
    const total = (counts as number[]).reduce((sum, v) => sum + v, 0)
    return total > 0 ? { totalTokens: total } : null
  }

  const runRound = async (params: {
    readonly mode: 'send' | 'regenerate' | 'continue' | 'edit'
    readonly requestId: string
    readonly billingRoundId: string
    readonly attempt: number
    readonly messageId: string
    readonly epoch: number
    readonly text: string
    readonly regenerateTarget: string
    readonly optimisticUserId?: string
    readonly retryPreviousMessages?: typeof state.chat.messages
  }): Promise<void> => {
    if (ports === null) {
      return
    }
    const isReplyAction = params.mode === 'regenerate' || params.mode === 'continue'
    let pendingResync: false | 'sync' | 'preserveUi' = false
    const reportRejection = (error: ChatError): void => {
      if (isReplyAction && (disposed || state.chat.epoch !== params.epoch)) return
      chat({
        type: 'releaseRound',
        requestId: params.requestId,
        epoch: params.epoch,
        ...(params.retryPreviousMessages === undefined ? {} : { restoreMessages: params.retryPreviousMessages }),
      })
      dispatch({ type: 'notice', error })
    }
    const cadence = createStreamCadence()
    const roundStartedClockMs = ports.clock.now()
    let firstTokenClockMs: number | null = null
    let streamBytes = 0
    let liveReplyId = params.mode === 'edit' ? undefined : params.messageId
    let settledReplyId = params.mode === 'send' ? params.messageId : params.regenerateTarget
    let observedLength = params.mode === 'continue' ? (state.chat.messages.at(-1)?.text.length ?? 0) : 0
    const sampleText = () => {
      const reply = state.chat.messages.at(-1)
      if (reply === undefined || reply.id !== liveReplyId) return
      cadence.record(reply.text.length - observedLength)
      observedLength = reply.text.length
    }
    liveReasoning = undefined
    const createdAt = ports.clock.now()
    let bufferedReasoning = ''
    const flushReasoning = () => {
      if (liveReplyId === undefined || bufferedReasoning === '' || state.chat.activeRequestId !== params.requestId) return
      liveReasoning = { id: liveReplyId, text: (liveReasoning?.text ?? '') + bufferedReasoning, createdAt }
      bufferedReasoning = ''
      emit(true)
    }
    const whaleFallEnabled = isWhaleFallRendererEnabled()
    const initialText = params.mode === 'continue' ? state.chat.messages.at(-1)?.text ?? '' : ''
    let stoppedThisRound = false
    if (ports.stream !== undefined && ports.schedule !== undefined && whaleFallEnabled) {
      let scheduledSchedulerTick: (() => void) | null = null
      let drainSettled = false
      let drainWaiters: Array<() => void> = []
      const resolveDrainWaiters = () => {
        drainSettled = true
        const pending = drainWaiters
        drainWaiters = []
        for (const resolve of pending) resolve()
      }
      let receivedFirstTextFallback = ''
      const scheduler = createPresentationScheduler({
        mode: ports.schedule === undefined ? 'immediate' : 'smooth',
        intervalMs: WHALEFALL_STREAM_FRAME_MS,
        identity: params.requestId,
        isCurrent: () => !disposed && state.chat.activeRequestId === params.requestId && state.chat.epoch === params.epoch,
        now: () => ports.clock.now(),
        setTimer: (cb) => {
          scheduledSchedulerTick = cb
          return cb
        },
        clearTimer: (token) => {
          if (scheduledSchedulerTick === token) {
            scheduledSchedulerTick = null
          }
        },
        onText: (chunk) => {
          if (liveReplyId === undefined || state.chat.activeRequestId !== params.requestId || stoppedThisRound) return
          chat({
            type: 'delta',
            nowMs: ports.clock.now(),
            requestId: params.requestId,
            messageId: liveReplyId,
            epoch: params.epoch,
            text: chunk,
          })
          chat({ type: 'tick', nowMs: ports.clock.now(), immediate: true })
          sampleText()
        },
        onTerminal: () => {
          resolveDrainWaiters()
        },
      })
      activeRoundScheduler = {
        requestId: params.requestId,
        stopImmediately(): string {
          stoppedThisRound = true
          const released = scheduler.releasedText()
          const settled = initialText + (released.length > 0 ? released : receivedFirstTextFallback)
          scheduler.stop({ flush: false })
          scheduledSchedulerTick = null
          resolveDrainWaiters()
          return settled
        },
        async finishAndDrain(): Promise<void> {
          if (stoppedThisRound || disposed || state.chat.activeRequestId !== params.requestId) return
          const beforeStats = scheduler.stats()
          if (beforeStats.closed || (beforeStats.pendingChars === 0 && !beforeStats.finishing)) {
            scheduler.finish()
            return
          }
          scheduler.finish()
          if (drainSettled || scheduler.stats().closed) return
          await new Promise<void>((resolve) => {
            let done = false
            const finishWait = () => {
              if (done) return
              done = true
              clearTimeout(safetyTimer)
              resolve()
            }
            const safetyTimer = setTimeout(() => {
              if (!done) {
                scheduler.stop({ flush: true })
                finishWait()
              }
            }, 600)
            drainWaiters.push(finishWait)
          })
        },
        dispose(): void {
          scheduledSchedulerTick = null
          scheduler.cancel()
          resolveDrainWaiters()
        },
      }
      unsubscribeStream = ports.stream.subscribe((event) => {
        if (liveReplyId === undefined || state.chat.activeRequestId !== params.requestId || stoppedThisRound) return
        if (event.text.length > 0) {
          firstTokenClockMs ??= ports.clock.now()
          streamBytes += utf8ByteLength(event.text)
        }
        if (event.kind === 'reasoning') {
          bufferedReasoning += event.text
          if (liveReasoning === undefined || ports.schedule === undefined) flushReasoning()
          return
        }
        if (receivedFirstTextFallback === '' && event.text.length > 0) {
          const rawSlice = event.text.slice(0, 16)
          const lastCode = rawSlice.charCodeAt(rawSlice.length - 1)
          receivedFirstTextFallback = (lastCode >= 0xd800 && lastCode <= 0xdbff) ? rawSlice.slice(0, -1) : rawSlice
        }
        scheduler.push(event.text, params.requestId)
      }, params.requestId, state.session?.id ?? null)
      if (ports.schedule !== undefined) {
        cancelTick = ports.schedule(WHALEFALL_STREAM_FRAME_MS, () => {
          flushReasoning()
          const tickCb = scheduledSchedulerTick
          if (tickCb !== null) {
            scheduledSchedulerTick = null
            tickCb()
          }
        })
      }
    } else if (ports.stream !== undefined) {
      unsubscribeStream = ports.stream.subscribe((event) => {
        if (liveReplyId === undefined || state.chat.activeRequestId !== params.requestId) return
        if (event.text.length > 0) {
          firstTokenClockMs ??= ports.clock.now()
          streamBytes += utf8ByteLength(event.text)
        }
        if (event.kind === 'reasoning') {
          bufferedReasoning += event.text
          if (liveReasoning === undefined || ports.schedule === undefined) flushReasoning()
          return
        }
        chat({
          type: 'delta',
          nowMs: ports.clock.now(),
          requestId: params.requestId,
          messageId: liveReplyId,
          epoch: params.epoch,
          text: event.text,
        })
        // 没有注入调度器时就地判定合并窗口（`shouldFlushStream` 只在 ≥30ms 时提交）
        if (ports.schedule === undefined) {
          chat({ type: 'tick', nowMs: ports.clock.now() })
        }
        sampleText()
      }, params.requestId, state.session?.id ?? null)
      if (ports.schedule !== undefined) {
        const activeClock = ports.clock
        cancelTick = ports.schedule(STREAM_FLUSH_MIN_MS, () => {
          flushReasoning()
          chat({ type: 'tick', nowMs: activeClock.now() })
          sampleText()
        })
      }
    }
    const sentDraftRevision = draftTextRevision
    let questionPersisted = false
    const consumeDraft = (persisted?: { readonly session: ChatSession; readonly reply: ChatSession['messages'][number] }) => {
      questionPersisted = true
      if (persisted !== undefined && !disposed && state.session === null) {
        state = { ...state, session: persisted.session, loaded: true }
        emit()
      }
      if (draftTextRevision !== sentDraftRevision) return
      draftText = ''
      saveDraft()
    }
    const correlation: RoundCorrelation = {
      billingRoundId: params.billingRoundId,
      attempt: params.attempt,
    }
    let settledOutcome:
      | {
          readonly status: 'done' | 'stopped' | 'error'
          readonly tier: ChatErrorTier | null
          readonly category: ChatErrorCategory | null
          readonly finalText: string
          readonly hasPersistenceNotice: boolean
          readonly usage: { readonly totalTokens: number } | null
        }
      | undefined
    const rememberFailedRound = (extraId?: string): void => {
      failedRoundByMessageId.set(params.messageId, correlation)
      if (liveReplyId !== undefined) failedRoundByMessageId.set(liveReplyId, correlation)
      if (extraId !== undefined) failedRoundByMessageId.set(extraId, correlation)
    }
    const clearFailedRound = (extraId?: string): void => {
      failedRoundByMessageId.delete(params.regenerateTarget)
      failedRoundByMessageId.delete(params.messageId)
      if (liveReplyId !== undefined) failedRoundByMessageId.delete(liveReplyId)
      if (extraId !== undefined) failedRoundByMessageId.delete(extraId)
    }
    const beforeSettles: PresentationWaiter = async (text) => {
      if (activeRoundScheduler?.requestId === params.requestId) return
      const stopped = stoppedRequest
      const stopWonRace = stopped?.requestId === params.requestId && stopped.epoch === params.epoch
      if (!stopWonRace && (disposed || state.chat.activeRequestId !== params.requestId || state.chat.epoch !== params.epoch)) return
      if (liveReplyId === undefined) return
      if (stopWonRace) text = stopped.visiblePrefix
      if (stopWonRace && liveReplyId !== stopped.messageId) return
      chat({ type: 'replyText', messageId: liveReplyId, text })
      if (stopWonRace) return
      const waiter = presentationWaiter
      if (waiter === null || text === '') return
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        const released = new Promise<void>((resolve) => {
          finishPresentation = resolve
          timeout = setTimeout(resolve, 15_000)
        })
        const waitForVisible = waiter(text)
        await Promise.race([released, waitForVisible])
      } finally {
        finishPresentation = undefined
        if (timeout !== undefined) clearTimeout(timeout)
      }
    }
    try {
      const result =
        params.mode === 'send'
          ? await ports.useCases.send(params.text, params.requestId, consumeDraft, correlation, beforeSettles)
          : params.mode === 'regenerate'
            ? await ports.useCases.regenerate(params.regenerateTarget, params.requestId, correlation, beforeSettles)
            : params.mode === 'edit'
              ? await ports.useCases.edit?.({
                  messageId: params.regenerateTarget,
                  streamRoundId: params.requestId,
                  content: params.text,
                  billingRoundId: params.billingRoundId,
                  attempt: params.attempt,
                  beforeSettles,
                  onInitialPersisted: (session, replyId) => {
                    if (disposed || state.chat.activeRequestId !== params.requestId || state.chat.epoch !== params.epoch) return
                    liveReplyId = replyId
                    settledReplyId = replyId
                    dispatch({ type: 'editRoundPersisted', session, requestId: params.requestId, epoch: params.epoch })
                  },
                })
              : await ports.useCases.continueGeneration?.(params.regenerateTarget, params.requestId, correlation, beforeSettles)
      if (result === undefined) {
        // 用例没接线：这一轮没有产生任何新消息。`send` 有乐观消息可落终态，其余没有 ——
        // 一律先解开占用再说明原因，绝不静默当成功（否则输入区会一直卡在「正在回答」）。
        const unwiredCode = params.mode === 'continue' ? 'chat-continue-unwired' : 'chat-edit-unwired'
        const humanized = humanizeChatError({ code: unwiredCode, message: '' })
        settledOutcome = {
          status: 'error',
          tier: humanized.tier,
          category: humanized.category,
          finalText: '',
          hasPersistenceNotice: false,
          usage: null,
        }
        if (params.mode !== 'send') {
          chat({ type: 'releaseRound', requestId: params.requestId, epoch: params.epoch })
        }
        dispatch({
          type: 'notice',
          error:
            params.mode === 'continue'
              ? { code: 'chat-continue-unwired', retryable: false, message: '续写还没接线' }
              : { code: 'chat-edit-unwired', retryable: false, message: '修改提问还没接线' },
        })
        return
      }
      if (isReplyAction && (disposed || state.chat.epoch !== params.epoch)) return
      if (result.ok) {
        settledReplyId = result.replyId
        const errorText = result.status === 'error'
          ? humanizeChatError({
              code: result.failure?.apiCode ?? 'chat-round-error',
              message: result.errorMessage ?? '',
              ...result.failure,
            })
          : null
        if (result.status === 'error') {
          rememberFailedRound(result.replyId)
        } else {
          clearFailedRound(result.replyId)
        }
        settledOutcome = {
          status: result.status,
          tier: errorText?.tier ?? null,
          category: errorText?.category ?? null,
          finalText: result.text,
          hasPersistenceNotice: result.persistenceNotice !== undefined,
          usage: extractNonZeroUsage(result),
        }
      } else {
        const stopped = result.code === 'chat-round-stopped'
        const errorText = stopped ? null : humanizeChatError({ code: result.code, message: result.message })
        if (!stopped) rememberFailedRound()
        settledOutcome = {
          status: stopped ? 'stopped' : 'error',
          tier: errorText?.tier ?? null,
          category: errorText?.category ?? null,
          finalText: '',
          hasPersistenceNotice: false,
          usage: extractNonZeroUsage(result),
        }
      }
      if ((params.mode === 'regenerate' || params.mode === 'continue') && (disposed || state.chat.epoch !== params.epoch)) return
      if (result.ok) {
        if (!stoppedSettledByRequestId.has(params.requestId) && activeRoundScheduler?.requestId === params.requestId) {
          await activeRoundScheduler.finishAndDrain()
        }
        const stoppedSettledText = stoppedSettledByRequestId.get(params.requestId)
        if (stoppedSettledText !== undefined) {
          stoppedSettledByRequestId.delete(params.requestId)
        }
        const shouldClampStopped = stoppedSettledText !== undefined && result.text.startsWith(stoppedSettledText)
        const effectiveResult: Extract<RoundResultView, { readonly ok: true }> =
          !shouldClampStopped
            ? result
            : {
                ...result,
                text: stoppedSettledText,
                status: 'stopped',
                session: {
                  ...result.session,
                  messages: result.session.messages.map((message) =>
                    message.id === result.replyId && message.role === 'assistant'
                      ? {
                          ...message,
                          status: 'stopped',
                          blocks: (() => {
                            const textIndexes: number[] = []
                            message.blocks.forEach((b, idx) => {
                              if (b.type === 'text') textIndexes.push(idx)
                            })
                            if (textIndexes.length === 0) {
                              return stoppedSettledText === ''
                                ? message.blocks
                                : ([...message.blocks, { type: 'text', text: stoppedSettledText }] as typeof message.blocks)
                            }
                            let cursor = 0
                            const lastTextIndex = textIndexes[textIndexes.length - 1]
                            const clamped: typeof message.blocks[number][] = []
                            message.blocks.forEach((b, idx) => {
                              if (b.type !== 'text') {
                                clamped.push(b)
                                return
                              }
                              if (cursor >= stoppedSettledText.length && idx > textIndexes[0]) {
                                return
                              }
                              const origLen = typeof b.text === 'string' ? b.text.length : 0
                              const nextText = idx === lastTextIndex
                                ? stoppedSettledText.slice(cursor)
                                : stoppedSettledText.slice(cursor, cursor + origLen)
                              cursor += nextText.length
                              clamped.push({ ...b, text: nextText } as typeof b)
                            })
                            return clamped as typeof message.blocks
                          })(),
                        }
                      : message,
                  ),
                },
              }
        if (params.mode === 'send' && !questionPersisted) consumeDraft()
        if (params.mode === 'send' && !disposed) {
          void ports.draft?.adoptSession?.(effectiveResult.session.id, draftText)
            .catch(() => logFailure('chat.draft-adopt-failed', {}))
        }
        /**
         * 落定 = 整段重灌（#156：所有结局共用这一个出口，失败 / 停止也不例外）。
         */
        if (shouldClampStopped && settledOutcome !== undefined) {
          settledOutcome = {
            ...settledOutcome,
            status: 'stopped',
            finalText: stoppedSettledText,
          }
        }
        if (effectiveResult.status === 'error') {
          // #118 ③：用户看到的是一句人话（`humanizeChatError`），原文与 code 走开发者侧日志
          logFailure('chat.round-failed', {
            messageId: params.messageId,
            code: 'chat-round-error',
            detail: effectiveResult.errorMessage,
            // 结构化细节一并进日志：控制台里能看到「哪个状态码 / 哪个请求层 code」
            ...(effectiveResult.failure ?? undefined),
          })
        }
        dispatch({
          type: 'snapshotLoaded',
          session: effectiveResult.session,
          ...(params.mode === 'send' && params.optimisticUserId !== undefined
            ? { sent: { userKey: params.optimisticUserId, replyKey: params.messageId, replyId: effectiveResult.replyId } }
            : {}),
          ...(params.mode === 'regenerate'
            ? { regenerated: { replyKey: params.messageId, replyId: effectiveResult.replyId } }
            : {}),
        })
        if (effectiveResult.persistenceNotice !== undefined) {
          dispatch({ type: 'notice', error: { code: 'chat-round-save-timeout', retryable: true, message: effectiveResult.persistenceNotice } })
        }
        return
      }
      // 用例层面拒绝（并发被拒 / 会话没了 / 落盘失败）：消息标 error 并给出原因，不重试
      logFailure('chat.round-rejected', {
        messageId: params.messageId,
        code: result.code,
        detail: result.message,
      })
      // Registry rejected before persistence: these IDs only exist in this UI.
      if (params.mode === 'send' && ['chat-round-busy', 'chat-round-stopped', 'chat-initial-save-timeout', 'chat-attachment-timeout'].includes(result.code) && params.optimisticUserId !== undefined) {
        const current = state.chat
        if (current.epoch === params.epoch && (current.activeRequestId === params.requestId || result.code === 'chat-round-stopped')) {
          state = {
            ...state,
            chat: {
              ...current,
              messages: current.messages.filter((message) =>
                message.id !== params.optimisticUserId && message.id !== params.messageId),
              activeRequestId: null,
              stream: null,
              composer: { ...current.composer, draft: current.composer.draft || params.text },
            },
          }
          dispatch({ type: 'notice', error: { code: result.code, retryable: true, message: result.message } })
        }
        if (result.code === 'chat-initial-save-timeout') {
          pendingResync = 'sync'
        }
        return
      }
      if (params.mode === 'send') {
        chat({
          type: 'fail',
          nowMs: ports.clock.now(),
          requestId: params.requestId,
          messageId: params.messageId,
          epoch: params.epoch,
          error: { code: result.code, retryable: result.retryable, message: result.message },
        })
        if (result.code === 'chat-store-failed' || result.code === 'chat-round-not-allowed') {
          pendingResync = 'preserveUi'
        }
        return
      }
      reportRejection({ code: result.code, retryable: result.retryable, message: result.message })
      if (result.code === 'chat-store-failed' || result.code === 'chat-round-not-allowed') {
        pendingResync = 'sync'
      }
    } catch (error) {
      rememberFailedRound()
      const failure = toChatError(error, 'chat-round-threw')
      const errorText = humanizeChatError({ code: failure.code, message: failure.message })
      settledOutcome = {
        status: 'error',
        tier: errorText.tier,
        category: errorText.category,
        finalText: '',
        hasPersistenceNotice: false,
        usage: null,
      }
      logFailure('chat.round-threw', {
        messageId: params.messageId,
        code: 'chat-round-threw',
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      })
      if (isReplyAction) {
        reportRejection(failure)
        return
      }
      chat({
        type: 'fail',
        nowMs: ports.clock.now(),
        requestId: params.requestId,
        messageId: params.messageId,
        epoch: params.epoch,
        error: failure,
      })
    } finally {
      if (ports.draft && params.mode === 'send' && !questionPersisted && !disposed &&
          state.chat.epoch === params.epoch && draftTextRevision === sentDraftRevision) {
        chat({ type: 'draftChange', text: draftText, composing: false })
      }
      unsubscribeStream?.()
      unsubscribeStream = null
      cancelTick?.()
      cancelTick = null
      if (activeRoundScheduler?.requestId === params.requestId) {
        activeRoundScheduler.dispose()
        activeRoundScheduler = null
      }
      if (stoppedRequest?.requestId === params.requestId) {
        stoppedRequest = null
      }
      const cadenceSnap = cadence.snapshot()
      logStreamCadence('chat-live-text', cadenceSnap)
      const clockTtft = firstTokenClockMs !== null ? Math.max(0, firstTokenClockMs - roundStartedClockMs) : null
      const perfTtft = cadenceSnap.firstAtMs !== null ? Math.max(0, Math.round(cadenceSnap.firstAtMs - cadenceSnap.startedAtMs)) : null
      const ttftMs = clockTtft !== null && clockTtft > 0 ? clockTtft : perfTtft
      const roundDurationMs = Math.max(0, ports.clock.now() - roundStartedClockMs)
      const transportMeta = ports.takeRoundTransportMeta?.(params.requestId)
      const targetMessageId = transportMeta?.replyId ?? settledReplyId
      if (targetMessageId.trim() !== '') {
        roundDiagnosticRegistry.record({
          ...transportMeta,
          messageId: targetMessageId,
          billingRoundId: params.billingRoundId,
          attempt: params.attempt,
          ...(ttftMs === null ? {} : { ttftMs }),
          durationMs: roundDurationMs,
        })
      }
      if (settledOutcome !== undefined) {
        const totalBytes = Math.max(streamBytes, utf8ByteLength(settledOutcome.finalText))
        emitTelemetry('chat.round.settled', {
          requestId: params.requestId,
          billingRoundId: params.billingRoundId,
          attempt: params.attempt,
          mode: params.mode,
          status: settledOutcome.status,
          tier: settledOutcome.tier,
          category: settledOutcome.category,
          ttftMs,
          totalBytes,
          durationMs: roundDurationMs,
          chunks: cadenceSnap.count,
        })
        if (
          (settledOutcome.status === 'error' ||
            settledOutcome.hasPersistenceNotice ||
            settledOutcome.finalText.length === 0) &&
          settledOutcome.usage !== null
        ) {
          emitTelemetry(
            'billing.client.undelivered_charged',
            {
              requestId: params.requestId,
              billingRoundId: params.billingRoundId,
              attempt: params.attempt,
              errorTier: settledOutcome.tier ?? (settledOutcome.hasPersistenceNotice ? 'persistence_failed' : 'empty_reply'),
              status: settledOutcome.status,
              totalTokens: settledOutcome.usage.totalTokens,
              textLength: settledOutcome.finalText.length,
              hasPersistenceNotice: settledOutcome.hasPersistenceNotice,
            },
            true,
          )
        }
      }
      if (pendingResync !== false) {
        const resyncMode = pendingResync
        const settledRound = roundInFlight
        const triggerResync = (): void => {
          void resyncSessionFromStore({ preserveUi: resyncMode === 'preserveUi' })
        }
        if (settledRound !== null) {
          void settledRound.then(triggerResync, triggerResync)
        } else {
          triggerResync()
        }
      }
    }
  }

  const startRound = (params: Parameters<typeof runRound>[0]): void => {
    trackRound(runRound(params))
  }

  let draftText = ''
  let draftRevision = 0
  let draftTextRevision = 0
  let editDraftRevision = 0
  let restoringDraft = false
  const DRAFT_SAVE_DEBOUNCE_MS = 300
  const currentEditingDraft = ():
    | import('../../shell/adapters/composerDraftStore.js').ComposerEditingDraft
    | undefined =>
    state.editing.messageId === null
      ? undefined
      : { messageId: state.editing.messageId, text: state.editing.draft }
  const persistCurrentDraft = (): void => {
    const editing = currentEditingDraft()
    const saving = editing === undefined
      ? ports?.draft?.save(draftText)
      : ports?.draft?.save(draftText, editing)
    void saving?.catch(() => logFailure('chat.draft-save-failed', {}))
  }
  const flushDraftSave = (): void => {
    if (draftSaveTimer !== null) {
      clearTimeout(draftSaveTimer)
      draftSaveTimer = null
    }
    draftSaveDirty = false
    persistCurrentDraft()
  }
  const saveDraft = (immediate = true): void => {
    if (immediate) {
      flushDraftSave()
      return
    }
    draftSaveDirty = true
    if (draftSaveTimer !== null) {
      clearTimeout(draftSaveTimer)
    }
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null
      if (!draftSaveDirty) return
      draftSaveDirty = false
      persistCurrentDraft()
    }, DRAFT_SAVE_DEBOUNCE_MS)
  }
  onEditingCleared = () => {
    ports?.clearPendingEditFiles?.()
    if (!restoringDraft) {
      saveDraft(true)
    }
  }

  const unsubscribePendingFiles = ports?.subscribePendingFiles?.(() => {
    if (!restoringDraft) {
      draftRevision += 1
      saveDraft(true)
    }
    settleSendGuard?.()
    emit()
  })
  const unsubscribePendingEditFiles = ports?.subscribePendingEditFiles?.(() => {
    settleSendGuard?.()
    emit()
  })
  const unsubscribeSessionMeta = ports?.subscribeSessionMeta?.(({ sessionId, patch }) => {
    if (disposed || state.session === null || state.session.id !== sessionId) return
    const nextTitle = patch.title !== undefined ? patch.title : state.session.title
    const nextPinnedAt = patch.hasPinnedAt ? patch.pinnedAt : state.session.pinnedAt
    if (nextTitle === state.session.title && nextPinnedAt === state.session.pinnedAt) return
    const nextSession: ChatSession = {
      ...state.session,
      title: nextTitle,
    }
    if (nextPinnedAt === undefined) {
      delete (nextSession as { pinnedAt?: number }).pinnedAt
    } else {
      ;(nextSession as { pinnedAt?: number }).pinnedAt = nextPinnedAt
    }
    state = { ...state, session: nextSession }
    emit()
  })

  const actions: ChatScreenActions = {
    loadOlderHistoryPage: async () => {
      if (disposed || ports?.loadOlderHistoryPage === undefined) return []
      return ports.loadOlderHistoryPage()
    },
    draftChange(text: string): void {
      if (text !== state.chat.composer.draft) {
        // 改稿即撤回这次发送意图；就算改回原文，也要再次确认发送。
        const hadGuard = settleSendGuard?.() ?? false
        draftText = text
        draftTextRevision += 1
        draftRevision += 1
        // 文本草稿 300ms 尾防抖写盘，消除每次敲字排队列写盘卡顿（U7 / P6）；切后台/卸载/提交立即 flush。
        saveDraft(false)
        if (hadGuard) emit()
      }
      chat({ type: 'draftChange', text, composing: ime.composing })
    },

    compositionStart(): void {
      syncComposing(true)
    },

    compositionEnd(): void {
      syncComposing(false)
    },

    submit(onSubmitted?: () => void): void {
      if (ports === null || disposed || settleSendGuard !== null) {
        return
      }
      // 组合态守门：组合期间的回车属于输入法（选词/上屏），不是发送意图。
      // 判定在 imeGuard.ts（纯函数，用例直接驱动它），这里只消费结果。
      const step = stepIme(ime, { type: 'enter' })
      ime = step.state
      if (!step.send) {
        dispatch({ type: 'imeBlocked' })
        return
      }
      // CC-1：停止后引擎还在收尾时不许把新的一轮送进去（守卫是异步读，这里先拦一次）
      if (blockWhileSettling()) {
        return
      }

      const text = state.chat.composer.draft
      if (text.trim() === '' && !hasPendingFiles()) {
        return
      }
      if (draftSaveDirty) flushDraftSave()
      const submittedDraftRevision = draftRevision
      if (awaitHistory(() => {
        if (draftRevision === submittedDraftRevision && state.chat.composer.draft === text) actions.submit(onSubmitted)
      })) return
      const proceed = (): void => {
        // CC-1：异步守卫走完时引擎可能刚进入「收尾中」，这里再判一次
        if (text !== state.chat.composer.draft || blockWhileSettling()) {
          return
        }
        const requestId = ports.ids.next()
        const userMessageId = ports.ids.next()
        const assistantMessageId = ports.ids.next()
        const before = state.chat.messages.length
        const files = ports.pendingFiles?.() ?? []

        if (state.sendBlock !== null) {
          dispatch({ type: 'sendBlockDismissed' })
        }
        chat({
          type: 'submit',
          nowMs: ports.clock.now(),
          requestId,
          userMessageId,
          assistantMessageId,
          text,
          ...(files.length === 0 ? {} : { files }),
        })
        if (state.chat.messages.length === before) {
          // 被 ViewModel 挡下（空内容 / 正在生成），不调用例、不留半条消息
          return
        }
        const billingRoundId = ports.ids.next()
        onSubmitted?.()
        startRound({
          mode: 'send',
          requestId,
          billingRoundId,
          attempt: 1,
          messageId: assistantMessageId,
          epoch: state.chat.epoch,
          text,
          regenerateTarget: assistantMessageId,
          optimisticUserId: userMessageId,
        })
      }

      const guard = ports.sendGuard
      if (guard === undefined) {
        proceed()
        return
      }

      const settle = (): boolean => {
        if (settleSendGuard !== settle) {
          return false
        }
        clearTimeout(timeout)
        settleSendGuard = null
        return true
      }
      const timeout = setTimeout(() => {
        if (!settle()) {
          return
        }
        dispatch({
          type: 'sendBlocked',
          block: {
            code: 'chat-send-guard-timeout',
            message: '发送前检查超时，草稿已保留，请再试一次。',
            actionLabel: null,
            action: null,
          },
        })
      }, SEND_GUARD_TIMEOUT_MS)
      settleSendGuard = settle
      emit()
      void Promise.resolve()
        .then(() => (settleSendGuard === settle ? guard.check() : undefined))
        .then((verdict) => {
          if (verdict === undefined || !settle()) {
            return
          }
          if (verdict.ok) {
            proceed()
            return
          }
          dispatchSendBlocked(verdict)
        })
        .catch((error: unknown) => {
          // 守卫自己炸了：不猜「可以发」，也不静默吞掉 —— 落成一次提示，让用户看得见
          if (!settle()) {
            return
          }
          dispatch({ type: 'notice', error: toChatError(error, 'chat-send-guard-threw') })
        })
    },

    dismissSendBlock(): void {
      dispatch({ type: 'sendBlockDismissed' })
    },

    setPresentationWaiter(waiter): void {
      presentationWaiter = waiter
      if (waiter === null) finishPresentation?.()
    },

    stop(visiblePrefix): void {
      if (ports === null) {
        return
      }
      const requestId = state.chat.activeRequestId
      if (requestId === null) {
        return
      }
      let settledText: string | undefined
      if (activeRoundScheduler !== null && activeRoundScheduler.requestId === requestId) {
        settledText = activeRoundScheduler.stopImmediately()
        stoppedSettledByRequestId.set(requestId, settledText)
      }
      // 先把界面落到 stopped（保住已收到的内容），再让上游取消；取消结果不改变界面结论
      const effectiveVisiblePrefix = settledText === undefined ? visiblePrefix : undefined
      if (effectiveVisiblePrefix !== undefined) {
        const messageId = state.chat.messages.find((message) => message.id === state.chat.stream?.messageId)?.id
        if (messageId !== undefined) stoppedRequest = { requestId, epoch: state.chat.epoch, messageId, visiblePrefix: effectiveVisiblePrefix }
      }
      chat({
        type: 'stop',
        nowMs: ports.clock.now(),
        requestId,
        ...(settledText === undefined ? {} : { settledText }),
        ...(effectiveVisiblePrefix === undefined ? {} : { visiblePrefix: effectiveVisiblePrefix }),
      })
      const stopInput = settledText !== undefined
        ? { requestId, settledText }
        : effectiveVisiblePrefix
      void ports.useCases.stop(stopInput).catch((error: unknown) => {
        dispatch({ type: 'notice', error: toChatError(error, 'chat-stop-threw') })
      })
      finishPresentation?.()
    },

    retry(messageId?: string): void {
      if (awaitHistory(() => actions.retry(messageId))) return
      if (ports === null || disposed || state.connectivity === 'offline' || state.chat.activeRequestId !== null) return
      if (!guardMutation()) return
      const settlingRound = roundInFlight
      if (settlingRound !== null) {
        const failed = selectMessageItems(state.chat).at(-1)
        if (failed?.status !== 'error' || (messageId !== undefined && failed.id !== messageId)) {
          blockWhileSettling()
          return
        }
        // The failure can render just before the tracked round releases.
        const sessionId = state.session?.id
        const epoch = state.chat.epoch
        const resume = (): void => {
          if (!disposed && state.session?.id === sessionId && state.chat.epoch === epoch && roundInFlight === null) {
            actions.retry(messageId)
          }
        }
        void settlingRound.then(resume, resume)
        return
      }

      const diskPath = state.session === null ? null : toMessageItems(state.session)
      const onDisk =
        messageId !== undefined && diskPath !== null && diskPath.some((message) => message.id === messageId)
          ? messageId
          : null
      const target =
        onDisk ?? retryTargetOf(diskPath ?? selectMessageItems(state.chat))
      if (target === null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-retry-no-target', retryable: false, message: '没有可重试的回答（只有失败或被停止的回答能重试）' },
        })
        return
      }
      if (snapshot.canContinueMessageId === target && diskPath?.at(-1)?.status === 'error') {
        actions.continueGeneration(target)
        return
      }
      const requestId = ports.ids.next()
      const replyId = ports.ids.next()
      const targetMessage = (diskPath ?? selectMessageItems(state.chat)).find((message) => message.id === target)
      const previousFailed = targetMessage?.status === 'error' ? failedRoundByMessageId.get(target) : undefined
      const billingRoundId =
        previousFailed?.billingRoundId ?? ports.ids.next()
      const attempt =
        targetMessage?.status === 'error'
          ? (previousFailed !== undefined ? previousFailed.attempt + 1 : 2)
          : 1
      const epoch = state.chat.epoch + 1
      const previousMessages = state.chat.messages
      chat({ type: 'beginRound', requestId, epoch, retry: { targetId: target, replyId, nowMs: ports.clock.now() } })
      startRound({
        mode: 'regenerate',
        requestId,
        billingRoundId,
        attempt,
        messageId: replyId,
        epoch,
        text: '',
        regenerateTarget: target,
        retryPreviousMessages: previousMessages,
      })
    },

    continueGeneration(messageId: string): void {
      if (awaitHistory(() => actions.continueGeneration(messageId))) return
      if (ports === null || disposed || state.connectivity === 'offline') return
      if (!guardMutation()) return
      if (blockWhileSettling()) return
      if (state.chat.activeRequestId !== null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-round-busy', retryable: false, message: '当前回答仍在生成，稍后再续写' },
        })
        return
      }
      if (ports.useCases.continueGeneration === undefined) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-continue-unwired', retryable: false, message: '续写还没接线' },
        })
        return
      }
      const requestId = ports.ids.next()
      const targetMessage = (state.session === null ? selectMessageItems(state.chat) : toMessageItems(state.session))
        .find((message) => message.id === messageId)
      const previousFailed = targetMessage?.status === 'error' ? failedRoundByMessageId.get(messageId) : undefined
      const billingRoundId = previousFailed?.billingRoundId ?? ports.ids.next()
      const attempt =
        targetMessage?.status === 'error'
          ? (previousFailed !== undefined ? previousFailed.attempt + 1 : 2)
          : 1
      const epoch = state.chat.epoch + 1
      const previousMessages = state.chat.messages
      chat({ type: 'beginRound', requestId, epoch, continuationId: messageId })
      startRound({
        mode: 'continue',
        retryPreviousMessages: previousMessages,
        requestId,
        billingRoundId,
        attempt,
        messageId,
        epoch,
        text: '',
        regenerateTarget: messageId,
      })
    },

    switchVersion(messageId: string): void {
      if (awaitHistory(() => actions.switchVersion(messageId))) return
      if (ports === null) {
        return
      }
      if (state.chat.activeRequestId !== null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-round-busy', retryable: false, message: '生成结束后再切换分支' },
        })
        return
      }
      void ports.useCases.switchVersion(messageId).then((result) => {
        if (result.ok) {
          dispatch({ type: 'snapshotLoaded', session: result.session })
          return
        }
        dispatch({
          type: 'notice',
          error: { code: result.code, retryable: false, message: result.message },
        })
      })
    },

    scroll(offsets: { offsetY: number; contentHeight: number; viewportHeight: number }): void {
      if (ports === null) {
        return
      }
      chat({ type: 'scroll', ...offsets, nowMs: ports.clock.now() })
    },

    jumpToBottom(): void {
      if (ports === null) {
        return
      }
      chat({ type: 'jumpToBottom', nowMs: ports.clock.now() })
    },

    dismissError(): void {
      dispatch({ type: 'noticeDismissed' })
      chat({ type: 'dismissError' })
    },

    cancelQueuedHistoryAction() { afterHistoryLoaded = undefined },
    beginEdit(messageId: string): void {
      if (awaitHistory(() => actions.beginEdit(messageId))) return

      const target = state.chat.messages.find((message) => message.id === messageId)
      if (target === undefined || target.role !== 'user') {
        return
      }

      if (state.chat.activeRequestId !== null) {
        return
      }
      if (state.editing.messageId !== messageId) {
        ports?.clearPendingEditFiles?.()
      }
      editDraftRevision += 1
      dispatch({ type: 'editBegin', messageId, draft: target.text })
      saveDraft(true)
    },

    changeEditDraft(text: string): void {
      if (state.editing.messageId === null) {
        return
      }
      const changed = text !== state.editing.draft
      dispatch({ type: 'editDraftChange', text })
      if (changed) {
        editDraftRevision += 1
        saveDraft(false)
      }
    },

    cancelEdit(): void {
      if (state.editing.messageId !== null) {
        editDraftRevision += 1
      }
      dispatch({ type: 'editEnd' })
    },

    commitEdit(messageId: string, text: string): void {
      // 不在编辑这条消息 → 串台事件，丢掉（不许拿别的消息的草稿去改它）
      if (state.editing.messageId !== messageId) {
        return
      }
      const content = text.trim()
      if (content === '' && !hasPendingEditFiles() && !hasMessageFiles(state.chat, messageId)) {
        return
      }
      if (ports === null) {
        return
      }
      if (!guardMutation()) return
      if (draftSaveDirty) {
        flushDraftSave()
      }
      const useCase = ports.useCases.edit
      if (useCase === undefined) {
        chat({ type: 'editText', messageId, text: content })
        dispatch({ type: 'editEnd' })
        dispatch({
          type: 'notice',
          error: {
            code: 'chat-edit-not-persisted',
            retryable: false,
            message: '改动只落在当前界面：本机装配层没有提供「修改提问」的用例，重启后会回到原文',
          },
        })
        return
      }

      if (state.chat.activeRequestId !== null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-round-busy', retryable: false, message: '当前回答仍在生成，稍后再修改' },
        })
        return
      }
      if (blockWhileSettling()) {
        return
      }
      if (state.session !== null && !hasVisibleMessageId(state.session, messageId)) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-edit-not-allowed', retryable: false, message: '这条提问还没落库，暂时改不了它' },
        })
        void resyncSessionFromStore()
        return
      }
      const requestId = ports.ids.next()
      const billingRoundId = ports.ids.next()
      const epoch = state.chat.epoch + 1

      chat({ type: 'beginRound', requestId, epoch })
      startRound({
        mode: 'edit',
        requestId,
        billingRoundId,
        attempt: 1,
        messageId,
        epoch,
        text: content,
        regenerateTarget: messageId,
      })
    },
  }

  let unsubscribeLifecycle: (() => void) | undefined
  let checkpointReconciliation: Promise<void> | undefined

  const reconcileCheckpoints = (): Promise<void> => {
    if (ports === null || disposed || roundInFlight !== null || state.chat.activeRequestId !== null) {
      return Promise.resolve()
    }
    if (checkpointReconciliation !== undefined) return checkpointReconciliation
    const session = state.session
    const epoch = state.chat.epoch
    const sameConversation = () => !disposed && state.session?.id === session?.id && state.chat.epoch === epoch &&
      state.chat.activeRequestId === null && roundInFlight === null
    const stillCurrent = () => sameConversation() && state.session === session
    checkpointReconciliation = (async () => {
      const recovery = await readInterruptedCheckpoints(
        ports.checkpoints,
        ports.clock.now(),
        (event, detail) => emitTelemetry(event, detail),
      )
      if (disposed || state.session?.id !== session?.id) return
      if (recovery.kind !== 'clear' || state.recovery.kind !== 'interrupted') {
        dispatch({ type: 'recovery', state: recovery })
      }
      if (stillCurrent() && recovery.kind === 'interrupted' && session !== null &&
          recovery.items.some((item) => item.sessionId === session.id && session.messages.some((message) =>
            message.id === item.messageId && message.role === 'assistant' &&
            (message.status === 'streaming' || message.status === 'pending')))) {
        const loaded = await ports.useCases.load()
        if (!stillCurrent()) return
        if (loaded.ok) dispatch({ type: 'snapshotLoaded', session: loaded.session })
      }
    })().catch((error: unknown) => {
      if (stillCurrent()) dispatch({ type: 'recovery', state: { kind: 'failed', detail: String(error) } })
    }).finally(() => { checkpointReconciliation = undefined })
    return checkpointReconciliation
  }

  const attachBackgroundRoundIfActive = (): void => {
    if (disposed || ports === null || ports.stream === undefined || state.session === null || state.chat.activeRequestId !== null) {
      return
    }
    const sessionId = state.session.id
    const active = ports.stream.getActiveRound?.(sessionId)
    const sessionBusy = active !== undefined || ports.stream.isSessionActive?.(sessionId) === true
    if (!sessionBusy) {
      return
    }
    // 找到盘上对应的在途回复消息（切出再切回时重挂实时流与停止键，INV-02）。
    let targetReplyId: string | undefined
    for (let index = state.chat.messages.length - 1; index >= 0; index -= 1) {
      const candidate = state.chat.messages[index]
      if (candidate.role === 'assistant' && (candidate.status === 'streaming' || candidate.status === 'pending')) {
        targetReplyId = candidate.id
        break
      }
    }
    if (targetReplyId === undefined || active === undefined) {
      // 首次落盘尚在写队列或流刚开始尚未广播首个分片时，仍先订阅终态完成通知，确保落定后必重读最新分支、绝不卡在旧快照。
      unsubscribeCompletion?.()
      unsubscribeCompletion = ports.stream.subscribeCompletion?.(sessionId, (finishedRoundId) => {
        if (disposed || (active !== undefined && finishedRoundId !== '' && finishedRoundId !== active.roundId)) return
        unsubscribeCompletion?.()
        unsubscribeCompletion = null
        void ports.useCases.load().then((reloaded) => {
          if (disposed || !reloaded.ok) return
          dispatch({ type: 'snapshotLoaded', session: reloaded.session })
        }).catch(() => {})
      }) ?? null
      return
    }
    const attachedReplyId = targetReplyId
    const attachedEpoch = state.chat.epoch
    state = {
      ...state,
      chat: {
        ...state.chat,
        activeRequestId: active.roundId,
        stream: {
          requestId: active.roundId,
          messageId: attachedReplyId,
          epoch: attachedEpoch,
          text: '',
          firstDeltaAtMs: ports.clock.now(),
          lastFlushAtMs: ports.clock.now(),
        },
        messages: state.chat.messages.map((message) =>
          message.id === attachedReplyId
            ? {
                ...message,
                status: 'streaming',
                text: active.text.length > message.text.length ? active.text : message.text,
              }
            : message,
        ),
      },
    }
    if (active.reasoning !== '') {
      liveReasoning = { id: attachedReplyId, text: active.reasoning, createdAt: active.startedAt }
    }
    emit()

    let bufferedReasoning = ''
    const flushReasoning = (): void => {
      if (bufferedReasoning === '' || state.chat.activeRequestId !== active.roundId) return
      liveReasoning = {
        id: attachedReplyId,
        text: (liveReasoning?.text ?? '') + bufferedReasoning,
        createdAt: active.startedAt,
      }
      bufferedReasoning = ''
      emit(true)
    }
    unsubscribeStream?.()
    unsubscribeStream = ports.stream.subscribe((event) => {
      if (disposed || state.chat.activeRequestId !== active.roundId) return
      if (event.kind === 'reasoning') {
        bufferedReasoning += event.text
        if (liveReasoning === undefined || ports.schedule === undefined) flushReasoning()
        return
      }
      chat({
        type: 'delta',
        nowMs: ports.clock.now(),
        requestId: active.roundId,
        messageId: attachedReplyId,
        epoch: attachedEpoch,
        text: event.text,
      })
      if (ports.schedule === undefined) {
        chat({ type: 'tick', nowMs: ports.clock.now() })
      }
    }, active.roundId, sessionId)
    cancelTick?.()
    if (ports.schedule !== undefined) {
      const activeClock = ports.clock
      cancelTick = ports.schedule(STREAM_FLUSH_MIN_MS, () => {
        flushReasoning()
        chat({ type: 'tick', nowMs: activeClock.now() })
      })
    }
    unsubscribeCompletion?.()
    unsubscribeCompletion = ports.stream.subscribeCompletion?.(sessionId, (finishedRoundId) => {
      if (disposed || (finishedRoundId !== '' && finishedRoundId !== active.roundId)) return
      unsubscribeStream?.()
      unsubscribeStream = null
      cancelTick?.()
      cancelTick = null
      unsubscribeCompletion?.()
      unsubscribeCompletion = null
      liveReasoning = undefined
      void ports.useCases.load().then((reloaded) => {
        if (disposed || !reloaded.ok) return
        dispatch({ type: 'snapshotLoaded', session: reloaded.session })
      }).catch(() => {
        // 终态重载失败时由后续前台对账或用户交互兜底
      })
    }) ?? null
  }

  const subscribeForeground = (): void => {
    const lifecycle = ports?.lifecycle
    if (disposed || lifecycle === undefined || unsubscribeLifecycle !== undefined || lifecycle.capability().status === 'blocked') return
    let previous: import('../../infrastructure/platform/lifecyclePort.js').LifecycleSnapshot | undefined
    unsubscribeLifecycle = lifecycle.subscribe((next) => {
      const returning = previous?.visibility === 'background' && next.visibility === 'foreground'
      const backgrounding = next.visibility === 'background'
      previous = next
      dispatch({ type: 'connectivity', connectivity: next.connectivity })
      if (backgrounding) {
        if (draftSaveDirty) flushDraftSave()
        void ports?.flushStreamingCheckpoint?.().catch(() => logFailure('chat.checkpoint-flush-failed', {}))
      }
      if (returning) void reconcileCheckpoints()
    })
  }

  const boot = async (): Promise<void> => {
    if (ports === null) {
      return
    }
    dispatch({ type: 'recovery', state: { kind: 'loading' } })
    if (!hasPreload && ports.loadRecentHistory !== undefined) {
      waitingForHistory = true
      try {
        const page = await ports.loadRecentHistory()
        if (disposed) return
        if (page !== undefined && page.messages.length > 0) {
          recentHistory = page
          emit()
        }
      } catch {
        logFailure('chat.recent-history-unavailable', {})
      }
    }
    if (disposed) return
    const shouldRefreshOnBoot = ports.preloadedSession?.refreshOnBoot === true
    try {
      const loaded = hasPreload && !shouldRefreshOnBoot ? undefined : await ports.useCases.load()
      if (disposed) return
      if (loaded?.ok || loaded?.code === 'session-not-found') recentHistory = undefined
      if (loaded === undefined) {
        ports.preloadedSession?.consume()
      } else if (loaded.ok) {
        ports.preloadedSession?.consume()
        const next = loaded.session
        if (!hasPreload || next === null || !sessionsEqualShallow(state.session, next)) {
          dispatch({ type: 'snapshotLoaded', session: next })
        }
      } else if (loaded.code === 'session-not-found' && ports.onSessionMissing !== undefined) {
        // 降级：这条会话盘上没有了，就当一个全新对话（错误只留日志），并让壳把路由换成新对话
        ports.log?.('chat.session-missing', { sessionId: ports.sessionId, message: loaded.message })
        dispatch({ type: 'snapshotLoaded', session: null })
        ports.onSessionMissing(ports.sessionId)
      } else {
        dispatch({
          type: 'sessionFailed',
          error: { code: loaded.code, retryable: loaded.code !== 'session-not-found', message: loaded.message },
        })
      }
    } catch (error) {
      if (disposed) return
      dispatch({ type: 'sessionFailed', error: toChatError(error, 'session-load-threw') })
    }
    waitingForHistory = false
    attachBackgroundRoundIfActive()
    const waitingAction = afterHistoryLoaded
    afterHistoryLoaded = undefined
    if (!disposed && state.session !== null) waitingAction?.()
    const recovery = reconcileCheckpoints()
    subscribeForeground()
    if (ports.draft && (draftRevision === 0 || editDraftRevision === 0)) {
      try {
        const saved = await ports.draft.load()
        if (saved && !disposed) {
          let staleEditing = false
          restoringDraft = true
          try {
            if (draftRevision === 0) {
              draftText = saved.text
              ports.draft.restoreAttachments(saved.attachments)
              chat({ type: 'draftChange', text: saved.text, composing: false })
            }
            if (
              saved.editing !== undefined &&
              editDraftRevision === 0 &&
              state.editing.messageId === null &&
              state.chat.activeRequestId === null
            ) {
              const canRestoreEditing = state.chat.messages.some(
                (message) => message.id === saved.editing?.messageId && message.role === 'user',
              )
              if (canRestoreEditing) {
                dispatch({
                  type: 'editBegin',
                  messageId: saved.editing.messageId,
                  draft: saved.editing.text,
                })
              } else {
                staleEditing = true
              }
            }
          } finally {
            restoringDraft = false
          }
          if (staleEditing) {
            saveDraft(true)
          }
        }
      } catch {
        logFailure('chat.draft-load-failed', {})
      }
    }
    await recovery
  }

  return {
    getLiveReasoning: () => liveReasoning,
    getLiveMessage: () => liveMessage,
    subscribeLiveMessage(listener) {
      if (disposed) return () => {}
      liveListeners.add(listener)
      return () => { liveListeners.delete(listener) }
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (disposed) {
        return () => {}
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    boot,
    actions,
    dispose(): void {
      if (draftSaveDirty) flushDraftSave()
      else if (draftSaveTimer !== null) {
        clearTimeout(draftSaveTimer)
        draftSaveTimer = null
      }
      // 刷新/流式生成中途切换对话卸载时，立即把已收到的流式增量刷盘，避免未满 800 字阈值的内容在切走期间滞留内存。
      if (state.chat.activeRequestId !== null || roundInFlight !== null) {
        void ports?.flushStreamingCheckpoint?.().catch(() => logFailure('chat.checkpoint-flush-failed', {}))
      }
      disposed = true
      unsubscribeLifecycle?.()
      finishPresentation?.()
      stoppedRequest = null
      presentationWaiter = null
      unsubscribePendingFiles?.()
      unsubscribePendingEditFiles?.()
      unsubscribeSessionMeta?.()
      settleSendGuard?.()
      afterHistoryLoaded = undefined
      listeners.clear()
      liveListeners.clear()
      unsubscribeStream?.()
      unsubscribeStream = null
      unsubscribeCompletion?.()
      unsubscribeCompletion = null
      cancelTick?.()
      cancelTick = null
      roundInFlight = null
    },
  }
}
