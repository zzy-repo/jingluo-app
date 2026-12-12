import { useCallback, useEffect, useRef, useState } from 'react'

const INITIAL_REVEAL_FALLBACK_MS = 64
export const BOTTOM_REVEAL_FADE_MS = 90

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
