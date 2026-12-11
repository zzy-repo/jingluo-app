// [layer: unit | 依赖: 内存 SQL 替身 | 耗时: <5s]
// W16：删会话时附件正文（`attachment_texts`）的清理边界。
//
// 之前怀疑「删会话后 attachment_texts 行永远留着」。实现是引用计数式的：
// `deleteSession` → `collectReferencedIds` → `DELETE FROM sessions`（级联清 message_attachments）
// → `dropUnreferencedAttachments` 只删「已经没有任何 message_attachments 指向」的 `attachment_meta`，
// 而 `attachment_texts` 靠 `ON DELETE CASCADE` 随 meta 一起消失。
// 本用例把三个边界钉住，避免以后有人把「按会话一把梭」写回来：
//   ① 独占附件：删会话 → meta 和正文行都没了；
//   ② 共用附件（同一 sha256 被另一会话引用）：删任一会话 → meta 和正文行都保留；
//   ③ 最后一个引用者也删掉时 → 才真正清掉。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createSqliteAttachmentRepository } = await loadTsModule(
  'src/infrastructure/attachments/attachmentRepository.ts',
)

const SHA_EXCLUSIVE = 'b'.repeat(64)
const SHA_SHARED = 'c'.repeat(64)

const fileOf = (sha, name) => ({
  id: `att:${sha}`,
  serverId: '',
  name,
  size: 12,
  isImage: false,
  mimeType: 'text/plain',
})

const makeChain = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  const attachments = createSqliteAttachmentRepository(driver, { now: () => 1000 })
  const status = (sha) => attachments.ports.readParseProgress(`att:${sha}`)
  return { driver, repo, attachments, status }
}

const sessionWith = (id, file) => ({
  id,
  title: id,
  createdAt: 1000,
  updatedAt: 1000,
  pinned: false,
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      content: 'hi',
      createdAt: 1000,
      files: [file],
    },
  ],
})

const writeText = (attachments, sha, text) =>
  attachments.ports.saveParseProgress({
    attachmentId: `att:${sha}`,
    cursor: text.length,
    text,
    carryHex: '',
    done: true,
  })

test('1. 独占附件：删会话后正文行一起没了', async () => {
  const chain = await makeChain()
  await chain.repo.saveSession(sessionWith('s1', fileOf(SHA_EXCLUSIVE, 'only.txt')))
  await writeText(chain.attachments, SHA_EXCLUSIVE, 'only me')
  assert.ok(await chain.status(SHA_EXCLUSIVE), '前置：正文已落盘')

  await chain.repo.deleteSession('s1')

  assert.equal(await chain.status(SHA_EXCLUSIVE), undefined, '正文行应随 meta 级联删除')
})

test('2. 共用附件：还有别的会话引用时，删会话不动它', async () => {
  const chain = await makeChain()
  await chain.repo.saveSession(sessionWith('s1', fileOf(SHA_SHARED, 'shared.txt')))
  await chain.repo.saveSession(sessionWith('s2', fileOf(SHA_SHARED, 'shared.txt')))
  await writeText(chain.attachments, SHA_SHARED, 'shared body')

  await chain.repo.deleteSession('s1')

  const kept = await chain.status(SHA_SHARED)
  assert.ok(kept, '另一个会话还引用着，正文不能删')
  assert.equal(kept.text, 'shared body')
})

test('3. 最后一个引用者被删掉时才清理', async () => {
  const chain = await makeChain()
  await chain.repo.saveSession(sessionWith('s1', fileOf(SHA_SHARED, 'shared.txt')))
  await chain.repo.saveSession(sessionWith('s2', fileOf(SHA_SHARED, 'shared.txt')))
  await writeText(chain.attachments, SHA_SHARED, 'shared body')

  await chain.repo.deleteSession('s1')
  await chain.repo.deleteSession('s2')

  assert.equal(await chain.status(SHA_SHARED), undefined, '没人引用了才该清掉')
})
