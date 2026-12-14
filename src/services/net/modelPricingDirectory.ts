import { CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import { isNetworkError, type NetworkPort } from './port.js'

export type ModelPricingBrand = 'deepseek' | 'glm' | 'minimax' | 'neko'

export type ModelPricingBadge = {
  readonly kind: 'discount' | 'per_call'
  readonly label: string
  readonly rate: number | null
}

export type ModelPricingQuote = {
  readonly current: number
  readonly official: number | null
}

export type ModelPricingEntry =
  | {
      readonly id: string
      readonly displayName: string
      readonly brand: ModelPricingBrand
      readonly currency: string
      readonly billing: 'per_1m_tokens'
      readonly sortOrder: number
      readonly badge: ModelPricingBadge | null
      readonly input: ModelPricingQuote
      readonly output: ModelPricingQuote
    }
  | {
      readonly id: string
      readonly displayName: string
      readonly brand: ModelPricingBrand
      readonly currency: string
      readonly billing: 'per_call'
      readonly sortOrder: number
      readonly badge: ModelPricingBadge | null
      readonly perCall: ModelPricingQuote
    }

export type ModelPricingDirectoryResult =
  | {
      readonly status: 'ready'
      readonly items: readonly ModelPricingEntry[]
      readonly currency: string
      readonly footnote: string | null
      readonly updatedAt: number | null
    }
  | {
      readonly status: 'empty'
      readonly footnote: string | null
      readonly updatedAt: number | null
    }
  | {
      readonly status: 'failed'
      readonly reason: 'network' | 'http-status' | 'timeout' | 'protocol' | 'unconfigured'
      readonly httpStatus?: number
      readonly detail: string
    }

export type ReadModelPricingDirectory = (options?: {
  readonly refresh?: boolean
}) => Promise<ModelPricingDirectoryResult>

interface ModelPricingDirectoryDeps {
  readonly network: Pick<NetworkPort, 'fetchJson'>
  readonly baseUrl: string
  readonly path?: string
  readonly timeoutMs?: number
  readonly now?: () => number
}

const DEFAULT_CACHE_MS = 15_000
const DEFAULT_TIMEOUT_MS = 10_000
const KNOWN_BRANDS: readonly ModelPricingBrand[] = ['deepseek', 'glm', 'minimax', 'neko']

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const nonEmptyText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

const finiteNonNegative = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

const resolveBrand = (rawBrand: unknown, id: string, displayName: string): ModelPricingBrand => {
  if (typeof rawBrand === 'string') {
    const normalized = rawBrand.trim().toLowerCase()
    if ((KNOWN_BRANDS as readonly string[]).includes(normalized)) {
      return normalized as ModelPricingBrand
    }
  }
  const haystack = `${id} ${displayName}`.toLowerCase()
  if (haystack.includes('deepseek')) return 'deepseek'
  if (haystack.includes('glm') || haystack.includes('zhipu') || haystack.includes('chatglm')) return 'glm'
  if (haystack.includes('minimax')) return 'minimax'
  // 其余/新增品牌先统一复用现有图标，后续再扩展专属图标
  return 'neko'
}

const parseQuote = (raw: unknown): ModelPricingQuote | null => {
  const numeric = finiteNonNegative(raw)
  if (numeric !== null) {
    return { current: numeric, official: null }
  }
  const record = asRecord(raw)
  if (record === null) return null
  const current = finiteNonNegative(record.current)
  if (current === null) return null
  const officialRaw = record.official
  const official = officialRaw === null || officialRaw === undefined ? null : finiteNonNegative(officialRaw)
  if (officialRaw !== null && officialRaw !== undefined && official === null) {
    return null
  }
  return { current, official }
}

const parseBadge = (raw: unknown, billing: 'per_1m_tokens' | 'per_call'): ModelPricingBadge | null => {
  if (raw === null || raw === undefined) return null
  const record = asRecord(raw)
  if (record === null) return null
  const kindRaw = nonEmptyText(record.kind)?.toLowerCase()
  const kind: 'discount' | 'per_call' =
    kindRaw === 'per_call' || kindRaw === 'per-call' || billing === 'per_call' ? 'per_call' : 'discount'
  const rateRaw = record.rate
  const rate = typeof rateRaw === 'number' && Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : null
  const label = nonEmptyText(record.label)
  if (label === null) {
    if (kind === 'discount' && rate !== null && rate < 1) {
      const fold = Math.round(rate * 100) / 10
      return { kind, label: `限时${Number.isInteger(fold) ? String(fold) : fold.toFixed(1)}折`, rate }
    }
    if (kind === 'per_call') {
      return { kind, label: '按次计费', rate: null }
    }
    return null
  }
  return { kind, label, rate }
}

/**
 * 解析服务端 `/api/v1/models/pricing` 响应体。
 * 兼容 `{ code: 0, data: { updated_at, currency, footnote, items } }` 与扁平 `{ items }` / `{ models }` 形态。
 */
export const parseModelPricingDirectory = (rawPayload: unknown): ModelPricingDirectoryResult => {
  const root = asRecord(rawPayload)
  if (root === null) {
    return { status: 'failed', reason: 'protocol', detail: '模型价格响应不是合法 JSON 对象' }
  }
  if (typeof root.code === 'number' && root.code !== 0) {
    const serverMsg =
      nonEmptyText(root.message) ??
      nonEmptyText(root.msg) ??
      nonEmptyText(root.detail) ??
      `code=${root.code}`
    return { status: 'failed', reason: 'protocol', detail: `模型价格接口返回业务错误（${serverMsg}）` }
  }

  const dataRecord = asRecord(root.data)
  const container =
    dataRecord !== null &&
    (Array.isArray(dataRecord.items) || Array.isArray(dataRecord.models) || Object.prototype.hasOwnProperty.call(dataRecord, 'items'))
      ? dataRecord
      : root

  const rawItems = Array.isArray(container.items)
    ? container.items
    : Array.isArray(container.models)
      ? container.models
      : null
  if (rawItems === null) {
    return { status: 'failed', reason: 'protocol', detail: '模型价格响应缺少 items 数组' }
  }

  const defaultCurrency = (nonEmptyText(container.currency) ?? 'CNY').toUpperCase()
  const footnote = nonEmptyText(container.footnote)
  const updatedAt = finiteNonNegative(container.updated_at)

  const seenIds = new Set<string>()
  const parsed: ModelPricingEntry[] = []

  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const row = asRecord(rawItems[idx])
    if (row === null) continue
    const id = nonEmptyText(row.id) ?? nonEmptyText(row.model)
    if (id === null || seenIds.has(id)) continue

    const displayName = nonEmptyText(row.display_name) ?? nonEmptyText(row.name) ?? id
    const brand = resolveBrand(row.brand, id, displayName)
    const currency = (nonEmptyText(row.currency) ?? defaultCurrency).toUpperCase()
    const billingRaw = nonEmptyText(row.billing)?.toLowerCase() ?? 'per_1m_tokens'
    const billing: 'per_1m_tokens' | 'per_call' =
      billingRaw === 'per_call' || billingRaw === 'per-call' ? 'per_call' : 'per_1m_tokens'
    const sortOrder =
      typeof row.sort_order === 'number' && Number.isFinite(row.sort_order)
        ? row.sort_order
        : idx + 1
    const badge = parseBadge(row.badge, billing)

    if (billing === 'per_call') {
      const perCall = parseQuote(row.per_call)
      if (perCall === null) continue
      seenIds.add(id)
      parsed.push({
        id,
        displayName,
        brand,
        currency,
        billing: 'per_call',
        sortOrder,
        badge,
        perCall,
      })
    } else {
      const input = parseQuote(row.input)
      const output = parseQuote(row.output)
      if (input === null || output === null) continue
      seenIds.add(id)
      parsed.push({
        id,
        displayName,
        brand,
        currency,
        billing: 'per_1m_tokens',
        sortOrder,
        badge,
        input,
        output,
      })
    }
  }

  parsed.sort((a, b) => a.sortOrder - b.sortOrder)

  if (parsed.length === 0) {
    if (rawItems.length > 0) {
      return { status: 'failed', reason: 'protocol', detail: '模型价格条目格式无法识别' }
    }
    return { status: 'empty', footnote, updatedAt }
  }

  return {
    status: 'ready',
    items: parsed,
    currency: defaultCurrency,
    footnote,
    updatedAt,
  }
}

const classifyPricingError = (error: unknown): ModelPricingDirectoryResult => {
  if (!isNetworkError(error)) {
    return {
      status: 'failed',
      reason: 'network',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
  switch (error.kind) {
    case 'http-status':
      return {
        status: 'failed',
        reason: 'http-status',
        ...(error.status === undefined ? {} : { httpStatus: error.status }),
        detail: `HTTP ${String(error.status ?? '?')}`,
      }
    case 'timeout':
      return { status: 'failed', reason: 'timeout', detail: '请求超时' }
    case 'protocol':
      return { status: 'failed', reason: 'protocol', detail: '响应不是合法 JSON' }
    case 'aborted':
    case 'network':
    default:
      return { status: 'failed', reason: 'network', detail: error.message || '网络异常' }
  }
}

export const createModelPricingDirectory = ({
  network,
  baseUrl,
  path = CONSUME_PATHS.modelsPricing,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
}: ModelPricingDirectoryDeps): ReadModelPricingDirectory => {
  const root = baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
  let inFlight: Promise<ModelPricingDirectoryResult> | null = null
  let cached: { readonly fetchedAt: number; readonly result: ModelPricingDirectoryResult } | null = null

  return async ({ refresh = false } = {}) => {
    if (!root) {
      return { status: 'failed', reason: 'unconfigured', detail: '未配置服务地址' }
    }
    if (!refresh && cached !== null && cached.result.status !== 'failed') {
      const age = now() - cached.fetchedAt
      if (age >= 0 && age < DEFAULT_CACHE_MS) {
        return cached.result
      }
    }
    if (inFlight !== null) {
      return inFlight
    }
    inFlight = network
      .fetchJson({
        url: `${root}${path}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
        timeoutMs,
      })
      .then((response) => {
        const parsed = parseModelPricingDirectory(response.data)
        if (parsed.status !== 'failed') {
          cached = { fetchedAt: now(), result: parsed }
        }
        return parsed
      })
      .catch((error: unknown) => classifyPricingError(error))
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }
}
