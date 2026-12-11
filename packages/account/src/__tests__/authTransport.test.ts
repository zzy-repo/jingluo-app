import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createAuthenticatedTransport } from '../transport/authTransport.js'
import {
  createCancelScope,
  type AuthSessionProvider,
  type HttpClientPort,
  type HttpOutcome,
  type HttpRequest,
} from '../ports.js'
import type { RefreshOutcome } from '../types.js'

const TEST_BASE_URL = 'https://sub2api.example.test'
const TEST_TIMEOUTS = { read: 10_000, write: 20_000, redeem: 30_000 } as const

const createMockSession = (overrides: Partial<AuthSessionProvider> = {}): AuthSessionProvider => ({
  getAccountId: () => 'acct-1',
  getAccessToken: () => 'jwt-initial',
  getRefreshToken: () => 'refresh-1',
  getModelApiKey: async () => 'sk-model-123',
  refreshOnce: async (): Promise<RefreshOutcome> => ({
    status: 'refreshed',
    accessToken: 'jwt-refreshed',
  }),
  onSessionChanged: () => () => undefined,
  ...overrides,
})

const jwtRequest = {
  method: 'GET', path: '/api/v1/user/profile', auth: 'jwt', timeoutKind: 'read',
} as const

const response = (status: number): HttpOutcome => ({
  kind: 'response', response: { status, headers: {}, body: {} },
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => { resolve = finish })
  return { promise, resolve }
}

describe('createAuthenticatedTransport', () => {
  it('keeps requests scoped across same-account reauthentication, even with reused credentials', async () => {
    let pending = deferred<HttpOutcome>()
    let notify: Parameters<AuthSessionProvider['onSessionChanged']>[0] = () => undefined
    let token = 'jwt-initial'
    let calls = 0
    let refreshCalls = 0
    const transport = createAuthenticatedTransport({
      http: { requestJson: async () => { calls += 1; return calls === 1 ? pending.promise : response(200) } },
      session: createMockSession({
        getAccessToken: () => token,
        onSessionChanged: (listener) => { notify = listener; return () => undefined },
        refreshOnce: async () => { refreshCalls += 1; return { status: 'rejected' } },
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => assert.fail('stale 401 invalidated the current session'),
    })
    for (const nextToken of ['jwt-initial', 'jwt-relogin']) {
      calls = 0
      pending = deferred<HttpOutcome>()
      const request = transport.requestJson(jwtRequest)
      token = nextToken
      notify({ type: 'signedIn', epoch: calls, accountId: 'acct-1' })
      pending.resolve(response(401))
      assert.equal((await request).ok, false)
      assert.equal(calls, 1)
      assert.equal(refreshCalls, 0)
    }
  })

  it('scopes concurrent refresh work and replay completion to the owning session', async () => {
    let account = 'acct-1'
    let token = 'jwt-1'
    const oldRefreshStarted = deferred<undefined>()
    const oldRefresh = deferred<RefreshOutcome>()
    const replayStarted = deferred<undefined>()
    const replay = deferred<HttpOutcome>()
    const refreshOwners: string[] = []
    const transport = createAuthenticatedTransport({
      http: {
        requestJson: async ({ headers }) => {
          if (headers?.Authorization === 'Bearer jwt-2-fresh') {
            replayStarted.resolve(undefined)
            return replay.promise
          }
          return response(401)
        },
      },
      session: createMockSession({
        getAccountId: () => account,
        getAccessToken: () => token,
        refreshOnce: async () => {
          refreshOwners.push(account)
          if (account === 'acct-1') {
            oldRefreshStarted.resolve(undefined)
            return oldRefresh.promise
          }
          token = 'jwt-2-fresh'
          return { status: 'refreshed', accessToken: token }
        },
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => assert.fail('stale authentication work invalidated the current session'),
    })
    const first = transport.requestJson(jwtRequest)
    await oldRefreshStarted.promise
    account = 'acct-2'
    token = 'jwt-2'
    const second = transport.requestJson(jwtRequest)
    await Promise.resolve()
    await Promise.resolve()
    oldRefresh.resolve({ status: 'rejected' })
    assert.equal((await first).ok, false)
    assert.deepEqual(refreshOwners, ['acct-1', 'acct-2'])
    await replayStarted.promise
    account = 'acct-3'
    token = 'jwt-3'
    replay.resolve(response(401))
    assert.equal((await second).ok, false)
  })

  it('returns a late first 401 without replaying under the new account', async () => {
    const pending = deferred<HttpOutcome>()
    let account = 'acct-1'
    let token = 'jwt-1'
    const sent: (string | undefined)[] = []
    const transport = createAuthenticatedTransport({
      http: {
        requestJson: async ({ headers }) => {
          sent.push(headers?.Authorization)
          return sent.length === 1 ? pending.promise : response(200)
        },
      },
      session: createMockSession({
        getAccountId: () => account,
        getAccessToken: () => token,
        refreshOnce: () => assert.fail('late 401 started a refresh'),
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => assert.fail('late 401 invalidated the current session'),
    })
    const request = transport.requestJson(jwtRequest)
    account = 'acct-2'
    token = 'jwt-2'
    pending.resolve(response(401))
    assert.equal((await request).ok, false)
    assert.deepEqual(sent, ['Bearer jwt-1'])
  })

  it('stops retry backoff when the account changes', async () => {
    let account = 'acct-1'
    let calls = 0
    const transport = createAuthenticatedTransport({
      http: { requestJson: async () => { calls += 1; return { kind: 'timeout' } } },
      session: createMockSession({ getAccountId: () => account }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      sleep: async () => { account = 'acct-2' },
      onSessionLost: () => assert.fail('retry invalidated the current session'),
    })
    assert.deepEqual(await transport.requestJson(jwtRequest), {
      ok: false, failure: { kind: 'aborted', retryable: false },
    })
    assert.equal(calls, 1)
  })
  it('deduplicates concurrent 401s via single-flight refreshOnce and replays all callers with new token', async () => {
    let currentToken = 'jwt-old'
    let refreshCalls = 0
    let sessionLostCalls = 0
    const requests: HttpRequest[] = []

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        requests.push(req)
        const auth = req.headers?.Authorization
        if (auth === 'Bearer jwt-old') {
          return {
            kind: 'response',
            response: {
              status: 401,
              headers: {},
              body: { code: 'TOKEN_EXPIRED', message: 'expired' },
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { ok: true, path: req.url },
          },
        }
      },
    }

    const session = createMockSession({
      getAccessToken: () => currentToken,
      refreshOnce: async () => {
        refreshCalls += 1
        // Yield microtask so all 3 concurrent 401s coalesce onto the same flight
        await Promise.resolve()
        currentToken = 'jwt-fresh'
        return { status: 'refreshed', accessToken: 'jwt-fresh' }
      },
    })

    const transport = createAuthenticatedTransport({
      http,
      session,
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => {
        sessionLostCalls += 1
      },
    })

    const results = await Promise.all([
      transport.requestJson({ method: 'GET', path: '/api/v1/user/profile', auth: 'jwt', timeoutKind: 'read' }),
      transport.requestJson({ method: 'GET', path: '/api/v1/keys', auth: 'jwt', timeoutKind: 'read' }),
      transport.requestJson({ method: 'GET', path: '/api/v1/usage/stats', auth: 'jwt', timeoutKind: 'read' }),
    ])

    assert.equal(refreshCalls, 1)
    assert.equal(sessionLostCalls, 0)
    assert.equal(requests.length, 6)
    for (const res of results) {
      assert.equal(res.ok, true)
    }
    const replayAuths = requests.slice(3).map((r) => r.headers?.Authorization)
    assert.deepEqual(replayAuths, ['Bearer jwt-fresh', 'Bearer jwt-fresh', 'Bearer jwt-fresh'])
  })

  it('fires onSessionLost exactly once across 3 concurrent 401s when refreshOnce is rejected', async () => {
    let refreshCalls = 0
    let sessionLostCalls = 0

    const http: HttpClientPort = {
      requestJson: async (): Promise<HttpOutcome> => ({
        kind: 'response',
        response: {
          status: 401,
          headers: {},
          body: { code: 'TOKEN_REVOKED', message: 'revoked' },
        },
      }),
    }

    const session = createMockSession({
      refreshOnce: async () => {
        refreshCalls += 1
        await Promise.resolve()
        return { status: 'rejected' }
      },
    })

    const transport = createAuthenticatedTransport({
      http,
      session,
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => {
        sessionLostCalls += 1
      },
    })

    const results = await Promise.all([
      transport.requestJson({ method: 'GET', path: '/api/v1/user/profile', auth: 'jwt', timeoutKind: 'read' }),
      transport.requestJson({ method: 'GET', path: '/api/v1/keys', auth: 'jwt', timeoutKind: 'read' }),
      transport.requestJson({ method: 'GET', path: '/api/v1/usage/stats', auth: 'jwt', timeoutKind: 'read' }),
    ])

    assert.equal(refreshCalls, 1)
    assert.equal(sessionLostCalls, 1)
    for (const res of results) {
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.failure.kind, 'http')
        if (res.failure.kind === 'http') {
          assert.equal(res.failure.status, 401)
          assert.equal(res.failure.error.i18nKey, 'consumeErrUnauthorized')
        }
      }
    }
  })

  it('does NOT fire onSessionLost on transient refresh failure and returns retryable network failure', async () => {
    let sessionLostCalls = 0

    const http: HttpClientPort = {
      requestJson: async (): Promise<HttpOutcome> => ({
        kind: 'response',
        response: {
          status: 401,
          headers: {},
          body: { code: 'TOKEN_EXPIRED' },
        },
      }),
    }

    const session = createMockSession({
      refreshOnce: async () => {
        await Promise.resolve()
        return { status: 'transient' }
      },
    })

    const transport = createAuthenticatedTransport({
      http,
      session,
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => {
        sessionLostCalls += 1
      },
    })

    const results = await Promise.all([
      transport.requestJson({ method: 'GET', path: '/api/v1/user/profile', auth: 'jwt', timeoutKind: 'read' }),
      transport.requestJson({ method: 'GET', path: '/api/v1/keys', auth: 'jwt', timeoutKind: 'read' }),
    ])

    assert.equal(sessionLostCalls, 0)
    for (const res of results) {
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.deepEqual(res.failure, { kind: 'network', retryable: true })
      }
    }
  })

  it('uses getModelApiKey for apiKey channel, returns missingApiKey with 0 HTTP calls when null, and never uses JWT', async () => {
    let httpCalls = 0
    let refreshCalls = 0
    let capturedAuth: string | undefined

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        httpCalls += 1
        capturedAuth = req.headers?.Authorization
        return {
          kind: 'response',
          response: { status: 401, headers: {}, body: { code: 'INVALID_API_KEY' } },
        }
      },
    }

    const missingTransport = createAuthenticatedTransport({
      http,
      session: createMockSession({
        getAccessToken: () => 'jwt-must-not-be-used',
        getModelApiKey: async () => null,
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
    })

    const missingRes = await missingTransport.requestJson({
      method: 'GET',
      path: '/v1/usage',
      auth: 'apiKey',
      timeoutKind: 'read',
    })
    assert.equal(httpCalls, 0)
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) {
      assert.equal(missingRes.failure.kind, 'missingApiKey')
    }

    const presentTransport = createAuthenticatedTransport({
      http,
      session: createMockSession({
        getAccessToken: () => 'jwt-must-not-be-used',
        getModelApiKey: async () => 'sk-real-key',
        refreshOnce: async () => {
          refreshCalls += 1
          return { status: 'refreshed', accessToken: 'jwt-new' }
        },
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
    })

    const presentRes = await presentTransport.requestJson({
      method: 'GET',
      path: '/v1/usage',
      auth: 'apiKey',
      timeoutKind: 'read',
    })
    assert.equal(httpCalls, 1)
    assert.equal(capturedAuth, 'Bearer sk-real-key')
    assert.equal(refreshCalls, 0)
    assert.equal(presentRes.ok, false)
  })

  it('rejects api_key or key query parameter fail-closed with 0 HTTP calls', async () => {
    let httpCalls = 0
    const http: HttpClientPort = {
      requestJson: async (): Promise<HttpOutcome> => {
        httpCalls += 1
        return { kind: 'response', response: { status: 200, headers: {}, body: {} } }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session: createMockSession(),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
    })

    const res1 = await transport.requestJson({
      method: 'GET',
      path: '/v1/usage',
      query: { api_key: 'sk-123' },
      auth: 'apiKey',
      timeoutKind: 'read',
    })
    const res2 = await transport.requestJson({
      method: 'GET',
      path: '/v1/usage',
      query: { Key: 'sk-456' },
      auth: 'apiKey',
      timeoutKind: 'read',
    })

    assert.equal(httpCalls, 0)
    assert.equal(res1.ok, false)
    assert.equal(res2.ok, false)
    if (!res1.ok) { assert.equal(res1.failure.kind, 'forbiddenQueryKey') }
    if (!res2.ok) { assert.equal(res2.failure.kind, 'forbiddenQueryKey') }
  })

  it('enforces retry policies: GET 3x on timeout/503, POST redeem 0x, authTransportOnly 1x network & 0x on 401', async () => {
    const sleepCalls: number[] = []
    let getAttempts = 0
    let redeemAttempts = 0
    let authNetAttempts = 0
    let auth401Attempts = 0

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.endsWith('/api/v1/settings/public')) {
          getAttempts += 1
          if (getAttempts === 1) { return { kind: 'timeout' } }
          if (getAttempts <= 3) {
            return { kind: 'response', response: { status: 503, headers: {}, body: {} } }
          }
          return { kind: 'response', response: { status: 200, headers: {}, body: { ok: true } } }
        }
        if (req.url.endsWith('/api/v1/redeem')) {
          redeemAttempts += 1
          return { kind: 'timeout' }
        }
        if (req.url.endsWith('/api/v1/auth/login')) {
          if (req.body === 'net') {
            authNetAttempts += 1
            return { kind: 'network' }
          }
          auth401Attempts += 1
          return {
            kind: 'response',
            response: { status: 401, headers: {}, body: { code: 'UNAUTHORIZED' } },
          }
        }
        return { kind: 'network' }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session: createMockSession(),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
      sleep: async (ms) => {
        sleepCalls.push(ms)
      },
    })

    // GET retries 3 times (4 total attempts) and succeeds on 4th
    const getRes = await transport.requestJson({
      method: 'GET',
      path: '/api/v1/settings/public',
      auth: 'none',
      timeoutKind: 'read',
    })
    assert.equal(getRes.ok, true)
    assert.equal(getAttempts, 4)
    assert.deepEqual(sleepCalls, [100, 200, 400])

    // POST /api/v1/redeem retries 0 times
    const redeemRes = await transport.requestJson({
      method: 'POST',
      path: '/api/v1/redeem',
      body: { code: 'CARD-1234' },
      auth: 'jwt',
      timeoutKind: 'redeem',
    })
    assert.equal(redeemRes.ok, false)
    assert.equal(redeemAttempts, 1)

    // authTransportOnly retries 1x on network error (2 total attempts)
    const authNetRes = await transport.requestJson({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: 'net',
      auth: 'none',
      timeoutKind: 'write',
      retryPolicy: 'authTransportOnly',
    })
    assert.equal(authNetRes.ok, false)
    assert.equal(authNetAttempts, 2)

    // authTransportOnly retries 0x on 401 (1 total attempt)
    const auth401Res = await transport.requestJson({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: '401',
      auth: 'none',
      timeoutKind: 'write',
      retryPolicy: 'authTransportOnly',
    })
    assert.equal(auth401Res.ok, false)
    assert.equal(auth401Attempts, 1)
  })

  it('forwards read/write/redeem timeouts verbatim and stops retrying when signal is cancelled', async () => {
    const seenTimeouts: number[] = []
    const cancelScope = createCancelScope()

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        seenTimeouts.push(req.timeoutMs)
        if (req.url.endsWith('/cancel-test')) {
          cancelScope.cancel()
          return { kind: 'network' }
        }
        return { kind: 'response', response: { status: 200, headers: {}, body: {} } }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session: createMockSession(),
      baseUrl: TEST_BASE_URL,
      timeouts: { read: 11_111, write: 22_222, redeem: 33_333 },
      onSessionLost: () => undefined,
    })

    await transport.requestJson({ method: 'GET', path: '/api/v1/settings/public', auth: 'none', timeoutKind: 'read' })
    await transport.requestJson({ method: 'POST', path: '/api/v1/keys', auth: 'jwt', timeoutKind: 'write' })
    await transport.requestJson({ method: 'POST', path: '/api/v1/redeem', auth: 'jwt', timeoutKind: 'redeem' })
    assert.deepEqual(seenTimeouts, [11_111, 22_222, 33_333])

    const cancelRes = await transport.requestJson({
      method: 'GET',
      path: '/cancel-test',
      auth: 'none',
      timeoutKind: 'read',
      signal: cancelScope,
    })
    assert.equal(cancelRes.ok, false)
    // Should NOT have retried after signal was cancelled during attempt 1
    assert.equal(seenTimeouts.length, 4)
  })

  it('returns missingSession with 0 HTTP calls when JWT is null, skips refresh on auth endpoints, and notifies onSessionLost once if replay still 401s', async () => {
    let httpCalls = 0
    let refreshCalls = 0
    let sessionLostCalls = 0

    const http: HttpClientPort = {
      requestJson: async (): Promise<HttpOutcome> => {
        httpCalls += 1
        return {
          kind: 'response',
          response: { status: 401, headers: {}, body: { code: 'UNAUTHORIZED' } },
        }
      },
    }

    const noJwtTransport = createAuthenticatedTransport({
      http,
      session: createMockSession({ getAccessToken: () => null }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => {
        sessionLostCalls += 1
      },
    })
    const missingRes = await noJwtTransport.requestJson({
      method: 'GET',
      path: '/api/v1/user/profile',
      auth: 'jwt',
      timeoutKind: 'read',
    })
    assert.equal(httpCalls, 0)
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) { assert.equal(missingRes.failure.kind, 'missingSession') }

    let currentToken = 'jwt-old'
    const replayFailTransport = createAuthenticatedTransport({
      http,
      session: createMockSession({
        getAccessToken: () => currentToken,
        refreshOnce: async () => {
          refreshCalls += 1
          await Promise.resolve()
          currentToken = 'jwt-still-bad'
          return { status: 'refreshed', accessToken: currentToken }
        },
      }),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => {
        sessionLostCalls += 1
      },
    })

    // Excluded auth path must NOT trigger refreshOnce on 401
    await replayFailTransport.requestJson({
      method: 'POST',
      path: '/api/v1/auth/login',
      auth: 'jwt',
      timeoutKind: 'write',
    })
    assert.equal(refreshCalls, 0)
    assert.equal(sessionLostCalls, 0)

    // 2 concurrent requests whose replay STILL returns 401 fire onSessionLost at most once
    const replayResults = await Promise.all([
      replayFailTransport.requestJson({ method: 'GET', path: '/api/v1/keys', auth: 'jwt', timeoutKind: 'read' }),
      replayFailTransport.requestJson({ method: 'GET', path: '/api/v1/user/profile', auth: 'jwt', timeoutKind: 'read' }),
    ])
    assert.equal(refreshCalls, 1)
    assert.equal(sessionLostCalls, 1)
    for (const r of replayResults) {
      assert.equal(r.ok, false)
    }
  })
})
