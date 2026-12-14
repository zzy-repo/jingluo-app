import type { MessageStreamEvent } from '../../../services/contracts/api.js'
import type { AssistantMessage, Message, UserMessage } from '../../../services/contracts/chat.js'
import type { ReplySwitches } from '../domain/switches.js'

/**
 * 取消句柄。业务只读 `cancelled` 与订阅通知，**不拥有** AbortController ——
 * 那是装配层（含平台差异）的事，业务层拿着它就能顺手 abort 别人的请求。
 */
export type Cancellation = {
  readonly startedAt?: number
  readonly deadlineAt?: number
  readonly expired?: boolean
  readonly cancelled: boolean
  readonly visiblePrefix?: string | undefined
  onCancel(listener: () => void): () => void
}

/**
 * 上下文装配结果：本轮可用的历史、本轮提问、续写前缀。
 *
 * 为什么装配结果由外部给进来：请求体怎么拼（上下文预算裁剪、提醒文案、附件引用的
 * image/document 块、工具声明）属于已有的装配逻辑（contextBudget / requestBody / reply.ts）。
 * F03 只编排「什么时候发、怎么收」，拿到装配结果就够；在这里再算一遍就是第二份真源。
 */
export type ChatContext = {
  /** 不含本轮提问的可用历史（已按预算裁过） */
  history: readonly Message[]
  question: UserMessage
  /** 续写时作为前缀的旧回复；非续写为 undefined */
  prefix?: AssistantMessage
  /**
   * 本轮落在哪个会话里（`plan.session.id`；新会话的第一轮为 null）。
   *
   * 为什么放在 context 而不是让传输层自己去猜：单轮身份必须**随轮携带**。
   * 装配层曾经用一个「最近一次 load/save 的会话 id」跟踪器代替，两轮并发（不同会话）时会串号，
   * 而续接点一旦串号就是把 A 会话的服务端缓存接到 B 会话上。新会话第一轮本来也没有可续的点。
   */
  sessionId?: string | null
  /** Identity of the reply this round will persist; not part of the wire request. */
  replyId?: string
}

export type ChatRoundRequest = {
  /** Local screen correlation identifier, never sent to the provider. */
  streamRoundId?: string
  /** 可选计费轮次幂等键（传递给内置计费网关） */
  billingRoundId?: string
  /** 可选计费重试次数（默认为 1） */
  attempt?: number
  /** 可选渠道类型（用于判定是否为内置计费渠道） */
  providerKind?: 'deepseek' | 'anthropic' | 'openai' | 'ours'
  context: ChatContext
  /** 本轮请求的开关快照（见 domain/switches.ts：来自回复对象，不再读设置） */
  switches: ReplySwitches
}

/** 流式事件：直接沿用协议层的事件类型（F03 只消费标准事件，不认识 SSE 字节）。 */
export type ChatStreamEvent = MessageStreamEvent

/**
 * 聊天传输端口。实现方（infrastructure / providers）负责协议适配、SSE、AbortController
 * 与错误映射；本模块只认这个接口，因此测试可以用脚本化的假流跑完整编排。
 */
export type ChatTransport = {
  /** 可选只读预备：在首次落库写事务执行期间并行预装配本地上下文/附件/端点，绝不提前发起远端推理请求 */
  prepareRound?(request: ChatRoundRequest, cancel: Cancellation): void
  stream(request: ChatRoundRequest, cancel: Cancellation): AsyncIterable<ChatStreamEvent>
}

