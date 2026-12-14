/**
 * 主聊天界面强制更新提示卡片与历史会话顶部提示条（兼容 Liquid Glass 与 Classic 两套主题）：
 *   1. 空白新会话中央渲染居中卡片（GlassSurface / 高级描边卡片 + 柔和状态胶囊 + 品牌主按钮），
 *      不破坏原本问候语与模式切换排版；
 *   2. 已打开历史会话或钱包页时在顶部渲染与 LegacyRecoveryBanner 同风格的轻盈提示条。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { Button, GlassSurface, liquidGlassRimStyle, shadowStyle, useTokens, useUiTheme } from '@jingluo/ui-native'

export interface ForcedUpdateUiState {
  readonly badgeLabel?: string
  readonly versionLabel?: string | null
  readonly title: string
  readonly subtitle: string
  readonly actionLabel: string
  readonly onPressUpdate: () => void
}

export function ForcedUpdateEmptyCard({ state }: { readonly state: ForcedUpdateUiState }): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const badgeText = state.versionLabel
    ? `${state.badgeLabel ?? '版本需升级'} · ${state.versionLabel}`
    : (state.badgeLabel ?? '版本需升级')

  return (
    <View style={styles.cardOuter}>
      <View
        testID="chat.forcedUpdateCard"
        style={[
          styles.card,
          isLiquidGlass
            ? [
                liquidGlassRimStyle(isDark, 'card'),
                shadowStyle(tokens.shadow.popover),
              ]
            : {
                backgroundColor: tokens.color.bgElevated,
                borderWidth: 1,
                borderColor: tokens.color.borderSoft,
                ...shadowStyle(tokens.shadow.popover),
              },
        ]}
      >
        {isLiquidGlass ? (
          <GlassSurface
            variant="dialog"
            material="regular"
            surfaceScope="same-window"
            radius={24}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
        ) : null}

        <View
          style={[
            styles.badge,
            {
              backgroundColor: isDark ? 'rgba(245, 158, 11, 0.16)' : 'rgba(245, 158, 11, 0.12)',
            },
          ]}
        >
          <View style={[styles.badgeDot, { backgroundColor: isDark ? '#fbbf24' : '#d97706' }]} />
          <Text style={[styles.badgeText, { color: isDark ? '#fbbf24' : '#b45309' }]}>{badgeText}</Text>
        </View>

        <Text testID="chat.forcedUpdateTitle" style={[styles.cardTitle, { color: tokens.color.text }]}>
          {state.title}
        </Text>
        <Text style={[styles.cardSubtitle, { color: tokens.color.textSecondary }]}>
          {state.subtitle}
        </Text>

        <View style={styles.cardButtonWrap}>
          <Button
            testID="chat.forcedUpdateAction"
            variant="primary"
            size="l"
            fullWidth
            label={state.actionLabel}
            onPress={state.onPressUpdate}
          />
        </View>
      </View>
    </View>
  )
}

export function ForcedUpdateSessionBanner({ state }: { readonly state: ForcedUpdateUiState }): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'

  return (
    <View
      testID="chat.forcedUpdateBanner"
      style={[
        styles.bannerWrap,
        isLiquidGlass
          ? [
              liquidGlassRimStyle(isDark, 'card'),
              { backgroundColor: isDark ? 'rgba(30, 41, 59, 0.65)' : 'rgba(255, 255, 255, 0.84)' },
            ]
          : {
              backgroundColor: tokens.color.bgElevated,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: tokens.color.borderSoft,
            },
      ]}
    >
      {isLiquidGlass ? (
        <GlassSurface
          variant="control"
          material="regular"
          surfaceScope="same-window"
          radius={14}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
      ) : null}
      <View style={styles.bannerLead}>
        <View style={[styles.badgeDot, { backgroundColor: isDark ? '#fbbf24' : '#d97706' }]} />
        <Text style={[styles.bannerTitle, { color: tokens.color.text }]} numberOfLines={1}>
          {state.title}
        </Text>
      </View>
      <Button
        testID="chat.forcedUpdateBannerAction"
        variant="primary"
        size="s"
        label={state.actionLabel}
        onPress={state.onPressUpdate}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  cardOuter: {
    width: '100%',
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  card: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 24,
    overflow: 'hidden',
    paddingHorizontal: 24,
    paddingVertical: 26,
    alignItems: 'center',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    gap: 6,
    marginBottom: 14,
  },
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  badgeText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
  },
  cardTitle: {
    fontSize: 18,
    lineHeight: 26,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 8,
  },
  cardSubtitle: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
    marginBottom: 20,
  },
  cardButtonWrap: {
    width: '100%',
  },
  bannerWrap: {
    marginHorizontal: 14,
    marginTop: 6,
    marginBottom: 4,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 14,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  bannerLead: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  bannerTitle: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
})
