// [layer: unit | Real account service and credential store over in-memory Secure KV]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { clearSessionOnInstallUpgrade, INSTALL_BUILD_KEY } = await loadTsModule('apps/mobile/src/shell/bootController.ts')
const { restoreAccountSessionFromContainer } = await loadTsModule('apps/mobile/src/shell/rootLayoutWiring.ts')
const { createAccountsService } = await loadTsModule('packages/account/src/service.ts')
const { createSecureSessionStore } = await loadTsModule('packages/account/src/store/secureSessionStore.ts')

const session = (accountId, token = 'old') => ({
  identity: { accountId, email: `${accountId}@example.test`, displayName: accountId },
  token: { accessToken: token, refreshToken: `${token}-refresh`, expiresAtMs: 9999999999999 },
})

const fixture = async (ids = ['first', 'second']) => {
  const values = new Map([[INSTALL_BUILD_KEY, 'old-build'], ['device-chat', 'device conversation']])
  const hooks = {}
  const secureStore = {
    async get(key) {
      await hooks.get?.(key)
      return values.get(key) ?? null
    },
    async set(key, value) {
      await hooks.set?.(key)
      values.set(key, value)
    },
    async remove(key) {
      await hooks.remove?.(key)
      values.delete(key)
    },
  }
  const store = createSecureSessionStore(secureStore)
  for (const id of ids) {
    await store.writeSession(session(id))
    await store.writeModelKey(id, `old-key-${id}`)
  }
  const createService = () => createAccountsService({
    store,
    cache: { clearAccount: async () => assert.fail('upgrade cleanup must not touch chat/cache') },
    gateway: {
      async login() {
        const fresh = session('second', 'fresh')
        return { kind: 'ok', value: { identity: fresh.identity, ...fresh.token } }
      },
    },
  })
  const service = createService()
  const container = { ports: { secureStore }, features: { accounts: { service } } }
  return { values, hooks, store, service, container, createService }
}

const deferred = () => {
  let resolve
  const promise = new Promise((settle) => { resolve = settle })
  return { promise, resolve }
}

const login = (service) => service.login({ email: 'second@example.test', password: 'test' })

test('upgrade removes every indexed account credential and preserves device chat', async () => {
  const { container, store, values, createService } = await fixture()
  assert.equal(await clearSessionOnInstallUpgrade(container, 'new-build'), 'cleared')
  assert.deepEqual(await store.listAccountIds(), [])
  for (const id of ['first', 'second']) {
    assert.equal(await store.readSession(id), null)
    assert.equal(await store.readModelKey(id), null)
  }
  assert.equal((await createService().restoreLastSession()).ok, false)
  assert.equal(values.get('device-chat'), 'device conversation')
  assert.equal(values.get(INSTALL_BUILD_KEY), 'new-build')
})

test('partial credential deletion leaves the old marker and can retry on next boot', async () => {
  const { container, values, hooks, store, createService } = await fixture()
  hooks.remove = (key) => {
    if (key.endsWith(':second')) throw new Error('injected delete failure')
  }
  const outcome = await clearSessionOnInstallUpgrade(container, 'new-build')
  assert.equal(values.get(INSTALL_BUILD_KEY), 'old-build')
  assert.equal(outcome, 'cleanup-failed')
  assert.equal(await store.readSession('first'), null)
  assert.deepEqual(await store.listAccountIds(), ['second'])
  delete hooks.remove
  container.features.accounts.service = createService()
  assert.equal(await clearSessionOnInstallUpgrade(container, 'new-build'), 'cleared')
  assert.deepEqual(await store.listAccountIds(), [])
  assert.equal(values.get(INSTALL_BUILD_KEY), 'new-build')
})

test('late marker read cannot delete a simultaneous login for an old account', async () => {
  const { hooks, service, store, container } = await fixture()
  const delayed = deferred()
  hooks.get = (key) => key === INSTALL_BUILD_KEY ? delayed.promise : undefined
  const upgrading = clearSessionOnInstallUpgrade(container, 'new-build')
  const loggingIn = login(service)
  delayed.resolve()
  assert.equal(await upgrading, 'cleared')
  assert.equal((await loggingIn).ok, true)
  assert.equal(service.sessionProvider.getAccessToken(), 'fresh')
  assert.equal((await store.readSession('second'))?.token.accessToken, 'fresh')
  assert.equal(await store.readModelKey('second'), null)
  assert.equal(await store.readSession('first'), null)
})

test('startup verification rejection arriving after login leaves the fresh session intact', async () => {
  const { container, service, store } = await fixture()
  const verifying = deferred()
  const response = deferred()
  container.features.accounts.gateway = {
    fetchProfile() {
      verifying.resolve()
      return response.promise
    },
  }
  const restoring = restoreAccountSessionFromContainer(container, 'old-build')
  await verifying.promise
  assert.equal((await login(service)).ok, true)
  response.resolve({ kind: 'failed', error: { kind: 'noSession' } })
  assert.deepEqual(await restoring, { status: 'none' })
  assert.equal(service.sessionProvider.getAccessToken(), 'fresh')
  assert.equal((await store.readSession('second'))?.token.accessToken, 'fresh')
})

test('marker write failure remains incomplete and does not allow a login that a later retry would erase', async () => {
  const { container, hooks, store, service, values } = await fixture()
  hooks.set = (key) => {
    if (key === INSTALL_BUILD_KEY) throw new Error('injected marker write failure')
  }
  assert.equal(await clearSessionOnInstallUpgrade(container, 'new-build'), 'marker-write-failed')
  assert.deepEqual(await store.listAccountIds(), [])
  assert.equal(values.get(INSTALL_BUILD_KEY), 'old-build')
  assert.equal((await login(service)).ok, false)
  delete hooks.set
  assert.equal(await clearSessionOnInstallUpgrade(container, 'new-build'), 'recorded')
  assert.equal((await login(service)).ok, true)
})

test('account index read failure cannot consume the marker or restore a remaining account', async () => {
  const { container, hooks, service, values } = await fixture()
  hooks.get = (key) => {
    if (key.endsWith(':index')) throw new Error('injected account index read failure')
  }
  assert.deepEqual(await restoreAccountSessionFromContainer(container, 'new-build'), { status: 'none' })
  assert.equal(values.get(INSTALL_BUILD_KEY), 'old-build')
  assert.equal(service.sessionProvider.getAccessToken(), null)
})

test('same-build startup preserves credentials while fresh install records the marker', async () => {
  const { container, store } = await fixture()
  assert.equal(await clearSessionOnInstallUpgrade(container, 'old-build'), 'skipped-same-build')
  assert.deepEqual(await store.listAccountIds(), ['first', 'second'])
  const fresh = await fixture([])
  fresh.values.delete(INSTALL_BUILD_KEY)
  assert.equal(await clearSessionOnInstallUpgrade(fresh.container, 'new-build'), 'recorded')
  assert.equal(fresh.values.get(INSTALL_BUILD_KEY), 'new-build')
})
