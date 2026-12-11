/**
 * `@jingluo/billing` 账单与钱包域类型契约。
 *
 * 零平台依赖（纯 ESNext）：不引入 DOM / Node / React / Expo / Capacitor 类型。
 */

export interface BalanceProjection {
  readonly amountUsd: number | null
  readonly source: 'server' | 'cache' | 'pending'
  readonly authoritative: boolean
  readonly asOfMs: number | null
  readonly note: string
}

export type KeyUsageSummary =
  | {
      readonly kind: 'quota_limited'
      readonly limitUsd: number
      readonly usedUsd: number
      readonly remainingUsd: number
      readonly unit: 'USD'
      readonly rateLimits: readonly unknown[]
    }
  | {
      readonly kind: 'subscription'
      readonly dailyUsageUsd: number | null
      readonly raw: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'balance'
      readonly balanceUsd: number | null
      readonly remainingUsd: number | null
      readonly unit: 'USD'
    }
  | {
      readonly kind: 'no_model_key'
    }

export interface RedeemHistoryEntry {
  readonly code: string | null
  readonly type: string | null
  readonly valueUsd: number | null
  readonly usedAtMs: number | null
}

export type RedeemOutcomeStatus =
  | 'credited'
  | 'processing'
  | 'reconciled_credited'
  | 'unknown_needs_manual_confirm'

export type RedeemOutcome =
  | {
      readonly status: 'credited'
      readonly localKey: string
      readonly cardTail4: string
      readonly balanceUsd: number | null
      readonly addedUsd: number | null
      readonly note: string
    }
  | {
      readonly status: 'processing'
      readonly localKey: string
      readonly cardTail4: string
      readonly note: string
    }
  | {
      readonly status: 'reconciled_credited'
      readonly localKey: string
      readonly cardTail4: string
      readonly balanceUsd: number | null
      readonly addedUsd: number | null
      readonly note: string
    }
  | {
      readonly status: 'unknown_needs_manual_confirm'
      readonly localKey: string
      readonly cardTail4: string
      readonly note: string
    }

export interface PlanItem {
  readonly id: string
  readonly name: string
  readonly priceYuan: number
  readonly enabled: boolean
  readonly description?: string
}

export interface PayLinkResult {
  readonly url: string
  readonly note: string
}

/**
 * 订单状态。
 *
 * `unknown`（审计 08-wallet 钱包-06）：服务端回了我们不认识的状态串时**保留「未知」**，
 * 不许压成 `created` —— 压成 created 会让界面显示「待支付」，用户照着再付一次。
 *
 * `refunded`（同上）：契约没写退款态，但服务端可能返回；单独列出来是为了让界面说「已退款」
 * 而不是「待支付」。两个值都是**只读扩展**，旧值语义不变，历史落库数据不需要迁移。
 */
export type OrderStatus =
  | 'created'
  | 'paying'
  | 'paid'
  | 'fulfilled'
  | 'expired'
  | 'failed'
  | 'refunded'
  | 'unknown'

export interface OrderSnapshot {
  readonly orderId: string
  readonly planId: string
  readonly status: OrderStatus
  readonly amountYuan: number
  /**
   * `false` = 服务端这一条**没有**给出可解析的金额（字段缺失/改名/非法）。
   *
   * 加这个布尔而不是把 `amountYuan` 改成 `number | null`：快照会经 `BillingStoragePort`
   * 落库（sqlite 列是数字），改成可空会波及存储适配层。缺省（undefined）按「已知」处理，
   * 历史数据不需要迁移。界面读到 `false` 时渲染 `—`，绝不显示 `¥0.00`（钱包-05）。
   */
  readonly amountYuanKnown?: boolean
  readonly payUrl: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly revision: number
}

export interface PaymentCallback {
  readonly callbackId: string
  readonly orderId: string
  readonly paidAtMs: number
  readonly paidYuan: number
  readonly signatureVerified: boolean
}

export type CallbackReason =
  | 'applied'
  | 'duplicate'
  | 'unknownOrder'
  | 'rejectedSignature'
  | 'illegalTransition'

export interface CallbackOutcome {
  readonly applied: boolean
  readonly reason: CallbackReason
  readonly order: OrderSnapshot | null
  readonly balanceRefreshRequested: boolean
}

export type IdempotencyKind =
  | 'create_order'
  | 'pay_link'
  | 'callback'
  | 'redeem_local'
  | 'compensation'

export type IdempotencyStatus = 'pending' | 'settled' | 'failed'

export interface IdempotencyRecord {
  readonly idemKey: string
  readonly kind: IdempotencyKind
  readonly status: IdempotencyStatus
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export type CompensationStepCode =
  | 'queryOrderAgain'
  | 'openSupportTicket'
  | 'requestRefundReview'

export interface CompensationStep {
  readonly code: CompensationStepCode
  readonly note: string
}

export interface CompensationRecord {
  readonly orderId: string
  readonly steps: readonly CompensationStep[]
  readonly recordedAtMs: number
}

export type BillingErrorKind =
  | 'network'
  | 'timeout'
  | 'unauthorized'
  | 'noSession'
  | 'noModelKey'
  | 'invalidCard'
  | 'cardAlreadyUsed'
  | 'invalidPayUrl'
  | 'fakeCheckoutForbidden'
  | 'invalidTransition'
  | 'notFound'
  | 'rateLimited'
  | 'server'
  | 'badResponse'
  | 'cancelled'

export interface BillingErrorBody {
  readonly kind: BillingErrorKind
  readonly i18nKey: string
  readonly status?: number
  readonly retryAfterSec?: number | null
  readonly requestId?: string
}

export type BillingAnomalyKind =
  | 'checkout_unverified'
  | 'client_claim_rejected'
  | 'pay_return_still_pending'
  | 'pending_redeem_stuck'
  | 'balance_or_usage_corrupt'

export interface BillingAnomalyEvent {
  readonly kind: BillingAnomalyKind
  readonly orderId?: string | null
  readonly requestId?: string | null
  readonly httpStatus?: number | null
  readonly detail?: string
}

export type OnBillingAnomaly = (event: BillingAnomalyEvent) => void

export interface UsageRecord {
  readonly id: string
  readonly model: string
  /**
   * 该次调用花费（元）。`null` = 服务端这一条没给可解析的成本 —— 界面渲染 `—`。
   *
   * 审计 08-wallet 钱包-05：原先缺失时兜成 0，界面打印 `−¥0.0000`，等于告诉用户「这次没花钱」。
   */
  readonly costUsd: number | null
  readonly createdAtMs: number
}

export interface CardOrderRecord {
  readonly orderId: string
  readonly status: OrderStatus
  /** `null` = 服务端没给可解析金额（缺失/改名/非法），界面渲染 `—`，不是 `¥0.00` */
  readonly amountYuan: number | null
  /** `null` 同上；实际实付金额优先取它 */
  readonly payAmountYuan: number | null
  readonly rechargeCode?: string
  readonly createdAtMs: number | null
}

export type BillingResult<T> =
  | { readonly ok: true; readonly data: T; readonly requestId?: string }
  | { readonly ok: false; readonly error: BillingErrorBody }
