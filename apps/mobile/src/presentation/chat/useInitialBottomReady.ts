import { useCallback, useEffect, useRef, useState } from 'react'

const INITIAL_REVEAL_FALLBACK_MS = 64
export const BOTTOM_REVEAL_FADE_MS = 90
const PRE_MEASURE_LONG_HISTORY_COUNT = 16
const BOTTOM_ANCHOR_HYSTERESIS_PX = 8

/**
 * Computes a stable FlashList key across active chat turns while forcing a fresh
 * RecyclerViewManager whenever switching into a different session (including
 * from an empty new chat to an existing conversation).
 */
export const useSessionListResetKey = (
  sessionId: string | null | undefined,
  messageCount: number,
): string => {
  const stateRef = useRef<{
    generation: number
    sessionId: string | null
    hadMessages: boolean
    key: string
  }>({
    generation: 0,
    sessionId: sessionId ?? null,
    hadMessages: messageCount > 0,
    key: `${sessionId ?? 'new'}:0`,
  })

  const normalized = sessionId ?? null
  if (normalized !== stateRef.current.sessionId) {
    const adoptingNewChat =
      stateRef.current.sessionId === null &&
      normalized !== null &&
      stateRef.current.hadMessages
    if (!adoptingNewChat) {
      stateRef.current.generation += 1
      stateRef.current.key = `${normalized ?? 'new'}:${stateRef.current.generation}`
    }
    stateRef.current.sessionId = normalized
  }
  stateRef.current.hadMessages = messageCount > 0
  return stateRef.current.key
}

/**
 * Guards FlashList v2 `maintainVisibleContentPosition.startRenderingFromBottom` so it ONLY activates
 * when the list's items + top inset genuinely exceed the ScrollView window height (`adjustmentMargin === 0`).
 *
 * Why: In `@shopify/flash-list@2.3.3`, `startRenderingFromBottom: true` injects
 * `marginTop = Math.max(0, windowHeight - childContainerHeight - firstItemOffset)` onto `ViewHolderCollection`
 * without subtracting `contentContainerStyle.paddingBottom`. On short/new conversations (1–4 turns),
 * that phantom `marginTop` pushes message #1 to the bottom of the screen, buries the assistant reply under
 * the floating composer, falsely triggers `showJumpToBottom`, and locks scrolling when `pinned` toggles.
 */
export const shouldEnableBottomRenderAnchor = (input: {
  readonly visibleMessageCount: number
  readonly measuredContentHeight: number | null
  readonly viewportHeight: number
  readonly bottomPadding: number
  readonly currentlyAnchored: boolean
}): boolean => {
  const { visibleMessageCount, measuredContentHeight, viewportHeight, bottomPadding, currentlyAnchored } = input
  if (visibleMessageCount <= 2) {
    return false
  }
  if (measuredContentHeight === null || viewportHeight <= 0) {
    return visibleMessageCount >= PRE_MEASURE_LONG_HISTORY_COUNT
  }
  const itemsPlusTopHeight = measuredContentHeight - Math.max(0, bottomPadding)
  const threshold = currentlyAnchored
    ? viewportHeight - BOTTOM_ANCHOR_HYSTERESIS_PX
    : viewportHeight + BOTTOM_ANCHOR_HYSTERESIS_PX
  return itemsPlusTopHeight >= threshold
}

export const useBottomAnchorEligibility = (
  listKey: string,
  visibleMessageCount: number,
  fallbackViewportHeight: number,
  bottomPadding: number,
): {
  readonly canAnchorFromBottom: boolean
  readonly reportListMetrics: (metrics: { readonly contentHeight?: number; readonly viewportHeight?: number }) => void
} => {
  const [anchorState, setAnchorState] = useState<{
    readonly listKey: string
    readonly enabled: boolean
  }>(() => ({
    listKey,
    enabled: visibleMessageCount >= PRE_MEASURE_LONG_HISTORY_COUNT,
  }))

  const metricsRef = useRef<{
    listKey: string
    contentHeight: number | null
    viewportHeight: number
    bottomPadding: number
    visibleMessageCount: number
    enabled: boolean
  }>({
    listKey,
    contentHeight: null,
    viewportHeight: fallbackViewportHeight,
    bottomPadding,
    visibleMessageCount,
    enabled: anchorState.enabled,
  })

  if (metricsRef.current.listKey !== listKey) {
    const initialEnabled = visibleMessageCount >= PRE_MEASURE_LONG_HISTORY_COUNT
    metricsRef.current = {
      listKey,
      contentHeight: null,
      viewportHeight: fallbackViewportHeight,
      bottomPadding,
      visibleMessageCount,
      enabled: initialEnabled,
    }
  } else {
    metricsRef.current.bottomPadding = bottomPadding
    metricsRef.current.visibleMessageCount = visibleMessageCount
    if (metricsRef.current.viewportHeight <= 0 && fallbackViewportHeight > 0) {
      metricsRef.current.viewportHeight = fallbackViewportHeight
    }
    if (visibleMessageCount <= 2 && metricsRef.current.enabled) {
      metricsRef.current.enabled = false
    }
  }

  const effectiveEnabled =
    anchorState.listKey === listKey
      ? visibleMessageCount <= 2
        ? false
        : anchorState.enabled
      : visibleMessageCount >= PRE_MEASURE_LONG_HISTORY_COUNT

  useEffect(() => {
    if (anchorState.listKey !== listKey) {
      setAnchorState({
        listKey,
        enabled: visibleMessageCount >= PRE_MEASURE_LONG_HISTORY_COUNT,
      })
    } else if (visibleMessageCount <= 2 && anchorState.enabled) {
      setAnchorState({ listKey, enabled: false })
    }
  }, [anchorState.enabled, anchorState.listKey, listKey, visibleMessageCount])

  const reportListMetrics = useCallback(
    (incoming: { readonly contentHeight?: number; readonly viewportHeight?: number }) => {
      const state = metricsRef.current
      if (typeof incoming.viewportHeight === 'number' && incoming.viewportHeight > 0) {
        state.viewportHeight = incoming.viewportHeight
      }
      if (typeof incoming.contentHeight === 'number' && incoming.contentHeight >= 0) {
        if (!state.enabled || incoming.contentHeight - Math.max(0, state.bottomPadding) >= state.viewportHeight) {
          state.contentHeight = incoming.contentHeight
        }
      }
      const next = shouldEnableBottomRenderAnchor({
        visibleMessageCount: state.visibleMessageCount,
        measuredContentHeight: state.contentHeight,
        viewportHeight: state.viewportHeight,
        bottomPadding: state.bottomPadding,
        currentlyAnchored: state.enabled,
      })
      if (next !== state.enabled) {
        state.enabled = next
        const currentKey = state.listKey
        setAnchorState((prev) =>
          prev.listKey === currentKey && prev.enabled === next ? prev : { listKey: currentKey, enabled: next },
        )
      }
    },
    [],
  )

  return {
    canAnchorFromBottom: effectiveEnabled,
    reportListMetrics,
  }
}

/**
 * Keeps multi-message pinned lists gated only until the initial layout/content-size
 * pass commits bottom scroll, settling via microtask within the same paint frame
 * so switching conversations never exposes a blank white flash or top-to-bottom jump.
 */
export const useInitialBottomReady = (
  listKey: string,
  pinned: boolean,
  visibleMessageCount: number,
): {
  readonly visible: boolean
  readonly notifyBottomSettled: () => void
} => {
  const trackerRef = useRef<{
    listKey: string
    prevCount: number
    pendingToken: string | null
    epoch: number
  }>({
    listKey,
    prevCount: visibleMessageCount,
    pendingToken: pinned && visibleMessageCount > 1 ? `${listKey}:0` : null,
    epoch: 0,
  })

  const tracker = trackerRef.current
  if (tracker.listKey !== listKey) {
    tracker.listKey = listKey
    tracker.epoch += 1
    tracker.pendingToken = pinned && visibleMessageCount > 1 ? `${listKey}:${tracker.epoch}` : null
  } else if (tracker.prevCount === 0 && visibleMessageCount > 1 && pinned) {
    tracker.epoch += 1
    tracker.pendingToken = `${listKey}:${tracker.epoch}`
  }
  tracker.prevCount = visibleMessageCount

  const activeToken = tracker.pendingToken
  const [settledToken, setSettledToken] = useState<string | null>(() =>
    activeToken === null ? '__idle__' : null,
  )
  const activeTokenRef = useRef(activeToken)
  activeTokenRef.current = activeToken

  const pendingTaskTokenRef = useRef<string | null>(null)

  useEffect(() => {
    if (activeToken === null || settledToken === activeToken) return
    const timer = setTimeout(() => {
      pendingTaskTokenRef.current = null
      setSettledToken((current) => (current === activeToken ? current : activeToken))
    }, INITIAL_REVEAL_FALLBACK_MS)
    return () => {
      clearTimeout(timer)
      pendingTaskTokenRef.current = null
    }
  }, [activeToken, settledToken])

  const notifyBottomSettled = useCallback(() => {
    const target = activeTokenRef.current
    if (target === null || pendingTaskTokenRef.current === target) return
    pendingTaskTokenRef.current = target
    queueMicrotask(() => {
      if (pendingTaskTokenRef.current === target) {
        pendingTaskTokenRef.current = null
      }
      if (activeTokenRef.current === target) {
        setSettledToken((current) => (current === target ? current : target))
      }
    })
  }, [])

  return {
    visible: activeToken === null || settledToken === activeToken,
    notifyBottomSettled,
  }
}
