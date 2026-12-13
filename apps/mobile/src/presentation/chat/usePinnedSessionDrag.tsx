import type { ReactNode } from 'react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native'
import { Gesture } from 'react-native-gesture-handler'
import {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated'

import type { SessionSummary } from './chatScreenModel.js'
import {
  clampPinnedDragOffset,
  computePinnedHoverIndex,
  computePinnedSiblingShift,
  moveArrayItem,
} from './chatDrawerViewModel.js'
import { supportsNativeDrawerSwipe, usesWebChatRenderer } from './chatPlatformAdapter.js'

const DraggingSessionIdContext = createContext<string | null>(null)

export const PinnedDraggingScope = DraggingSessionIdContext.Provider

export interface PinnedAwareCellRendererProps extends ViewProps {
  readonly item?: { readonly id?: string } | null
  readonly index?: number
  readonly style?: StyleProp<ViewStyle>
  readonly children?: ReactNode
}

/**
 * 模块级静态 Cell 包装组件（引用恒定，确保 SectionList 绝不因拖拽态变化而卸载重挂行子树）。
 * 仅在当前 Cell 对应正在拖拽的置顶会话时抬升 zIndex / elevation，使向下拖动也不会被后续兄弟 Cell 遮挡。
 */
export function PinnedAwareCellRenderer(props: PinnedAwareCellRendererProps): ReactNode {
  const draggingId = useContext(DraggingSessionIdContext)
  const { item, index: _index, style, children, ...rest } = props
  const isDragging = draggingId !== null && typeof item?.id === 'string' && item.id === draggingId
  return (
    <View {...rest} style={isDragging ? [style, cellStyles.draggingCell] : style}>
      {children}
    </View>
  )
}

const cellStyles = StyleSheet.create({
  draggingCell: {
    zIndex: 50,
    elevation: 8,
  },
})

export interface UsePinnedDrawerDragInput {
  readonly pinnedSessions: readonly SessionSummary[]
  readonly enabled: boolean
  readonly rowHeight: number
  readonly onReorderPinned?: ((orderedPinnedIds: readonly string[]) => void) | undefined
}

export interface PinnedDrawerDragController {
  readonly draggingSessionId: string | null
  readonly isDragging: boolean
  readonly enabled: boolean
  readonly pinnedCount: number
  readonly rowHeight: number
  readonly pinnedIndexById: ReadonlyMap<string, number>
  readonly activeIndex: SharedValue<number>
  readonly hoverIndex: SharedValue<number>
  readonly dragY: SharedValue<number>
  readonly beginDragOnJs: (sessionId: string) => void
  readonly finishDragOnJs: (fromIndex: number, toIndex: number) => void
}

export const usePinnedDrawerDragController = (
  input: UsePinnedDrawerDragInput,
): PinnedDrawerDragController => {
  const { pinnedSessions, rowHeight, onReorderPinned } = input
  const hasReorderHandler = onReorderPinned !== undefined
  const effectiveEnabled = input.enabled && hasReorderHandler && pinnedSessions.length >= 2

  const onReorderRef = useRef(onReorderPinned)
  onReorderRef.current = onReorderPinned

  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null)
  const activeIndex = useSharedValue(-1)
  const hoverIndex = useSharedValue(-1)
  const dragY = useSharedValue(0)

  const settlingTargetKeyRef = useRef<string | null>(null)
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const { pinnedIds, pinnedIndexById, pinnedKey } = useMemo(() => {
    const ids: string[] = []
    const indexMap = new Map<string, number>()
    for (let i = 0; i < pinnedSessions.length; i += 1) {
      const id = pinnedSessions[i]!.id
      ids.push(id)
      indexMap.set(id, i)
    }
    return {
      pinnedIds: ids,
      pinnedIndexById: indexMap,
      pinnedKey: ids.join('\u0001'),
    }
  }, [pinnedSessions])

  const pinnedIdsRef = useRef(pinnedIds)
  pinnedIdsRef.current = pinnedIds

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
  }, [])

  const resetSharedDragState = useCallback(() => {
    clearSettleTimer()
    settlingTargetKeyRef.current = null
    activeIndex.value = -1
    hoverIndex.value = -1
    dragY.value = 0
  }, [activeIndex, clearSettleTimer, dragY, hoverIndex])

  useLayoutEffect(() => {
    if (settlingTargetKeyRef.current !== null && settlingTargetKeyRef.current === pinnedKey) {
      resetSharedDragState()
      return
    }
    if (!effectiveEnabled && activeIndex.value !== -1) {
      resetSharedDragState()
      setDraggingSessionId(null)
    }
  }, [activeIndex, effectiveEnabled, pinnedKey, resetSharedDragState])

  useEffect(() => clearSettleTimer, [clearSettleTimer])

  const beginDragOnJs = useCallback(
    (sessionId: string) => {
      clearSettleTimer()
      settlingTargetKeyRef.current = null
      setDraggingSessionId(sessionId)
    },
    [clearSettleTimer],
  )

  const finishDragOnJs = useCallback(
    (fromIndex: number, toIndex: number) => {
      setDraggingSessionId(null)
      const currentIds = pinnedIdsRef.current
      const handler = onReorderRef.current
      if (
        handler === undefined ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex === toIndex ||
        fromIndex >= currentIds.length ||
        toIndex >= currentIds.length
      ) {
        resetSharedDragState()
        return
      }
      const nextOrderedIds = moveArrayItem(currentIds, fromIndex, toIndex)
      const nextKey = nextOrderedIds.join('\u0001')
      settlingTargetKeyRef.current = nextKey
      // 兜底保护：若外部未同步替换列表顺序，200ms 后自动释放位移锁。
      clearSettleTimer()
      settleTimerRef.current = setTimeout(() => {
        if (settlingTargetKeyRef.current === nextKey) {
          resetSharedDragState()
        }
      }, 200)
      handler(nextOrderedIds)
    },
    [clearSettleTimer, resetSharedDragState],
  )

  return useMemo(
    () => ({
      draggingSessionId,
      isDragging: draggingSessionId !== null,
      enabled: effectiveEnabled,
      pinnedCount: pinnedIds.length,
      rowHeight,
      pinnedIndexById,
      activeIndex,
      hoverIndex,
      dragY,
      beginDragOnJs,
      finishDragOnJs,
    }),
    [
      activeIndex,
      beginDragOnJs,
      dragY,
      draggingSessionId,
      effectiveEnabled,
      finishDragOnJs,
      hoverIndex,
      pinnedIds.length,
      pinnedIndexById,
      rowHeight,
    ],
  )
}

export interface UsePinnedRowDragBindingsInput {
  readonly sessionId: string
  readonly pinnedIndex: number
  readonly controller: PinnedDrawerDragController
}

export interface PinnedRowDragBindings {
  readonly canDrag: boolean
  readonly isDragging: boolean
  readonly nativeSwipeSupported: boolean
  readonly rowAnimatedStyle: ReturnType<typeof useAnimatedStyle>
  readonly rowLongPressPan: ReturnType<typeof Gesture.Pan>
  readonly pinHandlePan: ReturnType<typeof Gesture.Pan>
  readonly webPinHandleProps: Readonly<Record<string, unknown>>
  readonly consumeSuppressedPress: () => boolean
}

export const usePinnedRowDragBindings = (
  input: UsePinnedRowDragBindingsInput,
): PinnedRowDragBindings => {
  const { sessionId, pinnedIndex, controller } = input
  const {
    enabled,
    pinnedCount,
    rowHeight,
    activeIndex,
    hoverIndex,
    dragY,
    beginDragOnJs,
    finishDragOnJs,
  } = controller

  const canDrag = enabled && pinnedIndex >= 0 && pinnedCount >= 2
  const isDragging = controller.draggingSessionId === sessionId
  const nativeSwipeSupported = supportsNativeDrawerSwipe()

  const suppressPressUntilRef = useRef(0)
  const webCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      webCleanupRef.current?.()
      webCleanupRef.current = null
    }
  }, [])

  const handleRowDragStartJs = useCallback(
    (id: string) => {
      suppressPressUntilRef.current = Number.MAX_SAFE_INTEGER
      beginDragOnJs(id)
    },
    [beginDragOnJs],
  )

  const handleRowDragFinishJs = useCallback(
    (fromIdx: number, toIdx: number) => {
      suppressPressUntilRef.current = Date.now() + 240
      finishDragOnJs(fromIdx, toIdx)
    },
    [finishDragOnJs],
  )

  const consumeSuppressedPress = useCallback((): boolean => {
    if (Date.now() < suppressPressUntilRef.current) {
      if (suppressPressUntilRef.current !== Number.MAX_SAFE_INTEGER) {
        suppressPressUntilRef.current = 0
      }
      return true
    }
    return false
  }, [])

  const rowAnimatedStyle = useAnimatedStyle(() => {
    if (pinnedIndex < 0 || activeIndex.value < 0) {
      return {
        transform: [{ translateY: 0 }, { scale: 1 }],
      }
    }
    if (activeIndex.value === pinnedIndex) {
      return {
        transform: [{ translateY: dragY.value }, { scale: 1.02 }],
      }
    }
    const shift = computePinnedSiblingShift(pinnedIndex, activeIndex.value, hoverIndex.value, rowHeight)
    return {
      transform: [
        { translateY: withTiming(shift, { duration: 150, easing: Easing.out(Easing.cubic) }) },
        { scale: 1 },
      ],
    }
  }, [activeIndex, dragY, hoverIndex, pinnedIndex, rowHeight])

  const rowLongPressPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(canDrag && nativeSwipeSupported)
        .maxPointers(1)
        .activateAfterLongPress(200)
        .onStart(() => {
          if (activeIndex.value >= 0 && activeIndex.value !== pinnedIndex) return
          activeIndex.value = pinnedIndex
          hoverIndex.value = pinnedIndex
          dragY.value = 0
          runOnJS(handleRowDragStartJs)(sessionId)
        })
        .onUpdate((event) => {
          if (activeIndex.value !== pinnedIndex) return
          dragY.value = clampPinnedDragOffset(pinnedIndex, pinnedCount, rowHeight, event.translationY)
          hoverIndex.value = computePinnedHoverIndex(pinnedIndex, pinnedCount, rowHeight, event.translationY)
        })
        .onFinalize(() => {
          if (activeIndex.value !== pinnedIndex) return
          const toIdx = hoverIndex.value < 0 ? pinnedIndex : hoverIndex.value
          dragY.value = withTiming((toIdx - pinnedIndex) * rowHeight, { duration: 90 })
          runOnJS(handleRowDragFinishJs)(pinnedIndex, toIdx)
        }),
    [
      activeIndex,
      canDrag,
      dragY,
      handleRowDragFinishJs,
      handleRowDragStartJs,
      hoverIndex,
      nativeSwipeSupported,
      pinnedCount,
      pinnedIndex,
      rowHeight,
      sessionId,
    ],
  )

  const pinHandlePan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(canDrag && nativeSwipeSupported)
        .maxPointers(1)
        .activeOffsetY([-3, 3])
        .failOffsetX([-18, 18])
        .onStart(() => {
          if (activeIndex.value >= 0 && activeIndex.value !== pinnedIndex) return
          activeIndex.value = pinnedIndex
          hoverIndex.value = pinnedIndex
          dragY.value = 0
          runOnJS(handleRowDragStartJs)(sessionId)
        })
        .onUpdate((event) => {
          if (activeIndex.value !== pinnedIndex) return
          dragY.value = clampPinnedDragOffset(pinnedIndex, pinnedCount, rowHeight, event.translationY)
          hoverIndex.value = computePinnedHoverIndex(pinnedIndex, pinnedCount, rowHeight, event.translationY)
        })
        .onFinalize(() => {
          if (activeIndex.value !== pinnedIndex) return
          const toIdx = hoverIndex.value < 0 ? pinnedIndex : hoverIndex.value
          dragY.value = withTiming((toIdx - pinnedIndex) * rowHeight, { duration: 90 })
          runOnJS(handleRowDragFinishJs)(pinnedIndex, toIdx)
        }),
    [
      activeIndex,
      canDrag,
      dragY,
      handleRowDragFinishJs,
      handleRowDragStartJs,
      hoverIndex,
      nativeSwipeSupported,
      pinnedCount,
      pinnedIndex,
      rowHeight,
      sessionId,
    ],
  )

  const webPinHandleProps = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!canDrag || !usesWebChatRenderer()) {
      return {}
    }
    type WebPointerLike = {
      readonly clientY?: number
      readonly button?: number
      readonly stopPropagation?: () => void
      readonly preventDefault?: () => void
    }
    type WebEventHost = {
      readonly addEventListener?: (type: string, cb: (ev: WebPointerLike) => void) => void
      readonly removeEventListener?: (type: string, cb: (ev: WebPointerLike) => void) => void
    }
    return {
      dataSet: { pinDragHandle: '1' },
      onPointerDown: (startEvent: WebPointerLike) => {
        if (typeof startEvent.button === 'number' && startEvent.button !== 0) return
        const host = globalThis as unknown as WebEventHost
        if (typeof host.addEventListener !== 'function' || typeof host.removeEventListener !== 'function') {
          return
        }
        startEvent.stopPropagation?.()
        startEvent.preventDefault?.()
        webCleanupRef.current?.()

        const startY = startEvent.clientY ?? 0
        let started = false

        const beginIfNeeded = () => {
          if (started) return
          started = true
          activeIndex.value = pinnedIndex
          hoverIndex.value = pinnedIndex
          dragY.value = 0
          handleRowDragStartJs(sessionId)
        }

        const onMove = (moveEvent: WebPointerLike) => {
          const dy = (moveEvent.clientY ?? startY) - startY
          if (!started && Math.abs(dy) < 3) return
          beginIfNeeded()
          dragY.value = clampPinnedDragOffset(pinnedIndex, pinnedCount, rowHeight, dy)
          hoverIndex.value = computePinnedHoverIndex(pinnedIndex, pinnedCount, rowHeight, dy)
        }

        const cleanup = () => {
          host.removeEventListener?.('pointermove', onMove)
          host.removeEventListener?.('pointerup', onUp)
          host.removeEventListener?.('pointercancel', onUp)
          if (webCleanupRef.current === cleanup) {
            webCleanupRef.current = null
          }
        }

        const onUp = () => {
          cleanup()
          if (!started) return
          const toIdx = hoverIndex.value < 0 ? pinnedIndex : hoverIndex.value
          handleRowDragFinishJs(pinnedIndex, toIdx)
        }

        webCleanupRef.current = cleanup
        host.addEventListener('pointermove', onMove)
        host.addEventListener('pointerup', onUp)
        host.addEventListener('pointercancel', onUp)
      },
    }
  }, [
    activeIndex,
    canDrag,
    dragY,
    handleRowDragFinishJs,
    handleRowDragStartJs,
    hoverIndex,
    pinnedCount,
    pinnedIndex,
    rowHeight,
    sessionId,
  ])

  return {
    canDrag,
    isDragging,
    nativeSwipeSupported,
    rowAnimatedStyle,
    rowLongPressPan,
    pinHandlePan,
    webPinHandleProps,
    consumeSuppressedPress,
  }
}
