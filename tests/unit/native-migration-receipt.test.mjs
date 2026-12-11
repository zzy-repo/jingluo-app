import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createBridgeEnv } from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()
const { commitVerifiedNativeMigrationReceipt, readVerifiedNativeBridgeCommit } = await loadTsModule('apps/mobile/src/shell/adapters/nativeMigrationReceipt.ts')
const { createLegacyMigrationMarkerStore } = await loadTsModule('apps/mobile/src/shell/adapters/legacyMigrationBridge.ts')
const { createFreshInstallMarkerStore, runFirstRunGatedBoot } = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

const markerFixture = () => {
  let value = null
  return createLegacyMigrationMarkerStore({ read: async () => value, write: async (next) => { value = next }, now: () => 1234 })
}

test('native startup commits the receipt after accepting the migration outcome', () => {
  const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
  const migrationBranch = layout.slice(layout.indexOf("} else if (gate.path === 'legacy-data-found')"), layout.indexOf('  const adapterAppState'))
  assert.ok(/nativeBridge = await commitVerifiedNativeMigrationReceipt\(/.test(migrationBranch), 'accepted native migration must persist its receipt')
})

test('verified bridge receipt records the persisted attempt and matches it after reopening SQLite', async (t) => {
  const env = await createBridgeEnv({ seedMain: true })
  let reopened
  t.after(async () => { await reopened?.close(); await env.remove() })
  const result = await env.migrate()
  assert.equal(result.status, 'migrated')
  const last = (await env.journalOf()).journal.entries.at(-1)
  const marker = markerFixture()
  assert.equal((await marker.read()).status, 'absent')
  const expected = await commitVerifiedNativeMigrationReceipt(env.driver, { sourceVersion: last.sourceVersion, markerAttemptId: result.attemptId }, marker)
  assert.equal((await marker.read()).marker.attemptId, last.attemptId)
  assert.equal((await marker.read()).marker.targetSchemaVersion, last.targetVersion)
  assert.deepEqual(await commitVerifiedNativeMigrationReceipt(env.driver, expected, marker), expected)
  reopened = await env.restart()
  const gate = await runFirstRunGatedBoot({
    marker,
    freshInstall: createFreshInstallMarkerStore({ read: async () => null, write: async () => assert.fail('must not write a fresh install marker') }),
    probe: { probe: async () => assert.fail('receipt restart must not probe the legacy source') },
    target: { inspect: async () => ({ status: 'has-sessions', sessionCount: 1, detail: 'verified existing SQLite' }) },
    io: {
      open: async (options) => { assert.deepEqual(options, { expectInitialized: true }); return reopened.driver },
      initSchema: async () => {},
    },
  })
  assert.equal(gate.kind, 'opened')
  assert.equal(gate.path, 'already-migrated')
  assert.equal(gate.preflight.marker.marker.attemptId, expected.markerAttemptId)
  assert.equal((await readVerifiedNativeBridgeCommit(gate.driver, expected)).last.attemptId, last.attemptId)
  assert.equal((await reopened.journalOf()).journal.entries.length, 1)
})

test('wrong attempt, missing journal, or mismatched staging witness cannot write a receipt', async (t) => {
  const env = await createBridgeEnv({ seedMain: true })
  t.after(env.remove)
  const marker = markerFixture()
  await assert.rejects(commitVerifiedNativeMigrationReceipt(env.driver, { sourceVersion: 15 }, marker), /native-bridge-commit-unverified/)
  assert.equal((await env.migrate()).status, 'migrated')
  const { sourceVersion, sourceFingerprint } = (await env.journalOf()).journal.entries.at(-1)
  await assert.rejects(commitVerifiedNativeMigrationReceipt(env.driver, { sourceVersion, markerAttemptId: 'stale' }, marker), /native-bridge-commit-unverified/)
  await env.ports.staging.transaction(tx => tx.putMeta(env.modules.bridge.STAGING_META_KEYS.sourceFingerprint, sourceFingerprint + '-other'))
  await assert.rejects(commitVerifiedNativeMigrationReceipt(env.driver, { sourceVersion }, marker), /native-bridge-commit-unverified/)
  assert.equal((await marker.read()).status, 'absent')
})

test('an acknowledged but dropped receipt write cannot unlock startup', async (t) => {
  const env = await createBridgeEnv({ seedMain: true })
  t.after(env.remove)
  const result = await env.migrate()
  assert.equal(result.status, 'migrated')
  const { sourceVersion } = (await env.journalOf()).journal.entries.at(-1)
  let writes = 0
  const marker = createLegacyMigrationMarkerStore({
    read: async () => null,
    write: async () => { writes += 1 },
    now: () => 1234,
  })
  await assert.rejects(commitVerifiedNativeMigrationReceipt(env.driver, { sourceVersion, markerAttemptId: result.attemptId }, marker), /native-bridge-receipt-readback-failed/)
  assert.equal(writes, 1)
})
