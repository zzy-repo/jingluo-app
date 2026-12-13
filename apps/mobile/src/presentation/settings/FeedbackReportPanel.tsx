import type { ReactElement } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { AppText, Button, Input, liquidGlassRimStyle, SETTINGS_FEEDBACK_IDS, useTokens, useUiTheme } from '@jingluo/ui-native'
import { redact } from '../../shell/logging.js'
import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'
import {
  MAX_FEEDBACK_NOTE_CHARS,
  buildSanitizedFeedbackPreview,
  clampFeedbackNote,
  formatFeedbackNoteBundle,
  isFeedbackSubmitWired,
  type FeedbackBootSummary,
  type FeedbackFlowStep,
  type FeedbackIssueContext,
  type FeedbackLastFailure,
  type FeedbackRecentEventSummary,
} from './feedbackDraftViewModel.js'
import { useTranslate } from './settingsI18n.js'

export interface FeedbackDraftShape {
  readonly description: string
  readonly category: 'bug' | 'feature' | 'other'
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
  readonly previewPort?: ((draft: FeedbackDraftShape) => Promise<FeedbackPreviewShape>) | null
  readonly submitPort?: ((draft: FeedbackDraftShape, preview: FeedbackPreviewShape) => Promise<FeedbackSubmitResultShape>) | null
  readonly copyText: (text: string) => Promise<boolean>
  readonly now?: () => number
}

const buildInitialDraft = (note: string, nowMs: number): FeedbackDraftShape => {
  const cleaned = clampFeedbackNote(note).trim()
  return {
    description: cleaned,
    category: 'bug',
    contact: '',
    allowUserContent: cleaned.length > 0,
    updatedAt: nowMs,
  }
}

export function FeedbackReportPanel(props: FeedbackReportPanelProps): ReactElement {
  const t = useTranslate()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const readNow = props.now ?? Date.now
  const [step, setStep] = useState<FeedbackFlowStep>('preview')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [receiptId, setReceiptId] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [remoteDiagnostics, setRemoteDiagnostics] = useState<Readonly<Record<string, unknown>> | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)

  const submitWired = isFeedbackSubmitWired(props.submitPort) && isFeedbackSubmitWired(props.previewPort)

  useEffect(() => {
    setStep('preview')
    setNote('')
    setSubmitting(false)
    setReceiptId(null)
    setSubmitError(null)
    setCopyStatus('idle')
    if (!props.previewPort) {
      setRemoteDiagnostics(null)
      setPreviewLoading(false)
      return undefined
    }
    let active = true
    setPreviewLoading(true)
    void props.previewPort(buildInitialDraft('', readNow())).then(
      (preview) => {
        if (!active) return
        setRemoteDiagnostics(preview.diagnostics.redacted)
      },
      () => {
        if (!active) return
        setRemoteDiagnostics(null)
      },
    ).finally(() => {
      if (active) setPreviewLoading(false)
    })
    return () => { active = false }
  }, [props.context, props.bootSummary, props.previewPort, readNow])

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

  const handleCopyBundle = useCallback(async () => {
    const payload = formatFeedbackNoteBundle(preview.serializedBundle, note, redact)
    try {
      const ok = await props.copyText(payload)
      setCopyStatus(ok ? 'copied' : 'failed')
    } catch {
      setCopyStatus('failed')
    }
  }, [note, preview.serializedBundle, props])

  const handleSubmit = useCallback(async () => {
    if (submitting || !props.previewPort || !props.submitPort) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const draft = buildInitialDraft(note, readNow())
      const freshPreview = await props.previewPort(draft)
      const result = await props.submitPort(draft, freshPreview)
      if (result.ok) {
        setReceiptId(result.id)
        setStep('submitted')
      } else {
        setSubmitError(result.detail || t('feedback.submitFailedFallback'))
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }, [note, props.previewPort, props.submitPort, readNow, submitting])

  return (
    <View style={[styles.root, { gap: tokens.space.sm }]}>
      <AppText variant="bodyStrong">
        {step === 'preview'
          ? t('feedback.stepPreviewTitle')
          : step === 'compose'
            ? t('feedback.stepComposeTitle')
            : t('feedback.stepSubmittedTitle')}
      </AppText>
      <AppText variant="caption" tone="muted">
        {preview.privacyNotice}
      </AppText>

      {step === 'preview' ? (
        <>
          <View
            testID={SETTINGS_FEEDBACK_IDS.previewBox}
            style={[
              styles.previewBox,
              isLiquidGlass
                ? [
                    {
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.90)',
                      borderRadius: 16,
                      padding: tokens.space.sm,
                      gap: tokens.space.xs,
                    },
                    liquidGlassRimStyle(isDark, 'card'),
                  ]
                : {
                    borderColor: tokens.color.border,
                    backgroundColor: tokens.color.bgSunken,
                    borderRadius: tokens.radius.md,
                    padding: tokens.space.sm,
                    gap: tokens.space.xs,
                  },
            ]}
          >
            <ScrollView style={styles.previewScroll}>
              {preview.diagnosticLines.map((line) => (
                <AppText key={line} variant="caption" selectable>
                  {line}
                </AppText>
              ))}
              {previewLoading ? (
                <AppText variant="caption" tone="muted">
                  {t('feedback.collectingSummary')}
                </AppText>
              ) : remoteDiagnostics !== null ? (
                <AppText variant="caption" tone="muted">
                  {t('feedback.attachedFields', {
                    fields: Object.keys(remoteDiagnostics).sort().join(', ') || t('feedback.none'),
                  })}
                </AppText>
              ) : null}
            </ScrollView>
          </View>

          {!submitWired ? (
            <AppText variant="caption" tone="warning">
              {t('feedback.unwiredNotice')}
            </AppText>
          ) : null}

          <View style={[styles.actions, { gap: tokens.space.sm }]}>
            {submitWired ? (
              <Button
                testID={SETTINGS_FEEDBACK_IDS.nextStep}
                label={t('feedback.nextStep')}
                size="s"
                variant="primary"
                onPress={() => setStep('compose')}
              />
            ) : null}
            <Button
              testID={SETTINGS_FEEDBACK_IDS.copyBundle}
              label={t('feedback.copyBundle')}
              size="s"
              variant="secondary"
              onPress={() => { void handleCopyBundle() }}
            />
          </View>
        </>
      ) : null}

      {step === 'compose' ? (
        <>
          <Input
            testID={SETTINGS_FEEDBACK_IDS.noteInput}
            label={t('feedback.noteLabel')}
            placeholder={t('feedback.notePlaceholder')}
            value={note}
            onChangeText={(text) => setNote(clampFeedbackNote(text))}
            maxLength={MAX_FEEDBACK_NOTE_CHARS}
            multiline
            editable={!submitting}
          />
          {submitError !== null ? (
            <View testID={SETTINGS_FEEDBACK_IDS.error} accessibilityLiveRegion="polite" role="alert">
              <AppText variant="caption" tone="danger" selectable>
                {t('feedback.submitFailed', { detail: submitError })}
              </AppText>
            </View>
          ) : null}
          <View style={[styles.actions, { gap: tokens.space.sm }]}>
            <Button
              testID={SETTINGS_FEEDBACK_IDS.prevStep}
              label={t('feedback.prevStep')}
              size="s"
              variant="secondary"
              disabled={submitting}
              onPress={() => setStep('preview')}
            />
            <Button
              testID={SETTINGS_FEEDBACK_IDS.sendButton}
              label={submitting ? t('feedback.submitting') : t('feedback.submitButton')}
              size="s"
              variant="primary"
              disabled={submitting || !submitWired}
              onPress={() => { void handleSubmit() }}
            />
            {submitError !== null ? (
              <Button
                testID={SETTINGS_FEEDBACK_IDS.copyBundle}
                label={t('feedback.copyBundle')}
                size="s"
                variant="secondary"
                onPress={() => { void handleCopyBundle() }}
              />
            ) : null}
          </View>
        </>
      ) : null}

      {step === 'submitted' ? (
        <View style={{ gap: tokens.space.xs }}>
          <AppText testID={SETTINGS_FEEDBACK_IDS.receipt} variant="body" selectable>
            {t('feedback.receiptLine', { id: receiptId ?? t('feedback.none') })}
          </AppText>
          <Button
            testID={SETTINGS_FEEDBACK_IDS.copyBundle}
            label={t('feedback.copyBundle')}
            size="s"
            variant="secondary"
            onPress={() => { void handleCopyBundle() }}
          />
        </View>
      ) : null}

      {copyStatus !== 'idle' ? (
        <View accessibilityLiveRegion="polite" role="status">
          <AppText variant="caption" tone={copyStatus === 'failed' ? 'danger' : 'muted'}>
            {copyStatus === 'copied' ? t('feedback.copySuccess') : t('feedback.copyFailed')}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { marginTop: 8 },
  previewBox: { borderWidth: 1, maxHeight: 180 },
  previewScroll: { maxHeight: 164 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
})
