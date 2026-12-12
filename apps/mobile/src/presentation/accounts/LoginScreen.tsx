/** 登录页渲染层：SettingsPageFrame 半透明液态玻璃外壳 + SharedAuthCard 映射。 */
import type { ReactNode } from 'react'

import { useUiTheme } from '@jingluo/ui-native'
import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { AuthScrollContainer, SharedAuthCard } from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'
import {
  canSubmitLogin,
  loginErrorCopyKey,
  loginErrorParams,
  loginErrorRequestId,
  type LoginViewState,
} from './loginViewModel.js'

export interface LoginScreenProps {
  readonly view: LoginViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onEmailChanged: (value: string) => void
  readonly onPasswordChanged: (value: string) => void
  readonly onFieldBlur: (field: 'email' | 'password') => void
  readonly onTogglePasswordVisible: () => void
  readonly onSubmit: () => void
  readonly onForgotPassword: () => void
  readonly onToRegister: () => void
  readonly onSkip?: () => void
  readonly onCopyRequestId?: (requestId: string) => void | Promise<boolean | void>
  readonly autoFocusPassword?: boolean
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function LoginScreen(props: LoginScreenProps): ReactNode {
  const { view, t } = props
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const errorKey = loginErrorCopyKey(view)
  return (
    <SettingsPageFrame title={t('auth.sheet.title')} backdrop={isLiquidGlass ? 'transparent' : 'opaque'} fitContent={isLiquidGlass}>
      <AuthScrollContainer testID={ACCOUNT_TEST_IDS.loginScreen} insets={props.insets}>
        <SharedAuthCard
          mode="login"
          loginLabel={t('auth.tab.login')}
          registerLabel={t('auth.tab.register')}
          onSelectLogin={() => undefined}
          onSelectRegister={props.onToRegister}
          segmentTestIDs={{ login: ACCOUNT_TEST_IDS.authSegmentLogin, register: ACCOUNT_TEST_IDS.loginToRegister }}
          busy={view.submitting}
          email={{ testID: ACCOUNT_TEST_IDS.loginEmail, label: t('auth.field.email'), placeholder: t('auth.field.emailPlaceholder'), value: view.email, onChangeText: props.onEmailChanged, onBlur: () => props.onFieldBlur('email'), error: view.emailError === null ? null : t(view.emailError) }}
          password={{ testID: ACCOUNT_TEST_IDS.loginPassword, toggleTestID: ACCOUNT_TEST_IDS.loginPasswordToggle, label: t('auth.field.password'), placeholder: t('auth.field.passwordPlaceholderLogin'), value: view.password, visible: view.passwordVisible, onChangeText: props.onPasswordChanged, onToggleVisible: props.onTogglePasswordVisible, onBlur: () => props.onFieldBlur('password'), error: view.passwordError === null ? null : t(view.passwordError), showLabel: t('auth.field.showPassword'), hideLabel: t('auth.field.hidePassword'), autoFocus: props.autoFocusPassword }}
          submit={{ testID: ACCOUNT_TEST_IDS.loginSubmit, label: t('auth.login.submit'), disabled: !canSubmitLogin(view), onPress: props.onSubmit }}
          notice={view.noticeKey === null ? null : { testID: ACCOUNT_TEST_IDS.loginNotice, text: t(view.noticeKey) }}
          error={
            errorKey === ''
              ? null
              : {
                  testID: ACCOUNT_TEST_IDS.loginError,
                  text: t(errorKey, loginErrorParams(view)),
                  requestId: loginErrorRequestId(view),
                  copyTestID: testId('accounts', 'loginCopyRequestId'),
                  copyLabel: t('copy'),
                  copiedLabel: t('copied'),
                  onCopyRequestId: props.onCopyRequestId,
                }
          }
          skip={{ testID: ACCOUNT_TEST_IDS.loginSkip, label: t('auth.card.skip'), onPress: props.onSkip ?? (() => undefined) }}
          forgot={{ testID: ACCOUNT_TEST_IDS.loginForgot, label: t('auth.login.forgotPassword'), onPress: props.onForgotPassword }}
        />
      </AuthScrollContainer>
    </SettingsPageFrame>
  )
}
