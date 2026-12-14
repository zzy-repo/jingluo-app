import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const {
  createPersistedRecordedUsageStore,
  createRecordedUsageRegistry,
  fetchRecordedUsage,
  formatUsageAmount,
  parseRecordedUsage,
} = await loadTsModule('apps/mobile/src/shell/adapters/recordedUsage.ts')

const row = {
  input_tokens: 21, output_tokens: 50, cache_read_tokens: 3, cache_creation_tokens: 0,
  billing_tokens: { input: '10.250', output: '5.25' },
  pricing: { currency: 'USD', unit: 'per_1m_tokens', input: '1.25' },
  recorded_token_costs: { currency: 'USD', unit: 'per_request', input: '0.0000015', output: '0.0000025', cache_read: 2e-7, cache_write: 0 },
  total_cost: '0.0000042', actual_cost: '0.00000042',
}

test('formats small estimated costs in decimal USD without scientific notation', () => {
  assert.equal(formatUsageAmount(2e-7, 'USD'), '$0.0000002 USD')
  assert.equal(formatUsageAmount(0, 'USD'), '$0 USD')
  assert.equal(formatUsageAmount(0.1 + 0.2, 'USD'), '$0.3 USD')
  assert.equal(formatUsageAmount('0.00000122', 'CNY'), '¥0.00000122')
  assert.equal(formatUsageAmount('0.00000122489', 'CNY'), '¥0.00000122')
  assert.equal(formatUsageAmount('0.000182948271', 'CNY'), '¥0.000183')
  assert.equal(formatUsageAmount('0.002600', 'CNY'), '¥0.0026')
})

test('uses the managed CNY fallback and respects explicit legacy currencies', () => {
  assert.equal(parseRecordedUsage({ total_cost: '0.31' }, 'CNY')?.currency, 'CNY')
  const receipt = parseRecordedUsage({ total_cost: '0.31', currency: 'RMB', pricing: { currency: 'USD', unit: 'per_1m_tokens', input: 1 } }, 'CNY')
  assert.equal(receipt?.currency, 'CNY')
  assert.deepEqual(receipt?.rates, [null, null, null, null])
  assert.equal(formatUsageAmount(receipt.totalCost, receipt.currency), '¥0.31')
  assert.equal(parseRecordedUsage({ total_cost: '0.31', currency: 'USD' }, 'CNY')?.currency, 'USD')
  assert.equal(parseRecordedUsage({ total_cost: '0.31', currency: 'EUR' }, 'CNY'), null)
})

test('sums recorded decimal costs exactly and keeps actual separate', () => {
  assert.deepEqual(parseRecordedUsage({ data: row }), {
    currency: 'USD',
    tokenCost: '0.0000042', totalCost: '0.0000042', actualCost: '0.00000042',
    costs: ['0.0000015', '0.0000025', '0.0000002', '0'], tokens: ['21', '50', '3', '0'],
    billingTokens: ['10.25', '5.25', null, null], rates: ['1.25', null, null, null],
  })
  assert.equal(parseRecordedUsage({ ...row, recorded_token_costs: { ...row.recorded_token_costs, cache_write: null } }).tokenCost, null)
  assert.equal(parseRecordedUsage({ pricing: row.pricing }), null)
})

test('queries encoded client id, retries bounded 404 only and stops on scope changes', async () => {
  const paths = []
  const delays = []
  const response = () => Promise.resolve({ status: 200, text: async () => JSON.stringify(row) })
  const missing = { status: 404, text: async () => '' }
  const send = (path) => { paths.push(path); return paths.length < 3 ? Promise.resolve(missing) : response() }
  const result = await fetchRecordedUsage(send, 'round-123', () => true, async (ms) => { delays.push(ms) })
  assert.deepEqual(delays, [250, 750])
  assert.deepEqual(paths, Array(3).fill('/usage?request_id=client%3Around-123'))
  assert.equal(result.actualCost, '0.00000042')
  let current = true
  let calls = 0
  assert.equal(await fetchRecordedUsage(async () => { calls++; return missing }, 'scope', () => current, async () => { current = false }), null)
  assert.equal(calls, 1)
  calls = 0
  assert.equal(await fetchRecordedUsage(async () => { calls++; return { ...missing, status: 502 } }, 'scope', () => true, async () => {}), null)
  assert.equal(calls, 1)
})

test('only returns a registered receipt in its original account scope', async () => {
  const registry = createRecordedUsageRegistry()
  let current = true
  let loads = 0
  registry.register('reply', () => current, async () => { loads++; return parseRecordedUsage(row) })
  const first = registry.read('reply')
  assert.equal(registry.read('reply'), first)
  assert.equal((await first).totalCost, '0.0000042')
  assert.equal(loads, 1)
  current = false
  assert.equal(registry.read('reply'), undefined)
})

test('reopening an estimate can recover a delayed receipt', async () => {
  const registry = createRecordedUsageRegistry()
  const estimate = {
    catalogEstimate: true, tokenCost: null, totalCost: null, actualCost: null,
    costs: [], billingTokens: [], tokens: [], rates: ['1.25', null, null, null],
  }
  let loads = 0
  registry.register('reply', () => true, async () => ++loads === 1 ? estimate : parseRecordedUsage(row))
  assert.deepEqual(await registry.read('reply'), estimate)
  assert.equal((await registry.read('reply')).actualCost, '0.00000042')
})

test('persisted usage receipts survive app restart, enforce account isolation, and lock settled receipts', async () => {
  const disk = new Map()
  const readDisk = async (key) => disk.get(key) ?? null
  const writeDisk = async (key, val) => { disk.set(key, val) }
  let activeScope = 'account-1'
  let resolveCalls = 0
  const formalReceipt = parseRecordedUsage(row)

  // Session 1: persist settled receipt and an unqueried descriptor
  const store1 = createPersistedRecordedUsageStore({ read: readDisk, write: writeDisk, maxEntries: 3 })
  await store1.saveDescriptor('reply-settled', {
    accountScope: 'account-1',
    baseUrl: 'https://api.example.com',
    model: 'deepseek-v4.1-flash',
    clientRequestId: 'cid-settled',
    updatedAt: 100,
  })
  await store1.saveReceipt('reply-settled', 'account-1', formalReceipt)
  await store1.saveDescriptor('reply-deferred', {
    accountScope: 'account-1',
    baseUrl: 'https://api.example.com',
    model: 'deepseek-v4.1-flash',
    clientRequestId: 'cid-deferred',
    updatedAt: 101,
  })

  // Simulated App Restart: brand new store & registry backed by the same disk map
  const store2 = createPersistedRecordedUsageStore({ read: readDisk, write: writeDisk, maxEntries: 3 })
  const registry2 = createRecordedUsageRegistry({
    persistence: {
      store: store2,
      currentAccountScope: () => activeScope,
      resolvePersisted: async (rec) => {
        resolveCalls += 1
        assert.equal(rec.clientRequestId, 'cid-deferred')
        return formalReceipt
      },
    },
  })

  // 1. Settled receipt returns offline without any network call
  const restored = await registry2.read('reply-settled')
  assert.equal(restored?.actualCost, '0.00000042')
  assert.equal(resolveCalls, 0)

  // 2. Unclicked round queries by persisted clientRequestId on first open, then locks receipt on disk
  const fetchedAfterRestart = await registry2.read('reply-deferred')
  assert.equal(fetchedAfterRestart?.totalCost, '0.0000042')
  assert.equal(resolveCalls, 1)

  const store3 = createPersistedRecordedUsageStore({ read: readDisk, write: writeDisk, maxEntries: 3 })
  let resolveCalls3 = 0
  const registry3 = createRecordedUsageRegistry({
    persistence: {
      store: store3,
      currentAccountScope: () => activeScope,
      resolvePersisted: async () => { resolveCalls3 += 1; return null },
    },
  })
  assert.equal((await registry3.read('reply-deferred'))?.actualCost, '0.00000042')
  assert.equal(resolveCalls3, 0)

  // 3. Cross-account / logout isolation blocks reading another account's receipts
  activeScope = 'account-2'
  assert.equal(await registry3.read('reply-settled'), null)
  activeScope = 'guest'
  assert.equal(await registry3.read('reply-deferred'), null)

  // 4. Corrupted JSON gracefully degrades and LRU eviction caps entry count
  disk.set('broken-key', '{not-valid-json')
  const brokenStore = createPersistedRecordedUsageStore({ read: readDisk, write: writeDisk, storageKey: 'broken-key', maxEntries: 2 })
  assert.equal(await brokenStore.get('any'), null)
  await brokenStore.saveDescriptor('k1', { accountScope: 'a', baseUrl: 'https://x', model: 'm', updatedAt: 1 })
  await brokenStore.saveDescriptor('k2', { accountScope: 'a', baseUrl: 'https://x', model: 'm', updatedAt: 2 })
  await brokenStore.saveDescriptor('k3', { accountScope: 'a', baseUrl: 'https://x', model: 'm', updatedAt: 3 })
  assert.equal(await brokenStore.get('k1'), null)
  assert.equal((await brokenStore.get('k3'))?.model, 'm')
})
