/**
 * F11 purchases 的薄适配器：将 `NetworkPort` + `AuthSessionProvider` + `BillingStoragePort`
 * + `CheckoutPort` + 必填 `onBalanceRefreshRequested` 桥接到 `@jingluo/billing` 的
 * `createPayGateway` + `createPurchasesService`。
 *
 * 严格遵守契约 §3.5 / S1 / S5 / S7：
 * - 仅对接 `pay.baseUrl`（apia）白名单端点，零 `/api/v1/orders` 引用；
 * - 生产路径强制执行 `CheckoutPort.isFake` 守卫（S1）；
 * - `onBalanceRefreshRequested` 为必填项，回跳与有效回调后必触发服务端余额刷新（S7）。
 */
import {
  createPayGateway,
  createPurchasesService,
  type AuthSessionProvider,
  type BillingStoragePort,
  type CheckoutPort,
  type ClockPort,
  type OnBillingAnomaly,
  type PayGateway,
  type PurchasesService,
  type PurchasesServiceView,
} from '@jingluo/billing'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { createNetworkHttpClient } from './accounts.js'

const DEFAULT_PAY_TIMEOUTS = {
  read: 10_000,
  write: 15_000,
} as const

export interface MobilePurchasesBundleInput {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly session: AuthSessionProvider
  readonly storage: BillingStoragePort
  readonly checkout: CheckoutPort
  readonly onBalanceRefreshRequested: () => Promise<void>
  readonly clock?: ClockPort
  readonly timeouts?: {
    readonly read: number
    readonly write: number
  }
  readonly payLinkMethod?: 'GET' | 'POST'
  readonly allowFakeCheckoutForTests?: boolean
  readonly onBillingAnomaly?: OnBillingAnomaly
  readonly directCheckoutUrl?: string
}

/**
 * 生产对外暴露的订单服务视图：**不含 `applyVerifiedCallback`**（类型 + 运行时都不含）。
 *
 * 安全事实（S1.3）：`applyVerifiedCallback` 只信任调用方传入的布尔 `signatureVerified`，自身不验签 ——
 * 谁能调到它，谁就能「宣告某订单已付」。移动端没有任何可信 host 边界验签（支付结果一律以服务端订单
 * 查询为准，客户端只拉取），所以生产装配把它从容器视图里摘掉：
 *   · 类型：`MobilePurchasesBundle.service` 是 `PurchasesServiceView`（= `Omit<PurchasesService,'applyVerifiedCallback'>`）；
 *   · 运行时：`toPurchasesServiceView()` **逐成员转发**构造视图，不是展开复制 ——
 *     `Object.keys(view)` 与 `'applyVerifiedCallback' in view` 都必须为假（`tests/unit/purchases-callback-surface.test.mjs` 钉着）。
 * 若将来确有受信 host 验签回调，必须在该 host 边界验签后经单独命名的受信端口接入，不得复活这个入口。
 */
export interface MobilePurchasesBundle {
  readonly service: PurchasesServiceView
  readonly payGateway: PayGateway
  readonly storage: BillingStoragePort
  readonly clock: ClockPort
}

/**
 * 把完整服务收窄成**运行时安全视图**：逐成员转发，**不展开**（展开会把 `applyVerifiedCallback` 一起复制过去）。
 *
 * 为什么不是 `Object.defineProperty(service, 'applyVerifiedCallback', { enumerable: false })`：
 * 那只是把它藏起来，`service.applyVerifiedCallback(...)` 依然可调；这里的口径是「视图里根本没有这个能力」。
 */
const toPurchasesServiceView = (service: PurchasesService): PurchasesServiceView => ({
  hydrateFromStorage: () => service.hydrateFromStorage(),
  listPlans: () => service.listPlans(),
  startCheckout: () => service.startCheckout(),
  handleCheckoutReturn: () => service.handleCheckoutReturn(),
  refreshOrders: () => service.refreshOrders(),
  recordCompensation: (orderId, steps) => service.recordCompensation(orderId, steps),
  getOrders: () => service.getOrders(),
  getCompensations: () => service.getCompensations(),
  dispose: () => service.dispose(),
})

/**
 * 受信回调入口：**不放进容器**，只给「将来确有 host 验签边界」的接线（以及领域级行为用例）用。
 *
 * 为什么单独一个具名构造器而不是在 bundle 上加个字段：bundle 会被生产装配接进容器，
 * 任何挂在它上面的字段都等于「容器可调」。这里刻意让「完整服务」只能**显式**造出来：
 * 生产代码目前零调用点（`grep` 可见），将来接 host 验签时必须在此文件之外单独评审。
 */
export const createTrustedPurchasesService = (input: MobilePurchasesBundleInput): PurchasesService => {
  const built = buildPurchasesCore(input)
  return built.service
}

/** bundle 与受信端口共用同一份依赖装配（口径只写一遍，避免两条路径漂移）。 */
const buildPurchasesCore = (
  input: MobilePurchasesBundleInput,
): { readonly service: PurchasesService; readonly payGateway: PayGateway; readonly clock: ClockPort } => {
  const clock: ClockPort = input.clock ?? { nowMs: () => Date.now() }
  const http = createNetworkHttpClient(input.network)
  const payGateway = createPayGateway({
    http,
    session: input.session,
    baseUrl: input.baseUrl,
    timeouts: input.timeouts ?? DEFAULT_PAY_TIMEOUTS,
    ...(input.payLinkMethod === undefined ? {} : { payLinkMethod: input.payLinkMethod }),
  })
  const service = createPurchasesService({
    payGateway,
    session: input.session,
    storage: input.storage,
    checkout: input.checkout,
    clock,
    onBalanceRefreshRequested: input.onBalanceRefreshRequested,
    ...(input.allowFakeCheckoutForTests === undefined
      ? {}
      : { allowFakeCheckoutForTests: input.allowFakeCheckoutForTests }),
    ...(input.onBillingAnomaly === undefined ? {} : { onBillingAnomaly: input.onBillingAnomaly }),
    ...(input.directCheckoutUrl === undefined ? {} : { directCheckoutUrl: input.directCheckoutUrl }),
  })
  return { service, payGateway, clock }
}

export const createMobilePurchasesBundle = (
  input: MobilePurchasesBundleInput,
): MobilePurchasesBundle => {
  const core = buildPurchasesCore(input)
  return {
    service: toPurchasesServiceView(core.service),
    payGateway: core.payGateway,
    storage: input.storage,
    clock: core.clock,
  }
}
