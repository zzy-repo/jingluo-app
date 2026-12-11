// [layer: unit | 依赖: 无（注入端口） | 耗时: <5s]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createAccountSession } = await loadTsModule('apps/mobile/src/presentation/accounts/accountSession.ts')

const signedIn = (epoch, accountId) => ({ epoch, phase: 'signedIn', identity: { accountId } })
const failure = { ok: false, error: { kind: 'network', i18nKey: 'consumeErrNetwork' } }

function createHarness() {
  const initial = signedIn(1, 'A')
  let current = initial
  let complete
  const pending = new Promise((resolve) => { complete = resolve })
  const logouts = []
  const session = createAccountSession({
    nowMs: () => 0,
    accounts: {
      getSnapshot: () => current,
      register: () => pending,
      revokeAllSessions: () => pending,
      logout: async () => {
        logouts.push(current.identity?.accountId)
        current = { epoch: current.epoch + 1, phase: 'signedOut', identity: null }
        return current
      },
    },
  })
  return { initial, session, complete, logouts, setCurrent: (snapshot) => { current = snapshot } }
}

for (const accountId of ['B', 'A']) {
  test(`late registration cleanup preserves a newer session for ${accountId}`, async () => {
    const { initial, session, complete, logouts, setCurrent } = createHarness()
    const pending = session.signUp({}, { autoSignIn: false })
    complete({ ok: true, snapshot: initial })
    const later = signedIn(3, accountId)
    setCurrent(later)
    assert.equal((await pending).result.ok, true)
    assert.equal(session.getSnapshot(), later)
    assert.deepEqual(logouts, [])
  })

  test(`late revoke failure preserves a newer session for ${accountId}`, async () => {
    const { session, complete, logouts, setCurrent } = createHarness()
    const pending = session.signOutAllDevices()
    const later = signedIn(3, accountId)
    setCurrent(later)
    complete(failure)
    assert.equal((await pending).i18nKey, failure.error.i18nKey)
    assert.equal(session.getSnapshot(), later)
    assert.deepEqual(logouts, [])
  })
}

test('registration without auto sign-in logs out the session it established', async () => {
  const { session, complete, logouts, setCurrent } = createHarness()
  const pending = session.signUp({}, { autoSignIn: false })
  const registered = signedIn(2, 'new')
  setCurrent(registered)
  complete({ ok: true, snapshot: registered })
  await pending
  assert.deepEqual(logouts, ['new'])
})

test('remote revoke failure still logs out the initiating session after same-epoch refresh', async () => {
  const { initial, session, complete, logouts, setCurrent } = createHarness()
  const pending = session.signOutAllDevices()
  setCurrent({ ...initial, token: { accessToken: 'refreshed' } })
  complete(failure)
  assert.deepEqual(await pending, { ok: true, remoteRevoked: false, i18nKey: failure.error.i18nKey })
  assert.deepEqual(logouts, ['A'])
})

const source = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('session loss has one logout path and preserves root diagnostics and compaction subscription', () => {
  const layout = source('apps/mobile/app/_layout.tsx')
  const callback = layout.slice(layout.indexOf('const handleSessionLost ='), layout.indexOf('const handleDegraded ='))
  assert.match(callback, /recentBugDiagnostics\.record\('accountSessionExpired'\)/)
  assert.match(callback, /setReauthPending\(true\)/)
  assert.doesNotMatch(callback, /\.(?:logout|handleSessionLost|syncScope)\(/)
  const adapter = source('apps/mobile/src/shell/adapters/accounts.ts')
  assert.match(adapter, /onSessionLost: \(\) => \{\s*void serviceRef\?\.handleSessionLost\(\)\s*input\.onSessionLost\?\.\(\)/)
  const assembly = source('apps/mobile/src/shell/adapters/productionAssembly.ts')
  assert.match(assembly, /onSessionChanged\(.*\{[\s\S]*?event\.type === 'signedOut'\) \{\s*syncCompactionScope\('account-logout'\)/)
})
