// [layer: unit | dependencies: none | no build, browser, network or Android]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { ATT1, createNativeEnv, legacyData, M1, M2, S1, T0 } from '../helpers/native-migration-env.mjs'

installTsResolve({ stubs: {
  './messageImagePreviewNative.js': inlineModule(`
    export const makeNativeMessageImage = async (bytes, mime, original) => ({
      uri: 'file:///cache/' + (original ? 'original-' : 'thumbnail-') + mime.split('/')[1],
      release() {},
    });
  `),
} })
const { createMessageImagePreviewResolver } = await loadTsModule('apps/mobile/src/shell/adapters/messageImagePreview.ts')
const { createFakeFilePort } = await loadTsModule('packages/testing/src/fakes/file-port.ts')
const { readPickedResponsesImage } = await loadTsModule('apps/mobile/src/shell/adapters/responsesImagePicker.ts')
const { createChatScreenPorts } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const { resolveAttachment } = await loadTsModule('packages/core/src/assets/resolve.ts')
const { toMessageItems } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { watchImagePreview } = await loadTsModule('packages/ui-native/src/components/messageImagePreviewLifecycle.ts')
const { createMobileAttachmentDeps } = await loadTsModule('apps/mobile/src/shell/adapters/attachmentDeps.ts')
const { sendRound } = await loadTsModule('src/features/chat/application/send.ts')
const png64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII='
const png = Uint8Array.from(Buffer.from(png64, 'base64'))
const sha = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const migratedId = 'legacy-copy:attachment:fixture-not-a-content-id'

function setup(platform = 'android') {
  const meta = new Map()
  const originals = new Map()
  const reads = []
  const port = {
    readMeta: async (id) => { reads.push(id); return meta.get(id) },
    readOriginal: async (id) => originals.get(id),
    writeMeta: async (value) => { meta.set(value.id, value) },
    writeOriginal: async (id, bytes) => { originals.set(id, bytes) },
  }
  const container = {
    platform,
    ports: { files: createFakeFilePort(), adapters: { lifecycle: {} }, features: { attachments: { port }, sessions: { store: {} } }, readResponsesImageCapability: async () => true },
    features: { attachments: { resolve: (id) => resolveAttachment({ port, hash: sha }, id) } },
  }
  const ports = createChatScreenPorts(container, { sessionId: 'existing' })
  return { ports, container, meta, originals, reads }
}

const metadata = async (id) => ({ id, name: 'IMG_0001', size: png.length, mimeType: '', sha256: await sha(png) })

test('historical image preview resolves the exact stored ID, with no content-ID or MIME prerequisite', async () => {
  const { ports, meta, originals, reads } = setup()
  meta.set(migratedId, await metadata(migratedId))
  originals.set(migratedId, png)
  assert.deepEqual(reads, [])
  const result = await ports.resolveImagePreview(migratedId)
  assert.deepEqual(reads, [migratedId])
  assert.equal(result.state, 'ready')
  assert.equal(result.uri, 'file:///cache/thumbnail-png')
  result.release()
})

test('missing metadata, missing bytes and corrupt bytes do not create an image URI', async () => {
  const { ports, meta, originals } = setup()
  for (const id of ['unknown', 'no-original', 'wrong-hash']) {
    if (id !== 'unknown') meta.set(id, await metadata(id))
    if (id === 'wrong-hash') originals.set(id, Uint8Array.of(1, 2, 3))
    const result = await ports.resolveImagePreview(id)
    assert.equal(result.state, 'unavailable')
    assert.equal(result.uri, undefined)
    assert.ok(result.label)
  }
})

test('hash-valid active content has no preview and large native originals are not inlined', async () => {
  const { ports, meta, originals } = setup()
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
  const tooBig = new Uint8Array(20 * 1024 ** 2 + 1)
  tooBig.set(png.subarray(0, 24))
  for (const [id, bytes, mimeType] of [['svg', svg, 'image/svg+xml'], ['large', tooBig, 'image/png']]) {
    meta.set(id, { id, name: id, size: bytes.length, mimeType, sha256: await sha(bytes) })
    originals.set(id, bytes)
    const preview = await ports.resolveImagePreview(id)
    assert.equal(preview.state, 'unavailable')
    assert.equal(preview.uri, undefined)
  }
})

test('real SQLite migration resolves the remapped historical image and never uses its serverId', async () => {
  const image = { ...ATT1, name: 'old-photo', size: png.length, mimeType: '' }
  const previous = { ...S1, messages: [{ ...M1, files: [image] }, M2] }
  const env = await createNativeEnv({
    legacy: legacyData({
      sessions: [previous],
      attachmentTexts: [],
      attachments: [{ ...image, filename: image.name, sha256: await sha(png) }],
      blobs: [{ store: 'files', field: 'blob', key: image.id, bytes: png.length, base64: png64 }],
    }),
    preexisting: [{
      session: { ...S1, id: 'local', messages: [M1, M2] },
      files: [{ id: image.id, blob: new Blob([Uint8Array.of(8, 7, 6)]) }],
    }],
  })
  const migrated = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(migrated.status, 'migrated', JSON.stringify(migrated))
  const copy = migrated.merge.attachmentDecisions.find(({ sourceId }) => sourceId === image.id)
  assert.equal(copy.kind, 'copy')
  const stored = await env.repo.loadSession(S1.id)
  const [card] = toMessageItems(stored)[0].files
  assert.equal(card.previewAttachmentId, copy.targetId)
  assert.notEqual(card.previewAttachmentId, image.id)
  assert.notEqual(card.previewAttachmentId, image.serverId)
  const deps = createMobileAttachmentDeps({ driver: env.driver, hash: sha })
  const { container } = setup('web')
  container.features.attachments.resolve = (id) => resolveAttachment(deps, id)
  const screen = createChatScreenPorts(container, { sessionId: S1.id })
  const preview = await screen.resolveImagePreview(card.previewAttachmentId)
  assert.equal(preview.state, 'ready', JSON.stringify(preview))
  assert.deepEqual(new Uint8Array(await (await fetch(preview.uri)).arrayBuffer()), png)
  preview.release()
})

test('new image can be resolved after a new screen reopens the SQLite session', async () => {
  const env = await createNativeEnv()
  const deps = createMobileAttachmentDeps({ driver: env.driver, hash: sha })
  const { container } = setup('web')
  container.ports.features.attachments.port = deps.port
  let sequence = 0
  container.features.sessions = { open: async (id) => ({ ok: true, value: await env.repo.loadSession(id) }) }
  container.features.attachments.resolve = (id) => resolveAttachment(deps, id)
  container.features.chat = { send: (input) => sendRound({
    plan: {
      clock: { now: () => T0 }, ids: { next: () => `new-${++sequence}` },
      settings: { read: () => ({ thinking: false, search: false }) }, model: { current: () => 'fixture' },
    },
    newCancellation: () => ({ cancelled: false }), registry: { begin: () => true, end: () => {} },
    store: { saveSession: (session) => env.repo.saveSession(session) },
    transport: { async *stream() {} },
  }, input) }
  const screen = createChatScreenPorts(container, { sessionId: null })
  const sha256 = await sha(png)
  const file = { id: `att:${sha256}`, name: 'new.png', size: png.length, mimeType: 'image/png', isImage: true, serverId: '' }
  screen.rich.setAttachments([{ kind: 'image', attachmentId: 'draft-only', name: file.name, imageBytes: png, sha256, file, status: 'parsed' }])
  const [pendingCard] = screen.pendingFiles()
  assert.equal(pendingCard.previewAttachmentId, file.id)
  const pendingPreview = await screen.resolveImagePreview(pendingCard.previewAttachmentId)
  assert.equal(pendingPreview.state, 'ready')
  assert.deepEqual(new Uint8Array(await (await fetch(pendingPreview.uri)).arrayBuffer()), png)
  pendingPreview.release()
  const sent = await screen.useCases.send('fixture')
  assert.equal(sent.ok, true, JSON.stringify(sent))
  const reopened = createChatScreenPorts(container, { sessionId: sent.session.id })
  const loaded = await reopened.useCases.load()
  assert.equal(loaded.ok, true)
  assert.doesNotMatch(JSON.stringify(loaded.session), /base64|imageBytes|previewAttachmentId|blob:/)
  const [card] = toMessageItems(loaded.session)[0].files
  assert.equal(card.previewAttachmentId, file.id)
  const preview = await reopened.resolveImagePreview(card.previewAttachmentId)
  assert.equal(preview.state, 'ready', JSON.stringify(preview))
  assert.deepEqual(new Uint8Array(await (await fetch(preview.uri)).arrayBuffer()), png)
  preview.release()
})

test('native history reuses a bounded thumbnail lease and loads originals only on demand', async () => {
  const reads = []
  const releases = []
  const scope = {}
  const buildResolver = () => createMessageImagePreviewResolver(async (id) => {
    reads.push(id)
    return { state: 'ready', bytes: png }
  }, false, undefined, scope, async (_, mime, original) => {
    assert.equal(mime, 'image/png')
    return { uri: `file:///cache/${reads.at(-1)}-${original ? 'original' : 'thumbnail'}`, release: () => releases.push(original) }
  })
  const resolve = buildResolver()
  const [first, second] = await Promise.all([resolve('same'), buildResolver()('same')])
  assert.equal(first.uri, second.uri)
  assert.deepEqual(reads, ['same'])
  first.release()
  first.release()
  assert.deepEqual(releases, [])
  const actual = await second.openOriginal()
  assert.equal(actual.uri, 'file:///cache/same-original')
  assert.deepEqual(reads, ['same', 'same'])
  actual.release()
  for (let index = 0; index < 33; index++) (await resolve(String(index))).release()
  await Promise.resolve()
  assert.deepEqual(releases, [true, false])
  second.release()
  await Promise.resolve()
  assert.deepEqual(releases, [true, false, false])
})

test('HEIF MIME, generic MIME with HEIC bytes, and a HEIF extension all produce an actionable format error', async () => {
  const heic = new Uint8Array([0, 0, 0, 20, ...Buffer.from('ftypheic'), 0, 0, 0, 0, ...Buffer.from('mif1')])
  for (const [name, mimeType, bytes] of [
    ['image', 'image/heif-sequence', heic],
    ['image', 'application/octet-stream', heic],
    ['image.HEIC', '', Uint8Array.of(0)],
  ]) {
    await assert.rejects(readPickedResponsesImage({ name, mimeType, size: bytes.length,
      uri: '', file: new Blob([bytes]) }, true), { reason: 'heif' })
  }
  const renamed = await readPickedResponsesImage({ name: 'image.heic', mimeType: 'image/png',
    size: png.length, uri: '', file: new Blob([png]) }, true)
  assert.equal(renamed.mimeType, 'image/png')
})

test('Web handle is revoked on close and a late handle is revoked without publishing', async () => {
  const { ports, meta, originals } = setup('web')
  meta.set(migratedId, await metadata(migratedId))
  originals.set(migratedId, png)
  let close
  const ready = await new Promise((resolve) => { close = watchImagePreview(migratedId, ports.resolveImagePreview, resolve) })
  assert.equal(ready.state, 'ready')
  const blob = await (await fetch(ready.uri)).blob()
  assert.equal(blob.type, 'image/png')
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), png)
  close()
  close()
  await assert.rejects(fetch(ready.uri))

  let finish
  let calls = 0
  const deferred = new Promise((resolve) => { finish = resolve })
  const closeEarly = watchImagePreview(migratedId, () => deferred, () => { calls += 1 })
  await Promise.resolve()
  closeEarly()
  const late = await ports.resolveImagePreview(migratedId)
  finish(late)
  await new Promise(setImmediate)
  assert.equal(calls, 0)
  await assert.rejects(fetch(late.uri))
})
