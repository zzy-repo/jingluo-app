/**
 * sub2api 三形态错误信封解析与 i18n 映射表（docs/sub2api-client-contract.md §4 / §4.1）。
 *
 * 严格约束：
 * - 零 Node / DOM 全局依赖（纯 ESNext）。
 * - 永远不向 Sub2ApiNormalizedError 或 UI 暴露后端原始英文 message。
 */

export type Sub2ApiErrorKind =
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'redeem'
  | 'key'
  | 'server'
  | 'unknown'

export interface Sub2ApiNormalizedError {
  readonly kind: Sub2ApiErrorKind
  readonly code: string
  readonly reason: string | null
  readonly httpStatus: number
  readonly i18nKey: string
  readonly retryable: boolean
  readonly retryAfterSec: number | null
  readonly requestId?: string
}

export interface Sub2ApiErrorMappingEntry {
  readonly kind: Sub2ApiErrorKind
  readonly i18nKey: string
  readonly retryable?: boolean
}

export const SUB2API_ERROR_I18N_MAP: Readonly<Record<string, Sub2ApiErrorMappingEntry>> = {
  UNAUTHORIZED: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  INVALID_AUTH_HEADER: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  EMPTY_TOKEN: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  TOKEN_EXPIRED: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  INVALID_TOKEN: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  TOKEN_REVOKED: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  SESSION_BINDING_MISMATCH: { kind: 'auth', i18nKey: 'consumeErrUnauthorized' },
  USER_INACTIVE: { kind: 'auth', i18nKey: 'consumeErrAccountDisabled' },
  USER_NOT_FOUND: { kind: 'auth', i18nKey: 'consumeErrForbidden' },
  FORBIDDEN: { kind: 'auth', i18nKey: 'consumeErrForbidden' },
  ACCESS_DENIED: { kind: 'auth', i18nKey: 'consumeErrForbidden' },
  INVALID_API_KEY: { kind: 'key', i18nKey: 'consumeErrKeyInvalid' },
  API_KEY_DISABLED: { kind: 'key', i18nKey: 'consumeErrKeyInvalid' },
  API_KEY_REQUIRED: { kind: 'key', i18nKey: 'consumeErrKeyMissing' },
  API_KEY_EXPIRED: { kind: 'key', i18nKey: 'consumeErrKeyExpired' },
  API_KEY_QUOTA_EXHAUSTED: { kind: 'quota', i18nKey: 'consumeErrKeyQuotaExhausted' },
  API_KEY_AUTH_OVERLOADED: { kind: 'rate_limit', i18nKey: 'consumeErrRateLimited', retryable: true },
  RATE_LIMITED: { kind: 'rate_limit', i18nKey: 'consumeErrRateLimited', retryable: true },
  INVALID_AUTH_RATE_LIMITED: { kind: 'rate_limit', i18nKey: 'consumeErrRateLimited', retryable: true },
  REDEEM_RATE_LIMITED: { kind: 'rate_limit', i18nKey: 'consumeErrRateLimited', retryable: true },
  INSUFFICIENT_BALANCE: { kind: 'quota', i18nKey: 'consumeErrInsufficientBalance' },
  GROUP_NOT_ALLOWED: { kind: 'auth', i18nKey: 'consumeErrGroupNotAllowed' },
  REDEEM_CODE_NOT_FOUND: { kind: 'redeem', i18nKey: 'consumeErrCardNotFound' },
  REDEEM_CODE_EXPIRED: { kind: 'redeem', i18nKey: 'consumeErrCardNotFoundOrExpired' },
  REDEEM_CODE_USED: { kind: 'redeem', i18nKey: 'consumeErrCardUsed' },
  REDEEM_CODE_LOCKED: { kind: 'redeem', i18nKey: 'consumeRedeemProcessing', retryable: false },
  API_KEY_EXISTS: { kind: 'key', i18nKey: 'consumeErrKeyExists' },
  API_KEY_TOO_SHORT: { kind: 'key', i18nKey: 'consumeErrBadRequest' },
  API_KEY_INVALID_CHARS: { kind: 'key', i18nKey: 'consumeErrBadRequest' },
  api_key_in_query_deprecated: { kind: 'key', i18nKey: 'consumeErrBadRequest' },
  INTERNAL_ERROR: { kind: 'server', i18nKey: 'consumeErrServerUnavailable', retryable: true },
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const lookupErrorMap = (key: string | null): Sub2ApiErrorMappingEntry | null => {
  if (key === null) {
    return null
  }
  if (!Object.prototype.hasOwnProperty.call(SUB2API_ERROR_I18N_MAP, key)) {
    return null
  }
  return SUB2API_ERROR_I18N_MAP[key] ?? null
}

const readHeaderCaseInsensitive = (
  headers: Readonly<Record<string, string>> | undefined,
  targetName: string,
): string | null => {
  if (!headers) {
    return null
  }
  const lowerTarget = targetName.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerTarget) {
      return readNonEmptyString(headers[key])
    }
  }
  return null
}

const extractRequestId = (
  headers?: Readonly<Record<string, string>>,
): string | undefined =>
  readHeaderCaseInsensitive(headers, 'x-request-id') ??
  readHeaderCaseInsensitive(headers, 'x-client-request-id') ??
  undefined

const parseRetryAfterSec = (
  headers?: Readonly<Record<string, string>>,
): number | null => {
  const raw = readHeaderCaseInsensitive(headers, 'retry-after')
  if (raw === null || !/^\d+$/.test(raw)) {
    return null
  }
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

const extractEnvelopeFields = (
  body: unknown,
): { readonly reason: string | null; readonly stringCode: string | null } => {
  if (!isRecord(body)) {
    return { reason: null, stringCode: null }
  }
  // 形态 1：面板 { code: number, message?, reason?, metadata? }
  const reason = readNonEmptyString(body.reason)
  // 形态 2：中间件 { code: string, message? }
  const directCode = readNonEmptyString(body.code)
  // 形态 3：网关 { error: { message?, type?, param?, code? } }
  let gatewayCode: string | null = null
  if (isRecord(body.error)) {
    gatewayCode = readNonEmptyString(body.error.code)
  }
  return {
    reason,
    stringCode: directCode ?? gatewayCode,
  }
}

const fallbackByHttpStatus = (
  status: number,
): { readonly kind: Sub2ApiErrorKind; readonly i18nKey: string; readonly retryable: boolean } => {
  if (status === 401) {
    return { kind: 'auth', i18nKey: 'consumeErrUnauthorized', retryable: false }
  }
  if (status === 402) {
    return { kind: 'quota', i18nKey: 'consumeErrInsufficientBalance', retryable: false }
  }
  if (status === 403) {
    return { kind: 'auth', i18nKey: 'consumeErrForbidden', retryable: false }
  }
  if (status === 400) {
    return { kind: 'unknown', i18nKey: 'consumeErrBadRequest', retryable: false }
  }
  if (status === 429) {
    return { kind: 'rate_limit', i18nKey: 'consumeErrRateLimited', retryable: true }
  }
  if (status >= 500) {
    return { kind: 'server', i18nKey: 'consumeErrServerUnavailable', retryable: true }
  }
  return { kind: 'unknown', i18nKey: 'consumeErrUnknown', retryable: false }
}

export const parseSub2ApiError = (res: {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}): Sub2ApiNormalizedError => {
  const { reason, stringCode } = extractEnvelopeFields(res.body)
  const retryAfterSec = parseRetryAfterSec(res.headers)
  const requestId = extractRequestId(res.headers)

  // 判序：reason → 字符串 code（含 error.code）→ HTTP 状态码 → unknown
  const byReason = lookupErrorMap(reason)
  if (byReason !== null && reason !== null) {
    return {
      kind: byReason.kind,
      code: reason,
      reason,
      httpStatus: res.status,
      i18nKey: byReason.i18nKey,
      retryable: byReason.retryable ?? false,
      retryAfterSec,
      ...(requestId === undefined ? {} : { requestId }),
    }
  }

  const byCode = lookupErrorMap(stringCode)
  if (byCode !== null && stringCode !== null) {
    return {
      kind: byCode.kind,
      code: stringCode,
      reason,
      httpStatus: res.status,
      i18nKey: byCode.i18nKey,
      retryable: byCode.retryable ?? false,
      retryAfterSec,
      ...(requestId === undefined ? {} : { requestId }),
    }
  }

  const fallback = fallbackByHttpStatus(res.status)
  return {
    kind: fallback.kind,
    code: reason ?? stringCode ?? `HTTP_${String(res.status)}`,
    reason,
    httpStatus: res.status,
    i18nKey: fallback.i18nKey,
    retryable: fallback.retryable,
    retryAfterSec,
    ...(requestId === undefined ? {} : { requestId }),
  }
}
