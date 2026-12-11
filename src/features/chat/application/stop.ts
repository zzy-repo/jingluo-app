import { chatOk, type ChatResult } from '../domain/result.js'
import type { ChatRoundRegistry } from '../ports/chatRoundRegistry.js'

/**
 * 用例：停止该会话进行中的一轮。
 *
 * `aborted: false` 不是错误：表示调用时已经没有任何一轮在跑（刚结束 / 用户点了两次）。
 * 真正的收尾（把回复落成 stopped、保留半句正文）发生在 runRound 的 catch 里 ——
 * 因为只有那一侧知道回复对象与块索引映射。这里只负责按下取消。
 */
export const stopRound = (
  ports: { registry: ChatRoundRegistry },
  sessionId: string,
  visiblePrefix?: string,
): ChatResult<{ aborted: boolean }> => chatOk({ aborted: ports.registry.abort(sessionId, visiblePrefix) })
