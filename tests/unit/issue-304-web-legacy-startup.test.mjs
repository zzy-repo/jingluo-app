// [layer: unit | production Web bridge + persistent memory SQL driver + isolated fake IndexedDB]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { seedLegacyIdb } from '../helpers/legacy-idb-seed.mjs'

installTsResolve()
installEndpointsGlobals()

const { runWebLegacyBridgeAtBoot } = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createAnnouncementGateBookStore, createAnnouncementReadStore } = await loadTsModule('apps/mobile/src/shell/adapters/announcements.ts')
const { markAnnouncementRead } = await loadTsModule('src/features/announcements/index.ts')
const { BRIDGE_JOURNAL_KEY } = await loadTsModule('packages/infrastructure/src/migration/bridge/journal.ts')
const { STAGING_META_TABLE, STAGING_ROWS_TABLE } = await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteStaging.ts')
const { createWebSqliteSnapshot } = await loadTsModule('apps/mobile/src/shell/adapters/webSqliteSnapshot.ts')
const { probeWebLegacyAbsence } = await loadTsModule('apps/mobile/src/shell/adapters/webPlatformPorts.ts')
const { createIdbByteStore } = await loadTsModule('src/services/platform/filePortIdb.ts')
const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createIdbLegacySource } = await loadTsModule('packages/infrastructure/src/migration/bridge/idbLegacySource.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const t0 = 1_700_000_000_000
const now = () => t0 + 42
const summary = { id: 'legacy-browser-1', title: '合成旧会话', createdAt: t0, updatedAt: t0 + 3 }
const messages = [
  { id: 'old-root', role: 'user', content: '旧版首问', createdAt: t0, selectedChildId: 'old-answer', files: [] },
  { id: 'old-answer', role: 'assistant', status: 'done', createdAt: t0 + 1, parentId: 'old-root', blocks: [{ type: 'text', text: '旧版回复' }] },
]
const session = { ...summary, rootMessageId: 'old-root', messages }
const stores = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'appAssets' },
]

const setup = async (t, { extraSessions = [], extraSummaries = [] } = {}) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage')
  const storage = {
    async estimate() {
      // Chromium's StorageManager performs a receiver check rather than behaving like an arrow-function mock.
      if (this !== storage) throw new TypeError('Illegal invocation')
      return { quota: 1 << 30, usage: 1 << 20 }
    },
  }
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: storage })
  t.after(() => {
    if (descriptor === undefined) delete globalThis.navigator.storage
    else Object.defineProperty(globalThis.navigator, 'storage', descriptor)
  })

  const hostStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const values = new Map([['chat-demo:locale', 'zh']])
  const localStorage = {
    get length() { return values.size },
    key: (i) => [...values.keys()][i] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage })
  t.after(() => {
    if (hostStorageDescriptor === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', hostStorageDescriptor)
  })

  const indexedDb = new IDBFactory()
  await seedLegacyIdb({ factory: indexedDb, dbName: 'chat-demo', version: 15, stores,
    data: { sessions: [session, ...extraSessions], sessionSummaries: [summary, ...extraSummaries] } })
  const open = async () => {
    const driver = createPersistentSqliteDriver(createWebSqliteSnapshot(createIdbByteStore({
      factory: indexedDb, dbName: 'chat-demo-sqlite',
    })))
    t.after(() => driver.close())
    await applySqliteSchema(driver, { now })
    return {
      driver,
      repo: createSqliteSessionRepository(driver, { now }),
      migrate: () => runWebLegacyBridgeAtBoot({ driver, indexedDb, now }),
    }
  }
  return { indexedDb, localStorage, open }
}

const assertMigrated = (result) => {
  assert.equal(result.status, 'migrated', JSON.stringify(result))
  assert.equal(result.applied.messages, 2)
  assert.equal(result.applied.blocks, 1)
}

test('Web v15 startup migrates via the production persisted driver; reopening loads the same chat', async (t) => {
  const { indexedDb, open } = await setup(t)
  const first = await open()
  assert.equal((await probeWebLegacyAbsence(indexedDb)).evidence, 'name-present-unproven')
  const result = await first.migrate()
  assertMigrated(result)
  assert.equal(result.applied.sessions, 1)
  assert.deepEqual(await first.repo.loadSession(session.id), session)
  await first.driver.close()

  const restarted = await open()
  assert.deepEqual(await restarted.migrate(), { status: 'already-migrated' })
  assert.deepEqual(await restarted.repo.loadSession(session.id), session)
  assert.equal((await (await restarted.driver.prepare('SELECT id FROM sessions')).all()).length, 1)
  assert.equal((await (await restarted.driver.prepare('SELECT id FROM messages')).all()).length, 2)
})

const acknowledge = async (localStorage) => {
  createAnnouncementGateBookStore(localStorage).write({ 'synthetic-important': now() })
  const read = await markAnnouncementRead('synthetic-important', { store: createAnnouncementReadStore(localStorage), total: 1 })
  assert.equal(read.ok, true)
}

const changeOldSession = async (indexedDb) => {
  const legacy = await new Promise((resolve, reject) => {
    const request = indexedDb.open('chat-demo')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    await new Promise((resolve, reject) => {
      const tx = legacy.transaction('sessions', 'readwrite')
      tx.objectStore('sessions').put({ ...session, title: 'changed source' })
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    legacy.close()
  }
}

test('Web restart after reading an important announcement keeps edits in the migrated main library', async (t) => {
  const { open, localStorage } = await setup(t)
  const first = await open()
  assertMigrated(await first.migrate())
  const edited = { ...session, title: 'edited in main library' }
  await first.repo.saveSession(edited)
  await acknowledge(localStorage)
  localStorage.setItem('chat-demo:locale', 'en')
  await first.driver.close()

  const restarted = await open()
  assert.deepEqual(await restarted.migrate(), { status: 'already-migrated' })
  assert.deepEqual(await restarted.repo.loadSession(session.id), edited)
  assert.equal(localStorage.getItem('chat-demo:locale'), 'en')
  assert.deepEqual(createAnnouncementReadStore(localStorage).read(), ['synthetic-important'])
  assert.deepEqual(createAnnouncementGateBookStore(localStorage).read(), { 'synthetic-important': now() })
})

test('Web restart still refuses an actual legacy source change with the announcement drift', async (t) => {
  const { indexedDb, open, localStorage } = await setup(t)
  const first = await open()
  assertMigrated(await first.migrate())
  await acknowledge(localStorage)
  await changeOldSession(indexedDb)
  await first.driver.close()

  const restarted = await open()
  const result = await restarted.migrate()
  assert.equal(result.status, 'refused', JSON.stringify(result))
  assert.equal(result.code, 'source-changed')
  assert.deepEqual(await restarted.repo.loadSession(session.id), session)
})

const removeMeta = async (driver, key) => await (await driver.prepare(`DELETE FROM ${STAGING_META_TABLE} WHERE key = ?`)).run([key])
const clearRow = async (driver, table, key) => await (await driver.prepare(`DELETE FROM ${STAGING_ROWS_TABLE} WHERE staging_table = ? AND row_key = ?`)).run([table, key])
for (const [fault, damage] of Object.entries({
  'missing commit marker': (driver) => removeMeta(driver, 'committed_at'),
  'missing journal': async (driver) => await (await driver.prepare('DELETE FROM settings WHERE key = ?')).run([`jingluo.migration.text:bridge:${BRIDGE_JOURNAL_KEY}`]),
  'missing frozen settings': (driver) => clearRow(driver, 'settings', 'chat-demo:locale'),
  'missing staged session': (driver) => clearRow(driver, 'sessions', session.id),
  'modified staged session payload': async (driver) => await (await driver.prepare(`UPDATE ${STAGING_ROWS_TABLE} SET payload = ? WHERE staging_table = ? AND row_key = ?`)).run([JSON.stringify({ ...session, title: 'changed staged title' }), 'sessions', session.id]),
  'mismatched stage fingerprint': async (driver) => await (await driver.prepare(`UPDATE ${STAGING_META_TABLE} SET value = ? WHERE key = ?`)).run(['0'.repeat(64), 'source_fingerprint']),
})) {
  test(`Web restart does not reimport after ${fault}`, async (t) => {
    const { open, localStorage } = await setup(t)
    const first = await open()
    assertMigrated(await first.migrate())
    const edited = { ...session, title: 'edited in main library' }
    await first.repo.saveSession(edited)
    await acknowledge(localStorage)
    await damage(first.driver)
    await first.driver.close()

    const restarted = await open()
    const result = await restarted.migrate()
    assert.equal(result.status, 'refused', JSON.stringify(result))
    assert.notEqual(result.code, 'source-changed', JSON.stringify(result))
    assert.deepEqual(await restarted.repo.loadSession(session.id), edited)
  })
}

test('Web v15 startup can swap ordinals in an existing session without a uniqueness collision', async (t) => {
  const { open } = await setup(t)
  const { driver, migrate, repo } = await open()
  await repo.saveSession({ ...session, messages: [...messages].reverse() })
  const move = await driver.prepare('UPDATE messages SET ordinal = ? WHERE id = ?')
  await move.run([1_000_000, 'old-root']) // Occupies the fixed-offset parking range.
  const readOrdinals = async () => await (await driver.prepare('SELECT id, ordinal FROM messages ORDER BY ordinal')).all()
  assert.deepEqual(await readOrdinals(), [{ id: 'old-answer', ordinal: 0 }, { id: 'old-root', ordinal: 1_000_000 }])
  const result = await migrate()
  assert.equal(result.status, 'migrated', JSON.stringify(result))
  assert.equal(result.applied.messages, 0) // Existing rows updated, not inserted.
  assert.deepEqual(await readOrdinals(), [{ id: 'old-root', ordinal: 0 }, { id: 'old-answer', ordinal: 1 }])
  assert.deepEqual(await repo.loadSession(session.id), session)
})

test('Web v15 startup rolls back the target if a later session fails validation', async (t) => {
  const badSummary = { ...summary, id: 'z-malformed' }
  const badSession = { ...badSummary, rootMessageId: 'bad', messages: [{ id: 'bad', role: 'bogus', createdAt: t0 }] }
  const { indexedDb, open } = await setup(t, { extraSessions: [badSession], extraSummaries: [badSummary] })
  const { driver, migrate } = await open()
  const result = await migrate()
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.equal(result.code, 'apply-failed', JSON.stringify(result))
  assert.match(result.message, /messages\.role/)
  await driver.close()
  const { driver: restarted } = await open()
  assert.deepEqual(await (await restarted.prepare('SELECT id FROM sessions')).all(), [])
  assert.deepEqual(await (await restarted.prepare('SELECT id FROM messages')).all(), [])
  const legacy = createIdbLegacySource({ factory: indexedDb, dbName: 'chat-demo' })
  t.after(() => legacy.close())
  assert.deepEqual(await legacy.readAll('sessions'), [session, badSession])
})
