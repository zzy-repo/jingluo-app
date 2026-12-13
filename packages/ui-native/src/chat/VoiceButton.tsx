/**
 * 语音输入按钮（三态）。真源：旧版 `src/components/chatInput/VoiceButton.tsx`(78) +
 * `VoiceButton.module.css`(186)，逐属性对表；每个样式块上方写「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 三态语义照抄旧版 `VoiceButton.tsx:58-73`：
 *   1. `idle` —— 透明 34×34 圆钮 + 描边麦克风（`IconMicOutline16`），`color: label-primary`；
 *   2. `recording` —— `.active` 26×26 内两层同心圆：`.halo` 整圆 品牌色 `opacity .2`（先展开再按
 *      1.8s 呼吸）+ `.core` `inset 2px` 品牌色 `opacity .75`；`.outline` 描边图标 0.12s 淡出、
 *      `.glyph` 实心图标 0.1s 淡入（反白 `bluish-00`）；按钮左侧另有「录音中 Ns」12px 读秒
 *      （窄屏 `<768` 整块不展示，`VoiceButton.module.css:13-17`）；
 *   3. `transcribing` —— 14px 环形 spinner（1.5px 边框，底部 `border-l2`、顶部 `label-tertiary`，
 *      0.8s 线性无限旋转）。
 *
 * 动画时长/缓动逐条搬自旧版 `@keyframes`（`VoiceButton.module.css:111-186`）：它们是该组件 CSS 里
 * 写死的值、旧版**没有**对应的令牌，所以落成本文件的常量并标行号（与 `tokens.ts` 的取值口径一致：
 * 有令牌用令牌，没令牌就地写死并注明出处）。
 *
 * ── RN 无法表达（没有假装做了，见 gaps） ─────────────────────────────────────────
 *   · `:focus` / `:focus-visible` 的 `box-shadow: 0 0 0 2px`（`VoiceButton.module.css:50-60`）：
 *     RN 的阴影没有 spread，`shadowRadius` 只能做模糊投影；触摸端也没有键盘焦点环这回事，
 *     所以整段不复刻（真机用读屏的「按钮」角色替代）。
 *   · `@media (hover: hover)`（`:39-43`）的 hover 底色：RN 无 hover，映射成按压态。
 *   · `cursor: pointer / not-allowed`（`:31` / `:65`）：RN 无光标。
 *   · Tooltip（旧版包了一层 `base/Tooltip`）：RN 侧改用 `accessibilityHint`，不复制悬浮气泡。
 */
import type { ReactElement } from 'react'
import { useEffect } from 'react'
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'

import { IconMicFill16, IconMicOutline16 } from '../icons/index.js'
import { liquidGlassRimStyle, useGlassControlSheen } from '../components/GlassSurface.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

/** 旧版 `chatInput/useVoiceInput.ts` 的三态；值不变，只在 RN 侧当类型用 */
export type VoiceInputStatus = 'idle' | 'recording' | 'transcribing'

export interface VoiceButtonProps {
  readonly status: VoiceInputStatus
  /** 非安全上下文中按钮置灰（旧版 `VoiceButton.tsx:21` `disabled`，tooltip 提示录音需要 HTTPS） */
  readonly disabled?: boolean
  /** 本次录音已录秒数，录音中显示在按钮左侧（旧版 `VoiceButton.tsx:24` `seconds`） */
  readonly seconds: number
  readonly onPress: () => void
  /** 无障碍名称（旧版按状态取 `voiceInput` / `voiceInputStop` / `voiceInputCancel` /
   *  `voiceInputRequiresHttps` 四档文案，由调用方给出） */
  readonly accessibilityLabel: string
  /** 禁用原因（旧版靠 Tooltip 说，RN 侧给读屏） */
  readonly accessibilityHint?: string
  /** 「录音中 Ns」已格式化文案（旧版 i18n key `voiceInputTimer`）；不给就回落 `录音中 ${seconds}s` */
  readonly timerLabel?: string
  /**
   * **RN 侧扩展**：禁用态被按下时回调。旧版禁用时靠 hover 出 Tooltip 说明原因，RN 没有 hover，
   * 若把点击一起吞掉用户就得不到任何解释 —— 所以禁用态不触发录音，但仍把「为什么」说出去。
   */
  readonly onDisabledPress?: () => void
  readonly testID?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * 旧版写死的数值（逐个标出处；有令牌的走 `useTokens()`）
 * ══════════════════════════════════════════════════════════════════════════ */

/** `VoiceButton.module.css:24-25` `.button { width: 34px; height: 34px }` */
const BUTTON_SIZE = 34
/** `VoiceButton.module.css:28` `border-radius: 50%` */
const BUTTON_RADIUS = BUTTON_SIZE / 2
/** `VoiceButton.module.css:73-74` `.active { width: 26px; height: 26px }` */
const ACTIVE_SIZE = 26
/** `VoiceButton.module.css:80/91` `.halo` / `.core` 的整圆半径（26 / 2 = 13、24 / 2 = 12） */
const HALO_RADIUS = ACTIVE_SIZE / 2
/** `VoiceButton.module.css:90` `.core { inset: 2px }` */
const CORE_INSET = 2
const CORE_RADIUS = HALO_RADIUS - CORE_INSET
/** `VoiceButton.module.css:82` `.halo { opacity: 0.2 }` */
const HALO_OPACITY = 0.2
/** `VoiceButton.module.css:93` `.core { opacity: 0.75 }` */
const CORE_OPACITY = 0.75
/** `VoiceButton.module.css:84` `haloEnter 0.15s ease-out both` 的起始缩放（`:112-116` `scale(0.6)`） */
const ENTER_FROM_SCALE = 0.6
const HALO_ENTER_MS = 150
/** `VoiceButton.module.css:85` `haloBreath 1.8s ease-in-out 0.15s infinite`（`:128-130` 峰值 `scale: 1.1`） */
const HALO_BREATH_MS = 1800
const HALO_BREATH_DELAY_MS = 150
const HALO_BREATH_SCALE = 1.1
/** `VoiceButton.module.css:94` `coreEnter 0.2s ease-out 0.14s both` */
const CORE_ENTER_MS = 200
const CORE_DELAY_MS = 140
/** `VoiceButton.module.css:101` `fadeOut 0.12s ease-out 0.14s both` */
const OUTLINE_FADE_MS = 120
const OUTLINE_DELAY_MS = 140
/** `VoiceButton.module.css:108` `fadeIn 0.1s ease-out 0.26s both` */
const GLYPH_FADE_MS = 100
const GLYPH_DELAY_MS = 260
/** `VoiceButton.module.css:173-177` `.loading { width/height: 14px; border: 1.5px solid }` */
const SPINNER_SIZE = 14
const SPINNER_BORDER_WIDTH = 1.5
/** `VoiceButton.module.css:179` `spin 0.8s linear infinite` */
const SPIN_MS = 800
/** `VoiceButton.module.css:2-3` `.timer { font-size: 12px; line-height: 17px }`（12 取 `tokens.type.micro`，
 *  行高 17 是组件写死的值，没有对应令牌） */
const TIMER_LINE_HEIGHT = 17
/** `VoiceButton.module.css:13` `@media not all and (min-width: 768px)` —— 窄屏不展示读秒 */
const TIMER_VISIBLE_MIN_WIDTH = 768

/** CSS `ease-out` = `cubic-bezier(0, 0, 0.58, 1)`（`@keyframes` 里三处 `ease-out` 共用） */
const EASE_OUT = Easing.bezier(0, 0, 0.58, 1)
/** CSS `ease-in-out` = `cubic-bezier(0.42, 0, 0.58, 1)`（`haloBreath` 用） */
const EASE_IN_OUT = Easing.bezier(0.42, 0, 0.58, 1)

/**
 * 录音态指示器：`.active`（`VoiceButton.module.css:68-75`）里叠的四层。
 *
 * 独立成组件是为了让动画 hook 只在「真的在录音」时才挂载 —— 旧版也是整支 JSX 条件切换
 * （`VoiceButton.tsx:58-68`），非录音态不该留着四个空跑的动画节点。
 */
function RecordingIndicator(): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const activeColor = isLiquidGlass ? tokens.color.text : tokens.color.accent
  const glyphColor = isLiquidGlass ? tokens.color.bg : tokens.color.onAccent
  const reducedMotion = useReducedMotion()
  const haloScale = useSharedValue(ENTER_FROM_SCALE)
  const haloOpacity = useSharedValue(0)
  const coreScale = useSharedValue(ENTER_FROM_SCALE)
  const coreOpacity = useSharedValue(0)
  const outlineOpacity = useSharedValue(1)
  const glyphOpacity = useSharedValue(0)

  useEffect(() => {
    if (reducedMotion) {
      /**
       * `VoiceButton.module.css:156-170` `@media (prefers-reduced-motion: reduce)`：
       * `.halo / .core / .glyph { animation: none }` + `.halo { scale: none }`，
       * 即各自停在静态终值；`.outline` 是 `display: none`（渲染分支里整块不挂）。
       */
      haloScale.value = 1
      haloOpacity.value = HALO_OPACITY
      coreScale.value = 1
      coreOpacity.value = CORE_OPACITY
      glyphOpacity.value = 1
      return
    }
    // `.halo`：haloEnter（0.15s）→ 延迟 0.15s 后 haloBreath 1.8s 无限（半个周期 0.9s 到峰值）
    haloOpacity.value = withTiming(HALO_OPACITY, { duration: HALO_ENTER_MS, easing: EASE_OUT })
    haloScale.value = withSequence(
      withTiming(1, { duration: HALO_ENTER_MS, easing: EASE_OUT }),
      withDelay(
        HALO_BREATH_DELAY_MS,
        withRepeat(
          withSequence(
            withTiming(HALO_BREATH_SCALE, { duration: HALO_BREATH_MS / 2, easing: EASE_IN_OUT }),
            withTiming(1, { duration: HALO_BREATH_MS / 2, easing: EASE_IN_OUT }),
          ),
          -1,
        ),
      ),
    )
    // `.core`：延迟 0.14s 后 0.2s 展开到 scale(1) / opacity .75
    coreScale.value = withDelay(CORE_DELAY_MS, withTiming(1, { duration: CORE_ENTER_MS, easing: EASE_OUT }))
    coreOpacity.value = withDelay(
      CORE_DELAY_MS,
      withTiming(CORE_OPACITY, { duration: CORE_ENTER_MS, easing: EASE_OUT }),
    )
    // `.outline`：延迟 0.14s 后 0.12s 淡出
    outlineOpacity.value = withDelay(
      OUTLINE_DELAY_MS,
      withTiming(0, { duration: OUTLINE_FADE_MS, easing: EASE_OUT }),
    )
    // `.glyph`：`both` 填充 → 延迟期间就是 `from { opacity: 0 }`，0.26s 后 0.1s 淡入
    glyphOpacity.value = withDelay(
      GLYPH_DELAY_MS,
      withTiming(1, { duration: GLYPH_FADE_MS, easing: EASE_OUT }),
    )
    return () => {
      // 无限 repeat 必须显式取消：否则卸载后 UI 线程还在跑呼吸动画
      cancelAnimation(haloScale)
      cancelAnimation(haloOpacity)
      cancelAnimation(coreScale)
      cancelAnimation(coreOpacity)
      cancelAnimation(outlineOpacity)
      cancelAnimation(glyphOpacity)
    }
  }, [coreOpacity, coreScale, glyphOpacity, haloOpacity, haloScale, outlineOpacity, reducedMotion])

  const haloStyle = useAnimatedStyle(() => ({
    opacity: haloOpacity.value,
    transform: [{ scale: haloScale.value }],
  }))
  const coreStyle = useAnimatedStyle(() => ({
    opacity: coreOpacity.value,
    transform: [{ scale: coreScale.value }],
  }))
  const outlineStyle = useAnimatedStyle(() => ({ opacity: outlineOpacity.value }))
  const glyphStyle = useAnimatedStyle(() => ({ opacity: glyphOpacity.value }))

  return (
    /* `.active`（`VoiceButton.module.css:68-75`）：26×26 相对定位、内容居中 */
    <View style={styles.active}>
      {/* `.halo`（`:77-86`）：`inset: 0` 整圆、品牌色、opacity .2 + 呼吸 */}
      <Animated.View
        style={[styles.halo, { backgroundColor: activeColor, borderRadius: HALO_RADIUS }, haloStyle]}
      />
      {/* `.core`（`:88-95`）：`inset: 2px` 整圆、品牌色、opacity .75 */}
      <Animated.View
        style={[styles.core, { backgroundColor: activeColor, borderRadius: CORE_RADIUS }, coreStyle]}
      />
      {/* `.outline`（`:97-102`）：品牌色描边麦克风，0.14s 后淡出（减弱动效时整块不挂，同 `:163-165`） */}
      {reducedMotion ? null : (
        <Animated.View style={[styles.outline, outlineStyle]}>
          <IconMicOutline16 size={16} color={activeColor} />
        </Animated.View>
      )}
      {/* `.glyph`（`:104-109`）：反白实心麦克风（`--dsw-static-neutral-bluish-00` = `color.onAccent`） */}
      <Animated.View style={[styles.glyph, glyphStyle]}>
        <IconMicFill16 size={16} color={glyphColor} />
      </Animated.View>
    </View>
  )
}

/** 转写中的环形 spinner：`.loading`（`VoiceButton.module.css:172-180`） */
function TranscribingSpinner(): ReactElement {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  const angle = useSharedValue(0)

  useEffect(() => {
    if (reducedMotion) {
      angle.value = 0
      return
    }
    angle.value = withRepeat(withTiming(360, { duration: SPIN_MS, easing: Easing.linear }), -1)
    return () => cancelAnimation(angle)
  }, [angle, reducedMotion])

  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${angle.value}deg` }] }))

  return (
    <Animated.View
      style={[
        styles.spinner,
        {
          // `:177` `border: 1.5px solid var(--dsw-alias-border-l2)`
          borderColor: tokens.color.border,
          // `:178` `border-top-color: var(--dsw-alias-label-tertiary)`
          borderTopColor: tokens.color.textMuted,
        },
        spin,
      ]}
    />
  )
}

export function VoiceButton(props: VoiceButtonProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const orbSheen = useGlassControlSheen(isDark, props.status === 'recording' ? 'tinted' : 'clear')
  const { width } = useWindowDimensions()
  const recording = props.status === 'recording'
  const disabled = props.disabled === true
  /** `VoiceButton.module.css:13-17`：`<768` 时 `.timer { display: none }` */
  const showTimer = recording && width >= TIMER_VISIBLE_MIN_WIDTH
  const timerText = props.timerLabel ?? `录音中 ${props.seconds}s`

  return (
    /* 旧版 `.timer` 与按钮是**兄弟节点**，两者间距来自父层 `.right { gap: 4px }`
       （`ChatInput.module.css:353-359`）；这里把这一对包成一行并沿用同一个 4px gap。 */
    <View style={[styles.row, { gap: tokens.space.xs }]}>
      {/* `.timer`（`VoiceButton.module.css:1-10`）：12px/17px、`color: label-caption`、
          `font-variant-numeric: tabular-nums`、`white-space: nowrap` */}
      {showTimer ? (
        <Text
          style={[
            styles.timer,
            {
              fontSize: tokens.type.micro.fontSize,
              lineHeight: TIMER_LINE_HEIGHT,
              color: tokens.color.labelCaption,
              fontVariant: ['tabular-nums'],
            },
          ]}
        >
          {timerText}
        </Text>
      ) : null}
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ selected: recording, disabled }}
        onPress={() => {
          // 旧版 `VoiceButton.tsx:52-56`：禁用时不触发 onClick
          if (disabled) {
            props.onDisabledPress?.()
            return
          }
          props.onPress()
        }}
        style={({ pressed }) => [
          /* `.button`（`VoiceButton.module.css:19-33`）：34×34、圆角 50%、`border: none`、
             `background-color: transparent`、`padding: 0`、`flex-shrink: 0` */
          styles.button,
          isLiquidGlass
            ? [
                {
                  width: width < 400 ? 34 : 38,
                  height: width < 400 ? 34 : 38,
                  borderRadius: width < 400 ? 17 : 19,
                  overflow: 'hidden' as const,
                  backgroundColor: recording || (pressed && !disabled)
                    ? (isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.088)')
                    : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
                },
                liquidGlassRimStyle(isDark, recording ? 'active' : 'control'),
              ]
            : {
                // `:35-37` `&:active:not(.recording):not(.disabled) { background-color: interactive-bg-hover }`
                backgroundColor: pressed && !recording && !disabled ? tokens.color.interactiveHover : 'transparent',
              },
        ]}
      >
        {isLiquidGlass ? orbSheen : null}
        {recording ? (
          <RecordingIndicator />
        ) : props.status === 'transcribing' ? (
          <TranscribingSpinner />
        ) : (
          <IconMicOutline16 size={16} color={disabled ? tokens.color.labelCaption : tokens.color.text} />
        )}
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `.timer` 与按钮的兄弟关系 + 父层 `.right` 的 `gap: 4px`（`ChatInput.module.css:355`）
  row: { flexDirection: 'row', alignItems: 'center' },
  // 对应旧版 `VoiceButton.module.css:1-10` `.timer`：只在横排里占位，不换行（`white-space: nowrap`）
  timer: { flexShrink: 0 },
  // 对应旧版 `VoiceButton.module.css:19-33` `.button`：34×34 / 圆角 50% / 透明底 / 内容居中
  button: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    borderRadius: BUTTON_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  // 对应旧版 `VoiceButton.module.css:68-75` `.active`：26×26 容器、四层叠加、内容居中
  active: {
    width: ACTIVE_SIZE,
    height: ACTIVE_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 `VoiceButton.module.css:77-80` `.halo` 的 `position: absolute; inset: 0`
  halo: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  // 对应旧版 `VoiceButton.module.css:88-91` `.core` 的 `position: absolute; inset: 2px`
  core: { position: 'absolute', top: CORE_INSET, right: CORE_INSET, bottom: CORE_INSET, left: CORE_INSET },
  // 对应旧版 `VoiceButton.module.css:97-100` `.outline`：绝对定位、内容居中（Yoga 无 inset 时
  // 按父层 align/justify 居中，等价于 CSS 静态位置居中的那颗图标）
  outline: { position: 'absolute', alignItems: 'center', justifyContent: 'center' },
  // 对应旧版 `VoiceButton.module.css:104-106` `.glyph`：`position: relative`（RN 里默认即相对，
  // 且它要压在 halo/core 之上，所以保持普通子节点顺序）
  glyph: { alignItems: 'center', justifyContent: 'center' },
  // 对应旧版 `VoiceButton.module.css:172-180` `.loading`：14×14 圆环、1.5px 边框
  spinner: {
    width: SPINNER_SIZE,
    height: SPINNER_SIZE,
    borderRadius: SPINNER_SIZE / 2,
    borderWidth: SPINNER_BORDER_WIDTH,
  },
})
