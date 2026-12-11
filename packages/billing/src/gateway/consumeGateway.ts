/**
 * 消费侧网关（docs/sub2api-client-contract.md §3.1 / §3.3 / §3.4 / §4 / §5）。
 *
 * 严格约束：
 * - 零 Node / DOM 全局依赖，所有网络请求走注入的 `AuthenticatedTransport`。
 * - `POST /api/v1/redeem` 仅发送 `{ code }`，无 `request_id`，`retryPolicy: 'none'`（绝不自动重试）。
 * - `409 REDEEM_CODE_LOCKED` 映射为 `{ ok: true, data: { kind: 'processing' } }`（非失败）。
 * - `GET /v1/usage` 在 `missingApiKey` 时映射为 `{ ok: true, data: { kind: 'no_model_key' } }`。
 * - 永不向错误对象暴露后端原始英文 `message` 或明文卡密。
 */
import { CONSUME_PATHS, buildMyOrdersQuery } from '@jingluo/contracts/consumeEndpoints'
import type { AuthenticatedTransport, CancelSignal } from '../ports.js'
import {
  createClientRequestId,
  extractRequestIdFromHeaders,
  type TransportFailure,
} from '@jingluo/account'
import type {
  BillingAnomalyEvent,
  BillingErrorBody,
  BillingResult,
  KeyUsageSummary,
  OnBillingAnomaly,
  RedeemHistoryEntry,
} from '../types.js'
import { parseV1UsagePayload } from '../wallet/pure/usageParser.js'

export interface ConsumeGatewayDeps {
  readonly transport: AuthenticatedTransport
  readonly onBillingAnomaly?: OnBillingAnomaly
}

export type RedeemGatewayResponse =
  | {
      readonly kind: 'credited'
      readonly valueUsd: number | null
      readonly newBalanceUsd: number | null
      readonly type: string | null
    }
  | {
      readonly kind: 'processing'
    }

export interface ConsumeGateway {
  fetchProfileBalance(
    signal?: CancelSignal,
  ): Promise<BillingResult<{ readonly balanceUsd: number | null }>>
  fetchKeyUsage(signal?: CancelSignal): Promise<BillingResult<KeyUsageSummary>>
  fetchUsageList(
    query?: { readonly page?: number; readonly pageSize?: number },
    signal?: CancelSignal,
  ): Promise<BillingResult<readonly Readonly<Record<string, unknown>>[]>>
  fetchMyCardOrders(
    query?: { readonly page?: number; readonly pageSize?: number },
    signal?: CancelSignal,
  ): Promise<BillingResult<readonly Readonly<Record<string, unknown>>[]>>
  redeem(code: string, signal?: CancelSignal): Promise<BillingResult<RedeemGatewayResponse>>
  fetchRedeemHistory(signal?: CancelSignal): Promise<BillingResult<readonly RedeemHistoryEntry[]>>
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
    const asNumber = Number(trimmed)
    if (Number.isFinite(asNumber)) {
      return asNumber
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const unwrapPanelData = (body: unknown): { readonly ok: true; readonly data: unknown } | { readonly ok: false } => {
  if (!isRecord(body)) {
    return { ok: false }
  }
  if (typeof body.code === 'number' && body.code !== 0) {
    return { ok: false }
  }
  if ('data' in body) {
    return { ok: true, data: body.data }
  }
  return { ok: true, data: body }
}

const extractListItems = (data: unknown): readonly unknown[] | null => {
  if (Array.isArray(data)) {
    return data
  }
  if (isRecord(data)) {
    if (Array.isArray(data.items)) {
      return data.items
    }
    if (Array.isArray(data.list)) {
      return data.list
    }
    if (Array.isArray(data.records)) {
      return data.records
    }
  }
  return null
}

const emitAnomalySafely = (
  callback: OnBillingAnomaly | undefined,
  event: BillingAnomalyEvent,
): void => {
  if (typeof callback !== 'function') {
    return
  }
  try {
    callback(event)
  } catch {
    // 安全旁路：上报回调抛错不得影响账单主流程
  }
}

const withRequestId = <T extends BillingErrorBody>(
  body: T,
  requestId: string | undefined,
): BillingErrorBody => (requestId === undefined ? body : { ...body, requestId })

const mapTransportFailure = (failure: TransportFailure): BillingErrorBody => {
  if (failure.kind === 'network') {
    return { kind: 'network', i18nKey: 'consumeErrNetwork' }
  }
  if (failure.kind === 'timeout') {
    return { kind: 'timeout', i18nKey: 'consumeErrTimeout' }
  }
  if (failure.kind === 'aborted') {
    return { kind: 'cancelled', i18nKey: 'consumeErrCancelled' }
  }
  if (failure.kind === 'missingSession') {
    return { kind: 'noSession', i18nKey: 'consumeErrUnauthorized' }
  }
  if (failure.kind === 'missingApiKey') {
    return { kind: 'noModelKey', i18nKey: 'consumeErrKeyMissing' }
  }
  if (failure.kind === 'forbiddenQueryKey') {
    return { kind: 'badResponse', i18nKey: 'consumeErrBadRequest' }
  }
  if (failure.kind !== 'http') {
    return { kind: 'badResponse', i18nKey: 'consumeErrUnknown' }
  }

  const { status, error } = failure
  const requestId = failure.requestId ?? error.requestId
  const code = error.reason ?? error.code

  if (code === 'REDEEM_CODE_USED') {
    return withRequestId(
      {
        kind: 'cardAlreadyUsed',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  if (code === 'REDEEM_CODE_NOT_FOUND' || code === 'REDEEM_CODE_EXPIRED') {
    return withRequestId(
      {
        kind: 'invalidCard',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  if (error.kind === 'auth') {
    return withRequestId(
      {
        kind: 'unauthorized',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  if (error.kind === 'rate_limit') {
    return withRequestId(
      {
        kind: 'rateLimited',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  if (error.kind === 'server') {
    return withRequestId(
      {
        kind: 'server',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  if (status === 404) {
    return withRequestId(
      {
        kind: 'notFound',
        i18nKey: error.i18nKey,
        status,
        retryAfterSec: error.retryAfterSec,
      },
      requestId,
    )
  }
  return withRequestId(
    {
      kind: 'badResponse',
      i18nKey: error.i18nKey,
      status,
      retryAfterSec: error.retryAfterSec,
    },
    requestId,
  )
}

const hasCorruptNumericField = (rawValue: unknown): boolean =>
  rawValue !== undefined && rawValue !== null && readFiniteNumber(rawValue) === null

const hasCorruptUsageCost = (item: Readonly<Record<string, unknown>>): boolean => {
  const candidates = [item.actual_cost, item.total_cost, item.cost_usd, item.costUsd, item.cost]
  let sawPresent = false
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) {
      continue
    }
    sawPresent = true
    const parsed = readFiniteNumber(candidate)
    if (parsed !== null && parsed >= 0) {
      return false
    }
  }
  return sawPresent
}

const isRedeemCodeLockedFailure = (failure: TransportFailure): boolean =>
  failure.kind === 'http' &&
  (failure.error.reason === 'REDEEM_CODE_LOCKED' || failure.error.code === 'REDEEM_CODE_LOCKED')

export const createConsumeGateway = (deps: ConsumeGatewayDeps): ConsumeGateway => ({
  async fetchProfileBalance(signal) {
    const res = await deps.transport.requestJson({
      method: 'GET',
      path: CONSUME_PATHS.profile,
      auth: 'jwt',
      timeoutKind: 'read',
      retryPolicy: 'get',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const unwrapped = unwrapPanelData(res.data)
    if (!unwrapped.ok || !isRecord(unwrapped.data)) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'profile_envelope_corrupt',
      })
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const rawBalance = unwrapped.data.balance ?? unwrapped.data.balance_usd
    if (hasCorruptNumericField(rawBalance)) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'balance_non_finite',
      })
    }
    const balanceUsd = readFiniteNumber(rawBalance)
    return {
      ok: true,
      data: { balanceUsd },
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchKeyUsage(signal) {
    const res = await deps.transport.requestJson({
      method: 'GET',
      path: '/v1/usage',
      auth: 'apiKey',
      timeoutKind: 'read',
      retryPolicy: 'get',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      if (res.failure.kind === 'missingApiKey') {
        return { ok: true, data: { kind: 'no_model_key' } }
      }
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const parsed = parseV1UsagePayload(res.data)
    if (parsed === null) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'key_usage_corrupt',
      })
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    return {
      ok: true,
      data: parsed,
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchUsageList(query, signal) {
    const params: Record<string, string> = {}
    if (query?.page !== undefined && Number.isFinite(query.page)) {
      params.page = String(query.page)
    }
    if (query?.pageSize !== undefined && Number.isFinite(query.pageSize)) {
      params.page_size = String(query.pageSize)
    }
    const res = await deps.transport.requestJson({
      method: 'GET',
      path: CONSUME_PATHS.usage,
      query: Object.keys(params).length > 0 ? params : undefined,
      auth: 'jwt',
      timeoutKind: 'read',
      retryPolicy: 'get',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const unwrapped = unwrapPanelData(res.data)
    if (!unwrapped.ok) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'usage_envelope_corrupt',
      })
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const items = extractListItems(unwrapped.data)
    if (items === null) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'usage_list_corrupt',
      })
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const records: Readonly<Record<string, unknown>>[] = []
    let sawCorruptItem = false
    for (const item of items) {
      if (isRecord(item)) {
        if (hasCorruptUsageCost(item)) {
          sawCorruptItem = true
        }
        records.push(item)
      } else {
        sawCorruptItem = true
      }
    }
    if (sawCorruptItem) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: requestId ?? null,
        httpStatus: res.status,
        detail: 'usage_cost_corrupt',
      })
    }
    return {
      ok: true,
      data: records,
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async redeem(code, signal) {
    const trimmed = code.trim()
    if (trimmed.length === 0) {
      return { ok: false, error: { kind: 'invalidCard', i18nKey: 'consumeErrBadRequest' } }
    }
    // 严格遵守 §3.4 / §5：仅发送 { code }，无 request_id，绝不自动重试
    const res = await deps.transport.requestJson({
      method: 'POST',
      path: CONSUME_PATHS.redeem,
      body: { code: trimmed },
      auth: 'jwt',
      timeoutKind: 'redeem',
      retryPolicy: 'none',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      if (isRedeemCodeLockedFailure(res.failure)) {
        const lockRequestId =
          res.failure.kind === 'http'
            ? (res.failure.requestId ?? res.failure.error.requestId)
            : undefined
        return {
          ok: true,
          data: { kind: 'processing' },
          ...(lockRequestId === undefined ? {} : { requestId: lockRequestId }),
        }
      }
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const unwrapped = unwrapPanelData(res.data)
    if (!unwrapped.ok || !isRecord(unwrapped.data)) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const payload = unwrapped.data
    return {
      ok: true,
      data: {
        kind: 'credited',
        valueUsd: readFiniteNumber(payload.value ?? payload.value_usd),
        newBalanceUsd: readFiniteNumber(payload.new_balance ?? payload.newBalance),
        type: readString(payload.type),
      },
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchMyCardOrders(query, signal) {
    const page = query?.page !== undefined && query.page > 0 ? Math.floor(query.page) : 1
    const pageSize =
      query?.pageSize !== undefined && query.pageSize > 0 ? Math.min(Math.floor(query.pageSize), 100) : 20
    const res = await deps.transport.requestJson({
      method: 'GET',
      path: `${CONSUME_PATHS.myOrders}${buildMyOrdersQuery(page, pageSize)}`,
      auth: 'jwt',
      timeoutKind: 'read',
      retryPolicy: 'get',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const unwrapped = unwrapPanelData(res.data)
    if (!unwrapped.ok) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const items = extractListItems(unwrapped.data)
    if (items === null) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const records: Readonly<Record<string, unknown>>[] = []
    for (const item of items) {
      if (isRecord(item)) {
        records.push(item)
      }
    }
    return {
      ok: true,
      data: records,
      ...(requestId === undefined ? {} : { requestId }),
    }
  },

  async fetchRedeemHistory(signal) {
    const res = await deps.transport.requestJson({
      method: 'GET',
      path: CONSUME_PATHS.redeemHistory,
      auth: 'jwt',
      timeoutKind: 'read',
      retryPolicy: 'get',
      headers: { 'X-Client-Request-Id': createClientRequestId() },
      signal,
    })
    if (!res.ok) {
      return { ok: false, error: mapTransportFailure(res.failure) }
    }
    const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
    const unwrapped = unwrapPanelData(res.data)
    if (!unwrapped.ok) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const items = extractListItems(unwrapped.data)
    if (items === null) {
      return {
        ok: false,
        error: withRequestId(
          { kind: 'badResponse', i18nKey: 'consumeErrUnknown', status: res.status },
          requestId,
        ),
      }
    }
    const entries: RedeemHistoryEntry[] = []
    for (const item of items) {
      if (!isRecord(item)) {
        continue
      }
      entries.push({
        code: readString(item.code),
        type: readString(item.type),
        valueUsd: readFiniteNumber(item.value ?? item.value_usd ?? item.amount),
        usedAtMs: readTimestampMs(
          item.used_at_ms ?? item.used_at ?? item.usedAt ?? item.created_at ?? item.createdAt,
        ),
      })
    }
    return {
      ok: true,
      data: entries,
      ...(requestId === undefined ? {} : { requestId }),
    }
  },
})
