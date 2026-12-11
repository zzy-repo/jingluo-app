import { API_ERROR_KINDS } from '../../../services/contracts/chat.js'
import type { AssistantMessage } from '../../../services/contracts/chat.js'
import { describeError } from './result.js'

type ReplyError = NonNullable<AssistantMessage['error']>

/**
 * 传输层抛上来的东西 → 落盘的回复错误。
 *
 * 为什么先认「已经是回复错误形状」的抛出物：按 05 §4.1 的约定，网络适配层负责把
 * AbortController / SSE / 平台编码的异常**统一映射成领域错误**。适配器映射好的对象
 * （带 kind / status / upstreamCode / keyFailure）必须原样落盘 —— 重新包一层会丢掉
 * 「额度不足」「Key 被轮换」这些刷新后还要认得出来的判断依据（#299 / #374 / #434）。
 * 只有形状对不上的（比如 `throw new Error('boom')`）才兜底成 `kind: 'stream'`。
 */
const isReplyError = (value: unknown): value is ReplyError => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const kind: unknown = (value as { kind?: unknown }).kind
  const message: unknown = (value as { message?: unknown }).message
  return (
    typeof kind === 'string' &&
    (API_ERROR_KINDS as readonly string[]).includes(kind) &&
    typeof message === 'string'
  )
}

export const toReplyError = (error: unknown): ReplyError =>
  isReplyError(error) ? error : { kind: 'stream', message: describeError(error) }
