/**
 * 流式光标。W11-05：呼吸动画改成**真 Reanimated**（react-native-reanimated 4.7.1，
 * UI 线程驱动），不是"没有动画的占位块"。
 *
 * 为什么仍然没有 `setInterval` / `useState`：
 *   动画节奏跑在 UI 线程的 worklet 上，JS 线程没有任何定时器 —— 页面切走时不需要"记得清定时器"，
 *   清漏了也不会变成后台持续重排（那是老实现最容易踩的坑：一个未清的 interval 会在后台
 *   每秒 tick 60 次，把首屏之后的交互都拖慢）。
 *
 * 三条边界（评审请看）：
 *   1. **无障碍优先**：系统开了「减弱动态效果」（`useReducedMotion()`）时**不做动画**，
 *      只留一个静态方块 —— 呼吸闪烁对前庭敏感用户是伤害，不是"细节"。
 *   2. 周期来自 `tokens.motion.cursorPulseMs`，组件不自己写时长；改节奏只改 token。
 *   3. 组件仍然只表示"这一行还在增长"：出现 = 正在流式，消失 = 终态。终态判定在 ViewModel。
 *
 * 真机 NOT_RUN：动画实际观感（帧率、低端 Android 掉帧、减弱动效开关）没有在设备上验证过 ——
 * 本包没有设备与模拟器。
 */
import { useEffect } from 'react'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import { StyleSheet } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

export interface StreamCursorProps {
  /** 无障碍文案（例如「正在生成」）；读屏用户看不到光标，必须靠这句话 */
  readonly accessibilityLabel: string
  readonly testID?: string
  readonly size?: 8 | 10
}

/** 呼吸下限：不是全透明（0 会让光标"消失"，读屏之外的弱视用户会以为生成结束了） */
const PULSE_MIN_OPACITY = 0.35

export function StreamCursor(props: StreamCursorProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  const pulse = useSharedValue(1)
  const durationMs = tokens.motion.cursorPulseMs
  useEffect(() => {
    if (reducedMotion) {
      // 关闭动画时把值复位到常亮：否则会停在某个中间透明度上（看起来像"半死状态"）
      cancelAnimation(pulse)
      pulse.value = withTiming(1, { duration: 0 })
      return () => cancelAnimation(pulse)
    }
    pulse.value = withRepeat(
      withTiming(PULSE_MIN_OPACITY, { duration: durationMs, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    )
    // 卸载必须取消：无限 repeat 不取消会一直占着 UI 线程的动画帧
    return () => cancelAnimation(pulse)
  }, [reducedMotion, durationMs, pulse])
  const pulseStyle = useAnimatedStyle(() => ({ opacity: pulse.value }))
  return (
    <Animated.View
      testID={props.testID ?? TEST_IDS.chat.streamCursor}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ busy: true }}
      style={[
        styles.cursor,
        {
          width: props.size ?? 10,
          height: props.size ?? 10,
          backgroundColor: tokens.color.textSecondary,
          borderRadius: 5,
        },
        pulseStyle,
      ]}
    />
  )
}

const styles = StyleSheet.create({
  cursor: {
    alignSelf: 'flex-end',
  },
})
