// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// Phase 2（解析器 + 附件业务域）的收口用例。三组断言都是「迁移不许悄悄改行为」：
//
// 1. [导出面] `src/features/attachments/index.ts` 这个门面导出的**符号集合**与迁移前逐字相同
//    （硬编码清单：迁移漏掉一个文件、或者某个 `export *` 链断了，都会在这里红）。
//    为什么不 `import` 旧实现对比：旧实现已删，硬编码清单才是唯一能长期值守的那一份。
// 2. [fail-closed] 解析器的失败面仍按机器码分类：PDF 无实现 → `no-capability`（**不是空正文**），
//    加密 DOCX → `encrypted`，非 PDF 却叫 .pdf → `corrupt`，超字节预算 → `too-large`，TXT 真能解。
// 3. [缓存键] `parseCacheKey` 对同一 `(sha256, parserVersion)` 稳定，任一字段变即变。
//
// 另有一条防漂移：`@jingluo/contracts/limits` 的 `ATTACHMENT_LIMITS` 与 `src/services/limits.ts`
// 的 `LIMITS.attachments` 必须逐项一致（数值真源搬进 contracts 后，两处不许各走各的）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const assets = await loadTsModule('src/features/attachments/index.ts')
const parsers = await loadTsModule('src/infrastructure/attachments/parsers/index.ts')
const contract = await loadTsModule('packages/contracts/src/attachments.ts')
const contractLimits = await loadTsModule('packages/contracts/src/limits.ts')
const { LIMITS } = await loadTsModule('src/services/limits.ts')

/**
 * 门面导出集合台账：迁移前（HEAD 的 `src/features/attachments/index.ts`）实测 45 个，逐个手工登记；
 * 搬迁后新增的导出也要登记在这里（台账的作用是「名字不许悄悄少，也不许悄悄多」）。
 *
 * 搬迁后新增：`DEFAULT_PARSE_PROGRESS_VERSION`（46 个）—— 解析进度的版本进
 * `attachment_texts.parser_version` 主键，端口契约与实现层要读同一个默认版本。
 */
const EXPECTED_EXPORTS = [
  'AttachmentError',
  'AttachmentParseError',
  'DEFAULT_ATTACHMENT_LIMITS',
  'DEFAULT_PARSER_LIMITS',
  'DEFAULT_PARSE_PROGRESS_VERSION',
  'EMPTY_REF_STATE',
  'TRUNCATION_MARKER',
  'addAttachment',
  'addRefs',
  'assertRefInvariants',
  'assertWithinParserLimits',
  'attachmentFail',
  'attachmentIds',
  'buildContextPlan',
  'channelKindOf',
  'completeUtf8Length',
  'corruptOriginalLabel',
  'countRefs',
  'degradeUnavailable',
  'diffRefs',
  'displayTextOf',
  'estimateTokens',
  'fileExtensionOf',
  'fromRefs',
  'gateAttachmentSend',
  'isAttachmentError',
  'isAttachmentParseError',
  'isUploading',
  'missingOriginalLabel',
  'parseAttachment',
  'parseCacheKey',
  'parserFail',
  'refKey',
  'refsOf',
  'releaseAttachments',
  'removeBlockedAttachments',
  'removeMessageRefs',
  'removeRefs',
  'removeSessionRefs',
  'renderContextText',
  'resolveAttachment',
  'selectParser',
  'supportsDocumentAttachments',
  'toRefs',
  'truncateToTokens',
  'uploadAttachment',
]

const utf8 = (text) => new TextEncoder().encode(text)
const bytesOf = (...values) => Uint8Array.from(values)

/** 断言抛 `AttachmentParseError` 且机器码符合预期（分类被折叠成一句话就红）。 */
const rejectsWithCode = async (fn, expected) => {
  try {
    await fn()
  } catch (error) {
    assert.ok(
      error instanceof contract.AttachmentParseError,
      `应抛 AttachmentParseError，实际 ${error && error.name}: ${error && error.message}`
    )
    assert.equal(error.code, expected)
    assert.equal(contract.isAttachmentParseError(error), true)
    return error
  }
  assert.fail(`应当以 ${expected} 失败，但解析「成功」了（fail-closed 被破坏）`)
}

test('assets 门面的导出符号集合与迁移前完全相同（46 个，防迁移漏项 / 漏登记）', () => {
  const actual = Object.keys(assets).sort()
  assert.deepEqual(actual, [...EXPECTED_EXPORTS].sort())
})

test('契约真源：解析器端口的关键符号确实经门面可达', () => {
  for (const name of [
    'AttachmentParseError',
    'parseCacheKey',
    'selectParser',
    'assertWithinParserLimits',
    'fileExtensionOf',
    'parserFail',
    'isAttachmentParseError',
  ]) {
    assert.ok(name in assets, `门面缺少 ${name}`)
  }
  assert.equal(typeof assets.DEFAULT_PARSER_LIMITS.maxBytes, 'number')
  assert.equal(typeof assets.DEFAULT_ATTACHMENT_LIMITS.maxOriginalBytes, 'number')
})

test('fail-closed：PDF 无实现时抛 no-capability，绝不返回空正文', async () => {
  const error = await rejectsWithCode(
    () => parsers.pdfParser.parse({ bytes: utf8('%PDF-1.7\n...'), name: 'a.pdf', mimeType: 'application/pdf' }, parsers_limits()),
    'no-capability'
  )
  assert.equal(error.detail.parserId ?? 'pdf', 'pdf')
})

test('fail-closed：加密（CFB 容器）的 docx 报 encrypted', async () => {
  await rejectsWithCode(
    () =>
      parsers.docxParser.parse(
        { bytes: bytesOf(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0), name: 'x.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        parsers_limits()
      ),
    'encrypted'
  )
})

test('fail-closed：改名的假 PDF 报 corrupt（不是 no-capability）', async () => {
  await rejectsWithCode(
    () => parsers.pdfParser.parse({ bytes: utf8('这其实是一段文本'), name: 'fake.pdf', mimeType: 'application/pdf' }, parsers_limits()),
    'corrupt'
  )
})

test('fail-closed：字节预算超限报 too-large（拒绝而非截断）', async () => {
  await rejectsWithCode(
    () => parsers.txtParser.parse({ bytes: utf8('0123456789'), name: 'a.txt', mimeType: 'text/plain' }, { maxBytes: 4, maxChars: 100 }),
    'too-large'
  )
})

test('TXT 真能解：BOM 剥离 + CRLF 归一 + 空文件合法', async () => {
  const withBom = bytesOf(0xef, 0xbb, 0xbf, ...utf8('你好\r\n世界'))
  const output = await parsers.txtParser.parse(
    { bytes: withBom, name: 'a.txt', mimeType: 'text/plain' },
    parsers_limits()
  )
  assert.equal(output.text, '你好\n世界')
  assert.equal(withBom.byteLength, 3 + utf8('你好\r\n世界').byteLength)
  const empty = await parsers.txtParser.parse({ bytes: bytesOf(), name: 'empty.txt', mimeType: 'text/plain' }, parsers_limits())
  assert.deepEqual(empty.text, '')
})

test('parseCacheKey：同一 (sha256, parserVersion) 稳定，任一字段变化即变化', () => {
  const base = { sha256: 'a'.repeat(64), parserVersion: 'txt@1' }
  assert.equal(contract.parseCacheKey(base), contract.parseCacheKey({ ...base }))
  assert.notEqual(contract.parseCacheKey(base), contract.parseCacheKey({ ...base, parserVersion: 'txt@2' }))
  assert.notEqual(contract.parseCacheKey(base), contract.parseCacheKey({ ...base, sha256: 'b'.repeat(64) }))
  assert.equal(contract.parseCacheKey(base), `${base.sha256}@${base.parserVersion}`)
})

test('防漂移：contracts 的附件限值三项与 LIMITS.attachments 逐项一致', () => {
  assert.deepEqual(
    {
      maxSizeMb: contractLimits.ATTACHMENT_LIMITS.maxSizeMb,
      maxUserDataSizeMb: contractLimits.ATTACHMENT_LIMITS.maxUserDataSizeMb,
      maxCount: contractLimits.ATTACHMENT_LIMITS.maxCount,
    },
    {
      maxSizeMb: LIMITS.attachments.maxSizeMb,
      maxUserDataSizeMb: LIMITS.attachments.maxUserDataSizeMb,
      maxCount: LIMITS.attachments.maxCount,
    }
  )
  // 手写原值：搬家前后数值一个不许变（#275 的纪律，与本文件第二份来源互为见证）
  assert.deepEqual(
    { maxSizeMb: 64, maxUserDataSizeMb: 32, maxCount: 50 },
    {
      maxSizeMb: LIMITS.attachments.maxSizeMb,
      maxUserDataSizeMb: LIMITS.attachments.maxUserDataSizeMb,
      maxCount: LIMITS.attachments.maxCount,
    }
  )
  assert.equal(contractLimits.DEFAULT_PARSER_LIMITS.maxBytes, LIMITS.attachments.maxSizeMb * 1024 * 1024)
  assert.equal(assets.DEFAULT_ATTACHMENT_LIMITS.maxOriginalBytes, LIMITS.attachments.maxSizeMb * 1024 * 1024)
})

/** 解析预算：用契约里的默认值（与生产同口径），避免用例自己写一份数字。 */
function parsers_limits() {
  return contractLimits.DEFAULT_PARSER_LIMITS
}
