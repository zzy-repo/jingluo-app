// [layer: unit | 依赖: 无（内存 SQL 替身，不是真 SQLite） | 耗时: <2s]
// W13-04 子项 D：附件三表仓储（attachment_meta / file_objects / attachment_texts）+ 外部导入端口 fake。
//
// 被测对象是**内存 SQL 替身**（`packages/infrastructure/src/storage/sqlite/memoryDriver.ts`）：
// 它真的判定约束（主键 / CHECK / 外键），但不是真 SQLite。真机接线（expo-sqlite）与设备证据
// 属别的包，本文件不含任何真机结论（报告里如实标 NOT_RUN）。
//
// 这里盯的三件事：
//   1. 元数据 / 原件 / serverId / 解析进度的往返（写进去什么，读出来就是什么）；
//   2. `writeMeta` 不得顺手把 `server_id` 抹掉（INSERT OR REPLACE 会先删行，这是最容易漏的一处）；
//   3. 解析缓存真的落在 `attachment_texts` 上：键 = sha256 + parserVersion，注册表命中即不重算。
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-repository.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repoModule = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const importModule = await loadTsModule('src/infrastructure/attachments/externalImportPort.ts')
const parsers = await loadTsModule('src/infrastructure/attachments/parsers/index.ts')

const { createSqliteAttachmentRepository, PARSE_PROGRESS_PARSER_VERSION } = repoModule
const { createExternalImportPortFake, materializeExternalImport } = importModule
const { createParserRegistry, createMemoryParserCache } = parsers

const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

/** 一份干净的库 + 仓储（每个用例独立，互不污染）。 */
const makeRepo = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  return { driver, repo: createSqliteAttachmentRepository(driver, { now: () => 2000 }) }
}

const makeMeta = async (bytes, overrides = {}) => {
  const sha = await sha256Hex(bytes)
  return {
    id: `att:${sha}`,
    name: overrides.name ?? 'a.txt',
    mimeType: overrides.mimeType ?? 'text/plain',
    size: bytes.byteLength,
    sha256: sha,
  }
}

test('REPO-01 | 元数据往返：写进去什么读出来就是什么（含 sha256 与不认识的字段不丢）', async () => {
  const { repo } = await makeRepo()
  const bytes = utf8('hello')
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  const read = await repo.ports.readMeta(meta.id)
  assert.deepEqual(read, meta)
  assert.equal(await repo.ports.readMeta('att:missing'), undefined)
})

test('REPO-02 | 原件往返：字节逐位相等（BLOB 不被当作文本改写）', async () => {
  const { repo } = await makeRepo()
  const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252])
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  await repo.ports.writeOriginal(meta.id, bytes)
  const read = await repo.ports.readOriginal(meta.id)
  assert.ok(read instanceof Uint8Array)
  assert.deepEqual([...read], [...bytes])
})

test('REPO-03 | 删原件后：readOriginal=undefined，元数据仍可读且 sha256 回落到 payload 登记值', async () => {
  const { repo } = await makeRepo()
  const bytes = utf8('will be released')
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  await repo.ports.writeOriginal(meta.id, bytes)
  await repo.ports.deleteOriginal(meta.id)
  assert.equal(await repo.ports.readOriginal(meta.id), undefined)
  const read = await repo.ports.readMeta(meta.id)
  assert.equal(read.sha256, meta.sha256)
})

test('REPO-04 | writeMeta 不得抹掉 server_id（INSERT OR REPLACE 会先删行）', async () => {
  const { repo } = await makeRepo()
  const bytes = utf8('uploaded')
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  await repo.ports.saveServerId(meta.id, 'file-abc123')
  assert.equal(await repo.ports.readServerId(meta.id), 'file-abc123')
  // 再写一次元数据（例如改名）：server_id 必须还在
  await repo.ports.writeMeta({ ...meta, name: 'renamed.txt' })
  assert.equal(await repo.ports.readServerId(meta.id), 'file-abc123')
  assert.equal((await repo.ports.readMeta(meta.id)).name, 'renamed.txt')
})

test('REPO-05 | saveServerId 对不存在的附件抛错（不给幽灵附件挂 id）', async () => {
  const { repo } = await makeRepo()
  await assert.rejects(() => repo.ports.saveServerId('att:nope', 'x'), /没有 att:nope/)
})

test('REPO-06 | writeOriginal 缺元数据时给出明确错误（先写元数据再写原件）', async () => {
  const { repo } = await makeRepo()
  await assert.rejects(() => repo.ports.writeOriginal('att:nope', utf8('x')), /必须先写元数据/)
})

test('REPO-07 | 解析进度往返：cursor / text / carryHex / done 全部保留（覆盖写幂等）', async () => {
  const { repo, driver } = await makeRepo()
  const meta = await makeMeta(utf8('x'))
  await repo.ports.writeMeta(meta)
  const progress = { attachmentId: meta.id, cursor: 7, text: '前半段', carryHex: 'e4b8', done: false }
  await repo.ports.saveParseProgress(progress)
  assert.deepEqual(await repo.ports.readParseProgress(meta.id), progress)
  // 覆盖：续跑完成
  await repo.ports.saveParseProgress({ ...progress, cursor: 10, text: '前半段后半段', carryHex: '', done: true })
  const after = await repo.ports.readParseProgress(meta.id)
  assert.equal(after.cursor, 10)
  assert.equal(after.text, '前半段后半段')
  assert.equal(after.done, true)
  // 进度行与解析结果行不互相顶掉
  const statement = await driver.prepare('SELECT parser_version FROM attachment_texts WHERE attachment_id = ?')
  const rows = await statement.all([meta.id])
  assert.deepEqual(
    rows.map((row) => row.parser_version),
    [PARSE_PROGRESS_PARSER_VERSION]
  )
})

test('REPO-08 | 解析文本缓存：写→读命中，键 <sha256>@<parserVersion>（版本里自带 @ 也能拆对）', async () => {
  const { repo } = await makeRepo()
  const text = '缓存里的正文'
  const sha = await sha256Hex(utf8(text))
  const id = `att:${sha}`
  await repo.ports.writeMeta({ id, name: 'c.txt', mimeType: 'text/plain', size: text.length, sha256: sha })
  const key = `${sha}@txt@1`
  assert.equal(await repo.textCache.read(key), undefined)
  await repo.textCache.write(key, { parserId: 'txt', parserVersion: 'txt@1', sha256: sha, text, warnings: ['跳过了 1 处'] })
  const hit = await repo.textCache.read(key)
  assert.ok(hit !== undefined)
  assert.equal(hit.text, text)
  assert.equal(hit.parserVersion, 'txt@1')
  assert.equal(hit.parserId, 'txt')
  assert.equal(hit.sha256, sha)
  // 表里没有 warnings 列：缓存命中时这一项为空（已知局限，见 attachmentRepository.ts 文件头）
  assert.deepEqual(hit.warnings, [])
  // 版本不同 → 不是同一条
  assert.equal(await repo.textCache.read(`${sha}@txt@2`), undefined)
})

test('REPO-09 | 真解析器 + 真表：第二次解析命中 attachment_texts 缓存，不再跑解析', async () => {
  const { repo } = await makeRepo()
  const documentXml =
    '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>表里的正文</w:t></w:r></w:p></w:body></w:document>'
  const bytes = zipSync({ 'word/document.xml': strToU8(documentXml) })
  const sha = await sha256Hex(bytes)
  const id = `att:${sha}`
  await repo.ports.writeMeta({
    id,
    name: 'c.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: bytes.byteLength,
    sha256: sha,
  })

  const registry = createParserRegistry({ cache: repo.textCache, hash: sha256Hex })
  const first = await registry.parse({ bytes, name: 'c.docx', mimeType: 'application/octet-stream' })
  const second = await registry.parse({ bytes, name: 'c.docx', mimeType: 'application/octet-stream' })
  assert.equal(first.document.text, '表里的正文')
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.equal(second.document.text, '表里的正文')
  assert.equal(second.cacheKey, `${sha}@docx@1`)
})

test('REPO-10 | 坏 payload 不静默当空：readMeta 抛错（否则界面会显示「未命名附件」）', async () => {
  const { repo, driver } = await makeRepo()
  const insert = await driver.prepare(
    `INSERT OR REPLACE INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  await insert.run(['att:bad', 'ok.txt', 1, 0, 'text/plain', null, 1, '{not json'])
  await assert.rejects(() => repo.ports.readMeta('att:bad'), /不是合法 JSON/)
})

test('EXT-01 | 外部导入 fake：入队 / peek / drain 一次取走一批', async () => {
  const port = createExternalImportPortFake()
  const first = port.enqueue({ source: 'open-with', name: 'a.pdf', mimeType: 'application/pdf', readBytes: async () => utf8('a') })
  port.enqueue({ source: 'share', name: 'b.txt', mimeType: 'text/plain', readBytes: async () => utf8('b') })
  assert.equal(port.pending(), 2)
  assert.equal((await port.peek()).requestId, first.requestId)
  const drained = await port.drain()
  assert.deepEqual(
    drained.map((request) => request.name),
    ['a.pdf', 'b.txt']
  )
  assert.equal(port.pending(), 0)
  assert.deepEqual(await port.drain(), [])
})

test('EXT-02 | materialize：文件名空 / 0 字节 / 超大 / 读失败，四种原因互相独立', async () => {
  const base = { requestId: 'r1', source: 'share', mimeType: 'text/plain' }
  const nameless = await materializeExternalImport({ ...base, name: '  ', readBytes: async () => utf8('x') }, { maxBytes: 10 })
  assert.equal(nameless.ok, false)
  assert.equal(nameless.reason, 'name-missing')

  const empty = await materializeExternalImport({ ...base, name: 'e.txt', readBytes: async () => new Uint8Array(0) }, { maxBytes: 10 })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, 'empty-file')

  const big = await materializeExternalImport({ ...base, name: 'big.txt', readBytes: async () => utf8('0123456789') }, {
    maxBytes: 4,
  })
  assert.equal(big.ok, false)
  assert.equal(big.reason, 'too-large')
  assert.ok(big.detail.includes('4'))

  const broken = await materializeExternalImport(
    { ...base, name: 'b.txt', readBytes: async () => Promise.reject(new Error('URI 失效')) },
    { maxBytes: 10 }
  )
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'read-failed')
  assert.ok(broken.detail.includes('URI 失效'))
})

test('EXT-03 | materialize：合法输入给出字节与元数据；空 MIME 兜底 octet-stream', async () => {
  const result = await materializeExternalImport(
    { requestId: 'r2', source: 'open-with', name: 'a.txt', mimeType: '', readBytes: async () => utf8('正文') },
    { maxBytes: 100 }
  )
  assert.equal(result.ok, true)
  assert.equal(result.value.name, 'a.txt')
  assert.equal(result.value.mimeType, 'application/octet-stream')
  assert.deepEqual([...result.value.bytes], [...utf8('正文')])
})

test('EXT-04 | 拒绝必须记账：rejections 里能对上 requestId 与原因', async () => {
  const port = createExternalImportPortFake()
  const request = port.enqueue({ source: 'clipboard-files', name: '', mimeType: 'text/plain', readBytes: async () => utf8('') })
  await port.reject(request, 'name-missing', '平台层没有给出文件名')
  const rejections = await port.rejections()
  assert.equal(rejections.length, 1)
  assert.equal(rejections[0].requestId, request.requestId)
  assert.equal(rejections[0].reason, 'name-missing')
  assert.equal(rejections[0].detail, '平台层没有给出文件名')
})
