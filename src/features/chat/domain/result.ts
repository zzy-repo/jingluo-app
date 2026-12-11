/**
 * chat 用例的返回值形状：显式失败。
 *
 * 注意「一轮失败」**不是**这里的失败：上游报错 / 用户停止会落盘成回复的终态
 * （`status: 'error' | 'stopped'`），仍然返回 ok —— 因为业务结局已经写进数据了。
 * 这里的 error 只表示「这一轮压根没跑成」（会话没了、并发被拒、落盘失败）。
 */
export type ChatFailureCode =
  | 'chat-session-not-found'
  /** 存储读 / 写抛错：本轮必须中断，不能继续流式（否则内容没有落点） */
  | 'chat-store-failed'
  | 'chat-initial-save-timeout'
  | 'chat-round-stopped'
  /** 正文 trim 后为空且没有附件 */
  | 'chat-empty-message'
  /** 该会话已有一轮在进行中（并发第二轮会覆盖第一轮的回复） */
  | 'chat-round-busy'
  /** 计划函数拒绝：目标消息不是可重新生成 / 可续写的那一条 */
  | 'chat-round-not-allowed'

export type ChatFailure = { code: ChatFailureCode; message: string; sessionId?: string }

export type ChatResult<T> = { ok: true; value: T } | { ok: false; error: ChatFailure }

export const chatOk = <T>(value: T): ChatResult<T> => ({ ok: true, value })

export const chatFail = (
  code: ChatFailureCode,
  message: string,
  sessionId?: string
): ChatResult<never> => ({
  ok: false,
  error: sessionId === undefined ? { code, message } : { code, message, sessionId },
})

export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
