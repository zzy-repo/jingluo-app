import { useCallback, useEffect, useRef, useState } from 'react'

const INITIAL_REVEAL_FALLBACK_MS = 80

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
 * Keeps multi-message pinned lists at opacity 0 for the 1-2 initial layout frames
 * needed to measure variable-height items and commit bottom scroll, preventing a
 * visible top-to-bottom jump while keeping header/backdrop/composer visible.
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

  const pendingFrameRef = useRef<ReturnType<typeof requestAnimationFrame> | ReturnType<typeof setTimeout> | null>(null)
  const cancelPendingFrame = useCallback(() => {
    if (pendingFrameRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingFrameRef.current as number)
      } else {
        clearTimeout(pendingFrameRef.current)
      }
      pendingFrameRef.current = null
    }
  }, [])

  useEffect(() => {
    if (activeToken === null || settledToken === activeToken) return
    const timer = setTimeout(() => {
      cancelPendingFrame()
      setSettledToken((current) => (current === activeToken ? current : activeToken))
    }, INITIAL_REVEAL_FALLBACK_MS)
    return () => {
      clearTimeout(timer)
      cancelPendingFrame()
    }
  }, [activeToken, cancelPendingFrame, settledToken])

  const notifyBottomSettled = useCallback(() => {
    const target = activeTokenRef.current
    if (target === null || pendingFrameRef.current !== null) return
    const commit = () => {
      pendingFrameRef.current = null
      if (activeTokenRef.current === target) {
        setSettledToken((current) => (current === target ? current : target))
      }
    }
    pendingFrameRef.current = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(commit)
      : setTimeout(commit, 0)
  }, [])

  return {
    visible: activeToken === null || settledToken === activeToken,
    notifyBottomSettled,
  }
}
