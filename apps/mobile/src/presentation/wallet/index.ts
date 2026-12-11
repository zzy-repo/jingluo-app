/**
 * `apps/mobile/src/presentation/wallet` 公开入口。
 */
export { WalletScreen, type WalletScreenProps } from './WalletScreen.js'
export { WALLET_IDS, walletOrderRowId } from '@jingluo/ui-native/testIDs'
/**
 * Issue #72 / #103：容器 → 只读事实的解析口。**不在这里构造服务**：
 * 余额/订单/兑换的唯一构造源是 `shell/adapters/{walletDeps,purchasesDeps}.ts` → `@jingluo/billing`；
 * 页面从容器拿运行时 deps 走 `createWalletRuntimeDeps(container)`。
 * `resolveOursServicesWiring`（页面自取的现场构造旁路）已随单一构造源收敛删除，别再长回来。
 */
export { resolveSignedIn, subscribeWalletAccount } from './oursServicesPorts.js'
export { walletCopy } from './walletCopy.js'
/** #72：「我的邀请」端口契约 + 五态映射 + fake 端口（纯函数，可被 node:test 直接加载） */
export {
  ACCOUNT_CONSUME_INVITE_COPY_TEST_ID,
  ACCOUNT_CONSUME_INVITE_RETRY_TEST_ID,
  ACCOUNT_CONSUME_INVITE_TEST_ID,
  createFakeInviteAffPort,
  hasInviteCode,
  resolveInviteAffPort,
  toInvitePanelState,
  type FakeInviteAffPort,
  type InviteAffBlockedReason,
  type InviteAffDegradedReason,
  type InviteAffDetail,
  type InviteAffLoad,
  type InviteAffPort,
  type InviteAffResult,
  type InvitePanelMapInput,
} from './InviteAffPort.js'
export { AccountInviteSection, useInviteAffPanelState, type AccountInviteSectionProps } from './InviteAffSection.js'
export {
  PAY_RETURN_BACKOFF_DELAYS_MS,
  createWalletRuntimeDeps,
  isCheckoutWired,
  isRedeemWired,
  runWalletPayReturn,
  runWalletPayReturnWithBackoff,
  runWalletStartup,
  type PayReturnBackoffSignal,
  type PayReturnSchedule,
  type RunWalletPayReturnOutcome,
  type RunWalletPayReturnWithBackoffOptions,
  type RunWalletPayReturnWithBackoffOutcome,
  type RunWalletStartupOutcome,
  type WalletContainerLike,
  type WalletDispatch,
  type WalletFactsSnapshot,
  type WalletOrderInput,
  type WalletRuntimeDeps,
} from './walletRuntime.js'
export {
  CURRENCY_SYMBOL,
  UNKNOWN_AMOUNT_TEXT,
  balanceCardOf,
  cardDisplayOf,
  createWalletState,
  evaluatePayReturnSnapshot,
  formatBalanceYuanWithSymbol,
  formatUsd,
  formatUsageCostUsd,
  formatWalletDiagnosticSummary,
  formatYuan,
  formatYuanWithSymbol,
  groupUsageByDay,
  hasWalletDiagnostic,
  isFailedOrderStatus,
  isPaidOrderStatus,
  isPendingOrderStatus,
  orderRowOf,
  orderStatusKeyOf,
  orderStatusToneOf,
  payReturnQueryClaimsPaid,
  reduceWallet,
  walletBuyLoginGateOf,
  walletBuyOf,
  walletInviteOf,
  walletPlansOf,
  walletScreenView,
  type BalanceCardView,
  type CardsLoadError,
  type OrderRowOptions,
  type OrderRowView,
  type OrderStatusKey,
  type OrderStatusTone,
  type PayReturnPollingState,
  type PayReturnSnapshotVerdict,
  type RedeemUiState,
  type UsageDayGroupView,
  type UsageRowView,
  type WalletBuyLoginGateView,
  type WalletBuyView,
  type WalletDiagnosticPayload,
  type WalletEvent,
  type WalletInviteView,
  type WalletOrderLike,
  type WalletPlanRowView,
  type WalletPlansView,
  type WalletScreenView,
  type WalletState,
  type WalletUsageLike,
  type WalletToast,
} from './walletViewModel.js'
