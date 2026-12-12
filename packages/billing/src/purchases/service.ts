/**
 * 持久化订单与支付服务（`createPurchasesService`）。
 *
 * 严格约束：
 * - S1：除非显式传入 `allowFakeCheckoutForTests: true`，构造期强制执行 `assertProductionCheckoutPort(deps.checkout)`。
 * - S5：订单快照、回调幂等键（`callback:<callbackId>`）与补偿记录全部经 `BillingStoragePort` 持久化，重启可恢复防重放。
 * - S7：`handleCheckoutReturn()` 仅刷新订单并调用 `onBalanceRefreshRequested()`，0 次自动兑换。
 * - 切号 / 登出防串号：订阅 `session.onSessionChanged`，立即递增代次计数器并清空内存态，
 *   所有异步方法在 `storage` 写入前后均校验 `isStale(gen, accountId)`。
 */
import type { PayGateway, PayOrdersResult } from '../gateway/payGateway.js'
import type {
  AuthSessionProvider,
  BillingStoragePort,
  CheckoutPort,
  ClockPort,
} from '../ports.js'
import {
  InvalidPayUrlError,
  assertProductionCheckoutPort,
  requireHttpsPayUrl,
} from '../security/redact.js'
import type {
  BillingAnomalyEvent,
  BillingErrorBody,
  BillingResult,
  CallbackOutcome,
  CompensationRecord,
  CompensationStepCode,
  OnBillingAnomaly,
  OrderSnapshot,
  PaymentCallback,
  PlanItem,
} from '../types.js'
import { adoptServerOrder } from './pure/orderMachine.js'
import { planCheckoutReturn } from './pure/returnPolicy.js'

export interface PurchasesServiceDeps {
  readonly payGateway: PayGateway
  readonly session: AuthSessionProvider
  readonly storage: BillingStoragePort
  readonly checkout: CheckoutPort
  readonly clock: ClockPort
  readonly onBalanceRefreshRequested: () => Promise<void>
  /**
   * 服务端快照被状态机拒收时的出口（审计 08-wallet 钱包-02）。
   *
   * 「本地已过期、服务端说已支付」这类迁移以前是 `continue` 静默丢弃：既不落库、不刷新余额，
   * 也没有任何痕迹。现在把这件事报给装配层去记日志，运维才有可能看出「用户付了钱但界面说过期」。
   * 缺省不传 = 不记（纯函数库里没有日志设施）。
   */
  readonly onOrderTransitionRejected?: (info: {
    readonly orderId: string
    readonly localStatus: string
    readonly incomingStatus: string
    readonly reason: 'illegalTransition'
  }) => void
  readonly onBillingAnomaly?: OnBillingAnomaly
  readonly allowFakeCheckoutForTests?: boolean
  /** 固定卡密购买页直跳 URL（未传或为空时走 `payGateway.fetchPayLink()`） */
  readonly directCheckoutUrl?: string
}

export type StartCheckoutData =
  | { readonly opened: true; readonly url: string }
  | {
      readonly opened: false
      readonly reason: 'cancelled' | 'unavailable' | 'invalidUrl' | 'inFlight'
    }

export interface PurchasesService {
  hydrateFromStorage(): Promise<void>
  listPlans(): Promise<BillingResult<readonly PlanItem[]>>
  startCheckout(): Promise<BillingResult<StartCheckoutData>>
  handleCheckoutReturn(): Promise<void>
  refreshOrders(): Promise<BillingResult<PayOrdersResult>>
  applyVerifiedCallback(callback: PaymentCallback): Promise<CallbackOutcome>
  recordCompensation(
    orderId: string,
    steps: readonly { readonly code: CompensationStepCode; readonly note: string }[],
  ): Promise<CompensationRecord | null>
  getOrders(): readonly OrderSnapshot[]
  getCompensations(): readonly CompensationRecord[]
  dispose(): void
}

/**
 * 生产容器对外暴露的**受限视图**：从类型上摘掉 `applyVerifiedCallback`。
 *
 * 为什么必须摘：这个方法只信任调用方传进来的布尔 `signatureVerified`（`service.ts` 内不做验签），
 * 谁能调到它就能「宣告某订单已付」。移动端没有任何可信 host 边界在做回调验签（支付结果一律以
 * 服务端订单查询为准），所以它不能出现在 `features.purchases.service` 上。
 *
 * 类型摘掉还不够：**运行时也必须不可见**（`Object.keys` / `in` 都不该有它）。
 * 收窄动作落在装配层（`apps/mobile/src/shell/adapters/purchasesDeps.ts` 逐成员转发构造视图），
 * 本类型是两侧共用的唯一口径 —— 别处再写一份 `Omit<...>` 就会漂。
 */
export type PurchasesServiceView = Omit<PurchasesService, 'applyVerifiedCallback'>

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
    // 安全旁路：上报回调抛错不得影响订单服务
  }
}

const noSessionError: BillingErrorBody = {
  kind: 'noSession',
  i18nKey: 'consumeErrUnauthorized',
}

const cancelledError: BillingErrorBody = {
  kind: 'cancelled',
  i18nKey: 'consumeErrCancelled',
}

export const createPurchasesService = (deps: PurchasesServiceDeps): PurchasesService => {
  if (deps.allowFakeCheckoutForTests !== true) {
    assertProductionCheckoutPort(deps.checkout)
  }

  let generation = 0
  let currentAccountId: string | null = deps.session.getAccountId()
  let orders = new Map<string, OrderSnapshot>()
  let compensations: CompensationRecord[] = []
  let inFlightCheckout = false
  const inFlightCallbackIds = new Set<string>()

  const isStale = (expectedGen: number, expectedAccountId: string): boolean =>
    expectedGen !== generation || deps.session.getAccountId() !== expectedAccountId

  const resetInMemoryState = (nextAccountId: string | null): void => {
    generation += 1
    currentAccountId = nextAccountId
    orders = new Map<string, OrderSnapshot>()
    compensations = []
    inFlightCheckout = false
    inFlightCallbackIds.clear()
  }

  const unsubscribeSession = deps.session.onSessionChanged((event) => {
    if (event.type === 'signedOut' || event.type === 'switched') {
      resetInMemoryState(event.accountId)
      return
    }
    if (event.type === 'signedIn' && event.accountId !== currentAccountId) {
      resetInMemoryState(event.accountId)
    }
  })

  const refreshOrdersImpl = async (): Promise<BillingResult<PayOrdersResult>> => {
    const accountId = deps.session.getAccountId()
    if (!accountId) {
      return { ok: false, error: noSessionError }
    }
    const gen = generation
    const res = await deps.payGateway.listOrders()
    if (isStale(gen, accountId)) {
      return { ok: false, error: cancelledError }
    }
    if (!res.ok) {
      return res
    }
    if (res.data.kind === 'no_model_key') {
      return res
    }

    const adoptedList: OrderSnapshot[] = []
    let newlyPaidOrFulfilled = false

    for (const incoming of res.data.orders) {
      const local = orders.get(incoming.orderId) ?? null
      // 来源声明为 `server`：本地终态（过期/失败）不许否决服务端后到的 paid/fulfilled（钱包-02）
      const merged = adoptServerOrder(local, incoming, { source: 'server' })
      if (!merged.ok) {
        if (deps.onOrderTransitionRejected !== undefined && local !== null) {
          deps.onOrderTransitionRejected({
            orderId: incoming.orderId,
            localStatus: local.status,
            incomingStatus: incoming.status,
            reason: merged.reason,
          })
        }
        emitAnomalySafely(deps.onBillingAnomaly, {
          kind: 'client_claim_rejected',
          orderId: incoming.orderId,
          requestId: res.requestId ?? null,
          detail: merged.reason,
        })
        continue
      }
      adoptedList.push(merged.order)
      const wasPaidOrFulfilled =
        local !== null && (local.status === 'paid' || local.status === 'fulfilled')
      const isNowPaidOrFulfilled =
        merged.order.status === 'paid' || merged.order.status === 'fulfilled'
      if (!wasPaidOrFulfilled && isNowPaidOrFulfilled) {
        newlyPaidOrFulfilled = true
      }
    }

    if (isStale(gen, accountId)) {
      return { ok: false, error: cancelledError }
    }
    if (adoptedList.length > 0) {
      await deps.storage.upsertOrders(accountId, adoptedList)
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
    }

    for (const order of adoptedList) {
      orders.set(order.orderId, order)
    }

    if (newlyPaidOrFulfilled) {
      await deps.onBalanceRefreshRequested()
    }

    return {
      ok: true,
      data: {
        kind: 'orders',
        orders: [...orders.values()],
        total: res.data.total,
      },
    }
  }

  const handleCheckoutReturnImpl = async (): Promise<void> => {
    const accountId = deps.session.getAccountId()
    if (!accountId) {
      return
    }
    const gen = generation
    const plan = planCheckoutReturn()
    if (plan.refreshOrders) {
      await refreshOrdersImpl()
    }
    if (isStale(gen, accountId)) {
      return
    }
    if (plan.refreshBalance) {
      await deps.onBalanceRefreshRequested()
    }
  }

  return {
    async hydrateFromStorage(): Promise<void> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return
      }
      const gen = generation
      const [cachedOrders, cachedCompensations] = await Promise.all([
        deps.storage.listCachedOrders(accountId),
        deps.storage.listCompensations(accountId),
      ])
      if (isStale(gen, accountId)) {
        return
      }
      const nextOrders = new Map<string, OrderSnapshot>()
      for (const order of cachedOrders) {
        nextOrders.set(order.orderId, order)
      }
      orders = nextOrders
      compensations = [...cachedCompensations]
    },

    listPlans(): Promise<BillingResult<readonly PlanItem[]>> {
      return deps.payGateway.listPlans()
    },

    async startCheckout(): Promise<BillingResult<StartCheckoutData>> {
      if (inFlightCheckout) {
        return { ok: true, data: { opened: false, reason: 'inFlight' } }
      }
      const gen = generation
      inFlightCheckout = true
      try {
        let targetUrl: string
        const directUrl =
          typeof deps.directCheckoutUrl === 'string' ? deps.directCheckoutUrl.trim() : ''
        if (directUrl.length > 0) {
          targetUrl = directUrl
        } else {
          const linkRes = await deps.payGateway.fetchPayLink()
          if (gen !== generation) {
            return { ok: false, error: cancelledError }
          }
          if (!linkRes.ok) {
            return linkRes
          }
          targetUrl = linkRes.data.url
        }

        let validatedUrl: string
        try {
          validatedUrl = requireHttpsPayUrl(targetUrl)
        } catch (error) {
          if (error instanceof InvalidPayUrlError) {
            return { ok: true, data: { opened: false, reason: 'invalidUrl' } }
          }
          throw error
        }

        const openRes = await deps.checkout.openCheckout(validatedUrl, () => {
          if (gen !== generation) {
            return
          }
          void handleCheckoutReturnImpl()
        })
        if (gen !== generation) {
          return { ok: false, error: cancelledError }
        }
        if (openRes.opened) {
          return { ok: true, data: { opened: true, url: validatedUrl } }
        }
        return { ok: true, data: { opened: false, reason: openRes.reason } }
      } finally {
        if (gen === generation) {
          inFlightCheckout = false
        }
      }
    },

    handleCheckoutReturn: handleCheckoutReturnImpl,

    refreshOrders: refreshOrdersImpl,

    async applyVerifiedCallback(callback: PaymentCallback): Promise<CallbackOutcome> {
      if (!callback.signatureVerified) {
        emitAnomalySafely(deps.onBillingAnomaly, {
          kind: 'client_claim_rejected',
          orderId: callback.orderId,
          detail: 'rejectedSignature',
        })
        return {
          applied: false,
          reason: 'rejectedSignature',
          order: null,
          balanceRefreshRequested: false,
        }
      }

      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return {
          applied: false,
          reason: 'unknownOrder',
          order: null,
          balanceRefreshRequested: false,
        }
      }

      const gen = generation
      const idemKey = `callback:${callback.callbackId}`
      const flightKey = `${accountId}:${idemKey}`
      // 同步占位：防止同一 callbackId 在 readIdempotency -> writeIdempotency 之间被并发重复应用
      if (inFlightCallbackIds.has(flightKey)) {
        return {
          applied: false,
          reason: 'duplicate',
          order: orders.get(callback.orderId) ?? null,
          balanceRefreshRequested: false,
        }
      }
      inFlightCallbackIds.add(flightKey)
      try {
        const existingIdem = await deps.storage.readIdempotency(accountId, idemKey)
        if (isStale(gen, accountId)) {
          return {
            applied: false,
            reason: 'unknownOrder',
            order: null,
            balanceRefreshRequested: false,
          }
        }
        if (existingIdem !== null) {
          return {
            applied: false,
            reason: 'duplicate',
            order: orders.get(callback.orderId) ?? null,
            balanceRefreshRequested: false,
          }
        }

        const localOrder = orders.get(callback.orderId) ?? null
        if (localOrder === null) {
          emitAnomalySafely(deps.onBillingAnomaly, {
            kind: 'checkout_unverified',
            orderId: callback.orderId,
            detail: 'unknownOrder',
          })
          return {
            applied: false,
            reason: 'unknownOrder',
            order: null,
            balanceRefreshRequested: false,
          }
        }

        const incoming: OrderSnapshot = {
          ...localOrder,
          status: 'paid',
          amountYuan: callback.paidYuan,
          updatedAtMs: Math.max(localOrder.updatedAtMs, callback.paidAtMs),
        }
        // 已验签的支付回调同样是服务端权威事实：本地过期判定不许把「钱已收到」顶回去（钱包-02）
        const adopted = adoptServerOrder(localOrder, incoming, { source: 'server' })
        if (!adopted.ok) {
          emitAnomalySafely(deps.onBillingAnomaly, {
            kind: 'client_claim_rejected',
            orderId: callback.orderId,
            detail: 'illegalTransition',
          })
          return {
            applied: false,
            reason: 'illegalTransition',
            order: localOrder,
            balanceRefreshRequested: false,
          }
        }

        if (isStale(gen, accountId)) {
          return {
            applied: false,
            reason: 'unknownOrder',
            order: null,
            balanceRefreshRequested: false,
          }
        }

        const nowMs = deps.clock.nowMs()
        await deps.storage.writeIdempotency(accountId, {
          idemKey,
          kind: 'callback',
          status: 'settled',
          payload: {
            callbackId: callback.callbackId,
            orderId: callback.orderId,
            paidAtMs: callback.paidAtMs,
            paidYuan: callback.paidYuan,
          },
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        })
        if (isStale(gen, accountId)) {
          return {
            applied: false,
            reason: 'unknownOrder',
            order: null,
            balanceRefreshRequested: false,
          }
        }

        await deps.storage.upsertOrders(accountId, [adopted.order])
        if (isStale(gen, accountId)) {
          return {
            applied: false,
            reason: 'unknownOrder',
            order: null,
            balanceRefreshRequested: false,
          }
        }

        orders.set(adopted.order.orderId, adopted.order)
        await deps.onBalanceRefreshRequested()

        return {
          applied: true,
          reason: 'applied',
          order: adopted.order,
          balanceRefreshRequested: true,
        }
      } finally {
        inFlightCallbackIds.delete(flightKey)
      }
    },

    async recordCompensation(orderId, steps): Promise<CompensationRecord | null> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return null
      }
      const gen = generation
      const recordedAtMs = deps.clock.nowMs()
      const record: CompensationRecord = {
        orderId,
        steps: [...steps],
        recordedAtMs,
      }

      if (isStale(gen, accountId)) {
        return null
      }
      await deps.storage.writeCompensation(accountId, record)
      if (isStale(gen, accountId)) {
        return null
      }

      await deps.storage.writeIdempotency(accountId, {
        idemKey: `compensation:${orderId}:${recordedAtMs}`,
        kind: 'compensation',
        status: 'settled',
        payload: {
          orderId,
          stepCodes: steps.map((step) => step.code),
          recordedAtMs,
        },
        createdAtMs: recordedAtMs,
        updatedAtMs: recordedAtMs,
      })
      if (isStale(gen, accountId)) {
        return null
      }

      compensations = [...compensations, record]
      return record
    },

    getOrders(): readonly OrderSnapshot[] {
      return [...orders.values()]
    },

    getCompensations(): readonly CompensationRecord[] {
      return [...compensations]
    },

    dispose(): void {
      unsubscribeSession()
    },
  }
}
