/**
 * 消费服务网关（W13-03）：`/api/v1/keys` / `/api/v1/orders` / `/api/v1/redeem` / `/api/v1/usage`。
 *
 * 为什么这个文件是**自包含**的：`consumeHttp.ts` 属于另一个并行工作包（W13-02），
 * 本包不能 import 它（也不许建它）。所以 HTTP 调用的那层薄封装（拼地址、带令牌、
 * 60 秒预算、错误分类）就地内联在本文件里 —— 少一层共享，就少一处「两边各改一半」的漂移。
 *
 * 四条纪律：
 *
 * 1. **传输只走注入的 `NetworkPort`**（`src/services/net/port.ts`）：本文件不认识
 *    fetch / XHR / Capacitor，也不认识 store。测试因此可以拿内存桩跑满所有分支。
 * 2. **60 秒超时**写死成 `CONSUME_TIMEOUT_MS` 并逐请求带上。超时语义是**结果未知**
 *    （可能已经入账），所以 `timeout` 分类为 `retryable: false` —— 直接重试会变成第二笔。
 * 3. **错误分类只有 8 档**，每档带 `retryable`。分类只看 HTTP 状态与 NetworkError.kind，
 *    **不看响应正文**：正文是不可信输入，塞进 message 就是把服务端返回的东西原样搬进日志。
 * 4. **绝不落卡密原文**：本文件没有任何日志调用；错误 message 只带端点名（`redeem` 等），
 *    不带请求体。兑换的幂等键由调用方按订单号生成（见 wallet 的 `redeemRequestIdOf`），
 *    这样同一次兑换的重试天然带回同一个 `requestId`。
 */
import { CONSUME_PATHS as WIRE } from '@jingluo/contracts/consumeEndpoints'
import { isNetworkError } from '../../services/net/port.js'
import type { NetworkPort, NetworkRequest } from '../../services/net/port.js'

/** 消费服务单次调用的预算（毫秒）。超时 = 结果未知，不是失败 */
export const CONSUME_TIMEOUT_MS = 60_000

/**
 * 端点表。**路径字面量的唯一真源是 `@jingluo/contracts/consumeEndpoints`**，这里只是按本网关的键名重排
 * （曾与 packages/billing 的两份网关各抄一份，漂移出 404 老路径）。每个路径都对着**真服务器**实测过：
 *
 *   · 我的订单列表 `GET /api/v1/payment/orders/my` → 200，`{code:0,data:{items[],total,page,page_size,pages}}`
 *   · 单笔订单     `GET /api/v1/payment/orders/{id}` → 路由存在（未知 id 回正文 `{code:404,"order not found"}`，
 *     而不是 `404 page not found`；后者才是「这条路由不存在」）
 *   · 用量流水     `GET /api/v1/usage?page=&page_size=` → 200，**逐条** `items[]`
 *
 * 旧的 `orders: '/api/v1/orders'` 实测**恒 404**（正文 `404 page not found`，是路由不存在）：
 * 那条路径从来没通过真数据，只有空态 fixture 走过它。
 * 分页参数名两边还不一样：用量只认 `page_size`（下划线；`pageSize` 被忽略、静默回落 20），
 * 订单两种都认 —— 各按各的实测结果发。
 */
export const CONSUME_PATHS = {
  keys: WIRE.keys,
  /** 我的订单列表（#101 根因②：App 之前打的 `/api/v1/orders` 是 404） */
  orders: WIRE.myOrders,
  /** 单笔订单详情的基址（拼 `/{id}`） */
  orderDetail: WIRE.orderDetail,
  /** 「我的卡密」的唯一数据源（JWT，consume 通道；客户端建单已按 #150 移除）。 */
  myOrders: WIRE.myOrders,
  redeem: WIRE.redeem,
  redeemHistory: WIRE.redeemHistory,
  usage: WIRE.usage,
} as const

/** 待兑现的订单状态（与订单域 `OrderStatus` 的口径一致，但本文件不 import 它：网关只认字符串） */
export const PENDING_REDEEM_ORDER_STATUS = 'paid'

export type ConsumeGatewayErrorKind =
  | 'unauthorized'
  | 'not-found'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'server'
  | 'rate-limited'
  | 'bad-response'

export type ConsumeGatewayError = {
  readonly kind: ConsumeGatewayErrorKind
  readonly message: string
  readonly status: number | null
  /** 是否值得原样重试。`timeout` 恒为 false（结果未知，要先查） */
  readonly retryable: boolean
}

export type ConsumeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ConsumeGatewayError }

/** 托管 Key 的读取结果。`secret` 只交给安全存储，**不进任何日志 / 诊断** */
export type ConsumeKeyView = {
  readonly secret: string
  /** 后 4 位（界面回显只允许这一截） */
  readonly tail: string
  readonly issuedAtMs: number | null
  /** `issued` = 本次新建；`existing` = 服务端已有、取回即生效 */
  readonly source: 'issued' | 'existing'
}

/** 卡密兑换状态（基准 `orders.ts:58-72` 的 `redeem_state` 四值） */
export type ConsumeRedeemState = 'issued' | 'redeemed' | 'void' | 'expired'

export type ConsumeOrderView = {
  readonly orderId: string
  readonly planId: string
  readonly status: string
  /** **到账额度**（元）：卡面值，来自 `amount`，不是实付 */
  readonly amountYuan: number
  /** **实付**（元）：来自 `pay_amount`；与 `amountYuan` 是两个字段，互不覆盖（缺失 = 0） */
  readonly payAmountYuan: number
  /** 服务端 `payment_type`；`legacy_cardpay` = 旧订单导入（缺失 = 空串） */
  readonly paymentType: string
  /**
   * 卡号，来自 `recharge_code`。**只有 `status=COMPLETED` 的订单才有**（基准 `orders.ts:52-56`）；
   * 非 COMPLETED / 缺失 / 空串一律 **`undefined`**（不是空串，也不是 null）——
   * 界面据此区分「这张单还没有卡号」与「卡号是空」。
   */
  readonly rechargeCode?: string
  /**
   * `redeem_state`。**键不存在 = `undefined`**（服务端没表态，界面沿用「有卡号就能兑」），
   * **键存在但值是 null = `null`**（服务端明确说不出来）。两者在基线上就是不同形态。
   */
  readonly redeemState?: ConsumeRedeemState | null
  /** `redeemable`：**只有 `true` 时才出现**（缺失 = 服务端不表态） */
  readonly redeemable?: boolean
  readonly createdAtMs: number | null
  readonly updatedAtMs: number | null
}

export type ConsumeOrderPage = {
  readonly items: readonly ConsumeOrderView[]
  readonly page: number
  readonly pageSize: number
  readonly total: number | null
  readonly hasMore: boolean
}

/**
 * 一条用量流水（`GET /api/v1/usage` 的 `items[]` 里的一条）。
 *
 * 真响应（实测 2026-12-01）长这样，**没有**任何聚合字段，也没有 `points`：
 * `{ id: 2073319, model: "deepseek-v4.1-flash", input_tokens: 977, output_tokens: 56,
 *    actual_cost: 0.00025221, total_cost: 0.00018015, request_id: "client:…",
 *    created_at: "2026-12-01T00:44:27.005138+08:00", … }`
 *
 * 所以「这一条消耗多少」只能从计费字段取（`actual_cost` 优先：它已含 `rate_multiplier`）。
 * 本层**不做任何换算**（不乘 100、不除汇率）：数值原样交给上层，单位口径由上层定。
 */
export type ConsumeUsageRecordView = {
  readonly id: string
  readonly atMs: number | null
  /** 消耗记负数（服务端给的是正的成本，这里是「账本方向」） */
  readonly pointsDelta: number
  /** 模型名（界面拿它当行的名字；服务端没给就是空串，不编） */
  readonly model: string
  readonly requestId: string | null
}

export type ConsumeUsageView = {
  /** 本页合计（各条 `pointsDelta` 的绝对值之和；没有任何条目时为 0） */
  readonly points: number
  readonly requests: number | null
  readonly periodStartMs: number | null
  readonly periodEndMs: number | null
  /** **逐条**流水。真接口就是逐条，不是周期聚合 —— 压成一行是 #101 的根因① */
  readonly records: readonly ConsumeUsageRecordView[]
  readonly total: number | null
  readonly page: number
  readonly pages: number
}

export type ConsumeRedeemResult = {
  /** 服务端是否受理（2xx） */
  readonly accepted: boolean
  /** 202 处理中且历史里还没查到结果 = true：**不是失败，也不是已到账** */
  readonly pending: boolean
  readonly points: number | null
  readonly requestId: string
  /** 202 时是否去核对了历史 */
  readonly reconciled: boolean
  /** 历史里是否查到了这一笔 */
  readonly historyFound: boolean
}

export type ConsumeOrderQuery = {
  readonly status?: string | null
  readonly page?: number
  readonly pageSize?: number
}

export interface ConsumeCommercialGateway {
  /** 领取托管 Key（`POST /api/v1/keys`） */
  claimManagedKey(): Promise<ConsumeResult<ConsumeKeyView>>
  /** 查询已有托管 Key（`GET /api/v1/keys`）；服务端没有时返回 `not-found` */
  fetchManagedKey(): Promise<ConsumeResult<ConsumeKeyView>>
  /**
   * 读单。
   *
   * **不建单（#150 / 基准 #331 之后）**：本网关不提供 `POST /api/v1/orders`。
   * 基准侧订单由服务端 / 小铺侧创建，客户端只读订单（`orders/my`）并打开服务端给的付款链接。
   * 服务端也不存在 `POST /api/v1/orders`，客户端构造建单请求属于多出来的业务逻辑。
   */
  fetchOrder(orderId: string): Promise<ConsumeResult<ConsumeOrderView>>
  /** 订单列表：分页 + 状态筛选（`GET /api/v1/payment/orders/my?status=paid&page=1&pageSize=20`） */
  listOrders(query?: ConsumeOrderQuery): Promise<ConsumeResult<ConsumeOrderPage>>
  /** 付款回来要用的那一笔：最新一条待兑现订单；没有就 `{ ok: true, value: null }` */
  fetchLatestPendingOrder(): Promise<ConsumeResult<ConsumeOrderView | null>>
  /** 兑换；服务端 202 时会去核对历史（`/api/v1/redeem/history`）再下结论 */
  redeem(input: {
    readonly cardNo: string
    readonly requestId: string
    readonly orderId?: string | null
  }): Promise<ConsumeResult<ConsumeRedeemResult>>
  /**
   * 用量流水（`GET /api/v1/usage?page=1&page_size=50`）—— **逐条**，带分页。
   * 参数名注意：这一族只认下划线的 `page_size`（实测 `pageSize` 被忽略、回落 20）。
   */
  fetchUsage(query?: ConsumeOrderQuery): Promise<ConsumeResult<ConsumeUsageView>>
}

export type ConsumeGatewayDeps = {
  readonly network: NetworkPort
  /** 消费服务 baseUrl（推理地址从这里**同源派生**，不另配一份） */
  readonly baseUrl: string
  /** 登录态访问令牌；返回 null / 空白表示未登录 —— 那就不发请求，直接 `unauthorized` */
  readonly accessToken: () => string | null
}

// ───────────────────────────── 内联的 HTTP 薄封装 ─────────────────────────────

const err = (
  kind: ConsumeGatewayErrorKind,
  message: string,
  status: number | null,
  retryable: boolean
): ConsumeGatewayError => ({ kind, message, status, retryable })

/**
 * 错误分类。**只用状态码与 NetworkError.kind**，绝不把 `bodyText` 拼进 message：
 * 那是服务端返回的不可信正文（可能回显卡密 / 令牌）。
 */
const classify = (error: unknown, endpoint: string): ConsumeGatewayError => {
  if (!isNetworkError(error)) {
    return err('network', `${endpoint} 调用失败`, null, true)
  }
  switch (error.kind) {
    case 'http-status': {
      const status = typeof error.status === 'number' ? error.status : null
      if (status === 401 || status === 403) {
        return err('unauthorized', `${endpoint} 未授权`, status, false)
      }
      if (status === 404) {
        return err('not-found', `${endpoint} 不存在`, status, false)
      }
      if (status === 429) {
        return err('rate-limited', `${endpoint} 被限流`, status, true)
      }
      if (status !== null && status >= 500) {
        return err('server', `${endpoint} 服务端错误`, status, true)
      }
      return err('bad-response', `${endpoint} 请求被拒绝`, status, false)
    }
    case 'timeout':
      return err('timeout', `${endpoint} 超过 ${CONSUME_TIMEOUT_MS}ms 未返回，结果未知`, null, false)
    case 'aborted':
      return err('aborted', `${endpoint} 已取消`, null, false)
    case 'protocol':
      return err('bad-response', `${endpoint} 响应不是约定格式`, null, false)
    default:
      return err('network', `${endpoint} 网络失败`, null, true)
  }
}

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '')

const joinUrl = (baseUrl: string, path: string, query?: Readonly<Record<string, string>>): string => {
  const base = trimTrailingSlash(baseUrl.trim())
  const withPath = `${base}${path.startsWith('/') ? path : `/${path}`}`
  if (query === undefined) {
    return withPath
  }
  const parts: string[] = []
  for (const [key, value] of Object.entries(query)) {
    if (value === '') {
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  }
  return parts.length === 0 ? withPath : `${withPath}?${parts.join('&')}`
}

type JsonCall = { readonly status: number; readonly data: unknown }

type RequestInit_ = {
  readonly method?: 'GET' | 'POST'
  readonly body?: unknown
}

const requestJson = async (
  deps: ConsumeGatewayDeps,
  endpoint: string,
  path: string,
  init: RequestInit_ = {},
  query?: Readonly<Record<string, string>>
): Promise<ConsumeResult<JsonCall>> => {
  const token = deps.accessToken()
  if (token === null || token.trim() === '') {
    return { ok: false, error: err('unauthorized', `未登录，未发起 ${endpoint} 请求`, null, false) }
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token.trim()}`,
  }
  const request: NetworkRequest = {
    url: joinUrl(deps.baseUrl, path, query),
    method: init.method ?? 'GET',
    headers,
    timeoutMs: CONSUME_TIMEOUT_MS,
  }
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    request.body = JSON.stringify(init.body)
  }
  try {
    const response = await deps.network.fetchJson(request)
    return { ok: true, value: { status: response.status, data: response.data } }
  } catch (error) {
    return { ok: false, error: classify(error, endpoint) }
  }
}

// ───────────────────────────── 响应归一化 ─────────────────────────────

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const pickString = (record: Record<string, unknown> | null, keys: readonly string[]): string | null => {
  if (record === null) {
    return null
  }
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return null
}

/**
 * 标识符（订单号 / 流水号）：**数字也认**。
 *
 * #101 根因③：`pickString(['orderId','order_id','id'])` 只收字符串，而真订单的 `id` 是数字
 * `-15601`（流水是 `2073319`）—— 整行被当成「认不出」丢掉，列表永远是空的。
 * 数字 id 一律 `String()`（负数照原样保留：那是真实的订单号，不是错误码）。
 */
const pickIdString = (record: Record<string, unknown> | null, keys: readonly string[]): string | null => {
  if (record === null) {
    return null
  }
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  }
  return null
}

const pickNumber = (record: Record<string, unknown> | null, keys: readonly string[]): number | null => {
  if (record === null) {
    return null
  }
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number.parseFloat(value)
      if (Number.isFinite(parsed)) {
        return parsed
      }
    }
  }
  return null
}

/**
 * 时间戳：数字（秒 / 毫秒）与 ISO 串都认。
 *
 * 只走 `pickNumber` 会出事：**ISO 串会被 `parseFloat` 截成 2026**（`"2026-12-01T00:44:27…"` → `2026`），
 * 抬到毫秒就是 1970 —— 历史消费页的「按天分组」会全部塌成同一天。真响应的 `created_at`
 * 就是 ISO 串（`2026-12-01T00:44:27.005138+08:00`），所以这里必须先认字符串形态的时间。
 */
const pickTimestamp = (record: Record<string, unknown> | null, keys: readonly string[]): number | null => {
  if (record === null) {
    return null
  }
  /** 秒级时间戳（10 位）统一抬到毫秒：服务端两种都出现过，别让它显示成 1970 */
  const toMillis = (value: number): number => (value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value))
  for (const key of keys) {
    const raw = record[key]
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return toMillis(raw)
    }
    if (typeof raw !== 'string') {
      continue
    }
    const text = raw.trim()
    if (text === '') {
      continue
    }
    // 纯数字串（含小数、负号）先按时间戳读；其余交给 Date.parse（ISO / `YYYY-MM-DD HH:mm:ss`）
    if (/^-?\d+(?:\.\d+)?$/.test(text)) {
      const parsed = Number.parseFloat(text)
      if (Number.isFinite(parsed)) {
        return toMillis(parsed)
      }
      continue
    }
    const asDate = Date.parse(text)
    if (Number.isFinite(asDate)) {
      return Math.round(asDate)
    }
  }
  return null
}

const pickList = (value: unknown): readonly unknown[] | null => (Array.isArray(value) ? value : null)

/** 金额：优先按「元」的字段，其次按「分」的字段换算。**单位假设写在名字上**，不靠猜 */
const pickAmountYuan = (record: Record<string, unknown> | null): number | null => {
  const yuan = pickNumber(record, ['amountYuan', 'amount_yuan', 'amount', 'price'])
  if (yuan !== null) {
    return yuan
  }
  const fen = pickNumber(record, ['amountFen', 'amount_fen', 'total_fee', 'totalFee'])
  return fen === null ? null : fen / 100
}

const badResponse = <T>(endpoint: string, detail: string): ConsumeResult<T> => ({
  ok: false,
  error: err('bad-response', `${endpoint} 响应缺字段：${detail}`, null, false),
})

/**
 * 服务端响应信封解包（服务端实测形态：扁平 `{ code, message, data }`）。
 *
 * 三种形态都要兼容：
 *   1. `{ code: 0, message: 'success', data: {...} }` → 取 `data`（`/api/v1/keys` 的真实返回）；
 *   2. 顶层直出（现有单测 fixture：`{ key }` / `{ items }`）→ 原样返回；
 *   3. `{ code: <非 0>, message: '...' }` → 业务错误。
 *
 * `message` **不进错误文案**：那是服务端返回的不可信正文（可能回显卡密 / 令牌），
 * 只把数字 `code` 记进 message，便于排查又不夹带正文。
 */
type UnwrappedPayload =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: ConsumeGatewayError }

const unwrapEnvelope = (data: unknown, endpoint: string): UnwrappedPayload => {
  const record = asRecord(data)
  const code = record === null ? null : record['code']
  if (record === null || typeof code !== 'number' || !Number.isFinite(code)) {
    return { ok: true, value: data }
  }
  if (code !== 0) {
    return {
      ok: false,
      error: err('bad-response', `${endpoint} 业务错误（code=${Math.round(code)}）`, null, false),
    }
  }
  // `code === 0` 但没有 `data` 字段：把整个对象当载荷（扁平形态兼容）
  return { ok: true, value: 'data' in record ? record['data'] : record }
}

/**
 * 信封解包的**只读**口子：给「自己不做归一化、只要载荷」的调用方用
 * （目前只有钱包适配器读 `/api/v1/user/profile` 的余额）。
 *
 * 真响应是 `{code:0,message:"success",data:{balance:5.99335291,…}}` —— 余额在 `data` 里，
 * **不在顶层**。直接拿顶层对象找 `balance` 会永远找不到，于是「读不到」被当成「0」，
 * 这就是 #122 的 `0 额度`：不是解成了 0，是根本没解出来、再被 `?? 0` 兜成了 0。
 *
 * 业务错误（`code !== 0`）与「没有 code 字段」都按「拿不到载荷」回 `null`，
 * 由调用方如实报错 —— 不在这里编一个空对象出来。
 */
export const unwrapConsumePayload = (data: unknown, endpoint = 'payload'): unknown | null => {
  const unwrapped = unwrapEnvelope(data, endpoint)
  return unwrapped.ok ? unwrapped.value : null
}

/** 单条 Key 条目的字段提取（信封解包之后调用） */const keyViewOf = (entry: Record<string, unknown>, source: 'issued' | 'existing'): ConsumeResult<ConsumeKeyView> => {
  const secret = pickString(entry, ['key', 'secret', 'apiKey', 'api_key'])
  if (secret === null) {
    return badResponse<ConsumeKeyView>('keys', 'key')
  }
  const declaredTail = pickString(entry, ['tail', 'keyTail', 'key_tail'])
  const tail = declaredTail === null ? secret.slice(-4) : declaredTail.slice(-4)
  return {
    ok: true,
    value: {
      secret,
      tail,
      issuedAtMs: pickTimestamp(entry, ['issuedAtMs', 'issued_at_ms', 'issuedAt', 'createdAtMs', 'created_at']),
      source,
    },
  }
}

/** 「服务端还没有可用 Key」= `not-found`（不是响应损坏）：调用方据此去领取新建 */
const keyNotFound = (): ConsumeResult<ConsumeKeyView> => ({
  ok: false,
  error: err('not-found', 'keys 服务端没有可用的托管 Key', null, false),
})

/**
 * 归一化托管 Key。
 *
 * 服务端 `GET /api/v1/keys` 的真实形态是 `{ code: 0, data: { items: [...] } }` ——
 * Key 在 `data.items[]` 里，**不在顶层**；同时保留对「顶层直接有 key」的兼容（单测 fixture）。
 * 列表里优先取 `status === 'active'` 的第一条，没有 active 就取第一条；
 * 列表为空或拿不到任何条目 = 还没领过，返回 `not-found`（接口注释一直这么承诺）。
 */
const normalizeKey = (data: unknown, source: 'issued' | 'existing'): ConsumeResult<ConsumeKeyView> => {
  const unwrapped = unwrapEnvelope(data, 'keys')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record['items'])

  if (list !== null) {
    const entries: Record<string, unknown>[] = []
    for (const item of list) {
      const entry = asRecord(item)
      if (entry !== null) {
        entries.push(entry)
      }
    }
    if (entries.length === 0) {
      return keyNotFound()
    }
    const active = entries.find((entry) => pickString(entry, ['status', 'state']) === 'active')
    return keyViewOf(active ?? entries[0], source)
  }

  if (record === null || pickString(record, ['key', 'secret', 'apiKey', 'api_key']) === null) {
    return keyNotFound()
  }
  return keyViewOf(record, source)
}

/**
 * 服务端订单状态 → 本仓 `OrderStatus`（`src/features/purchases/types.ts` 那 6 个值）。
 *
 * 真响应给的是**大写**状态（实测那条卡密单：`status:"COMPLETED"`、`payment_type:"redeem_code"`），
 * 而界面侧 `orderStatusKeyOf` 只认小写那 6 个词；不做这一步映射，真订单上屏会全是「未知」。
 * 认不出的状态原样转小写往下传（交给上层显示「未知」，**绝不猜成功**）。
 */
const ORDER_STATUS_BY_SERVER: Readonly<Record<string, string>> = {
  completed: 'fulfilled',
  fulfilled: 'fulfilled',
  paid: 'paid',
  pending: 'paying',
  processing: 'paying',
  paying: 'paying',
  created: 'created',
  expired: 'expired',
  closed: 'expired',
  failed: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
}

const normalizeOrderStatus = (raw: string | null): string => {
  if (raw === null) {
    return 'unknown'
  }
  const key = raw.trim().toLowerCase()
  return ORDER_STATUS_BY_SERVER[key] ?? key
}

const normalizeOrder = (data: unknown): ConsumeOrderView | null => {
  // 同一份信封口径：`{ code, data }` 与顶层直出都能认；业务错误当作「拿不到条目」
  const unwrapped = unwrapEnvelope(data, 'orders')
  const record = unwrapped.ok ? asRecord(unwrapped.value) : null
  // 基准 `payment/orders/my` 的订单号字段是 **`out_trade_no`**（`orders.ts:44-56` 的去重键），
  // 优先它；同时 #101 根因③ 的真订单 `id` 是数字（`-15601`），必须走数字安全的 `pickIdString`
  const orderId = pickIdString(record, ['out_trade_no', 'outTradeNo', 'order_id', 'orderId', 'id'])
  if (orderId === null) {
    return null
  }
  const status = pickString(record, ['status', 'state']) ?? 'unknown'
  // 卡号：只有 COMPLETED 才认；缺失 / 空串 → undefined（**不给空串**）
  const rawCode = pickString(record, ['rechargeCode', 'recharge_code'])
  const rechargeCode =
    status.trim().toUpperCase() === 'COMPLETED' && rawCode !== null && rawCode.trim() !== ''
      ? rawCode.trim()
      : undefined
  // `redeem_state`：键在不在比值是多少更重要 —— 不存在 = 服务端没表态（不写这个键）
  const hasRedeemState = record !== null && ('redeemState' in record || 'redeem_state' in record)
  const rawRedeemState = pickString(record, ['redeemState', 'redeem_state'])
  const redeemState: ConsumeRedeemState | null | undefined = hasRedeemState
    ? rawRedeemState === null
      ? null
      : isConsumeRedeemState(rawRedeemState)
        ? rawRedeemState
        : undefined
    : undefined
  // `redeemable`：只有 true 才写这个键（false / 缺失都不写，与基准一致）
  const redeemable = record !== null && (record.redeemable === true || record.redeemable === 'true') ? true : undefined
  return {
    orderId,
    planId: pickString(record, ['planId', 'plan_id']) ?? '',
    status: normalizeOrderStatus(status),
    amountYuan: pickAmountYuan(record) ?? 0,
    payAmountYuan: pickNumber(record, ['payAmount', 'pay_amount', 'payAmountYuan', 'pay_amount_yuan']) ?? 0,
    paymentType: pickString(record, ['paymentType', 'payment_type']) ?? '',
    ...(rechargeCode === undefined ? {} : { rechargeCode }),
    ...(hasRedeemState ? { redeemState } : {}),
    ...(redeemable === undefined ? {} : { redeemable }),
    createdAtMs: pickTimestamp(record, ['createdAtMs', 'created_at_ms', 'createdAt', 'created_at']),
    updatedAtMs: pickTimestamp(record, ['updatedAtMs', 'updated_at_ms', 'updatedAt', 'updated_at', 'paidAt', 'paid_at']),
  }
}

const isConsumeRedeemState = (value: string): value is ConsumeRedeemState =>
  value === 'issued' || value === 'redeemed' || value === 'void' || value === 'expired'

const normalizeOrderPage = (
  data: unknown,
  query: Required<Pick<ConsumeOrderQuery, 'page' | 'pageSize'>>
): ConsumeResult<ConsumeOrderPage> => {
  const unwrapped = unwrapEnvelope(data, 'orders')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record.items) ?? pickList(record === null ? null : record.list) ?? pickList(record === null ? null : record.orders) ?? pickList(record === null ? null : record.data)
  if (list === null) {
    return badResponse<ConsumeOrderPage>('orders', 'items')
  }
  const items: ConsumeOrderView[] = []
  for (const entry of list) {
    const order = normalizeOrder(entry)
    if (order !== null) {
      items.push(order)
    }
  }
  const total = pickNumber(record, ['total', 'count', 'totalCount'])
  const page = pickNumber(record, ['page', 'current']) ?? query.page
  const pageSize = pickNumber(record, ['pageSize', 'page_size', 'size', 'limit']) ?? query.pageSize
  return {
    ok: true,
    value: {
      items,
      page: Math.round(page),
      pageSize: Math.round(pageSize),
      total: total === null ? null : Math.round(total),
      hasMore: total === null ? items.length >= pageSize : Math.round(page) * Math.round(pageSize) < Math.round(total),
    },
  }
}

/**
 * 归一化用量流水。
 *
 * **#101 根因①**：这里原来只在**顶层**找 `points / usedPoints / used`，而真响应
 * （实测 2026-12-01）顶层只有 `items / total / page / page_size / pages` ——
 * 于是一有真数据就 `badResponse('usage','points')`，历史消费页永远只能显示空态。
 * 真响应是**逐条流水**，所以这里按 `items[]` 一条一条解析：
 *
 * ```json
 * {"items":[{"id":2073319,"model":"deepseek-v4.1-flash","input_tokens":977,"output_tokens":56,
 *            "actual_cost":0.00025221,"request_id":"client:…","created_at":"2026-12-01T00:44:27.005138+08:00"}],
 *  "total":32,"page":1,"page_size":50,"pages":1}
 * ```
 *
 * 字段映射（**不做任何单位换算**，数值原样往上交）：
 *   · `id` → `id`（数字也收，负数照原样）
 *   · `created_at` → `atMs`（ISO 串；认不出给 `null`，由上层决定怎么显示）
 *   · `actual_cost`（含 `rate_multiplier`，是真正扣掉的钱/额度）→ `pointsDelta`（记负数）
 *     `total_cost` / `cost` / `amount` 只作为兜底
 *   · `model` → `model`（界面拿它当行的名字）
 *
 * 顶层单值聚合形态（旧契约 `{points, requests, periodStart, periodEnd}`）仍然认：
 * 那种响应没有逐条明细，`records` 就如实给空数组 —— 不拿聚合值编一行假流水。
 */
const normalizeUsage = (data: unknown): ConsumeResult<ConsumeUsageView> => {
  const unwrapped = unwrapEnvelope(data, 'usage')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list =
    pickList(payload) ??
    pickList(record === null ? null : record['items']) ??
    pickList(record === null ? null : record['list']) ??
    pickList(record === null ? null : record['records'])

  if (list === null) {
    const points = pickNumber(record, ['points', 'usedPoints', 'used_points', 'used'])
    if (points === null) {
      return badResponse<ConsumeUsageView>('usage', 'items')
    }
    return {
      ok: true,
      value: {
        points,
        requests: pickNumber(record, ['requests', 'requestCount', 'request_count']),
        periodStartMs: pickTimestamp(record, ['periodStartMs', 'period_start', 'since']),
        periodEndMs: pickTimestamp(record, ['periodEndMs', 'period_end', 'until']),
        records: [],
        total: null,
        page: 1,
        pages: 0,
      },
    }
  }

  const records: ConsumeUsageRecordView[] = []
  let spent = 0
  list.forEach((item, index) => {
    const entry = asRecord(item)
    if (entry === null) {
      return
    }
    const cost = pickNumber(entry, ['actual_cost', 'actualCost', 'total_cost', 'totalCost', 'cost', 'amount'])
    // 账本方向：消耗记负。成本缺失就是 0（不猜、不编一个金额出来）
    const pointsDelta = cost === null ? 0 : -Math.abs(cost)
    spent += Math.abs(pointsDelta)
    records.push({
      id: pickIdString(entry, ['id', 'log_id', 'usage_id', 'request_id', 'requestId']) ?? `${index}`,
      atMs: pickTimestamp(entry, ['createdAtMs', 'created_at_ms', 'created_at', 'createdAt', 'date', 'time']),
      pointsDelta,
      model: pickString(entry, ['model', 'model_name', 'channel_name']) ?? '',
      requestId: pickString(entry, ['request_id', 'requestId']),
    })
  })

  const total = pickNumber(record, ['total', 'count', 'totalCount'])
  const page = pickNumber(record, ['page', 'current']) ?? 1
  const pages = pickNumber(record, ['pages', 'total_pages', 'totalPages']) ?? 0
  return {
    ok: true,
    value: {
      points: spent,
      requests: records.length,
      periodStartMs: null,
      periodEndMs: null,
      records,
      total: total === null ? null : Math.round(total),
      page: Math.round(page),
      pages: Math.round(pages),
    },
  }
}

const normalizeHistory = (
  data: unknown
): { readonly found: boolean; readonly points: number | null; readonly orderId: string | null } => {
  const unwrapped = unwrapEnvelope(data, 'redeem-history')
  if (!unwrapped.ok) {
    // 业务错误 = 查不到这一笔：保守落「未到账」，交给 `pending` 语义（绝不当成已到账）
    return { found: false, points: null, orderId: null }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record.items) ?? pickList(record === null ? null : record.records) ?? pickList(record === null ? null : record.history)
  const first = list !== null && list.length > 0 ? list[0] : record
  const entry = asRecord(first)
  if (entry === null) {
    return { found: false, points: null, orderId: null }
  }
  const points = pickNumber(entry, ['points', 'creditPoints', 'credit_points', 'amount'])
  const orderId = pickString(entry, ['orderId', 'order_id'])
  const status = pickString(entry, ['status', 'state'])
  const found =
    points !== null ||
    orderId !== null ||
    status === 'credited' ||
    status === 'fulfilled' ||
    status === 'succeeded'
  return { found, points, orderId }
}

// ───────────────────────────── 工厂 ─────────────────────────────

/**
 * 新建托管 Key 的请求体（`POST /api/v1/keys`）**必须带 `name`**：
 * 服务端 `CreateAPIKeyRequest.Name` 是 required，传 `{}` 会被 400 拒掉
 * （实测：`Field validation for 'Name' failed on the 'required' tag`）。
 * 带随机后缀是避免服务端按名字重名；不引入依赖，用 `Date.now()` + `Math.random()`。
 */
const managedKeyName = (): string => {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 10)}`
  return suffix === '' ? 'jingluo-mobile' : `jingluo-mobile-${suffix}`
}

export const createConsumeCommercialGateway = (deps: ConsumeGatewayDeps): ConsumeCommercialGateway => {
  const fetchHistory = async (
    requestId: string
  ): Promise<ConsumeResult<{ readonly found: boolean; readonly points: number | null; readonly orderId: string | null }>> => {
    const call = await requestJson(deps, 'redeem-history', CONSUME_PATHS.redeemHistory, {}, { requestId })
    if (!call.ok) {
      return call
    }
    return { ok: true, value: normalizeHistory(call.value.data) }
  }

  const listOrders = async (query: ConsumeOrderQuery = {}): Promise<ConsumeResult<ConsumeOrderPage>> => {
    const page = query.page !== undefined && query.page > 0 ? Math.floor(query.page) : 1
    const pageSize =
      query.pageSize !== undefined && query.pageSize > 0 ? Math.min(Math.floor(query.pageSize), 100) : 20
    // 参数名照基准（`?page=&page_size=`）：不是 pageSize，也不是 size
    const params: Record<string, string> = { page: String(page), page_size: String(pageSize) }
    const call = await requestJson(deps, 'orders', CONSUME_PATHS.myOrders, {}, params)
    if (!call.ok) {
      return call
    }
    const pageResult = normalizeOrderPage(call.value.data, { page, pageSize })
    if (!pageResult.ok) {
      return pageResult
    }
    // `payment/orders/my` 不吃 status 参数（基准也没传）：筛选在本地做，保持 `fetchLatestPendingOrder` 的语义
    const wanted = typeof query.status === 'string' && query.status.trim() !== '' ? query.status.trim().toLowerCase() : null
    if (wanted === null) {
      return pageResult
    }
    const items = pageResult.value.items.filter((item) => item.status.trim().toLowerCase() === wanted)
    return { ok: true, value: { ...pageResult.value, items } }
  }

  return {
    async claimManagedKey() {
      const call = await requestJson(deps, 'keys', CONSUME_PATHS.keys, {
        method: 'POST',
        body: { name: managedKeyName() },
      })
      if (!call.ok) {
        return call
      }
      return normalizeKey(call.value.data, 'issued')
    },

    async fetchManagedKey() {
      const call = await requestJson(deps, 'keys', CONSUME_PATHS.keys)
      if (!call.ok) {
        return call
      }
      return normalizeKey(call.value.data, 'existing')
    },

    async fetchOrder(orderId) {
      const call = await requestJson(
        deps,
        'orders',
        `${CONSUME_PATHS.orderDetail}/${encodeURIComponent(orderId)}`
      )
      if (!call.ok) {
        return call
      }
      const order = normalizeOrder(call.value.data)
      return order === null ? badResponse<ConsumeOrderView>('orders', 'orderId') : { ok: true, value: order }
    },

    listOrders,

    async fetchLatestPendingOrder() {
      const page = await listOrders({ status: PENDING_REDEEM_ORDER_STATUS, page: 1, pageSize: 1 })
      if (!page.ok) {
        return page
      }
      const first = page.value.items.length > 0 ? page.value.items[0] : null
      return { ok: true, value: first === null ? null : first }
    },

    async redeem(input) {
      const body: Record<string, unknown> = {
        cardNo: input.cardNo.trim(),
        requestId: input.requestId,
      }
      if (typeof input.orderId === 'string' && input.orderId.trim() !== '') {
        body.orderId = input.orderId.trim()
      }
      const call = await requestJson(deps, 'redeem', CONSUME_PATHS.redeem, { method: 'POST', body })
      if (!call.ok) {
        return call
      }

      const record = asRecord(call.value.data)
      const points = pickNumber(record, ['points', 'creditPoints', 'credit_points'])
      const accepted = call.value.status !== 202
      if (accepted) {
        return {
          ok: true,
          value: {
            accepted: true,
            pending: false,
            points,
            requestId: input.requestId,
            reconciled: false,
            historyFound: false,
          },
        }
      }

      // 202：处理中。**不重试**，先核对历史再下结论 —— 重试会把同一笔兑换打成两笔
      const history = await fetchHistory(input.requestId)
      const found = history.ok ? history.value : { found: false, points: null, orderId: null }
      return {
        ok: true,
        value: {
          accepted: true,
          pending: !found.found,
          points: found.points,
          requestId: input.requestId,
          reconciled: true,
          historyFound: found.found,
        },
      }
    },

    async fetchUsage(query = {}) {
      const page = query.page !== undefined && query.page > 0 ? Math.floor(query.page) : 1
      const pageSize =
        query.pageSize !== undefined && query.pageSize > 0 ? Math.min(Math.floor(query.pageSize), 100) : 20
      // 这一族**只认下划线的 `page_size`**（实测 `pageSize` 被静默忽略、回落 20 条）
      const call = await requestJson(deps, 'usage', CONSUME_PATHS.usage, {}, {
        page: String(page),
        page_size: String(pageSize),
      })
      if (!call.ok) {
        return call
      }
      return normalizeUsage(call.value.data)
    },
  }
}

/** 推理地址**同源派生**：内置服务的 baseUrl 与消费服务同一主机 + 同一前缀，不另配一份 */
export const deriveInferenceBaseUrl = (consumeBaseUrl: string): string => {
  const base = trimTrailingSlash(consumeBaseUrl.trim())
  return base === '' ? '' : `${base}/v1`
}
