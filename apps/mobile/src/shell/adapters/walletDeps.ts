/**
 * F15 wallet 的薄适配器：将 `AuthenticatedTransport` + `AuthSessionProvider` + `BillingStoragePort`
 * 桥接到 `@jingluo/billing` 的 `createConsumeGateway` + `createWalletService`。
 *
 * 严格遵守契约 §3 / §7：
 * - 全部余额、用量、手动兑换、兑换历史查询经唯一 `AuthenticatedTransport`（共享 401 单飞刷新）；
 * - 零 `/api/v1/legacy/claim` 路径引用。
 */
import {
  createConsumeGateway,
  createWalletService,
  type AuthSessionProvider,
  type AuthenticatedTransport,
  type BillingStoragePort,
  type ClockPort,
  type ConsumeGateway,
  type CryptoHashPort,
  type OnBillingAnomaly,
  type WalletService,
} from '@jingluo/billing'

export interface MobileWalletBundleInput {
  readonly transport: AuthenticatedTransport
  readonly session: AuthSessionProvider
  readonly storage: BillingStoragePort
  readonly clock?: ClockPort
  readonly hash?: CryptoHashPort
  readonly onBillingAnomaly?: OnBillingAnomaly
}

export interface MobileWalletBundle {
  readonly service: WalletService
  readonly gateway: ConsumeGateway
  readonly storage: BillingStoragePort
  readonly clock: ClockPort
}

export const createMobileWalletBundle = (input: MobileWalletBundleInput): MobileWalletBundle => {
  const clock: ClockPort = input.clock ?? { nowMs: () => Date.now() }
  const gateway = createConsumeGateway({
    transport: input.transport,
    ...(input.onBillingAnomaly === undefined ? {} : { onBillingAnomaly: input.onBillingAnomaly }),
  })
  const service = createWalletService({
    gateway,
    session: input.session,
    storage: input.storage,
    clock,
    ...(input.hash === undefined ? {} : { hash: input.hash }),
    ...(input.onBillingAnomaly === undefined ? {} : { onBillingAnomaly: input.onBillingAnomaly }),
  })
  return {
    service,
    gateway,
    storage: input.storage,
    clock,
  }
}
