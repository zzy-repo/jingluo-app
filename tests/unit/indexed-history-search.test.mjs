import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createIndexedHistorySearch } = await loadTsModule('packages/infrastructure/src/storage/sqlite/historySearch.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')

test('falls back on the Web memory SQL engine without creating index tables', async () => {
  const driver = createMemorySqliteDriver()
  const search = createIndexedHistorySearch(driver)
  assert.equal(await search('中文'), undefined)
  assert.equal(await search('其他'), undefined)
  await driver.close()
})

test('resolves a search hit in a sibling branch without changing session selection', async () => {
  const { inactiveHistoryMatch, messageTextOf } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
  const active = { id: 'active', role: 'user', content: '当前版本' }
  const sibling = { id: 'sibling', role: 'user', content: '另一个版本的搜索正文' }
  const session = Object.freeze({ messages: Object.freeze([active, sibling]) })
  assert.equal(messageTextOf(inactiveHistoryMatch(session, [active], 'sibling')), sibling.content)
  assert.equal(inactiveHistoryMatch(session, [active], 'active'), undefined)
  assert.equal(inactiveHistoryMatch(session, [active], 'deleted'), undefined)
  assert.deepEqual(session.messages, [active, sibling])
})

const makeDatabase = () => {
  const db = new DatabaseSync(':memory:')
  const scope = {
    async exec(sql) { db.exec(sql) },
    async prepare(sql) {
      const statement = db.prepare(sql)
      return {
        async get(params = []) { return statement.get(...params) },
        async all(params = []) { return statement.all(...params) },
        async run(params = []) { return { changes: statement.run(...params).changes, lastInsertRowId: Number(db.prepare('SELECT last_insert_rowid() AS id').get().id) } },
      }
    },
  }
  const driver = {
    ...scope,
    async transaction(work) {
      db.exec('BEGIN')
      try {
        const result = await work(scope)
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, pinned_at INTEGER, updated_at INTEGER);
    CREATE TABLE messages(message_key TEXT PRIMARY KEY, session_id TEXT, id TEXT, role TEXT, content TEXT);
    CREATE TABLE message_blocks(message_key TEXT, ordinal INTEGER, kind TEXT, payload TEXT);`)
  return { db, driver }
}

test('indexes old and imported Chinese messages, then removes edited and deleted hits', async (t) => {
  const { db, driver } = makeDatabase()
  t.after(() => db.close())
  db.exec(`INSERT INTO sessions VALUES ('s1', '旧会话', NULL, 2);
    INSERT INTO messages VALUES ('key1', 's1', 'm1', 'assistant', NULL);
    INSERT INTO message_blocks VALUES
      ('key1', 2, 'text', '{"text":"搜索"}'),
      ('key1', 0, 'text', '{"text":"这是中文"}'),
      ('key1', 1, 'reasoning', '{"text":"隐私思考"}');`)
  const search = createIndexedHistorySearch(driver)
  assert.deepEqual(await search('文搜索'), [{ sessionId: 's1', messageId: 'm1', snippet: '这是中文搜索' }])
  assert.equal((await search('中文'))[0].sessionId, 's1')
  assert.deepEqual(await search('隐私思考'), [])
  db.exec(`BEGIN;
    INSERT INTO sessions VALUES ('s2', '恢复记录', NULL, 3);
    INSERT INTO messages VALUES ('key2', 's2', 'm2', 'user', '这是中文搜索 "100%"');
    COMMIT;`)
  assert.equal((await search('中文搜索', 1))[0].sessionId, 's2')
  assert.equal((await search('中文搜索', 1, 1))[0].sessionId, 's1')
  assert.equal((await search('"100%"'))[0].messageId, 'm2')
  db.exec(`UPDATE message_blocks SET payload = '{"text":"更改"}' WHERE ordinal = 2;
    DELETE FROM sessions WHERE id = 's2';`)
  assert.deepEqual(await search('中文搜索'), [])
  assert.equal((await search('更改'))[0].messageId, 'm1')
  db.exec(`BEGIN; UPDATE messages SET content = '回滚正文' WHERE message_key = 'key2'; ROLLBACK;`)
  assert.deepEqual(await search('回滚正文'), [])
})

test('resumes a committed FTS build batch after an interrupted search', async (t) => {
  const { db, driver } = makeDatabase()
  t.after(() => db.close())
  const interruptedDriver = {
    ...driver,
    transactions: 0,
    async transaction(work) {
      const result = await driver.transaction(work)
      this.transactions += 1
      if (this.transactions === 2) throw new Error('simulated process interruption')
      return result
    },
  }
  for (let i = 0; i < 130; i += 1) {
    const sessionId = `session-${i}`
    const key = `key-${i}`
    db.prepare('INSERT INTO sessions VALUES (?, ?, NULL, ?)').run(sessionId, sessionId, i)
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(key, sessionId, `message-${i}`, 'user', `prefix crashneedle item ${i}`)
  }

  const firstProcess = createIndexedHistorySearch(interruptedDriver)
  await assert.rejects(firstProcess('crashneedle'), /simulated process interruption/)

  const restartedProcess = createIndexedHistorySearch(driver)
  const results = await restartedProcess('crashneedle', 200)
  assert.equal(results.length, 130)
  assert.equal(new Set(results.map((result) => result.sessionId)).size, 130)
})
