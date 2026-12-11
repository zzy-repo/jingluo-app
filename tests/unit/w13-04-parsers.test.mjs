// [layer: unit | 依赖: fflate（仓内既有依赖，用来现场构造最小 docx） | 耗时: <2s]
// W13-04 子项 C：解析器（TXT 真实现 / DOCX 真实现 / PDF 桩）+ 缓存键（sha256 + parserVersion）。
//
// 这份用例只断言「真的能跑的路径」：
//   · TXT：UTF-8 / BOM / CRLF / 空文件 / 超长 / 坏字节；
//   · DOCX：现场用 fflate 打一个最小 zip（含 word/document.xml）→ 断言正文抽取；
//         损坏 zip / 非 zip / 加密（CFB 容器）/ 缺正文部件 → 各自明确的错误分类；
//   · PDF：**没有**解析能力时必须抛 `no-capability`，**不能**返回空正文（这条是 fail-closed 的核心）；
//   · 缓存：同 sha256 + 同版本命中、版本变化重算、键的格式。
//
// PDF 的真解析是 NOT_RUN（本仓无 PDF 依赖，W13-04 禁止新增），见 W13-04-REPORT.md。
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-parsers.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const portModule = await loadTsModule('src/features/attachments/parserPort.ts')
const parsers = await loadTsModule('src/infrastructure/attachments/parsers/index.ts')

const {
  AttachmentParseError,
  DEFAULT_PARSER_LIMITS,
  isAttachmentParseError,
  parseCacheKey,
  selectParser,
} = portModule
const { createMemoryParserCache, createParserRegistry, DEFAULT_PARSERS, docxParser, pdfParser, txtParser } = parsers

const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

/** 断言失败分类：返回错误对象，便于继续断言 detail（细节是定位问题的唯一线索）。 */
const rejectsWith = async (fn, expectedCode) => {
  try {
    await fn()
  } catch (error) {
    assert.ok(isAttachmentParseError(error), `应抛 AttachmentParseError，实际：${String(error)}`)
    assert.ok(error instanceof AttachmentParseError)
    assert.equal(error.code, expectedCode, `期望 ${expectedCode}，实际 ${error.code}（detail=${JSON.stringify(error.detail)}）`)
    return error
  }
  assert.fail(`应当抛 ${expectedCode}，但调用成功返回了`)
}

/** 现场构造最小 docx：只要 word/document.xml（正文），再加一个占位 [Content_Types].xml。 */
const makeDocx = (body, options = {}) => {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'word/document.xml': strToU8(xml),
    ...(options.extra ?? {}),
  })
}

// ───────────────────────── TXT ─────────────────────────

test('TXT-01 | 纯 UTF-8 正文逐字返回，不起 BOM/换行以外的改写', async () => {
  const result = await txtParser.parse(
    { bytes: utf8('你好，世界\nsecond line'), name: 'a.txt', mimeType: 'text/plain' },
    DEFAULT_PARSER_LIMITS
  )
  assert.equal(result.text, '你好，世界\nsecond line')
  assert.deepEqual(result.warnings, [])
})

test('TXT-02 | UTF-8 BOM 被剥离（正文首字符不是 U+FEFF）', async () => {
  const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8('带 BOM 的正文')])
  const result = await txtParser.parse({ bytes, name: 'bom.txt', mimeType: 'text/plain' }, DEFAULT_PARSER_LIMITS)
  assert.equal(result.text, '带 BOM 的正文')
  assert.equal(result.text.codePointAt(0), '带'.codePointAt(0))
})

test('TXT-03 | CRLF 与孤立 CR 都归一成 \\n', async () => {
  const result = await txtParser.parse(
    { bytes: utf8('a\r\nb\rc\n\r\nd'), name: 'crlf.txt', mimeType: 'text/plain' },
    DEFAULT_PARSER_LIMITS
  )
  assert.equal(result.text, 'a\nb\nc\n\nd')
})

test('TXT-04 | 空文件是合法输入：返回空正文，不报错（与「解析失败」区分开）', async () => {
  const result = await txtParser.parse(
    { bytes: new Uint8Array(0), name: 'empty.txt', mimeType: 'text/plain' },
    DEFAULT_PARSER_LIMITS
  )
  assert.equal(result.text, '')
  assert.deepEqual(result.warnings, [])
})

test('TXT-05 | 超长（字符上限）→ too-large，且**不**静默截断', async () => {
  const error = await rejectsWith(
    () =>
      txtParser.parse({ bytes: utf8('0123456789abcd'), name: 'long.txt', mimeType: 'text/plain' }, {
        maxBytes: 1024,
        maxChars: 8,
      }),
    'too-large'
  )
  assert.equal(error.detail.maxChars, 8)
  assert.equal(error.detail.chars, 14)
})

test('TXT-06 | 超长（字节上限）→ too-large（选解析器之前就该拒）', async () => {
  await rejectsWith(
    () =>
      txtParser.parse({ bytes: utf8('0123456789'), name: 'big.txt', mimeType: 'text/plain' }, { maxBytes: 4, maxChars: 100 }),
    'too-large'
  )
})

test('TXT-07 | 含 NUL 字节（改名的二进制）→ corrupt，不当文本解析', async () => {
  const bytes = Uint8Array.from([0x68, 0x69, 0x00, 0x00, 0x21])
  const error = await rejectsWith(
    () => txtParser.parse({ bytes, name: 'binary.txt', mimeType: 'text/plain' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'binary-content')
})

test('TXT-08 | 非法 UTF-8（GBK 片段）→ corrupt，不返回满屏替换字符', async () => {
  // 0xD6 0xD0 是 GBK 的「中」，在 UTF-8 里是非法前导序列
  const bytes = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4])
  const error = await rejectsWith(
    () => txtParser.parse({ bytes, name: 'gbk.txt', mimeType: 'text/plain' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'invalid-utf8')
})

test('TXT-09 | UTF-16LE（记事本「Unicode」）按 BOM 正确解码并留一条 warning', async () => {
  const text = '记事本存的 Unicode'
  const body = new Uint8Array(text.length * 2)
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    body[index * 2] = code & 0xff
    body[index * 2 + 1] = (code >> 8) & 0xff
  }
  const bytes = Uint8Array.from([0xff, 0xfe, ...body])
  const result = await txtParser.parse({ bytes, name: 'u16.txt', mimeType: 'text/plain' }, DEFAULT_PARSER_LIMITS)
  assert.equal(result.text, text)
  assert.equal(result.warnings.length, 1)
})

// ───────────────────────── DOCX ─────────────────────────

test('DOCX-01 | 最小 docx：段落 → 换行、实体解码、tab/br 映射', async () => {
  const body =
    '<w:p><w:r><w:t>第一段 &amp; 转义</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>第二段</w:t><w:tab/><w:t>制表后</w:t><w:br/><w:t>换行后</w:t></w:r></w:p>'
  const bytes = makeDocx(body)
  const result = await docxParser.parse({ bytes, name: 'a.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS)
  assert.equal(result.text, '第一段 & 转义\n第二段\t制表后\n换行后')
})

test('DOCX-02 | 修订删除文字（w:delText）不进正文，但留下可见 warning', async () => {
  const body =
    '<w:p><w:r><w:t>保留的部分</w:t></w:r>' +
    '<w:r><w:delText>被删掉的句子</w:delText></w:r></w:p>'
  const bytes = makeDocx(body)
  const result = await docxParser.parse({ bytes, name: 'del.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS)
  assert.equal(result.text, '保留的部分')
  assert.ok(!result.text.includes('被删掉'), '修订删除的文字不得出现在正文里')
  assert.equal(result.warnings.length, 1)
  assert.ok(result.warnings[0].includes('修订删除'))
})

test('DOCX-03 | 损坏 zip → corrupt（reason=zip-broken），不返回空正文', async () => {
  const good = makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>')
  const broken = good.slice(0, 40) // 截断 zip：本地文件头还在，中央目录没了
  const error = await rejectsWith(
    () => docxParser.parse({ bytes: broken, name: 'broken.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'zip-broken')
})

test('DOCX-04 | 根本不是 zip（改了扩展名的图片/文本）→ corrupt（reason=not-a-zip）', async () => {
  const error = await rejectsWith(
    () =>
      docxParser.parse({ bytes: utf8('我只是一个 txt'), name: 'fake.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'not-a-zip')
})

test('DOCX-05 | 加密 docx（OLE/CFB 容器）→ encrypted，而不是 corrupt', async () => {
  const cfb = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x01])
  const error = await rejectsWith(
    () => docxParser.parse({ bytes: cfb, name: 'secret.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS),
    'encrypted'
  )
  assert.equal(error.detail.reason, 'cfb-container')
})

test('DOCX-06 | zip 里没有 word/document.xml → corrupt（reason=missing-document-xml）', async () => {
  const bytes = zipSync({ 'word/styles.xml': strToU8('<w:styles/>') })
  const error = await rejectsWith(
    () => docxParser.parse({ bytes, name: 'nodoc.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'missing-document-xml')
})

test('DOCX-07 | 大小写变体 Word/document.xml 也能取到正文', async () => {
  const xml = '<w:document><w:body><w:p><w:r><w:t>大写路径</w:t></w:r></w:p></w:body></w:document>'
  const bytes = zipSync({ 'Word/document.xml': strToU8(xml) })
  const result = await docxParser.parse({ bytes, name: 'case.docx', mimeType: 'application/octet-stream' }, DEFAULT_PARSER_LIMITS)
  assert.equal(result.text, '大写路径')
})

// ───────────────────────── PDF（桩） ─────────────────────────

test('PDF-01 | 合法 PDF → no-capability（明确「当前构建无解析能力」），不返回空正文', async () => {
  const bytes = utf8('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF\n')
  const error = await rejectsWith(
    () => pdfParser.parse({ bytes, name: 'doc.pdf', mimeType: 'application/pdf' }, DEFAULT_PARSER_LIMITS),
    'no-capability'
  )
  assert.equal(error.detail.reason, 'pdf-parser-not-bundled')
  assert.equal(error.detail.requiredDependency, 'pdfjs-dist')
  assert.ok(String(error.detail.message).includes('PDF'))
})

test('PDF-02 | 加密 PDF（含 /Encrypt）→ encrypted（比「无能力」更准确的原因）', async () => {
  const bytes = utf8('%PDF-1.4\n1 0 obj\n<< /Filter /Standard >>\nendobj\ntrailer\n<< /Encrypt 5 0 R >>\n%%EOF\n')
  const error = await rejectsWith(
    () => pdfParser.parse({ bytes, name: 'locked.pdf', mimeType: 'application/pdf' }, DEFAULT_PARSER_LIMITS),
    'encrypted'
  )
  assert.equal(error.detail.reason, 'pdf-encrypt-flag')
})

test('PDF-03 | 没有 %PDF- 头的假 PDF → corrupt（不要把用户引向「等 PDF 支持」）', async () => {
  const error = await rejectsWith(
    () => pdfParser.parse({ bytes: utf8('这不是 PDF'), name: 'fake.pdf', mimeType: 'application/pdf' }, DEFAULT_PARSER_LIMITS),
    'corrupt'
  )
  assert.equal(error.detail.reason, 'missing-pdf-header')
})

// ───────────────────────── 选解析器 / 缓存 ─────────────────────────

test('SEL-01 | docx 排在 txt 前面：zip 不会先被兜底的文本解析器抢走', () => {
  const selected = selectParser(DEFAULT_PARSERS, { name: 'a.docx', mimeType: 'application/octet-stream' })
  assert.equal(selected.parserId, 'docx')
  assert.equal(selectParser(DEFAULT_PARSERS, { name: 'a.txt', mimeType: 'text/plain' }).parserId, 'txt')
  assert.equal(selectParser(DEFAULT_PARSERS, { name: 'a.pdf', mimeType: 'application/pdf' }).parserId, 'pdf')
})

test('SEL-02 | 不认识的格式 → unsupported（独立分类，不折叠成 corrupt）', async () => {
  const registry = createParserRegistry({ hash: sha256Hex })
  await rejectsWith(
    () => registry.parse({ bytes: Utf8('x'), name: 'a.xyz', mimeType: 'application/x-unknown' }),
    'unsupported'
  )
})

function Utf8(text) {
  return new TextEncoder().encode(text)
}

test('CACHE-01 | 同 sha256 + 同 parserVersion 只解析一次；键的格式是 <sha256>@<parserVersion>', async () => {
  let calls = 0
  const counting = {
    parserId: 'txt',
    parserVersion: 'txt@1',
    accepts: () => true,
    parse: async () => {
      calls += 1
      return { text: `第 ${calls} 次解析` }
    },
  }
  const cache = createMemoryParserCache()
  const registry = createParserRegistry({ parsers: [counting], cache, hash: sha256Hex })
  const bytes = Utf8('same content')
  const first = await registry.parse({ bytes, name: 'a.txt', mimeType: 'text/plain' })
  const second = await registry.parse({ bytes, name: 'a.txt', mimeType: 'text/plain' })

  assert.equal(calls, 1, '同一内容同一版本必须只解析一次')
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.equal(second.document.text, '第 1 次解析')
  assert.equal(first.cacheKey, second.cacheKey)
  assert.equal(first.cacheKey, parseCacheKey({ sha256: await sha256Hex(bytes), parserVersion: 'txt@1' }))
  assert.equal(cache.size, 1)
})

test('CACHE-02 | 解析器版本变化 → 键变化 → 重算（老缓存不得盖住新行为）', async () => {
  let calls = 0
  const makeParser = (parserVersion) => ({
    parserId: 'txt',
    parserVersion,
    accepts: () => true,
    parse: async () => {
      calls += 1
      return { text: `${parserVersion} 的正文` }
    },
  })
  const cache = createMemoryParserCache()
  const bytes = Utf8('same content')
  const v1 = await createParserRegistry({ parsers: [makeParser('txt@1')], cache, hash: sha256Hex }).parse({
    bytes,
    name: 'a.txt',
    mimeType: 'text/plain',
  })
  const v2 = await createParserRegistry({ parsers: [makeParser('txt@2')], cache, hash: sha256Hex }).parse({
    bytes,
    name: 'a.txt',
    mimeType: 'text/plain',
  })
  assert.equal(calls, 2, '版本变化必须重算')
  assert.notEqual(v1.cacheKey, v2.cacheKey)
  assert.equal(v2.cached, false)
  assert.equal(v2.document.text, 'txt@2 的正文')
  assert.equal(cache.size, 2)
})

test('CACHE-03 | 不同内容 → 不同键 → 各自解析（缓存不会跨内容串味）', async () => {
  const cache = createMemoryParserCache()
  const registry = createParserRegistry({ cache, hash: sha256Hex })
  const a = await registry.parse({ bytes: Utf8('AAA'), name: 'a.txt', mimeType: 'text/plain' })
  const b = await registry.parse({ bytes: Utf8('BBB'), name: 'b.txt', mimeType: 'text/plain' })
  assert.notEqual(a.cacheKey, b.cacheKey)
  assert.equal(a.document.text, 'AAA')
  assert.equal(b.document.text, 'BBB')
})

test('CACHE-04 | 失败不写缓存：坏文件的第二次调用仍然真的去解析（会再报一次）', async () => {
  const cache = createMemoryParserCache()
  const registry = createParserRegistry({ cache, hash: sha256Hex })
  const brokenDocx = makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>').slice(0, 40)
  await rejectsWith(
    () => registry.parse({ bytes: brokenDocx, name: 'broken.docx', mimeType: 'application/octet-stream' }),
    'corrupt'
  )
  assert.equal(cache.size, 0, '失败结果不得进缓存（否则一次误判就永久锁死）')
})

test('CACHE-05 | 真解析器走注册表端到端：docx 正文进缓存，第二次命中', async () => {
  const cache = createMemoryParserCache()
  const registry = createParserRegistry({ cache, hash: sha256Hex })
  const bytes = makeDocx('<w:p><w:r><w:t>注册表端到端</w:t></w:r></w:p>')
  const first = await registry.parse({ bytes, name: 'e2e.docx', mimeType: 'application/octet-stream' })
  const second = await registry.parse({ bytes, name: 'e2e.docx', mimeType: 'application/octet-stream' })
  assert.equal(first.document.text, '注册表端到端')
  assert.equal(first.document.parserId, 'docx')
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.equal(second.document.text, '注册表端到端')
})
