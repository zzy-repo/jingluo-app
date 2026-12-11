/**
 * F01 sessions 的唯一公开入口（D01：跨模块只许引用 index.ts，深层路径属于内部实现）。
 * 依赖方向：本模块 → contracts / services/chat 的**纯**切片；不得反向被纯层引用。
 */
export { listSessions } from './application/listSessions.js'
export { openSession } from './application/openSession.js'
export { renameSession } from './application/renameSession.js'
export { checkSessionForDeletion, deleteSession, type DeleteSessionOutcome } from './application/deleteSession.js'
export { forkSession, type AttachmentAvailabilityPort, type ForkSessionOutcome } from './application/forkSession.js'
export { groupSessions } from './application/groupSessions.js'
export { describeError, sessionFail, sessionOk } from './domain/result.js'
export { isTitleAcceptable, normalizeTitle, sortSessionSummaries } from './domain/session.js'
export {
  branchPointOf,
  collectAttachmentIds,
  forkSessionFrom,
  planBranchSession,
  unavailableAttachmentIds,
} from './domain/fork.js'
export { planSessionBackground } from './domain/sessionBackground.js'
export type {
  SessionFailure,
  SessionFailureCode,
  SessionResult,
} from './domain/result.js'
export type {
  BranchOrigin,
  BranchPlan,
  BranchPoint,
  BranchSession,
  SessionIdSource,
} from './domain/fork.js'
export type {
  BackgroundAsset,
  BackgroundPlan,
  BackgroundSettings,
  BackgroundTier,
} from './domain/sessionBackground.js'
export type { SessionGroup } from './application/groupSessions.js'
export type { SessionMemoryPort } from './ports/sessionMemory.js'
export type { SessionStorePort, SessionRepositorySatisfiesPort } from './ports/sessionStore.js'
export type { SessionClock } from './ports/clock.js'
