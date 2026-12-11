import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { AppText, IconToastError16, TEST_IDS, V1_ERROR_IDS, testId, useTokens } from '@jingluo/ui-native'
import type { ErrorStateAction, ErrorStateUpstream } from '@jingluo/ui-native'
import { redact } from '../../shell/logging.js'
import type { ChatErrorTier } from './chatErrorText.js'
import { V1_UI_COPY } from './v1UiCopy.js'

export interface ChatWorkbenchStructuredError {
  readonly userMessage: string
  readonly retryable: boolean

  readonly requestId: string | null
  readonly errorTier?: ChatErrorTier | null
  readonly upstreamSummary?: string | null
}

const ERROR_COPY_DETAIL_ID = testId('chat', 'errorCopyDetail')

type ChatErrorDetail = ErrorStateUpstream & {
  readonly expandedLabel?: string
  readonly detailTestID?: string
}

interface ChatErrorLineProps {
  readonly title: string
  readonly description: string
  readonly retryable: boolean
  readonly retryLabel: string
  readonly onRetry: () => void
  readonly actions?: readonly ErrorStateAction[]
  readonly upstream?: ChatErrorDetail | undefined
  readonly onCopyDetail?: (text: string) => void
}

export function ChatErrorLine(props: ChatErrorLineProps) {
  const tokens = useTokens()
  const [open, setOpen] = useState(false)
  const detail = props.upstream
  const detailLabel = open ? detail?.expandedLabel ?? detail?.label : detail?.label
  const hasActions = props.retryable || (props.actions?.length ?? 0) > 0 || detail !== undefined
  const actionStyle = ({ pressed }: { readonly pressed: boolean }) => [
    { minHeight: tokens.space.xl + tokens.space.sm, justifyContent: 'center' as const },
    pressed && { opacity: 0.6 },
  ]
  return (
    <View testID={TEST_IDS.chat.errorBanner} style={[styles.line, { gap: tokens.space.sm }]}>
      <View aria-hidden>
        <IconToastError16 size={16} color={tokens.color.danger} />
      </View>
      <View style={styles.content}>
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <AppText variant="caption" tone="danger" selectable>{props.description || props.title}</AppText>
        </View>
        {hasActions ? (
          <View style={[styles.actions, { columnGap: tokens.space.md }]}>
            {props.actions?.map((action) => (
              <Pressable key={action.testID} testID={action.testID} accessibilityRole="button" hitSlop={tokens.control.hitSlop} onPress={action.onPress} style={actionStyle}>
                <AppText variant="caption">{action.label}</AppText>
              </Pressable>
            ))}
            {props.retryable ? (
              <Pressable testID={TEST_IDS.common.errorStateRetry} accessibilityRole="button" hitSlop={tokens.control.hitSlop} onPress={props.onRetry} style={actionStyle}>
                <AppText variant="caption" tone="danger">{props.retryLabel}</AppText>
              </Pressable>
            ) : null}
            {detail === undefined ? null : (
              <Pressable
                testID={detail.testID}
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                hitSlop={tokens.control.hitSlop}
                onPress={() => setOpen((previous) => !previous)}
                style={actionStyle}
              >
                <AppText variant="caption" tone="muted">{detailLabel}</AppText>
              </Pressable>
            )}
          </View>
        ) : null}
        {open && detail !== undefined ? (
          <View>
            <AppText testID={detail.detailTestID} variant="caption" tone="muted" selectable>{detail.text}</AppText>
            {props.onCopyDetail === undefined ? null : (
              <Pressable testID={ERROR_COPY_DETAIL_ID} accessibilityRole="button" hitSlop={tokens.control.hitSlop} onPress={() => props.onCopyDetail?.(detail.text)} style={actionStyle}>
                <AppText variant="caption">复制诊断信息</AppText>
              </Pressable>
            )}
          </View>
        ) : null}
      </View>
    </View>
  )
}

interface StructuredErrorBannerProps extends Pick<ChatErrorLineProps, 'title' | 'retryLabel' | 'onRetry' | 'actions' | 'onCopyDetail'> {
  readonly error: ChatWorkbenchStructuredError
}

export function StructuredErrorBanner(props: StructuredErrorBannerProps) {
  const requestId = props.error.requestId
  const upstreamSummary =
    typeof props.error.upstreamSummary === 'string' && props.error.upstreamSummary.trim() !== ''
      ? redact(props.error.upstreamSummary.trim())
      : ''
  const upstreamText = [
    requestId === null ? '' : `${V1_UI_COPY.error.requestIdLabel}${requestId}`,
    upstreamSummary,
  ].filter(Boolean).join('\n')
  return (
    <ChatErrorLine
      key={requestId}
      title={props.title}
      description={props.error.userMessage}
      retryable={props.error.retryable}
      retryLabel={props.retryLabel}
      onRetry={props.onRetry}
      actions={props.actions}
      onCopyDetail={props.onCopyDetail}
      upstream={requestId === null ? undefined : {
        label: V1_UI_COPY.error.technicalToggle,
        expandedLabel: V1_UI_COPY.error.technicalToggleExpanded,
        testID: V1_ERROR_IDS.technicalToggle,
        detailTestID: V1_ERROR_IDS.technicalDetail,
        text: upstreamText,
      }}
    />
  )
}

const styles = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'flex-start' },
  content: { flex: 1, minWidth: 0 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
})
