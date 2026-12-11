import type { ReactElement } from 'react'
import { useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { AppText, Button, RESCUE_IDS, useTokens } from '@jingluo/ui-native'
import { FeedbackSheet } from '../settings/FeedbackSheet.js'
import { useTranslate } from '../settings/settingsI18n.js'
import type { FeedbackBootSummary } from '../settings/feedbackDraftViewModel.js'
import { RESCUE_COPY } from './rescueCopy.js'

export interface RescueFeedbackEntryProps {
  readonly errorCode?: string | null
  readonly reason?: string | null
  readonly outcome?: string
  readonly steps?: readonly string[]
  readonly gaps?: readonly string[]
  readonly copyTextOverride?: (text: string) => Promise<boolean>
}

export function RescueFeedbackEntry(props: RescueFeedbackEntryProps): ReactElement {
  const t = useTranslate()
  const tokens = useTokens()
  const [open, setOpen] = useState(false)
  const bootSummary: FeedbackBootSummary = {
    outcome: props.outcome ?? 'blocked',
    ...(props.errorCode !== undefined ? { code: props.errorCode } : {}),
    ...(props.reason !== undefined ? { reason: props.reason } : {}),
    ...(props.steps !== undefined ? { steps: props.steps } : {}),
    ...(props.gaps !== undefined ? { gaps: props.gaps } : {}),
  }
  return (
    <View style={[styles.footer, { gap: tokens.space.xs }]}>
      <Button
        testID={RESCUE_IDS.feedbackOpen}
        label={t('rescue.feedbackOpen')}
        size="s"
        variant="secondary"
        onPress={() => setOpen(true)}
      />
      <FeedbackSheet
        visible={open}
        onClose={() => setOpen(false)}
        bootSummary={bootSummary}
        context={{
          errorCode: props.errorCode ?? props.outcome ?? 'startup-blocked',
          upstreamSummary: props.reason ?? null,
        }}
        copyTextOverride={props.copyTextOverride}
      />
    </View>
  )
}

export interface RescueScreenProps extends RescueFeedbackEntryProps {
  readonly title?: string
  readonly body?: string
  readonly onRetry?: () => void
}

export function RescueScreen(props: RescueScreenProps): ReactElement {
  const tokens = useTokens()
  return (
    <ScrollView contentContainerStyle={[styles.container, { gap: tokens.space.md }]}>
      <AppText variant="title">{props.title ?? RESCUE_COPY.title}</AppText>
      <AppText variant="body">{props.body ?? RESCUE_COPY.reassure}</AppText>
      <AppText variant="caption" tone="muted">{RESCUE_COPY.keepInstalled}</AppText>
      {props.onRetry === undefined ? null : (
        <Button testID={RESCUE_IDS.retry} label={RESCUE_COPY.retry} size="m" variant="primary" onPress={props.onRetry} />
      )}
      <RescueFeedbackEntry
        errorCode={props.errorCode}
        reason={props.reason}
        outcome={props.outcome}
        steps={props.steps}
        gaps={props.gaps}
        copyTextOverride={props.copyTextOverride}
      />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24 },
  footer: { marginTop: 12, alignItems: 'flex-start' },
})
