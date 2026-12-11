/**
 * 行内公式（W14-04 子项 B 的第 2 条：**不打断行高**，用长按 / 轻点唤出复制）。
 *
 * 为什么不是「小按钮」：行内公式夹在正文中间，插一个按钮会把那一行撑高、把句子切断。
 * 正确做法是把公式本身做成可长按的**行内文本**：
 *   · 外层用 RN 的 `<Text>`（无样式，只负责把子节点保持在同一条行内流里）；
 *   · 内层用原生 `<Text>` 铺 `tokens.type` 的字号行高（正文 16px/28px），**字族取等宽**
 *     —— 因为 RN 侧显示的是原始 TeX，等宽才看得出 `\frac{a}{b}` 的结构；
 *   · `onLongPress` 与 `onPress` 都绑到「复制原始 TeX」——轻点误触的代价很小（只是复制），
 *     而要求用户精确长按才是真正的门槛。
 *
 * 版式对表旧版 `src/components/markdown/markdown.css`：行内公式容器 `.ds-markdown-math`
 * （`:251-261` 的上下文规则）**没有自己的字号 / 底色 / 圆角**，字号与颜色都继承正文
 * （`markdown.css:1-4` `.ds-markdown { font: var(--dsw-font-markdown-base);
 * color: var(--dsw-alias-label-primary) }`）。所以这里不加底色、不加内边距、不改字重 ——
 * 加了就会和旧版的「公式就是正文的一部分」错位。
 *
 * 复制的内容是**原始 TeX**（`$…$` 里那一段），不是渲染后的字符：渲染结果里已经没有 `\frac`，
 * 反推不回去。
 */
import type { ReactNode } from 'react'
import { Text as RNText } from 'react-native'

import { useTokens } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'
import { monoFontFamily } from '../theme/fontFamily.js'

export interface InlineMathTextProps {
  /** 原始 TeX（逐字，不含定界符） */
  readonly tex: string
  /** 点击 / 长按 → 复制 */
  readonly onCopy: () => void
  readonly accessibilityLabel?: string | null
  readonly testID?: string
}

export function InlineMathText(props: InlineMathTextProps): ReactNode {
  const tokens = useTokens()
  return (
    <RNText
      testID={props.testID ?? CHAT_TOOL_IDS.mathInline}
      onPress={props.onCopy}
      onLongPress={props.onCopy}
      suppressHighlighting
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.tex}
    >
      <RNText
        style={{
          // 对应旧版 markdown.css:251-261 + :1-4：行内公式继承正文字号 16px/28px 与 label-primary
          fontSize: tokens.type.body.fontSize,
          lineHeight: tokens.type.body.lineHeight,
          fontFamily: monoFontFamily,
          color: tokens.color.text,
        }}
      >
        {`$${props.tex}$`}
      </RNText>
    </RNText>
  )
}
