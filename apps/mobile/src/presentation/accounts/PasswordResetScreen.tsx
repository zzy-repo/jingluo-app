/** 忘记密码 / 重置密码渲染层：两步单页，含 request→confirm 自动聚焦与回车提交链。 */
import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { Button, pickTokens, useTokens } from '@jingluo/ui-native'

import { AuthFieldFrame, AuthGateInput, AuthGateLink, AuthGateNotice, AuthGatePasswordField, AuthPage, AuthTitle, type AuthInputRef } from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'
import {
  resetCooldownSeconds,
  resetErrorCopyKey,
  resetErrorParams,
  resetErrorRequestId,
  sendResetCodeErrorCopyKey,
  sendResetCodeErrorParams,
  sendResetCodeErrorRequestId,
  sendResetCodeLabelKey,
  type PasswordResetViewState,
} from './passwordResetViewModel.js'

const metrics = pickTokens('light')

export interface PasswordResetScreenProps {
  readonly view: PasswordResetViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onEmailChanged: (value: string) => void
  readonly onCodeChanged: (value: string) => void
  readonly onNewPasswordChanged: (value: string) => void
  readonly onFieldBlur: (field: 'email' | 'code' | 'newPassword') => void
  readonly onTogglePasswordVisible: () => void
  readonly onSendCode: () => void
  readonly onSubmit: () => void
  readonly onBackToLogin: () => void
  readonly onBackToRequest: () => void
  readonly onCopyRequestId?: (requestId: string) => void | Promise<boolean | void>
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function PasswordResetScreen(props: PasswordResetScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const errorKey = resetErrorCopyKey(view)
  const sendCodeErrorKey = sendResetCodeErrorCopyKey(view)
  const requesting = view.step === 'request'

  const codeRef = useRef<AuthInputRef>(null)
  const newPasswordRef = useRef<AuthInputRef>(null)
  const prevStepRef = useRef(view.step)

  useEffect(() => {
    if (prevStepRef.current === 'request' && view.step === 'confirm') {
      codeRef.current?.focus()
    }
    prevStepRef.current = view.step
  }, [view.step])

  return (
    <AuthPage title={t('auth.sheet.title')} testID={requesting ? ACCOUNT_TEST_IDS.forgotScreen : ACCOUNT_TEST_IDS.resetScreen} insets={props.insets} cardVariant="legacy">
      <View style={styles.backRow}>
        <AuthGateLink
          testID={ACCOUNT_TEST_IDS.resetBack}
          label={requesting ? t('auth.forgot.toLogin') : t('auth.reset.back')}
          onPress={view.done ? props.onBackToRequest : props.onBackToLogin}
          tone="brand"
          chevron
          alignSelf="flex-start"
        />
      </View>

      <AuthTitle>{t(requesting ? 'auth.forgot.title' : 'auth.reset.title')}</AuthTitle>

      {errorKey === '' ? null : (
        <AuthGateNotice
          testID={ACCOUNT_TEST_IDS.forgotError}
          tone="error"
          variant="banner"
          text={t(errorKey, resetErrorParams(view))}
          requestId={resetErrorRequestId(view)}
          copyTestID={testId('accounts', 'resetCopyRequestId')}
          copyLabel={t('copy')}
          copiedLabel={t('copied')}
          onCopyRequestId={props.onCopyRequestId}
        />
      )}

      <View style={styles.form}>
        <AuthFieldFrame label={t('auth.field.email')} errorText={view.emailError === null ? undefined : t(view.emailError)}>
          <AuthGateInput
            testID={ACCOUNT_TEST_IDS.forgotEmail}
            variant="field"
            label={t('auth.field.email')}
            placeholder={t('auth.field.emailPlaceholder')}
            value={view.email}
            onChangeText={props.onEmailChanged}
            onBlur={() => props.onFieldBlur('email')}
            onSubmitEditing={requesting ? props.onSendCode : () => codeRef.current?.focus()}
            invalid={view.emailError !== null}
            editable={!view.submitting && !view.sendingCode}
            keyboardType="email-address"
            autoComplete="email"
            returnKeyType={requesting ? 'go' : 'next'}
          />
        </AuthFieldFrame>

        {requesting ? null : (
          <>
            <AuthFieldFrame label={t('auth.field.verifyCode')} errorText={view.codeError === null ? undefined : t(view.codeError)}>
              <View style={styles.codeRow}>
                <AuthGateInput
                  ref={codeRef}
                  testID={ACCOUNT_TEST_IDS.resetCode}
                  variant="field"
                  label={t('auth.field.verifyCode')}
                  placeholder={t('auth.field.verifyCodePlaceholder')}
                  value={view.code}
                  onChangeText={props.onCodeChanged}
                  onBlur={() => props.onFieldBlur('code')}
                  onSubmitEditing={() => newPasswordRef.current?.focus()}
                  invalid={view.codeError !== null}
                  editable={!view.submitting}
                  keyboardType="number-pad"
                  autoComplete="one-time-code"
                  maxLength={6}
                  autoFocus
                  returnKeyType="next"
                  containerStyle={styles.codeInput}
                />
                <Button
                  testID={ACCOUNT_TEST_IDS.forgotSubmit}
                  label={t(sendResetCodeLabelKey(view), { seconds: String(resetCooldownSeconds(view)) })}
                  busyLabel={t('auth.register.sendingCode')}
                  busy={view.sendingCode}
                  variant="secondary"
                  size="l"
                  disabled={view.sendingCode || resetCooldownSeconds(view) > 0}
                  onPress={props.onSendCode}
                />
              </View>
            </AuthFieldFrame>

            <AuthGatePasswordField
              ref={newPasswordRef}
              testID={ACCOUNT_TEST_IDS.resetPassword}
              toggleTestID={ACCOUNT_TEST_IDS.resetPasswordToggle}
              label={t('auth.field.newPassword')}
              placeholder={t('auth.field.newPasswordPlaceholder')}
              value={view.newPassword}
              onChangeText={props.onNewPasswordChanged}
              visible={view.passwordVisible}
              onToggleVisible={props.onTogglePasswordVisible}
              onSubmitEditing={props.onSubmit}
              returnKeyType="done"
              showLabel={t('auth.field.showPassword')}
              hideLabel={t('auth.field.hidePassword')}
              autoComplete="new-password"
              editable={!view.submitting}
              externalLabel
              toggleVariant="link"
              errorText={view.newPasswordError === null ? undefined : t(view.newPasswordError)}
            />
          </>
        )}

        {sendCodeErrorKey === '' ? null : (
          <AuthGateNotice
            tone="error"
            variant="banner"
            text={t(sendCodeErrorKey, sendResetCodeErrorParams(view))}
            requestId={sendResetCodeErrorRequestId(view)}
            copyTestID={testId('accounts', 'resetSendCodeCopyRequestId')}
            copyLabel={t('copy')}
            copiedLabel={t('copied')}
            onCopyRequestId={props.onCopyRequestId}
          />
        )}

        <View style={styles.actions}>
          {requesting ? (
            <Button
              testID={ACCOUNT_TEST_IDS.forgotSubmit}
              label={t(sendResetCodeLabelKey(view), { seconds: String(resetCooldownSeconds(view)) })}
              busyLabel={t('auth.register.sendingCode')}
              busy={view.sendingCode}
              disabled={view.done || resetCooldownSeconds(view) > 0}
              fullWidth
              onPress={props.onSendCode}
            />
          ) : (
            <Button
              testID={ACCOUNT_TEST_IDS.resetSubmit}
              label={t('auth.reset.submit')}
              busyLabel={t('auth.reset.submitting')}
              busy={view.submitting}
              fullWidth
              onPress={props.onSubmit}
            />
          )}
        </View>
      </View>

      {view.done ? <Text style={[tokens.type.caption, { color: tokens.color.ok }]}>{t('auth.reset.done')}</Text> : null}
    </AuthPage>
  )
}

const styles = StyleSheet.create({
  backRow: { alignItems: 'flex-start' },
  form: { flexDirection: 'column', gap: 14 },
  codeRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  codeInput: { flex: 1, minWidth: 0 },
  actions: { flexDirection: 'column', gap: 4, marginTop: metrics.space.xxs },
})
