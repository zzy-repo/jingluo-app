export type {
  BalanceProjection,
  BillingAnomalyEvent,
  BillingAnomalyKind,
  BillingErrorBody,
  BillingErrorKind,
  BillingResult,
  CallbackOutcome,
  CallbackReason,
  CardOrderRecord,
  CompensationRecord,
  CompensationStep,
  CompensationStepCode,
  IdempotencyKind,
  IdempotencyRecord,
  IdempotencyStatus,
  KeyUsageSummary,
  OnBillingAnomaly,
  OrderSnapshot,
  OrderStatus,
  PayLinkResult,
  PaymentCallback,
  PlanItem,
  RedeemHistoryEntry,
  RedeemOutcome,
  RedeemOutcomeStatus,
  UsageRecord,
} from './types.js'

export type {
  AuthSessionProvider,
  AuthenticatedTransport,
  BillingStoragePort,
  CancelSignal,
  CheckoutOpenResult,
  CheckoutPort,
  ClockPort,
  CryptoHashPort,
  HttpClientPort,
} from './ports.js'

export { buildRedeemLocalKey, sha256Hex } from './security/idempotencyKey.js'

export {
  FakeCheckoutPortForbiddenError,
  InvalidPayUrlError,
  assertProductionCheckoutPort,
  maskCardTail4,
  maskOrderTail4,
  requireHttpsPayUrl,
} from './security/redact.js'

export { parseV1UsagePayload } from './wallet/pure/usageParser.js'

export {
  WALLET_BALANCE_MAX_AGE_MS,
  isProjectionStale,
  projectFromCache,
  projectFromServer,
} from './wallet/pure/balancePolicy.js'

export {
  REDEEM_TIME_SKEW_MS,
  reconcileRedeemHistory,
  type RedeemReconcileDecision,
} from './wallet/pure/redeemPolicy.js'

export {
  createConsumeGateway,
  type ConsumeGateway,
  type ConsumeGatewayDeps,
  type RedeemGatewayResponse,
} from './gateway/consumeGateway.js'

export {
  createWalletService,
  type WalletService,
  type WalletServiceDeps,
  type WalletSnapshot,
} from './wallet/service.js'

export {
  createPayGateway,
  type PayCardTrailResult,
  type PayGateway,
  type PayGatewayDeps,
  type PayOrdersResult,
} from './gateway/payGateway.js'

export {
  ALLOWED_ORDER_TRANSITIONS,
  adoptServerOrder,
  canTransitionOrder,
  isTerminalOrderStatus,
  type AdoptServerOrderResult,
} from './purchases/pure/orderMachine.js'

export {
  planCheckoutReturn,
  type CheckoutReturnPlan,
} from './purchases/pure/returnPolicy.js'

export {
  createPurchasesService,
  type PurchasesService,
  type PurchasesServiceDeps,
  type PurchasesServiceView,
  type StartCheckoutData,
} from './purchases/service.js'
