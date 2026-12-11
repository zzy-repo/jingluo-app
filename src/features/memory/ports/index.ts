/**
 * F11 的端口集合。
 *
 * `TranscriptPort` 刻意**只有读方法**：原文归会话存储所有（F01/F02），memory 不得覆盖它。
 * 「绝不覆盖原文」因此是类型层面的约束，而不是一句纪律——想覆盖得先加方法，
 * 那一步在 review 时躲不过去。清理派生记忆只需要 `DerivedMemoryStorePort.drop`。
 */
import type { DerivedEntry, OriginalTurn, SessionId } from '../domain/memoryRecord.js'

export type DerivedMemoryStorePort = {
  /** 只返回该会话自己的记录；实现方若返回了别人的，用例会把它当串号报出来 */
  read(sessionId: SessionId): Promise<readonly DerivedEntry[]>
  replace(sessionId: SessionId, entries: readonly DerivedEntry[]): Promise<void>
  /** 清该会话的派生记忆，返回删掉的条数。**没有「清空全部会话」的方法**（防一键清库） */
  drop(sessionId: SessionId): Promise<number>
}

export type TranscriptPort = {
  listTurns(sessionId: SessionId): Promise<readonly OriginalTurn[]>
}

/** 时钟端口：纯层不读真实时间（D02），派生记录的 builtAtMs 由这里来 */
export type ClockPort = {
  nowMs(): number
}

/** id 端口：派生记录的 entryId 由这里给，重建时才能算「同一份内容」 */
export type IdPort = {
  next(prefix: string): string
}

export type MemoryDeps = {
  readonly transcript: TranscriptPort
  readonly store: DerivedMemoryStorePort
  readonly clock: ClockPort
  readonly ids: IdPort
}
