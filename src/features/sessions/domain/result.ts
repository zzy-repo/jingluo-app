/**
 * sessions 用例的返回值形状：**显式失败**，不是 undefined、不是空对象。
 *
 * 为什么不用「返回 null」或「抛异常二选一」：调用方（store / ViewModel）要把
 * 「会话已被删除」与「存储读不出来」分成两件事处理 —— 前者是正常的业务结局（列表要重刷），
 * 后者是要报错并阻断操作的基础设施故障。一个可判别的 union 同时表达这两者，
 * 而且返回值不可能是「一个没有消息的空会话」，界面拿不到可以误渲染的假对象。
 */
export type SessionFailureCode =
  /** 存储里没有这条会话（或读回来的对象 id 对不上） */
  | 'session-not-found'
  /** 标题 trim 后为空：写完等于没写，拒绝 */
  | 'session-title-empty'
  /** fork 的锚点不在源会话的可见路径上 */
  | 'fork-point-not-found'
  /** 存储读 / 写抛错，操作必须阻断（失败关闭，不回退成空列表或空会话） */
  | 'session-store-failed'
  /**
   * 删会话前的记忆清理失败 → **会话不删**。
   * 为什么不是「先把会话删了再说」：那一刻记忆还挂在会话 id 上，会话没了就再也没有入口
   * 去清它（「会话没了、记忆还在、且再也清不掉」）。宁可整条删除失败让用户重试。
   */
  | 'session-memory-clear-failed'
  /**
   * 记忆已清、会话本身没删掉：**明确的部分失败**，绝不能当成功返回。
   * 这一态的后果是「会话还在、记忆被清空」（下一轮派生会重算），可以重试删除；
   * 但它跟「什么都没发生」不是一回事，必须让调用方看得见。
   */
  | 'session-delete-partial'

export type SessionFailure = {
  code: SessionFailureCode
  /** 英文短句，只进日志与诊断；界面文案由 presentation 侧按 code 取 i18n（业务模块不持有文案）。 */
  message: string
  /** 出错的会话（能定位就带上，便于日志关联） */
  sessionId?: string
}

export type SessionResult<T> = { ok: true; value: T } | { ok: false; error: SessionFailure }

export const sessionOk = <T>(value: T): SessionResult<T> => ({ ok: true, value })

export const sessionFail = (
  code: SessionFailureCode,
  message: string,
  sessionId?: string
): SessionResult<never> => ({
  ok: false,
  error: sessionId === undefined ? { code, message } : { code, message, sessionId },
})

/** 把任意抛出物压成一句日志可读的描述（不吞掉非 Error 的抛出物）。 */
export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
