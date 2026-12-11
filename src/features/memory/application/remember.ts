/**
 * 往「当前会话」写一条记忆：单条上限校验 → 覆盖同 key → 容量淘汰 → 一次落盘。
 *
 * 三条不许静默的行为（上游 #701）：
 * 1. 单条太大 → 抛 `entry-too-large`，**不截断、不静默丢**；
 * 2. 超出容量 → 淘汰最早写入的 N 条，并把 **N 与 key 列表** 带回去，界面据此说
 *    「已清理最早写入的 N 条（只影响当前会话）」。只给一个布尔「成功」就等于没说；
 * 3. 写入范围只能是 `input.sessionId`：`writeAll` 之前再断言一次作用域，
 *    想借这个入口往别的会话写，会抛 `cross-session-entry`。
 *
 * 为什么淘汰与写入是同一次 `writeAll`：分两次（先删被淘汰的、再写新的）中途失败会留下
 * 「少了几条记忆且没人知道少了哪几条」的状态 —— 那是本函数最想避免的静默丢。
 */
import { MemoryError } from '../domain/errors.js'
import { assertContentWithinLimit, planEviction } from '../domain/capacity.js'
import {
  assertEntriesInScope,
  requireMemoryKey,
  requireSessionId,
  scopedKey,
  type ScopedMemoryEntry,
} from '../domain/scope.js'
import type { SessionId } from '../domain/memoryRecord.js'
import type { ClockPort } from '../ports/index.js'
import type { ScopedMemoryStorePort } from '../ports/scopedStore.js'

export type RememberInput = {
  readonly sessionId: SessionId
  readonly key: string
  readonly content: string
  readonly derivedSummary?: string | null
  /** 该会话最多留几条记忆 */
  readonly capacity: number
  /** 单条记忆允许的最大字符数 */
  readonly maxEntryChars: number
}

/** 淘汰提示：界面文案由 presentation 侧按这张结构生成（业务模块不持有文案）。 */
export type MemoryTrimNotice = {
  /** 只影响当前会话 —— 这句话本身就是结论的一部分，不让调用方自己猜 */
  readonly scope: 'current-session-only'
  readonly evictedCount: number
  /** 已清理的 key（按「最早写入」顺序） */
  readonly evictedKeys: readonly string[]
}

export type RememberResult = {
  readonly sessionId: SessionId
  readonly key: string
  /** 写入后该会话的记忆条数 */
  readonly entryCount: number
  readonly evictedCount: number
  readonly evictedKeys: readonly string[]
  /** 没有发生淘汰时为 `null`（「无事可说」不该长成一条空提示） */
  readonly notice: MemoryTrimNotice | null
}

export type ScopedMemoryDeps = {
  readonly store: ScopedMemoryStorePort
  readonly clock: ClockPort
}

export const remember = async (
  deps: ScopedMemoryDeps,
  input: RememberInput
): Promise<RememberResult> => {
  const sessionId = requireSessionId(input.sessionId)
  const key = requireMemoryKey(input.key)
  // 先算复合主键：顺带校验两侧都不含分隔符（含了就定位不了这条记忆）
  scopedKey(sessionId, key)
  assertContentWithinLimit(input.content, input.maxEntryChars)

  const existing = await deps.store.readAll(sessionId)
  // 存储实现串号时在这里就炸，而不是把它写回去再变成两份错误数据
  assertEntriesInScope(sessionId, existing)

  const entry: ScopedMemoryEntry = {
    sessionId,
    key,
    content: input.content,
    derivedSummary: input.derivedSummary ?? null,
    updatedAtMs: deps.clock.nowMs(),
  }
  const next = [...existing.filter((item) => item.key !== key), entry]
  const plan = planEviction(next, input.capacity)

  if (plan.evicted.length > 0 && plan.kept.every((item) => item.key !== key)) {
    // 容量为 0 时连刚写的这条也会被淘汰 —— 这不是错误，但**必须说出来**，
    // 否则「我写了却读不到」会变成一条无法解释的现象。
    throw new MemoryError(
      'capacity-invalid',
      `容量上限 ${input.capacity} 留不住刚写入的 key=${key}（容量必须 ≥ 1 才能存下一条记忆）`
    )
  }

  await deps.store.writeAll(sessionId, plan.kept)

  return {
    sessionId,
    key,
    entryCount: plan.kept.length,
    evictedCount: plan.evictedCount,
    evictedKeys: plan.evictedKeys,
    notice:
      plan.evictedCount === 0
        ? null
        : {
            scope: 'current-session-only',
            evictedCount: plan.evictedCount,
            evictedKeys: plan.evictedKeys,
          },
  }
}

/** 读回一条（同会话内）。跨会话读不到是数据结构决定的，不是这里判断出来的。 */
export const readKey = async (
  deps: ScopedMemoryDeps,
  input: { sessionId: SessionId; key: string }
): Promise<ScopedMemoryEntry | undefined> => {
  const sessionId = requireSessionId(input.sessionId)
  const key = requireMemoryKey(input.key)
  const entry = await deps.store.read(sessionId, key)
  if (entry !== undefined) {
    assertEntriesInScope(sessionId, [entry])
  }
  return entry
}

/** 读该会话的全部记忆（最早写入在前）。 */
export const readSession = async (
  deps: ScopedMemoryDeps,
  sessionId: SessionId
): Promise<readonly ScopedMemoryEntry[]> => {
  const scope = requireSessionId(sessionId)
  const entries = await deps.store.readAll(scope)
  assertEntriesInScope(scope, entries)
  return entries
}
