import { useUiTheme } from '../theme/useTokens.js'
import { ClassicToast } from './ToastClassic.js'
/**
 * 轻提示（Toast）。**纯展示**：没有定时器、没有自动消失。
 *
 * 为什么不做自动消失：定时器写在组件里就没法测，也没法在"用户正在读错误原因"时取消 ——
 * 消失时机属于屏幕状态机（ViewModel 给出 `toast: {message, tone, id} | null`，由它决定何时清空，
 * 时长取 tokens.motion.toastVisibleMs）。组件只渲染，出现/消失由 `toast` 是否为 null 决定。
 *
 * 无障碍：容器 `accessibilityLiveRegion='polite'`，tone='danger' 时用 assertive ——
 * 错误必须被读屏念出来，不能只是"变红了一下"。
 *
 * 视觉逐属性对齐旧 Web 版真源 `src/components/base/Toast.module.css`（77 行）：
 *   · 定位 `:1-10`：`position: fixed; top: calc(40px + env(safe-area-inset-top)); right: 0; left: 0;
 *     z-index: 2000; width: fit-content; max-width: min(calc(100vw - 28px), 480px); margin: 0 auto`
 *   · 盒模型 `:11-13`：`padding: 12px 18px; border-radius: 12px;
 *     border: 1px solid var(--dsw-alias-border-inverted)`
 *   · 文字 `:14-19`：`font-size: 14px; line-height: 22px; text-align: center;
 *     word-break: break-word; white-space: pre-wrap; color: var(--dsw-static-neutral-100)`
 *   · 底色 `:20`：`background-color: var(--dsw-alias-toast-bg)` —— **所有语气共用同一条深灰**，
 *     `.error`（`:29-32`）只加了 `display: flex; text-align: left`，红的只有 `.icon` 的 `color`。
 *   · 阴影 `:21-23`：`0 0 4px 2px rgba(0,0,0,.04), 0 4px 16px 0 rgba(0,0,0,.1)`（RN 单层，见 gaps）
 *   · 入场 `:24` + `:72-77`：`animation: enter 0.2s var(--ds-ease-in-out)`，
 *     keyframes `from { opacity: 0; transform: translateY(-8px) }`
 */
import { useEffect } from 'react'
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import { IconToastError16 } from '../icons/index.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { GlassSurface } from './GlassSurface.js'

import { pickTokens } from '../theme/tokens.js'
import { elevationStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export type ToastTone = 'info' | 'success' | 'danger'

export interface ToastProps {
  readonly message: string
  readonly tone?: ToastTone
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly testID?: string
  /**
   * 顶部安全区高度（旧版 `top: calc(40px + env(safe-area-inset-top))`，`Toast.module.css:3`）。
   * RN 侧本包没有 `react-native-safe-area-context` 的依赖/类型映射，取不到 `env()`；
   * 所以**一律由调用方传入** `useScreenInsets().top`（Android 上等于状态栏高度、Web 上等于
   * `env(safe-area-inset-top)`）。这里不再按 `Platform.OS` 兜底 —— 那会把 Web 恒算成 0。
   *
   * 不传的语义是「不知道」而不是「是 0」：此时不叠加 inset（只留 `top: 40`），并在 dev 构建里
   * `console.warn` 一次点名漏传（生产静默）。这条是为了让漏传能被发现，而不是静默压到状态栏下。
   */
  readonly topInset?: number
}

/** `Toast.module.css:3` `top: calc(40px + env(safe-area-inset-top))` 的固定 40px 部分 */
const TOAST_TOP = 40
/** `Toast.module.css:6` `z-index: 2000` */
const TOAST_Z_INDEX = 2000
/** `Toast.module.css:9` `max-width: min(calc(100vw - 28px), 480px)` */
const TOAST_VIEWPORT_GUTTER = 28
const TOAST_MAX_WIDTH = 480
/** `Toast.module.css:39` `.icon { margin-right: 7px }` */
const ICON_MARGIN_RIGHT = 7
/** `Toast.module.css:41` `.icon { margin-top: 3px }` —— 与首行文字居中：(22 - 16) / 2 */
const ICON_MARGIN_TOP = 3
/** `Toast.module.css:58` `.action { margin-left: 8px }` */
const ACTION_MARGIN_LEFT = 8

/**
 * 漏传 `topInset` 的提醒（dev 构建一次，生产静默）。
 *
 * 为什么要吵这一声：`topInset` 是**宿主能力**（`env(safe-area-inset-top)` / 状态栏高度），
 * 本包取不到，只能由调用方注入。缺省值如果写成 `?? 0`，「调用方漏传」和「宿主 inset 真的是 0」
 * 就长得一模一样 —— 界面只是被状态栏压住一点，没人会去查。所以缺省**不叠 inset**，
 * 同时在 dev 里点名一次，让漏传在开发阶段就暴露，而不是等到真机上肉眼找。
 */
let missingTopInsetWarned = false
const warnMissingTopInset = (component: string): void => {
  if (missingTopInsetWarned) {
    return
  }
  if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') {
    return
  }
  missingTopInsetWarned = true
  console.warn(
    `[@jingluo/ui-native] ${component} 未收到 topInset：请由调用方传 useScreenInsets().top（或宿主同源的顶部安全区）。` +
      '为避免静默退化为 0，当前**不叠加**顶部 inset，组件会贴到屏幕顶端。',
  )
}

export function Toast(props: ToastProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassToast {...props} /> : <ClassicToast {...props} />
}

function LiquidGlassToast(props: ToastProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  const tone = props.tone ?? 'info'
  const isDanger = tone === 'danger'
  const { width: windowWidth } = useWindowDimensions()
  const showAction = props.actionLabel !== undefined && props.onAction !== undefined
  const topInset = props.topInset
  useEffect(() => {
    if (topInset === undefined) {
      warnMissingTopInset('Toast')
    }
  }, [topInset])

  // 入场：Liquid Glass Toast 弹簧缩放（0.8 → 1）+ 淡入上滑，减弱动态时直接落终态
  const opacity = useSharedValue(reducedMotion ? 1 : 0)
  const translateY = useSharedValue(reducedMotion ? 0 : -8)
  const scale = useSharedValue(reducedMotion ? 1 : tokens.motion.toastEnterScale)
  const easeStandard = tokens.motion.easeStandardBezier
  const enterMs = tokens.motion.transitionMs

  useEffect(() => {
    if (reducedMotion) {
      opacity.value = 1
      translateY.value = 0
      scale.value = 1
      return
    }
    opacity.value = 0
    translateY.value = -8
    scale.value = tokens.motion.toastEnterScale
    const timingCfg = {
      duration: enterMs,
      easing: Easing.bezier(easeStandard[0], easeStandard[1], easeStandard[2], easeStandard[3]),
    }
    opacity.value = withTiming(1, timingCfg)
    translateY.value = withTiming(0, timingCfg)
    scale.value = withSpring(1, tokens.motion.springToast)
  }, [opacity, translateY, scale, enterMs, easeStandard, props.message, reducedMotion, tokens.motion.springToast, tokens.motion.toastEnterScale])

  const toastAnimatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }, { scale: scale.value }],
  }))

  return (
    <View
      style={[
        styles.anchor,
        { top: topInset === undefined ? TOAST_TOP : TOAST_TOP + topInset, zIndex: TOAST_Z_INDEX },
      ]}
      pointerEvents="box-none"
    >
      <Reanimated.View
        testID={props.testID ?? TEST_IDS.common.toast}
        role="status"
        accessibilityLiveRegion={isDanger ? 'assertive' : 'polite'}
        pointerEvents="box-none"
        style={[
          {
            maxWidth: Math.min(windowWidth - TOAST_VIEWPORT_GUTTER, TOAST_MAX_WIDTH),
            borderRadius: tokens.glass.radius.toast,
            ...elevationStyle({
              color: tokens.shadow.popover.shadowColor,
              offsetHeight: 4,
              radius: 8,
              opacity: 0.1,
              elevation: 0,
            }),
          },
          toastAnimatedStyle,
        ]}
      >
        <GlassSurface
          variant="toast"
          material="regular"
          surfaceScope="same-window"
          radius={tokens.glass.radius.toast}
          pointerEvents="box-none"
          style={[
            styles.toast,
            {
              paddingVertical: tokens.space.md,
              paddingHorizontal: tokens.space.snug,
            },
          ]}
        >
          {isDanger ? (
            <View style={styles.icon}>
              <IconToastError16 size={16} color={tokens.color.danger} />
            </View>
          ) : null}
          <Text
            style={[
              styles.message,
              { color: tokens.color.toastText, textAlign: isDanger ? 'left' : 'center' },
            ]}
            selectable
          >
            {props.message}
          </Text>
          {showAction ? (
            <Pressable
              testID={TEST_IDS.common.toastAction}
              accessibilityRole="button"
              style={{ marginLeft: ACTION_MARGIN_LEFT }}
              onPress={props.onAction ?? (() => undefined)}
            >
              <Text style={[styles.action, { color: tokens.palette.blue400 }]}>{props.actionLabel ?? ''}</Text>
            </Pressable>
          ) : null}
        </GlassSurface>
      </Reanimated.View>
    </View>
  )
}

const styles = StyleSheet.create({
  // `Toast.module.css:1-6`：position fixed / right 0 / left 0 / z-index 2000（top 与 zIndex 是方案值）
  anchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  // `Toast.module.css:7-8` `box-sizing: border-box; width: fit-content`（RN 默认 border-box，
  // 宽度由内容撑开 —— 外层 alignItems center 已给到 shrink-to-fit）。
  // `:29-32` `.error { display: flex }`：整条改成横向排列；旧版**没有** align-items，
  // 所以图标是靠 `margin-top: 3px` 与首行对齐，这里同样不设 alignItems。
  toast: {
    flexDirection: 'row',
  },
  // `Toast.module.css:34-38` `.icon`：display flex / flex-shrink 0 / width 16 / height 16
  icon: {
    width: 16,
    height: 16,
    flexShrink: 0,
    marginRight: ICON_MARGIN_RIGHT,
    marginTop: ICON_MARGIN_TOP,
  },
  // `.toast` 的文字属性（`:14-15`）：font-size 14px / line-height 22px；`word-break: break-word`
  // 在 RN 里是默认的折行行为；`white-space: pre-wrap` 无法表达（见 gaps）。
  message: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    flexShrink: 1,
  },
  // `.action`（`:56-62`）：`font: inherit` → 14px/22px
  action: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
  },
})
