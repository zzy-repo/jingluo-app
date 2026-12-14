/**
 * Standalone Responses SDK upstream error classification & HTML fallback helpers.
 * Kept local to `packages/responses-sdk` so the SDK stays strictly decoupled
 * from host/contracts modules beyond `apiWire`.
 */

export const UPSTREAM_HTML_CODE = 'upstream_returned_html'

const HTML_CONTENT_TYPE_PATTERN = /(?:^|\/|;|\s)(?:text\/html|application\/xhtml\+xml)(?:;|\s|$)/i

export const isHtmlContentType = (contentType?: string | null): boolean =>
  typeof contentType === 'string' && HTML_CONTENT_TYPE_PATTERN.test(contentType.toLowerCase())

export const isHtmlLikeStatus = (status?: number): boolean =>
  status === undefined || (status >= 200 && status < 400)

const CONTEXT_LIMIT_PATTERNS: readonly RegExp[] = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /context window/i,
  /context length/i,
  /prompt is too long/i,
  /input is too long/i,
  /too many tokens/i,
  /exceeds? the (?:maximum )?(?:context|token)/i,
  /上下文(?:长度)?[^。]{0,10}超/,
  /超出[^。]{0,10}上下文/,
]

const QUOTA_EXHAUSTED_PATTERNS: readonly RegExp[] = [
  /insufficient[_\s-]?(?:quota|balance|credit|funds)/i,
  /quota[_\s-]?(?:exhausted|depleted|exceeded|used[_\s-]?up)/i,
  /exceeded[_\s-]?your[_\s-]?current[_\s-]?quota/i,
  /billing[_\s-]?hard[_\s-]?limit[_\s-]?reached/i,
  /credit[\s_-]?balance[\s_]*(?:is[\s_]*)?too[\s_-]?low/i,
  /out[_\s-]?of[_\s-]?(?:credits|quota)/i,
  /credits?[_\s-]?(?:exhausted|depleted)/i,
  /no[_\s-]?(?:credits?|quota)[_\s-]?remaining/i,
  /余额不足|额度不足|积分不足|余额已用完|额度已用完|余额已耗尽|额度已耗尽/,
]

const STORAGE_QUOTA_PATTERNS: readonly RegExp[] = [
  /storage[\s_-]+quota/i,
  /file[\s_-]+count[\s_-]+limit/i,
]

const CONTENT_FILTER_PATTERNS: readonly RegExp[] = [
  /content[_\s-]?filter/i,
  /content[_\s-]?policy/i,
  /content[_\s-]?management[_\s-]?policy/i,
  /safety[_\s-]?(?:policy|violation|filter|system|triggered)/i,
  /(?:moderation|flagged)[\s_-]{0,3}(?:policy|violation|unfiltered|flagged)/i,
  /flagged as (?:harmful|unsafe|inappropriate)/i,
  /responsible[\s_-]?ai[\s_-]?policy/i,
  /违规内容|内容违规|内容不合规|内容安全|安全审核|审核未通过|敏感内容/,
]

const MODEL_INVALID_PATTERNS: readonly RegExp[] = [
  /model[_\s-]?not[_\s-]?found/i,
  /model[_\s-]?not[_\s-]?exist/i,
  /the supported api model names are/i,
  /no such model/i,
  /unknown model/i,
  /invalid model/i,
  /model[\s\S]{0,40}?(?:is )?not (?:supported|available|found|valid)/i,
  /模型[\s\S]{0,10}?(?:不存在|不可用|已下线|已被下线)/,
]

const API_KEY_INVALID_PATTERNS: readonly RegExp[] = [
  /^authentication[_\s-]?error$/i,
  /^(?:unauthorized|token[_\s-]?expired|invalid[_\s-]?token|token[_\s-]?revoked|session[_\s-]?binding[_\s-]?mismatch)$/i,
  /invalid[_\s-]?api[_\s-]?key/i,
  /api[_\s-]?key[_\s-]?(?:is[_\s-]?)?(?:invalid|incorrect|expired|not[_\s-]?valid|missing|disabled|required)/i,
  /api[_\s-]?key[_\s-]?(?:is[_\s-]?)?(?:not[\s_-]?(?:found|exist)|deleted|revoked|rotated)/i,
  /(?:invalid|incorrect|expired)[_\s-]?(?:api[_\s-]?)?key$/i,
  /key[_\s-]?(?:无效|不正确|已过期|已失效)/,
]

const PARAM_INVALID_PATTERNS: readonly RegExp[] = [
  /^invalid_request_error$/i,
  /invalid[_\s-]?param(?:eter)?/i,
  /param(?:eter)?s?[_\s-]?(?:invalid|missing|required|error)/i,
  /missing[_\s-]?(?:required[_\s-]?)?param(?:eter)?/i,
  /参数(?:错误|不合法|缺失|无效)/,
]

const matchesAny = (patterns: readonly RegExp[], text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0 && patterns.some((pattern) => pattern.test(text))

const isQuotaText = (text: string | undefined): boolean =>
  typeof text === 'string' &&
  text.length > 0 &&
  !matchesAny(STORAGE_QUOTA_PATTERNS, text) &&
  matchesAny(QUOTA_EXHAUSTED_PATTERNS, text)

export type GatewayUpstreamCode =
  | 'invalid_image'
  | 'unsupported_reasoning_control'
  | 'invalid_reasoning_control'
  | 'model_not_found'
  | 'upstream_error'
  | 'insufficient_quota'
  | 'invalid_api_key'
  | 'content_filter'
  | 'context_length_exceeded'
  | 'invalid_parameter'
  | 'cas_miss'

export const mapGatewayUpstreamSignal = (
  status: number | undefined,
  rawCode: string | undefined,
  message: string | undefined,
): GatewayUpstreamCode | undefined => {
  const normalizedCode = typeof rawCode === 'string' && rawCode.trim() !== '' ? rawCode.trim() : undefined
  if (
    normalizedCode === 'invalid_image' ||
    normalizedCode === 'unsupported_reasoning_control' ||
    normalizedCode === 'invalid_reasoning_control' ||
    normalizedCode === 'model_not_found' ||
    normalizedCode === 'upstream_error' ||
    normalizedCode === 'insufficient_quota' ||
    normalizedCode === 'invalid_api_key' ||
    normalizedCode === 'content_filter' ||
    normalizedCode === 'context_length_exceeded' ||
    normalizedCode === 'cas_miss'
  ) {
    return normalizedCode
  }
  if (matchesAny(CONTEXT_LIMIT_PATTERNS, normalizedCode) || matchesAny(CONTEXT_LIMIT_PATTERNS, message)) {
    return 'context_length_exceeded'
  }
  if (isQuotaText(normalizedCode) || isQuotaText(message)) {
    return 'insufficient_quota'
  }
  const textScoped = status === undefined || (status >= 400 && status < 500)
  if (textScoped) {
    if (matchesAny(CONTENT_FILTER_PATTERNS, normalizedCode) || matchesAny(CONTENT_FILTER_PATTERNS, message)) {
      return 'content_filter'
    }
    if (matchesAny(MODEL_INVALID_PATTERNS, normalizedCode) || matchesAny(MODEL_INVALID_PATTERNS, message)) {
      return 'model_not_found'
    }
    if (matchesAny(API_KEY_INVALID_PATTERNS, normalizedCode)) {
      return 'invalid_api_key'
    }
    if (
      normalizedCode !== undefined &&
      !/^invalid_request_error$/i.test(normalizedCode) &&
      matchesAny(PARAM_INVALID_PATTERNS, normalizedCode)
    ) {
      return 'invalid_parameter'
    }
  }
  if (status !== undefined && status >= 500) {
    return 'upstream_error'
  }
  return undefined
}

const pickNonEmptyText = (...values: readonly unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

export const extractGatewayUpstreamLabels = (
  status: number | undefined,
  raw: string,
): {
  readonly upstreamCode?: GatewayUpstreamCode
  readonly upstreamParam?: 'input' | 'image_url'
  readonly message?: string
} => {
  let envelope: unknown
  try {
    envelope = JSON.parse(raw)
  } catch {
    const fallbackCode = mapGatewayUpstreamSignal(status, undefined, raw)
    return fallbackCode === undefined ? {} : { upstreamCode: fallbackCode }
  }
  if (envelope === null || typeof envelope !== 'object') {
    return {}
  }
  const root = envelope as Record<string, unknown>
  const nested =
    'error' in root && root.error !== null && typeof root.error === 'object'
      ? (root.error as Record<string, unknown>)
      : undefined
  const primaryCode = pickNonEmptyText(nested?.code)
  const secondaryCode = pickNonEmptyText(
    nested?.type,
    typeof root.code === 'string' ? root.code : undefined,
    root.reason,
  )
  const rawCode =
    primaryCode ??
    (secondaryCode === 'invalid_image' ? undefined : secondaryCode)
  const msg = pickNonEmptyText(nested?.message, root.message)
  const upstreamCode = mapGatewayUpstreamSignal(status, rawCode, msg)
  if (upstreamCode === 'invalid_image') {
    const param = nested && 'param' in nested ? nested.param : undefined
    const upstreamParam =
      param === 'input'
        ? 'input'
        : param === 'image_url' || (typeof param === 'string' && /^input\[\d+\]\.content\[\d+\]\.image_url$/.test(param))
          ? 'image_url'
          : undefined
    return {
      upstreamCode,
      ...(upstreamParam === undefined ? {} : { upstreamParam }),
      ...(msg === undefined ? {} : { message: msg }),
    }
  }
  return {
    ...(upstreamCode === undefined ? {} : { upstreamCode }),
    ...(msg === undefined ? {} : { message: msg }),
  }
}

export const formatHtmlPreviewDetail = (contentType: string | null | undefined, bodyText: string): string => {
  const ct = typeof contentType === 'string' && contentType.trim() !== '' ? contentType.trim() : 'text/html'
  const compact = bodyText.replace(/\s+/g, ' ').trim().slice(0, 200)
  return compact === '' ? `content-type: ${ct}` : `content-type: ${ct}；正文前 200 字：${compact}`
}
