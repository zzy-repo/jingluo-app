/**
 * 账号会话状态机纯函数。
 *
 * 零时钟、零定时器、零 IO：
 * - `epoch` 在每次换人（登录 / 切号 / 退出）原子递增，旧代在途请求一律 `applied: false`。
 * - `applySignedOut(snapshot)` 原子递增 `epoch` 并彻底清空身份、token 与 modelKey 归属，
 *   保证上一个 `accountId` 不会残留到退出后的快照里。
 */
import type {
  AccountErrorBody,
  AccountIdentity,
  AccountPhase,
  AuthTokens,
  ModelKeySlot,
  SessionSnapshot,
  TokenSlot,
} from '../types.js'

export const emptyModelKeySlot: ModelKeySlot = { ownerAccountId: null, key: null }

export const createInitialSnapshot = (): SessionSnapshot => ({
  epoch: 0,
  phase: 'signedOut',
  identity: null,
  token: null,
  modelKey: emptyModelKeySlot,
  lastError: null,
})

export const beginTransition = (snapshot: SessionSnapshot, phase: AccountPhase): SessionSnapshot => ({
  ...snapshot,
  epoch: snapshot.epoch + 1,
  phase,
  lastError: null,
})

export const isStaleEpoch = (snapshot: SessionSnapshot, epoch: number): boolean => snapshot.epoch !== epoch

export type ApplyOutcome =
  | { readonly applied: true; readonly snapshot: SessionSnapshot }
  | { readonly applied: false; readonly reason: 'stale'; readonly snapshot: SessionSnapshot }

const stale = (snapshot: SessionSnapshot): ApplyOutcome => ({ applied: false, reason: 'stale', snapshot })

const toTokenSlot = (tokens: AuthTokens): TokenSlot => ({
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken,
  expiresAtMs: tokens.expiresAtMs,
})

const scopeModelKey = (ownerAccountId: string, modelKey: ModelKeySlot): ModelKeySlot =>
  modelKey.ownerAccountId === ownerAccountId
    ? modelKey
    : { ownerAccountId, key: null }

export const applySignedIn = (
  snapshot: SessionSnapshot,
  epoch: number,
  tokens: AuthTokens,
  modelKey: ModelKeySlot,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: {
      epoch: snapshot.epoch + 1,
      phase: 'signedIn',
      identity: tokens.identity,
      token: toTokenSlot(tokens),
      modelKey: scopeModelKey(tokens.identity.accountId, modelKey),
      lastError: null,
    },
  }
}

export const applySwitchedIn = (
  snapshot: SessionSnapshot,
  epoch: number,
  identity: AccountIdentity,
  token: TokenSlot,
  modelKey: ModelKeySlot,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: {
      epoch: snapshot.epoch + 1,
      phase: 'signedIn',
      identity,
      token,
      modelKey: scopeModelKey(identity.accountId, modelKey),
      lastError: null,
    },
  }
}

export const applyTokenRefresh = (
  snapshot: SessionSnapshot,
  epoch: number,
  token: TokenSlot,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: {
      ...snapshot,
      phase: 'signedIn',
      token,
      lastError: null,
    },
  }
}

export const applyIdentity = (
  snapshot: SessionSnapshot,
  epoch: number,
  identity: AccountIdentity,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: {
      ...snapshot,
      identity,
      lastError: null,
    },
  }
}

export const applyFailure = (
  snapshot: SessionSnapshot,
  epoch: number,
  error: AccountErrorBody,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  const phase: AccountPhase = snapshot.identity === null ? 'signedOut' : 'signedIn'
  return {
    applied: true,
    snapshot: {
      ...snapshot,
      phase,
      lastError: error,
    },
  }
}

export const applySignedOut = (snapshot: SessionSnapshot): SessionSnapshot => ({
  epoch: snapshot.epoch + 1,
  phase: 'signedOut',
  identity: null,
  token: null,
  modelKey: emptyModelKeySlot,
  lastError: null,
})

export const applyModelKey = (
  snapshot: SessionSnapshot,
  ownerAccountId: string,
  key: string | null,
): SessionSnapshot => ({
  ...snapshot,
  modelKey: { ownerAccountId, key },
})
