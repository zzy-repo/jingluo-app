import { useUiTheme } from '../theme/useTokens.js'
import { ClassicScrollToBottomButton } from './ScrollToBottomButtonClassic.js'
/**
 * 输入框上方的「回到底部」悬浮水滴透镜球（Liquid Glass 2.0）。
 *
 * 视觉与动效升级：
 *   · 38×38dp `clear` 高透强折射水晶水滴透镜（`hitSlop` 3 → 保持 44×44 无障碍命中区）；
 *   · 左上迎光 + 右下反光双对角菲涅尔亮边与 `glassLens` 柔和浮空投影；
 *   · 按压态触发 `pressSwellScale`（1.05）凝胶微膨胀回弹及原生 AGSL 中心触点光晕。
 */
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import { GlassSurface } from '../components/GlassSurface.js'
import { IconChevronDownOutline14 } from '../icons/index.js'
import { shadowStyle } from '../theme/elevation.js'
import { pickTokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'

const metrics = pickTokens('light')

export interface ScrollToBottomButtonProps {
  readonly onPress: () => void
  readonly accessibilityLabel: string
  readonly accessibilityLabelHasNew?: string
  readonly hasNew?: boolean
  readonly editing?: boolean
  readonly visible?: boolean
  readonly testID?: string
}

/** 38dp 水晶透镜球 + 四边 3dp hitSlop = 44×44 标准触控区 */
const DIAMETER = 38
const HIT_PAD = 3

const DOT_SIZE = 7
const DOT_RING = 2

const ENTER_RISE = 6
const ENTER_SCALE_FROM = 0.88

export function ScrollToBottomButton(props: ScrollToBottomButtonProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassScrollToBottomButton {...props} /> : <ClassicScrollToBottomButton {...props} />
}

function LiquidGlassScrollToBottomButton(props: ScrollToBottomButtonProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  if (props.visible === false || props.editing === true) {
    return null
  }
  const hasNew = props.hasNew === true
  const label = hasNew ? (props.accessibilityLabelHasNew ?? props.accessibilityLabel) : props.accessibilityLabel
  return (
    <Tappable
      onPress={props.onPress}
      accessibilityLabel={label}
      testID={props.testID}
      hasNew={hasNew}
      fadeDurationMs={tokens.motion.fadeMs}
      easeBezier={tokens.motion.easeIosBezier}
      reducedMotion={reducedMotion}
      tokensColor={{
        glyph: tokens.color.text,
        glyphHover: tokens.color.accent,
        dot: tokens.color.accent,
        dotRing: tokens.color.bg,
      }}
    />
  )
}

interface ToneColors {
  readonly glyph: string
  readonly glyphHover: string
  readonly dot: string
  readonly dotRing: string
}

function Tappable(props: {
  readonly onPress: () => void
  readonly accessibilityLabel: string
  readonly testID?: string
  readonly hasNew: boolean
  readonly fadeDurationMs: number
  readonly easeBezier: readonly [number, number, number, number]
  readonly reducedMotion: boolean
  readonly tokensColor: ToneColors
}) {
  const tokens = useTokens()
  const color = props.tokensColor
  const [hovered, setHovered] = useState(false)
  const pressScale = useSharedValue(1)

  const enter = useSharedValue(0)
  useEffect(() => {
    if (props.reducedMotion) {
      enter.value = 1
      return
    }
    enter.value = withTiming(1, {
      duration: props.fadeDurationMs,
      easing: Easing.bezier(...props.easeBezier),
    })
  }, [props.reducedMotion, props.fadeDurationMs, props.easeBezier, enter])

  const enterStyle = useAnimatedStyle(() => {
    const progress = enter.value
    return {
      opacity: progress,
      transform: [
        { translateY: (1 - progress) * ENTER_RISE },
        { scale: (ENTER_SCALE_FROM + (1 - ENTER_SCALE_FROM) * progress) * pressScale.value },
      ],
    }
  })

  return (
    <Animated.View style={[styles.anchor, enterStyle]} pointerEvents="box-none">
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        hitSlop={HIT_PAD}
        onPress={props.onPress}
        onPressIn={() => {
          pressScale.value = props.reducedMotion
            ? tokens.motion.pressScale
            : withSpring(tokens.motion.pressSwellScale, tokens.motion.springPress)
        }}
        onPressOut={() => {
          pressScale.value = props.reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
        }}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.circleShadow,
          shadowStyle(tokens.shadow.glassLens),
        ]}
      >
        {({ pressed }) => (
          <GlassSurface
            variant="control"
            material="clear"
            interactive
            pressed={pressed}
            radius={DIAMETER / 2}
            style={styles.circle}
          >
            <View pointerEvents="none" style={{ zIndex: 1, alignItems: "center", justifyContent: "center" }}><IconChevronDownOutline14 size={16} color={hovered || pressed ? color.glyphHover : color.glyph} /></View>
            {props.hasNew ? (
              <View
                style={[styles.dotRing, { backgroundColor: color.dotRing }]}
                pointerEvents="none"
                accessible={false}
                importantForAccessibility="no-hide-descendants"
                aria-hidden
              >
                <View style={[styles.dot, { backgroundColor: color.dot }]} />
              </View>
            ) : null}
          </GlassSurface>
        )}
      </Pressable>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  anchor: {
    position: 'absolute',
    right: 14,
    bottom: '100%',
    marginBottom: metrics.space.gap,
    zIndex: 1,
  },
  circleShadow: {
    width: DIAMETER,
    height: DIAMETER,
    borderRadius: DIAMETER / 2,
  },
  circle: {
    width: DIAMETER,
    height: DIAMETER,
    borderRadius: DIAMETER / 2,
    padding: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dotRing: {
    position: 'absolute',
    top: 5 - DOT_RING,
    right: 5 - DOT_RING,
    width: DOT_SIZE + DOT_RING * 2,
    height: DOT_SIZE + DOT_RING * 2,
    borderRadius: (DOT_SIZE + DOT_RING * 2) / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: {
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
  },
})
