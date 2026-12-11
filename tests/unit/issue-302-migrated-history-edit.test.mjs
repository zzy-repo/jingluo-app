// [layer: unit | dependencies: fake-indexeddb and in-memory node:sqlite, no network]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { IDBFactory } from 'fake-indexeddb'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { seedLegacyIdb } from '../helpers/legacy-idb-seed.mjs'
import { EXPECT_S1 } from '../helpers/legacy-storage-expect.mjs'
import { LEGACY_FILE_BYTES } from '../helpers/legacy-storage-seed.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()

const { editRound } = await loadTsModule('src/features/chat/application/edit.ts')
const { selectMessageVersion } = await loadTsModule('src/features/messages/application/selectVersion.ts')
const { buildMessageVersions, getVisibleMessages } = await loadTsModule('src/services/chat/pureMessages.ts')
const { createBridgeRuntime, LEGACY_BRIDGE_DB_NAME, migrateLegacyIdbToMain } =
  await loadTsModule('packages/infrastructure/src/migration/bridge/runtime.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const now = () => 1700000010000
const clock = { now }
const pathIds = (session) => getVisibleMessages(session).map(({ id }) => id)
const originalPath = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']

const legacySession = (linear) => {
  const session = structuredClone(EXPECT_S1)
  session.messages[1].selectedChildId = 'm3'
  for (const index of [3, 5]) {
    session.messages.push(
      {
        id: `m${index}`, role: 'user', content: `Question ${index}`, files: [], createdAt: now(),
        parentId: `m${index - 1}`, selectedChildId: `m${index + 1}`,
      },
      {
        id: `m${index + 1}`, role: 'assistant', status: 'done', createdAt: now(),
        blocks: [{ type: 'text', text: `Answer ${index}` }], parentId: `m${index}`,
      },
    )
  }
  session.messages[3].selectedChildId = 'm5'
  if (linear) {
    delete session.rootMessageId
    for (const message of session.messages) {
      delete message.parentId
      delete message.selectedChildId
    }
  }
  return session
}

const migrate = async (t, session) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now })
  const factory = new IDBFactory()
  const { id, title, createdAt, updatedAt, pinnedAt } = session
  await seedLegacyIdb({
    factory,
    dbName: LEGACY_BRIDGE_DB_NAME,
    version: 15,
    stores: ['sessions', 'sessionSummaries', 'files'].map((name) => ({ name, keyPath: 'id' })),
    data: {
      sessions: [session],
      sessionSummaries: [{ id, title, createdAt, updatedAt, pinnedAt }],
      files: [{ id: 'att1', blob: new Blob([LEGACY_FILE_BYTES], { type: 'image/png' }) }],
    },
  })
  const journal = new Map()
  const runtime = await createBridgeRuntime({
    driver,
    legacyFactory: factory,
    journalStore: { read: async (key) => journal.get(key), write: async (key, text) => { journal.set(key, text) } },
    settings: { readAll: async () => ({}) },
    disk: { freeBytes: async () => 1 << 30 },
    now,
  })
  const result = await migrateLegacyIdbToMain(runtime)
  assert.equal(result.status, 'migrated', JSON.stringify(result))
  return () => createSqliteSessionRepository(driver, { now })
}

for (const { name, target, linear, editedPath } of [
  { name: 'attachment-bearing legacy root with omitted parent', target: 'm1', linear: false, editedPath: ['new-1', 'new-2'] },
  { name: 'non-last plain-text question', target: 'm3', linear: false, editedPath: ['m1', 'm2', 'new-1', 'new-2'] },
  { name: 'linear legacy session', target: 'm3', linear: true, editedPath: ['m1', 'm2', 'new-1', 'new-2'] },
]) {
  test(`#302: migrate, edit and reopen ${name} without losing the original version`, async (t) => {
    const reopen = await migrate(t, legacySession(linear))
    const store = reopen()
    const original = await store.loadSession('s1')
    assert.deepEqual(pathIds(original), originalPath)
    assert.equal(Object.hasOwn(original.messages[0], 'parentId'), false)
    if (linear) {
      assert.equal(original.rootMessageId, undefined)
      const versions = buildMessageVersions(original, new Map())
      assert.deepEqual([...versions.values()].map(({ ids }) => ids), originalPath.map((id) => [id]))
    }

    let id = 0
    let pendingStatus
    const outcome = await editRound({
      store,
      newCancellation: () => ({ cancelled: false }),
      registry: { begin: () => true, end: () => {} },
      plan: {
        ids: { next: () => `new-${++id}` }, clock, model: { current: () => 'mock' },
        settings: { read: () => ({ thinking: false, search: false }) },
      },
      transport: {
        async *stream() {
          pendingStatus = (await reopen().loadSession('s1')).messages.at(-1).status
          yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'New answer' } }
        },
      },
    }, { sessionId: 's1', messageId: target, content: 'Edited question' })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(pendingStatus, 'pending', 'edit persists the branch before starting the round')
    assert.equal(outcome.value.status, 'done')

    const reloaded = await reopen().loadSession('s1')
    assert.deepEqual(pathIds(reloaded), editedPath)
    const [question, answer] = getVisibleMessages(reloaded).slice(-2)
    assert.equal(question.content, 'Edited question')
    const previousQuestion = original.messages.find(({ id: originalId }) => originalId === target)
    assert.deepEqual(question.files, previousQuestion.files)
    assert.equal(answer.blocks[0].text, 'New answer')
    const originalAttachment = await reopen().loadFile('att1')
    assert.deepEqual(new Uint8Array(await originalAttachment.arrayBuffer()), LEGACY_FILE_BYTES)

    assert.deepEqual(buildMessageVersions(reloaded, new Map()).get(question.id).ids, [target, question.id])
    const selected = selectMessageVersion({ clock }, { session: reloaded, messageId: target })
    assert.equal(selected.ok, true, JSON.stringify(selected))
    await reopen().saveSession(selected.value)
    const switched = await reopen().loadSession('s1')
    assert.deepEqual(pathIds(switched), originalPath)
    assert.equal(switched.messages.find(({ id: originalId }) => originalId === target).content, previousQuestion.content)
    const selectedAgain = selectMessageVersion({ clock }, { session: switched, messageId: question.id })
    assert.equal(selectedAgain.ok, true, JSON.stringify(selectedAgain))
    assert.deepEqual(pathIds(selectedAgain.value), editedPath)
  })
}
