import type { RecentHistoryReader } from '@jingluo/contracts/storage'
import type { SessionRepository } from '../../../services/chat/storage/sessionRepository.js'
import type { Session, SessionSummary } from '../../../services/contracts/chat.js'

/**
 * sessions 模块自己的仓储端口：只声明 F01 真正需要的五件事。
 *
 * 为什么不用整份 `SessionRepository`：端口比实现窄。会话与附件原件将来会拆库
 * （05 §4.2 把 files 归 F08），这条契约不跟着动，F01 也就不必因为别人加方法而重新审一遍；
 * 实现侧多出来的方法（loadFile / pinSession）留给装配层按需调用，不进业务视野。
 */
export type SessionStorePort = Partial<RecentHistoryReader> & {
  loadSessionSummaries(): Promise<SessionSummary[]>
  loadStartupSessionSample?(requestedId?: string): Promise<SessionSummary[]>
  loadSessionMeta?(id: string): Promise<{ readonly title: string; readonly pinnedAt?: number } | undefined>
  loadInterruptedReplySessionIds?(): Promise<readonly string[]>
  searchHistory?(query: string, limit?: number, offset?: number): Promise<readonly {
    readonly sessionId: string
    readonly messageId: string | null
    readonly snippet: string
  }[] | undefined>
  saveRecoveredSession?(expected: Session, recovered: Session, canWrite: () => boolean): Promise<boolean>
  loadSession(id: string): Promise<Session | undefined>
  loadSessionsBatch?(ids: readonly string[]): Promise<ReadonlyMap<string, Session>>
  saveSession(session: Session, guard?: () => boolean): Promise<void>
  saveSessionsBatch?(sessions: readonly Session[]): Promise<void>
  saveRoundChanges?(session: Session, replyId: string, previous?: Session, guard?: () => boolean): Promise<void>
  pinSession?(id: string, pinnedAt: number | undefined): Promise<void>
  updateSelectedChild?(sessionId: string, parentId: string | null, childId: string, activeTipId: string | null): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(id: string): Promise<void>
}

type Assert<T extends true> = T

/**
 * 编译期断言：现有仓储形状（`src/services/chat/db.ts` 满足的类型）**满足**本端口，
 * 装配层可以把 db.ts 直接注进来，不需要适配层。一旦有人把端口写得比实现还宽，
 * 下面这行会编译失败，而不是等到接线时才发现。
 */
export type SessionRepositorySatisfiesPort = Assert<
  SessionRepository extends Omit<SessionStorePort, 'saveSession'> & { saveSession(session: Session): Promise<void> } ? true : false
>
