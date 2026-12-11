import { useState, useSyncExternalStore } from 'react'
import { View } from 'react-native'
import { AppText, Button, testId, useTokens } from '@jingluo/ui-native'

import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'

type CopyStatus = 'idle' | 'copying' | 'copied' | 'feedbackDiagnosticsCopyFailed'
type CopyLabel = Exclude<CopyStatus, 'idle' | 'copying'>
  | 'feedbackDiagnosticsAvailable' | 'feedbackDiagnosticsEmpty' | 'feedbackDiagnosticsHint' | 'feedbackDiagnosticsCopy'

/** The clipboard payload is deliberately separate from feedback drafts and upload logs. */
export function RecentBugDiagnosticsAction({ copyText, t }: {
  readonly copyText: (text: string) => Promise<boolean>
  readonly t: (key: CopyLabel) => string
}) {
  const tokens = useTokens()
  const [status, setStatus] = useState<CopyStatus>('idle')
  useSyncExternalStore(recentBugDiagnostics.subscribeStartup, recentBugDiagnostics.startupSnapshot, () => 0)
  const hasRecent = recentBugDiagnostics.hasRecent()
  const copy = async (): Promise<void> => {
    const text = recentBugDiagnostics.text()
    if (text === null) {
      setStatus('idle')
      return
    }
    setStatus('copying')
    try {
      setStatus(await copyText(text) ? 'copied' : 'feedbackDiagnosticsCopyFailed')
    } catch {
      setStatus('feedbackDiagnosticsCopyFailed')
    }
  }
  return (
    <View style={{ gap: tokens.space.xs }}>
      <AppText variant="caption" tone="muted">{t(hasRecent ? 'feedbackDiagnosticsAvailable' : 'feedbackDiagnosticsEmpty')}</AppText>
      <AppText variant="caption" tone="muted">{t('feedbackDiagnosticsHint')}</AppText>
      <View style={{ flexDirection: 'row' }}>
        <Button
          testID={testId('settings', 'copyRecentBugDiagnostics')}
          label={t('feedbackDiagnosticsCopy')}
          size="s"
          variant="secondary"
          disabled={status === 'copying'}
          onPress={copy}
        />
      </View>
      {status === 'idle' || status === 'copying' ? null : (
        <View accessibilityLiveRegion="polite" role="status">
          <AppText variant="caption">{t(status)}</AppText>
        </View>
      )}
    </View>
  )
}
