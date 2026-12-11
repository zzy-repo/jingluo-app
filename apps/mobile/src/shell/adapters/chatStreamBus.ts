/**
 * 聊天流式增量的内存总线：传输层（`responsesTransport.createStatelessResponsesChatTransport`）每收到一段
 * 正文或思考增量就 `emit` 一次，聊天页（`chatScreenWiring` 返回的 `ChatRoundStreamPort`）订阅它。
 *
 * 为什么不是 `ChatPorts` 的一部分：`ChatPorts.transport.stream` 是 `AsyncIterable`，由 `runRound`
 * 在用例内部消费，屏幕拿不到这条迭代器；总线是传输层往外「旁路广播」的最小口子，
 * 增量附带它所属的本地请求和会话，终态仍由用例返回。
 */
export type ChatStreamDeltaKind = 'delta' | 'reasoning'

export type ChatStreamScope = {
  readonly roundId: string
  readonly sessionId: string
}

export type ActiveChatStreamRound = {
  readonly sessionId: string
  readonly roundId: string
  readonly text: string
  readonly reasoning: string
  readonly startedAt: number
}

export type ChatStreamRoundMeta = {
  readonly replyId?: string
  readonly clientRequestId?: string
  readonly requestId?: string
  readonly channel?: 'builtin' | 'official' | 'third-party'
  readonly managedBilling?: boolean
  readonly model?: string
}

type Listener = (text: string, kind: ChatStreamDeltaKind, scope?: ChatStreamScope) => void
type CompletionListener = (roundId: string) => void

export type ChatStreamBus = {
  emit(text: string, kind?: ChatStreamDeltaKind, scope?: ChatStreamScope): void
  subscribe(listener: Listener, roundId?: string, sessionId?: string | null): () => void
  startRound?(sessionId: string, roundId: string): void
  finishRound?(sessionId: string, roundId: string): void
  getActiveRound?(sessionId: string): ActiveChatStreamRound | undefined
  subscribeCompletion?(sessionId: string, listener: CompletionListener): () => void
  emitRoundMeta?(roundId: string, meta: ChatStreamRoundMeta): void
  takeRoundMeta?(roundId: string): ChatStreamRoundMeta | undefined
}

export const createChatStreamBus = (): ChatStreamBus => {
  const listeners = new Set<Listener>()
  const activeRounds = new Map<string, { sessionId: string; roundId: string; text: string; reasoning: string; startedAt: number }>()
  const completionListeners = new Map<string, Set<CompletionListener>>()
  const roundMetas = new Map<string, ChatStreamRoundMeta>()
  return {
    emit(text, kind = 'delta', scope) {
      if (text === '') {
        return
      }
      if (scope !== undefined && scope.sessionId !== '' && scope.roundId !== '') {
        let record = activeRounds.get(scope.sessionId)
        if (record === undefined || record.roundId !== scope.roundId) {
          record = { sessionId: scope.sessionId, roundId: scope.roundId, text: '', reasoning: '', startedAt: Date.now() }
          activeRounds.set(scope.sessionId, record)
        }
        if (kind === 'reasoning') {
          record.reasoning += text
        } else {
          record.text += text
        }
      }
      for (const listener of [...listeners]) {
        listener(text, kind, scope)
      }
    },
    subscribe(listener, roundId, sessionId) {
      const scoped: Listener = (text, kind, scope) => {
        if (roundId !== undefined && scope?.roundId !== roundId) return
        if (sessionId != null && scope?.sessionId !== sessionId) return
        listener(text, kind, scope)
      }
      listeners.add(scoped)
      return () => {
        listeners.delete(scoped)
      }
    },
    startRound(sessionId, roundId) {
      if (sessionId === '' || roundId === '') return
      activeRounds.set(sessionId, { sessionId, roundId, text: '', reasoning: '', startedAt: Date.now() })
    },
    finishRound(sessionId, roundId) {
      if (sessionId === '') return
      const existing = activeRounds.get(sessionId)
      if (existing !== undefined && (roundId === '' || existing.roundId === roundId)) {
        activeRounds.delete(sessionId)
      }
      const subs = completionListeners.get(sessionId)
      if (subs !== undefined) {
        for (const listener of [...subs]) {
          listener(roundId)
        }
      }
    },
    getActiveRound(sessionId) {
      const record = activeRounds.get(sessionId)
      return record === undefined ? undefined : { ...record }
    },
    subscribeCompletion(sessionId, listener) {
      let subs = completionListeners.get(sessionId)
      if (subs === undefined) {
        subs = new Set()
        completionListeners.set(sessionId, subs)
      }
      subs.add(listener)
      return () => {
        const current = completionListeners.get(sessionId)
        if (current === undefined) return
        current.delete(listener)
        if (current.size === 0) completionListeners.delete(sessionId)
      }
    },
    emitRoundMeta(roundId, meta) {
      if (roundId === '') return
      const prev = roundMetas.get(roundId)
      if (prev !== undefined) roundMetas.delete(roundId)
      roundMetas.set(roundId, { ...prev, ...meta })
      while (roundMetas.size > 64) {
        const oldest = roundMetas.keys().next().value
        if (oldest === undefined) break
        roundMetas.delete(oldest)
      }
    },
    takeRoundMeta(roundId) {
      if (roundId === '') return undefined
      const meta = roundMetas.get(roundId)
      if (meta !== undefined) roundMetas.delete(roundId)
      return meta
    },
  }
}

export const chatStreamBus: ChatStreamBus = createChatStreamBus()
