/**
 * `/v1/usage` 三形态扁平响应解析器（docs/sub2api-client-contract.md §3.3 / §4）。
 *
 * 严格约束：
 * - `/v1/usage` 为扁平 JSON，不套 `data` 外壳。
 * - 兼容全部三种形态：`quota_limited`、`unrestricted + subscription`、`unrestricted + balance`。
 * - 缺失数值字段绝不伪造为 0；非对象或无法识别形态返回 `null`。
 */
import type { KeyUsageSummary } from '../../types.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

const readMode = (raw: Record<string, unknown>): string | null =>
  typeof raw.mode === 'string' ? raw.mode.trim() : null

export const parseV1UsagePayload = (raw: unknown): KeyUsageSummary | null => {
  if (!isRecord(raw)) {
    return null
  }

  const mode = readMode(raw)

  // 形态 1：mode === 'quota_limited' + quota 对象
  if (mode === 'quota_limited') {
    if (!isRecord(raw.quota)) {
      return null
    }
    const limitUsd = readFiniteNumber(raw.quota.limit)
    const usedUsd = readFiniteNumber(raw.quota.used)
    const remainingUsd = readFiniteNumber(raw.quota.remaining)
    if (limitUsd === null || usedUsd === null || remainingUsd === null) {
      return null
    }
    const rawRateLimits = raw.rate_limits ?? raw.rateLimits
    const rateLimits: readonly unknown[] = Array.isArray(rawRateLimits) ? rawRateLimits : []
    return {
      kind: 'quota_limited',
      limitUsd,
      usedUsd,
      remainingUsd,
      unit: 'USD',
      rateLimits,
    }
  }

  // 形态 2：mode === 'unrestricted' + subscription 对象
  if (mode === 'unrestricted' && isRecord(raw.subscription)) {
    const subscription = raw.subscription
    const dailyUsageUsd = readFiniteNumber(
      subscription.daily_usage_usd ?? subscription.dailyUsageUsd,
    )
    return {
      kind: 'subscription',
      dailyUsageUsd,
      raw: subscription,
    }
  }

  // 形态 3：mode === 'unrestricted'（无 subscription）或扁平 balance/remaining 对象
  const balanceUsd = readFiniteNumber(raw.balance)
  const remainingUsd = readFiniteNumber(raw.remaining)
  if (mode === 'unrestricted' || balanceUsd !== null || remainingUsd !== null) {
    return {
      kind: 'balance',
      balanceUsd,
      remainingUsd,
      unit: 'USD',
    }
  }

  return null
}
