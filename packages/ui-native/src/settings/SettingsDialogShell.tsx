import { useUiTheme } from '../theme/useTokens.js'
import { ClassicSettingsDialogShell } from './SettingsDialogShellClassic.js'
/** Adaptive Liquid Glass 3.0 sheet aligned 1-to-1 with iOS 26 reference aesthetics & motion:
 *  - Continuous single-piece translucent frosted glass sheet from top 32dp rounded lip to bottom (zero mid-sheet dividing seams!)
 *  - Symmetrical single-row header: circular Liquid Glass `<` Back Orb (left) + centered title + circular `×` Close Orb (right), both with 1.18x gel press halo bloom
 *  - Silky 1:1 pull-down / swipe-down gesture to dismiss from the top grabber/header OR anywhere in the sheet body when scrolled to top (`scrollY <= 2`), including Android `ReactScrollView` early pull-lock so native scroll never steals downward dismissal
 *  - Full-feel directional subpage push/pop glide (cubic bezier 0.22,1,0.36,1)
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react'
import { presentation, presentationColors, sheetTopGap } from '@jingluo/design-tokens/presentation'
import {
  Animated,
  Easing,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from 'react-native'
import Reanimated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import { useGlassAmbientBackdrop, useGlassControlSheen } from '../components/GlassSurface.js'
import { useKeyboardInset } from '../components/useKeyboardInset.js'
import { IconCloseOutline16, IconChevronLeftOutline14 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { elevationStyle, isDomHost } from '../theme/elevation.js'
import { useTokens } from '../theme/useTokens.js'
import { pickTokens } from '../theme/tokens.js'

const metrics = pickTokens('light')

export const SETTINGS_DIALOG_TOP = 64
export const SETTINGS_DIALOG_RADIUS = Math.max(presentation.sheetRadius, 32)
export const SETTINGS_TITLE_TOP = 20
export const SETTINGS_TITLE_LINE = 24
export const SETTINGS_CLOSE_SIZE = 34
export const SETTINGS_CLOSE_TOP = 14
export const SETTINGS_CLOSE_RIGHT = 14
export const SETTINGS_CLOSE_FILL = presentationColors.light.close
export const SETTINGS_BACK_WIDTH = 34
export const SETTINGS_BACK_HEIGHT = 34
export const SETTINGS_BACK_LEFT = 14
export const SETTINGS_BACK_TOP = 14
export const SETTINGS_CONTENT_PADDING_H = 16
export const SETTINGS_CONTENT_TOP_WITH_BACK = 10
export const SETTINGS_CONTENT_TOP_NO_BACK = 10

export type SettingsBackVariant = 'link' | 'pill'

export interface SettingsSheetScrollBinding {
  readonly fitContent: boolean
  readonly scrollEnabled: boolean
  readonly overScrollMode: 'never'
  readonly bounces: false
  readonly scrollEventThrottle: 16
  readonly onLayout: (event: LayoutChangeEvent) => void
  readonly onContentSizeChange: (width: number, height: number) => void
  readonly onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void
  readonly reportScrollOffset: (offsetY: number) => void
}

const DEFAULT_SCROLL_BINDING: SettingsSheetScrollBinding = {
  fitContent: false,
  scrollEnabled: true,
  overScrollMode: 'never',
  bounces: false,
  scrollEventThrottle: 16,
  onLayout: () => undefined,
  onContentSizeChange: () => undefined,
  onScroll: () => undefined,
  reportScrollOffset: () => undefined,
}

const SettingsSheetScrollContext = createContext<SettingsSheetScrollBinding>(DEFAULT_SCROLL_BINDING)

/**
 * 供 `scrollContent={false}` 的自定义内部 `ScrollView`（如认证页、模型页、钱包页）绑定滚动属性与偏移：
 * 1. 内容未超出面板高度时自动置 `scrollEnabled={false}`，防止 Android 原生 `ReactScrollView` 抢夺垂直触控；
 * 2. 列表在顶部（`offsetY <= 2`）且手指向下拉动时提前锁定原生滚动，使整张液态玻璃弹层任意位置均可丝滑跟手下拉关闭。
 */
export function useSettingsSheetScrollBinding(): SettingsSheetScrollBinding {
  return useContext(SettingsSheetScrollContext)
}

/** 兼容仅上报偏移量的轻量钩子。 */
export function useSettingsSheetScrollReporter(): (offsetY: number) => void {
  return useContext(SettingsSheetScrollContext).reportScrollOffset
}

export interface SettingsDialogShellProps {
  readonly title: string
  readonly onClose: () => void
  readonly onBack?: (() => void) | null
  readonly backVariant?: SettingsBackVariant
  readonly backLabel?: string
  readonly backTestID?: string
  readonly closeLabel?: string
  readonly bottomInset?: number
  readonly testID?: string
  readonly children: ReactNode
  readonly scrollContent?: boolean
  readonly opaqueBackdrop?: boolean
  readonly topInset?: number
  readonly contentKey?: string
  readonly contentDirection?: -1 | 1
  readonly restoreContentScroll?: boolean
  readonly fitContent?: boolean
}

export function SettingsDialogShell(props: SettingsDialogShellProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassSettingsDialogShell {...props} /> : <ClassicSettingsDialogShell {...props} />
}

function LiquidGlassSettingsDialogShell(props: SettingsDialogShellProps) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const sheetAmbient = useGlassAmbientBackdrop(isDark)
  const orbSheen = useGlassControlSheen(isDark, 'clear')
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const fitContent = props.fitContent === true
  const keyboardInset = useKeyboardInset()

  const progress = useRef(new Animated.Value(1)).current
  const previousContentKey = useRef(props.contentKey)
  const direction = props.contentDirection ?? 1
  const pageOffsets = useRef(new Map<string, number>())
  const scrollOffsetYRef = useRef(0)
  const viewportHeightRef = useRef(0)
  const contentHeightRef = useRef(0)
  const [contentOverflows, setContentOverflows] = useState(true)
  const [pullScrollLocked, setPullScrollLocked] = useState(false)
  const pullScrollLockedRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncOverflowFlag = useCallback(() => {
    const vh = viewportHeightRef.current
    const ch = contentHeightRef.current
    if (vh <= 0 || ch <= 0) {
      return
    }
    const next = ch > vh + 2
    setContentOverflows((prev) => (prev === next ? prev : next))
  }, [])

  const setPullLocked = useCallback((locked: boolean) => {
    if (pullScrollLockedRef.current === locked) {
      return
    }
    pullScrollLockedRef.current = locked
    setPullScrollLocked(locked)
  }, [])

  const scrollKey = props.restoreContentScroll === true ? props.contentKey : undefined
  const initialOffset = useMemo(
    () =>
      scrollKey === undefined
        ? undefined
        : {
            x: 0,
            y: pageOffsets.current.get(scrollKey) ?? 0,
          },
    [scrollKey],
  )

  const reportScrollOffset = useCallback((offsetY: number) => {
    scrollOffsetYRef.current = Math.max(0, offsetY)
  }, [])

  useEffect(() => {
    scrollOffsetYRef.current = initialOffset?.y ?? 0
    setPullLocked(false)
  }, [initialOffset, props.contentKey, setPullLocked])

  const scrollBinding: SettingsSheetScrollBinding = useMemo(
    () => ({
      fitContent,
      scrollEnabled: contentOverflows && !pullScrollLocked,
      overScrollMode: 'never',
      bounces: false,
      scrollEventThrottle: 16,
      onLayout: (event: LayoutChangeEvent) => {
        viewportHeightRef.current = event.nativeEvent.layout.height
        syncOverflowFlag()
      },
      onContentSizeChange: (_w: number, height: number) => {
        contentHeightRef.current = height
        syncOverflowFlag()
      },
      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        reportScrollOffset(event.nativeEvent.contentOffset.y)
      },
      reportScrollOffset,
    }),
    [contentOverflows, fitContent, pullScrollLocked, reportScrollOffset, syncOverflowFlag],
  )

  // 右上角 `×` 与左上角 `<` 对称 34×34 水晶圆钮（无双层外溢光环，切页自动复位缩放防卡死放大）
  const closeScale = useSharedValue(1)
  const closeAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: closeScale.value }],
    }
  }, [closeScale])

  const backScale = useSharedValue(1)
  const backAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: backScale.value }],
    }
  }, [backScale])

  const hasBack = (props.onBack ?? null) !== null
  useEffect(() => {
    backScale.value = 1
    closeScale.value = 1
  }, [backScale, closeScale, hasBack, props.contentKey])

  const restoreWebScroll = useCallback(
    (scrollView: ComponentRef<typeof ScrollView> | null) => {
      if (initialOffset && initialOffset.y > 0) {
        scrollView?.scrollTo({ y: initialOffset.y, animated: false })
      }
    },
    [initialOffset],
  )

  useLayoutEffect(() => {
    const changed = previousContentKey.current !== props.contentKey
    previousContentKey.current = props.contentKey
    if (reducedMotion) {
      progress.setValue(1)
      return
    }
    if (!changed) {
      return
    }
    progress.setValue(0)
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: 270,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [props.contentKey, progress, reducedMotion])

  const slideSpan = Math.round(Math.min(136, Math.max(84, windowWidth * 0.34)))
  const motionStyle =
    props.contentKey === undefined || reducedMotion
      ? null
      : {
          opacity: progress.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0.18, 0.72, 1] }),
          transform: [
            {
              translateX: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [slideSpan * direction, 0],
              }),
            },
          ],
        }

  const bottomInset = props.bottomInset ?? 0
  const onBack = props.onBack ?? null
  const topGap = Math.min(
    SETTINGS_DIALOG_TOP,
    Math.max(props.topInset ?? 0, sheetTopGap(windowHeight, bottomInset)),
  )

  // ── 1:1 跟手下滑关闭手势（支持顶栏/抓手区任意位置下拉，以及列表处于顶部时全屏任意位置下拉） ──
  const dragY = useRef(new Animated.Value(0)).current
  const isDismissingRef = useRef(false)
  const startedInHeaderRef = useRef(false)
  const touchProbeRef = useRef<{ x: number; y: number; canPull: boolean } | null>(null)
  const topGapRef = useRef(topGap)
  topGapRef.current = topGap
  const sheetTopYRef = useRef(topGap)
  const windowHeightRef = useRef(windowHeight)
  windowHeightRef.current = windowHeight
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const reducedMotionRef = useRef(reducedMotion)
  reducedMotionRef.current = reducedMotion

  const settleSheetBack = useCallback(() => {
    setPullLocked(false)
    Animated.spring(dragY, {
      toValue: 0,
      damping: 26,
      stiffness: 290,
      mass: 0.82,
      useNativeDriver: true,
    }).start()
  }, [dragY, setPullLocked])

  const dismissSheetDownward = useCallback(() => {
    if (isDismissingRef.current) {
      return
    }
    isDismissingRef.current = true
    const targetY = Math.max(440, windowHeightRef.current)
    if (reducedMotionRef.current) {
      onCloseRef.current()
      setTimeout(() => {
        if (mountedRef.current) {
          isDismissingRef.current = false
          setPullLocked(false)
          dragY.setValue(0)
        }
      }, 360)
      return
    }
    Animated.timing(dragY, {
      toValue: targetY,
      duration: 185,
      easing: Easing.bezier(0.32, 0, 0.67, 0),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) {
        onCloseRef.current()
      }
      // 保持 dragY 停在底部直至路由卸载，杜绝异步 dismiss 过渡帧闪回顶部
      setTimeout(() => {
        if (mountedRef.current) {
          isDismissingRef.current = false
          setPullLocked(false)
          dragY.setValue(0)
        }
      }, 360)
    })
  }, [dragY, setPullLocked])

  const handleTouchStartCapture = useCallback(
    (evt: GestureResponderEvent) => {
      const { pageX, pageY } = evt.nativeEvent
      const localY = pageY - sheetTopYRef.current
      const inHeader = localY >= -8 && localY <= 68
      startedInHeaderRef.current = inHeader
      touchProbeRef.current = {
        x: pageX,
        y: pageY,
        canPull: inHeader || scrollOffsetYRef.current <= 2 || !contentOverflows,
      }
    },
    [contentOverflows],
  )

  const handleTouchMoveCapture = useCallback(
    (evt: GestureResponderEvent) => {
      if (isDismissingRef.current) {
        return
      }
      const probe = touchProbeRef.current
      if (probe === null || !probe.canPull) {
        return
      }
      const dx = evt.nativeEvent.pageX - probe.x
      const dy = evt.nativeEvent.pageY - probe.y
      // 在 Android 原生 ScrollView 达到 8dp mTouchSlop 拦截前提前锁定滚动，确保下拉手势由弹层接管
      if (dy > 3 && dy > Math.abs(dx) * 1.25) {
        setPullLocked(true)
      }
    },
    [setPullLocked],
  )

  const handleTouchFinishCapture = useCallback(() => {
    touchProbeRef.current = null
    if (!isDismissingRef.current) {
      setPullLocked(false)
    }
  }, [setPullLocked])

  const sheetPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: (evt) => {
          const localY = evt.nativeEvent.pageY - sheetTopYRef.current
          startedInHeaderRef.current = localY >= -8 && localY <= 68
          return false
        },
        onMoveShouldSetPanResponderCapture: (_evt, gestureState) => {
          if (isDismissingRef.current) {
            return false
          }
          const { dx, dy } = gestureState
          // 仅拦截明确向下的拖拽手势，绝不干扰点击、输入框聚焦、分段器左右滑动或向上滚屏
          if (dy <= 8 || dy <= Math.abs(dx) * 1.28) {
            return false
          }
          return startedInHeaderRef.current || scrollOffsetYRef.current <= 2 || pullScrollLockedRef.current
        },
        onPanResponderGrant: () => {
                setPullLocked(true)
          dragY.stopAnimation()
        },
        onPanResponderMove: (_evt, gestureState) => {
          if (isDismissingRef.current) {
            return
          }
          const { dy } = gestureState
          if (dy >= 0) {
            dragY.setValue(dy)
          } else {
            // 向上轻拉时提供柔和 iOS 橡皮筋阻尼
            const dampedUp = -Math.min(16, Math.sqrt(-dy) * 2.1)
            dragY.setValue(dampedUp)
          }
        },
        onPanResponderRelease: (_evt, gestureState) => {
          touchProbeRef.current = null
          const threshold = Math.min(104, Math.max(68, windowHeightRef.current * 0.13))
          if (gestureState.dy > threshold || (gestureState.dy > 26 && gestureState.vy > 0.65)) {
            dismissSheetDownward()
          } else {
            settleSheetBack()
          }
        },
        onPanResponderTerminate: () => {
          touchProbeRef.current = null
          if (!isDismissingRef.current) {
            settleSheetBack()
          }
        },
      }),
    [dismissSheetDownward, dragY, setPullLocked, settleSheetBack],
  )

  const sheetFadeSpan = Math.max(420, windowHeight)
  const dialogDragOpacity = dragY.interpolate({
    inputRange: [0, sheetFadeSpan * 0.72, sheetFadeSpan],
    outputRange: [1, 0.9, 0],
    extrapolate: 'clamp',
  })

  const webGlassSheetStyle: ViewStyle | null = isDomHost()
    ? ({
        backdropFilter: 'blur(28px) saturate(135%)',
        WebkitBackdropFilter: 'blur(28px) saturate(135%)',
      } as unknown as ViewStyle)
    : null

  const orbFill = isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(255, 255, 255, 0.96)'
  const orbBorder = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.04)'

  const effectiveKeyboardInset = fitContent ? keyboardInset : 0
  const maxFitSheetHeight = Math.max(240, windowHeight - topGap - effectiveKeyboardInset)

  return (
    <SettingsSheetScrollContext.Provider value={scrollBinding}>
      <View
        style={[
          styles.root,
          fitContent ? styles.rootFitContent : null,
          props.opaqueBackdrop
            ? { backgroundColor: isDark ? 'rgba(0, 0, 0, 0.44)' : 'rgba(0, 0, 0, 0.16)' }
            : null,
        ]}
      >
        <Pressable
          testID={testId('settings', 'dialogBackdrop')}
          accessible={false}
          onPress={props.onClose}
          style={fitContent ? { flexGrow: 1, flexShrink: 1, minHeight: topGap } : { height: topGap }}
        />
        <Animated.View
          onLayout={(event) => {
            sheetTopYRef.current = event.nativeEvent.layout.y
          }}
          onTouchStartCapture={handleTouchStartCapture}
          onTouchMoveCapture={handleTouchMoveCapture}
          onTouchEndCapture={handleTouchFinishCapture}
          onTouchCancel={handleTouchFinishCapture}
          {...sheetPanResponder.panHandlers}
          testID={props.testID ?? testId('settings', 'dialog')}
          style={[
            fitContent ? styles.dialogFitContent : styles.dialog,
            webGlassSheetStyle,
            {
              ...(fitContent
                ? {
                    maxHeight: maxFitSheetHeight,
                    marginBottom: effectiveKeyboardInset,
                    paddingBottom: effectiveKeyboardInset > 0 ? 10 : Math.max(16, bottomInset + 10),
                  }
                : {
                    paddingBottom: Math.max(0, bottomInset),
                  }),
              backgroundColor: isDark ? 'rgba(30, 30, 30, 0.92)' : 'rgba(248, 248, 248, 0.92)',
              borderTopWidth: StyleSheet.hairlineWidth,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.88)',
              borderTopLeftRadius: SETTINGS_DIALOG_RADIUS,
              borderTopRightRadius: SETTINGS_DIALOG_RADIUS,
              opacity: dialogDragOpacity,
              transform: [{ translateY: dragY }],
            },
            elevationStyle({
              color: isDark ? '#000000' : '#0f172a',
              offsetHeight: -10,
              radius: 28,
              opacity: isDark ? 0.36 : 0.12,
              elevation: 0,
            }),
          ]}
        >
          {/* 贯通整张液态玻璃面板（含顶栏与主体）的一体式冰晶光泽层，彻底消除顶栏下方的水平分界线 */}
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {sheetAmbient}
          </View>

          {/* 顶部下拉关闭指示胶囊条（Liquid Glass Grabber Pill） */}
          <View pointerEvents="none" style={styles.grabberRow}>
            <View
              style={[
                styles.grabberPill,
                {
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
                },
              ]}
            />
          </View>

          {/* 单行对称顶栏：左 `<` 水晶返回球 + 居中标题 + 右 `×` 水晶关闭球 */}
          <View style={styles.header}>
            <Text accessibilityRole="header" numberOfLines={1} style={[tokens.type.title, styles.title, { color: tokens.color.text }]}>
              {props.title}
            </Text>
          </View>

          {onBack === null ? null : (
            <Pressable
              testID={props.backTestID ?? testId('settings', 'dialogBack')}
              accessibilityRole="button"
              accessibilityLabel={props.backLabel ?? '返回'}
              onPress={() => {
                backScale.value = 1
                onBack()
              }}
              onPressIn={() => {
                backScale.value = reducedMotion ? 0.95 : withSpring(0.95, tokens.motion.springPress)
              }}
              onPressOut={() => {
                backScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
              }}
              hitSlop={8}
              style={styles.backOrb}
            >
              <Reanimated.View
                style={[
                  styles.orbCircle,
                  {
                    backgroundColor: orbFill,
                    borderWidth: 1,
                    borderColor: orbBorder,
                    overflow: 'hidden',
                  },
                  isDark ? null : styles.lightOrbShadow,
                  backAnimatedStyle,
                ]}
              >
                {orbSheen}
                <IconChevronLeftOutline14 size={16} color={tokens.color.text} />
              </Reanimated.View>
            </Pressable>
          )}

          <Pressable
            testID={testId('settings', 'dialogClose')}
            accessibilityRole="button"
            accessibilityLabel={props.closeLabel ?? '关闭'}
            onPress={() => {
              closeScale.value = 1
              props.onClose()
            }}
            onPressIn={() => {
              closeScale.value = reducedMotion ? 0.95 : withSpring(0.95, tokens.motion.springPress)
            }}
            onPressOut={() => {
              closeScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
            }}
            hitSlop={8}
            style={styles.closeOrb}
          >
            <Reanimated.View
              style={[
                styles.orbCircle,
                {
                  backgroundColor: orbFill,
                  borderWidth: 1,
                  borderColor: orbBorder,
                  overflow: 'hidden',
                },
                isDark ? null : styles.lightOrbShadow,
                closeAnimatedStyle,
              ]}
            >
              {orbSheen}
              <IconCloseOutline16 size={16} color={tokens.color.text} />
            </Reanimated.View>
          </Pressable>

          <Animated.View style={[fitContent ? styles.scrollFitContent : styles.scroll, motionStyle]}>
            {props.scrollContent === false ? (
              <View style={fitContent ? styles.bodyFitContent : styles.body}>{props.children}</View>
            ) : (
              <ScrollView
                key={props.contentKey}
                scrollEnabled={scrollBinding.scrollEnabled}
                overScrollMode={scrollBinding.overScrollMode}
                bounces={scrollBinding.bounces}
                onLayout={scrollBinding.onLayout}
                onContentSizeChange={scrollBinding.onContentSizeChange}
                {...(scrollKey === undefined
                  ? {
                      scrollEventThrottle: 16,
                      onScroll: scrollBinding.onScroll,
                    }
                  : {
                      ...(isDomHost() ? { ref: restoreWebScroll } : { contentOffset: initialOffset }),
                      scrollEventThrottle: 16,
                      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
                        const y = Math.max(0, event.nativeEvent.contentOffset.y)
                        pageOffsets.current.set(scrollKey, y)
                        reportScrollOffset(y)
                      },
                    })}
                testID={props.testID === undefined ? testId('settings', 'dialogContent') : undefined}
                style={fitContent ? styles.scrollFitContent : styles.scroll}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={[
                  styles.content,
                  {
                    paddingTop: onBack === null ? SETTINGS_CONTENT_TOP_NO_BACK : SETTINGS_CONTENT_TOP_WITH_BACK,
                    ...(fitContent ? { paddingBottom: 6 } : {}),
                  },
                ]}
              >
                {props.children}
              </ScrollView>
            )}
          </Animated.View>
        </Animated.View>
      </View>
    </SettingsSheetScrollContext.Provider>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  rootFitContent: {
    justifyContent: 'flex-end',
  },
  dialog: {
    flex: 1,
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },
  dialogFitContent: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },

  grabberRow: {
    paddingTop: 8,
    paddingBottom: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grabberPill: {
    width: 38,
    height: 4.5,
    borderRadius: 999,
  },
  header: {
    flexShrink: 0,
    minHeight: 46,
    paddingHorizontal: 58,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 17,
    lineHeight: SETTINGS_TITLE_LINE,
    fontWeight: '600',
    textAlign: 'center',
  },
  backOrb: {
    position: 'absolute',
    top: 13,
    left: 10,
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  closeOrb: {
    position: 'absolute',
    top: 13,
    right: 10,
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  lightOrbShadow: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 0,
  },
  orbCircle: {
    width: SETTINGS_CLOSE_SIZE,
    height: SETTINGS_CLOSE_SIZE,
    borderRadius: SETTINGS_CLOSE_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollFitContent: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  bodyFitContent: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  content: {
    paddingHorizontal: SETTINGS_CONTENT_PADDING_H,
    paddingBottom: metrics.space.xxl,
    gap: 24,
  },
})
