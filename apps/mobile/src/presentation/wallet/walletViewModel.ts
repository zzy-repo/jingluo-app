/**
 * 钱包屏的 ViewModel：一个 reducer + 一组选择器，纯函数、纯数据。
 *
 * 严格遵循 `@jingluo/billing` 契约（S4 / S6 / S7 / S8）：
 *   1. **余额口径为 USD**：`balanceUsd: number | null`（来自 `BalanceProjection.amountUsd`），
 *      `null` 渲染为 `—`（绝不以 `$0.00` 冒充「读不到」）；订单金额来自支付侧（元 / CNY）。
 *   2. **零自动兑换**：切回前台或打开钱包仅刷新订单与余额，不触发任何自动兑换或前端金额捏造。
 *   3. **卡密零明文入状态**：只存脱敏尾号（`maskCardTail4`），原始卡密绝不进入 ViewModel。
 *   4. **错误严格走 `i18nKey`**：绝不直接渲染后端英文原文 `message`。
 */
import { formatMoneyValue } from '../../../../../src/utils/money.js'
import { formatSignificantDecimal } from '@jingluo/contracts/consumeEndpoints'
import { maskCardTail4, type CheckoutReturnPlan } from '@jingluo/billing'

// ───────────────────────────── 金额 ─────────────────────────────

/** 订单币种符号（支付侧 apia 订单金额为人民币元） — 全仓唯一的金额符号，余额与订单都走 `¥` */
export const CURRENCY_SYMBOL = '¥'

/**
 * 金额格式化：**元、两位小数、千分位**（#129 口径，走 `src/utils/money.ts` 唯一出口）。
 */
export const formatYuan = (amountYuan: number): string => formatMoneyValue(amountYuan)

/** 带币种符号的订单金额：`¥1,234.60` */
export const formatYuanWithSymbol = (amountYuan: number): string => `${CURRENCY_SYMBOL}${formatYuan(amountYuan)}`

/**
 * 金额数值格式化：**两位小数、千分位**，**不带币种符号**。
 *
 * 历史名 `formatUsd` 沿用（`Usd` 只表示「数值来自消费侧 `balance` 字段」）；余额与订单一律按
 * `¥` 呈现（见 `formatBalanceYuanWithSymbol`），全仓不再有 `$` 口径的金额。
 */
export const formatUsd = (amountUsd: number): string => {
  // 钱包-09：以前是「先 `Math.round(x*100)/100` 再 `toFixed`」，`.005` 边界会少一分
  //（`1.005 → 1.00`）。金额格式化的唯一出口是 `src/utils/money.ts`，这里直接复用，
  // 不再维护第二份四舍五入实现。
  if (!Number.isFinite(amountUsd)) {
    return UNKNOWN_AMOUNT_TEXT
  }
  return formatMoneyValue(amountUsd)
}

/** 余额格式化：元、两位小数、千分位：`¥12.50`；读不到（NaN/Infinity）时是 `—`，绝不 `¥0.00` */
export const formatBalanceYuanWithSymbol = (amount: number): string =>
  Number.isFinite(amount) ? `${CURRENCY_SYMBOL}${formatUsd(amount)}` : UNKNOWN_AMOUNT_TEXT

/**
 * 「读不到」的唯一可显示形态：破折号，**不带**货币符号。
 * `$0.00` 的含义是「余额确实是零」，`—` 的含义是「同步中 / 读不到」（S6）。
 */
export const UNKNOWN_AMOUNT_TEXT = '—'

// ───────────────────────────── 卡密 ─────────────────────────────

/** 卡密的唯一可显示形态（脱敏尾号，绝不含明文） */
export const cardDisplayOf = (cardRaw: string | null | undefined): string | null => {
  if (typeof cardRaw !== 'string' || cardRaw.trim() === '') {
    return null
  }
  return maskCardTail4(cardRaw)
}

// ───────────────────────────── 订单 ─────────────────────────────

/** 订单接口给的最小形状 */
export type WalletOrderLike = {
  readonly orderId: string
  readonly status: string
  readonly amountYuan: number
  /**
   * `false` = 服务端这一条没给可解析金额（钱包-05）→ 行内渲染 `—`，不是 `¥0.00`。
   *
   * 为什么用布尔而不是把 `amountYuan` 改成可空：可空会波及所有构造点（含 `dev/mock`），
   * 而「金额是 0」与「金额没给」本来就需要两个字段才能表达。缺省按「已知」。
   */
  readonly amountYuanKnown?: boolean
  readonly createdAtMs: number | null
  /** 已脱敏的卡密尾号（如 `••••RXRL`）；原始卡密绝不进入 ViewModel 状态 */
  readonly cardTailText?: string | null
}

export type OrderStatusKey =
  | 'wallet.orderStatusPaid'
  | 'wallet.orderStatusFulfilled'
  | 'wallet.orderStatusCreated'
  | 'wallet.orderStatusPaying'
  | 'wallet.orderStatusExpired'
  | 'wallet.orderStatusFailed'
  | 'wallet.orderStatusRefunded'
  | 'wallet.orderStatusUnknown'

/** 服务端状态 → 文案 key（认不出的状态不猜「成功」，一律 unknown） */
export const orderStatusKeyOf = (status: string): OrderStatusKey => {
  switch (status) {
    case 'paid':
      return 'wallet.orderStatusPaid'
    case 'fulfilled':
      return 'wallet.orderStatusFulfilled'
    case 'created':
      return 'wallet.orderStatusCreated'
    case 'paying':
      return 'wallet.orderStatusPaying'
    case 'expired':
      return 'wallet.orderStatusExpired'
    case 'failed':
      return 'wallet.orderStatusFailed'
    case 'refunded':
      // 钱包-06：退款是独立状态，不再被压成 created（「待支付」）
      return 'wallet.orderStatusRefunded'
    default:
      return 'wallet.orderStatusUnknown'
  }
}

export type OrderStatusTone = 'neutral' | 'ok' | 'warn' | 'danger'

export const orderStatusToneOf = (statusKey: OrderStatusKey): OrderStatusTone => {
  switch (statusKey) {
    case 'wallet.orderStatusFulfilled':
      return 'ok'
    case 'wallet.orderStatusExpired':
    case 'wallet.orderStatusRefunded':
      return 'warn'
    case 'wallet.orderStatusFailed':
      return 'danger'
    case 'wallet.orderStatusPaid':
    case 'wallet.orderStatusCreated':
    case 'wallet.orderStatusPaying':
    case 'wallet.orderStatusUnknown':
    default:
      return 'neutral'
  }
}

export type OrderRowView = {
  readonly orderId: string
  readonly amountText: string
  /** 两位小数实付展示（如 `¥5.00`，对齐生产版「我的卡密」卡片） */
  readonly payAmountText: string
  readonly cardTailText: string | null
  readonly canCopyCard: boolean
  readonly statusKey: OrderStatusKey
  readonly timeText: string
  readonly redeemed: boolean
  readonly badgeKey: 'wallet.orderRedeemed' | null
  readonly tone: OrderStatusTone
}

export type OrderRowOptions = {
  readonly formatTimestamp: (ms: number | null) => string
}

export const orderRowOf = (order: WalletOrderLike, options: OrderRowOptions): OrderRowView => {
  const redeemed = order.status === 'fulfilled'
  const statusKey = orderStatusKeyOf(order.status)
  const cardTailText =
    typeof order.cardTailText === 'string' && order.cardTailText.trim() !== ''
      ? order.cardTailText.trim()
      : null
  // 钱包-05：金额未知时行内是 `—`，不许显示成 `¥0.00`（那会读成「这笔没花钱」）
  const amountUnknown = order.amountYuanKnown === false
  const amountText = amountUnknown ? UNKNOWN_AMOUNT_TEXT : formatYuanWithSymbol(order.amountYuan)
  const payAmountText = amountUnknown
    ? UNKNOWN_AMOUNT_TEXT
    : formatBalanceYuanWithSymbol(order.amountYuan)
  return {
    orderId: order.orderId,
    amountText,
    payAmountText,
    cardTailText,
    canCopyCard: cardTailText !== null,
    statusKey,
    timeText: options.formatTimestamp(order.createdAtMs),
    redeemed,
    badgeKey: redeemed ? 'wallet.orderRedeemed' : null,
    tone: orderStatusToneOf(statusKey),
  }
}

// ───────────────────────────── 兑换反馈态 ─────────────────────────────

export type RedeemUiState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'credited'
      readonly amountText: string | null
      /** `wallet.noticeCredited` 带 `{amount}`；`wallet.noticeCreditedNoAmount` 不带数字（钱包-04） */
      readonly noticeKey:
        | 'wallet.noticeCredited'
        | 'consumeRedeemSuccess'
        | 'wallet.noticeCreditedNoAmount'
        | 'wallet.redeemReconciledCredited'
    }
  | { readonly kind: 'processing'; readonly noticeKey: 'consumeRedeemProcessing' }
  | {
      readonly kind: 'needs-manual-confirm'
      readonly noticeKey: 'consumeRedeemConfirming' | 'wallet.redeemStillUnknown'
      readonly requestId?: string | null
      readonly orderId?: string | null
      readonly errorKind?: string | null
    }
  | {
      readonly kind: 'error'
      readonly noticeKey: string
      readonly requestId?: string | null
      readonly orderId?: string | null
      readonly errorKind?: string | null
    }

export interface WalletDiagnosticPayload {
  readonly requestId?: string | null
  readonly orderId?: string | null
  readonly errorKind?: string | null
}

export const hasWalletDiagnostic = (diag: WalletDiagnosticPayload | null | undefined): boolean => {
  if (diag === null || diag === undefined) {
    return false
  }
  const hasRequestId = typeof diag.requestId === 'string' && diag.requestId.trim() !== ''
  const hasOrderId = typeof diag.orderId === 'string' && diag.orderId.trim() !== ''
  return hasRequestId || hasOrderId
}

export const formatWalletDiagnosticSummary = (diag: WalletDiagnosticPayload): string => {
  const parts: string[] = []
  if (typeof diag.requestId === 'string' && diag.requestId.trim() !== '') {
    parts.push(`requestId=${diag.requestId.trim()}`)
  }
  if (typeof diag.orderId === 'string' && diag.orderId.trim() !== '') {
    parts.push(`orderId=${diag.orderId.trim()}`)
  }
  if (typeof diag.errorKind === 'string' && diag.errorKind.trim() !== '') {
    parts.push(`errorKind=${diag.errorKind.trim()}`)
  }
  return parts.join(' ')
}

export type PayReturnPollingState =
  | {
      readonly status: 'checking'
      readonly attempt: number
      readonly maxAttempts: number
    }
  | {
      readonly status: 'settled'
      readonly outcome: 'paid' | 'failed'
      readonly orderId: string | null
    }
  | {
      readonly status: 'still-pending'
      readonly orderId: string | null
      readonly requestId?: string | null
      readonly errorKind?: string | null
    }

export const isPendingOrderStatus = (status: string): boolean =>
  status === 'created' || status === 'paying' || status === 'pending'

export const isPaidOrderStatus = (status: string): boolean =>
  status === 'paid' || status === 'fulfilled'

export const isFailedOrderStatus = (status: string): boolean => status === 'failed'

const isTerminalBaselineStatus = (status: string): boolean =>
  status === 'paid' ||
  status === 'fulfilled' ||
  status === 'failed' ||
  status === 'expired' ||
  status === 'refunded'

/**
 * 纯字符串解析支付回跳 query 是否声明了「已支付」信号（不依赖 DOM URL）。
 */
export const payReturnQueryClaimsPaid = (query: string | null | undefined): boolean => {
  if (typeof query !== 'string' || query.trim() === '') {
    return false
  }
  const stripped = query.trim().replace(/^[?#]/, '')
  for (const part of stripped.split('&')) {
    if (part === '') {
      continue
    }
    const eqIdx = part.indexOf('=')
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : ''
    const key = rawKey.trim().toLowerCase()
    const val = rawVal.trim().toLowerCase()
    if (
      (key === 'status' && (val === 'paid' || val === 'fulfilled' || val === 'success')) ||
      (key === 'trade_status' && (val === 'trade_success' || val === 'trade_finished')) ||
      (key === 'paid' && (val === '1' || val === 'true')) ||
      (key === 'result' && (val === 'paid' || val === 'success'))
    ) {
      return true
    }
  }
  return false
}

export type PayReturnSnapshotVerdict =
  | { readonly resolution: 'paid'; readonly orderId: string | null }
  | { readonly resolution: 'failed'; readonly orderId: string | null }
  | { readonly resolution: 'pending'; readonly orderId: string | null }

export const evaluatePayReturnSnapshot = (
  orders: readonly WalletOrderLike[],
  options: {
    readonly targetOrderId?: string | null
    readonly trackedOrderId?: string | null
    readonly baselineOrders?: readonly WalletOrderLike[]
  } = {},
): PayReturnSnapshotVerdict => {
  const targetId =
    typeof options.targetOrderId === 'string' && options.targetOrderId.trim() !== ''
      ? options.targetOrderId.trim()
      : null
  if (targetId !== null) {
    const matched = orders.find((order) => order.orderId === targetId)
    if (matched === undefined) {
      return { resolution: 'pending', orderId: targetId }
    }
    if (isPaidOrderStatus(matched.status)) {
      return { resolution: 'paid', orderId: targetId }
    }
    if (isFailedOrderStatus(matched.status)) {
      return { resolution: 'failed', orderId: targetId }
    }
    return { resolution: 'pending', orderId: targetId }
  }

  const trackedId =
    typeof options.trackedOrderId === 'string' && options.trackedOrderId.trim() !== ''
      ? options.trackedOrderId.trim()
      : null
  if (trackedId !== null) {
    const tracked = orders.find((order) => order.orderId === trackedId)
    if (tracked !== undefined) {
      if (isPaidOrderStatus(tracked.status)) {
        return { resolution: 'paid', orderId: trackedId }
      }
      if (isFailedOrderStatus(tracked.status)) {
        return { resolution: 'failed', orderId: trackedId }
      }
      return { resolution: 'pending', orderId: trackedId }
    }
  }

  const baselineById = new Map<string, string>()
  if (options.baselineOrders !== undefined) {
    for (const order of options.baselineOrders) {
      baselineById.set(order.orderId, order.status)
    }
  }

  const ordered = orders
    .map((order, index) => ({ order, index }))
    .sort((a, b) => {
      const ta = a.order.createdAtMs ?? 0
      const tb = b.order.createdAtMs ?? 0
      return tb !== ta ? tb - ta : a.index - b.index
    })
    .map((entry) => entry.order)

  const candidates = ordered.filter((order) => {
    const prevStatus = baselineById.get(order.orderId)
    if (prevStatus === undefined) {
      return true
    }
    if (isTerminalBaselineStatus(prevStatus) && prevStatus === order.status) {
      return false
    }
    return true
  })

  for (const order of candidates) {
    if (isPendingOrderStatus(order.status)) {
      return { resolution: 'pending', orderId: order.orderId }
    }
    if (isPaidOrderStatus(order.status)) {
      return { resolution: 'paid', orderId: order.orderId }
    }
    if (isFailedOrderStatus(order.status)) {
      return { resolution: 'failed', orderId: order.orderId }
    }
  }

  return { resolution: 'pending', orderId: null }
}

export type WalletToast =
  | { readonly kind: 'credited'; readonly textKey: 'wallet.noticeCredited'; readonly amountText: string; readonly tone?: 'ok' }
  | { readonly kind: 'notice'; readonly textKey: string; readonly tone?: OrderStatusTone }
  | { readonly kind: 'error'; readonly textKey: string; readonly tone?: 'danger' }

// ───────────────────────────── 状态 / 事件 ─────────────────────────────

export type WalletUsageLike = {
  readonly id: string
  readonly model: string
  /** `null` = 服务端没给可解析成本（钱包-05）→ 行内渲染 `—` */
  readonly costUsd: number | null
  readonly createdAtMs: number
}

export type UsageRowView = {
  readonly id: string
  readonly model: string
  readonly timeText: string
  readonly costText: string
}

export type UsageDayGroupView = {
  readonly dateKey: string
  readonly rows: readonly UsageRowView[]
}

export const formatUsageCostUsd = (costUsd: number | null): string => {
  // 钱包-05：成本未知（字段缺失/非法）时是 `—`。真 0 固定 `−¥0.00`；非零保留有效小数并去末尾无效零。
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0) {
    return UNKNOWN_AMOUNT_TEXT
  }
  if (costUsd === 0) {
    return '−¥0.00'
  }
  const formatted = formatSignificantDecimal(costUsd)
  return formatted === null ? UNKNOWN_AMOUNT_TEXT : `−¥${formatted === '0' ? '0.00' : formatted}`
}

const usageDayAndTimeOf = (
  createdAtMs: number,
  formatTimestamp: (ms: number | null) => string,
): { readonly dateKey: string; readonly timeText: string } => {
  const formatted = formatTimestamp(createdAtMs > 0 ? createdAtMs : null).trim()
  if (formatted.length > 0) {
    const parts = formatted.split(/\s+/)
    if (parts.length >= 2) {
      return { dateKey: parts[0]!, timeText: parts[1]! }
    }
    return { dateKey: formatted, timeText: '' }
  }
  return { dateKey: '—', timeText: '' }
}

export const groupUsageByDay = (
  usage: readonly WalletUsageLike[],
  formatTimestamp: (ms: number | null) => string,
): readonly UsageDayGroupView[] => {
  const groups: { readonly dateKey: string; readonly rows: UsageRowView[] }[] = []
  const byDate = new Map<string, UsageRowView[]>()
  for (const item of usage) {
    const { dateKey, timeText } = usageDayAndTimeOf(item.createdAtMs, formatTimestamp)
    let bucket = byDate.get(dateKey)
    if (bucket === undefined) {
      bucket = []
      byDate.set(dateKey, bucket)
      groups.push({ dateKey, rows: bucket })
    }
    bucket.push({
      id: item.id,
      model: item.model,
      timeText,
      costText: formatUsageCostUsd(item.costUsd),
    })
  }
  return groups
}

export type CardsLoadError = {
  readonly key: string
  readonly retryable: boolean
}

export type WalletState = {
  /**
   * 余额（元）。`null` = 同步中或读不到（S6），渲染 `—` 绝不伪造 `¥0.00`。
   */
  readonly balanceUsd: number | null
  readonly balanceUpdatedAtMs: number | null
  readonly orders: readonly WalletOrderLike[]
  readonly usage: readonly WalletUsageLike[]
  readonly cardMasked: string | null
  readonly redeem: RedeemUiState
  readonly payReturn: CheckoutReturnPlan | null
  readonly payReturnReconcile: PayReturnPollingState | null
  readonly toast: WalletToast | null
  readonly cardsError: CardsLoadError | null
}

export type WalletEvent =
  | {
      readonly type: 'loaded'
      readonly balanceUsd: number | null
      readonly balanceUpdatedAtMs: number | null
      readonly orders: readonly WalletOrderLike[]
      readonly usage?: readonly WalletUsageLike[]
      readonly errorKey?: string | null
      /**
       * 卡密/订单列表**加载失败**的文案 key（钱包-01）。
       *
       * 传 `null`/省略 = 这次拉成功了 → 清掉错误块。它的存在把「加载失败」与
       * 「确实没有订单」分开：失败不再渲染成 `wallet.empty`（「暂无订单」）。
       */
      readonly cardsErrorKey?: string | null
      /** 失败是否值得重试（网络/超时/限流/服务端抖动画「重试」按钮） */
      readonly cardsErrorRetryable?: boolean
    }
  | { readonly type: 'pay-return'; readonly plan: CheckoutReturnPlan }
  | { readonly type: 'pay-return-reconcile'; readonly reconcile: PayReturnPollingState | null }
  | { readonly type: 'redeem-feedback'; readonly redeem: RedeemUiState; readonly toast?: WalletToast | null }
  | { readonly type: 'balance-refreshed'; readonly balanceUsd: number | null; readonly balanceUpdatedAtMs: number | null }
  | { readonly type: 'dismiss-toast' }

export const createWalletState = (overrides: Partial<WalletState> = {}): WalletState => ({
  balanceUsd: null,
  balanceUpdatedAtMs: null,
  orders: [],
  usage: [],
  cardMasked: null,
  redeem: { kind: 'idle' },
  payReturn: null,
  payReturnReconcile: null,
  toast: null,
  cardsError: null,
  ...overrides,
})

export const reduceWallet = (state: WalletState, event: WalletEvent): WalletState => {
  switch (event.type) {
    case 'loaded':
      return {
        ...state,
        balanceUsd: event.balanceUsd,
        balanceUpdatedAtMs: event.balanceUpdatedAtMs,
        orders: event.orders,
        ...(event.usage === undefined ? {} : { usage: event.usage }),
        // 钱包-01：每次 loaded 都重算，成功时显式清回 null（不残留上一次的错误块）
        cardsError:
          typeof event.cardsErrorKey === 'string' && event.cardsErrorKey !== ''
            ? { key: event.cardsErrorKey, retryable: event.cardsErrorRetryable === true }
            : null,
        ...(event.errorKey ? { toast: { kind: 'error', textKey: event.errorKey, tone: 'danger' } } : {}),
      }

    case 'pay-return':
      return { ...state, payReturn: event.plan }

    case 'pay-return-reconcile':
      return { ...state, payReturnReconcile: event.reconcile }

    case 'redeem-feedback':
      return {
        ...state,
        redeem: event.redeem,
        toast: event.toast ?? null,
      }

    case 'balance-refreshed':
      return {
        ...state,
        balanceUsd: event.balanceUsd,
        balanceUpdatedAtMs: event.balanceUpdatedAtMs,
      }

    case 'dismiss-toast':
      return state.toast === null ? state : { ...state, toast: null }

    default:
      return state
  }
}

// ───────────────────────────── 视图 ─────────────────────────────

export type BalanceCardView = {
  /** `¥12.50`（元、两位小数）；余额读不到时为 `—`（不带货币符号） */
  readonly amountText: string
  readonly unitKey: 'wallet.unitYuan'
  readonly rechargeKey: 'wallet.recharge'
  readonly transactionsKey: 'wallet.transactions'
}

export const balanceCardOf = (state: WalletState): BalanceCardView => ({
  amountText: state.balanceUsd === null ? UNKNOWN_AMOUNT_TEXT : formatBalanceYuanWithSymbol(state.balanceUsd),
  unitKey: 'wallet.unitYuan',
  rechargeKey: 'wallet.recharge',
  transactionsKey: 'wallet.transactions',
})

export type WalletBuyView = {
  readonly hintKeyNative: 'oursPayHint'
  readonly hintKeyWeb: 'oursPayHintWeb'
  readonly emptyKey: 'oursPayEmpty'
  readonly actionKey: 'oursPayAction'
  readonly busyKey: 'oursPayBusy'
}

export const walletBuyOf = (): WalletBuyView => ({
  hintKeyNative: 'oursPayHint',
  hintKeyWeb: 'oursPayHintWeb',
  emptyKey: 'oursPayEmpty',
  actionKey: 'oursPayAction',
  busyKey: 'oursPayBusy',
})

export type WalletBuyLoginGateView = {
  readonly titleKey: 'oursPayLoginTitle'
  readonly bodyKey: 'oursPayLoginBody'
  readonly actionKey: 'oursPayLoginAction'
  readonly cancelKey: 'cancel'
}

export const walletBuyLoginGateOf = (): WalletBuyLoginGateView => ({
  titleKey: 'oursPayLoginTitle',
  bodyKey: 'oursPayLoginBody',
  actionKey: 'oursPayLoginAction',
  cancelKey: 'cancel',
})

export type WalletPlanRowView = {
  readonly id: string
  readonly nameText: string
  readonly priceText: string
  readonly actionLabel: string
}

export type WalletPlansView = {
  readonly rows: readonly WalletPlanRowView[]
  readonly titleKey: 'oursPayTitle'
  readonly emptyKey: 'oursPayEmpty'
  readonly hintKey: 'oursPayHint'
}

export const walletPlansOf = (): WalletPlansView => ({
  rows: [],
  titleKey: 'oursPayTitle',
  emptyKey: 'oursPayEmpty',
  hintKey: 'oursPayHint',
})

export type WalletInviteView = {
  readonly titleKey: 'oursInviteTitle'
  readonly emptyKey: 'oursInviteNeedsClaim'
  readonly actionKey: 'oursInviteAction'
}

export const walletInviteOf = (): WalletInviteView => ({
  titleKey: 'oursInviteTitle',
  emptyKey: 'oursInviteNeedsClaim',
  actionKey: 'oursInviteAction',
})

export type WalletScreenView = {
  readonly balance: BalanceCardView
  readonly redeem: RedeemUiState
  readonly payReturnReconcile: PayReturnPollingState | null
  readonly toast: WalletToast | null
  readonly orders: readonly OrderRowView[]
  readonly usageGroups: readonly UsageDayGroupView[]
  readonly cardText: string | null
  readonly cardsError: CardsLoadError | null
  readonly emptyKey: 'wallet.empty' | null
  readonly buy: WalletBuyView
  readonly plans: WalletPlansView
  readonly invite: WalletInviteView
}

export const walletScreenView = (
  state: WalletState,
  formatTimestamp: (ms: number | null) => string,
): WalletScreenView => {
  const options: OrderRowOptions = { formatTimestamp }
  const usageGroups = groupUsageByDay(state.usage, formatTimestamp)
  return {
    balance: balanceCardOf(state),
    redeem: state.redeem,
    payReturnReconcile: state.payReturnReconcile,
    toast: state.toast,
    orders: state.orders.map((order) => orderRowOf(order, options)),
    usageGroups,
    cardText: state.cardMasked,
    cardsError: state.cardsError,
    // 钱包-01：只有「拉成功了且确实没有记录」才给空态文案；加载失败交给 cardsError 那一块
    emptyKey: state.cardsError !== null ? null : state.orders.length === 0 ? 'wallet.empty' : null,
    buy: walletBuyOf(),
    plans: walletPlansOf(),
    invite: walletInviteOf(),
  }
}
