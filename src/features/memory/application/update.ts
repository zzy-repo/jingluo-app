/**
 * 更新一个会话的派生记忆：读原文 → 派生 → 只写派生存储。
 *
 * 为什么 revision 从「已有最大值 + 1」来，而不是从时钟来：时钟在用例里是固定的，
 * 用时钟做版本号会让两次重建看起来是同一次；用增量则能回答「这是第几次重建」。
 * 版本号不参与内容判定（内容等价性看 text / sourceTurnIds）。
 */
import { deriveEntries } from '../domain/derive.js'
import type { SessionId } from '../domain/memoryRecord.js'
import type { MemoryDeps } from '../ports/index.js'

export type MemoryUpdateInput = {
  readonly sessionId: SessionId
  /** 单条派生条目覆盖的最大字符数 */
  readonly budgetChars: number
}

export type MemoryUpdateResult = {
  readonly sessionId: SessionId
  readonly written: number
  readonly revision: number
}

export const update = async (
  deps: MemoryDeps,
  input: MemoryUpdateInput
): Promise<MemoryUpdateResult> => {
  const turns = await deps.transcript.listTurns(input.sessionId)
  const existing = await deps.store.read(input.sessionId)
  const revision = existing.reduce((max, entry) => (entry.revision > max ? entry.revision : max), 0) + 1

  const entries = deriveEntries({
    sessionId: input.sessionId,
    turns,
    ids: deps.ids,
    nowMs: deps.clock.nowMs(),
    revision,
    budgetChars: input.budgetChars,
  })

  await deps.store.replace(input.sessionId, entries)
  return { sessionId: input.sessionId, written: entries.length, revision }
}

/**
 * 重建 = 再跑一次 update。之所以单独开一个名字，是因为调用点语义不同（修复 / 换预算后重算），
 * 而实现必须与 update 是同一条路径——两份实现就会有两份「重建结果」。
 */
export const rebuild = update
