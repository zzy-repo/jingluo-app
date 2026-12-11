import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAuthenticatedTransport, type AuthSessionProvider, type HttpClientPort, type HttpOutcome, type HttpRequest } from '@jingluo/account'
import { createConsumeGateway } from '../gateway/consumeGateway.js'
import { createPayGateway } from '../gateway/payGateway.js'
import { createPurchasesService } from '../purchases/service.js'
import type { BillingStoragePort } from '../ports.js'
import type { BillingAnomalyEvent, BalanceProjection, CompensationRecord, IdempotencyKind, IdempotencyRecord, OrderSnapshot } from '../types.js'
import { createWalletService } from '../wallet/service.js'

const makeMemoryStorage = (): BillingStoragePort => {
  const balances = new Map<string, BalanceProjection>()
  const orders = new Map<string, Map<string, OrderSnapshot>>()
  const idems = new Map<string, Map<string, IdempotencyRecord>>()
  const comps = new Map<string, CompensationRecord[]>()

  return {
    async readBalanceCache(accountId) {
      return balances.get(accountId) ?? null
    },
    async writeBalanceCache(accountId, projection) {
      balances.set(accountId, projection)
    },
    async listCachedOrders(accountId) {
      return [...(orders.get(accountId)?.values() ?? [])]
    },
    async upsertOrders(accountId, incoming) {
      let map = orders.get(accountId)
      if (!map) {
        map = new Map()
        orders.set(accountId, map)
      }
      for (const order of incoming) {
        map.set(order.orderId, order)
      }
    },
    async readIdempotency(accountId, idemKey) {
      return idems.get(accountId)?.get(idemKey) ?? null
    },
    async writeIdempotency(accountId, record) {
      let map = idems.get(accountId)
      if (!map) {
        map = new Map()
        idems.set(accountId, map)
      }
      map.set(record.idemKey, record)
    },
    async listIdempotencyByKind(accountId, kind: IdempotencyKind) {
      return [...(idems.get(accountId)?.values() ?? [])].filter((r) => r.kind === kind)
    },
    async listCompensations(accountId) {
      return comps.get(accountId) ?? []
    },
    async writeCompensation(accountId, record) {
      const list = comps.get(accountId) ?? []
      list.push(record)
      comps.set(accountId, list)
    },
    async clearAccountBillingCache(accountId) {
      balances.delete(accountId)
      orders.delete(accountId)
      idems.delete(accountId)
      comps.delete(accountId)
    },
  }
}

const makeSession = (): AuthSessionProvider => ({
  getAccountId: () => 'acc-billing-1',
  getAccessToken: () => 'jwt-billing-1',
  getRefreshToken: () => 'ref-billing-1',
  getModelApiKey: async () => 'sk-model-1',
  refreshOnce: async () => ({ status: 'rejected' }),
  onSessionChanged: () => () => undefined,
})

const readClientRequestId = (headers: Readonly<Record<string, string>> | undefined): string | null => {
  if (!headers) {
    return null
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'x-client-request-id') {
      const value = headers[key]
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
    }
  }
  return null
}

describe('billing X-Client-Request-Id and onBillingAnomaly hooks', () => {
  it('sends X-Client-Request-Id on wallet/usage/pay requests, propagates requestId, and reports corrupt balance/usage', async () => {
    const requests: HttpRequest[] = []
    const anomalies: BillingAnomalyEvent[] = []
    let balanceResponseBody: unknown = { code: 0, data: { balance: 'NaN' } }

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        requests.push(req)
        if (req.url.includes('/user/profile')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: { 'x-request-id': 'req-bal-corrupt' },
              body: balanceResponseBody,
            },
          }
        }
        if (req.url.includes('/api/v1/usage')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: { 'x-request-id': 'req-usage-corrupt' },
              body: {
                code: 0,
                data: {
                  items: [{ id: 'u1', model: 'm1', actual_cost: 'Infinity' }],
                },
              },
            },
          }
        }
        if (req.url.includes('/api/v1/redeem') && req.method === 'POST') {
          return {
            kind: 'response',
            response: {
              status: 409,
              headers: { 'x-request-id': 'req-redeem-used' },
              body: { code: 409, reason: 'REDEEM_CODE_USED', message: 'already used' },
            },
          }
        }
        if (req.url.includes('/pay-link')) {
          return {
            kind: 'response',
            response: {
              status: 503,
              headers: { 'x-client-request-id': 'req-pay-503' },
              body: {},
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: { 'x-request-id': 'req-generic-ok' },
            body: { code: 0, data: { items: [] } },
          },
        }
      },
    }

    const session = makeSession()
    const storage = makeMemoryStorage()
    const transport = createAuthenticatedTransport({
      http,
      session,
      baseUrl: 'https://consume.example.com',
      timeouts: { read: 5_000, write: 10_000, redeem: 20_000 },
      onSessionLost: () => undefined,
    })

    const onBillingAnomaly = (event: BillingAnomalyEvent): void => {
      anomalies.push(event)
      throw new Error('host anomaly sink failed')
    }

    const consumeGateway = createConsumeGateway({ transport, onBillingAnomaly })
    const wallet = createWalletService({
      gateway: consumeGateway,
      session,
      storage,
      clock: { nowMs: () => 1_700_000_000_000 },
      onBillingAnomaly,
    })

    const payGateway = createPayGateway({
      http,
      session,
      baseUrl: 'https://pay.example.com',
      timeouts: { read: 5_000, write: 10_000 },
    })

    const balRes = await wallet.refreshBalance()
    assert.equal(balRes.ok, true)
    if (balRes.ok) {
      assert.equal(balRes.data.amountUsd, null)
      assert.equal(balRes.requestId, 'req-bal-corrupt')
    }

    const usageRes = await wallet.listUsage()
    assert.equal(usageRes.ok, true)
    if (usageRes.ok) {
      assert.equal(usageRes.data[0]?.costUsd, null)
      assert.equal(usageRes.requestId, 'req-usage-corrupt')
    }

    const redeemRes = await wallet.redeemCard('SECRET-CARD-9999')
    assert.equal(redeemRes.ok, false)
    if (!redeemRes.ok) {
      assert.equal(redeemRes.error.kind, 'cardAlreadyUsed')
      assert.equal(redeemRes.error.i18nKey, 'consumeErrCardUsed')
      assert.equal(redeemRes.error.requestId, 'req-redeem-used')
    }

    const linkRes = await payGateway.fetchPayLink()
    assert.equal(linkRes.ok, false)
    if (!linkRes.ok) {
      assert.equal(linkRes.error.kind, 'server')
      assert.equal(linkRes.error.requestId, 'req-pay-503')
    }

    await wallet.listMyCardOrders()

    for (const req of requests) {
      assert.ok(readClientRequestId(req.headers) !== null, `missing X-Client-Request-Id for ${req.url}`)
    }

    assert.deepEqual(
      anomalies.map((a) => ({ kind: a.kind, requestId: a.requestId })),
      [
        { kind: 'balance_or_usage_corrupt', requestId: 'req-bal-corrupt' },
        { kind: 'balance_or_usage_corrupt', requestId: 'req-usage-corrupt' },
      ],
    )
    assert.equal(JSON.stringify(anomalies).includes('SECRET-CARD-9999'), false)
    wallet.dispose()
  })

  it('reports checkout_unverified, client_claim_rejected, and pending_redeem_stuck without secrets', async () => {
    const anomalies: BillingAnomalyEvent[] = []
    const session = makeSession()
    const storage = makeMemoryStorage()

    const http: HttpClientPort = {
      requestJson: async (req): Promise<HttpOutcome> => {
        if (req.url.includes('/api/v1/redeem/history')) {
          return {
            kind: 'response',
            response: {
              status: 503,
              headers: { 'x-request-id': 'req-hist-503' },
              body: {},
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: { 'x-request-id': 'req-orders-200' },
            body: {
              orders: [
                {
                  order_id: 'ord-illegal-1',
                  status: 'created',
                  amount_yuan: 10,
                },
              ],
            },
          },
        }
      },
    }

    const transport = createAuthenticatedTransport({
      http,
      session,
      baseUrl: 'https://consume.example.com',
      timeouts: { read: 5_000, write: 10_000, redeem: 20_000 },
      onSessionLost: () => undefined,
    })

    const consumeGateway = createConsumeGateway({ transport })
    const wallet = createWalletService({
      gateway: consumeGateway,
      session,
      storage,
      clock: { nowMs: () => 1_700_000_000_000 },
      onBillingAnomaly: (ev) => anomalies.push(ev),
    })

    await storage.writeIdempotency('acc-billing-1', {
      idemKey: 'redeem:h:deadbeef12345678',
      kind: 'redeem_local',
      status: 'pending',
      payload: { cardTail4: '••••7788', attemptStartedAtMs: 1_700_000_000_000 },
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    })

    await wallet.reconcilePendingRedeem('redeem:h:deadbeef12345678')

    const payGateway = createPayGateway({
      http,
      session,
      baseUrl: 'https://pay.example.com',
      timeouts: { read: 5_000, write: 10_000 },
    })
    const purchases = createPurchasesService({
      payGateway,
      session,
      storage,
      checkout: {
        openCheckout: async () => ({ opened: true }),
      },
      clock: { nowMs: () => 1_700_000_000_000 },
      onBalanceRefreshRequested: async () => undefined,
      onBillingAnomaly: (ev) => anomalies.push(ev),
    })

    await purchases.applyVerifiedCallback({
      callbackId: 'cb-1',
      orderId: 'ord-missing',
      paidAtMs: 1_700_000_001_000,
      paidYuan: 10,
      signatureVerified: false,
    })
    await purchases.applyVerifiedCallback({
      callbackId: 'cb-2',
      orderId: 'ord-missing',
      paidAtMs: 1_700_000_001_000,
      paidYuan: 10,
      signatureVerified: true,
    })

    assert.deepEqual(
      anomalies.map((a) => ({ kind: a.kind, orderId: a.orderId })),
      [
        { kind: 'pending_redeem_stuck', orderId: 'redeem:h:deadbeef12345678' },
        { kind: 'client_claim_rejected', orderId: 'ord-missing' },
        { kind: 'checkout_unverified', orderId: 'ord-missing' },
      ],
    )

    wallet.dispose()
    purchases.dispose()
  })
})
