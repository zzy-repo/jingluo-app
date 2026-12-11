import type { ChatModel } from '../../../services/contracts/api.js'
import type { AssistantMessage } from '../../../services/contracts/chat.js'

/**
 * 本轮请求的三个开关：模型、深度思考、智能搜索。
 *
 * 为什么从回复快照里取而不是再读一次设置：计划函数（`pure/chatPlans.createReply`）已经
 * 把「用户点发送那一刻的设置」写进了回复对象。再读一次设置会让两个真源分叉 ——
 * 流式途中用户改了开关，请求体与落盘的快照就对不上了（这正是 #25 取证口径要避免的）。
 */
export type ReplySwitches = { model: ChatModel | null; thinking: boolean; search: boolean; reasoning?: AssistantMessage['reasoning'] }

/**
 * `?? false` 与 `reply.ts` 组装请求体时的口径一致（`prefix?.thinking ?? false`）：
 * 没记录请求配置的旧回复按「不开思考、不声明搜索」下发，而不是猜一个默认开。
 */
export const replySwitches = (reply: AssistantMessage): ReplySwitches => ({
  model: reply.model,
  thinking: reply.thinking ?? false,
  ...(reply.reasoning === undefined ? {} : { reasoning: reply.reasoning }),
  search: reply.search ?? false,
})
