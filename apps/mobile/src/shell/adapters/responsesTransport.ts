/** Bridge a stateless Responses round into the chat domain event stream. */
import type {
  Cancellation,
  ChatRoundRequest,
  ChatStreamEvent,
  ChatTransport,
} from '../../../../../src/features/chat/index.js'
import type {
  ResponsesGateway,
  ResponsesRequest,
  RoundResult,
  RoundRequest,
  SendOptions,
} from '../../../../../src/services/api/responses/index.js'
import {
  isQuotaExhaustedText,
  mapGatewayUpstreamSignal,
  UPSTREAM_HTML_CODE,
} from '@jingluo/contracts/gatewayErrors'
import { chatStreamBus, type ChatStreamBus, type ChatStreamRoundMeta } from './chatStreamBus.js'
import { createStreamCadence, logStreamCadence } from '../../infrastructure/streamCadence.js'

export type ResponsesTransportDiagnostic = (
  event: 'round-started' | 'round-settled' | 'round-failed' | 'round-attempts' | 'round-timing',
  detail: Readonly<Record<string, unknown>>,
) => void

export type RoundCompletionUsageContext = {
  readonly replyStatus: RoundResult['status']
  readonly requestId?: string
  readonly streamUsage?: {
    readonly input_tokens?: number
    readonly output_tokens?: number
    readonly cache_read_input_tokens?: number
    readonly cache_creation_input_tokens?: number
  }
}

export type PrepareStage = 'serialization' | 'attachment_upload'

export type PrepareControls = {
  readonly onStage: (stage: PrepareStage, detail?: { readonly pendingBytes?: number }) => void
  readonly onProgress: (detail?: { readonly uploadedBytes?: number }) => void
}

const prepareControlsBySignal = new WeakMap<AbortSignal, PrepareControls>()

/** 从本轮 prepare 传入的 AbortSignal 获取准备期阶段控制口（不破坏 `(request, signal)` 双参签名）。 */
export const getPrepareControls = (signal: AbortSignal): PrepareControls | undefined =>
  prepareControlsBySignal.get(signal)

export type StatelessResponsesTransportInput = {
  /** Resolve the payload and gateway from one endpoint snapshot for this round. */
  readonly prepare: (
    request: ChatRoundRequest,
    signal: AbortSignal,
    controls?: PrepareControls,
  ) => Promise<{
    readonly gateway: Pick<ResponsesGateway, 'sendStatelessRound'>
    readonly request: ResponsesRequest
    readonly onCompleted?: (clientRequestId: string | undefined, context?: RoundCompletionUsageContext) => void
    readonly onSettled?: (clientRequestId: string | undefined, context: RoundCompletionUsageContext) => void
    readonly onUserStop?: (info: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }) => Promise<void> | void
    readonly diagnosticMeta?: Omit<ChatStreamRoundMeta, 'clientRequestId' | 'requestId'>
    readonly continuation?: {
      readonly round: RoundRequest
      readonly gateway: Pick<ResponsesGateway, 'sendRound' | 'commitPending'>
      readonly isCurrent: () => Promise<boolean>
      readonly onCommitted: () => void
    }
  }>
  readonly prepareTimeoutMs?: number
  readonly attachmentUploadStepTimeoutMs?: number
  readonly attachmentUploadMaxTimeoutMs?: number
  readonly settlementTimeoutMs?: number
  readonly streamBus?: ChatStreamBus
  readonly diagnostic?: ResponsesTransportDiagnostic
  readonly timeouts?: SendOptions["timeouts"]
  readonly subscribeForeground?: SendOptions["subscribeForeground"]
  readonly onTiming?: SendOptions['onTiming']
  readonly prepareTimers?: {
    readonly now: () => number
    readonly setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
    readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void
  }
}

type PrepareTimeoutError = {
  readonly kind: 'timeout'
  readonly code: 'prepare_serialization_timeout' | 'prepare_attachment_upload_timeout'
  readonly message: string
}

type PrepareWatchdog = {
  readonly controls: PrepareControls
  readonly readTimeoutError: () => PrepareTimeoutError | undefined
  readonly onTimeout: (cb: (err: PrepareTimeoutError) => void) => void
  readonly dispose: () => void
}

const createPrepareWatchdog = (
  input: Pick<StatelessResponsesTransportInput, 'prepareTimeoutMs' | 'attachmentUploadStepTimeoutMs' | 'attachmentUploadMaxTimeoutMs' | 'prepareTimers'>,
  controller: AbortController,
): PrepareWatchdog => {
  const timers = input.prepareTimers ?? {
    now: () => Date.now(),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  }
  const serializeMs = input.prepareTimeoutMs ?? 30_000
  const maxCapMs = Math.max(serializeMs, input.attachmentUploadMaxTimeoutMs ?? 150_000)
  const startedAt = timers.now()
  let stage: PrepareStage = 'serialization'
  let pendingBytes = 0
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let timeoutError: PrepareTimeoutError | undefined
  let listener: ((err: PrepareTimeoutError) => void) | undefined

  const arm = (delayMs: number): void => {
    if (settled) return
    if (timer !== null) timers.clearTimeout(timer)
    const remainingTotal = Math.max(0, (startedAt + maxCapMs) - timers.now())
    const boundedDelay = stage === 'attachment_upload' ? Math.max(1, Math.min(delayMs, remainingTotal)) : delayMs
    timer = timers.setTimeout(() => {
      if (settled) return
      settled = true
      timeoutError = stage === 'attachment_upload'
        ? { kind: 'timeout', code: 'prepare_attachment_upload_timeout', message: '附件上传超时，请检查网络或重试' }
        : { kind: 'timeout', code: 'prepare_serialization_timeout', message: '准备请求超时' }
      controller.abort()
      listener?.(timeoutError)
    }, boundedDelay)
  }

  const nextUploadStepMs = (): number => {
    if (input.attachmentUploadStepTimeoutMs !== undefined) {
      return Math.max(1, input.attachmentUploadStepTimeoutMs)
    }
    const baseStep = Math.max(serializeMs, 45_000)
    const byteBonus = Math.ceil(pendingBytes / 16_384) * 1_000
    return Math.min(maxCapMs, baseStep + byteBonus)
  }

  arm(serializeMs)

  return {
    controls: {
      onStage: (nextStage, detail) => {
        if (settled) return
        stage = nextStage
        if (typeof detail?.pendingBytes === 'number' && detail.pendingBytes >= 0) {
          pendingBytes = detail.pendingBytes
        }
        arm(nextStage === 'attachment_upload' ? nextUploadStepMs() : serializeMs)
      },
      onProgress: () => {
        if (settled || stage !== 'attachment_upload') return
        arm(nextUploadStepMs())
      },
    },
    readTimeoutError: () => timeoutError,
    onTimeout: (cb) => {
      if (timeoutError !== undefined) cb(timeoutError)
      else listener = cb
    },
    dispose: () => {
      settled = true
      if (timer !== null) {
        timers.clearTimeout(timer)
        timer = null
      }
    },
  }
}

type PrewarmedRoundEntry = {
  readonly controller: AbortController
  readonly unsubscribeCancel: () => void
  readonly promise: ReturnType<StatelessResponsesTransportInput['prepare']>
  readonly watchdog: PrepareWatchdog
}

export const createStatelessResponsesChatTransport = (input: StatelessResponsesTransportInput): ChatTransport => {
  const prewarmed = new WeakMap<ChatRoundRequest, PrewarmedRoundEntry>()
  return {
    prepareRound: (request, cancel) => {
      if (cancel.cancelled || prewarmed.has(request)) return
      const controller = new AbortController()
      const unsubscribeCancel = cancel.onCancel(() => {
        watchdog.dispose()
        controller.abort()
      })
      const watchdog = createPrepareWatchdog(input, controller)
      prepareControlsBySignal.set(controller.signal, watchdog.controls)
      const promise = input.prepare(request, controller.signal, watchdog.controls)
      // 抑制未消费前的 unhandledRejection；真正消费在紧随其后的 iterate() 中 await
      void promise.then(
        () => watchdog.dispose(),
        () => watchdog.dispose(),
      )
      prewarmed.set(request, { controller, unsubscribeCancel, promise, watchdog })
    },
    stream: (request, cancel) => {
      type Commit = (settlement: { persisted: boolean; status: 'done' | 'stopped' | 'error' }) => Promise<void>
      type StopNotify = (info: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }) => Promise<void>
      let commit: Commit | undefined
      let stopNotify: StopNotify | undefined
      const prewarmedEntry = prewarmed.get(request)
      if (prewarmedEntry !== undefined) {
        prewarmed.delete(request)
      }
      return {
        [Symbol.asyncIterator]: () =>
          iterate(
            input,
            request,
            cancel,
            (next) => { commit = next },
            prewarmedEntry,
            (nextStop) => { stopNotify = nextStop },
          ),
        settleTerminal: async (settlement: Parameters<Commit>[0]) => {
          const pending = commit
          commit = undefined
          await pending?.(settlement)
        },
        notifyStop: async (info: Parameters<StopNotify>[0]) => {
          const pendingStop = stopNotify
          stopNotify = undefined
          await pendingStop?.(info)
        },
      }
    },
  }
}

/** 把 SDK 终态失败翻译成宿主已有的回复错误，不向业务暴露 Responses 类型。 */
const failureOf = (result: RoundResult) => {
  const attempt = result.attempts.at(-1)
  const status = attempt?.status
  const error = attempt?.error
  const code = error?.code
  const reasoningCode = error?.upstreamCode ?? code
  if (reasoningCode === 'unsupported_reasoning_control' || reasoningCode === 'invalid_reasoning_control') {
    const message = reasoningCode === 'unsupported_reasoning_control'
      ? '此模型不支持控制深度思考，请切换模型后重试'
      : '深度思考设置无效，请切换模型后重试'
    return status !== undefined && status >= 400
      ? { kind: 'http', status, message, upstreamCode: reasoningCode } as const
      : { kind: 'stream', message, upstreamCode: reasoningCode } as const
  }
  if (attempt?.invalidated) {
    return {
      kind: 'interrupted',
      message: '无法续接上一轮回复',
      upstreamCode: 'previous_response_not_found',
    } as const
  }
  if (code === UPSTREAM_HTML_CODE) {
    return {
      kind: 'stream',
      code: UPSTREAM_HTML_CODE,
      ...(status === undefined ? {} : { status }),
      message: error?.message ?? '服务返回了网页内容',
      ...(error?.detail === undefined ? {} : { detail: error.detail }),
      retryable: false,
    } as const
  }
  const quotaExhausted =
    status === 402 ||
    error?.upstreamCode === 'insufficient_quota' ||
    isQuotaExhaustedText(error?.upstreamCode) ||
    isQuotaExhaustedText(code) ||
    isQuotaExhaustedText(error?.message)
  if (status !== undefined && status >= 400) {
    // Only the SDK's allowlisted HTTP labels cross into the persisted reply error.
    const upstreamCode = quotaExhausted
      ? 'insufficient_quota'
      : (error?.upstreamCode ?? mapGatewayUpstreamSignal(status, code, error?.message))
    const param = error?.upstreamParam
    const detail = (upstreamCode === 'model_not_found' || upstreamCode === 'upstream_error') && attempt?.requestId
      ? `请求 ID：${attempt.requestId}`
      : param === undefined ? undefined : `param: ${param}`
    return {
      kind: 'http',
      status,
      message: `HTTP ${status}`,
      ...(upstreamCode === undefined ? {} : { upstreamCode }),
      ...(detail === undefined ? {} : { detail }),
      ...(quotaExhausted ? { retryable: false } : {}),
    } as const
  }
  const streamUpstreamCode = quotaExhausted
    ? 'insufficient_quota'
    : (error?.upstreamCode ?? mapGatewayUpstreamSignal(undefined, code, error?.message))
  if (streamUpstreamCode !== undefined) {
    return {
      kind: 'stream',
      message: streamUpstreamCode === 'insufficient_quota' ? '余额或额度不足' : (error?.message ?? '响应流失败'),
      upstreamCode: streamUpstreamCode,
      ...(streamUpstreamCode === 'insufficient_quota' ? { retryable: false } : {}),
    } as const
  }
  switch (code) {
    case 'timeout':
      return { kind: 'timeout', code: 'connect_timeout', message: '请求超时' } as const
    case 'timeout_headers':
      return { kind: 'timeout', code: 'connect_timeout', message: '等待响应头超时' } as const
    case 'timeout_first_progress':
      return { kind: 'timeout', code: 'first_token_timeout', message: '等待首个生成进展超时' } as const
    case 'timeout_idle':
      return { kind: 'timeout', code: 'idle_timeout', message: '生成中断流超时' } as const
    case 'timeout_round':
      return { kind: 'timeout', code: 'idle_timeout', message: '本轮达到时间上限' } as const
    case 'stream_interrupted':
      return { kind: 'interrupted', message: '生成中连接中断' } as const
    case 'empty_stream':
    case 'stream_empty':
      return { kind: 'stream', code: 'stream_empty', message: '上游未返回有效内容' } as const
  }
  if (code === 'network') {
    return { kind: 'network', message: '网络请求失败' } as const
  }
  if (code === 'no_body' || code === 'bad_json') {
    return { kind: 'protocol', message: '响应格式不完整' } as const
  }
  if (code === undefined) {
    return { kind: 'interrupted', message: '响应未正常完成' } as const
  }
  return { kind: 'stream', message: '响应流失败' } as const
}

const iterate = async function* (
  input: StatelessResponsesTransportInput,
  request: ChatRoundRequest,
  cancel: Cancellation,
  registerCommit: (commit: (settlement: { persisted: boolean; status: 'done' | 'stopped' | 'error' }) => Promise<void>) => void,
  prewarmedEntry?: PrewarmedRoundEntry,
  registerStop?: (notify: (info: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }) => Promise<void>) => void,
): AsyncGenerator<ChatStreamEvent> {
  if (cancel.cancelled) {
    prewarmedEntry?.unsubscribeCancel()
    prewarmedEntry?.controller.abort()
    return
  }

  const timingStarted = Date.now()
  const controller = prewarmedEntry?.controller ?? new AbortController()
  prewarmedEntry?.unsubscribeCancel()
  const diagnose: ResponsesTransportDiagnostic = (event, detail) => {
    try {
      input.diagnostic?.(event, detail)
    } catch {
      // Diagnostics must not change the result delivered to chat.
    }
  }
  const streamBus = input.streamBus ?? chatStreamBus
  const streamScope = request.streamRoundId === undefined || request.context.sessionId == null
    ? undefined
    : { roundId: request.streamRoundId, sessionId: request.context.sessionId }
  const queue: ChatStreamEvent[] = []
  let queueHead = 0
  let waiter: (() => void) | null = null
  type Outcome = { result: RoundResult } | { error: unknown }
  const state: { outcome?: Outcome } = {}

  const wake = (): void => {
    const resolve = waiter
    waiter = null
    resolve?.()
  }
  const waitForEvent = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiter = resolve
    })

  let emittedAnswerChars = 0
  let stopHandler: ((info: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }) => Promise<void> | void) | undefined
  let stopPromise: Promise<void> | undefined
  const triggerUserStopOnce = (info: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise
    if (stopHandler === undefined) return Promise.resolve()
    stopPromise = Promise.resolve()
      .then(() => stopHandler!(info))
      .catch(() => undefined)
    return stopPromise
  }
  registerStop?.((info) => triggerUserStopOnce(info))

  const watchdog = prewarmedEntry?.watchdog ?? createPrepareWatchdog(input, controller)
  prepareControlsBySignal.set(controller.signal, watchdog.controls)
  const existingPrewarmTimeout = watchdog.readTimeoutError()
  if (existingPrewarmTimeout !== undefined) {
    state.outcome = { error: existingPrewarmTimeout }
  }
  watchdog.onTimeout((err) => {
    state.outcome = { error: err }
    wake()
  })
  const unsubscribe = cancel.onCancel(() => {
    watchdog.dispose()
    controller.abort()
    if (cancel.expired !== true) {
      void triggerUserStopOnce({ stopReason: 'user_stop', receivedAnswerChars: emittedAnswerChars })
    }
    wake()
  })

  const parsed = createStreamCadence()
  const published = createStreamCadence()
  const showReasoning = request.switches.reasoning === 'on' ||
    (request.switches.reasoning !== 'off' && request.switches.thinking)
  const hiddenThinkingBlocks = new Set<number>()
  let streamUsage: RoundCompletionUsageContext['streamUsage']
  let lastTimingRequestId: string | undefined
  let preparedDiagnosticMeta: Omit<ChatStreamRoundMeta, 'clientRequestId' | 'requestId'> | undefined
  const publishDiagnosticMeta = (extra?: Pick<ChatStreamRoundMeta, 'clientRequestId' | 'requestId'>) => {
    const roundId = request.streamRoundId
    if (roundId === undefined || roundId === '') return
    const serverRequestId = extra?.requestId ?? lastTimingRequestId
    if (preparedDiagnosticMeta === undefined && serverRequestId === undefined && extra?.clientRequestId === undefined) return
    try {
      streamBus.emitRoundMeta?.(roundId, {
        ...preparedDiagnosticMeta,
        ...(extra?.clientRequestId === undefined ? {} : { clientRequestId: extra.clientRequestId }),
        ...(serverRequestId === undefined ? {} : { requestId: serverRequestId }),
      })
    } catch {
      // 诊断旁路不可影响主对话链路。
    }
  }
  const sendOptions: SendOptions = {
    timeouts: input.timeouts ?? (showReasoning
      ? { headersMs: 45_000, firstProgressMs: 180_000, idleMs: 90_000, roundMs: 600_000 }
      : { headersMs: 30_000, firstProgressMs: 90_000, idleMs: 60_000, roundMs: 420_000 }),
    ...(input.subscribeForeground === undefined ? {} : { subscribeForeground: input.subscribeForeground }),
    onEvent: (event) => {
      if (controller.signal.aborted || cancel.cancelled) return
      if (event.type === 'message_delta' && event.usage !== undefined) {
        streamUsage = event.usage
      } else if (event.type === 'message_start' && event.message?.usage !== undefined) {
        streamUsage = event.message.usage
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        emittedAnswerChars += event.delta.text.length
        parsed.record(event.delta.text.length)
      }
      if (!showReasoning && request.switches.reasoning === 'off') {
        if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
          hiddenThinkingBlocks.add(event.index)
          return
        }
        if (event.type === 'content_block_delta' && hiddenThinkingBlocks.has(event.index)) return
        if (event.type === 'content_block_stop' && hiddenThinkingBlocks.delete(event.index)) return
      }
      queue.push(event)
      wake()
    },
    signal: controller.signal,
    onTiming: (event) => {
      if (typeof event.requestId === 'string' && event.requestId.trim() !== '') {
        lastTimingRequestId = event.requestId.trim()
        publishDiagnosticMeta()
      }
      diagnose('round-timing', { phase: event.phase, elapsedMs: event.at - timingStarted,
        roundId: request.streamRoundId, requestId: event.requestId })
      try { input.onTiming?.(event) } catch { /* Observers cannot change the request. */ }
    },
  }
  const run = (async () => {
    const round = await (prewarmedEntry ? prewarmedEntry.promise : input.prepare(request, controller.signal, watchdog.controls))
    stopHandler = round.onUserStop
    preparedDiagnosticMeta = round.diagnosticMeta
    publishDiagnosticMeta()
    watchdog.dispose()
    if (controller.signal.aborted || cancel.cancelled) {
      if (cancel.cancelled && cancel.expired !== true) {
        void triggerUserStopOnce({ stopReason: 'user_stop', receivedAnswerChars: emittedAnswerChars })
      }
      return undefined
    }
    const completed = (result: RoundResult): RoundResult => {
      const attempt = result.attempts.at(-1)
      const id = attempt?.clientRequestId
      const serverRequestId = attempt?.requestId ?? lastTimingRequestId
      publishDiagnosticMeta({
        ...(id === undefined ? {} : { clientRequestId: id }),
        ...(serverRequestId === undefined ? {} : { requestId: serverRequestId }),
      })
      const context: RoundCompletionUsageContext = {
        replyStatus: result.status,
        ...(serverRequestId === undefined ? {} : { requestId: serverRequestId }),
        ...(streamUsage === undefined ? {} : { streamUsage }),
      }
      if (result.status === 'done' && !controller.signal.aborted && !cancel.cancelled) {
        round.onCompleted?.(id, context)
      } else if (id !== undefined && !controller.signal.aborted && !cancel.cancelled) {
        round.onSettled?.(id, context)
      }
      return result
    }
    const continuation = round.continuation
    if (continuation === undefined) return completed(await round.gateway.sendStatelessRound(round.request, sendOptions))
    const result = await continuation.gateway.sendRound(continuation.round, {
      ...sendOptions,
      deferCommit: true,
      replayInvalidContinuation: false,
    })
    const { pending } = result
    if (pending !== undefined && (controller.signal.aborted || cancel.cancelled)) {
      continuation.gateway.commitPending(pending, { persisted: false, status: 'stopped' })
    } else if (pending !== undefined) registerCommit(async (settlement) => {
      const persisted = settlement.persisted && settlement.status === 'done' && !cancel.cancelled &&
        await verifySettlement(continuation.isCurrent, cancel, input.settlementTimeoutMs ?? 5_000) && !cancel.cancelled
      // A failed/abandoned verification can only discard the pending continuation.
      const outcome = continuation.gateway.commitPending(pending, { ...settlement, persisted })
      if (outcome.committed) continuation.onCommitted()
    })
    return completed(result)
  })().then(
    (settled) => {
      if (settled !== undefined) {
        if (input.diagnostic !== undefined) diagnose('round-attempts', {
          status: settled.status,
          attempts: settled.attempts.map((attempt) => ({
            mode: attempt.mode,
            reason: attempt.reason,
            inputItems: attempt.inputItems,
            requestBytes: attempt.requestBytes,
            hasPreviousResponseId: attempt.hasPreviousResponseId,
            status: attempt.status,
            completed: attempt.completed,
            invalidated: attempt.invalidated,
            ...(attempt.needFullContext ? { needFullContext: true } : {}),
            aborted: attempt.aborted,
            durationMs: attempt.durationMs,
            ...(attempt.requestId === undefined ? {} : { requestId: attempt.requestId }),
          })),
        })
        if (state.outcome === undefined && !controller.signal.aborted) state.outcome = { result: settled }
      }
      wake()
    },
    (error: unknown): void => {
      watchdog.dispose()
      publishDiagnosticMeta()
      if (state.outcome === undefined && !controller.signal.aborted) state.outcome = { error }
      wake()
    },
  )

  try {
    for (;;) {
      for (;;) {
        const next = queueHead < queue.length ? queue[queueHead++] : undefined
        if (next === undefined) {
          if (queueHead > 0) {
            queue.length = 0
            queueHead = 0
          }
          break
        }
        if (!cancel.cancelled && next.type === 'content_block_delta' && next.delta.type === 'text_delta') {
          published.record(next.delta.text.length)
          try {
            streamBus.emit(next.delta.text, 'delta', streamScope)
          } catch {
            // 屏幕旁路不可改变业务流或落盘结果。
          }
        }
        if (!cancel.cancelled && showReasoning && next.type === 'content_block_delta' && next.delta.type === 'thinking_delta') {
          try {
            streamBus.emit(next.delta.thinking, 'reasoning', streamScope)
          } catch {
            // The display subscriber does not own the persistence stream.
          }
        }
        yield next
      }
      if (cancel.cancelled) return
      const outcome = state.outcome
      if (outcome !== undefined) {
        if ('error' in outcome) {
          const errCode = (outcome.error as { readonly code?: unknown } | null)?.code
          diagnose('round-failed', {
            cancelled: cancel.cancelled,
            ...(typeof errCode === 'string' ? { errorCode: errCode } : {}),
          })
          throw outcome.error
        }
        const { result } = outcome
        if (result.status === 'error' && !cancel.cancelled) {
          diagnose('round-failed', { cancelled: false })
          // 先吐完已收到的部分正文，再抛。
          throw failureOf(result)
        }
        return
      }
      await waitForEvent()
    }
  } finally {
    watchdog.dispose()
    unsubscribe()
    // 消费者提前结束（业务层 break / 抛错）时，不能让网关那边的请求继续挂着
    controller.abort()
    logStreamCadence('parsed-text', parsed.snapshot())
    logStreamCadence('published-text', published.snapshot())
    void run
  }
}

/** Do not keep the per-session round lock while a credential read ignores cancellation. */
const verifySettlement = async (
  verify: () => Promise<boolean>,
  cancel: Cancellation,
  timeoutMs: number,
): Promise<boolean> => {
  if (cancel.cancelled) return false
  let finish: (value: boolean) => void = () => undefined
  const stopped = new Promise<boolean>((resolve) => { finish = resolve })
  const unsubscribe = cancel.onCancel(() => finish(false))
  const timeout = setTimeout(() => finish(false), timeoutMs)
  try {
    return await Promise.race([stopped, Promise.resolve().then(() => cancel.cancelled ? false : verify())])
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
    unsubscribe()
  }
}
