// [layer: unit | 依赖: Node ≥22.5 (真正的内存 SQLite) | 耗时: <2s]
// 版本槽保真回归：每条引用各自的解析版本不被共享元数据覆盖。不是 Expo 真机验收。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
const { planSend, planRegenerate, planEdit } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { sessionToArchiveSession, archiveSessionToSession } = await loadTsModule(
  'apps/mobile/src/shell/adapters/historyDeps.ts'
)

const fixtureFile = {
  id: 'att:' + 'a'.repeat(64),
  name: 'same.pdf',
  serverId: '',
  size: 10,
  mimeType: 'application/pdf',
  isImage: false,
}
const questionVersions = (session) => session.messages.filter((m) => m.role === 'user')
  .map((m) => m.files[0].parserVersion)

const setup = async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1 })
  const newRepository = () => createSqliteSessionRepository(driver, { now: () => 1 })
  let id = 0
  const ports = {
    clock: { now: () => 1 },
    ids: { next: () => `test-${++id}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'fixture' },
  }
  const send = (parserVersion, session = null) => planSend({
    session,
    text: 'question',
    files: [parserVersion === undefined ? fixtureFile : { ...fixtureFile, parserVersion }],
  }, ports)
  return { repo: newRepository(), newRepository, ports, send }
}

test('SLOT-01 | 单版本读回之后，重生成和编辑都引用原附件槽', async (t) => {
  const { repo, newRepository, ports, send } = await setup(t)
  const first = send('engine@a')
  await repo.saveSession(first.session)
  const restored = await newRepository().loadSession(first.session.id)
  assert.deepEqual(questionVersions(restored), ['engine@a'])
  assert.equal(planRegenerate(restored, first.reply.id, ports).question.files[0].parserVersion, 'engine@a')
  assert.equal(planEdit(restored, first.question.id, 'changed', ports).question.files[0].parserVersion, 'engine@a')
})

test('SLOT-02 | 同会话同文件的新旧引擎版本可同时保存', async (t) => {
  const { repo, send } = await setup(t)
  const first = send('engine@a')
  await repo.saveSession(first.session)
  const second = send('engine@b', await repo.loadSession(first.session.id))
  await repo.saveSession(second.session)
  assert.deepEqual(questionVersions(await repo.loadSession(first.session.id)), ['engine@a', 'engine@b'])
})

test('SLOT-03 | 其他会话写入同文件时，不改变原会话的版本', async (t) => {
  const { repo, send } = await setup(t)
  const first = send('engine@a')
  await repo.saveSession(first.session)
  await repo.saveSession(send('engine@b').session)
  assert.deepEqual(questionVersions(await repo.loadSession(first.session.id)), ['engine@a'])
})

test('SLOT-04 | 无版本的历史消息能与新消息共存，且仍不猜槽', async (t) => {
  const { repo, send } = await setup(t)
  const first = send(undefined)
  await repo.saveSession(first.session)
  const second = send('engine@a', await repo.loadSession(first.session.id))
  await repo.saveSession(second.session)
  assert.deepEqual(questionVersions(await repo.loadSession(first.session.id)), [undefined, 'engine@a'])
})

test('SLOT-05 | 历史归档序列化和回读保留确切的消息附件版本', async (t) => {
  const { send } = await setup(t)
  const archive = sessionToArchiveSession(send('engine@a').session)
  const restored = archiveSessionToSession(archive)
  assert.deepEqual(questionVersions(restored), ['engine@a'])
})
