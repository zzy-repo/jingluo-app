/**
 * 支付页返回策略（docs/sub2api-client-contract.md §7 #8 / S7）。
 *
 * 支付页返回后仅刷新订单与钱包余额，严禁自动触发卡密兑换。
 */
export interface CheckoutReturnPlan {
  readonly refreshOrders: true
  readonly refreshBalance: true
  readonly autoRedeem: false
}

export const planCheckoutReturn = (): CheckoutReturnPlan => ({
  refreshOrders: true,
  refreshBalance: true,
  autoRedeem: false,
})
