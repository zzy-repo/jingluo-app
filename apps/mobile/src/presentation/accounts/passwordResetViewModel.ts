/** 忘记密码 / 重置密码纯 ViewModel（两态合一，与注册页共享倒计时）。 */
import type { AccountErrorBody } from '@jingluo/account'

import { rateLimitSecondsOf } from '../../../../../src/services/api/retryAfter.js'
import {
  classifyAuthError,
  classifyVerifyCodeError,
  diagnosticRequestIdOf,
  errorCopyKey,
  errorCopyKeyOf,
  errorCopyParamsOf,
  isSilentError,
  type AuthErrorCategory,
} from './authErrors.js'
import { filterVerifyCode, normalizeEmail, validateEmail, validatePasswordChange, validateVerifyCode } from './authValidation.js'
import {
  cooldownRemainingSeconds,
  idleCooldown,
  isCooldownActive,
  startCooldown,
  startCooldownFor,
  tickCooldown,
  type CooldownState,
} from './verifyCodeCooldown.js'

export type PasswordResetStep = 'request' | 'confirm'

export interface PasswordResetViewState {
  readonly step: PasswordResetStep
  readonly email: string
  readonly code: string
  readonly newPassword: string
  readonly emailError: string | null
  readonly codeError: string | null
  readonly newPasswordError: string | null
  readonly submitting: boolean
  readonly sendingCode: boolean
  readonly errorCategory: AuthErrorCategory | null
  readonly errorRequestId?: string | null
  readonly sendCodeErrorCategory: AuthErrorCategory | null
  readonly sendCodeErrorRequestId?: string | null
  /** 提交重置 429 时的等待秒数（与发码 cooldown 互不覆盖）。 */
  readonly rateLimitSeconds: number | null
  readonly codeSentTo: string | null
  /** 重置成功（屏幕层据此提示「请用新密码登录」并跳回登录页） */
  readonly done: boolean
  readonly cooldown: CooldownState
  readonly passwordVisible: boolean
  readonly duplicateSubmits: number
}

export type PasswordResetEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'codeChanged'; readonly value: string }
  | { readonly type: 'newPasswordChanged'; readonly value: string }
  | { readonly type: 'passwordVisibilityToggled' }
  | { readonly type: 'fieldBlurred'; readonly field: 'email' | 'code' | 'newPassword' }
  | { readonly type: 'sendCodePressed'; readonly nowMs: number }
  | { readonly type: 'sendCodeSucceeded'; readonly nowMs: number; readonly email: string }
  | { readonly type: 'sendCodeFailed'; readonly error: AccountErrorBody | null; readonly nowMs: number }
  | { readonly type: 'tick'; readonly nowMs: number }
  | { readonly type: 'submitRequest' }
  | { readonly type: 'submitConfirm' }
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null; readonly deviceOnline?: boolean | null }
  | { readonly type: 'resetSucceeded' }
  | { readonly type: 'backToRequest' }

export const createPasswordResetState = (overrides: Partial<PasswordResetViewState> = {}): PasswordResetViewState => ({
  step: 'request',
  email: '',
  code: '',
  newPassword: '',
  emailError: null,
  codeError: null,
  newPasswordError: null,
  submitting: false,
  sendingCode: false,
  errorCategory: null,
  errorRequestId: null,
  sendCodeErrorCategory: null,
  sendCodeErrorRequestId: null,
  rateLimitSeconds: null,
  codeSentTo: null,
  done: false,
  cooldown: idleCooldown(0),
  passwordVisible: false,
  duplicateSubmits: 0,
  ...overrides,
})

export const resetCooldownSeconds = (state: PasswordResetViewState): number => cooldownRemainingSeconds(state.cooldown)

export const canSendResetCode = (state: PasswordResetViewState): boolean =>
  !state.sendingCode && !isCooldownActive(state.cooldown) && validateEmail(state.email) === null

export const sendResetCodeLabelKey = (state: PasswordResetViewState): string =>
  state.sendingCode
    ? 'auth.register.sendingCode'
    : isCooldownActive(state.cooldown)
      ? 'auth.register.resendIn'
      : 'auth.forgot.submit'

/** 「发码」这一步的载荷；`null` = 不许发请求 */
export const resetRequestSubmission = (state: PasswordResetViewState): { readonly email: string } | null => {
  if (state.submitting || state.sendingCode || !canSendResetCode(state)) {
    return null
  }
  return { email: normalizeEmail(state.email) }
}

/** 「用码换新密码」的载荷；`null` = 不许发请求 */
export const resetConfirmSubmission = (
  state: PasswordResetViewState,
): { readonly token: string; readonly password: string } | null => {
  if (state.submitting || state.step !== 'confirm') {
    return null
  }
  if (validateVerifyCode(state.code) !== null || validatePasswordChange(state.newPassword, null) !== null) {
    return null
  }
  return { token: state.code, password: state.newPassword }
}

export const canSubmitResetRequest = (state: PasswordResetViewState): boolean => resetRequestSubmission(state) !== null

export const canSubmitResetConfirm = (state: PasswordResetViewState): boolean => resetConfirmSubmission(state) !== null

export const resetErrorCopyKey = (state: PasswordResetViewState): string =>
  errorCopyKeyOf(state.errorCategory, state.rateLimitSeconds)

/** 重置失败文案的插值参数（只有限流那一档用 `{seconds}`，口径同登录页） */
export const resetErrorParams = (state: PasswordResetViewState): Record<string, number> =>
  errorCopyParamsOf(state.errorCategory, state.rateLimitSeconds)

/** 发码失败文案键（429 且倒计时在走时走 `auth.error.rateLimitedIn`）。 */
export const sendResetCodeErrorCopyKey = (state: PasswordResetViewState): string => {
  if (isSilentError(state.sendCodeErrorCategory)) {
    return ''
  }
  if (state.sendCodeErrorCategory === 'rateLimited' && isCooldownActive(state.cooldown)) {
    return 'auth.error.rateLimitedIn'
  }
  return errorCopyKey(state.sendCodeErrorCategory)
}

/** 找回密码发码失败文案的 i18n 参数（只有限流那一档用 `{seconds}`） */
export const sendResetCodeErrorParams = (state: PasswordResetViewState): Record<string, number> =>
  isCooldownActive(state.cooldown) ? { seconds: resetCooldownSeconds(state) } : {}

export const resetErrorRequestId = (state: PasswordResetViewState): string | null =>
  state.errorCategory === 'maintenance' || state.errorCategory === 'unrecognized'
    ? (state.errorRequestId ?? null)
    : null

export const sendResetCodeErrorRequestId = (state: PasswordResetViewState): string | null =>
  state.sendCodeErrorCategory === 'maintenance' || state.sendCodeErrorCategory === 'unrecognized'
    ? (state.sendCodeErrorRequestId ?? null)
    : null

export const reducePasswordReset = (
  state: PasswordResetViewState,
  event: PasswordResetEvent,
): PasswordResetViewState => {
  switch (event.type) {
    case 'emailChanged':
      return {
        ...state,
        email: event.value,
        emailError: state.emailError === null ? null : validateEmail(event.value),
        errorCategory: null,
        errorRequestId: null,
      }

    case 'codeChanged':
      return {
        ...state,
        code: filterVerifyCode(event.value),
        codeError: state.codeError === null ? null : validateVerifyCode(event.value),
        errorCategory: null,
        errorRequestId: null,
      }

    case 'newPasswordChanged':
      return {
        ...state,
        newPassword: event.value,
        newPasswordError:
          state.newPasswordError === null ? null : validatePasswordChange(event.value, null),
        errorCategory: null,
        errorRequestId: null,
      }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'fieldBlurred':
      switch (event.field) {
        case 'email':
          return { ...state, emailError: validateEmail(state.email) }
        case 'code':
          return { ...state, codeError: validateVerifyCode(state.code) }
        case 'newPassword':
        default:
          return { ...state, newPasswordError: validatePasswordChange(state.newPassword, null) }
      }

    case 'sendCodePressed': {
      if (state.sendingCode || isCooldownActive(state.cooldown)) {
        return state
      }
      if (validateEmail(state.email) !== null) {
        return { ...state, emailError: validateEmail(state.email) }
      }
      return {
        ...state,
        sendingCode: true,
        sendCodeErrorCategory: null,
        sendCodeErrorRequestId: null,
        cooldown: tickCooldown(state.cooldown, event.nowMs),
      }
    }

    case 'sendCodeSucceeded':
      // 发码成功即进入第二步：留在第一步让用户自己再按一次「下一步」纯属多余
      return {
        ...state,
        step: 'confirm',
        sendingCode: false,
        sendCodeErrorCategory: null,
        sendCodeErrorRequestId: null,
        codeSentTo: normalizeEmail(event.email),
        cooldown: startCooldown(event.nowMs),
      }

    case 'sendCodeFailed': {
      const category = classifyAuthError(event.error)
      return {
        ...state,
        sendingCode: false,
        sendCodeErrorCategory: category,
        sendCodeErrorRequestId: diagnosticRequestIdOf(category, event.error),
        // 429：按服务端 `Retry-After` 起倒计时（没有就 60 秒），与注册页同一个口径
        cooldown:
          category === 'rateLimited'
            ? startCooldownFor(event.nowMs, rateLimitSecondsOf(event.error?.retryAfterSeconds))
            : tickCooldown(state.cooldown, event.nowMs),
      }
    }

    case 'tick':
      return { ...state, cooldown: tickCooldown(state.cooldown, event.nowMs) }

    case 'submitRequest': {
      if (state.submitting || state.sendingCode) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const emailError = validateEmail(state.email)
      if (emailError !== null) {
        return { ...state, emailError, errorCategory: null, errorRequestId: null }
      }
      return { ...state, submitting: true, emailError: null, errorCategory: null, errorRequestId: null }
    }

    case 'submitConfirm': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const codeError = validateVerifyCode(state.code)
      const newPasswordError = validatePasswordChange(state.newPassword, null)
      if (codeError !== null || newPasswordError !== null) {
        return { ...state, codeError, newPasswordError, errorCategory: null, errorRequestId: null }
      }
      return {
        ...state,
        submitting: true,
        codeError: null,
        newPasswordError: null,
        errorCategory: null,
        errorRequestId: null,
        rateLimitSeconds: null,
      }
    }

    case 'submitFailed': {
      const category =
        event.deviceOnline === undefined
          ? classifyVerifyCodeError(event.error)
          : classifyVerifyCodeError(event.error, { deviceOnline: event.deviceOnline })
      return {
        ...state,
        submitting: false,
        errorCategory: category,
        errorRequestId: diagnosticRequestIdOf(category, event.error),
        // 429：与登录页同一口径 —— 秒数只认服务端 `Retry-After`，没有就 60 秒
        rateLimitSeconds: category === 'rateLimited' ? rateLimitSecondsOf(event.error?.retryAfterSeconds) : null,
      }
    }

    case 'resetSucceeded':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        errorRequestId: null,
        rateLimitSeconds: null,
        done: true,
        code: '',
        newPassword: '',
        passwordVisible: false,
      }

    case 'backToRequest':
      return {
        ...state,
        step: 'request',
        code: '',
        codeError: null,
        errorCategory: null,
        errorRequestId: null,
        rateLimitSeconds: null,
        newPassword: '',
        newPasswordError: null,
      }

    default:
      return state
  }
}
