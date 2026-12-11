// [layer: unit | dependencies: none | no build, browser, network or Android]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNativeEnv, legacyData, NATIVE_FILE_BYTES, T0 } from '../helpers/native-migration-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

const stubs = {
  'expo-document-picker': inlineModule('export async function getDocumentAsync(options) { return globalThis.backgroundPicker(options) }'),
  'expo-image-manipulator': inlineModule(`
    export const SaveFormat = { JPEG: 'jpeg' };
    export const ImageManipulator = { manipulate: (...args) => globalThis.testBackgroundMedia.manipulate(...args) };
  `),
  'react-native': inlineModule('export const Image = { getSize: (...args) => globalThis.testBackgroundMedia.getSize(...args) }'),
  '@jingluo/infrastructure/filesystem/native': inlineModule(`
    export const listCacheFiles = async ({ nameFilter }) => {
      if (!nameFilter.test('default-background-100-1.jpg') || nameFilter.test('backup-100.jlpk')) throw new Error('insecure cache scope');
      return [];
    };
    export const readUriBytes = (...args) => globalThis.testBackgroundMedia.read(...args);
    export const removeCacheUri = (...args) => globalThis.testBackgroundMedia.remove(...args);
    export const writeCacheBytes = (...args) => globalThis.testBackgroundMedia.write(...args);
  `),
  './db.js': inlineModule(`
    export const loadAppAsset = async () => globalThis.webBackgroundBlob ? { blob: globalThis.webBackgroundBlob } : null;
    export const saveAppAsset = async (key, blob) => globalThis.saveWebBackground?.(key, blob);
    export const deleteAppAsset = async () => { delete globalThis.webBackgroundBlob; };
    export const reportStorageError = () => () => {};
  `),
  zustand: inlineModule(`export const create = (init) => {
    let state = init();
    return { getState: () => state, setState: (patch) => { state = { ...state, ...patch }; } };
  };`),
}
installTsResolve({ stubs })
const { pickBackgroundImage } = await loadTsModule('apps/mobile/src/presentation/settings/chatBackgroundAdapter.ts')
const { initChatBackground, useChatBackground, applyChatBackground, removeChatBackground } = await loadTsModule('src/services/chat/background.ts')
const { createDefaultChatBackgroundPort, MAX_BACKGROUND_BYTES } = await loadTsModule('apps/mobile/src/shell/adapters/defaultChatBackground.ts')
const { nativeDefaultBackgroundMedia } = await loadTsModule('apps/mobile/src/shell/adapters/defaultChatBackgroundNative.ts')
const { applySqliteSchema, tableSchemaVersion } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')

const jpeg64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q=='

test('native picker has only a cache URI, not a Web File', async () => {
  const uri = 'file:///app/cache/DocumentPicker/background.jpg'
  globalThis.backgroundPicker = async ({ copyToCacheDirectory }) => {
    assert.equal(copyToCacheDirectory, true)
    return { canceled: false, assets: [{ uri, size: 600, mimeType: 'image/jpeg' }] }
  }
  assert.deepEqual(await pickBackgroundImage(), { kind: 'native', uri, size: 600 })
})

test('global background loads the active SQLite workspace output, not browser IndexedDB', async () => {
  const uri = `data:image/jpeg;base64,${jpeg64}`
  let readCount = 0
  const workspace = { read: async () => { readCount += 1; return { uri, release() {} } } }
  await initChatBackground(workspace)
  assert.equal(readCount, 1)
  assert.equal(useChatBackground.getState().url, uri)
})

const bytesOf = (data) => Uint8Array.from(Buffer.from(data, 'base64'))
const png64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII='
const key = 'chat-background'
const png = bytesOf(png64)
const jpeg = bytesOf(jpeg64)
const urlOf = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`

const fakeMedia = (patch = {}) => ({
  compressPicked: async () => jpeg,
  discardPicked: async () => {},
  preparePreview: async (bytes, mime) => ({ uri: urlOf(mime, bytes), release() {} }),
  ...patch,
})

const assetRow = async (driver, id = key) => (await driver.prepare('SELECT * FROM app_assets WHERE key = ?')).get([id])
const seedAsset = async (driver, id, bytes, mime) => (await driver.prepare(
  'INSERT INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
)).run([id, bytes, mime, T0, tableSchemaVersion('app_assets')])

const makeDb = async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  return driver
}

test('existing native bridge output is read without writing and a recovery workspace cannot see it', async (t) => {
  const env = await createNativeEnv({ legacy: legacyData({
    appAssets: [{ key, updatedAt: T0 }],
    blobs: [
      { store: 'files', field: 'blob', key: 'att1', bytes: NATIVE_FILE_BYTES.length, base64: Buffer.from(NATIVE_FILE_BYTES).toString('base64') },
      { store: 'appAssets', field: 'blob', key, type: 'image/png', bytes: png.length, base64: png64 },
    ],
  }) })
  t.after(() => env.driver.close())
  // The migration helper installs its own default loader; restore this test's host boundaries.
  installTsResolve({ stubs })
  const migrated = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(migrated.status, 'migrated', JSON.stringify(migrated))
  const original = await assetRow(env.driver)
  assert.deepEqual(original.bytes, png)
  const main = createDefaultChatBackgroundPort(env.driver, () => T0 + 1, fakeMedia())
  await initChatBackground(main)
  assert.equal(useChatBackground.getState().url, urlOf('image/png', png))
  assert.deepEqual(await assetRow(env.driver), original)

  const recovery = createDefaultChatBackgroundPort(await makeDb(t), () => T0 + 2, fakeMedia())
  await initChatBackground(recovery)
  assert.equal(useChatBackground.getState().url, null)
  await applyChatBackground({ kind: 'native', uri: 'file:///cache/recovery.jpg' }, recovery)
  assert.equal(useChatBackground.getState().url, urlOf('image/jpeg', jpeg))
  await initChatBackground(main)
  assert.equal(useChatBackground.getState().url, urlOf('image/png', png))
  assert.deepEqual(await assetRow(env.driver), original)
})

test('png/JPG selection runs the SDK at 1600px/JPEG 0.85, cleans cache, reopens, and clears only the fixed row', async (t) => {
  const driver = await makeDb(t)
  const anotherKey = 'session-background:abc'
  await seedAsset(driver, anotherKey, png, 'image/png')
  let origin
  const local = 'file:///app/cache/DocumentPicker/picked'
  const encoded = 'file:///app/cache/ImageManipulator/encoded.jpg'
  const events = []
  globalThis.testBackgroundMedia = {
    manipulate(uri, options) {
      assert.equal(uri, local)
      assert.deepEqual(options, { maxWidth: 1600, maxHeight: 1600 })
      return {
        release: () => events.push('contextReleased'),
        renderAsync: async () => ({
          width: 1600, height: 1200,
          release: () => events.push('imageReleased'),
          async saveAsync(options) {
            assert.deepEqual(options, { format: 'jpeg', compress: 0.85 })
            return { uri: encoded }
          },
        }),
      }
    },
    async read(uri, { maxBytes }) {
      if (uri === local) { assert.equal(maxBytes, 20 * 1024 ** 2); return origin }
      assert.equal(uri, encoded)
      assert.equal(maxBytes, MAX_BACKGROUND_BYTES)
      return jpeg
    },
    remove: async (uri) => { events.push(uri) },
    write: async (name, bytes) => {
      assert.deepEqual(bytes, jpeg)
      return `file:///app/cache/${name}`
    },
    async getSize(uri) {
      assert.match(uri, /^file:\/\/\/app\/cache\/default-background-.*\.jpg$/)
      return { width: 1600, height: 1200 }
    },
  }
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  const rev = async () => Number((await revision.read()).split('|')[0])
  const before = await rev()
  const workspace = createDefaultChatBackgroundPort(revision.driver, () => T0 + 2, nativeDefaultBackgroundMedia)
  await initChatBackground(workspace)
  assert.equal(await rev(), before)
  for (origin of [png, jpeg]) {
    await applyChatBackground({ kind: 'native', uri: local }, workspace)
    assert.deepEqual(events.splice(0, 4), ['imageReleased', 'contextReleased', local, encoded])
    assert.match(useChatBackground.getState().url, /^file:\/\/\/app\/cache\/default-background-/)
    const stored = await assetRow(driver)
    assert.deepEqual(stored.bytes, jpeg)
    assert.equal(stored.mime_type, 'image/jpeg')
    assert.equal(stored.updated_at, T0 + 2)
    events.splice(0)
  }
  assert.equal(await rev(), before + 2)
  await initChatBackground(null)
  const reopened = createDefaultChatBackgroundPort(revision.driver, () => T0 + 2, nativeDefaultBackgroundMedia)
  await initChatBackground(reopened)
  assert.match(useChatBackground.getState().url, /^file:\/\/\/app\/cache\/default-background-/)
  await removeChatBackground(reopened)
  assert.equal(useChatBackground.getState().url, null)
  assert.equal(await assetRow(driver), undefined)
  assert.equal(await rev(), before + 3)
  assert.deepEqual((await assetRow(driver, anotherKey)).bytes, png)
})

test('preview or transaction failure keeps prior URL and bytes; corrupt/oversize never publish', async (t) => {
  const driver = await makeDb(t)
  await seedAsset(driver, key, png, 'image/png')
  let rejectPreview = false
  const released = []
  const workspace = createDefaultChatBackgroundPort(driver, () => T0 + 2, fakeMedia({
    preparePreview: async (bytes, mime) => {
      if (rejectPreview) throw new Error('preview failed')
      return { uri: urlOf(mime, bytes), release: () => released.push(mime) }
    },
  }))
  await initChatBackground(workspace)
  const before = await assetRow(driver)
  const oldUrl = useChatBackground.getState().url
  const selection = { kind: 'native', uri: 'file:///app/cache/picked.png' }
  rejectPreview = true
  await assert.rejects(applyChatBackground(selection, workspace), /preview failed/)
  assert.equal(useChatBackground.getState().url, oldUrl)
  assert.deepEqual(await assetRow(driver), before)
  rejectPreview = false
  await driver.exec(`CREATE TRIGGER reject_bg BEFORE UPDATE ON app_assets BEGIN SELECT RAISE(ABORT, 'write failed'); END;`)
  await assert.rejects(applyChatBackground(selection, workspace), /write failed/)
  assert.equal(useChatBackground.getState().url, oldUrl)
  assert.deepEqual(await assetRow(driver), before)
  assert.deepEqual(released, ['image/jpeg'])
  await driver.exec('DROP TRIGGER reject_bg')
  await (await driver.prepare('UPDATE app_assets SET bytes = ? WHERE key = ?')).run([new Uint8Array(MAX_BACKGROUND_BYTES + 1), key])
  await assert.rejects(workspace.read(), /too-large/)
  await (await driver.prepare('UPDATE app_assets SET bytes = ? WHERE key = ?')).run([Uint8Array.of(1, 2, 3), key])
  await assert.rejects(workspace.read(), /invalid-image/)
  await initChatBackground(workspace)
  assert.equal(useChatBackground.getState().url, oldUrl)
})

test('a late read cannot leak a prior workspace image and stale selections are discarded', async () => {
  let finishRead, markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const effects = []
  const main = {
    async read() {
      markStarted()
      return new Promise((resolve) => { finishRead = resolve })
    },
    async discardPicked(uri) { effects.push(uri) },
  }
  const pending = initChatBackground(main)
  await started
  const recovery = { read: async () => ({ uri: 'file:///recovery.jpg', release() {} }) }
  await initChatBackground(recovery)
  finishRead({ uri: 'file:///private/main.jpg', release() { effects.push('release main') } })
  await pending
  assert.equal(useChatBackground.getState().url, 'file:///recovery.jpg')
  await assert.rejects(applyChatBackground({ kind: 'native', uri: 'file:///stale.png' }, main), /workspace unavailable/)
  assert.deepEqual(effects, ['release main', 'file:///stale.png'])
})

test('Web picker cancellation and File still use the IDB adapter at unchanged JPEG quality', async (t) => {
  t.after(() => {
    delete globalThis.document
    delete globalThis.createImageBitmap
    delete globalThis.saveWebBackground
    delete globalThis.webBackgroundBlob
  })
  globalThis.backgroundPicker = async () => ({ canceled: true, assets: null })
  assert.equal(await pickBackgroundImage(true), null)
  const file = new File([png], 'background.png', { type: 'image/png' })
  globalThis.backgroundPicker = async ({ type, base64 }) => {
    assert.deepEqual(type, ['image/*'])
    assert.equal(base64, false)
    return { canceled: false, assets: [{ uri: URL.createObjectURL(file), file }] }
  }
  const picked = await pickBackgroundImage(true)
  assert.deepEqual(picked, { kind: 'web', file })
  let wrote = false
  globalThis.saveWebBackground = async (assetKey, blob) => {
    assert.equal(assetKey, key)
    if (wrote) throw new Error('IDB write failed')
    wrote = true
    globalThis.webBackgroundBlob = blob
  }
  globalThis.createImageBitmap = async () => ({ width: 3200, height: 2400, close() {} })
  globalThis.document = { createElement: (tag) => {
    assert.equal(tag, 'canvas')
    return {
      getContext: () => ({ drawImage: (...args) => assert.deepEqual(args.slice(1), [0, 0, 1600, 1200]) }),
      toBlob(callback, mime, quality) {
        assert.equal(mime, 'image/jpeg')
        assert.equal(quality, 0.85)
        callback(new Blob([jpeg], { type: mime }))
      },
    }
  } }
  await initChatBackground()
  await applyChatBackground(picked, undefined)
  const oldUrl = useChatBackground.getState().url
  assert.match(oldUrl, /^blob:/)
  await assert.rejects(applyChatBackground(picked, undefined), /IDB write failed/)
  assert.equal(useChatBackground.getState().url, oldUrl)
  await initChatBackground(null)
  await initChatBackground()
  assert.match(useChatBackground.getState().url, /^blob:/)
  await removeChatBackground(undefined)
  assert.equal(useChatBackground.getState().url, null)
  assert.equal(globalThis.webBackgroundBlob, undefined)
})
