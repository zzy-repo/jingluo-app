/**
 * F12 sessions 的**真实仓储**接线（W14-01 子项 B）。
 *
 * `src/features/sessions/ports/sessionStore.ts` 里已经有编译期断言
 * `SessionRepositorySatisfiesPort`：现有仓储形状满足端口，所以这里**只做收窄**
 * （把 `loadFile` / `pinSession` 这类实现侧多出来的方法挡在业务视野之外），
 * 不重写任何一行读写逻辑 —— 重写就等于两份真源。
 *
 * 前置：一个已打开的 `SqliteDriverPort`（真机 = `expoSqliteDriver`，CI = `memoryDriver`）。
 * 本文件不认识 expo，也不自己开库。
 */
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import {
  createSqliteSessionRepository,
  type SqliteSessionRepositoryOptions,
} from '@jingluo/infrastructure/storage/sqlite/repository'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'

// 会话 / 摘要类型取自端口本身（不新增对根 src 的 import：门禁棘轮只减不增）
type Session = NonNullable<Awaited<ReturnType<SessionStorePort['loadSession']>>>
type SessionSummary = Awaited<ReturnType<SessionStorePort['loadSessionSummaries']>>[number]

export const createMobileSessionStore = (
  driver: SqliteDriverPort,
  options: SqliteSessionRepositoryOptions = {},
): SessionStorePort => {
  const repository = createSqliteSessionRepository<Session, SessionSummary>(driver, options)
  const loadSession: SessionStorePort['loadSession'] = (id) => repository.loadSession(id)
  const saveSession: SessionStorePort['saveSession'] = async (session, guard) => {
    await repository.saveSession(session, undefined, guard)
  }
  const store: SessionStorePort = {
    loadSessionSummaries: () => repository.loadSessionSummaries(),
    loadStartupSessionSample: repository.loadStartupSessionSample,
    loadSessionMeta: (id) => repository.loadSessionMeta(id),
    loadRecentHistoryPage: repository.loadRecentHistoryPage,
    loadInterruptedReplySessionIds: () => repository.loadInterruptedReplySessionIds(),
    searchHistory: repository.searchHistory,
    loadSession,
    loadSessionsBatch: (ids) => repository.loadSessionsBatch(ids),
    saveSession,
    saveSessionsBatch: async (sessions) => {
      await repository.saveSessionsBatch(sessions)
    },
    saveRoundChanges: repository.saveRoundChanges,
    pinSession: (id, pinnedAt) => repository.pinSession(id, pinnedAt),
    updateSelectedChild: (sessionId, parentId, childId, activeTipId) =>
      repository.updateSelectedChild(sessionId, parentId, childId, activeTipId),
    renameSession: async (id, title) => {
      await repository.renameSession(id, title)
    },
    deleteSession: async (id) => {
      await repository.deleteSession(id)
    },
  }
  Object.defineProperties(store, {
    __batchLoadOwner: { value: loadSession, enumerable: false },
    __batchSaveOwner: { value: saveSession, enumerable: false },
  })
  return store
}
