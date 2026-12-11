/**
 * 用例用的内存端口实现（**不接生产**）。
 *
 * `derived` / `transcripts` 两张表都直接暴露给用例，是为了能真的构造出两种事故现场：
 * 1. 往派生存储里塞一条别的会话的记录（测串号是否被抛出来，而不是被过滤）；
 * 2. 布置原文后跑清理，再数一遍原文还在不在。
 *
 * 原文端口在这里同样**没有写方法**：用例想改原文只能改 Map，绕不过被测代码的只读约束。
 */
import type { DerivedEntry, OriginalTurn, SessionId } from '../domain/memoryRecord.js'
import type { MemoryDeps } from './index.js'

export type MemoryFake = {
  readonly deps: MemoryDeps
  readonly transcripts: Map<SessionId, readonly OriginalTurn[]>
  readonly derived: Map<SessionId, readonly DerivedEntry[]>
  readonly stats: { transcriptReads: number; derivedDrops: number }
  setNow(ms: number): void
  /** 让 id 重新从 1 开始：用例据此断言「重建得到的 entryId 与上一次完全一致」 */
  resetIds(): void
}

export const createMemoryFake = (
  transcripts: readonly (readonly [SessionId, readonly OriginalTurn[]])[] = []
): MemoryFake => {
  const transcriptMap = new Map<SessionId, readonly OriginalTurn[]>(transcripts)
  const derivedMap = new Map<SessionId, readonly DerivedEntry[]>()
  const stats = { transcriptReads: 0, derivedDrops: 0 }
  let nowMs = 0
  let seq = 0

  const deps: MemoryDeps = {
    transcript: {
      listTurns: async (sessionId) => {
        stats.transcriptReads += 1
        return transcriptMap.get(sessionId) ?? []
      },
    },
    store: {
      read: async (sessionId) => derivedMap.get(sessionId) ?? [],
      replace: async (sessionId, entries) => {
        derivedMap.set(sessionId, entries)
      },
      drop: async (sessionId) => {
        const existing = derivedMap.get(sessionId) ?? []
        derivedMap.delete(sessionId)
        stats.derivedDrops += 1
        return existing.length
      },
    },
    clock: { nowMs: () => nowMs },
    ids: {
      next: (prefix) => {
        seq += 1
        return `${prefix}-${seq}`
      },
    },
  }

  return {
    deps,
    transcripts: transcriptMap,
    derived: derivedMap,
    stats,
    setNow: (ms) => {
      nowMs = ms
    },
    resetIds: () => {
      seq = 0
    },
  }
}
