/**
 * 钱包页 / 账号区块从装配容器取的**只读**口子。本文件不构造任何领域服务。
 *
 * ## 1. 这里曾经是第二条构造源（已删，别再长回来）
 *
 * 本文件过去导出 `resolveOursServicesWiring`（+ 它内部用的 `resolveWalletService`）：把容器里的
 * **领域依赖包**（`{ gateway, store, clock }` / `{ gateway, ledger, clock }`）用旧领域层
 * （`src/features/{wallet,purchases}`）的 `createWalletService` / `createPurchasesService` 现场包成
 * 服务，再拼一个「形状正确」的容器视图交给 `createWalletRuntimeDeps()`。那是装配层还只给依赖包
 * 时打的补丁（Issue #103：`redeemWired === false`、打开钱包连一次余额请求都不发）。
 *
 * 现在装配层给的就是**服务本身**：
 *   · `shell/adapters/walletDeps.ts:createMobileWalletBundle` → `@jingluo/billing` `createWalletService`；
 *   · `shell/adapters/purchasesDeps.ts:createMobilePurchasesBundle` → `createPurchasesService` + 受限视图；
 *   · 二者经 `productionAssembly.ts` 接到 `shell/featurePorts.ts`（`wallet: ['service','gateway']`、
 *     `purchases: ['service','payGateway']`）→ `container.features.wallet.service` / `.purchases.service`。
 *
 * 于是那条现场构造的**每一支都不会命中生产容器**：billing 服务的兑换方法是 `redeemCard`（不是
 * `redeem`），订单方法是 `getOrders`/`listMyCardOrders`（不是 `orders`），而 `features.wallet` 上
 * 也没有 `store`、`features.purchases` 上也没有 `ledger` —— 两个 resolver 都返回 `null`。
 * 同时钱包页（`apps/mobile/app/(screen)/wallet.tsx`）只用到它返回的 `signedIn`，投进
 * `createWalletRuntimeDeps()` 的一直是**原始容器**而不是它拼出来的视图。
 * 结论：一条**无人使用、却看起来像是官方路径**的第二构造源，已删除。
 *
 * ## 2. 唯一构造源（改这里之前先读这段）
 *
 * 余额 / 订单 / 兑换 / 收银台只有一个权威构造入口：
 *   `apps/mobile/src/shell/adapters/{walletDeps,purchasesDeps}.ts` → `@jingluo/billing`。
 * 两个适配器吃的是同一份 `AuthSessionProvider` 与同一份 `BillingStoragePort`（`productionAssembly.ts`
 * 里 `accounts.sessionProvider` / `billingStorage` 各只造一次），所以钱包页上的余额与订单来自
 * **同一条链路**：billing `WalletService.refreshBalance()`（服务端投影，失败才回落同一份缓存）
 * 提供余额；订单优先 `WalletService.listMyCardOrders()`，一条都没有时才回落到
 * `PurchasesService.refreshOrders()` —— 同一个账号真源、同一套 401 单飞刷新。
 * Presentation 层**不许**再出现 `createWalletService` / `createPurchasesService` 的新调用点；
 * 页面只用 `createWalletRuntimeDeps(container)` 从容器里的服务推出运行时 deps。
 *
 * ## 3. 剩下的两个口子（都不构造服务）
 *
 *   1. `resolveSignedIn`：登录态。余额显示 `—` 有「未登录」与「服务没接通」两种完全不同的原因，
 *      而「登录了吗」的权威在账号服务的会话快照里（与 `presentation/settings/useAccountEntry`
 *      同一口径：`identity` 与 `token` 都在才算），不在钱包域 —— 钱包域只认识 token。
 */
import type { WalletContainerLike } from './walletRuntime.js'

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null

/**
 * 容器 → 「登录了吗」。
 *
 * 为什么要单独读一次：余额显示 `—` 有**两种完全不同的原因**（未登录 / 服务未接通），
 * 界面把两者画成同一个横杠，用户只能猜。「未登录」这件事的权威在账号服务的会话快照里
 * （与 `presentation/settings/useAccountEntry` 同一口径：`identity` 与 `token` 都在才算登录），
 * 不在钱包域 —— 钱包域只认识 token，不认识「有没有登录」这个概念。
 *
 * 返回 `null` = 读不到（容器里没有账号服务 / 快照形状不对）：调用方不许把「读不到」当成未登录。
 */
export const resolveSignedIn = (container: WalletContainerLike | null | undefined): boolean | null => {
  const accounts = asRecord(asRecord(container?.features)?.accounts)
  const service = asRecord(accounts?.service)
  // 领域账号服务自己的快照（`AccountsService.getSnapshot(): SessionSnapshot`）—— 与
  // `presentation/settings/useAccountEntry` 判「登录态」的口径一致：`identity` 与 `token` 都在才算。
  const getSnapshot = service?.getSnapshot
  if (typeof getSnapshot !== 'function') {
    return null
  }
  try {
    const snapshot = asRecord(getSnapshot.call(service))
    if (snapshot === null) {
      return null
    }
    const identity = snapshot.identity
    const token = snapshot.token
    if (identity === undefined || token === undefined) {
      return null
    }
    return identity !== null && token !== null
  } catch {
    return null
  }
}

/** Account mutations do not replace the shell container (e.g. a modal login returning to wallet). */
export const subscribeWalletAccount = (
  container: WalletContainerLike | null | undefined,
  listener: () => void,
): (() => void) => {
  const accounts = asRecord(asRecord(container?.features)?.accounts)
  const service = asRecord(accounts?.service)
  const subscribe = service?.subscribe
  return typeof subscribe === 'function' ? subscribe.call(service, listener) as () => void : () => undefined
}
