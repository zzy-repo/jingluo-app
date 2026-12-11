/** 「账号」页未登录态的页内登录/注册卡片（纯展示，不碰路由与设置侧）。 */
import type { ReactNode } from 'react'
import { useCallback, useReducer, useState } from 'react'
import type { AccountErrorBody } from '@jingluo/account'

import { SharedAuthCard } from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS, BASELINE_AUTH_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'
import { useAuthFlags } from './authFlags.js'
import { useAuthTranslator } from './authI18n.js'
import { confirmErrorKeyOf, confirmSatisfied } from './authValidation.js'
import {
  canSubmitLogin,
  createLoginState,
  loginErrorCopyKey,
  loginErrorParams,
  loginErrorRequestId,
  loginSubmission,
  reduceLogin,
} from './loginViewModel.js'
import {
  canSubmitRegister,
  cooldownSeconds,
  createRegisterState,
  reduceRegister,
  registerErrorCopyKey,
  registerErrorRequestId,
  registerSubmission,
  sendCodeErrorCopyKey,
  sendCodeErrorParams,
  sendCodeErrorRequestId,
} from './registerViewModel.js'

export type AccountAuthMode = 'login' | 'register'

export type AccountAuthSubmitPayload =
  | { readonly mode: 'login'; readonly email: string; readonly password: string }
  | { readonly mode: 'register'; readonly email: string; readonly password: string; readonly verifyCode: string }

export interface AccountAuthCardProps {
  readonly onSubmit?: (payload: AccountAuthSubmitPayload) => void | Promise<unknown>
  readonly onDismiss?: () => void
  readonly onForgotPassword?: () => void
  readonly onSendCode?: (email: string) => void | Promise<unknown>
  readonly initialMode?: AccountAuthMode
  readonly onModeChange?: (mode: AccountAuthMode) => void
}

interface ConfirmState {
  readonly value: string
  readonly visible: boolean
  readonly touched: boolean
  readonly attempted: boolean
}

const EMPTY_CONFIRM: ConfirmState = { value: '', visible: false, touched: false, attempted: false }
const UNSUPPORTED: AccountErrorBody = { kind: 'badResponse', i18nKey: 'auth.error.unsupported' }

const asErrorBody = (error: unknown): AccountErrorBody =>
  typeof error === 'object' && error !== null && 'kind' in error
    ? (error as AccountErrorBody)
    : { kind: 'network', i18nKey: 'consumeErrNetwork' }

export function AccountAuthCard(props: AccountAuthCardProps): ReactNode {
  const t = useAuthTranslator()
  const { flags } = useAuthFlags()
  const registrationClosed = flags.registration === 'disabled'
  const [mode, setMode] = useState<AccountAuthMode>(props.initialMode ?? 'login')
  const [noticeKey, setNoticeKey] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState>(EMPTY_CONFIRM)
  const [loginView, loginDispatch] = useReducer(reduceLogin, createLoginState())
  const [registerView, registerDispatch] = useReducer(reduceRegister, createRegisterState({ requireCode: true }))

  const busy = loginView.submitting || registerView.submitting
  const { onModeChange } = props

  const changeMode = useCallback(
    (next: AccountAuthMode) => {
      if (next !== mode) onModeChange?.(next)
      setMode(next)
      setNoticeKey(null)
    },
    [mode, onModeChange],
  )

  const backToLogin = useCallback(
    (email: string) => {
      registerDispatch({ type: 'reset', nowMs: Date.now() })
      setConfirm(EMPTY_CONFIRM)
      loginDispatch({ type: 'backToLogin', email })
      changeMode('login')
      setNoticeKey('auth.register.donePleaseLogin')
    },
    [changeMode],
  )

  const submitLogin = useCallback(() => {
    const payload = loginSubmission(loginView)
    loginDispatch({ type: 'submit' })
    if (payload === null) return
    setNoticeKey(null)
    if (props.onSubmit === undefined) {
      loginDispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    try {
      void Promise.resolve(props.onSubmit({ mode: 'login', email: payload.email, password: payload.password }))
        .then(() => loginDispatch({ type: 'submitSucceeded' }))
        .catch((error: unknown) => loginDispatch({ type: 'submitFailed', error: asErrorBody(error) }))
    } catch (error: unknown) {
      loginDispatch({ type: 'submitFailed', error: asErrorBody(error) })
    }
  }, [loginView, props])

  const submitRegister = useCallback(() => {
    if (registrationClosed) return
    const blockedKey = confirmErrorKeyOf({
      password: registerView.password,
      confirmPassword: confirm.value,
      touched: true,
      attempted: true,
    })
    if (blockedKey !== null) {
      setConfirm((current) => ({ ...current, touched: true, attempted: true }))
      registerDispatch({ type: 'submit' })
      return
    }
    const payload = registerSubmission(registerView)
    registerDispatch({ type: 'submit' })
    if (payload === null) return
    setNoticeKey(null)
    if (props.onSubmit === undefined) {
      registerDispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    try {
      void Promise.resolve(
        props.onSubmit({ mode: 'register', email: payload.email, password: payload.password, verifyCode: registerView.verifyCode }),
      )
        .then(() => backToLogin(payload.email))
        .catch((error: unknown) => registerDispatch({ type: 'submitFailed', error: asErrorBody(error) }))
    } catch (error: unknown) {
      registerDispatch({ type: 'submitFailed', error: asErrorBody(error) })
    }
  }, [backToLogin, confirm.value, props, registerView, registrationClosed])

  const sendCode = useCallback(() => {
    if (registrationClosed) return
    const nowMs = Date.now()
    const email = registerView.email
    registerDispatch({ type: 'sendCodePressed', nowMs })
    if (props.onSendCode === undefined) {
      registerDispatch({ type: 'sendCodeFailed', error: UNSUPPORTED, nowMs })
      return
    }
    void Promise.resolve(props.onSendCode(email))
      .then(() => registerDispatch({ type: 'sendCodeSucceeded', email, nowMs }))
      .catch((error: unknown) => registerDispatch({ type: 'sendCodeFailed', error: asErrorBody(error), nowMs }))
  }, [props, registerView.email, registrationClosed])

  const registering = mode === 'register' && !registrationClosed
  const errorKey = registering ? registerErrorCopyKey(registerView) : loginErrorCopyKey(loginView)
  const sendCodeErrorKey = registering ? sendCodeErrorCopyKey(registerView) : ''
  const emailErrorKey = registering ? registerView.emailError : loginView.emailError
  const passwordErrorKey = registering ? registerView.passwordError : loginView.passwordError
  const confirmErrorKey = registering
    ? confirmErrorKeyOf({ password: registerView.password, confirmPassword: confirm.value, touched: confirm.touched, attempted: confirm.attempted })
    : null

  return (
    <SharedAuthCard
      cardTestID={BASELINE_AUTH_TEST_IDS.card}
      mode={registering ? 'register' : 'login'}
      registerDisabled={registrationClosed}
      loginLabel={t('auth.tab.login')}
      registerLabel={t('auth.tab.register')}
      onSelectLogin={() => {
        changeMode('login')
        loginDispatch({ type: 'reset' })
      }}
      onSelectRegister={() => {
        if (registrationClosed) return
        changeMode('register')
        registerDispatch({ type: 'reset', nowMs: Date.now() })
        setConfirm(EMPTY_CONFIRM)
      }}
      segmentTestIDs={{ login: ACCOUNT_TEST_IDS.authSegmentLogin, register: ACCOUNT_TEST_IDS.authSegmentRegister }}
      registrationClosedNotice={registrationClosed ? { testID: ACCOUNT_TEST_IDS.registrationClosed, text: t('auth.error.registerClosed') } : null}
      busy={busy}
      email={{
        testID: BASELINE_AUTH_TEST_IDS.email,
        label: t('auth.field.email'),
        placeholder: t('auth.field.emailPlaceholder'),
        value: registering ? registerView.email : loginView.email,
        onChangeText: (value) => (registering ? registerDispatch({ type: 'emailChanged', value }) : loginDispatch({ type: 'emailChanged', value })),
        onBlur: () => (registering ? registerDispatch({ type: 'fieldBlurred', field: 'email' }) : loginDispatch({ type: 'fieldBlurred', field: 'email' })),
        error: emailErrorKey === null ? null : t(emailErrorKey),
      }}
      verifyCode={registering ? {
        testID: BASELINE_AUTH_TEST_IDS.code,
        label: t('auth.field.verifyCode'),
        placeholder: t('auth.field.verifyCodePlaceholder'),
        value: registerView.verifyCode,
        onChangeText: (value) => registerDispatch({ type: 'verifyCodeChanged', value }),
        onBlur: () => registerDispatch({ type: 'fieldBlurred', field: 'verifyCode' }),
        error: registerView.verifyCodeError === null ? null : t(registerView.verifyCodeError),
        maxLength: 6,
        sendCodeTestID: BASELINE_AUTH_TEST_IDS.sendCode,
        sendCodeLabel: cooldownSeconds(registerView) > 0 ? t('auth.card.countdown', { seconds: cooldownSeconds(registerView) }) : t('auth.card.sendCode'),
        sendCodeDisabled: registerView.sendingCode || cooldownSeconds(registerView) > 0 || registerView.email.trim() === '',
        onSendCode: sendCode,
        sendCodeErrorTestID: ACCOUNT_TEST_IDS.registerSendCodeError,
        sendCodeErrorText: sendCodeErrorKey === '' ? null : t(sendCodeErrorKey, sendCodeErrorParams(registerView)),
        sendCodeErrorRequestId: sendCodeErrorRequestId(registerView),
        sendCodeCopyTestID: testId('accounts', 'cardSendCodeCopyRequestId'),
        sendCodeCopyLabel: t('copy'),
        sendCodeCopiedLabel: t('copied'),
      } : null}
      password={{
        testID: BASELINE_AUTH_TEST_IDS.password,
        toggleTestID: registering ? ACCOUNT_TEST_IDS.registerPasswordToggle : ACCOUNT_TEST_IDS.loginPasswordToggle,
        label: t('auth.field.password'),
        placeholder: registering ? t('auth.field.passwordPlaceholder') : t('auth.field.passwordPlaceholderLogin'),
        value: registering ? registerView.password : loginView.password,
        visible: registering ? registerView.passwordVisible : loginView.passwordVisible,
        onChangeText: (value) => (registering ? registerDispatch({ type: 'passwordChanged', value }) : loginDispatch({ type: 'passwordChanged', value })),
        onToggleVisible: () => (registering ? registerDispatch({ type: 'passwordVisibilityToggled' }) : loginDispatch({ type: 'passwordVisibilityToggled' })),
        onBlur: () => (registering ? registerDispatch({ type: 'fieldBlurred', field: 'password' }) : loginDispatch({ type: 'fieldBlurred', field: 'password' })),
        error: passwordErrorKey === null ? null : t(passwordErrorKey),
        showLabel: t('auth.field.showPassword'),
        hideLabel: t('auth.field.hidePassword'),
      }}
      confirmPassword={registering ? {
        testID: BASELINE_AUTH_TEST_IDS.confirm,
        toggleTestID: ACCOUNT_TEST_IDS.registerConfirmPasswordToggle,
        label: t('auth.field.confirmPassword'),
        placeholder: t('auth.field.confirmPassword'),
        value: confirm.value,
        visible: confirm.visible,
        onChangeText: (value) => setConfirm((current) => ({ ...current, value, touched: true })),
        onToggleVisible: () => setConfirm((current) => ({ ...current, visible: !current.visible })),
        onBlur: () => setConfirm((current) => ({ ...current, touched: true })),
        error: confirmErrorKey === null ? null : t(confirmErrorKey),
        errorTestID: BASELINE_AUTH_TEST_IDS.confirmError,
        showLabel: t('auth.field.showPassword'),
        hideLabel: t('auth.field.hidePassword'),
      } : null}
      submit={{
        testID: BASELINE_AUTH_TEST_IDS.submit,
        label: registering ? t('auth.register.submit') : t('auth.login.submit'),
        disabled: registering ? !canSubmitRegister(registerView) || !confirmSatisfied(registerView.password, confirm.value) : !canSubmitLogin(loginView),
        onPress: registering ? submitRegister : submitLogin,
      }}
      error={
        errorKey === ''
          ? null
          : {
              testID: registering ? ACCOUNT_TEST_IDS.registerError : ACCOUNT_TEST_IDS.loginError,
              text: t(errorKey, registering ? {} : loginErrorParams(loginView)),
              requestId: registering ? registerErrorRequestId(registerView) : loginErrorRequestId(loginView),
              copyTestID: testId('accounts', registering ? 'cardRegisterCopyRequestId' : 'cardLoginCopyRequestId'),
              copyLabel: t('copy'),
              copiedLabel: t('copied'),
            }
      }
      notice={noticeKey === null ? null : { testID: BASELINE_AUTH_TEST_IDS.notice, text: t(noticeKey) }}
      skip={{ testID: registering ? ACCOUNT_TEST_IDS.registerSkip : ACCOUNT_TEST_IDS.loginSkip, label: t('auth.card.skip'), onPress: props.onDismiss ?? (() => undefined) }}
      forgot={{ testID: registering ? ACCOUNT_TEST_IDS.registerForgot : ACCOUNT_TEST_IDS.loginForgot, label: t('auth.login.forgotPassword'), onPress: props.onForgotPassword ?? (() => undefined) }}
      toLoginLink={registering ? {
        testID: ACCOUNT_TEST_IDS.registerToLoginLink,
        label: t('auth.register.toLogin'),
        onPress: () => {
          changeMode('login')
          loginDispatch({ type: 'reset' })
          registerDispatch({ type: 'reset', nowMs: Date.now() })
          setConfirm(EMPTY_CONFIRM)
        },
      } : null}
    />
  )
}
