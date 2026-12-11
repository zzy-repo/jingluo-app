import type { ReactElement } from 'react'
import { useCallback, useMemo } from 'react'
import { View } from 'react-native'
import { Modal, SETTINGS_FEEDBACK_IDS, useTokens } from '@jingluo/ui-native'
import { useTranslate } from './settingsI18n.js'
import { useShellRuntime } from '../../shell/providers.js'
import { copyChatTextWithoutPort } from '../chat/chatClipboard.js'
import { RecentBugDiagnosticsAction } from './RecentBugDiagnosticsAction.js'
import {
  FeedbackReportPanel,
  type FeedbackReportPanelProps,
} from './FeedbackReportPanel.js'
import type { FeedbackBootSummary, FeedbackIssueContext } from './feedbackDraftViewModel.js'

declare const __APP_VERSION__: string | undefined

const readInstalledVersion = (): string =>
  typeof __APP_VERSION__ === 'undefined' || __APP_VERSION__.trim() === '' ? 'unknown' : __APP_VERSION__

export interface FeedbackSheetProps {
  readonly visible: boolean
  readonly onClose: () => void
  readonly context?: FeedbackIssueContext | null
  readonly bootSummary?: FeedbackBootSummary | null
  readonly appVersion?: string
  readonly platform?: string
  readonly previewPort?: FeedbackReportPanelProps['previewPort']
  readonly submitPort?: FeedbackReportPanelProps['submitPort']
  readonly copyTextOverride?: (text: string) => Promise<boolean>
}

/** Help & Feedback exposes sanitized issue diagnostics and the transparent two-step feedback flow. */
export function FeedbackSheet({
  visible,
  onClose,
  context,
  bootSummary,
  appVersion,
  platform,
  previewPort,
  submitPort,
  copyTextOverride,
}: FeedbackSheetProps): ReactElement {
  const t = useTranslate()
  const tokens = useTokens()
  const runtime = useShellRuntime()
  const { container } = runtime

  const copyToClipboard = useCallback(async (text: string): Promise<boolean> => {
    if (copyTextOverride !== undefined) return copyTextOverride(text)
    if (container !== null) {
      await container.ports.adapters.clipboardAudio.writeText(text)
      return true
    }
    return copyChatTextWithoutPort(text)
  }, [container, copyTextOverride])

  const resolvedAppVersion = appVersion ?? readInstalledVersion()
  const resolvedPlatform = platform ?? container?.platform ?? 'unknown'
  const capabilityStatus = useMemo(() => {
    if (container === null) {
      return `shell=${runtime.state}${runtime.readOnly ? ' (read-only)' : ''}`
    }
    const degraded = Object.entries(container.capabilities)
      .filter(([, status]) => status !== 'available')
      .map(([name, status]) => `${name}:${status}`)
    return degraded.length === 0 ? 'all-available' : degraded.join(', ')
  }, [container, runtime.readOnly, runtime.state])

  const resolvedPreview =
    previewPort !== undefined
      ? previewPort
      : container?.ports.feedbackReport?.preview ?? container?.features.feedback?.preview ?? null
  const resolvedSubmit =
    submitPort !== undefined
      ? submitPort
      : container?.ports.feedbackReport?.submit ?? container?.features.feedback?.submit ?? null

  return (
    <Modal
      visible={visible}
      title={t('settingsRowHelpFeedback')}
      onRequestClose={onClose}
      showCancelButton={false}
      testID={SETTINGS_FEEDBACK_IDS.sheet}
    >
      {visible ? (
        <View style={{ gap: tokens.space.md }}>
          <FeedbackReportPanel
            context={context}
            bootSummary={bootSummary ?? { outcome: runtime.state === 'ready' ? 'ready' : runtime.state }}
            appVersion={resolvedAppVersion}
            platform={resolvedPlatform}
            capabilityStatus={capabilityStatus}
            previewPort={resolvedPreview}
            submitPort={resolvedSubmit}
            copyText={copyToClipboard}
          />
          <RecentBugDiagnosticsAction copyText={copyToClipboard} t={t} />
        </View>
      ) : null}
    </Modal>
  )
}
