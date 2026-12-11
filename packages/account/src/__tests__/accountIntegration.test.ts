import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createAuthenticatedTransport,
  createAccountsService,
  createSecureSessionStore,
  createSub2ApiAuthGateway,
  type AccountCachePort,
  type AuthSessionProvider,
  type ClockPort,
  type HttpClientPort,
  type HttpOutcome,
  type HttpRequest,
  type SecureKvPort,
  type SessionStorePort,
  type Sub2ApiAuthGateway,
  type AccountsService,
} from '../index.js'

const TEST_BASE_URL = 'https://sub2api.example.test'
const TEST_TIMEOUTS = { read: 10_000, write: 20_000, redeem: 30_000 } as const

const createInMemoryKv = (): {
  readonly kv: SecureKvPort
  readonly map: Map<string, string>
} => {
  const map = new Map<string, string>()
  return {
    map,
    kv: {
      get: async (key) => map.get(key) ?? null,
      set: async (key, value) => {
        map.set(key, value)
      },
      remove: async (key) => {
        map.delete(key)
      },
    },
  }
}

const createMockCache = (): {
  readonly cache: AccountCachePort
  readonly clearedAccounts: string[]
  clearAllCount: number
} => {
  const clearedAccounts: string[] = []
  const tracker = {
    clearedAccounts,
    clearAllCount: 0,
    cache: {
      clearAccount: async (accountId: string): Promise<number> => {
        clearedAccounts.push(accountId)
        return 1
      },
      clearAll: async (): Promise<number> => {
        tracker.clearAllCount += 1
        return 1
      },
    } satisfies AccountCachePort,
  }
  return tracker
}

const wireStack = (
  http: HttpClientPort,
  clock: ClockPort = { nowMs: () => 1_700_000_000_000 },
): {
  readonly service: AccountsService
  readonly gateway: Sub2ApiAuthGateway
  readonly kvMap: Map<string, string>
  readonly clearedAccounts: string[]
  readonly sessionLostPromises: Promise<unknown>[]
} => {
  const { kv, map: kvMap } = createInMemoryKv()
  const store = createSecureSessionStore(kv)
  const cacheTracker = createMockCache()
  const sessionLostPromises: Promise<unknown>[] = []

  let serviceRef: AccountsService | null = null

  const lateSessionProvider: AuthSessionProvider = {
    getAccountId: () => serviceRef?.sessionProvider.getAccountId() ?? null,
    getAccessToken: () => serviceRef?.sessionProvider.getAccessToken() ?? null,
    getRefreshToken: () => serviceRef?.sessionProvider.getRefreshToken() ?? null,
    getModelApiKey: async () => (serviceRef ? serviceRef.sessionProvider.getModelApiKey() : null),
    refreshOnce: async () =>
      serviceRef ? serviceRef.sessionProvider.refreshOnce() : { status: 'rejected' },
    onSessionChanged: (listener) =>
      serviceRef ? serviceRef.sessionProvider.onSessionChanged(listener) : () => undefined,
  }

  const transport = createAuthenticatedTransport({
    http,
    session: lateSessionProvider,
    baseUrl: TEST_BASE_URL,
    timeouts: TEST_TIMEOUTS,
    onSessionLost: () => {
      if (serviceRef) {
        sessionLostPromises.push(serviceRef.handleSessionLost())
      }
    },
  })

  const gateway = createSub2ApiAuthGateway({ transport, clock })
  const service = createAccountsService({
    gateway,
    store,
    cache: cacheTracker.cache,
  })
  serviceRef = service

  return {
    service,
    gateway,
    kvMap,
    clearedAccounts: cacheTracker.clearedAccounts,
    sessionLostPromises,
  }
}

const okEnvelope = (data: unknown): HttpOutcome => ({
  kind: 'response',
  response: {
    status: 200,
    headers: {},
    body: { code: 0, message: 'success', data },
  },
})

describe('Account integration suite (gateway + transport + store + service)', () => {
  it('S3: enforces zero cross-account leak on logout and subsequent login of another account', async () => {
    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          const body = req.body as { email: string }
          if (body.email === 'a@example.com') {
            return okEnvelope({
              access_token: 'jwt-a-1',
              refresh_token: 'ref-a-1',
              expires_in: 3600,
              user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
            })
          }
          return okEnvelope({
            access_token: 'jwt-b-1',
            refresh_token: 'ref-b-1',
            expires_in: 3600,
            user: { id: 'acct-b', email: 'b@example.com', username: 'Bob' },
          })
        }
        return { kind: 'network' }
      },
    }

    const { service, clearedAccounts } = wireStack(http)

    // Login A and bind model key
    const loginA = await service.login({ email: 'a@example.com', password: 'pw' })
    assert.equal(loginA.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), 'acct-a')
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-a-1')

    const keyRes = await service.setModelKey('sk-aaa')
    assert.equal(keyRes.ok, true)
    assert.equal(await service.sessionProvider.getModelApiKey(), 'sk-aaa')

    // Logout A -> P3 invariant: accountId, token, modelApiKey must all be null, cache cleared
    await service.logout()
    assert.equal(service.sessionProvider.getAccountId(), null)
    assert.equal(service.sessionProvider.getAccessToken(), null)
    assert.equal(await service.sessionProvider.getModelApiKey(), null)
    assert.deepEqual(clearedAccounts, ['acct-a'])

    // Login B -> must NOT see A's model key or token
    const loginB = await service.login({ email: 'b@example.com', password: 'pw' })
    assert.equal(loginB.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-b-1')
    assert.equal(await service.sessionProvider.getModelApiKey(), null)
  })

  it('Review Focus #3: discards stale refresh result when user switches account mid-flight', async () => {
    let resolveSlowRefresh: ((outcome: HttpOutcome) => void) | null = null

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          const body = req.body as { email: string }
          if (body.email === 'a@example.com') {
            return okEnvelope({
              access_token: 'jwt-a-initial',
              refresh_token: 'ref-a',
              expires_in: 3600,
              user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
            })
          }
          return okEnvelope({
            access_token: 'jwt-b-initial',
            refresh_token: 'ref-b',
            expires_in: 3600,
            user: { id: 'acct-b', email: 'b@example.com', username: 'Bob' },
          })
        }
        if (req.url.endsWith('/api/v1/auth/refresh')) {
          return new Promise<HttpOutcome>((resolve) => {
            resolveSlowRefresh = resolve
          })
        }
        return { kind: 'network' }
      },
    }

    const { service, kvMap } = wireStack(http)

    // Pre-seed both B and A so B is stored, then A is active
    await service.login({ email: 'b@example.com', password: 'pw' })
    await service.login({ email: 'a@example.com', password: 'pw' })
    assert.equal(service.sessionProvider.getAccountId(), 'acct-a')

    // Start slow refresh for A
    const refreshPromise = service.sessionProvider.refreshOnce()
    // Ensure refresh HTTP request has been dispatched
    await Promise.resolve()
    assert.ok(resolveSlowRefresh !== null, 'slow refresh should be in-flight')

    // Before A's refresh resolves, switch to B
    const switchRes = await service.switchAccount('acct-b')
    assert.equal(switchRes.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-b-initial')

    const kvSnapshotForB = kvMap.get('jingluo:acct:v1:session:acct-b')
    const kvSnapshotForA = kvMap.get('jingluo:acct:v1:session:acct-a')

    // Now resolve A's late refresh with a brand new token
    resolveSlowRefresh(
      okEnvelope({
        access_token: 'new-token-a',
        refresh_token: 'new-ref-a',
        expires_in: 3600,
      }),
    )

    const refreshOutcome = await refreshPromise
    assert.equal(refreshOutcome.status, 'transient')

    // B's identity, token, and KV store must be completely untouched, and A's late token must NOT be written
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-b-initial')
    assert.equal(kvMap.get('jingluo:acct:v1:session:acct-b'), kvSnapshotForB)
    assert.equal(kvMap.get('jingluo:acct:v1:session:acct-a'), kvSnapshotForA)
    assert.ok(!(kvMap.get('jingluo:acct:v1:session:acct-a') ?? '').includes('new-token-a'))
  })

  it('sends the refresh request body as exactly { refresh_token } (server requires snake_case)', async () => {
    const refreshBodies: unknown[] = []

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          return okEnvelope({
            access_token: 'jwt-login',
            refresh_token: 'ref-pascal-1',
            expires_in: 3600,
            user: { id: 'acct-jwt', email: 'jwt@example.com', username: 'Jwt' },
          })
        }
        if (req.url.endsWith('/api/v1/auth/refresh')) {
          refreshBodies.push(req.body)
          return okEnvelope({
            access_token: 'jwt-after-refresh',
            refresh_token: 'ref-pascal-2',
            expires_in: 3600,
          })
        }
        return { kind: 'network' }
      },
    }

    const { service, gateway } = wireStack(http)

    await service.login({ email: 'jwt@example.com', password: 'pw' })

    // 1) 服务层刷新（生产装配走这条：sessionProvider.refreshOnce → transport 单飞 → gateway.refresh）
    const outcome = await service.sessionProvider.refreshOnce()
    assert.equal(outcome.status, 'refreshed')
    assert.equal(refreshBodies.length, 1, 'refreshOnce 必须且只能发一次刷新请求')

    // 2) 网关直调（同一请求构造函数的另一入口）
    const gatewayRes = await gateway.refresh('ref-pascal-3')
    assert.equal(gatewayRes.kind, 'ok')
    assert.equal(refreshBodies.length, 2, 'gateway.refresh 必须发一次刷新请求')

    for (const [index, rawBody] of refreshBodies.entries()) {
      assert.ok(rawBody !== null && typeof rawBody === 'object', `第 ${index + 1} 次刷新请求体必须是对象`)
      const body = rawBody as Record<string, unknown>
      // 服务端 Go 结构体 `RefreshTokenRequest` 的字段名是 RefreshToken，但 json tag 是 `refresh_token`：
      // 只有 snake_case 能过 validator（实测 PascalCase 回 400 required），多余键也一律不许带。
      assert.deepEqual(
        Object.keys(body),
        ['refresh_token'],
        `第 ${index + 1} 次刷新请求体只允许一个键 refresh_token，实际 ${JSON.stringify(Object.keys(body))}`,
      )
      assert.equal('RefreshToken' in body, false, `第 ${index + 1} 次刷新请求体不得含 PascalCase RefreshToken`)
      assert.equal(typeof body.refresh_token, 'string')
    }

    assert.equal((refreshBodies[0] as Record<string, unknown>).refresh_token, 'ref-pascal-1')
    assert.equal((refreshBodies[1] as Record<string, unknown>).refresh_token, 'ref-pascal-3')
  })

  it('handles end-to-end 401 single-flight refresh + replay, and atomic onSessionLost when refresh returns 401', async () => {
    let refreshCount = 0
    let refreshShouldFail = false
    const refreshRequestBodies: unknown[] = []

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          return okEnvelope({
            access_token: 'jwt-expired',
            refresh_token: 'ref-valid',
            expires_in: 3600,
            user: { id: 'acct-1', email: 'u@example.com', username: 'User1' },
          })
        }
        if (req.url.endsWith('/api/v1/auth/refresh')) {
          refreshCount += 1
          refreshRequestBodies.push(req.body)
          await Promise.resolve()
          if (refreshShouldFail) {
            return {
              kind: 'response',
              response: {
                status: 401,
                headers: {},
                body: { code: 'TOKEN_REVOKED', message: 'refresh token revoked' },
              },
            }
          }
          return okEnvelope({
            access_token: 'jwt-fresh',
            refresh_token: 'ref-fresh',
            expires_in: 3600,
          })
        }
        if (req.url.endsWith('/api/v1/user/profile')) {
          if (req.headers?.Authorization === 'Bearer jwt-fresh' && !refreshShouldFail) {
            return okEnvelope({
              id: 'acct-1',
              email: 'u@example.com',
              username: 'User1',
              balance: 12.5,
            })
          }
          return {
            kind: 'response',
            response: {
              status: 401,
              headers: {},
              body: { code: 'TOKEN_EXPIRED', message: 'expired' },
            },
          }
        }
        return { kind: 'network' }
      },
    }

    const { service, gateway, clearedAccounts, sessionLostPromises } = wireStack(http)

    await service.login({ email: 'u@example.com', password: 'pw' })

    // Case 1: concurrent getProfile() calls hit 401 -> single refresh -> replay succeeds
    const [p1, p2] = await Promise.all([gateway.getProfile(), gateway.getProfile()])
    assert.equal(refreshCount, 1)
    // 单飞路径只发一次刷新，且这一次的请求体也必须是 snake_case `refresh_token`（否则真机 400，重放根本没机会发生）
    assert.equal(refreshRequestBodies.length, 1, 'concurrent 401s must trigger exactly 1 refresh request')
    const singleFlightBody = refreshRequestBodies[0] as Record<string, unknown>
    assert.deepEqual(Object.keys(singleFlightBody), ['refresh_token'])
    assert.equal(singleFlightBody.refresh_token, 'ref-valid')
    assert.equal('RefreshToken' in singleFlightBody, false)
    assert.equal(p1.kind, 'ok')
    assert.equal(p2.kind, 'ok')
    if (p1.kind === 'ok') {
      assert.equal(p1.value.balanceUsd, 12.5)
    }
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-fresh')

    // Case 2: refresh returns 401 -> onSessionLost triggers handleSessionLost() atomically
    refreshShouldFail = true
    const failedProfile = await gateway.getProfile()
    assert.equal(failedProfile.kind, 'failed')
    await Promise.all(sessionLostPromises)
    assert.equal(service.sessionProvider.getAccountId(), null)
    assert.equal(service.sessionProvider.getAccessToken(), null)
    assert.deepEqual(clearedAccounts, ['acct-1'])
  })

  it('enforces sub2api contract: public settings, null balance on missing field, unlimited quota=0, empty keys ok, no deviceId on register, 404 deleteKey ok, 2FA, revokeAllSessions', async () => {
    const requests: HttpRequest[] = []

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        requests.push(req)
        if (req.url.endsWith('/api/v1/settings/public')) {
          return okEnvelope({
            registration_enabled: true,
            email_verify_enabled: true,
            turnstile_enabled: false,
            site_name: 'Jingluo',
          })
        }
        if (req.url.endsWith('/api/v1/auth/register')) {
          return okEnvelope({
            access_token: 'jwt-reg',
            refresh_token: 'ref-reg',
            expires_in: 3600,
            user: { id: 'acct-new', email: 'new@example.com', username: 'Newbie' },
          })
        }
        if (req.url.endsWith('/api/v1/user/profile')) {
          return okEnvelope({
            id: 'acct-new',
            email: 'new@example.com',
            username: 'Newbie',
            // balance intentionally omitted
          })
        }
        if (req.url.includes('/api/v1/keys?search=empty')) {
          return okEnvelope({ items: [] })
        }
        if (req.url.endsWith('/api/v1/keys')) {
          return okEnvelope({
            items: [
              { id: 101, name: 'Unlimited Key', key: 'sk-123456', quota: 0, quota_used: 1.25, status: 'active' },
              { id: 102, name: 'Capped Key', key: 'sk-654321', quota: 50, quota_used: 10, status: 'active' },
            ],
          })
        }
        if (req.url.endsWith('/api/v1/keys/999') && req.method === 'DELETE') {
          return {
            kind: 'response',
            response: {
              status: 404,
              headers: {},
              body: { code: 404, message: 'Key not found' },
            },
          }
        }
        if (req.url.endsWith('/api/v1/auth/login')) {
          return okEnvelope({
            requires_2fa: true,
            temp_token: 'challenge-xyz',
          })
        }
        if (req.url.endsWith('/api/v1/auth/revoke-all-sessions')) {
          return okEnvelope({ revoked: true })
        }
        return { kind: 'network' }
      },
    }

    const { service, gateway, clearedAccounts } = wireStack(http)

    // 1. getPublicSettings hits GET /api/v1/settings/public
    const settingsRes = await gateway.getPublicSettings()
    assert.equal(settingsRes.kind, 'ok')
    if (settingsRes.kind === 'ok') {
      assert.equal(settingsRes.value.registrationEnabled, true)
      assert.equal(settingsRes.value.emailVerifyEnabled, true)
      assert.equal(settingsRes.value.turnstileEnabled, false)
      assert.equal(settingsRes.value.siteName, 'Jingluo')
    }
    assert.equal(requests[0]?.method, 'GET')
    assert.ok(requests[0]?.url.endsWith('/api/v1/settings/public'))

    // 2. login returning 2FA challenge
    const twoFaLogin = await gateway.login({ email: '2fa@example.com', password: 'pw' })
    assert.equal(twoFaLogin.kind, 'failed')
    if (twoFaLogin.kind === 'failed') {
      assert.equal(twoFaLogin.error.kind, 'invalidCredentials')
      assert.equal(twoFaLogin.error.i18nKey, 'consumeErrTwoFactorRequired')
      assert.equal(twoFaLogin.error.twoFactorRequired, true)
      assert.equal(twoFaLogin.error.challengeToken, 'challenge-xyz')
    }

    // 3. register sends NO deviceId / device_id field, and forwards verifyCode / verificationCode -> verify_code
    const regRes = await service.register({
      email: 'new@example.com',
      password: 'secret',
      displayName: 'Newbie',
      verificationCode: '123456',
    })
    assert.equal(regRes.ok, true)
    const regReq = requests.find((r) => r.url.endsWith('/api/v1/auth/register'))
    assert.ok(regReq)
    const regBody = regReq.body as Record<string, unknown>
    assert.equal('deviceId' in regBody, false)
    assert.equal('device_id' in regBody, false)
    assert.equal(regBody.verify_code, '123456')

    // 3b. mobile UI passes `verifyCode` (and optional `inviteCode`): must serialize to `verify_code` / `invitation_code`
    const regByVerifyCode = await gateway.register({
      email: 'ui@example.com',
      password: 'secret',
      verifyCode: ' 654321 ',
      inviteCode: ' INV-99 ',
    })
    assert.equal(regByVerifyCode.kind, 'ok')
    const uiRegReq = requests.filter((r) => r.url.endsWith('/api/v1/auth/register')).at(-1)
    assert.ok(uiRegReq)
    const uiRegBody = uiRegReq.body as Record<string, unknown>
    assert.equal(uiRegBody.verify_code, '654321')
    assert.equal(uiRegBody.invitation_code, 'INV-99')

    // 3c. blank verifyCode must NOT send empty verify_code
    const regBlankCode = await gateway.register({
      email: 'blank@example.com',
      password: 'secret',
      verifyCode: '   ',
    })
    assert.equal(regBlankCode.kind, 'ok')
    const blankRegReq = requests.filter((r) => r.url.endsWith('/api/v1/auth/register')).at(-1)
    assert.ok(blankRegReq)
    assert.equal('verify_code' in (blankRegReq.body as Record<string, unknown>), false)

    // 4. getProfile with omitted balance returns balanceUsd: null (NEVER 0)
    const profileRes = await gateway.getProfile()
    assert.equal(profileRes.kind, 'ok')
    if (profileRes.kind === 'ok') {
      assert.equal(profileRes.value.balanceUsd, null)
    }

    // 5. listKeys maps quota: 0 to { quotaUsd: 0, unlimited: true } and empty list [] as ok
    const keysRes = await gateway.listKeys()
    assert.equal(keysRes.kind, 'ok')
    if (keysRes.kind === 'ok') {
      assert.equal(keysRes.value.length, 2)
      assert.equal(keysRes.value[0]?.quotaUsd, 0)
      assert.equal(keysRes.value[0]?.unlimited, true)
      assert.equal(keysRes.value[1]?.quotaUsd, 50)
      assert.equal(keysRes.value[1]?.unlimited, false)
    }

    const emptyKeysRes = await gateway.listKeys({ search: 'empty' })
    assert.equal(emptyKeysRes.kind, 'ok')
    if (emptyKeysRes.kind === 'ok') {
      assert.deepEqual(emptyKeysRes.value, [])
    }

    // 6. deleteKey treats 404 as ok per §5
    const delRes = await gateway.deleteKey(999)
    assert.equal(delRes.kind, 'ok')

    // 7. revokeAllSessions calls gateway then atomically signs out locally
    const revokeRes = await service.revokeAllSessions()
    assert.equal(revokeRes.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), null)
    assert.equal(service.sessionProvider.getAccessToken(), null)
    assert.deepEqual(clearedAccounts, ['acct-new'])
  })

  it('guards revokeAllSessions against epoch drift when switching accounts mid-flight', async () => {
    let resolveRevoke: ((outcome: HttpOutcome) => void) | null = null

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          const body = req.body as { email: string }
          if (body.email === 'a@example.com') {
            return okEnvelope({
              access_token: 'jwt-a',
              refresh_token: 'ref-a',
              expires_in: 3600,
              user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
            })
          }
          return okEnvelope({
            access_token: 'jwt-b',
            refresh_token: 'ref-b',
            expires_in: 3600,
            user: { id: 'acct-b', email: 'b@example.com', username: 'Bob' },
          })
        }
        if (req.url.endsWith('/api/v1/auth/revoke-all-sessions')) {
          return new Promise<HttpOutcome>((resolve) => {
            resolveRevoke = resolve
          })
        }
        return { kind: 'network' }
      },
    }

    const { service } = wireStack(http)

    // Pre-seed B and A, with A active
    await service.login({ email: 'b@example.com', password: 'pw' })
    await service.login({ email: 'a@example.com', password: 'pw' })
    assert.equal(service.sessionProvider.getAccountId(), 'acct-a')

    // Start slow revokeAllSessions for A
    const revokePromise = service.revokeAllSessions()
    await Promise.resolve()
    assert.ok(resolveRevoke !== null, 'revokeAllSessions request should be in-flight')

    // Switch to B before A's revoke resolves
    const switchRes = await service.switchAccount('acct-b')
    assert.equal(switchRes.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')

    // Resolve A's revoke
    resolveRevoke(okEnvelope({ revoked: true }))
    const revokeRes = await revokePromise
    assert.equal(revokeRes.ok, false)
    if (!revokeRes.ok) {
      assert.equal(revokeRes.error.kind, 'staleResult')
    }

    // B must remain signed in and untouched
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')
    assert.equal(service.sessionProvider.getAccessToken(), 'jwt-b')
  })

  it('clears previous account cache when directly logging into another account without logout', async () => {
    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          const body = req.body as { email: string }
          if (body.email === 'a@example.com') {
            return okEnvelope({
              access_token: 'jwt-a',
              refresh_token: 'ref-a',
              expires_in: 3600,
              user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
            })
          }
          return okEnvelope({
            access_token: 'jwt-b',
            refresh_token: 'ref-b',
            expires_in: 3600,
            user: { id: 'acct-b', email: 'b@example.com', username: 'Bob' },
          })
        }
        return { kind: 'network' }
      },
    }

    const { service, clearedAccounts } = wireStack(http)

    const resA = await service.login({ email: 'a@example.com', password: 'pw' })
    assert.equal(resA.ok, true)
    assert.deepEqual(clearedAccounts, [])

    // Directly login B without calling logout()
    const resB = await service.login({ email: 'b@example.com', password: 'pw' })
    assert.equal(resB.ok, true)
    assert.equal(service.sessionProvider.getAccountId(), 'acct-b')
    assert.deepEqual(clearedAccounts, ['acct-a'])
  })

  it('S3 race: logout during in-flight refreshOnce writeSession leaves zero session residue on disk', async () => {
    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          return okEnvelope({
            access_token: 'jwt-a-1',
            refresh_token: 'ref-a-1',
            expires_in: 3600,
            user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
          })
        }
        if (req.url.endsWith('/api/v1/auth/refresh')) {
          return okEnvelope({
            access_token: 'jwt-a-2',
            refresh_token: 'ref-a-2',
            expires_in: 3600,
            user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
          })
        }
        return { kind: 'network' }
      },
    }

    const baseStore = createSecureSessionStore(createInMemoryKv().kv)
    let holdNextWrite = false
    let releaseWrite: (() => void) | null = null
    let writeEntered: (() => void) | null = null
    const writeEnteredPromise = new Promise<void>((resolve) => {
      writeEntered = resolve
    })

    const racingStore: SessionStorePort = {
      readSession: (id) => baseStore.readSession(id),
      dropSession: (id) => baseStore.dropSession(id),
      readModelKey: (id) => baseStore.readModelKey(id),
      writeModelKey: (id, key) => baseStore.writeModelKey(id, key),
      listAccountIds: () => baseStore.listAccountIds(),
      writeSession: async (session) => {
        if (holdNextWrite) {
          holdNextWrite = false
          writeEntered?.()
          await new Promise<void>((resolve) => {
            releaseWrite = resolve
          })
        }
        await baseStore.writeSession(session)
      },
    }

    const clearedAccounts: string[] = []
    let serviceRef: AccountsService | null = null
    const proxySession: AuthSessionProvider = {
      getAccountId: () => serviceRef?.sessionProvider.getAccountId() ?? null,
      getAccessToken: () => serviceRef?.sessionProvider.getAccessToken() ?? null,
      getRefreshToken: () => serviceRef?.sessionProvider.getRefreshToken() ?? null,
      getModelApiKey: async () => (serviceRef ? serviceRef.sessionProvider.getModelApiKey() : null),
      refreshOnce: async () => (serviceRef ? serviceRef.sessionProvider.refreshOnce() : { status: 'rejected' }),
      onSessionChanged: (listener) => (serviceRef ? serviceRef.sessionProvider.onSessionChanged(listener) : () => {}),
    }
    const transport = createAuthenticatedTransport({
      http,
      session: proxySession,
      baseUrl: 'https://consume.example.test',
      timeouts: { read: 1000, write: 2000, redeem: 3000 },
      onSessionLost: () => {
        void serviceRef?.handleSessionLost()
      },
    })
    const gateway = createSub2ApiAuthGateway({ transport, clock: { nowMs: () => 1_700_000_000_000 } })
    const service = createAccountsService({
      gateway,
      store: racingStore,
      cache: {
        clearAccount: async (id) => {
          clearedAccounts.push(id)
          return 1
        },
        clearAll: async () => 1,
      },
    })
    serviceRef = service

    assert.equal((await service.login({ email: 'a@example.com', password: 'pw' })).ok, true)

    // Hold writeSession during refreshOnce, then logout concurrently while writeSession is suspended
    holdNextWrite = true
    const refreshPromise = service.sessionProvider.refreshOnce()
    await writeEnteredPromise

    const logoutPromise = service.logout()
    releaseWrite?.()

    const [refreshOutcome] = await Promise.all([refreshPromise, logoutPromise])
    assert.equal(refreshOutcome.status, 'transient')
    assert.equal(service.sessionProvider.getAccountId(), null)
    assert.equal(await baseStore.readSession('acct-a'), null)
    assert.deepEqual(await baseStore.listAccountIds(), [])
    assert.equal((await service.restoreLastSession()).ok, false)
  })

  it('S3 race: logout during in-flight login or switchAccount writeSession leaves zero session residue on disk', async () => {
    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/auth/login')) {
          return okEnvelope({
            access_token: 'jwt-a-1',
            refresh_token: 'ref-a-1',
            expires_in: 3600,
            user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
          })
        }
        return { kind: 'network' }
      },
    }

    const baseStore = createSecureSessionStore(createInMemoryKv().kv)
    let holdWrite = true
    let releaseWrite: (() => void) | null = null
    let writeEntered: (() => void) | null = null
    let writeEnteredPromise = new Promise<void>((resolve) => {
      writeEntered = resolve
    })

    const racingStore: SessionStorePort = {
      readSession: (id) => baseStore.readSession(id),
      dropSession: (id) => baseStore.dropSession(id),
      readModelKey: (id) => baseStore.readModelKey(id),
      writeModelKey: (id, key) => baseStore.writeModelKey(id, key),
      listAccountIds: () => baseStore.listAccountIds(),
      writeSession: async (session) => {
        if (holdWrite) {
          holdWrite = false
          writeEntered?.()
          await new Promise<void>((resolve) => {
            releaseWrite = resolve
          })
        }
        await baseStore.writeSession(session)
      },
    }

    let serviceRef: AccountsService | null = null
    const proxySession: AuthSessionProvider = {
      getAccountId: () => serviceRef?.sessionProvider.getAccountId() ?? null,
      getAccessToken: () => serviceRef?.sessionProvider.getAccessToken() ?? null,
      getRefreshToken: () => serviceRef?.sessionProvider.getRefreshToken() ?? null,
      getModelApiKey: async () => (serviceRef ? serviceRef.sessionProvider.getModelApiKey() : null),
      refreshOnce: async () => (serviceRef ? serviceRef.sessionProvider.refreshOnce() : { status: 'rejected' }),
      onSessionChanged: (listener) => (serviceRef ? serviceRef.sessionProvider.onSessionChanged(listener) : () => {}),
    }
    const transport = createAuthenticatedTransport({
      http,
      session: proxySession,
      baseUrl: 'https://consume.example.test',
      timeouts: { read: 1000, write: 2000, redeem: 3000 },
      onSessionLost: () => {
        void serviceRef?.handleSessionLost()
      },
    })
    const gateway = createSub2ApiAuthGateway({ transport, clock: { nowMs: () => 1_700_000_000_000 } })
    const service = createAccountsService({
      gateway,
      store: racingStore,
      cache: { clearAccount: async () => 1, clearAll: async () => 1 },
    })
    serviceRef = service

    // Case 1: logout while login's writeSession is suspended
    const loginPromise = service.login({ email: 'a@example.com', password: 'pw' })
    await writeEnteredPromise
    const logout1 = service.logout()
    releaseWrite?.()
    const [loginRes] = await Promise.all([loginPromise, logout1])
    assert.equal(loginRes.ok, false)
    assert.equal(await baseStore.readSession('acct-a'), null)
    assert.deepEqual(await baseStore.listAccountIds(), [])

    // Case 2: logout while switchAccount's writeSession is suspended
    await baseStore.writeSession({
      identity: { accountId: 'acct-b', email: 'b@example.com', displayName: 'Bob' },
      token: { accessToken: 'jwt-b', refreshToken: 'ref-b', expiresAtMs: 1_700_003_600_000 },
    })
    holdWrite = true
    writeEnteredPromise = new Promise<void>((resolve) => {
      writeEntered = resolve
    })
    const switchPromise = service.switchAccount('acct-b')
    await writeEnteredPromise
    const logout2 = service.logout()
    releaseWrite?.()
    const [switchRes] = await Promise.all([switchPromise, logout2])
    assert.equal(switchRes.ok, false)
    assert.equal(await baseStore.readSession('acct-b'), null)
    assert.deepEqual(await baseStore.listAccountIds(), [])
  })
})
