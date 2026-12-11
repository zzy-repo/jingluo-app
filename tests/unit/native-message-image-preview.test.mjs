// [layer: unit | dependencies: none | no build, browser, network or Android]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({ stubs: {
  '@jingluo/infrastructure/filesystem/native': inlineModule(`
    export const listCacheFiles = (...args) => globalThis.imageCache.list(...args);
    export const readUriBytes = (...args) => globalThis.imageCache.read(...args);
    export const removeCacheUri = (...args) => globalThis.imageCache.remove(...args);
    export const writeCacheBytes = (...args) => globalThis.imageCache.write(...args);
  `),
  'expo-image-manipulator': inlineModule(`
    export const SaveFormat = { PNG: 'png', JPEG: 'jpeg' };
    export const ImageManipulator = { manipulate: (...args) => globalThis.imageCache.manipulate(...args) };
  `),
} })
const { makeNativeMessageImage } = await loadTsModule('apps/mobile/src/shell/adapters/messageImagePreviewNative.ts')

test('native preview bounds decode and output, removes intermediates, and opens original separately', async () => {
  const bytes = Uint8Array.of(1, 2)
  const small = Uint8Array.of(3)
  const files = new Map([['file:///cache/message-preview-v1-1-1.jpg', bytes], ['file:///cache/backup.zip', bytes]])
  let dimensions = { width: 384, height: 190 }
  let releases = 0
  globalThis.imageCache = {
    list: async ({ nameFilter }) => [...files.keys()].filter((uri) => nameFilter.test(uri.split('/').at(-1))).map((uri) => ({ uri })),
    write: async (name, contents) => {
      const uri = `file:///cache/${name}`
      files.set(uri, contents)
      return uri
    },
    remove: async (uri) => { files.delete(uri) },
    read: async (uri, options) => {
      assert.equal(options.maxBytes, 640 * 1024)
      return files.get(uri)
    },
    manipulate: (uri, maxSize) => {
      assert.deepEqual(files.get(uri), bytes)
      assert.deepEqual(maxSize, { maxWidth: 384, maxHeight: 384 })
      return {
        release: () => { releases++ },
        renderAsync: async () => ({
          ...dimensions,
          release: () => { releases++ },
          saveAsync: async ({ format }) => {
            assert.equal(format, 'jpeg')
            const uri = 'file:///cache/generated.jpg'
            files.set(uri, small)
            return { uri }
          },
        }),
      }
    },
  }

  const thumb = await makeNativeMessageImage(bytes, 'image/jpeg', false)
  assert.deepEqual([...files], [['file:///cache/backup.zip', bytes], [thumb.uri, small]])
  assert.equal(releases, 2)
  const original = await makeNativeMessageImage(bytes, 'image/jpeg', true)
  assert.equal(releases, 2)
  assert.equal(files.get(original.uri), bytes)
  original.release()
  thumb.release()
  dimensions = { width: 385, height: 190 }
  const fallback = await makeNativeMessageImage(bytes, 'image/jpeg', false)
  assert.equal(files.get(fallback.uri), bytes)
  fallback.release()
  const large = new Uint8Array(640 * 1024 + 1)
  globalThis.imageCache.manipulate = () => { throw new Error('Cannot decode') }
  await assert.rejects(makeNativeMessageImage(large, 'image/jpeg', false), /Cannot decode/)
  assert.equal(releases, 4)
  assert.deepEqual([...files.keys()], ['file:///cache/backup.zip'])
})
