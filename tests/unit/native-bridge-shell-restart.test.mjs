// Real file-backed SQLite, bridge, F15 ports and startup sequence. Device IO only is substituted.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createBridgeEnv, legacyExport, OLD_A, NEW_B, NEW_C, normalizeForCompare } from '../helpers/sqlite-bridge-host-env.mjs'
import { createWiringFixtures } from '../helpers/wiring-fixtures.mjs'

installTsResolve()
installEndpointsGlobals()
const { assembleFullMobileEnvironment, createDefaultSqliteSlotPorts } = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createLegacyReadProbePort } = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const { boot } = await loadTsModule('packages/infrastructure/src/migration/index.ts')

const host = () => {
  const { port: files } = createMemoryDurablePort()
  const keys = new Map()
  const { platformAdapters } = createWiringFixtures({ message: (op) => `unexpected ${op}` })
  const adapters = platformAdapters()
  adapters.lifecycle.subscribe = () => () => {}
  return { platform: 'android', files, durableFiles: files, adapters, network: {},
    baseUrl: 'https://example.invalid', readTombstones: async () => [],
    secureStore: { get: async (k) => keys.get(k) ?? null, set: async (k,v) => keys.set(k,v), remove: async (k) => keys.delete(k) } }
}

const launch = async (env, ports, nativeBridge, legacyProbe) => runStartupSequence({
  load: () => assembleFullMobileEnvironment({ ...ports, driver: env.driver, nativeBridge, legacyProbe }),
  hooks: { initializeEmptyDatabase: () => assert.fail('must never initialize an empty DB after migration') },
})
const foundProbe = () => {
  const dump = legacyExport()
  return createLegacyReadProbePort({ read: async () => ({ state: 'found', source: { schemaVersion: dump.version, stores: dump.stores } }) })
}
const expectReady = (result) => {
  assert.equal(result.state.kind, 'ready', JSON.stringify({ state: result.state, phases: result.boot?.phases }))
  assert.equal(result.boot.decision.state, 'migrated')
  assert.deepEqual(result.boot.phases, ['checking', 'normal'])
  assert.equal(result.boot.initializeEmptyDatabase, false)
}

test('native bridge success and same-file restart enter ready without F15 re-import; existing and imported conversations coexist', async (t) => {
  const env = await createBridgeEnv({ seedMain: true }); let reopened
  t.after(async () => { await reopened?.close(); await env.remove() })
  const ports = host()
  for (const expected of ['migrated', 'already-migrated']) {
    const current = reopened ?? env
    const bridge = await current.migrate()
    assert.equal(bridge.status, expected)
    const probe = foundProbe()
    const source = await probe.probe()
    const result = await launch(current, ports, { sourceVersion: source.version }, probe)
    expectReady(result)
    assert.equal((await result.container.features.boot.ports.source()).probe, 'ok')
    const f15 = createDefaultSqliteSlotPorts(current.driver)
    assert.equal((await boot.readJournal(f15.journalStore)).kind, 'absent', 'no second migration history')
    assert.equal((await current.journalOf()).journal.entries.length, 1)
    for (const session of [OLD_A, NEW_B, NEW_C]) {
      assert.deepEqual(await current.ports.repository.loadSession(session.id), normalizeForCompare(session))
    }
    if (!reopened) reopened = await env.restart()
  }
})

test('marker-only restart checks the local attempt and never treats the legacy source as absent', async (t) => {
  const env = await createBridgeEnv({ seedMain: true }); let reopened
  t.after(async () => { await reopened?.close(); await env.remove() })
  assert.equal((await env.migrate()).status, 'migrated')
  const { attemptId, sourceVersion } = (await env.journalOf()).journal.entries.at(-1)
  reopened = await env.restart()
  const noProbe = { probe: async () => assert.fail('marker must not probe WebView') }
  const ports = host()
  const passed = await launch(reopened, ports, { sourceVersion, markerAttemptId: attemptId }, noProbe)
  expectReady(passed)
  const source = await passed.container.features.boot.ports.source()
  assert.equal(source.probe, 'ok')
  assert.equal(source.recordCount, 2)
  const stale = await launch(reopened, ports, { sourceVersion, markerAttemptId: 'unrelated-attempt' }, noProbe)
  assert.equal(stale.state.kind, 'blocked')
  assert.match(stale.state.reason, /native-bridge-commit-unverified/)
})

test('bridge success cannot excuse an inconclusive probe, a corrupt F15 state, or missing staging evidence', async (t) => {
  const env = await createBridgeEnv({ seedMain: true }); t.after(env.remove)
  assert.equal((await env.migrate()).status, 'migrated')
  const opts = { sourceVersion: 15 }
  const ports = host()
  const unknown = await launch(env, ports, opts, { probe: async () => ({ status: 'probe-failed', reason: 'timeout' }) })
  assert.equal(unknown.state.kind, 'recovering')
  assert.match(unknown.boot.decision.reasons.join(','), /probe-failed/)
  const f15 = createDefaultSqliteSlotPorts(env.driver)
  await f15.stateStore.write(boot.STATE_KEY, '{')
  const badF15 = await launch(env, ports, opts, foundProbe())
  assert.equal(badF15.state.kind, 'recovering')
  assert.equal(badF15.boot.phase, 'read-only-safe-mode')
  assert.equal(await f15.stateStore.read(boot.STATE_KEY), '{')
  await env.ports.staging.transaction(tx => tx.putMeta(env.modules.bridge.STAGING_META_KEYS.committedAt, ''))
  const partial = await launch(env, ports, opts, foundProbe())
  assert.equal(partial.state.kind, 'blocked')
  assert.match(partial.state.reason, /native-bridge-commit-unverified/)
  assert.deepEqual(await env.ports.repository.loadSession(NEW_C.id), normalizeForCompare(NEW_C))
})
