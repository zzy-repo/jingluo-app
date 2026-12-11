/**
 * 「我的邀请」里的「填写邀请人」区块的**纯判定**（无 React、无网络、无时钟 —— node:test 直接加载）。
 *
 * 基准真源（只读 `wt-rel@92b87a2`）：`src/components/consume/inviteBindModel.ts`
 *   · `normalizeInviteCode` ← 同文件 `INVITE_CODE_PATTERN`（trim + 转大写；4–32 位 `A-Z0-9_-`），
 *     客户端只为少发无意义请求，**后端才是权威**；
 *   · `inviteBindMode` ← 同名：未拿到数据态 → `hidden`；`inviter_id` 为正整数或本地已确认 → `bound`
 *     （只读，不显示邀请人任何个人信息）；其余 → `form`；`affiliate_enabled` 明确为 false → `hidden`；
 *   · `mapBindError` ← 同名：只认 `reason`（没有时认中间件 `code`），**不按 HTTP 状态码区分业务错误**，
 *     认不出的一律「绑定失败」，永不把服务端 `message` 原文给用户；
 *   · 成功 = 2xx 且 `data.bound === true`；成功与 409（已绑定过）都重拉 `GET /user/aff`。
 *
 * 判「是否已绑定」的唯一服务端依据是 `GET /user/aff` 的 `inviter_id`（#183）：**不是**别的字段
 * （例如曾出现在假数据里的 `bound_inviter` 基准里不存在，读它等于编字段）。
 */

import type { InviteAffDetail } from './InviteAffPort.js'
import type { InviteBindReason, InviteBindResult } from './inviteBindTypes.js'

/** 4–32 位 `A-Z0-9_-`（基准 `INVITE_CODE_PATTERN`） */
const INVITE_CODE_PATTERN = /^[A-Z0-9_-]{4,32}$/u

export type InviteCodeCheck = { readonly ok: true; readonly code: string } | { readonly ok: false }

/** trim + 转大写，再判格式；不合格 `{ ok: false }`（调用方**不发请求**） */
export const normalizeInviteCode = (raw: string): InviteCodeCheck => {
  const code = raw.trim().toUpperCase()
  return INVITE_CODE_PATTERN.test(code) ? { ok: true, code } : { ok: false }
}

/** 本区块用到的词条 key（都在 `src/i18n` 里，基准同名） */
export type InviteBindKey =
  | 'inviteBindDone'
  | 'inviteBindErrFormat'
  | 'inviteBindErrInvalid'
  | 'inviteBindErrFull'
  | 'inviteBindErrDisabled'
  | 'inviteBindErrUnauthorized'
  | 'inviteBindErrRateLimited'
  | 'inviteBindErrFailed'

export type { InviteBindReason, InviteBindResult }

export type InviteBindMode = 'hidden' | 'form' | 'bound'

export type InviteBindState = {
  readonly draft: string
  readonly busy: boolean
  /** 上一次提交的失败文案 key（`null` = 没有错误） */
  readonly errorKey: InviteBindKey | null
  /** 本地已确认「已绑定」（绑定成功，或服务端回 409）；与 `inviterId` 二者任一成立即只读 */
  readonly bound: boolean
}

export const initialInviteBindState = (): InviteBindState => ({ draft: '', busy: false, errorKey: null, bound: false })

/**
 * 区块该显示什么。`detail === null` = 面板还不是数据态（未登录 / 加载中 / 失败 / 没拿到）→ 没有可绑定的账号上下文。
 * `inviter_id` 在服务端是 `omitempty` 整数：0 / 缺省都表示没绑。
 */
export const inviteBindMode = (input: {
  readonly detail: InviteAffDetail | null
  readonly bound: boolean
  /** 只有服务端明确写了 `affiliate_enabled:false` 才为 true（没读到 / 缺字段 / true 都不算关闭） */
  readonly affiliateClosed?: boolean
}): InviteBindMode => {
  if (input.detail === null) {
    return 'hidden'
  }
  const inviterId = input.detail.inviterId
  if (input.bound || (typeof inviterId === 'number' && inviterId > 0)) {
    return 'bound'
  }
  return input.affiliateClosed === true ? 'hidden' : 'form'
}

/** 端口给的 `reason` → 文案 key（`alreadyBound` 走「已绑定」那一句并切只读） */
export const bindReasonKey = (reason: InviteBindReason): InviteBindKey => {
  switch (reason) {
    case 'invalid':
      return 'inviteBindErrInvalid'
    case 'alreadyBound':
      return 'inviteBindDone'
    case 'disabled':
      return 'inviteBindErrDisabled'
    case 'full':
      return 'inviteBindErrFull'
    case 'unauthorized':
      return 'inviteBindErrUnauthorized'
    case 'rateLimited':
      return 'inviteBindErrRateLimited'
    case 'failed':
    default:
      return 'inviteBindErrFailed'
  }
}

/**
 * 服务端失败 → 归一 `reason`（基准 `mapBindError`）。输入是已解析的错误信封与状态码：
 * 先认 `reason`（面板信封），没有再认 `code`（中间件字符串），**不看 `message`**；
 * 业务错误不按状态码分，只有 429 / 401 这两个通用状态才回落。
 */
export const classifyBindFailure = (input: {
  readonly status?: number
  readonly reason?: string
  readonly code?: string
}): InviteBindReason => {
  switch (input.reason ?? input.code) {
    case 'AFFILIATE_CODE_INVALID':
      return 'invalid'
    case 'AFFILIATE_ALREADY_BOUND':
      return 'alreadyBound'
    case 'AFFILIATE_DISABLED':
      return 'disabled'
    case 'AFFILIATE_INVITER_FULL':
      return 'full'
    case 'UNAUTHORIZED':
      return 'unauthorized'
    default:
      break
  }
  if (input.status === 429) {
    return 'rateLimited'
  }
  if (input.status === 401) {
    return 'unauthorized'
  }
  return 'failed'
}

export type InviteBindOutcome =
  /** 客户端校验没过：**没有发请求** */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'bound'; readonly alreadyBound: boolean }
  | { readonly kind: 'failed'; readonly key: InviteBindKey }

/** 绑定端口的窄口（`InviteAffPort.bind`） */
export type InviteBinder = (code: string) => Promise<InviteBindResult>

/** 提交一次：校验 → 端口 → 归一结论。成功与「已绑定过」都算 `bound`（调用方据此重拉 `GET /user/aff`） */
export const runBindInviter = async (bind: InviteBinder, raw: string): Promise<InviteBindOutcome> => {
  const checked = normalizeInviteCode(raw)
  if (!checked.ok) {
    return { kind: 'invalid' }
  }
  const result = await bind(checked.code)
  if (result.ok) {
    return { kind: 'bound', alreadyBound: false }
  }
  if (result.reason === 'alreadyBound') {
    return { kind: 'bound', alreadyBound: true }
  }
  return { kind: 'failed', key: bindReasonKey(result.reason) }
}

export type InviteBindEvent =
  | { readonly type: 'draft'; readonly value: string }
  | { readonly type: 'submit' }
  | { readonly type: 'outcome'; readonly outcome: InviteBindOutcome }

export const reduceInviteBind = (state: InviteBindState, event: InviteBindEvent): InviteBindState => {
  switch (event.type) {
    case 'draft':
      return { ...state, draft: event.value, errorKey: null }
    case 'submit':
      return { ...state, busy: true, errorKey: null }
    case 'outcome': {
      const { outcome } = event
      if (outcome.kind === 'invalid') {
        return { ...state, busy: false, errorKey: 'inviteBindErrFormat' }
      }
      if (outcome.kind === 'failed') {
        return { ...state, busy: false, errorKey: outcome.key }
      }
      return { ...state, busy: false, errorKey: null, bound: true, draft: '' }
    }
    default:
      return state
  }
}
