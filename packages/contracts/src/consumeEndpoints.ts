/**
 * 消费/支付后端的**端点唯一真源**。
 *
 * ## 为什么这个文件存在
 *
 * 同一个后端（`api.nekoai.com.cn`）被两份网关各自描述了一遍：
 *   · `packages/billing/src/gateway/consumeGateway.ts`（JWT 鉴权）—— 路径是对的
 *   · `packages/billing/src/gateway/payGateway.ts`（模型 Key `sk-` 鉴权）—— 路径是过时的
 *   · `src/infrastructure/providers/consumeCommercialGateway.ts` —— 又抄了一份端点表
 *
 * 三份表各自演化，结果 payGateway 还在请求三条**线上已经 404** 的老路径：
 *   `GET /api/plans`、`GET /api/orders`、`GET /api/card/trail`
 * 表现为「套餐」屏永远空/报错，而「我的卡密」屏（走 consumeGateway）却是好的——
 * 同一批业务、两套路径，用户看到的是"有的页面能用有的不能"。
 *
 * ## 实测记录（2026-12-02，用真实账号登录后逐条核对）
 *
 *   带 JWT 请求（`Authorization: Bearer <access_token>`）：
 *     GET  /api/v1/payment/plans      → 200  { code:0, data: [] }            （路由存在，服务端暂无套餐）
 *     GET  /api/v1/payment/orders/my  → 200  { code:0, data: { items:[...] } }
 *     GET  /api/v1/redeem/history     → 200  { code:0, data: [ {code,value,status,...} ] }
 *     GET  /api/v1/user/profile       → 200  { code:0, data: { balance: 19.03248233, ... } }
 *     GET  /api/v1/pay-link           → 200  { ok:true, url:"https://..." }
 *   老的、已废弃（**全部 404**，不要再请求）：
 *     GET  /api/plans   /api/orders   /api/card/trail
 *
 * ## 金额单位（别猜，已核实）
 *
 * `data.balance = 19.03248233`、`data.total_recharged = 15.03`、卡密 `value = 1`
 * 且订单 `currency: "CNY"` —— **单位是元，不是分**。金额是浮点，展示保留两位小数即可，
 * **禁止**做 `/100` 换算（那会把 19 元显示成 0.19 元）。
 *
 * ## 边界
 * 只放字符串常量与纯函数，零 import（`packages/contracts` 必须零依赖）。
 */

/** 消费/支付后端的端点（唯一真源；两份网关都从这里取）。 */
export const CONSUME_PATHS = {
  /** API Key 管理（`GET` 列表）。 */
  keys: '/api/v1/keys',
  /** 单笔订单详情基址（拼 `/{id}`；未知 id 回正文 `{code:404}`，不是路由 404）。 */
  orderDetail: '/api/v1/payment/orders',
  /** 用量流水（`GET ?page=&page_size=`，逐条 `items[]`；只认下划线的 `page_size`）。 */
  usage: '/api/v1/usage',
  /** 用户资料与余额。`data.balance` 单位为**元**（浮点）。 */
  profile: '/api/v1/user/profile',
  /** 套餐列表。**服务端当前返回空数组**，界面应显示「暂无套餐」而不是报错。 */
  plans: '/api/v1/payment/plans',
  /** 我的订单（分页：`data.items[]` + `data.total/page/page_size/pages`）。 */
  myOrders: '/api/v1/payment/orders/my',
  /** 卡密兑换。请求体 `{ code }`；**必须带 JWT**。 */
  redeem: '/api/v1/redeem',
  /** 我的卡密记录（数组：`{code, type, value, status, used_at, expires_at, validity_days}`）。 */
  redeemHistory: '/api/v1/redeem/history',
  /** 公开设置（`GET`，免鉴权：注册开关 / 验证码开关等）。 */
  settingsPublic: '/api/v1/settings/public',
  /** 邀请返利。 */
  userAff: '/api/v1/user/aff',
  userAffBind: '/api/v1/user/aff/bind',
  userAffTransfer: '/api/v1/user/aff/transfer',
  /** 邮箱绑定。 */
  accountBindingsEmailSendCode: '/api/v1/user/account-bindings/email/send-code',
  accountBindingsEmail: '/api/v1/user/account-bindings/email',
  /** 第三方绑定基址（拼 `/{provider}`）。 */
  accountBindings: '/api/v1/user/account-bindings',
  /** 用户反馈提交（`POST`）。 */
  feedback: '/api/v1/feedback',
  /** 多模态附件内容寻址上传基址（`PUT /api/v1/attachments/cas/:sha256`）。 */
  attachmentsCas: '/api/v1/attachments/cas',
  /** 模型价格表公开接口（免鉴权 GET）。 */
  modelsPricing: '/api/v1/models/pricing',
  /** 收银台拉单（`GET`，响应 `{ ok:true, url }`）。0 自动重试。 */
  payLink: '/api/v1/pay-link',
} as const

/**
 * **已废弃的路径**：线上 404，保留这两个常量只是为了把"它们是死的"这件事记录在唯一的地方。
 *
 * 任何代码都不许再请求它们；新代码要用卡密记录请走 {@link CONSUME_PATHS.redeemHistory}。
 */
export const RETIRED_CONSUME_PATHS = {
  plans: '/api/plans',
  orders: '/api/orders',
  cardTrail: '/api/card/trail',
} as const

/**
 * 订单列表的分页查询串。
 *
 * 单独给一个构造器而不是让调用方拼模板串：分页参数名（`page` / `page_size`，snake_case）
 * 也是契约的一部分，实测与 `data.page_size` 回显一致。
 */
export const buildMyOrdersQuery = (page?: number, pageSize?: number): string => {
  const parts: string[] = []
  if (page !== undefined && Number.isFinite(page)) {
    parts.push(`page=${page}`)
  }
  if (pageSize !== undefined && Number.isFinite(pageSize)) {
    parts.push(`page_size=${pageSize}`)
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`
}

/** 金额单位的口径标记（供注释与用例引用，避免有人再猜"是分吗"）。 */
export const CONSUME_MONEY_UNIT = 'CNY_YUAN_FLOAT' as const

export type SignificantDecimalOptions = {
  /** >= 1 时保留的最多小数位数，默认 4。 */
  readonly maxFractionForGteOne?: number
  /** < 1 的正小数从首个非零数字起保留的有效数字位数，默认 3。 */
  readonly significantDigits?: number
  /** 允许的绝对最大小数位上限（防止极微浮点尾长失控），默认 12。 */
  readonly maxTotalFraction?: number
}

const parsePlainDecimal = (
  raw: string | number,
): { readonly negative: boolean; readonly whole: string; readonly fraction: string } | null => {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) { return null }
    const text = raw === 0 ? '0' : raw.toPrecision(12)
    return parsePlainDecimal(text)
  }
  const trimmed = raw.trim()
  const match = /^([+-])?(\d{1,30})(?:\.(\d{1,30}))?(?:e([+-]?\d{1,3}))?$/iu.exec(trimmed)
  if (!match) { return null }
  const negative = match[1] === '-'
  const intPart = match[2] ?? '0'
  const fracPart = match[3] ?? ''
  const exp = Number(match[4] ?? 0)
  const digits = intPart + fracPart
  const point = intPart.length + exp
  const whole =
    point <= 0
      ? '0'
      : digits.slice(0, point).padEnd(point, '0').replace(/^0+(?=\d)/u, '')
  const fraction =
    point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point)
  return { negative, whole: whole === '' ? '0' : whole, fraction }
}

const roundDigitsAt = (
  whole: string,
  fraction: string,
  keepFractionDigits: number,
): { readonly whole: string; readonly fraction: string } => {
  if (keepFractionDigits >= fraction.length) {
    return { whole, fraction }
  }
  const roundDigit = Number(fraction[keepFractionDigits] ?? '0')
  const kept = (whole + fraction.slice(0, keepFractionDigits)).split('').map(Number)
  if (roundDigit >= 5) {
    let carry = 1
    for (let i = kept.length - 1; i >= 0 && carry > 0; i -= 1) {
      const next = (kept[i] ?? 0) + carry
      kept[i] = next % 10
      carry = Math.floor(next / 10)
    }
    if (carry > 0) {
      kept.unshift(carry)
    }
  }
  const splitIdx = kept.length - keepFractionDigits
  const nextWhole = (splitIdx <= 0 ? '0' : kept.slice(0, splitIdx).join('')).replace(/^0+(?=\d)/u, '') || '0'
  const nextFraction = kept.slice(Math.max(0, splitIdx)).join('')
  return { whole: nextWhole, fraction: nextFraction }
}

/**
 * 消费/单轮消耗额度统一格式化：保留有效小数、去掉末尾无意义零、绝不出科学计数法。
 */
export const formatSignificantDecimal = (
  raw: string | number,
  options: SignificantDecimalOptions = {},
): string | null => {
  const parsed = parsePlainDecimal(raw)
  if (parsed === null) { return null }
  const maxFractionForGteOne = Math.max(0, options.maxFractionForGteOne ?? 4)
  const significantDigits = Math.max(1, options.significantDigits ?? 3)
  const maxTotalFraction = Math.max(maxFractionForGteOne, options.maxTotalFraction ?? 12)

  const { whole, fraction } = parsed
  if (/^0+$/u.test(whole) && /^0*$/u.test(fraction)) {
    return '0'
  }

  let keepDigits: number
  if (whole !== '0') {
    keepDigits = maxFractionForGteOne
  } else {
    const firstNonZero = fraction.search(/[1-9]/u)
    if (firstNonZero < 0) { return '0' }
    keepDigits = Math.min(maxTotalFraction, firstNonZero + significantDigits)
  }

  const rounded = roundDigitsAt(whole, fraction, keepDigits)
  const stripped = rounded.fraction.replace(/0+$/u, '')
  const body = stripped === '' ? rounded.whole : `${rounded.whole}.${stripped}`
  if (body === '0') { return '0' }
  return parsed.negative ? `-${body}` : body
}
