import assert from 'node:assert/strict'
import { register } from 'node:module'
import { describe, it } from 'node:test'

import { REPO_ROOT_URL, workspaceMapSource, workspaceResolveBody } from '../helpers/workspace-loader.mjs'

const LOADER_SOURCE = `
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = ${JSON.stringify(REPO_ROOT_URL)}

${workspaceMapSource()}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@capacitor/core') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export const Capacitor = { isNativePlatform: () => false, getPlatform: () => "web" }; export const CapacitorHttp = {};',
    }
  }
  if (specifier === 'zustand') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export const create = (fn) => { let state = {}; const set = (p) => { state = { ...state, ...(typeof p === "function" ? p(state) : p) }; }; const get = () => state; state = fn(set, get); const hook = () => state; hook.getState = get; hook.setState = set; hook.subscribe = () => () => {}; return hook; };',
    }
  }
  if (specifier === 'idb') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export const openDB = async () => ({ close() {} });',
    }
  }
  if (specifier === 'expo-file-system') {
    return { shortCircuit: true, url: 'data:text/javascript,export {}' }
  }
  if (specifier === 'expo-constants') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export default { expoConfig: { version: "2.0.2" } };',
    }
  }
  if (specifier === 'react-native') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export const Platform = { OS: "web", select: (o) => o.web ?? o.default }; export const Dimensions = { get: () => ({ width: 390, height: 844, scale: 3 }) }; export const AppState = { addEventListener: () => ({ remove() {} }) }; export const Linking = { openURL: async () => {} }; export const NativeModules = {}; export const PixelRatio = { get: () => 2, getFontScale: () => 1, getPixelSizeForLayoutSize: (size) => size * 2, roundToNearestPixel: (size) => size };',
    }
  }
${workspaceResolveBody()}  return nextResolve(specifier, context)
}
`

register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`)

const { createMemorySqliteDriver } = await import('../../packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await import('../../packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { NetworkError } = await import('../../src/services/net/port.ts')
const { FilePortError } = await import('@jingluo/contracts/files')
const { FakeCheckoutPortForbiddenError } = await import('@jingluo/billing')
const { createSqlBillingStorage } = await import('../../apps/mobile/src/shell/adapters/sqlBillingStorage.ts')
const { createMobileAccountsBundle } = await import('../../apps/mobile/src/shell/adapters/accounts.ts')
const { createMobileWalletBundle } = await import('../../apps/mobile/src/shell/adapters/walletDeps.ts')
const { createMobilePurchasesBundle, createTrustedPurchasesService } = await import('../../apps/mobile/src/shell/adapters/purchasesDeps.ts')
const { assembleFullMobileEnvironment } = await import('../../apps/mobile/src/shell/adapters/productionAssembly.ts')
const { composeRoot } = await import('../../apps/mobile/src/shell/composeRoot.ts')

const CONSUME_BASE = 'https://consume.example.test'
const PAY_BASE = 'https://pay.example.test'

function createMemorySecureStore() {
  const map = new Map()
  return {
    get: async (key) => (map.has(key) ? map.get(key) : null),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
    keys: async () => [...map.keys()],
    _map: map,
  }
}

function createScriptedNetwork(handler) {
  const calls = []
  return {
    calls,
    fetchStream: async () => {
      throw new NetworkError('network', 'stream not mocked')
    },
    fetchJson: async (req) => {
      const parsedBody =
        typeof req.body === 'string' && req.body.length > 0
          ? JSON.parse(req.body)
          : undefined
      const record = {
        method: req.method ?? 'GET',
        url: req.url,
        headers: req.headers ?? {},
        body: parsedBody,
      }
      calls.push(record)
      const result = await handler(record)
      const status = result.status ?? 200
      const headers = result.headers ?? {}
      if (status < 200 || status >= 300) {
        throw new NetworkError('http-status', `HTTP ${status}`, {
          status,
          headers,
          bodyText: result.body === undefined ? '' : JSON.stringify(result.body),
        })
      }
      return {
        status,
        headers,
        data: result.body ?? null,
      }
    },
  }
}

function createRealCheckoutPort() {
  const openedUrls = []
  return {
    openedUrls,
    openCheckout: async (url, onReturn) => {
      openedUrls.push(url)
      onReturn()
      return { opened: true }
    },
  }
}

function createStubPlatformAdapters() {
  return {
    lifecycle: {
      capability: () => ({ status: 'available' }),
      snapshot: () => ({ phase: 'active', online: true }),
      subscribe: () => () => {},
    },
    clipboardAudio: {
      capability: () => ({
        clipboard: { status: 'available' },
        speech: { status: 'available' },
      }),
      writeText: async () => {},
      readText: async () => '',
      playCue: async () => {},
    },
    checkout: {
      capability: () => ({ status: 'available' }),
      openPayPage: async () => ({ opened: true }),
      verifyPayment: async ({ orderId }) => ({
        orderId,
        status: 'pending',
        verifiedBy: 'server',
        clientClaimIgnored: true,
      }),
    },
    deviceIdentity: {
      capability: () => ({ status: 'available' }),
      read: async () => ({ id: 'dev-test-1', source: 'memory' }),
      rotate: async () => ({ id: 'dev-test-2', source: 'memory' }),
    },
    appUpdate: {
      capability: () => ({ status: 'unavailable', reason: 'test' }),
      installed: async () => ({ version: '0.0.0', versionCode: 0, channel: 'test' }),
      check: async () => ({ status: 'up-to-date' }),
      apply: async () => ({ installed: false }),
    },
  }
}

function createStubFilesPort() {
  const blobs = new Map()
  return {
    readBytes: async (path) => {
      const b = blobs.get(path)
      if (!b) throw new FilePortError('not_found', `missing file: ${path}`)
      return b
    },
    writeBytes: async (path, bytes) => {
      blobs.set(path, bytes)
    },
    remove: async (path) => {
      blobs.delete(path)
    },
    exists: async (path) => blobs.has(path),
    list: async () => [...blobs.keys()],
    stat: async (path) => ({ size: blobs.get(path)?.byteLength ?? 0 }),
  }
}

describe('apps/mobile account & billing production assembly', () => {
  it('1. end-to-end 401 single-flight refresh replays concurrent wallet refreshBalance & redeemCard', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const now = 1_700_000_000_000
    const clock = { nowMs: () => now }
    const storage = createSqlBillingStorage(driver, clock)
    const secureStore = createMemorySecureStore()

    let refreshCount = 0
    const network = createScriptedNetwork(async (req) => {
      const url = new URL(req.url)
      if (url.pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-stale-1',
              refresh_token: 'rt-a-1',
              expires_in: 3600,
              user: { id: 'acct-a', email: 'a@example.com', username: 'Alice' },
            },
          },
        }
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        refreshCount += 1
        // Yield a tick so concurrent 401s coalesce into single-flight
        await new Promise((r) => setTimeout(r, 10))
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-fresh-2',
              refresh_token: 'rt-a-2',
              expires_in: 3600,
            },
          },
        }
      }
      if (url.pathname === '/api/v1/user/profile') {
        if (req.headers.Authorization === 'Bearer jwt-stale-1') {
          return { status: 401, body: { code: 'UNAUTHORIZED', message: 'expired' } }
        }
        assert.equal(req.headers.Authorization, 'Bearer jwt-fresh-2')
        return {
          status: 200,
          body: { code: 0, message: 'ok', data: { id: 'acct-a', email: 'a@example.com', balance: 42.5 } },
        }
      }
      if (url.pathname === '/api/v1/redeem') {
        if (req.headers.Authorization === 'Bearer jwt-stale-1') {
          return { status: 401, body: { code: 'UNAUTHORIZED', message: 'expired' } }
        }
        assert.equal(req.headers.Authorization, 'Bearer jwt-fresh-2')
        return {
          status: 200,
          body: { code: 0, message: 'ok', data: { value: 10, new_balance: 52.5, type: 'balance' } },
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`)
    })

    const accounts = createMobileAccountsBundle({
      network,
      secureStore,
      baseUrl: CONSUME_BASE,
      clock,
      onClearAccountCache: (id) => storage.clearAccountBillingCache(id),
    })
    const wallet = createMobileWalletBundle({
      transport: accounts.transport,
      session: accounts.sessionProvider,
      storage,
      clock,
    })

    const loginRes = await accounts.service.login({ email: 'a@example.com', password: 'secret' })
    assert.equal(loginRes.ok, true)

    const [balRes, redeemRes] = await Promise.all([
      wallet.service.refreshBalance(),
      wallet.service.redeemCard('CARD-9988-7766'),
    ])

    assert.equal(refreshCount, 1, 'concurrent 401s must trigger exactly 1 /api/v1/auth/refresh')
    assert.equal(balRes.ok, true)
    if (balRes.ok) {
      assert.equal(balRes.data.amountUsd, 42.5)
    }
    assert.equal(redeemRes.ok, true)
    if (redeemRes.ok) {
      assert.equal(redeemRes.data.status, 'credited')
    }
    assert.equal(accounts.readAccessToken(), 'jwt-fresh-2')
  })

  it('2. S3 zero cross-account leak across logout and switching to Account B', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const clock = { nowMs: () => 1_700_000_000_000 }
    const storage = createSqlBillingStorage(driver, clock)
    const secureStore = createMemorySecureStore()

    const network = createScriptedNetwork(async (req) => {
      const url = new URL(req.url)
      if (url.pathname === '/api/v1/auth/login') {
        const email = req.body.email
        const id = email.startsWith('a@') ? 'acct-a' : 'acct-b'
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: `jwt-${id}`,
              refresh_token: `rt-${id}`,
              expires_in: 3600,
              user: { id, email, username: id },
            },
          },
        }
      }
      if (url.pathname === '/api/v1/user/profile') {
        return {
          status: 200,
          body: { code: 0, message: 'ok', data: { id: 'acct-a', email: 'a@example.com', balance: 88.0 } },
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`)
    })

    const accounts = createMobileAccountsBundle({
      network,
      secureStore,
      baseUrl: CONSUME_BASE,
      clock,
      onClearAccountCache: (id) => storage.clearAccountBillingCache(id),
    })
    const wallet = createMobileWalletBundle({
      transport: accounts.transport,
      session: accounts.sessionProvider,
      storage,
      clock,
    })

    await accounts.service.login({ email: 'a@example.com', password: 'pw' })
    await accounts.service.setModelKey('sk-acct-a-secret')
    await wallet.service.refreshBalance()
    await storage.upsertOrders('acct-a', [
      {
        orderId: 'ord-a-1',
        planId: 'plan-1',
        status: 'paid',
        amountYuan: 19,
        payUrl: null,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
        revision: 1,
      },
    ])
    await storage.writeIdempotency('acct-a', {
      idemKey: 'callback:cb-a-1',
      kind: 'callback',
      status: 'settled',
      payload: { orderId: 'ord-a-1' },
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    })

    assert.equal(await accounts.sessionProvider.getModelApiKey(), 'sk-acct-a-secret')

    // Logout A
    await accounts.service.logout()
    assert.equal(accounts.sessionProvider.getAccountId(), null)
    assert.equal(accounts.readAccountId(), null)
    assert.equal(accounts.readAccessToken(), null)
    assert.equal(await accounts.sessionProvider.getModelApiKey(), null)

    // Login B
    await accounts.service.login({ email: 'b@example.com', password: 'pw' })
    assert.equal(accounts.sessionProvider.getAccountId(), 'acct-b')
    assert.equal(await accounts.sessionProvider.getModelApiKey(), null)
    assert.equal(await storage.readBalanceCache('acct-b'), null)
    assert.deepEqual(await storage.listCachedOrders('acct-b'), [])
    assert.equal(await storage.readIdempotency('acct-b', 'callback:cb-a-1'), null)
    // A's wallet_cache & orders_cache were cleared on logout
    assert.equal(await storage.readBalanceCache('acct-a'), null)
    assert.deepEqual(await storage.listCachedOrders('acct-a'), [])
  })

  it('3. S7 checkout return triggers mandatory wallet.refreshBalance() with 0 calls to POST /api/v1/redeem', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const clock = { nowMs: () => 1_700_000_000_000 }
    const secureStore = createMemorySecureStore()
    const checkout = createRealCheckoutPort()

    const network = createScriptedNetwork(async (req) => {
      const url = new URL(req.url)
      if (url.pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-s7',
              refresh_token: 'rt-s7',
              expires_in: 3600,
              user: { id: 'acct-s7', email: 's7@example.com', username: 'S7' },
            },
          },
        }
      }
      if (url.origin === PAY_BASE && url.pathname === '/api/v1/pay-link') {
        return {
          status: 200,
          body: { ok: true, url: 'https://shop.example.test/checkout/123', note: 'pay' },
        }
      }
      if (url.origin === CONSUME_BASE && url.pathname === '/api/v1/user/profile') {
        return {
          status: 200,
          body: { code: 0, message: 'ok', data: { id: 'acct-s7', email: 's7@example.com', balance: 99.5 } },
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`)
    })

    const env = await assembleFullMobileEnvironment({
      platform: 'android',
      driver,
      network,
      secureStore,
      files: createStubFilesPort(),
      adapters: createStubPlatformAdapters(),
      baseUrl: CONSUME_BASE,
      payBaseUrl: PAY_BASE,
      billingCheckout: checkout,
      clock: { now: () => 1_700_000_000_000 },
    })
    const root = composeRoot(env)

    await root.features.accounts.service.login({ email: 's7@example.com', password: 'pw' })
    const startRes = await root.features.purchases.service.startCheckout()
    assert.equal(startRes.ok, true)
    assert.deepEqual(checkout.openedUrls, ['https://shop.example.test/checkout/123'])

    await root.features.purchases.service.handleCheckoutReturn()

    const profileCalls = network.calls.filter((c) => c.url.includes('/api/v1/user/profile'))
    const redeemCalls = network.calls.filter((c) => c.url.includes('/api/v1/redeem'))
    assert.ok(profileCalls.length >= 1, 'handleCheckoutReturn must trigger wallet.refreshBalance()')
    assert.equal(redeemCalls.length, 0, 'S7: checkout return must make 0 calls to POST /api/v1/redeem')
    assert.equal(root.features.wallet.service.getSnapshot().balance.amountUsd, 99.5)
  })

  it('3b. directCheckoutUrl routes startCheckout directly to the configured shop URL with 0 /pay-link requests', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const secureStore = createMemorySecureStore()
    const checkout = createRealCheckoutPort()

    const network = createScriptedNetwork(async (req) => {
      const url = new URL(req.url)
      if (url.origin === CONSUME_BASE && url.pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-direct',
              refresh_token: 'rt-direct',
              expires_in: 3600,
              user: { id: 'acct-direct', email: 'direct@example.com', username: 'Direct' },
            },
          },
        }
      }
      if (url.origin === CONSUME_BASE && url.pathname === '/api/v1/keys') {
        return { status: 200, body: { code: 0, message: 'ok', data: { key: 'sk-direct-1' } } }
      }
      if (url.origin === PAY_BASE && url.pathname === '/api/v1/pay-link') {
        throw new Error('directCheckoutUrl must skip /api/v1/pay-link')
      }
      if (url.origin === PAY_BASE && url.pathname === '/api/v1/payment/orders/my') {
        return { status: 200, body: { orders: [], total: 0 } }
      }
      if (url.origin === CONSUME_BASE && url.pathname === '/api/v1/user/profile') {
        return {
          status: 200,
          body: { code: 0, message: 'ok', data: { id: 'acct-direct', email: 'direct@example.com', balance: 42 } },
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`)
    })

    const env = await assembleFullMobileEnvironment({
      platform: 'android',
      driver,
      network,
      secureStore,
      files: createStubFilesPort(),
      adapters: createStubPlatformAdapters(),
      baseUrl: CONSUME_BASE,
      payBaseUrl: PAY_BASE,
      directCheckoutUrl: 'https://wzyp.cn/shop/DIWOOHLR',
      billingCheckout: checkout,
      clock: { now: () => 1_700_000_000_000 },
    })
    const root = composeRoot(env)

    await root.features.accounts.service.login({ email: 'direct@example.com', password: 'pw' })
    const startRes = await root.features.purchases.service.startCheckout()
    assert.equal(startRes.ok, true)
    assert.deepEqual(checkout.openedUrls, ['https://wzyp.cn/shop/DIWOOHLR'])
    assert.equal(network.calls.some((c) => c.url.includes('pay-link')), false)

    await root.features.purchases.service.handleCheckoutReturn()
    assert.equal(root.features.wallet.service.getSnapshot().balance.amountUsd, 42)
  })

  it('4. S5 crash/restart SQLite hydration restores orders and deduplicates callbacks', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const clock = { nowMs: () => 1_700_000_000_000 }
    const storage = createSqlBillingStorage(driver, clock)
    const secureStore = createMemorySecureStore()
    const checkout = createRealCheckoutPort()

    const network = createScriptedNetwork(async (req) => {
      const url = new URL(req.url)
      if (url.pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          body: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-s5',
              refresh_token: 'rt-s5',
              expires_in: 3600,
              user: { id: 'acct-s5', email: 's5@example.com', username: 'S5' },
            },
          },
        }
      }
      if (url.origin === PAY_BASE && url.pathname === '/api/v1/payment/orders/my') {
        return {
          status: 200,
          body: {
            ok: true,
            orders: [
              {
                order_id: 'ord-501',
                plan_id: 'pro-monthly',
                status: 'paying',
                amount_yuan: 29,
                pay_url: 'https://shop.example.test/ord-501',
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
              },
            ],
            total: 1,
          },
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`)
    })

    const accounts = createMobileAccountsBundle({
      network,
      secureStore,
      baseUrl: CONSUME_BASE,
      clock,
    })
    await accounts.service.login({ email: 's5@example.com', password: 'pw' })
    await accounts.service.setModelKey('sk-s5-key')

    let balanceRefreshCalls = 0
    // 回调面已从容器视图摘掉（PurchasesServiceView 不含 applyVerifiedCallback）：本段验的是**领域行为**
    // （幂等落盘 / 重启后去重），所以走具名受信端口构造完整服务；容器可调的入口另有用例守。
    const purchases1 = createTrustedPurchasesService({
      network,
      baseUrl: PAY_BASE,
      session: accounts.sessionProvider,
      storage,
      checkout,
      clock,
      onBalanceRefreshRequested: async () => {
        balanceRefreshCalls += 1
      },
    })

    const listRes = await purchases1.refreshOrders()
    assert.equal(listRes.ok, true)
    assert.equal(purchases1.getOrders().length, 1)

    const cb = {
      callbackId: 'cb-unique-501',
      orderId: 'ord-501',
      paidAtMs: 1_700_000_005_000,
      paidYuan: 29,
      signatureVerified: true,
    }
    const firstOutcome = await purchases1.applyVerifiedCallback(cb)
    assert.equal(firstOutcome.applied, true)
    assert.equal(firstOutcome.reason, 'applied')
    assert.equal(balanceRefreshCalls, 1)

    await purchases1.recordCompensation('ord-501', [
      { code: 'queryOrderAgain', note: 'check order' },
    ])
    purchases1.dispose()

    // Simulate app crash & restart: brand new storage + PurchasesService over the SAME SQLite driver
    const storage2 = createSqlBillingStorage(driver, clock)
    const purchases2 = createTrustedPurchasesService({
      network,
      baseUrl: PAY_BASE,
      session: accounts.sessionProvider,
      storage: storage2,
      checkout,
      clock,
      onBalanceRefreshRequested: async () => {
        balanceRefreshCalls += 1
      },
    })

    await purchases2.hydrateFromStorage()
    const restoredOrders = purchases2.getOrders()
    assert.equal(restoredOrders.length, 1)
    assert.equal(restoredOrders[0].orderId, 'ord-501')
    assert.equal(restoredOrders[0].status, 'paid')
    assert.equal(purchases2.getCompensations().length, 1)

    // Replay same callbackId after restart -> must dedupe from SQLite billing_idempotency
    const replayOutcome = await purchases2.applyVerifiedCallback(cb)
    assert.equal(replayOutcome.applied, false)
    assert.equal(replayOutcome.reason, 'duplicate')
    assert.equal(balanceRefreshCalls, 1)
  })

  it('5. S1 fake checkout guard throws FakeCheckoutPortForbiddenError in production assembly', async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver)
    const clock = { nowMs: () => 1_700_000_000_000 }
    const storage = createSqlBillingStorage(driver, clock)
    const secureStore = createMemorySecureStore()
    const network = createScriptedNetwork(async () => ({ status: 200, body: {} }))

    const accounts = createMobileAccountsBundle({
      network,
      secureStore,
      baseUrl: CONSUME_BASE,
      clock,
    })

    const fakeCheckout = {
      isFake: true,
      openCheckout: async () => ({ opened: true }),
    }

    assert.throws(
      () =>
        createMobilePurchasesBundle({
          network,
          baseUrl: PAY_BASE,
          session: accounts.sessionProvider,
          storage,
          checkout: fakeCheckout,
          clock,
          onBalanceRefreshRequested: async () => {},
        }),
      FakeCheckoutPortForbiddenError,
    )

    await assert.rejects(
      () =>
        assembleFullMobileEnvironment({
          platform: 'android',
          driver,
          network,
          secureStore,
          files: createStubFilesPort(),
          adapters: createStubPlatformAdapters(),
          baseUrl: CONSUME_BASE,
          payBaseUrl: PAY_BASE,
          billingCheckout: fakeCheckout,
          clock: { now: () => 1_700_000_000_000 },
        }),
      FakeCheckoutPortForbiddenError,
    )
  })
})
