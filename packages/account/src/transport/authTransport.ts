/**
 * 双通道鉴权传输器与 401 单飞刷新协调（docs/sub2api-client-contract.md §2 / §4 / §5）。
 *
 * 严格约束：
 * - 零 Node / DOM 全局依赖（纯字符串 URL 拼接、注入 sleep、注入 timeouts）。
 * - JWT 通道（/api/v1/**）与 API Key 通道（/v1/**）严格隔离，绝不混用。
 * - fail-closed 拦截 query 中的 key / api_key 参数。
 * - 并发 401 共享单飞 refreshOnce()；transient 离线错误绝不触发 onSessionLost()。
 */
import { AUTH_PATHS } from '@jingluo/contracts/authWire'
import { parseSub2ApiError, type Sub2ApiNormalizedError } from '../errors.js'
import type {
  AuthSessionProvider,
  CancelSignal,
  HttpClientPort,
  HttpOutcome,
} from '../ports.js'
import type { RefreshOutcome } from '../types.js'

export type AuthChannel = 'none' | 'jwt' | 'apiKey'
export type TimeoutKind = 'read' | 'write' | 'redeem'
export type RetryPolicy = 'none' | 'get' | 'authTransportOnly'

export interface AuthRequestOptions {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly auth: AuthChannel
  readonly timeoutKind: TimeoutKind
  readonly retryPolicy?: RetryPolicy
  readonly signal?: CancelSignal
  readonly headers?: Readonly<Record<string, string>>
}

export type TransportFailure =
  | {
      readonly kind:
        | 'network'
        | 'timeout'
        | 'aborted'
        | 'protocol'
        | 'missingApiKey'
        | 'missingSession'
        | 'forbiddenQueryKey'
      readonly retryable: boolean
    }
  | {
      readonly kind: 'http'
      readonly status: number
      readonly error: Sub2ApiNormalizedError
      readonly retryable: boolean
      readonly requestId?: string
    }

export type TransportResult<T> =
  | {
      readonly ok: true
      readonly status: number
      readonly headers: Readonly<Record<string, string>>
      readonly data: T
      readonly requestId?: string
    }
  | {
      readonly ok: false
      readonly failure: TransportFailure
    }

export interface AuthenticatedTransport {
  requestJson<T = unknown>(req: AuthRequestOptions): Promise<TransportResult<T>>
}

export interface AuthenticatedTransportDeps {
  readonly http: HttpClientPort
  readonly session: AuthSessionProvider
  readonly baseUrl: string
  readonly timeouts: {
    readonly read: number
    readonly write: number
    readonly redeem: number
  }
  readonly onSessionLost: () => void
  readonly sleep?: (ms: number) => Promise<void>
}

// 这张表和认证网关**必须是同一批路径**：漂移了，刷新请求自己 401 时会再去触发刷新，死循环。
// 所以从契约取，不再自己写字面量。
const REFRESH_EXCLUDED_PATHS: ReadonlySet<string> = new Set([
  AUTH_PATHS.login,
  AUTH_PATHS.loginTwoFactor,
  AUTH_PATHS.refresh,
])

const isForbiddenQueryKeyName = (name: string): boolean => {
  const lower = name.trim().toLowerCase()
  return lower === 'key' || lower === 'api_key'
}

const hasForbiddenQueryKey = (
  path: string,
  query?: Readonly<Record<string, string>>,
): boolean => {
  if (query) {
    for (const key of Object.keys(query)) {
      if (isForbiddenQueryKeyName(key)) {
        return true
      }
    }
  }
  const qIndex = path.indexOf('?')
  if (qIndex >= 0) {
    const rawQuery = path.slice(qIndex + 1)
    for (const pair of rawQuery.split('&')) {
      if (pair.length === 0) {
        continue
      }
      const eqIndex = pair.indexOf('=')
      const rawName = eqIndex >= 0 ? pair.slice(0, eqIndex) : pair
      let decodedName = rawName
      try {
        decodedName = decodeURIComponent(rawName)
      } catch {
        // 保留原始片段继续检查
      }
      if (isForbiddenQueryKeyName(decodedName)) {
        return true
      }
    }
  }
  return false
}

const normalizePathOnly = (path: string): string => {
  const qIndex = path.indexOf('?')
  const withoutQuery = qIndex >= 0 ? path.slice(0, qIndex) : path
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`
}

const buildRequestUrl = (
  baseUrl: string,
  path: string,
  query?: Readonly<Record<string, string>>,
): string => {
  let cleanBase = baseUrl
  while (cleanBase.endsWith('/')) {
    cleanBase = cleanBase.slice(0, -1)
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const baseWithPath = `${cleanBase}${normalizedPath}`

  if (!query) {
    return baseWithPath
  }
  const keys = Object.keys(query)
  if (keys.length === 0) {
    return baseWithPath
  }
  const pairs: string[] = []
  for (const k of keys) {
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(query[k] ?? '')}`)
  }
  const sep = baseWithPath.includes('?') ? '&' : '?'
  return `${baseWithPath}${sep}${pairs.join('&')}`
}

let requestIdSequence = 0

/** 生成纯 ESNext 的客户端请求追踪 ID（优先用 crypto.randomUUID，否则回退单调序列 + 随机段）。 */
export const createClientRequestId = (): string => {
  const cryptoObj = (globalThis as { readonly crypto?: { readonly randomUUID?: () => string } }).crypto
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  requestIdSequence += 1
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0')
  return `req-${String(requestIdSequence)}-${rand}`
}

export const readHeaderCaseInsensitive = (
  headers: Readonly<Record<string, string>> | undefined,
  targetName: string,
): string | undefined => {
  if (!headers) {
    return undefined
  }
  const lower = targetName.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const raw = headers[key]
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (trimmed.length > 0) {
          return trimmed
        }
      }
    }
  }
  return undefined
}

export const extractRequestIdFromHeaders = (
  headers: Readonly<Record<string, string>> | undefined,
): string | undefined =>
  readHeaderCaseInsensitive(headers, 'x-request-id') ??
  readHeaderCaseInsensitive(headers, 'x-client-request-id')

const buildHeaders = (
  baseHeaders: Readonly<Record<string, string>> | undefined,
  bearerToken: string | null,
  clientRequestId: string,
): Readonly<Record<string, string>> => {
  const merged: Record<string, string> = {}
  let hasClientRequestId = false
  if (baseHeaders) {
    for (const key of Object.keys(baseHeaders)) {
      if (bearerToken !== null && key.toLowerCase() === 'authorization') {
        continue
      }
      if (key.toLowerCase() === 'x-client-request-id') {
        hasClientRequestId = true
      }
      merged[key] = baseHeaders[key] ?? ''
    }
  }
  if (!hasClientRequestId) {
    merged['X-Client-Request-Id'] = clientRequestId
  }
  if (bearerToken !== null) {
    merged.Authorization = `Bearer ${bearerToken}`
  }
  return merged
}

const maxRetriesFor = (policy: RetryPolicy): number => {
  if (policy === 'get') {
    return 3
  }
  if (policy === 'authTransportOnly') {
    return 1
  }
  return 0
}

const shouldRetryOutcome = (policy: RetryPolicy, outcome: HttpOutcome): boolean => {
  if (policy === 'none') {
    return false
  }
  if (outcome.kind === 'network' || outcome.kind === 'timeout') {
    return true
  }
  if (policy === 'get' && outcome.kind === 'response' && outcome.response.status >= 500) {
    return true
  }
  return false
}

const outcomeToResult = <T>(outcome: HttpOutcome): TransportResult<T> => {
  if (outcome.kind === 'network') {
    return { ok: false, failure: { kind: 'network', retryable: true } }
  }
  if (outcome.kind === 'timeout') {
    return { ok: false, failure: { kind: 'timeout', retryable: true } }
  }
  if (outcome.kind === 'aborted') {
    return { ok: false, failure: { kind: 'aborted', retryable: false } }
  }
  if (outcome.kind === 'protocol') {
    return { ok: false, failure: { kind: 'protocol', retryable: false } }
  }
  const { status, headers, body } = outcome.response
  const requestId = extractRequestIdFromHeaders(headers)
  if (status === 304 || (status >= 200 && status < 300)) {
    return {
      ok: true,
      status,
      headers,
      data: body as T,
      ...(requestId === undefined ? {} : { requestId }),
    }
  }
  const error = parseSub2ApiError(outcome.response)
  const resolvedRequestId = requestId ?? error.requestId
  return {
    ok: false,
    failure: {
      kind: 'http',
      status,
      error,
      retryable: error.retryable,
      ...(resolvedRequestId === undefined ? {} : { requestId: resolvedRequestId }),
    },
  }
}

interface CredentialGeneration {
  readonly accountId: string | null
  accessToken: string | null
  refreshToken: string | null
  activeRefresh?: RefreshFlight
  lostToken?: string
}

interface RefreshFlight {
  readonly accessToken: string
  readonly promise: Promise<RefreshOutcome>
}

export const createAuthenticatedTransport = (
  deps: AuthenticatedTransportDeps,
): AuthenticatedTransport => {
  let generation: CredentialGeneration | undefined
  let subscribed = false
  let sessionEpoch: number | undefined
  let modelKeyVersion = 0

  const getGeneration = (): CredentialGeneration => {
    if (!subscribed) {
      // The session provider can be wired lazily after transport construction.
      deps.session.onSessionChanged((event) => {
        if (event.type === 'modelKeyChanged') {
          modelKeyVersion += 1
        }
        if (
          event.type === 'signedIn' || event.type === 'signedOut' || event.type === 'switched' ||
          (sessionEpoch !== undefined && event.epoch !== sessionEpoch)
        ) {
          generation = undefined
        } else if (event.type === 'refreshed' && generation?.accountId === event.accountId) {
          generation.accessToken = deps.session.getAccessToken()
          generation.refreshToken = deps.session.getRefreshToken()
        }
        sessionEpoch = event.epoch
      })
      subscribed = true
    }
    const accountId = deps.session.getAccountId()
    const accessToken = deps.session.getAccessToken()
    const refreshToken = deps.session.getRefreshToken()
    if (
      generation === undefined || generation.accountId !== accountId ||
      generation.accessToken !== accessToken || generation.refreshToken !== refreshToken
    ) {
      generation = { accountId, accessToken, refreshToken }
    }
    return generation
  }

  const notifySessionLost = (owner: CredentialGeneration, token: string): void => {
    if (getGeneration() === owner && owner.accessToken === token && owner.lostToken !== token) {
      owner.lostToken = token
      deps.onSessionLost()
    }
  }

  const getOrStartRefreshFlight = (owner: CredentialGeneration, token: string): RefreshFlight => {
    if (owner.activeRefresh?.accessToken === token) {
      return owner.activeRefresh
    }
    const flight: RefreshFlight = {
      accessToken: token,
      promise: deps.session.refreshOnce().then((outcome) => {
        // Recognize a refresh returned by providers that only expose updated getters.
        if (outcome.status === 'refreshed' && generation === owner &&
            deps.session.getAccountId() === owner.accountId &&
            deps.session.getAccessToken() === outcome.accessToken) {
          owner.accessToken = outcome.accessToken
          owner.refreshToken = deps.session.getRefreshToken()
        }
        return outcome
      }),
    }
    owner.activeRefresh = flight
    const clearFlight = (): void => {
      if (owner.activeRefresh === flight) {
        delete owner.activeRefresh
      }
    }
    flight.promise.then(clearFlight, clearFlight)
    return flight
  }

  const executeWithRetry = async (
    req: AuthRequestOptions,
    url: string,
    bearerToken: string | null,
    policy: RetryPolicy,
    credentialsAreCurrent: () => boolean,
    clientRequestId: string,
  ): Promise<HttpOutcome> => {
    const maxRetries = maxRetriesFor(policy)
    const timeoutMs = deps.timeouts[req.timeoutKind]
    const headers = buildHeaders(req.headers, bearerToken, clientRequestId)

    for (let attempt = 0; ; attempt += 1) {
      if (req.signal?.cancelled || !credentialsAreCurrent()) {
        return { kind: 'aborted' }
      }
      const outcome = await deps.http.requestJson({
        method: req.method,
        url,
        headers,
        body: req.body,
        timeoutMs,
        signal: req.signal,
      })

      if (attempt >= maxRetries || req.signal?.cancelled || !shouldRetryOutcome(policy, outcome)) {
        return outcome
      }

      if (deps.sleep) {
        await deps.sleep(100 * 2 ** attempt)
      }
    }
  }

  return {
    async requestJson<T = unknown>(req: AuthRequestOptions): Promise<TransportResult<T>> {
      if (hasForbiddenQueryKey(req.path, req.query)) {
        return {
          ok: false,
          failure: { kind: 'forbiddenQueryKey', retryable: false },
        }
      }

      if (req.signal?.cancelled) {
        return {
          ok: false,
          failure: { kind: 'aborted', retryable: false },
        }
      }

      const owner = req.auth === 'none' ? null : getGeneration()
      const keyVersion = modelKeyVersion
      const credentialsAreCurrent = (): boolean =>
        owner === null || (getGeneration() === owner &&
          (req.auth !== 'apiKey' || keyVersion === modelKeyVersion))
      let bearerToken: string | null = null
      if (req.auth === 'jwt') {
        const token = owner?.accessToken
        if (!token) {
          return {
            ok: false,
            failure: { kind: 'missingSession', retryable: false },
          }
        }
        bearerToken = token
      } else if (req.auth === 'apiKey') {
        const apiKey = await deps.session.getModelApiKey()
        if (!apiKey) {
          return {
            ok: false,
            failure: { kind: 'missingApiKey', retryable: false },
          }
        }
        bearerToken = apiKey
      }

      const clientRequestId =
        readHeaderCaseInsensitive(req.headers, 'x-client-request-id') ?? createClientRequestId()
      const url = buildRequestUrl(deps.baseUrl, req.path, req.query)
      const policy: RetryPolicy = req.retryPolicy ?? (req.method === 'GET' ? 'get' : 'none')
      const firstOutcome = await executeWithRetry(
        req,
        url,
        bearerToken,
        policy,
        credentialsAreCurrent,
        clientRequestId,
      )

      if (
        req.auth === 'jwt' &&
        owner !== null &&
        bearerToken !== null &&
        firstOutcome.kind === 'response' &&
        firstOutcome.response.status === 401 &&
        !REFRESH_EXCLUDED_PATHS.has(normalizePathOnly(req.path)) &&
        credentialsAreCurrent() &&
        !req.signal?.cancelled
      ) {
        const latestToken = owner.accessToken
        let refreshedToken: string
        if (latestToken && latestToken !== bearerToken) {
          refreshedToken = latestToken
        } else {
          const flight = getOrStartRefreshFlight(owner, bearerToken)
          const refreshOutcome = await flight.promise
          if (!credentialsAreCurrent()) {
            return outcomeToResult<T>(firstOutcome)
          }
          if (req.signal?.cancelled) {
            return outcomeToResult<T>({ kind: 'aborted' })
          }

          if (refreshOutcome.status === 'transient') {
            // 离线/瞬时网络故障绝不清空登录态
            return {
              ok: false,
              failure: { kind: 'network', retryable: true },
            }
          }

          if (refreshOutcome.status === 'rejected') {
            notifySessionLost(owner, bearerToken)
            return outcomeToResult<T>(firstOutcome)
          }

          refreshedToken = owner.accessToken ?? refreshOutcome.accessToken
        }

        const replayOutcome = await executeWithRetry(
          req,
          url,
          refreshedToken,
          'none',
          credentialsAreCurrent,
          clientRequestId,
        )
        if (!req.signal?.cancelled && replayOutcome.kind === 'response' && replayOutcome.response.status === 401) {
          notifySessionLost(owner, refreshedToken)
        }
        return outcomeToResult<T>(replayOutcome)
      }

      return outcomeToResult<T>(firstOutcome)
    },
  }
}
