/**
 * 「划转返利到余额」的**纯判定**（无 React、无网络；node:test 直接加载）。
 *
 * 基准 `92b87a24`：`src/components/consume/invitePanelModel.ts:139-190`（`InviteTransferState` / `runTransfer` /
 * `reduceInviteTransfer` / `transferErrorKey`）+ `:288-318`（渲染条件）+ `src/services/consume/aff.ts:114 transferAffiliate`。
 *
 *  · 按钮只在**返利余额 > 0** 时出现（`rebateBalance > 0`）；
 *  · **成功 = 2xx 且响应里 `balance` 是数字**；2xx 但没有数字 `balance` 一律当失败，绝不显示成功；
 *  · 失败文案：401 = 「登录已失效」，其余一律「划转失败」（划转没有实测错误码，不发明、不展示服务端 message）；
 *  · 成功后重拉 `GET /user/aff`（调用方做），并显示「已划转到余额」。
 */
import type { InviteTransferResult } from './inviteBindTypes.js'

export type InviteTransferKey = 'inviteTransferFailed' | 'inviteBindErrUnauthorized'

export type InviteTransferState = {
  readonly busy: boolean
  /** 最近一次划转已成功（以响应里的数字 `balance` 为准） */
  readonly done: boolean
  readonly errorKey: InviteTransferKey | null
}

export const initialInviteTransferState = (): InviteTransferState => ({ busy: false, done: false, errorKey: null })

export type InviteTransferOutcome =
  | { readonly kind: 'done'; readonly balance: number }
  | { readonly kind: 'failed'; readonly key: InviteTransferKey }

export const transferErrorKey = (reason: 'unauthorized' | 'failed'): InviteTransferKey =>
  reason === 'unauthorized' ? 'inviteBindErrUnauthorized' : 'inviteTransferFailed'

export const runTransfer = async (transfer: () => Promise<InviteTransferResult>): Promise<InviteTransferOutcome> => {
  const result = await transfer()
  if (!result.ok) {
    return { kind: 'failed', key: transferErrorKey(result.reason) }
  }
  if (typeof result.balance !== 'number' || !Number.isFinite(result.balance)) {
    return { kind: 'failed', key: 'inviteTransferFailed' }
  }
  return { kind: 'done', balance: result.balance }
}

export type InviteTransferEvent =
  | { readonly type: 'submit' }
  | { readonly type: 'outcome'; readonly outcome: InviteTransferOutcome }

export const reduceInviteTransfer = (_state: InviteTransferState, event: InviteTransferEvent): InviteTransferState => {
  if (event.type === 'submit') {
    return { busy: true, done: false, errorKey: null }
  }
  return event.outcome.kind === 'done'
    ? { busy: false, done: true, errorKey: null }
    : { busy: false, done: false, errorKey: event.outcome.key }
}

/** 划转按钮是否出现：只在返利余额 > 0（基准 `invitePanelModel.ts:291-293`） */
export const canShowTransfer = (rebateBalanceYuan: number): boolean => rebateBalanceYuan > 0

/** 名额已满：服务端明确给 `invite_remaining === 0`（`-1` = 不限，缺省 = 不表态，**不在客户端推算上限**） */
export const isInviteFull = (remaining: number | undefined): boolean => remaining === 0
