// [layer: unit | dependency: Node SQLite]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')

const reply = (id, status, text) => ({ id, role: 'assistant', status, createdAt: 1, blocks: [{ type: 'text', text }] })

test('round persistence writes one assistant and keeps other messages and a concurrent title change', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  let messageWrites = 0
  const repository = createSqliteSessionRepository({
    ...driver,
    transaction: (work) => driver.transaction((scope) => work({
      ...scope,
      prepare(sql) {
        if (/^(UPDATE|INSERT INTO) messages\s/.test(sql)) messageWrites += 1
        return scope.prepare(sql)
      },
    })),
  })
  const history = Array.from({ length: 128 }, (_, index) => reply(`old-${index}`, 'done', `history ${index}`))
  const session = { id: 'session', title: 'Original', createdAt: 1, updatedAt: 1, messages: [...history, reply('active', 'streaming', '')] }
  await repository.saveSession(session)
  await repository.renameSession('session', 'Renamed')
  messageWrites = 0

  await repository.saveRoundChanges({ ...session, messages: [...history, reply('active', 'streaming', 'partial')] }, 'active')
  await repository.saveRoundChanges({ ...session, updatedAt: 2, messages: [...history, reply('active', 'done', 'final')] }, 'active')
  const stored = await repository.loadSession('session')
  assert.equal(messageWrites, 2)
  assert.equal(stored.title, 'Renamed')
  assert.equal(stored.updatedAt, 2)
  assert.deepEqual(stored.messages, [...history, reply('active', 'done', 'final')])

  await assert.rejects(repository.saveRoundChanges({
    ...session,
    updatedAt: 3,
    messages: [...history, { ...reply('active', 'done', 'invalid'), blocks: [{ text: 'missing type' }] }],
  }, 'active'))
  assert.deepEqual(await repository.loadSession('session'), stored)

  await repository.deleteSession('session')
  await assert.rejects(repository.saveRoundChanges(session, 'active'), /已不存在/)
})

test('round start appends a question and reply and updates only the selected child of its parent', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const writes = []
  const repository = createSqliteSessionRepository({
    ...driver,
    transaction: (work) => driver.transaction((scope) => work({
      ...scope,
      prepare(sql) {
        if (/^(UPDATE|INSERT INTO) messages\s/.test(sql)) writes.push(sql)
        return scope.prepare(sql)
      },
    })),
  })
  const history = Array.from({ length: 128 }, (_, index) => reply(`initial-${index}`, 'done', `history ${index}`))
  const parent = history.at(-1)
  const alternate = { id: 'concurrent-parent', role: 'user', content: 'Alternate', files: [], createdAt: 1, selectedChildId: null }
  const baseline = { id: 'branch', title: 'Branch', rootMessageId: history[0].id, createdAt: 1, updatedAt: 1, messages: history }
  await repository.saveSession(baseline)
  await repository.renameSession('branch', 'Renamed while preparing')
  writes.length = 0

  const file = { id: 'file', name: 'notes.txt', mimeType: 'text/plain', size: 1, isImage: false, serverId: 'uploaded' }
  const question = { id: 'question', role: 'user', createdAt: 2, content: 'Next', files: [file], parentId: parent.id, selectedChildId: 'next' }
  const pending = { ...reply('next', 'pending', ''), parentId: question.id }
  const messages = [...history.slice(0, -1), { ...parent, selectedChildId: question.id }, question, pending]
  await repository.saveRoundChanges({ ...baseline, messages, updatedAt: 2 }, pending.id, baseline)

  assert.equal(writes.length, 3)
  assert.match(writes[0], /^UPDATE messages SET selected_child_id/)
  assert.equal(writes.filter((sql) => sql.startsWith('INSERT INTO messages')).length, 2)
  assert.deepEqual(await repository.loadSession('branch'), {
    ...baseline,
    title: 'Renamed while preparing',
    messages,
    updatedAt: 2,
  })
  await assert.rejects(repository.saveRoundChanges({ ...baseline, messages, updatedAt: 2 }, pending.id, baseline), /会话结构已变化/)
})


test('guarded round merges persisted branch metadata instead of stale message snapshots', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const repository = createSqliteSessionRepository(driver)
  const root = { id: 'root', role: 'user', content: 'Question', files: [], createdAt: 1, selectedChildId: null }
  const currentReply = { ...reply('active', 'streaming', 'old'), parentId: 'root', selectedChildId: 'persisted-selection' }
  const alternate = { id: 'concurrent-parent', role: 'user', content: 'Alternate branch', files: [], parentId: 'root', createdAt: 1, selectedChildId: null }
  const baseline = { id: 'guarded', title: 'Guarded', rootMessageId: 'root', createdAt: 1, updatedAt: 1, messages: [root, currentReply, alternate] }
  await repository.saveSession(baseline)

  // Simulate a concurrent branch metadata update after the caller captured `baseline`.
  await driver.transaction(async (scope) => {
    const row = await (await scope.prepare('SELECT payload FROM messages WHERE session_id = ? AND id = ?')).get(['guarded', 'root'])
    const parentPayload = JSON.parse(row.payload)
    parentPayload.concurrentBranchRevision = 'preserve-me'
    await (await scope.prepare('UPDATE messages SET payload = ? WHERE session_id = ? AND id = ?')).run([JSON.stringify(parentPayload), 'guarded', 'root'])
    const replyRow = await (await scope.prepare('SELECT payload FROM messages WHERE session_id = ? AND id = ?')).get(['guarded', 'active'])
    const replyPayload = JSON.parse(replyRow.payload)
    replyPayload.parentId = 'concurrent-parent'
    replyPayload.selectedChildId = 'concurrent-selection'
    await (await scope.prepare('UPDATE messages SET payload = ? WHERE session_id = ? AND id = ?')).run([JSON.stringify(replyPayload), 'guarded', 'active'])
  })

  const question = { id: 'next-question', role: 'user', content: 'Next', files: [], createdAt: 2, parentId: 'root', selectedChildId: 'active' }
  const updatedRoot = { ...root, selectedChildId: 'next-question' }
  const updatedReply = { ...currentReply, status: 'done', blocks: [{ type: 'text', text: 'final' }] }
  const next = { ...baseline, updatedAt: 2, messages: [updatedRoot, updatedReply, alternate, question] }
  await repository.saveRoundChanges(next, 'active', baseline, () => true)

  const stored = await repository.loadSession('guarded')
  assert.equal(stored.messages[0].selectedChildId, 'next-question')
  assert.equal(stored.messages[0].concurrentBranchRevision, 'preserve-me')
  assert.equal(stored.messages[1].parentId, 'concurrent-parent')
  assert.equal(stored.messages[1].selectedChildId, 'concurrent-selection')
  assert.equal(stored.messages[1].blocks[0].text, 'final')
})
