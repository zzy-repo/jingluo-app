import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { DOC_TEXT, makeBinaryDoc } from '../fixtures/issue-213-binary-doc.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createAttachmentParser } = await loadTsModule('packages/attachment-sdk/src/index.ts')
const { DEFAULT_PARSER_LIMITS } = await loadTsModule('packages/contracts/src/limits.ts')
const { openNativePickedByteReader } = await loadTsModule('packages/infrastructure/src/filesystem/native.ts')
const { createPickedFileParser } = await loadTsModule('apps/mobile/src/shell/adapters/chatAttachmentParser.ts')
const { createStatelessResponsesRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const hash = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const input = (bytes, name = 'synthetic.doc', mimeType = 'application/octet-stream') => ({ bytes, name, mimeType })

// On the old shell the no-stream fetch response returned exactly one page and
// silently used that truncated prefix. Exercise the same input through the picker adapter.
test('Web picker uses its Blob; parses >64 KiB of real DOC bytes into a Responses request without network', async () => {
  const { bytes } = makeBinaryDoc()
  assert.ok(bytes.length > 64 * 1024)
  const oldFetch = globalThis.fetch
  globalThis.fetch = () => assert.fail('document picker must not perform network requests')
  let parsed
  try {
    parsed = await createPickedFileParser()({
      uri: 'https://not-contacted.invalid', file: new Blob([bytes]), size: 1,
      name: 'synthetic.doc', mimeType: 'application/octet-stream',
    })
  } finally {
    globalThis.fetch = oldFetch
  }
  assert.deepEqual(parsed, { text: DOC_TEXT, sha256: await hash(bytes), parserVersion: 'doc@1' })
  const doc = { id: `att:${parsed.sha256}`, name: 'synthetic.doc', parserVersion: parsed.parserVersion }
  const request = await createStatelessResponsesRoundRequest({
    attachments: { readParseProgress: async (id, version) => {
      assert.deepEqual([id, version], [doc.id, 'doc@1'])
      return { done: true, text: parsed.text }
    } },
  })({
    context: { history: [], question: { id: 'q', role: 'user', content: 'What does the attachment say?', files: [doc] } },
    switches: { model: 'local-model', thinking: false, search: false },
  })
  assert.deepEqual(request.input, [{ role: 'user', content: `【附件：synthetic.doc】\n${DOC_TEXT}\n\nWhat does the attachment say?` }])
  assert.equal(request.store, false)
  assert.doesNotMatch(JSON.stringify(request), /file_id|att:/)
  await assert.rejects(createPickedFileParser()({
    uri: 'blob:oversized', size: 0, name: 'oversized.doc', mimeType: 'application/msword',
    file: { size: DEFAULT_PARSER_LIMITS.maxBytes + 1, slice: () => assert.fail('must reject before reading') },
  }), { code: 'too-large' })
})

test('native cache handle reads every page, probes the byte cap, and always closes', async () => {
  const { bytes } = makeBinaryDoc()
  const picked = { uri: 'file:///cache/synthetic.doc', name: 'synthetic.doc', mimeType: 'application/msword' }
  const { maxBytes } = DEFAULT_PARSER_LIMITS
  const calls = []
  let sources = [bytes, maxBytes + 1]
  let closed = 0
  const module = {
    File: class {
      exists = true
      bytes() { assert.fail('not a bounded native handle') }
      open() {
        const content = sources.shift()
        let position = 0
        return {
          readBytes(size) {
            calls.push(size)
            const end = Math.min(position + size, typeof content === 'number' ? content : content.length)
            const result = typeof content === 'number' ? new Uint8Array(end - position) : content.subarray(position, end)
            position = end
            return result
          },
          close() { closed += 1 },
        }
      }
    },
  }
  const parser = createPickedFileParser((uri) => openNativePickedByteReader(uri, { module }))
  assert.equal((await parser(picked)).text, DOC_TEXT)
  assert.equal(closed, 1)
  assert.deepEqual(calls, [65536, 65536, 65536 - (bytes.length - 65536)])
  calls.length = 0
  await assert.rejects(parser(picked), { code: 'too-large' })
  assert.equal(closed, 2)
  assert.equal(calls.reduce((sum, bytes) => sum + bytes, 0), maxBytes + 1)
  assert.equal(calls.at(-1), 1)
  await assert.rejects(parser({ ...picked, uri: 'https://not-contacted.invalid' }), { code: 'no-capability' })
  assert.equal(closed, 2)
})

test('Android host without DOC supports the shared fallback, including MIME-only picks and cache version', async () => {
  const parser = createAttachmentParser({
    mode: 'auto', hash,
    host: { engineVersion: 'xberg-1.5.5', formats: ['pdf'], parse: () => assert.fail('DOC must not go native') },
  })
  const picked = input(makeBinaryDoc().bytes, 'synthetic', 'application/msword')
  const result = await parser.parse(picked)
  assert.equal(result.via, 'fallback')
  assert.equal(result.document.text, DOC_TEXT)
  assert.equal(result.cacheKey, `${await hash(picked.bytes)}@doc@1`)
  assert.equal((await parser.parse(picked)).cached, true)
})

test('DOC rejects encrypted, fake formats, cyclic chains, malformed piece tables and budget overflow', async () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash })
  const change = async (mutate, code, reason) => {
    const fixture = makeBinaryDoc()
    mutate(fixture)
    await assert.rejects(parser.parse(input(fixture.bytes)), (error) => {
      assert.equal(error.code, code)
      if (reason !== undefined) assert.equal(error.detail.reason, reason)
      return true
    })
  }
  for (const bytes of ['PK\x03\x04 OOXML', '{\\rtf1 hello}', '<html>Word</html>'].map((s) => new TextEncoder().encode(s))) {
    await assert.rejects(parser.parse(input(bytes, 'sneaky.doc', 'text/plain')), { code: 'corrupt' })
  }
  await change(({ view, word }) => view.setUint16(word + 10, 0x300, true), 'encrypted')
  await change(({ view, word }) => view.setUint16(word + 10, 0x9300, true), 'encrypted')
  await change(({ view, word }) => view.setUint16(word + 2, 0x65, true), 'unsupported', 'doc-version')
  await change(({ view, dirAt }) => view.setUint32(dirAt + 128 + 68, 1, true), 'corrupt', 'cfb-directory-tree')
  await change(({ view, fatAt }) => view.setUint32(fatAt + 24, 5, true), 'corrupt', 'cfb-sector-allocation')
  await change(({ view, miniFatAt }) => view.setUint32(miniFatAt, 0, true), 'corrupt', 'cfb-mini-chain')
  await change(({ view, table }) => view.setUint32(table + 9, 0, true), 'corrupt', 'doc-piece-range')
  await change(({ view, table }) => view.setUint32(table + 19, 0x7fffffff, true), 'corrupt', 'doc-piece-range')
  const good = input(makeBinaryDoc().bytes)
  for (const limits of [{ maxBytes: good.bytes.length - 1 }, { maxChars: 3 }]) {
    await assert.rejects(createAttachmentParser({ mode: 'fallback', hash, limits }).parse(good), { code: 'too-large' })
  }
})
