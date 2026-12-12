/** 注册页渲染层：SettingsPageFrame 半透明液态玻璃外壳 + SharedAuthCard 映射。 */
import type { ReactNode } from 'react'

import { useUiTheme } from '@jingluo/ui-native'
import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { AuthGateCodeRow, AuthGateFieldError, AuthGateInput, AuthGateNotice, AuthGateSendCodeButton, AuthScrollContainer, SharedAuthCard } from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'
import {
  canSubmitRegister,
  cooldownSeconds,
  registerErrorCopyKey,
  registerErrorRequestId,
  sendCodeErrorCopyKey,
  sendCodeErrorParams,
  sendCodeErrorRequestId,
  type RegisterViewState,
} from './registerViewModel.js'

export interface RegisterScreenProps {
  readonly view: RegisterViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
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
  readonly onSkip?: () => void
  readonly onForgotPassword?: () => void
  readonly onCopyRequestId?: (requestId: string) => void | Promise<boolean | void>
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly emailVerifyEnabled: boolean
  readonly invitationCodeEnabled: boolean
}

export function RegisterScreen(props: RegisterScreenProps): ReactNode {
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const { view, t, emailVerifyEnabled, invitationCodeEnabled } = props
  const errorKey = registerErrorCopyKey(view)
  const sendCodeErrorKey = sendCodeErrorCopyKey(view)
  const codeLabel = cooldownSeconds(view) > 0 ? t('auth.card.countdown', { seconds: cooldownSeconds(view) }) : t('auth.card.sendCode')
  return (
    <SettingsPageFrame title={t('auth.sheet.title')} backdrop={isLiquidGlass ? 'transparent' : 'opaque'} fitContent={isLiquidGlass}>
      <AuthScrollContainer testID={ACCOUNT_TEST_IDS.registerScreen} insets={props.insets}>
        <SharedAuthCard
          mode="register"
          loginLabel={t('auth.tab.login')}
          registerLabel={t('auth.tab.register')}
          onSelectLogin={props.onToLogin}
          onSelectRegister={() => undefined}
          segmentTestIDs={{ login: ACCOUNT_TEST_IDS.registerToLogin, register: ACCOUNT_TEST_IDS.authSegmentRegister }}
          busy={view.submitting}
          email={{ testID: ACCOUNT_TEST_IDS.registerEmail, label: t('auth.field.email'), placeholder: t('auth.field.emailPlaceholder'), value: view.email, onChangeText: props.onEmailChanged, onBlur: () => props.onFieldBlur('email'), error: view.emailError === null ? null : t(view.emailError) }}
          verifyCode={emailVerifyEnabled ? ({ verifyRef, focusPassword }) => (
            <>
              <AuthGateCodeRow>
                <AuthGateInput
                  ref={verifyRef}
                  testID={ACCOUNT_TEST_IDS.registerVerifyCode}
                  label={t('auth.field.verifyCode')}
                  placeholder={t('auth.field.verifyCodePlaceholder')}
                  value={view.verifyCode}
                  onChangeText={props.onVerifyCodeChanged}
                  onBlur={() => props.onFieldBlur('verifyCode')}
                  onSubmitEditing={focusPassword}
                  editable={!view.submitting}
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
                  disabled={view.sendingCode || cooldownSeconds(view) > 0 || view.email.trim() === ''}
                  onPress={props.onSendCode}
                />
              </AuthGateCodeRow>
              {view.verifyCodeError === null ? null : <AuthGateFieldError text={t(view.verifyCodeError)} />}
              {sendCodeErrorKey === '' ? null : (
                <AuthGateNotice
                  testID={ACCOUNT_TEST_IDS.registerSendCodeError}
                  tone="error"
                  text={t(sendCodeErrorKey, sendCodeErrorParams(view))}
                  requestId={sendCodeErrorRequestId(view)}
                  copyTestID={testId('accounts', 'registerSendCodeCopyRequestId')}
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
                  onCopyRequestId={props.onCopyRequestId}
                />
              )}
            </>
          ) : null}
          password={{ testID: ACCOUNT_TEST_IDS.registerPassword, toggleTestID: ACCOUNT_TEST_IDS.registerPasswordToggle, label: t('auth.field.password'), placeholder: t('auth.field.passwordPlaceholder'), value: view.password, visible: view.passwordVisible, onChangeText: props.onPasswordChanged, onToggleVisible: props.onTogglePasswordVisible, onBlur: () => props.onFieldBlur('password'), error: view.passwordError === null ? null : t(view.passwordError), showLabel: t('auth.field.showPassword'), hideLabel: t('auth.field.hidePassword') }}
          confirmPassword={{ testID: ACCOUNT_TEST_IDS.registerConfirmPassword, label: t('auth.field.confirmPassword'), placeholder: t('auth.field.confirmPasswordPlaceholder'), value: view.confirmPassword, onChangeText: props.onConfirmPasswordChanged, onBlur: () => props.onFieldBlur('confirmPassword'), error: view.confirmPasswordError === null ? null : t(view.confirmPasswordError) }}
          invitationCode={invitationCodeEnabled ? { testID: ACCOUNT_TEST_IDS.registerInvitationCode, hintTestID: ACCOUNT_TEST_IDS.registerInvitationCodeHint, label: t('auth.field.invitationCode'), placeholder: t('auth.field.invitationCode'), hint: t('auth.field.invitationCodeHint'), value: view.invitationCode, onChangeText: props.onInvitationCodeChanged } : null}
          submit={{ testID: ACCOUNT_TEST_IDS.registerSubmit, label: t('auth.register.submit'), disabled: !canSubmitRegister(view), onPress: props.onSubmit }}
          error={
            errorKey === ''
              ? null
              : {
                  testID: ACCOUNT_TEST_IDS.registerError,
                  text: t(errorKey),
                  requestId: registerErrorRequestId(view),
                  copyTestID: testId('accounts', 'registerCopyRequestId'),
                  copyLabel: t('copy'),
                  copiedLabel: t('copied'),
                  onCopyRequestId: props.onCopyRequestId,
                }
          }
          skip={{ testID: ACCOUNT_TEST_IDS.registerSkip, label: t('auth.card.skip'), onPress: props.onSkip ?? (() => undefined) }}
          forgot={{ testID: ACCOUNT_TEST_IDS.registerForgot, label: t('auth.login.forgotPassword'), onPress: props.onForgotPassword ?? (() => undefined) }}
          toLoginLink={{ testID: ACCOUNT_TEST_IDS.registerToLoginLink, label: t('auth.register.toLogin'), onPress: props.onToLogin }}
        />
      </AuthScrollContainer>
    </SettingsPageFrame>
  )
}
