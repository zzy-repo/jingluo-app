import type { Session, SessionSummary } from './chatScreenModel.js'

const MAX_CACHED_SESSIONS = 12

type ScopedSessionCache = {
  summaries: readonly SessionSummary[] | null
  readonly summaryById: Map<string, SessionSummary>
  readonly sessions: Map<string, Session>
  readonly inflightPrefetch: Map<string, Promise<Session | null>>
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
    }
    caches.set(scope, entry)
  }
  return entry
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

export const setCachedSession = (
  scope: object | null | undefined,
  session: Session | null | undefined,
): void => {
  if (scope === null || scope === undefined || session === null || session === undefined) return
  const entry = ensureScope(scope)
  entry.sessions.delete(session.id)
  entry.sessions.set(session.id, session)
  while (entry.sessions.size > MAX_CACHED_SESSIONS) {
    const oldest = entry.sessions.keys().next().value
    if (oldest === undefined) break
    entry.sessions.delete(oldest)
  }
  const existingSummary = entry.summaryById.get(session.id)
  const nextSummary: SessionSummary = existingSummary === undefined
    ? {
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.pinnedAt === undefined ? {} : { pinnedAt: session.pinnedAt }),
      }
    : {
        ...existingSummary,
        title: session.title,
        updatedAt: session.updatedAt,
        ...(session.pinnedAt === undefined ? {} : { pinnedAt: session.pinnedAt }),
      }
  entry.summaryById.set(session.id, nextSummary)
}

export const patchCachedSessionMeta = (
  scope: object | null | undefined,
  sessionId: string,
  patch: { readonly title?: string; readonly pinnedAt?: number | undefined; readonly hasPinnedAt?: boolean },
): void => {
  if (scope === null || scope === undefined) return
  const entry = caches.get(scope)
  if (entry === undefined) return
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
    entry.summaries = entry.summaries.map((item) => {
      if (item.id !== sessionId) return item
      const nextItem: SessionSummary = {
        ...item,
        ...(patch.title === undefined ? {} : { title: patch.title }),
      }
      if (patch.hasPinnedAt) {
        if (patch.pinnedAt === undefined) delete (nextItem as { pinnedAt?: number }).pinnedAt
        else (nextItem as { pinnedAt?: number }).pinnedAt = patch.pinnedAt
      }
      return nextItem
    })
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
    entry.summaries = entry.summaries.filter((item) => item.id !== sessionId)
  }
}

export const prefetchCachedSession = (
  scope: object | null | undefined,
  sessionId: string,
  loader: (id: string) => Promise<Session | null>,
): Promise<Session | null> => {
  if (scope === null || scope === undefined || sessionId === '' || sessionId === 'new') {
    return loader(sessionId)
  }
  const entry = ensureScope(scope)
  const existing = entry.sessions.get(sessionId)
  if (existing !== undefined) return Promise.resolve(existing)
  const inflight = entry.inflightPrefetch.get(sessionId)
  if (inflight !== undefined) return inflight
  const promise = loader(sessionId)
    .then((session) => {
      if (session !== null) setCachedSession(scope, session)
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

const DEFAULT_PREFETCH_LIMIT = 8

export const prefetchCachedSessions = async (
  scope: object | null | undefined,
  sessionIds: readonly string[],
  loader: (id: string) => Promise<Session | null>,
  limit = DEFAULT_PREFETCH_LIMIT,
): Promise<void> => {
  if (scope === null || scope === undefined || limit <= 0) return
  const entry = ensureScope(scope)
  const targets: string[] = []
  for (const id of sessionIds) {
    if (targets.length >= limit) break
    if (id === '' || id === 'new' || entry.sessions.has(id) || entry.inflightPrefetch.has(id)) continue
    targets.push(id)
  }
  for (const id of targets) {
    try {
      await prefetchCachedSession(scope, id, loader)
    } catch {
      // Best-effort warmup; ignore failures here so foreground clicks handle errors directly.
    }
  }
}
