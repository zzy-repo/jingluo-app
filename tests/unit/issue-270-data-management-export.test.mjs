import assert from 'node:assert/strict'
import test from 'node:test'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const state = { files: new Map(), shares: [], removals: [], writes: [], browser: false, shareAvailable: true }
globalThis.__issue270 = state
const cache = 'file:///app/cache/'
const fileName = 'jingluo-history-20261205-1339.zip'
installTsResolve({ stubs: {
  'expo-document-picker': inlineModule('export const getDocumentAsync = async () => { throw new Error("unexpected picker") }'),
  'expo-sharing': inlineModule(`
    export const isAvailableAsync = async () => globalThis.__issue270.shareAvailable
    export const shareAsync = async (uri) => globalThis.__issue270.shares.push(uri)
  `),
  '@jingluo/infrastructure/filesystem/native': inlineModule(`
    const state = globalThis.__issue270
    const cache = ${JSON.stringify(cache)}
    export const readUriBytes = async () => { throw new Error('unexpected read') }
    export const removeCacheUri = async () => { throw new Error('unexpected URI removal') }
    export const writeCacheBytes = async (name, bytes) => {
      state.writes.push(name)
      state.files.set(cache + name, { bytes: bytes.slice(), mtimeMs: Date.now() })
      return cache + name
    }
    export const listCacheFiles = async ({nameFilter}) => {
      if (state.listError) throw state.listError
      return [...state.files].flatMap(([uri, {bytes, mtimeMs}]) => {
        const name = uri.slice(cache.length)
        return uri.startsWith(cache) && !name.includes('/') && nameFilter.test(name)
          ? [{name, byteLength: bytes.byteLength, mtimeMs}]
          : []
      })
    }
    export const removeCacheFile = async (name) => {
      state.removals.push(name)
      state.files.delete(cache + name)
    }
  `),
  './dataManagementRuntime.js': inlineModule('export const assertImportArchiveSize = () => {}; export class ImportTooLargeError extends Error {}; export const planDownloadGate = () => ({ok:true})'),
  './browserDownloadAdapter.js': inlineModule(`
    export const isBrowserHost = () => globalThis.__issue270.browser
    export const readBrowserFileBytes = async () => { throw new Error('unexpected browser read') }
    export const downloadBytesInBrowser = (...args) => { globalThis.__issue270.download = args; return {ok:true} }
  `),
} })
const { createExpoDataManagementIo } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const { createNativeExportCacheIo } = await loadTsModule('apps/mobile/src/presentation/data-protection/exportCacheNativeIo.ts')
const { EXPORT_CACHE_GRACE_MS } = await loadTsModule('apps/mobile/src/presentation/data-protection/exportCacheSweep.ts')
const seed = (uri, mtimeMs) => state.files.set(uri, { bytes: Uint8Array.of(0), mtimeMs })

test('production saveZip shares distinct same-minute paths and keeps both payloads', async () => {
  const results = await Promise.all([1, 2].map((value) => createExpoDataManagementIo().saveZip({ fileName, bytes: Uint8Array.of(value) })))
  assert.ok(results.every((result) => result.shared))
  assert.equal(state.shares.length, 2)
  assert.equal(new Set(state.shares).size, 2, 'same-minute exports shared the same cache URI')
  assert.ok(state.shares.every((uri) => uri.startsWith(cache + fileName.slice(0, -4)) && uri.endsWith('.zip')))
  assert.deepEqual(state.shares.map((uri) => state.files.get(uri).bytes[0]).sort(), [1, 2])
})

test('production saveZip sweeps stale exports only, including legacy filenames', async () => {
  const stale = [
    fileName,
    'jingluo-chats-20261205-1339.zip',
    'jingluo-archive-20261205-1339.jlpk',
    'jingluo-history-20261205-1339-1234567890abcdef1234567890abcdef-1.zip',
  ]
  const old = Date.now() - EXPORT_CACHE_GRACE_MS - 1000
  for (const name of stale) seed(cache + name, old)
  const retained = [
    [cache + 'jingluo-history-20261205-1338.zip', Date.now()],
    [cache + 'jingluo-history-20261205-1337.zip', null],
    [cache + 'jingluo-history-20261205-1336.zip', Date.now() + 60_000],
    [cache + 'backup.zip', old],
    [cache + 'DocumentPicker/' + fileName, old],
    ['file:///storage/emulated/0/Download/' + fileName, old],
  ]
  for (const [uri, mtime] of retained) seed(uri, mtime)
  await createExpoDataManagementIo().saveZip({ fileName, bytes: Uint8Array.of(3) })
  assert.deepEqual(state.removals.slice().sort(), stale.slice().sort())
  for (const [uri] of retained) assert.ok(state.files.has(uri), uri)
  assert.equal(state.files.get(state.shares.at(-1)).bytes[0], 3)
  await assert.rejects(createNativeExportCacheIo().remove('backup.zip'))
  assert.deepEqual(state.removals.slice().sort(), stale.slice().sort())
})

test('saveZip writes and reports the actual filename if sweeping fails and sharing is unavailable', async () => {
  state.shareAvailable = false
  state.listError = new Error('simulated cache listing failure')
  const result = await createExpoDataManagementIo().saveZip({ fileName, bytes: Uint8Array.of(4) })
  assert.equal(result.shared, false)
  assert.equal(result.fileName, state.writes.at(-1))
  assert.equal(state.files.get(cache + result.fileName).bytes[0], 4)
})

test('browser saveZip uses the requested download filename without native writes', async () => {
  state.browser = true
  const writes = state.writes.length
  const bytes = Uint8Array.of(5)
  assert.deepEqual(await createExpoDataManagementIo().saveZip({ fileName, bytes }), { shared: true })
  assert.deepEqual(state.download, [bytes, fileName, 'application/zip'])
  assert.equal(state.writes.length, writes)
})
