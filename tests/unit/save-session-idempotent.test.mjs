// [layer: unit | 依赖: 内存 SQL 替身（真主键 / UNIQUE / CHECK / 事务回滚），不碰 RN / Expo / IDB | 耗时: <20s]
//
// 真机 bug 的回归用例：emulator-5570（API 30，release 包）首条消息发送后报
//
//     saveSession failed: Error code 19: UNIQUE constraint failed: messages.session_id, messages.ordinal
//
// 根因（现场证据见报告）：`sessions` 行原来是 `INSERT OR REPLACE` 覆盖写，REPLACE 的「覆盖」是
// 「先删旧行 → 靠外键级联删子行 → 插新行」。而 expo-sqlite 的 `withExclusiveTransactionAsync`
// 在**一条新连接**上开事务（`SQLiteDatabase.ts` 里 `Transaction.createAsync` 用 `useNewConnection: true`），
// 那条连接没跑过打开阶段的 `PRAGMA foreign_keys = ON`（该 PRAGMA 是连接属性，且事务内设置是 no-op），
// 于是 REPLACE 删掉了 `sessions` 行却**没有**级联删 `messages`，紧随其后的
// `INSERT INTO messages` 撞上 `messages` 的 `UNIQUE (session_id, ordinal)`（schema.ts:228）。
//
// 修法 = 幂等写入：主行原地 upsert（不删行 ⇒ 不依赖级联），子行由仓储显式覆盖 / 清理。
// 本文件钉住三条：① 同一会话连存两次不报错且数据正确（含外键关闭的连接）；
// ② 新建会话首次保存成功；③ 旧 revision（行上是更高 schema_version）仍然被拒，不被静默覆盖。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/save-session-idempotent.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema, UnsupportedSchemaVersionError, tableSchemaVersion } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/dbSchema.ts',
)
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const T0 = 1_700_000_000_000
const plain = (value) => JSON.parse(JSON.stringify(value))

const user = (id, content, extra = {}) => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 1000,
  ...extra,
})
const asst = (id, extra = {}) => ({
  id,
  role: 'assistant',
  createdAt: 2000,
  status: 'done',
  blocks: [{ type: 'text', text: '答案：你好 🙂', isTemplate: false }],
  ...extra,
})
const makeSession = (id, messages, extra = {}) => ({
  id,
  title: `标题-${id}`,
  createdAt: 100,
  updatedAt: 200,
  messages,
  ...extra,
})

/** 起一个空库 + 仓储。`foreignKeys: false` 模拟真机排他事务那条「没跑过 PRAGMA」的连接。 */
const openRepo = async ({ foreignKeys = true } = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  if (!foreignKeys) {
    await driver.exec('PRAGMA foreign_keys = OFF')
  }
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  return { driver, repo }
}

/** 内存引擎没有聚合函数：数行数就 SELECT 主键再看长度。 */
const countByKey = { sessions: 'id', messages: 'message_key', message_blocks: 'message_key' }
const count = async (driver, table) => {
  const key = countByKey[table]
  const rows = await (await driver.prepare(`SELECT ${key} FROM ${table}`)).all()
  return rows.length
}
const messageKeys = async (driver) => {
  const rows = await (await driver.prepare('SELECT message_key FROM messages ORDER BY ordinal ASC')).all()
  return rows.map((row) => row.message_key)
}

// ───────────────────────────────────────────── ① 同一会话保存两次

for (const foreignKeys of [true, false]) {
  const label = foreignKeys ? '外键开' : '外键关（= 真机排他事务连接）'
  test(`SAVE-TWICE-IDEMPOTENT [${label}]：同一会话连存两次不报错，落库数据就是最后一次那份`, async () => {
    const { driver, repo } = await openRepo({ foreignKeys })
    const v1 = makeSession('s1', [user('u1', '第一条'), asst('a1', { parentId: 'u1' })])

    // 第一次（新建）与第二次（覆盖写）都必须成功：真机上前者成功、后者撞 UNIQUE(session_id, ordinal)。
    await repo.saveSession(plain(v1))
    await repo.saveSession(plain(v1))

    assert.deepEqual(await repo.loadSession('s1'), plain(v1), '两次保存后读回必须等于这份会话')
    assert.deepEqual(await repo.loadSessionSummaries(), [
      { id: 's1', title: '标题-s1', createdAt: 100, updatedAt: 200 },
    ])
    // 行数不能翻倍：覆盖写不是「再插一遍」。
    assert.equal(await count(driver, 'sessions'), 1)
    assert.equal(await count(driver, 'messages'), 2)
    assert.equal(await count(driver, 'message_blocks'), 1)
    assert.deepEqual(await messageKeys(driver), ['s1\u001Fu1', 's1\u001Fa1'])
  })
}

test('SAVE-TWICE-CHANGED：第二次保存少了 / 改了消息时，旧行被覆盖而不是留下残余', async () => {
  const { driver, repo } = await openRepo({ foreignKeys: false })
  const v1 = makeSession('s1', [
    user('u1', '第一条'),
    asst('a1', { parentId: 'u1' }),
    user('u2', '第二条'),
  ])
  await repo.saveSession(plain(v1))

  // 重新生成：u2 还在，a1 被换成 a2；块也从 1 个变成 2 个。
  const v2 = makeSession(
    's1',
    [
      user('u1', '第一条'),
      asst('a2', {
        parentId: 'u1',
        blocks: [
          { type: 'thinking', thinking: '想一想', signature: 'sig', startedAt: 1, endedAt: 2 },
          { type: 'text', text: '新答案', isTemplate: false },
        ],
      }),
      user('u2', '第二条（改过）'),
    ],
    { title: '标题-s1（改）', updatedAt: 300 },
  )
  await repo.saveSession(plain(v1))
  await repo.saveSession(plain(v2))

  assert.deepEqual(await repo.loadSession('s1'), plain(v2))
  assert.deepEqual(await messageKeys(driver), ['s1\u001Fu1', 's1\u001Fa2', 's1\u001Fu2'], 'a1 不许留成孤儿行')
  assert.equal(await count(driver, 'messages'), 3)
  assert.equal(await count(driver, 'message_blocks'), 2, 'a2 的两个块；a1 的块必须被清掉')
  assert.equal(await count(driver, 'sessions'), 1)
})

// ───────────────────────────────────────────── ② 新建会话首次保存

test('FIRST-SAVE-NEW-SESSION：新库里首次保存一条消息即成功落库', async () => {
  const { driver, repo } = await openRepo()
  assert.deepEqual(await repo.loadSessionSummaries(), [], '前置：空库')

  const first = makeSession('s-new', [user('u1', 'hello-unique-fix'), asst('a1', { parentId: 'u1' })])
  await repo.saveSession(plain(first))

  assert.deepEqual(await repo.loadSession('s-new'), plain(first))
  assert.equal(await count(driver, 'sessions'), 1)
  assert.equal(await count(driver, 'messages'), 2)
  assert.deepEqual(await messageKeys(driver), ['s-new\u001Fu1', 's-new\u001Fa1'])
})

// ───────────────────────────────────────────── ③ 旧 revision 仍被拒

test('STALE-VERSION-REJECTED：库里那行是更高 schema_version（更新版本写的）时，保存必须失败关闭', async () => {
  const { driver, repo } = await openRepo()
  const old = makeSession('s1', [user('u1', '旧')])
  await repo.saveSession(plain(old))

  // 模拟「更新版本的二进制写过这一行」：把 schema_version 抬到当前 + 1，payload 也换成它的。
  const future = tableSchemaVersion('sessions') + 1
  await driver.exec(`UPDATE sessions SET schema_version = ${future}, payload = '{"id":"s1","future":true}'`)

  await assert.rejects(
    () => repo.saveSession(plain(makeSession('s1', [user('u1', '新写')]))),
    (error) => {
      assert.ok(error instanceof UnsupportedSchemaVersionError, `期望 UnsupportedSchemaVersionError，实际 ${error}`)
      assert.equal(error.table, 'sessions')
      assert.equal(error.found, future)
      return true
    },
    '更高版本的行不许被旧版本静默覆盖',
  )

  // 失败关闭 = 一个字节都没动。
  const row = await (await driver.prepare('SELECT schema_version, payload, message_count FROM sessions WHERE id = ?')).get(['s1'])
  assert.equal(row.schema_version, future)
  assert.equal(row.payload, '{"id":"s1","future":true}')
  assert.equal(row.message_count, 1)
  assert.deepEqual(await messageKeys(driver), ['s1\u001Fu1'])
})
