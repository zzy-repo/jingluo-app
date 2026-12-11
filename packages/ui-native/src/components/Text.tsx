/**
 * 唯一的文本组件。为什么不让各处直接用 RN 的 `<Text>`：RN 里字号/行高/颜色必须显式给，
 * 一旦有人漏写 `lineHeight`，中文段落在 Android 上就会挤在一起，而"漏写"在 review 里看不出来。
 * 这里把 5 档语义字号（caption/body/bodyStrong/title/mono）与 7 档色调收成枚举，
 * 组件只接受枚举，不再接受裸样式 —— 漏不掉，也不可能出现"第 6 种字号"。
 *
 * 无障碍：`accessibilityRole='header'` 只在标题档由调用方显式打开（读屏跳标题才有效），
 * 不按 variant 自动推断 —— title 也常用于按钮标签。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText } from 'react-native'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { monoFontFamily } from '../theme/fontFamily.js'

export type TextVariant = 'caption' | 'body' | 'bodyStrong' | 'title' | 'mono'
export type TextTone = 'primary' | 'secondary' | 'muted' | 'danger' | 'warning' | 'ok' | 'onAccent'

export interface AppTextProps {
  readonly children: ReactNode
  readonly variant?: TextVariant
  readonly tone?: TextTone
  readonly numberOfLines?: number
  /** 长按可选：正文与错误详情必须可复制（诊断信息的价值就在这里） */
  readonly selectable?: boolean
  readonly align?: 'left' | 'center'
  readonly accessibilityRole?: 'text' | 'header'
  readonly accessibilityLabel?: string
  readonly testID?: string
}

const toneColor = (tokens: Tokens, tone: TextTone): string => {
  switch (tone) {
    case 'secondary':
      return tokens.color.textSecondary
    case 'muted':
      return tokens.color.textMuted
    case 'danger':
      return tokens.color.danger
    case 'warning':
      return tokens.color.warning
    case 'ok':
      return tokens.color.ok
    case 'onAccent':
      return tokens.color.onAccent
    case 'primary':
    default:
      return tokens.color.text
  }
}

export function AppText(props: AppTextProps) {
  const tokens = useTokens()
  const variant = props.variant ?? 'body'
  const type = tokens.type[variant]
  const isMono = variant === 'mono'
  return (
    <RNText
      style={[
        type,
        isMono ? { fontFamily: monoFontFamily } : null,
        { color: toneColor(tokens, props.tone ?? 'primary') },
        props.align === 'center' ? styles.center : null,
      ]}
      numberOfLines={props.numberOfLines}
      selectable={props.selectable}
      accessibilityRole={props.accessibilityRole}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
    >
      {props.children}
    </RNText>
  )
}

const styles = StyleSheet.create({
  center: { textAlign: 'center' },
})
