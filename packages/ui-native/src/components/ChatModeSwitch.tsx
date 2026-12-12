import { useUiTheme } from '../theme/useTokens.js'
import { ClassicChatModeSwitch } from './ChatModeSwitchClassic.js'
/**
 * 欢迎页的「快速 / 专家」液态水滴分段切换器 + 主聊天工作台界面偏好状态。
 *
 * Liquid Glass 3.0 物理与光学升级：
 *   · 内凹半透明轨道采用 360° 闭合极细发丝描边（`hairlineWidth`），消除粗灰框；
 *   · 滑块采用高透冰晶透镜（深浅色统一清透玻璃质感，摒弃厚重深蓝色块），支持点击飞跃与手指横向拖拽；
 *   · 切换途中模拟 iOS 26 液态透镜微浮起膨胀（`scaleX 1.08` / `scaleY 1.11` + 柔光晕），落位平滑回弹。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PanResponder, Pressable, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import { shadowStyle } from '../theme/elevation.js'
import { pickTokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { GlassSurface } from './GlassSurface.js'

const metrics = pickTokens('light')

export type ChatMode = 'fast' | 'expert'

const GLYPH_BOX = 16
const STROKE = 1.2
const GEM_SIDE = 8

const LIQUID_GLIDE_SPRING = {
  damping: 23,
  stiffness: 250,
  mass: 0.8,
} as const

const BOLT_SEGMENTS: readonly {
  readonly key: string
  readonly x: number
  readonly y: number
  readonly length: number
  readonly angle: string
}[] = [
  { key: 'ab', x: 5.9, y: 5.4667, length: 9.0832, angle: '-52.5deg' },
  { key: 'bc', x: 5.1, y: 9.0667, length: 3.9334, angle: '0deg' },
  { key: 'cd', x: 6.6667, y: 11.6, length: 5.1293, angle: '-81.03deg' },
  { key: 'de', x: 9.1, y: 10.5333, length: 9.1636, angle: '-51.79deg' },
  { key: 'ef', x: 9.9, y: 6.9333, length: 4.0666, angle: '0deg' },
  { key: 'fa', x: 8.2667, y: 4.4, length: 5.1293, angle: '-81.03deg' },
]

function BoltGlyph(props: { readonly color: string }) {
  return (
    <View style={styles.glyphBox}>
      {BOLT_SEGMENTS.map((segment) => (
        <View
          key={segment.key}
          style={{
            position: 'absolute',
            left: segment.x - (segment.length + STROKE) / 2,
            top: segment.y - STROKE / 2,
            width: segment.length + STROKE,
            height: STROKE,
            borderRadius: STROKE / 2,
            backgroundColor: props.color,
            transform: [{ rotate: segment.angle }],
          }}
        />
      ))}
    </View>
  )
}

function GemGlyph(props: { readonly color: string }) {
  return (
    <View style={styles.glyphBox}>
      <View
        style={{
          position: 'absolute',
          left: (GLYPH_BOX - GEM_SIDE) / 2,
          top: (GLYPH_BOX - GEM_SIDE) / 2,
          width: GEM_SIDE,
          height: GEM_SIDE,
          borderWidth: STROKE,
          borderColor: props.color,
          borderRadius: 1,
          transform: [{ rotate: '45deg' }],
        }}
      />
    </View>
  )
}

function ModeGlyph(props: { readonly mode: ChatMode; readonly color: string }) {
  return props.mode === 'fast' ? <BoltGlyph color={props.color} /> : <GemGlyph color={props.color} />
}

export interface ChatPreferences {
  readonly mode: ChatMode
  readonly setMode: (mode: ChatMode) => void
  readonly searchOn: boolean
  readonly setSearchOn: (on: boolean) => void
  readonly thinkingOn: boolean
  readonly setThinkingOn: (on: boolean) => void
  readonly notice: string | null
  readonly showNotice: (text: string | null) => void
}

export const useChatPreferences = (): ChatPreferences => {
  const [mode, setModeState] = useState<ChatMode>('expert')
  const [searchOn, setSearchOnState] = useState(false)
  const [thinkingOn, setThinkingOnState] = useState(true)
  const [notice, setNotice] = useState<string | null>(null)
  const setMode = useCallback((next: ChatMode) => {
    setModeState(next)
  }, [])
  const setSearchOn = useCallback((on: boolean) => {
    setSearchOnState(on)
  }, [])
  const setThinkingOn = useCallback((on: boolean) => {
    setThinkingOnState(on)
  }, [])
  const showNotice = useCallback((text: string | null) => {
    setNotice(text)
  }, [])
  return { mode, setMode, searchOn, setSearchOn, thinkingOn, setThinkingOn, notice, showNotice }
}

export interface ChatModeSwitchProps {
  readonly value: ChatMode
  readonly onChange: (mode: ChatMode) => void
  readonly fastLabel: string
  readonly expertLabel: string
  readonly accessibilityLabel?: string
  readonly testID?: string
  readonly optionTestID?: (mode: ChatMode) => string
}

interface TabRect {
  readonly x: number
  readonly width: number
}

export function ChatModeSwitch(props: ChatModeSwitchProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassChatModeSwitch {...props} /> : <ClassicChatModeSwitch {...props} />
}

function LiquidGlassChatModeSwitch(props: ChatModeSwitchProps) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const { width } = useWindowDimensions()
  const trackWidth = Math.min(280, Math.round(width * 0.68))
  const options: readonly ChatMode[] = ['fast', 'expert']
  const labelOf = (mode: ChatMode): string => (mode === 'fast' ? props.fastLabel : props.expertLabel)

  const [tabLayouts, setTabLayouts] = useState<Partial<Record<ChatMode, TabRect>>>({})
  const indicatorX = useSharedValue(0)
  const fromX = useSharedValue(0)
  const toX = useSharedValue(0)
  const indicatorWidth = useSharedValue(0)
  const indicatorVisible = useSharedValue(0)
  const dragLift = useSharedValue(0)
  const hasInitializedIndicatorRef = useRef(false)
  const dragOriginXRef = useRef(0)

  const latestRef = useRef({
    value: props.value,
    onChange: props.onChange,
    reducedMotion,
    tabLayouts,
  })
  latestRef.current = {
    value: props.value,
    onChange: props.onChange,
    reducedMotion,
    tabLayouts,
  }

  const handleOptionLayout = useCallback((mode: ChatMode, event: LayoutChangeEvent) => {
    const { x, width: tabWidth } = event.nativeEvent.layout
    setTabLayouts((prev) => {
      const current = prev[mode]
      if (current !== undefined && current.x === x && current.width === tabWidth) {
        return prev
      }
      return { ...prev, [mode]: { x, width: tabWidth } }
    })
  }, [])

  const activeRect = tabLayouts[props.value]
  const measured = activeRect !== undefined && activeRect.width > 0

  useEffect(() => {
    if (activeRect === undefined || activeRect.width <= 0) {
      return
    }
    if (!hasInitializedIndicatorRef.current || reducedMotion) {
      hasInitializedIndicatorRef.current = true
      fromX.value = activeRect.x
      toX.value = activeRect.x
      indicatorX.value = activeRect.x
      indicatorWidth.value = activeRect.width
      indicatorVisible.value = 1
      return
    }
    fromX.value = indicatorX.value
    toX.value = activeRect.x
    indicatorVisible.value = 1
    indicatorX.value = withSpring(activeRect.x, LIQUID_GLIDE_SPRING)
    indicatorWidth.value = withSpring(activeRect.width, LIQUID_GLIDE_SPRING)
  }, [activeRect, fromX, indicatorVisible, indicatorWidth, indicatorX, reducedMotion, toX])

  const canDragModeTrack = (): boolean => {
    const cur = latestRef.current
    return cur.tabLayouts.fast !== undefined && cur.tabLayouts.expert !== undefined
  }

  const shouldMoveModePan = (_evt: unknown, gestureState: { dx: number; dy: number }): boolean => {
    if (!canDragModeTrack()) {
      return false
    }
    return Math.abs(gestureState.dx) > 5 && Math.abs(gestureState.dx) > Math.abs(gestureState.dy) * 1.12
  }

  const trackPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => canDragModeTrack(),
        onMoveShouldSetPanResponder: shouldMoveModePan,
        onMoveShouldSetPanResponderCapture: shouldMoveModePan,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          const cur = latestRef.current
          dragOriginXRef.current = cur.tabLayouts[cur.value]?.x ?? indicatorX.value
          if (!cur.reducedMotion) {
            dragLift.value = withSpring(1, tokens.motion.springPress)
          }
        },
        onPanResponderMove: (_evt, gestureState) => {
          const { fast, expert } = latestRef.current.tabLayouts
          if (fast === undefined || expert === undefined) {
            return
          }
          const minX = Math.min(fast.x, expert.x)
          const maxX = Math.max(fast.x, expert.x)
          const rawX = dragOriginXRef.current + gestureState.dx
          const clampedX =
            rawX < minX
              ? minX - Math.min(6, Math.sqrt(minX - rawX) * 1.3)
              : rawX > maxX
                ? maxX + Math.min(6, Math.sqrt(rawX - maxX) * 1.3)
                : rawX
          indicatorX.value = clampedX
        },
        onPanResponderRelease: (_evt, gestureState) => {
          const cur = latestRef.current
          dragLift.value = withSpring(0, tokens.motion.springPress)
          const { fast, expert } = cur.tabLayouts
          if (fast === undefined || expert === undefined) {
            return
          }
          const minX = Math.min(fast.x, expert.x)
          const maxX = Math.max(fast.x, expert.x)
          const projectedX = Math.min(maxX, Math.max(minX, dragOriginXRef.current + gestureState.dx))
          const midX = (fast.x + expert.x) * 0.5
          const movedEnough = Math.abs(gestureState.dx) > 6
          const targetMode: ChatMode = !movedEnough
            ? cur.value
            : Math.abs(gestureState.vx) > 0.32
              ? gestureState.vx > 0
                ? 'expert'
                : 'fast'
              : projectedX >= midX
                ? 'expert'
                : 'fast'
          const targetRect = targetMode === 'expert' ? expert : fast
          fromX.value = projectedX
          toX.value = targetRect.x
          indicatorX.value = cur.reducedMotion ? targetRect.x : withSpring(targetRect.x, LIQUID_GLIDE_SPRING)
          indicatorWidth.value = cur.reducedMotion ? targetRect.width : withSpring(targetRect.width, LIQUID_GLIDE_SPRING)
          if (targetMode !== cur.value) {
            cur.onChange(targetMode)
          }
        },
        onPanResponderTerminate: () => {
          dragLift.value = withSpring(0, tokens.motion.springPress)
          const cur = latestRef.current
          const rect = cur.tabLayouts[cur.value]
          if (rect !== undefined) {
            indicatorX.value = cur.reducedMotion ? rect.x : withSpring(rect.x, LIQUID_GLIDE_SPRING)
          }
        },
      }),
    [dragLift, fromX, indicatorWidth, indicatorX, toX, tokens.motion.springPress],
  )

  const indicatorStyle = useAnimatedStyle(() => {
    const span = Math.abs(toX.value - fromX.value)
    const rawP = span > 1 ? Math.abs(indicatorX.value - fromX.value) / span : 1
    const p = Math.min(1, Math.max(0, rawP))
    const midFlightBell = 4 * p * (1 - p)
    const lift = Math.min(1, Math.max(midFlightBell, dragLift.value))
    const scaleX = 1 + lift * 0.08
    const scaleY = 1 + lift * 0.11
    return {
      opacity: indicatorVisible.value,
      width: indicatorWidth.value,
      transform: [{ translateX: indicatorX.value }, { scaleX }, { scaleY }],
    }
  })

  const haloStyle = useAnimatedStyle(() => {
    const span = Math.abs(toX.value - fromX.value)
    const rawP = span > 1 ? Math.abs(indicatorX.value - fromX.value) / span : 1
    const p = Math.min(1, Math.max(0, rawP))
    const midFlightBell = 4 * p * (1 - p)
    const lift = Math.min(1, Math.max(midFlightBell, dragLift.value))
    return {
      opacity: lift * 0.85,
    }
  })

  const selectedLabelColor = isDark ? '#eaf2ff' : tokens.color.switchSelectedLabel

  return (
    <View
      {...trackPanResponder.panHandlers}
      testID={props.testID}
      accessibilityRole="radiogroup"
      accessibilityLabel={props.accessibilityLabel}
      style={[
        styles.track,
        {
          width: trackWidth,
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.045)',
          borderColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.03)',
          borderRadius: tokens.radius.pill,
        },
      ]}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.indicator,
          {
            borderRadius: tokens.radius.pill,
          },
          isDark ? null : shadowStyle(tokens.shadow.glassLens),
          indicatorStyle,
        ]}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.lensHalo,
            {
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.72)',
            },
            haloStyle,
          ]}
        />
        <GlassSurface
          variant="control"
          material="clear"
          interactive
          radius={tokens.radius.pill}
          tintColor={isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(255, 255, 255, 0.95)'}
          fallbackBackgroundColor={isDark ? 'rgba(255, 255, 255, 0.13)' : '#ffffff'}
          borderColor={isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.035)'}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
      {options.map((mode) => {
        const selected = props.value === mode
        const glyphColor = selected ? selectedLabelColor : tokens.color.textSecondary
        return (
          <Pressable
            key={mode}
            testID={props.optionTestID?.(mode)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={labelOf(mode)}
            onLayout={(event) => handleOptionLayout(mode, event)}
            onPress={() => props.onChange(mode)}
            style={({ pressed }) => [
              styles.option,
              {
                borderRadius: tokens.radius.pill,
                backgroundColor: selected && !measured ? tokens.color.switchSelectedFill : 'transparent',
                opacity: pressed ? 0.88 : 1,
                transform: [{ scale: pressed ? tokens.motion.pressScale : 1 }],
              },
            ]}
          >
            <ModeGlyph mode={mode} color={glyphColor} />
            <Text
              numberOfLines={1}
              style={[
                tokens.type.chip,
                {
                  fontWeight: selected ? '600' : '500',
                  color: selected ? selectedLabelColor : tokens.color.textSecondary,
                },
              ]}
            >
              {labelOf(mode)}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  track: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'stretch',
    height: 42,
    padding: metrics.space.xs,
    borderWidth: StyleSheet.hairlineWidth,
  },
  indicator: {
    position: 'absolute',
    top: metrics.space.xs,
    bottom: metrics.space.xs,
    left: 0,
  },
  lensHalo: {
    position: 'absolute',
    top: -2,
    bottom: -2,
    left: -3,
    right: -3,
    borderRadius: 999,
  },
  option: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: metrics.space.sm,
  },
  glyphBox: {
    width: GLYPH_BOX,
    height: GLYPH_BOX,
  },
})
