/** 注册页纯 ViewModel（发码失败与提交注册错误独立槽位）。 */
import type { AccountErrorBody, RegisterInput } from '@jingluo/account'

import {
  classifyAuthError,
  classifyVerifyCodeError,
  diagnosticRequestIdOf,
  errorCopyKey,
  isSilentError,
  type AuthErrorCategory,
} from './authErrors.js'
import { rateLimitSecondsOf } from '../../../../../src/services/api/retryAfter.js'
import { filterVerifyCode, normalizeEmail, validateRegisterForm, type RegisterFormOptions } from './authValidation.js'
import {
  cooldownRemainingSeconds,
  idleCooldown,
  isCooldownActive,
  startCooldown,
  startCooldownFor,
  tickCooldown,
  type CooldownState,
} from './verifyCodeCooldown.js'

export interface RegisterViewState {
  readonly email: string
  readonly password: string
  /** 确认密码（基准 `RegisterPage.tsx:309-323`，纯前端一致性校验，不进请求体） */
  readonly confirmPassword: string
  readonly verifyCode: string
  /** 邀请码（基准 `RegisterPage.tsx:326-339`，可选，**真的进请求体** `invitation_code`） */
  readonly invitationCode: string
  readonly emailError: string | null
  readonly passwordError: string | null
  readonly confirmPasswordError: string | null
  readonly verifyCodeError: string | null
  /** 提交注册中 */
  readonly submitting: boolean
  /** 正在发送验证码 */
  readonly sendingCode: boolean
  /** 提交注册失败（验证码错 / 邮箱已注册 / 维护 …） */
  readonly errorCategory: AuthErrorCategory | null
  readonly errorRequestId?: string | null
  /** 发码失败（**限流单独走这一格**，不会被显示成「验证码错误」） */
  readonly sendCodeErrorCategory: AuthErrorCategory | null
  readonly sendCodeErrorRequestId?: string | null
  /** 发码成功后的提示邮箱（`null` = 还没发成功过） */
  readonly codeSentTo: string | null
  readonly cooldown: CooldownState
  readonly passwordVisible: boolean
  /** 服务端是否要求邮箱验证码（不需要时验证码不参与本地校验） */
  readonly requireCode: boolean
  /** 是否校验确认密码（仅渲染该行时开启）。 */
  readonly confirmPasswordRequired: boolean
  readonly duplicateSubmits: number
  /** 倒计时中仍被按下的次数（诊断用：按钮 disabled 没接上时这里会涨） */
  readonly blockedSendCodeRequests: number
}

export type RegisterEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'passwordChanged'; readonly value: string }
  | { readonly type: 'confirmPasswordChanged'; readonly value: string }
  | { readonly type: 'invitationCodeChanged'; readonly value: string }
  | { readonly type: 'verifyCodeChanged'; readonly value: string }
  | { readonly type: 'passwordVisibilityToggled' }
  /** 功能开关到位 / 变化时同步「服务端要不要验证码」（`emailVerifyEnabled`） */
  | { readonly type: 'codeRequirementChanged'; readonly requireCode: boolean }
  | {
      readonly type: 'fieldBlurred'
      readonly field: 'email' | 'password' | 'confirmPassword' | 'verifyCode'
    }
  | { readonly type: 'sendCodePressed'; readonly nowMs: number }
  | { readonly type: 'sendCodeSucceeded'; readonly nowMs: number; readonly email: string }
  | { readonly type: 'sendCodeFailed'; readonly error: AccountErrorBody | null; readonly nowMs: number }
  | { readonly type: 'tick'; readonly nowMs: number }
  | { readonly type: 'submit' }
  /**
   * 提交失败。`deviceOnline` 由控制器从宿主探针带进来（口径同登录页，见
   * `authErrors.ts` 的 `AuthErrorContext`）：它是「网络故障」与「服务不可用」唯一的区分依据。
   */
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null; readonly deviceOnline?: boolean | null }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'reset'; readonly nowMs: number }

export const createRegisterState = (overrides: Partial<RegisterViewState> = {}): RegisterViewState => ({
  email: '',
  password: '',
  confirmPassword: '',
  verifyCode: '',
  invitationCode: '',
  emailError: null,
  passwordError: null,
  confirmPasswordError: null,
  verifyCodeError: null,
  submitting: false,
  sendingCode: false,
  errorCategory: null,
  errorRequestId: null,
  sendCodeErrorCategory: null,
  sendCodeErrorRequestId: null,
  codeSentTo: null,
  cooldown: idleCooldown(0),
  passwordVisible: false,
  requireCode: true,
  confirmPasswordRequired: false,
  duplicateSubmits: 0,
  blockedSendCodeRequests: 0,
  ...overrides,
})

/** 倒计时剩余秒数（屏幕层每秒 `tick` 之后重算） */
export const cooldownSeconds = (state: RegisterViewState): number => cooldownRemainingSeconds(state.cooldown)

/** 发码按钮此刻能不能点：没在发、不在倒计时、邮箱通过本地校验 */
export const canSendCode = (state: RegisterViewState): boolean => {
  if (state.sendingCode || isCooldownActive(state.cooldown)) {
    return false
  }
  return validateRegisterForm(
    { email: state.email, password: state.password, verifyCode: state.verifyCode },
    { requireCode: false },
  ).email === null
}

/** 发码按钮的文案键（倒计时中给「N 秒后可重发」） */
export const sendCodeButtonLabelKey = (state: RegisterViewState): string =>
  state.sendingCode
    ? 'auth.register.sendingCode'
    : isCooldownActive(state.cooldown)
      ? 'auth.register.resendIn'
      : 'auth.register.sendCode'

/** 发码按钮的 i18n 参数（只有倒计时文案用到 `{seconds}`） */
export const sendCodeButtonParams = (state: RegisterViewState): Record<string, string | number> =>
  isCooldownActive(state.cooldown) ? { seconds: String(cooldownSeconds(state)) } : {}

export const canSubmitRegister = (state: RegisterViewState): boolean => {
  if (state.submitting) {
    return false
  }
  return validateRegisterForm(state, validateOptions(state)).ok
}

/** 校验口径：验证码/确认密码要不要参与，都由**本屏真的渲染了什么**决定 */
const validateOptions = (state: RegisterViewState): RegisterFormOptions => ({
  requireCode: state.requireCode,
  requireConfirmPassword: state.confirmPasswordRequired,
})

/** 提交载荷；`null` = 不许发请求（防重复提交的唯一开关） */
export const registerSubmission = (state: RegisterViewState): RegisterInput | null => {
  if (!canSubmitRegister(state)) {
    return null
  }
  const invitationCode = state.invitationCode.trim()
  const verifyCode = state.verifyCode.trim()
  return {
    email: normalizeEmail(state.email),
    password: state.password,
    // 基准注册页的验证码字段（`settings-auth-code`）：以前这里没带，用户填的码被静默丢掉，
    // 反而塞了一个 `displayName = 邮箱前缀`。现在按域契约如实送 `verifyCode`。
    // 但**没有码就不发这个键**：服务端不要验证码时（`requireCode=false`，输入框里可能还留着
    // 上一次输入的残值）发 `verify_code: ""` 是把「没填」说成「填了个空串」，与基准
    // `if (input.verifyCode)` 的口径不一致（#157）。
    ...(state.requireCode && verifyCode !== '' ? { verifyCode } : {}),
    // 邀请码**可选**：留空就不带这个键（基准 `src/services/consume/auth.ts:407`
    // `if (input.invitationCode) body.invitation_code = input.invitationCode` 同一口径）
    ...(invitationCode === '' ? {} : { invitationCode }),
  }
}

/** 提交注册这一步的错误文案键；空串 = 不显示 */
export const registerErrorCopyKey = (state: RegisterViewState): string =>
  isSilentError(state.errorCategory) ? '' : errorCopyKey(state.errorCategory)

/** 发码这一步的错误文案键；空串 = 不显示（限流会走 `auth.error.rateLimited`） */
/** 发码失败文案键（429 倒计时中走 `auth.error.rateLimitedIn`）。 */
export const sendCodeErrorCopyKey = (state: RegisterViewState): string => {
  if (isSilentError(state.sendCodeErrorCategory)) {
    return ''
  }
  if (state.sendCodeErrorCategory === 'rateLimited' && isCooldownActive(state.cooldown)) {
    return 'auth.error.rateLimitedIn'
  }
  return errorCopyKey(state.sendCodeErrorCategory)
}

/** 发码失败文案的 i18n 参数（只有限流那一档用 `{seconds}`） */
export const sendCodeErrorParams = (state: RegisterViewState): Record<string, number> =>
  isCooldownActive(state.cooldown) ? { seconds: cooldownSeconds(state) } : {}

/** 发码失败是否是限流（界面据此把「稍后再试」放在倒计时旁边，而不是放在验证码输入框下面） */
export const sendCodeRateLimited = (state: RegisterViewState): boolean => state.sendCodeErrorCategory === 'rateLimited'

export const registerErrorRequestId = (state: RegisterViewState): string | null =>
  state.errorCategory === 'maintenance' || state.errorCategory === 'unrecognized'
    ? (state.errorRequestId ?? null)
    : null

export const sendCodeErrorRequestId = (state: RegisterViewState): string | null =>
  state.sendCodeErrorCategory === 'maintenance' || state.sendCodeErrorCategory === 'unrecognized'
    ? (state.sendCodeErrorRequestId ?? null)
    : null

export const reduceRegister = (state: RegisterViewState, event: RegisterEvent): RegisterViewState => {
  switch (event.type) {
    case 'emailChanged':
      return {
        ...state,
        email: event.value,
        emailError:
          state.emailError === null
            ? null
            : validateRegisterForm(
                { email: event.value, password: state.password, verifyCode: state.verifyCode },
                { requireCode: false },
              ).email,
        errorCategory: null,
        errorRequestId: null,
      }

    case 'passwordChanged':
      return {
        ...state,
        password: event.value,
        passwordVisible: state.passwordVisible,
        // 已经亮过错的字段跟着改写：与邮箱行同一个口径（没亮过就不在打字途中突然变红）
        passwordError:
          state.passwordError === null ? null : validateRegisterForm({ ...state, password: event.value }, validateOptions(state)).password,
        confirmPasswordError:
          state.confirmPasswordError === null
            ? null
            : validateRegisterForm({ ...state, password: event.value }, validateOptions(state)).confirmPassword,
        errorCategory: null,
        errorRequestId: null,
      }

    case 'confirmPasswordChanged':
      return {
        ...state,
        confirmPassword: event.value,
        confirmPasswordError:
          state.confirmPasswordError === null
            ? null
            : validateRegisterForm({ ...state, confirmPassword: event.value }, validateOptions(state)).confirmPassword,
        errorCategory: null,
        errorRequestId: null,
      }

    case 'invitationCodeChanged':
      // 邀请码是可选字段：本地不判格式（真正的判定在服务端，见基准 `inviteCodeInvalid`）
      return { ...state, invitationCode: event.value, errorCategory: null, errorRequestId: null }

    case 'codeRequirementChanged':
      return state.requireCode === event.requireCode
        ? state
        : {
            ...state,
            requireCode: event.requireCode,
            // 不再要求验证码时，之前那条「请填写验证码」的提示必须一起消失
            verifyCodeError: event.requireCode ? state.verifyCodeError : null,
          }

    case 'verifyCodeChanged':
      return {
        ...state,
        verifyCode: filterVerifyCode(event.value),
        verifyCodeError: null,
        errorCategory: null,
        errorRequestId: null,
      }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'fieldBlurred': {
      const issues = validateRegisterForm(state, validateOptions(state))
      switch (event.field) {
        case 'email':
          return { ...state, emailError: issues.email }
        case 'password':
          return { ...state, passwordError: issues.password }
        case 'confirmPassword':
          return { ...state, confirmPasswordError: issues.confirmPassword }
        case 'verifyCode':
        default:
          return { ...state, verifyCodeError: issues.verifyCode }
      }
    }

    case 'sendCodePressed': {
      if (state.sendingCode || isCooldownActive(state.cooldown)) {
        return { ...state, blockedSendCodeRequests: state.blockedSendCodeRequests + 1 }
      }
      if (!canSendCode(state)) {
        return { ...state, emailError: validateRegisterForm(state, { requireCode: false }).email }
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
      // 成功才起跳 60 秒：失败时锁 60 秒等于「服务端已经限流、本地再罚一次」
      return {
        ...state,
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
        // 429 不是「验证码错」：按服务端 `Retry-After` 起倒计时（没有就 60 秒），
        // 按钮自己就禁用了 —— 这就是「不会无限重试」的客户端那一半。
        cooldown:
          category === 'rateLimited'
            ? startCooldownFor(event.nowMs, rateLimitSecondsOf(event.error?.retryAfterSeconds))
            : tickCooldown(state.cooldown, event.nowMs),
      }
    }

    case 'tick':
      return { ...state, cooldown: tickCooldown(state.cooldown, event.nowMs) }

    case 'submit': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const issues = validateRegisterForm(state, validateOptions(state))
      if (!issues.ok) {
        return {
          ...state,
          emailError: issues.email,
          passwordError: issues.password,
          confirmPasswordError: issues.confirmPassword,
          verifyCodeError: issues.verifyCode,
          errorCategory: null,
          errorRequestId: null,
        }
      }
      return {
        ...state,
        submitting: true,
        emailError: null,
        passwordError: null,
        confirmPasswordError: null,
        verifyCodeError: null,
        errorCategory: null,
        errorRequestId: null,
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
      }
    }

    case 'submitSucceeded':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        errorRequestId: null,
        password: '',
        confirmPassword: '',
        passwordVisible: false,
      }

    case 'reset':
      return createRegisterState({ cooldown: idleCooldown(event.nowMs) })

    default:
      return state
  }
}
