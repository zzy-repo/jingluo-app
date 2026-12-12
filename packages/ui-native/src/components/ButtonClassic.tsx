/**
 * 按钮。四档语义 + 旧版第四档「危险次按钮」，不提供自由配色 —— 配色走 tokens，
 * 这样深色模式与后续设计 token 迁移只改一处。
 *
 * 真源：`src/components/base/Button.module.css`（128 行）+ `Button.tsx`（30 行）。
 * 下面每个样式块都注明「对应旧版 <文件>:<行号> <选择器>」，逐属性抄，不做近似。
 *
 * 结构与尺寸（`Button.module.css:1-72` `.button` / `.l` / `.m` / `.s` / `.block`）：
 *   · `display: inline-flex` + `align-items: center` + `justify-content: center`（`:2-4`）
 *     → RN `flexDirection: 'row'` + `alignItems` / `justifyContent`（RN 默认 `column`，不写轴就错）。
 *   · `min-width: 72px`（`:6`），`.s` 档收窄到 58px（`:65-68`），其余档沿用 72。
 *   · `padding: 0 14px`（`:7`）→ 上下 0 / 左右 14（= `tokens.space.tight`，`theme.css` 无此令牌，
 *     14 就是旧版字面值）。
 *   · `border-radius: 4096px`（`:8`）= `tokens.radius.pill`。
 *   · `border: 1px solid transparent`（`:9`）→ `borderWidth: 1` + `borderColor: 'transparent'`。
 *     四种 variant 都没覆盖 `border-color`，也就是说旧版**没有任何一档画描边**，这 1px 只撑盒模型。
 *   · `font: inherit` + `font-size: 14px` + `line-height: 22px` + `font-weight: 500`（`:10-13`）
 *     → RN 没有字体继承，由 `<Text>` 显式铺 `tokens.type.ui`（14/22/400）或
 *       `tokens.type.uiStrong`（14/22/500）。
 *   · `white-space: nowrap`（`:15`）→ `<Text numberOfLines={1}>`；
 *     `user-select: none`（`:16`）→ `userSelect: 'none'`；
 *     `cursor: pointer` / `outline: none`（`:14`、`:17`）在 RN 无对应属性（无指针、无默认焦点轮廓），
 *     焦点环改由 `boxShadow` 表达，见下。
 *   · 三档高度：`l` = 40 / `m` = 36 / `s` = 32（`:51-68` → `theme.css:10-12`
 *     `--ds-control-height-l/m/s`）= `tokens.control.height`。默认 `l`（旧版 `Button.tsx:13`）。
 *   · `.m` 额外 `gap: 4px`（`:57`）与 `svg { width/height: 14px }`（`:59-62`）—— 后者是「内嵌图标
 *     固定 14px」，本组件不带图标槽，故只在注释保留。
 *   · `.block { width: 100% }`（`:70-72`）→ `fullWidth` 用 `alignSelf: 'stretch'`（等价于撑满父容器宽度）。
 *
 * 语气色（`Button.module.css:74-128`）：
 *   · `.primary`（`:74-81`）：`color: --dsw-alias-label-primary-foreground`（白）
 *     + `background-color: --dsw-alias-button-primary-fill`（品牌主色）；hover/按下换
 *     `--dsw-alias-button-primary-hover`（主色深一档，不是中性灰）。
 *   · `.outlined`（`:83-94`）= 本组件的 `secondary`：**无可见边** + 底 `--dsw-alias-interactive-bg-hover`
 *     + `font-weight: 400`；hover/按下换 `--dsw-alias-interactive-bg-active`（中性再深一档）。
 *   · `.danger`（`:96-103`）：`color: --dsw-static-neutral-bluish-00`（白字）
 *     + `background-color: --dsw-alias-state-error-primary`（**实心红底**）；hover/按下换
 *     `--dsw-alias-state-error-secondary`。不是「浅红底 + 红边 + 红字」。
 *   · `.dangerOutlined`（`:105-128`）：只有红字 + `transparent` 底 + 400 字重，
 *     hover/按下给 `--dsw-alias-interactive-bg-hover-danger` 一档浅红底做反馈。
 *   · `ghost`：旧版 **没有** `.ghost` 类（`Button.module.css` 只有上面四档）。本档是 RN 侧既有的
 *     「品牌文字按钮」语义，取值按旧版最近的同类写法拼：字色 `--dsw-alias-brand-text`
 *     （`theme.css:132`，旧版文字链接用的就是它）、无底无边、400 字重（同 `.outlined`）、
 *     hover/按下沿用 `.outlined` 的两档中性底（`:88` / `theme.css:140`）。
 *     旧版 `--dsw-alias-button-ghost-active-fill/hover/border`（`theme.css:135-137`）三枚是
 *     **选中态**用的（侧栏导航那类），本组件没有选中态，故不消费。
 *
 * 状态（`:18-48`）：
 *   · `transition: background-color var(--ds-transition-duration) var(--ds-ease-in-out)`
 *     = 200ms + `cubic-bezier(0.4, 0, 0.2, 1)`（`theme.css:24`、`:17`）；
 *     `opacity` 同一条 200ms；
 *     `transform var(--motion-duration-press) var(--motion-ease-ios)` = 110ms +
 *     `cubic-bezier(0.32, 0.72, 0, 1)`（`motion.css:27`、`:15`）。
 *     RN 侧：底色 / 缩放为**即时**切换（无过渡），时长与曲线在 `tokens.motion` 里可取
 *     （`transitionMs` / `easeStandardBezier` / `pressMs` / `easeIosBezier`），如果要接
 *     Reanimated 就按这三个值配 `withTiming`，**不要**另造时长。
 *   · `:active:not(:disabled) { transform: scale(0.96) }`（`:24-26`）—— 只动 transform，底色不变。
 *     RN 的按下态 `state.pressed` 直接对应。移动端 Web 上按下会同时命中上面的 `:hover` 底色，
 *     所以 RN 的按下底色取 hover 那一档（见 `VariantStyle.hoverBackground`）。
 *   · `:focus` / `:focus-visible` 的 `box-shadow: 0 0 0 2px <color>`（`:33-43`、`:117-127`）
 *     → RN 0.76+ 的 `boxShadow` 支持同形字符串，焦点态（`onFocus` / `onBlur`）时给
 *     `0 0 0 2px <焦点色>`；`:focus:not(:focus-visible)` 收环那条对应「失焦时不给环」。
 *     `:focus` 用 `--dsw-alias-button-primary-fill`（`:34`、`:42`），
 *     `.dangerOutlined:focus` 覆盖成 `--dsw-alias-state-error-primary`（`:118`、`:126`）。
 *   · `:disabled { opacity: 0.45 }`（`:45-48`）—— 是**不透明度**，不是换色。
 *
 * 三条硬约定（都是有事故背景的）：
 *   1. `testID` 必填：按钮是最常被 E2E 与读屏点名的元素，缺 ID 就只能靠文案定位，文案一改脚本全断。
 *   2. 触摸区不小于 `tokens.control.minTouchTarget`（44）：旧版 Web 没有这个概念，RN 侧用 `hitSlop`
 *      把视觉高度（40 / 36 / 32）不足 44 的差额上下各补一半，左右沿用 `tokens.control.hitSlop`。
 *   3. `busy` 时按钮 disabled 且 `accessibilityState.busy`，文案换成 busyLabel —— 不做「假成功」。
 */
import { useState } from 'react'
import { Pressable, StyleSheet, Text } from 'react-native'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerOutlined'
export type ButtonSize = 'l' | 'm' | 's'

export interface ButtonProps {
  readonly label: string
  readonly onPress: () => void
  /** 忙碌态文案（例如「备份中…」）；不给就沿用 label */
  readonly busyLabel?: string
  /**
   * 语气档：`primary`（实心主色）/ `secondary`（= 旧版 `.outlined`：无可见边 + 中性浅底）/
   * `ghost`（品牌文字按钮）/ `danger`（实心红底白字）/ `dangerOutlined`（旧版 `.dangerOutlined`：红字无底）。
   * 出处 `Button.module.css:74-128`。
   */
  readonly variant?: ButtonVariant
  /**
   * 视觉高度档：`l` = 40（默认）/ `m` = 36 / `s` = 32。
   * 出处 `Button.module.css:51-68` → `theme.css:10-12`；默认档与旧版组件一致（`Button.tsx:13`）。
   */
  readonly size?: ButtonSize
  readonly disabled?: boolean
  readonly busy?: boolean
  readonly fullWidth?: boolean
  readonly accessibilityHint?: string
  readonly testID: string
}

/** `Button.module.css:6` `min-width: 72px`；`.s` 档 `min-width: 58px`（`:65-68`） */
const MIN_WIDTH: Record<ButtonSize, number> = { l: 72, m: 72, s: 58 }

/**
 * `Button.module.css:57` `.m { gap: 4px }` —— 旧版只有 m 档声明了 gap（图标与文字的间距）。
 * 本组件不带图标槽，gap 实际不起作用，但值照抄，免得以后加图标时又忘了 m 档要 4px。
 */
const SIZE_GAP: Record<ButtonSize, number> = { l: 0, m: 4, s: 0 }

/** `Button.module.css:24-26` `.button:active:not(:disabled) { transform: scale(0.96) }` */
const PRESS_SCALE = 0.96

/** `Button.module.css:45-48` `.button:disabled { opacity: 0.45 }` */
const DISABLED_OPACITY = 0.45

/**
 * 一档语气的全部可变量。逐条对应旧版 CSS，不做「差不多」的合成：
 * 底色 / 字色 / 字重 / 按下（= hover）底色 / 焦点环色。
 */
interface VariantStyle {
  /** 常态 `background-color` */
  readonly background: string
  /** 常态 `color` */
  readonly text: string
  /** 字重：`.button` 基档 500（`:13`）；`.outlined`（`:89`）与 `.dangerOutlined`（`:109`）显式 400 */
  readonly weight: '400' | '500'
  /** `:hover:not(:disabled)` 的 `background-color`（RN 的按下态复用这一档，见文件头「状态」） */
  readonly hoverBackground: string
  /** `:focus` 的 `box-shadow: 0 0 0 2px <color>` 里那个 color */
  readonly focusRing: string
}

const variantStyle = (tokens: Tokens, variant: ButtonVariant): VariantStyle => {
  switch (variant) {
    // `Button.module.css:83-94` `.outlined` —— 本组件的 `secondary`
    case 'secondary':
      return {
        // `:88` `background-color: var(--dsw-alias-interactive-bg-hover)`（theme.css:142）
        background: tokens.color.interactiveHover,
        // `:87` `color: var(--dsw-alias-label-primary)`（theme.css:148 → bluish-1000）
        text: tokens.color.text,
        // `:89` `font-weight: 400`
        weight: '400',
        // `:91-93` `:hover { background-color: var(--dsw-alias-interactive-bg-active) }`（theme.css:140）
        hoverBackground: tokens.color.bgPressed,
        // 未覆盖 :focus → 沿用 `.button:focus` 的 button-primary-fill（`:34`）
        focusRing: tokens.color.accent,
      }
    // 旧版无 `.ghost`：品牌文字按钮（字色 brand-text），无底无边，400 字重
    case 'ghost':
      return {
        background: 'transparent',
        // `--dsw-alias-brand-text`（theme.css:132）
        text: tokens.color.brandText,
        // 同 `.outlined:89`
        weight: '400',
        // 同 `.outlined:91-93`（hover/按下给一档中性底做反馈）
        hoverBackground: tokens.color.bgPressed,
        focusRing: tokens.color.accent,
      }
    // `Button.module.css:96-103` `.danger`
    case 'danger':
      return {
        // `:98` `background-color: var(--dsw-alias-state-error-primary)`（theme.css:157 → red-600）
        background: tokens.color.danger,
        // `:97` `color: var(--dsw-static-neutral-bluish-00)` = 白（theme.css:49）。
        // 与 `tokens.color.onAccent`（label-primary-foreground = bluish-00）同值，
        // 这里按旧版引的是**静态梯级**取 `palette.bluish00`，所以深浅色都恒为白。
        text: tokens.palette.bluish00,
        // 基档 500（`.danger` 未覆盖字重）
        weight: '500',
        // `:100-102` `:hover { background-color: var(--dsw-alias-state-error-secondary) }`
        hoverBackground: tokens.color.errorSecondary,
        focusRing: tokens.color.accent,
      }
    // `Button.module.css:105-128` `.dangerOutlined`
    case 'dangerOutlined':
      return {
        // `:108` `background-color: transparent`
        background: 'transparent',
        // `:106` `color: var(--dsw-alias-state-error-primary)`
        text: tokens.color.danger,
        // `:109` `font-weight: 400`
        weight: '400',
        // `:111-113` `:hover { background-color: var(--dsw-alias-interactive-bg-hover-danger) }`
        // （浅色 theme.css:141 / 暗色 theme.css:194）
        hoverBackground: tokens.color.hoverDanger,
        // `:117-127` `:focus` 覆盖成 `var(--dsw-alias-state-error-primary)`
        focusRing: tokens.color.danger,
      }
    // `Button.module.css:74-81` `.primary`（默认档，`Button.tsx:6`）
    case 'primary':
    default:
      return {
        // `:76` `background-color: var(--dsw-alias-button-primary-fill)`（= brand-primary，theme.css:138）
        background: tokens.color.accent,
        // `:75` `color: var(--dsw-alias-label-primary-foreground)`（= bluish-00 白）
        text: tokens.color.onAccent,
        // `:13` 基档 500
        weight: '500',
        // `:78-80` `:hover { background-color: var(--dsw-alias-button-primary-hover) }`
        // = blue-450（浅色 theme.css:139）/ blue-500（暗色 theme.css:192）
        hoverBackground: tokens.color.primaryHover,
        focusRing: tokens.color.accent,
      }
  }
}

export function ClassicButton(props: ButtonProps) {
  const tokens = useTokens()
  const variant = props.variant ?? 'primary'
  const size = props.size ?? 'l'
  const look = variantStyle(tokens, variant)
  const inactive = props.disabled === true || props.busy === true
  // `Button.module.css:51-68` → theme.css:10-12：40 / 36 / 32
  const height = tokens.control.height[size]
  // 旧版 Web 无触控区概念，RN 侧把 44 与视觉高度的差额上下各补一半（见文件头硬约定 2）
  const touchPadY = Math.max(0, (tokens.control.minTouchTarget - height) / 2)
  const text = props.busy === true ? (props.busyLabel ?? props.label) : props.label
  // `:hover` / `:focus` 在 RN 里要靠事件自己记（Pressable 的 style 回调只有 pressed）
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  // `:10-13` 文字 14px/22px，字重按档取 500 / 400（tokens 里两档都是 14/22，只有字重不同）
  const textType = look.weight === '500' ? tokens.type.uiStrong : tokens.type.ui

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
      accessibilityState={{ disabled: inactive, busy: props.busy === true }}
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={text}
      style={(state) => {
        const active = state.pressed && !inactive
        return [
          styles.base,
          {
            // `:51-68` 三档高度
            height,
            // `:6` / `:65-68` min-width 72 / 58
            minWidth: MIN_WIDTH[size],
            // `:7` `padding: 0 14px` → 上下 0 / 左右 14（tokens.space.tight = 14）
            paddingHorizontal: tokens.space.tight,
            paddingVertical: 0,
            // `:57` `.m { gap: 4px }`（其余档为 0）
            gap: SIZE_GAP[size],
            // `:8` `border-radius: 4096px`
            borderRadius: tokens.radius.pill,
            // `:9` `border: 1px solid transparent` —— 宽度在 styles.base，颜色四档都是 transparent
            borderColor: 'transparent',
            // 底色：按下（移动端等价于命中 :hover）或悬停时取 hover 那一档，否则常态
            backgroundColor: active || hovered ? look.hoverBackground : look.background,
            // `:45-48` `:disabled { opacity: 0.45 }`
            opacity: inactive ? DISABLED_OPACITY : 1,
            // `:24-26` `:active:not(:disabled) { transform: scale(0.96) }`
            transform: [{ scale: active ? PRESS_SCALE : 1 }],
            // `:33-43`（dangerOutlined 为 `:117-127`）`box-shadow: 0 0 0 2px <焦点色>`
            boxShadow: focused ? `0 0 0 2px ${look.focusRing}` : undefined,
          },
          props.fullWidth === true ? styles.fullWidth : null,
        ]
      }}
    >
      <Text
        style={[textType, { color: look.text, userSelect: 'none' }]}
        // `:15` `white-space: nowrap`
        numberOfLines={1}
      >
        {text}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Button.module.css:1-9` `.button`（布局 + 盒模型部分；尺寸档见组件内联样式） */
  base: {
    // `:2-4` display / align-items / justify-content（RN 默认 column，轴向必须显式写 row）
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    // `:9` `border: 1px solid transparent`（只撑盒模型，不画线）
    borderWidth: 1,
    // `:5` `box-sizing: border-box` —— RN 的盒模型恒为 border-box，无需声明（记在这里备查）
  },
  /** `Button.module.css:70-72` `.block { width: 100% }` */
  fullWidth: {
    alignSelf: 'stretch',
  },
})
