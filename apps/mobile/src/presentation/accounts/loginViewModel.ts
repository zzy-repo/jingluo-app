/** 登录页纯 ViewModel：提交防重、分类错误映射、密码仅保留在 state.password。 */
import type { AccountErrorBody, LoginInput } from '@jingluo/account'

import {
  classifyAuthError,
  diagnosticRequestIdOf,
  errorCopyKeyOf,
  errorCopyParamsOf,
  readTwoFactorChallengeToken,
  type AuthErrorCategory,
} from './authErrors.js'
import { rateLimitSecondsOf } from '../../../../../src/services/api/retryAfter.js'
import { normalizeEmail, validateLoginForm } from './authValidation.js'

export interface LoginViewState {
  readonly email: string
  readonly password: string
  /** 行内校验：i18n 键，`null` = 通过 */
  readonly emailError: string | null
  readonly passwordError: string | null
  /** 提交中（此时 `loginSubmission()` 返回 null，请求发不出去） */
  readonly submitting: boolean
  /** 上一次提交失败的类别；`null` = 没有错误要显示 */
  readonly errorCategory: AuthErrorCategory | null
  /** 仅当 errorCategory 为 maintenance / unrecognized 且服务端返回 requestId 时存在 */
  readonly errorRequestId?: string | null
  /** 提交中的重复按下次数（诊断用；一直涨说明 disabled 没接上） */
  readonly duplicateSubmits: number
  /** 密码框是否显示明文 */
  readonly passwordVisible: boolean
  /** 服务端要求两步验证时带回的挑战票据；非 null 时界面应跳到 2FA 页 */
  readonly twoFactorChallenge: string | null
  /** 与 `twoFactorChallenge` 同步的票据别名（W15-01 子项 A 契约） */
  readonly challengeToken: string | null
  /** 表单上方本地回执的 i18n 键（如注册成功请登录），`null` = 无回执。 */
  readonly noticeKey: string | null
  /**
   * 429 被限流时「还要等多少秒」（Issue #129）：服务端 `Retry-After`，没有就 60 秒。
   * `null` = 最近一次失败不是限流。文案据此说「请 N 秒后再试」而不是一句「太频繁」。
   */
  readonly rateLimitSeconds: number | null
}

export type LoginEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'passwordChanged'; readonly value: string }
  /** 失焦才提示（边输边报错会让「还没输完」变成一片红） */
  | { readonly type: 'fieldBlurred'; readonly field: 'email' | 'password' }
  | { readonly type: 'passwordVisibilityToggled' }
  | { readonly type: 'submit' }
  /**
   * 提交失败。`deviceOnline` 由控制器从宿主探针带进来（Web = `navigator.onLine`，
   * 原生端暂时为 `null`）：它是「网络故障」与「服务不可用」唯一的区分依据，
   * 分类本身仍然由 `classifyAuthError` 这个纯函数做（见 `authErrors.ts` 的 `AuthErrorContext`）。
   */
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null; readonly deviceOnline?: boolean | null }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'twoFactorRequested'; readonly challengeToken: string }
  | { readonly type: 'twoFactorCancelled' }
  /**
   * 「回登录表单」—— 原产品 `reduceAuthCard` 的 `back-to-login`（`settingsAuthCardModel.ts:207`）。
   * 注册 / 重置链路结束时唯一该派的事件：一张**新的**登录表单 + 预填邮箱。
   */
  | { readonly type: 'backToLogin'; readonly email: string; readonly notice?: string | null }
  | { readonly type: 'reset' }

export const createLoginState = (overrides: Partial<LoginViewState> = {}): LoginViewState => {
  const challenge = overrides.challengeToken ?? overrides.twoFactorChallenge ?? null
  return {
    email: '',
    password: '',
    emailError: null,
    passwordError: null,
    submitting: false,
    errorCategory: null,
    errorRequestId: null,
    duplicateSubmits: 0,
    passwordVisible: false,
    twoFactorChallenge: challenge,
    challengeToken: challenge,
    noticeKey: null,
    rateLimitSeconds: null,
    ...overrides,
  }
}

/** 此刻能否提交：没在提交中且表单通过本地校验 */
export const canSubmitLogin = (state: LoginViewState): boolean => {
  if (state.submitting) {
    return false
  }
  return validateLoginForm(state).ok
}

/**
 * 提交载荷。返回 `null` 就是**不许发请求** —— 这是防重复提交的唯一开关，
 * 屏幕层必须用它而不是自己判断 `view.submitting`。
 */
export const loginSubmission = (state: LoginViewState): LoginInput | null => {
  if (!canSubmitLogin(state)) {
    return null
  }
  return { email: normalizeEmail(state.email), password: state.password }
}

/** 错误条文案键；空串 = 不显示（429 带秒数走 `auth.error.rateLimitedIn`）。 */
export const loginErrorCopyKey = (state: LoginViewState): string =>
  errorCopyKeyOf(state.errorCategory, state.rateLimitSeconds)

/** 错误条文案的 i18n 参数（只有限流那一档用 `{seconds}`） */
export const loginErrorParams = (state: LoginViewState): Record<string, number> =>
  errorCopyParamsOf(state.errorCategory, state.rateLimitSeconds)

/** 仅在 maintenance / unrecognized 时返回服务端 requestId */
export const loginErrorRequestId = (state: LoginViewState): string | null =>
  state.errorCategory === 'maintenance' || state.errorCategory === 'unrecognized'
    ? (state.errorRequestId ?? null)
    : null

/** 登录是否已进入「等 2FA」状态（屏幕层据此把路由推到两步验证页） */
export const awaitingTwoFactor = (state: LoginViewState): boolean =>
  state.twoFactorChallenge !== null || state.challengeToken !== null

/** 读取当前保存的 2FA 挑战票据 */
export const loginChallengeToken = (state: LoginViewState): string | null =>
  state.challengeToken ?? state.twoFactorChallenge

export const reduceLogin = (state: LoginViewState, event: LoginEvent): LoginViewState => {
  switch (event.type) {
    case 'emailChanged': {
      // 已经报过错的字段才边输边重算：没报过错的字段保持安静
      const emailError = state.emailError === null ? null : validateLoginForm({ email: event.value, password: state.password }).email
      return { ...state, email: event.value, emailError, errorCategory: null, errorRequestId: null }
    }

    case 'passwordChanged':
      return {
        ...state,
        password: event.value,
        passwordError: state.passwordError === null ? null : validateLoginForm({ email: state.email, password: event.value }).password,
        errorCategory: null,
        errorRequestId: null,
      }

    case 'fieldBlurred': {
      const issues = validateLoginForm(state)
      return event.field === 'email'
        ? { ...state, emailError: issues.email }
        : { ...state, passwordError: issues.password }
    }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'submit': {
      if (state.submitting) {
        // 重复提交：不产生第二次请求，但留痕（按钮 disabled 没接上时这里会一直涨）
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const issues = validateLoginForm(state)
      if (!issues.ok) {
        return {
          ...state,
          emailError: issues.email,
          passwordError: issues.password,
          errorCategory: null,
        }
      }
      return {
        ...state,
        submitting: true,
        emailError: null,
        passwordError: null,
        errorCategory: null,
        errorRequestId: null,
        rateLimitSeconds: null,
        twoFactorChallenge: null,
        challengeToken: null,
      }
    }

    case 'submitFailed': {
      const challenge = readTwoFactorChallengeToken(event.error)
      if (challenge !== null) {
        return {
          ...state,
          submitting: false,
          errorCategory: null,
          errorRequestId: null,
          twoFactorChallenge: challenge,
          challengeToken: challenge,
        }
      }
      // 只分类一次：同一份错误体在两次调用里必须得到同一个类别（`classifyAuthError` 是纯函数，
      // 但连调两次只会让「设备在线」这个上下文被读两次）。
      const category = classifyAuthError(event.error, { deviceOnline: event.deviceOnline ?? null })
      return {
        ...state,
        submitting: false,
        errorCategory: category,
        errorRequestId: diagnosticRequestIdOf(category, event.error),
        twoFactorChallenge: null,
        challengeToken: null,
        // 429：把服务端的等待秒数留下来（没有就 60 秒），文案要说「请 N 秒后再试」
        rateLimitSeconds: category === 'rateLimited' ? rateLimitSecondsOf(event.error?.retryAfterSeconds) : null,
      }
    }

    case 'submitSucceeded':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        errorRequestId: null,
        rateLimitSeconds: null,
        password: '',
        passwordVisible: false,
        twoFactorChallenge: null,
        challengeToken: null,
      }

    case 'twoFactorRequested':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        errorRequestId: null,
        twoFactorChallenge: event.challengeToken,
        challengeToken: event.challengeToken,
      }

    case 'twoFactorCancelled':
      return { ...state, twoFactorChallenge: null, challengeToken: null }

    case 'backToLogin':
      // 与原产品同义：注册留下的密码 / 校验痕迹 / 错误类别 / 明文开关一律丢掉，只把邮箱带过来。
      // 会话不在这里建立（注册成功**不**自动登录，见 `signUp` 的 `autoSignIn: false`）。
      return createLoginState({ email: event.email, noticeKey: event.notice ?? null })

    case 'reset':
      return createLoginState()

    default:
      return state
  }
}
