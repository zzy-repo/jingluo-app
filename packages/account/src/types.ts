/**
 * `@jingluo/account` 账号域类型契约。
 *
 * 零平台依赖（纯 ESNext）：不引入 DOM / Node / React / Expo / Capacitor 类型。
 * token 槽与 modelKey 槽在类型层面分离，避免退出误清模型 Key 或切号串号。
 */

export type AccountPhase = 'signedOut' | 'authenticating' | 'signedIn' | 'refreshing'

export interface AccountIdentity {
  readonly accountId: string
  readonly email: string
  readonly displayName: string
}

export interface TokenSlot {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAtMs: number
}

export interface ModelKeySlot {
  readonly ownerAccountId: string | null
  readonly key: string | null
}

export interface AuthTokens {
  readonly identity: AccountIdentity
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAtMs: number
}

export interface StoredSession {
  readonly identity: AccountIdentity
  readonly token: TokenSlot
}

export interface SessionSnapshot {
  readonly epoch: number
  readonly phase: AccountPhase
  readonly identity: AccountIdentity | null
  readonly token: TokenSlot | null
  readonly modelKey: ModelKeySlot
  readonly lastError: AccountErrorBody | null
}

export type AccountErrorKind =
  | 'network'
  | 'timeout'
  | 'invalidCredentials'
  /**
   * 账号不存在（该邮箱没有注册过）。
   *
   * #119 验收要求「密码错误 / 账号不存在 / 网络故障 / 服务不可用」四者**可区分**，所以在契约里
   * 给一个独立 kind，而不是让界面从 `invalidCredentials` 的文案里猜。
   *
   * 只有服务端**明确表态**（404 / `user_not_found` 一类错误码）才允许用它；401 仍然是
   * `invalidCredentials` —— 上游对两者回同一个 401 本来就是为了防账号枚举，客户端不擅自拆分。
   * 归类细则见 `apps/mobile/src/presentation/accounts/authErrors.ts` 的 `classifyAuthError`。
   */
  | 'accountNotFound'
  | 'emailTaken'
  | 'registerClosed'
  | 'accountSuspended'
  | 'noPermission'
  | 'rateLimited'
  | 'server'
  | 'badResponse'
  | 'staleResult'
  | 'notStored'
  | 'noSession'
  | 'payloadTooLarge'

export interface AccountErrorBody {
  readonly kind: AccountErrorKind
  readonly i18nKey: string
  readonly status?: number
  readonly retryAfterSec?: number | null
  readonly retryAfterSeconds?: number | null
  readonly challengeToken?: string
  readonly twoFactorRequired?: boolean
  readonly requestId?: string
}

export type AccountResult =
  | { readonly ok: true; readonly snapshot: SessionSnapshot }
  | { readonly ok: false; readonly error: AccountErrorBody }

export type RefreshOutcome =
  | { readonly status: 'refreshed'; readonly accessToken: string }
  | { readonly status: 'rejected' }
  | { readonly status: 'transient' }

export interface SessionChangeEvent {
  readonly type: 'signedIn' | 'refreshed' | 'signedOut' | 'switched' | 'modelKeyChanged'
  readonly epoch: number
  readonly accountId: string | null
}

export interface PublicSettings {
  readonly raw?: Readonly<Record<string, unknown>>
  readonly registrationEnabled: boolean
  readonly emailVerifyEnabled: boolean
  readonly turnstileEnabled: boolean
  readonly turnstileSiteKey?: string
  readonly siteName?: string
}

export interface UserProfileUsd {
  readonly id: string
  readonly email: string
  readonly displayName: string
  readonly balanceUsd: number | null
  readonly status?: string
}

export interface ApiKeyRecord {
  readonly id: string
  readonly name: string
  readonly keyPrefix?: string
  readonly key?: string
  readonly quotaUsd: number
  readonly usedUsd?: number
  readonly unlimited: boolean
  readonly status?: string
  readonly createdAt?: string
}

export interface LoginInput {
  readonly email: string
  readonly password: string
  readonly turnstileToken?: string
}

export interface RegisterInput {
  readonly email: string
  readonly password: string
  readonly displayName?: string
  readonly verificationCode?: string
  readonly verifyCode?: string
  readonly inviteCode?: string
  readonly turnstileToken?: string
}

export interface TwoFactorInput {
  readonly challengeToken: string
  readonly code: string
}

export interface ResetPasswordInput {
  readonly email: string
  readonly code: string
  readonly newPassword: string
}
