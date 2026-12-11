import type { AssistantMessage } from '../../../services/contracts/chat.js'
import type { PlanPorts } from '../../../services/chat/pure/chatPlans.js'
import type { DeliveryVerdict } from '../../../services/chat/pure/reply.js'
import type { ChatRoundRegistry } from '../ports/chatRoundRegistry.js'
import type { ChatSessionStore } from '../ports/chatSessionStore.js'
import type { Cancellation, ChatTransport } from '../ports/chatTransport.js'

/**
 * chat 用例的全部依赖。三个 send / regenerate / continue 共用同一份：
 * 编排上的差别只在「用哪个计划函数算出这一轮的会话与请求」，之后的落盘 / 流式 / 收尾完全一样。
 */
export type ChatPorts = {
  store: ChatSessionStore
  registry: ChatRoundRegistry
  transport: ChatTransport
  /** 每一轮一个新的取消句柄；装配层用它接 AbortController */
  newCancellation: () => Cancellation
  /**
   * 计划函数要的四个端口（时钟 / id / 设置快照 / 当前模型）。
   * 类型直接取 `pure/chatPlans` 的 `PlanPorts`：计划函数是既有真源，
   * 在这里另立一份结构相同的类型只会让两边慢慢漂开。
   */
  plan: PlanPorts
  /**
   * 能否续写。`canContinueReply` 在 `services/chat/reply.ts`（依赖链带 i18n），
   * 由装配层注入 —— 与 pure/chatPlans 对 ContinuePorts 的约定一致。
   */
  canContinue: (reply: AssistantMessage) => boolean
  /** 可选计费未送达上报回调（内置计费渠道失败时触发） */
  onBillingDeliveryFailed?: (event: {
    readonly clientRequestId?: string
    readonly billingRoundId?: string
    readonly errorCode?: string
    readonly receivedAnswerChars: number
    readonly detail?: string
  }) => void
}

/**
 * 一轮收尾时交给传输层的**真实落盘结论**。
 *
 * 为什么不是「让传输层自己去确认」：`store.saveSession` 的权威调用在 `runRound` 里
 * （`runRound.ts:130`），传输层拿不到它的结果；反过来让传输层去等消费方落盘就是环等待。
 * 所以方向是**宿主 → 传输层**：`runRound` 落完盘，把 `{ persisted, status }` 交给它。
 */
export type ChatTerminalSettlement = {
  /** 权威落盘是否成功（`save(...).ok`）。失败时传输层必须放弃推进续接点。 */
  persisted: boolean
  status: 'done' | 'stopped' | 'error'
  /** 交付裁决结论 */
  deliveryVerdict?: DeliveryVerdict
  /** 用户主动停止时显式附带 `'user_stop'` */
  stopReason?: 'user_stop'
  /** 已收到的正式回答正文字符数 */
  receivedAnswerChars?: number
}

export type ChatStopNotifying = {
  notifyStop(info: { stopReason: 'user_stop'; receivedAnswerChars: number }): Promise<void> | void
}

export const isStopNotifying = (value: unknown): value is ChatStopNotifying =>
  typeof (value as ChatStopNotifying | null | undefined)?.notifyStop === 'function'

/**
 * 传输实现可选提供在 `stream()` 返回对象上的收尾回调。
 *
 * 注意这里的方法写成**必需**：这个类型描述的是「探测通过之后」的形状
 * （`isTerminalCommitting` 已证明它存在），实现侧仍然是可选的。
 */
export type ChatTerminalCommitting = {
  settleTerminal(settlement: ChatTerminalSettlement): Promise<void>
}

/**
 * 收尾能力探测。
 *
 * 刻意**不**把这个回调放进 `ChatPorts`：`ChatPorts` 是一轮复用的同一份依赖，放进去就变成
 * 「两轮共用一份收尾状态」，并发时必然串轮。挂在 `stream()` 返回的对象上，一轮一个实例，
 * 身份天然隔离（`runRound` 持有本轮那个 stream 引用）。
 */
export const isTerminalCommitting = (value: unknown): value is ChatTerminalCommitting =>
  typeof (value as ChatTerminalCommitting | null | undefined)?.settleTerminal === 'function'
