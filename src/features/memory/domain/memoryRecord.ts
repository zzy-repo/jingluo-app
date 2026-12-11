/**
 * F11 memory —— 派生记忆与原文的边界。
 *
 * 三条不变量（README 里逐条对应测试）：
 * 1. **按会话隔离**：`sessionId` 是每条记录的一部分，跨会话读到别人的记录是错误而不是「过滤掉」。
 * 2. **派生可重建**：`DerivedEntry` 只由原文算出来，删掉后重算必须得到同样的内容，
 *    所以它不携带任何「原文里没有的独有信息」——只有 entryId / revision / builtAtMs 这类重建痕迹。
 * 3. **绝不覆盖原文**：`OriginalTurn` 只经由 `TranscriptPort` 读，那个端口**没有任何写方法**，
 *    这不是纪律要求，而是类型上做不到。
 */
export type SessionId = string

/**
 * 派生记录的类别。这是 memory 域自己的概念（窗口摘要 / 向量索引），
 * 不是从 `config/` 抄来的配置事实。
 */
export type DerivedKind = 'summary' | 'vector'

export type DerivedEntry = {
  readonly entryId: string
  readonly sessionId: SessionId
  readonly kind: DerivedKind
  /** 这条摘要覆盖了哪几条原文（turnId）。删掉派生后据此重算 */
  readonly sourceTurnIds: readonly string[]
  readonly text: string
  /** 第几次重建：只在诊断里用，不参与「是否同一份内容」的判定 */
  readonly revision: number
  readonly builtAtMs: number
}

/** 原文（会话消息）：**归会话存储所有**，memory 只读 */
export type OriginalTurn = {
  readonly turnId: string
  readonly sessionId: SessionId
  readonly text: string
}
