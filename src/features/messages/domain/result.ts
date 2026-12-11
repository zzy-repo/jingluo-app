/**
 * messages 用例的返回值形状：显式失败。
 *
 * 与 F01 分开定义（而不是共享一个 util）：两个模块的失败码属于各自的契约，
 * 共用一份会逼着「改 F02 的码」也去动 F01 的文档。这里保留同样的 ok/error 形状，
 * 装配层写一个 `if (!r.ok)` 就能同时处理两边。
 */
export type MessageFailureCode =
  /** 会话已被删除：写消息必须拒绝，否则会造出没人认领的孤儿消息 */
  | 'session-gone'
  /** 目标消息不存在，或不在当前可见路径上 */
  | 'message-not-found'
  /** append 的输入不合法（空数组 / 与已有消息 id 冲突） */
  | 'message-append-rejected'
  /** edit 的输入不合法（不是用户消息 / 内容 trim 后为空且无附件） */
  | 'message-edit-rejected'
  /** 存储读 / 写抛错 */
  | 'message-store-failed'

export type MessageFailure = {
  code: MessageFailureCode
  message: string
  sessionId?: string
  messageId?: string
}

export type MessageResult<T> = { ok: true; value: T } | { ok: false; error: MessageFailure }

export const messageOk = <T>(value: T): MessageResult<T> => ({ ok: true, value })

export const messageFail = (
  code: MessageFailureCode,
  message: string,
  ids: { sessionId?: string; messageId?: string } = {}
): MessageResult<never> => ({
  ok: false,
  error: {
    code,
    message,
    ...(ids.sessionId === undefined ? {} : { sessionId: ids.sessionId }),
    ...(ids.messageId === undefined ? {} : { messageId: ids.messageId }),
  },
})

export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
