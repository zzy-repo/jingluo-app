/** 两步验证页纯 ViewModel（challengeToken 可选；支持返回意图位与 429 限流冷却）。 */
import type { AccountErrorBody } from '@jingluo/account'

import { rateLimitSecondsOf } from '../../../../../src/services/api/retryAfter.js'
import { classifyTwoFactorError, errorCopyKeyOf, errorCopyParamsOf, type AuthErrorCategory } from './authErrors.js'
import { VERIFY_CODE_LENGTH, filterVerifyCode, validateVerifyCode } from './authValidation.js'
import {
  cooldownRemainingSeconds,
  idleCooldown,
  isCooldownActive,
  startCooldownFor,
  tickCooldown,
  type CooldownState,
} from './verifyCodeCooldown.js'

export interface TwoFactorViewState {
  readonly email: string
  /** 服务端给的挑战票据；空串 = 没有票据（按邮箱 + 码提交） */
  readonly challengeToken: string
  readonly code: string
  readonly codeError: string | null
  readonly submitting: boolean
  readonly errorCategory: AuthErrorCategory | null
  /**
   * 「验证」这一步被 429 时「还要等多少秒」（Issue #129）：服务端 `Retry-After`，没有就 60 秒。
   * `null` = 最近一次失败不是限流。
   */
  readonly rateLimitSeconds: number | null
  /**
   * 限流倒计时（Issue #129）。**只有它决定按钮是否禁用、剩余几秒** ——
   * 秒数来自服务端 `Retry-After`，本模块自己不读时钟（`nowMs` 全部由事件带进来），
   * 每秒重绘由控制器里的 `setInterval` 驱动（`authScreenControllers.ts` 的 `useCooldownTicker`）。
   */
  readonly cooldown: CooldownState
  readonly duplicateSubmits: number
  /** 「返回上一步」的意图位，由屏幕层消费 */
  readonly backRequested: boolean
}

export type TwoFactorEvent =
  | { readonly type: 'codeChanged'; readonly value: string }
  | { readonly type: 'codeBlurred' }
  | { readonly type: 'submit' }
  /**
   * 提交失败。`nowMs` = 失败时刻（限流倒计时从这里起跳，缺省时不起倒计时，只留秒数文案）；
   * `deviceOnline` = 宿主探针的结论（区分「网络故障」与「服务不可用」，口径同登录页）。
   */
  | {
      readonly type: 'submitFailed'
      readonly error: AccountErrorBody | null
      readonly nowMs?: number
      readonly deviceOnline?: boolean | null
    }
  | { readonly type: 'tick'; readonly nowMs: number }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'back' }
  | { readonly type: 'backHandled' }
  | { readonly type: 'reset' }

export const createTwoFactorState = (
  overrides: Partial<Pick<TwoFactorViewState, 'email' | 'challengeToken'>> = {},
): TwoFactorViewState => ({
  email: overrides.email ?? '',
  challengeToken: overrides.challengeToken ?? '',
  code: '',
  codeError: null,
  submitting: false,
  errorCategory: null,
  rateLimitSeconds: null,
  cooldown: idleCooldown(0),
  duplicateSubmits: 0,
  backRequested: false,
})

/** 防御式取 cooldown（异构 state 测试中不越界抛错）。 */
const readCooldown = (state: TwoFactorViewState): CooldownState | null =>
  typeof state.cooldown === 'object' && state.cooldown !== null ? state.cooldown : null

/** 限流倒计时剩余秒数（屏幕层每秒 `tick` 之后重算）；0 = 可以再试 */
export const twoFactorCooldownSeconds = (state: TwoFactorViewState): number => {
  const cooldown = readCooldown(state)
  return cooldown === null ? 0 : cooldownRemainingSeconds(cooldown)
}

/** 限流倒计时是否还在走（等价于「验证按钮此刻必须禁用」） */
export const twoFactorCooldownActive = (state: TwoFactorViewState): boolean => twoFactorCooldownSeconds(state) > 0

/** 提交载荷；`null` = 不许发请求（码必须满 6 位、不在提交中、不在限流倒计时里） */
export const twoFactorSubmission = (
  state: TwoFactorViewState,
): { readonly email: string; readonly code: string; readonly challengeToken: string } | null => {
  if (state.submitting || twoFactorCooldownActive(state)) {
    return null
  }
  if (state.code.length !== VERIFY_CODE_LENGTH) {
    return null
  }
  return { email: state.email, code: state.code, challengeToken: state.challengeToken }
}

/** 验证按钮能否点（屏幕层用它接 `disabled`） */
export const canSubmitTwoFactor = (state: TwoFactorViewState): boolean => twoFactorSubmission(state) !== null

/**
 * 文案里要用的秒数：倒计时在走就报**实时剩余**（每秒减 1），否则回落到失败时记下的服务端秒数。
 * 两者都没有（非限流）就是 `null`，`errorCopyKeyOf` 会给普通文案。
 */
const copySeconds = (state: TwoFactorViewState): number | null => {
  const remaining = twoFactorCooldownSeconds(state)
  return remaining > 0 ? remaining : state.rateLimitSeconds
}

/** 错误文案键；空串 = 不显示（429 有秒数时给「请 N 秒后再试」） */
export const twoFactorErrorCopyKey = (state: TwoFactorViewState): string =>
  errorCopyKeyOf(state.errorCategory, copySeconds(state))

/** 错误文案的插值参数（只有限流那一档用 `{seconds}`） */
export const twoFactorErrorParams = (state: TwoFactorViewState): Record<string, number> =>
  errorCopyParamsOf(state.errorCategory, copySeconds(state))

/** 验证按钮的文案键：倒计时中给「N 秒后可重试」（按钮同时禁用，见 `canSubmitTwoFactor`） */
export const twoFactorSubmitLabelKey = (state: TwoFactorViewState): string =>
  twoFactorCooldownActive(state) ? 'auth.twoFactor.retryIn' : 'auth.twoFactor.submit'

/** 验证按钮文案的插值参数（只有倒计时那一档用 `{seconds}`） */
export const twoFactorSubmitLabelParams = (state: TwoFactorViewState): Record<string, number> =>
  twoFactorCooldownActive(state) ? { seconds: twoFactorCooldownSeconds(state) } : {}

export const reduceTwoFactor = (state: TwoFactorViewState, event: TwoFactorEvent): TwoFactorViewState => {
  switch (event.type) {
    case 'codeChanged': {
      const code = filterVerifyCode(event.value)
      // 只有已经报过错的码才边输边清错；否则用户每敲一位都会被「6 位数字」催一次
      return { ...state, code, codeError: state.codeError === null ? null : validateVerifyCode(code), errorCategory: null }
    }

    case 'codeBlurred':
      return { ...state, codeError: validateVerifyCode(state.code) }

    case 'submit': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      // 倒计时里按下不发请求：这不是「提交中」，单独留痕（按钮 disabled 没接上时这里会涨）
      if (isCooldownActive(state.cooldown)) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const codeError = validateVerifyCode(state.code)
      if (codeError !== null) {
        return { ...state, codeError, errorCategory: null }
      }
      return { ...state, submitting: true, codeError: null, errorCategory: null, rateLimitSeconds: null }
    }

    case 'submitFailed': {
      const category =
        event.deviceOnline === undefined
          ? classifyTwoFactorError(event.error)
          : classifyTwoFactorError(event.error, { deviceOnline: event.deviceOnline })
      const rateLimited = category === 'rateLimited'
      // 秒数的唯一来源是服务端 `Retry-After`（`rateLimitSecondsOf` 已回退 60 秒）；
      // 没有 `nowMs` 就只留秒数文案、不起倒计时（纯函数不自己读时钟）。
      const nowMs = event.nowMs
      return {
        ...state,
        submitting: false,
        errorCategory: category,
        rateLimitSeconds: rateLimited ? rateLimitSecondsOf(event.error?.retryAfterSeconds) : null,
        cooldown:
          rateLimited && typeof nowMs === 'number'
            ? startCooldownFor(nowMs, rateLimitSecondsOf(event.error?.retryAfterSeconds))
            : { startedAtMs: null, nowMs: state.cooldown.nowMs },
      }
    }

    case 'tick':
      return { ...state, cooldown: tickCooldown(state.cooldown, event.nowMs) }

    case 'submitSucceeded':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        rateLimitSeconds: null,
        cooldown: idleCooldown(state.cooldown.nowMs),
        code: '',
      }

    case 'back':
      // 返回时把在途状态清干净：留在 submitting 上的话，跳回登录页再回来仍然是「正在验证」
      return {
        ...state,
        backRequested: true,
        submitting: false,
        errorCategory: null,
        rateLimitSeconds: null,
        cooldown: idleCooldown(state.cooldown.nowMs),
        codeError: null,
      }

    case 'backHandled':
      return { ...state, backRequested: false }

    case 'reset':
      return createTwoFactorState({ email: state.email, challengeToken: state.challengeToken })

    default:
      return state
  }
}
