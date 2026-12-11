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
