import { useEffect, useId, useMemo, useRef, useSyncExternalStore, type ComponentRef, type ReactNode, type RefObject } from 'react'
import { BackHandler, Platform, StyleSheet, useWindowDimensions, View } from 'react-native'
import { BlurTargetView, BlurView } from 'expo-blur'
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler'
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from 'react-native-reanimated'
import { useTokens } from '@jingluo/ui-native'

export interface FullscreenZoomModalProps {
  readonly visible: boolean
  readonly title?: string
  readonly onClose: () => void
  readonly minScale?: number
  readonly maxScale?: number
  readonly initialScale?: number
  readonly children: ReactNode
}

interface ActiveZoomEntry {
  readonly id: string
  readonly onClose: () => void
  readonly minScale: number
  readonly maxScale: number
  readonly initialScale: number
  readonly children: ReactNode
}

let activeEntries: ActiveZoomEntry[] = []
const listeners = new Set<() => void>()

function emitZoomChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

function subscribeZoom(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function peekActiveZoom(): ActiveZoomEntry | null {
  return activeEntries.length > 0 ? activeEntries[activeEntries.length - 1] ?? null : null
}

function upsertZoomEntry(entry: ActiveZoomEntry): void {
  const index = activeEntries.findIndex((item) => item.id === entry.id)
  if (index >= 0) {
    const next = activeEntries.slice()
    next[index] = entry
    activeEntries = next
  } else {
    activeEntries = [...activeEntries, entry]
  }
  emitZoomChange()
}

function removeZoomEntry(id: string): void {
  const next = activeEntries.filter((item) => item.id !== id)
  if (next.length !== activeEntries.length) {
    activeEntries = next
    emitZoomChange()
  }
}

export { BlurTargetView }

export type BlurTargetRef = ComponentRef<typeof View>

function FullscreenZoomOverlay({
  entry,
  blurTarget,
}: {
  readonly entry: ActiveZoomEntry
  readonly blurTarget: RefObject<BlurTargetRef | null>
}): ReactNode {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()

  const scale = useSharedValue(entry.initialScale)
  const savedScale = useSharedValue(entry.initialScale)
  const translateX = useSharedValue(0)
  const translateY = useSharedValue(0)
  const savedX = useSharedValue(0)
  const savedY = useSharedValue(0)
  const contentW = useSharedValue(0)
  const contentH = useSharedValue(0)
  const viewportW = useSharedValue(windowWidth)
  const viewportH = useSharedValue(windowHeight)

  const onCloseRef = useRef(entry.onClose)
  onCloseRef.current = entry.onClose

  useEffect(() => {
    viewportW.value = windowWidth
    viewportH.value = windowHeight
  }, [viewportW, viewportH, windowWidth, windowHeight])

  useEffect(() => {
    scale.value = entry.initialScale
    savedScale.value = entry.initialScale
    translateX.value = 0
    translateY.value = 0
    savedX.value = 0
    savedY.value = 0
  }, [entry.id, entry.initialScale, scale, savedScale, translateX, translateY, savedX, savedY])

  useEffect(() => {
    if (Platform.OS === 'web') return undefined
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onCloseRef.current()
      return true
    })
    return () => sub.remove()
  }, [])

  const closeFromWorklet = () => {
    onCloseRef.current()
  }

  const gesture = useMemo(() => {
    const pinch = Gesture.Pinch()
      .onStart(() => {
        'worklet'
        savedScale.value = scale.value
      })
      .onUpdate((event) => {
        'worklet'
        const next = savedScale.value * event.scale
        scale.value = Math.min(entry.maxScale, Math.max(entry.minScale, next))
      })
      .onEnd(() => {
        'worklet'
        savedScale.value = scale.value
      })

    const pan = Gesture.Pan()
      .minPointers(1)
      .maxPointers(1)
      .minDistance(4)
      .onStart(() => {
        'worklet'
        savedX.value = translateX.value
        savedY.value = translateY.value
      })
      .onUpdate((event) => {
        'worklet'
        translateX.value = savedX.value + event.translationX
        translateY.value = savedY.value + event.translationY
      })
      .onEnd(() => {
        'worklet'
        savedX.value = translateX.value
        savedY.value = translateY.value
      })

    const backdropTap = Gesture.Tap()
      .maxDuration(260)
      .maxDistance(10)
      .onEnd((event, success) => {
        'worklet'
        if (!success) return
        const halfW = (contentW.value * scale.value) / 2
        const halfH = (contentH.value * scale.value) / 2
        const centerX = viewportW.value / 2 + translateX.value
        const centerY = viewportH.value / 2 + translateY.value
        const inside =
          halfW > 0 &&
          halfH > 0 &&
          Math.abs(event.x - centerX) <= halfW &&
          Math.abs(event.y - centerY) <= halfH
        if (!inside) {
          runOnJS(closeFromWorklet)()
        }
      })

    return Gesture.Simultaneous(pinch, pan, backdropTap)
  }, [
    entry.maxScale,
    entry.minScale,
    scale,
    savedScale,
    translateX,
    translateY,
    savedX,
    savedY,
    contentW,
    contentH,
    viewportW,
    viewportH,
  ])

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }))

  const dark = tokens.scheme === 'dark'
  const veilColor = dark ? 'rgba(18, 22, 32, 0.36)' : 'rgba(255, 255, 255, 0.38)'

  return (
    <View style={[StyleSheet.absoluteFill, styles.hostOverlay]} pointerEvents="auto">
      <BlurView
        blurTarget={blurTarget}
        blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined}
        tint={dark ? 'dark' : 'light'}
        intensity={55}
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: veilColor }]} />
      <GestureHandlerRootView style={styles.root}>
        <GestureDetector gesture={gesture}>
          <View
            style={styles.canvas}
            onLayout={(event) => {
              viewportW.value = event.nativeEvent.layout.width
              viewportH.value = event.nativeEvent.layout.height
            }}
          >
            <Animated.View style={[styles.stage, animatedStyle]}>
              <View
                pointerEvents="none"
                onLayout={(event) => {
                  contentW.value = event.nativeEvent.layout.width
                  contentH.value = event.nativeEvent.layout.height
                }}
              >
                {entry.children}
              </View>
            </Animated.View>
          </View>
        </GestureDetector>
      </GestureHandlerRootView>
    </View>
  )
}

/**
 * 根级全屏缩放查看器宿主（挂载在与 `<BlurTargetView>` 同级的根布局中，使 Android 12+/13 原生 `BlurView`
 * 能直接采样底层聊天页实现实时高斯模糊背景）。
 */
export function FullscreenZoomHost({
  blurTarget,
}: {
  readonly blurTarget: RefObject<BlurTargetRef | null>
}): ReactNode {
  const active = useSyncExternalStore(subscribeZoom, peekActiveZoom, peekActiveZoom)
  if (active === null) return null
  return <FullscreenZoomOverlay entry={active} blurTarget={blurTarget} />
}

/**
 * 纯净全屏缩放与自由拖动查看器（供 Mermaid、纯 SVG 与 Markdown 表格共用）。
 * - 无多余顶部/底部控件，仅展示目标内容与高斯模糊亮色背景；
 * - 基于 `react-native-gesture-handler` + `react-native-reanimated` 在 UI 线程原生运行双指捏合缩放与单指拖动；
 * - 点击内容区外围边缘背景或按系统返回键直接退出。
 */
export function FullscreenZoomModal({
  visible,
  onClose,
  minScale = 0.5,
  maxScale = 4,
  initialScale = 1,
  children,
}: FullscreenZoomModalProps): ReactNode {
  const id = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!visible) {
      removeZoomEntry(id)
      return undefined
    }
    upsertZoomEntry({
      id,
      onClose: () => onCloseRef.current(),
      minScale,
      maxScale,
      initialScale,
      children,
    })
    return undefined
  }, [id, visible, minScale, maxScale, initialScale, children])

  useEffect(() => () => removeZoomEntry(id), [id])

  return null
}

const styles = StyleSheet.create({
  hostOverlay: {
    zIndex: 999,
    elevation: 24,
  },
  root: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  canvas: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  stage: {
    alignItems: 'center',
    justifyContent: 'center',
  },
})
