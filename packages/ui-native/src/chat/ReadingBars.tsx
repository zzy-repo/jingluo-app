/**
 * 朗读按钮 loading / playing 两态的动画竖条 —— 逐属性复刻旧版
 * `src/components/messages/ReadingBars.tsx`(113 行) + `ReadingBars.module.css`(330 行)。
 *
 * 几何（`ReadingBars.tsx:17-24`）：16×16 视口里四根条，`x = 1 / 5 / 9 / 13`、条宽 2、
 * 圆角 1（`rx={1}`，条宽一半 → 胶囊端头），相邻条间距 2，左右各留 1 居中。
 * 换算到 RN 就是「16 高的一行，左右内边距 1，`gap: 2`，四根 2 宽的条」，不用 SVG 也逐像素同形。
 *
 * 两态：
 *   · `loading`：四根等高 4 的条，底色 `--dsw-static-neutral-300`（`ReadingBars.module.css:5-7`），
 *     暗色覆盖成 `--dsw-static-neutral-550`（`:9-13`）；其上各盖一层黑色扫光，`fill-opacity`
 *     按四条各自的**高斯 keyframes** 循环（`:15-305`，`1.5s linear infinite`）——
 *     相当于一道光从左往右扫过四根条。
 *   · `playing`：底色 `--dsw-alias-brand-primary`（`:307-313`），高度在 14 ↔ 4 之间来回，
 *     相邻条相位滞后 0.4s（`ReadingBars.tsx:20-21` `begin: 0 / -1.2 / -0.8 / -0.4s`），
 *     每半程走 `cubic-bezier(0.42, 0, 0.58, 1)`（`:27` `EASE_IN_OUT`），一个来回 1.6s
 *     （`:66` `dur="1.6s"`）；切到 playing 时整组还有一次 `tts-settle` 入场
 *     （`:307-323`，`0.15s cubic-bezier(0.22,1,0.36,1)`，`scaleY 0.2857 → 1`，即 4/14 → 1）。
 *
 * 旧版用 SMIL 同时改 `rect` 的 `height` 与 `y` 保证竖向恒居中；RN 里高度变化由布局自己保持居中
 * （`alignItems: 'center'`），不需要再算 `y`，视觉等价。
 * `prefers-reduced-motion: reduce`（`:325-330`）→ 停掉扫光与入场动画，playing 显示静态帧
 * `[7, 14, 4, 10]`（`ReadingBars.tsx:23-24`）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from 'react-native'

import { useTokens } from '../theme/useTokens.js'

/** 旧版 SVG 视口边长（`ReadingBars.tsx:46-49` `width/height="16"`）：也就是容器高度 */
const VIEWPORT_SIZE = 16
/** 条宽（`ReadingBars.tsx:56` `width={2}`） */
const BAR_WIDTH = 2
/** 条间距：相邻 `x` 相差 4、条宽 2 → 间距 2（`ReadingBars.tsx:17-18` `BAR_XS = [1, 5, 9, 13]`） */
const BAR_GAP = 2
/** 左右各留 1（首条 `x=1`、末条右沿 `13+2=15`，视口 16） */
const BAR_EDGE_INSET = 1
/** `rx={1}` = 条宽的一半（`ReadingBars.tsx:56`） */
const BAR_RADIUS = BAR_WIDTH / 2
/** 四根条（`ReadingBars.tsx:18` `BAR_XS` 的个数，本文件只用条数做循环） */
const BAR_COUNT = 4
/** loading 态条高（`ReadingBars.tsx:52` `const height = playing ? … : 4`） */
const LOADING_BAR_HEIGHT = 4
/** playing 态条高极值（`ReadingBars.tsx:62-63` `values="14;4;14"`） */
const PLAYING_BAR_HEIGHT = 14
/** reduced-motion 的 playing 静态帧（`ReadingBars.tsx:24` `[7, 14, 4, 10]`） */
const STATIC_PLAYING_HEIGHTS = [7, 14, 4, 10] as const
/** 一个来回 1.6s（`ReadingBars.tsx:66` `dur="1.6s"`） */
const WAVE_DURATION_MS = 1600
/**
 * 相位：旧版 `begin = ['0s','-1.2s','-0.8s','-0.4s']`（`ReadingBars.tsx:21`）相对**常驻**时间容器解析，
 * 负值表示「已经跑了这么久」。RN 用「首轮延后 (周期 − 已跑时长)」等价表达：0 / 400 / 800 / 1200ms。
 */
const WAVE_DELAYS_MS = [0, 400, 800, 1200] as const
/** `EASE_IN_OUT = '0.42 0 0.58 1'`（`ReadingBars.tsx:27`）：CSS ease-in-out 的四个控制点 */
const EASE_IN_OUT_BEZIER = [0.42, 0, 0.58, 1] as const
/** `tts-settle` 入场：0.15s、`cubic-bezier(0.22, 1, 0.36, 1)`、`scaleY(0.2857) → 1`（`:307-323`） */
const SETTLE_DURATION_MS = 150
const SETTLE_BEZIER = [0.22, 1, 0.36, 1] as const
/** `0.2857` 就是 4/14（旧版注释：条高从 loading 的 4 长到 playing 的 14） */
const SETTLE_FROM_SCALE_Y = 4 / 14
/** 扫光一轮 1.5s（`ReadingBars.module.css:18` `animation-duration: 1.5s`） */
const SWEEP_DURATION_MS = 1500

/**
 * 扫光 keyframes 的采样点：每格 4.17%（1/24），共 25 点，与 CSS 的
 * `0% / 4.17% / 8.33% … / 100%` 逐格对齐（`ReadingBars.module.css:39-305`）。
 */
const SWEEP_TIMES: readonly number[] = Array.from({ length: 25 }, (_, index) => index / 24)

/**
 * 四条扫光的 `fill-opacity` 序列（逐格抄 `ReadingBars.module.css` 的四段 keyframes：
 * `tts-sweep-1` `:39-88`、`tts-sweep-2` `:90-171`、`tts-sweep-3` `:173-254`、`tts-sweep-4` `:256-305`）。
 * 每条的峰位错开一格周期，合起来就是一道从左往右的扫光。
 */
const SWEEP_OPACITIES: readonly (readonly number[])[] = [
  // tts-sweep-1：从 0.4 起，45.83% 之后恒为 0
  [0.4, 0.38, 0.325, 0.25, 0.174, 0.109, 0.061, 0.031, 0.014, 0.006, 0.002, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  // tts-sweep-2：0 → 峰 0.4（33.33%）→ 79.17% 之后为 0
  [0.014, 0.031, 0.061, 0.109, 0.174, 0.25, 0.325, 0.38, 0.4, 0.38, 0.325, 0.25, 0.174, 0.109, 0.061, 0.031, 0.014, 0.006, 0.002, 0, 0, 0, 0, 0, 0],
  // tts-sweep-3：0 → 峰 0.4（66.67%）→ 100% 落回 0.014
  [0, 0, 0, 0, 0, 0, 0.002, 0.006, 0.014, 0.031, 0.061, 0.109, 0.174, 0.25, 0.325, 0.38, 0.4, 0.38, 0.325, 0.25, 0.174, 0.109, 0.061, 0.031, 0.014],
  // tts-sweep-4：54.17% 之前为 0，100% 爬到 0.4
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.002, 0.006, 0.014, 0.031, 0.061, 0.109, 0.174, 0.25, 0.325, 0.38, 0.4],
]

export interface ReadingBarsProps {
  readonly mode: 'loading' | 'playing'
  /** 覆盖系统「减弱动态效果」判定（受控用；不传则读 `AccessibilityInfo.isReduceMotionEnabled()`） */
  readonly reducedMotion?: boolean
  readonly testID?: string
}

export function ReadingBars(props: ReadingBarsProps): ReactElement {
  const playing = props.mode === 'playing'
  const systemReduced = useSystemReduceMotion()
  const reduced = props.reducedMotion ?? systemReduced
  /*
   * `ReadingBars.module.css:307-309` `.playing { animation: tts-settle 0.15s … }`：
   * 每次进入 playing 播一次入场缩放。RN 侧用同一个 `Animated.Value` 驱动整组 `scaleY`，
   * `useNativeDriver: true`（只动 transform）。
   */
  const settle = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!playing || reduced) {
      settle.setValue(1)
      return
    }
    settle.setValue(SETTLE_FROM_SCALE_Y)
    const animation = Animated.timing(settle, {
      toValue: 1,
      duration: SETTLE_DURATION_MS,
      easing: Easing.bezier(SETTLE_BEZIER[0], SETTLE_BEZIER[1], SETTLE_BEZIER[2], SETTLE_BEZIER[3]),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [playing, reduced, settle])
  return (
    /*
     * 对应旧版 `<svg className={styles.bars}>`（`ReadingBars.tsx:42-50`，`.bars { display: block }`
     * 在 `ReadingBars.module.css:1-3`）：16×16 的竖条容器，`aria-hidden` → `accessible={false}`
     * （这四根条只是按钮里的装饰，读屏该念的是按钮名）。
     */
    <Animated.View
      testID={props.testID}
      accessible={false}
      style={[styles.bars, { transform: [{ scaleY: settle }] }]}
    >
      {Array.from({ length: BAR_COUNT }, (_, index) =>
        playing ? (
          reduced ? (
            <StaticBar key={index} height={STATIC_PLAYING_HEIGHTS[index]} tone="playing" />
          ) : (
            <PlayingBar key={index} index={index} />
          )
        ) : reduced ? (
          <StaticBar key={index} height={LOADING_BAR_HEIGHT} tone="loading" />
        ) : (
          <LoadingBar key={index} index={index} />
        ),
      )}
    </Animated.View>
  )
}

/** 静态条（loading 常态 / reduced-motion 的静态帧）：只画，不动 */
function StaticBar(props: { readonly height: number; readonly tone: 'loading' | 'playing' }): ReactElement {
  const tokens = useTokens()
  return (
    <View
      style={[
        styles.bar,
        { height: props.height, backgroundColor: barColor(tokens, props.tone) },
      ]}
    />
  )
}

/**
 * playing 的单根条（旧版 `ReadingBars.tsx:51-82` 的 `rect` + 两个 `<animate>`）。
 * 高度在 14 ↔ 4 之间来回；`y` 的动画在 RN 里由 `alignItems: 'center'` 承担（竖向恒居中）。
 */
function PlayingBar(props: { readonly index: number }): ReactElement {
  const tokens = useTokens()
  const wave = useRef(new Animated.Value(0)).current
  useEffect(() => {
    wave.setValue(0)
    const loop = Animated.loop(
      Animated.timing(wave, {
        // 线性推进 0→1，缓动放在下面的 interpolate 上（对应旧版每半程一段 keySplines）
        toValue: 1,
        duration: WAVE_DURATION_MS,
        easing: Easing.linear,
        // 高度是布局属性，不能用 native driver
        useNativeDriver: false,
      }),
    )
    // 相位差：首轮延后再进入无限循环（见 `WAVE_DELAYS_MS` 的换算说明）
    const timer = setTimeout(() => loop.start(), WAVE_DELAYS_MS[props.index])
    return () => {
      clearTimeout(timer)
      loop.stop()
    }
  }, [props.index, wave])
  const height = wave.interpolate({
    inputRange: [0, 0.5, 1],
    outputRange: [PLAYING_BAR_HEIGHT, LOADING_BAR_HEIGHT, PLAYING_BAR_HEIGHT],
    easing: Easing.inOut(
      Easing.bezier(EASE_IN_OUT_BEZIER[0], EASE_IN_OUT_BEZIER[1], EASE_IN_OUT_BEZIER[2], EASE_IN_OUT_BEZIER[3]),
    ),
  })
  return <Animated.View style={[styles.bar, { height, backgroundColor: barColor(tokens, 'playing') }]} />
}

/**
 * loading 的单根条 + 扫光蒙层（旧版 `ReadingBars.tsx:83-93` 的 `.sweep` `rect`，
 * 与 `ReadingBars.module.css:15-305` 的 `tts-sweep-1..4`）。
 *
 * 蒙层是盖在条上的一层黑，靠 `fill-opacity` 逐格变化实现「变暗」；RN 里用同尺寸的
 * `Animated.View` + `opacity` 表达（不透明度取 keyframes 里的那一档）。
 */
function LoadingBar(props: { readonly index: number }): ReactElement {
  const tokens = useTokens()
  const sweep = useRef(new Animated.Value(0)).current
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(sweep, {
        toValue: 1,
        duration: SWEEP_DURATION_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    )
    loop.start()
    return () => loop.stop()
  }, [sweep])
  const opacity = sweep.interpolate({
    inputRange: SWEEP_TIMES,
    outputRange: SWEEP_OPACITIES[props.index],
  })
  return (
    <View style={[styles.bar, { height: LOADING_BAR_HEIGHT, backgroundColor: barColor(tokens, 'loading') }]}>
      {/*
        旧版 `.sweep { fill: #000; fill-opacity: 0 }`（`ReadingBars.module.css:15-17`）：
        纯黑在调色板里没有对应档，取最深的一档 `--dsw-static-neutral-bluish-1000`（theme.css:50）。
      */}
      <Animated.View style={[styles.sweep, { backgroundColor: tokens.palette.bluish1000, opacity }]} />
    </View>
  )
}

/**
 * 两态底色：
 *   · `loading` → `--dsw-static-neutral-300`（`ReadingBars.module.css:5-7`）；
 *     暗色覆盖成 `--dsw-static-neutral-550`（`:9-13`）→ `palette.neutral550`。
 *   · `playing` → `--dsw-alias-brand-primary`（`:311-313`）→ `color.accent`。
 */
const barColor = (tokens: ReturnType<typeof useTokens>, tone: 'loading' | 'playing'): string =>
  tone === 'playing' ? (tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent) : tokens.scheme === 'dark' ? tokens.palette.neutral550 : tokens.palette.neutral300

/**
 * 系统「减弱动态效果」开关（对应旧版 `ReadingBars.tsx:101-113` `usePrefersReducedMotion`）。
 * RN 没有 `matchMedia`：初始问一次 `isReduceMotionEnabled()`，之后订阅 `reduceMotionChanged`。
 */
const useSystemReduceMotion = (): boolean => {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    let alive = true
    AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (alive) {
          setReduced(value)
        }
      })
      .catch(() => {
        // 拿不到就按「正常动效」处理，与旧版取不到 media query 时同口径
      })
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', (value: boolean) => {
      setReduced(value)
    })
    return () => {
      alive = false
      subscription.remove()
    }
  }, [])
  return reduced
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `ReadingBars.module.css:1-3` `.bars { display: block }` 的排布 + `ReadingBars.tsx:44-49`
   * 的 16×16 视口：四根条横向排列、竖向居中，左右各留 1，条间距 2。
   */
  bars: {
    flexDirection: 'row',
    alignItems: 'center',
    height: VIEWPORT_SIZE,
    paddingHorizontal: BAR_EDGE_INSET,
    gap: BAR_GAP,
  },
  /** 对应 `ReadingBars.tsx:56` `rect { width={2} rx={1} }`：条宽 2、端头圆角 1（胶囊） */
  bar: {
    width: BAR_WIDTH,
    borderRadius: BAR_RADIUS,
    overflow: 'hidden',
  },
  /** 对应 `ReadingBars.module.css:15-21` `.sweep`：与条同尺寸、无圆角差（随父级 `overflow: hidden` 裁切） */
  sweep: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
})
