// mod-deps: features/messages
import type { RoundPlan } from '../../../services/chat/pure/chatPlans.js'
import { evaluateDeliveryVerdict, getReplyText, type DeliveryVerdict } from '../../../services/chat/pure/reply.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { applyEvent, replaceMessage, settleReply, type SettledStatus } from '../../messages/index.js'
import { toReplyError } from '../domain/replyError.js'
import { chatFail, chatOk, describeError, type ChatResult } from '../domain/result.js'
import { replySwitches } from '../domain/switches.js'
import type { Cancellation, ChatContext, ChatStreamEvent } from '../ports/chatTransport.js'
import { isStopNotifying, isTerminalCommitting, type ChatPorts, type ChatTerminalSettlement } from './ports.js'
import { createRoundCancellation, ROUND_CLEANUP_TIMEOUT_MS, RoundInterrupted, withinRoundStage } from './roundLifecycle.js'

export type BeforeRoundSettles = (text: string, cancellation: Cancellation) => Promise<void>

export type RunRoundMeta = {
  billingRoundId?: string
  attempt?: number
  providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
  beforeSettles?: BeforeRoundSettles
}

const retainVisiblePrefix = (reply: AssistantMessage, prefix: string, previousText: string): AssistantMessage => {
  const receivedText = getReplyText(reply)
  const safePrefix = prefix.startsWith(previousText) && receivedText.startsWith(prefix)
    ? prefix
    : previousText
  if (!receivedText.startsWith(safePrefix)) {
    return reply
  }
  let remaining = safePrefix.length
  const blocks = reply.blocks.map((block) => {
    if (block.type !== 'text') {
      return block
    }
    const text = block.text.slice(0, remaining)
    remaining -= text.length
    return text === block.text ? block : { ...block, text }
  })
  return { ...reply, blocks }
}

/** 一轮的结局：落盘后的会话、收尾后的回复、终态、以及「这轮到底有没有正文」。 */
export type RoundOutcome = {
  persistenceNotice?: string
  session: Session
  reply: AssistantMessage
  status: SettledStatus
  hasText: boolean
  deliveryVerdict?: DeliveryVerdict
  stopReason?: 'user_stop'
  receivedAnswerChars?: number
}

const owners = new WeakMap<ChatPorts['registry'], Map<string, object>>()

export const CHECKPOINT_INTERVAL_MS = 1_500
export const CHECKPOINT_CHARS = 800
export const FIRST_CHECKPOINT_CHARS = 160

const contextOf = (plan: RoundPlan): ChatContext => ({
  history: plan.history,
  question: plan.question,
  sessionId: plan.session?.id ?? null,
  replyId: plan.reply.id,
  ...(plan.prefix === undefined ? {} : { prefix: plan.prefix }),
})

const ROUND_BASELINE_DRIFT_MARKERS = [
  '增量落盘时会话结构已变化',
  '消息顺序已变化',
  '消息位置已变化',
] as const

/** 识别「首次保存因内存基准快照落后于库内结构被拒」的可自愈漂移错误。 */
export const isRoundBaselineDriftFailure = (result: ChatResult<RoundOutcome>): boolean =>
  !result.ok &&
  result.error.code === 'chat-store-failed' &&
  ROUND_BASELINE_DRIFT_MARKERS.some((marker) => result.error.message.includes(marker))

const save = async (
  ports: ChatPorts,
  session: Session,
  replyId?: string,
  previous?: Session,
  guard?: () => boolean,
): Promise<ChatResult<Session>> => {
  const useIncremental = replyId !== undefined && ports.store.saveRoundChanges !== undefined
  try {
    if (useIncremental) {
      await ports.store.saveRoundChanges!(session, replyId, previous, guard)
    } else {
      await ports.store.saveSession(session, guard)
    }
    return chatOk(session)
  } catch (error) {
    const op = useIncremental ? 'saveRoundChanges' : 'saveSession'
    return chatFail('chat-store-failed', `${op} failed: ${describeError(error)}`, session.id)
  }
}

const settleTerminalOf = async (stream: unknown, settlement: ChatTerminalSettlement): Promise<void> => {
  if (!isTerminalCommitting(stream)) {
    return
  }
  try {
    await stream.settleTerminal(settlement)
  } catch {
    // 续接点退化成本轮全量，用户可见结果不变
  }
}

const notifyStopOf = async (
  stream: unknown,
  info: { stopReason: 'user_stop'; receivedAnswerChars: number },
): Promise<void> => {
  if (!isStopNotifying(stream)) {
    return
  }
  try {
    await stream.notifyStop(info)
  } catch {
    // 取消通知失败不影响已收内容落盘
  }
}

const reportBuiltinDeliveryFailure = (
  ports: ChatPorts,
  event: {
    clientRequestId?: string
    billingRoundId?: string
    errorCode?: string
    receivedAnswerChars: number
    detail?: string
  },
): void => {
  if (typeof ports.onBillingDeliveryFailed === 'function') {
    try {
      ports.onBillingDeliveryFailed(event)
    } catch {
      // 观测失败不影响主结果
    }
    return
  }
  void import('../../../services/diagnostics/collector.js')
    .then((mod) => {
      mod.recordBillingDeliveryFailed?.(event)
    })
    .catch(() => undefined)
}

/** 在首个 await 前登记取消句柄，收尾后释放本轮占用。 */
export const withRoundCancellation = async (
  ports: ChatPorts,
  sessionId: string,
  execute: (cancel: Cancellation) => Promise<ChatResult<RoundOutcome>>,
  { rejectWhileSettling = false }: { rejectWhileSettling?: boolean } = {},
): Promise<ChatResult<RoundOutcome>> => {
  const registeredCancel = ports.newCancellation()
  if ((rejectWhileSettling && ports.registry.isActive?.(sessionId)) || !ports.registry.begin(sessionId, registeredCancel)) {
    return chatFail('chat-round-busy', '上一条回答还在收尾，请稍候再发', sessionId)
  }
  const owner = {}
  let sessions = owners.get(ports.registry)
  if (sessions === undefined) {
    sessions = new Map()
    owners.set(ports.registry, sessions)
  }
  sessions.set(sessionId, owner)
  try {
    return await execute(registeredCancel)
  } finally {
    if (sessions.get(sessionId) === owner) {
      sessions.delete(sessionId)
      ports.registry.end(sessionId)
    }
  }
}

/**
 * 一轮请求的完整编排（send / regenerate / continue / edit 共用）：
 * 落盘（提问 + pending 回复）→ 流式应用事件 → 表现层收尾等待 → 可见前缀截断 → 终态落盘。
 */
export const executeRound = async (
  ports: ChatPorts,
  plan: RoundPlan,
  registeredCancel: Cancellation,
  onInitialPersisted?: (persisted: { readonly session: Session; readonly reply: AssistantMessage }) => void,
  streamRoundIdOrBeforeSettles?: string | BeforeRoundSettles,
  externalCancellation?: Cancellation,
  roundMeta?: RunRoundMeta,
): Promise<ChatResult<RoundOutcome>> => {
  const sessionId = plan.session.id
  const streamRoundId = typeof streamRoundIdOrBeforeSettles === 'string' ? streamRoundIdOrBeforeSettles : undefined
  const beforeSettles =
    typeof streamRoundIdOrBeforeSettles === 'function'
      ? streamRoundIdOrBeforeSettles
      : roundMeta?.beforeSettles

  const sessions = owners.get(ports.registry)
  const expectedOwner = sessions?.get(sessionId)
  const ownsRound = () => expectedOwner === undefined || sessions?.get(sessionId) === expectedOwner

  const roundCancel = createRoundCancellation(externalCancellation?.deadlineAt, externalCancellation?.startedAt)
  const switches = replySwitches(plan.reply)
  roundCancel.tighten(switches.thinking || switches.reasoning !== undefined ? 600_000 : 300_000)
  const liveWrite = (guard: () => boolean) => () => ownsRound() && guard()

  let unsubscribeRegistry: (() => void) | undefined
  let unsubscribeExternal: (() => void) | undefined
  if (typeof registeredCancel.onCancel === 'function') {
    unsubscribeRegistry = registeredCancel.onCancel(roundCancel.abort)
  } else if (registeredCancel.cancelled) {
    roundCancel.abort()
  }
  if (typeof externalCancellation?.onCancel === 'function') {
    unsubscribeExternal = externalCancellation.onCancel(roundCancel.abort)
  } else if (externalCancellation?.cancelled) {
    roundCancel.abort()
  }

  let unregisterFlusher: (() => void) | undefined
  try {
    const effectiveBillingRoundId = roundMeta?.billingRoundId ?? plan.billingRoundId
    const effectiveAttempt = roundMeta?.attempt ?? plan.attempt
    const effectiveProviderKind = roundMeta?.providerKind ?? plan.providerKind
    const roundRequest = {
      context: contextOf(plan),
      switches: replySwitches(plan.reply),
      ...(streamRoundId === undefined ? {} : { streamRoundId }),
      ...(effectiveBillingRoundId === undefined ? {} : { billingRoundId: effectiveBillingRoundId }),
      ...(effectiveAttempt === undefined ? {} : { attempt: effectiveAttempt }),
      ...(effectiveProviderKind === undefined ? {} : { providerKind: effectiveProviderKind }),
    }
    // 在首次保存 SQLite 写事务执行的同时并行预装配只读上下文与附件（不发网络推理请求；若落库失败自动随 roundCancel 中止）
    try {
      ports.transport.prepareRound?.(roundRequest, roundCancel)
    } catch {
      // 预备失败留到 stream() 按原有错误语义统一处理
    }

    let started: ChatResult<Session>
    try {
      started = await withinRoundStage(
        '首次保存',
        (guard) =>
          save(
            ports,
            plan.session,
            plan.previousSession === undefined ? undefined : plan.reply.id,
            plan.previousSession,
            liveWrite(guard),
          ),
        roundCancel,
      )
    } catch (error) {
      if (!(error instanceof RoundInterrupted)) {
        throw error
      }
      roundCancel.abort()
      return chatFail(error.stopped ? 'chat-round-stopped' : 'chat-initial-save-timeout', error.message, sessionId)
    }
    if (!started.ok) {
      roundCancel.abort()
      return started
    }
    try {
      onInitialPersisted?.({ session: plan.session, reply: plan.reply })
    } catch {
      // A UI observer cannot veto a round whose question is already stored.
    }

    let reply = plan.reply
    let lastCheckpointedReply: AssistantMessage = plan.reply
    const blockIndexes = new Map<number, number>()
    let failure: AssistantMessage['error']
    let checkpointAt = ports.plan.clock.now()
    let checkpointChars = 0
    let queuedCheckpoint: AssistantMessage | undefined
    let checkpointWriter: Promise<void> | undefined
    let persistenceNotice: string | undefined

    const writeCheckpoints = async (): Promise<void> => {
      try {
        while (queuedCheckpoint !== undefined) {
          const current = queuedCheckpoint
          queuedCheckpoint = undefined
          try {
            const saved = await withinRoundStage(
              '检查点保存',
              (guard) => save(ports, replaceMessage(plan.session, current), current.id, undefined, liveWrite(guard)),
              roundCancel,
            )
            if (!saved.ok && /不存在|not\s+found|missing/i.test(saved.error.message)) {
              queuedCheckpoint = undefined
              roundCancel.abort()
            }
          } catch (error) {
            if (!(error instanceof RoundInterrupted)) {
              throw error
            }
            persistenceNotice = error.message
            queuedCheckpoint = undefined
            roundCancel.abort()
          }
        }
      } finally {
        checkpointWriter = undefined
      }
    }

    const checkpoint = (current: AssistantMessage): void => {
      if (roundCancel.cancelled) {
        return
      }
      lastCheckpointedReply = current
      checkpointAt = ports.plan.clock.now()
      checkpointChars = 0
      queuedCheckpoint = current
      checkpointWriter ??= Promise.resolve().then(writeCheckpoints)
    }

    const flushPendingCheckpoint = async (): Promise<void> => {
      if (!roundCancel.cancelled && reply !== lastCheckpointedReply) {
        checkpoint(reply)
      }
      if (checkpointWriter !== undefined) {
        await checkpointWriter
      }
    }
    unregisterFlusher = ports.registry.registerCheckpointFlusher?.(sessionId, flushPendingCheckpoint)

    let stream: AsyncIterable<ChatStreamEvent> | undefined
    let sawMessageStart = false
    let sawMessageStop = false

    const streamCancel: Cancellation = {
      get cancelled() {
        return roundCancel.cancelled
      },
      get visiblePrefix() {
        return registeredCancel.visiblePrefix ?? externalCancellation?.visiblePrefix
      },
      get deadlineAt() {
        return roundCancel.deadlineAt
      },
      get startedAt() {
        return roundCancel.startedAt
      },
      onCancel: (listener) => roundCancel.onCancel(listener),
      ...(() => {
        const fire = (registeredCancel as { readonly fire?: (prefix?: string) => void }).fire
        return typeof fire === 'function' ? { fire: (prefix?: string) => { fire(prefix) } } : {}
      })(),
    }

    try {
      // 续写在保存 pending 期间也可能被停止。跳过传输，由下面的正常收尾结算已写入的状态。
      if (plan.prefix === undefined || !roundCancel.cancelled) {
        stream = ports.transport.stream(roundRequest, streamCancel)
        const iterator = stream[Symbol.asyncIterator]()
        let cancelRead: (() => void) | undefined
        const interrupted = new Promise<null>((resolve) => {
          cancelRead = roundCancel.onCancel(() => resolve(null))
        })
        try {
          while (!roundCancel.cancelled) {
            const item = await Promise.race([interrupted, iterator.next()])
            if (item === null || item.done || roundCancel.cancelled) {
              break
            }
            const event = item.value
            if (event.type === 'message_start') {
              sawMessageStart = true
            }
            if (event.type === 'message_stop') {
              sawMessageStop = true
            }
            reply = applyEvent({ clock: ports.plan.clock }, { reply, event, blockIndexes })
            checkpointChars +=
              event.type === 'content_block_delta'
                ? event.delta.type === 'text_delta'
                  ? event.delta.text.length
                  : event.delta.type === 'thinking_delta'
                    ? event.delta.thinking.length
                    : 0
                : 0
            if (
              (lastCheckpointedReply === plan.reply && checkpointChars >= FIRST_CHECKPOINT_CHARS) ||
              checkpointChars >= CHECKPOINT_CHARS ||
              ports.plan.clock.now() - checkpointAt >= CHECKPOINT_INTERVAL_MS
            ) {
              checkpoint(reply)
            }
          }
        } finally {
          cancelRead?.()
          if (roundCancel.cancelled) {
            void Promise.resolve()
              .then(() => iterator.return?.())
              .catch(() => {
                // Iterator cleanup error after cancellation is non-fatal.
              })
          }
        }
      }
    } catch (thrown) {
      // 用户停止不是错误：settleReply 会按 stopped 收尾并保留已收到的半句。
      if (!roundCancel.cancelled) {
        failure = toReplyError(thrown)
      }
    }

    unregisterFlusher?.()
    unregisterFlusher = undefined
    // No old streaming snapshot may complete after the authoritative terminal save.
    if (checkpointWriter !== undefined) {
      await checkpointWriter
    }

    if (beforeSettles !== undefined && !roundCancel.cancelled) {
      try {
        await beforeSettles(getReplyText(reply), {
          get cancelled() {
            return roundCancel.cancelled
          },
          get visiblePrefix() {
            return registeredCancel.visiblePrefix ?? externalCancellation?.visiblePrefix
          },
          onCancel: (listener) => roundCancel.onCancel(listener),
        })
      } catch {
        // A presentation observer cannot prevent settlement.
      }
    }

    const cleanupDeadline = roundCancel.cancelled
      ? Date.now() + ROUND_CLEANUP_TIMEOUT_MS
      : Math.min(roundCancel.deadlineAt ?? Infinity, Date.now() + ROUND_CLEANUP_TIMEOUT_MS)
    const stopped = roundCancel.cancelled && !roundCancel.expired
    const visiblePrefix = registeredCancel.visiblePrefix ?? externalCancellation?.visiblePrefix
    if (stopped && visiblePrefix !== undefined) {
      reply = retainVisiblePrefix(reply, visiblePrefix, plan.prefix === undefined ? '' : getReplyText(plan.prefix))
    }
    if (roundCancel.expired) {
      failure = { kind: 'timeout', message: '整轮处理超时' }
      persistenceNotice = '整轮处理超时，已保留当前显示；保存状态以存储结果为准。'
    }
    const preEval = evaluateDeliveryVerdict({
      reply,
      status: stopped ? 'stopped' : failure ? 'error' : 'done',
      error: failure,
      userStopped: stopped,
    })
    if (
      !stopped &&
      failure === undefined &&
      (preEval.hasThinkingOnly || (sawMessageStart && !sawMessageStop && preEval.receivedAnswerChars === 0))
    ) {
      failure = {
        kind: 'interrupted',
        code: 'stream_interrupted',
        message: preEval.hasThinkingOnly ? '仅收到思考过程，未收到有效回答正文' : '响应未正常完成',
      }
    }
    const rawStatus = stopped ? 'stopped' : failure ? 'error' : 'done'
    const evaluation = evaluateDeliveryVerdict({
      reply,
      status: rawStatus,
      error: failure,
      ...(sawMessageStart && !sawMessageStop ? { receivedMessageStop: false } : {}),
      userStopped: stopped,
    })
    const settled = settleReply(
      { clock: ports.plan.clock },
      {
        reply,
        status: rawStatus,
        ...(failure === undefined ? {} : { error: failure }),
      },
    )
    const next: Session = {
      ...replaceMessage(plan.session, settled.reply),
      updatedAt: ports.plan.clock.now(),
    }
    let written: ChatResult<Session>
    try {
      written = await withinRoundStage(
        '终态保存',
        (guard) => save(ports, next, settled.reply.id, undefined, liveWrite(guard)),
        roundCancel.cancelled ? undefined : roundCancel,
        roundCancel.cancelled ? ROUND_CLEANUP_TIMEOUT_MS : undefined,
      )
    } catch (error) {
      if (!(error instanceof RoundInterrupted)) {
        throw error
      }
      persistenceNotice = error.message
      written = chatFail('chat-store-failed', error.message, sessionId)
    }
    const isBuiltinBilling =
      (roundRequest as { providerKind?: string }).providerKind === 'ours' ||
      typeof (roundRequest as { billingRoundId?: string }).billingRoundId === 'string'
    if (evaluation.deliveryVerdict === 'undelivered' && !stopped && isBuiltinBilling) {
      const errWithIds = failure as (AssistantMessage['error'] & { clientRequestId?: string }) | undefined
      reportBuiltinDeliveryFailure(ports, {
        ...(errWithIds?.clientRequestId ? { clientRequestId: errWithIds.clientRequestId } : {}),
        ...((roundRequest as { billingRoundId?: string }).billingRoundId
          ? { billingRoundId: (roundRequest as { billingRoundId?: string }).billingRoundId }
          : {}),
        ...(evaluation.errorCode ? { errorCode: evaluation.errorCode } : {}),
        receivedAnswerChars: evaluation.receivedAnswerChars,
        ...(failure?.message ? { detail: failure.message } : {}),
      })
    }
    const settlement = Promise.all([
      settleTerminalOf(stream, {
        persisted: written.ok,
        status: settled.status,
        deliveryVerdict: evaluation.deliveryVerdict,
        receivedAnswerChars: evaluation.receivedAnswerChars,
        ...(stopped ? { stopReason: 'user_stop' as const } : {}),
      }),
      stopped
        ? notifyStopOf(stream, { stopReason: 'user_stop', receivedAnswerChars: evaluation.receivedAnswerChars })
        : Promise.resolve(),
    ])
    try {
      await withinRoundStage('终态清理', () => settlement, undefined, Math.max(0, cleanupDeadline - Date.now()))
    } catch {
      /* Cleanup cannot hold the round open. */
    }
    if (!written.ok && persistenceNotice === undefined) {
      return written
    }
    return chatOk({
      session: next,
      reply: settled.reply,
      status: settled.status,
      hasText: settled.hasText,
      deliveryVerdict: evaluation.deliveryVerdict,
      receivedAnswerChars: evaluation.receivedAnswerChars,
      ...(stopped ? { stopReason: 'user_stop' as const } : {}),
      ...(persistenceNotice === undefined ? {} : { persistenceNotice }),
    })
  } finally {
    unregisterFlusher?.()
    roundCancel.dispose()
    unsubscribeRegistry?.()
    unsubscribeExternal?.()
  }
}

export const runRound = (
  ports: ChatPorts,
  plan: RoundPlan,
  onInitialPersisted?: (persisted: { readonly session: Session; readonly reply: AssistantMessage }) => void,
  streamRoundIdOrBeforeSettles?: string | BeforeRoundSettles,
  cancellation?: Cancellation,
  roundMeta?: RunRoundMeta,
): Promise<ChatResult<RoundOutcome>> =>
  withRoundCancellation(ports, plan.session.id, (cancel) =>
    executeRound(ports, plan, cancel, onInitialPersisted, streamRoundIdOrBeforeSettles, cancellation, roundMeta),
  )
