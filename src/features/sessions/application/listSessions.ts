import type { SessionSummary } from '../../../services/contracts/chat.js'
import { sortSessionSummaries } from '../domain/session.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：列出会话（只有摘要，不带消息）。
 *
 * 失败关闭：存储读不出来时返回 ok:false，**不回退成空列表** ——
 * 空列表会被界面解读成「你的会话都没了」，这比一条明确错误更伤用户，
 * 也正是 04 卷「禁止静默降级 / 伪成功」要挡的那种降级。
 */
export const listSessions = async (ports: {
  store: SessionStorePort
}): Promise<SessionResult<SessionSummary[]>> => {
  try {
    const summaries = await ports.store.loadSessionSummaries()
    return sessionOk(sortSessionSummaries(summaries))
  } catch (error) {
    return sessionFail('session-store-failed', `loadSessionSummaries failed: ${describeError(error)}`)
  }
}
