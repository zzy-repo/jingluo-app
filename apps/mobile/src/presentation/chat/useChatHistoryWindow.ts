import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CHAT_HISTORY_PAGE_SIZE } from './chatHistoryWindow.js'

const resolveStartWithIndex = (
  messagesLength: number,
  indexById: ReadonlyMap<string, number>,
  firstLoadedId: string | null | undefined,
): number => {
  if (firstLoadedId === null) return 0
  const preservedIndex = firstLoadedId === undefined ? undefined : indexById.get(firstLoadedId)
  return preservedIndex !== undefined ? preservedIndex : Math.max(0, messagesLength - CHAT_HISTORY_PAGE_SIZE)
}

export const useChatHistoryWindow = <Message extends { readonly id: string }>(
  messages: readonly Message[],
  sessionId: string | null | undefined,
  loadOlderPage?: () => Promise<readonly Message[]>,
  authoritative = false,
) => {
  const [olderPagesState, setOlderPagesState] = useState<{
    sessionId: typeof sessionId
    pages: readonly (readonly Message[])[]
    hasMore: boolean
    loading: boolean
    error: boolean
  }>({ sessionId, pages: [], hasMore: true, loading: false, error: false })
  const [revealingAll, setRevealingAll] = useState(false)
  const olderPages = loadOlderPage !== undefined && olderPagesState.sessionId === sessionId ? olderPagesState.pages : []
  const hasMorePages = olderPagesState.sessionId === sessionId ? olderPagesState.hasMore : true
  const loadingOlder = olderPagesState.sessionId === sessionId ? olderPagesState.loading : false
  const olderLoadError = !authoritative && olderPagesState.sessionId === sessionId ? olderPagesState.error : false
  const pageRequest = useRef<Promise<void> | null>(null)
  const pendingLocalStepRef = useRef<string | null | undefined>(undefined)
  const currentSession = useRef(sessionId)
  if (currentSession.current !== sessionId) {
    currentSession.current = sessionId
    pageRequest.current = null
    pendingLocalStepRef.current = undefined
  }
  useEffect(() => {
    setOlderPagesState({ sessionId, pages: [], hasMore: true, loading: false, error: false })
  }, [sessionId])
  const [window, setWindow] = useState<{ sessionId: typeof sessionId; firstLoadedId: string | null }>()

  // 预建 O(1) id -> index 索引映射，消除 5,000+ 可见消息会话在每次分页/滚动时的线性 findIndex 扫描。
  const indexById = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < messages.length; i += 1) {
      map.set(messages[i]!.id, i)
    }
    return map
  }, [messages])

  const activeFirstLoadedId = window?.sessionId === sessionId ? window?.firstLoadedId : undefined
  if (pendingLocalStepRef.current !== undefined && activeFirstLoadedId === pendingLocalStepRef.current) {
    pendingLocalStepRef.current = undefined
  }
  useEffect(() => {
    pendingLocalStepRef.current = undefined
  }, [activeFirstLoadedId, messages, sessionId])

  const historyStart = useMemo(() => resolveStartWithIndex(
    messages.length,
    indexById,
    activeFirstLoadedId,
  ), [messages.length, indexById, activeFirstLoadedId])
  useEffect(() => {
    const firstLoaded = messages[historyStart]
    setWindow((current) => {
      if (current && current.sessionId === sessionId) return current
      return firstLoaded ? { sessionId, firstLoadedId: firstLoaded.id } : undefined
    })
  }, [historyStart, messages, sessionId])
  const authoritativeStart = useMemo(() => {
    if (!authoritative) return historyStart
    if (window?.sessionId === sessionId && window?.firstLoadedId === null) return 0
    // 全量权威会话已载入内存：优先保留用户此前经磁盘分页滑出的最早消息起点，避免新发消息或切分支出现空洞（INV-05）。
    if (olderPages.length > 0) {
      for (const page of olderPages) {
        for (const msg of page) {
          const index = indexById.get(msg.id)
          if (index !== undefined) return Math.min(index, historyStart)
        }
      }
    }
    return historyStart
  }, [authoritative, historyStart, indexById, olderPages, sessionId, window])
  const visibleMessages = useMemo(() => {
    // 权威会话载入后统一以内存连续后缀 M[k..n-1] 为单一真源，不再把固定 slice(-40) 与磁盘 olderPages 硬拼（INV-05）。
    if (authoritative) {
      return authoritativeStart === 0 ? messages : messages.slice(authoritativeStart)
    }
    const loaded = loadOlderPage === undefined || !hasMorePages || window?.firstLoadedId === null
      ? (historyStart === 0 ? messages : messages.slice(historyStart))
      : messages.slice(-CHAT_HISTORY_PAGE_SIZE)
    if (olderPages.length === 0) return loaded
    const current = new Map(messages.map(message => [message.id, message]))
    const seen = new Set<string>()
    return [...olderPages.flat().map(message => current.get(message.id) ?? message), ...loaded].filter(message => {
      if (seen.has(message.id)) return false
      seen.add(message.id)
      return true
    })
  }, [messages, historyStart, authoritativeStart, olderPages, loadOlderPage, window, authoritative, hasMorePages])
  const loadOlderHistory = useCallback((): Promise<void> | void => {
    if (authoritative) {
      if (authoritativeStart <= 0 || pendingLocalStepRef.current !== undefined) return
      const previousStart = Math.max(0, authoritativeStart - CHAT_HISTORY_PAGE_SIZE)
      const nextId = messages[previousStart]?.id ?? null
      pendingLocalStepRef.current = nextId
      setWindow({ sessionId, firstLoadedId: nextId })
      return
    }
    if ((loadOlderPage === undefined || !hasMorePages) && historyStart > 0) {
      if (pendingLocalStepRef.current !== undefined) return
      const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
      const nextId = messages[previousStart]?.id ?? null
      pendingLocalStepRef.current = nextId
      setWindow({ sessionId, firstLoadedId: nextId })
      return
    }
    if (loadOlderPage !== undefined && hasMorePages) {
      if (pageRequest.current !== null) return pageRequest.current ?? undefined
      const requestedSession = sessionId
      setOlderPagesState((current) =>
        current.sessionId === requestedSession
          ? { ...current, loading: true, error: false }
          : { sessionId: requestedSession, pages: [], hasMore: true, loading: true, error: false },
      )
      const request = loadOlderPage().then((page) => {
        if (currentSession.current !== requestedSession || pageRequest.current !== request) return
        if (page.length === 0) {
          const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
          setWindow({ sessionId, firstLoadedId: messages[previousStart]?.id ?? null })
          setOlderPagesState((current) => current.sessionId === requestedSession ? { ...current, hasMore: false, loading: false, error: false } : current)
          return
        }

        setOlderPagesState((current) => current.sessionId === requestedSession
          ? { ...current, pages: [page, ...current.pages], loading: false, error: false }
          : { sessionId: requestedSession, pages: [page], hasMore: true, loading: false, error: false })
      }).catch(() => {
        // Keep the current window and expose a visible retry state so scrolling or tapping can retry.
        if (currentSession.current === requestedSession) {
          setOlderPagesState((current) =>
            current.sessionId === requestedSession ? { ...current, loading: false, error: true } : current,
          )
        }
      }).finally(() => {
        if (pageRequest.current === request) pageRequest.current = null
      })
      pageRequest.current = request
      return request
    }
    if (historyStart === 0 || pendingLocalStepRef.current !== undefined) return
    const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
    const nextId = messages[previousStart]?.id ?? null
    pendingLocalStepRef.current = nextId
    setWindow({ sessionId, firstLoadedId: nextId })
  }, [authoritative, authoritativeStart, hasMorePages, loadOlderPage, sessionId, historyStart, messages])
  const revealAllHistory = useCallback(async (): Promise<void> => {
    const requestedSession = sessionId
    pendingLocalStepRef.current = undefined
    setRevealingAll(true)
    setWindow({ sessionId: requestedSession, firstLoadedId: null })
    try {
      if (authoritative || loadOlderPage === undefined) return
      // 双击回顶批量拉取全部更早分页并在末尾一次性合并提交，避免最多 64 次连续 setState 重排。
      const MAX_REVEAL_PAGES = 64
      const collected: (readonly Message[])[] = []
      let reachedEnd = false
      for (let step = 0; step < MAX_REVEAL_PAGES; step += 1) {
        if (currentSession.current !== requestedSession) return
        const pending = pageRequest.current
        if (pending !== null) {
          await pending
          continue
        }
        let page: readonly Message[]
        try {
          page = await loadOlderPage()
        } catch {
          break
        }
        if (currentSession.current !== requestedSession) return
        if (page.length === 0) {
          reachedEnd = true
          break
        }
        collected.unshift(page)
      }
      if (currentSession.current !== requestedSession) return
      if (collected.length > 0 || reachedEnd) {
        setOlderPagesState((current) => {
          const basePages = current.sessionId === requestedSession ? current.pages : []
          return {
            sessionId: requestedSession,
            pages: collected.length > 0 ? [...collected, ...basePages] : basePages,
            hasMore: reachedEnd ? false : (current.sessionId === requestedSession ? current.hasMore : true),
            loading: false,
            error: false,
          }
        })
      }
    } finally {
      if (currentSession.current === requestedSession) setRevealingAll(false)
    }
  }, [authoritative, loadOlderPage, sessionId])
  const effectiveStart = authoritative ? authoritativeStart : historyStart
  const hasMoreHistory = authoritative
    ? authoritativeStart > 0
    : (loadOlderPage === undefined ? historyStart > 0 : hasMorePages)
  return {
    historyStart: effectiveStart,
    visibleMessages,
    loadOlderHistory,
    revealAllHistory,
    revealingAll,
    hasMoreHistory,
    loadingOlder: loadingOlder || revealingAll,
    olderLoadError,
    hiddenOlderCount: authoritative ? authoritativeStart : null,
  }
}

export const useAvailableChatHeight = (fallbackHeight: number) => {
  const [measuredHeight, setMeasuredHeight] = useState(0)
  const onRegionHeightChange = useCallback((height: number) => {
    const rounded = Math.round(height)
    if (rounded <= 0) return
    setMeasuredHeight((prev) => (Math.abs(prev - rounded) >= 8 ? rounded : prev))
  }, [])
  return {
    availableChatHeight: measuredHeight > 0 ? measuredHeight : fallbackHeight,
    onRegionHeightChange,
  }
}
