import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
const { canUseRecoveryWorkspaceFor, hasRecoveryWorkspace, openSelectedWorkspace, prepareRecoveryWorkspaceSchema, selectRecoveryWorkspace } = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')

const store = () => {
  const records = new Map()
  return {
    get: async (key) => records.get(key) ?? null,
    set: async (key, value) => { records.set(key, value) },
    remove: async (key) => { records.delete(key) },
    keys: async () => [...records.keys()],
  }
}

test('#293 known primary failure activates an independent workspace that can be reopened and explicitly selected again', async () => {
  const control = store()
  const oldRows = ['original']
  const recoveryRows = []
  let primaryReadable = false
  let primaryCalls = 0
  const options = {
    control,
    primary: async () => {
      primaryCalls++
      if (!primaryReadable) throw Object.assign(new Error(), { code: 'legacy-store-capability-blocked-backup-unknown' })
      return oldRows
    },
    isolated: async () => recoveryRows,
    onPrimaryFailure: (error) => canUseRecoveryWorkspaceFor(error.code),
  }
  const initial = await openSelectedWorkspace(options)
  assert.equal(initial.isolated, true)
  initial.value.push('new-chat')
  primaryReadable = true
  assert.deepEqual(await openSelectedWorkspace(options), { value: ['new-chat'], isolated: true })
  assert.equal(primaryCalls, 1, 'reopen must not probe original')
  await selectRecoveryWorkspace(control, false)
  assert.deepEqual(await openSelectedWorkspace(options), { value: ['original'], isolated: false })
  assert.equal(await hasRecoveryWorkspace(control), true)
  await selectRecoveryWorkspace(control, true)
  assert.deepEqual(await openSelectedWorkspace(options), { value: ['new-chat'], isolated: true })
})

test('#293 real isolated SQLite schema can reopen and refuses a future version without rewriting it', async (t) => {
  const isolated = createNodeSqliteDriver()
  t.after(() => isolated.close())
  await prepareRecoveryWorkspaceSchema(isolated)
  await prepareRecoveryWorkspaceSchema(isolated)
  const changeVersion = await isolated.prepare('UPDATE schema_tables SET schema_version = 999 WHERE table_name = ?')
  assert.equal((await changeVersion.run(['sessions'])).changes, 1)
  await assert.rejects(prepareRecoveryWorkspaceSchema(isolated), /isolation-schema-unsupported/)
  const version = await isolated.prepare('SELECT schema_version FROM schema_tables WHERE table_name = ?')
  assert.equal((await version.get(['sessions'])).schema_version, 999)
})

test('#293 unsupported failures and a failed selector write never activate writable fallback', async () => {
  const control = store()
  const failure = new Error('version-too-new')
  const options = { control, primary: async () => { throw failure }, isolated: async () => assert.fail('must not open'), onPrimaryFailure: () => false }
  await assert.rejects(openSelectedWorkspace(options), (error) => error === failure)
  await assert.rejects(openSelectedWorkspace({ ...options, onPrimaryFailure: () => true,
    control: { ...control, set: async () => { throw new Error('selector unavailable') } },
  }), /selector unavailable/)
  for (const code of ['unknown', 'version-too-new', 'legacy-store-present', 'legacy-store-unreadable-other']) {
    assert.equal(canUseRecoveryWorkspaceFor(code), false)
  }
})
