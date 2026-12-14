import type { ReactElement } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import {
  AppText,
  Button,
  IconCheckOutline16,
  IconDocumentOutline16,
  IconFeedbackOutline16,
  IconWarningOutline16,
  Modal,
  TEST_IDS,
  liquidGlassRimStyle,
  monoFontFamily,
  pickTokens,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import { deliverDiagnosticTextFile } from './chatArchiveDeliveryAdapter.js'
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
import {
  MAX_FEEDBACK_NOTE_CHARS,
  createStandaloneFeedbackPanelBridge,
  type FeedbackPanelPortBridge,
} from '../../shell/adapters/feedbackDeps.js'
import { redact } from '../../shell/logging.js'
import { useShellRuntime } from '../../shell/providers.js'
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
  readonly previewPort?: FeedbackPanelPortBridge['preview'] | null
  readonly submitPort?: FeedbackPanelPortBridge['submit'] | null
  /** 保留历史属性签名向后兼容；对话反馈现已统一为直连 POST /api/v1/feedback + 本地 .txt 导出兜底。 */
  readonly onCopyText?: (text: string) => Promise<boolean> | void
  readonly onNotice?: (message: string) => void
  readonly onClose: () => void
}

type InlineFeedbackState =
  | { readonly tone: 'success' | 'warn' | 'error'; readonly message: string }
  | null

/**
 * 面向聊天回复与模型报错的反馈确认卡：
 * - 主路径：将本条回复的双重脱敏诊断包与可选补充说明直传 `POST /api/v1/feedback`，回显真实工单单号；
 * - 兜底路径：弱网/离线或需手动发给客服时，仍可一键导出本机脱敏 `.txt` 诊断文件。
 */
export function ModelFeedbackSheet(props: ModelFeedbackSheetProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const runtime = useShellRuntime()
  const [note, setNote] = useState('')
  const [noteFocused, setNoteFocused] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [status, setStatus] = useState<InlineFeedbackState>(null)
  const [submittedId, setSubmittedId] = useState<string | null>(null)

  const busy = submitting || exporting

  useEffect(() => {
    if (!props.visible) {
      setNote('')
      setNoteFocused(false)
      setStatus(null)
      setSubmitting(false)
      setExporting(false)
      setSubmittedId(null)
    }
  }, [props.visible])

  const handleCloseAll = useCallback(() => {
    if (busy) {
      return
    }
    setSubmittedId(null)
    props.onClose()
  }, [busy, props])

  useEffect(() => bindWebEscapeClose(props.visible, handleCloseAll), [props.visible, handleCloseAll])

  const targetMessage = useMemo<AssistantChatMessage | null>(() => {
    const targetId = props.context?.messageId?.trim()
    if (!targetId || !props.session) {
      return null
    }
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
    if (cleaned === '') {
      return ''
    }
    const compact = cleaned.length > 18 ? `${cleaned.slice(0, 18)}…` : cleaned
    return translateUntrusted('chat.modelFeedback.metaRequestId', { id: compact })
  }, [roundMeta?.requestId, props.context?.requestId])

  const standaloneBridge = useMemo(() => {
    const hasInjected =
      props.previewPort !== undefined && props.previewPort !== null &&
      props.submitPort !== undefined && props.submitPort !== null
    const hasContainer = runtime.container?.ports.feedbackReport !== undefined
    if (hasInjected || hasContainer) {
      return null
    }
    const version = installedVersion()
    return createStandaloneFeedbackPanelBridge({
      appVersion: version.name || 'unknown',
      versionCode: version.code || 0,
      platform: props.platform ?? runtime.platform ?? 'unknown',
      bootStatus: runtime.state,
      capabilityStatus: `shell=${runtime.state}${runtime.readOnly ? ' (read-only)' : ''}`,
    })
  }, [
    props.platform,
    props.previewPort,
    props.submitPort,
    runtime.container,
    runtime.platform,
    runtime.readOnly,
    runtime.state,
  ])

  const resolvedPreview =
    props.previewPort ?? runtime.container?.ports.feedbackReport?.preview ?? standaloneBridge?.preview ?? null
  const resolvedSubmit =
    props.submitPort ?? runtime.container?.ports.feedbackReport?.submit ?? standaloneBridge?.submit ?? null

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

  const handleSubmitDirect = async (): Promise<void> => {
    if (busy) {
      return
    }
    if (resolvedPreview === null || resolvedSubmit === null) {
      setStatus({
        tone: 'error',
        message: translateUntrusted('chat.modelFeedback.submitFailedFallback'),
      })
      return
    }
    setSubmitting(true)
    setStatus(null)
    try {
      const pack = buildPack()
      const trimmedNote = note.trim().slice(0, MAX_FEEDBACK_NOTE_CHARS)
      const draft = {
        description: trimmedNote,
        category: 'bug' as const,
        contact: '',
        allowUserContent: trimmedNote.length > 0,
        updatedAt: Date.now(),
      }
      const freshPreview = await resolvedPreview(draft, {
        extraDiagnostics: {
          modelFeedback: pack.structured,
        },
      })
      const result = await resolvedSubmit(draft, freshPreview)
      if (result.ok && result.id.trim() !== '') {
        setSubmittedId(result.id.trim())
        return
      }
      const rawDetail = result.ok ? '' : result.detail
      const cleanDetail = scrubDiagnosticText(rawDetail, redact)
      setStatus({
        tone: 'error',
        message:
          cleanDetail === ''
            ? translateUntrusted('chat.modelFeedback.submitFailedFallback')
            : translateUntrusted('chat.modelFeedback.submitFailed', { detail: cleanDetail }),
      })
    } catch (error) {
      const rawDetail = error instanceof Error ? error.message : String(error)
      const cleanDetail = scrubDiagnosticText(rawDetail, redact)
      setStatus({
        tone: 'error',
        message:
          cleanDetail === ''
            ? translateUntrusted('chat.modelFeedback.submitFailedFallback')
            : translateUntrusted('chat.modelFeedback.submitFailed', { detail: cleanDetail }),
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleExportLocalFile = async (): Promise<void> => {
    if (busy) {
      return
    }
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
        const msg = translateUntrusted(noticeKey)
        setStatus({ tone: 'success', message: msg })
        props.onNotice?.(msg)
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

  const groupTitleColor = isLiquidGlass
    ? (isDark ? 'rgba(255, 255, 255, 0.48)' : 'rgba(0, 0, 0, 0.46)')
    : tokens.color.groupTitle

  const isSuccessModal = submittedId !== null

  const titleNode = isSuccessModal ? (
    <View style={styles.titleRow}>
      <View
        style={[
          styles.successIconBadge,
          {
            backgroundColor: isDark ? 'rgba(16, 185, 129, 0.18)' : 'rgba(16, 185, 129, 0.12)',
          },
        ]}
      >
        <IconCheckOutline16 size={15} color={isDark ? '#34d399' : '#059669'} />
      </View>
      <Text style={[styles.titleText, { color: tokens.color.text }]} accessibilityRole="header">
        {translateUntrusted('chat.modelFeedback.sendSuccessTitle')}
      </Text>
    </View>
  ) : (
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
  )

  return (
    <Modal
      visible={props.visible}
      title={isSuccessModal ? translateUntrusted('chat.modelFeedback.sendSuccessTitle') : title}
      titleNode={titleNode}
      showCloseButton
      closeTestID={TEST_IDS.chat.modelFeedbackClose}
      showCancelButton={false}
      dismissible={!busy}
      onRequestClose={handleCloseAll}
      testID={isSuccessModal ? TEST_IDS.chat.modelFeedbackSuccessModal : TEST_IDS.chat.modelFeedbackModal}
    >
      {isSuccessModal ? (
        <View style={[styles.successBodyWrap, { gap: tokens.space.md }]}>
          <AppText variant="body" tone="secondary">
            {translateUntrusted('chat.modelFeedback.sendSuccessBody')}
          </AppText>
          <View
            style={[
              styles.receiptPill,
              isLiquidGlass
                ? [
                    {
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(15, 23, 42, 0.04)',
                      borderRadius: 14,
                    },
                    liquidGlassRimStyle(isDark, 'card'),
                  ]
                : {
                    backgroundColor: tokens.color.bgSunken,
                    borderColor: tokens.color.borderSoft,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderRadius: 11,
                  },
            ]}
          >
            <Text
              testID={TEST_IDS.chat.modelFeedbackReceipt}
              style={[
                styles.receiptText,
                {
                  color: tokens.color.textMuted,
                  fontFamily: monoFontFamily,
                },
              ]}
              numberOfLines={1}
            >
              {translateUntrusted('chat.modelFeedback.receiptLine', { id: submittedId })}
            </Text>
          </View>
          <View style={styles.successFooter}>
            <Button
              testID={TEST_IDS.chat.modelFeedbackSuccessConfirm}
              label={translateUntrusted('chat.modelFeedback.sendSuccessDismiss')}
              variant="primary"
              size="m"
              onPress={handleCloseAll}
            />
          </View>
        </View>
      ) : (
        <>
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

          <View style={styles.noteSection}>
            <View style={styles.noteHeaderRow}>
              <Text style={[styles.noteLabel, { color: groupTitleColor }]}>
                {translateUntrusted('chat.modelFeedback.noteLabel')}
              </Text>
              <Text style={[styles.noteCounter, { color: tokens.color.textMuted }]}>
                {translateUntrusted('feedback.noteOptionalHint', {
                  count: note.length,
                  max: MAX_FEEDBACK_NOTE_CHARS,
                })}
              </Text>
            </View>
            <View
              style={[
                styles.inputShell,
                isLiquidGlass
                  ? [
                      {
                        borderRadius: 18,
                        backgroundColor: isDark
                          ? (noteFocused ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.048)')
                          : (noteFocused ? 'rgba(255, 255, 255, 0.98)' : 'rgba(255, 255, 255, 0.88)'),
                      },
                      liquidGlassRimStyle(isDark, 'card'),
                    ]
                  : {
                      borderRadius: 13,
                      borderWidth: 1,
                      borderColor: noteFocused ? tokens.color.accent : tokens.color.borderSoft,
                      backgroundColor: tokens.color.bgSunken,
                    },
              ]}
            >
              <TextInput
                testID={TEST_IDS.chat.modelFeedbackNote}
                accessibilityLabel={translateUntrusted('chat.modelFeedback.noteLabel')}
                placeholder={translateUntrusted('chat.modelFeedback.notePlaceholder')}
                placeholderTextColor={tokens.color.textMuted}
                value={note}
                onChangeText={(text) => setNote(text.slice(0, MAX_FEEDBACK_NOTE_CHARS))}
                onFocus={() => setNoteFocused(true)}
                onBlur={() => setNoteFocused(false)}
                maxLength={MAX_FEEDBACK_NOTE_CHARS}
                multiline
                editable={!busy}
                textAlignVertical="top"
                style={[styles.noteInput, { color: tokens.color.text }]}
              />
            </View>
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
              busy={submitting}
              disabled={exporting}
              onPress={() => {
                void handleSubmitDirect()
              }}
            />
            <Button
              testID={TEST_IDS.chat.modelFeedbackExportFile}
              variant="secondary"
              size="l"
              fullWidth
              label={translateUntrusted('chat.modelFeedback.exportLocalFile')}
              busyLabel={translateUntrusted('chat.modelFeedback.exportingLocalFile')}
              busy={exporting}
              disabled={submitting}
              onPress={() => {
                void handleExportLocalFile()
              }}
            />
          </View>
        </>
      )}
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
  successIconBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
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
  noteSection: {
    marginTop: 12,
    gap: 6,
  },
  noteHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  noteLabel: {
    fontSize: 12.5,
    lineHeight: 18,
    fontWeight: '500',
  },
  noteCounter: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  inputShell: {
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  noteInput: {
    minHeight: 64,
    maxHeight: 120,
    fontSize: 14,
    lineHeight: 20,
    padding: 0,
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
    marginTop: 14,
    gap: 10,
  },
  successBodyWrap: {
    marginTop: 2,
  },
  receiptPill: {
    paddingVertical: 9,
    paddingHorizontal: 12,
  },
  receiptText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  successFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 4,
  },
})
