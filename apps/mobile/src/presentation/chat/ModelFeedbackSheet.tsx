import type { ReactElement } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import {
  Button,
  IconCheckOutline16,
  IconDocumentOutline16,
  IconFeedbackOutline16,
  IconWarningOutline16,
  Modal,
  TEST_IDS,
  pickTokens,
  liquidGlassRimStyle,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import { deliverDiagnosticTextFile } from './chatArchiveDeliveryAdapter.js'
import { copyChatTextWithoutPort } from './chatClipboard.js'
import { translateUntrusted } from './chatI18n.js'
import { bindWebEscapeClose } from './chatPlatformAdapter.js'
import type { ChatSession } from './chatScreenModel.js'
import type { ChatErrorFeedbackContext } from './ChatWorkbench.js'
import {
  buildModelFeedbackDiagnosticPack,
  scrubDiagnosticText,
  type AssistantChatMessage,
} from './modelFeedbackTxt.js'
import { roundDiagnosticRegistry, type RoundDiagnosticChannel } from './roundDiagnosticMeta.js'
import { redact } from '../../shell/logging.js'
import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'
import { installedVersion } from '../../shell/useStartupUpdateGate.js'

const metrics = pickTokens('light')
const FEEDBACK_EVENT_LIMIT = 20

const pad2 = (value: number): string => String(value).padStart(2, '0')

const formatExportTimestamp = (ms: number): { readonly exportedAt: string; readonly fileStamp: string } => {
  const date = new Date(ms)
  const yyyy = String(date.getFullYear())
  const mm = pad2(date.getMonth() + 1)
  const dd = pad2(date.getDate())
  const hh = pad2(date.getHours())
  const min = pad2(date.getMinutes())
  const sec = pad2(date.getSeconds())
  return {
    exportedAt: `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`,
    fileStamp: `${yyyy}${mm}${dd}-${hh}${min}${sec}`,
  }
}

export interface ModelFeedbackSheetProps {
  readonly visible: boolean
  readonly context: ChatErrorFeedbackContext | null
  readonly session?: ChatSession | null
  readonly channel?: RoundDiagnosticChannel | null
  readonly managedBilling?: boolean | null
  readonly fallbackModel?: string | null
  readonly connectivity?: string
  readonly platform?: 'android' | 'ios' | 'web'
  readonly onCopyText?: (text: string) => Promise<boolean> | void
  readonly onNotice?: (message: string) => void
  readonly onClose: () => void
}

type InlineFeedbackState =
  | { readonly tone: 'success' | 'warn' | 'error'; readonly message: string }
  | null

/**
 * 面向聊天回复与模型报错的极简零输入反馈确认卡：
 * 不含任何输入框或问题标签，仅生成并投递纯本机脱敏 `.txt` 诊断包。
 */
export function ModelFeedbackSheet(props: ModelFeedbackSheetProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const [exporting, setExporting] = useState(false)
  const [status, setStatus] = useState<InlineFeedbackState>(null)

  useEffect(() => {
    if (!props.visible) {
      setStatus(null)
      setExporting(false)
    }
  }, [props.visible])

  useEffect(() => bindWebEscapeClose(props.visible, props.onClose), [props.visible, props.onClose])

  const targetMessage = useMemo<AssistantChatMessage | null>(() => {
    const targetId = props.context?.messageId?.trim()
    if (!targetId || !props.session) return null
    for (let i = props.session.messages.length - 1; i >= 0; i -= 1) {
      const candidate = props.session.messages[i]
      if (candidate?.role === 'assistant' && candidate.id === targetId) {
        return candidate
      }
    }
    return null
  }, [props.context?.messageId, props.session])

  const roundMeta = useMemo(() => {
    const lookupId = props.context?.messageId?.trim() || targetMessage?.id || ''
    return lookupId === '' ? undefined : roundDiagnosticRegistry.get(lookupId)
  }, [props.context?.messageId, targetMessage?.id, props.visible])

  const hasMessageTarget = Boolean(
    targetMessage !== null ||
      roundMeta !== undefined ||
      (props.context?.messageId !== undefined &&
        props.context.messageId !== null &&
        props.context.messageId.trim() !== ''),
  )
  const title = hasMessageTarget
    ? translateUntrusted('chat.modelFeedback.titleReply')
    : translateUntrusted('chat.modelFeedback.titleGeneral')

  const modelBadgeText = useMemo(() => {
    const raw = targetMessage?.model ?? roundMeta?.model ?? props.fallbackModel ?? ''
    const cleaned = scrubDiagnosticText(raw, redact)
    return cleaned === '' ? '' : translateUntrusted('chat.modelFeedback.metaModel', { model: cleaned })
  }, [targetMessage?.model, roundMeta?.model, props.fallbackModel])

  const requestBadgeText = useMemo(() => {
    const raw = roundMeta?.requestId ?? props.context?.requestId ?? ''
    const cleaned = scrubDiagnosticText(raw, redact)
    if (cleaned === '') return ''
    const compact = cleaned.length > 18 ? `${cleaned.slice(0, 18)}…` : cleaned
    return translateUntrusted('chat.modelFeedback.metaRequestId', { id: compact })
  }, [roundMeta?.requestId, props.context?.requestId])

  const buildPack = () => {
    const { exportedAt, fileStamp } = formatExportTimestamp(Date.now())
    const version = installedVersion()
    return buildModelFeedbackDiagnosticPack({
      exportedAt,
      fileStamp,
      appVersion: version.name || 'unknown',
      appVersionCode: version.code || 0,
      platform: props.platform ?? 'web',
      connectivity: props.connectivity ?? 'unknown',
      channel: props.channel ?? null,
      managedBilling: props.managedBilling ?? null,
      fallbackModel: props.fallbackModel ?? null,
      message: targetMessage,
      roundMeta: roundMeta ?? null,
      errorContext: props.context,
      recentEvents: recentBugDiagnostics.recentSanitizedEvents(FEEDBACK_EVENT_LIMIT),
      redactText: redact,
    })
  }

  const handleSendFile = async (): Promise<void> => {
    if (exporting) return
    setExporting(true)
    setStatus(null)
    try {
      const pack = buildPack()
      const result = await deliverDiagnosticTextFile({
        fileName: pack.fileName,
        content: pack.content,
        dialogTitle: title,
      })
      if (result.ok) {
        const noticeKey =
          result.status === 'download'
            ? 'chat.modelFeedback.exportDownloaded'
            : 'chat.modelFeedback.exportShared'
        props.onNotice?.(translateUntrusted(noticeKey))
        props.onClose()
        return
      }
      if (result.status === 'canceled') {
        setStatus({ tone: 'warn', message: translateUntrusted('chat.modelFeedback.exportCanceled') })
        return
      }
      if (result.status === 'unavailable') {
        setStatus({ tone: 'warn', message: translateUntrusted('chat.modelFeedback.exportUnavailable') })
        return
      }
      setStatus({
        tone: 'error',
        message: translateUntrusted('chat.modelFeedback.exportFailed', {
          detail: scrubDiagnosticText(result.reason ?? 'unknown', redact),
        }),
      })
    } finally {
      setExporting(false)
    }
  }

  const handleCopy = async (): Promise<void> => {
    if (exporting) return
    const pack = buildPack()
    let copied = false
    try {
      if (props.onCopyText !== undefined) {
        const result = await props.onCopyText(pack.content)
        copied = result !== false
      } else {
        copied = await copyChatTextWithoutPort(pack.content)
      }
    } catch {
      copied = false
    }
    if (copied) {
      const successMsg = translateUntrusted('chat.modelFeedback.copySuccess')
      setStatus({ tone: 'success', message: successMsg })
      props.onNotice?.(successMsg)
      return
    }
    setStatus({ tone: 'error', message: translateUntrusted('chat.modelFeedback.copyFailed') })
  }

  const statusToneColor =
    status?.tone === 'success'
      ? (isLiquidGlass ? tokens.color.text : tokens.color.brandText)
      : status?.tone === 'error'
        ? tokens.color.danger
        : tokens.color.textSecondary
  const statusBgColor =
    status?.tone === 'success'
      ? (isLiquidGlass ? (isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.05)') : tokens.color.accentSoft)
      : tokens.color.bgSunken
  const statusBorderColor =
    status?.tone === 'error' ? tokens.color.errorSecondary : tokens.color.borderSoft

  return (
    <Modal
      visible={props.visible}
      title={title}
      titleNode={(
        <View style={styles.titleRow}>
          <View
            style={[
              styles.titleIconWrap,
              isLiquidGlass
                ? [
                    {
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)',
                    },
                    liquidGlassRimStyle(isDark, 'control'),
                  ]
                : { backgroundColor: tokens.color.accentSoft },
            ]}
          >
            <IconFeedbackOutline16 size={16} color={isLiquidGlass ? tokens.color.text : tokens.color.brandText} />
          </View>
          <Text style={[styles.titleText, { color: tokens.color.text }]} accessibilityRole="header">
            {title}
          </Text>
        </View>
      )}
      showCloseButton
      closeTestID={TEST_IDS.chat.modelFeedbackClose}
      showCancelButton={false}
      dismissible={!exporting}
      onRequestClose={props.onClose}
      testID={TEST_IDS.chat.modelFeedbackModal}
    >
      <View
        style={[
          styles.reassuranceCard,
          isLiquidGlass
            ? [
                {
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)',
                  borderRadius: 22,
                },
                liquidGlassRimStyle(isDark, 'card'),
              ]
            : {
                backgroundColor: tokens.color.bgSunken,
                borderColor: tokens.color.borderSoft,
                borderRadius: tokens.radius.lg,
              },
        ]}
      >
        <View style={styles.privacyHeader}>
          <IconDocumentOutline16 size={15} color={isLiquidGlass ? tokens.color.text : tokens.color.brandText} />
          <Text style={[styles.privacyBadgeText, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText }]}>
            {translateUntrusted('chat.modelFeedback.privacyBadge')}
          </Text>
        </View>
        <Text style={[styles.reassuranceBody, { color: tokens.color.textSecondary }]}>
          {translateUntrusted('chat.modelFeedback.reassurance')}
        </Text>
        {modelBadgeText !== '' || requestBadgeText !== '' ? (
          <View style={[styles.metaRow, { borderTopColor: tokens.color.borderSoft }]}>
            {modelBadgeText === '' ? null : (
              <View
                style={[
                  styles.metaChip,
                  isLiquidGlass
                    ? {
                        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.045)',
                        borderColor: 'transparent',
                        borderRadius: 10,
                      }
                    : {
                        backgroundColor: tokens.color.bgElevated,
                        borderColor: tokens.color.borderSoft,
                        borderRadius: tokens.radius.sm,
                      },
                ]}
              >
                <Text style={[styles.metaChipText, { color: tokens.color.textMuted }]} numberOfLines={1}>
                  {modelBadgeText}
                </Text>
              </View>
            )}
            {requestBadgeText === '' ? null : (
              <View
                style={[
                  styles.metaChip,
                  isLiquidGlass
                    ? {
                        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.045)',
                        borderColor: 'transparent',
                        borderRadius: 10,
                      }
                    : {
                        backgroundColor: tokens.color.bgElevated,
                        borderColor: tokens.color.borderSoft,
                        borderRadius: tokens.radius.sm,
                      },
                ]}
              >
                <Text style={[styles.metaChipText, { color: tokens.color.textMuted }]} numberOfLines={1}>
                  {requestBadgeText}
                </Text>
              </View>
            )}
          </View>
        ) : null}
      </View>

      {status === null ? null : (
        <View
          testID={TEST_IDS.chat.modelFeedbackStatus}
          style={[
            styles.statusBanner,
            {
              backgroundColor: statusBgColor,
              borderColor: statusBorderColor,
              borderRadius: tokens.radius.panel,
            },
          ]}
        >
          {status.tone === 'success' ? (
            <IconCheckOutline16 size={15} color={statusToneColor} />
          ) : (
            <IconWarningOutline16 size={15} color={statusToneColor} />
          )}
          <Text style={[styles.statusText, { color: statusToneColor }]}>{status.message}</Text>
        </View>
      )}

      <View style={styles.actions}>
        <Button
          testID={TEST_IDS.chat.modelFeedbackSend}
          variant="primary"
          size="l"
          fullWidth
          label={translateUntrusted('chat.modelFeedback.sendFile')}
          busyLabel={translateUntrusted('chat.modelFeedback.sendingFile')}
          busy={exporting}
          onPress={() => {
            void handleSendFile()
          }}
        />
        <Button
          testID={TEST_IDS.chat.modelFeedbackCopy}
          variant="secondary"
          size="l"
          fullWidth
          label={translateUntrusted('chat.modelFeedback.copyText')}
          disabled={exporting}
          onPress={() => {
            void handleCopy()
          }}
        />
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: metrics.space.sm,
  },
  titleIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  titleText: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600',
    flexShrink: 1,
  },
  reassuranceCard: {
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  privacyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  privacyBadgeText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
  },
  reassuranceBody: {
    fontSize: 13.5,
    lineHeight: 20,
    fontWeight: '400',
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
  },
  metaChip: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: '100%',
  },
  metaChipText: {
    fontSize: 12,
    lineHeight: 16,
  },
  statusBanner: {
    marginTop: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusText: {
    fontSize: 13,
    lineHeight: 18,
    flex: 1,
  },
  actions: {
    marginTop: 16,
    gap: 10,
  },
})
