import test from 'node:test'
import assert from 'node:assert/strict'
import { installTsResolve, loadTsModule, inlineModule } from '../helpers/dom-env.mjs'

const state = { picked: null, bytes: new Uint8Array(), readCalls: [], browser: false }
globalThis.__picker237 = state
const LIMIT = 64
const runtimeStub = inlineModule(`export const DEFAULT_MAX_IMPORT_BYTES=${LIMIT}; export const ImportTooLargeError=class ImportTooLargeError extends Error { constructor(actualBytes,limitBytes){super('import-too-large');this.name='ImportTooLargeError';this.actualBytes=actualBytes;this.limitBytes=limitBytes} }; export const assertImportArchiveSize=(n,limit=${LIMIT})=>{if(typeof n==='number'&&n>limit) throw new ImportTooLargeError(n,limit)}; export const planDownloadGate=()=>({ok:true});`)
const pickerStub = inlineModule(`export const getDocumentAsync=async()=>globalThis.__picker237.picked;`)
const fsStub = inlineModule(`export const readUriBytes=async (...args)=>{globalThis.__picker237.readCalls.push(args); if(globalThis.__picker237.readError) throw globalThis.__picker237.readError; const b=globalThis.__picker237.bytes;if(b.byteLength>args[1].maxBytes) throw new RangeError('picked-file-too-large'); return b}; export const writeCacheBytes=async()=>'';`)
const shareStub = inlineModule(`export const isAvailableAsync=async()=>false; export const shareAsync=async()=>{};`)
const nativeStub = inlineModule(`export const Alert={alert(){}}; export const Platform={OS:'ios'};`)
const browserStub = inlineModule(`export const isBrowserHost=()=>globalThis.__picker237.browser; export const readBrowserFileBytes=async()=>globalThis.__picker237.bytes; export const downloadBytesInBrowser=()=>({ok:true});`)
installTsResolve({ stubs: {
  'expo-document-picker': pickerStub,
  '@jingluo/infrastructure/filesystem/native': fsStub,
  'expo-sharing': shareStub,
  'react-native': nativeStub,
  './browserDownloadAdapter.js': browserStub,
  '../data-protection/exportCacheNativeIo.js': inlineModule(`export const removeImportCopy = (uri) => globalThis.__picker237.removeImportCopy(uri); export const createNativeExportCacheIo = () => { throw new Error('unexpected export') };`),
  './dataManagementRuntime.js': runtimeStub,
  '@jingluo/contracts/limits': inlineModule(`export const DEFAULT_MAX_IMPORT_BYTES=${LIMIT};`),
} })
const { createExpoDataManagementIo } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const io = createExpoDataManagementIo()
const PICKER_COPY = 'file:///app/cache/DocumentPicker/copy.zip'
const cleanupCalls = []
state.removeImportCopy = async (uri) => {
  cleanupCalls.push(uri)
  if (state.cleanupError) throw state.cleanupError
}
const setup = ({ size, actual, canceled = false, browser = false, uri = PICKER_COPY, cleanupError }) => {
  const asset = { uri, ...(size === undefined ? {} : { size }) }
  state.picked = canceled ? { canceled: true, assets: [] } : { canceled: false, assets: [asset] }
  state.bytes = new Uint8Array(actual)
  state.readCalls.length = 0
  state.browser = browser
  state.cleanupError = cleanupError
  cleanupCalls.length = 0
}

test('native picker reads with maxBytes and cleans up its copy when asset.size is missing', async () => {
  setup({ actual: 32 })
  assert.equal((await io.pickZip()).byteLength, 32)
  assert.deepEqual(state.readCalls, [[PICKER_COPY, { maxBytes: LIMIT }]])
  assert.deepEqual(cleanupCalls, [PICKER_COPY])
})

for (const uri of ['content://provider/document/42', 'file:///app/cache/backup.zip', 'file:///app/cache/DocumentPicker/%2e%2e/backup.zip']) {
  test(`native picker skips cleanup for ${uri}`, async () => {
    setup({ actual: 32, uri })
    assert.equal((await io.pickZip()).byteLength, 32)
    assert.deepEqual(state.readCalls, [[uri, { maxBytes: LIMIT }]])
    assert.deepEqual(cleanupCalls, [])
  })
}

test('missing and lying-small size metadata cannot bypass the actual-byte limit', async () => {
  setup({ actual:LIMIT+1 })
  await assert.rejects(io.pickZip(),{name:'ImportTooLargeError'})
  assert.deepEqual(cleanupCalls, [PICKER_COPY])
  setup({ size:1,actual:LIMIT+1 })
  await assert.rejects(io.pickZip(),{name:'ImportTooLargeError'})
  assert.equal(state.readCalls[0][1].maxBytes,LIMIT)
})

test('declared size above limit fails before native byte read', async () => {
  setup({ size:LIMIT+1,actual:4 })
  await assert.rejects(io.pickZip(),{name:'ImportTooLargeError'})
  assert.equal(state.readCalls.length,0)
  assert.deepEqual(cleanupCalls, [PICKER_COPY])
})

test('cleanup failure preserves the original read error', async () => {
  const readError = new Error('read failed')
  setup({ actual: 32, cleanupError: new Error('cleanup failed') })
  state.readError = readError
  try {
    await assert.rejects(io.pickZip(), (error) => error === readError)
    assert.deepEqual(cleanupCalls, [PICKER_COPY])
  } finally {
    state.readError = undefined
  }
})

test('honest but inconsistent size is rejected after bounded read', async () => {
  setup({ size:40,actual:32 })
  await assert.rejects(io.pickZip(),{message:'picked-file-size-changed'})
  assert.equal(state.readCalls.length,1)
})

test('picker cancellation returns null and never reads a URI', async () => {
  setup({ actual:20,canceled:true })
  assert.equal(await io.pickZip(),null)
  assert.equal(state.readCalls.length,0)
})

test('browser blob URI stays on browser reader rather than native Content URI path', async () => {
  setup({ size:32,actual:32,browser:true,uri:'blob:https://example.test/archive' })
  assert.equal((await io.pickZip()).byteLength,32)
  assert.equal(state.readCalls.length,0)
  assert.deepEqual(cleanupCalls, [])
})
