import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { translateUntrusted } from './chatI18n.js'
import type { SessionGroup } from '../../../../../src/features/sessions/index.js'
import type { SessionSummary } from '../../../../../src/services/chat/index.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'
import {
  getCachedSummaries,
  patchCachedSessionMeta,
  setCachedSummaries,
  subscribeCachedSummaries,
} from './chatSessionCache.js'
import {
  buildDrawerGroups,
  filterSessionGroups,
  maxPinnedTimestamp,
  nextPinnedAt,
  planPinnedSessionReorder,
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
  readonly commitRename: (overrideDraft?: string) => Promise<void>
  readonly openDelete: (ids: readonly string[]) => void
  readonly cancelDelete: () => void
  readonly confirmDelete: () => Promise<void>
  readonly togglePinned: (summary: SessionSummary) => void
  readonly reorderPinned: (orderedPinnedIds: readonly string[]) => void
}

const applySummaryPinUpdate = (
  summary: SessionSummary,
  pinnedAt: number | undefined,
): SessionSummary => {
  if (pinnedAt !== undefined) {
    return summary.pinnedAt === pinnedAt ? summary : { ...summary, pinnedAt }
  }
  if (!('pinnedAt' in summary)) {
    return summary
  }
  const copy = { ...summary }
  delete (copy as { pinnedAt?: number }).pinnedAt
  return copy
}

const persistSinglePinValue = async (
  ports: ChatDrawerPorts,
  sessionId: string,
  pinnedAt: number | undefined,
): Promise<boolean> => {
  if (ports.pinSession !== undefined) {
    await ports.pinSession(sessionId, pinnedAt)
    return true
  }
  const opened = await ports.openSession(sessionId)
  if (opened === null) {
    return false
  }
  const next = { ...opened }
  if (pinnedAt === undefined) {
    delete next.pinnedAt
  } else {
    next.pinnedAt = pinnedAt
  }
  await ports.saveSession(next)
  return true
}

export const useChatDrawerSessions = (input: UseChatDrawerSessionsInput): ChatDrawerSessionsApi => {
  const i18n = useWorkbenchI18n()
  const { ports, cacheScope, drawerOpen, viewedSessionId, onViewedSessionRemoved } = input
  const summaryScope = cacheScope ?? ports
  const initialCached = getCachedSummaries(summaryScope)

  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(() => initialCached)
  const sessionsRef = useRef<readonly SessionSummary[] | null>(initialCached)
  sessionsRef.current = sessions
  const [loadFailed, setLoadFailed] = useState(false)
  const hasSessionSnapshot = useRef(initialCached !== null)

  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])

  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<SessionSummary | null>(null)
  const renamingRef = useRef<SessionSummary | null>(null)
  const [renameDraft, setRenameDraftState] = useState('')
  const renameDraftRef = useRef('')
  const [deletingIds, setDeletingIds] = useState<readonly string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const pinMutationQueueRef = useRef<Promise<void>>(Promise.resolve())
  const mutationRevRef = useRef(0)

  const setRenameDraft = useCallback((draft: string): void => {
    renameDraftRef.current = draft
    setRenameDraftState(draft)
  }, [])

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
    const revAtStart = mutationRevRef.current
    try {
      const summaries = await ports.listSummaries()
      if (revAtStart !== mutationRevRef.current) {
        return
      }
      hasSessionSnapshot.current = true
      sessionsRef.current = summaries
      setCachedSummaries(summaryScope, summaries)
      setSessions(summaries)
      setLoadFailed(false)
      if (ports.prefetchSessions !== undefined) {
        const warmupIds = [...summaries]
          .sort(
            (a, b) =>
              (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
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
      sessionsRef.current = nextSummaries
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
      setSessions((prev) => {
        const resolved = prev ?? cached
        sessionsRef.current = resolved
        return resolved
      })
      setLoadFailed(false)
    } else if (ports !== null && !drawerOpen && (recoveredFromNull || ports.prefetchSessions !== undefined)) {
      // 冷启动即后台静默预热历史列表与前 8 条会话；若在抽屉关闭时从无端口状态重装恢复，自动补拉一次列表。
      // （抽屉展开时由下方 `[drawerOpen, reload]` effect 负责拉取，避免同帧双发 `listSummaries`。）
      void reload()
    }
  }, [drawerOpen, ports, reload, summaryScope])

  const cancelRename = useCallback((): void => {
    renamingRef.current = null
    renameDraftRef.current = ''
    setRenameDraftState('')
    setRenaming(null)
  }, [])

  const commitRename = useCallback(
    async (overrideDraft?: string): Promise<void> => {
      const target = renamingRef.current
      if (target === null) {
        return
      }
      const rawDraft = typeof overrideDraft === 'string' ? overrideDraft : renameDraftRef.current
      const next = rawDraft.trim()
      // 原子摘除当前编辑目标，杜绝 onSubmitEditing / 确认按钮 / onBlur / 抽屉收起同帧重入双发
      renamingRef.current = null
      renameDraftRef.current = ''
      setRenameDraftState('')
      setRenaming(null)

      if (next === '' || next === target.title) {
        return
      }
      if (ports === null) {
        setActionError(i18n.drawer.renameFailed)
        return
      }

      const rev = ++mutationRevRef.current
      const previousList = sessionsRef.current
      if (previousList !== null) {
        const optimisticList = previousList.map((item) =>
          item.id === target.id ? { ...item, title: next } : item,
        )
        sessionsRef.current = optimisticList
        setSessions(optimisticList)
        setCachedSummaries(summaryScope, optimisticList)
      }
      patchCachedSessionMeta(summaryScope, target.id, { title: next })

      try {
        const ok = await ports.renameSession(target.id, next)
        if (!ok) {
          patchCachedSessionMeta(summaryScope, target.id, { title: target.title })
          setActionError(i18n.drawer.renameFailed)
          if (rev === mutationRevRef.current) {
            await reload()
          }
          return
        }
        if (rev === mutationRevRef.current && previousList === null) {
          await reload()
        }
      } catch {
        patchCachedSessionMeta(summaryScope, target.id, { title: target.title })
        setActionError(i18n.drawer.renameFailed)
        if (rev === mutationRevRef.current) {
          await reload()
        }
      }
    },
    [i18n.drawer.renameFailed, ports, reload, summaryScope],
  )

  const openRename = useCallback(
    (summary: SessionSummary): void => {
      if (renamingRef.current !== null && renamingRef.current.id !== summary.id) {
        void commitRename()
      }
      renamingRef.current = summary
      renameDraftRef.current = summary.title
      setRenameDraftState(summary.title)
      setRenaming(summary)
    },
    [commitRename],
  )

  // 每次打开抽屉重读一次；关闭抽屉时若存在未提交的有效重命名草稿先自动提交落库（防点遮罩/切会话丢字），再清理搜索词与多选态（U11）。
  const wasDrawerOpen = useRef(false)
  useEffect(() => {
    if (drawerOpen) {
      wasDrawerOpen.current = true
      void reload()
      return
    }
    if (!wasDrawerOpen.current) return
    wasDrawerOpen.current = false
    if (renamingRef.current !== null) {
      void commitRename()
    }
    setQuery('')
    setSelecting(false)
    setSelectedIds([])
    setDeletingIds(null)
  }, [commitRename, drawerOpen, reload])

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

  const enterSelection = useCallback((): void => {
    if (renamingRef.current !== null) {
      void commitRename()
    }
    setSelecting(true)
  }, [commitRename])

  const exitSelection = useCallback((): void => {
    setSelecting(false)
    setSelectedIds([])
  }, [])

  const toggleSelected = useCallback((id: string): void => {
    setSelectedIds((current) => toggleSelectedId(current, id))
  }, [])

  const openDelete = useCallback((ids: readonly string[]): void => {
    if (ids.length > 0) {
      setDeletingIds(ids)
    }
  }, [])

  const cancelDelete = useCallback((): void => {
    setDeletingIds(null)
  }, [])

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

  const enqueuePinPersistence = useCallback(
    (
      activePorts: ChatDrawerPorts,
      updates: readonly { readonly id: string; readonly pinnedAt: number | undefined }[],
      reloadWhenSynced = false,
    ): void => {
      const rev = ++mutationRevRef.current
      pinMutationQueueRef.current = pinMutationQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          let allOk = true
          for (const item of updates) {
            try {
              const ok = await persistSinglePinValue(activePorts, item.id, item.pinnedAt)
              if (!ok) allOk = false
            } catch {
              allOk = false
            }
          }
          if (!allOk) {
            setActionError(translateUntrusted('sessionPinFailed'))
            if (rev === mutationRevRef.current) {
              await reload()
            }
            return
          }
          // 乐观更新已同步写好 sessionsRef / React state / 摘要缓存（且未变动会话保持对象引用全等）；
          // 写库成功后严禁无条件全表 reload() 生成新对象引用击穿整棵 SectionList 的 React.memo 引发二次闪绘。
          if (reloadWhenSynced && rev === mutationRevRef.current) {
            await reload()
          }
        })
    },
    [reload],
  )

  const togglePinned = useCallback(
    (summary: SessionSummary): void => {
      if (ports === null) {
        setActionError(translateUntrusted('sessionPinFailed'))
        return
      }
      const currentList = sessionsRef.current
      const pinnedAt = nextPinnedAt(summary.pinnedAt, Date.now(), maxPinnedTimestamp(currentList))
      if (currentList !== null) {
        const nextList = currentList.map((item) =>
          item.id === summary.id ? applySummaryPinUpdate(item, pinnedAt) : item,
        )
        sessionsRef.current = nextList
        setSessions(nextList)
        setCachedSummaries(summaryScope, nextList)
      }
      patchCachedSessionMeta(summaryScope, summary.id, { hasPinnedAt: true, pinnedAt })
      enqueuePinPersistence(ports, [{ id: summary.id, pinnedAt }], currentList === null)
    },
    [enqueuePinPersistence, ports, summaryScope],
  )

  const reorderPinned = useCallback(
    (orderedPinnedIds: readonly string[]): void => {
      if (ports === null) {
        setActionError(translateUntrusted('sessionPinFailed'))
        return
      }
      const currentList = sessionsRef.current
      if (currentList === null) {
        return
      }
      const plan = planPinnedSessionReorder(currentList, orderedPinnedIds, Date.now())
      if (!plan.changed) {
        return
      }
      sessionsRef.current = plan.nextSummaries
      setSessions(plan.nextSummaries)
      setCachedSummaries(summaryScope, plan.nextSummaries)
      for (const update of plan.updates) {
        patchCachedSessionMeta(summaryScope, update.id, {
          hasPinnedAt: true,
          pinnedAt: update.pinnedAt,
        })
      }
      enqueuePinPersistence(ports, plan.updates, false)
    },
    [enqueuePinPersistence, ports, summaryScope],
  )

  const clearActionError = useCallback((): void => {
    setActionError(null)
  }, [])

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
    clearActionError,
    enterSelection,
    exitSelection,
    toggleSelected,
    // 只收集当前筛选结果的 ID，按分组显示顺序选中。
    selectAll: () => setSelectedIds(visibleGroups.flatMap((group) => group.sessions.map((session) => session.id))),
    openRename,
    cancelRename,
    commitRename,
    openDelete,
    cancelDelete,
    confirmDelete,
    togglePinned,
    reorderPinned,
  }
}
