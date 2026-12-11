import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, inlineModule, loadTsModule } from '../helpers/dom-env.mjs'

const nativeFs = inlineModule('export const readUriBytes = async () => new Uint8Array(); export const writeCacheBytes = async () => "file://cache"')
const runtime = inlineModule(`export const DEFAULT_MAX_IMPORT_BYTES = 4; export class ImportTooLargeError extends Error { constructor(actualBytes, limitBytes) { super('too-large'); this.name = 'ImportTooLargeError'; this.actualBytes = actualBytes; this.limitBytes = limitBytes; } } export const assertImportArchiveSize = (bytes, limitBytes = 4) => { if (bytes > limitBytes) throw new ImportTooLargeError(bytes, limitBytes); }; export const planDownloadGate = (bytes, limitBytes = 4) => ({ ok: bytes === undefined || bytes <= limitBytes, limitBytes, actualBytes: bytes });`)
const picker = inlineModule('export const getDocumentAsync = async () => ({ canceled: true, assets: [] })')
const sharing = inlineModule('export const isAvailableAsync = async () => false; export const shareAsync = async () => {}')
const rn = inlineModule('export const Alert = { alert() {} }; export const Platform = { OS: "web" }')
const nativeFetch = inlineModule('export const fetch = (...args) => globalThis.__mockNativeZipFetch(...args)')
installTsResolve({ stubs: {
  'expo-document-picker': picker,
  'expo-sharing': sharing,
  'expo/fetch': nativeFetch,
  '@jingluo/infrastructure/filesystem/native': nativeFs,
  'react-native': rn,
  './dataManagementRuntime.js': runtime,
  '../data-protection/exportCacheNativeIo.js': inlineModule('export const removeImportCopy = async () => {}; export const createNativeExportCacheIo = () => { throw new Error("unexpected export") }'),
  '@jingluo/contracts/limits': inlineModule('export const DEFAULT_MAX_IMPORT_BYTES = 4'),
} })
const { createExpoDataManagementIo, fetchZipBytesBounded } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const { parseHistoryZipLink, isOfficialObsZipLink } = await loadTsModule('apps/mobile/src/presentation/settings/historyZipLink.ts')
const { Platform } = await import(rn)
const obsLink = 'https://deepseek-chat-history-exports-prod.obs.cn-east-3.myhuaweicloud.com/00000000-0000-0000-0000-000000000000.zip?response-content-disposition=attachment%3B%20filename%3Ddeepseek_data-2026-12-06.zip&Expires=2147483647&AccessKeyId=EXAMPLE&Signature=abc/def%3D'

const streamResponse = (chunks, headers = {}, options = {}) => {
  let cancelled = false
  let index = 0
  const body = new ReadableStream({
    pull(controller) {
      if (options.never) return
      if (index < chunks.length) controller.enqueue(Uint8Array.from(chunks[index++]))
      else controller.close()
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers: new Headers(headers),
    body,
    get cancelled() { return cancelled },
    arrayBuffer() { options.arrayBufferCalled?.(); return Promise.resolve(new Uint8Array(chunks.flat()).buffer) },
  }
}

const withFetch = async (fetchImpl, run) => {
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try { await run() } finally { globalThis.fetch = original }
}

test('official OBS link preserves signature/query and rejects attached text without guessing a cutoff', () => {
  assert.equal(parseHistoryZipLink(` ${obsLink}\n`), obsLink)
  assert.equal(isOfficialObsZipLink(obsLink), true)
  assert.equal(parseHistoryZipLink(`${obsLink}请帮我导入`), null)
  assert.equal(parseHistoryZipLink(`${obsLink} 请帮我导入`), null)
  assert.equal(parseHistoryZipLink(obsLink.replace('https://', 'http://')), null)
  assert.equal(parseHistoryZipLink(obsLink.replace('.zip?', '.zip/../export.zip?')), null)
  assert.equal(parseHistoryZipLink(obsLink.replace('https://', 'https://user@')), null)
  assert.equal(parseHistoryZipLink(`${obsLink}#anchor`), null)
  assert.equal(isOfficialObsZipLink(obsLink.replace('.com/', '.com.invalid/')), false)
})

test('Android download uses native stream and passes the exact OBS link without credentials or redirect follow', async () => {
  const response = streamResponse([[80, 75], [3, 4]], { 'content-disposition': 'attachment; filename=export.zip' })
  Platform.OS = 'android'
  globalThis.__mockNativeZipFetch = async (url, init) => {
    assert.equal(url, obsLink)
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    return response
  }
  try {
    await withFetch(() => { throw Error('unexpected global fetch') }, async () => {
      assert.deepEqual([...await createExpoDataManagementIo().downloadZip(parseHistoryZipLink(obsLink))], [80, 75, 3, 4])
    })
  } finally {
    Platform.OS = 'web'
    delete globalThis.__mockNativeZipFetch
  }
})

test('OBS redirects and forbidden replies stop before consuming the body', async () => {
  for (const status of [302, 403]) {
    const response = streamResponse([], { location: 'https://example.invalid/elsewhere' }, { ok: false, status })
    await withFetch(async (_url, init) => {
      assert.equal(init.redirect, 'manual')
      return response
    }, async () => {
      await assert.rejects(fetchZipBytesBounded(obsLink), { status })
    })
    assert.equal(response.cancelled, true)
  }
})

test('bounded link download succeeds for an unknown/chunked body under cap without arrayBuffer', async () => {
  const response = streamResponse([[1, 2], [3, 4]])
  let arrayBufferCalled = false
  response.arrayBuffer = () => { arrayBufferCalled = true; return Promise.resolve(Uint8Array.of(1, 2, 3, 4).buffer) }
  await withFetch(async () => response, async () => {
    const bytes = await createExpoDataManagementIo().downloadZip('https://example.invalid/export.zip')
    assert.deepEqual([...bytes], [1, 2, 3, 4])
  })
  assert.equal(arrayBufferCalled, false)
})

test('bounded link download rejects understated content-length as soon as chunks exceed cap and cancels stream', async () => {
  const response = streamResponse([[1, 2], [3, 4], [5]], { 'content-length': '1' })
  await withFetch(async () => response, async () => {
    await assert.rejects(fetchZipBytesBounded('https://example.invalid/export.zip', { limitBytes: 4 }), { name: 'ImportTooLargeError' })
    assert.equal(response.cancelled, true)
  })
})

test('bounded link download rejects chunked oversize bodies without a declared length', async () => {
  const response = streamResponse([[1, 2], [3, 4], [5]])
  await withFetch(async () => response, async () => {
    await assert.rejects(fetchZipBytesBounded('https://example.invalid/export.zip', { limitBytes: 4 }), { name: 'ImportTooLargeError' })
    assert.equal(response.cancelled, true)
  })
})

test('bounded link download rejects a declared oversize body before reading and cancels it', async () => {
  const response = streamResponse([[1]], { 'content-length': '5' })
  await withFetch(async () => response, async () => {
    await assert.rejects(fetchZipBytesBounded('https://example.invalid/export.zip', { limitBytes: 4 }), { name: 'ImportTooLargeError' })
    assert.equal(response.cancelled, true)
  })
})

test('bounded link download handles non-2xx without consuming response body', async () => {
  let consumed = false
  const response = streamResponse([[1, 2]], {}, { ok: false, status: 503, arrayBufferCalled: () => { consumed = true } })
  await withFetch(async () => response, async () => {
    await assert.rejects(createExpoDataManagementIo().downloadZip('https://example.invalid/private?token=redacted'), /503/)
    assert.equal(consumed, false)
    assert.equal(response.cancelled, true)
  })
})

test('bounded download propagates caller cancellation and aborts the fetch', async () => {
  const controller = new AbortController()
  let fetchSignal
  await withFetch((_url, init) => {
    fetchSignal = init?.signal
    return new Promise((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  }, async () => {
    const promise = createExpoDataManagementIo().downloadZip('https://example.invalid/export.zip', controller.signal)
    controller.abort()
    await assert.rejects(promise, { name: 'AbortError' })
    assert.equal(fetchSignal?.aborted, true)
  })
})

test('bounded download propagates caller cancellation while reading a stalled body', async () => {
  const controller = new AbortController()
  const response = streamResponse([], {}, { never: true })
  await withFetch(async () => response, async () => {
    const promise = fetchZipBytesBounded('https://example.invalid/export.zip', { signal: controller.signal, limitBytes: 4 })
    setTimeout(() => controller.abort(), 5)
    await assert.rejects(promise, { name: 'AbortError' })
    assert.equal(response.cancelled, true)
  })
})

test('bounded download aborts a stalled response stream at its timeout', async () => {
  const response = streamResponse([], {}, { never: true })
  await withFetch(async () => response, async () => {
    await assert.rejects(fetchZipBytesBounded('https://example.invalid/export.zip', { timeoutMs: 10, limitBytes: 4 }), { name: 'TimeoutError' })
    assert.equal(response.cancelled, true)
  })
})

test('bounded download aborts stalled fetches at its timeout', async () => {
  let fetchSignal
  await withFetch((_url, init) => {
    fetchSignal = init?.signal
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  }, async () => {
    await assert.rejects(fetchZipBytesBounded('https://example.invalid/export.zip', { timeoutMs: 10, limitBytes: 4 }), { name: 'TimeoutError' })
    assert.equal(fetchSignal?.aborted, true)
  })
})
