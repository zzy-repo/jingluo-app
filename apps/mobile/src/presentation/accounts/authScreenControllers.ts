/** 账号页面控制器层：绑定 ViewModel 状态机、异步动作与冷却定时器。 */
import { useCallback, useEffect, useReducer } from 'react'
import type { AccountErrorBody } from '@jingluo/account'

import { ACCOUNT_TEST_IDS } from '@jingluo/ui-native/testIDs'
import { copyAccountDiagnosticText, type AccountScreenDeps } from './accountsRuntime.js'
import { readTwoFactorChallengeToken } from './authErrors.js'
import {
  createLoginState,
  loginSubmission,
  reduceLogin,
  type LoginViewState,
} from './loginViewModel.js'
import {
  createRegisterState,
  reduceRegister,
  registerSubmission,
  sendCodeButtonLabelKey,
  type RegisterViewState,
} from './registerViewModel.js'
import {
  createTwoFactorState,
  reduceTwoFactor,
  twoFactorCooldownActive,
  twoFactorSubmission,
  type TwoFactorViewState,
} from './twoFactorViewModel.js'
import {
  createPasswordResetState,
  reducePasswordReset,
  resetConfirmSubmission,
  resetRequestSubmission,
  type PasswordResetViewState,
} from './passwordResetViewModel.js'

const UNSUPPORTED: AccountErrorBody = { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }

let pendingAuthOrigin = ''

/** 暂存跨注册→登录跳转的来源路径（不干扰路由契约正则）。 */
export const rememberAuthOrigin = (origin: string | null | undefined): void => {
  pendingAuthOrigin = typeof origin === 'string' ? origin.trim() : ''
}

/** 消费一次暂存的来源路径。 */
export const takePendingAuthOrigin = (): string => {
  const next = pendingAuthOrigin
  pendingAuthOrigin = ''
  return next
}

export const readDeviceOnline = (): boolean | null => {
  try {
    const nav: unknown = (globalThis as { navigator?: unknown }).navigator
    if (typeof nav === 'object' && nav !== null && 'onLine' in nav) {
      const value = (nav as { onLine?: unknown }).onLine
      return typeof value === 'boolean' ? value : null
    }
    return null
  } catch {
    return null
  }
}

const asErrorBody = (error: unknown): AccountErrorBody => {
  if (typeof error === 'object' && error !== null && 'kind' in error && 'i18nKey' in error) {
    return error as AccountErrorBody
  }
  return { kind: 'network', i18nKey: 'consumeErrNetwork' }
}

export interface SignInDestination {
  readonly origin?: string | null
}

export const DEFAULT_SIGNED_IN_HREF = '/settings/account'

/** 只允许站内绝对路径作为登录回跳目标，防开放重定向。 */
export const signedInHrefOf = (destination?: SignInDestination): string => {
  const origin = typeof destination?.origin === 'string' ? destination.origin.trim() : ''
  if (origin === '' || origin[0] !== '/' || origin.startsWith('//')) {
    return DEFAULT_SIGNED_IN_HREF
  }
  for (let i = 0; i < origin.length; i += 1) {
    if (origin.charCodeAt(i) < 0x20) {
      return DEFAULT_SIGNED_IN_HREF
    }
  }
  return origin
}

export interface AuthNavigation {
  readonly onSignedIn: (destination?: SignInDestination) => void
  readonly onToRegister: () => void
  readonly onToLogin: () => void
  readonly onForgotPassword: () => void
  readonly onRequireTwoFactor: (input: { readonly email: string; readonly challengeToken?: string }) => void
}

export interface RegisterNavigation {
  readonly onRegistered: (input: { readonly email: string }) => void
  readonly onToLogin: () => void
}

/** 构建认证子路由共享的登录导航适配器（不改变单文件契约断言）。 */
export const createAuthRouteLoginNavigation = (input: {
  readonly origin: string
  readonly dismissTo: (href: string) => void
  readonly push: (href: string) => void
  readonly onToRegister: () => void
  readonly onToLogin: () => void
}): AuthNavigation => ({
  onSignedIn: (destination) => input.dismissTo(signedInHrefOf(destination ?? { origin: input.origin })),
  onToRegister: input.onToRegister,
  onToLogin: input.onToLogin,
  onForgotPassword: () =>
    input.push(
      input.origin === '' ? '/forgot-password' : `/forgot-password?from=${encodeURIComponent(input.origin)}`,
    ),
  onRequireTwoFactor: ({ email, challengeToken }) => {
    const query =
      challengeToken !== undefined && challengeToken !== ''
        ? `email=${encodeURIComponent(email)}&challengeToken=${encodeURIComponent(challengeToken)}`
        : `email=${encodeURIComponent(email)}`
    input.push(
      input.origin === '' ? `/two-factor?${query}` : `/two-factor?${query}&from=${encodeURIComponent(input.origin)}`,
    )
  },
})

export interface LoginController {
  readonly view: LoginViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onPasswordChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'password') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSubmit: () => void
    readonly onForgotPassword: () => void
    readonly onToRegister: () => void
    readonly onCopyRequestId: (requestId: string) => Promise<boolean>
    readonly onBackToLoginFromRegister: (email: string) => void
    readonly onReset: () => void
  }
}

export const useLoginController = (
  deps: AccountScreenDeps | null,
  nav: AuthNavigation,
  initial: Partial<LoginViewState> = {},
  origin: string | null = null,
): LoginController => {
  const [view, dispatch] = useReducer(reduceLogin, initial, createLoginState)
  const onSubmit = useCallback(() => {
    const payload = loginSubmission(view)
    if (payload === null) {
      dispatch({ type: 'submit' })
      return
    }
    dispatch({ type: 'submit' })
    if (deps === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.session
      .signIn(payload)
      .then((outcome) => {
        if (outcome.result.ok) {
          dispatch({ type: 'submitSucceeded' })
          nav.onSignedIn({ origin })
          return
        }
        const challengeToken = readTwoFactorChallengeToken(outcome.result.error)
        if (challengeToken !== null) {
          dispatch({ type: 'twoFactorRequested', challengeToken })
          nav.onRequireTwoFactor({ email: payload.email, challengeToken })
          return
        }
        dispatch({ type: 'submitFailed', error: outcome.result.error, deviceOnline: readDeviceOnline() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error), deviceOnline: readDeviceOnline() })
      })
  }, [deps, nav, origin, view])

  const onCopyRequestId = useCallback(
    (requestId: string): Promise<boolean> =>
      typeof deps?.copyText === 'function' ? deps.copyText(requestId) : copyAccountDiagnosticText(null, requestId),
    [deps],
  )

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onPasswordChanged: (value) => dispatch({ type: 'passwordChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSubmit,
      onForgotPassword: nav.onForgotPassword,
      onToRegister: nav.onToRegister,
      onCopyRequestId,
      onBackToLoginFromRegister: (email) => dispatch({ type: 'backToLogin', email }),
      onReset: () => dispatch({ type: 'reset' }),
    },
  }
}

const useCooldownTicker = (active: boolean, tick: (nowMs: number) => void): void => {
  useEffect(() => {
    if (!active) return
    const handle = setInterval(() => {
      tick(Date.now())
    }, 1000)
    return () => {
      clearInterval(handle)
    }
  }, [active, tick])
}

export interface RegisterScreenFlags {
  readonly emailVerifyEnabled: boolean | null
  readonly invitationCodeEnabled: boolean
}

export interface RegisterController {
  readonly view: RegisterViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onPasswordChanged: (value: string) => void
    readonly onConfirmPasswordChanged: (value: string) => void
    readonly onInvitationCodeChanged: (value: string) => void
    readonly onVerifyCodeChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'password' | 'confirmPassword' | 'verifyCode') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSendCode: () => void
    readonly onSubmit: () => void
    readonly onToLogin: () => void
    readonly onCopyRequestId: (requestId: string) => Promise<boolean>
    readonly onReset: () => void
  }
}

export const useRegisterController = (
  deps: AccountScreenDeps | null,
  nav: RegisterNavigation,
  flags: RegisterScreenFlags = { emailVerifyEnabled: true, invitationCodeEnabled: false },
  origin: string | null = null,
): RegisterController => {
  const requireCode = flags.emailVerifyEnabled !== false
  const [view, dispatch] = useReducer(
    reduceRegister,
    createRegisterState({ requireCode, confirmPasswordRequired: true }),
  )

  useEffect(() => {
    dispatch({ type: 'codeRequirementChanged', requireCode })
  }, [requireCode])

  const active = view.sendingCode || view.cooldown.startedAtMs !== null
  const tick = useCallback((nowMs: number) => {
    dispatch({ type: 'tick', nowMs })
  }, [])
  useCooldownTicker(active, tick)

  const onSendCode = useCallback(() => {
    const nowMs = Date.now()
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'sendCodePressed', nowMs })
      dispatch({ type: 'sendCodeFailed', error: UNSUPPORTED, nowMs })
      return
    }
    dispatch({ type: 'sendCodePressed', nowMs })
    void deps.extras
      .sendVerifyCode(view.email)
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'sendCodeSucceeded', nowMs: Date.now(), email: view.email })
          return
        }
        dispatch({ type: 'sendCodeFailed', error: result.error ?? UNSUPPORTED, nowMs: Date.now() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'sendCodeFailed', error: asErrorBody(error), nowMs: Date.now() })
      })
  }, [deps, view.email])

  const onSubmit = useCallback(() => {
    const payload = registerSubmission(view)
    dispatch({ type: 'submit' })
    if (payload === null) return
    if (deps === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.session
      .signUp(payload, { autoSignIn: false })
      .then((outcome) => {
        if (outcome.result.ok) {
          dispatch({ type: 'submitSucceeded' })
          rememberAuthOrigin(origin)
          nav.onRegistered({ email: payload.email })
          return
        }
        dispatch({ type: 'submitFailed', error: outcome.result.error, deviceOnline: readDeviceOnline() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error), deviceOnline: readDeviceOnline() })
      })
  }, [deps, nav, origin, view])

  const onCopyRequestId = useCallback(
    (requestId: string): Promise<boolean> =>
      typeof deps?.copyText === 'function' ? deps.copyText(requestId) : copyAccountDiagnosticText(null, requestId),
    [deps],
  )

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onPasswordChanged: (value) => dispatch({ type: 'passwordChanged', value }),
      onConfirmPasswordChanged: (value) => dispatch({ type: 'confirmPasswordChanged', value }),
      onInvitationCodeChanged: (value) => dispatch({ type: 'invitationCodeChanged', value }),
      onVerifyCodeChanged: (value) => dispatch({ type: 'verifyCodeChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSendCode,
      onSubmit,
      onToLogin: nav.onToLogin,
      onCopyRequestId,
      onReset: () => dispatch({ type: 'reset', nowMs: Date.now() }),
    },
  }
}

export interface TwoFactorController {
  readonly view: TwoFactorViewState
  readonly sendCodeLabelKey: string
  readonly handlers: {
    readonly onCodeChanged: (value: string) => void
    readonly onCodeBlur: () => void
    readonly onSubmit: () => void
    readonly onBack: () => void
  }
}

export const useTwoFactorController = (
  deps: AccountScreenDeps | null,
  params: { readonly email: string; readonly challengeToken?: string; readonly origin?: string | null },
  nav: { readonly onBack: () => void; readonly onSignedIn: (destination?: SignInDestination) => void },
): TwoFactorController => {
  const [view, dispatch] = useReducer(
    reduceTwoFactor,
    createTwoFactorState({ email: params.email, challengeToken: params.challengeToken ?? '' }),
  )
  const tick = useCallback((nowMs: number) => {
    dispatch({ type: 'tick', nowMs })
  }, [])
  useCooldownTicker(twoFactorCooldownActive(view), tick)

  const onSubmit = useCallback(() => {
    const payload = twoFactorSubmission(view)
    dispatch({ type: 'submit' })
    if (payload === null) return
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED, deviceOnline: readDeviceOnline() })
      return
    }
    void deps.extras
      .loginWithTwoFactor(payload)
      .then(() => {
        dispatch({ type: 'submitSucceeded' })
        nav.onSignedIn({ origin: params.origin ?? null })
      })
      .catch((error: unknown) => {
        dispatch({
          type: 'submitFailed',
          error: asErrorBody(error),
          nowMs: Date.now(),
          deviceOnline: readDeviceOnline(),
        })
      })
  }, [deps, nav, params.origin, view])

  const onBack = useCallback(() => {
    dispatch({ type: 'back' })
    nav.onBack()
    dispatch({ type: 'backHandled' })
  }, [nav])

  return {
    view,
    sendCodeLabelKey: 'auth.twoFactor.submit',
    handlers: {
      onCodeChanged: (value) => dispatch({ type: 'codeChanged', value }),
      onCodeBlur: () => dispatch({ type: 'codeBlurred' }),
      onSubmit,
      onBack,
    },
  }
}

export interface PasswordResetController {
  readonly view: PasswordResetViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onCodeChanged: (value: string) => void
    readonly onNewPasswordChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'code' | 'newPassword') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSendCode: () => void
    readonly onSubmit: () => void
    readonly onBackToLogin: () => void
    readonly onBackToRequest: () => void
    readonly onCopyRequestId: (requestId: string) => Promise<boolean>
  }
}

export const usePasswordResetController = (
  deps: AccountScreenDeps | null,
  nav: { readonly onBackToLogin: () => void },
): PasswordResetController => {
  const [view, dispatch] = useReducer(reducePasswordReset, createPasswordResetState())
  const active = view.sendingCode || view.cooldown.startedAtMs !== null
  const tick = useCallback((nowMs: number) => {
    dispatch({ type: 'tick', nowMs })
  }, [])
  useCooldownTicker(active, tick)

  const onSendCode = useCallback(() => {
    const payload = resetRequestSubmission(view)
    const nowMs = Date.now()
    if (payload === null) {
      dispatch({ type: 'sendCodePressed', nowMs })
      return
    }
    dispatch({ type: 'sendCodePressed', nowMs })
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'sendCodeFailed', error: UNSUPPORTED, nowMs })
      return
    }
    void deps.extras
      .forgotPassword(payload.email)
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'sendCodeSucceeded', nowMs: Date.now(), email: payload.email })
          return
        }
        dispatch({ type: 'sendCodeFailed', error: result.error ?? UNSUPPORTED, nowMs: Date.now() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'sendCodeFailed', error: asErrorBody(error), nowMs: Date.now() })
      })
  }, [deps, view])

  const onSubmit = useCallback(() => {
    const payload = resetConfirmSubmission(view)
    dispatch({ type: 'submitConfirm' })
    if (payload === null) return
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.extras
      .resetPassword(payload.token, payload.password, view.email)
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'resetSucceeded' })
          return
        }
        dispatch({ type: 'submitFailed', error: result.error ?? UNSUPPORTED, deviceOnline: readDeviceOnline() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error), deviceOnline: readDeviceOnline() })
      })
  }, [deps, view])

  const onCopyRequestId = useCallback(
    (requestId: string): Promise<boolean> =>
      typeof deps?.copyText === 'function' ? deps.copyText(requestId) : copyAccountDiagnosticText(null, requestId),
    [deps],
  )

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onCodeChanged: (value) => dispatch({ type: 'codeChanged', value }),
      onNewPasswordChanged: (value) => dispatch({ type: 'newPasswordChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSendCode,
      onSubmit,
      onBackToLogin: nav.onBackToLogin,
      onBackToRequest: () => dispatch({ type: 'backToRequest' }),
      onCopyRequestId,
    },
  }
}

export const AUTH_SCREEN_TEST_IDS = ACCOUNT_TEST_IDS
export { sendCodeButtonLabelKey }
