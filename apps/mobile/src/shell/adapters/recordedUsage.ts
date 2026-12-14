import { REASON, record as recordDiagnostic } from '../logging.js'
import { formatSignificantDecimal } from '@jingluo/contracts/consumeEndpoints'

export type UsageCurrency = 'CNY' | 'USD'

export const normalizeUsageCurrency = (value: unknown): UsageCurrency | null => {
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  if (code === 'RMB' || code === 'CNY') return 'CNY'
  return code === 'USD' ? 'USD' : null
}

export type RecordedUsage = {
  readonly currency: UsageCurrency
  readonly catalogEstimate?: boolean
  readonly mismatch?: boolean
  readonly requestId?: string
  readonly tokenCost: string | null
  readonly totalCost: string | null
  readonly actualCost: string | null
  readonly costs: readonly (string | null)[]
  readonly tokens: readonly (string | null)[]
  readonly billingTokens: readonly (string | null)[]
  readonly rates: readonly (string | null)[]
}

export type StreamUsageSnapshot = {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
}

export type UsageReconcileContext = {
  readonly requestId?: string
  readonly replyStatus?: 'done' | 'stopped' | 'error' | string
  readonly streamUsage?: StreamUsageSnapshot
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const decimal = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const match = /^(\d{1,30})(?:\.(\d{1,30}))?(?:e([+-]?\d{1,2}))?$/iu.exec(String(value))
  if (!match) return null
  const integer = match[1]!
  const digits = integer + (match[2] ?? '')
  const point = integer.length + Number(match[3] ?? 0)
  const whole = point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0').replace(/^0+(?=\d)/u, '')
  const fraction = (point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point)).replace(/0+$/u, '')
  return fraction ? `${whole}.${fraction}` : whole
}

export const formatUsageAmount = (value: string | number, currency: UsageCurrency): string => {
  const text = formatSignificantDecimal(value)
  if (text === null) return '—'
  return currency === 'CNY' ? `¥${text}` : `$${text} USD`
}

const sum = (values: readonly string[]): string | null => {
  const scale = Math.max(...values.map((value) => value.split('.')[1]?.length ?? 0))
  const total = values.reduce((result, value) => {
    const [whole, fraction = ''] = value.split('.')
    return result + BigInt(whole + fraction.padEnd(scale, '0'))
  }, 0n)
  const digits = total.toString().padStart(scale + 1, '0')
  return scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale).replace(/0+$/u, '')}`.replace(/\.$/u, '')
}

const categories = ['input', 'output', 'cache_read', 'cache_write'] as const
export const parseRecordedUsage = (raw: unknown, defaultCurrency: UsageCurrency = 'USD'): RecordedUsage | null => {
  const envelope = object(raw)
  const row = object(envelope?.data) ?? envelope
  if (!row) return null
  const recorded = object(row.recorded_token_costs)
  const billing = object(row.billing_tokens)
  const pricing = object(row.pricing)
  const recordCurrency = row.currency ?? envelope?.currency
  const breakdownCurrency = recorded?.unit === 'per_request' ? recorded.currency : undefined
  const rateCurrency = pricing?.unit === 'per_1m_tokens' ? pricing.currency : undefined
  const currency = normalizeUsageCurrency(recordCurrency ?? breakdownCurrency ?? rateCurrency ?? defaultCurrency)
  if (currency === null) return null
  const rates = categories.map((key) => pricing?.unit === 'per_1m_tokens' && normalizeUsageCurrency(rateCurrency ?? currency) === currency ? decimal(pricing[key]) : null)
  const costs = categories.map((key) => recorded?.unit === 'per_request' && normalizeUsageCurrency(breakdownCurrency ?? currency) === currency ? decimal(recorded[key]) : null)
  const totalCost = decimal(row.total_cost)
  const actualCost = decimal(row.actual_cost)
  if (totalCost === null && actualCost === null && costs.every((value) => value === null)) return null
  const rawReqId = row.request_id ?? row.requestId ?? envelope?.request_id ?? envelope?.requestId
  const requestId = typeof rawReqId === 'string' && rawReqId.trim() !== '' ? rawReqId.trim() : undefined
  return {
    currency,
    ...(requestId === undefined ? {} : { requestId }),
    tokenCost: costs.every((value) => value !== null) ? sum(costs as string[]) : null,
    totalCost,
    actualCost,
    costs,
    billingTokens: categories.map((key) => decimal(billing?.[key])),
    rates,
    tokens: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'].map((key) => decimal(row[key])),
  }
}

const positiveCost = (value: string | null): boolean => {
  if (value === null) return false
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0
}

const tokenNum = (value: string | null | undefined): number | undefined => {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 账实一致性探针：对比流式返回 `usage` 与网关账单查询结果，发现 token 偏差或
 * 「有扣费但本地回复状态非正常终态」时标记 `mismatch: true` 并自动记录 `billing.usage.mismatch`。
 */
export const reconcileRecordedUsage = (
  usage: RecordedUsage,
  context: UsageReconcileContext,
  options: { readonly recordTelemetry?: typeof recordDiagnostic } = {},
): RecordedUsage => {
  const requestId = (context.requestId ?? usage.requestId)?.trim() || undefined
  const charged = positiveCost(usage.actualCost) || positiveCost(usage.totalCost) || positiveCost(usage.tokenCost)
  const reasons: string[] = []
  if (charged && context.replyStatus !== undefined && context.replyStatus !== 'done') {
    reasons.push(`charged_on_${context.replyStatus}`)
  }
  const stream = context.streamUsage
  if (stream !== undefined) {
    const receiptInput = tokenNum(usage.tokens[0])
    const receiptOutput = tokenNum(usage.tokens[1])
    const receiptCacheRead = tokenNum(usage.tokens[2])
    if (receiptInput !== undefined && stream.input_tokens !== undefined) {
      const totalStreamInput =
        stream.input_tokens + (stream.cache_read_input_tokens ?? 0) + (stream.cache_creation_input_tokens ?? 0)
      if (receiptInput !== stream.input_tokens && receiptInput !== totalStreamInput) {
        reasons.push('input_tokens_mismatch')
      }
    }
    if (receiptOutput !== undefined && stream.output_tokens !== undefined && receiptOutput !== stream.output_tokens) {
      reasons.push('output_tokens_mismatch')
    }
    if (
      receiptCacheRead !== undefined &&
      stream.cache_read_input_tokens !== undefined &&
      receiptCacheRead !== stream.cache_read_input_tokens
    ) {
      reasons.push('cache_read_tokens_mismatch')
    }
  }
  if (reasons.length === 0) {
    return requestId !== undefined && usage.requestId === undefined ? { ...usage, requestId } : usage
  }
  const recordTelemetry = options.recordTelemetry ?? recordDiagnostic
  recordTelemetry('warning', 'warn', 'billing.usage.mismatch', {
    stage: 'chat.settle',
    event: 'billing.usage.mismatch',
    reason: REASON.responseInvalid,
    upstreamCode: reasons.join(','),
    ...(requestId === undefined ? {} : { requestId }),
    detail: context.replyStatus ?? 'token-mismatch',
  })
  return {
    ...usage,
    mismatch: true,
    ...(requestId === undefined ? {} : { requestId }),
  }
}

export type RecordedUsageLookup = (messageId: string) => Promise<RecordedUsage | null> | undefined

export type PersistedRecordedUsageRecord = {
  readonly accountScope: string
  readonly baseUrl: string
  readonly model: string
  readonly clientRequestId?: string
  readonly requestId?: string
  readonly replyStatus?: string
  readonly streamUsage?: StreamUsageSnapshot
  readonly updatedAt: number
  readonly receipt?: RecordedUsage
}

export type PersistedRecordedUsageStore = {
  readonly hydrate: () => Promise<void>
  readonly get: (replyId: string) => Promise<PersistedRecordedUsageRecord | null>
  readonly saveDescriptor: (replyId: string, record: PersistedRecordedUsageRecord) => Promise<void>
  readonly saveReceipt: (replyId: string, accountScope: string, receipt: RecordedUsage) => Promise<void>
  readonly remove: (replyId: string) => Promise<void>
}

const DEFAULT_USAGE_RECEIPTS_KEY = 'jingluo.usage.receipts.v1'
const DEFAULT_MAX_USAGE_RECEIPTS = 512

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const nullableStringArray = (value: unknown): readonly (string | null)[] | null => {
  if (!Array.isArray(value)) return null
  const items: (string | null)[] = []
  for (const entry of value) {
    if (entry === null) {
      items.push(null)
    } else if (typeof entry === 'string') {
      items.push(entry)
    } else {
      return null
    }
  }
  return items
}

const sanitizeReceipt = (value: unknown): RecordedUsage | undefined => {
  const rec = object(value)
  if (!rec) return undefined
  const currency = normalizeUsageCurrency(rec.currency)
  if (currency === null) return undefined
  const costs = nullableStringArray(rec.costs)
  const tokens = nullableStringArray(rec.tokens)
  const billingTokens = nullableStringArray(rec.billingTokens)
  const rates = nullableStringArray(rec.rates)
  if (!costs || !tokens || !billingTokens || !rates) return undefined
  const tokenCost = rec.tokenCost === null ? null : (typeof rec.tokenCost === 'string' ? rec.tokenCost : null)
  const totalCost = rec.totalCost === null ? null : (typeof rec.totalCost === 'string' ? rec.totalCost : null)
  const actualCost = rec.actualCost === null ? null : (typeof rec.actualCost === 'string' ? rec.actualCost : null)
  if (tokenCost !== rec.tokenCost && rec.tokenCost !== undefined) return undefined
  if (totalCost !== rec.totalCost && rec.totalCost !== undefined) return undefined
  if (actualCost !== rec.actualCost && rec.actualCost !== undefined) return undefined
  const requestId = optionalString(rec.requestId)
  return {
    currency,
    ...(rec.catalogEstimate === true ? { catalogEstimate: true } : {}),
    ...(rec.mismatch === true ? { mismatch: true } : {}),
    ...(requestId === undefined ? {} : { requestId }),
    tokenCost,
    totalCost,
    actualCost,
    costs,
    tokens,
    billingTokens,
    rates,
  }
}

const sanitizeStreamUsage = (value: unknown): StreamUsageSnapshot | undefined => {
  const rec = object(value)
  if (!rec) return undefined
  const num = (field: unknown): number | undefined =>
    typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : undefined
  const input_tokens = num(rec.input_tokens)
  const output_tokens = num(rec.output_tokens)
  const cache_read_input_tokens = num(rec.cache_read_input_tokens)
  const cache_creation_input_tokens = num(rec.cache_creation_input_tokens)
  if (
    input_tokens === undefined &&
    output_tokens === undefined &&
    cache_read_input_tokens === undefined &&
    cache_creation_input_tokens === undefined
  ) {
    return undefined
  }
  return {
    ...(input_tokens === undefined ? {} : { input_tokens }),
    ...(output_tokens === undefined ? {} : { output_tokens }),
    ...(cache_read_input_tokens === undefined ? {} : { cache_read_input_tokens }),
    ...(cache_creation_input_tokens === undefined ? {} : { cache_creation_input_tokens }),
  }
}

const sanitizePersistedRecord = (value: unknown): PersistedRecordedUsageRecord | null => {
  const rec = object(value)
  if (!rec) return null
  const accountScope = optionalString(rec.accountScope)
  const baseUrl = optionalString(rec.baseUrl)
  const model = optionalString(rec.model)
  if (accountScope === undefined || baseUrl === undefined || model === undefined) return null
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
  const clientRequestId = optionalString(rec.clientRequestId)
  const requestId = optionalString(rec.requestId)
  const replyStatus = optionalString(rec.replyStatus)
  const streamUsage = sanitizeStreamUsage(rec.streamUsage)
  const receipt = sanitizeReceipt(rec.receipt)
  return {
    accountScope,
    baseUrl,
    model,
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(replyStatus === undefined ? {} : { replyStatus }),
    ...(streamUsage === undefined ? {} : { streamUsage }),
    updatedAt,
    ...(receipt !== undefined && receipt.catalogEstimate !== true ? { receipt } : {}),
  }
}

/** 持久化每条助手回复的账单查询句柄与已结算回执（按 accountScope 隔离，LRU 上限淘汰）。 */
export const createPersistedRecordedUsageStore = (deps: {
  readonly read: (key: string) => Promise<string | null>
  readonly write: (key: string, value: string) => Promise<void>
  readonly now?: () => number
  readonly maxEntries?: number
  readonly storageKey?: string
}): PersistedRecordedUsageStore => {
  const storageKey = deps.storageKey ?? DEFAULT_USAGE_RECEIPTS_KEY
  const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? DEFAULT_MAX_USAGE_RECEIPTS))
  const now = deps.now ?? Date.now
  const records = new Map<string, PersistedRecordedUsageRecord>()
  let hydratePromise: Promise<void> | null = null
  let flushChain: Promise<void> = Promise.resolve()

  const hydrate = (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise
    hydratePromise = (async () => {
      try {
        const raw = await deps.read(storageKey)
        if (!raw) return
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        for (const [replyId, entry] of Object.entries(parsed as Record<string, unknown>)) {
          if (!replyId || records.has(replyId)) continue
          const clean = sanitizePersistedRecord(entry)
          if (clean !== null) records.set(replyId, clean)
        }
      } catch {
        // 账单索引损坏时静默降级，不阻塞聊天读写
      }
    })()
    return hydratePromise
  }

  const flush = (): Promise<void> => {
    const next = flushChain.then(async () => {
      await hydrate()
      while (records.size > maxEntries) {
        const oldest = records.keys().next().value
        if (oldest === undefined) break
        records.delete(oldest)
      }
      await deps.write(storageKey, JSON.stringify(Object.fromEntries(records))).catch(() => undefined)
    })
    flushChain = next.catch(() => undefined)
    return next
  }

  return {
    hydrate,
    async get(replyId) {
      if (!replyId) return null
      await hydrate()
      return records.get(replyId) ?? null
    },
    async saveDescriptor(replyId, record) {
      if (!replyId) return
      await hydrate()
      const existing = records.get(replyId)
      const preservedReceipt =
        existing?.receipt !== undefined &&
        existing.receipt.catalogEstimate !== true &&
        existing.accountScope === record.accountScope &&
        existing.clientRequestId === record.clientRequestId
          ? existing.receipt
          : undefined
      records.delete(replyId)
      records.set(replyId, {
        ...record,
        ...(record.receipt !== undefined && record.receipt.catalogEstimate !== true
          ? { receipt: record.receipt }
          : preservedReceipt === undefined
            ? {}
            : { receipt: preservedReceipt }),
      })
      await flush()
    },
    async saveReceipt(replyId, accountScope, receipt) {
      if (!replyId || receipt.catalogEstimate === true) return
      await hydrate()
      const existing = records.get(replyId)
      if (!existing || existing.accountScope !== accountScope) return
      records.delete(replyId)
      records.set(replyId, {
        ...existing,
        updatedAt: now(),
        receipt,
      })
      await flush()
    },
    async remove(replyId) {
      if (!replyId) return
      await hydrate()
      if (records.delete(replyId)) {
        await flush()
      }
    },
  }
}

export type RecordedUsagePersistenceConfig = {
  readonly store: PersistedRecordedUsageStore
  readonly currentAccountScope: () => string
  readonly currentEpoch?: () => number
  readonly resolvePersisted: (record: PersistedRecordedUsageRecord) => Promise<RecordedUsage | null>
}

export const createRecordedUsageRegistry = (options?: {
  readonly persistence?: RecordedUsagePersistenceConfig
}) => {
  const entries = new Map<string, { readonly isCurrent: () => boolean; readonly load: () => Promise<RecordedUsage | null>; result?: Promise<RecordedUsage | null> }>()
  const persistedLookups = new Map<string, Promise<RecordedUsage | null>>()
  const persistence = options?.persistence
  const read: RecordedUsageLookup = (messageId) => {
    const entry = entries.get(messageId)
    if (entry?.isCurrent()) {
      if (!entry.result) {
        entry.result = entry.load().then((result) => entry.isCurrent() ? result : null, () => null)
        void entry.result.then((result) => {
          if (result === null || result.catalogEstimate) delete entry.result
        })
      }
      return entry.result
    }
    if (!persistence) return undefined
    const activeScope = persistence.currentAccountScope()
    const activeEpoch = persistence.currentEpoch?.() ?? 0
    const lookupKey = `${activeScope}\0${activeEpoch}\0${messageId}`
    const existingLookup = persistedLookups.get(lookupKey)
    if (existingLookup !== undefined) return existingLookup
    const isSameScope = (record: PersistedRecordedUsageRecord): boolean =>
      persistence.currentAccountScope() === activeScope &&
      (persistence.currentEpoch?.() ?? 0) === activeEpoch &&
      record.accountScope === activeScope
    const promise = (async (): Promise<RecordedUsage | null> => {
      try {
        const record = await persistence.store.get(messageId)
        if (!record || !isSameScope(record)) return null
        if (record.receipt && record.receipt.catalogEstimate !== true) {
          return record.receipt
        }
        const resolved = await persistence.resolvePersisted(record)
        if (!isSameScope(record)) return null
        if (resolved !== null && resolved.catalogEstimate !== true) {
          await persistence.store.saveReceipt(messageId, record.accountScope, resolved)
        }
        return resolved
      } catch {
        return null
      }
    })()
    persistedLookups.set(lookupKey, promise)
    if (persistedLookups.size > 256) {
      const oldest = persistedLookups.keys().next().value
      if (oldest !== undefined) persistedLookups.delete(oldest)
    }
    void promise.then((result) => {
      if (result === null || result.catalogEstimate) {
        if (persistedLookups.get(lookupKey) === promise) {
          persistedLookups.delete(lookupKey)
        }
      }
    })
    return promise
  }
  const register = (messageId: string, isCurrent: () => boolean, load: () => Promise<RecordedUsage | null>): void => {
    entries.delete(messageId)
    entries.set(messageId, { isCurrent, load })
    if (entries.size > 256) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
  }
  return { read, register }
}

export const fetchRecordedUsage = async (
  send: (path: string) => Promise<{ status: number; text(): Promise<string> }>,
  id: string,
  isCurrent: () => boolean,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  defaultCurrency?: UsageCurrency,
  reconcile?: UsageReconcileContext & { readonly recordTelemetry?: typeof recordDiagnostic },
): Promise<RecordedUsage | null> => {
  for (const delay of [0, 250, 750]) {
    if (delay) await sleep(delay)
    if (!isCurrent()) return null
    const response = await send(`/usage?request_id=${encodeURIComponent(`client:${id}`)}`)
    if (!isCurrent()) return null
    if (response.status === 200) {
      const parsed = parseRecordedUsage(JSON.parse(await response.text()), defaultCurrency)
      if (parsed === null) return null
      return reconcile === undefined
        ? parsed
        : reconcileRecordedUsage(
            parsed,
            {
              ...(reconcile.requestId === undefined ? { requestId: `client:${id}` } : { requestId: reconcile.requestId }),
              ...(reconcile.replyStatus === undefined ? {} : { replyStatus: reconcile.replyStatus }),
              ...(reconcile.streamUsage === undefined ? {} : { streamUsage: reconcile.streamUsage }),
            },
            reconcile.recordTelemetry === undefined ? {} : { recordTelemetry: reconcile.recordTelemetry },
          )
    }
    if (response.status !== 404) return null
  }
  return null
}
