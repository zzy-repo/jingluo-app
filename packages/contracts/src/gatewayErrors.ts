/**
 * 网关 HTTP 错误契约（V1）：状态码 → 业务语义的**唯一真源**。
 *
 * 为什么要有这份文件：网关（sub2api）已经把上游的各种异常统一收敛成
 * `{ error: { type, message } }`，稳定对外只有 401 / 402 / 413 / 429 / 502 / 503 这几档。
 * 而客户端这边此前是把状态码就地翻译成界面文案的 —— 同一个 429，在回答、附件上传、
 * 朗读三条链路上各写一次 if；再加一个状态码，就要全仓 grep 一遍。现在 Web 端与
 * 移动端共用同一份网络层，两边都只认这张表：网关多一个码，改本文件一处即可。
 *
 * 三条纪律（改之前先读）：
 * 1. **这张表是唯一真源。** 任何新状态码只能加进 `GATEWAY_STATUS_TO_TYPE`；
 *    别处（api 层 / 编排层 / UI）不许再写一套 switch 或 if 链 —— 否则「加一个码」
 *    立刻又退化成多处改动，这份契约也就白立了；
 * 2. 本文件必须保持**零 import**（门禁 MONO-CONTRACTS-ZERO）：它只有纯类型与纯常量，
 *    不许依赖 i18n、平台库、DOM 全局或任何其它 workspace 包，否则 Web / 移动端 / 单测
 *    三处对它的引用会各自带进不同的运行期依赖；
 * 3. `type` 的取值必须与网关 `{ error: { type } }` 里的字符串**逐字一致**（小写下划线）。
 *    客户端不改写、不本地化这个字符串：它只用于分支判定，给用户看的是另一层文案。
 */

/** 网关对外稳定的错误码集合（与网关 `{ error: { type, message } }` 的 type 对齐）。 */
export const GATEWAY_ERROR_TYPES = [
  'authentication_error', // 401 鉴权失效
  'insufficient_quota', // 402 余额/额度不足
  'payload_too_large', // 413 单条内容或附件过大
  'rate_limited', // 429 请求过于频繁
  'upstream_unavailable', // 502/503 上游模型服务不可用
  'invalid_request_error', // 其它 4xx
  'api_error', // 其它 5xx
  // 409 热态镜像失效（V1 Delta Sync）。**内部透明重试信号，不是给用户看的错误**：
  // 网络层会吃掉它、静默用 full 重发一次；只有重发后仍 409 才会抛给上层。
  // 取值与网关 apierr.TypeContextResyncRequired、`CONTEXT_RESYNC_REQUIRED_TYPE` 逐字一致。
  'context_resync_required',
] as const

export type GatewayErrorType = (typeof GATEWAY_ERROR_TYPES)[number]

/**
 * HTTP 状态 → 契约语义（唯一的映射表，别处不许再写一套 switch）。
 *
 * 只登记「语义上确实不同」的码：401 要重新登录、402 要去充值、413 要拆分、
 * 429 要退避、502/503 是上游挂了 —— 这几档用户能做的事完全不同，错判会把人引到
 * 没用的路上（把 402 说成「请求过于频繁」就是这类事故）。其余 4xx / 5xx 语义相同，
 * 合并进 invalid_request_error / api_error 两档，不必逐码登记。
 *
 * 未登记的状态码不是「查表失败就报错」，而是按区间兜底（见 `gatewayErrorTypeForStatus`）：
 * 兜底只保持原有粗粒度语义，不是第二张映射表。如果某个新码需要专属语义，
 * 就**加进这张表** —— 加进来之后兜底规则自然轮不到它。
 */
export const GATEWAY_STATUS_TO_TYPE: Readonly<Record<number, GatewayErrorType>> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'insufficient_quota',
  403: 'invalid_request_error',
  404: 'invalid_request_error',
  405: 'invalid_request_error',
  409: 'context_resync_required', // 内部重试信号：网络层吃掉它做一次 full 重发（见 contextSync 契约）
  413: 'payload_too_large',
  415: 'invalid_request_error',
  422: 'invalid_request_error',
  429: 'rate_limited',
  500: 'api_error',
  502: 'upstream_unavailable',
  503: 'upstream_unavailable',
}

/**
 * 查表失败时的区间兜底（不是第二张真源表：这里只有「4xx / 5xx / 没有状态码」三档）。
 * - 其余 4xx → invalid_request_error（上游拒绝了这条请求，重试无用）；
 * - 其余 5xx → api_error（服务端故障，重试有意义）；
 * - 没有状态码 → upstream_unavailable：DNS 失败 / 建连超时 / 传输中途断连都属于
 *   「请求根本没得到一个答复」，对用户而言与 502 是同一件事（上游拿不到），
 *   所以与 502/503 归同一档、同一套处理（保留草稿 + 允许重试）。
 */
export const GATEWAY_FALLBACK_TYPE = {
  clientError: 'invalid_request_error',
  serverError: 'api_error',
  transport: 'upstream_unavailable',
} as const satisfies Readonly<Record<string, GatewayErrorType>>

/** 状态码 → 契约语义；`undefined`（没拿到状态码）按传输失败处理 */
export const gatewayErrorTypeForStatus = (status: number | undefined): GatewayErrorType => {
  if (status === undefined) {
    return GATEWAY_FALLBACK_TYPE.transport
  }
  // 显式标注成可空：查表结果要能表达「这个码没登记」，否则 `!== undefined` 会被判成恒真
  const mapped: GatewayErrorType | undefined = GATEWAY_STATUS_TO_TYPE[status]
  if (mapped !== undefined) {
    return mapped
  }
  return status >= 400 && status < 500
    ? GATEWAY_FALLBACK_TYPE.clientError
    : GATEWAY_FALLBACK_TYPE.serverError
}

export const UPSTREAM_HTML_CODE = 'upstream_returned_html'

const HTML_CONTENT_TYPE_PATTERN = /(?:^|\/|;|\s)(?:text\/html|application\/xhtml\+xml)(?:;|\s|$)/i

export const isHtmlContentType = (contentType?: string | null): boolean =>
  typeof contentType === 'string' && HTML_CONTENT_TYPE_PATTERN.test(contentType.toLowerCase())

export const isHtmlLikeStatus = (status?: number): boolean =>
  status === undefined || (status >= 200 && status < 400)

export const CONTEXT_LIMIT_PATTERNS: RegExp[] = [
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

export const isContextLimitMessage = (text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0
    ? CONTEXT_LIMIT_PATTERNS.some((pattern) => pattern.test(text))
    : false

export const QUOTA_EXHAUSTED_PATTERNS: RegExp[] = [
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

export const isQuotaExhaustedText = (text: string | undefined): boolean => {
  if (typeof text !== 'string' || text.length === 0) {
    return false
  }
  if (STORAGE_QUOTA_PATTERNS.some((pattern) => pattern.test(text))) {
    return false
  }
  return QUOTA_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(text))
}

export const CONTENT_FILTER_PATTERNS: RegExp[] = [
  /content[_\s-]?filter/i,
  /content[_\s-]?policy/i,
  /content[_\s-]?management[_\s-]?policy/i,
  /safety[_\s-]?(?:policy|violation|filter|system|triggered)/i,
  /(?:moderation|flagged)[\s_-]{0,3}(?:policy|violation|unfiltered|flagged)/i,
  /flagged as (?:harmful|unsafe|inappropriate)/i,
  /responsible[\s_-]?ai[\s_-]?policy/i,
  /违规内容|内容违规|内容不合规|内容安全|安全审核|审核未通过|敏感内容/,
]

export const isContentFilterText = (text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0
    ? CONTENT_FILTER_PATTERNS.some((pattern) => pattern.test(text))
    : false

export const MODEL_INVALID_PATTERNS: RegExp[] = [
  /model[_\s-]?not[_\s-]?found/i,
  /model[_\s-]?not[_\s-]?exist/i,
  /the supported api model names are/i,
  /no such model/i,
  /unknown model/i,
  /invalid model/i,
  /model[\s\S]{0,40}?(?:is )?not (?:supported|available|found|valid)/i,
  /模型[\s\S]{0,10}?(?:不存在|不可用|已下线|已被下线)/,
]

export const isModelInvalidText = (text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0
    ? MODEL_INVALID_PATTERNS.some((pattern) => pattern.test(text))
    : false

export const API_KEY_INVALID_PATTERNS: RegExp[] = [
  /^authentication[_\s-]?error$/i,
  /^(?:unauthorized|token[_\s-]?expired|invalid[_\s-]?token|token[_\s-]?revoked|session[_\s-]?binding[_\s-]?mismatch)$/i,
  /invalid[_\s-]?api[_\s-]?key/i,
  /api[_\s-]?key[_\s-]?(?:is[_\s-]?)?(?:invalid|incorrect|expired|not[_\s-]?valid|missing|disabled|required)/i,
  /api[_\s-]?key[_\s-]?(?:is[_\s-]?)?(?:not[\s_-]?(?:found|exist)|deleted|revoked|rotated)/i,
  /(?:invalid|incorrect|expired)[_\s-]?(?:api[_\s-]?)?key$/i,
  /key[_\s-]?(?:无效|不正确|已过期|已失效)/,
]

export const isApiKeyInvalidText = (text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0
    ? API_KEY_INVALID_PATTERNS.some((pattern) => pattern.test(text))
    : false

export const PARAM_INVALID_PATTERNS: RegExp[] = [
  /^invalid_request_error$/i,
  /invalid[_\s-]?param(?:eter)?/i,
  /param(?:eter)?s?[_\s-]?(?:invalid|missing|required|error)/i,
  /missing[_\s-]?(?:required[_\s-]?)?param(?:eter)?/i,
  /参数(?:错误|不合法|缺失|无效)/,
]

export const isParamInvalidText = (text: string | undefined): boolean =>
  typeof text === 'string' && text.length > 0
    ? PARAM_INVALID_PATTERNS.some((pattern) => pattern.test(text))
    : false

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
  options?: { readonly include404ModelNotFound?: boolean },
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
  if (isContextLimitMessage(normalizedCode) || isContextLimitMessage(message)) {
    return 'context_length_exceeded'
  }
  if (isQuotaExhaustedText(normalizedCode) || isQuotaExhaustedText(message)) {
    return 'insufficient_quota'
  }
  const textScoped = status === undefined || (status >= 400 && status < 500)
  if (textScoped) {
    if (isContentFilterText(normalizedCode) || isContentFilterText(message)) {
      return 'content_filter'
    }
    const modelNotFoundAllowed = options?.include404ModelNotFound === false ? status !== 404 : true
    if (modelNotFoundAllowed && (isModelInvalidText(normalizedCode) || isModelInvalidText(message))) {
      return 'model_not_found'
    }
    if (isApiKeyInvalidText(normalizedCode)) {
      return 'invalid_api_key'
    }
    if (normalizedCode !== undefined && !/^invalid_request_error$/i.test(normalizedCode) && isParamInvalidText(normalizedCode)) {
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
  options?: { readonly include404ModelNotFound?: boolean },
): {
  readonly upstreamCode?: GatewayUpstreamCode
  readonly upstreamParam?: 'input' | 'image_url'
  readonly message?: string
} => {
  let envelope: unknown
  try {
    envelope = JSON.parse(raw)
  } catch {
    const fallbackCode = mapGatewayUpstreamSignal(status, undefined, raw, options)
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
  const upstreamCode = mapGatewayUpstreamSignal(status, rawCode, msg, options)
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
