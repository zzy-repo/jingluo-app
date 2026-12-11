/**
 * 从原文派生记忆（纯函数）：按字符预算把消息切成若干条摘要条目。
 *
 * 为什么是纯函数：派生结果必须**可重建**——同一批原文、同一个预算，重算必须一模一样。
 * 时间与 id 都从端口来（`nowMs` / `ids`），所以用例可以固定它们，把「重建是否等价」
 * 变成一次断言，而不是靠人眼比对。
 *
 * 不做的事：不调用任何模型。真正的摘要文本由上层（摘要链路）产生后，也应该走同样的
 * 「按会话 + 指明来源 turn」的写入路径；这里给出的是**不依赖模型的最小派生**：
 * 把原文按预算拼成块，原文本身一个字都不改。
 */
import { MemoryError } from './errors.js'
import type { DerivedEntry, OriginalTurn, SessionId } from './memoryRecord.js'
import type { IdPort } from '../ports/index.js'

export type DeriveInput = {
  readonly sessionId: SessionId
  readonly turns: readonly OriginalTurn[]
  readonly ids: IdPort
  readonly nowMs: number
  readonly revision: number
  /** 单条派生条目覆盖的最大字符数 */
  readonly budgetChars: number
}

export const deriveEntries = (input: DeriveInput): readonly DerivedEntry[] => {
  if (input.sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '派生记忆必须指名会话')
  }
  if (input.budgetChars <= 0) {
    throw new MemoryError('budget-invalid', `分块预算必须为正数，收到 ${input.budgetChars}`)
  }

  const entries: DerivedEntry[] = []
  let sourceIds: string[] = []
  let texts: string[] = []
  let chars = 0

  const flush = (): void => {
    if (sourceIds.length === 0) {
      return
    }
    entries.push({
      entryId: input.ids.next('mem'),
      sessionId: input.sessionId,
      kind: 'summary',
      sourceTurnIds: sourceIds,
      text: texts.join('\n'),
      revision: input.revision,
      builtAtMs: input.nowMs,
    })
    sourceIds = []
    texts = []
    chars = 0
  }

  for (const turn of input.turns) {
    if (turn.sessionId !== input.sessionId) {
      throw new MemoryError(
        'transcript-cross-session',
        `原文端口返回了 ${turn.sessionId} 的消息（期望 ${input.sessionId}）`
      )
    }
    const text = turn.text.trim()
    if (text === '') {
      continue
    }
    if (sourceIds.length > 0 && chars + text.length > input.budgetChars) {
      flush()
    }
    sourceIds.push(turn.turnId)
    texts.push(text)
    chars += text.length
  }
  flush()

  return entries
}
