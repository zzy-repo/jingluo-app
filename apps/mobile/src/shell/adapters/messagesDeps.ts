/**
 * F09 messages 的真实端口接线（W15-02 子项 A）。
 *
 * `FeaturePorts['messages']` 需要三个端口：
 *   · `clock: MessageClock` (`{ now(): number }`)
 *   · `ids: MessageIdPort` (`{ next(): string }`)
 *   · `sessions: SessionExistencePort` (`{ exists(sessionId): Promise<boolean> }`)
 *
 * 其中 `SessionExistencePort` 直接通过 `SessionStorePort.loadSession(id)` 判断会话是否存在，
 * 不维护第二套会话 id 集合（避免删除会话后存在性索引与主库不一致）。
 */
import type { MessageClock, MessageIdPort, SessionExistencePort } from '../../../../../src/features/messages/index.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import type { FeaturePorts } from '../featurePorts.js'

export const createSessionExistencePort = (
  sessionStore: Pick<SessionStorePort, 'loadSession'>,
): SessionExistencePort => ({
  exists: async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return false
    }
    const loaded = await sessionStore.loadSession(sessionId)
    return loaded !== undefined
  },
})

export type MobileMessagesDepsInput = {
  readonly sessionStore: Pick<SessionStorePort, 'loadSession'>
  readonly clock: MessageClock
  readonly ids: MessageIdPort
}

export const createMobileMessagesDeps = (input: MobileMessagesDepsInput): FeaturePorts['messages'] => ({
  clock: input.clock,
  ids: input.ids,
  sessions: createSessionExistencePort(input.sessionStore),
})
