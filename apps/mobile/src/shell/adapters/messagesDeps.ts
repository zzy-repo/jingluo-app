/**
 * F09 messages 的真实端口接线（W15-02 子项 A）。
 *
 * `FeaturePorts['messages']` 需要三个端口：
 *   · `clock: MessageClock` (`{ now(): number }`)
 *   · `ids: MessageIdPort` (`{ next(): string }`)
 *   · `sessions: SessionExistencePort` (`{ exists(sessionId): Promise<boolean> }`)
 *
 * 其中 `SessionExistencePort` 优先通过 `SessionStorePort.loadSessionMeta(id)` 走单行主键索引判定会话存在性
 * （避免在 100MB 超长会话内发消息/编辑时全量反序列化整棵消息树），不具备 `loadSessionMeta` 的测试替身回退 `loadSession`。
 */
import type { MessageClock, MessageIdPort, SessionExistencePort } from '../../../../../src/features/messages/index.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import type { FeaturePorts } from '../featurePorts.js'

type SessionExistenceStore = Pick<SessionStorePort, 'loadSession'> & {
  readonly loadSessionMeta?: (sessionId: string) => Promise<unknown>
}

export const createSessionExistencePort = (
  sessionStore: SessionExistenceStore,
): SessionExistencePort => ({
  exists: async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return false
    }
    if (typeof sessionStore.loadSessionMeta === 'function') {
      return (await sessionStore.loadSessionMeta(sessionId)) !== undefined
    }
    const loaded = await sessionStore.loadSession(sessionId)
    return loaded !== undefined
  },
})

export type MobileMessagesDepsInput = {
  readonly sessionStore: SessionExistenceStore
  readonly clock: MessageClock
  readonly ids: MessageIdPort
}

export const createMobileMessagesDeps = (input: MobileMessagesDepsInput): FeaturePorts['messages'] => ({
  clock: input.clock,
  ids: input.ids,
  sessions: createSessionExistencePort(input.sessionStore),
})
