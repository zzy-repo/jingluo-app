/**
 * 卡密兑换历史对账策略（纯函数，docs/sub2api-client-contract.md §5）。
 *
 * 严格约束：
 * - 若内存中仍持有本次尝试的完整 `cardNo`，优先按精确码匹配。
 * - 若重启后仅剩 `cardTail4` 与尝试时间戳，必须在时间窗内唯一匹配；
 *   命中 >= 2 条时判定为 `ambiguous_tail4`，要求用户手动确认，绝不臆断成功。
 */
import type { RedeemHistoryEntry } from '../../types.js'

export const REDEEM_TIME_SKEW_MS = 5_000

export type RedeemReconcileDecision =
  | { readonly status: 'reconciled_credited'; readonly entry: RedeemHistoryEntry }
  | {
      readonly status: 'unknown_needs_manual_confirm'
      readonly reason: 'no_match' | 'ambiguous_tail4'
    }

const extractTail4 = (raw: string): string => {
  const cleaned = raw.trim().replace(/[•*]/g, '')
  if (cleaned.length < 4) {
    return ''
  }
  return cleaned.slice(-4)
}

export const reconcileRedeemHistory = (
  entries: readonly RedeemHistoryEntry[],
  input: {
    readonly cardNo?: string
    readonly cardTail4: string
    readonly attemptStartedAtMs: number
  },
): RedeemReconcileDecision => {
  const exactTarget = input.cardNo?.trim()
  if (exactTarget && exactTarget.length > 0) {
    for (const entry of entries) {
      if (entry.code !== null && entry.code.trim() === exactTarget) {
        return { status: 'reconciled_credited', entry }
      }
    }
  }

  const targetTail4 = extractTail4(input.cardTail4)
  if (targetTail4.length < 4) {
    return { status: 'unknown_needs_manual_confirm', reason: 'no_match' }
  }

  const minUsedAtMs = input.attemptStartedAtMs - REDEEM_TIME_SKEW_MS
  const matches: RedeemHistoryEntry[] = []

  for (const entry of entries) {
    if (
      entry.usedAtMs === null ||
      !Number.isFinite(entry.usedAtMs) ||
      entry.usedAtMs < minUsedAtMs
    ) {
      continue
    }
    if (entry.code === null) {
      continue
    }
    if (extractTail4(entry.code) === targetTail4) {
      matches.push(entry)
    }
  }

  if (matches.length === 1) {
    return { status: 'reconciled_credited', entry: matches[0] }
  }
  if (matches.length > 1) {
    return { status: 'unknown_needs_manual_confirm', reason: 'ambiguous_tail4' }
  }
  return { status: 'unknown_needs_manual_confirm', reason: 'no_match' }
}
