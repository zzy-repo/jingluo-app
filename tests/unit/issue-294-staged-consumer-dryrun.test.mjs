import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
const { dryRunLegacyStagedConsumer } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStagedDryRun.ts')
const { createSqliteStaging } = await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteStaging.ts')
const unit = (kind, data) => ({ unit: kind, data: Buffer.from(Buffer.isBuffer(data) ? data : JSON.stringify(data)).toString('base64'), part: 0, end: true })
const source = { dbName: 'chat-demo', origin: 'https://localhost', locationId: 'test' }

test('native-shaped dry run stages a row and binary via real SQLite, then rolls everything back', async () => {
  const driver = createNodeSqliteDriver()
  try {
    const staging = await createSqliteStaging(driver)
    const chunks = [
      unit('database', { dbName: source.dbName, version: 15, storeNames: ['files'] }),
      unit('setting', { key: 'locale', value: 'zh' }),
      unit('store', { name: 'files', keyPath: 'id' }),
      unit('row', { name: 'files', row: { id: 'f1' } }),
      unit('blob-meta', { name: 'files', field: 'blob', key: 'f1', bytes: 3 }),
      unit('blob', Buffer.from('abc')),
    ]
    const frames = chunks.map((part, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [part] }))
    const handle = '00000000-0000-0000-0000-000000000001'
    const stagedReceipt = {
      ok: true, stageHandle: handle, stageProtocol: 'units-v1', messages: [], batches: frames.length,
      bytes: Buffer.byteLength(frames.join('')), stageDigest: createHash('sha256').update(frames.join('')).digest('hex'),
    }
    let releases = 0
    let corrupt = false
    const execute = () => {
      const hash = createHash('sha256')
      return dryRunLegacyStagedConsumer({
        source, staging, digest: { update: (part) => hash.update(part), finish: () => hash.digest('hex') },
        native: {
          async open() { return JSON.stringify(corrupt ? { ...stagedReceipt, stageDigest: '0'.repeat(64) } : stagedReceipt) },
          async pull(received, seq) { assert.equal(received, handle); return frames[seq] },
          async release(received) { assert.equal(received, handle); releases += 1; return true },
        },
      })
    }
    const result = await execute()
    assert.equal(result.rows, 1)
    assert.equal(result.settings, 1)
    assert.equal(result.blobs, 1)
    corrupt = true
    await assert.rejects(execute(), /digest/i)
    assert.equal(releases, 2)
    assert.equal(await staging.readMeta('dry-run/4/row'), undefined)
    assert.equal(await staging.readOriginal('dry-run/6/0'), undefined)
    const { stageLegacyOriginalPaths, LEGACY_ORIGINAL_MANIFEST_KEY } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbOriginalStage.ts')
    const directory = await mkdtemp(join(tmpdir(), 'legacy-original-stage-'))
    const owned = new Set()
    const files = {
      async openNewWriter(path) {
        const handle = await open(join(directory, path.split('/').at(-1)), 'wx')
        owned.add(path)
        return {
          async write(bytes) { await handle.write(bytes) },
          async close() { await handle.close() },
          async discard() { await handle.close(); await files.remove(path) },
        }
      },
      async hashFile(path) {
        const bytes = await readFile(join(directory, path.split('/').at(-1)))
        return { byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      },
      async remove(path) { await rm(join(directory, path.split('/').at(-1)), { force: true }); owned.delete(path) },
    }
    const runPaths = () => {
      const hash = createHash('sha256')
      return stageLegacyOriginalPaths({ source, staging, files, attempt: handle,
        digest: { update: (part) => hash.update(part), finish: () => hash.digest('hex') },
        native: {
          async open() { return JSON.stringify(corrupt ? { ...stagedReceipt, stageDigest: '0'.repeat(64) } : stagedReceipt) },
          async pull(_, seq) { return frames[seq] },
          async release() { return true },
        },
      })
    }
    try {
      await assert.rejects(runPaths(), /digest/i)
      assert.equal(await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY), undefined)
      assert.equal(owned.size, 0)
      corrupt = false
      const manifest = await runPaths()
      assert.equal(manifest[0].sha256, createHash('sha256').update('abc').digest('hex'))
      assert.equal(manifest[0].byteLength, 3)
      assert.equal(owned.size, 1)
      assert.deepEqual(JSON.parse(await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY)).originals, manifest)
    } finally { await rm(directory, { recursive: true, force: true }) }
  } finally { await driver.close() }
})
