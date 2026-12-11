// [layer: unit | 依赖: 内存 SQL 替身（真主键 / UNIQUE / CHECK / 外键开关 / 事务回滚） | 耗时: <10s]
//
// P0-FK：真机的**事务连接**上 `PRAGMA foreign_keys` 是 OFF，`ON DELETE CASCADE` 在那里不生效。
// 现场事实（与本仓驱动实现一致）：
//   · `PRAGMA foreign_keys` 是**连接级**属性，SQLite 默认 0；
//   · expo-sqlite 的 `withExclusiveTransactionAsync` 在**一条新连接**上开事务
//     （`SQLiteDatabase.ts` 的 `Transaction.createAsync` 用 `useNewConnection: true`）；
//   · 那条连接没跑过打开阶段的 `PRAGMA foreign_keys = ON`，而事务内设置该 PRAGMA 是 no-op。
// 结论：删父行不级联 ⇒ 任何「靠级联清子表」的删除路径在真机上都会留孤儿行
// （消息 / 块 / 附件引用 / 原件 / 正文 / 元数据）。
//
// 本文件钉三件事：
//   ① 替身的**默认**外键口径与真机一致：未跑 DDL 的连接上 `PRAGMA foreign_keys` 读回 0；
//   ② 用 `transactionConnectionForeignKeys: 'off'` 复刻真机形状（主连接 on、事务连接 off）后，
//      `deleteSession` 与「覆盖写清掉不再引用的附件」都不留孤儿；
//   ③ 同一组断言在外键 **on** 下结论不变（修 OFF 不许把 ON 的口径改坏）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/p0-fk-off-no-orphan.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const {
  clearForeignKeysOffObservations,
  foreignKeysOffObservations,
  FOREIGN_KEYS_PRAGMA,
} = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')

const T0 = 1_700_000_000_000

const fileOf = (id, name) => ({
  id,
  serverId: '',
  name,
  size: 12,
  isImage: false,
  mimeType: 'text/plain',
})

const sessionWith = (id, files) => ({
  id,
  title: `标题-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [
    { id: `${id}-u1`, role: 'user', content: '带附件的一条', createdAt: 1000, files },
    {
      id: `${id}-a1`,
      role: 'assistant',
      createdAt: 2000,
      status: 'done',
      parentId: `${id}-u1`,
      blocks: [
        { type: 'text', text: '答案 🙂', isTemplate: false },
        { type: 'text', text: '第二块', isTemplate: false },
      ],
    },
  ],
})

/** 每张表的「非孤儿」计数口径：主键/外键列各取一个，`SELECT` 出来数行数（替身没有聚合函数）。 */
const COUNT_COLUMNS = {
  sessions: 'id',
  messages: 'message_key',
  message_blocks: 'message_key',
  message_attachments: 'attachment_id',
  attachment_meta: 'id',
  file_objects: 'attachment_id',
  attachment_texts: 'attachment_id',
  drafts: 'draft_key',
  session_memory: 'memory_key',
}

const countRows = async (driver, table) => {
  const statement = await driver.prepare(`SELECT ${COUNT_COLUMNS[table]} FROM ${table}`)
  return (await statement.all()).length
}

const snapshotCounts = async (driver) => {
  const out = {}
  for (const table of Object.keys(COUNT_COLUMNS)) {
    out[table] = await countRows(driver, table)
  }
  return out
}

/** 起一个「真机形状」的库：schema 建在主连接上（外键 on），事务连接按 profile 决定。 */
const openChain = async ({ transactionConnectionForeignKeys } = {}) => {
  const driver = createMemorySqliteDriver(
    transactionConnectionForeignKeys === undefined ? {} : { transactionConnectionForeignKeys },
  )
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  return { driver, repo }
}

/** 直接造几条子行，把「靠外键级联才会消失」的三种行都摆上（原件 / 正文 / 草稿 / 派生记忆）。 */
const seedCascadeChildren = async (driver, sessionId, attachmentId) => {
  const insertFileObject = await driver.prepare(
    'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  await insertFileObject.run([attachmentId, 'a'.repeat(64), 0, 'text/plain', new Uint8Array(0), `objects/${attachmentId}`, T0])

  const insertText = await driver.prepare(
    'INSERT INTO attachment_texts (attachment_id, parser_version, status, char_count, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  await insertText.run([attachmentId, 'v1', 'ok', 3, '正文', T0, 1])

  const insertDraft = await driver.prepare(
    'INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
  )
  await insertDraft.run([`draft-${sessionId}`, sessionId, '草稿', '[]', T0, 1])

  const insertMemory = await driver.prepare(
    'INSERT INTO session_memory (session_id, memory_key, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
  )
  await insertMemory.run([sessionId, 'k1', '派生记忆', T0, 1])
}

const readForeignKeys = async (driver) => {
  const statement = await driver.prepare(FOREIGN_KEYS_PRAGMA)
  const rows = await statement.all()
  return Object.values(rows[0] ?? {})[0]
}

// ───────────────────────── ① 替身默认口径 = 真机默认口径 ─────────────────────────

test('FK-DEFAULT-OFF | 未跑 DDL 的连接上 PRAGMA foreign_keys 读回 0（真机默认 = 外键关闭）', async () => {
  const driver = createMemorySqliteDriver()
  assert.equal(await readForeignKeys(driver), 0, 'SQLite 默认不启用外键：替身必须同口径')
  assert.equal(driver.engine.foreignKeys, false, '引擎内部状态与 PRAGMA 读回值不许各说一套')
})

test('FK-DEFAULT-OFF-CASCADE | 外键关着时删父行**不**级联（替身不许偷偷级联，否则测试永远骗人）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  // 复刻真机事务连接：schema 建完（主连接 on）之后把外键关掉。
  await driver.exec('PRAGMA foreign_keys = OFF')

  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  await repo.saveSession(sessionWith('s1', [fileOf('att:1', 'a.txt')]))

  // 不走仓储的显式清理，直接删父行：这里就是要看级联到底会不会发生。
  await (await driver.prepare('DELETE FROM sessions WHERE id = ?')).run(['s1'])
  assert.equal(await countRows(driver, 'messages'), 2, '外键关：messages 不会被级联删除（真机同口径）')
  assert.equal(await countRows(driver, 'message_blocks'), 2, '外键关：块也不会被级联删除')
})

// ───────────────────────── ② 真机形状下不许留孤儿 ─────────────────────────

test('FK-OFF-DELETE-SESSION | 事务连接外键 off：deleteSession 显式按序删净，不留任何孤儿行', async () => {
  const { driver, repo } = await openChain({ transactionConnectionForeignKeys: 'off' })
  await repo.saveSession(sessionWith('s1', [fileOf('att:1', 'a.txt')]))
  await seedCascadeChildren(driver, 's1', 'att:1')
  assert.equal(await countRows(driver, 'file_objects'), 1, '前置：原件行已就位（靠级联才会消失的那种）')
  assert.equal(await countRows(driver, 'attachment_texts'), 1, '前置：正文行已就位')

  clearForeignKeysOffObservations()
  await repo.deleteSession('s1')

  const counts = await snapshotCounts(driver)
  assert.deepEqual(
    counts,
    {
      sessions: 0,
      messages: 0,
      message_blocks: 0,
      message_attachments: 0,
      attachment_meta: 0,
      file_objects: 0,
      attachment_texts: 0,
      drafts: 0,
      session_memory: 0,
    },
    `外键 off 下删会话必须一条孤儿都不留（实际 ${JSON.stringify(counts)}）`,
  )

  const observations = foreignKeysOffObservations()
  assert.ok(
    observations.length >= 1 && observations.every((entry) => entry.state === 'off'),
    '事务连接外键 off 必须被实测到并记录（不然「级联不可用」这件事没人知道）',
  )
})

test('FK-ON-DELETE-SESSION | 对照：外键 on 时同一组断言结论不变（不许为修 OFF 改坏 ON）', async () => {
  const { driver, repo } = await openChain()
  await repo.saveSession(sessionWith('s1', [fileOf('att:1', 'a.txt')]))
  await seedCascadeChildren(driver, 's1', 'att:1')

  await repo.deleteSession('s1')

  const counts = await snapshotCounts(driver)
  assert.deepEqual(counts, {
    sessions: 0,
    messages: 0,
    message_blocks: 0,
    message_attachments: 0,
    attachment_meta: 0,
    file_objects: 0,
    attachment_texts: 0,
    drafts: 0,
    session_memory: 0,
  })
})

// ───────────────────────── ③ 覆盖写清掉不再引用的附件（同样的级联陷阱） ─────────────────────────

for (const [label, options] of [
  ['外键 off（= 真机事务连接）', { transactionConnectionForeignKeys: 'off' }],
  ['外键 on', {}],
]) {
  test(`FK-REPLACE-DROP-UNREFERENCED [${label}]：覆盖写去掉附件后，原件行与正文行都不留`, async () => {
    const { driver, repo } = await openChain(options)
    await repo.saveSession(sessionWith('s1', [fileOf('att:1', 'a.txt')]))
    await seedCascadeChildren(driver, 's1', 'att:1')

    // 同一会话覆盖写：这次不再引用这个附件 ⇒ 应该被当成「无人引用」清掉。
    await repo.saveSession(sessionWith('s1', []))

    assert.equal(await countRows(driver, 'message_attachments'), 0, '引用行必须没了')
    assert.equal(await countRows(driver, 'attachment_meta'), 0, '元数据行必须没了')
    assert.equal(await countRows(driver, 'file_objects'), 0, '原件行必须显式删掉（不许指望 ON DELETE CASCADE）')
    assert.equal(await countRows(driver, 'attachment_texts'), 0, '正文行必须显式删掉（不许指望 ON DELETE CASCADE）')
    assert.equal(await countRows(driver, 'messages'), 2, '消息仍在（只是附件没了）')
  })
}

test('FK-OFF-SHARED-ATTACHMENT | 外键 off：共用附件仍被别的会话引用时不许删', async () => {
  const { driver, repo } = await openChain({ transactionConnectionForeignKeys: 'off' })
  await repo.saveSession(sessionWith('s1', [fileOf('att:shared', 'shared.txt')]))
  await repo.saveSession(sessionWith('s2', [fileOf('att:shared', 'shared.txt')]))
  await seedCascadeChildren(driver, 's1', 'att:shared')

  await repo.deleteSession('s1')

  assert.equal(await countRows(driver, 'attachment_meta'), 1, 's2 还引用着：元数据必须留着')
  assert.equal(await countRows(driver, 'file_objects'), 1, 's2 还引用着：原件行必须留着')
  assert.equal(await countRows(driver, 'attachment_texts'), 1, 's2 还引用着：正文行必须留着')
  assert.equal(await countRows(driver, 'messages'), 2, 's1 的两条消息没了，只剩 s2 的两条')
})

// ───────────────────────── ④ 唯一事务入口：仓储不许绕开实测 ─────────────────────────

test('FK-SINGLE-ENTRY | repository/sql 适配器里没有裸 driver.transaction（统一入口 runInTransaction）', async () => {
  const { readFile } = await import('node:fs/promises')
  const repository = await readFile('packages/infrastructure/src/storage/sqlite/repository.ts', 'utf8')
  const adapter = await readFile('apps/mobile/src/shell/adapters/sql.ts', 'utf8')
  const stripComments = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  assert.equal(
    /driver\.transaction\s*\(/.test(stripComments(repository)),
    false,
    '仓储层必须经 `runInTransaction`（它会实测外键状态），不许自己开事务',
  )
  assert.equal(
    /driver\.transaction\s*\(/.test(stripComments(adapter)),
    false,
    'sql 适配器同样只能经 `runInTransaction`，否则实测被绕开',
  )
})
