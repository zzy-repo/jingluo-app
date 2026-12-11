import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createSpecializedAttachmentHost } = await loadTsModule('apps/mobile/src/shell/adapters/specializedAttachmentHost.ts')
const { createAttachmentParser } = await loadTsModule('packages/attachment-sdk/src/index.ts')

const mockCapabilities = {
  abi: 1,
  maxBytes: 4,
  engines: { xlsx: 'calamine-0.39.0-jl1', pdf: 'android-pdfrenderer-35-r1' },
}
const request = { bytes: new Uint8Array([1, 2, 3]), name: 'sample.PDF', mimeType: 'application/octet-stream', maxChars: 8 }

test('missing, throwing, invalid or disabled native capability does not replace legacy routes', () => {
  assert.equal(createSpecializedAttachmentHost(null), undefined)
  assert.equal(createSpecializedAttachmentHost({ capabilities: () => { throw new Error('unlinked') } }), undefined)
  for (const data of [null, { ...mockCapabilities, abi: 2 }, { ...mockCapabilities, engines: {} },
    { ...mockCapabilities, engines: { xlsx: 'ERR:corrupt:bad' } },
    { ...mockCapabilities, engines: { ...mockCapabilities.engines, txt: 'experimental-1' } }]) {
    assert.equal(createSpecializedAttachmentHost({ capabilities: () => data }), undefined)
  }
})

test('source format, exact typed bytes, cache identity and MIME precedence are preserved', async () => {
  const inputs = []
  const module = {
    capabilities: () => mockCapabilities,
    extract: async (...args) => { inputs.push(args); return { ok: true, text: '正文' } },
  }
  const host = createSpecializedAttachmentHost(module)
  assert.deepEqual(host.formats, ['pdf', 'xlsx'])
  assert.equal(host.engineVersion, 'pdf=android-pdfrenderer-35-r1;xlsx=calamine-0.39.0-jl1')
  const result = await host.parse({ ...request, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  assert.deepEqual(result, { ok: true, format: 'pdf', text: '正文', warnings: [] })
  assert.deepEqual(inputs[0], ['pdf', request.bytes, request.maxChars])
  await host.parse({ ...request, name: 'no-extension', mimeType: 'application/pdf' })
  assert.equal(inputs[1][0], 'pdf')
  assert.deepEqual(await host.parse({ ...request, name: 'bad.xls', mimeType: 'application/pdf' }), { ok: false, code: 'unsupported' })
  assert.equal(inputs.length, 2)
  const sdk = createAttachmentParser({ mode: 'auto', host, hash: async () => 'a'.repeat(64) })
  assert.ok(sdk.parsers.some(({ parserVersion }) => parserVersion === 'calamine-xlsx@calamine-0.39.0-jl1'))
})

test('native errors and malformed success stay failures; over-budget input never reaches native', async () => {
  let response
  let calls = 0
  const host = createSpecializedAttachmentHost({
    capabilities: () => mockCapabilities,
    extract: async () => { calls++; if (response instanceof Error) throw response; return response },
  })
  assert.deepEqual(await host.parse({ ...request, bytes: new Uint8Array(5) }), { ok: false, code: 'too-large' })
  assert.deepEqual(await host.parse(request, AbortSignal.abort()), { ok: false, code: 'cancelled' })
  assert.equal(calls, 0)
  for (const [payload, code] of [
    [{ ok: false, code: 'encrypted', text: 'must not leak' }, 'encrypted'],
    [{ ok: false, code: 'invalid' }, 'corrupt'],
    [{ ok: true, text: '  ' }, 'corrupt'],
    [{ ok: true, text: '👩'.repeat(5) }, 'too-large'],
    [new Error('native failed'), 'native-crash'],
  ]) {
    response = payload
    assert.deepEqual(await host.parse(request), { ok: false, code })
  }
})
