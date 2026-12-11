import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { deleteSession } = await loadTsModule('src/features/sessions/application/deleteSession.ts')
const { openSession } = await loadTsModule('src/features/sessions/application/openSession.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const legacyId = 'imported:旧会话/01'
const retainedId = 'imported:旧会话/02'

const makeStore = () => {
  const rows = new Set([legacyId, retainedId])
  return {
    rows,
    async loadSession() { throw new SyntaxError('Cannot hydrate legacy message JSON') },
    async loadSessionSummaries() { return [...rows].map((id) => ({ id })) },
    async deleteSession(id) { rows.delete(id) },
  }
}

test('deletes a listed legacy session that cannot be hydrated', async () => {
  const driver = createMemorySqliteDriver()
  const clock = { now: () => 1000 }
  await applySqliteSchema(driver, clock)
  const store = createSqliteSessionRepository(driver, clock)
  for (const id of [legacyId, retainedId]) {
    await store.saveSession({ id, title: id, createdAt: 1000, updatedAt: 1000, messages: [
      { id: 'question', role: 'user', content: '合成测试', createdAt: 1000, files: [] },
    ] })
  }
  await (await driver.prepare('UPDATE messages SET payload = ? WHERE session_id = ?')).run(['{', legacyId])
  const opened = await openSession({ store }, legacyId)
  assert.equal(opened.ok, false)
  assert.equal(opened.error.code, 'session-store-failed')
  assert.deepEqual((await store.loadSessionSummaries()).map(({ id }) => id), [legacyId, retainedId])
  const dropped = []
  const result = await deleteSession({ store, memory: { async dropSession(id) { dropped.push(id); return 1 } } }, legacyId)
  assert.equal(result.ok, true)
  assert.deepEqual(dropped, [legacyId])
  const reopened = createSqliteSessionRepository(driver, clock)
  assert.deepEqual((await reopened.loadSessionSummaries()).map(({ id }) => id), [retainedId])
  assert.equal(await reopened.loadSession(legacyId), undefined)
  assert.equal((await reopened.loadSession(retainedId)).messages.length, 1)
})

test('requires an exact listed ID when hydration fails', async () => {
  const store = makeStore()
  const result = await deleteSession({ store }, `${legacyId} `)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-store-failed')
  assert.deepEqual([...store.rows], [legacyId, retainedId])
})

test('never treats the wrong loaded ID as the deletion target', async () => {
  const store = makeStore()
  store.loadSession = async () => ({ id: retainedId })
  const result = await deleteSession({ store }, legacyId)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-not-found')
  assert.deepEqual([...store.rows], [legacyId, retainedId])
})
