import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSub2ApiAuthGateway } from '../gateway/sub2apiAuthGateway.js'
import type { AuthSessionProvider, HttpClientPort, HttpOutcome, HttpRequest } from '../ports.js'
import { createAuthenticatedTransport } from '../transport/authTransport.js'

const TEST_BASE_URL = 'https://sub2api.example.com'
const TEST_TIMEOUTS = { read: 5_000, write: 10_000, redeem: 20_000 }

const createSession = (): AuthSessionProvider => ({
  getAccountId: () => 'acc-trace-1',
  getAccessToken: () => 'jwt-trace-1',
  getRefreshToken: () => 'ref-trace-1',
  getModelApiKey: async () => null,
  refreshOnce: async () => ({ status: 'rejected' }),
  onSessionChanged: () => () => undefined,
})

const hasClientRequestId = (headers: Readonly<Record<string, string>> | undefined): string | null => {
  if (!headers) {
    return null
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'x-client-request-id') {
      const val = headers[key]
      return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
    }
  }
  return null
}

describe('account X-Client-Request-Id tracing and public settings ETag cache', () => {
  it('attaches X-Client-Request-Id on every auth gateway request and propagates response requestId onto results and AccountErrorBody', async () => {
    const seenRequests: HttpRequest[] = []
    let counter = 0

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        seenRequests.push(req)
        counter += 1
        if (req.url.endsWith('/api/v1/auth/login')) {
          return {
            kind: 'response',
            response: {
              status: 502,
              headers: { 'X-Request-Id': 'srv-login-502' },
              body: { code: 502, message: 'upstream gateway down' },
            },
          }
        }
        if (req.url.endsWith('/api/v1/auth/register')) {
          return {
            kind: 'response',
            response: {
              status: 400,
              headers: { 'x-client-request-id': 'cli-echo-reg-400' },
              body: { message: 'unmapped 400' },
            },
          }
        }
        if (req.url.endsWith('/api/v1/auth/login/2fa')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: { 'x-request-id': 'srv-2fa-ok' },
              body: {
                code: 0,
                data: {
                  access_token: 'tok-2fa',
                  refresh_token: 'ref-2fa',
                  expires_in: 3600,
                  user: { id: 'u1', email: 'test@example.com' },
                },
              },
            },
          }
        }
        if (req.url.endsWith('/api/v1/user/profile')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: { 'x-request-id': 'srv-profile-ok' },
              body: {
                code: 0,
                data: { id: 'u1', email: 'test@example.com', balance: 12.5 },
              },
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: { 'x-request-id': `srv-ok-${String(counter)}` },
            body: { code: 0, data: {} },
          },
        }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session: createSession(),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
    })
    const gateway = createSub2ApiAuthGateway({
      transport,
      clock: { nowMs: () => 1_700_000_000_000 },
    })

    const loginRes = await gateway.login({ email: 'test@example.com', password: 'Example123!' })
    assert.equal(loginRes.kind, 'failed')
    if (loginRes.kind === 'failed') {
      assert.equal(loginRes.error.kind, 'server')
      assert.equal(loginRes.error.i18nKey, 'consumeErrServerUnavailable')
      assert.equal(loginRes.error.requestId, 'srv-login-502')
    }

    const regRes = await gateway.register({ email: 'test@example.com', password: 'Example123!' })
    assert.equal(regRes.kind, 'failed')
    if (regRes.kind === 'failed') {
      assert.equal(regRes.error.kind, 'badResponse')
      assert.equal(regRes.error.i18nKey, 'consumeErrBadRequest')
      assert.equal(regRes.error.requestId, 'cli-echo-reg-400')
    }

    const twoFaRes = await gateway.loginTwoFactor({ challengeToken: 'ch-1', code: '123456' })
    assert.equal(twoFaRes.kind, 'ok')
    if (twoFaRes.kind === 'ok') {
      assert.equal(twoFaRes.requestId, 'srv-2fa-ok')
    }

    await gateway.sendVerifyCode('test@example.com')
    await gateway.resetPassword({
      email: 'test@example.com',
      code: '123456',
      newPassword: 'Example123!',
    })
    const profileRes = await gateway.getProfile()
    assert.equal(profileRes.kind, 'ok')
    if (profileRes.kind === 'ok') {
      assert.equal(profileRes.requestId, 'srv-profile-ok')
    }
    await gateway.getPublicSettings()

    assert.equal(seenRequests.length, 7)
    const ids = new Set<string>()
    for (const req of seenRequests) {
      const id = hasClientRequestId(req.headers)
      assert.ok(id !== null, `missing X-Client-Request-Id on ${req.method} ${req.url}`)
      ids.add(id)
    }
    assert.equal(ids.size, 7, 'each request must generate a distinct X-Client-Request-Id')
  })

  it('caches GET /api/v1/settings/public with ETag, sends If-None-Match, and returns cached value on 304', async () => {
    const requests: HttpRequest[] = []
    let callIndex = 0

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        requests.push(req)
        callIndex += 1
        if (callIndex === 1) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: { ETag: '"cfg-v1"', 'x-request-id': 'req-cfg-1' },
              body: {
                code: 0,
                data: {
                  registration_enabled: true,
                  email_verify_enabled: true,
                  turnstile_enabled: false,
                  site_name: 'Jingluo',
                },
              },
            },
          }
        }
        if (callIndex === 2) {
          return {
            kind: 'response',
            response: {
              status: 304,
              headers: { ETag: '"cfg-v1"', 'x-request-id': 'req-cfg-2' },
              body: null,
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: { ETag: '"cfg-v2"', 'x-request-id': 'req-cfg-3' },
            body: {
              code: 0,
              data: {
                registration_enabled: false,
                email_verify_enabled: false,
                turnstile_enabled: true,
                turnstile_site_key: 'site-key-2',
              },
            },
          },
        }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session: createSession(),
      baseUrl: TEST_BASE_URL,
      timeouts: TEST_TIMEOUTS,
      onSessionLost: () => undefined,
    })
    const gateway = createSub2ApiAuthGateway({
      transport,
      clock: { nowMs: () => 1_700_000_000_000 },
    })

    const first = await gateway.getPublicSettings()
    assert.equal(first.kind, 'ok')
    if (first.kind === 'ok') {
      assert.equal(first.value.registrationEnabled, true)
      assert.equal(first.value.emailVerifyEnabled, true)
      assert.equal(first.value.siteName, 'Jingluo')
      assert.equal(first.requestId, 'req-cfg-1')
    }
    assert.equal(requests[0]?.headers?.['If-None-Match'], undefined)

    const second = await gateway.getPublicSettings()
    assert.equal(second.kind, 'ok')
    if (second.kind === 'ok') {
      assert.equal(second.value.registrationEnabled, true)
      assert.equal(second.value.emailVerifyEnabled, true)
      assert.equal(second.value.siteName, 'Jingluo')
      assert.equal(second.requestId, 'req-cfg-2')
    }
    assert.equal(requests[1]?.headers?.['If-None-Match'], '"cfg-v1"')

    const third = await gateway.getPublicSettings()
    assert.equal(third.kind, 'ok')
    if (third.kind === 'ok') {
      assert.equal(third.value.registrationEnabled, false)
      assert.equal(third.value.turnstileEnabled, true)
      assert.equal(third.value.turnstileSiteKey, 'site-key-2')
      assert.equal(third.requestId, 'req-cfg-3')
    }
    assert.equal(requests[2]?.headers?.['If-None-Match'], '"cfg-v1"')
  })
})
