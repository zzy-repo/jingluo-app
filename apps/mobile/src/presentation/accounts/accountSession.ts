/** 登录/注册/切号/退出会话编排（委托 `@jingluo/account` `AccountsService`，零 legacy/claim）。 */
import type {
  AccountResult,
  AccountsService,
  LoginInput,
  RegisterInput,
  SessionSnapshot,
  TwoFactorInput,
} from '@jingluo/account'

import { HIDDEN_QUOTA_NOTICE, type QuotaNotice } from './legacyQuotaClaimNotice.js'

/** 本层用到的 `@jingluo/account` `AccountsService` 最小接口面。 */
export interface AccountsServiceLike {
  getSnapshot(): SessionSnapshot
  login(input: LoginInput): Promise<AccountResult>
  loginTwoFactor(input: TwoFactorInput): Promise<AccountResult>
  register(input: RegisterInput): Promise<AccountResult>
  logout(): Promise<SessionSnapshot>
  switchAccount(accountId: string): Promise<AccountResult>
  revokeAllSessions(): Promise<AccountResult>
}

export interface RegisterSessionOptions {
  /** `false` 时注册成功不保持会话（回登录表单并预填邮箱，对齐基准）。 */
  readonly autoSignIn?: boolean
}

/** 结构兼容断言：`@jingluo/account` `AccountsService` 编译期必满足 `AccountsServiceLike`。 */
export const asAccountsServiceLike = (service: AccountsService): AccountsServiceLike => service

export interface AccountSessionDeps {
  readonly accounts: AccountsServiceLike
  readonly nowMs: () => number
}

export interface SignInOutcome {
  readonly result: AccountResult
}

export interface SwitchOutcome {
  readonly result: AccountResult
}

export interface SignOutOutcome {
  readonly ok: boolean
  readonly remoteRevoked: boolean
  readonly i18nKey: string | null
}

export interface AccountSession {
  getSnapshot(): SessionSnapshot
  signIn(input: LoginInput): Promise<SignInOutcome>
  signUp(input: RegisterInput, options?: RegisterSessionOptions): Promise<SignInOutcome>
  signInWithTwoFactor(input: TwoFactorInput): Promise<SignInOutcome>
  switchAccount(accountId: string): Promise<SwitchOutcome>
  signOut(): Promise<SignOutOutcome>
  signOutAllDevices(): Promise<SignOutOutcome>
  getQuotaNotice(): QuotaNotice
  dismissQuotaNotice(): void
}

export const createAccountSession = (deps: AccountSessionDeps): AccountSession => ({
  getSnapshot: () => deps.accounts.getSnapshot(),

  async signIn(input: LoginInput): Promise<SignInOutcome> {
    const result = await deps.accounts.login(input)
    return { result }
  },

  async signUp(input: RegisterInput, options?: RegisterSessionOptions): Promise<SignInOutcome> {
    const result = await deps.accounts.register(input)
    if (
      result.ok &&
      options?.autoSignIn === false &&
      deps.accounts.getSnapshot().epoch === result.snapshot.epoch
    ) {
      await deps.accounts.logout()
    }
    return { result }
  },

  async signInWithTwoFactor(input: TwoFactorInput): Promise<SignInOutcome> {
    const result = await deps.accounts.loginTwoFactor(input)
    return { result }
  },

  async switchAccount(accountId: string): Promise<SwitchOutcome> {
    const result = await deps.accounts.switchAccount(accountId)
    return { result }
  },

  async signOut(): Promise<SignOutOutcome> {
    await deps.accounts.logout()
    return { ok: true, remoteRevoked: true, i18nKey: null }
  },

  async signOutAllDevices(): Promise<SignOutOutcome> {
    const { epoch, identity } = deps.accounts.getSnapshot()
    const result = await deps.accounts.revokeAllSessions()
    if (result.ok) {
      return { ok: true, remoteRevoked: true, i18nKey: null }
    }
    // 远端吊销失败时，仅清理发起吊销的本地登录代次。
    if (identity !== null && deps.accounts.getSnapshot().epoch === epoch) {
      await deps.accounts.logout()
    }
    return { ok: true, remoteRevoked: false, i18nKey: result.error.i18nKey }
  },

  getQuotaNotice: () => HIDDEN_QUOTA_NOTICE,

  dismissQuotaNotice(): void {
    // 已移除旧 `/api/v1/legacy/claim`，保留空操作兼容旧调用方
  },
})
