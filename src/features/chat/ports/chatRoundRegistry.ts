import type { Cancellation } from './chatTransport.js'

/**
 * 进行中一轮的登记端口。
 *
 * 为什么不让业务自己 new 一个 Map：这份状态在真实装配里由 store 持有（它与
 * AbortController、persist、界面 loading 是同一份状态），业务只能通过端口占用 / 释放。
 * `begin` 返回 false 是并发第二轮的**唯一**可靠拦截点：检查与占用在同一个同步调用里，
 * 先查后占的写法在两次 await 之间仍会被插进来。
 */
export type ChatRoundRegistry = {
  /** 占用成功 true；该会话已有一轮在跑 false（调用方必须拒绝，不得覆盖） */
  begin(sessionId: string, cancel: Cancellation): boolean
  /** 释放占用（成功、失败、异常路径都必须走到） */
  isActive?(sessionId: string): boolean
  end(sessionId: string): void
  /** 中止进行中的一轮；没有在跑的一轮返回 false（不是错误，是「已经结束了」） */
  abort(sessionId: string, visiblePrefix?: string): boolean
  /** 登记本轮在飞流式检查点即时刷盘器（切后台时主动冲刷尚未达阈值的内存增量）；返回注销函数 */
  registerCheckpointFlusher?(sessionId: string, flush: () => Promise<void>): () => void
  /** 冲刷指定会话（缺省全部在飞会话）的内存流式检查点并等待落盘完成 */
  flushCheckpoints?(sessionId?: string): Promise<void>
}
