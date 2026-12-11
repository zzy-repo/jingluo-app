/**
 * 「填写邀请人」的**叶子类型**（无任何 import）：`InviteAffPort.ts`（端口形状）与 `inviteBindModel.ts`（纯判定）
 * 都要用端口回给界面的结论类型。放在叶子文件里保证依赖单向（Port → types ← model），避免两者互相 import 成环
 * （`check:cycles`）。
 */

/** 端口对一次绑定失败的归一原因：只给 `reason`，不带服务端原文 */
export type InviteBindReason = 'invalid' | 'alreadyBound' | 'disabled' | 'full' | 'unauthorized' | 'rateLimited' | 'failed'

/** 端口对一次绑定的结论 */
export type InviteBindResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: InviteBindReason }

/** 端口对一次「划转返利到余额」的结论（`POST /api/v1/user/aff/transfer`，基准 `aff.ts:114 transferAffiliate`） */
export type InviteTransferResult =
  | { readonly ok: true; readonly balance: number }
  | { readonly ok: false; readonly reason: 'unauthorized' | 'failed' }
