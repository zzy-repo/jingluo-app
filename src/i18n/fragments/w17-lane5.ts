/**
 * Lane 5（钱包与权益）审计修复新增文案。
 *
 * 出处：`audit/domains/08-wallet.md` 的钱包-01 / 03 / 04 / 06。
 *
 * 纪律：
 * - 只加**这一轮修复真的会渲染**的键，不留孤儿（`scripts/check-i18n.mjs` 的 R4）；
 * - 金额未知一律用 `—`（`UNKNOWN_AMOUNT_TEXT`），**不新造**「¥0.00」这类会把「读不到」说成
 *   「确实是零」的文案；
 * - 「已到账」的两种形态分开：`wallet.noticeCredited` 带 `{amount}`，
 *   `wallet.noticeCreditedNoAmount` 不带数字（缺面额时用，绝不拿总余额顶替）。
 */

export const w17_lane5_zh = {
  /** 钱包-06：退款态（契约外的状态不再被压成「待支付」） */
  'wallet.orderStatusRefunded': '已退款',
  /** 钱包-04：兑换成功但服务端没给本次面额 —— 不报数字，也不拿总余额顶替 */
  'wallet.noticeCreditedNoAmount': '已到账，具体金额请以余额为准',
  /** 钱包-03：冷启动对账后确认**上一次**兑换已到账 */
  'wallet.redeemReconciledCredited': '上次的卡密兑换已确认到账',
  /** 钱包-03：对账仍不明确 —— 说清「还在确认」，不谎称到账也不谎称失败 */
  'wallet.redeemStillUnknown': '上次的卡密兑换仍在确认中，长时间未到账请联系客服',
} as const

export const w17_lane5_en = {
  'wallet.orderStatusRefunded': 'Refunded',
  'wallet.noticeCreditedNoAmount': 'Credited — check your balance for the amount',
  'wallet.redeemReconciledCredited': 'Your previous redeem code was credited',
  'wallet.redeemStillUnknown': 'Your previous redeem is still being confirmed. Contact support if it does not arrive.',
} as const
