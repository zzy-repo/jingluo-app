import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const modulePath = 'apps/mobile/src/shell/startupFeedbackDiagnostics.ts'

test('#295 preserves only allowlisted startup evidence and retry across process restart', async () => {
  const { createStartupFeedbackDiagnostics } = await loadTsModule(modulePath)
  let saved = null
  let now = 60_000
  const port = { get: async () => saved, set: async (_, value) => { saved = value } }
  const first = createStartupFeedbackDiagnostics(() => now)
  await first.attach(port)
  await first.record({ outcome: 'blocked', stage: 'assemble', failureCode: 'legacy-store-probe-failed', buildVersion: '2.0.3', buildNumber: '55', legacyProbe: {
    nativeBridgeCode: 'header-too-large', nativeStage: 'webview-exchange', observedBytes: 9_000_568, limitBytes: 8_388_608,
    gateTrace: ['probe-legacy-store', 'C:/secret.db'], nativeReason: 'private chat text',
  }, error: 'raw error' })
  assert.ok(saved)
  assert.doesNotMatch(saved, /secret|private chat|raw error/)
  now += 60_000
  const reopened = createStartupFeedbackDiagnostics(() => now)
  await reopened.attach(port)
  await reopened.record({ outcome: 'ready', retry: true, isolated: true })
  const [failure, retry] = reopened.entries()
  assert.equal(failure.stage, 'assemble')
  assert.equal(failure.failureCode, 'legacy-store-probe-failed')
  assert.equal(failure.legacyProbe.nativeBridgeCode, 'header-too-large')
  assert.equal(failure.legacyProbe.observedBytes, 9_000_568)
  assert.equal(failure.legacyProbe.limitBytes, 8_388_608)
  assert.equal(failure.buildNumber, '55')
  assert.equal(retry.outcome, 'ready')
  assert.equal(retry.isolated, true)
  assert.equal(retry.retry, true)
  now += 86_400_001
  assert.deepEqual(reopened.entries(), [])
})

test('#295 storage failure retains safe process-local diagnostics without throwing', async () => {
  const { createStartupFeedbackDiagnostics } = await loadTsModule(modulePath)
  const diagnostics = createStartupFeedbackDiagnostics(() => 60_000)
  const fail = async () => { throw new Error('private path') }
  await diagnostics.attach({ get: fail, set: fail })
  await diagnostics.record({ outcome: 'blocked', failureCode: 'C:/private', buildVersion: 'secret' })
  assert.equal(diagnostics.entries()[0].failureCode, 'unknown')
  assert.equal(diagnostics.entries()[0].buildVersion, null)
})

test('#295 Help diagnostics exposes startup failure while native storage is stalled', async () => {
  const { startupFeedbackDiagnostics } = await loadTsModule(modulePath)
  const { recentBugDiagnostics } = await loadTsModule('apps/mobile/src/shell/recentBugDiagnostics.ts')
  let release
  const get = () => new Promise((resolve) => { release = resolve })
  const attached = startupFeedbackDiagnostics.attach({ get, set: async () => {} })
  await Promise.resolve()
  const persisted = startupFeedbackDiagnostics.record({ outcome: 'blocked', stage: 'assemble', failureCode: 'legacy-store-probe-failed' })
  assert.equal(recentBugDiagnostics.hasRecent(), true)
  assert.equal(JSON.parse(recentBugDiagnostics.text()).startup[0].stage, 'assemble')
  release(null)
  await Promise.all([attached, persisted])
})
