// [layer: unit | 依赖: Node + 内存桩]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'

// Run the production managed-key block without loading unrelated mobile adapters.
const source = await readFile(new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url), 'utf8')
const start = source.indexOf('   * 托管 Key 的**自动领取**')
const end = source.indexOf('  const readManagedModelDirectory =', start)
assert.ok(start >= 0 && end > start, 'production managed-key block boundaries must exist')
const block = source.slice(start, end)
const assemble = new Function(
  'accounts', 'models', 'input', 'nowMs', 'createConsumeCommercialGateway',
  'isManagedModelSource', 'managedKeyFailureNote', 'console',
  stripTypeScriptTypes(block.slice(block.indexOf('  let '))) + '\nreturn readModelApiKey',
)

const found = (secret) => ({ ok: true, value: { secret } })
const missing = { ok: false, error: { kind: 'not-found', status: 404 } }
const failed = { ok: false, error: { kind: 'network', status: null } }
const flush = () => new Promise((resolve) => setImmediate(resolve))

function harness({ fetch, claim, read } = {}) {
  const calls = []
  let current = { epoch: 1, token: 'jwt-a', key: null }
  const accounts = {
    service: {
      getSnapshot: () => ({ epoch: current.epoch }),
      async setModelKey(secret) {
        calls.push(['write', current.token, secret])
        current.key = secret
        return { ok: true }
      },
    },
    sessionProvider: {
      getAccessToken: () => current.token,
      getModelApiKey: async () => read ? read(current.key) : current.key,
    },
  }
  const readKey = assemble(
    accounts, { selection: { read: async () => null } }, {}, () => 1_000_000,
    ({ accessToken }) => ({
      fetchManagedKey() {
        const token = accessToken()
        calls.push(['fetch', token])
        return fetch?.(token) ?? found(`key-${token}`)
      },
      claimManagedKey() {
        const token = accessToken()
        calls.push(['claim', token])
        return claim?.(token) ?? found(`claimed-${token}`)
      },
    }),
    () => true, () => '', { warn() {} },
  )
  return { calls, readKey, switchTo: (session) => { current = session } }
}

const accountB = (key = null) => ({ epoch: 2, token: 'jwt-b', key })

test('a stale fetch cannot write its key and does not block the next session', async () => {
  const a = Promise.withResolvers()
  const b = Promise.withResolvers()
  const h = harness({ fetch: (token) => token === 'jwt-a' ? a.promise : b.promise })
  const old = h.readKey()
  await flush()
  h.switchTo(accountB())
  const next = h.readKey()
  await flush()
  a.resolve(found('key-a'))
  assert.equal(await old, null)
  const joined = h.readKey()
  await flush()
  b.resolve(found('key-b'))
  assert.deepEqual(await Promise.all([next, joined]), ['key-b', 'key-b'])
  assert.deepEqual(h.calls, [['fetch', 'jwt-a'], ['fetch', 'jwt-b'], ['write', 'jwt-b', 'key-b']])
})

test('a stale missing result cannot claim under a later epoch even with the same JWT', async () => {
  const a = Promise.withResolvers()
  const h = harness({ fetch: () => a.promise })
  const old = h.readKey()
  await flush()
  h.switchTo({ epoch: 2, token: 'jwt-a', key: 'current-key' })
  a.resolve(missing)
  assert.equal(await old, null)
  assert.deepEqual(h.calls, [['fetch', 'jwt-a']])
})

test('a claim sent with the initiating JWT cannot write or return after refresh', async () => {
  const a = Promise.withResolvers()
  const h = harness({ fetch: () => missing, claim: () => a.promise })
  const old = h.readKey()
  await flush()
  h.switchTo({ epoch: 1, token: 'jwt-refreshed', key: 'current-key' })
  a.resolve(found('claimed-a'))
  assert.equal(await old, null)
  assert.deepEqual(h.calls, [['fetch', 'jwt-a'], ['claim', 'jwt-a']])
})

test('a failed attempt cools down only its initiating session', async () => {
  const h = harness({ fetch: (token) => token === 'jwt-a' ? failed : found('key-b') })
  assert.equal(await h.readKey(), null)
  assert.equal(await h.readKey(), null)
  h.switchTo(accountB())
  assert.equal(await h.readKey(), 'key-b')
  assert.deepEqual(h.calls, [['fetch', 'jwt-a'], ['fetch', 'jwt-b'], ['write', 'jwt-b', 'key-b']])
})

test('a cached key read crossing an account switch is discarded', async () => {
  const read = Promise.withResolvers()
  const h = harness({ read: () => read.promise })
  const old = h.readKey()
  h.switchTo(accountB())
  read.resolve('cached-a')
  assert.equal(await old, null)
  assert.deepEqual(h.calls, [])
})
