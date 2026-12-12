import { useUiTheme } from '../theme/useTokens.js'
import { ClassicButton } from './ButtonClassic.js'
/**
 * 按钮：默认主题走 `ClassicButton`（逐属性对齐 `main` 基准），
 * 液态玻璃主题走 `LiquidGlassButton`（扁平化纯中性白/炭黑毛玻璃胶囊，零凸面高光、零投影与零浅蓝底色偏）。
 */
import { useState } from 'react'
import { Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { useGlassControlSheen } from './GlassSurface.js'

const AnimatedPressable = Animated.createAnimatedComponent(Pressable)

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerOutlined'
export type ButtonSize = 'l' | 'm' | 's'

export interface ButtonProps {
  readonly label: string
  readonly onPress: () => void
  /** 忙碌态文案（例如「备份中…」）；不给就沿用 label */
  readonly busyLabel?: string
  readonly variant?: ButtonVariant
  readonly size?: ButtonSize
  readonly disabled?: boolean
  readonly busy?: boolean
  readonly fullWidth?: boolean
  readonly style?: StyleProp<ViewStyle>
  readonly accessibilityHint?: string
  readonly testID: string
}

const MIN_WIDTH: Record<ButtonSize, number> = { l: 76, m: 74, s: 60 }
const SIZE_GAP: Record<ButtonSize, number> = { l: 0, m: 4, s: 0 }
const DISABLED_OPACITY = 0.45

interface LiquidVariantStyle {
  readonly background: string
  readonly hoverBackground: string
  readonly borderColor: string
  readonly text: string
  readonly weight: '400' | '500' | '600'
  readonly focusRing: string
}

const liquidVariantStyle = (tokens: Tokens, variant: ButtonVariant): LiquidVariantStyle => {
  const isDark = tokens.scheme === 'dark'
  switch (variant) {
    case 'secondary':
      return {
        background: isDark ? 'rgba(255, 255, 255, 0.085)' : 'rgba(0, 0, 0, 0.048)',
        hoverBackground: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.085)',
        borderColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.04)',
        text: tokens.color.text,
        weight: '500',
        focusRing: tokens.color.accent,
      }
    case 'ghost':
      return {
        background: 'transparent',
        hoverBackground: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
        borderColor: 'transparent',
        text: tokens.color.brandText,
        weight: '500',
        focusRing: tokens.color.accent,
      }
    case 'danger':
      return {
        background: tokens.color.danger,
        hoverBackground: tokens.color.errorSecondary,
        borderColor: 'transparent',
        text: tokens.palette.bluish00,
        weight: '500',
        focusRing: tokens.color.accent,
      }
    case 'dangerOutlined':
      return {
        background: isDark ? 'rgba(242, 90, 90, 0.12)' : 'rgba(229, 57, 53, 0.07)',
        hoverBackground: tokens.color.hoverDanger,
        borderColor: isDark ? 'rgba(242, 90, 90, 0.28)' : 'rgba(229, 57, 53, 0.22)',
        text: tokens.color.danger,
        weight: '500',
        focusRing: tokens.color.danger,
      }
    case 'primary':
    default:
      return {
        background: tokens.color.accent,
        hoverBackground: tokens.color.primaryHover,
        borderColor: 'transparent',
        text: tokens.color.onAccent,
        weight: '500',
        focusRing: tokens.color.accent,
      }
  }
}

export function Button(props: ButtonProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassButton {...props} /> : <ClassicButton {...props} />
}

function LiquidGlassButton(props: ButtonProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  const variant = props.variant ?? 'primary'
  const size = props.size ?? 'l'
  const look = liquidVariantStyle(tokens, variant)
  const sheen = useGlassControlSheen(tokens.scheme === 'dark', 'clear')
  const inactive = props.disabled === true || props.busy === true
  const height = tokens.control.height[size]
  const touchPadY = Math.max(0, (tokens.control.minTouchTarget - height) / 2)
  const text = props.busy === true ? (props.busyLabel ?? props.label) : props.label
  const [pressed, setPressed] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const scale = useSharedValue(1)
  const pressAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: scale.value }],
    }
  }, [scale])
  const textType = look.weight === '400' ? tokens.type.ui : tokens.type.uiStrong
  const active = pressed && !inactive

  return (
    <AnimatedPressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={inactive}
      hitSlop={{ top: touchPadY, bottom: touchPadY, left: tokens.control.hitSlop, right: tokens.control.hitSlop }}
      onPressIn={() => {
        if (inactive) {
          return
        }
        setPressed(true)
        scale.value = reducedMotion
          ? tokens.motion.pressScale
          : withSpring(tokens.motion.pressScale, tokens.motion.springPress)
      }}
      onPressOut={() => {
        setPressed(false)
        scale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: props.busy === true }}
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={text}
      style={[
        styles.base,
        {
          height,
          minWidth: MIN_WIDTH[size],
          paddingHorizontal: tokens.space.tight + 2,
          paddingVertical: 0,
          gap: SIZE_GAP[size],
          borderRadius: tokens.radius.pill,
          borderColor: look.borderColor,
          backgroundColor: active || hovered ? look.hoverBackground : look.background,
          opacity: inactive ? DISABLED_OPACITY : 1,
          boxShadow: focused ? `0 0 0 2px ${look.focusRing}` : undefined,
        },
        props.fullWidth === true ? styles.fullWidth : null,
        props.style,
        pressAnimatedStyle,
      ]}
    >
      {sheen}
      <Text
        style={[textType, { color: look.text, fontWeight: look.weight, userSelect: 'none' }]}
        numberOfLines={1}
      >
        {text}
      </Text>
    </AnimatedPressable>
  )
}

const styles = StyleSheet.create({
  base: {
    position: 'relative',
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  fullWidth: {
    alignSelf: 'stretch',
  },
})
