import type { ReactNode } from 'react'
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import {
  Animated,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Reanimated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedReaction,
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

const PinnedDragCellContext = createContext<SharedValue<string> | null>(null)

export const PinnedDraggingScope = PinnedDragCellContext.Provider

export interface PinnedAwareCellRendererProps extends ViewProps {
  readonly item?: { readonly id?: string; readonly pinnedAt?: unknown } | null
  readonly index?: number
  readonly style?: StyleProp<ViewStyle>
  readonly children?: ReactNode
}

function PinnedCellContainer(props: {
  readonly sessionId: string
  readonly activeCellId: SharedValue<string>
  readonly style?: StyleProp<ViewStyle>
  readonly children?: ReactNode
  readonly restProps: ViewProps
}): ReactNode {
  const { sessionId, activeCellId, style, children, restProps } = props
  const cellAnimatedStyle = useAnimatedStyle(() => {
    const elevated = activeCellId.value === sessionId
    return {
      zIndex: elevated ? 50 : 0,
      elevation: elevated ? 8 : 0,
    }
  }, [activeCellId, sessionId])

  return (
    <Reanimated.View {...restProps} style={[cellStyles.pinnedCellBase, style, cellAnimatedStyle]}>
      {children}
    </Reanimated.View>
  )
}

/**
 * 模块级静态 Cell 包装组件（引用恒定，确保 SectionList 绝不因拖拽态变化而卸载重挂行子树）。
 * - 非置顶普通行与分组头尾直接走纯 `<View>`，零 Reanimated 节点开销；
 * - 置顶会话 Cell 通过 UI 线程 `SharedValue` 即刻抬升 `zIndex: 50`，并在松手吸附全周期保持置顶不被兄弟行遮挡，全程 0 React 重渲染。
 */
export function PinnedAwareCellRenderer(props: PinnedAwareCellRendererProps): ReactNode {
  const activeCellId = useContext(PinnedDragCellContext)
  const { item, index: _index, style, children, ...rest } = props
  const isPinnedItem =
    activeCellId !== null &&
    typeof item?.id === 'string' &&
    typeof item.pinnedAt === 'number'

  if (!isPinnedItem) {
    return (
      <View {...rest} style={style}>
        {children}
      </View>
    )
  }

  return (
    <PinnedCellContainer
      sessionId={item.id!}
      activeCellId={activeCellId}
      style={style}
      restProps={rest}
    >
      {children}
    </PinnedCellContainer>
  )
}

const cellStyles = StyleSheet.create({
  pinnedCellBase: {
    position: 'relative',
  },
})

const flushWebReanimatedMappersSync = (): void => {
  if (!usesWebChatRenderer()) return
  const host = globalThis as { readonly __mapperRun?: () => void }
  host.__mapperRun?.()
}

const PIN_LONG_PRESS_MS = 200
const PIN_SIBLING_SHIFT_MS = 125
const PIN_LIFT_MS = 110
const PIN_SNAP_SETTLE_MS = 135

export interface UsePinnedDrawerDragInput {
  readonly pinnedSessions: readonly SessionSummary[]
  readonly enabled: boolean
  readonly rowHeight: number
  readonly onReorderPinned?: ((orderedPinnedIds: readonly string[]) => void) | undefined
}

export interface PinnedDrawerDragController {
  readonly canDrag: boolean
  readonly rowHeight: number
  readonly isDraggingShared: SharedValue<boolean>
  readonly activeCellId: SharedValue<string>
  readonly activeId: SharedValue<string>
  readonly isLifted: SharedValue<boolean>
  readonly activeIndex: SharedValue<number>
  readonly hoverIndex: SharedValue<number>
  readonly dragOriginY: SharedValue<number>
  readonly dragY: SharedValue<number>
  readonly dragToken: SharedValue<number>
  readonly enabledSV: SharedValue<boolean>
  readonly pinnedCountSV: SharedValue<number>
  readonly committedSlots: SharedValue<Readonly<Record<string, number>>>
  readonly cancelPendingSettleOnJs: () => void
  readonly commitSettledDropOnJs: (fromIndex: number, toIndex: number, releaseToken: number) => void
}

export const usePinnedDrawerDragController = (
  input: UsePinnedDrawerDragInput,
): PinnedDrawerDragController => {
  const { pinnedSessions, rowHeight, onReorderPinned } = input
  const hasReorderHandler = onReorderPinned !== undefined
  const effectiveEnabled = input.enabled && hasReorderHandler && pinnedSessions.length >= 2

  const onReorderRef = useRef(onReorderPinned)
  onReorderRef.current = onReorderPinned

  const { pinnedIds, slotRecord, pinnedKey } = useMemo(() => {
    const ids: string[] = []
    const record: Record<string, number> = {}
    for (let i = 0; i < pinnedSessions.length; i += 1) {
      const id = pinnedSessions[i]!.id
      ids.push(id)
      record[id] = i
    }
    return {
      pinnedIds: ids,
      slotRecord: record,
      pinnedKey: ids.join('\u0001'),
    }
  }, [pinnedSessions])

  const pinnedIdsRef = useRef(pinnedIds)
  pinnedIdsRef.current = pinnedIds

  // 全程纯 UI 线程 SharedValue 状态机：起拖、滑动与松手吸附 0 次 React setState，彻底杜绝列表重渲染掉帧。
  const isDraggingShared = useSharedValue(false)
  const activeCellId = useSharedValue('')
  const activeId = useSharedValue('')
  const isLifted = useSharedValue(false)
  const activeIndex = useSharedValue(-1)
  const hoverIndex = useSharedValue(-1)
  const dragOriginY = useSharedValue(0)
  const dragY = useSharedValue(0)
  const dragToken = useSharedValue(0)
  const enabledSV = useSharedValue(effectiveEnabled)
  const pinnedCountSV = useSharedValue(pinnedIds.length)
  const committedSlots = useSharedValue<Readonly<Record<string, number>>>(slotRecord)

  const pendingTargetKeyRef = useRef<string | null>(null)
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
  }, [])

  const resetSharedDragState = useCallback(() => {
    clearSettleTimer()
    pendingTargetKeyRef.current = null
    cancelAnimation(dragY)
    isDraggingShared.value = false
    isLifted.value = false
    activeId.value = ''
    activeCellId.value = ''
    activeIndex.value = -1
    hoverIndex.value = -1
    dragOriginY.value = 0
    dragY.value = 0
  }, [
    activeCellId,
    activeId,
    activeIndex,
    clearSettleTimer,
    dragOriginY,
    dragY,
    hoverIndex,
    isDraggingShared,
    isLifted,
  ])

  useLayoutEffect(() => {
    enabledSV.value = effectiveEnabled
    pinnedCountSV.value = pinnedIds.length
    committedSlots.value = slotRecord

    if (pendingTargetKeyRef.current !== null && pendingTargetKeyRef.current === pinnedKey) {
      resetSharedDragState()
      // Web 端在同一同步 layout 提交内即刻刷新 Reanimated DOM 样式，确保节点重排与 translateY(0px) 同一帧原子对齐零闪烁。
      flushWebReanimatedMappersSync()
      return
    }
    if (!effectiveEnabled && activeIndex.value !== -1) {
      resetSharedDragState()
      flushWebReanimatedMappersSync()
    }
  }, [
    activeIndex,
    committedSlots,
    effectiveEnabled,
    enabledSV,
    pinnedCountSV,
    pinnedIds.length,
    pinnedKey,
    resetSharedDragState,
    slotRecord,
  ])

  useEffect(() => clearSettleTimer, [clearSettleTimer])

  const cancelPendingSettleOnJs = useCallback(() => {
    clearSettleTimer()
    pendingTargetKeyRef.current = null
  }, [clearSettleTimer])

  const commitSettledDropOnJs = useCallback(
    (fromIndex: number, toIndex: number, releaseToken: number) => {
      // 跳出 Reanimated withTiming 完成回调所在的 mapperRun 栈，确保后续 SharedValue 归零走微任务同帧直通而非延后一帧。
      queueMicrotask(() => {
        if (dragToken.value !== releaseToken) return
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
          flushWebReanimatedMappersSync()
          return
        }
        const nextOrderedIds = moveArrayItem(currentIds, fromIndex, toIndex)
        const nextKey = nextOrderedIds.join('\u0001')
        pendingTargetKeyRef.current = nextKey
        clearSettleTimer()
        settleTimerRef.current = setTimeout(() => {
          if (pendingTargetKeyRef.current === nextKey) {
            resetSharedDragState()
            flushWebReanimatedMappersSync()
          }
        }, 240)
        handler(nextOrderedIds)
      })
    },
    [clearSettleTimer, dragToken, resetSharedDragState],
  )

  return useMemo(
    () => ({
      canDrag: effectiveEnabled,
      rowHeight,
      isDraggingShared,
      activeCellId,
      activeId,
      isLifted,
      activeIndex,
      hoverIndex,
      dragOriginY,
      dragY,
      dragToken,
      enabledSV,
      pinnedCountSV,
      committedSlots,
      cancelPendingSettleOnJs,
      commitSettledDropOnJs,
    }),
    [
      activeCellId,
      activeId,
      activeIndex,
      cancelPendingSettleOnJs,
      commitSettledDropOnJs,
      committedSlots,
      dragOriginY,
      dragToken,
      dragY,
      effectiveEnabled,
      enabledSV,
      hoverIndex,
      isDraggingShared,
      isLifted,
      pinnedCountSV,
      rowHeight,
    ],
  )
}

export interface UsePinnedRowDragBindingsInput {
  readonly sessionId: string
  readonly controller: PinnedDrawerDragController
}

export interface PinnedRowDragBindings {
  readonly canDrag: boolean
  readonly nativeSwipeSupported: boolean
  readonly rowAnimatedStyle: ReturnType<typeof useAnimatedStyle>
  readonly backdropAnimatedStyle: ReturnType<typeof useAnimatedStyle>
  readonly rowLongPressPan: ReturnType<typeof Gesture.Pan>
  readonly pinHandlePan: ReturnType<typeof Gesture.Pan>
  readonly webRowMainProps: Readonly<Record<string, unknown>>
  readonly webPinHandleProps: Readonly<Record<string, unknown>>
  readonly consumeSuppressedPress: () => boolean
}

export const usePinnedRowDragBindings = (
  input: UsePinnedRowDragBindingsInput,
): PinnedRowDragBindings => {
  const { sessionId, controller } = input
  const {
    canDrag,
    rowHeight,
    isDraggingShared,
    activeCellId,
    activeId,
    isLifted,
    activeIndex,
    hoverIndex,
    dragOriginY,
    dragY,
    dragToken,
    enabledSV,
    pinnedCountSV,
    committedSlots,
    cancelPendingSettleOnJs,
    commitSettledDropOnJs,
  } = controller

  const nativeSwipeSupported = supportsNativeDrawerSwipe()

  const suppressPressUntilRef = useRef(0)
  const webCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      webCleanupRef.current?.()
      webCleanupRef.current = null
    }
  }, [])

  const markDragStartedOnJs = useCallback(() => {
    suppressPressUntilRef.current = Number.MAX_SAFE_INTEGER
    cancelPendingSettleOnJs()
  }, [cancelPendingSettleOnJs])

  const markDragReleasedOnJs = useCallback(() => {
    suppressPressUntilRef.current = Date.now() + 260
  }, [])

  const consumeSuppressedPress = useCallback((): boolean => {
    if (Date.now() < suppressPressUntilRef.current) {
      if (suppressPressUntilRef.current !== Number.MAX_SAFE_INTEGER) {
        suppressPressUntilRef.current = 0
      }
      return true
    }
    return false
  }, [])

  const siblingOffset = useSharedValue(0)
  const activeVisual = useSharedValue(0)

  // 严格与 dragY 解耦：词法作用域内绝不读取 dragY.value，仅在起拖/松手或跨过半行高槽位时单次启动 withTiming，
  // 彻底消灭手指每移动 0.5px 全列表所有兄弟行重复创建并重置 150ms withTiming 造成的掉帧与卡顿。
  type PinnedRowReactionSnapshot = {
    readonly idle: boolean
    readonly lifted: boolean
    readonly shift: number
  }

  useAnimatedReaction<PinnedRowReactionSnapshot>(
    () => {
      const activeIdx = activeIndex.value
      const hoverIdx = hoverIndex.value
      const selfIdx = committedSlots.value[sessionId] ?? -1
      const selfActive = activeIdx >= 0 && activeId.value === sessionId
      const lifted = selfActive && isLifted.value
      const shift =
        activeIdx >= 0 && !selfActive && selfIdx >= 0
          ? computePinnedSiblingShift(selfIdx, activeIdx, hoverIdx, rowHeight)
          : 0
      return {
        idle: activeIdx < 0,
        lifted,
        shift,
      }
    },
    (curr: PinnedRowReactionSnapshot, prev: PinnedRowReactionSnapshot | null) => {
      if (curr.idle) {
        cancelAnimation(siblingOffset)
        cancelAnimation(activeVisual)
        siblingOffset.value = 0
        activeVisual.value = 0
        return
      }
      if (prev === null || prev.idle || curr.shift !== prev.shift) {
        siblingOffset.value = withTiming(curr.shift, {
          duration: PIN_SIBLING_SHIFT_MS,
          easing: Easing.out(Easing.cubic),
        })
      }
      if (prev === null || prev.idle || curr.lifted !== prev.lifted) {
        activeVisual.value = withTiming(curr.lifted ? 1 : 0, {
          duration: curr.lifted ? PIN_LIFT_MS : PIN_SIBLING_SHIFT_MS,
          easing: Easing.out(Easing.cubic),
        })
      }
    },
    [activeId, activeIndex, committedSlots, hoverIndex, isLifted, rowHeight, sessionId],
  )

  const rowAnimatedStyle = useAnimatedStyle(() => {
    if (activeIndex.value < 0) {
      return {
        transform: [{ translateY: 0 }, { scale: 1 }],
      }
    }
    if (activeId.value === sessionId) {
      return {
        transform: [
          { translateY: dragY.value },
          { scale: 1 + 0.018 * activeVisual.value },
        ],
      }
    }
    return {
      transform: [{ translateY: siblingOffset.value }, { scale: 1 }],
    }
  }, [activeId, activeIndex, activeVisual, dragY, sessionId, siblingOffset])

  const backdropAnimatedStyle = useAnimatedStyle(
    () => ({
      opacity: activeVisual.value,
    }),
    [activeVisual],
  )

  const rowLongPressPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(canDrag && nativeSwipeSupported)
        .maxPointers(1)
        .activateAfterLongPress(PIN_LONG_PRESS_MS)
        .onStart((event) => {
          if (!enabledSV.value || pinnedCountSV.value < 2) return
          if (isLifted.value && activeId.value !== '' && activeId.value !== sessionId) return
          const startIdx = committedSlots.value[sessionId] ?? -1
          if (startIdx < 0) return
          cancelAnimation(dragY)
          dragToken.value += 1
          isDraggingShared.value = true
          isLifted.value = true
          activeCellId.value = sessionId
          activeId.value = sessionId
          activeIndex.value = startIdx
          hoverIndex.value = startIdx
          // 扣除长按 200ms 期间累积的手指微移，确保起拖第 1 帧严格从 0px 连续起步零跳变。
          dragOriginY.value = event.translationY
          dragY.value = 0
          runOnJS(markDragStartedOnJs)()
        })
        .onUpdate((event) => {
          if (activeId.value !== sessionId || !isLifted.value) return
          const startIdx = activeIndex.value
          const count = pinnedCountSV.value
          const dy = event.translationY - dragOriginY.value
          dragY.value = clampPinnedDragOffset(startIdx, count, rowHeight, dy)
          hoverIndex.value = computePinnedHoverIndex(startIdx, count, rowHeight, dy)
        })
        .onFinalize(() => {
          if (activeId.value !== sessionId || !isLifted.value) return
          const fromIdx = activeIndex.value
          const toIdx = hoverIndex.value < 0 ? fromIdx : hoverIndex.value
          const releaseToken = dragToken.value
          isLifted.value = false
          runOnJS(markDragReleasedOnJs)()
          dragY.value = withTiming(
            (toIdx - fromIdx) * rowHeight,
            { duration: PIN_SNAP_SETTLE_MS, easing: Easing.out(Easing.cubic) },
            (finished?: boolean) => {
              if (finished && dragToken.value === releaseToken) {
                runOnJS(commitSettledDropOnJs)(fromIdx, toIdx, releaseToken)
              }
            },
          )
        }),
    [
      activeCellId,
      activeId,
      activeIndex,
      canDrag,
      commitSettledDropOnJs,
      committedSlots,
      dragOriginY,
      dragToken,
      dragY,
      enabledSV,
      hoverIndex,
      isDraggingShared,
      isLifted,
      markDragReleasedOnJs,
      markDragStartedOnJs,
      nativeSwipeSupported,
      pinnedCountSV,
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
        .onStart((event) => {
          if (!enabledSV.value || pinnedCountSV.value < 2) return
          if (isLifted.value && activeId.value !== '' && activeId.value !== sessionId) return
          const startIdx = committedSlots.value[sessionId] ?? -1
          if (startIdx < 0) return
          cancelAnimation(dragY)
          dragToken.value += 1
          isDraggingShared.value = true
          isLifted.value = true
          activeCellId.value = sessionId
          activeId.value = sessionId
          activeIndex.value = startIdx
          hoverIndex.value = startIdx
          dragOriginY.value = event.translationY
          dragY.value = 0
          runOnJS(markDragStartedOnJs)()
        })
        .onUpdate((event) => {
          if (activeId.value !== sessionId || !isLifted.value) return
          const startIdx = activeIndex.value
          const count = pinnedCountSV.value
          const dy = event.translationY - dragOriginY.value
          dragY.value = clampPinnedDragOffset(startIdx, count, rowHeight, dy)
          hoverIndex.value = computePinnedHoverIndex(startIdx, count, rowHeight, dy)
        })
        .onFinalize(() => {
          if (activeId.value !== sessionId || !isLifted.value) return
          const fromIdx = activeIndex.value
          const toIdx = hoverIndex.value < 0 ? fromIdx : hoverIndex.value
          const releaseToken = dragToken.value
          isLifted.value = false
          runOnJS(markDragReleasedOnJs)()
          dragY.value = withTiming(
            (toIdx - fromIdx) * rowHeight,
            { duration: PIN_SNAP_SETTLE_MS, easing: Easing.out(Easing.cubic) },
            (finished?: boolean) => {
              if (finished && dragToken.value === releaseToken) {
                runOnJS(commitSettledDropOnJs)(fromIdx, toIdx, releaseToken)
              }
            },
          )
        }),
    [
      activeCellId,
      activeId,
      activeIndex,
      canDrag,
      commitSettledDropOnJs,
      committedSlots,
      dragOriginY,
      dragToken,
      dragY,
      enabledSV,
      hoverIndex,
      isDraggingShared,
      isLifted,
      markDragReleasedOnJs,
      markDragStartedOnJs,
      nativeSwipeSupported,
      pinnedCountSV,
      rowHeight,
      sessionId,
    ],
  )

  const startWebPointerSession = useCallback(
    (startEvent: unknown, mode: 'handle' | 'longpress') => {
      type WebPointerLike = {
        readonly clientX?: number
        readonly clientY?: number
        readonly button?: number
        readonly stopPropagation?: () => void
        readonly preventDefault?: () => void
      }
      type WebEventHost = {
        readonly addEventListener?: (
          type: string,
          cb: (ev: WebPointerLike) => void,
          opts?: boolean | { readonly passive?: boolean },
        ) => void
        readonly removeEventListener?: (type: string, cb: (ev: WebPointerLike) => void) => void
      }

      const ev = startEvent as WebPointerLike
      if (typeof ev.button === 'number' && ev.button !== 0) return
      if (!enabledSV.value || pinnedCountSV.value < 2) return
      if (isLifted.value && activeId.value !== '' && activeId.value !== sessionId) return

      const host = globalThis as unknown as WebEventHost
      if (typeof host.addEventListener !== 'function' || typeof host.removeEventListener !== 'function') {
        return
      }

      if (mode === 'handle') {
        ev.stopPropagation?.()
        ev.preventDefault?.()
      }
      webCleanupRef.current?.()

      const downX = ev.clientX ?? 0
      const downY = ev.clientY ?? 0
      let latestY = downY
      let originY = downY
      let started = false
      let longPressTimer: ReturnType<typeof setTimeout> | null = null

      const activateAt = (anchorY: number) => {
        if (started) return
        if (!enabledSV.value || pinnedCountSV.value < 2) return
        const startIdx = committedSlots.value[sessionId] ?? -1
        if (startIdx < 0) return
        started = true
        originY = anchorY
        cancelAnimation(dragY)
        dragToken.value += 1
        isDraggingShared.value = true
        isLifted.value = true
        activeCellId.value = sessionId
        activeId.value = sessionId
        activeIndex.value = startIdx
        hoverIndex.value = startIdx
        dragOriginY.value = 0
        dragY.value = 0
        markDragStartedOnJs()
      }

      const preventScrollWhenActive = (scrollEv: WebPointerLike) => {
        if (started) {
          scrollEv.preventDefault?.()
        }
      }

      const cleanup = () => {
        if (longPressTimer !== null) {
          clearTimeout(longPressTimer)
          longPressTimer = null
        }
        host.removeEventListener?.('pointermove', onMove)
        host.removeEventListener?.('pointerup', onUp)
        host.removeEventListener?.('pointercancel', onUp)
        host.removeEventListener?.('touchmove', preventScrollWhenActive)
        host.removeEventListener?.('wheel', preventScrollWhenActive)
        if (webCleanupRef.current === cleanup) {
          webCleanupRef.current = null
        }
      }

      const onMove = (moveEvent: WebPointerLike) => {
        const curX = moveEvent.clientX ?? downX
        const curY = moveEvent.clientY ?? latestY
        latestY = curY
        if (!started) {
          if (mode === 'handle') {
            if (Math.abs(curY - downY) < 3) return
            // 以跨过激活阈值那一刻的指针位置为零点，确保第 1 帧从 0px 丝滑起步。
            activateAt(curY)
          } else {
            // 长按未满 200ms 前若指针偏移超过 8px，判定为普通滚动浏览，立即取消长按定时器。
            if (Math.hypot(curX - downX, curY - downY) > 8) {
              cleanup()
            }
            return
          }
        }
        moveEvent.preventDefault?.()
        const startIdx = activeIndex.value
        const count = pinnedCountSV.value
        const dy = curY - originY
        dragY.value = clampPinnedDragOffset(startIdx, count, rowHeight, dy)
        hoverIndex.value = computePinnedHoverIndex(startIdx, count, rowHeight, dy)
      }

      const onUp = () => {
        cleanup()
        if (!started || activeId.value !== sessionId) return
        const fromIdx = activeIndex.value
        const toIdx = hoverIndex.value < 0 ? fromIdx : hoverIndex.value
        const releaseToken = dragToken.value
        isLifted.value = false
        markDragReleasedOnJs()
        dragY.value = withTiming(
          (toIdx - fromIdx) * rowHeight,
          { duration: PIN_SNAP_SETTLE_MS, easing: Easing.out(Easing.cubic) },
          (finished?: boolean) => {
            if (finished && dragToken.value === releaseToken) {
              commitSettledDropOnJs(fromIdx, toIdx, releaseToken)
            }
          },
        )
      }

      if (mode === 'longpress') {
        longPressTimer = setTimeout(() => {
          longPressTimer = null
          activateAt(latestY)
        }, PIN_LONG_PRESS_MS)
      }

      webCleanupRef.current = cleanup
      host.addEventListener('pointermove', onMove, { passive: false })
      host.addEventListener('pointerup', onUp)
      host.addEventListener('pointercancel', onUp)
      host.addEventListener('touchmove', preventScrollWhenActive, { passive: false })
      host.addEventListener('wheel', preventScrollWhenActive, { passive: false })
    },
    [
      activeCellId,
      activeId,
      activeIndex,
      commitSettledDropOnJs,
      committedSlots,
      dragOriginY,
      dragToken,
      dragY,
      enabledSV,
      hoverIndex,
      isDraggingShared,
      isLifted,
      markDragReleasedOnJs,
      markDragStartedOnJs,
      pinnedCountSV,
      rowHeight,
      sessionId,
    ],
  )

  const webPinHandleProps = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!canDrag || !usesWebChatRenderer()) {
      return {}
    }
    return {
      onPointerDown: (ev: unknown) => startWebPointerSession(ev, 'handle'),
    }
  }, [canDrag, startWebPointerSession])

  const webRowMainProps = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!canDrag || !usesWebChatRenderer()) {
      return {}
    }
    return {
      onPointerDown: (ev: unknown) => startWebPointerSession(ev, 'longpress'),
    }
  }, [canDrag, startWebPointerSession])

  return {
    canDrag,
    nativeSwipeSupported,
    rowAnimatedStyle,
    backdropAnimatedStyle,
    rowLongPressPan,
    pinHandlePan,
    webRowMainProps,
    webPinHandleProps,
    consumeSuppressedPress,
  }
}

export interface PinnedSessionRowShellProps {
  readonly sessionId: string
  readonly controller: PinnedDrawerDragController
  readonly fade: Animated.Value
  readonly active: boolean
  readonly mainAccessibilityLabel: string
  readonly pressedMainOpacity: number
  readonly onPrefetchMain?: (() => void) | undefined
  readonly onPressMain: () => void
  readonly rowContainerStyle: StyleProp<ViewStyle>
  readonly draggingBackdropStyle: StyleProp<ViewStyle>
  readonly mainStyle: StyleProp<ViewStyle>
  readonly mainContent: ReactNode
  readonly pinWrapStyle: StyleProp<ViewStyle>
  readonly pinIcon: ReactNode
  readonly actionSlot: ReactNode
}

/**
 * 仅对置顶会话行挂载的独立 UI 线程动画与手势壳组件：
 * - 非置顶普通会话行完全不挂载此组件，零 Reanimated/手势开销；
 * - 悬浮背景与微缩放全部在 UI 线程渐入渐出，松手吸附完全静止后再同帧原子切换列表顺序，实现 0 掉帧、0 闪烁。
 */
export const PinnedSessionRowShell = memo(function PinnedSessionRowShell(
  props: PinnedSessionRowShellProps,
): ReactNode {
  const drag = usePinnedRowDragBindings({
    sessionId: props.sessionId,
    controller: props.controller,
  })
  const isWebDraggable = drag.canDrag && usesWebChatRenderer()

  const mainPressable = (
    <Pressable
      {...drag.webRowMainProps}
      accessibilityRole="button"
      accessibilityLabel={props.mainAccessibilityLabel}
      accessibilityState={{ selected: props.active }}
      onPressIn={props.onPrefetchMain}
      onPress={() => {
        if (drag.consumeSuppressedPress()) return
        props.onPressMain()
      }}
      style={({ pressed }) => [
        props.mainStyle,
        isWebDraggable ? shellStyles.webMainSelectableGuard : null,
        { opacity: pressed ? props.pressedMainOpacity : 1 },
      ]}
    >
      {props.mainContent}
    </Pressable>
  )

  const pinHandle = (
    <View
      {...drag.webPinHandleProps}
      collapsable={false}
      style={[
        props.pinWrapStyle,
        isWebDraggable ? shellStyles.webPinGrabHandle : null,
      ]}
    >
      {props.pinIcon}
    </View>
  )

  return (
    <Reanimated.View style={drag.rowAnimatedStyle}>
      <Animated.View style={{ opacity: props.fade }}>
        <View style={props.rowContainerStyle}>
          <Reanimated.View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              shellStyles.draggingBackdropBase,
              props.draggingBackdropStyle,
              drag.backdropAnimatedStyle,
            ]}
          />
          {drag.canDrag && drag.nativeSwipeSupported ? (
            <GestureDetector gesture={drag.rowLongPressPan}>{mainPressable}</GestureDetector>
          ) : (
            mainPressable
          )}
          {drag.canDrag && drag.nativeSwipeSupported ? (
            <GestureDetector gesture={drag.pinHandlePan}>{pinHandle}</GestureDetector>
          ) : (
            pinHandle
          )}
          {props.actionSlot}
        </View>
      </Animated.View>
    </Reanimated.View>
  )
})

const shellStyles = StyleSheet.create({
  draggingBackdropBase: {
    borderRadius: 16,
  },
  webMainSelectableGuard: {
    userSelect: 'none',
  } as ViewStyle,
  webPinGrabHandle: {
    touchAction: 'none',
    userSelect: 'none',
    cursor: 'grab',
  } as unknown as ViewStyle,
})
