/**
 * Delta 的两个纯口径：前缀指纹 与 delta 请求体裁剪。tracker 与（将来的）网关对账都只认这里。
 *
 * 前缀指纹口径（全仓唯一）：
 *   hash(canonicalJson({ system: system ?? null, messages: <历史消息数组> }))
 * - `prepare` 时历史 = `payload.messages.slice(0, -1)`（去掉本轮新 user 消息）；
 * - `commit` 时历史 = 本轮 full 的 `messages` + `{ role: 'assistant', content: assistantText }`。
 *
 * **fail-safe（故意的）**：assistant 历史消息的形状在 commit 里固定为
 * `{ role: 'assistant', content: <string> }`。若 App 下一轮真实 full 载荷里这条消息的形状不同
 * （例如带 thinking 块、content 是数组、多了字段），指纹自然不等 → 退回 full。
 * 这是安全但不省流量的降级，绝不会把错位的历史当成热态。
 */
import { canonicalJson } from './canonical.js'

export type Hash = (text: string) => string

export const prefixFingerprint = (
  hash: Hash,
  system: unknown,
  messages: readonly unknown[],
): string => hash(canonicalJson({ system: system ?? null, messages }))

export const isUserMessage = (message: unknown): boolean =>
  typeof message === 'object' &&
  message !== null &&
  (message as { role?: unknown }).role === 'user'

/** delta 体：去掉 system，messages 只留最后一条，其余字段（model/stream/thinking/tools…）原样保留。 */
export const buildDeltaBody = (
  payload: Readonly<Record<string, unknown>>,
  last: unknown,
): Record<string, unknown> => {
  const body: Record<string, unknown> = {}
  for (const key of Object.keys(payload)) {
    if (key === 'messages') {
      body[key] = [last]
    } else if (key !== 'system') {
      body[key] = payload[key]
    }
  }
  return body
}
