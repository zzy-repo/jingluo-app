/**
 * 圆形图标按钮。
 *
 * 真源：`src/components/base/IconButton.module.css`（73 行）+ `IconButton.tsx`（42 行）。
 * 逐属性对表，每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 盒模型与手感（`IconButton.module.css:1-50` `.button`）：
 *   · `display: inline-flex` + `align-items: center` + `justify-content: center`（`:2-4`）
 *     → RN `flexDirection: 'row'` + `alignItems` / `justifyContent`（RN 默认 column）。
 *   · `flex-shrink: 0`（`:5`）→ `flexShrink: 0`（不许被 flex 行压扁，圆形一压就变椭圆）。
 *   · `padding: 0`（`:6`）、`border: none`（`:7`）→ `padding: 0` + `borderWidth: 0`。
 *   · `border-radius: 50%`（`:8`）→ `borderRadius: 直径 / 2`（RN 没有百分比圆角）。
 *   · `background-color: transparent`（`:9`）→ 常态 `'transparent'`。
 *   · `font-size: 16px`（`:11`）：旧版字形尺寸靠它（svg 由图标自带 width/height）。
 *     本组件保留该基档 16px 给「文字字形」子节点（`Modal.tsx` 传的就是 `'✕'` 这种字符）；
 *     svg 图标的尺寸归调用方（`Icon*` 组件的 `size`，旧版约定 xs/m = 16、xl = 20，
 *     见 `IconButton.tsx:7`），组件不替它做缩放。
 *   · `cursor: pointer` / `outline: none`（`:10`、`:15`）在 RN 无对应属性；焦点环走 `boxShadow`。
 *
 * 三档直径（`:52-65`）—— 默认 `xs`（旧版 `IconButton.tsx:12`）：
 *   · `xs` = 28（`:52-55` → `--ds-control-height-xs`，`theme.css:13`）= `tokens.control.height.xs`
 *   · `m`  = 34（`:57-60`，旧版**写死** 34px）
 *   · `xl` = 44（`:62-65` → `--ds-control-height-xl`，`theme.css:9`）= `tokens.control.height.xl`
 *
 * 状态（`:12-49`）：
 *   · `transition: background-color var(--ds-transition-duration) var(--ds-ease-in-out)`
 *     = 200ms + `cubic-bezier(0.4,0,0.2,1)`（`theme.css:24` / `:17`）；
 *     `transform var(--motion-duration-press) var(--motion-ease-ios)` = 110ms +
 *     `cubic-bezier(0.32,0.72,0,1)`（`motion.css:27` / `:15`）。RN 侧为即时切换，
 *     时长/曲线在 `tokens.motion`（`transitionMs`、`easeStandardBezier`、`pressMs`、`easeIosBezier`）。
 *   · `:active:not(:disabled)`（`:17-21`）：底色 `--dsw-alias-interactive-bg-hover`
 *     + `transform: scale(0.92)`。注意缩放是 **0.92**，与 Button 的 0.96 刻意不同。
 *   · `@media (hover: hover) :hover:not(:disabled)`（`:23-27`）：底色同一条 `interactive-bg-hover`。
 *   · `:focus` / `:focus-visible`（`:34-44`）：`box-shadow: 0 0 0 2px var(--dsw-alias-button-primary-fill)`
 *     → 焦点态给 `0 0 0 2px <accent>`。
 *   · `:disabled`（`:46-49`）：`color: var(--dsw-alias-label-caption)` —— 旧版是**改字色**，
 *     不是降不透明度。本组件因此把禁用色真的传到字形上（字符串字形换 Text 色、图标节点克隆时塞 `color`）。
 *
 * 语气色（`:67-73`）：
 *   · `tertiary`（默认，`:67-69`）= `--dsw-alias-label-tertiary`（`theme.css:150`）
 *   · `primary`（`:71-73`）= `--dsw-alias-label-primary`（`theme.css:148`）
 *   · 注意 CSS 里 `:disabled` 的优先级（0,2,0）高于 `.tertiary` / `.primary`（0,1,0），
 *     所以禁用色**盖过** tone —— 这里也一样：`inactive` 时一律用 `labelCaption`。
 *
 * 与旧版的已知差异（不在组件里偷偷抄近路，写清楚移交）：
 *   1. `m` 档直径 34 不是 `--ds-control-height-*` 阶梯里的一档（`control.height.m` = 36，语义是
 *      「控件高度」而非「图标按钮直径」），所以用本组件自己的常量，不借 `control.height`。
 *   2. `hover` 只在指针设备（macOS / Windows / RN-Web）触发（`onHoverIn` / `onHoverOut`）；
 *      触屏没有悬停，按下态已经给了同一档底色，观感不漏。
 *   3. 触摸区：`xs`(28) / `m`(34) 低于 44，用 `hitSlop` 上下补足 —— 视觉可以小，手指点得到的范围不许小。
 */
import { cloneElement, isValidElement, useState, type ReactElement, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text } from 'react-native'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'

export type IconButtonSize = 'xs' | 'm' | 'xl'
export type IconButtonTone = 'tertiary' | 'primary'

export interface IconButtonProps {
  /**
   * 图标内容。两种都支持：
   *   · `react-native-svg` 图标节点（推荐，`@jingluo/ui-native/icons` 的 51 个图标之一）——
   *     组件会把当前色（tone / 禁用色）克隆进去，等价于旧版 svg 的 `currentColor`；
   *   · 字符串字形（`'✕'` 这类字符，旧版 `Modal.tsx` 的用法）—— 按 tone 上色。
   */
  readonly children: ReactNode
  readonly onPress: () => void
  /** 直径档：`xs` = 28 / `m` = 34 / `xl` = 44，默认 `xs`（旧版 `IconButton.tsx:12`） */
  readonly size?: IconButtonSize
  /** 字形色：`tertiary` = 三级文字（默认）/ `primary` = 主文字（`IconButton.module.css:67-73`） */
  readonly tone?: IconButtonTone
  readonly disabled?: boolean
  /** 必填：纯图标按钮没有可见文字，缺了读屏只会念「按钮」 */
  readonly accessibilityLabel: string
  readonly accessibilityHint?: string
  readonly testID?: string
}

/**
 * `m` 档直径 34：旧版写死（`IconButton.module.css:57-60` `.m { width: 34px; height: 34px }`）。
 * `xs` / `xl` 仍走令牌（`--ds-control-height-xs` = 28 `theme.css:13`；`--ds-control-height-xl` = 44 `theme.css:9`）。
 */
const M_DIAMETER = 34

/** `IconButton.module.css:11` `.button { font-size: 16px }` —— 只作用于字符串字形 */
const GLYPH_FONT_SIZE = 16

/** `IconButton.module.css:17-21` `:active { transform: scale(0.92) }`（与 Button 的 0.96 不同） */
const PRESS_SCALE = 0.92

/** `:67-73` tone → 字色；`:46-49` 禁用时被 `labelCaption` 覆盖（CSS 优先级，见文件头） */
const toneColor = (tokens: Tokens, tone: IconButtonTone): string =>
  // `:71-73` `--dsw-alias-label-primary`
  tone === 'primary' ? tokens.color.text : tokens.color.textMuted // `:67-69` `--dsw-alias-label-tertiary`

export function IconButton(props: IconButtonProps) {
  const tokens = useTokens()
  const size = props.size ?? 'xs'
  const tone = props.tone ?? 'tertiary'
  const inactive = props.disabled === true
  // `:52-65` 三档直径；`m` 是旧版写死的 34，其余走 control.height 阶梯
  const diameter = size === 'm' ? M_DIAMETER : tokens.control.height[size]
  // 旧版 Web 无触控区概念：44 与直径的差额上下各补一半
  const touchPadY = Math.max(0, (tokens.control.minTouchTarget - diameter) / 2)
  // `:46-49` `:disabled { color: var(--dsw-alias-label-caption) }` —— 禁用改字色，盖过 tone
  const glyphColor = inactive ? tokens.color.labelCaption : toneColor(tokens, tone)
  // Pressable 的 style 回调只有 pressed；hover / focus 自己记
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  /*
   * 字形上色。旧版图标是 `<svg stroke="currentColor">`，颜色从按钮的 `color` 继承；
   * RN 没有 currentColor 继承，所以这里把解析出来的 `glyphColor` 注进去：
   *   · 字符串 / 数字 → 自己的 <Text>（字号取基档 16，`:11`）；
   *   · 单个合法元素（svg 图标组件）→ cloneElement 塞 `color`，效果等同旧版继承；
   *   · 其它（数组 / Fragment）→ 原样渲染，颜色归调用方。
   */
  const content =
    typeof props.children === 'string' || typeof props.children === 'number' ? (
      <Text style={[styles.glyphText, { color: glyphColor, fontSize: GLYPH_FONT_SIZE, userSelect: 'none' }]}>
        {props.children}
      </Text>
    ) : isValidElement(props.children) ? (
      cloneElement(props.children as ReactElement<{ color?: string }>, { color: glyphColor })
    ) : (
      props.children
    )

  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={inactive}
      hitSlop={{ top: touchPadY, bottom: touchPadY, left: tokens.control.hitSlop, right: tokens.control.hitSlop }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: inactive }}
      style={(state) => {
        const active = state.pressed && !inactive
        return [
          styles.base,
          {
            // `:52-65` 直径（28 / 34 / 44）
            width: diameter,
            height: diameter,
            // `:8` `border-radius: 50%`
            borderRadius: diameter / 2,
            // `:17-21` `:active` 与 `:23-27` `:hover` 都是 `--dsw-alias-interactive-bg-hover`；
            // `:9` 常态 `transparent`
            backgroundColor: active || hovered ? tokens.color.interactiveHover : 'transparent',
            // `:17-21` `transform: scale(0.92)`
            transform: [{ scale: active ? PRESS_SCALE : 1 }],
            // `:34-44` `box-shadow: 0 0 0 2px var(--dsw-alias-button-primary-fill)`
            boxShadow: focused ? `0 0 0 2px ${tokens.uiTheme === 'liquid-glass' ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.36)' : 'rgba(0, 0, 0, 0.24)') : tokens.color.accent}` : undefined,
          },
        ]
      }}
    >
      {content}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `IconButton.module.css:1-9` `.button`（布局 + 盒模型；直径见组件内联样式） */
  base: {
    // `:2-4` display / align-items / justify-content（RN 默认 column，必须显式 row）
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    // `:5` `flex-shrink: 0`
    flexShrink: 0,
    // `:6` `padding: 0`
    padding: 0,
    // `:7` `border: none`
    borderWidth: 0,
  },
  /** 字符串字形的居中（`:2-4` 的水平居中已由父级 justifyContent 承担，这里保证多行也不偏） */
  glyphText: {
    textAlign: 'center',
  },
})
