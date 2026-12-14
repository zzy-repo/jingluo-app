import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { parseLegacyNativeStageReceipt, readAndConsumeStagedLegacy } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbNativeStage.ts')
const source = { dbName: 'fixture', locationId: 'synthetic', origin: 'https://localhost' }
const { buildLegacyStagedReadHtml } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStagedWebView.ts')

test('nested binary fails closed rather than producing transformed JSON', async () => {
  for (const nested of [Uint8Array.of(1, 2), new Uint8Array(3).buffer, new Blob([Uint8Array.of(3, 4)])]) {
    const indexedDB = new IDBFactory()
    await seed(indexedDB, 'test', new Blob(), { nested: { value: nested } })
    const frames = []
    await runInNewContext(buildLegacyStagedReadHtml(source.dbName).match(/<script>([\s\S]*?)<\/script>/u)[1], {
      Blob, TextEncoder, btoa, ArrayBuffer, Uint8Array,
      window: { indexedDB, localStorage: { length: 0 },
        ReactNativeWebView: { postMessage: text => frames.push(JSON.parse(text)) } },
    })
    assert.equal(frames.at(-1).ok, false)
    assert.equal(frames.some(frame => frame.final), false)
  }
})

async function seed(db, body, blob, extra = {}) {
  await new Promise((resolve, reject) => {
    const request = db.open(source.dbName, 3)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sessions', { keyPath: 'id' }).add({ id: 's', body })
      request.result.createObjectStore('files', { keyPath: 'id' }).add({ id: 'f', blob, ...extra })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve() }
  })
}

test('generated readonly WebView cursor frames old oversized row, settings and attachment losslessly', async () => {
  const indexedDB = new IDBFactory()
  const body = '中😀'.repeat(1_200_000)
  const blob = new Blob([Buffer.alloc(400_000, 255)], { type: 'application/octet-stream' })
  const sliced = Uint8Array.of(0, 1, 2, 3, 4).subarray(1, 4)
  const raw = Uint8Array.of(200, 201, 202).buffer
  await seed(indexedDB, body, blob, { sliced, raw })
  const frames = []
  const settings = 'line\n\u0000"slash\\'
  const hash = createHash('sha256')
  const staged = []
  let released = false
  await readAndConsumeStagedLegacy({
    async open(options) {
      await runInNewContext(options.html.match(/<script>([\s\S]*?)<\/script>/u)[1], {
        Blob, TextEncoder, btoa, ArrayBuffer, Uint8Array,
        window: { indexedDB, localStorage: { length: 1, key: () => 'setting', getItem: () => settings },
          ReactNativeWebView: { postMessage: text => frames.push(text) } },
      })
      const end = JSON.parse(frames.pop())
      assert.deepEqual(end, { kind: 'legacy-idb-stage-v1', ok: true, seq: frames.length, final: true })
      assert.ok(frames.every(frame => Buffer.byteLength(frame) <= options.maxBatchBytes))
      const wire = frames.join('')
      return JSON.stringify({ ok: true, messages: [], stageProtocol: 'units-v1', bytes: Buffer.byteLength(wire),
        batches: frames.length, stageDigest: createHash('sha256').update(wire).digest('hex'),
        stageHandle: 'abcdefab-cdef-0000-0000-123456789123' })
    },
    async pull(_handle, seq) { return frames[seq] },
    async release() { released = true; return true },
  }, source, {
    async append({ text }) { hash.update(text); staged.push(...JSON.parse(text).units) },
    async seal(_bytes, digest) { assert.equal(hash.digest('hex'), digest) },
    async discard() { throw new Error('should not discard valid stream') },
  })
  const decoded = []
  let parts = []
  for (const { unit, part, end, data } of staged) {
    assert.equal(part, parts.length)
    parts.push(Buffer.from(data, 'base64'))
    if (end) { decoded.push([unit, Buffer.concat(parts)]); parts = [] }
  }
  assert.equal(parts.length, 0)
  const rows = decoded.filter(([unit]) => unit === 'row').map(([, bytes]) => JSON.parse(bytes))
  assert.deepEqual(rows.find(row => row.name === 'sessions').row, { id: 's', body })
  assert.deepEqual(JSON.parse(decoded.find(([unit]) => unit === 'setting')[1]), { key: 'setting', value: settings })
  assert.deepEqual(decoded.filter(([kind]) => kind === 'blob').map(([,bytes]) => bytes), [
    Buffer.from(await blob.arrayBuffer()), Buffer.from(sliced), Buffer.from(raw),
  ])
  assert.deepEqual(decoded.filter(([kind]) => kind === 'blob-meta').map(([,bytes]) => JSON.parse(bytes).field), ['blob', 'sliced', 'raw'])
  assert.equal(released, true)
})

test('real producer and consumer preserve a 9 MiB row, but roll back files and metadata beyond the row cap', async () => {
  const { prepareSealedLegacyUnits } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbBusinessStage.ts')
  const { LEGACY_ORIGINAL_MANIFEST_KEY } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbOriginalStage.ts')
  const { createSqliteStaging } = await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteStaging.ts')
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  for (const [size, oversize] of [[9, false], [16, true]]) {
    const body = 'x'.repeat(size * 1024 * 1024)
    const indexedDB = new IDBFactory()
    // IndexedDB lists `files` before `sessions`, so the failure must discard an already-closed original.
    await seed(indexedDB, body, new Blob(['abc']))
    const driver = createNodeSqliteDriver()
    try {
      const staging = await createSqliteStaging(driver)
      const attempt = 'abcdefab-cdef-0000-0000-123456789123'
      const hash = createHash('sha256')
      const originalFiles = new Map()
      let released = false, removed = 0
      const files = {
        async openNewWriter(path) { return {
          async write(bytes) { originalFiles.set(path, bytes) }, async close() {},
          async discard() { originalFiles.delete(path) },
        } },
        async hashFile(path) {
          const bytes = originalFiles.get(path)
          return { byteLength: bytes.byteLength, sha256: sha256(bytes) }
        },
        async remove(path) { if (originalFiles.delete(path)) removed += 1 },
      }
      const frames = []
      const result = prepareSealedLegacyUnits({ source, attempt, staging, files,
        digest: { update: text => hash.update(text), finish: () => hash.digest('hex') },
        native: {
          async open(options) {
            await runInNewContext(options.html.match(/<script>([\s\S]*?)<\/script>/u)[1], {
              Blob, ArrayBuffer, TextEncoder, Uint8Array, btoa,
              window: { indexedDB, localStorage: { length: 0 }, ReactNativeWebView: { postMessage: text => frames.push(text) } },
            })
            assert.equal(JSON.parse(frames.pop()).final, true)
            const wire = createHash('sha256')
            let bytes = 0
            for (const frame of frames) { wire.update(frame); bytes += Buffer.byteLength(frame) }
            return JSON.stringify({ ok: true, messages: [], stageProtocol: 'units-v1', bytes, batches: frames.length,
              stageDigest: wire.digest('hex'), stageHandle: attempt })
          },
          async pull(_handle, seq) { return frames[seq] },
          async release() { released = true; return true },
        },
      }, { sha256: async bytes => sha256(bytes) })
      if (oversize) {
        await assert.rejects(result, { code: 'row-budget' })
        assert.equal(removed, 1)
        assert.equal(originalFiles.size, 0)
        assert.equal(await staging.readMeta(`legacy-unit/${attempt}/1`), undefined)
        assert.equal(await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY), undefined)
      } else {
        const prepared = await result
        const [row] = await prepared.source.readAll('sessions')
        assert.equal(row.body, body)
        assert.equal((await prepared.source.hashOriginal('f')).sha256, sha256('abc'))
        assert.ok(await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY))
      }
      assert.equal(released, true)
    } finally { await driver.close() }
  }
})

test('staged WebView allows explicit undefined object properties (2.0.2 selectedChildId) and surfaces receipt failure codes', async () => {
  const indexedDB = new IDBFactory()
  await new Promise((resolve, reject) => {
    const request = indexedDB.open(source.dbName, 3)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sessions', { keyPath: 'id' }).add({
        id: 's-undef',
        title: '2.0.2 import',
        createdAt: 1,
        updatedAt: 2,
        pinnedAt: undefined,
        rootMessageId: 'm1',
        messages: [
          { id: 'm1', role: 'user', content: 'hi', createdAt: 1, parentId: null, selectedChildId: 'm2', files: [] },
          { id: 'm2', role: 'assistant', createdAt: 2, parentId: 'm1', selectedChildId: undefined, status: 'done', blocks: [{ type: 'text', text: 'ok' }] },
        ],
      })
      request.result.createObjectStore('files', { keyPath: 'id' })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve() }
  })

  const frames = []
  await runInNewContext(buildLegacyStagedReadHtml(source.dbName).match(/<script>([\s\S]*?)<\/script>/u)[1], {
    Object, Array, Blob, TextEncoder, btoa, ArrayBuffer, Uint8Array,
    window: {
      indexedDB,
      localStorage: { length: 0 },
      ReactNativeWebView: { postMessage: text => frames.push(JSON.parse(text)) },
    },
  })
  const final = frames.at(-1)
  assert.equal(final.ok, true)
  assert.equal(final.final, true)

  const arrayUndefFactory = new IDBFactory()
  await new Promise((resolve, reject) => {
    const request = arrayUndefFactory.open(source.dbName, 3)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sessions', { keyPath: 'id' }).add({
        id: 's-arr-undef',
        messages: [{ id: 'm1', tags: [undefined] }],
      })
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve() }
  })
  const errFrames = []
  await runInNewContext(buildLegacyStagedReadHtml(source.dbName).match(/<script>([\s\S]*?)<\/script>/u)[1], {
    Object, Array, Blob, TextEncoder, btoa, ArrayBuffer, Uint8Array,
    window: {
      indexedDB: arrayUndefFactory,
      localStorage: { length: 0 },
      ReactNativeWebView: { postMessage: text => errFrames.push(JSON.parse(text)) },
    },
  })
  assert.equal(errFrames.at(-1).ok, false)
  assert.equal(errFrames.at(-1).code, 'read-failed')
  assert.equal(errFrames.at(-1).detail, 'untransmittable-value')

  assert.throws(
    () => parseLegacyNativeStageReceipt(JSON.stringify({ ok: false, code: 'page-error', detail: 'bad' })),
    /Invalid legacy staging receipt \(page-error\)/u,
  )
  assert.throws(
    () => parseLegacyNativeStageReceipt(JSON.stringify({ ok: true, messages: [JSON.stringify({ ok: false, code: 'read-failed' })] })),
    /Invalid legacy staging receipt \(page:read-failed\)/u,
  )
})
