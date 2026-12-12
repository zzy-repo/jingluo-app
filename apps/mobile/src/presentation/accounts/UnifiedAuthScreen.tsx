/**
 * 统一原地登录/注册液态玻璃弹层视图：
 * 保持单个 `SettingsPageFrame`、`AuthGateCard` 与 `AuthSegment` 持久挂载，
 * 点击或拖拽切换「登录 ↔ 注册」时原地丝滑滑动冰晶水滴并平滑伸缩表单高度，彻底杜绝路由切换引起的整屏淡入淡出跳闪与重影。
 */
import type { ReactNode } from 'react'

import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import {
  AuthGateCodeRow,
  AuthGateFieldError,
  AuthGateInput,
  AuthGateNotice,
  AuthGateSendCodeButton,
  AuthScrollContainer,
  SharedAuthCard,
} from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'
import type { LoginController, RegisterController } from './authScreenControllers.js'
import {
  canSubmitLogin,
  loginErrorCopyKey,
  loginErrorParams,
  loginErrorRequestId,
} from './loginViewModel.js'
import {
  canSubmitRegister,
  cooldownSeconds,
  registerErrorCopyKey,
  registerErrorRequestId,
  sendCodeErrorCopyKey,
  sendCodeErrorParams,
  sendCodeErrorRequestId,
} from './registerViewModel.js'

export interface UnifiedAuthScreenProps {
  readonly mode: 'login' | 'register'
  readonly onSelectLogin: () => void
  readonly onSelectRegister: () => void
  readonly registerClosed?: boolean
  readonly login: LoginController
  readonly register: RegisterController
  readonly emailVerifyEnabled: boolean
  readonly invitationCodeEnabled: boolean
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onSkip: () => void
  readonly onForgotPassword: () => void
  readonly autoFocusLoginPassword?: boolean
}

export function UnifiedAuthScreen(props: UnifiedAuthScreenProps): ReactNode {
  const { mode, t, login, register, emailVerifyEnabled, invitationCodeEnabled } = props
  const registering = mode === 'register' && props.registerClosed !== true
  const loginView = login.view
  const registerView = register.view

  const loginErrKey = loginErrorCopyKey(loginView)
  const registerErrKey = registerErrorCopyKey(registerView)
  const sendCodeErrKey = sendCodeErrorCopyKey(registerView)
  const codeLabel =
    cooldownSeconds(registerView) > 0
      ? t('auth.card.countdown', { seconds: cooldownSeconds(registerView) })
      : t('auth.card.sendCode')

  return (
    <SettingsPageFrame title={t('auth.sheet.title')} fitContent>
      <AuthScrollContainer
        testID={registering ? ACCOUNT_TEST_IDS.registerScreen : ACCOUNT_TEST_IDS.loginScreen}
        insets={props.insets}
      >
        <SharedAuthCard
          mode={registering ? 'register' : 'login'}
          registerDisabled={props.registerClosed}
          loginLabel={t('auth.tab.login')}
          registerLabel={t('auth.tab.register')}
          onSelectLogin={props.onSelectLogin}
          onSelectRegister={props.onSelectRegister}
          segmentTestIDs={
            registering
              ? { login: ACCOUNT_TEST_IDS.registerToLogin, register: ACCOUNT_TEST_IDS.authSegmentRegister }
              : { login: ACCOUNT_TEST_IDS.authSegmentLogin, register: ACCOUNT_TEST_IDS.loginToRegister }
          }
          registrationClosedNotice={
            props.registerClosed
              ? { testID: ACCOUNT_TEST_IDS.registrationClosed, text: t('auth.error.registerClosed') }
              : null
          }
          busy={loginView.submitting || registerView.submitting}
          email={
            registering
              ? {
                  testID: ACCOUNT_TEST_IDS.registerEmail,
                  label: t('auth.field.email'),
                  placeholder: t('auth.field.emailPlaceholder'),
                  value: registerView.email,
                  onChangeText: register.handlers.onEmailChanged,
                  onBlur: () => register.handlers.onFieldBlur('email'),
                  error: registerView.emailError === null ? null : t(registerView.emailError),
                }
              : {
                  testID: ACCOUNT_TEST_IDS.loginEmail,
                  label: t('auth.field.email'),
                  placeholder: t('auth.field.emailPlaceholder'),
                  value: loginView.email,
                  onChangeText: login.handlers.onEmailChanged,
                  onBlur: () => login.handlers.onFieldBlur('email'),
                  error: loginView.emailError === null ? null : t(loginView.emailError),
                }
          }
          verifyCode={
            registering && emailVerifyEnabled
              ? ({ verifyRef, focusPassword }) => (
                  <>
                    <AuthGateCodeRow>
                      <AuthGateInput
                        ref={verifyRef}
                        testID={ACCOUNT_TEST_IDS.registerVerifyCode}
                        label={t('auth.field.verifyCode')}
                        placeholder={t('auth.field.verifyCodePlaceholder')}
                        value={registerView.verifyCode}
                        onChangeText={register.handlers.onVerifyCodeChanged}
                        onBlur={() => register.handlers.onFieldBlur('verifyCode')}
                        onSubmitEditing={focusPassword}
                        editable={!registerView.submitting}
                        keyboardType="number-pad"
                        autoComplete="one-time-code"
                        maxLength={8}
                        paddingRight={108}
                        returnKeyType="next"
                        fillWidth
                      />
                      <AuthGateSendCodeButton
                        testID={ACCOUNT_TEST_IDS.registerSendCode}
                        label={codeLabel}
                        disabled={
                          registerView.sendingCode ||
                          cooldownSeconds(registerView) > 0 ||
                          registerView.email.trim() === ''
                        }
                        onPress={register.handlers.onSendCode}
                      />
                    </AuthGateCodeRow>
                    {registerView.verifyCodeError === null ? null : (
                      <AuthGateFieldError text={t(registerView.verifyCodeError)} />
                    )}
                    {sendCodeErrKey === '' ? null : (
                      <AuthGateNotice
                        testID={ACCOUNT_TEST_IDS.registerSendCodeError}
                        tone="error"
                        text={t(sendCodeErrKey, sendCodeErrorParams(registerView))}
                        requestId={sendCodeErrorRequestId(registerView)}
                        copyTestID={testId('accounts', 'registerSendCodeCopyRequestId')}
                        copyLabel={t('copy')}
                        copiedLabel={t('copied')}
                        onCopyRequestId={register.handlers.onCopyRequestId}
                      />
                    )}
                  </>
                )
              : null
          }
          password={
            registering
              ? {
                  testID: ACCOUNT_TEST_IDS.registerPassword,
                  toggleTestID: ACCOUNT_TEST_IDS.registerPasswordToggle,
                  label: t('auth.field.password'),
                  placeholder: t('auth.field.passwordPlaceholder'),
                  value: registerView.password,
                  visible: registerView.passwordVisible,
                  onChangeText: register.handlers.onPasswordChanged,
                  onToggleVisible: register.handlers.onTogglePasswordVisible,
                  onBlur: () => register.handlers.onFieldBlur('password'),
                  error: registerView.passwordError === null ? null : t(registerView.passwordError),
                  showLabel: t('auth.field.showPassword'),
                  hideLabel: t('auth.field.hidePassword'),
                }
              : {
                  testID: ACCOUNT_TEST_IDS.loginPassword,
                  toggleTestID: ACCOUNT_TEST_IDS.loginPasswordToggle,
                  label: t('auth.field.password'),
                  placeholder: t('auth.field.passwordPlaceholderLogin'),
                  value: loginView.password,
                  visible: loginView.passwordVisible,
                  onChangeText: login.handlers.onPasswordChanged,
                  onToggleVisible: login.handlers.onTogglePasswordVisible,
                  onBlur: () => login.handlers.onFieldBlur('password'),
                  error: loginView.passwordError === null ? null : t(loginView.passwordError),
                  showLabel: t('auth.field.showPassword'),
                  hideLabel: t('auth.field.hidePassword'),
                  autoFocus: props.autoFocusLoginPassword,
                }
          }
          confirmPassword={
            registering
              ? {
                  testID: ACCOUNT_TEST_IDS.registerConfirmPassword,
                  label: t('auth.field.confirmPassword'),
                  placeholder: t('auth.field.confirmPasswordPlaceholder'),
                  value: registerView.confirmPassword,
                  onChangeText: register.handlers.onConfirmPasswordChanged,
                  onBlur: () => register.handlers.onFieldBlur('confirmPassword'),
                  error: registerView.confirmPasswordError === null ? null : t(registerView.confirmPasswordError),
                }
              : null
          }
          invitationCode={
            registering && invitationCodeEnabled
              ? {
                  testID: ACCOUNT_TEST_IDS.registerInvitationCode,
                  hintTestID: ACCOUNT_TEST_IDS.registerInvitationCodeHint,
                  label: t('auth.field.invitationCode'),
                  placeholder: t('auth.field.invitationCode'),
                  hint: t('auth.field.invitationCodeHint'),
                  value: registerView.invitationCode,
                  onChangeText: register.handlers.onInvitationCodeChanged,
                }
              : null
          }
          submit={
            registering
              ? {
                  testID: ACCOUNT_TEST_IDS.registerSubmit,
                  label: t('auth.register.submit'),
                  disabled: !canSubmitRegister(registerView),
                  onPress: register.handlers.onSubmit,
                }
              : {
                  testID: ACCOUNT_TEST_IDS.loginSubmit,
                  label: t('auth.login.submit'),
                  disabled: !canSubmitLogin(loginView),
                  onPress: login.handlers.onSubmit,
                }
          }
          notice={
            !registering && loginView.noticeKey !== null
              ? { testID: ACCOUNT_TEST_IDS.loginNotice, text: t(loginView.noticeKey) }
              : null
          }
          error={
            registering
              ? registerErrKey === ''
                ? null
                : {
                    testID: ACCOUNT_TEST_IDS.registerError,
                    text: t(registerErrKey),
                    requestId: registerErrorRequestId(registerView),
                    copyTestID: testId('accounts', 'registerCopyRequestId'),
                    copyLabel: t('copy'),
                    copiedLabel: t('copied'),
                    onCopyRequestId: register.handlers.onCopyRequestId,
                  }
              : loginErrKey === ''
                ? null
                : {
                    testID: ACCOUNT_TEST_IDS.loginError,
                    text: t(loginErrKey, loginErrorParams(loginView)),
                    requestId: loginErrorRequestId(loginView),
                    copyTestID: testId('accounts', 'loginCopyRequestId'),
                    copyLabel: t('copy'),
                    copiedLabel: t('copied'),
                    onCopyRequestId: login.handlers.onCopyRequestId,
                  }
          }
          skip={{
            testID: registering ? ACCOUNT_TEST_IDS.registerSkip : ACCOUNT_TEST_IDS.loginSkip,
            label: t('auth.card.skip'),
            onPress: props.onSkip,
          }}
          forgot={{
            testID: registering ? ACCOUNT_TEST_IDS.registerForgot : ACCOUNT_TEST_IDS.loginForgot,
            label: t('auth.login.forgotPassword'),
            onPress: props.onForgotPassword,
          }}
          toLoginLink={
            registering
              ? {
                  testID: ACCOUNT_TEST_IDS.registerToLoginLink,
                  label: t('auth.register.toLogin'),
                  onPress: props.onSelectLogin,
                }
              : null
          }
        />
      </AuthScrollContainer>
    </SettingsPageFrame>
  )
}
