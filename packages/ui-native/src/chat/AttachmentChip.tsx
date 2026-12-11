/**
 * 输入区附件条目（W14-04 子项 D 的第 1、2 条：三态 + 按类型给不同提示）。
 *
 * 三态：解析中 / 解析完成 / 解析失败。失败**必须按类型**给文案（加密 / 损坏 / 不支持 /
 * 无解析能力 / 超限），文案由 ViewModel 的 `attachmentView()` 算好传进来 ——
 * 组件不认识 `ParserErrorCode`，只认识「一句该显示的话 + 一个色调」。
 * 这样做的原因很直接：文案里带数字（上限多少 MB、已解析多少字），数字只有一处来源。
 *
 * 无能力（PDF 当前构建这一档）**不是**错误弹窗，而是一条常驻说明：用户需要知道
 * 「换个构建能读」，而不是反复重试同一份文件。
 */
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppText, type TextTone } from '../components/Text.js'
import { useTokens } from '../theme/useTokens.js'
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
  const tone = props.tone ?? phaseLabelTone(props.phase, 'muted')
  return (
    <View
      testID={props.testID ?? CHAT_TOOL_IDS.attachmentChip}
      accessibilityRole="text"
      accessibilityLabel={`${props.name}：${props.label}`}
      style={[
        styles.chip,
        {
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
