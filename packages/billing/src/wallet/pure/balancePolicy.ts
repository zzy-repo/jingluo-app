/**
 * 钱包余额投影策略（纯函数，零平台依赖）。
 *
 * 严格约束（S6）：
 * - 余额字段缺失或非有限数值时必须保持 `amountUsd: null` 与 `authoritative: false`，绝不伪造 0。
 * - 本地缓存投影始终为 `authoritative: false`、`source: 'cache'`。
 */
import type { BalanceProjection } from '../../types.js'

export const WALLET_BALANCE_MAX_AGE_MS = 60_000

export const projectFromServer = (
  amountUsd: number | null,
  nowMs: number,
): BalanceProjection => {
  if (amountUsd === null || !Number.isFinite(amountUsd)) {
    return {
      amountUsd: null,
      source: 'server',
      authoritative: false,
      asOfMs: Number.isFinite(nowMs) ? nowMs : null,
      note: 'balance_missing',
    }
  }
  return {
    amountUsd,
    source: 'server',
    authoritative: true,
    asOfMs: Number.isFinite(nowMs) ? nowMs : null,
    note: '',
  }
}

export const projectFromCache = (cached: BalanceProjection | null): BalanceProjection => {
  if (cached === null) {
    return {
      amountUsd: null,
      source: 'cache',
      authoritative: false,
      asOfMs: null,
      note: 'cache_empty',
    }
  }
  const amountUsd =
    cached.amountUsd !== null && Number.isFinite(cached.amountUsd) ? cached.amountUsd : null
  return {
    amountUsd,
    source: 'cache',
    authoritative: false,
    asOfMs: cached.asOfMs !== null && Number.isFinite(cached.asOfMs) ? cached.asOfMs : null,
    note: cached.note,
  }
}

export const isProjectionStale = (
  projection: BalanceProjection,
  nowMs: number,
  maxAgeMs: number = WALLET_BALANCE_MAX_AGE_MS,
): boolean => {
  if (projection.asOfMs === null || !Number.isFinite(projection.asOfMs) || !Number.isFinite(nowMs)) {
    return true
  }
  return nowMs - projection.asOfMs > maxAgeMs
}
