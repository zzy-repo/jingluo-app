# `@jingluo/billing`

平台无关的账单与钱包核心包，提供纯 ESNext FIPS 180-4 SHA-256 幂等键、卡密/订单脱敏工具、HTTPS 支付链接与生产支付端口守卫、消费/支付网关、钱包服务（余额/用量/卡密兑换对账）以及持久化订单与支付服务。

## 负责人

- 账单与钱包域（Billing & Wallet Core）

## 公开 API

- 入口 `.`（`./src/index.ts`）：
  - 类型：`BalanceProjection`, `KeyUsageSummary`, `RedeemHistoryEntry`, `RedeemOutcome`, `RedeemOutcomeStatus`, `PlanItem`, `PayLinkResult`, `OrderStatus`, `OrderSnapshot`, `PaymentCallback`, `CallbackReason`, `CallbackOutcome`, `IdempotencyKind`, `IdempotencyStatus`, `IdempotencyRecord`, `CompensationStepCode`, `CompensationStep`, `CompensationRecord`, `BillingErrorKind`, `BillingErrorBody`, `BillingResult`
  - 端口：`CheckoutOpenResult`, `CheckoutPort`, `CryptoHashPort`, `ClockPort`, `BillingStoragePort`；并透传 `@jingluo/account` 的 `AuthSessionProvider`, `AuthenticatedTransport`, `HttpClientPort`, `CancelSignal`
  - 安全与脱敏：`sha256Hex`, `buildRedeemLocalKey`, `maskCardTail4`, `maskOrderTail4`, `requireHttpsPayUrl`, `assertProductionCheckoutPort`, `InvalidPayUrlError`, `FakeCheckoutPortForbiddenError`
  - 消费侧网关与钱包：`createConsumeGateway`, `ConsumeGateway`, `ConsumeGatewayDeps`, `RedeemGatewayResponse`, `parseV1UsagePayload`, `WALLET_BALANCE_MAX_AGE_MS`, `isProjectionStale`, `projectFromCache`, `projectFromServer`, `REDEEM_TIME_SKEW_MS`, `reconcileRedeemHistory`, `RedeemReconcileDecision`, `createWalletService`, `WalletService`, `WalletServiceDeps`, `WalletSnapshot`
  - 支付侧网关与订单：`createPayGateway`, `PayGateway`, `PayGatewayDeps`, `PayOrdersResult`, `PayCardTrailResult`, `ALLOWED_ORDER_TRANSITIONS`, `isTerminalOrderStatus`, `canTransitionOrder`, `adoptServerOrder`, `AdoptServerOrderResult`, `planCheckoutReturn`, `CheckoutReturnPlan`, `createPurchasesService`, `PurchasesService`, `PurchasesServiceDeps`, `StartCheckoutData`
- 子入口 `./ports`（`./src/ports.ts`）：
  - `CheckoutOpenResult`, `CheckoutPort`, `CryptoHashPort`, `ClockPort`, `BillingStoragePort`, `AuthSessionProvider`, `AuthenticatedTransport`, `HttpClientPort`, `CancelSignal`
- 子入口 `./security`（`./src/security/idempotencyKey.ts`）：
  - `sha256Hex`, `buildRedeemLocalKey`
- 子入口 `./wallet`（`./src/wallet/service.ts`）：
  - `createWalletService`, `WalletService`, `WalletServiceDeps`, `WalletSnapshot`
- 子入口 `./purchases`（`./src/purchases/service.ts`）：
  - `createPurchasesService`, `PurchasesService`, `PurchasesServiceDeps`, `StartCheckoutData`

## 数据归属

- `@jingluo/billing` 本身无全局可变状态，所有账单本地缓存（余额投影、订单快照、幂等记录、补偿记录）通过 `BillingStoragePort` 按 `accountId` 隔离持久化。
- 卡密本地幂等键采用 `redeem:h:<sha256-prefix-16>` 不可逆摘要，脱敏输出仅保留尾 4 位（`••••<tail4>`），持久化与返回值中永不保留原始卡密。
- 支付回调幂等键（`callback:<callbackId>`）与补偿队列（`compensation:<orderId>:<ts>`）经 `BillingStoragePort` 持久化，重启恢复后可防重放。

## 依赖白名单

- 允许依赖：`packages/account`（`@jingluo/account`）、`packages/app-config`
- 禁止依赖：`src/*`、`apps/*`、`packages/ui-native`
- 运行时零第三方依赖，零 DOM / Node / React / Expo / Capacitor 全局依赖（`tsconfig.json` 收紧为 `lib: ["ESNext"]`, `types: []`）。

## 测试映射

| 模块 | 测试文件 | 覆盖重点 |
| --- | --- | --- |
| `src/security/idempotencyKey.ts`、`src/security/redact.ts` | `src/__tests__/idempotencyAndRedact.test.ts` | FIPS 180-4 SHA-256 测试向量与多字节 UTF-8、S4 卡密哈希幂等键零明文子串泄露与自定义 `CryptoHashPort`、尾 4 位脱敏、S1 严格 `https://` 支付链接校验与假支付端口阻断 |
| `src/wallet/pure/usageParser.ts` | `src/__tests__/usageParser.test.ts` | `/v1/usage` 三种扁平形态解析（`quota_limited` / `subscription` / `balance`）与异常载荷安全降级 |
| `src/gateway/consumeGateway.ts`、`src/wallet/service.ts`、`src/wallet/pure/{balancePolicy,redeemPolicy}.ts` | `src/__tests__/walletService.test.ts` | S4 卡密脱敏与 0 自动重试对账、S6 缺失余额不写 0、409 `REDEEM_CODE_LOCKED` 处理中语义、切号/登出防串号丢弃在途结果 |
| `src/purchases/pure/orderMachine.ts`、`src/purchases/pure/returnPolicy.ts` | `src/__tests__/orderMachine.test.ts` | 订单单调状态机前向迁移、拒绝回退与终态后迁移、终态清空 `payUrl`、`planCheckoutReturn` 禁止自动兑换 |
| `src/gateway/payGateway.ts`、`src/purchases/service.ts` | `src/__tests__/purchasesPersistence.test.ts` | S1 假支付端口阻断、S5 崩溃重启恢复订单/回调幂等防重放/补偿记录、S7 `/api/pay-link` 0 自动重试与返回 0 自动兑换、切号在途丢弃与无模型 Key 零 HTTP 请求 |
| 跨包集成（`@jingluo/account` × `@jingluo/billing`） | `src/__tests__/billingIntegration.test.ts` | 真实登录 → 401 单飞刷新恢复 USD 余额 → 支付返回刷新余额且 0 自动兑换 → 登出即刻清空钱包与订单内存态 |
