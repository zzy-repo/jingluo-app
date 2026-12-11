// [layer: unit | 依赖: 无（假宿主） | 耗时: <1s]
// 原生宿主契约：把「一条异步抽取调用」接成 `ParserPort` 之后必须仍然守住的四件事：
//   1. parserVersion 含引擎版本（否则引擎升级后老缓存会盖住新行为）；
//   2. 失败一律抛契约错误，**禁止**返回空正文冒充成功（字节非空却抽不到正文 = corrupt）；
//   3. 两档折叠（cancelled / native-crash → corrupt）必须保留原码在 detail.reason；
//   4. 预算（字节 / 字符）两道都要判，抽出后那道用**展开后的字符数**。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/attachment-sdk-native-host-contract.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const sdk = await loadTsModule('packages/attachment-sdk/src/index.ts')
const parsersModule = await loadTsModule('packages/infrastructure/src/parsers/index.ts')
const portModule = await loadTsModule('src/features/attachments/parserPort.ts')

const { createAttachmentParser } = sdk
const { createMemoryParserCache, DEFAULT_PARSERS } = parsersModule
const { isAttachmentParseError } = portModule

const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 body')
const pdfInput = { bytes: PDF_BYTES, name: 'x.pdf', mimeType: 'application/pdf' }

const makeHost = (overrides = {}) => {
  const calls = []
  const host = {
    engineVersion: 'xberg-1.5.5',
    formats: ['pdf'],
    parse: async (request) => {
      calls.push(request)
      return { ok: true, format: 'pdf', text: '原生抽取正文', warnings: [] }
    },
    ...overrides,
  }
  return { host, calls }
}

const codeOf = async (run) => {
  try {
    await run()
    return null
  } catch (error) {
    assert.ok(isAttachmentParseError(error), `非契约错误逃出了解析链：${String(error)}`)
    return { code: error.code, detail: error.detail ?? {} }
  }
}

test('NAT-A1 parserVersion 必须含引擎版本（缓存键靠它区分语义）', () => {
  const { host } = makeHost()
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  assert.equal(parser.mode, 'native')
  assert.equal(parser.engineVersion, 'xberg-1.5.5')
  assert.deepEqual(
    parser.parsers.map((entry) => entry.parserVersion),
    ['xberg-pdf@xberg-1.5.5', 'docx@1', 'doc@1', 'pdf@0', 'txt@1'],
  )
})

test('NAT-A2 原生能接的格式走原生，via 报 native，宿主被调用一次', async () => {
  const { host, calls } = makeHost()
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  const result = await parser.parse(pdfInput)
  assert.equal(result.document.text, '原生抽取正文')
  assert.equal(result.via, 'native')
  assert.equal(result.document.parserId, 'xberg-pdf')
  assert.equal(result.cacheKey, `${await sha256Hex(PDF_BYTES)}@xberg-pdf@xberg-1.5.5`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].maxChars > 0, true, 'maxChars 必须传给原生侧，让它自己提前止损')
})

test('NAT-A3 同 sha256 + 同引擎版本命中缓存，宿主不被二次调用', async () => {
  const { host, calls } = makeHost()
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex, cache: createMemoryParserCache() })
  const first = await parser.parse(pdfInput)
  const second = await parser.parse(pdfInput)
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.equal(calls.length, 1)
})

test('NAT-A4 引擎版本一变，缓存键就变（老缓存不得盖住新行为）', async () => {
  const cache = createMemoryParserCache()
  const before = createAttachmentParser({ mode: 'native', host: makeHost().host, hash: sha256Hex, cache })
  const after = createAttachmentParser({
    mode: 'native',
    host: makeHost({ engineVersion: 'xberg-1.6.0' }).host,
    hash: sha256Hex,
    cache,
  })
  const first = await before.parse(pdfInput)
  const second = await after.parse(pdfInput)
  assert.notEqual(first.cacheKey, second.cacheKey)
  assert.equal(second.cached, false, '换了引擎版本必须重算，不能命中老缓存')
})

test('NAT-A5 加密 PDF → encrypted，且不是空正文', async () => {
  const { host } = makeHost({
    parse: async () => ({ ok: false, code: 'encrypted', detail: { hint: '需先另存为不加密版本' } }),
  })
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  const failure = await codeOf(() => parser.parse(pdfInput))
  assert.equal(failure.code, 'encrypted')
  assert.equal(failure.detail.hint, '需先另存为不加密版本')
})

test('NAT-A6 native-crash / cancelled 折叠成 corrupt，但原码保留在 detail.reason', async () => {
  for (const code of ['native-crash', 'cancelled']) {
    const { host } = makeHost({ parse: async () => ({ ok: false, code }) })
    const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
    const failure = await codeOf(() => parser.parse(pdfInput))
    assert.equal(failure.code, 'corrupt', `${code} 应折叠成 corrupt`)
    assert.equal(failure.detail.reason, code, '折叠后必须留下原码，否则排查时分不清文件坏了还是引擎崩了')
  }
})

test('NAT-A7 有字节却抽出空正文 → corrupt（fail-closed，绝不返回空串冒充成功）', async () => {
  const { host } = makeHost({
    parse: async () => ({ ok: true, format: 'pdf', text: '', warnings: [] }),
  })
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  const failure = await codeOf(() => parser.parse(pdfInput))
  assert.equal(failure.code, 'corrupt')
  assert.equal(failure.detail.reason, 'native-returned-empty-text')
})

test('NAT-A8 0 字节的空文件抽成空串是合法结果（不算失败）', async () => {
  const { host } = makeHost({ parse: async () => ({ ok: true, format: 'txt', text: '', warnings: [] }) })
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  const result = await parser.parse({ bytes: new Uint8Array(0), name: 'empty.txt', mimeType: 'text/plain' })
  assert.equal(result.document.text, '')
})

test('NAT-A9 抽出后按字符数再判一次预算（展开后的正文可能远超原始字节）', async () => {
  const { host } = makeHost({
    parse: async () => ({ ok: true, format: 'pdf', text: 'x'.repeat(50), warnings: [] }),
  })
  const parser = createAttachmentParser({
    mode: 'native',
    host,
    hash: sha256Hex,
    limits: { maxChars: 10 },
  })
  const failure = await codeOf(() => parser.parse(pdfInput))
  assert.equal(failure.code, 'too-large')
  assert.equal(failure.detail.chars, 50)
})

test('NAT-A10 原始字节超预算 → too-large，宿主根本不被调用', async () => {
  const { host, calls } = makeHost()
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex, limits: { maxBytes: 3 } })
  const failure = await codeOf(() => parser.parse(pdfInput))
  assert.equal(failure.code, 'too-large')
  assert.equal(calls.length, 0)
})

test('NAT-A11 宿主不认的格式落到降级端口（混搭：pdf 原生，docx 仍走仓内实现）', async () => {
  const { host } = makeHost()
  const parser = createAttachmentParser({ mode: 'native', host, hash: sha256Hex })
  const result = await parser.parse({
    bytes: new TextEncoder().encode('混搭 docx 内容'),
    name: 'y.txt',
    mimeType: 'text/plain',
  })
  assert.equal(result.via, 'fallback')
  assert.equal(result.document.parserId, 'txt')
})

test('NAT-A12 mode:native 但无宿主 → 构造期就失败并指名缺什么（不静默降级）', () => {
  assert.throws(
    () => createAttachmentParser({ mode: 'native', hash: sha256Hex }),
    /mode=native 但没有任何原生宿主登记/,
  )
})

test('NAT-A13 宿主 formats 为空 → 构造期失败（装配错误，不退化成 fallback 骗人）', () => {
  const { host } = makeHost({ formats: [] })
  assert.throws(() => createAttachmentParser({ mode: 'native', host }), /formats 为空/)
})

test('NAT-A14 mode:auto 无宿主 → 降级 + 发 native-unavailable 诊断', () => {
  const diagnostics = []
  const parser = createAttachmentParser({
    mode: 'auto',
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    hash: sha256Hex,
  })
  assert.equal(parser.mode, 'fallback')
  assert.equal(parser.parsers, DEFAULT_PARSERS)
  assert.deepEqual(
    diagnostics.map((entry) => entry.event),
    ['native-unavailable'],
  )
})
