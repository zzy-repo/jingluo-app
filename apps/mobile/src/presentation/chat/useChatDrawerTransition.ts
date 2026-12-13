import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Gesture } from 'react-native-gesture-handler'
import {
  cancelAnimation,
  Easing,
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated'
import { useTokens, useUiTheme } from '@jingluo/ui-native'
import { drawerDragProgress, drawerReleaseTarget, drawerTouchAllowed } from './chatDrawerSwipe.js'
import { dismissKeyboard, subscribeToDrawerHardwareBack, supportsNativeDrawerSwipe } from './chatPlatformAdapter.js'

export const DRAWER_CHAT_CARD_RADIUS = 36
export const DRAWER_CHAT_CARD_SCALE_DELTA = 0.046

export const useChatDrawerTransition = (
  drawerWidth: number,
  screenWidth: number,
  screenFocused: boolean,
  handleHardwareBack = true,
) => {
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const liquidMode = useSharedValue(isLiquidGlass ? 1 : 0)
  useLayoutEffect(() => {
    liquidMode.value = isLiquidGlass ? 1 : 0
  }, [isLiquidGlass, liquidMode])
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const progress = useSharedValue(0)
  const target = useSharedValue(0)
  const revision = useSharedValue(0)
  const origin = useSharedValue(-1)
  const initialDelta = useSharedValue(0)
  const tappedAt = useSharedValue(0)
  const reducedMotion = useReducedMotion()
  const { drawerMs, easeDrawerBezier } = useTokens().motion
  const [x1, y1, x2, y2] = easeDrawerBezier

  const unmount = useCallback((serial: number) => {
    if (revision.value === serial) setMounted(false)
  }, [revision])
  const animate = useCallback((next: 0 | 1) => {
    'worklet'
    target.value = next
    const serial = ++revision.value
    cancelAnimation(progress)
    progress.value = withTiming(next, {
      duration: reducedMotion ? 0 : Math.round(drawerMs * Math.max(0.35, Math.abs(next - progress.value))),
      easing: Easing.bezier(x1, y1, x2, y2),
    }, (finished?: boolean) => {
      if (finished && next === 0 && revision.value === serial) {
        progress.value = 0
        runOnJS(unmount)(serial)
      }
    })
  }, [target, revision, progress, reducedMotion, drawerMs, x1, y1, x2, y2, unmount])
  const mark = useCallback((next: 0 | 1) => {
    setOpen(next === 1)
    if (next === 1) setMounted(true)
  }, [])
  const pendingOpen = useRef(false)
  const openFrameRef = useRef<number | null>(null)
  const panelCommitted = useSharedValue(false)
  useLayoutEffect(() => {
    panelCommitted.value = mounted
    if (!mounted || !pendingOpen.current) return
    pendingOpen.current = false

    const frame = requestAnimationFrame(() => {
      runOnUI(animate)(1)
    })
    openFrameRef.current = frame
    return () => {
      if (openFrameRef.current === frame) openFrameRef.current = null
      cancelAnimationFrame(frame)
    }
  }, [animate, mounted, panelCommitted])

  const requestOpen = useCallback(() => {
    mark(1)
    if (mounted) runOnUI(animate)(1)
    else pendingOpen.current = true
  }, [animate, mark, mounted])

  const makePan = useCallback((direction: 1 | -1, enabled: boolean, blocked?: SharedValue<boolean>) => Gesture.Pan()
    .enabled(enabled && supportsNativeDrawerSwipe())
    .maxPointers(1)
    .activeOffsetX(direction * 16)
    .failOffsetX(direction * -12)
    .failOffsetY([-9, 9])
    .onTouchesDown((event, manager) => {
      if (blocked?.value) {
        manager.fail()
        return
      }
      const x = event.allTouches[0]?.absoluteX ?? 0
      if (!drawerTouchAllowed(x, screenWidth, event.numberOfTouches)) manager.fail()
      tappedAt.value = Date.now()
    })
    .onTouchesMove((_event, manager) => {
      if (blocked?.value) {
        manager.fail()
        return
      }
      // A stationary long press belongs to native text selection, not the drawer.
      if (Date.now() - tappedAt.value > 300 && origin.value < 0) manager.fail()
    })
    .onStart((event) => {
      revision.value += 1
      cancelAnimation(progress)
      origin.value = progress.value
      initialDelta.value = event.translationX
      runOnJS(setMounted)(true)
    })
    .onUpdate((event) => {
      if (!panelCommitted.value) return
      progress.value = drawerDragProgress(origin.value, event.translationX - initialDelta.value, drawerWidth)
    })
    .onEnd((event, success) => {
      if (origin.value < 0) return
      const next = success ? drawerReleaseTarget(progress.value, event.velocityX) : (target.value === 1 ? 1 : 0)
      origin.value = -1
      if (next === 1 && !panelCommitted.value) {
        runOnJS(requestOpen)()
        return
      }
      animate(next)
      runOnJS(mark)(next)
    }), [animate, drawerWidth, screenWidth, initialDelta, mark, origin, panelCommitted, progress, requestOpen, revision, tappedAt, target])

  // Dispatch the same worklet for tap and drag, including reduced-motion handling.
  const openDrawer = useCallback(() => {
    dismissKeyboard()
    requestOpen()
  }, [requestOpen])
  const closeDrawer = useCallback(() => {
    pendingOpen.current = false
    if (openFrameRef.current !== null) {
      cancelAnimationFrame(openFrameRef.current)
      openFrameRef.current = null
    }
    mark(0)
    runOnUI(animate)(0)
  }, [mark, animate])
  useEffect(() => {
    return handleHardwareBack && open && screenFocused ? subscribeToDrawerHardwareBack(closeDrawer) : undefined
  }, [handleHardwareBack, open, screenFocused, closeDrawer])
  const dismissNow = useCallback(() => {
    pendingOpen.current = false
    if (openFrameRef.current !== null) {
      cancelAnimationFrame(openFrameRef.current)
      openFrameRef.current = null
    }
    runOnUI(() => {
      'worklet'
      ++revision.value
      origin.value = -1
      cancelAnimation(progress)
      progress.value = 0
      target.value = 0
    })()
    setOpen(false)
    setMounted(false)
  }, [origin, progress, revision, target])
  const chatStyle = useAnimatedStyle(
    () =>
      liquidMode.value > 0.5
        ? {
            transform: [
              { translateX: drawerWidth * progress.value },
              { scale: 1 - DRAWER_CHAT_CARD_SCALE_DELTA * progress.value },
            ],
            borderRadius: DRAWER_CHAT_CARD_RADIUS * progress.value,
          }
        : {
            transform: [{ translateX: drawerWidth * progress.value }],
            borderRadius: 0,
          },
    [drawerWidth, isLiquidGlass, liquidMode, progress],
  )
  const chatClipStyle = useAnimatedStyle(
    () => ({
      borderRadius: liquidMode.value > 0.5 ? DRAWER_CHAT_CARD_RADIUS * progress.value : 0,
    }),
    [isLiquidGlass, liquidMode, progress],
  )
  const drawerPanelStyle = useAnimatedStyle(
    () =>
      liquidMode.value > 0.5
        ? {
            opacity: 0.56 + 0.44 * progress.value,
            transform: [{ translateX: -drawerWidth * 0.22 * (1 - progress.value) }],
          }
        : {
            opacity: 1,
            transform: [{ translateX: 0 }],
          },
    [drawerWidth, isLiquidGlass, liquidMode, progress],
  )
  const maskStyle = useAnimatedStyle(() => ({ opacity: progress.value }), [progress])
  return { open, mounted, openDrawer, closeDrawer, dismissNow, chatStyle, chatClipStyle, drawerPanelStyle, maskStyle, makePan }
}
