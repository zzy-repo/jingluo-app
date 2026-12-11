// #303: use the production attachment ports and Web snapshot driver; only IndexedDB is emulated.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createWiringFixtures } from '../helpers/wiring-fixtures.mjs'

installTsResolve()
installEndpointsGlobals()

const { assembleFullMobileEnvironment, createAbsentLegacyIdbSlotPorts } = await loadTsModule(
  'apps/mobile/src/shell/adapters/productionAssembly.ts',
)
const { createWebSqliteSnapshot, WEB_SQLITE_SNAPSHOT_KEY } = await loadTsModule(
  'apps/mobile/src/shell/adapters/webSqliteSnapshot.ts',
)
const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createIdbByteStore } = await loadTsModule('packages/infrastructure/src/filesystem/idb.ts')
const { createWebFilePort } = await loadTsModule('packages/infrastructure/src/filesystem/web.ts')
const { platformAdapters, outOfScope } = createWiringFixtures({ message: (name) => `Unexpected call: ${name}` })

const makeHost = () => {
  const factory = new IDBFactory()
  const secrets = new Map()
  const snapshotStore = () => createIdbByteStore({ factory, dbName: 'chat-demo-sqlite' })
  const open = async () => {
    const driver = createPersistentSqliteDriver(createWebSqliteSnapshot(snapshotStore()))
    await applySqliteSchema(driver, { now: () => 1_760_000_000_000 })
    const adapters = platformAdapters()
    return {
      platform: 'web', originalStorage: 'sqlite-blob', driver,
      files: createWebFilePort({ store: createIdbByteStore({ factory }) }),
      adapters: { ...adapters, lifecycle: { ...adapters.lifecycle, subscribe: () => () => {} } },
      legacySource: createAbsentLegacyIdbSlotPorts(12),
      network: { fetchJson: outOfScope('fetchJson'), fetchStream: outOfScope('fetchStream') },
      secureStore: {
        get: async (key) => secrets.get(key) ?? null,
        set: async (key, value) => { secrets.set(key, value) },
        remove: async (key) => { secrets.delete(key) },
      },
      readTombstones: async () => [], baseUrl: 'https://example.invalid',
    }
  }
  return { open, snapshotStore }
}

const bytes = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1XcAAAAASUVORK5CYII=',
  'base64',
))
const sha256 = createHash('sha256').update(bytes).digest('hex')
const meta = { id: `att:${sha256}`, name: 'pixel.png', mimeType: 'image/png', size: bytes.length, sha256 }
const assertBlobRow = async (driver) => {
  const row = await (await driver.prepare('SELECT bytes, storage_path FROM file_objects WHERE attachment_id = ?')).get([meta.id])
  assert.equal(row?.storage_path, null)
  assert.deepEqual(row.bytes, bytes)
}

const saveAndClose = async (open) => {
  const first = await open()
  try {
    const { port } = (await assembleFullMobileEnvironment(first)).ports.features.attachments
    await port.writeMeta(meta)
    await port.writeOriginal(meta.id, bytes)
    await assertBlobRow(first.driver)
  } finally {
    await first.driver.close()
  }
}

test('#303 Web reassembles from a persisted SQLite image BLOB and reads back the original', async (t) => {
  const { open, snapshotStore } = makeHost()
  await saveAndClose(open)
  assert.ok(await snapshotStore().get(WEB_SQLITE_SNAPSHOT_KEY), 'first driver persisted its snapshot to IDB')

  const restarted = await open()
  t.after(() => restarted.driver.close())
  await assertBlobRow(restarted.driver)
  const { port } = (await assembleFullMobileEnvironment(restarted)).ports.features.attachments
  assert.deepEqual(await port.readMeta(meta.id), meta)
  assert.deepEqual(await port.readOriginal(meta.id), bytes)
  await assertBlobRow(restarted.driver)
})

test('#303 missing CAS still blocks pending originals outside the explicit Web BLOB policy', async (t) => {
  const { open } = makeHost()
  await saveAndClose(open)
  const restarted = await open()
  t.after(() => restarted.driver.close())

  for (const overrides of [{ platform: 'android' }, { platform: 'ios' }, { originalStorage: undefined }]) {
    await assert.rejects(
      () => assembleFullMobileEnvironment({ ...restarted, ...overrides }),
      /assembly-unavailable: 文件对象迁移依赖不可得.*durableFiles/,
    )
    await assertBlobRow(restarted.driver)
  }
})
