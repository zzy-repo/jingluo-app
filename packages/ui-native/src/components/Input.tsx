// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * 单行/多行文本输入。
 *
 * 为什么不用 RN 的 TextInput 直传：三件事每次都有人忘 ——
 *   1. 中文输入法组合态：组合态里按 Enter 只是确认候选词，此时触发「发送」会把半截拼音发出去。
 *      本组件不自己判断（RN 没有组合态 API），而是把 `onKeyPress` / `onSubmitEditing` 原样上抛，
 *      由 ViewModel 按 `composing` 标记守门（见 apps/mobile/.../chatViewModel.ts 的 submit 守卫）。
 *   2. 无障碍：输入框必须有 label 与错误播报，否则读屏只念「文本栏」。
 *   3. 上限：有 maxLength 时必须显示计数器，否则用户不知道为什么打不进去。
 *
 * 视觉形状分两档（`shape`），因为本组件同时被「聊天输入卡」与「普通单行表单」消费，
 * 两者的最小高度与圆角在旧版真源里就是两套值：
 *   · `card` 聊天输入卡：min-height 60（两行高）+ 圆角 24 + **无描边** + `bg-skeleton` 填充
 *       ── `src/components/chatInput/ChatInput.module.css:211-226`（`.textarea, .mirror`）
 *          `:216` `min-height: calc(var(--line-height) * 2 + var(--input-padding-top))`
 *          （`--line-height: 24px` / `--input-padding-top: 12px`，同文件 `:2-3`；24×2+12 = 60 = `tokens.control.inputMinHeight`）
 *          `:218` `padding: var(--input-padding-top) 12px 0 16px`（上 12 / 右 12 / 下 0 / 左 16）
 *          `:249-254` `@media not all and (min-width: 440px)` → min-height `24 × 1.25 + 12 = 42`
 *          `:259` `.mirror { max-height: 336px }` → 输入区高度上限
 *       ── `ChatInput.module.css:11-14`（issue #47「无边设计」）`border-radius: 24px`、
 *          `:14` `background: var(--dsw-alias-bg-skeleton)`、**没有 border**（原来这里抄的 `border: 1px solid` 是改动前的旧值）
 *       ── `ChatInput.module.css:9-10` 字号 16 / 行高 **24**（`--line-height`），不是正文的 28
 *       ── `ChatInput.module.css:20-22` `&:focus-within { background: var(--dsw-alias-interactive-bg-active) }`
 *   · `field` 普通单行输入（登录 / 注册 / 验证码 / 卡密…）：最小高度 36 + 圆角 10
 *       ── 旧版同类单行输入 `src/components/settings/OursServices.module.css:204-214`
 *          `height: 36px`（= `--ds-control-height-m`，`theme.css:11`）/ `border: 1px solid` /
 *          `padding: 0 14px`
 *
 * ⚠️ 回归修复记录（P0）：`tokens.control.inputMinHeight` 是 **60**，它只描述「聊天输入卡的两行高」，
 * 不是通用单行输入的高度。此前这里把它当通用 `minHeight` 用，钱包 / 模型页那种单行输入凭空高 16px。
 * 现在 `card` 才取 60，`field` 取 `tokens.control.height.m`（36）。**单行输入不许再用 60。**
 */
import { presentation } from '@jingluo/design-tokens/presentation'

import { useState } from 'react'
import { StyleSheet, TextInput, useWindowDimensions } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { useUiTheme } from '../theme/useTokens.js'
import { liquidGlassRimStyle } from './GlassSurface.js'
import { AppText } from './Text.js'

/** `card` = 聊天输入卡（24 圆角 / 白底 / 60 两行高）；`field` = 普通单行输入（10 圆角 / 36 高） */
export type InputShape = 'card' | 'field'

export interface InputProps {
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly placeholder?: string
  readonly label: string
  /** 校验失败的文案；给了即进入错误态（红边 + 读屏 assertive） */
  readonly errorText?: string
  readonly maxLength?: number
  readonly multiline?: boolean
  /**
   * 视觉形状；不传时按 `multiline` 推导：多行 = `card`（聊天输入卡），单行 = `field`。
   *
   * 为什么推导而不是固定默认：本仓库当前 7 个 `<Input>` 消费点里，6 个是单行表单
   * （`apps/mobile/src/presentation/accounts/` 下的登录 / 注册 / 验证码 / 改密，共 6 处），
   * 1 个是多行聊天输入（`packages/ui-native/src/chat/Composer.tsx:67` 显式传 `multiline`）。
   * 数量上 `field` 是多数，但聊天输入卡的 24 圆角在旧版里是硬真源、且 Composer 不在本工作包
   * 写域内（改不了它去传 `shape="card"`），所以用 `multiline` 这个既有的显式信号推导，
   * 显式传入的 `shape` 永远优先。将来出现「单行的 24 圆角卡片输入」时显式传 `shape="card"`。
   */
  readonly shape?: InputShape
  readonly editable?: boolean
  readonly autoFocus?: boolean
  readonly returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send' | 'default'
  readonly accessibilityHint?: string
  readonly onKeyPress?: (event: { nativeEvent: { key: string } }) => void
  readonly onSubmitEditing?: () => void
  readonly onFocus?: () => void
  readonly onBlur?: () => void
  readonly testID: string
}

export function Input(props: InputProps) {
  const tokens = useTokens()
  const invalid = props.errorText !== undefined && props.errorText !== ''
  const shape: InputShape = props.shape ?? (props.multiline === true ? 'card' : 'field')
  const isCard = shape === 'card'
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  /** `card` 的焦点态：`ChatInput.module.css:20-22` `&:focus-within` 换底色（不是加描边） */
  const [focused, setFocused] = useState(false)
  const { width: windowWidth } = useWindowDimensions()
  /**
   * `card` 输入区高度三档（旧版 `ChatInput.module.css`）：
   *   · `:216` 宽屏 min-height = 24 × 2 + 12 = 60（= `tokens.control.inputMinHeight`）
   *   · `:249-254` 窄屏 `<440px` min-height = 24 × 1.25 + 12 = 42
   *   · `:259` `.mirror { max-height: 336px }` → 输入区长到 336 就内部滚动
   */
  const cardMinHeight = windowWidth < 440 ? 42 : tokens.control.inputMinHeight
  return (
    <>
      <TextInput
        testID={props.testID}
        value={props.value}
        onChangeText={props.onChangeText}
        onKeyPress={props.onKeyPress}
        onSubmitEditing={props.onSubmitEditing}
        onFocus={() => {
          setFocused(true)
          props.onFocus?.()
        }}
        onBlur={() => {
          setFocused(false)
          props.onBlur?.()
        }}
        placeholder={props.placeholder}
        /* card 的 placeholder 色按旧版聊天输入区真源 `ChatInput.module.css:238-241`
         * `&::placeholder { color: var(--dsw-alias-label-caption) }`（bluish-400 rgb(173,178,184)）；
         * 单行表单（field）没有这条真源可依，保持原有的 textMuted。 */
        placeholderTextColor={isCard ? tokens.color.labelCaption : tokens.color.textMuted}
        /* 旧版 `ChatInput.module.css:236` 聊天输入区 `caret-color: var(--dsw-alias-brand-text)`；
         * RN 的 `cursorColor` 对应 caret-color，只给 card 档，单行表单沿用默认。 */
        cursorColor={isCard ? (isLiquidGlass ? tokens.color.text : tokens.color.brandText) : undefined}
        maxLength={props.maxLength}
        multiline={props.multiline}
        editable={props.editable}
        autoFocus={props.autoFocus}
        returnKeyType={props.returnKeyType}
        scrollEnabled={props.multiline === true}
        accessibilityLabel={props.label}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ disabled: props.editable === false }}
        style={[
          styles.field,
          {
            // card = 60（聊天输入卡两行高，ChatInput.module.css:216；窄屏 42 → :252）；
            // field = 36（单行输入，OursServices.module.css:208 / theme.css:11）—— 不许用 60。
            minHeight: isCard ? cardMinHeight : presentation.fieldHeight,
            /* `:218` `padding: var(--input-padding-top) 12px 0 16px`
             * → 上 12 / 右 12 / 下 0 / 左 16。field 沿用原有的 12/8 均内边距。 */
            paddingTop: isCard ? tokens.space.md : tokens.space.sm,
            paddingRight: tokens.space.md,
            paddingBottom: isCard ? 0 : tokens.space.sm,
            paddingLeft: isCard ? tokens.space.lg : tokens.space.md,
            // card = 24（ChatInput.module.css:11）；field = 10（沿用现状，旧版单行输入没有统一档，见报告）
            borderRadius: isCard ? tokens.radius.card : presentation.fieldRadius,
            /* card 走旧版 issue #47「无边设计」：`ChatInput.module.css:12-14` 只有 `background: var(--dsw-alias-bg-skeleton)`
             * 与圆角，**没有 border** → 无描边 + `inputFill`；field 仍是 `OursServices.module.css:204-214` 的 1px 描边 + 白底。
             * 错误态永远保留描边（红边是把 `borderColor` 染红，边没了就什么都看不见）。 */
            ...(isLiquidGlass && !isCard
              ? liquidGlassRimStyle(isDark, invalid ? 'danger' : 'field', {
                  focused,
                  borderWidth: invalid ? 1 : StyleSheet.hairlineWidth,
                  borderColor: invalid ? tokens.color.danger : undefined,
                })
              : {
                  borderWidth: invalid || !isCard ? 1 : 0,
                  borderColor: invalid ? tokens.color.danger : focused && !isCard ? tokens.color.accent : 'transparent',
                }),
            /* `.wrapper` 底色 `--dsw-alias-bg-skeleton`（`:14`），聚焦换 `--dsw-alias-interactive-bg-active`
             * （`:20-22`）。RN 这里立即切换（组件内不做 Animated 插值，过渡见 ChatComposer 的 0.18s 版） */
            backgroundColor: isCard
              ? focused
                ? tokens.color.bgPressed
                : tokens.color.inputFill
              : !isLiquidGlass
                ? tokens.color.bgSunken
                : focused
                  ? (isDark ? 'rgba(255, 255, 255, 0.098)' : '#ffffff')
                  : (isDark ? 'rgba(255, 255, 255, 0.062)' : 'rgba(0, 0, 0, 0.042)'),
            color: tokens.color.text,
            fontSize: tokens.type.body.fontSize,
            // `:10` 输入区行高 = `--line-height: 24px`（不是正文的 28）；field 沿用正文行高
            lineHeight: isCard ? 24 : tokens.type.body.lineHeight,
            // `:259` 输入区增长上限 336
            maxHeight: isCard ? 336 : 132,
          },
          props.multiline === true ? styles.multiline : null,
        ]}
      />
      {invalid ? (
        <AppText variant="caption" tone="danger" testID={TEST_IDS.common.inputError}>
          {props.errorText ?? ''}
        </AppText>
      ) : null}
      {props.maxLength !== undefined ? (
        <AppText variant="caption" tone="muted" align="left" testID={TEST_IDS.common.inputCounter}>
          {`${props.value.length}/${props.maxLength}`}
        </AppText>
      ) : null}
    </>
  )
}

const styles = StyleSheet.create({
  field: {
    borderWidth: 1,
  },
  // 多行输入顶部对齐；高度上限（card 336 / field 132）在运行时样式里按形状给，见组件内注释
  multiline: {
    textAlignVertical: 'top',
  },
})
