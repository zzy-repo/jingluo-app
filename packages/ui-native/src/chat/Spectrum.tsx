/**
 * 录音中的实时频谱。真源：旧版 `src/components/chatInput/Spectrum.tsx`(132) +
 * `Spectrum.module.css`(34)，逐属性对表；每个样式块上方写「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 旧版形状（`Spectrum.tsx:4-9`）：柱宽 2、间距 3、静止高 5、最高 36、柱数上限 60；柱数按容器宽度
 * `Math.floor((width + 3) / (2 + 3))` 算（`:35`，RN 没有 `ResizeObserver`，改用 `onLayout` 实测）。
 * 位置（`Spectrum.module.css:5-18`）：**绝对定位覆盖输入框**、`left: 16 / right: 12`、
 * 纵向中心 = `top: calc(50% + 8px)` 再 `translate: 0 -50%`、高 36、`opacity: .7`、
 * `pointer-events: none`；柱色 `var(--dsw-alias-button-info-hover, #679efe)` → blue-400。
 *
 * 数据源差异（重要，别当成 1:1）：旧版吃 Web Audio 的 `AnalyserNode`，逐帧读
 * `getFloatFrequencyData()`，按 `[100Hz, 4000Hz]` 对数分段取每个频段峰值（`:73-92`）。
 * RN 没有 Web Audio，本机也没有原生 FFT 模块，所以 props 收到的是**单一音量标量** `getLevel()`
 * （原生录音电平表能给的只有这个），再按旧版同一条对数 tilt 曲线（`:18` / `:52`）把各柱拉开，
 * 让形状与旧版同向。真实分频能量见文件末尾 gaps。
 *
 * 平滑照抄 `:99`：起快（0.8）落慢（0.35），柱高 = `5 + 31 × level`，用 `scaleY(height / 5)`
 * 表达（`:100-101`），不改布局尺寸 —— 与旧版一致，柱子的 2×5 盒子恒定。
 *
 * ── RN 无法表达（见 gaps） ─────────────────────────────────────────────
 *   · `AnalyserNode` / `getFloatFrequencyData()` / `frequencyBinCount`：RN 无 Web Audio，
 *     因此没有 `buildRanges()`（`:121-132`）那段按 bin 切分与相邻 bin 插值的逻辑。
 *   · `will-change: transform`（`Spectrum.module.css:27`）：RN 无此属性，等价做法是动画只碰
 *     `transform`（本组件确实只改 `scaleY`）。
 */
import type { ReactElement } from 'react'
import { useEffect, useMemo, useState } from 'react'
import type { LayoutChangeEvent } from 'react-native'
import { Animated, StyleSheet, View } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'

import { useTokens } from '../theme/useTokens.js'

export interface SpectrumProps {
  /**
   * 每帧读一次当前音量，`0..1`（0 = 静音，1 = 满刻度）。
   * 不给就恒为 0，柱子停在 5px 基线 —— 旧版对应物是 `getAnalyser()`（`Spectrum.tsx:24`）。
   */
  readonly getLevel?: () => number
  readonly testID?: string
}

/** `Spectrum.tsx:5-9`：2px 宽、3px 间距、静止 5px、最高 36px、最多 60 柱 */
const BAR_WIDTH = 2
const BAR_GAP = 3
const BAR_MIN = 5
const BAR_MAX = 36
const MAX_BARS = 60
/** `Spectrum.tsx:11-12`：人声频段，按对数分布到各柱 */
const FREQ_LOW = 100
const FREQ_HIGH = 4000
/** `Spectrum.tsx:14-15`：低于底噪不跳、上限对应满柱 */
const DB_FLOOR = -80
const DB_CEIL = -25
/** `Spectrum.tsx:18`：人声高频能量自然衰减，按倍频程补偿 */
const TILT_DB_PER_OCTAVE = 4
/** `Spectrum.tsx:99`：起几乎即时、落稍缓（避免闪烁又不拖尾） */
const RISE_FACTOR = 0.8
const FALL_FACTOR = 0.35
/** `Spectrum.module.css:15-16`：`height: 36px` / `opacity: 0.7` */
const SPECTRUM_HEIGHT = 36
const SPECTRUM_OPACITY = 0.7
/** `Spectrum.module.css:22-25`：柱身 2×5、圆角 1 */
const BAR_RADIUS = 1

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

/**
 * 旧版 `Spectrum.tsx:52` 的 tilt 形状：`TILT_DB_PER_OCTAVE × log2(4000/100) × i / count`。
 * 旧版逐频段补偿高频衰减；RN 只有单一标量，用同一条曲线把各柱拉开，避免整排一模一样高。
 */
const tiltAt = (index: number, count: number): number =>
  TILT_DB_PER_OCTAVE * Math.log2(FREQ_HIGH / FREQ_LOW) * (index / count)

export function Spectrum(props: SpectrumProps): ReactElement {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  const [count, setCount] = useState(0)
  /** 每根柱一个 `Animated.Value`，值 = `scaleY`（`Spectrum.tsx:101` 的 `height / BAR_MIN`） */
  const bars = useMemo(() => Array.from({ length: count }, () => new Animated.Value(1)), [count])

  useEffect(() => {
    if (count < 1) {
      return
    }
    if (reducedMotion) {
      // 减弱动效：不逐帧抖动，柱子停在 5px 基线（旧版无此分支，RN 侧按无障碍要求补的）
      bars.forEach((bar) => bar.setValue(1))
      return
    }
    const levels = new Float32Array(count)
    let frame = 0
    const draw = () => {
      frame = requestAnimationFrame(draw)
      const level = clamp01(props.getLevel === undefined ? 0 : props.getLevel())
      // 把 0..1 的音量映射回旧版 dB 区间，再按 tilt 曲线逐柱求目标档位（旧版 `:88-89`）
      const db = DB_FLOOR + level * (DB_CEIL - DB_FLOOR)
      for (let index = 0; index < count; index += 1) {
        const target = clamp01((db + tiltAt(index, count) - DB_FLOOR) / (DB_CEIL - DB_FLOOR))
        levels[index] += (target - levels[index]) * (target > levels[index] ? RISE_FACTOR : FALL_FACTOR)
        const height = BAR_MIN + (BAR_MAX - BAR_MIN) * levels[index]
        bars[index].setValue(height / BAR_MIN)
      }
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [bars, count, props.getLevel, reducedMotion])

  const onLayout = (event: LayoutChangeEvent): void => {
    // `Spectrum.tsx:34-37`：`Math.floor((contentRect.width + BAR_GAP) / (BAR_WIDTH + BAR_GAP))`，上限 60
    const { width } = event.nativeEvent.layout
    const fit = Math.floor((width + BAR_GAP) / (BAR_WIDTH + BAR_GAP))
    setCount(Math.min(MAX_BARS, Math.max(0, fit)))
  }

  return (
    <View
      testID={props.testID}
      onLayout={onLayout}
      pointerEvents="none"
      // 旧版 `Spectrum.tsx:110` `<div aria-hidden>`：纯装饰，读屏不该读它
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.spectrum, { gap: BAR_GAP, opacity: SPECTRUM_OPACITY }]}
    >
      {bars.map((value, index) => (
        <Animated.View
          key={index}
          style={[
            /* `.bar`（`Spectrum.module.css:20-28`）：2×5、圆角 1、`flex-shrink: 0`、
               `background-color: var(--dsw-alias-button-info-hover, #679efe)` → blue-400 */
            styles.bar,
            {
              backgroundColor: tokens.palette.blue400,
              borderRadius: BAR_RADIUS,
              transform: [{ scaleY: value }],
            },
          ]}
        />
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `Spectrum.module.css:5-18` `.spectrum`：绝对定位覆盖输入框第一行、36 高、横排居中、
  // `pointer-events: none`。纵向中心 = `calc(50% + 8px)` 再 `translate 0 -50%`（36 / 2 = 18），
  // 展开成 `top: '50%'` + `marginTop: -10`（= 8 − 18），与旧版同一个中心线。
  spectrum: {
    position: 'absolute',
    top: '50%',
    marginTop: 8 - SPECTRUM_HEIGHT / 2,
    left: 16, // `:9` `left: 16px`（= tokens.space.lg，与正文左边距一致）
    right: 12, // `:10` `right: 12px`（= tokens.space.md）
    height: SPECTRUM_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 `Spectrum.module.css:20-27` `.bar`：`flex-shrink: 0` / `width: 2px` / `height: 5px`
  bar: { width: BAR_WIDTH, height: BAR_MIN, flexShrink: 0 },
})
