import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  AuthSessionProvider,
  HttpClientPort,
  HttpOutcome,
  HttpRequest,
  SessionChangeEvent,
} from '@jingluo/account'
import type { BillingStoragePort, CheckoutPort } from '../ports.js'
import type {
  BalanceProjection,
  CompensationRecord,
  IdempotencyKind,
  IdempotencyRecord,
  OrderSnapshot,
} from '../types.js'
import { FakeCheckoutPortForbiddenError } from '../security/redact.js'
import { createPayGateway } from '../gateway/payGateway.js'
import { createPurchasesService } from '../purchases/service.js'

interface FakeSessionController {
  readonly provider: AuthSessionProvider
  setAccount(accountId: string | null): void
  setModelApiKey(key: string | null): void
}

const createFakeSession = (
  initialAccountId: string | null = 'acc-A',
  initialModelKey: string | null = 'sk-model-A',
): FakeSessionController => {
  let accountId = initialAccountId
  let modelApiKey = initialModelKey
  let epoch = 1
  const listeners = new Set<(event: SessionChangeEvent) => void>()

  const emit = (event: SessionChangeEvent): void => {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }

  const provider: AuthSessionProvider = {
    getAccountId: () => accountId,
    getAccessToken: () => (accountId ? `jwt-${accountId}` : null),
    getRefreshToken: () => null,
    getModelApiKey: async () => modelApiKey,
    refreshOnce: async () => ({ status: 'rejected' }),
    onSessionChanged: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    provider,
    setAccount(nextAccountId) {
      const prev = accountId
      accountId = nextAccountId
      epoch += 1
      if (nextAccountId === null) {
        emit({ type: 'signedOut', epoch, accountId: null })
      } else if (prev !== null && prev !== nextAccountId) {
        emit({ type: 'switched', epoch, accountId: nextAccountId })
      } else {
        emit({ type: 'signedIn', epoch, accountId: nextAccountId })
      }
    },
    setModelApiKey(key) {
      modelApiKey = key
      emit({ type: 'modelKeyChanged', epoch, accountId })
    },
  }
}

const createPersistentMemoryStorage = (): BillingStoragePort & {
  readonly ordersByAccount: Map<string, Map<string, OrderSnapshot>>
  readonly idempotency: Map<string, IdempotencyRecord>
  readonly compensationsByAccount: Map<string, CompensationRecord[]>
} => {
  const balances = new Map<string, BalanceProjection>()
  const ordersByAccount = new Map<string, Map<string, OrderSnapshot>>()
  const idempotency = new Map<string, IdempotencyRecord>()
  const compensationsByAccount = new Map<string, CompensationRecord[]>()

  return {
    ordersByAccount,
    idempotency,
    compensationsByAccount,
    async readBalanceCache(accountId) {
      return balances.get(accountId) ?? null
    },
    async writeBalanceCache(accountId, projection) {
      balances.set(accountId, projection)
    },
    async listCachedOrders(accountId) {
      const map = ordersByAccount.get(accountId)
      return map ? [...map.values()] : []
    },
    async upsertOrders(accountId, incoming) {
      let map = ordersByAccount.get(accountId)
      if (!map) {
        map = new Map<string, OrderSnapshot>()
        ordersByAccount.set(accountId, map)
      }
      for (const order of incoming) {
        map.set(order.orderId, order)
      }
    },
    async readIdempotency(accountId, idemKey) {
      return idempotency.get(`${accountId}::${idemKey}`) ?? null
    },
    async writeIdempotency(accountId, record) {
      idempotency.set(`${accountId}::${record.idemKey}`, record)
    },
    async listIdempotencyByKind(accountId, kind: IdempotencyKind) {
      const out: IdempotencyRecord[] = []
      for (const [k, v] of idempotency.entries()) {
        if (k.startsWith(`${accountId}::`) && v.kind === kind) {
          out.push(v)
        }
      }
      return out
    },
    async listCompensations(accountId) {
      return [...(compensationsByAccount.get(accountId) ?? [])]
    },
    async writeCompensation(accountId, record) {
      const list = compensationsByAccount.get(accountId) ?? []
      list.push(record)
      compensationsByAccount.set(accountId, list)
    },
    async clearAccountBillingCache(accountId) {
      balances.delete(accountId)
      ordersByAccount.delete(accountId)
    },
  }
}

test('S1: rejects fake checkout port unless allowFakeCheckoutForTests is explicitly true', () => {
  const session = createFakeSession()
  const storage = createPersistentMemoryStorage()
  const http: HttpClientPort = {
    requestJson: async () => ({ kind: 'network' }),
  }
  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })
  const fakeCheckout: CheckoutPort = {
    isFake: true,
    openCheckout: async () => ({ opened: true }),
  }

  assert.throws(
    () =>
      createPurchasesService({
        payGateway,
        session: session.provider,
        storage,
        checkout: fakeCheckout,
        clock: { nowMs: () => 1_000 },
        onBalanceRefreshRequested: async () => undefined,
      }),
    FakeCheckoutPortForbiddenError,
  )

  const allowed = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout: fakeCheckout,
    clock: { nowMs: () => 1_000 },
    onBalanceRefreshRequested: async () => undefined,
    allowFakeCheckoutForTests: true,
  })
  allowed.dispose()
})

test('S5: persists orders, callback idempotency, and compensations across service restart', async () => {
  const session = createFakeSession('acc-A', 'sk-model-A')
  const storage = createPersistentMemoryStorage()
  const http: HttpClientPort = {
    requestJson: async (req) => {
      if (req.url.endsWith('/api/v1/payment/orders/my')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              orders: [
                {
                  order_id: 'ord-5001',
                  plan_id: 'plan-1',
                  status: 'paying',
                  amount_yuan: 50,
                  pay_url: 'https://pay.ecsafe.cn/o/5001',
                  created_at_ms: 10_000,
                  updated_at_ms: 10_000,
                },
              ],
              total: 1,
            },
          },
        }
      }
      return { kind: 'network' }
    },
  }
  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })
  const checkout: CheckoutPort = {
    openCheckout: async () => ({ opened: true }),
  }
  let balanceRefreshCount = 0
  let now = 20_000

  const service1 = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => now },
    onBalanceRefreshRequested: async () => {
      balanceRefreshCount += 1
    },
  })

  const refreshRes = await service1.refreshOrders()
  assert.equal(refreshRes.ok, true)
  assert.equal(service1.getOrders().length, 1)

  const cbOutcome = await service1.applyVerifiedCallback({
    callbackId: 'cb-999',
    orderId: 'ord-5001',
    paidAtMs: 25_000,
    paidYuan: 50,
    signatureVerified: true,
  })
  assert.equal(cbOutcome.applied, true)
  assert.equal(cbOutcome.reason, 'applied')
  assert.equal(cbOutcome.order?.status, 'paid')
  assert.equal(cbOutcome.balanceRefreshRequested, true)
  assert.equal(balanceRefreshCount, 1)

  now = 30_000
  const comp = await service1.recordCompensation('ord-5001', [
    { code: 'queryOrderAgain', note: 'retry status check' },
  ])
  assert.ok(comp !== null)
  assert.equal(service1.getCompensations().length, 1)

  // Simulate crash / restart: dispose old instance and construct fresh instance with same storage
  service1.dispose()

  const service2 = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => 40_000 },
    onBalanceRefreshRequested: async () => {
      balanceRefreshCount += 1
    },
  })
  await service2.hydrateFromStorage()

  assert.equal(service2.getOrders().length, 1)
  assert.equal(service2.getOrders()[0]?.orderId, 'ord-5001')
  assert.equal(service2.getOrders()[0]?.status, 'paid')
  assert.equal(service2.getCompensations().length, 1)
  assert.equal(service2.getCompensations()[0]?.orderId, 'ord-5001')

  // Replaying same callbackId after restart must be rejected as duplicate
  const replay = await service2.applyVerifiedCallback({
    callbackId: 'cb-999',
    orderId: 'ord-5001',
    paidAtMs: 25_000,
    paidYuan: 50,
    signatureVerified: true,
  })
  assert.equal(replay.applied, false)
  assert.equal(replay.reason, 'duplicate')
  assert.equal(replay.balanceRefreshRequested, false)
  assert.equal(balanceRefreshCount, 1)

  service2.dispose()
})

test('S7: startCheckout hits GET /api/pay-link with 0 auto-retries on error, opens HTTPS URL, and handleCheckoutReturn refreshes orders + balance with 0 redeem calls', async () => {
  const session = createFakeSession('acc-A', 'sk-model-A')
  const storage = createPersistentMemoryStorage()
  const requests: HttpRequest[] = []
  let failPayLink = true

  const http: HttpClientPort = {
    requestJson: async (req): Promise<HttpOutcome> => {
      requests.push(req)
      if (req.url.endsWith('/api/pay-link')) {
        if (failPayLink) {
          return { kind: 'timeout' }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { ok: true, url: 'https://shop.ecsafe.cn/pay/123', note: 'ready' },
          },
        }
      }
      if (req.url.endsWith('/api/v1/payment/orders/my')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { orders: [], total: 0 },
          },
        }
      }
      return { kind: 'network' }
    },
  }

  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })

  let openedUrl: string | null = null
  let savedOnReturn: (() => void) | null = null
  const checkout: CheckoutPort = {
    openCheckout: async (url, onReturn) => {
      openedUrl = url
      savedOnReturn = onReturn
      return { opened: true }
    },
  }

  let balanceRefreshes = 0
  const service = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => 5_000 },
    onBalanceRefreshRequested: async () => {
      balanceRefreshes += 1
    },
  })

  // First call times out -> must NOT auto-retry (exact 1 HTTP request)
  const failed = await service.startCheckout()
  assert.equal(failed.ok, false)
  assert.equal(failed.error.kind, 'timeout')
  assert.equal(requests.filter((r) => r.url.endsWith('/api/pay-link')).length, 1)

  // Second call succeeds and opens validated HTTPS URL
  failPayLink = false
  const okRes = await service.startCheckout()
  assert.equal(okRes.ok, true)
  assert.deepEqual(okRes.data, { opened: true, url: 'https://shop.ecsafe.cn/pay/123' })
  assert.equal(openedUrl, 'https://shop.ecsafe.cn/pay/123')
  assert.ok(savedOnReturn !== null)

  // Return from checkout refreshes orders + triggers balance refresh, with 0 calls to /api/v1/redeem
  await service.handleCheckoutReturn()
  assert.equal(balanceRefreshes, 1)
  assert.equal(requests.filter((r) => r.url.endsWith('/api/v1/payment/orders/my')).length, 1)
  assert.equal(
    requests.some((r) => r.url.includes('/redeem')),
    false,
  )

  service.dispose()
})

test('directCheckoutUrl opens validated HTTPS URL directly with 0 HTTP /pay-link requests and preserves return refresh', async () => {
  const session = createFakeSession('acc-direct', 'sk-model-direct')
  const storage = createPersistentMemoryStorage()
  const requests: HttpRequest[] = []

  const http: HttpClientPort = {
    requestJson: async (req): Promise<HttpOutcome> => {
      requests.push(req)
      if (req.url.endsWith('/api/v1/payment/orders/my')) {
        return {
          kind: 'response',
          response: { status: 200, headers: {}, body: { orders: [], total: 0 } },
        }
      }
      return { kind: 'network' }
    },
  }

  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })

  const openedUrls: string[] = []
  let savedOnReturn: (() => void) | null = null
  const checkout: CheckoutPort = {
    openCheckout: async (url, onReturn) => {
      openedUrls.push(url)
      savedOnReturn = onReturn
      return { opened: true }
    },
  }

  let balanceRefreshes = 0
  const service = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => 5_000 },
    directCheckoutUrl: 'https://shop.ecsafe.cn/shop/DEMO',
    onBalanceRefreshRequested: async () => {
      balanceRefreshes += 1
    },
  })

  const okRes = await service.startCheckout()
  assert.equal(okRes.ok, true)
  assert.deepEqual(okRes.data, { opened: true, url: 'https://shop.ecsafe.cn/shop/DEMO' })
  assert.deepEqual(openedUrls, ['https://shop.ecsafe.cn/shop/DEMO'])
  assert.equal(requests.filter((r) => r.url.includes('pay-link')).length, 0)
  assert.ok(savedOnReturn !== null)

  await service.handleCheckoutReturn()
  assert.equal(balanceRefreshes, 1)
  assert.equal(requests.filter((r) => r.url.endsWith('/api/v1/payment/orders/my')).length, 1)
  service.dispose()

  const invalidService = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => 5_000 },
    directCheckoutUrl: 'http://shop.ecsafe.cn/insecure',
    onBalanceRefreshRequested: async () => undefined,
  })
  const invalidRes = await invalidService.startCheckout()
  assert.deepEqual(invalidRes, { ok: true, data: { opened: false, reason: 'invalidUrl' } })
  assert.equal(openedUrls.length, 1)
  invalidService.dispose()
})

test('Review Focus #3 & #5: account switch mid-flight discards stale orders, and null model key returns no_model_key with 0 HTTP calls', async () => {
  const session = createFakeSession('acc-A', null)
  const storage = createPersistentMemoryStorage()
  const requests: HttpRequest[] = []

  let resolveOrders: ((outcome: HttpOutcome) => void) | null = null
  const http: HttpClientPort = {
    requestJson: async (req): Promise<HttpOutcome> => {
      requests.push(req)
      return new Promise<HttpOutcome>((resolve) => {
        resolveOrders = resolve
      })
    },
  }

  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })

  // Null model key -> 0 HTTP calls
  const noKeyOrders = await payGateway.listOrders()
  assert.deepEqual(noKeyOrders, { ok: true, data: { kind: 'no_model_key' } })
  const noKeyTrail = await payGateway.fetchCardTrail('CARD-1234')
  assert.deepEqual(noKeyTrail, { ok: true, data: { kind: 'no_model_key' } })
  assert.equal(requests.length, 0)

  // Now set model key and start refreshOrders for acc-A, then switch to acc-B mid-flight
  session.setModelApiKey('sk-model-A')
  const service = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout: { openCheckout: async () => ({ opened: true }) },
    clock: { nowMs: () => 9_000 },
    onBalanceRefreshRequested: async () => undefined,
  })

  const inflight = service.refreshOrders()
  // Allow microtasks to reach http.requestJson
  await Promise.resolve()
  await Promise.resolve()

  session.setAccount('acc-B')
  if (resolveOrders === null) {
    throw new Error('expected resolveOrders to be captured')
  }
  resolveOrders({
    kind: 'response',
    response: {
      status: 200,
      headers: {},
      body: {
        orders: [
          {
            order_id: 'ord-A-only',
            plan_id: 'p1',
            status: 'paid',
            amount_yuan: 20,
            pay_url: null,
            created_at_ms: 1_000,
            updated_at_ms: 2_000,
          },
        ],
      },
    },
  })

  const result = await inflight
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'cancelled')
  assert.deepEqual(service.getOrders(), [])
  assert.equal(storage.ordersByAccount.has('acc-A'), false)
  assert.equal(storage.ordersByAccount.has('acc-B'), false)

  service.dispose()
})

test('stale session guard: logout before external checkout onReturn fires skips refreshOrders and onBalanceRefreshRequested', async () => {
  const session = createFakeSession('acc-A', 'sk-model-A')
  const storage = createPersistentMemoryStorage()
  const requests: HttpRequest[] = []

  const http: HttpClientPort = {
    requestJson: async (req): Promise<HttpOutcome> => {
      requests.push(req)
      if (req.url.endsWith('/api/pay-link')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { ok: true, url: 'https://shop.ecsafe.cn/pay/999', note: 'ready' },
          },
        }
      }
      return {
        kind: 'response',
        response: {
          status: 200,
          headers: {},
          body: { orders: [], total: 0 },
        },
      }
    },
  }

  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })

  let capturedOnReturn: (() => void) | null = null
  const checkout: CheckoutPort = {
    openCheckout: async (_url, onReturn) => {
      capturedOnReturn = onReturn
      return { opened: true }
    },
  }

  let balanceRefreshes = 0
  const service = createPurchasesService({
    payGateway,
    session: session.provider,
    storage,
    checkout,
    clock: { nowMs: () => 12_000 },
    onBalanceRefreshRequested: async () => {
      balanceRefreshes += 1
    },
  })

  const startRes = await service.startCheckout()
  assert.equal(startRes.ok, true)
  assert.ok(capturedOnReturn !== null)

  // User logs out before returning from external checkout page
  session.setAccount(null)
  if (capturedOnReturn === null) {
    throw new Error('expected capturedOnReturn to be captured')
  }
  capturedOnReturn()
  // Flush microtasks in case any async work was scheduled
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(balanceRefreshes, 0)
  assert.equal(requests.filter((r) => r.url.endsWith('/api/v1/payment/orders/my')).length, 0)

  // Also direct handleCheckoutReturn() when signed out must skip onBalanceRefreshRequested
  await service.handleCheckoutReturn()
  assert.equal(balanceRefreshes, 0)

  service.dispose()
})

test('S5 race: concurrent duplicate applyVerifiedCallback with same callbackId applies once and deduplicates the second', async () => {
  const session = createFakeSession('acct-a', 'sk-a')
  const storage = createPersistentMemoryStorage()

  await storage.upsertOrders('acct-a', [
    {
      orderId: 'ord-concurrent-1',
      planId: 'plan-1',
      status: 'paying',
      amountYuan: 30,
      payUrl: 'https://pay.example.test/checkout/1',
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
      revision: 1,
    },
  ])

  let upsertCalls = 0
  let releaseRead!: () => void
  const readHold = new Promise<void>((resolve) => {
    releaseRead = resolve
  })
  let readCount = 0

  const racingStorage: BillingStoragePort = {
    ...storage,
    readIdempotency: async (accountId, idemKey) => {
      readCount += 1
      if (readCount === 1) {
        await readHold
      }
      return storage.readIdempotency(accountId, idemKey)
    },
    upsertOrders: async (accountId, orders) => {
      upsertCalls += 1
      await storage.upsertOrders(accountId, orders)
    },
  }

  let balanceRefreshes = 0
  const http: HttpClientPort = {
    requestJson: async (): Promise<HttpOutcome> => ({ kind: 'network' }),
  }
  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://pay.example.test',
    timeouts: { read: 10_000, write: 20_000 },
  })
  const checkout: CheckoutPort = {
    openCheckout: async () => ({ opened: true }),
  }

  const service = createPurchasesService({
    payGateway,
    session: session.provider,
    storage: racingStorage,
    checkout,
    clock: { nowMs: () => 5_000 },
    onBalanceRefreshRequested: async () => {
      balanceRefreshes += 1
    },
  })

  await service.hydrateFromStorage()

  const callback = {
    callbackId: 'cb-dup-concurrent',
    orderId: 'ord-concurrent-1',
    paidAtMs: 5_000,
    paidYuan: 30,
    signatureVerified: true,
  }

  // Fire two identical callbacks concurrently before readIdempotency finishes
  const p1 = service.applyVerifiedCallback(callback)
  const p2 = service.applyVerifiedCallback(callback)
  releaseRead()
  const [r1, r2] = await Promise.all([p1, p2])

  const appliedCount = [r1, r2].filter((r) => r.applied && r.reason === 'applied').length
  const duplicateCount = [r1, r2].filter((r) => !r.applied && r.reason === 'duplicate').length

  assert.equal(appliedCount, 1)
  assert.equal(duplicateCount, 1)
  assert.equal(upsertCalls, 1)
  assert.equal(balanceRefreshes, 1)

  service.dispose()
})

// ---------------------------------------------------------------------------
// 崩溃恢复 / 补偿队列 负向用例（S1.3 §账务包：持久化订单状态机及崩溃恢复补偿队列）
// ---------------------------------------------------------------------------

const seedPayingOrder = (storage: ReturnType<typeof createPersistentMemoryStorage>, accountId: string): void => {
  const map = new Map<string, OrderSnapshot>()
  map.set('ord-9', {
    orderId: 'ord-9',
    planId: 'plan-1',
    status: 'paying',
    amountYuan: 50,
    payUrl: 'https://pay.ecsafe.cn/o/9',
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    revision: 1,
  })
  storage.ordersByAccount.set(accountId, map)
}

const makeCrashHarness = (accountId = 'acc-A') => {
  const session = createFakeSession(accountId, 'sk-model')
  const storage = createPersistentMemoryStorage()
  const httpCalls: string[] = []
  const http: HttpClientPort = {
    requestJson: async (req) => {
      httpCalls.push(`${req.method} ${req.url}`)
      return { kind: 'network' }
    },
  }
  const payGateway = createPayGateway({
    http,
    session: session.provider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })
  let balanceRefreshCount = 0
  const build = (store: BillingStoragePort = storage) =>
    createPurchasesService({
      payGateway,
      session: session.provider,
      storage: store,
      checkout: { openCheckout: async () => ({ opened: true }) },
      clock: { nowMs: () => 50_000 },
      onBalanceRefreshRequested: async () => {
        balanceRefreshCount += 1
      },
    })
  return { session, storage, httpCalls, build, balanceRefreshCount: () => balanceRefreshCount }
}

const CALLBACK = {
  callbackId: 'cb-crash',
  orderId: 'ord-9',
  paidAtMs: 2_000,
  paidYuan: 50,
  signatureVerified: true,
} as const

test('crash recovery: hydrateFromStorage after restart makes 0 HTTP calls, 0 balance refreshes and no auto-redeem/compensation execution', async () => {
  const h = makeCrashHarness()
  seedPayingOrder(h.storage, 'acc-A')
  h.storage.compensationsByAccount.set('acc-A', [
    { orderId: 'ord-9', steps: [{ code: 'queryOrderAgain', note: 'n' }], recordedAtMs: 1_500 },
  ])
  const service = h.build()
  await service.hydrateFromStorage()
  assert.equal(service.getOrders().length, 1)
  assert.equal(service.getCompensations().length, 1)
  assert.deepEqual(h.httpCalls, [], '恢复补偿队列不得自动发起任何请求（含重试/兑换）')
  assert.equal(h.balanceRefreshCount(), 0)
  assert.equal(h.storage.idempotency.size, 0, 'hydrate 不得写入任何幂等记录')
  service.dispose()
})

test('crash recovery: compensations and orders of account A are invisible after restart under account B', async () => {
  const h = makeCrashHarness('acc-B')
  seedPayingOrder(h.storage, 'acc-A')
  h.storage.compensationsByAccount.set('acc-A', [
    { orderId: 'ord-9', steps: [{ code: 'openSupportTicket', note: 'n' }], recordedAtMs: 1_500 },
  ])
  const service = h.build()
  await service.hydrateFromStorage()
  assert.deepEqual(service.getOrders(), [])
  assert.deepEqual(service.getCompensations(), [])
  service.dispose()
})

test('crash recovery: storage failure in recordCompensation surfaces, leaves no in-memory record, and a restart sees nothing', async () => {
  const h = makeCrashHarness()
  seedPayingOrder(h.storage, 'acc-A')
  const failing: BillingStoragePort = {
    ...h.storage,
    writeCompensation: async () => {
      throw new Error('disk full')
    },
  }
  const service = h.build(failing)
  await service.hydrateFromStorage()
  await assert.rejects(
    () => service.recordCompensation('ord-9', [{ code: 'queryOrderAgain', note: 'n' }]),
    /disk full/,
  )
  assert.deepEqual(service.getCompensations(), [])
  assert.equal(h.storage.idempotency.size, 0, '补偿写失败时不得先写幂等记录')
  service.dispose()

  const restarted = h.build()
  await restarted.hydrateFromStorage()
  assert.deepEqual(restarted.getCompensations(), [])
  assert.deepEqual(h.httpCalls, [])
  restarted.dispose()
})

test('crash recovery: crash between callback idempotency write and order upsert never double-applies, never refreshes balance, and makes 0 HTTP calls', async () => {
  const h = makeCrashHarness()
  seedPayingOrder(h.storage, 'acc-A')
  const crashing: BillingStoragePort = {
    ...h.storage,
    upsertOrders: async () => {
      throw new Error('process killed')
    },
  }
  const service1 = h.build(crashing)
  await service1.hydrateFromStorage()
  await assert.rejects(() => service1.applyVerifiedCallback(CALLBACK), /process killed/)
  assert.equal(h.balanceRefreshCount(), 0, '未落库的入账不得触发余额刷新')
  assert.equal(service1.getOrders()[0]?.status, 'paying', '内存态不得领先于存储')
  service1.dispose()

  // 重启：订单仍是 paying；幂等记录已落 → 重放同一 callbackId 只能是 duplicate，不得重复应用
  const service2 = h.build()
  await service2.hydrateFromStorage()
  assert.equal(service2.getOrders()[0]?.status, 'paying')
  const replay = await service2.applyVerifiedCallback(CALLBACK)
  assert.equal(replay.applied, false)
  assert.equal(replay.reason, 'duplicate')
  assert.equal(h.balanceRefreshCount(), 0)
  assert.deepEqual(h.httpCalls, [], '不得自动重试支付/兑换')
  service2.dispose()
})

test('crash recovery: unsigned or unknown-order callbacks after restart write no idempotency record and trigger no refresh', async () => {
  const h = makeCrashHarness()
  seedPayingOrder(h.storage, 'acc-A')
  const service = h.build()
  await service.hydrateFromStorage()

  const unsigned = await service.applyVerifiedCallback({ ...CALLBACK, signatureVerified: false })
  assert.equal(unsigned.reason, 'rejectedSignature')
  const unknown = await service.applyVerifiedCallback({ ...CALLBACK, callbackId: 'cb-x', orderId: 'ord-missing' })
  assert.equal(unknown.reason, 'unknownOrder')
  assert.equal(h.storage.idempotency.size, 0)
  assert.equal(h.balanceRefreshCount(), 0)
  assert.equal(service.getOrders()[0]?.status, 'paying')
  service.dispose()
})

test('crash recovery: a late callback cannot revive a terminal (expired) order restored from storage', async () => {
  const h = makeCrashHarness()
  seedPayingOrder(h.storage, 'acc-A')
  const stored = h.storage.ordersByAccount.get('acc-A')?.get('ord-9') as OrderSnapshot
  h.storage.ordersByAccount.get('acc-A')?.set('ord-9', { ...stored, status: 'expired', payUrl: null })
  const service = h.build()
  await service.hydrateFromStorage()
  const outcome = await service.applyVerifiedCallback(CALLBACK)
  assert.equal(outcome.applied, false)
  assert.equal(outcome.reason, 'illegalTransition')
  assert.equal(service.getOrders()[0]?.status, 'expired')
  assert.equal(h.balanceRefreshCount(), 0)
  service.dispose()
})
