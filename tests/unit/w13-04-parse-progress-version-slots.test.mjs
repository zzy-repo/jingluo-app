// [layer: unit | 依赖: 无（内存 SQL 替身，不是真 SQLite） | 耗时: <2s]
// W13-04 子项 D 补充：解析进度行的**版本槽**语义（回滚的硬前置）。
//
// 拆分前的缺陷：进度行的 `parser_version` 是一个全局常量 `parse-progress@1`，于是每份附件
// 只有一行正文，新解析器一跑就 `INSERT OR REPLACE` 原地覆盖旧正文；移动端原件不落
// `file_objects`，切回旧实现时旧正文已经不存在了。
//
// 本文件钉住四件事：
//   1. 同一附件、两个解析器版本 → 两行并存，各读各的（A/B 不互相顶掉）；
//   2. 缺精确版本槽 = 缺失（`undefined`），**不回落**到别的版本的行；
//   3. 历史槽只能**显式认领**（`claimLegacySlot`）：认领到的行带 `parserVersion`，且只读不写；
//   4. 回切：v2 写完之后再读 v1，读到的仍是 v1 的正文（旧实现回得去）。
//
// node --import ./tests/helpers/injected.mjs --test tests/unit/w13-04-parse-progress-version-slots.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repoModule = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')

const { createSqliteAttachmentRepository, parseProgressParserVersion, LEGACY_PARSE_PROGRESS_VERSION } = repoModule

/** 一份干净的库 + 仓储（每个用例独立）。 */
const makeRepo = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  return { driver, repo: createSqliteAttachmentRepository(driver, { now: () => 2000 }) }
}

const meta = {
  id: 'att:slots',
  name: 'a.txt',
  mimeType: 'text/plain',
  size: 10,
  sha256: 'a'.repeat(64),
}

/** 库里的进度行键（按 parser_version 排序，便于断言「几行、分别是谁」）。 */
const progressKeys = async (driver, attachmentId) => {
  const statement = await driver.prepare(
    'SELECT parser_version FROM attachment_texts WHERE attachment_id = ? ORDER BY parser_version',
  )
  const rows = await statement.all([attachmentId])
  return rows.map((row) => row.parser_version)
}

const progressOf = (parserVersion, text) => ({
  attachmentId: meta.id,
  cursor: text.length,
  text,
  carryHex: '',
  done: true,
})

test('SLOT-01 | 同一附件两个解析器版本：两行并存，各读各的（互不覆盖）', async () => {
  const { repo, driver } = await makeRepo()
  await repo.ports.writeMeta(meta)
  await repo.ports.saveParseProgress(progressOf('1', '旧实现抽出的正文'), '1')
  await repo.ports.saveParseProgress(progressOf('2', '新实现抽出的正文'), '2')

  assert.deepEqual(await progressKeys(driver, meta.id), [
    parseProgressParserVersion('1'),
    parseProgressParserVersion('2'),
  ])

  assert.equal((await repo.ports.readParseProgress(meta.id, '1')).text, '旧实现抽出的正文')
  assert.equal((await repo.ports.readParseProgress(meta.id, '2')).text, '新实现抽出的正文')
})

test('SLOT-02 | 缺精确版本槽 = 缺失：不回落、不把别的版本当成缓存命中', async () => {
  const { repo } = await makeRepo()
  await repo.ports.writeMeta(meta)
  await repo.ports.saveParseProgress(progressOf('1', '只有 v1 的正文'), '1')

  // v2 没跑过：必须是 undefined（若回落，调用方会以为 v2 已经解析完，直接把 v1 的正文发出去）
  assert.equal(await repo.ports.readParseProgress(meta.id, '2'), undefined)
  // v3 同理
  assert.equal(await repo.ports.readParseProgress(meta.id, '3'), undefined)
})

test('SLOT-03 | 历史槽只能显式认领：返回值标明来源，且认领只读不写', async () => {
  const { repo, driver } = await makeRepo()
  await repo.ports.writeMeta(meta)
  await repo.ports.saveParseProgress(progressOf('1', '拆分前的历史正文'), '1')

  const claimed = await repo.ports.readParseProgress(meta.id, '2', { claimLegacySlot: true })
  assert.equal(claimed.text, '拆分前的历史正文')
  // 关键：来源必须是 '1'，不能冒充成 '2' —— 否则调用方会把旧正文写回 v2 的键下
  assert.equal(claimed.parserVersion, LEGACY_PARSE_PROGRESS_VERSION)

  // 认领只读：不会凭空造出 v2 的行，历史槽原样还在
  assert.deepEqual(await progressKeys(driver, meta.id), [parseProgressParserVersion('1')])
  // 下一次不认领的读，仍然是缺失（认领没有留下副作用）
  assert.equal(await repo.ports.readParseProgress(meta.id, '2'), undefined)
})

test('SLOT-04 | 回切：v2 写过之后，v1 的正文仍然在（读得到 = 旧实现回得去）', async () => {
  const { repo, driver } = await makeRepo()
  await repo.ports.writeMeta(meta)
  await repo.ports.saveParseProgress(progressOf('1', '旧正文'), '1')
  await repo.ports.saveParseProgress(progressOf('2', '新正文'), '2')

  // 模拟「升级 → 跑过 → 回滚到旧解析器」
  const rolledBack = await repo.ports.readParseProgress(meta.id, '1')
  assert.equal(rolledBack.text, '旧正文', '回到 v1 必须读到 v1 的正文，而不是 v2 覆盖后的内容')

  // 旧实现继续写自己的槽，不碰 v2 的行
  await repo.ports.saveParseProgress(progressOf('1', '旧正文（续跑）'), '1')
  assert.equal((await repo.ports.readParseProgress(meta.id, '1')).text, '旧正文（续跑）')
  assert.equal((await repo.ports.readParseProgress(meta.id, '2')).text, '新正文')
  assert.deepEqual(await progressKeys(driver, meta.id), [
    parseProgressParserVersion('1'),
    parseProgressParserVersion('2'),
  ])
})
