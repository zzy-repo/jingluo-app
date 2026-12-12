// [layer: unit | 依赖: fake-indexeddb（仅用于 IDB↔SQLite 逐字段比对） | 耗时: <20s]
// W8-11：SQLite 版会话仓储 × 共享合同套件（tests/helpers/repository-contract.mjs）+ 负控。
//
// 被测对象是**内存 SQL 替身**（packages/infrastructure/src/storage/sqlite/memoryDriver.ts）：它不是真 SQLite，
// 真机接线（expo-sqlite）与设备证据属于 W8-16/17，本文件不含任何真机结论（NOT_RUN）。
// 替身刻意实现了真实约束语义（主键/UNIQUE/NOT NULL/CHECK/外键/事务回滚/写时索引维护），
// 否则「事务回滚不留半条记录」「外键违例必须抛错」这两条根本测不了 —— 见下面的负控，
// 它们断言的是「约束真的在拦人」，而不是「仓储调用了某个函数」。
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-11-sqlite-repository-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import {
  CONTRACT_CASES,
  evaluateRepositoryContract,
  makeRichSession,
  makeSession,
  plain,
  runRepositoryContract,
} from '../helpers/repository-contract.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repository = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const driverModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')

const { applySqliteSchema, TABLE_SCHEMAS, UnsupportedSchemaVersionError } = schema
const { createSqliteSessionRepository, SQLITE_SESSION_REPOSITORY_CAPABILITIES } = repository
const { isSqliteError } = driverModule

/** 每个用例一份全新的空库（同 IDB 版 `clear(table)` 的作用：用例之间不共享状态）。 */
const makeRepo = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  return {
    repo: createSqliteSessionRepository(driver, { now: () => 1000 }),
    capabilities: SQLITE_SESSION_REPOSITORY_CAPABILITIES,
    // 空数组不是「懒得填」：KD-* 用例的断言方向由它决定，替身确实把这些缺陷都实现了。
    knownDefects: [],
    dispose: () => driver.close(),
  }
}

runRepositoryContract('SQLite(内存替身)', makeRepo, { test })

test('#329 real SQLite only parks moved messages and rolls back a failed reorder', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  let parks = 0
  const repo = createSqliteSessionRepository({
    ...driver,
    transaction: (work) => driver.transaction((scope) => work({
      ...scope,
      prepare(sql) {
        if (sql.startsWith('UPDATE messages SET ordinal =')) parks += 1
        return scope.prepare(sql)
      },
    })),
  })
  const message = (id) => ({ id, role: 'assistant', status: 'streaming', createdAt: 1, blocks: [] })
  const original = makeSession('ordered', { messages: ['a', 'b', 'c', 'd'].map(message) })
  await repo.saveSession(original)
  const checkpoint = { ...original, messages: [...original.messages.slice(0, -1), {
    ...message('d'), blocks: [{ type: 'text', text: 'checkpoint' }],
  }] }
  await repo.saveSession(checkpoint)
  assert.equal(parks, 0)
  assert.deepEqual(await repo.loadSession(original.id), checkpoint)

  const readOrdinals = async () => (await (await driver.prepare(
    'SELECT id, ordinal FROM messages WHERE session_id = ? ORDER BY ordinal',
  )).all([original.id])).map(({ id, ordinal }) => [id, ordinal])
  // Preserve existing data with a gap in the old ordinal sequence.
  await (await driver.prepare('UPDATE messages SET ordinal = ? WHERE id = ?')).run([4, 'd'])
  assert.deepEqual(await repo.loadSession(original.id), checkpoint)
  const reordered = { ...checkpoint, messages: [message('b'), message('a'), message('new'), checkpoint.messages[3]] }
  await repo.saveSession(reordered)
  assert.equal(parks, 3)
  assert.deepEqual(await readOrdinals(), [['b', 0], ['a', 1], ['new', 2], ['d', 3]])
  assert.deepEqual(await repo.loadSession(original.id), reordered)

  await assert.rejects(repo.saveSession({ ...checkpoint, messages: [message('d'), { ...message('a'), role: 'invalid' }] }))
  assert.deepEqual(await readOrdinals(), [['b', 0], ['a', 1], ['new', 2], ['d', 3]])
  assert.deepEqual(await repo.loadSession(original.id), reordered)
})

test('长会话分页读取消息块与附件，不为每条消息单独执行查询', async (t) => {
  const driver = createMemorySqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1000 })
  let prepares = 0
  const repo = createSqliteSessionRepository({
    ...driver,
    prepare: (sql) => {
      prepares++
      return driver.prepare(sql)
    },
  }, { now: () => 1000 })
  const messages = Array.from({ length: 260 }, (_, index) => [
    { id: `u${index}`, role: 'user', content: `${index}`, files: [], createdAt: index },
    { id: `a${index}`, role: 'assistant', status: 'done', blocks: [], createdAt: index },
  ]).flat()
  const session = makeSession('long-session', { messages })
  await repo.saveSession(session)
  prepares = 0
  assert.deepEqual(await repo.loadSession(session.id), session)
  // 两次主读取，加两批消息块与一次按 session_id 索引的会话级附件引用预筛（无附件时零版本槽空查）。
  assert.equal(prepares, 5)
})

// ───────────────────────── 负控 1：事务真的会回滚 ─────────────────────────

test('NEG-ROLLBACK | 保存中途失败后整库回到保存前：无半行会话、无孤儿原件、无残留事务', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  await repo.saveSession(makeSession('keep', { messages: [{ id: 'u', role: 'user', content: 'x', files: [], createdAt: 1 }] }))

  // 第二个附件不可序列化（函数不是 Blob）→ 整次保存必须被拒。
  await assert.rejects(
    repo.saveSession(makeRichSession('boom'), [
      { id: 'f1', blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) },
      { id: 'f2', blob: () => {} },
    ]),
  )

  const sessions = await (await driver.prepare('SELECT id FROM sessions')).all()
  assert.deepEqual(sessions.map((row) => row.id), ['keep'], '失败的那次保存不能留下会话行')
  const messages = await (await driver.prepare('SELECT id FROM messages')).all()
  assert.deepEqual(messages.map((row) => row.id), ['u'], '失败的那次保存不能留下消息行')
  assert.equal(await repo.loadFile('f1'), undefined, '同批附件也不能留下原件')
  assert.equal(await repo.loadFile('f2'), undefined)
  assert.equal(driver.inTransaction(), false, '回滚后不能残留事务')
})

// ───────────────────────── 负控 2：约束是真的 ─────────────────────────

test('NEG-CONSTRAINTS | 主键/NOT NULL/CHECK/表级 UNIQUE/唯一索引/强类型都真的拦人', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })

  const settings = await driver.prepare(
    'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
  )
  await settings.run(['k', 'v', 1, 0, 1])
  await assert.rejects(settings.run(['k', 'v2', 1, 0, 1]), (error) => isSqliteError(error, 'constraint-primary-key'))
  await assert.rejects(settings.run(['k2', 'v', 2, 0, 1]), (error) => isSqliteError(error, 'constraint-check'))
  await assert.rejects(settings.run(['k3', 'v', 1, 0, 0]), (error) => isSqliteError(error, 'constraint-check'))
  await assert.rejects(settings.run(['k4', 'v', '0', 0, 1]), (error) => isSqliteError(error, 'bind-invalid'))
  await assert.rejects(settings.run(['k5', null, 1, 0, 1]), (error) => isSqliteError(error, 'constraint-not-null'))

  // 表级 UNIQUE(user) 不在 schema 里，用会话消息的 UNIQUE(session_id, ordinal) 代替：走同一条判定路径。
  const session = makeSession('s', { messages: [{ id: 'u', role: 'user', content: 'x', files: [], createdAt: 1 }] })
  const repositoryWithSession = createSqliteSessionRepository(driver, { now: () => 1000 })
  await repositoryWithSession.saveSession(session)
  const message = await driver.prepare(
    `INSERT INTO messages (message_key, id, session_id, ordinal, role, created_at, content, blocks_count, schema_version, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  // 同一 (session_id, ordinal) 再来一条 → 表级 UNIQUE 必须拒（消息 id 不同，撞的是顺序）。
  await assert.rejects(
    message.run(['s\u001fu2', 'u2', 's', 0, 'user', 1, 'dup', 0, 1, '{}']),
    (error) => isSqliteError(error, 'constraint-unique'),
  )

  // 唯一索引：运行时建一个再插入重复键，必须拒（证明唯一索引不是装饰）。
  await driver.exec('CREATE UNIQUE INDEX ux_settings_value ON settings(value)')
  await assert.rejects(
    settings.run(['k6', 'v', 1, 0, 1]),
    (error) => isSqliteError(error, 'constraint-unique'),
  )
})

test('NEG-INDEX-MAINTAINED | 索引随插入/删除同步维护（不是建了就没人管）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  await repo.saveSession(makeRichSession('idx'), [
    { id: 'f1', blob: new Blob([new Uint8Array([1])], { type: 'image/png' }) },
    { id: 'f2', blob: new Blob([new Uint8Array([2])], { type: 'application/pdf' }) },
  ])
  assert.equal(driver.engine.indexEntryCount('idx_messages_session'), 6, '6 条消息都要进索引')
  assert.equal(driver.engine.indexEntryCount('idx_message_attachments_session'), 3, 'u1/f1 + u2b/f1 + u2b/f2')
  await repo.deleteSession('idx')
  assert.equal(driver.engine.indexEntryCount('idx_messages_session'), 0, '删会话后索引条目必须一起消失')
  assert.equal(driver.engine.indexEntryCount('idx_message_attachments_session'), 0)
})

// ───────────────────────── 负控 3：外键真的生效（且能像真机那样关掉）─────────────────────────

test('NEG-FOREIGN-KEY | 悬空引用被拒；PRAGMA foreign_keys=OFF 之后确实不再拦', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const block = await driver.prepare(
    'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES (?, ?, ?, ?, ?)',
  )
  await assert.rejects(
    block.run(['no-such-message', 0, 'text', 1, '{}']),
    (error) => isSqliteError(error, 'constraint-foreign-key'),
  )
  // 与真 SQLite 同口径：默认不启用外键，schema 第一条语句把它打开；关掉之后就该不拦。
  await driver.exec('PRAGMA foreign_keys = OFF')
  await block.run(['no-such-message', 0, 'text', 1, '{}'])
  const rows = await (await driver.prepare('SELECT message_key FROM message_blocks')).all()
  assert.equal(rows.length, 1, '关掉外键后写入必须成功（否则 PRAGMA 是个假开关）')
})

// ───────────────────────── 负控 4：更新版本必须失败关闭（C02）─────────────────────────

test('NEG-NEWER-SCHEMA | 行 schemaVersion 高于支持版本时，读与写都拒绝，且原行一个字节都不改动', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  const session = makeSession('s', { messages: [{ id: 'u', role: 'user', content: 'x', files: [], createdAt: 1 }] })
  await repo.saveSession(session)

  const bump = await driver.prepare('UPDATE sessions SET schema_version = ? WHERE id = ?')
  await bump.run([99, 's'])

  await assert.rejects(repo.loadSession('s'), UnsupportedSchemaVersionError)
  await assert.rejects(repo.loadSessionSummaries(), UnsupportedSchemaVersionError)
  await assert.rejects(repo.saveSession(makeSession('s', { title: '想覆盖新版本' })), UnsupportedSchemaVersionError)

  const row = await (await driver.prepare('SELECT schema_version, title FROM sessions WHERE id = ?')).get(['s'])
  assert.equal(row.schema_version, 99, '拒绝写入时不能顺手把版本号改回去')
  assert.equal(row.title, '标题-s', '拒绝写入时不能改动任何字段')
})

// ───────────────────────── 负控 5：08 §5.1 的 15 张表真的建出来了 ─────────────────────────

test('SCHEMA-TABLES | 08 §5.1 建议的 15 张表全部存在，且版本登记表逐表落库', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1234 })
  const names = driver.engine.tableNames()
  const required = [
    'sessions', 'session_groups', 'messages', 'message_blocks', 'drafts', 'settings',
    'attachment_meta', 'file_objects', 'attachment_texts', 'session_memory', 'app_assets',
    'import_jobs', 'migration_journal', 'orders_cache', 'wallet_cache',
  ]
  assert.deepEqual(required.filter((name) => !names.includes(name)), [], '缺表名单必须为空')
  assert.ok(names.includes('message_attachments'), '附件引用关系表（08 划在附件三表里）')
  const registry = await (await driver.prepare('SELECT table_name, schema_version, updated_at FROM schema_tables')).all()
  assert.equal(registry.length, TABLE_SCHEMAS.length)
  assert.deepEqual(registry.map((row) => row.updated_at), registry.map(() => 1234), '登记时间取自注入的时钟')
  // 每表落库版本必须等于 `TABLE_SCHEMAS` 的登记值：`file_objects` 在 P0-02（内容寻址仓）之后是 2，
  // 硬写「一律 1」是过时断言 —— 那份断言会把 schema 的正当演进报成红，也会让「登记值与落库值不一致」
  // （真正的缺陷）反而漏过去。
  const registeredVersion = new Map(TABLE_SCHEMAS.map((entry) => [entry.table, entry.version]))
  assert.equal(registeredVersion.get('file_objects'), 2, 'file_objects 的登记版本（P0-02 起是 2）')
  for (const row of registry) {
    assert.equal(
      row.schema_version,
      registeredVersion.get(row.table_name),
      `${row.table_name} 落库版本必须等于 TABLE_SCHEMAS 的登记值`,
    )
  }
})

// ───────────────────────── IDB ↔ SQLite 逐字段比对 ─────────────────────────

test('PARITY-IDB | 同一份多分支会话在两个后端读回来逐字段相同（合同之外的直接比对）', async () => {
  await import('fake-indexeddb/auto')
  const { openDB } = await import('idb')
  const idbDb = await import('../../src/services/chat/db.ts')
  await idbDb.loadSessionSummaries() // 触发 db.ts 建库
  const raw = await openDB('chat-demo')
  for (const store of ['sessions', 'sessionSummaries', 'files']) {
    await raw.clear(store)
  }
  raw.close()

  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const sqliteRepo = createSqliteSessionRepository(driver, { now: () => 1000 })

  const session = makeRichSession('parity')
  const files = [
    { id: 'f1', blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) },
    { id: 'f2', blob: new Blob([new Uint8Array([4, 5])], { type: 'application/pdf' }) },
  ]
  await idbDb.saveSession(session, files)
  await sqliteRepo.saveSession(session, files)

  assert.deepEqual(await sqliteRepo.loadSession('parity'), await idbDb.loadSession('parity'), '会话对象逐字段一致')
  assert.deepEqual(
    await sqliteRepo.loadSessionSummaries(),
    await idbDb.loadSessionSummaries(),
    '摘要列表（含顺序与 pinnedAt 键的有无）一致',
  )
  const idbBlob = await idbDb.loadFile('f2')
  const sqliteBlob = await sqliteRepo.loadFile('f2')
  assert.deepEqual(
    [sqliteBlob.type, sqliteBlob.size],
    [idbBlob.type, idbBlob.size],
    '原件 MIME 与字节数一致',
  )
  assert.deepEqual(new Uint8Array(await sqliteBlob.arrayBuffer()), new Uint8Array(await idbBlob.arrayBuffer()))
  await driver.close()
})

// ───────────────────────── 套件自身必须能变红（负控）─────────────────────────

test('NEG-SUITE-RED | 把 saveSession 换成必然失败的桩，合同套件必须报红（证明上面那些绿不是空转）', async () => {
  const healthy = await evaluateRepositoryContract(makeRepo)
  assert.equal(healthy.length, CONTRACT_CASES.length, '每个合同用例都要有结果（不重不漏）')
  assert.deepEqual(
    healthy.filter((result) => result.status !== 'pass').map((result) => `${result.id}:${result.status}`),
    [],
    '正常仓储下不允许出现 fail/skip',
  )

  const broken = await evaluateRepositoryContract(async () => {
    const made = await makeRepo()
    return {
      ...made,
      repo: {
        ...made.repo,
        saveSession: async () => {
          throw new Error('故意失败')
        },
      },
    }
  })
  assert.ok(broken.some((result) => result.status === 'fail'), '仓储坏掉时套件必须出现 fail')
})
