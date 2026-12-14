import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { applyTombstoneSchema, createSqliteScopeOwnership } = await loadTsModule(
  'packages/infrastructure/src/storage/tombstone/index.ts',
)
const { createSqliteTargetReadBackPort, createSqliteTargetProbePort } = await loadTsModule(
  'packages/infrastructure/src/migration/bridge/sqliteTargetPorts.ts',
)
const { verifyTargetReadBack } = await loadTsModule('packages/infrastructure/src/migration/bridge/readBack.ts')
const { webCryptoSha256 } = await loadTsModule('packages/infrastructure/src/migration/bridge/nativeRuntime.ts')
const { createScopedSessionStore } = await loadTsModule('apps/mobile/src/shell/accountScopeGuard.ts')
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')

test('saveSessionsBatch and loadSessionsBatch preserve unknown fields, branches, and existing live sessions', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1000 })
  await applyTombstoneSchema(driver)

  const ownership = createSqliteScopeOwnership({ driver })
  await ownership.ensureSchema()
  const store = createScopedSessionStore({
    store: createMobileSessionStore(driver, { now: () => 1000 }),
    readScopeId: () => 'acct-batch-test',
    ownership,
    now: () => 1000,
  })

  await store.saveSession({
    id: 'live-1',
    title: 'Active Chat',
    createdAt: 100,
    updatedAt: 200,
    rootMessageId: 'm1',
    messages: [
      { id: 'm1', role: 'user', parentId: null, selectedChildId: 'm2', createdAt: 101, content: 'Hello', files: [] },
      { id: 'm2', role: 'assistant', parentId: 'm1', createdAt: 102, status: 'done', blocks: [{ type: 'text', text: 'Hi!' }] },
    ],
  })

  const batch = Array.from({ length: 12 }, (_, idx) => ({
    id: `imp-${idx}`,
    title: `Imported ${idx}`,
    createdAt: 1000 + idx,
    updatedAt: 2000 + idx,
    rootMessageId: 'u1',
    customEnvelopeFlag: `env-${idx}`,
    messages: [
      {
        id: 'u1',
        role: 'user',
        parentId: null,
        selectedChildId: 'a1-b2',
        createdAt: 1001,
        content: `Question ${idx}`,
        customMsgField: idx,
        files: [],
      },
      {
        id: 'a1-b1',
        role: 'assistant',
        parentId: 'u1',
        createdAt: 1002,
        status: 'done',
        blocks: [{ type: 'text', text: 'Draft 1', extraBlockMeta: true }],
      },
      {
        id: 'a1-b2',
        role: 'assistant',
        parentId: 'u1',
        createdAt: 1003,
        status: 'done',
        blocks: [{ type: 'text', text: `Selected branch ${idx}`, extraBlockMeta: 'kept' }],
      },
    ],
  }))

  await store.saveSessionsBatch(batch)
  const loadedMap = await store.loadSessionsBatch(['live-1', 'imp-0', 'imp-11', 'missing-id'])
  assert.equal(loadedMap.size, 3)
  assert.equal(loadedMap.has('missing-id'), false)
  assert.deepEqual(loadedMap.get('imp-0'), batch[0])
  assert.deepEqual(loadedMap.get('imp-11'), batch[11])
})

test('readBack and probe ports automatically fall back when loadSession is overridden on a spread port', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1000 })
  await applyTombstoneSchema(driver)
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })

  const s1 = {
    id: 'rb-1',
    title: 'One',
    createdAt: 10,
    updatedAt: 20,
    messages: [{ id: 'm1', role: 'user', createdAt: 11, content: 'Authentic 1', files: [] }],
  }
  const s2 = {
    id: 'rb-2',
    title: 'Two',
    createdAt: 30,
    updatedAt: 40,
    messages: [{ id: 'm2', role: 'user', createdAt: 31, content: 'Authentic 2', files: [] }],
  }
  await repo.saveSessionsBatch([s1, s2])

  const baseReadBack = createSqliteTargetReadBackPort(driver)
  const tamperedReadBack = {
    ...baseReadBack,
    loadSession: async (id) => {
      const actual = await baseReadBack.loadSession(id)
      return id === 'rb-2'
        ? { ...actual, messages: [{ ...actual.messages[0], content: 'Tampered!' }] }
        : actual
    },
  }
  const report = await verifyTargetReadBack({
    readBack: tamperedReadBack,
    checksum: { sha256: webCryptoSha256 },
    expected: { sessions: [s1, s2] },
  })
  assert.equal(report.ok, false)
  assert.equal(report.checks.find((c) => c.id === 'readback-message-content')?.ok, false)

  const probe = createSqliteTargetProbePort(driver)
  const found = await probe.existingSessions(['rb-1', 'rb-2', 'rb-none'])
  assert.deepEqual(Object.keys(found).sort(), ['rb-1', 'rb-2'])
})

test('revision isolatedTransaction lets urgent foreground writes preempt queued background imports', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1000 })
  const revision = createRevisionStore({ driver })
  await revision.ensure()

  const order = []
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })

  const tx1 = revision.isolatedTransaction(async () => {
    order.push('bg-1-start')
    await firstGate
    order.push('bg-1-end')
  }, { priority: 'background' })

  await new Promise((r) => setTimeout(r, 10))

  const tx2 = revision.isolatedTransaction(async () => {
    order.push('bg-2')
  }, { priority: 'background' })

  const txUrgent = revision.isolatedTransaction(async () => {
    order.push('fg-urgent')
  }, { priority: 'urgent' })

  releaseFirst()
  await Promise.all([tx1, tx2, txUrgent])
  assert.deepEqual(order, ['bg-1-start', 'bg-1-end', 'fg-urgent', 'bg-2'])
})
