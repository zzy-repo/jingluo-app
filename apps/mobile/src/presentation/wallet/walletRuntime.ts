/**
 * 钱包屏的运行时控制器：对接 `@jingluo/billing` 的 `WalletService` 与 `PurchasesService`。
 *
 * 严格约束（S4 / S6 / S7 / S8）：
 *   1. 鸭子类型结构接口，不 import `src/shell/**`；
 *   2. 零客户端金额捏造（无 `Math.round(order.amountYuan * 100)`）、零自动兑换；
 *   3. 余额按 USD（`BalanceProjection.amountUsd: number | null`）展示，缺失时保持 `null`（绝不写 0）；
 *   4. 所有错误严格经 `error.i18nKey` 映射，绝不透传后端英文原文 `message`。
 */
import {
  maskCardTail4,
  planCheckoutReturn,
  type BillingAnomalyEvent,
  type BillingResult,
  type CheckoutReturnPlan,
  type OnBillingAnomaly,
  type PurchasesService,
  type RedeemOutcome,
  type StartCheckoutData,
  type WalletService,
} from '@jingluo/billing'
import type { WalletEvent, WalletOrderLike, WalletUsageLike } from './walletViewModel.js'
import {
  evaluatePayReturnSnapshot,
  formatBalanceYuanWithSymbol,
  payReturnQueryClaimsPaid,
} from './walletViewModel.js'
import { buildMeta, record, recordError, REASON, type LogReason } from '../../shell/logging.js'

// ───────────────────────────── 埋点出口（#312） ─────────────────────────────
//
// 门禁原先盯的 `src/services/ours/**` 已只剩三个残壳（业务随 29e4c4e9 迁到 `@jingluo/billing`
// + 本层运行时），真正会执行到的是下面这几个闭包：钱包首屏刷新 / 卡密兑换 / 收银台下单 /
// 支付回前台对账。埋点放这里而不是包内，是因为 `@jingluo/billing` 不认识诊断采集层；
// 本层是「用户动作 → 服务调用」的交接点，结果与耗时在这里才是准的。
//
// 三条纪律：
//   · 日志只写量级与结果（条数 / 分页口径 / 耗时 / 打码尾号），**卡密、令牌、手机号、支付链接一律不进日志**；
//   · 失败不许记成成功（`opened === false` / `ok === false` 各有自己的分支）；
//   · 诊断写入失败不许影响钱包操作 —— 与更新链路同一条理由：返回值语义只能由 billing 结果决定。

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
    // 安全旁路：上报回调抛错不得影响钱包操作
  }
}

/** 诊断出口：任何异常都在这里吞掉 */
const logSafely = (run: () => void): void => {
  try {
    run()
  } catch {
    // 忽略：写日志失败不影响钱包操作
  }
}

/**
 * `BillingErrorKind` → 诊断 `reason` 字典（认不出来的返回 undefined）。
 * 认不出来时原始 kind 仍会写进 `result`，所以信息不丢，只是不冒充成字典里的另一个值。
 */
const reasonOfBillingError = (kind: string): LogReason | undefined => {
  switch (kind) {
    case 'network':
      return REASON.network
    case 'timeout':
      return REASON.timeout
    case 'cancelled':
      return REASON.cancelled
    case 'rateLimited':
      return REASON.rateLimited
    case 'cardAlreadyUsed':
      return REASON.cardAlreadyUsed
    case 'noSession':
    case 'noModelKey':
      return REASON.keyMissing
    case 'notFound':
      return REASON.orderMissing
    case 'server':
      return REASON.serviceUnavailable
    default:
      return undefined
  }
}

/** 这些失败再点一次通常有意义（网络/限流/服务端抖动），其余（缺 Key、卡密无效）重试无用 */
const isRetryableBillingKind = (kind: string): boolean =>
  kind === 'network' || kind === 'timeout' || kind === 'rateLimited' || kind === 'server'

// ───────────────────────────── 端口契约 ─────────────────────────────

export type WalletOrderInput = WalletOrderLike
export type WalletUsageInput = WalletUsageLike

export type PayReturnSchedule = (callback: () => void, delayMs: number) => () => void

export const PAY_RETURN_BACKOFF_DELAYS_MS = [0, 2000, 5000, 10000] as const

export type WalletFactsSnapshot = {
  /** 余额（USD）。`null` = 同步中 / 读不到 —— 与 `$0.00` 是两件事（S6） */
  readonly balanceUsd: number | null
  readonly balanceUpdatedAtMs: number | null
  readonly orders: readonly WalletOrderInput[]
  readonly usage?: readonly WalletUsageInput[]
  readonly errorKey: string | null
  readonly errorKind?: string | null
  readonly errorRequestId?: string | null
  readonly errorStatus?: number | null
  /**
   * 卡密/订单列表加载失败的文案 key（钱包-01）。`null`/省略 = 这次拉成功了。
   *
   * 以前订单失败只写一条诊断日志，`orders` 保持空数组 → 界面渲染「暂无订单」，
   * 用户以为卡密没了。现在失败与空态分开：有 key → 错误块 + 重试，不画空态。
   */
  readonly cardsErrorKey?: string | null
  readonly cardsErrorRetryable?: boolean
  readonly usageErrorKey?: string | null
  readonly usageErrorKind?: string | null
  readonly usageErrorRequestId?: string | null
  readonly usageErrorStatus?: number | null
}

export type WalletBalanceSnapshot = {
  readonly balanceUsd: number | null
  readonly balanceUpdatedAtMs: number | null
}

export type LoadWalletFactsOptions = {
  /** 余额一就绪（服务端返回或失败回落缓存）即刻回调，不等待卡密订单与历史消费 */
  readonly onBalanceReady?: (balance: WalletBalanceSnapshot) => void
}

export interface WalletRuntimeDeps {
  /** 加载钱包首屏事实：服务端余额（失败回落缓存）+ 订单列表 */
  readonly loadWalletFacts?: (options?: LoadWalletFactsOptions) => Promise<WalletFactsSnapshot>
  /** 同步读取内存中已有的余额快照（同会话再次打开秒出金额；无快照返回 null） */
  readonly readInitialBalance?: () => WalletBalanceSnapshot | null
  /** 异步读取本地缓存余额作为首屏占位（绝不覆盖更新的服务端余额；无缓存返回 null） */
  readonly restoreCachedBalance?: () => Promise<WalletBalanceSnapshot>
  /** 按订单号读取内存中已拉到的卡密原文（仅用于用户手动点「复制卡密」，绝不落状态树或日志） */
  readonly readOrderCardCode?: (orderId: string) => string | null
  /** 手动兑换卡密（直接委托 `@jingluo/billing` `WalletService.redeemCard`，零明文幂等键） */
  readonly redeemCard?: (cardNo: string) => Promise<BillingResult<RedeemOutcome>>
  /**
   * 上一次兑换遗留下来的 pending 记录键（钱包-03）。没有 pending 时必须一次请求都不发。
   */
  readonly listPendingRedeemKeys?: () => Promise<readonly string[]>
  /** 对一条 pending 兑换记录跑一次 `/api/v1/redeem/history` 对账（0 自动重试由 billing 保证） */
  readonly reconcilePendingRedeem?: (localKey: string) => Promise<BillingResult<RedeemOutcome>>
  /** 发起收银台支付（直接委托 `@jingluo/billing` `PurchasesService.startCheckout`） */
  readonly startCheckout?: () => Promise<BillingResult<StartCheckoutData>>
  /** 支付切回前台对账（仅刷新订单与余额，0 次自动兑换） */
  readonly handleCheckoutReturn?: () => Promise<void>
  /** 结构化计费异常上报回调（宿主未注入时安全旁路） */
  readonly onBillingAnomaly?: OnBillingAnomaly
  /** 退避定时器注入（测试用确定性调度，生产缺省 setTimeout/clearTimeout） */
  readonly schedule?: PayReturnSchedule
  /** 时钟注入（测试用确定性时钟，生产缺省 `Date.now`） */
  readonly nowMs?: () => number
}

/** 壳容器的最小鸭子类型结构（无需 import `src/shell/**`） */
export interface WalletContainerLike {
  readonly walletRuntime?: WalletRuntimeDeps | null
  readonly onBillingAnomaly?: OnBillingAnomaly
  /**
   * 平台端口（`RootContainer.ports`）。只声明账号页读设备码要用的那一个（可选）：
   * 设备码属于账号凭据，来源只认端口（`deviceIdentity`），不另开 `localStorage` 旁路（#144 / `759f673`）。
   */
  readonly ports?: {
    readonly onBillingAnomaly?: OnBillingAnomaly
    readonly adapters?: {
      readonly deviceIdentity?: {
        read?: () => Promise<{ readonly deviceId: string }>
        capability?: () => { readonly status: string; readonly reason?: string }
      }
      readonly clipboardAudio?: {
        readonly writeText?: (text: string) => Promise<void>
        readonly copyText?: (text: string) => Promise<unknown>
      }
    }
  }
  readonly features?: {
    readonly wallet?: {
      readonly service?: Pick<
        WalletService,
        'refreshBalance' | 'restoreFromCache' | 'redeemCard' | 'getSnapshot'
      > &
        Partial<Pick<WalletService, 'listUsage' | 'listMyCardOrders' | 'listPendingRedeemKeys' | 'reconcilePendingRedeem'>>
    }
    readonly purchases?: {
      readonly service?: Pick<
        PurchasesService,
        'startCheckout' | 'handleCheckoutReturn' | 'refreshOrders' | 'getOrders' | 'hydrateFromStorage'
      >
    }
  }
}

export type WalletDispatch = (event: WalletEvent) => void

export type RunWalletStartupOutcome = {
  readonly loaded: boolean
  readonly balanceUsd: number | null
  readonly orders: readonly WalletOrderInput[]
  readonly errorKey: string | null
  readonly errorKind?: string | null
  readonly errorRequestId?: string | null
  readonly errorStatus?: number | null
  /** 卡密/订单列表加载失败时的文案 key（钱包-01）；`null` = 这次拉成功了 */
  readonly cardsErrorKey?: string | null
  readonly usageErrorKey?: string | null
  readonly usageErrorKind?: string | null
  readonly usageErrorRequestId?: string | null
  readonly usageErrorStatus?: number | null
}

export type RunWalletPayReturnOutcome = {
  readonly plan: CheckoutReturnPlan
  readonly refreshed: boolean
}

export interface PayReturnBackoffSignal {
  readonly cancelled: boolean
  readonly onCancel?: (listener: () => void) => () => void
}

export interface RunWalletPayReturnWithBackoffOptions {
  readonly schedule?: PayReturnSchedule
  readonly signal?: PayReturnBackoffSignal
  readonly targetOrderId?: string | null
  readonly baselineOrders?: readonly WalletOrderInput[]
  readonly payReturnQuery?: string | null
  readonly delaysMs?: readonly number[]
}

export type RunWalletPayReturnWithBackoffOutcome = {
  readonly plan: CheckoutReturnPlan
  readonly attempts: number
  readonly outcome: 'paid' | 'failed' | 'still-pending' | 'cancelled'
  readonly orderId: string | null
  readonly refreshed: boolean
}

// ───────────────────────────── 活开关判定 ─────────────────────────────

export const isRedeemWired = (deps: WalletRuntimeDeps | null | undefined): boolean =>
  typeof deps?.redeemCard === 'function'

export const isCheckoutWired = (deps: WalletRuntimeDeps | null | undefined): boolean =>
  typeof deps?.startCheckout === 'function'

/**
 * 从壳容器提取 `WalletRuntimeDeps`。
 * 容器为 `null` 或未装配对应服务时安全退回空对象（开关保持 `false`，如实显示未接线）。
 */
export const createWalletRuntimeDeps = (
  container: WalletContainerLike | null | undefined,
  overrides: WalletRuntimeDeps = {},
): WalletRuntimeDeps => {
  const fromContainer: WalletRuntimeDeps = container?.walletRuntime ?? {}
  const walletService = container?.features?.wallet?.service
  const purchasesService = container?.features?.purchases?.service
  const rawAnomalyHandler =
    overrides.onBillingAnomaly ??
    fromContainer.onBillingAnomaly ??
    container?.onBillingAnomaly ??
    container?.ports?.onBillingAnomaly
  const onBillingAnomaly: OnBillingAnomaly | undefined =
    rawAnomalyHandler === undefined
      ? undefined
      : (event) => emitAnomalySafely(rawAnomalyHandler, event)

  const orderCodeById = new Map<string, string>()

  const autoReadInitialBalance: WalletRuntimeDeps['readInitialBalance'] =
    overrides.readInitialBalance ??
    fromContainer.readInitialBalance ??
    (typeof walletService?.getSnapshot === 'function'
      ? () => {
          const snap = walletService.getSnapshot()
          const amount = snap?.balance?.amountUsd
          if (typeof amount !== 'number' || !Number.isFinite(amount)) {
            return null
          }
          return {
            balanceUsd: amount,
            balanceUpdatedAtMs: typeof snap.balance.asOfMs === 'number' ? snap.balance.asOfMs : null,
          }
        }
      : undefined)

  const autoRestoreCachedBalance: WalletRuntimeDeps['restoreCachedBalance'] =
    overrides.restoreCachedBalance ??
    fromContainer.restoreCachedBalance ??
    (typeof walletService?.restoreFromCache === 'function'
      ? async () => {
          const cached = await walletService.restoreFromCache()
          const amount = cached?.amountUsd
          if (typeof amount !== 'number' || !Number.isFinite(amount)) {
            return { balanceUsd: null, balanceUpdatedAtMs: null }
          }
          return {
            balanceUsd: amount,
            balanceUpdatedAtMs: typeof cached.asOfMs === 'number' ? cached.asOfMs : null,
          }
        }
      : undefined)

  const autoLoadWalletFacts: ((options?: LoadWalletFactsOptions) => Promise<WalletFactsSnapshot>) | undefined =
    overrides.loadWalletFacts ??
    fromContainer.loadWalletFacts ??
    (walletService !== undefined
      ? async (options?: LoadWalletFactsOptions) => {
          let balanceUsd: number | null = null
          let balanceUpdatedAtMs: number | null = null
          let errorKey: string | null = null
          let errorKind: string | null = null
          let errorRequestId: string | null = null
          let errorStatus: number | null = null
          let balanceFromCache = false
          // 钱包-01：卡密/订单列表的失败态（与「确实没有订单」分开）
          let cardsErrorKey: string | null = null
          let cardsErrorRetryable = false
          let usageErrorKey: string | null = null
          let usageErrorKind: string | null = null
          let usageErrorRequestId: string | null = null
          let usageErrorStatus: number | null = null

          // 1. 余额放到最前面并独立抢先回调：拿到即渲染，不被订单或历史消费接口阻塞
          const balanceTask = (async (): Promise<void> => {
            const balanceStartedAt = Date.now()
            const live = await walletService.refreshBalance()
            if (live.ok) {
              if (live.data.amountUsd !== null && !Number.isFinite(live.data.amountUsd)) {
                emitAnomalySafely(onBillingAnomaly, {
                  kind: 'balance_or_usage_corrupt',
                  requestId: live.requestId ?? null,
                  detail: 'balance_non_finite',
                })
              } else {
                balanceUsd = live.data.amountUsd
                balanceUpdatedAtMs = live.data.asOfMs
                options?.onBalanceReady?.({ balanceUsd, balanceUpdatedAtMs })
              }
            } else {
              errorKey = live.error.i18nKey
              errorKind = live.error.kind
              errorRequestId = live.error.requestId ?? null
              errorStatus = live.error.status ?? null
              if (live.error.kind === 'badResponse') {
                emitAnomalySafely(onBillingAnomaly, {
                  kind: 'balance_or_usage_corrupt',
                  requestId: live.error.requestId ?? null,
                  httpStatus: live.error.status ?? null,
                  detail: 'balance_bad_response',
                })
              }
              const cached = await walletService.restoreFromCache()
              if (cached.amountUsd !== null && Number.isFinite(cached.amountUsd)) {
                balanceUsd = cached.amountUsd
                balanceUpdatedAtMs = cached.asOfMs
                balanceFromCache = true
                options?.onBalanceReady?.({ balanceUsd, balanceUpdatedAtMs })
              }
            }
            // #312 额度节点（quota.balance）：余额刷新一条。
            // 失败如实记 error 级；回落缓存用 `fromCache` 标出来 —— 「余额是缓存里的旧值」
            // 和「刚问过服务端」是两种现场，界面看起来很可能是同一个数字。
            const balanceErrorKind = live.ok ? undefined : live.error.kind
            const balanceErrorReason = balanceErrorKind === undefined ? undefined : reasonOfBillingError(balanceErrorKind)
            logSafely(() =>
              record(live.ok ? 'nav' : 'warning', live.ok ? 'info' : 'warn', live.ok ? 'wallet: balance refreshed' : 'wallet: balance refresh failed', {
                ...buildMeta({
                  flow: 'quota',
                  stage: 'quota.balance',
                  attempt: 1,
                  status: live.ok ? 'ok' : 'error',
                  durationMs: Date.now() - balanceStartedAt,
                  ...(balanceFromCache ? { fromCache: true } : {}),
                  ...(balanceErrorReason === undefined ? {} : { reason: balanceErrorReason }),
                  ...(balanceErrorKind === undefined ? {} : { retryable: isRetryableBillingKind(balanceErrorKind) }),
                }),
                ...(balanceErrorKind === undefined ? {} : { result: balanceErrorKind }),
              })
            )
          })()

          // 2. 卡密/订单列表与余额并发发起，不阻塞余额渲染
          let orders: readonly WalletOrderInput[] = []
          const ordersTask = (async (): Promise<void> => {
            let cardOrdersQueried = false
            if (typeof walletService.listMyCardOrders === 'function') {
              cardOrdersQueried = true
              const ordersStartedAt = Date.now()
              const cardOrdersRes = await walletService.listMyCardOrders({ page: 1, pageSize: 20 }).catch(() => null)
              const ordersOk = cardOrdersRes !== null && cardOrdersRes.ok
              const ordersErrorKind = cardOrdersRes !== null && !cardOrdersRes.ok ? cardOrdersRes.error.kind : undefined
              if (cardOrdersRes === null) {
                // 调用本身抛了（端口异常）：如实报「未知失败」，可重试
                cardsErrorKey = 'consumeErrUnknown'
                cardsErrorRetryable = true
              } else if (!cardOrdersRes.ok) {
                cardsErrorKey = cardOrdersRes.error.i18nKey
                cardsErrorRetryable = isRetryableBillingKind(ordersErrorKind ?? cardOrdersRes.error.kind)
              }
              const ordersErrorReason = ordersErrorKind === undefined ? undefined : reasonOfBillingError(ordersErrorKind)
              const ordersCount = cardOrdersRes !== null && cardOrdersRes.ok ? cardOrdersRes.data.length : undefined
              // #312 购买记录节点（quota.orders）：条数 + 分页口径 + 耗时。
              // 失败时**不写** `count: 0` —— 「没拉到」和「确实没有记录」是两件事，
              // 写成 0 条就等于把网络失败讲成「你没买过」。
              logSafely(() =>
                record(ordersOk ? 'nav' : 'warning', ordersOk ? 'info' : 'warn', ordersOk ? 'wallet: card orders fetched' : 'wallet: card orders failed', {
                  limit: 20,
                  source: 'wallet-orders',
                  ...(ordersCount === undefined ? {} : { count: ordersCount }),
                  ...(ordersErrorKind === undefined ? {} : { result: ordersErrorKind }),
                  ...buildMeta({
                    flow: 'quota',
                    stage: 'quota.orders',
                    attempt: 1,
                    status: ordersOk ? 'ok' : 'error',
                    durationMs: Date.now() - ordersStartedAt,
                    ...(ordersErrorReason === undefined ? {} : { reason: ordersErrorReason }),
                    ...(ordersErrorKind === undefined ? {} : { retryable: isRetryableBillingKind(ordersErrorKind) }),
                  }),
                })
              )
              if (cardOrdersRes !== null && cardOrdersRes.ok) {
                const nextOrderCodes = new Map<string, string>()
                orders = cardOrdersRes.data.map((order) => {
                  let cardTailText: string | null = null
                  if (typeof order.rechargeCode === 'string' && order.rechargeCode.trim() !== '') {
                    const trimmedCode = order.rechargeCode.trim()
                    nextOrderCodes.set(order.orderId, trimmedCode)
                    cardTailText = maskCardTail4(trimmedCode)
                  }
                  return {
                    orderId: order.orderId,
                    status: order.status,
                    // 钱包-05：两个金额字段都可能缺失（null）→ 界面 `—`，不是 `¥0.00`
                    amountYuan: order.payAmountYuan ?? order.amountYuan ?? 0,
                    amountYuanKnown: (order.payAmountYuan ?? order.amountYuan) !== null,
                    createdAtMs: order.createdAtMs,
                    cardTailText,
                  }
                })
                orderCodeById.clear()
                for (const [id, code] of nextOrderCodes) {
                  orderCodeById.set(id, code)
                }
              }
            }
            if (!cardOrdersQueried && purchasesService !== undefined) {
              await purchasesService.hydrateFromStorage().catch(() => undefined)
              await purchasesService.refreshOrders().catch(() => undefined)
              orders = purchasesService.getOrders().map((order) => ({
                orderId: order.orderId,
                status: order.status,
                // `amountYuanKnown === false` = 服务端没给金额（钱包-05）→ 交给界面渲染 `—`
                amountYuan: order.amountYuan,
                amountYuanKnown: order.amountYuanKnown,
                createdAtMs: order.createdAtMs,
              }))
            }
          })()

          // 3. 历史消费流水与余额并发发起，不阻塞余额渲染
          let usage: readonly WalletUsageInput[] = []
          const usageTask = (async (): Promise<void> => {
            if (typeof walletService.listUsage === 'function') {
              const usageRes = await walletService.listUsage({ page: 1, pageSize: 50 }).catch(() => null)
              if (usageRes === null) {
                usageErrorKey = 'consumeErrUnknown'
                usageErrorKind = 'badResponse'
              } else if (!usageRes.ok) {
                usageErrorKey = usageRes.error.i18nKey
                usageErrorKind = usageRes.error.kind
                usageErrorRequestId = usageRes.error.requestId ?? null
                usageErrorStatus = usageRes.error.status ?? null
                if (usageRes.error.kind === 'badResponse') {
                  emitAnomalySafely(onBillingAnomaly, {
                    kind: 'balance_or_usage_corrupt',
                    requestId: usageRes.error.requestId ?? null,
                    httpStatus: usageRes.error.status ?? null,
                    detail: 'usage_bad_response',
                  })
                }
              } else {
                usage = usageRes.data
                if (usage.some((item) => item.costUsd !== null && !Number.isFinite(item.costUsd))) {
                  emitAnomalySafely(onBillingAnomaly, {
                    kind: 'balance_or_usage_corrupt',
                    requestId: usageRes.requestId ?? null,
                    detail: 'usage_cost_non_finite',
                  })
                }
              }
            }
          })()

          await Promise.all([balanceTask, ordersTask, usageTask])

          return {
            balanceUsd,
            balanceUpdatedAtMs,
            orders,
            usage,
            errorKey,
            errorKind,
            errorRequestId,
            errorStatus,
            // 钱包-01：订单/卡密拉失败必须让界面知道（有 key → 错误块 + 重试，不画「暂无订单」）
            cardsErrorKey,
            cardsErrorRetryable,
            usageErrorKey,
            usageErrorKind,
            usageErrorRequestId,
            usageErrorStatus,
          }
        }
      : undefined)

  const manualRedeemCard: WalletRuntimeDeps['redeemCard'] =
    overrides.redeemCard ??
    fromContainer.redeemCard ??
    (typeof walletService?.redeemCard === 'function'
      ? async (cardNo: string) => {
          const startedAt = Date.now()
          // 卡密原文只在这一次调用里出现：日志只留 billing 打码后的尾 4 位
          const maskedCardTail = maskCardTail4(cardNo)
          const result = await walletService.redeemCard(cardNo)
          const outcome = result.ok ? result.data : undefined
          const errorKind = result.ok ? undefined : result.error.kind
          const errorReason = errorKind === undefined ? undefined : reasonOfBillingError(errorKind)
          // #312 卡密兑换节点（quota.redeem）：成功 / 处理中 / 已兑换 / 失败四态分开记。
          // 「已兑换」是 409 的一种（`cardAlreadyUsed` 进 reason），不能被记成「兑换成功」。
          logSafely(() => {
            const pending = outcome?.status === 'processing'
            const success = result.ok && !pending
            record(success || pending ? 'nav' : 'warning', success ? 'info' : 'warn', pending ? 'wallet: redeem pending' : success ? 'wallet: redeem done' : 'wallet: redeem failed', {
              'card.tail': outcome?.cardTail4 ?? maskedCardTail,
              result: outcome?.status ?? errorKind ?? 'error',
              ...buildMeta({
                flow: 'quota',
                stage: 'quota.redeem',
                attempt: 1,
                status: pending ? 'partial' : success ? 'ok' : 'error',
                durationMs: Date.now() - startedAt,
                ...(pending ? { reason: REASON.pending, retryable: false } : {}),
                ...(errorReason === undefined ? {} : { reason: errorReason }),
                ...(errorKind === undefined ? {} : { retryable: isRetryableBillingKind(errorKind) }),
              }),
            })
          })
          return result
        }
      : undefined)

  // 钱包-03：上一次兑换留下的 pending 记录必须有人对账（否则「处理中」永久悬空）
  // 先取到局部常量再包成闭包：可选成员在闭包里会丢收窄（TS2722）
  const listPendingRedeemKeysFn = walletService?.listPendingRedeemKeys
  const reconcilePendingRedeemFn = walletService?.reconcilePendingRedeem

  const listPendingRedeemKeysImpl: WalletRuntimeDeps['listPendingRedeemKeys'] =
    overrides.listPendingRedeemKeys ??
    fromContainer.listPendingRedeemKeys ??
    (listPendingRedeemKeysFn === undefined ? undefined : async () => listPendingRedeemKeysFn())

  const reconcilePendingRedeemImpl: WalletRuntimeDeps['reconcilePendingRedeem'] =
    overrides.reconcilePendingRedeem ??
    fromContainer.reconcilePendingRedeem ??
    (reconcilePendingRedeemFn === undefined
      ? undefined
      : async (localKey: string) => reconcilePendingRedeemFn(localKey))

  const pendingRedeemReconcileDeps:
    | Pick<WalletRuntimeDeps, 'listPendingRedeemKeys' | 'reconcilePendingRedeem'>
    | undefined =
    listPendingRedeemKeysImpl === undefined && reconcilePendingRedeemImpl === undefined
      ? undefined
      : {
          ...(listPendingRedeemKeysImpl === undefined ? {} : { listPendingRedeemKeys: listPendingRedeemKeysImpl }),
          ...(reconcilePendingRedeemImpl === undefined ? {} : { reconcilePendingRedeem: reconcilePendingRedeemImpl }),
        }

  const autoStartCheckout: WalletRuntimeDeps['startCheckout'] =
    overrides.startCheckout ??
    fromContainer.startCheckout ??
    (typeof purchasesService?.startCheckout === 'function'
      ? async () => {
          const startedAt = Date.now()
          const result = await purchasesService.startCheckout()
          const data = result.ok ? result.data : undefined
          const errorKind = result.ok ? undefined : result.error.kind
          const errorReason = errorKind === undefined ? undefined : reasonOfBillingError(errorKind)
          const opened = data !== undefined && data.opened
          const cancelled = data !== undefined && !data.opened && data.reason === 'cancelled'
          // #312 发起支付节点（quota.pay）：只记「收银台开没开 / 为什么没开」。
          // 支付链接带签名查询串，**绝不进日志**（采集层虽会把完整 URL 压成 path，仍不该写进去）。
          logSafely(() =>
            record(opened ? 'nav' : 'warning', opened ? 'info' : 'warn', opened ? 'wallet: checkout opened' : 'wallet: checkout not opened', {
              result: data === undefined ? (errorKind ?? 'error') : data.opened ? 'opened' : data.reason,
              ...buildMeta({
                flow: 'quota',
                stage: 'quota.pay',
                attempt: 1,
                status: opened ? 'ok' : cancelled ? 'aborted' : 'rejected',
                durationMs: Date.now() - startedAt,
                ...(cancelled ? { reason: REASON.cancelled, retryable: true } : {}),
                ...(!cancelled && errorReason !== undefined ? { reason: errorReason } : {}),
                ...(!cancelled && errorKind !== undefined ? { retryable: isRetryableBillingKind(errorKind) } : {}),
              }),
            })
          )
          return result
        }
      : undefined)

  const autoHandleCheckoutReturn: WalletRuntimeDeps['handleCheckoutReturn'] =
    overrides.handleCheckoutReturn ??
    fromContainer.handleCheckoutReturn ??
    (typeof purchasesService?.handleCheckoutReturn === 'function'
      ? async () => {
          const startedAt = Date.now()
          try {
            await purchasesService.handleCheckoutReturn()
            // #312 支付回前台对账节点（quota.order）：订单/额度重算成功。
            // 注意这里**不兑换**任何东西（S7 零自动兑换），只记「对账跑完了」。
            logSafely(() =>
              record('nav', 'info', 'wallet: checkout return reconciled', {
                result: 'reconciled',
                ...buildMeta({ flow: 'quota', stage: 'quota.order', attempt: 1, status: 'ok', durationMs: Date.now() - startedAt }),
              })
            )
          } catch (error) {
            logSafely(() =>
              recordError(
                'wallet: checkout return reconcile failed',
                {
                  result: 'reconcile-failed',
                  ...buildMeta({ flow: 'quota', stage: 'quota.order', attempt: 1, status: 'error', durationMs: Date.now() - startedAt, retryable: true }),
                },
                error
              )
            )
            // 与改造前同语义：错误继续抛给上层（`runWalletPayReturn` 吞掉，不阻断后续事实加载）
            throw error
          }
        }
      : undefined)

  return {
    ...fromContainer,
    ...overrides,
    ...(onBillingAnomaly === undefined ? {} : { onBillingAnomaly }),
    ...(autoReadInitialBalance === undefined ? {} : { readInitialBalance: autoReadInitialBalance }),
    ...(autoRestoreCachedBalance === undefined ? {} : { restoreCachedBalance: autoRestoreCachedBalance }),
    ...(autoLoadWalletFacts === undefined ? {} : { loadWalletFacts: autoLoadWalletFacts }),
    readOrderCardCode: overrides.readOrderCardCode ?? fromContainer.readOrderCardCode ?? ((id: string) => orderCodeById.get(id) ?? null),
    ...(manualRedeemCard === undefined ? {} : { redeemCard: manualRedeemCard }),
    ...(pendingRedeemReconcileDeps === undefined ? {} : pendingRedeemReconcileDeps),
    ...(autoStartCheckout === undefined ? {} : { startCheckout: autoStartCheckout }),
    ...(autoHandleCheckoutReturn === undefined ? {} : { handleCheckoutReturn: autoHandleCheckoutReturn }),
  }
}

// ───────────────────────────── 控制器函数 ─────────────────────────────

const EMPTY_FACTS: WalletFactsSnapshot = {
  balanceUsd: null,
  balanceUpdatedAtMs: null,
  orders: [],
  errorKey: null,
  errorKind: null,
  errorRequestId: null,
  errorStatus: null,
  cardsErrorKey: null,
  usageErrorKey: null,
  usageErrorKind: null,
  usageErrorRequestId: null,
  usageErrorStatus: null,
}

/**
 * 打开钱包时的启动加载控制器（仅刷新余额与订单，零自动兑换）。
 */
export const runWalletStartup = async (
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
): Promise<RunWalletStartupOutcome> => {
  let facts: WalletFactsSnapshot = EMPTY_FACTS
  let loaded = false
  let liveBalanceDelivered = false

  // 缓存先行占位：与网络刷新并行启动，慢缓存绝不覆盖已返回的服务端余额（S6）
  const cacheTask: Promise<void> =
    typeof deps.restoreCachedBalance === 'function'
      ? deps
          .restoreCachedBalance()
          .then((cached) => {
            if (!liveBalanceDelivered && cached.balanceUsd !== null && Number.isFinite(cached.balanceUsd)) {
              dispatch({
                type: 'balance-refreshed',
                balanceUsd: cached.balanceUsd,
                balanceUpdatedAtMs: cached.balanceUpdatedAtMs,
              })
            }
          })
          .catch(() => undefined)
      : Promise.resolve()

  if (typeof deps.loadWalletFacts === 'function') {
    try {
      facts = await deps.loadWalletFacts({
        onBalanceReady: (balance) => {
          liveBalanceDelivered = true
          if (balance.balanceUsd !== null && !Number.isFinite(balance.balanceUsd)) {
            return
          }
          dispatch({
            type: 'balance-refreshed',
            balanceUsd: balance.balanceUsd,
            balanceUpdatedAtMs: balance.balanceUpdatedAtMs,
          })
        },
      })
      loaded = true
    } catch {
      facts = { ...EMPTY_FACTS, errorKey: 'consumeErrUnknown' }
    }
  }

  liveBalanceDelivered = true
  void cacheTask

  let balanceUsd = facts.balanceUsd
  if (balanceUsd !== null && !Number.isFinite(balanceUsd)) {
    emitAnomalySafely(deps.onBillingAnomaly, {
      kind: 'balance_or_usage_corrupt',
      requestId: facts.errorRequestId ?? null,
      httpStatus: facts.errorStatus ?? null,
      detail: 'startup_balance_non_finite',
    })
    balanceUsd = null
  }
  if (
    facts.usage !== undefined &&
    facts.usage.some((item) => item.costUsd !== null && !Number.isFinite(item.costUsd))
  ) {
    emitAnomalySafely(deps.onBillingAnomaly, {
      kind: 'balance_or_usage_corrupt',
      requestId: facts.usageErrorRequestId ?? null,
      httpStatus: facts.usageErrorStatus ?? null,
      detail: 'startup_usage_non_finite',
    })
  }

  dispatch({
    type: 'loaded',
    balanceUsd,
    balanceUpdatedAtMs: facts.balanceUpdatedAtMs,
    orders: facts.orders,
    ...(facts.usage === undefined ? {} : { usage: facts.usage }),
    errorKey: facts.errorKey,
    ...(typeof facts.cardsErrorKey === 'string' ? { cardsErrorKey: facts.cardsErrorKey } : {}),
    ...(facts.cardsErrorRetryable === undefined ? {} : { cardsErrorRetryable: facts.cardsErrorRetryable }),
  })

  return {
    loaded,
    balanceUsd,
    orders: facts.orders,
    errorKey: facts.errorKey,
    errorKind: facts.errorKind ?? null,
    errorRequestId: facts.errorRequestId ?? null,
    errorStatus: facts.errorStatus ?? null,
    cardsErrorKey: facts.cardsErrorKey ?? null,
    usageErrorKey: facts.usageErrorKey ?? null,
    usageErrorKind: facts.usageErrorKind ?? null,
    usageErrorRequestId: facts.usageErrorRequestId ?? null,
    usageErrorStatus: facts.usageErrorStatus ?? null,
  }
}

/**
 * 支付切回前台对账控制器（S7）：仅刷新订单与余额，绝不自动兑换。
 */
export const runWalletPayReturn = async (
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
): Promise<RunWalletPayReturnOutcome> => {
  const plan = planCheckoutReturn()
  dispatch({ type: 'pay-return', plan })

  if (typeof deps.handleCheckoutReturn === 'function') {
    try {
      await deps.handleCheckoutReturn()
    } catch {
      // 切回刷新失败不阻断后续事实加载
    }
  }

  const startup = await runWalletStartup(dispatch, deps)
  return {
    plan,
    refreshed: startup.loaded,
  }
}

const defaultPayReturnSchedule: PayReturnSchedule = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs)
  return () => {
    clearTimeout(handle)
  }
}

const waitForPayReturnDelay = (
  schedule: PayReturnSchedule,
  delayMs: number,
  signal: PayReturnBackoffSignal | undefined,
): Promise<boolean> => {
  if (signal?.cancelled) {
    return Promise.resolve(false)
  }
  if (delayMs <= 0) {
    return Promise.resolve(true)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    let cancelTimer: (() => void) | undefined
    let unsubscribeSignal: (() => void) | undefined

    const finish = (proceed: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      unsubscribeSignal?.()
      resolve(proceed)
    }

    if (typeof signal?.onCancel === 'function') {
      unsubscribeSignal = signal.onCancel(() => {
        cancelTimer?.()
        finish(false)
      })
    }

    if (signal?.cancelled || settled) {
      finish(false)
      return
    }

    cancelTimer = schedule(() => {
      finish(!signal?.cancelled)
    }, delayMs)
  })
}

/**
 * 支付回跳退避只读对账控制器（`0ms → 2000ms → 5000ms → 10000ms`，最多 4 次，全程 0 次自动兑换）。
 *
 * 终止条件：
 * 1. 目标或最新 `pending` 订单推进到 `paid` / `fulfilled` 或明确 `failed`；
 * 2. 传入的 `signal` 被取消（组件卸载或开启新一轮充值）；
 * 3. 完成全部 4 次查询后仍为 `pending`，收起轮询并上报 `pay_return_still_pending`。
 */
export const runWalletPayReturnWithBackoff = async (
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
  options: RunWalletPayReturnWithBackoffOptions = {},
): Promise<RunWalletPayReturnWithBackoffOutcome> => {
  const plan = planCheckoutReturn()
  const delays = options.delaysMs ?? PAY_RETURN_BACKOFF_DELAYS_MS
  const schedule = options.schedule ?? deps.schedule ?? defaultPayReturnSchedule
  const signal = options.signal
  const claimsPaid = payReturnQueryClaimsPaid(options.payReturnQuery)

  dispatch({ type: 'pay-return', plan })

  if (signal?.cancelled) {
    return { plan, attempts: 0, outcome: 'cancelled', orderId: options.targetOrderId ?? null, refreshed: false }
  }

  let trackedOrderId: string | null = options.targetOrderId ?? null
  let attempts = 0
  let lastRefreshed = false
  let lastRequestId: string | null = null
  let lastHttpStatus: number | null = null
  let lastErrorKind: string | null = null
  let clientClaimRejectedReported = false

  for (let i = 0; i < delays.length; i += 1) {
    const delayMs = delays[i] ?? 0
    const proceed = await waitForPayReturnDelay(schedule, delayMs, signal)
    if (!proceed || signal?.cancelled) {
      dispatch({ type: 'pay-return-reconcile', reconcile: null })
      return { plan, attempts, outcome: 'cancelled', orderId: trackedOrderId, refreshed: lastRefreshed }
    }

    attempts += 1
    dispatch({
      type: 'pay-return-reconcile',
      reconcile: { status: 'checking', attempt: attempts, maxAttempts: delays.length },
    })

    if (typeof deps.handleCheckoutReturn === 'function') {
      try {
        await deps.handleCheckoutReturn()
      } catch {
        // 切回刷新失败不阻断后续只读查单
      }
    }

    if (signal?.cancelled) {
      dispatch({ type: 'pay-return-reconcile', reconcile: null })
      return { plan, attempts, outcome: 'cancelled', orderId: trackedOrderId, refreshed: lastRefreshed }
    }

    const startup = await runWalletStartup(dispatch, deps)
    lastRefreshed = startup.loaded
    lastRequestId = startup.errorRequestId ?? lastRequestId
    lastHttpStatus = startup.errorStatus ?? lastHttpStatus
    lastErrorKind = startup.errorKind ?? lastErrorKind

    if (signal?.cancelled) {
      dispatch({ type: 'pay-return-reconcile', reconcile: null })
      return { plan, attempts, outcome: 'cancelled', orderId: trackedOrderId, refreshed: lastRefreshed }
    }

    const verdict = evaluatePayReturnSnapshot(startup.orders, {
      targetOrderId: options.targetOrderId,
      trackedOrderId,
      baselineOrders: options.baselineOrders,
    })
    if (verdict.orderId !== null) {
      trackedOrderId = verdict.orderId
    }

    if (verdict.resolution === 'paid') {
      dispatch({
        type: 'pay-return-reconcile',
        reconcile: { status: 'settled', outcome: 'paid', orderId: verdict.orderId },
      })
      return { plan, attempts, outcome: 'paid', orderId: verdict.orderId, refreshed: lastRefreshed }
    }

    if (verdict.resolution === 'failed') {
      if (claimsPaid && !clientClaimRejectedReported) {
        clientClaimRejectedReported = true
        emitAnomalySafely(deps.onBillingAnomaly, {
          kind: 'client_claim_rejected',
          orderId: verdict.orderId,
          requestId: lastRequestId,
          httpStatus: lastHttpStatus,
          detail: 'pay_return_query_claimed_paid_but_order_failed',
        })
      }
      dispatch({
        type: 'pay-return-reconcile',
        reconcile: { status: 'settled', outcome: 'failed', orderId: verdict.orderId },
      })
      return { plan, attempts, outcome: 'failed', orderId: verdict.orderId, refreshed: lastRefreshed }
    }
  }

  emitAnomalySafely(deps.onBillingAnomaly, {
    kind: 'pay_return_still_pending',
    orderId: trackedOrderId,
    requestId: lastRequestId,
    httpStatus: lastHttpStatus,
    detail: lastErrorKind ?? 'still_pending_after_backoff',
  })
  if (claimsPaid) {
    emitAnomalySafely(deps.onBillingAnomaly, {
      kind: 'checkout_unverified',
      orderId: trackedOrderId,
      requestId: lastRequestId,
      httpStatus: lastHttpStatus,
      detail: 'pay_return_query_claimed_paid_unverified',
    })
  }

  dispatch({
    type: 'pay-return-reconcile',
    reconcile: {
      status: 'still-pending',
      orderId: trackedOrderId,
      requestId: lastRequestId,
      errorKind: lastErrorKind ?? 'pay_return_still_pending',
    },
  })

  return {
    plan,
    attempts,
    outcome: 'still-pending',
    orderId: trackedOrderId,
    refreshed: lastRefreshed,
  }
}

// ───────────────────── 钱包-03：pending 兑换对账控制器 ─────────────────────

/** 一次最多对账几条 pending 记录（防「历史 pending 堆积」把首屏拖慢） */
export const MAX_PENDING_REDEEM_RECONCILE = 3

export type PendingRedeemReconcileOutcome = {
  /** 读到并尝试处理的 pending 条数 */
  readonly checked: number
  /** 实际发出的对账请求数（无 pending 时必须是 0） */
  readonly requests: number
  /** 收敛成「已到账」的条数 */
  readonly credited: number
  /** 仍未明确（需人工确认 / 对账不可用 / 请求失败）的条数 */
  readonly stillUnknown: number
}

const stillUnknownFeedback = (diag?: {
  readonly orderId?: string | null
  readonly requestId?: string | null
  readonly errorKind?: string | null
}): WalletEvent => ({
  type: 'redeem-feedback',
  redeem: {
    kind: 'needs-manual-confirm',
    noticeKey: 'wallet.redeemStillUnknown',
    ...(diag?.orderId ? { orderId: diag.orderId } : {}),
    ...(diag?.requestId ? { requestId: diag.requestId } : {}),
    ...(diag?.errorKind ? { errorKind: diag.errorKind } : {}),
  },
  toast: null,
})

/**
 * 冷启动 / 进钱包时对上次兑换遗留的 pending 记录跑一次对账。
 *
 * 为什么必须有这个控制器：兑换超时或服务端返回 `processing` 时，`WalletService` 会落一条
 * `status: 'pending'` 的幂等记录并「0 自动重试」。以前没有任何生产代码把它读出来，于是
 * 界面停在一次性的「处理中」提示上——重启后连提示都没有，用户永远不知道卡密到账没有。
 *
 * 纪律：
 * - **没有 pending 时一次请求都不发**（不能为了「看起来在工作」去打接口）；
 * - 结果只报「已到账 / 仍在确认中」，不猜成功；到账金额只取面额（`addedUsd`），
 *   **绝不**回落成账户总余额（钱包-04）；
 * - 单条失败不影响其余记录，异常一律吞掉，绝不阻断钱包首屏。
 */
export const runWalletPendingRedeemReconcile = async (
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
): Promise<PendingRedeemReconcileOutcome> => {
  const empty: PendingRedeemReconcileOutcome = { checked: 0, requests: 0, credited: 0, stillUnknown: 0 }
  const { listPendingRedeemKeys, reconcilePendingRedeem } = deps
  if (typeof listPendingRedeemKeys !== 'function' || typeof reconcilePendingRedeem !== 'function') {
    return empty
  }

  let keys: readonly string[] = []
  try {
    keys = await listPendingRedeemKeys()
  } catch {
    return empty
  }
  if (!Array.isArray(keys) || keys.length === 0) {
    return empty
  }

  let checked = 0
  let requests = 0
  let credited = 0
  let stillUnknown = 0

  for (const localKey of keys.slice(0, MAX_PENDING_REDEEM_RECONCILE)) {
    checked += 1
    requests += 1
    let result
    try {
      result = await reconcilePendingRedeem(localKey)
    } catch {
      stillUnknown += 1
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'pending_redeem_stuck',
        orderId: localKey,
        detail: 'reconcile_threw',
      })
      dispatch(stillUnknownFeedback({ orderId: localKey, errorKind: 'pending_redeem_stuck' }))
      continue
    }
    if (result === null || result === undefined) {
      stillUnknown += 1
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'pending_redeem_stuck',
        orderId: localKey,
        detail: 'reconcile_empty_result',
      })
      dispatch(stillUnknownFeedback({ orderId: localKey, errorKind: 'pending_redeem_stuck' }))
      continue
    }
    if (!result.ok) {
      // 对账这一步自己失败（网络/鉴权）：不谎称到账，记录仍在 pending，下次再试
      stillUnknown += 1
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'pending_redeem_stuck',
        orderId: localKey,
        requestId: result.error.requestId ?? null,
        httpStatus: result.error.status ?? null,
        detail: result.error.kind,
      })
      dispatch(
        stillUnknownFeedback({
          orderId: localKey,
          requestId: result.error.requestId ?? null,
          errorKind: result.error.kind,
        }),
      )
      continue
    }
    const outcome = result.data
    if (outcome.status === 'credited' || outcome.status === 'reconciled_credited') {
      credited += 1
      const addedUsd =
        typeof outcome.addedUsd === 'number' && Number.isFinite(outcome.addedUsd) ? outcome.addedUsd : null
      dispatch({
        type: 'redeem-feedback',
        redeem: {
          kind: 'credited',
          noticeKey: 'wallet.redeemReconciledCredited',
          amountText: addedUsd === null ? null : formatBalanceYuanWithSymbol(addedUsd),
        },
        toast: null,
      })
      continue
    }
    stillUnknown += 1
    emitAnomalySafely(deps.onBillingAnomaly, {
      kind: 'pending_redeem_stuck',
      orderId: localKey,
      requestId: result.requestId ?? null,
      detail: outcome.status,
    })
    dispatch(
      stillUnknownFeedback({
        orderId: localKey,
        requestId: result.requestId ?? null,
        errorKind: 'pending_redeem_stuck',
      }),
    )
  }

  return { checked, requests, credited, stillUnknown }
}
