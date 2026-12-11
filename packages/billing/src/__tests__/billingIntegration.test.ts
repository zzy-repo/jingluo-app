import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAccountsService,
  createAuthenticatedTransport,
  createSecureSessionStore,
  createSub2ApiAuthGateway,
  type AccountCachePort,
  type AuthSessionProvider,
  type HttpClientPort,
  type HttpOutcome,
  type HttpRequest,
  type SecureKvPort,
} from '@jingluo/account'
import type { BillingStoragePort, CheckoutPort } from '../ports.js'
import type {
  BalanceProjection,
  CompensationRecord,
  IdempotencyKind,
  IdempotencyRecord,
  OrderSnapshot,
} from '../types.js'
import { createConsumeGateway } from '../gateway/consumeGateway.js'
import { createPayGateway } from '../gateway/payGateway.js'
import { createPurchasesService } from '../purchases/service.js'
import { createWalletService } from '../wallet/service.js'

const createMemoryKv = (): SecureKvPort => {
  const map = new Map<string, string>()
  return {
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const createMemoryBillingStorage = (): BillingStoragePort => {
  const balances = new Map<string, BalanceProjection>()
  const orders = new Map<string, Map<string, OrderSnapshot>>()
  const idempotency = new Map<string, IdempotencyRecord>()
  const compensations = new Map<string, CompensationRecord[]>()

  return {
    async readBalanceCache(accountId) {
      return balances.get(accountId) ?? null
    },
    async writeBalanceCache(accountId, projection) {
      balances.set(accountId, projection)
    },
    async listCachedOrders(accountId) {
      const m = orders.get(accountId)
      return m ? [...m.values()] : []
    },
    async upsertOrders(accountId, incoming) {
      let m = orders.get(accountId)
      if (!m) {
        m = new Map()
        orders.set(accountId, m)
      }
      for (const o of incoming) {
        m.set(o.orderId, o)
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
      return [...(compensations.get(accountId) ?? [])]
    },
    async writeCompensation(accountId, record) {
      const list = compensations.get(accountId) ?? []
      list.push(record)
      compensations.set(accountId, list)
    },
    async clearAccountBillingCache(accountId) {
      balances.delete(accountId)
      orders.delete(accountId)
    },
  }
}

test('cross-package integration: login -> 401 single-flight refresh -> balance USD -> checkout return refreshes balance with 0 redeem -> logout clears wallet & purchases', async () => {
  let nowMs = 1_700_000_000_000
  const clock = { nowMs: () => nowMs }
  const requests: HttpRequest[] = []
  let profileCalls = 0
  let refreshCalls = 0
  let balanceUsd = 12.5

  const http: HttpClientPort = {
    requestJson: async (req): Promise<HttpOutcome> => {
      requests.push(req)

      if (req.url === 'https://consume.example.com/api/v1/auth/login') {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              code: 0,
              message: 'success',
              data: {
                access_token: 'jwt-expired-1',
                refresh_token: 'rt-1',
                expires_in: 3600,
                user: { id: 101, email: 'alice@example.com' },
              },
            },
          },
        }
      }

      if (req.url === 'https://consume.example.com/api/v1/auth/refresh') {
        refreshCalls += 1
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              code: 0,
              message: 'success',
              data: {
                access_token: 'jwt-fresh-2',
                refresh_token: 'rt-2',
                expires_in: 3600,
                user: { id: 101, email: 'alice@example.com' },
              },
            },
          },
        }
      }

      if (req.url === 'https://consume.example.com/api/v1/user/profile') {
        profileCalls += 1
        if (req.headers?.Authorization === 'Bearer jwt-expired-1') {
          return {
            kind: 'response',
            response: {
              status: 401,
              headers: {},
              body: { code: 'TOKEN_EXPIRED', message: 'token expired' },
            },
          }
        }
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              code: 0,
              message: 'success',
              data: { id: 101, email: 'alice@example.com', balance: balanceUsd },
            },
          },
        }
      }

      if (req.url === 'https://apia.ecsafe.cn/api/pay-link') {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { ok: true, url: 'https://shop.ecsafe.cn/pay/order-77', note: 'open' },
          },
        }
      }

      if (req.url === 'https://apia.ecsafe.cn/api/v1/payment/orders/my') {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              orders: [
                {
                  order_id: 'ord-77',
                  plan_id: 'plan-std',
                  status: 'paying',
                  amount_yuan: 30,
                  pay_url: 'https://shop.ecsafe.cn/pay/order-77',
                  created_at_ms: nowMs,
                  updated_at_ms: nowMs,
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

  // Late-bound session provider wrapper so transport & accountsService wire cleanly
  let realSessionProvider: AuthSessionProvider | null = null
  const sessionProxy: AuthSessionProvider = {
    getAccountId: () => realSessionProvider?.getAccountId() ?? null,
    getAccessToken: () => realSessionProvider?.getAccessToken() ?? null,
    getRefreshToken: () => realSessionProvider?.getRefreshToken() ?? null,
    getModelApiKey: async () => (realSessionProvider ? realSessionProvider.getModelApiKey() : null),
    refreshOnce: async () =>
      realSessionProvider ? realSessionProvider.refreshOnce() : { status: 'rejected' },
    onSessionChanged: (listener) =>
      realSessionProvider ? realSessionProvider.onSessionChanged(listener) : () => undefined,
  }

  const transport = createAuthenticatedTransport({
    http,
    session: sessionProxy,
    baseUrl: 'https://consume.example.com',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
  })
  const authGateway = createSub2ApiAuthGateway({ transport, clock })
  const sessionStore = createSecureSessionStore(createMemoryKv())
  const billingStorage = createMemoryBillingStorage()
  const accountCache: AccountCachePort = {
    clearAccount: async (accountId) => {
      await billingStorage.clearAccountBillingCache(accountId)
      return 1
    },
    clearAll: async () => 1,
  }

  const accounts = createAccountsService({
    gateway: authGateway,
    store: sessionStore,
    cache: accountCache,
  })
  realSessionProvider = accounts.sessionProvider

  const consumeGateway = createConsumeGateway({ transport })
  const wallet = createWalletService({
    gateway: consumeGateway,
    session: accounts.sessionProvider,
    storage: billingStorage,
    clock,
  })

  const payGateway = createPayGateway({
    http,
    session: accounts.sessionProvider,
    baseUrl: 'https://apia.ecsafe.cn',
    timeouts: { read: 10_000, write: 20_000 },
  })

  let capturedReturnHandler: (() => void) | null = null
  const checkout: CheckoutPort = {
    openCheckout: async (_url, onReturn) => {
      capturedReturnHandler = onReturn
      return { opened: true }
    },
  }

  const purchases = createPurchasesService({
    payGateway,
    session: accounts.sessionProvider,
    storage: billingStorage,
    checkout,
    clock,
    onBalanceRefreshRequested: async () => {
      await wallet.refreshBalance()
    },
  })

  // 1. Login Account A & bind model key
  const loginRes = await accounts.login({ email: 'alice@example.com', password: 'secret' })
  assert.equal(loginRes.ok, true)
  await accounts.setModelKey('sk-alice-model-key')

  // 2. wallet.refreshBalance() hits 401 -> single-flight refresh -> succeeds with USD balance
  const bal1 = await wallet.refreshBalance()
  assert.equal(bal1.ok, true)
  assert.equal(bal1.data.amountUsd, 12.5)
  assert.equal(refreshCalls, 1)
  assert.equal(profileCalls, 2)
  assert.equal(wallet.getSnapshot().balance.amountUsd, 12.5)

  // 3. purchases.startCheckout() -> return refreshes orders + wallet balance, with 0 auto-redeem
  const checkoutRes = await purchases.startCheckout()
  assert.equal(checkoutRes.ok, true)
  assert.equal(checkoutRes.data.opened, true)
  assert.ok(capturedReturnHandler !== null)

  balanceUsd = 42.75
  await purchases.handleCheckoutReturn()
  assert.equal(purchases.getOrders().length, 1)
  assert.equal(purchases.getOrders()[0]?.orderId, 'ord-77')
  assert.equal(wallet.getSnapshot().balance.amountUsd, 42.75)
  assert.equal(
    requests.some((r) => r.url.includes('/api/v1/redeem')),
    false,
  )

  // 4. accounts.logout() -> wallet & purchases in-memory state immediately cleared
  await accounts.logout()
  assert.deepEqual(purchases.getOrders(), [])
  assert.equal(wallet.getSnapshot().balance.amountUsd, null)
  assert.equal(wallet.getSnapshot().accountId, null)

  purchases.dispose()
  wallet.dispose()
})
