// [layer: unit | 依赖: fflate（经 @jingluo/infrastructure 间接引入） | 耗时: <2s]
// 关键回归：**关闭 SDK 后与今天逐字节一致**。
//
// 断言方式刻意用「两条路跑同样的字节，结果必须完全相等」，而不是「断言 fallback 输出某个期望字符串」：
//   · 前者对未来的解析器改动免疫（旧实现怎么变，两边一起变，仍然相等）；
//   · 后者会在旧实现升级时误报。
// 另加一条**身份断言**：`parser.parsers === DEFAULT_PARSERS`（同一个数组对象），
// 证明走的是同一批 ParserPort 实例，而不是「另建了一份长得一样的表」。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/attachment-sdk-fallback-parity.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const sdk = await loadTsModule('packages/attachment-sdk/src/index.ts')
const parsersModule = await loadTsModule('packages/infrastructure/src/parsers/index.ts')
const portModule = await loadTsModule('src/features/attachments/parserPort.ts')

const { createAttachmentParser } = sdk
const { createParserRegistry, DEFAULT_PARSERS } = parsersModule
const { isAttachmentParseError } = portModule

const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')

/** 把「成功 / 失败」统一成一个可深比的对象，失败也参与比对（parity 不能只覆盖成功路径）。 */
const outcomeOf = async (parse) => {
  try {
    const result = await parse()
    return {
      ok: true,
      text: result.text,
      warnings: result.warnings ?? [],
      parserId: result.parserId,
      parserVersion: result.parserVersion,
    }
  } catch (error) {
    assert.ok(isAttachmentParseError(error), `非契约错误逃出了解析链：${String(error)}`)
    return { ok: false, code: error.code, detail: error.detail ?? {} }
  }
}

const registryOutcome = async (input) => {
  const registry = createParserRegistry({ hash: sha256Hex })
  return outcomeOf(async () => (await registry.parse(input)).document)
}

const sdkOutcome = async (parser, input) => outcomeOf(async () => (await parser.parse(input)).document)

const CASES = [
  // 真实现，正路径：必须有真实正文，否则 parity 就是「两边都失败」的空断言
  { name: 'txt', input: { bytes: new TextEncoder().encode('附件正文 hello 123'), name: 'a.txt', mimeType: 'text/plain' } },
  // 桩路径：pdf 现在恒 no-capability，两边都必须**抛**而不是返回空正文
  { name: 'pdf-stub', input: { bytes: new TextEncoder().encode('%PDF-1.7 not really'), name: 'a.pdf', mimeType: 'application/pdf' } },
  // 坏容器：不能当成功
  { name: 'docx-broken', input: { bytes: new TextEncoder().encode('PK\u0003\u0004not-a-real-zip'), name: 'a.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } },
  // 谁都不认的格式
  { name: 'unknown-format', input: { bytes: new Uint8Array([1, 2, 3]), name: 'a.bin', mimeType: 'application/octet-stream' } },
]

test('PAR-A1 mode:fallback 用的就是 DEFAULT_PARSERS 那一批实例（身份相等，不是复制）', () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash: sha256Hex })
  assert.equal(parser.mode, 'fallback')
  assert.equal(parser.engineVersion, 'repo-js@1')
  assert.equal(parser.parsers, DEFAULT_PARSERS, 'fallback 必须复用 DEFAULT_PARSERS 本体')
  assert.deepEqual(
    parser.parsers.map((entry) => entry.parserId),
    ['docx', 'doc', 'pdf', 'txt'],
  )
  assert.deepEqual(
    parser.parsers.map((entry) => entry.parserVersion),
    ['docx@1', 'doc@1', 'pdf@0', 'txt@1'],
  )
})

test('PAR-A2 同一份字节：fallback 与「直接 createParserRegistry(DEFAULT_PARSERS)」逐字段相等', async () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash: sha256Hex })
  for (const item of CASES) {
    const left = await sdkOutcome(parser, item.input)
    const right = await registryOutcome(item.input)
    assert.deepEqual(left, right, `case=${item.name} 的 fallback 结果与旧路径不一致`)
  }
})

test('PAR-A3 正路径确实抽出了真实正文（证明上面的相等不是「两边都失败」）', async () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash: sha256Hex })
  const outcome = await sdkOutcome(parser, CASES[0].input)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.text, '附件正文 hello 123')
  assert.equal(outcome.parserId, 'txt')
})

test('PAR-A4 pdf 无能力时两边都抛 no-capability（fail-closed，不返回空正文）', async () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash: sha256Hex })
  const outcome = await sdkOutcome(parser, CASES[1].input)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'no-capability')
  assert.deepEqual(outcome, await registryOutcome(CASES[1].input))
})

test('PAR-A5 缓存键与 via：fallback 产出的 document 不带原生前缀', async () => {
  const parser = createAttachmentParser({ mode: 'fallback', hash: sha256Hex })
  const first = await parser.parse(CASES[0].input)
  const second = await parser.parse(CASES[0].input)
  assert.equal(first.via, 'fallback')
  assert.equal(first.cacheKey, `${await sha256Hex(CASES[0].input.bytes)}@txt@1`)
  assert.equal(first.cached, false)
  assert.equal(second.cached, true, '同 sha256 + 同 parserVersion 必须命中内存缓存')
  assert.equal(second.document.text, first.document.text)
})

test('PAR-A6 显式 fallback 时即使登记了宿主，原生端口也一个都不进表', () => {
  const host = {
    engineVersion: 'xberg-1.5.5',
    formats: ['pdf'],
    parse: async () => ({ ok: true, format: 'pdf', text: '不该被调用', warnings: [] }),
  }
  const parser = createAttachmentParser({ mode: 'fallback', host, hash: sha256Hex })
  assert.equal(parser.mode, 'fallback')
  assert.equal(parser.parsers, DEFAULT_PARSERS)
  assert.deepEqual(
    parser.parsers.map((entry) => entry.parserId),
    ['docx', 'doc', 'pdf', 'txt'],
  )
})
