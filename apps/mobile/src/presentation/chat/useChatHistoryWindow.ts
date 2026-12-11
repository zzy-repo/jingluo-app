import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CHAT_HISTORY_PAGE_SIZE, chatHistoryStart } from './chatHistoryWindow.js'

export const useChatHistoryWindow = <Message extends { readonly id: string }>(
  messages: readonly Message[],
  sessionId: string | null | undefined,
  loadOlderPage?: () => Promise<readonly Message[]>,
  authoritative = false,
) => {
  const [olderPagesState, setOlderPagesState] = useState<{ sessionId: typeof sessionId; pages: readonly (readonly Message[])[]; hasMore: boolean }>({ sessionId, pages: [], hasMore: true })
  const [revealingAll, setRevealingAll] = useState(false)
  const olderPages = loadOlderPage !== undefined && olderPagesState.sessionId === sessionId ? olderPagesState.pages : []
  const hasMorePages = olderPagesState.sessionId === sessionId ? olderPagesState.hasMore : true
  const pageRequest = useRef<Promise<void> | null>(null)
  const currentSession = useRef(sessionId)
  if (currentSession.current !== sessionId) {
    currentSession.current = sessionId
    pageRequest.current = null
  }
  useEffect(() => {
    setOlderPagesState({ sessionId, pages: [], hasMore: true })
  }, [sessionId])
  const [window, setWindow] = useState<{ sessionId: typeof sessionId; firstLoadedId: string | null }>()

  const historyStart = useMemo(() => chatHistoryStart(
    messages,
    window?.sessionId === sessionId ? window?.firstLoadedId : undefined,
  ), [messages, sessionId, window])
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
          const index = messages.findIndex((candidate) => candidate.id === msg.id)
          if (index >= 0) return Math.min(index, historyStart)
        }
      }
    }
    return historyStart
  }, [authoritative, historyStart, messages, olderPages, sessionId, window])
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
      if (authoritativeStart <= 0) return
      const previousStart = Math.max(0, authoritativeStart - CHAT_HISTORY_PAGE_SIZE)
      setWindow({ sessionId, firstLoadedId: messages[previousStart]?.id ?? null })
      return
    }
    if ((loadOlderPage === undefined || !hasMorePages) && historyStart > 0) {
      const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
      setWindow({ sessionId, firstLoadedId: messages[previousStart]?.id ?? null })
      return
    }
    if (loadOlderPage !== undefined && hasMorePages) {
      if (pageRequest.current !== null) return pageRequest.current ?? undefined
      const requestedSession = sessionId
      const request = loadOlderPage().then((page) => {
        if (currentSession.current !== requestedSession || pageRequest.current !== request) return
        if (page.length === 0) {
          const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
          setWindow({ sessionId, firstLoadedId: messages[previousStart]?.id ?? null })
          setOlderPagesState((current) => current.sessionId === requestedSession ? { ...current, hasMore: false } : current)
          return
        }

        setOlderPagesState((current) => current.sessionId === requestedSession
          ? { ...current, pages: [page, ...current.pages] }
          : { sessionId: requestedSession, pages: [page], hasMore: true })
      }).catch(() => {
        // Keep the current window and let the next scroll retry the read.
      }).finally(() => {
        if (pageRequest.current === request) pageRequest.current = null
      })
      pageRequest.current = request
      return request
    }
    if (historyStart === 0) return
    const previousStart = Math.max(0, historyStart - CHAT_HISTORY_PAGE_SIZE)
    setWindow({ sessionId, firstLoadedId: messages[previousStart]?.id ?? null })
  }, [authoritative, authoritativeStart, hasMorePages, loadOlderPage, sessionId, historyStart, messages])
  const revealAllHistory = useCallback(async (): Promise<void> => {
    const requestedSession = sessionId
    setRevealingAll(true)
    setWindow({ sessionId: requestedSession, firstLoadedId: null })
    try {
      if (authoritative || loadOlderPage === undefined) return
      // 若存在磁盘更早分页（权威会话尚未加载完），循环拉完再交回调用方滚顶。
      const MAX_REVEAL_PAGES = 64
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
          return
        }
        if (currentSession.current !== requestedSession) return
        if (page.length === 0) {
          setOlderPagesState((current) => current.sessionId === requestedSession ? { ...current, hasMore: false } : current)
          return
        }
        setOlderPagesState((current) => current.sessionId === requestedSession
          ? { ...current, pages: [page, ...current.pages] }
          : { sessionId: requestedSession, pages: [page], hasMore: true })
      }
    } finally {
      if (currentSession.current === requestedSession) setRevealingAll(false)
    }
  }, [authoritative, loadOlderPage, sessionId])
  const effectiveStart = authoritative ? authoritativeStart : historyStart
  return {
    historyStart: effectiveStart,
    visibleMessages,
    loadOlderHistory,
    revealAllHistory,
    revealingAll,
    hasMoreHistory: authoritative
      ? authoritativeStart > 0
      : (loadOlderPage === undefined ? historyStart > 0 : hasMorePages),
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
