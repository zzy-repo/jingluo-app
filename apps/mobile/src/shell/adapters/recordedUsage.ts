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

export const createRecordedUsageRegistry = () => {
  const entries = new Map<string, { readonly isCurrent: () => boolean; readonly load: () => Promise<RecordedUsage | null>; result?: Promise<RecordedUsage | null> }>()
  const read: RecordedUsageLookup = (messageId) => {
    const entry = entries.get(messageId)
    if (!entry?.isCurrent()) return undefined
    if (!entry.result) {
      entry.result = entry.load().then((result) => entry.isCurrent() ? result : null, () => null)
      void entry.result.then((result) => {
        if (result === null || result.catalogEstimate) delete entry.result
      })
    }
    return entry.result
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
