/**
 * 冷启动会话恢复：对接 `@jingluo/account` 的 `AccountsService` 与 `RefreshOutcome` 三态，
 * 并支持可选的 `verify` 服务端裁决（`accepted` / `rejected` / `transient`）。
 */
import {
  selectNeedsRefresh,
  type AccountResult,
  type RefreshOutcome,
  type SessionSnapshot,
} from '@jingluo/account'

/** 恢复流程用到的 `@jingluo/account` `AccountsService` 最小结构面。 */
export interface SessionRestoreService {
  getSnapshot(): SessionSnapshot
  restoreLastSession(): Promise<AccountResult>
  logout(): Promise<SessionSnapshot>
  readonly sessionProvider: {
    refreshOnce(): Promise<RefreshOutcome>
  }
}

export type SessionVerifyVerdict =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'transient' }

export type SessionVerify = () => Promise<SessionVerifyVerdict>

export type SessionExpiredReason = 'local-expired' | 'refresh-rejected' | 'server-rejected'

export type SessionRestoreOutcome =
  | { readonly status: 'none' }
  | {
      readonly status: 'restored'
      readonly accountId: string
      readonly refreshed: boolean
      readonly stale: boolean
      readonly verified: boolean
    }
  | { readonly status: 'expired'; readonly accountId: string; readonly reason: SessionExpiredReason }

/** 提前量：离过期不足 60 秒就当过期，免得进了应用第一个请求才 401。 */
export const SESSION_RESTORE_SKEW_MS = 60_000

export const restoreAccountSession = async (deps: {
  readonly service: SessionRestoreService
  readonly nowMs: () => number
  readonly skewMs?: number
  readonly verify?: SessionVerify
}): Promise<SessionRestoreOutcome> => {
  const { service, nowMs, verify } = deps
  const skewMs = deps.skewMs ?? SESSION_RESTORE_SKEW_MS

  if (service.getSnapshot().identity !== null) {
    return { status: 'none' }
  }

  let restored: AccountResult
  try {
    restored = await service.restoreLastSession()
  } catch {
    return { status: 'none' }
  }

  if (!restored.ok) {
    return { status: 'none' }
  }

  const snapshot = service.getSnapshot()
  const accountId = snapshot.identity?.accountId ?? null
  if (accountId === null) {
    return { status: 'none' }
  }

  const runVerify = async (): Promise<SessionVerifyVerdict> => {
    if (verify === undefined) {
      return { kind: 'transient' }
    }
    try {
      return await verify()
    } catch {
      return { kind: 'transient' }
    }
  }

  const settled = async (refreshed: boolean, stale: boolean): Promise<SessionRestoreOutcome> => {
    const verdict = await runVerify()
    if (verdict.kind === 'rejected') {
      await service.logout()
      return { status: 'expired', accountId, reason: 'server-rejected' }
    }
    return {
      status: 'restored',
      accountId,
      refreshed,
      stale,
      verified: verdict.kind === 'accepted',
    }
  }

  if (snapshot.token === null || !selectNeedsRefresh(snapshot, nowMs(), skewMs)) {
    return settled(false, false)
  }

  if (snapshot.token.refreshToken === null) {
    await service.logout()
    return { status: 'expired', accountId, reason: 'local-expired' }
  }

  const outcome = await service.sessionProvider.refreshOnce()
  if (outcome.status === 'refreshed') {
    return settled(true, false)
  }
  if (outcome.status === 'transient') {
    return { status: 'restored', accountId, refreshed: false, stale: true, verified: false }
  }

  await service.logout()
  return { status: 'expired', accountId, reason: 'refresh-rejected' }
}
