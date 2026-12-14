import { memo, useCallback, useEffect, useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import {
  Button,
  IconCloseOutline16,
  LEGACY_INHERIT_IDS,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import type { ShellBootFailure, ShellLegacyRecovery } from '../../shell/providers.js'
import { translateUntrusted } from './chatI18n.js'

export interface LegacyRecoveryBannerProps {
  readonly surface: 'home' | 'drawer'
  readonly recovery: ShellLegacyRecovery | null | undefined
  readonly bootFailure?: ShellBootFailure | null
  readonly onRetryBoot?: () => void
}

let sharedBannerDismissed = false
const dismissListeners = new Set<() => void>()
const dismissSharedBanner = (): void => {
  sharedBannerDismissed = true
  for (const listener of dismissListeners) listener()
}

/** Reset cross-surface banner dismissal (used by tests or explicit retry). */
export const resetLegacyRecoveryBannerDismissal = (): void => {
  sharedBannerDismissed = false
  for (const listener of dismissListeners) listener()
}

/**
 * 聊天首页与侧边栏共用的统一状态提示横幅（抽屉打开时首页自动隐藏，避免双层叠影；点击关闭双端同步收起）：
 *  1. 当处于极端启动受阻态（`bootFailure != null`）时，提供清晰的故障恢复说明与一键「重新检测」入口，避免用户面对无按钮的只读页；
 *  2. 当处于 `isolatedWorkspace === true`（临时隔离工作区）时，温和提示旧记录完好未删（请勿卸载）、新对话将在恢复后自动合并，并提供一键「重新检测」。
 */
export const LegacyRecoveryBanner = memo(function LegacyRecoveryBanner({
  surface,
  recovery,
  bootFailure,
  onRetryBoot,
}: LegacyRecoveryBannerProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const [dismissed, setDismissed] = useState<boolean>(() => sharedBannerDismissed)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    setDismissed(sharedBannerDismissed)
    const sync = () => setDismissed(sharedBannerDismissed)
    dismissListeners.add(sync)
    return () => {
      dismissListeners.delete(sync)
    }
  }, [])

  const hasBootFailure = bootFailure !== null && bootFailure !== undefined
  const isolated = recovery?.isolatedWorkspace === true
  const missKind = recovery?.inheritMissReported ?? null

  const handleRetry = useCallback(() => {
    if (retrying) return
    if (recovery) {
      setRetrying(true)
      void recovery.retryPrimaryRecovery().finally(() => {
        setRetrying(false)
      })
      return
    }
    if (onRetryBoot) {
      onRetryBoot()
    }
  }, [onRetryBoot, recovery, retrying])

  const handleDismiss = useCallback(() => {
    dismissSharedBanner()
  }, [])

  if (!hasBootFailure && (dismissed || (!isolated && missKind === null))) {
    return null
  }
  const showRecoveryMode = hasBootFailure || isolated || missKind === 'unreadable'

  const isDrawer = surface === 'drawer'
  const containerId = isDrawer ? LEGACY_INHERIT_IDS.drawerBanner : LEGACY_INHERIT_IDS.homeBanner
  const retryId = isDrawer ? LEGACY_INHERIT_IDS.drawerRetryButton : LEGACY_INHERIT_IDS.homeRetryButton
  const dismissId = isDrawer ? LEGACY_INHERIT_IDS.drawerDismissButton : LEGACY_INHERIT_IDS.homeDismissButton

  const cardBg = isLiquidGlass
    ? isDark
      ? 'rgba(30, 41, 59, 0.72)'
      : 'rgba(241, 245, 249, 0.92)'
    : tokens.color.selectorFill
  const borderColor = isDark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.08)'
  const bodyText = hasBootFailure
    ? bootFailure.reason ?? translateUntrusted('legacy.isolatedBannerAutoReportedBody')
    : showRecoveryMode
      ? missKind === 'unreadable'
        ? translateUntrusted('legacy.isolatedBannerAutoReportedBody')
        : translateUntrusted('legacy.isolatedBannerBody')
      : translateUntrusted('legacy.absentAutoReportedBanner')

  return (
    <View
      testID={containerId}
      accessibilityLiveRegion="polite"
      style={[
        styles.card,
        isDrawer ? styles.drawerMargin : styles.homeMargin,
        {
          backgroundColor: cardBg,
          borderColor,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.textWrap}>
          {showRecoveryMode ? (
            <Text style={[styles.title, { color: tokens.color.text }]} numberOfLines={1}>
              {translateUntrusted('legacy.isolatedBannerTitle')}
            </Text>
          ) : null}
          <Text style={[styles.body, { color: tokens.color.textMuted }]}>
            {bodyText}
          </Text>
        </View>
        {!hasBootFailure ? (
          <Pressable
            testID={dismissId}
            accessibilityRole="button"
            hitSlop={tokens.control.hitSlop}
            onPress={handleDismiss}
            style={({ pressed }) => [styles.dismissBtn, pressed && { opacity: 0.6 }]}
          >
            <IconCloseOutline16 color={tokens.color.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {showRecoveryMode ? (
        <View style={styles.actionRow}>
          <Button
            testID={retryId}
            label={translateUntrusted('legacy.isolatedBannerRetryAction')}
            variant="secondary"
            size="s"
            busy={retrying}
            onPress={handleRetry}
          />
        </View>
      ) : null}
    </View>
  )
})

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 8,
  },
  homeMargin: {
    marginHorizontal: 14,
    marginTop: 6,
    marginBottom: 4,
  },
  drawerMargin: {
    marginHorizontal: 4,
    marginTop: 4,
    marginBottom: 8,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  textWrap: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  title: {
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '600',
  },
  body: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  dismissBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: -2,
    marginRight: -4,
  },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
})
