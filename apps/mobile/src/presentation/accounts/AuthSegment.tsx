import { useUiTheme } from '@jingluo/ui-native'
import { ClassicAuthSegment } from './AuthSegmentClassic.js'
/**
 * 登录 / 注册 iOS 26 液态水晶分段切换器（全站唯一实现，登录页、注册页与设置账号卡共用）。
 *
 * Liquid Glass 3.0 光学与动效升级：
 *   - 深浅色统一为高透立体水晶胶囊滑块（深色下摒弃旧版扁平深蓝块，改为半透冰晶玻璃 + 弯月面高光穹顶 + 细亮折射边）；
 *   - 支持「点击丝滑飞跃」与「手指横向跟手拖拽滑块」双交互；
 *   - 切换或按住拖拽途中，水晶滑块按 iOS 26 液态透镜物理规律微幅浮起膨胀（`scaleX 1.078` / `scaleY 1.105`）并绽放柔光晕，落位平顺回弹。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PanResponder, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import { GlassSurface, shadowStyle, useTokens } from '@jingluo/ui-native'
import { ACCOUNT_TEST_IDS } from '@jingluo/ui-native/testIDs'

export interface AuthSegmentProps {
  readonly mode: 'login' | 'register'
  readonly loginLabel: string
  readonly registerLabel: string
  readonly onLogin: () => void
  readonly onRegister: () => void
  readonly disabled?: boolean
  readonly registerDisabled?: boolean
  readonly testIDLogin?: string
  readonly testIDRegister?: string
}

type AuthTabKey = 'login' | 'register'

interface TabRect {
  readonly x: number
  readonly width: number
}

const LIQUID_GLIDE_SPRING = {
  damping: 23,
  stiffness: 250,
  mass: 0.8,
} as const

export function AuthSegment(props: AuthSegmentProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthSegment {...props} /> : <ClassicAuthSegment {...props} />
}

function LiquidGlassAuthSegment(props: AuthSegmentProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const disabled = props.disabled === true

  const [tabLayouts, setTabLayouts] = useState<Partial<Record<AuthTabKey, TabRect>>>({})
  const indicatorX = useSharedValue(0)
  const fromX = useSharedValue(0)
  const toX = useSharedValue(0)
  const indicatorWidth = useSharedValue(0)
  const indicatorVisible = useSharedValue(0)
  const dragLift = useSharedValue(0)
  const initializedRef = useRef(false)
  const dragOriginXRef = useRef(0)

  const latestRef = useRef({
    mode: props.mode,
    disabled,
    registerDisabled: props.registerDisabled === true,
    reducedMotion,
    onLogin: props.onLogin,
    onRegister: props.onRegister,
    tabLayouts,
  })
  latestRef.current = {
    mode: props.mode,
    disabled,
    registerDisabled: props.registerDisabled === true,
    reducedMotion,
    onLogin: props.onLogin,
    onRegister: props.onRegister,
    tabLayouts,
  }

  const handleTabLayout = useCallback((key: AuthTabKey, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout
    setTabLayouts((prev) => {
      const curr = prev[key]
      if (curr !== undefined && curr.x === x && curr.width === width) {
        return prev
      }
      return { ...prev, [key]: { x, width } }
    })
  }, [])

  const activeRect = tabLayouts[props.mode]
  const measured = activeRect !== undefined && activeRect.width > 0

  useEffect(() => {
    if (activeRect === undefined || activeRect.width <= 0) {
      return
    }
    if (!initializedRef.current || reducedMotion) {
      initializedRef.current = true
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

  const canDragTrack = (): boolean => {
    const cur = latestRef.current
    return (
      !cur.disabled &&
      !cur.registerDisabled &&
      cur.tabLayouts.login !== undefined &&
      cur.tabLayouts.register !== undefined
    )
  }

  const shouldMovePan = (_evt: unknown, gestureState: { dx: number; dy: number }): boolean => {
    if (!canDragTrack()) {
      return false
    }
    return Math.abs(gestureState.dx) > 5 && Math.abs(gestureState.dx) > Math.abs(gestureState.dy) * 1.12
  }

  const trackPanResponder = useMemo(
    () =>
      PanResponder.create({
        // 冒泡阶段接管已选中水滴（其 Pressable 为 disabled，子层不抢 responder），未选中侧仍由子 Pressable 处理轻点
        onStartShouldSetPanResponder: () => canDragTrack(),
        onMoveShouldSetPanResponder: shouldMovePan,
        onMoveShouldSetPanResponderCapture: shouldMovePan,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          const cur = latestRef.current
          dragOriginXRef.current = cur.tabLayouts[cur.mode]?.x ?? indicatorX.value
          if (!cur.reducedMotion) {
            dragLift.value = withSpring(1, tokens.motion.springPress)
          }
        },
        onPanResponderMove: (_evt, gestureState) => {
          const { login, register } = latestRef.current.tabLayouts
          if (login === undefined || register === undefined) {
            return
          }
          const minX = Math.min(login.x, register.x)
          const maxX = Math.max(login.x, register.x)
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
          const { login, register } = cur.tabLayouts
          if (login === undefined || register === undefined) {
            return
          }
          const minX = Math.min(login.x, register.x)
          const maxX = Math.max(login.x, register.x)
          const projectedX = Math.min(maxX, Math.max(minX, dragOriginXRef.current + gestureState.dx))
          const midX = (login.x + register.x) * 0.5
          const movedEnough = Math.abs(gestureState.dx) > 6
          const targetKey: AuthTabKey = !movedEnough
            ? cur.mode
            : Math.abs(gestureState.vx) > 0.32
              ? gestureState.vx > 0
                ? 'register'
                : 'login'
              : projectedX >= midX
                ? 'register'
                : 'login'
          const targetRect = targetKey === 'register' ? register : login
          fromX.value = projectedX
          toX.value = targetRect.x
          indicatorX.value = cur.reducedMotion ? targetRect.x : withSpring(targetRect.x, LIQUID_GLIDE_SPRING)
          indicatorWidth.value = cur.reducedMotion ? targetRect.width : withSpring(targetRect.width, LIQUID_GLIDE_SPRING)
          if (targetKey !== cur.mode) {
            if (targetKey === 'register') {
              cur.onRegister()
            } else {
              cur.onLogin()
            }
          }
        },
        onPanResponderTerminate: () => {
          dragLift.value = withSpring(0, tokens.motion.springPress)
          const cur = latestRef.current
          const rect = cur.tabLayouts[cur.mode]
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
    const flightBell = 4 * p * (1 - p)
    // iOS 26 液态水滴透镜抬升：飞行与手指拖拽时浮起膨胀（微扩宽 + 拱起高度），落位贴合轨道
    const lift = Math.min(1, Math.max(flightBell, dragLift.value))
    return {
      opacity: indicatorVisible.value,
      width: indicatorWidth.value,
      transform: [
        { translateX: indicatorX.value },
        { scaleX: 1 + lift * 0.075 },
        { scaleY: 1 + lift * 0.105 },
      ],
    }
  })

  const haloStyle = useAnimatedStyle(() => {
    const span = Math.abs(toX.value - fromX.value)
    const rawP = span > 1 ? Math.abs(indicatorX.value - fromX.value) / span : 1
    const p = Math.min(1, Math.max(0, rawP))
    const flightBell = 4 * p * (1 - p)
    const lift = Math.min(1, Math.max(flightBell, dragLift.value))
    return {
      opacity: lift * 0.85,
    }
  })

  const tabs = [
    {
      key: 'login' as const,
      label: props.loginLabel,
      testID: props.testIDLogin ?? ACCOUNT_TEST_IDS.authSegmentLogin,
      onPress: props.onLogin,
    },
    {
      key: 'register' as const,
      label: props.registerLabel,
      testID: props.testIDRegister ?? ACCOUNT_TEST_IDS.authSegmentRegister,
      onPress: props.onRegister,
    },
  ]

  const selectedLabelColor = isDark ? '#ffffff' : tokens.color.text

  return (
    <View
      {...trackPanResponder.panHandlers}
      testID={ACCOUNT_TEST_IDS.authSegment}
      role="tablist"
      accessibilityRole="tablist"
      style={[
        styles.track,
        {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.045)',
          borderColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.03)',
        },
      ]}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.indicator,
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
          surfaceScope="nested"
          radius={tokens.radius.pill}
          fallbackBackgroundColor={isDark ? 'rgba(255, 255, 255, 0.13)' : '#ffffff'}
          borderColor={isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.035)'}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
      {tabs.map((tab) => {
        const selected = props.mode === tab.key
        const tabDisabled = disabled || (tab.key === 'register' && props.registerDisabled === true)
        return (
          <Pressable
            key={tab.key}
            testID={tab.testID}
            role="tab"
            accessibilityRole="tab"
            aria-selected={selected}
            accessibilityState={{ selected, disabled: !selected && tabDisabled }}
            accessibilityLabel={tab.label}
            disabled={selected || tabDisabled}
            onLayout={(event) => handleTabLayout(tab.key, event)}
            onPress={tab.onPress}
            style={({ pressed }) => [
              styles.tab,
              selected && !measured
                ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.168)' : tokens.color.bg }
                : null,
              pressed ? { opacity: 0.88 } : null,
            ]}
          >
            <Text
              maxFontSizeMultiplier={1.35}
              style={[
                styles.label,
                {
                  color: selected ? selectedLabelColor : tokens.color.textSecondary,
                  fontWeight: selected ? '600' : '500',
                },
              ]}
            >
              {tab.label}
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
    width: '100%',
    padding: 3.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  indicator: {
    position: 'absolute',
    top: 3.5,
    bottom: 3.5,
    left: 0,
    borderRadius: 999,
  },
  lensHalo: {
    position: 'absolute',
    top: -2,
    bottom: -2,
    left: -3,
    right: -3,
    borderRadius: 999,
  },
  tab: {
    flex: 1,
    minWidth: 0,
    minHeight: 36,
    paddingVertical: 7,
    paddingHorizontal: 8,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
})
