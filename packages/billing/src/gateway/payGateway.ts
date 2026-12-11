/**
 * 支付侧网关（apia，docs/sub2api-client-contract.md §3.5 / §5 / §7）。
 *
 * 严格约束：
 * - 零 Node / DOM 全局依赖（纯 ESNext）：不使用 `URL` / `URLSearchParams` / `Date.now`。
 * - 仅访问配置注入的 `pay.baseUrl` 白名单端点：
 *   `GET /api/plans`、`GET|POST /api/pay-link`（0 自动重试）、`GET /api/orders`、`GET /api/card/trail`。
 * - `listOrders` / `fetchCardTrail` 仅在存在模型 Key 时通过 `Authorization: Bearer <sk-...>` 发起请求；
 *   未绑定模型 Key 时直接返回 `{ ok: true, data: { kind: 'no_model_key' } }`，发出 0 次 HTTP 请求。
 * - `fetchPayLink` 强制校验 `ok === true` 并通过 `requireHttpsPayUrl` 校验 HTTPS 收款链接。
 */
import { CONSUME_PATHS, RETIRED_CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import { createClientRequestId, extractRequestIdFromHeaders } from '@jingluo/account'
import type { HttpOutcome } from '@jingluo/account/ports'
import type { AuthSessionProvider, CancelSignal, HttpClientPort } from '../ports.js'
import { InvalidPayUrlError, requireHttpsPayUrl } from '../security/redact.js'
import type {
  BillingErrorBody,
  BillingResult,
  OrderSnapshot,
  OrderStatus,
  PayLinkResult,
  PlanItem,
} from '../types.js'

export interface PayGatewayDeps {
  readonly http: HttpClientPort
  readonly session: AuthSessionProvider
  readonly baseUrl: string
  readonly timeouts: { readonly read: number; readonly write: number }
  readonly payLinkMethod?: 'GET' | 'POST'
}

export type PayOrdersResult =
  | {
      readonly kind: 'orders'
      readonly orders: readonly OrderSnapshot[]
      readonly total: number | null
    }
  | { readonly kind: 'no_model_key' }

export type PayCardTrailResult =
  | { readonly kind: 'trail'; readonly data: Readonly<Record<string, unknown>> }
  | { readonly kind: 'no_model_key' }

export interface PayGateway {
  listPlans(signal?: CancelSignal): Promise<BillingResult<readonly PlanItem[]>>
  fetchPayLink(signal?: CancelSignal): Promise<BillingResult<PayLinkResult>>
  listOrders(
    query?: { readonly page?: number; readonly pageSize?: number },
    signal?: CancelSignal,
  ): Promise<BillingResult<PayOrdersResult>>
  fetchCardTrail(
    cardNo: string,
    signal?: CancelSignal,
  ): Promise<BillingResult<PayCardTrailResult>>
}

const VALID_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'created',
  'paying',
  'paid',
  'fulfilled',
  'expired',
  'failed',
  'refunded',
  'unknown',
])

/**
 * 服务端状态串 → 契约状态（审计 08-wallet 钱包-06）。
 *
 * 旧实现把任何不认识的串压成 `created`，界面于是显示「待支付」—— 一张已退款的订单看起来像
 * 还能继续付，用户可能再付一次。现在：认不出的保留 `unknown`（界面「状态未知」），
 * 退款族单独映射成 `refunded`（界面「已退款」）。
 */
const REFUND_STATUS_ALIASES: ReadonlySet<string> = new Set([
  'REFUND',
  'REFUNDED',
  'REFUNDING',
  'PARTIAL_REFUND',
  'PARTIALLY_REFUNDED',
])

const normalizeOrderStatus = (raw: string | null): OrderStatus => {
  if (raw === null) {
    return 'unknown'
  }
  const upper = raw.trim().toUpperCase()
  if (upper === '') {
    return 'unknown'
  }
  if (REFUND_STATUS_ALIASES.has(upper)) {
    return 'refunded'
  }
  const lower = upper.toLowerCase()
  return VALID_ORDER_STATUSES.has(lower as OrderStatus) ? (lower as OrderStatus) : 'unknown'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readString = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const readFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

const readTimestampMs = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) {
      return null
    }
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) {
      return numeric
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const stripTrailingSlashes = (baseUrl: string): string => {
  let end = baseUrl.length
  while (end > 0 && baseUrl[end - 1] === '/') {
    end -= 1
  }
  return baseUrl.slice(0, end)
}

const buildUrl = (
  baseUrl: string,
  path: string,
  query?: Readonly<Record<string, string>>,
): string => {
  const base = `${stripTrailingSlashes(baseUrl)}${path}`
  if (!query) {
    return base
  }
  const entries = Object.entries(query)
  if (entries.length === 0) {
    return base
  }
  const encoded = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
  return `${base}?${encoded}`
}

const withRequestId = (
  body: BillingErrorBody,
  requestId: string | undefined,
): BillingErrorBody => (requestId === undefined ? body : { ...body, requestId })

const mapHttpError = (status: number, requestId?: string): BillingErrorBody => {
  if (status === 401 || status === 403) {
    return withRequestId({ kind: 'unauthorized', i18nKey: 'consumeErrUnauthorized', status }, requestId)
  }
  if (status === 404) {
    return withRequestId({ kind: 'notFound', i18nKey: 'consumeErrUnknown', status }, requestId)
  }
  if (status === 429) {
    return withRequestId({ kind: 'rateLimited', i18nKey: 'consumeErrRateLimited', status }, requestId)
  }
  if (status >= 500) {
    return withRequestId(
      { kind: 'server', i18nKey: 'consumeErrServerUnavailable', status },
      requestId,
    )
  }
  return withRequestId({ kind: 'badResponse', i18nKey: 'consumeErrBadRequest', status }, requestId)
}

const mapOutcomeFailure = (
  outcome: Exclude<HttpOutcome, { readonly kind: 'response' }>,
): BillingErrorBody => {
  if (outcome.kind === 'network') {
    return { kind: 'network', i18nKey: 'consumeErrNetwork' }
  }
  if (outcome.kind === 'timeout') {
    return { kind: 'timeout', i18nKey: 'consumeErrTimeout' }
  }
  if (outcome.kind === 'aborted') {
    return { kind: 'cancelled', i18nKey: 'consumeErrCancelled' }
  }
  return { kind: 'badResponse', i18nKey: 'consumeErrUnknown' }
}

const parsePlanItem = (raw: unknown): PlanItem | null => {
  if (!isRecord(raw)) {
    return null
  }
  const id = readString(raw.id)
  const name = readString(raw.name)
  const priceYuan = readFiniteNumber(raw.price_yuan ?? raw.priceYuan ?? raw.price)
  if (id === null || name === null || priceYuan === null) {
    return null
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true
  const description = readString(raw.description)
  return description !== null
    ? { id, name, priceYuan, enabled, description }
    : { id, name, priceYuan, enabled }
}

const isTerminalStatus = (status: OrderStatus): boolean =>
  status === 'fulfilled' || status === 'expired' || status === 'failed' || status === 'refunded'

const parseOrderSnapshot = (raw: unknown): OrderSnapshot | null => {
  if (!isRecord(raw)) {
    return null
  }
  const orderId = readString(raw.order_id ?? raw.orderId ?? raw.id)
  if (orderId === null) {
    return null
  }
  const rawStatus = readString(raw.status)
  const status: OrderStatus = normalizeOrderStatus(rawStatus)
  const planId = readString(raw.plan_id ?? raw.planId) ?? ''
  // 钱包-05：缺失/非法金额不许兜成 0（`¥0.00` 会让用户以为这笔没花钱），只标记「未知」
  const parsedAmountYuan = readFiniteNumber(raw.amount_yuan ?? raw.amountYuan ?? raw.amount)
  const amountYuan = parsedAmountYuan ?? 0
  const amountYuanKnown = parsedAmountYuan !== null
  const rawPayUrl = readString(raw.pay_url ?? raw.payUrl)
  const payUrl = isTerminalStatus(status) ? null : rawPayUrl
  const createdAtMs =
    readTimestampMs(raw.created_at_ms ?? raw.createdAtMs ?? raw.created_at ?? raw.createdAt) ?? 0
  const updatedAtMs =
    readTimestampMs(raw.updated_at_ms ?? raw.updatedAtMs ?? raw.updated_at ?? raw.updatedAt) ??
    createdAtMs
  const revision = readFiniteNumber(raw.revision) ?? 0

  return {
    orderId,
    planId,
    status,
    amountYuan,
    amountYuanKnown,
    payUrl,
    createdAtMs,
    updatedAtMs,
    revision,
  }
}

const extractArrayField = (body: unknown, keys: readonly string[]): readonly unknown[] | null => {
  if (Array.isArray(body)) {
    return body
  }
  if (!isRecord(body)) {
    return null
  }
  for (const key of keys) {
    if (Array.isArray(body[key])) {
      return body[key] as readonly unknown[]
    }
  }
  if (isRecord(body.data)) {
    for (const key of keys) {
      if (Array.isArray(body.data[key])) {
        return body.data[key] as readonly unknown[]
      }
    }
  }
  if (Array.isArray(body.data)) {
    return body.data
  }
  return null
}

const extractTotalField = (body: unknown): number | null => {
  if (!isRecord(body)) {
    return null
  }
  const direct = readFiniteNumber(body.total)
  if (direct !== null) {
    return direct
  }
  if (isRecord(body.data)) {
    return readFiniteNumber(body.data.total)
  }
  return null
}

export const createPayGateway = (deps: PayGatewayDeps): PayGateway => ({
  async listPlans(signal) {
    const outcome = await deps.http.requestJson({
      method: 'GET',
      url: buildUrl(deps.baseUrl, CONSUME_PATHS.plans),
      headers: {
        'X-Client-Request-Id': createClientRequestId(),
      },
      timeoutMs: deps.timeouts.read,
      signal,
    })
    if (outcome.kind !== 'response') {
      return { ok: false, error: mapOutcomeFailure(outcome) }
    }
    const requestId = extractRequestIdFromHeaders(outcome.response.headers)
    if (outcome.response.status < 200 || outcome.response.status >= 300) {
      return { ok: false, error: mapHttpError(outcome.response.status, requestId) }
    }
    const rawItems = extractArrayField(outcome.response.body, ['plans', 'items'])
    if (rawItems === null) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: outcome.response.status },
          requestId,
        ),
      }
    }
    const plans: PlanItem[] = []
    for (const item of rawItems) {
      const parsed = parsePlanItem(item)
      if (parsed !== null) {
        plans.push(parsed)
      }
    }
    return {
      ok: true,
      data: plans,
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchPayLink(signal) {
    // 严格遵守 §5：0 自动重试（调用单次 http.requestJson，不做重试循环）
    const method = deps.payLinkMethod ?? 'GET'
    const outcome = await deps.http.requestJson({
      method,
      url: buildUrl(deps.baseUrl, CONSUME_PATHS.payLink),
      headers: {
        'X-Client-Request-Id': createClientRequestId(),
      },
      timeoutMs: deps.timeouts.write,
      signal,
    })
    if (outcome.kind !== 'response') {
      return { ok: false, error: mapOutcomeFailure(outcome) }
    }
    const requestId = extractRequestIdFromHeaders(outcome.response.headers)
    if (outcome.response.status < 200 || outcome.response.status >= 300) {
      return { ok: false, error: mapHttpError(outcome.response.status, requestId) }
    }
    const body = outcome.response.body
    if (!isRecord(body) || body.ok !== true || typeof body.url !== 'string') {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: outcome.response.status },
          requestId,
        ),
      }
    }
    let validatedUrl: string
    try {
      validatedUrl = requireHttpsPayUrl(body.url)
    } catch (error) {
      if (error instanceof InvalidPayUrlError) {
        return {
          ok: false,
          error: withRequestId(
            { kind: 'invalidPayUrl', i18nKey: 'consumeErrBadRequest', status: outcome.response.status },
            requestId,
          ),
        }
      }
      throw error
    }
    const note = typeof body.note === 'string' ? body.note : ''
    return {
      ok: true,
      data: { url: validatedUrl, note },
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async listOrders(query, signal) {
    const rawKey = await deps.session.getModelApiKey()
    const modelKey = rawKey !== null ? rawKey.trim() : ''
    if (modelKey.length === 0) {
      return { ok: true, data: { kind: 'no_model_key' } }
    }

    const params: Record<string, string> = {}
    if (query?.page !== undefined && Number.isFinite(query.page)) {
      params.page = String(query.page)
    }
    if (query?.pageSize !== undefined && Number.isFinite(query.pageSize)) {
      params.page_size = String(query.pageSize)
    }

    const outcome = await deps.http.requestJson({
      method: 'GET',
      url: buildUrl(deps.baseUrl, CONSUME_PATHS.myOrders, params),
      headers: {
        Authorization: `Bearer ${modelKey}`,
        'X-Client-Request-Id': createClientRequestId(),
      },
      timeoutMs: deps.timeouts.read,
      signal,
    })
    if (outcome.kind !== 'response') {
      return { ok: false, error: mapOutcomeFailure(outcome) }
    }
    const requestId = extractRequestIdFromHeaders(outcome.response.headers)
    if (outcome.response.status < 200 || outcome.response.status >= 300) {
      return { ok: false, error: mapHttpError(outcome.response.status, requestId) }
    }
    const rawItems = extractArrayField(outcome.response.body, ['orders', 'items', 'list'])
    if (rawItems === null) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: outcome.response.status },
          requestId,
        ),
      }
    }
    const orders: OrderSnapshot[] = []
    for (const item of rawItems) {
      const parsed = parseOrderSnapshot(item)
      if (parsed !== null) {
        orders.push(parsed)
      }
    }
    return {
      ok: true,
      data: {
        kind: 'orders',
        orders,
        total: extractTotalField(outcome.response.body),
      },
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchCardTrail(cardNo, signal) {
    const rawKey = await deps.session.getModelApiKey()
    const modelKey = rawKey !== null ? rawKey.trim() : ''
    if (modelKey.length === 0) {
      return { ok: true, data: { kind: 'no_model_key' } }
    }
    const trimmedCard = cardNo.trim()
    if (trimmedCard.length === 0) {
      return { ok: false, error: { kind: 'invalidCard', i18nKey: 'consumeErrBadRequest' } }
    }

    const outcome = await deps.http.requestJson({
      method: 'GET',
      url: buildUrl(deps.baseUrl, RETIRED_CONSUME_PATHS.cardTrail, { card_no: trimmedCard }),
      headers: {
        Authorization: `Bearer ${modelKey}`,
        'X-Client-Request-Id': createClientRequestId(),
      },
      timeoutMs: deps.timeouts.read,
      signal,
    })
    if (outcome.kind !== 'response') {
      return { ok: false, error: mapOutcomeFailure(outcome) }
    }
    const requestId = extractRequestIdFromHeaders(outcome.response.headers)
    if (outcome.response.status < 200 || outcome.response.status >= 300) {
      return { ok: false, error: mapHttpError(outcome.response.status, requestId) }
    }
    if (!isRecord(outcome.response.body)) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: outcome.response.status },
          requestId,
        ),
      }
    }
    return {
      ok: true,
      data: {
        kind: 'trail',
        data: outcome.response.body,
      },
      ...(requestId === undefined ? {} : { requestId }),
    }
  },
})
