import type { ReactElement } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { getAppConfig } from '@jingluo/app-config'
import {
  AppText,
  Button,
  IconCheckOutline16,
  Modal,
  SETTINGS_FEEDBACK_IDS,
  liquidGlassRimStyle,
  monoFontFamily,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import { createStandaloneFeedbackPanelBridge } from '../../shell/adapters/feedbackDeps.js'
import { getLastFailureDiagnostic, getOfflineTelemetryEntries } from '../../shell/logging.js'
import { useShellRuntime } from '../../shell/providers.js'
import {
  FeedbackReportPanel,
  type FeedbackReportPanelProps,
} from './FeedbackReportPanel.js'
import type {
  FeedbackBootSummary,
  FeedbackIssueContext,
  FeedbackRecentEventSummary,
} from './feedbackDraftViewModel.js'
import { useTranslate } from './settingsI18n.js'

declare const __APP_VERSION__: string | undefined

const readInstalledVersion = (): string => {
  if (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__.trim() !== '') {
    return __APP_VERSION__
  }
  try {
    const configured = getAppConfig().version.version
    return configured.trim() === '' ? 'unknown' : configured
  } catch {
    return 'unknown'
  }
}

export interface FeedbackSheetProps {
  readonly visible: boolean
  readonly onClose: () => void
  readonly context?: FeedbackIssueContext | null
  readonly bootSummary?: FeedbackBootSummary | null
  readonly appVersion?: string
  readonly platform?: string
  readonly previewPort?: FeedbackReportPanelProps['previewPort']
  readonly submitPort?: FeedbackReportPanelProps['submitPort']
  /** 保留历史属性签名向后兼容；帮助与反馈已统一为直连 POST /api/v1/feedback 提交，不再要求用户手动复制。 */
  readonly copyTextOverride?: (text: string) => Promise<boolean>
}

/**
 * 帮助与反馈统一弹层：
 * - 一键将脱敏运行诊断与用户说明直传 `POST /api/v1/feedback`（不出现任何让用户手动复制的内容或按钮）；
 * - 提交成功后在同一 `@jingluo/ui-native` 双主题（Liquid Glass / Classic）`Modal` 体系内弹出统一的「发送成功」确认弹窗。
 */
export function FeedbackSheet({
  visible,
  onClose,
  context,
  bootSummary,
  appVersion,
  platform,
  previewPort,
  submitPort,
}: FeedbackSheetProps): ReactElement {
  const t = useTranslate()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const runtime = useShellRuntime()
  const { container } = runtime

  const [submittedId, setSubmittedId] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) {
      setSubmittedId(null)
    }
  }, [visible])

  const handleCloseAll = useCallback(() => {
    setSubmittedId(null)
    onClose()
  }, [onClose])

  const resolvedAppVersion = appVersion ?? readInstalledVersion()
  const resolvedPlatform = platform ?? container?.platform ?? runtime.platform ?? 'unknown'
  const resolvedBootSummary = useMemo<FeedbackBootSummary>(
    () =>
      bootSummary ??
      runtime.bootFailure ?? {
        outcome: runtime.state === 'ready' ? 'ready' : runtime.state,
        ...(runtime.failure?.code ? { code: runtime.failure.code } : {}),
      },
    [bootSummary, runtime.bootFailure, runtime.failure?.code, runtime.state],
  )
  const lastFailure = useMemo(() => (visible ? getLastFailureDiagnostic() : null), [visible])
  const recentEvents = useMemo<readonly FeedbackRecentEventSummary[]>(() => {
    if (!visible) return []
    return getOfflineTelemetryEntries(30)
      .filter((entry) => entry.level === 'error' || entry.level === 'warn')
      .slice(-10)
      .map((entry) => {
        const meta = (entry.meta ?? {}) as Record<string, unknown>
        return {
          kind: entry.kind,
          level: entry.level,
          event: typeof meta.event === 'string' ? meta.event : undefined,
          code: typeof meta.code === 'string' ? meta.code : undefined,
          reason: typeof meta.reason === 'string' ? meta.reason : undefined,
          detail: typeof meta.detail === 'string' ? meta.detail : undefined,
          msg: entry.msg,
        }
      })
  }, [visible])
  const capabilityStatus = useMemo(() => {
    if (container === null) {
      return `shell=${runtime.state}${runtime.readOnly ? ' (read-only)' : ''}`
    }
    const degraded = Object.entries(container.capabilities)
      .filter(([, status]) => status !== 'available')
      .map(([name, status]) => `${name}:${status}`)
    return degraded.length === 0 ? 'all-available' : degraded.join(', ')
  }, [container, runtime.readOnly, runtime.state])

  // 当主容器尚未装配（如冷启动救援页）且外部未显式注入端口时，启用直连 POST /api/v1/feedback 独立桥。
  const standaloneBridge = useMemo(() => {
    if (container !== null || previewPort !== undefined || submitPort !== undefined) {
      return null
    }
    return createStandaloneFeedbackPanelBridge({
      appVersion: resolvedAppVersion,
      platform: resolvedPlatform,
      bootStatus: resolvedBootSummary.outcome ?? 'blocked',
      capabilityStatus,
    })
  }, [
    capabilityStatus,
    container,
    previewPort,
    resolvedAppVersion,
    resolvedBootSummary.outcome,
    resolvedPlatform,
    submitPort,
  ])

  const resolvedPreview =
    previewPort !== undefined
      ? previewPort
      : container?.ports.feedbackReport?.preview ??
        container?.features.feedback?.preview ??
        standaloneBridge?.preview ??
        null
  const resolvedSubmit =
    submitPort !== undefined
      ? submitPort
      : container?.ports.feedbackReport?.submit ??
        container?.features.feedback?.submit ??
        standaloneBridge?.submit ??
        null

  const isSuccessModal = submittedId !== null

  const successTitleNode = isSuccessModal ? (
    <View style={styles.successHeaderRow}>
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
      <Text style={[styles.successHeaderTitle, { color: tokens.color.text }]} accessibilityRole="header">
        {t('feedback.sendSuccessTitle')}
      </Text>
    </View>
  ) : undefined

  return (
    <Modal
      visible={visible}
      title={isSuccessModal ? t('feedback.sendSuccessTitle') : t('settingsRowHelpFeedback')}
      titleNode={successTitleNode}
      onRequestClose={handleCloseAll}
      showCancelButton={false}
      testID={isSuccessModal ? SETTINGS_FEEDBACK_IDS.successModal : SETTINGS_FEEDBACK_IDS.sheet}
    >
      {visible ? (
        isSuccessModal ? (
          <View style={[styles.successBodyWrap, { gap: tokens.space.md }]}>
            <AppText variant="body" tone="secondary">
              {t('feedback.sendSuccessBody')}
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
                testID={SETTINGS_FEEDBACK_IDS.receipt}
                style={[
                  styles.receiptText,
                  {
                    color: tokens.color.textMuted,
                    fontFamily: monoFontFamily,
                  },
                ]}
                numberOfLines={1}
              >
                {t('feedback.receiptLine', { id: submittedId })}
              </Text>
            </View>
            <View style={styles.successFooter}>
              <Button
                testID={SETTINGS_FEEDBACK_IDS.successConfirm}
                label={t('feedback.sendSuccessDismiss')}
                variant="primary"
                size="m"
                onPress={handleCloseAll}
              />
            </View>
          </View>
        ) : (
          <FeedbackReportPanel
            context={context}
            bootSummary={resolvedBootSummary}
            appVersion={resolvedAppVersion}
            platform={resolvedPlatform}
            capabilityStatus={capabilityStatus}
            lastFailure={lastFailure}
            recentEvents={recentEvents}
            previewPort={resolvedPreview}
            submitPort={resolvedSubmit}
            onCancel={handleCloseAll}
            onSubmitted={(id) => setSubmittedId(id)}
          />
        )
      ) : null}
    </Modal>
  )
}

const styles = StyleSheet.create({
  successHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexShrink: 1,
  },
  successIconBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  successHeaderTitle: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '600',
    flexShrink: 1,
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
