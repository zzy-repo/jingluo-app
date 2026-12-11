import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthenticatedTransport } from '@jingluo/account'
import type {
  AuthSessionProvider,
  HttpClientPort,
  HttpOutcome,
  HttpRequest,
  SessionChangeEvent,
} from '@jingluo/account'
import type {
  BalanceProjection,
  BillingStoragePort,
  CompensationRecord,
  IdempotencyKind,
  IdempotencyRecord,
  OrderSnapshot,
} from '../index.js'
import { buildRedeemLocalKey } from '../security/idempotencyKey.js'
import { createConsumeGateway } from '../gateway/consumeGateway.js'
import { createWalletService } from '../wallet/service.js'

interface FakeSessionController {
  readonly provider: AuthSessionProvider
  setAccount(accountId: string | null, accessToken?: string | null): void
  setModelApiKey(key: string | null): void
  emit(event: SessionChangeEvent): void
}

const createFakeSession = (
  initialAccountId: string | null = 'acc-A',
  initialToken: string | null = 'jwt-A',
  initialModelKey: string | null = null,
): FakeSessionController => {
  let accountId = initialAccountId
  let accessToken = initialToken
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
    getAccessToken: () => accessToken,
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
    setAccount(nextAccountId, nextToken = nextAccountId ? `jwt-${nextAccountId}` : null) {
      const prev = accountId
      accountId = nextAccountId
      accessToken = nextToken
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
    emit,
  }
}

interface FakeBillingStorage extends BillingStoragePort {
  readonly balanceWrites: Array<{ accountId: string; projection: BalanceProjection }>
  readonly idempotencyRecords: Map<string, IdempotencyRecord>
}

const createFakeStorage = (): FakeBillingStorage => {
  const balances = new Map<string, BalanceProjection>()
  const idempotency = new Map<string, IdempotencyRecord>()
  const balanceWrites: Array<{ accountId: string; projection: BalanceProjection }> = []

  return {
    balanceWrites,
    idempotencyRecords: idempotency,
    async readBalanceCache(accountId) {
      return balances.get(accountId) ?? null
    },
    async writeBalanceCache(accountId, projection) {
      balanceWrites.push({ accountId, projection })
      balances.set(accountId, projection)
    },
    async listCachedOrders() {
      return [] as readonly OrderSnapshot[]
    },
    async upsertOrders() {
      // no-op
    },
    async readIdempotency(accountId, idemKey) {
      return idempotency.get(`${accountId}::${idemKey}`) ?? null
    },
    async writeIdempotency(accountId, record) {
      idempotency.set(`${accountId}::${record.idemKey}`, record)
    },
    async listIdempotencyByKind(accountId, kind: IdempotencyKind) {
      const out: IdempotencyRecord[] = []
      for (const [key, rec] of idempotency.entries()) {
        if (key.startsWith(`${accountId}::`) && rec.kind === kind) {
          out.push(rec)
        }
      }
      return out
    },
    async listCompensations() {
      return [] as readonly CompensationRecord[]
    },
    async writeCompensation() {
      // no-op
    },
    async clearAccountBillingCache(accountId) {
      balances.delete(accountId)
    },
  }
}

const createHarness = (
  handler: (req: HttpRequest) => Promise<HttpOutcome> | HttpOutcome,
  options?: {
    accountId?: string | null
    accessToken?: string | null
    modelApiKey?: string | null
    nowMs?: number
  },
) => {
  const requests: HttpRequest[] = []
  const http: HttpClientPort = {
    async requestJson(req) {
      requests.push(req)
      return await handler(req)
    },
  }
  const session = createFakeSession(
    options?.accountId ?? 'acc-A',
    options?.accessToken ?? 'jwt-A',
    options?.modelApiKey ?? null,
  )
  const storage = createFakeStorage()
  let now = options?.nowMs ?? 1_700_000_000_000
  const clock = {
    nowMs: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
  const transport = createAuthenticatedTransport({
    http,
    session: session.provider,
    baseUrl: 'https://consume.example.test',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => undefined,
  })
  const gateway = createConsumeGateway({ transport })
  const wallet = createWalletService({
    gateway,
    session: session.provider,
    storage,
    clock,
  })

  return { requests, session, storage, clock, gateway, wallet }
}

test('S6: missing balance in /api/v1/user/profile stays null (authoritative=false) and never writes 0 to cache', async () => {
  const { wallet, storage } = createHarness((req) => {
    if (req.url.endsWith('/api/v1/user/profile')) {
      return {
        kind: 'response',
        response: {
          status: 200,
          headers: {},
          body: { code: 0, message: 'success', data: { id: 'acc-A', email: 'a@test.com' } },
        },
      }
    }
    throw new Error(`unexpected url: ${req.url}`)
  })

  const res = await wallet.refreshBalance()
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.data.amountUsd, null)
    assert.equal(res.data.authoritative, false)
    assert.equal(res.data.source, 'server')
    assert.equal(res.data.note, 'balance_missing')
  }
  assert.equal(storage.balanceWrites.length, 0)
  wallet.dispose()
})

test('Review Focus #5: signed-in JWT user with null modelApiKey refreshes balance and returns no_model_key with 0 calls to /v1/usage', async () => {
  const { wallet, requests } = createHarness(
    (req) => {
      if (req.url.endsWith('/api/v1/user/profile')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { code: 0, message: 'success', data: { id: 'acc-A', balance: 42.5 } },
          },
        }
      }
      throw new Error(`unexpected url: ${req.url}`)
    },
    { modelApiKey: null },
  )

  const balRes = await wallet.refreshBalance()
  assert.equal(balRes.ok, true)
  if (balRes.ok) {
    assert.equal(balRes.data.amountUsd, 42.5)
    assert.equal(balRes.data.authoritative, true)
  }

  const usageRes = await wallet.fetchKeyUsage()
  assert.equal(usageRes.ok, true)
  if (usageRes.ok) {
    assert.deepEqual(usageRes.data, { kind: 'no_model_key' })
  }

  const v1UsageCalls = requests.filter((r) => r.url.includes('/v1/usage'))
  assert.equal(v1UsageCalls.length, 0)
  wallet.dispose()
})

test('S4 & S7: redeemCard sends exact { code } wire body, leaks zero raw cardNo, and on timeout makes 0 retries then checks /api/v1/redeem/history once', async () => {
  const rawCard = 'ABCD-1234-EFGH-5678'
  const startMs = 1_700_000_100_000

  const { wallet, requests, storage } = createHarness(
    (req) => {
      if (req.url.endsWith('/api/v1/redeem')) {
        return { kind: 'timeout' }
      }
      if (req.url.endsWith('/api/v1/redeem/history')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              code: 0,
              message: 'success',
              data: [
                {
                  code: '••••5678',
                  type: 'balance',
                  value: 15,
                  used_at: startMs + 500,
                },
              ],
            },
          },
        }
      }
      if (req.url.endsWith('/api/v1/user/profile')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: { code: 0, message: 'success', data: { id: 'acc-A', balance: 65 } },
          },
        }
      }
      throw new Error(`unexpected url: ${req.url}`)
    },
    { nowMs: startMs },
  )

  const res = await wallet.redeemCard(rawCard)
  assert.equal(res.ok, true)

  const redeemCalls = requests.filter((r) => r.url.endsWith('/api/v1/redeem'))
  assert.equal(redeemCalls.length, 1, 'POST /api/v1/redeem must have 0 retries')
  assert.deepEqual(redeemCalls[0]?.body, { code: rawCard })
  assert.deepEqual(Object.keys(redeemCalls[0]?.body as Record<string, unknown>), ['code'])

  const historyCalls = requests.filter((r) => r.url.endsWith('/api/v1/redeem/history'))
  assert.equal(historyCalls.length, 1, 'GET /api/v1/redeem/history must be called once on timeout')

  if (res.ok) {
    assert.equal(res.data.status, 'reconciled_credited')
    assert.equal(res.data.balanceUsd, 65)
    assert.equal(res.data.addedUsd, 15)
    assert.equal(JSON.stringify(res.data).includes(rawCard), false)
  }

  for (const [key, rec] of storage.idempotencyRecords.entries()) {
    assert.equal(key.includes(rawCard), false)
    assert.equal(JSON.stringify(rec).includes(rawCard), false)
  }
  wallet.dispose()
})

test('409 REDEEM_CODE_LOCKED maps to { status: "processing" } rather than error', async () => {
  const { wallet } = createHarness((req) => {
    if (req.url.endsWith('/api/v1/redeem')) {
      return {
        kind: 'response',
        response: {
          status: 409,
          headers: {},
          body: {
            code: 409,
            message: 'Redeem code is locked',
            reason: 'REDEEM_CODE_LOCKED',
          },
        },
      }
    }
    throw new Error(`unexpected url: ${req.url}`)
  })

  const res = await wallet.redeemCard('LOCK-1111-2222-3333')
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.data.status, 'processing')
    assert.equal(res.data.cardTail4, '••••3333')
  }
  wallet.dispose()
})

test('Review Focus #4: reconcilePendingRedeem returns unknown_needs_manual_confirm on ambiguous tail4 after restart', async () => {
  const startMs = 1_700_000_200_000
  const localKey = buildRedeemLocalKey('CARD-AAAA-BBBB-9999')

  const { wallet, storage } = createHarness(
    (req) => {
      if (req.url.endsWith('/api/v1/redeem/history')) {
        return {
          kind: 'response',
          response: {
            status: 200,
            headers: {},
            body: {
              code: 0,
              message: 'success',
              data: [
                { code: '••••9999', type: 'balance', value: 10, used_at: startMs + 100 },
                { code: '••••9999', type: 'balance', value: 20, used_at: startMs + 200 },
              ],
            },
          },
        }
      }
      throw new Error(`unexpected url: ${req.url}`)
    },
    { nowMs: startMs + 500 },
  )

  await storage.writeIdempotency('acc-A', {
    idemKey: localKey,
    kind: 'redeem_local',
    status: 'pending',
    payload: { cardTail4: '••••9999', attemptStartedAtMs: startMs },
    createdAtMs: startMs,
    updatedAtMs: startMs,
  })

  const res = await wallet.reconcilePendingRedeem(localKey)
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.data.status, 'unknown_needs_manual_confirm')
    assert.equal(res.data.note, 'ambiguous_tail4')
  }
  wallet.dispose()
})

test('S3 / Review Focus #3: switching accounts mid-flight discards Account A late response and never pollutes Account B snapshot or cache', async () => {
  let resolveProfileA!: (outcome: HttpOutcome) => void
  const profileAPromise = new Promise<HttpOutcome>((resolve) => {
    resolveProfileA = resolve
  })

  const { wallet, session, storage } = createHarness((req) => {
    if (req.url.endsWith('/api/v1/user/profile')) {
      return profileAPromise
    }
    throw new Error(`unexpected url: ${req.url}`)
  })

  const inFlightA = wallet.refreshBalance()

  // Switch from Account A to Account B while A's request is still in-flight
  session.setAccount('acc-B', 'jwt-B')
  assert.equal(wallet.getSnapshot().accountId, 'acc-B')
  assert.equal(wallet.getSnapshot().balance.amountUsd, null)

  // Now Account A's late response resolves with $999.99
  resolveProfileA({
    kind: 'response',
    response: {
      status: 200,
      headers: {},
      body: { code: 0, message: 'success', data: { id: 'acc-A', balance: 999.99 } },
    },
  })

  const lateResult = await inFlightA
  assert.equal(lateResult.ok, false)

  // Account B's snapshot and cache must remain completely clean
  assert.equal(wallet.getSnapshot().accountId, 'acc-B')
  assert.equal(wallet.getSnapshot().balance.amountUsd, null)
  assert.equal(storage.balanceWrites.length, 0)
  wallet.dispose()
})

test('409 REDEEM_CODE_USED maps to cardAlreadyUsed with consumeErrCardUsed and leaks no cardNo', async () => {
  const rawCard = 'USED-1111-2222-4444'
  const { wallet } = createHarness((req) => {
    if (req.url.endsWith('/api/v1/redeem')) {
      return {
        kind: 'response',
        response: {
          status: 409,
          headers: {},
          body: {
            code: 409,
            message: 'Redeem code already used',
            reason: 'REDEEM_CODE_USED',
          },
        },
      }
    }
    throw new Error(`unexpected url: ${req.url}`)
  })

  const res = await wallet.redeemCard(rawCard)
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.error.kind, 'cardAlreadyUsed')
    assert.equal(res.error.i18nKey, 'consumeErrCardUsed')
    assert.equal(res.error.status, 409)
    assert.equal(JSON.stringify(res.error).includes(rawCard), false)
  }
  wallet.dispose()
})

test('restoreFromCache always returns authoritative=false and source=cache', async () => {
  const startMs = 1_700_000_300_000
  const { wallet, storage } = createHarness(
    () => {
      throw new Error('no network expected for restoreFromCache')
    },
    { nowMs: startMs },
  )

  await storage.writeBalanceCache('acc-A', {
    amountUsd: 18.75,
    source: 'server',
    authoritative: true,
    asOfMs: startMs - 5_000,
    note: '',
  })

  const restored = await wallet.restoreFromCache()
  assert.equal(restored.amountUsd, 18.75)
  assert.equal(restored.source, 'cache')
  assert.equal(restored.authoritative, false)
  assert.equal(wallet.getSnapshot().balance.amountUsd, 18.75)
  assert.equal(wallet.getSnapshot().balance.authoritative, false)
  wallet.dispose()
})

test('account switch during in-flight writeBalanceCache in redeemCard returns cancelled error', async () => {
  const startMs = 1_700_000_400_000
  const session = createFakeSession('acc-A', 'jwt-A', null)
  const baseStorage = createFakeStorage()
  let releaseBalanceWrite!: () => void
  const balanceWriteGate = new Promise<void>((resolve) => {
    releaseBalanceWrite = resolve
  })
  let balanceWriteStarted!: () => void
  const balanceWriteStartedPromise = new Promise<void>((resolve) => {
    balanceWriteStarted = resolve
  })

  const storage: BillingStoragePort = {
    ...baseStorage,
    async writeBalanceCache(accountId, projection) {
      balanceWriteStarted()
      await balanceWriteGate
      await baseStorage.writeBalanceCache(accountId, projection)
    },
  }

  const transport = createAuthenticatedTransport({
    http: {
      async requestJson(req) {
        if (req.url.endsWith('/api/v1/redeem')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: {},
              body: {
                code: 0,
                message: 'success',
                data: { type: 'balance', value: 25, new_balance: 125 },
              },
            },
          }
        }
        throw new Error(`unexpected url: ${req.url}`)
      },
    },
    session: session.provider,
    baseUrl: 'https://consume.example.test',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => undefined,
  })

  const wallet = createWalletService({
    gateway: createConsumeGateway({ transport }),
    session: session.provider,
    storage,
    clock: { nowMs: () => startMs },
  })

  const redeemPromise = wallet.redeemCard('CRED-1111-2222-7777')
  await balanceWriteStartedPromise

  // Switch account while writeBalanceCache is still in-flight
  session.setAccount('acc-B', 'jwt-B')
  releaseBalanceWrite()

  const outcome = await redeemPromise
  assert.equal(outcome.ok, false)
  if (!outcome.ok) {
    assert.equal(outcome.error.kind, 'cancelled')
  }
  assert.equal(wallet.getSnapshot().accountId, 'acc-B')
  assert.equal(wallet.getSnapshot().balance.amountUsd, null)
  wallet.dispose()
})

test('modelKeyChanged mid-flight during fetchKeyUsage discards stale usage result', async () => {
  let resolveUsage!: (outcome: HttpOutcome) => void
  const usagePromise = new Promise<HttpOutcome>((resolve) => {
    resolveUsage = resolve
  })

  const { wallet, session } = createHarness(
    (req) => {
      if (req.url.endsWith('/v1/usage')) {
        return usagePromise
      }
      throw new Error(`unexpected url: ${req.url}`)
    },
    { modelApiKey: 'sk-old-key' },
  )

  const inFlight = wallet.fetchKeyUsage()

  // Model key changes before old /v1/usage response returns
  session.setModelApiKey('sk-new-key')

  resolveUsage({
    kind: 'response',
    response: {
      status: 200,
      headers: {},
      body: { mode: 'unrestricted', balance: 50, remaining: 50 },
    },
  })

  const res = await inFlight
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.error.kind, 'cancelled')
  }
  assert.equal(wallet.getSnapshot().keyUsage, null)
  wallet.dispose()
})

test('slow restoreFromCache resolving after refreshBalance does not downgrade authoritative server balance', async () => {
  const startMs = 1_700_000_500_000
  const session = createFakeSession('acc-A', 'jwt-A', null)
  const baseStorage = createFakeStorage()
  await baseStorage.writeBalanceCache('acc-A', {
    amountUsd: 10,
    source: 'cache',
    authoritative: false,
    asOfMs: startMs - 30_000,
    note: '',
  })

  let releaseCacheRead!: () => void
  const cacheReadGate = new Promise<void>((resolve) => {
    releaseCacheRead = resolve
  })

  const storage: BillingStoragePort = {
    ...baseStorage,
    async readBalanceCache(accountId) {
      await cacheReadGate
      return baseStorage.readBalanceCache(accountId)
    },
  }

  const transport = createAuthenticatedTransport({
    http: {
      async requestJson(req) {
        if (req.url.endsWith('/api/v1/user/profile')) {
          return {
            kind: 'response',
            response: {
              status: 200,
              headers: {},
              body: { code: 0, message: 'success', data: { id: 'acc-A', balance: 99.5 } },
            },
          }
        }
        throw new Error(`unexpected url: ${req.url}`)
      },
    },
    session: session.provider,
    baseUrl: 'https://consume.example.test',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => undefined,
  })

  const wallet = createWalletService({
    gateway: createConsumeGateway({ transport }),
    session: session.provider,
    storage,
    clock: { nowMs: () => startMs },
  })

  const slowCacheRestore = wallet.restoreFromCache()
  const serverRefresh = await wallet.refreshBalance()
  assert.equal(serverRefresh.ok, true)
  assert.equal(wallet.getSnapshot().balance.amountUsd, 99.5)
  assert.equal(wallet.getSnapshot().balance.authoritative, true)

  // Now the slow cache read finishes
  releaseCacheRead()
  await slowCacheRestore

  // Authoritative server balance must remain intact
  assert.equal(wallet.getSnapshot().balance.amountUsd, 99.5)
  assert.equal(wallet.getSnapshot().balance.source, 'server')
  assert.equal(wallet.getSnapshot().balance.authoritative, true)
  wallet.dispose()
})

test('S3 race: logout during in-flight refreshBalance writeBalanceCache rolls back so zero balance remains cached', async () => {
  const session = createFakeSession('acct-a', 'jwt-a', null)
  const storage = createFakeStorage()

  let releaseWrite!: () => void
  let writeEntered!: () => void
  const writeEnteredPromise = new Promise<void>((resolve) => {
    writeEntered = resolve
  })

  const racingStorage: BillingStoragePort = {
    ...storage,
    writeBalanceCache: async (accountId, projection) => {
      writeEntered()
      await new Promise<void>((resolve) => {
        releaseWrite = resolve
      })
      await storage.writeBalanceCache(accountId, projection)
    },
  }

  const http: HttpClientPort = {
    requestJson: async (): Promise<HttpOutcome> => ({
      kind: 'response',
      response: {
        status: 200,
        headers: {},
        body: { code: 0, message: 'success', data: { id: 'acct-a', balance: 42.5 } },
      },
    }),
  }

  const transport = createAuthenticatedTransport({
    http,
    session: session.provider,
    baseUrl: 'https://consume.example.test',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => undefined,
  })

  const wallet = createWalletService({
    gateway: createConsumeGateway({ transport }),
    session: session.provider,
    storage: racingStorage,
    clock: { nowMs: () => 20_000 },
  })

  const refreshPromise = wallet.refreshBalance()
  await writeEnteredPromise

  // User logs out and clears billing cache while writeBalanceCache is suspended
  session.setAccount(null)
  await storage.clearAccountBillingCache('acct-a')

  // Suspended write now finishes — must roll back so acct-a balance is not resurrected
  releaseWrite()
  const refreshRes = await refreshPromise
  assert.equal(refreshRes.ok, false)
  assert.equal(await storage.readBalanceCache('acct-a'), null)
  wallet.dispose()
})

test('listUsage normalizes Sub2API /api/v1/usage records, sorts newest-first, and guards against account switch', async () => {
  const session = createFakeSession('acct-a', 'jwt-a')
  const storage = createFakeStorage()
  const http: HttpClientPort = {
    async requestJson(req) {
      assert.equal(req.method, 'GET')
      assert.equal(req.url, 'https://consume.example.test/api/v1/usage?page=1&page_size=50')
      return {
        kind: 'response',
        response: {
          status: 200,
          headers: {},
          body: {
            code: 0,
            data: {
              items: [
                {
                  id: 101,
                  model: 'deepseek-v4.1-flash',
                  actual_cost: 0.0004,
                  created_at: '2026-12-01T16:20:00Z',
                },
                {
                  id: 102,
                  model: 'deepseek-v4.1-flash',
                  total_cost: 0.0026,
                  created_at: '2026-12-01T16:22:00Z',
                },
              ],
            },
          },
        },
      }
    },
  }

  const transport = createAuthenticatedTransport({
    http,
    session: session.provider,
    baseUrl: 'https://consume.example.test',
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => undefined,
  })
  const wallet = createWalletService({
    gateway: createConsumeGateway({ transport }),
    session: session.provider,
    storage,
    clock: { nowMs: () => 20_000 },
  })

  const res = await wallet.listUsage()
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.data.length, 2)
    assert.equal(res.data[0]?.id, '102')
    assert.equal(res.data[0]?.model, 'deepseek-v4.1-flash')
    assert.equal(res.data[0]?.costUsd, 0.0026)
    assert.equal(res.data[1]?.id, '101')
    assert.equal(res.data[1]?.costUsd, 0.0004)
  }

  session.setAccount(null)
  const signedOut = await wallet.listUsage()
  assert.equal(signedOut.ok, false)
  wallet.dispose()
})

test('listMyCardOrders calls GET /api/v1/payment/orders/my with JWT and extracts recharge_code only for COMPLETED orders', async () => {
  const session = createFakeSession('acct-a', 'jwt-a')
  const storage = createFakeStorage()
  const http: HttpClientPort = {
    async requestJson(req) {
      assert.equal(req.method, 'GET')
      assert.equal(req.url, 'https://consume.example.test/api/v1/payment/orders/my?page=1&page_size=20')
      assert.equal(req.headers.Authorization, 'Bearer jwt-a')
      return {
        kind: 'response',
        response: {
          status: 200,
          headers: {},
          body: {
            code: 0,
            data: {
              items: [
                {
                  out_trade_no: 'ORD-OLD',
                  status: 'COMPLETED',
                  amount: 5,
                  pay_amount: 5,
                  recharge_code: 'MUSE-AAAA-BBBB-XXQL',
                  created_at: '2026-12-01T08:12:00Z',
                },
                {
                  out_trade_no: 'ORD-NEW',
                  status: 'COMPLETED',
                  amount: 5,
                  pay_amount: 5,
                  recharge_code: 'MUSE-KXLN-JVMT-RXRL',
                  created_at: '2026-12-01T15:14:00Z',
                },
                {
                  out_trade_no: 'ORD-PENDING',
                  status: 'PENDING',
                  amount: 10,
                  pay_amount: 10,
                  recharge_code: 'SHOULD-NOT-EXPOSE',
                  created_at: '2026-12-01T15:15:00Z',
                },
              ],
            },
          },
        },
      }
    },
  }
  const transport = createAuthenticatedTransport({
    baseUrl: 'https://consume.example.test',
    http,
    session: session.provider,
    timeouts: { read: 1000, write: 1000, redeem: 1000 },
  })
  const gateway = createConsumeGateway({ transport })
  const wallet = createWalletService({
    gateway,
    session: session.provider,
    storage,
    clock: { nowMs: () => 1_700_000_000_000 },
  })

  const res = await wallet.listMyCardOrders()
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.data.length, 3)
    assert.equal(res.data[0]?.orderId, 'ORD-PENDING')
    assert.equal(res.data[0]?.status, 'paying')
    assert.equal(res.data[0]?.rechargeCode, undefined)
    assert.equal(res.data[1]?.orderId, 'ORD-NEW')
    assert.equal(res.data[1]?.status, 'fulfilled')
    assert.equal(res.data[1]?.payAmountYuan, 5)
    assert.equal(res.data[1]?.rechargeCode, 'MUSE-KXLN-JVMT-RXRL')
    assert.equal(res.data[2]?.orderId, 'ORD-OLD')
    assert.equal(res.data[2]?.rechargeCode, 'MUSE-AAAA-BBBB-XXQL')
  }
  wallet.dispose()
})
