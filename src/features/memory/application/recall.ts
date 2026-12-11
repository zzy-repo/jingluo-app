/**
 * 回召一个会话的记忆：**只读该会话的派生记录**，原文一条都不碰。
 *
 * 两条判定为什么要显式写出来：
 * 1. 读到别的会话的记录 → 抛 `cross-session-entry`。过滤掉更「稳」，但会把串号 bug 藏起来，
 *    而串号的后果是本会话的摘要被另一个会话读到（A24 要守的正是这条）。
 * 2. 打分只用确定性的包含匹配（词元在文本里出现过就算命中），不引入随机 / 时钟，
 *    这样「同一份记忆同一句查询得到同一份结果」是可断言的。
 */
import { MemoryError } from '../domain/errors.js'
import type { SessionId } from '../domain/memoryRecord.js'
import type { MemoryDeps } from '../ports/index.js'

export type RecallInput = {
  readonly sessionId: SessionId
  readonly query: string
  /** 最多返回几条；不给就是全部命中的 */
  readonly limit?: number
}

export type RecallHit = {
  readonly entryId: string
  readonly text: string
  readonly score: number
  readonly sourceTurnIds: readonly string[]
}

export type RecallResult = {
  readonly sessionId: SessionId
  readonly scanned: number
  readonly hits: readonly RecallHit[]
}

const tokenize = (text: string): readonly string[] =>
  text
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter((token) => token !== '')

/** 命中的词元比例：0 表示完全不相关，1 表示每个词元都出现过 */
const scoreOf = (queryTokens: readonly string[], text: string): number => {
  if (queryTokens.length === 0) {
    return 0
  }
  const haystack = text.toLowerCase()
  let matched = 0
  for (const token of queryTokens) {
    if (haystack.includes(token)) {
      matched += 1
    }
  }
  return matched / queryTokens.length
}

export const recall = async (deps: MemoryDeps, input: RecallInput): Promise<RecallResult> => {
  if (input.sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '回召记忆必须指名会话')
  }

  const entries = await deps.store.read(input.sessionId)
  const foreign = entries.filter((entry) => entry.sessionId !== input.sessionId)
  if (foreign.length > 0) {
    throw new MemoryError(
      'cross-session-entry',
      `会话 ${input.sessionId} 的派生存储里出现了 ${foreign.length} 条别人的记录`
    )
  }

  const queryTokens = tokenize(input.query)
  const scored: RecallHit[] = []
  for (const entry of entries) {
    const score = scoreOf(queryTokens, entry.text)
    if (score > 0) {
      scored.push({
        entryId: entry.entryId,
        text: entry.text,
        score,
        sourceTurnIds: [...entry.sourceTurnIds],
      })
    }
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score
    }
    return left.entryId < right.entryId ? -1 : 1
  })

  const limit = input.limit
  const hits = limit === undefined ? scored : scored.slice(0, limit)
  return { sessionId: input.sessionId, scanned: entries.length, hits }
}
