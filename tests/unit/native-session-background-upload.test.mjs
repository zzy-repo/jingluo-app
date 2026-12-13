// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// 原生端（Android / iOS）会话自定义背景图与全局默认背景图上传回归单测：
// 覆盖真机 Hermes + React Native 环境的三重陷阱：
//   1. `fetch('file:///...')` 抛 `Network request failed`
//   2. `URL.createObjectURL(...)` 抛 `Cannot create URL for blob!`
//   3. 无 IndexedDB 时由 SQLite `app_assets` + 缓存 `file://` 预览句柄提供完整持久化与清理
//   4. 相机动态照片（JPEG EOI 后附带 XMP/MP4 尾部）、WebP、HEIC、PNG 全格式选图兼容
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')

const stubs = {
  'expo-document-picker': inlineModule(
    'export async function getDocumentAsync(options) { return globalThis.__testBgDocPicker(options) }',
  ),
  'expo-image-manipulator': inlineModule(`
    export const SaveFormat = { JPEG: 'jpeg' };
    export const ImageManipulator = { manipulate: (...args) => globalThis.__testBgMedia.manipulate(...args) };
  `),
  'react-native': inlineModule(
    'export const Image = { getSize: (...args) => globalThis.__testBgMedia.getSize(...args) }',
  ),
  '@jingluo/infrastructure/filesystem/native': inlineModule(`
    export const listCacheFiles = async ({ nameFilter }) => {
      if (!nameFilter.test('default-background-100-1.jpg') || !nameFilter.test('session-background-100-1.jpg') || nameFilter.test('backup-100.jlpk')) {
        throw new Error('insecure cache scope');
      }
      return [];
    };
    export const readUriBytes = (...args) => globalThis.__testBgMedia.read(...args);
    export const removeCacheUri = (...args) => globalThis.__testBgMedia.remove(...args);
    export const writeCacheBytes = (...args) => globalThis.__testBgMedia.write(...args);
  `),
}

installTsResolve({
  stubs,
  onResolve: (specifier, { parentURL }) =>
    /\/useChatSessionBackground\.ts$/u.test(parentURL ?? '') && specifier === 'react'
      ? react
      : undefined,
})

const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSettingsFake } = await loadTsModule('src/features/settings/index.ts')
const bg = await loadTsModule('apps/mobile/src/shell/adapters/sessionBackground.ts')
const { nativeDefaultBackgroundMedia, nativeSessionBackgroundPreviewMedia } = await loadTsModule(
  'apps/mobile/src/shell/adapters/defaultChatBackgroundNative.ts',
)
const { pickSessionBackgroundImage } = await loadTsModule(
  'apps/mobile/src/presentation/chat/sessionBackgroundPickAdapter.ts',
)
const { useChatSessionBackground } = await loadTsModule(
  'apps/mobile/src/presentation/chat/useChatSessionBackground.ts',
)
const { createChatDrawerPorts } = await loadTsModule('apps/mobile/src/presentation/chat/chatDrawerPorts.ts')

const jpeg64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q=='
const png64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII='

const cleanJpeg = Uint8Array.from(Buffer.from(jpeg64, 'base64'))
const cleanPng = Uint8Array.from(Buffer.from(png64, 'base64'))
// 小米 HyperOS / Android 动态照片：标准 JPEG 后紧跟 XMP / MP4 尾部字节（末尾不再是 FF D9）
const motionPhotoJpeg = Uint8Array.from([
  ...cleanJpeg,
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
])
// WebP 魔数：RIFF + size + WEBP + VP8
const sampleWebp = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x18, 0x00, 0x00, 0x00,
])
// HEIC 魔数：size + ftypheic
const sampleHeic = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
])

const installFakeNativeMedia = (sourceMap) => {
  const removed = []
  const cacheFiles = new Map()
  globalThis.__testBgMedia = {
    removed,
    cacheFiles,
    manipulate(_uri, options) {
      assert.deepEqual(options, { maxWidth: 1600, maxHeight: 1600 })
      let targetW = 1600
      let targetH = 1200
      return {
        reset() {
          return {
            resize(r) {
              if (r.width) targetW = r.width
              if (r.height) targetH = r.height
            },
          }
        },
        release() {},
        async renderAsync() {
          return {
            width: targetW,
            height: targetH,
            release() {},
            async saveAsync(saveOpts) {
              assert.deepEqual(saveOpts, { format: 'jpeg', compress: 0.85 })
              return { uri: 'file:///app/cache/ImageManipulator/reencoded.jpg' }
            },
          }
        },
      }
    },
    async read(uri) {
      if (uri === 'file:///app/cache/ImageManipulator/reencoded.jpg') {
        return cleanJpeg
      }
      const found = sourceMap.get(uri)
      if (!found) throw new Error(`missing fake source ${uri}`)
      return found
    },
    async remove(uri) {
      removed.push(uri)
      cacheFiles.delete(uri)
    },
    async write(name, bytes) {
      const uri = `file:///app/cache/${name}`
      cacheFiles.set(uri, bytes)
      return uri
    },
    async getSize(uri) {
      assert.equal(cacheFiles.has(uri), true, `Image.getSize must inspect existing cache file ${uri}`)
      return { width: 1600, height: 1200 }
    },
  }
  return { removed, cacheFiles }
}

test('[1] 原生选图兼容标准 JPEG / 动态照片 JPEG / PNG / WebP / HEIC，且绝不调用 fetch(file://) 或 URL.createObjectURL', async (t) => {
  const savedFetch = globalThis.fetch
  const savedCreateObjectURL = URL.createObjectURL
  globalThis.fetch = async (url) => {
    throw new TypeError(`Network request failed for ${String(url)}`)
  }
  URL.createObjectURL = () => {
    throw new Error('Cannot create URL for blob!')
  }
  t.after(() => {
    globalThis.fetch = savedFetch
    URL.createObjectURL = savedCreateObjectURL
    delete globalThis.__testBgDocPicker
    delete globalThis.__testBgMedia
  })

  const samples = [
    ['file:///app/cache/DocumentPicker/std.jpg', cleanJpeg],
    ['file:///app/cache/DocumentPicker/motion.jpg', motionPhotoJpeg],
    ['file:///app/cache/DocumentPicker/shot.png', cleanPng],
    ['file:///app/cache/DocumentPicker/gallery.webp', sampleWebp],
    ['file:///app/cache/DocumentPicker/camera.heic', sampleHeic],
  ]
  const sourceMap = new Map(samples)
  const { removed, cacheFiles } = installFakeNativeMedia(sourceMap)

  for (const [uri, bytes] of samples) {
    globalThis.__testBgDocPicker = async () => ({
      canceled: false,
      assets: [{ uri, size: bytes.byteLength, mimeType: 'application/octet-stream' }],
    })
    const picked = await pickSessionBackgroundImage()
    assert.ok(picked !== null)
    assert.ok(picked.data instanceof Uint8Array)
    assert.deepEqual(picked.data, cleanJpeg)
    assert.match(picked.previewUri, /^file:\/\/\/app\/cache\/session-background-\d+-\d+\.jpg$/)
    assert.equal(cacheFiles.has(picked.previewUri), true)
    assert.equal(removed.includes(uri), true, `DocumentPicker 临时副本必须及时清理: ${uri}`)
    picked.releasePreview?.()
    await Promise.resolve()
    assert.equal(cacheFiles.has(picked.previewUri), false, 'releasePreview 必须清理预览缓存文件')
  }

  // 非图片脏字节在选图和全局默认背景中均必须拒绝
  const badUri = 'file:///app/cache/DocumentPicker/not-an-image.bin'
  sourceMap.set(badUri, Uint8Array.of(1, 2, 3, 4, 5))
  await assert.rejects(() => nativeDefaultBackgroundMedia.compressPicked(badUri, 5), /invalid-image/)
})

test('[2] useChatSessionBackground + SQLite 后端在 React Native 环境下完整走通：选图预览 -> 保存落库 -> 重启回读 -> 取消/恢复默认清理', async (t) => {
  const savedCreateObjectURL = URL.createObjectURL
  URL.createObjectURL = () => {
    throw new Error('Cannot create URL for blob!')
  }
  const driver = createNodeSqliteDriver()
  await applySqliteSchema(driver)

  const pickedUri = 'file:///app/cache/DocumentPicker/picked-motion.jpg'
  const sourceMap = new Map([[pickedUri, motionPhotoJpeg]])
  const { cacheFiles } = installFakeNativeMedia(sourceMap)
  globalThis.__testBgDocPicker = async () => ({
    canceled: false,
    assets: [{ uri: pickedUri, size: motionPhotoJpeg.byteLength }],
  })

  const sqliteBackend = bg.createSqliteSessionBackgroundImageBackend(
    driver,
    () => 1700000000000,
    nativeSessionBackgroundPreviewMedia,
  )
  bg.setSessionBackgroundImageBackend(sqliteBackend)

  t.after(() => {
    URL.createObjectURL = savedCreateObjectURL
    bg.setSessionBackgroundImageBackend(undefined)
    driver.close()
    delete globalThis.__testBgDocPicker
    delete globalThis.__testBgMedia
  })

  const fakeSettings = createSettingsFake()
  const ports = createChatDrawerPorts({
    ports: { features: { sessions: { store: {} }, settings: fakeSettings.deps } },
    features: { announcements: {}, sessions: {} },
  })

  let latestApi = null
  function Harness(props) {
    latestApi = useChatSessionBackground({
      ports,
      sessionId: props.sessionId,
      nonce: props.nonce,
      pickImage: pickSessionBackgroundImage,
    })
    return null
  }

  const root = createRoot(Harness, { sessionId: 's-native', nonce: 1 })
  t.after(() => unmount(root))
  await settle(root)

  // 1. 点击「上传自定义图片」：不报错、自动切到 custom、立即生成本地 file:// 预览图
  await latestApi.upload()
  await settle(root)
  assert.equal(latestApi.status, null, '选图后不得出现 保存失败，请重试。')
  assert.equal(latestApi.draft.style, 'custom')
  const draftPreviewUri = latestApi.previewImageUri
  assert.match(draftPreviewUri, /^file:\/\/\/app\/cache\/session-background-\d+-\d+\.jpg$/)
  assert.equal(cacheFiles.has(draftPreviewUri), true)

  // 2. 调整淡化与模糊后点击「保存设置」：落入 SQLite app_assets 与 settings 表，释放草稿临时预览，切换为正式预览 URI
  latestApi.setOpacity(35)
  latestApi.setBlur(6)
  await settle(root)
  const savedOk = await latestApi.save()
  await settle(root)
  assert.equal(savedOk, true)
  assert.equal(latestApi.status, null)
  assert.deepEqual(latestApi.applied, { style: 'custom', opacity: 35, blur: 6 })
  assert.equal(cacheFiles.has(draftPreviewUri), false, '保存成功后草稿临时预览文件应立即释放')
  const appliedUri1 = latestApi.appliedImageUri
  assert.match(appliedUri1, /^file:\/\/\/app\/cache\/session-background-\d+-\d+\.jpg$/)
  assert.equal(cacheFiles.has(appliedUri1), true)

  const row = await (await driver.prepare('SELECT key, bytes, mime_type FROM app_assets WHERE key = ?')).get([
    'chat-session-bg.s-native',
  ])
  assert.ok(row !== undefined)
  assert.equal(row.mime_type, 'image/jpeg')
  assert.deepEqual(row.bytes, cleanJpeg)

  // 3. 模拟冷启动重载（新后端实例从同一 SQLite 库重新回读）
  const rebootBackend = bg.createSqliteSessionBackgroundImageBackend(
    driver,
    () => 1700000001000,
    nativeSessionBackgroundPreviewMedia,
  )
  bg.setSessionBackgroundImageBackend(rebootBackend)
  root.props = { sessionId: 's-native', nonce: 2 }
  root.dirty = true
  await settle(root)
  assert.deepEqual(latestApi.applied, { style: 'custom', opacity: 35, blur: 6 })
  assert.match(latestApi.appliedImageUri, /^file:\/\/\/app\/cache\/session-background-\d+-\d+\.jpg$/)

  // 4. 选了新图但直接关面板放弃（revertDraft）：新草稿缓存文件立即回收，已生效背景不变
  const keptAppliedUri = latestApi.appliedImageUri
  await latestApi.upload()
  await settle(root)
  const discardedDraftUri = latestApi.previewImageUri
  assert.notEqual(discardedDraftUri, keptAppliedUri)
  assert.equal(cacheFiles.has(discardedDraftUri), true)
  latestApi.revertDraft()
  await settle(root)
  assert.equal(cacheFiles.has(discardedDraftUri), false)
  assert.equal(latestApi.previewImageUri, keptAppliedUri)

  // 5. 点击「恢复默认」：SQLite app_assets 行、settings 键、缓存预览文件全部清干净
  const resetOk = await latestApi.reset()
  await settle(root)
  assert.equal(resetOk, true)
  assert.equal(latestApi.applied, null)
  assert.equal(latestApi.appliedImageUri, null)
  assert.equal(cacheFiles.has(keptAppliedUri), false)
  const afterResetRow = await (await driver.prepare('SELECT key FROM app_assets WHERE key = ?')).get([
    'chat-session-bg.s-native',
  ])
  assert.equal(afterResetRow, undefined)
})
