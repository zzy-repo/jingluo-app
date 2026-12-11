import assert from 'node:assert/strict'
import test from 'node:test'
import type { AuthenticatedTransport } from '../ports.js'
import { createConsumeGateway } from '../gateway/consumeGateway.js'
import { parseV1UsagePayload } from '../wallet/pure/usageParser.js'

type Reply = Awaited<ReturnType<AuthenticatedTransport['requestJson']>>

const gatewayReplying = (reply: Reply) => {
  const calls: { path: string; auth: string; retryPolicy?: string }[] = []
  const transport: AuthenticatedTransport = {
    requestJson: (async (req: { path: string; auth: string; retryPolicy?: string }) => {
      calls.push({ path: req.path, auth: req.auth, retryPolicy: req.retryPolicy })
      return reply
    }) as AuthenticatedTransport['requestJson'],
  }
  return { gateway: createConsumeGateway({ transport }), calls }
}

const ok = (data: unknown): Reply => ({ ok: true, status: 200, headers: {}, data })

const httpFailure = (status: number, kind: 'auth' | 'rate_limit' | 'server' | 'unknown', reason: string | null): Reply =>
  ({
    ok: false,
    failure: {
      kind: 'http',
      status,
      retryable: false,
      error: {
        kind,
        code: reason ?? 'ERR',
        reason,
        httpStatus: status,
        i18nKey: 'consumeErrUnknown',
        retryable: false,
        retryAfterSec: null,
      },
    },
  }) as unknown as Reply

test('fetchKeyUsage: /v1/usage uses apiKey channel and parses all three shapes', async () => {
  const quota = gatewayReplying(ok({ mode: 'quota_limited', quota: { limit: '50', used: 1, remaining: 49 } }))
  const res = await quota.gateway.fetchKeyUsage()
  assert.deepEqual(quota.calls, [{ path: '/v1/usage', auth: 'apiKey', retryPolicy: 'get' }])
  assert.equal(res.ok && res.data.kind, 'quota_limited')

  const sub = await gatewayReplying(ok({ mode: 'unrestricted', subscription: { daily_usage_usd: 1.5 } })).gateway.fetchKeyUsage()
  assert.equal(sub.ok && sub.data.kind, 'subscription')

  const bal = await gatewayReplying(ok({ mode: 'unrestricted', balance: 3 })).gateway.fetchKeyUsage()
  assert.equal(bal.ok && bal.data.kind, 'balance')
})

test('fetchKeyUsage: empty / non-object / unrecognised / partial bodies become badResponse, never a fabricated 0 balance', async () => {
  for (const body of [null, undefined, '', 'oops', 42, [], {}, { mode: 'quota_limited' }, { mode: 'quota_limited', quota: { limit: 1, used: 'x', remaining: 0 } }, { code: 0, data: { balance: 5 } }]) {
    const res = await gatewayReplying(ok(body)).gateway.fetchKeyUsage()
    assert.equal(res.ok, false, JSON.stringify(body))
    if (!res.ok) {
      assert.equal(res.error.kind, 'badResponse')
    }
  }
})

test('fetchKeyUsage: error envelopes map to typed errors without leaking raw message, and 401/429/5xx are not retried by the gateway', async () => {
  const unauthorized = await gatewayReplying(httpFailure(401, 'auth', 'TOKEN_EXPIRED')).gateway.fetchKeyUsage()
  assert.ok(!unauthorized.ok && unauthorized.error.kind === 'unauthorized' && unauthorized.error.status === 401)

  const limited = await gatewayReplying(httpFailure(429, 'rate_limit', null)).gateway.fetchKeyUsage()
  assert.ok(!limited.ok && limited.error.kind === 'rateLimited')

  const server = await gatewayReplying(httpFailure(502, 'server', null)).gateway.fetchKeyUsage()
  assert.ok(!server.ok && server.error.kind === 'server')
  assert.equal(JSON.stringify(server).includes('message'), false)

  const net = await gatewayReplying({ ok: false, failure: { kind: 'network', retryable: true } } as Reply).gateway.fetchKeyUsage()
  assert.ok(!net.ok && net.error.kind === 'network')

  const noKey = await gatewayReplying({ ok: false, failure: { kind: 'missingApiKey', retryable: false } } as Reply).gateway.fetchKeyUsage()
  assert.deepEqual(noKey, { ok: true, data: { kind: 'no_model_key' } })
})

test('parseV1UsagePayload: mode is trimmed, subscription without daily usage keeps null (not 0), rate_limits fall back to []', () => {
  const sub = parseV1UsagePayload({ mode: ' unrestricted ', subscription: { plan: 'x' } })
  assert.deepEqual(sub, { kind: 'subscription', dailyUsageUsd: null, raw: { plan: 'x' } })
  const quota = parseV1UsagePayload({ mode: 'quota_limited', quota: { limit: 1, used: 0, remaining: 1 }, rate_limits: 'bad' })
  assert.deepEqual(quota && quota.kind === 'quota_limited' && quota.rateLimits, [])
  assert.equal(parseV1UsagePayload({ mode: 'quota_limited', quota: { limit: Infinity, used: 0, remaining: 1 } }), null)
  assert.equal(parseV1UsagePayload({ mode: 'unknown_mode' }), null)
})

test('fetchUsageList: wrapped list shapes extracted; business error code, missing list and non-record items are handled', async () => {
  const wrapped = await gatewayReplying(ok({ code: 0, data: { items: [{ id: 1 }, 'junk', null, { id: 2 }] } })).gateway.fetchUsageList()
  assert.deepEqual(wrapped.ok && wrapped.data.length, 2)
  // 现状：顶层裸数组不是合法信封（unwrapPanelData 只接受对象）→ badResponse，而非静默当作空列表
  const bare = await gatewayReplying(ok([{ id: 1 }])).gateway.fetchUsageList()
  assert.ok(!bare.ok && bare.error.kind === 'badResponse')
  for (const body of [{ code: 500, message: 'x' }, { data: {} }, 'nope', null]) {
    const res = await gatewayReplying(ok(body)).gateway.fetchUsageList()
    assert.ok(!res.ok && res.error.kind === 'badResponse', JSON.stringify(body))
  }
})
