export type RoundDiagnosticChannel = 'builtin' | 'official' | 'third-party'

export interface RoundTransportMeta {
  readonly replyId?: string
  readonly clientRequestId?: string
  readonly requestId?: string
  readonly channel?: RoundDiagnosticChannel
  readonly managedBilling?: boolean
  readonly model?: string
}

export interface RoundDiagnosticMeta {
  readonly messageId: string
  readonly clientRequestId?: string
  readonly requestId?: string
  readonly billingRoundId?: string
  readonly attempt?: number
  readonly channel?: RoundDiagnosticChannel
  readonly managedBilling?: boolean
  readonly model?: string
  readonly ttftMs?: number
  readonly durationMs?: number
}

export const ROUND_DIAGNOSTIC_META_LIMIT = 64

export interface RoundDiagnosticRegistry {
  record(meta: RoundDiagnosticMeta): void
  get(messageId: string): RoundDiagnosticMeta | undefined
  size(): number
  clear(): void
}

const stripUndefined = (meta: RoundDiagnosticMeta): RoundDiagnosticMeta => ({
  messageId: meta.messageId,
  ...(meta.clientRequestId === undefined ? {} : { clientRequestId: meta.clientRequestId }),
  ...(meta.requestId === undefined ? {} : { requestId: meta.requestId }),
  ...(meta.billingRoundId === undefined ? {} : { billingRoundId: meta.billingRoundId }),
  ...(meta.attempt === undefined ? {} : { attempt: meta.attempt }),
  ...(meta.channel === undefined ? {} : { channel: meta.channel }),
  ...(meta.managedBilling === undefined ? {} : { managedBilling: meta.managedBilling }),
  ...(meta.model === undefined ? {} : { model: meta.model }),
  ...(meta.ttftMs === undefined ? {} : { ttftMs: meta.ttftMs }),
  ...(meta.durationMs === undefined ? {} : { durationMs: meta.durationMs }),
})

/** 维护单轮模型非敏感技术指标的进程内 LRU 注册表（上限 64 条）。 */
export const createRoundDiagnosticRegistry = (
  maxEntries: number = ROUND_DIAGNOSTIC_META_LIMIT,
): RoundDiagnosticRegistry => {
  const cap = Math.max(1, Math.floor(maxEntries))
  const map = new Map<string, RoundDiagnosticMeta>()
  return {
    record(meta) {
      const id = meta.messageId.trim()
      if (id === '') return
      const existing = map.get(id)
      if (existing !== undefined) {
        map.delete(id)
      }
      const next = stripUndefined({
        ...existing,
        ...stripUndefined({ ...meta, messageId: id }),
        messageId: id,
      })
      map.set(id, next)
      while (map.size > cap) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    },
    get(messageId) {
      const id = messageId.trim()
      if (id === '') return undefined
      const entry = map.get(id)
      if (entry === undefined) return undefined
      map.delete(id)
      map.set(id, entry)
      return entry
    },
    size: () => map.size,
    clear: () => {
      map.clear()
    },
  }
}

export const roundDiagnosticRegistry = createRoundDiagnosticRegistry(ROUND_DIAGNOSTIC_META_LIMIT)
