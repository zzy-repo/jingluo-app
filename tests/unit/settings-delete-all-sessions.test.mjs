// [layer: unit | 依赖: 无（纯 Node + 内存会话仓） | 耗时: <2s]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

test('单条删除只清指定会话及其消息和附件引用，重新打开仓库保留其他会话', async () => {
  const driverMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
  const schemaMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
  const repoMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

  const driver = driverMod.createMemorySqliteDriver()
  await schemaMod.applySqliteSchema(driver, { now: () => 1_700_000_000_000 })
  const store = repoMod.createSqliteSessionRepository(driver, { now: () => 1_700_000_000_000 })

  // 合成会话（含 1 条消息 + 1 个附件引用），不触碰任何真实数据
  const now = 1_700_000_000_000
  for (const index of [1, 2]) {
    await store.saveSession({
      id: `syn-95-${index}`,
      title: `合成会话 ${index}`,
      createdAt: now + index,
      updatedAt: now + index,
      messages: [
        {
          id: `syn-95-${index}-m1`,
          role: 'user',
          content: `合成消息 ${index} @95`,
          createdAt: now + index,
          files: [
            { id: `syn-95-${index}-f1`, name: `合成附件-${index}.txt`, mime: 'text/plain', size: 3, bytes: new Uint8Array([1, 2, 3]) },
          ],
        },
      ],
    })
  }
  assert.equal((await store.loadSessionSummaries()).length, 2, '前置：合成会话已落库（真实 SQLite）')

  await store.deleteSession('syn-95-1')
  assert.equal(await store.loadSession('syn-95-1'), undefined)
  const reopened = repoMod.createSqliteSessionRepository(driver, { now: () => now })
  assert.deepEqual((await reopened.loadSessionSummaries()).map(({ id }) => id), ['syn-95-2'])
  const survivor = await reopened.loadSession('syn-95-2')
  assert.equal(survivor.messages[0].id, 'syn-95-2-m1')
  assert.equal(survivor.messages[0].files[0].id, 'syn-95-2-f1')
})

// ───────────────────────── 存储层契约（删除会话时的附件清理语义）

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/repository.ts',
)

const NOW = 1_700_000_000_000
const SHARED = 'att-shared'

const fresh = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  return { driver, repo: createSqliteSessionRepository(driver, { now: () => NOW }) }
}

/** 一条引用 `SHARED` 附件的合成会话（消息 files[] 里带 attachment id，仓储据此写 attachment_meta）。 */
const sessionWithSharedAttachment = (id) => ({
  id,
  title: `合成会话 ${id}`,
  createdAt: NOW,
  updatedAt: NOW,
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      content: '带附件的一条消息',
      createdAt: NOW,
      parentId: null,
      files: [{ id: SHARED, name: 'shared.bin', size: 3, mimeType: 'application/octet-stream' }],
    },
  ],
})

const bytesOf = () => Uint8Array.from([1, 2, 3])

/** 落一行“保留草稿”（`session_id = NULL` = 新对话草稿；`attachments` 原样按传入字符串写）。 */
const insertRetainedDraft = async (driver, attachmentsJson) => {
  await (
    await driver.prepare(
      'INSERT OR REPLACE INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
    )
  ).run(['', null, '草稿正文', attachmentsJson, NOW, 1])
}

const draftRows = async (driver) =>
  (await driver.prepare('SELECT draft_key, session_id, text, attachments FROM drafts')).all()

const attachmentMetaRows = async (driver, id) =>
  (await driver.prepare('SELECT id FROM attachment_meta WHERE id = ?')).all([id])

const fileObjectRows = async (driver, id) =>
  (await driver.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')).all([id])

test('§X 畸形 JSON 保留草稿 + 共享附件：删会话后草稿原样、附件仍可读（负向对照：合法 [] 时照常删）', async () => {
  const { driver, repo } = await fresh()
  await repo.saveSession(sessionWithSharedAttachment('s-malformed'), [
    { id: SHARED, blob: new Blob([bytesOf()], { type: 'application/octet-stream' }) },
  ])
  // 损坏的 attachments：非空、但 JSON 解析不了（真实世界里“写坏/旧版本”就长这样）。
  await insertRetainedDraft(driver, '{ "attachments": [ {"id": "att-shared"')

  const before = await draftRows(driver)
  assert.equal(before.length, 1, '前置：保留草稿必须已经落库')

  await repo.deleteSession('s-malformed')

  // ① 草稿一个字节都没被动（不删、不改）。
  assert.deepEqual(await draftRows(driver), before, '保留草稿必须原样存在（不允许删/改）')
  // ② 附件元数据 + 原件行仍在。
  assert.equal((await attachmentMetaRows(driver, SHARED)).length, 1, 'attachment_meta 必须仍可读（不许删）')
  assert.equal((await fileObjectRows(driver, SHARED)).length, 1, 'file_objects 必须仍可读（不许删）')
  // ③ 真的还能读出字节（不是只剩一行空元数据）。
  const loaded = await repo.loadFile(SHARED)
  assert.notEqual(loaded, undefined, 'loadFile 必须仍能取到该附件')
  // `loadFile` 直接返回 Blob（`originalSource` 是非枚举附加字段）。
  assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), bytesOf())
  // ④ 会话确实被删干净了（不是“什么都没删”换来的绿）。
  assert.equal((await repo.loadSessionSummaries()).length, 0, '被删会话本身必须已经不在了')

  // ── 负向对照：同一套操作，草稿 attachments 换成合法空数组 ⇒ 附件必须被照常清掉。
  const control = await fresh()
  await control.repo.saveSession(sessionWithSharedAttachment('s-clean'), [
    { id: SHARED, blob: new Blob([bytesOf()], { type: 'application/octet-stream' }) },
  ])
  await insertRetainedDraft(control.driver, '[]')
  await control.repo.deleteSession('s-clean')
  assert.equal(
    (await attachmentMetaRows(control.driver, SHARED)).length,
    0,
    '负向对照失败：合法 [] 草稿时附件应当被删（说明上面的“留”来自失败关闭，而不是删不掉）',
  )
  assert.equal(await control.repo.loadFile(SHARED), undefined)
})

test('§Y 既有语义不回退：无草稿时，独占附件照常删、跨会话共享附件照常留', async () => {
  const { driver, repo } = await fresh()
  const exclusive = 'att-exclusive'
  await repo.saveSession(
    {
      id: 's-doomed',
      title: '将被删',
      createdAt: NOW,
      updatedAt: NOW,
      messages: [
        {
          id: 'm-1',
          role: 'user',
          content: '独占附件 + 共享附件',
          createdAt: NOW,
          parentId: null,
          files: [
            { id: exclusive, name: 'only.bin', size: 3, mimeType: 'application/octet-stream' },
            { id: SHARED, name: 'shared.bin', size: 3, mimeType: 'application/octet-stream' },
          ],
        },
      ],
    },
    [
      { id: exclusive, blob: new Blob([bytesOf()], { type: 'application/octet-stream' }) },
      { id: SHARED, blob: new Blob([bytesOf()], { type: 'application/octet-stream' }) },
    ],
  )
  await repo.saveSession(sessionWithSharedAttachment('s-survivor'), [
    { id: SHARED, blob: new Blob([bytesOf()], { type: 'application/octet-stream' }) },
  ])

  await repo.deleteSession('s-doomed')

  assert.equal(
    (await attachmentMetaRows(driver, exclusive)).length,
    0,
    '只被被删会话引用的附件必须照常删（既有 DELET-file-cleanup 语义）',
  )
  assert.equal(
    (await attachmentMetaRows(driver, SHARED)).length,
    1,
    '仍被别的会话引用的附件必须保留（跨会话引用计数语义）',
  )
  const survivor = await repo.loadSession('s-survivor')
  assert.notEqual(survivor, undefined)
  assert.deepEqual(await draftRows(driver), [], '无草稿场景不应凭空长出草稿行')
})
