/**
 * sub2api 账号与 Key 管理网关（docs/sub2api-client-contract.md §3.1 / §3.1b / §3.1c / §3.1d / §3.2 / §4 / §5 / §7）。
 *
 * 严格约束：
 * - 零 Node / DOM 全局依赖（纯 ESNext，时钟通过 ClockPort 注入）。
 * - 所有出站路径严格落在 §3 白名单内；注册绝不携带 deviceId / device_id。
 * - 永远不向 AccountErrorBody 暴露后端原始英文 message。
 * - 面板成功信封 `{ code: 0, message, data }` 按接口分派解包。
 */
import { AUTH_PATHS, buildRefreshTokenRequest } from '@jingluo/contracts/authWire'
import { CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import type { CancelSignal, ClockPort } from '../ports.js'
import {
  createClientRequestId,
  extractRequestIdFromHeaders,
  readHeaderCaseInsensitive,
  type AuthRequestOptions,
  type AuthenticatedTransport,
  type TransportFailure,
  type TransportResult,
} from '../transport/authTransport.js'
import type {
  AccountErrorBody,
  AccountErrorKind,
  AccountIdentity,
  ApiKeyRecord,
  AuthTokens,
  LoginInput,
  PublicSettings,
  RegisterInput,
  ResetPasswordInput,
  TwoFactorInput,
  UserProfileUsd,
} from '../types.js'

export interface Sub2ApiAuthGatewayDeps {
  readonly transport: AuthenticatedTransport
  readonly clock: ClockPort
}

export type GatewayOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T; readonly requestId?: string }
  | { readonly kind: 'failed'; readonly error: AccountErrorBody }
  | { readonly kind: 'cancelled' }

export interface InvitationValidationResult {
  readonly valid: boolean
  readonly errorCode: string | null
}

export interface AffiliateInfo {
  readonly affCode: string
  readonly affCount: number
  readonly affQuotaUsd: number
  readonly effectiveRebateRatePercent: number | null
}

export interface ListKeysQuery {
  readonly page?: number
  readonly pageSize?: number
  readonly search?: string
}

export interface CreateKeyInput {
  readonly name: string
  readonly quotaUsd?: number
  readonly expiresInDays?: number
  readonly groupId?: number
  readonly customKey?: string
}

export interface UpdateKeyInput {
  readonly name?: string
  readonly status?: string
  readonly quotaUsd?: number
}

export interface Sub2ApiAuthGateway {
  getPublicSettings(signal?: CancelSignal): Promise<GatewayOutcome<PublicSettings>>
  login(input: LoginInput, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  loginTwoFactor(input: TwoFactorInput, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  register(input: RegisterInput, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  sendVerifyCode(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  refresh(refreshToken: string, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  forgotPassword(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  resetPassword(input: ResetPasswordInput, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  getMe(signal?: CancelSignal): Promise<GatewayOutcome<AccountIdentity>>
  revokeAllSessions(signal?: CancelSignal): Promise<GatewayOutcome<void>>
  getProfile(signal?: CancelSignal): Promise<GatewayOutcome<UserProfileUsd>>
  validateInvitationCode(
    code: string,
    signal?: CancelSignal,
  ): Promise<GatewayOutcome<InvitationValidationResult>>
  getAffiliateInfo(signal?: CancelSignal): Promise<GatewayOutcome<AffiliateInfo>>
  sendEmailBindCode(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  bindEmail(email: string, code: string, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  unbindProvider(provider: string, signal?: CancelSignal): Promise<GatewayOutcome<void>>
  listKeys(
    query?: ListKeysQuery,
    signal?: CancelSignal,
  ): Promise<GatewayOutcome<readonly ApiKeyRecord[]>>
  createKey(input: CreateKeyInput, signal?: CancelSignal): Promise<GatewayOutcome<ApiKeyRecord>>
  getKey(id: string | number, signal?: CancelSignal): Promise<GatewayOutcome<ApiKeyRecord>>
  updateKey(
    id: string | number,
    input: UpdateKeyInput,
    signal?: CancelSignal,
  ): Promise<GatewayOutcome<ApiKeyRecord>>
  deleteKey(id: string | number, signal?: CancelSignal): Promise<GatewayOutcome<void>>
}

const DEFAULT_TOKEN_TTL_MS = 3_600_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readString = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const readIdString = (value: unknown): string | null => {
  if (typeof value === 'string') {
    return readString(value)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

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

const readBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === 'boolean' ? value : fallback

const badResponseOutcome = <T>(requestId?: string): GatewayOutcome<T> => ({
  kind: 'failed',
  error: {
    kind: 'badResponse',
    i18nKey: 'consumeErrUnknown',
    ...(requestId === undefined ? {} : { requestId }),
  },
})

const mapHttpErrorKind = (status: number, code: string, normalizedKind: string): AccountErrorKind => {
  if (status === 429 || normalizedKind === 'rate_limit') {
    return 'rateLimited'
  }
  if (code === 'USER_INACTIVE') {
    return 'accountSuspended'
  }
  if (code === 'EMAIL_EXISTS' || code === 'EMAIL_TAKEN') {
    return 'emailTaken'
  }
  if (code === 'REGISTRATION_DISABLED') {
    return 'registerClosed'
  }
  if (status === 401) {
    return 'invalidCredentials'
  }
  if (status === 403) {
    return 'noPermission'
  }
  if (status >= 500 || normalizedKind === 'server') {
    return 'server'
  }
  return 'badResponse'
}

const mapTransportFailure = <T>(failure: TransportFailure): GatewayOutcome<T> => {
  if (failure.kind === 'aborted') {
    return { kind: 'cancelled' }
  }
  if (failure.kind === 'network') {
    return {
      kind: 'failed',
      error: { kind: 'network', i18nKey: 'consumeErrNetwork' },
    }
  }
  if (failure.kind === 'timeout') {
    return {
      kind: 'failed',
      error: { kind: 'timeout', i18nKey: 'consumeErrTimeout' },
    }
  }
  if (failure.kind === 'missingSession') {
    return {
      kind: 'failed',
      error: { kind: 'noSession', i18nKey: 'consumeErrUnauthorized' },
    }
  }
  if (failure.kind === 'missingApiKey') {
    return {
      kind: 'failed',
      error: { kind: 'noPermission', i18nKey: 'consumeErrKeyMissing' },
    }
  }
  if (failure.kind !== 'http') {
    return {
      kind: 'failed',
      error: { kind: 'badResponse', i18nKey: 'consumeErrBadRequest' },
    }
  }

  const { status, error } = failure
  const kind = mapHttpErrorKind(status, error.code, error.kind)
  const requestId = failure.requestId ?? error.requestId
  return {
    kind: 'failed',
    error: {
      kind,
      i18nKey: error.i18nKey,
      status,
      ...(error.retryAfterSec !== null ? { retryAfterSec: error.retryAfterSec } : {}),
      ...(requestId === undefined ? {} : { requestId }),
    },
  }
}

const unwrapPanelEnvelope = (
  raw: unknown,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false } => {
  if (isRecord(raw) && typeof raw.code === 'number') {
    if (raw.code !== 0) {
      return { ok: false }
    }
    return { ok: true, data: raw.data }
  }
  return { ok: true, data: raw }
}

const handleResult = <T>(
  res: TransportResult<unknown>,
  parseData: (data: unknown) => GatewayOutcome<T>,
): GatewayOutcome<T> => {
  if (!res.ok) {
    return mapTransportFailure<T>(res.failure)
  }
  const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
  const unwrapped = unwrapPanelEnvelope(res.data)
  if (!unwrapped.ok) {
    return badResponseOutcome<T>(requestId)
  }
  const outcome = parseData(unwrapped.data)
  if (requestId === undefined) {
    return outcome
  }
  if (outcome.kind === 'ok') {
    return outcome.requestId === undefined ? { ...outcome, requestId } : outcome
  }
  if (outcome.kind === 'failed' && outcome.error.requestId === undefined) {
    return { ...outcome, error: { ...outcome.error, requestId } }
  }
  return outcome
}

const parseIdentity = (raw: unknown): AccountIdentity | null => {
  if (!isRecord(raw)) {
    return null
  }
  const accountId =
    readIdString(raw.id) ??
    readIdString(raw.accountId) ??
    readIdString(raw.account_id) ??
    readIdString(raw.user_id)
  if (accountId === null) {
    return null
  }
  const email = readString(raw.email) ?? ''
  const displayName =
    readString(raw.displayName) ??
    readString(raw.display_name) ??
    readString(raw.username) ??
    readString(raw.name) ??
    email
  return {
    accountId,
    email,
    displayName,
  }
}

const parseAuthTokens = (
  raw: unknown,
  clock: ClockPort,
  options: { readonly allowTwoFactorChallenge?: boolean; readonly allowMissingUser?: boolean } = {},
): GatewayOutcome<AuthTokens> => {
  if (!isRecord(raw)) {
    return badResponseOutcome()
  }

  if (options.allowTwoFactorChallenge) {
    const challengeToken =
      readString(raw.challenge_token) ??
      readString(raw.challengeToken) ??
      readString(raw.temp_token) ??
      readString(raw.tempToken)
    const twoFactorFlag =
      raw.requires_2fa === true ||
      raw.two_factor_required === true ||
      raw.twoFactorRequired === true
    if (twoFactorFlag || (challengeToken !== null && readString(raw.access_token ?? raw.accessToken) === null)) {
      return {
        kind: 'failed',
        error: {
          kind: 'invalidCredentials',
          i18nKey: 'consumeErrTwoFactorRequired',
          twoFactorRequired: true,
          ...(challengeToken !== null ? { challengeToken } : {}),
        },
      }
    }
  }

  const accessToken = readString(raw.access_token) ?? readString(raw.accessToken)
  if (accessToken === null) {
    return badResponseOutcome()
  }
  const refreshToken = readString(raw.refresh_token) ?? readString(raw.refreshToken) ?? null

  const expiresAtMsRaw = readFiniteNumber(raw.expiresAtMs)
  const expiresAtRaw = readFiniteNumber(raw.expires_at)
  const expiresInSec = readFiniteNumber(raw.expires_in ?? raw.expiresIn)

  let expiresAtMs: number
  if (expiresAtMsRaw !== null) {
    expiresAtMs = expiresAtMsRaw
  } else if (expiresAtRaw !== null) {
    expiresAtMs = expiresAtRaw < 1_000_000_000_000 ? expiresAtRaw * 1000 : expiresAtRaw
  } else if (expiresInSec !== null) {
    expiresAtMs = clock.nowMs() + expiresInSec * 1000
  } else {
    expiresAtMs = clock.nowMs() + DEFAULT_TOKEN_TTL_MS
  }

  const identitySource = isRecord(raw.user) ? raw.user : raw
  const parsedIdentity = parseIdentity(identitySource)
  if (parsedIdentity === null && !options.allowMissingUser) {
    return badResponseOutcome()
  }

  const identity: AccountIdentity = parsedIdentity ?? {
    accountId: '',
    email: '',
    displayName: '',
  }

  return {
    kind: 'ok',
    value: {
      identity,
      accessToken,
      refreshToken,
      expiresAtMs,
    },
  }
}

const parseApiKeyRecord = (raw: unknown): ApiKeyRecord | null => {
  if (!isRecord(raw)) {
    return null
  }
  const id = readIdString(raw.id)
  if (id === null) {
    return null
  }
  const name = readString(raw.name) ?? ''
  const quotaVal = readFiniteNumber(raw.quota ?? raw.quotaUsd ?? raw.quota_usd) ?? 0
  const usedVal = readFiniteNumber(raw.quota_used ?? raw.usedUsd ?? raw.used_usd)
  const key = readString(raw.key)
  const keyPrefix = readString(raw.key_prefix ?? raw.keyPrefix)
  const status = readString(raw.status)
  const createdAt = readString(raw.created_at ?? raw.createdAt)

  return {
    id,
    name,
    ...(keyPrefix !== null ? { keyPrefix } : {}),
    ...(key !== null ? { key } : {}),
    quotaUsd: quotaVal,
    ...(usedVal !== null ? { usedUsd: usedVal } : {}),
    unlimited: quotaVal === 0,
    ...(status !== null ? { status } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
  }
}

const extractKeyArray = (raw: unknown): readonly unknown[] | null => {
  if (Array.isArray(raw)) {
    return raw
  }
  if (!isRecord(raw)) {
    return null
  }
  if (Array.isArray(raw.items)) {
    return raw.items
  }
  if (Array.isArray(raw.list)) {
    return raw.list
  }
  if (Array.isArray(raw.keys)) {
    return raw.keys
  }
  if (Array.isArray(raw.data)) {
    return raw.data
  }
  return null
}

const okVoid = (): GatewayOutcome<void> => ({ kind: 'ok', value: undefined })

export const createSub2ApiAuthGateway = (deps: Sub2ApiAuthGatewayDeps): Sub2ApiAuthGateway => {
  const { transport, clock } = deps
  let publicSettingsCache: { readonly etag: string; readonly rawValue: PublicSettings } | null = null

  const sendRequest = <T = unknown>(req: AuthRequestOptions): Promise<TransportResult<T>> => {
    const hasClientRequestId = readHeaderCaseInsensitive(req.headers, 'x-client-request-id') !== undefined
    return transport.requestJson<T>(
      hasClientRequestId
        ? req
        : {
            ...req,
            headers: {
              ...(req.headers ?? {}),
              'X-Client-Request-Id': createClientRequestId(),
            },
          },
    )
  }

  return {
    async getPublicSettings(signal?: CancelSignal): Promise<GatewayOutcome<PublicSettings>> {
      const res = await sendRequest({
        method: 'GET',
        path: CONSUME_PATHS.settingsPublic,
        auth: 'none',
        timeoutKind: 'read',
        retryPolicy: 'get',
        ...(publicSettingsCache === null ? {} : { headers: { 'If-None-Match': publicSettingsCache.etag } }),
        signal,
      })
      if (res.ok && res.status === 304) {
        const requestId = res.requestId ?? extractRequestIdFromHeaders(res.headers)
        if (publicSettingsCache !== null) {
          const freshEtag = readHeaderCaseInsensitive(res.headers, 'etag')
          if (freshEtag !== undefined) {
            publicSettingsCache = { etag: freshEtag, rawValue: publicSettingsCache.rawValue }
          }
          return {
            kind: 'ok',
            value: publicSettingsCache.rawValue,
            ...(requestId === undefined ? {} : { requestId }),
          }
        }
        return badResponseOutcome(requestId)
      }
      const outcome = handleResult<PublicSettings>(res, (data) => {
        if (!isRecord(data)) {
          return badResponseOutcome()
        }
        const turnstileSiteKey = readString(data.turnstile_site_key ?? data.turnstileSiteKey)
        const siteName = readString(data.site_name ?? data.siteName)
        return {
          kind: 'ok',
          value: {
            raw: data,
            registrationEnabled: readBoolean(
              data.registration_enabled ?? data.registrationEnabled,
              false,
            ),
            emailVerifyEnabled: readBoolean(
              data.email_verify_enabled ?? data.emailVerifyEnabled,
              false,
            ),
            turnstileEnabled: readBoolean(data.turnstile_enabled ?? data.turnstileEnabled, false),
            ...(turnstileSiteKey !== null ? { turnstileSiteKey } : {}),
            ...(siteName !== null ? { siteName } : {}),
          },
        }
      })
      if (res.ok && outcome.kind === 'ok') {
        const etag = readHeaderCaseInsensitive(res.headers, 'etag')
        publicSettingsCache = etag !== undefined ? { etag, rawValue: outcome.value } : null
      }
      return outcome
    },

    async login(input: LoginInput, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>> {
      const body: Record<string, unknown> = {
        email: input.email,
        password: input.password,
      }
      if (input.turnstileToken !== undefined) {
        body.turnstile_token = input.turnstileToken
      }
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.login,
        body,
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'authTransportOnly',
        signal,
      })
      return handleResult(res, (data) =>
        parseAuthTokens(data, clock, { allowTwoFactorChallenge: true }),
      )
    },

    async loginTwoFactor(
      input: TwoFactorInput,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<AuthTokens>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.loginTwoFactor,
        body: {
          temp_token: input.challengeToken,
          code: input.code,
        },
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, (data) => parseAuthTokens(data, clock))
    },

    async register(
      input: RegisterInput,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<AuthTokens>> {
      // 严禁携带 deviceId / device_id（docs/sub2api-client-contract.md §7 第 3 条）
      const body: Record<string, unknown> = {
        email: input.email,
        password: input.password,
      }
      if (input.displayName !== undefined) {
        body.username = input.displayName
      }
      const verifyCode = (input.verifyCode ?? input.verificationCode)?.trim()
      if (verifyCode !== undefined && verifyCode !== '') {
        body.verify_code = verifyCode
      }
      const inviteCode = input.inviteCode?.trim()
      if (inviteCode !== undefined && inviteCode !== '') {
        body.invitation_code = inviteCode
      }
      if (input.turnstileToken !== undefined) {
        body.turnstile_token = input.turnstileToken
      }
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.register,
        body,
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, (data) => parseAuthTokens(data, clock))
    },

    async sendVerifyCode(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.sendVerifyCode,
        body: { email },
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async refresh(refreshToken: string, signal?: CancelSignal): Promise<GatewayOutcome<AuthTokens>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.refresh,
        // 请求体键名是 **snake_case `refresh_token`**：写反了会 400 required（服务端 Go 结构体字段叫
        // `RefreshToken`，但 json tag 是 `refresh_token`），刷新根本走不到令牌判定。
        // 键名与路径都不再写死在本文件——统一由 `@jingluo/contracts/authWire` 提供。
        // 响应侧不变——`parseAuthTokens` 仍同时接受 snake_case / camelCase 两形。
        body: buildRefreshTokenRequest(refreshToken),
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'authTransportOnly',
        signal,
      })
      return handleResult(res, (data) =>
        parseAuthTokens(data, clock, { allowMissingUser: true }),
      )
    },

    async forgotPassword(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.forgotPassword,
        body: { email },
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async resetPassword(
      input: ResetPasswordInput,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.resetPassword,
        body: {
          email: input.email,
          code: input.code,
          new_password: input.newPassword,
        },
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async getMe(signal?: CancelSignal): Promise<GatewayOutcome<AccountIdentity>> {
      const res = await sendRequest({
        method: 'GET',
        path: AUTH_PATHS.me,
        auth: 'jwt',
        timeoutKind: 'read',
        retryPolicy: 'get',
        signal,
      })
      return handleResult(res, (data) => {
        const identity = parseIdentity(data)
        if (identity === null) {
          return badResponseOutcome()
        }
        return { kind: 'ok', value: identity }
      })
    },

    async revokeAllSessions(signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.revokeAllSessions,
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async getProfile(signal?: CancelSignal): Promise<GatewayOutcome<UserProfileUsd>> {
      const res = await sendRequest({
        method: 'GET',
        path: CONSUME_PATHS.profile,
        auth: 'jwt',
        timeoutKind: 'read',
        retryPolicy: 'get',
        signal,
      })
      return handleResult(res, (data) => {
        if (!isRecord(data)) {
          return badResponseOutcome()
        }
        const id = readIdString(data.id) ?? readIdString(data.user_id)
        if (id === null) {
          return badResponseOutcome()
        }
        const email = readString(data.email) ?? ''
        const displayName =
          readString(data.displayName) ??
          readString(data.display_name) ??
          readString(data.username) ??
          readString(data.name) ??
          email
        // 余额缺失 / null / 非有限数必须返回 null，绝不兜底为 0
        const balanceUsd = readFiniteNumber(data.balance ?? data.balance_usd ?? data.balanceUsd)
        const status = readString(data.status)
        return {
          kind: 'ok',
          value: {
            id,
            email,
            displayName,
            balanceUsd,
            ...(status !== null ? { status } : {}),
          },
        }
      })
    },

    async validateInvitationCode(
      code: string,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<InvitationValidationResult>> {
      const res = await sendRequest({
        method: 'POST',
        path: AUTH_PATHS.validateInvitationCode,
        body: { code },
        auth: 'none',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, (data) => {
        if (!isRecord(data)) {
          return badResponseOutcome()
        }
        return {
          kind: 'ok',
          value: {
            valid: readBoolean(data.valid, false),
            errorCode: readString(data.error_code ?? data.errorCode),
          },
        }
      })
    },

    async getAffiliateInfo(signal?: CancelSignal): Promise<GatewayOutcome<AffiliateInfo>> {
      const res = await sendRequest({
        method: 'GET',
        path: CONSUME_PATHS.userAff,
        auth: 'jwt',
        timeoutKind: 'read',
        retryPolicy: 'get',
        signal,
      })
      return handleResult(res, (data) => {
        if (!isRecord(data)) {
          return badResponseOutcome()
        }
        const affCode = readString(data.aff_code ?? data.affCode) ?? ''
        const affCount = readFiniteNumber(data.aff_count ?? data.affCount) ?? 0
        const affQuotaUsd = readFiniteNumber(data.aff_quota ?? data.affQuotaUsd) ?? 0
        const effectiveRebateRatePercent = readFiniteNumber(
          data.effective_rebate_rate_percent ?? data.effectiveRebateRatePercent,
        )
        return {
          kind: 'ok',
          value: {
            affCode,
            affCount,
            affQuotaUsd,
            effectiveRebateRatePercent,
          },
        }
      })
    },

    async sendEmailBindCode(email: string, signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: CONSUME_PATHS.accountBindingsEmailSendCode,
        body: { email },
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async bindEmail(
      email: string,
      code: string,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'POST',
        path: CONSUME_PATHS.accountBindingsEmail,
        body: { email, code },
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async unbindProvider(provider: string, signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'DELETE',
        path: `${CONSUME_PATHS.accountBindings}/${encodeURIComponent(provider)}`,
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, okVoid)
    },

    async listKeys(
      query?: ListKeysQuery,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<readonly ApiKeyRecord[]>> {
      const queryParams: Record<string, string> = {}
      if (query?.page !== undefined) {
        queryParams.page = String(query.page)
      }
      if (query?.pageSize !== undefined) {
        queryParams.page_size = String(query.pageSize)
      }
      if (query?.search !== undefined) {
        queryParams.search = query.search
      }
      const res = await sendRequest({
        method: 'GET',
        path: CONSUME_PATHS.keys,
        query: Object.keys(queryParams).length > 0 ? queryParams : undefined,
        auth: 'jwt',
        timeoutKind: 'read',
        retryPolicy: 'get',
        signal,
      })
      return handleResult(res, (data) => {
        const items = extractKeyArray(data)
        if (items === null) {
          return badResponseOutcome()
        }
        const records: ApiKeyRecord[] = []
        for (const item of items) {
          const parsed = parseApiKeyRecord(item)
          if (parsed !== null) {
            records.push(parsed)
          }
        }
        return { kind: 'ok', value: records }
      })
    },

    async createKey(
      input: CreateKeyInput,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<ApiKeyRecord>> {
      const body: Record<string, unknown> = { name: input.name }
      if (input.quotaUsd !== undefined) {
        body.quota = input.quotaUsd
      }
      if (input.expiresInDays !== undefined) {
        body.expires_in_days = input.expiresInDays
      }
      if (input.groupId !== undefined) {
        body.group_id = input.groupId
      }
      if (input.customKey !== undefined) {
        body.custom_key = input.customKey
      }
      const res = await sendRequest({
        method: 'POST',
        path: CONSUME_PATHS.keys,
        body,
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, (data) => {
        const record = parseApiKeyRecord(data)
        return record !== null ? { kind: 'ok', value: record } : badResponseOutcome()
      })
    },

    async getKey(
      id: string | number,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<ApiKeyRecord>> {
      const res = await sendRequest({
        method: 'GET',
        path: `${CONSUME_PATHS.keys}/${encodeURIComponent(String(id))}`,
        auth: 'jwt',
        timeoutKind: 'read',
        retryPolicy: 'get',
        signal,
      })
      return handleResult(res, (data) => {
        const record = parseApiKeyRecord(data)
        return record !== null ? { kind: 'ok', value: record } : badResponseOutcome()
      })
    },

    async updateKey(
      id: string | number,
      input: UpdateKeyInput,
      signal?: CancelSignal,
    ): Promise<GatewayOutcome<ApiKeyRecord>> {
      // §3.2 约束：请求体不包含 key 字段
      const body: Record<string, unknown> = {}
      if (input.name !== undefined) {
        body.name = input.name
      }
      if (input.status !== undefined) {
        body.status = input.status
      }
      if (input.quotaUsd !== undefined) {
        body.quota = input.quotaUsd
      }
      const res = await sendRequest({
        method: 'PUT',
        path: `${CONSUME_PATHS.keys}/${encodeURIComponent(String(id))}`,
        body,
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      return handleResult(res, (data) => {
        const record = parseApiKeyRecord(data)
        return record !== null ? { kind: 'ok', value: record } : badResponseOutcome()
      })
    },

    async deleteKey(id: string | number, signal?: CancelSignal): Promise<GatewayOutcome<void>> {
      const res = await sendRequest({
        method: 'DELETE',
        path: `${CONSUME_PATHS.keys}/${encodeURIComponent(String(id))}`,
        auth: 'jwt',
        timeoutKind: 'write',
        retryPolicy: 'none',
        signal,
      })
      // §5 约束：已删除再删按 404 处理，不当致命错
      if (!res.ok && res.failure.kind === 'http' && res.failure.status === 404) {
        return okVoid()
      }
      return handleResult(res, okVoid)
    },
  }
}
