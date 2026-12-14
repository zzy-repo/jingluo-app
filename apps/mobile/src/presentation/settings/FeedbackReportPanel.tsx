import type { ReactElement } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  AppText,
  Button,
  IconWarningOutline16,
  SETTINGS_FEEDBACK_IDS,
  TEST_IDS,
  SectionCard,
  liquidGlassRimStyle,
  monoFontFamily,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
export type FeedbackCategory = 'bug' | 'feature' | 'other'
import { redact } from '../../shell/logging.js'
import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'
import {
  MAX_FEEDBACK_NOTE_CHARS,
  buildSanitizedFeedbackPreview,
  clampFeedbackNote,
  isFeedbackSubmitWired,
  type FeedbackBootSummary,
  type FeedbackIssueContext,
  type FeedbackLastFailure,
  type FeedbackRecentEventSummary,
} from './feedbackDraftViewModel.js'
import { useTranslate } from './settingsI18n.js'

export interface FeedbackDraftShape {
  readonly description: string
  readonly category: FeedbackCategory
  readonly contact: string
  readonly allowUserContent: boolean
  readonly updatedAt: number
}

export interface FeedbackPreviewShape {
  readonly draftFingerprint: string
  readonly includesUserContent: boolean
  readonly diagnostics: {
    readonly redacted: Record<string, unknown>
    readonly fields: readonly string[]
    readonly redactedCount: number
  }
  readonly userContent: { readonly description: string; readonly contact: string } | null
  readonly previewedAt: number
}

export type FeedbackSubmitResultShape =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly code: string; readonly detail: string }

export interface FeedbackReportPanelProps {
  readonly context?: FeedbackIssueContext | null
  readonly bootSummary?: FeedbackBootSummary | null
  readonly appVersion: string
  readonly platform: string
  readonly capabilityStatus: string
  readonly lastFailure?: FeedbackLastFailure | null
  readonly recentEvents?: readonly FeedbackRecentEventSummary[]
  readonly previewPort?: ((
    draft: FeedbackDraftShape,
    options?: { readonly extraDiagnostics?: Readonly<Record<string, unknown>> },
  ) => Promise<FeedbackPreviewShape>) | null
  readonly submitPort?: ((draft: FeedbackDraftShape, preview: FeedbackPreviewShape) => Promise<FeedbackSubmitResultShape>) | null
  readonly onCancel?: () => void
  readonly onSubmitted?: (receiptId: string) => void
  readonly now?: () => number
}

const buildDraftFromInput = (
  note: string,
  category: FeedbackCategory,
  nowMs: number,
): FeedbackDraftShape => {
  const cleaned = clampFeedbackNote(note).trim()
  return {
    description: cleaned,
    category,
    contact: '',
    allowUserContent: cleaned.length > 0,
    updatedAt: nowMs,
  }
}

const CATEGORY_OPTIONS: readonly {
  readonly value: FeedbackCategory
  readonly labelKey: 'feedback.categoryBug' | 'feedback.categoryFeature' | 'feedback.categoryOther'
  readonly testID: string
}[] = [
  { value: 'bug', labelKey: 'feedback.categoryBug', testID: SETTINGS_FEEDBACK_IDS.categoryBug },
  { value: 'feature', labelKey: 'feedback.categoryFeature', testID: SETTINGS_FEEDBACK_IDS.categoryFeature },
  { value: 'other', labelKey: 'feedback.categoryOther', testID: SETTINGS_FEEDBACK_IDS.categoryOther },
]

export function FeedbackReportPanel(props: FeedbackReportPanelProps): ReactElement {
  const t = useTranslate()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const readNow = props.now ?? Date.now

  const [category, setCategory] = useState<FeedbackCategory>('bug')
  const [note, setNote] = useState('')
  const [noteFocused, setNoteFocused] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [remoteDiagnostics, setRemoteDiagnostics] = useState<Readonly<Record<string, unknown>> | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)

  const submitWired = isFeedbackSubmitWired(props.submitPort) && isFeedbackSubmitWired(props.previewPort)

  const extraDiagnostics = useMemo<Readonly<Record<string, unknown>> | undefined>(() => {
    const ctx = props.context
    if (ctx === undefined || ctx === null) {
      return undefined
    }
    const sanitized: Record<string, string> = {}
    if (typeof ctx.requestId === 'string' && ctx.requestId.trim() !== '') {
      sanitized.requestId = redact(ctx.requestId.trim())
    }
    if (typeof ctx.errorTier === 'string' && ctx.errorTier.trim() !== '') {
      sanitized.errorTier = redact(ctx.errorTier.trim())
    }
    if (typeof ctx.errorCode === 'string' && ctx.errorCode.trim() !== '') {
      sanitized.errorCode = redact(ctx.errorCode.trim())
    }
    if (typeof ctx.upstreamSummary === 'string' && ctx.upstreamSummary.trim() !== '') {
      sanitized.upstreamSummary = redact(ctx.upstreamSummary.trim())
    }
    if (Object.keys(sanitized).length === 0) {
      return undefined
    }
    return { issueContext: sanitized }
  }, [props.context])

  useEffect(() => {
    setCategory('bug')
    setNote('')
    setSubmitting(false)
    setSubmitError(null)
    if (!props.previewPort) {
      setRemoteDiagnostics(null)
      setPreviewLoading(false)
      return undefined
    }
    let active = true
    setPreviewLoading(true)
    void props.previewPort(
      buildDraftFromInput('', 'bug', readNow()),
      extraDiagnostics === undefined ? undefined : { extraDiagnostics },
    )
      .then(
        (preview) => {
          if (!active) return
          setRemoteDiagnostics(preview.diagnostics.redacted)
        },
        () => {
          if (!active) return
          setRemoteDiagnostics(null)
        },
      )
      .finally(() => {
        if (active) setPreviewLoading(false)
      })
    return () => {
      active = false
    }
  }, [extraDiagnostics, props.bootSummary, props.previewPort, readNow])

  const preview = useMemo(
    () =>
      buildSanitizedFeedbackPreview({
        appVersion: props.appVersion,
        platform: props.platform,
        bootSummary: props.bootSummary,
        capabilityStatus: props.capabilityStatus,
        issueContext: props.context,
        recentBugText: recentBugDiagnostics.text(),
        lastFailure: props.lastFailure,
        recentEvents: props.recentEvents,
        remoteDiagnostics,
        redactText: redact,
        privacyNotice: t('feedback.privacyNotice'),
      }),
    [
      props.appVersion,
      props.platform,
      props.bootSummary,
      props.capabilityStatus,
      props.context,
      props.lastFailure,
      props.recentEvents,
      remoteDiagnostics,
      t,
    ],
  )

  const handleSubmit = useCallback(async () => {
    if (submitting) return
    if (!props.previewPort || !props.submitPort) {
      setSubmitError(t('feedback.submitFailedFallback'))
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const draft = buildDraftFromInput(note, category, readNow())
      const freshPreview = await props.previewPort(
        draft,
        extraDiagnostics === undefined ? undefined : { extraDiagnostics },
      )
      const result = await props.submitPort(draft, freshPreview)
      if (result.ok) {
        props.onSubmitted?.(result.id)
      } else {
        setSubmitError(result.detail || t('feedback.submitFailedFallback'))
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }, [category, extraDiagnostics, note, props, readNow, submitting, t])

  const groupTitleColor = isLiquidGlass
    ? (isDark ? 'rgba(255, 255, 255, 0.48)' : 'rgba(0, 0, 0, 0.46)')
    : tokens.color.groupTitle

  const dividerColor = isLiquidGlass
    ? (isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.06)')
    : tokens.color.borderSoft

  const diagRows = useMemo(() => {
    const rows: { readonly key: string; readonly label: string; readonly value: string; readonly mono?: boolean }[] = [
      {
        key: 'app',
        label: t('feedback.diagRowApp'),
        value: `${preview.appVersion} · ${preview.platform}`,
        mono: true,
      },
      {
        key: 'runtime',
        label: t('feedback.diagRowRuntime'),
        value: previewLoading ? t('feedback.collectingSummary') : preview.bootStatus,
      },
    ]
    if (preview.recentErrorCode !== null) {
      rows.push({
        key: 'issue',
        label: t('feedback.diagRowIssue'),
        value: preview.recentErrorCode,
        mono: true,
      })
    }
    if (preview.requestId !== null) {
      rows.push({
        key: 'request',
        label: t('feedback.diagRowRequest'),
        value: preview.requestId,
        mono: true,
      })
    }
    return rows
  }, [preview, previewLoading, t])

  return (
    <View style={[styles.root, { gap: tokens.space.md }]}>
      {/* 1. 反馈类型分段胶囊（与设置页分组与圆角胶囊体系对齐） */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionTitle, { color: groupTitleColor }]}>
          {t('feedback.categoryLabel')}
        </Text>
        <View
          style={[
            styles.segmentTrack,
            isLiquidGlass
              ? {
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(15, 23, 42, 0.045)',
                  borderRadius: tokens.radius.pill,
                }
              : {
                  backgroundColor: tokens.color.bgSunken,
                  borderRadius: 12,
                },
          ]}
        >
          {CATEGORY_OPTIONS.map((option) => {
            const selected = category === option.value
            return (
              <Pressable
                key={option.value}
                testID={option.testID}
                disabled={submitting}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setCategory(option.value)}
                style={({ pressed }) => [
                  styles.segmentOption,
                  {
                    borderRadius: isLiquidGlass ? tokens.radius.pill : 9,
                    opacity: pressed && !selected ? 0.72 : 1,
                  },
                  selected
                    ? isLiquidGlass
                      ? [
                          {
                            backgroundColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.96)',
                          },
                          liquidGlassRimStyle(isDark, 'control'),
                        ]
                      : {
                          backgroundColor: tokens.color.elevatedFill,
                        }
                    : null,
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentLabel,
                    {
                      color: selected ? tokens.color.text : tokens.color.textMuted,
                      fontWeight: selected ? '600' : '400',
                    },
                  ]}
                >
                  {t(option.labelKey)}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      {/* 2. 问题描述输入卡 */}
      <View style={styles.sectionBlock}>
        <View style={styles.sectionHeaderRow}>
          <Text style={[styles.sectionTitle, styles.sectionTitleNoMargin, { color: groupTitleColor }]}>
            {t('feedback.noteLabel')}
          </Text>
          <Text style={[styles.counterText, { color: tokens.color.textMuted }]}>
            {t('feedback.noteOptionalHint', {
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
            testID={SETTINGS_FEEDBACK_IDS.noteInput}
            accessibilityLabel={t('feedback.noteLabel')}
            placeholder={t('feedback.notePlaceholder')}
            placeholderTextColor={tokens.color.textMuted}
            value={note}
            onChangeText={(text) => setNote(clampFeedbackNote(text))}
            onFocus={() => setNoteFocused(true)}
            onBlur={() => setNoteFocused(false)}
            maxLength={MAX_FEEDBACK_NOTE_CHARS}
            multiline
            editable={!submitting}
            textAlignVertical="top"
            style={[
              styles.noteInput,
              {
                color: tokens.color.text,
              },
            ]}
          />
        </View>
      </View>

      {/* 3. 自动附带的脱敏诊断只读卡片（与 SettingsGroup/SectionCard 设计对齐，零复制按钮） */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionTitle, { color: groupTitleColor }]}>
          {t('feedback.diagnosticsSectionTitle')}
        </Text>
        <SectionCard
          testID={SETTINGS_FEEDBACK_IDS.previewBox}
          style={[
            styles.diagCard,
            {
              borderRadius: isLiquidGlass ? 18 : 13,
            },
          ]}
        >
          {diagRows.map((row, idx) => (
            <View
              key={row.key}
              style={[
                styles.diagRow,
                idx > 0
                  ? {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: dividerColor,
                    }
                  : null,
              ]}
            >
              <Text style={[styles.diagLabel, { color: tokens.color.textMuted }]} numberOfLines={1}>
                {row.label}
              </Text>
              <Text
                style={[
                  styles.diagValue,
                  {
                    color: tokens.color.textSecondary,
                    ...(row.mono ? { fontFamily: monoFontFamily } : {}),
                  },
                ]}
                numberOfLines={1}
              >
                {row.value}
              </Text>
            </View>
          ))}
          <View
            style={[
              styles.privacyFooter,
              {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: dividerColor,
              },
            ]}
          >
            <AppText variant="caption" tone="muted">
              {preview.privacyNotice}
            </AppText>
          </View>
        </SectionCard>
      </View>

      {/* 4. 提交失败提示条 */}
      {submitError !== null ? (
        <View
          testID={SETTINGS_FEEDBACK_IDS.error}
          accessibilityLiveRegion="polite"
          role="alert"
          style={[
            styles.errorBanner,
            {
              backgroundColor: isDark ? 'rgba(239, 68, 68, 0.14)' : 'rgba(239, 68, 68, 0.08)',
              borderColor: isDark ? 'rgba(248, 113, 113, 0.28)' : 'rgba(239, 68, 68, 0.20)',
            },
          ]}
        >
          <IconWarningOutline16 size={15} color={tokens.color.danger} />
          <View style={styles.errorTextWrap}>
            <AppText variant="caption" tone="danger">
              {t('feedback.submitFailed', { detail: submitError })}
            </AppText>
          </View>
        </View>
      ) : null}

      {/* 5. 统一标准 Modal 右下对齐动作栏 */}
      <View style={[styles.footerActions, { gap: tokens.space.sm }]}>
        {props.onCancel !== undefined ? (
          <Button
            testID={TEST_IDS.common.modalCancel}
            label={t('cancel')}
            variant="secondary"
            size="m"
            disabled={submitting}
            onPress={props.onCancel}
          />
        ) : null}
        <Button
          testID={SETTINGS_FEEDBACK_IDS.sendButton}
          label={submitting ? t('feedback.submitting') : t('feedback.submitButton')}
          busy={submitting}
          busyLabel={t('feedback.submitting')}
          variant="primary"
          size="m"
          disabled={submitting || !submitWired}
          onPress={() => {
            void handleSubmit()
          }}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    marginTop: 2,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  sectionTitle: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
    letterSpacing: 0.24,
    paddingHorizontal: 2,
  },
  sectionTitleNoMargin: {
    paddingHorizontal: 0,
  },
  counterText: {
    fontSize: 12,
    lineHeight: 16,
  },
  segmentTrack: {
    flexDirection: 'row',
    padding: 3,
    gap: 4,
  },
  segmentOption: {
    flex: 1,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  segmentLabel: {
    fontSize: 13,
    lineHeight: 18,
  },
  inputShell: {
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  noteInput: {
    minHeight: 78,
    maxHeight: 132,
    padding: 0,
    fontSize: 14,
    lineHeight: 20,
    outlineStyle: 'none',
  } as unknown as Record<string, unknown>,
  diagCard: {
    paddingVertical: 2,
    paddingHorizontal: 13,
    gap: 0,
  },
  diagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 34,
    paddingVertical: 6,
    gap: 12,
  },
  diagLabel: {
    fontSize: 13,
    lineHeight: 18,
    flexShrink: 0,
  },
  diagValue: {
    fontSize: 13,
    lineHeight: 18,
    flex: 1,
    textAlign: 'right',
  },
  privacyFooter: {
    paddingVertical: 8,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingVertical: 9,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  footerActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    marginTop: 4,
  },
})
