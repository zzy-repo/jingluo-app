import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { translateUntrusted } from './chatI18n.js'
import type { SessionGroup } from '../../../../../src/features/sessions/index.js'
import type { SessionSummary } from '../../../../../src/services/chat/index.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'
import { getCachedSummaries, setCachedSummaries, subscribeCachedSummaries } from './chatSessionCache.js'
import {
  buildDrawerGroups,
  filterSessionGroups,
  nextPinnedAt,
  toggleSelectedId,
} from './chatDrawerViewModel.js'
import { useWorkbenchI18n } from './chatScreenLabels.js'

export interface UseChatDrawerSessionsInput {
  readonly ports: ChatDrawerPorts | null

  /** 可选缓存作用域（如 DI container）；缺省按 ports 实例隔离 */
  readonly cacheScope?: object | null

  readonly drawerOpen: boolean

  readonly viewedSessionId: string | null

  readonly onViewedSessionRemoved: () => void
}

export interface ChatDrawerSessionsApi {
  readonly sessions: readonly SessionSummary[] | null
  readonly loadFailed: boolean

  readonly reload: () => Promise<void>
  readonly prefetchSession: (id: string) => void
  readonly groups: ReturnType<typeof buildDrawerGroups>

  readonly query: string
  readonly setQuery: (query: string) => void

  readonly visibleGroups: readonly SessionGroup[]
  readonly selecting: boolean
  readonly selectedIds: readonly string[]
  readonly selectedSet: ReadonlySet<string>
  readonly allSessionIds: readonly string[]

  readonly renaming: SessionSummary | null
  readonly renameDraft: string
  readonly setRenameDraft: (draft: string) => void

  readonly deletingIds: readonly string[] | null

  readonly busy: boolean

  readonly actionError: string | null
  readonly clearActionError: () => void
  readonly enterSelection: () => void
  readonly exitSelection: () => void
  readonly toggleSelected: (id: string) => void
  readonly selectAll: () => void
  readonly openRename: (summary: SessionSummary) => void
  readonly cancelRename: () => void
  readonly commitRename: () => Promise<void>
  readonly openDelete: (ids: readonly string[]) => void
  readonly cancelDelete: () => void
  readonly confirmDelete: () => Promise<void>
  readonly togglePinned: (summary: SessionSummary) => void
}

export const useChatDrawerSessions = (input: UseChatDrawerSessionsInput): ChatDrawerSessionsApi => {
  const i18n = useWorkbenchI18n()
  const { ports, cacheScope, drawerOpen, viewedSessionId, onViewedSessionRemoved } = input
  const summaryScope = cacheScope ?? ports
  const initialCached = getCachedSummaries(summaryScope)

  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(() => initialCached)
  const [loadFailed, setLoadFailed] = useState(false)
  const hasSessionSnapshot = useRef(initialCached !== null)

  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])

  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<SessionSummary | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deletingIds, setDeletingIds] = useState<readonly string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const prefetchSession = useCallback(
    (id: string): void => {
      if (ports === null || id === '' || id === 'new') return
      void ports.openSession(id).catch(() => undefined)
    },
    [ports],
  )

  const reload = useCallback(async (): Promise<void> => {
    if (ports === null) {
      if (!hasSessionSnapshot.current) setLoadFailed(true)
      return
    }
    try {
      const summaries = await ports.listSummaries()
      hasSessionSnapshot.current = true
      setCachedSummaries(summaryScope, summaries)
      setSessions(summaries)
      setLoadFailed(false)
      if (ports.prefetchSessions !== undefined) {
        const warmupIds = [...summaries]
          .sort(
            (a, b) =>
              (typeof b.pinnedAt === 'number' ? 1 : 0) - (typeof a.pinnedAt === 'number' ? 1 : 0) ||
              b.updatedAt - a.updatedAt,
          )
          .map((item) => item.id)
          .filter((id) => id !== viewedSessionId)
        ports.prefetchSessions(warmupIds)
      }
    } catch {
      if (!hasSessionSnapshot.current) setLoadFailed(true)
    }
  }, [ports, summaryScope, viewedSessionId])

  useEffect(() => {
    return subscribeCachedSummaries(summaryScope, (nextSummaries) => {
      hasSessionSnapshot.current = true
      setSessions(nextSummaries)
      setLoadFailed(false)
    })
  }, [summaryScope])

  const prevPortsRef = useRef(ports)
  useEffect(() => {
    const recoveredFromNull = prevPortsRef.current === null && ports !== null
    prevPortsRef.current = ports
    const cached = getCachedSummaries(summaryScope)
    if (cached !== null) {
      hasSessionSnapshot.current = true
      setSessions((prev) => prev ?? cached)
      setLoadFailed(false)
    } else if (ports !== null && !drawerOpen && (recoveredFromNull || ports.prefetchSessions !== undefined)) {
      // 冷启动即后台静默预热历史列表与前 8 条会话；若在抽屉关闭时从无端口状态重装恢复，自动补拉一次列表。
      // （抽屉展开时由下方 `[drawerOpen, reload]` effect 负责拉取，避免同帧双发 `listSummaries`。）
      void reload()
    }
  }, [drawerOpen, ports, reload, summaryScope])

  // 每次打开抽屉重读一次；完全关闭抽屉后自动清理搜索词、多选与行内重命名态（U11）。
  const wasDrawerOpen = useRef(false)
  useEffect(() => {
    if (drawerOpen) {
      wasDrawerOpen.current = true
      void reload()
      return
    }
    if (!wasDrawerOpen.current) return
    wasDrawerOpen.current = false
    setQuery('')
    setSelecting(false)
    setSelectedIds([])
    setRenaming(null)
    setDeletingIds(null)
  }, [drawerOpen, reload])

  const groups = useMemo(
    () =>
      sessions === null
        ? []
        : buildDrawerGroups(sessions, Date.now(), (key) => translateUntrusted(key)),
    [sessions]
  )
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const visibleGroups = useMemo(() => filterSessionGroups(groups, query), [groups, query])

  const allSessionIds = useMemo(
    () => (sessions === null ? [] : sessions.map((session) => session.id)),
    [sessions]
  )

  const exitSelection = (): void => {
    setSelecting(false)
    setSelectedIds([])
  }

  const openRename = (summary: SessionSummary): void => {
    setRenameDraft(summary.title)
    setRenaming(summary)
  }
  const commitRename = async (): Promise<void> => {
    const target = renaming
    if (ports === null || target === null || busy) {
      return
    }
    const next = renameDraft.trim()
    if (next === '' || next === target.title) {
      setRenaming(null)
      return
    }
    setBusy(true)
    try {
      const ok = await ports.renameSession(target.id, next)
      if (!ok) {
        setActionError(i18n.drawer.renameFailed)
        return
      }
      setRenaming(null)
      await reload()
    } catch {
      setActionError(i18n.drawer.renameFailed)
    } finally {
      setBusy(false)
    }
  }

  const openDelete = (ids: readonly string[]): void => {
    if (ids.length > 0) {
      setDeletingIds(ids)
    }
  }
  const confirmDelete = async (): Promise<void> => {
    const ids = deletingIds
    if (ports === null || ids === null || ids.length === 0 || busy) {
      return
    }
    setBusy(true)
    setDeletingIds(null)
    const deletedIds: string[] = []
    for (const id of ids) {
      try {
        if (await ports.deleteSession(id)) deletedIds.push(id)
      } catch {
        // Continue deleting the other selected conversations.
      }
    }
    setSelectedIds((current) => current.filter((id) => !deletedIds.includes(id)))
    setBusy(false)
    if (viewedSessionId !== null && deletedIds.includes(viewedSessionId)) {
      onViewedSessionRemoved()
    }
    await reload()
    if (deletedIds.length !== ids.length) {
      setActionError(translateUntrusted('sessionDeleteFailed'))
    }
  }

  const togglePinned = (summary: SessionSummary): void => {
    if (ports === null) {
      setActionError(translateUntrusted('sessionPinFailed'))
      return
    }
    const pinnedAt = nextPinnedAt(summary.pinnedAt, Date.now())
    if (ports.pinSession !== undefined) {
      // 优先走仓储原子 UPDATE sessions（O(1) 且不重写消息，杜绝与后台流式落盘竞态）
      void ports
        .pinSession(summary.id, pinnedAt)
        .then(async () => {
          await reload()
        })
        .catch(() => {
          setActionError(translateUntrusted('sessionPinFailed'))
        })
      return
    }
    void ports
      .openSession(summary.id)
      .then(async (opened) => {
        if (opened === null) {
          // 会话已经不在了（在别处删掉 / 分支被清）：置顶没有发生，别装作发生
          setActionError(translateUntrusted('sessionPinFailed'))
          return
        }
        const next = { ...opened }
        const fallbackPinnedAt = nextPinnedAt(next.pinnedAt, Date.now())
        if (fallbackPinnedAt === undefined) {
          delete next.pinnedAt
        } else {
          next.pinnedAt = fallbackPinnedAt
        }
        await ports.saveSession(next)
        await reload()
      })
      .catch(() => {
        setActionError(translateUntrusted('sessionPinFailed'))
      })
  }

  return {
    sessions,
    loadFailed,
    reload,
    prefetchSession,
    groups,
    query,
    setQuery,
    visibleGroups,
    selecting,
    selectedIds,
    selectedSet,
    allSessionIds,
    renaming,
    renameDraft,
    setRenameDraft,
    deletingIds,
    busy,
    actionError,
    clearActionError: () => setActionError(null),
    enterSelection: () => setSelecting(true),
    exitSelection,
    toggleSelected: (id: string) => setSelectedIds((current) => toggleSelectedId(current, id)),
    // 只收集当前筛选结果的 ID，按分组显示顺序选中。
    selectAll: () => setSelectedIds(visibleGroups.flatMap((group) => group.sessions.map((session) => session.id))),
    openRename,
    cancelRename: () => setRenaming(null),
    commitRename,
    openDelete,
    cancelDelete: () => setDeletingIds(null),
    confirmDelete,
    togglePinned,
  }
}
