import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { ATT_SHA, T0, createBridgeEnv, legacyExport } from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()
const { createLegacyReadSourcePort } = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadSourcePort.ts')

// 6ec8d8ed: src/services/chat/db.ts:85–140, 899–906; src/services/chat/types.ts:38–101.
const session = {
  id: 'vc50', title: 'vc50 fixture', createdAt: T0, updatedAt: T0 + 2, rootMessageId: 'u',
  messages: [
    { id: 'u', role: 'user', content: 'question', files: [], createdAt: T0, parentId: null, selectedChildId: 'a' },
    { id: 'a', role: 'assistant', model: null, prefix: false, status: 'done', parentId: 'u', createdAt: T0 + 1,
      blocks: [{ type: 'thinking', thinking: 'one' }, { type: 'text', text: 'two' }] },
  ],
}
const snapshot = (overrides = {}) => {
  const dump = legacyExport({ sessions: [session], sessionSummaries: [{ id: session.id, title: session.title,
    createdAt: session.createdAt, updatedAt: session.updatedAt, fileIds: [] }],
    files: [], blobs: [], attachments: [], ...overrides })
  return { dbName: dump.dbName, schemaVersion: dump.version, locationId: 'test', stores: dump.stores,
    storeNames: dump.storeNames, attachments: dump.blobs, settings: dump.settings }
}
const migrate = async (env, data) => {
  const result = await env.migrate({ source: createLegacyReadSourcePort(data), settings: { readAll: async () => data.settings } })
  assert.equal(result.status, 'migrated', `${result.code}: ${result.message}`)
}

test('vc50 text and ordered branches are available via the list and detail read paths', async (t) => {
  const env = await createBridgeEnv(); let restarted
  t.after(async () => { await restarted?.close(); await env.remove() })
  await migrate(env, snapshot())
  restarted = await env.restart()
  assert.deepEqual((await restarted.ports.repository.loadSessionSummaries()).map(s => s.id), [session.id])
  assert.deepEqual(await restarted.ports.repository.loadSession(session.id), session)
})

test('WebView detached binary batches: file and app asset can share a key on an RN-like Blob host', async (t) => {
  const env = await createBridgeEnv(); t.after(env.remove)
  const data = snapshot({ files: [{ id: 'shared' }], blobs: [
    { store: 'files', key: 'shared', field: 'blob', bytes: 3, base64: '/wAB', mimeType: 'image/png' },
    { store: 'appAssets', key: 'shared', field: 'blob', bytes: 2, base64: 'AQI=', mimeType: 'image/webp' },
  ] })
  data.stores.find(s => s.name === 'appAssets').rows.push({ key: 'shared', updatedAt: T0 })
  t.mock.method(globalThis, 'Blob', class { constructor() { throw new Error('RN Blob disallows ArrayBufferView parts') } })
  await migrate(env, data)
  assert.deepEqual(await env.ports.readBack.loadFileBytes('shared'), Uint8Array.of(255, 0, 1))
  const asset = await (await env.driver.prepare('SELECT bytes, mime_type FROM app_assets WHERE key = ?')).get(['shared'])
  assert.equal(asset.mime_type, 'image/webp'); assert.deepEqual(asset.bytes, Uint8Array.of(1, 2))
  assert.equal((await env.ports.repository.loadSessionSummaries())[0].id, session.id)
})

test('vc50 sessionMemory.text is not missing content', async (t) => {
  const env = await createBridgeEnv(); t.after(env.remove)
  await migrate(env, snapshot({ sessionMemory: [{ id: 'vc50:key', sessionId: 'vc50', key: 'key', text: 'remember',
    vec: [0.5, -2], model: 'test', dim: 2, bytes: 16, createdAt: T0, updatedAt: T0 + 2 }] }))
  const row = await (await env.driver.prepare('SELECT content, updated_at, vector FROM session_memory')).get()
  assert.equal(row.content, 'remember'); assert.equal(row.updated_at, T0 + 2)
  assert.deepEqual(row.vector, Uint8Array.of(0, 0, 0, 63, 0, 0, 0, 192))
})

for (const status of ['success', 'partial']) {
  test(`vc50 ${status} parsed document does not abort session inheritance`, async (t) => {
    const env = await createBridgeEnv(); t.after(env.remove)
    // vc50 同一文档添加两次：两个元数据 id 引用同一解析缓存键。
    await migrate(env, snapshot({ attachments: ['doc1', 'doc2'].map(id => ({ id, filename: 'test.pdf', mimeType: 'application/pdf', size: 1,
      sha256: ATT_SHA, localPath: `attachment-${ATT_SHA}`, status })), attachmentTexts: [
      { key: `${ATT_SHA}:v1`, sha256: ATT_SHA, parserVersion: 'v1', text: '[1] ab', characterCount: 2, status, createdAt: T0 },
    ] }))
    const rows = await (await env.driver.prepare('SELECT attachment_id, content, char_count, status, updated_at FROM attachment_texts ORDER BY attachment_id')).all()
    assert.deepEqual(rows.map(row => row.attachment_id), ['doc1', 'doc2'])
    for (const row of rows) {
      assert.equal(row.content, '[1] ab'); assert.equal(row.char_count, 2); assert.equal(row.updated_at, T0)
      assert.equal(row.status, status === 'success' ? 'ok' : 'skipped')
    }
    assert.equal((await env.ports.repository.loadSessionSummaries())[0].id, session.id)
  })
}
