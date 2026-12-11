// [layer: unit | dependency: Node SQLite]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')

test('recent SQLite history reads bodies only for its selected window and follows a cursor', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const counts = { messages: 0, blocks: 0 }
  const repository = createSqliteSessionRepository({
    ...driver,
    transaction: (work) => driver.transaction((scope) => work({
      ...scope,
      async prepare(sql) {
        const statement = await scope.prepare(sql)
        const key = (sql.includes('FROM chain ORDER BY depth ASC') || sql.includes(' payload FROM messages'))
          ? 'messages'
          : sql.includes('FROM message_blocks')
            ? 'blocks'
            : undefined
        if (key === undefined) return statement
        const get = async (params) => {
          const row = await statement.get(params)
          if (row !== undefined) counts[key] += 1
          return row
        }
        return { ...statement, get, async all(params) {
          const rows = await statement.all(params)
          counts[key] += rows.length
          return rows
        } }
      },
    })),
  })
  const messages = Array.from({ length: 105 }, (_, index) => ({
    id: `m${index}`, role: 'assistant', createdAt: index, status: 'done',
    parentId: index === 0 ? null : `m${index - 1}`,
    ...(index === 104 ? {} : { selectedChildId: `m${index + 1}` }),
    blocks: [{ type: 'text', text: `正文 ${index}` }],
  }))
  const sibling = { ...messages[104], id: 'sibling', blocks: [{ type: 'text', text: '非当前分支' }] }
  await repository.saveSession({ id: 'chat', title: '标题', createdAt: 1, updatedAt: 1, rootMessageId: 'm0', messages: [...messages, sibling] })

  const recent = await repository.loadRecentHistoryPage('chat', 40)
  assert.deepEqual(recent, { sessionId: 'chat', title: '标题', messages: messages.slice(65), beforeMessageId: JSON.stringify(['m104', 'm65']) })
  assert.deepEqual(counts, { messages: 40, blocks: 40 })
  const older = await repository.loadRecentHistoryPage('chat', 40, recent.beforeMessageId)
  assert.deepEqual(older.messages, messages.slice(25, 65))
  assert.equal(older.beforeMessageId, JSON.stringify(['m104', 'm25']))
  assert.deepEqual(counts, { messages: 80, blocks: 80 })
  assert.equal(await repository.loadRecentHistoryPage('chat', 40, 'sibling'), undefined)
  assert.equal(await repository.loadRecentHistoryPage('chat', 40, JSON.stringify(['sibling', 'm65'])), undefined)
  assert.deepEqual(counts, { messages: 80, blocks: 80 })
  const switched = [...messages, { ...messages[100], id: 'branch', parentId: 'm99' }]
  switched[99] = { ...switched[99], selectedChildId: 'branch' }
  switched[100] = { ...switched[100], selectedChildId: null }
  switched[105] = { ...switched[105], selectedChildId: 'sibling' }
  await repository.saveSession({ id: 'chat', title: '标题', createdAt: 1, updatedAt: 2, rootMessageId: 'm0', messages: [...switched, sibling] })
  const branchPage = await repository.loadRecentHistoryPage('chat', 3)
  assert.deepEqual(branchPage.messages.map((message) => message.id), ['m99', 'branch', 'sibling'])
  assert.equal(await repository.loadRecentHistoryPage('chat', 3, recent.beforeMessageId), undefined)
  assert.equal((await repository.loadSession('chat')).messages.length, 107)
})
