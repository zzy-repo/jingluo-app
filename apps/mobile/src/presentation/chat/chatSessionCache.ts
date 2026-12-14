import type { Session, SessionSummary } from './chatScreenModel.js'

const MAX_CACHED_SESSIONS = 24
export const MAX_CACHED_TOTAL_MESSAGES = 4_000
export const MAX_PREFETCH_SESSION_MESSAGES = 1_200

export type CachedSessionMetaPatch = {
  readonly title?: string
  readonly pinnedAt?: number | undefined
  readonly hasPinnedAt?: boolean
}

export type CachedSessionMetaListener = (event: {
  readonly sessionId: string
  readonly patch: CachedSessionMetaPatch
}) => void

export type CachedSummariesListener = (summaries: readonly SessionSummary[]) => void

type ScopedSessionCache = {
  summaries: readonly SessionSummary[] | null
  readonly summaryById: Map<string, SessionSummary>
  readonly sessions: Map<string, Session>
  readonly inflightPrefetch: Map<string, Promise<Session | null>>
  readonly metaListeners: Set<CachedSessionMetaListener>
  readonly summaryListeners: Set<CachedSummariesListener>
}

const caches = new WeakMap<object, ScopedSessionCache>()

const ensureScope = (scope: object): ScopedSessionCache => {
  let entry = caches.get(scope)
  if (entry === undefined) {
    entry = {
      summaries: null,
      summaryById: new Map(),
      sessions: new Map(),
      inflightPrefetch: new Map(),
      metaListeners: new Set(),
      summaryListeners: new Set(),
    }
    caches.set(scope, entry)
  }
  return entry
}

const notifySummaryListeners = (entry: ScopedSessionCache): void => {
  if (entry.summaries === null || entry.summaryListeners.size === 0) return
  const snapshot = entry.summaries
  for (const listener of Array.from(entry.summaryListeners)) {
    listener(snapshot)
  }
}

const summariesEqualItem = (a: SessionSummary, b: SessionSummary): boolean =>
  a.id === b.id &&
  a.title === b.title &&
  a.createdAt === b.createdAt &&
  a.updatedAt === b.updatedAt &&
  a.pinnedAt === b.pinnedAt &&
  ('pinnedAt' in a) === ('pinnedAt' in b)

const upsertSummaryIntoList = (entry: ScopedSessionCache, nextSummary: SessionSummary): void => {
  entry.summaryById.set(nextSummary.id, nextSummary)
  if (entry.summaries === null) return
  const index = entry.summaries.findIndex((item) => item.id === nextSummary.id)
  if (index >= 0) {
    const existing = entry.summaries[index]!
    if (summariesEqualItem(existing, nextSummary)) return
    const copy = entry.summaries.slice()
    copy[index] = nextSummary
    entry.summaries = copy
    notifySummaryListeners(entry)
    return
  }
  entry.summaries = [...entry.summaries, nextSummary]
  notifySummaryListeners(entry)
}

const trimSessionCacheBudget = (entry: ScopedSessionCache, protectedId?: string): void => {
  let totalMessages = 0
  for (const cached of entry.sessions.values()) {
    totalMessages += cached.messages.length
  }
  if (entry.sessions.size <= MAX_CACHED_SESSIONS && totalMessages <= MAX_CACHED_TOTAL_MESSAGES) {
    return
  }
  for (const [id, cached] of Array.from(entry.sessions.entries())) {
    if (entry.sessions.size <= 1) break
    if (entry.sessions.size <= MAX_CACHED_SESSIONS && totalMessages <= MAX_CACHED_TOTAL_MESSAGES) break
    if (id === protectedId) continue
    entry.sessions.delete(id)
    totalMessages -= cached.messages.length
  }
}

export const subscribeCachedSessionMeta = (
  scope: object | null | undefined,
  listener: CachedSessionMetaListener,
): (() => void) => {
  if (scope === null || scope === undefined) return () => {}
  const entry = ensureScope(scope)
  entry.metaListeners.add(listener)
  return () => {
    entry.metaListeners.delete(listener)
  }
}

export const subscribeCachedSummaries = (
  scope: object | null | undefined,
  listener: CachedSummariesListener,
): (() => void) => {
  if (scope === null || scope === undefined) return () => {}
  const entry = ensureScope(scope)
  entry.summaryListeners.add(listener)
  return () => {
    entry.summaryListeners.delete(listener)
  }
}

export const getCachedSummaries = (scope: object | null | undefined): readonly SessionSummary[] | null => {
  if (scope === null || scope === undefined) return null
  return caches.get(scope)?.summaries ?? null
}

export const setCachedSummaries = (
  scope: object | null | undefined,
  summaries: readonly SessionSummary[],
): void => {
  if (scope === null || scope === undefined) return
  const entry = ensureScope(scope)
  entry.summaries = summaries
  entry.summaryById.clear()
  for (const summary of summaries) {
    entry.summaryById.set(summary.id, summary)
  }
  notifySummaryListeners(entry)
}

export const getCachedSessionSummary = (
  scope: object | null | undefined,
  sessionId: string | null | undefined,
): SessionSummary | undefined => {
  if (scope === null || scope === undefined || sessionId === null || sessionId === undefined || sessionId === '' || sessionId === 'new') {
    return undefined
  }
  return caches.get(scope)?.summaryById.get(sessionId)
}

export const getCachedSession = (
  scope: object | null | undefined,
  sessionId: string | null | undefined,
): Session | undefined => {
  if (scope === null || scope === undefined || sessionId === null || sessionId === undefined || sessionId === '' || sessionId === 'new') {
    return undefined
  }
  const entry = caches.get(scope)
  if (entry === undefined) return undefined
  const hit = entry.sessions.get(sessionId)
  if (hit === undefined) return undefined
  entry.sessions.delete(sessionId)
  entry.sessions.set(sessionId, hit)
  return hit
}

const buildNextSummary = (existingSummary: SessionSummary | undefined, session: Session): SessionSummary => {
  const base: SessionSummary = existingSummary === undefined
    ? {
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }
    : {
        ...existingSummary,
        title: session.title !== '' || existingSummary.title === '' ? session.title : existingSummary.title,
        updatedAt: Math.max(existingSummary.updatedAt, session.updatedAt),
      }
  if (session.pinnedAt !== undefined) {
    return { ...base, pinnedAt: session.pinnedAt }
  }
  const copy = { ...base }
  delete (copy as { pinnedAt?: number }).pinnedAt
  return copy
}

export const setCachedSession = (
  scope: object | null | undefined,
  session: Session | null | undefined,
): void => {
  if (scope === null || scope === undefined || session === null || session === undefined) return
  const entry = ensureScope(scope)
  entry.sessions.delete(session.id)
  entry.sessions.set(session.id, session)
  trimSessionCacheBudget(entry, session.id)
  const existingSummary = entry.summaryById.get(session.id)
  const nextSummary = buildNextSummary(existingSummary, session)
  upsertSummaryIntoList(entry, nextSummary)
}

export const updateCachedSessionIfPresent = (
  scope: object | null | undefined,
  session: Session | null | undefined,
): void => {
  if (scope === null || scope === undefined || session === null || session === undefined) return
  const entry = caches.get(scope)
  if (entry === undefined || !entry.sessions.has(session.id)) return
  setCachedSession(scope, session)
}

export const patchCachedSessionMeta = (
  scope: object | null | undefined,
  sessionId: string,
  patch: CachedSessionMetaPatch,
): void => {
  if (scope === null || scope === undefined) return
  const entry = caches.get(scope)
  if (entry !== undefined) {
    const existingSession = entry.sessions.get(sessionId)
    if (existingSession !== undefined) {
      const next: Session = {
        ...existingSession,
        ...(patch.title === undefined ? {} : { title: patch.title }),
      }
      if (patch.hasPinnedAt) {
        if (patch.pinnedAt === undefined) delete (next as { pinnedAt?: number }).pinnedAt
        else (next as { pinnedAt?: number }).pinnedAt = patch.pinnedAt
      }
      entry.sessions.set(sessionId, next)
    }
    const existingSummary = entry.summaryById.get(sessionId)
    if (existingSummary !== undefined) {
      const nextSummary: SessionSummary = {
        ...existingSummary,
        ...(patch.title === undefined ? {} : { title: patch.title }),
      }
      if (patch.hasPinnedAt) {
        if (patch.pinnedAt === undefined) delete (nextSummary as { pinnedAt?: number }).pinnedAt
        else (nextSummary as { pinnedAt?: number }).pinnedAt = patch.pinnedAt
      }
      entry.summaryById.set(sessionId, nextSummary)
    }
    if (entry.summaries !== null) {
      let changed = false
      const nextList = entry.summaries.map((item) => {
        if (item.id !== sessionId) return item
        const nextItem: SessionSummary = {
          ...item,
          ...(patch.title === undefined ? {} : { title: patch.title }),
        }
        if (patch.hasPinnedAt) {
          if (patch.pinnedAt === undefined) delete (nextItem as { pinnedAt?: number }).pinnedAt
          else (nextItem as { pinnedAt?: number }).pinnedAt = patch.pinnedAt
        }
        if (!summariesEqualItem(item, nextItem)) changed = true
        return nextItem
      })
      if (changed) {
        entry.summaries = nextList
        notifySummaryListeners(entry)
      }
    }
    for (const listener of Array.from(entry.metaListeners)) {
      listener({ sessionId, patch })
    }
  }
}

export const evictCachedSession = (
  scope: object | null | undefined,
  sessionId: string,
): void => {
  if (scope === null || scope === undefined) return
  const entry = caches.get(scope)
  if (entry === undefined) return
  entry.sessions.delete(sessionId)
  entry.inflightPrefetch.delete(sessionId)
  entry.summaryById.delete(sessionId)
  if (entry.summaries !== null) {
    const before = entry.summaries.length
    entry.summaries = entry.summaries.filter((item) => item.id !== sessionId)
    if (entry.summaries.length !== before) {
      notifySummaryListeners(entry)
    }
  }
}

export const prefetchCachedSession = (
  scope: object | null | undefined,
  sessionId: string,
  loader: (id: string) => Promise<Session | null>,
  options?: { readonly maxRetainedMessages?: number },
): Promise<Session | null> => {
  if (scope === null || scope === undefined || sessionId === '' || sessionId === 'new') {
    return loader(sessionId)
  }
  const entry = ensureScope(scope)
  const existing = entry.sessions.get(sessionId)
  if (existing !== undefined) return Promise.resolve(existing)
  const inflight = entry.inflightPrefetch.get(sessionId)
  if (inflight !== undefined) return inflight
  const maxMessages = options?.maxRetainedMessages
  const promise = loader(sessionId)
    .then((session) => {
      if (session !== null) {
        if (maxMessages !== undefined && session.messages.length > maxMessages) {
          const existingSummary = entry.summaryById.get(session.id)
          upsertSummaryIntoList(entry, buildNextSummary(existingSummary, session))
        } else {
          setCachedSession(scope, session)
        }
      }
      return session
    })
    .finally(() => {
      if (entry.inflightPrefetch.get(sessionId) === promise) {
        entry.inflightPrefetch.delete(sessionId)
      }
    })
  entry.inflightPrefetch.set(sessionId, promise)
  return promise
}

const DEFAULT_PREFETCH_LIMIT = 16

export const yieldToIdleSlice = (): Promise<void> =>
  new Promise((resolve) => {
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => unknown }).requestIdleCallback
    if (typeof idle === 'function') {
      idle(() => resolve(), { timeout: 60 })
      return
    }
    const timer = setTimeout(resolve, 16) as unknown as { unref?: () => void }
    timer?.unref?.()
  })

export interface PrefetchSessionsOptions {
  readonly initialDelay?: () => Promise<void>
  readonly yieldBetween?: () => Promise<void>
  readonly maxSessionMessages?: number
}

export const prefetchCachedSessions = async (
  scope: object | null | undefined,
  sessionIds: readonly string[],
  loader: (id: string) => Promise<Session | null>,
  limit = DEFAULT_PREFETCH_LIMIT,
  options?: PrefetchSessionsOptions,
): Promise<void> => {
  if (scope === null || scope === undefined || limit <= 0) return
  const entry = ensureScope(scope)
  const targets: string[] = []
  for (const id of sessionIds) {
    if (targets.length >= limit) break
    if (id === '' || id === 'new' || entry.sessions.has(id) || entry.inflightPrefetch.has(id)) continue
    targets.push(id)
  }
  if (targets.length === 0) return
  if (options?.initialDelay !== undefined) {
    await options.initialDelay()
  }
  const maxRetainedMessages = options?.maxSessionMessages ?? MAX_PREFETCH_SESSION_MESSAGES
  for (let index = 0; index < targets.length; index += 1) {
    if (index > 0 && options?.yieldBetween !== undefined) {
      await options.yieldBetween()
    }
    const id = targets[index]!
    try {
      await prefetchCachedSession(scope, id, loader, { maxRetainedMessages })
    } catch {
      // Best-effort warmup; ignore failures here so foreground clicks handle errors directly.
    }
  }
}
