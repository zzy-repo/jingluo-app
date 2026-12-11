/**
 * 容量与单条上限的纯规则（上游 #701：**不许静默丢**）。
 *
 * 两条产品承诺，各自对应这里的两个函数：
 * 1. 记忆超出容量上限 → 明确告诉用户「已清理最早写入的 N 条（只影响当前会话）」。
 *    所以淘汰要产出**条数 + 被清理的 key 列表**（只给一个数字，界面就说不清清了什么）。
 * 2. 单条太大被拒 → 抛出明确错误类型（`entry-too-large`），绝不返回 null 假装写成功。
 *
 * 为什么「最早写入」按 `updatedAtMs` 排：容量是「这个会话记得住多少」，而覆盖写会刷新
 * `updatedAtMs` —— 用户刚更新过的记忆不该因为「原始写入时间早」被挤掉。
 * 同毫秒时按 key 排，保证同一批数据淘汰结果与插入顺序无关（可断言）。
 */
import { MemoryError } from './errors.js'
import type { ScopedMemoryEntry } from './scope.js'

/** 容量上限（该会话最多留几条）。 */
export type Capacity = number

export type EvictionPlan = {
  /** 留下的记录（保持「最早 → 最新」顺序） */
  readonly kept: readonly ScopedMemoryEntry[]
  /** 被淘汰的记录（最早的在前），供诊断与「已清理 N 条」的明细 */
  readonly evicted: readonly ScopedMemoryEntry[]
  /** = evicted.length */
  readonly evictedCount: number
  /** 被淘汰的 key（按淘汰顺序 = 最早写入在前） */
  readonly evictedKeys: readonly string[]
}

const byOldestFirst = (left: ScopedMemoryEntry, right: ScopedMemoryEntry): number =>
  left.updatedAtMs - right.updatedAtMs || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)

/**
 * 算淘汰：`entries` 超过 `capacity` 时丢掉最早写入的那些。
 *
 * `capacity === 0` 是合法输入（等于「这个会话不留记忆」），此时全部淘汰。
 * 负数没有意义 → `capacity-invalid`（把 -1 当成 0 会让调用方的配置错误静默生效）。
 */
export const planEviction = (
  entries: readonly ScopedMemoryEntry[],
  capacity: Capacity
): EvictionPlan => {
  if (!Number.isFinite(capacity) || capacity < 0) {
    throw new MemoryError('capacity-invalid', `容量上限必须是非负有限数，收到 ${String(capacity)}`)
  }
  const ordered = [...entries].sort(byOldestFirst)
  const evictCount = Math.max(0, ordered.length - Math.floor(capacity))
  const evicted = ordered.slice(0, evictCount)
  return {
    kept: ordered.slice(evictCount),
    evicted,
    evictedCount: evicted.length,
    evictedKeys: evicted.map((entry) => entry.key),
  }
}

/**
 * 单条上限：超了抛 `entry-too-large`（**不是**截断、也**不是**返回 null）。
 *
 * 为什么拒绝而不是截断：截断会把「用户存的那段记忆」悄悄改成半截，且下次读取时
 * 谁都不知道它为什么短了。拒绝对话里能立刻看到，用户可以自己拆成两条。
 */
export const assertContentWithinLimit = (content: string, maxEntryChars: number): void => {
  if (!Number.isFinite(maxEntryChars) || maxEntryChars <= 0) {
    throw new MemoryError('capacity-invalid', `单条上限必须为正数，收到 ${String(maxEntryChars)}`)
  }
  const length = typeof content === 'string' ? content.length : 0
  if (length > maxEntryChars) {
    throw new MemoryError(
      'entry-too-large',
      `单条记忆 ${length} 字符，超过上限 ${maxEntryChars} 字符（未写入）`
    )
  }
}
