/**
 * 账号域纯函数 selector。
 *
 * 零时钟、零 IO：时间相关判断一律由调用方传入 `nowMs`。
 */
import type { SessionSnapshot, TokenSlot } from '../types.js'

export const selectAccountId = (snapshot: SessionSnapshot): string | null =>
  snapshot.identity === null ? null : snapshot.identity.accountId

export const selectSessionFingerprint = (snapshot: SessionSnapshot): string => {
  const accountId = snapshot.identity === null ? 'anonymous' : snapshot.identity.accountId
  return `${accountId}#${snapshot.epoch}#${snapshot.phase}`
}

export const selectCacheNamespace = (snapshot: SessionSnapshot): string =>
  snapshot.identity === null ? 'anonymous' : snapshot.identity.accountId

export const selectIsSignedIn = (snapshot: SessionSnapshot): boolean =>
  snapshot.phase === 'signedIn' && snapshot.identity !== null && snapshot.token !== null

export const selectAccessToken = (snapshot: SessionSnapshot): string | null =>
  snapshot.token === null ? null : snapshot.token.accessToken

export const selectRefreshToken = (snapshot: SessionSnapshot): string | null =>
  snapshot.token === null ? null : snapshot.token.refreshToken

export const selectModelKey = (snapshot: SessionSnapshot): string | null => {
  const accountId = selectAccountId(snapshot)
  if (accountId === null || snapshot.modelKey.ownerAccountId !== accountId) {
    return null
  }
  return snapshot.modelKey.key
}

export const selectTokenRemainingMs = (snapshot: SessionSnapshot, nowMs: number): number | null =>
  snapshot.token === null ? null : snapshot.token.expiresAtMs - nowMs

export const selectNeedsRefresh = (
  snapshot: SessionSnapshot,
  nowMs: number,
  skewMs: number,
): boolean => {
  const remaining = selectTokenRemainingMs(snapshot, nowMs)
  return remaining === null ? false : remaining <= skewMs
}

export interface SessionSummary {
  readonly signedIn: boolean
  readonly accountId: string | null
  readonly email: string | null
  readonly hasModelKey: boolean
  readonly phase: SessionSnapshot['phase']
}

export const selectSessionSummary = (snapshot: SessionSnapshot): SessionSummary => ({
  signedIn: selectIsSignedIn(snapshot),
  accountId: selectAccountId(snapshot),
  email: snapshot.identity === null ? null : snapshot.identity.email,
  hasModelKey: selectModelKey(snapshot) !== null,
  phase: snapshot.phase,
})

export const selectTokenSlot = (snapshot: SessionSnapshot): TokenSlot | null => snapshot.token
