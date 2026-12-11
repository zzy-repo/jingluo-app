/** 两步验证页渲染层：支持回车提交及 6 位一次性填充直提（不渲染 auth.twoFactor.subtitle）。 */
import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { StyleSheet, View } from 'react-native'
import { Button, pickTokens } from '@jingluo/ui-native'

import { AuthFieldFrame, AuthGateInput, AuthGateLink, AuthGateNotice, AuthPage } from './AuthGateParts.js'
import { ACCOUNT_TEST_IDS } from '@jingluo/ui-native/testIDs'
import {
  twoFactorCooldownActive,
  twoFactorErrorCopyKey,
  twoFactorErrorParams,
  twoFactorSubmitLabelKey,
  twoFactorSubmitLabelParams,
  type TwoFactorViewState,
} from './twoFactorViewModel.js'

const metrics = pickTokens('light')

export interface TwoFactorScreenProps {
  readonly view: TwoFactorViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onCodeChanged: (value: string) => void
  readonly onCodeBlur: () => void
  readonly onSubmit: () => void
  readonly onBack: () => void
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function TwoFactorScreen(props: TwoFactorScreenProps): ReactNode {
  const { view, t } = props
  const errorKey = twoFactorErrorCopyKey(view)
  const pendingAutoSubmitRef = useRef(false)

  useEffect(() => {
    if (!pendingAutoSubmitRef.current) return
    pendingAutoSubmitRef.current = false
    if (view.code.length === 6 && !view.submitting && !twoFactorCooldownActive(view)) {
      props.onSubmit()
    }
  }, [view, props.onSubmit])

  const handleCodeChanged = (next: string): void => {
    const prevDigits = view.code.replace(/\D/g, '').length
    const nextDigits = next.replace(/\D/g, '').slice(0, 6)
    if (prevDigits < 5 && nextDigits.length === 6) {
      pendingAutoSubmitRef.current = true
    }
    props.onCodeChanged(next)
  }

  return (
    <AuthPage title={t('auth.twoFactor.title')} testID={ACCOUNT_TEST_IDS.twoFactorScreen} insets={props.insets} cardVariant="legacy">
      {errorKey === '' ? null : (
        <AuthGateNotice testID={ACCOUNT_TEST_IDS.twoFactorError} tone="error" variant="banner" text={t(errorKey, twoFactorErrorParams(view))} />
      )}

      <View style={styles.form}>
        <AuthFieldFrame label={t('auth.field.verifyCode')} compactLabel errorText={view.codeError === null ? undefined : t(view.codeError)}>
          <AuthGateInput
            testID={ACCOUNT_TEST_IDS.twoFactorCode}
            variant="field"
            label={t('auth.field.verifyCode')}
            placeholder={t('auth.field.verifyCodePlaceholder')}
            value={view.code}
            onChangeText={handleCodeChanged}
            onBlur={props.onCodeBlur}
            onSubmitEditing={props.onSubmit}
            invalid={view.codeError !== null}
            editable={!view.submitting}
            keyboardType="number-pad"
            autoComplete="one-time-code"
            maxLength={6}
            returnKeyType="done"
            autoFocus
          />
        </AuthFieldFrame>

        <View style={styles.actions}>
          <Button
            testID={ACCOUNT_TEST_IDS.twoFactorSubmit}
            label={t(twoFactorSubmitLabelKey(view), twoFactorSubmitLabelParams(view))}
            busyLabel={t('auth.twoFactor.submitting')}
            busy={view.submitting}
            disabled={view.submitting || twoFactorCooldownActive(view)}
            fullWidth
            onPress={props.onSubmit}
          />
        </View>
      </View>

      <View style={styles.switchRow}>
        <AuthGateLink
          testID={ACCOUNT_TEST_IDS.twoFactorBack}
          label={t('auth.twoFactor.back')}
          onPress={props.onBack}
          tone="brand"
          disabled={view.submitting}
        />
      </View>
    </AuthPage>
  )
}

const styles = StyleSheet.create({
  form: { flexDirection: 'column', gap: 14 },
  actions: { flexDirection: 'column', gap: 4, marginTop: metrics.space.xxs },
  switchRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', rowGap: 6, columnGap: 14, marginTop: metrics.space.half },
})
