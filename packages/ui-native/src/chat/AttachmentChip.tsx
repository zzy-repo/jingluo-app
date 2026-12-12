/**
 * 输入区附件条目（W14-04 子项 D 的第 1、2 条：三态 + 按类型给不同提示）。
 */
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppText, type TextTone } from '../components/Text.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'

export type AttachmentChipPhase = 'parsing' | 'parsed' | 'failed'

export interface AttachmentChipProps {
  readonly name: string
  readonly phase: AttachmentChipPhase
  /** 直接显示的文案（失败时是按类型区分的那一句，不是笼统的「解析失败」） */
  readonly label: string
  readonly tone?: TextTone
  readonly testID?: string
}

const phaseLabelTone = (phase: AttachmentChipPhase, fallback: TextTone): TextTone =>
  phase === 'failed' ? 'danger' : phase === 'parsed' ? 'ok' : fallback

export function AttachmentChip(props: AttachmentChipProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const tone = props.tone ?? phaseLabelTone(props.phase, 'muted')
  return (
    <View
      testID={props.testID ?? CHAT_TOOL_IDS.attachmentChip}
      accessibilityRole="text"
      accessibilityLabel={`${props.name}：${props.label}`}
      style={[
        styles.chip,
        isLiquidGlass
          ? {
              borderColor: isDark ? 'rgba(216, 230, 255, 0.18)' : 'rgba(15, 23, 42, 0.10)',
              borderRadius: 12,
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.068)' : 'rgba(255, 255, 255, 0.76)',
              paddingHorizontal: tokens.space.sm,
              paddingVertical: tokens.space.xs,
              gap: tokens.space.xs,
            }
          : {
              borderColor: tokens.color.border,
              borderRadius: tokens.radius.sm,
              backgroundColor: tokens.color.bgElevated,
              paddingHorizontal: tokens.space.sm,
              paddingVertical: tokens.space.xs,
              gap: tokens.space.xs,
            },
      ]}
    >
      <AppText variant="caption" tone="secondary" numberOfLines={1}>
        {props.name}
      </AppText>
      <AppText variant="caption" tone={tone}>
        {props.label}
      </AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  chip: { borderWidth: StyleSheet.hairlineWidth, flexDirection: 'column', maxWidth: 260 },
})
