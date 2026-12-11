/**
 * 小号文字按钮（复制 / 下载 / 开关）—— 聊天富内容里的所有「小入口」共用它。
 *
 * 为什么单独一个组件而不是各处写 `Pressable + AppText`：
 *   1. 触控目标不能小于 `control.minTouchTarget`（iOS 44 / Android 48）。这里用 `hitSlop`
 *      把视觉上的小字撑到合规区域 —— 各写一遍就一定有人漏；
 *   2. `accessibilityState.selected` 是**开关状态对读屏的唯一出口**：行号 / 换行用颜色区分
 *      开与关，读屏用户看不见颜色，只听得到 selected；
 *   3. 按下态用文字色调表达（RN 没有 CSS `:active`），避免点了没反馈。
 */
import type { ReactNode } from 'react'
import { Pressable, StyleSheet } from 'react-native'

import { AppText, type TextTone } from '../components/Text.js'
import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface CopyChipProps {
  readonly label: string
  /** 读屏文案（`null` / 缺省 = 与 label 相同） */
  readonly accessibilityLabel?: string | null
  /** 开关类入口的状态；非开关（复制 / 下载）不传 */
  readonly selected?: boolean
  /** 未选中 / 不可用时的色调；缺省 `secondary` */
  readonly tone?: TextTone
  readonly disabled?: boolean
  readonly onPress: () => void
  readonly testID?: string
}

export function CopyChip(props: CopyChipProps): ReactNode {
  const tokens = useTokens()
  const disabled = props.disabled === true
  const selected = props.selected
  const tone: TextTone = disabled ? 'muted' : selected === false ? 'muted' : (props.tone ?? 'secondary')
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={disabled}
      hitSlop={tokens.control.hitSlop}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={selected === undefined ? { disabled } : { disabled, selected }}
      style={styles.chip}
    >
      {({ pressed }) => (
        <AppText variant="caption" tone={pressed ? 'primary' : tone}>
          {props.label}
        </AppText>
      )}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: { paddingHorizontal: metrics.space.xxs, paddingVertical: 1 },
})
