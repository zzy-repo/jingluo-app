// [layer: unit | dependency: Node SQLite]
// 定向回归（Issue #412）：
//   1. saveRoundChanges 归一化 rootMessageId（undefined vs null）不误报，真实漂移仍拦截不覆写；
//   2. runRound 区分 saveRoundChanges failed / saveSession failed 错误前缀；
//   3. sendRound / regenerateRound / editRound / continueRound 在基准漂移或计划过期时自动基于 SQLite 权威快照重算并成功落盘；
//   4. ChatScreenCore 在失败拒绝后自动从存储对齐快照，避免陈旧快照引发死循环；
//   5. recoverInterruptedReplies 通过 onSessionRecovered / updateCachedSessionIfPresent 保持内存缓存同步。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation, planPorts } from '../helpers/responses-test-bits.mjs'

installTsResolve()

const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { sendRound } = await loadTsModule('src/features/chat/application/send.ts')
const { regenerateRound } = await loadTsModule('src/features/chat/application/regenerate.ts')
const { editRound } = await loadTsModule('src/features/chat/application/edit.ts')
const { continueRound } = await loadTsModule('src/features/chat/application/continue.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { recoverInterruptedReplies } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const {
  getCachedSession,
  setCachedSession,
  updateCachedSessionIfPresent,
} = await loadTsModule('apps/mobile/src/presentation/chat/chatSessionCache.ts')

const userMsg = (id, content, extra = {}) => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 1,
  ...extra,
})

const assistantMsg = (id, text, extra = {}) => ({
  id,
  role: 'assistant',
  status: 'done',
  createdAt: 2,
  model: 'deepseek-v4.1-flash',
  thinking: false,
  search: false,
  blocks: [{ type: 'text', text }],
  ...extra,
})

const makeSqliteChatPorts = (repository, { replyText = '好的', canContinue = () => false } = {}) => {
  const seenContexts = []
  let seq = 100
  const ids = { next: () => `gen-${++seq}` }
  const clock = { now: () => 10_000 + seq }
  const active = new Map()
  return {
    seenContexts,
    ports: {
      store: {
        loadSession: (id) => repository.loadSession(id),
        saveSession: (session, guard) => repository.saveSession(session, [], guard),
        saveRoundChanges: (session, replyId, previous, guard) =>
          repository.saveRoundChanges(session, replyId, previous, guard),
      },
      registry: {
        begin: (id, cancel) => {
          if (active.has(id)) return false
          active.set(id, cancel)
          return true
        },
        end: (id) => {
          active.delete(id)
        },
        isActive: (id) => active.has(id),
      },
      transport: {
        stream: (request) => {
          seenContexts.push(request.context)
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
              yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } }
            },
          }
        },
      },
      newCancellation: () => cancellation(),
      plan: {
        ...planPorts(),
        ids,
        clock,
      },
      canContinue,
    },
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

test('SQLite saveRoundChanges 归一化 rootMessageId (undefined vs null) 且仍拦截真实结构漂移', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const repository = createSqliteSessionRepository(driver)

  // 1) 库内旧记录 payload 缺少 rootMessageId（undefined），内存基准归一化为 null，不应误报结构变化
  const emptyLegacy = { id: 'legacy-empty', title: '空会话', createdAt: 1, updatedAt: 1, messages: [] }
  await repository.saveSession(emptyLegacy)
  const baseline = { ...emptyLegacy, rootMessageId: null }
  const q1 = userMsg('u1', '第一句', { parentId: null, selectedChildId: 'a1' })
  const r1 = assistantMsg('a1', '', { status: 'pending', parentId: 'u1', selectedChildId: null })
  const next = { ...baseline, rootMessageId: 'u1', updatedAt: 2, messages: [q1, r1] }

  await repository.saveRoundChanges(next, 'a1', baseline, () => true)
  const storedAfterFirst = await repository.loadSession('legacy-empty')
  assert.equal(storedAfterFirst.rootMessageId, 'u1')
  assert.equal(storedAfterFirst.messages.length, 2)

  // 2) 真实结构漂移：库里已是 2 条消息，再拿旧的 0 条 baseline 调用 saveRoundChanges 必须拒绝且不覆写库内数据
  await assert.rejects(
    repository.saveRoundChanges(next, 'a1', baseline, () => true),
    /增量落盘时会话结构已变化/,
  )
  await assert.rejects(
    repository.saveRoundChanges(next, 'a1', baseline),
    /增量落盘时会话结构已变化/,
  )
  const storedAfterReject = await repository.loadSession('legacy-empty')
  assert.equal(storedAfterReject.messages.length, 2)
})

test('runRound 错误前缀区分 saveRoundChanges failed 与 saveSession failed', async () => {
  const existingSession = {
    id: 'sess-prefix',
    title: '前缀测试',
    rootMessageId: 'u1',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      userMsg('u1', '问', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '答', { parentId: 'u1', selectedChildId: null }),
    ],
  }

  const basePorts = {
    registry: { begin: () => true, end: () => {} },
    transport: {
      stream: () => ({
        async *[Symbol.asyncIterator]() {},
      }),
    },
    newCancellation: () => cancellation(),
    plan: planPorts(),
    canContinue: () => false,
  }

  const incrementalFail = await sendRound(
    {
      ...basePorts,
      store: {
        loadSession: async () => existingSession,
        saveSession: async () => {},
        saveRoundChanges: async () => {
          throw new Error('sqlite-busy')
        },
      },
    },
    { session: existingSession, text: '第二句', files: [] },
  )
  assert.equal(incrementalFail.ok, false)
  assert.equal(incrementalFail.error.code, 'chat-store-failed')
  assert.match(incrementalFail.error.message, /^saveRoundChanges failed: .*sqlite-busy/)

  const fullSaveFail = await sendRound(
    {
      ...basePorts,
      store: {
        loadSession: async () => undefined,
        saveSession: async () => {
          throw new Error('disk-full')
        },
        saveRoundChanges: async () => {},
      },
    },
    { session: null, text: '新建会话第一句', files: [] },
  )
  assert.equal(fullSaveFail.ok, false)
  assert.equal(fullSaveFail.error.code, 'chat-store-failed')
  assert.match(fullSaveFail.error.message, /^saveSession failed: .*disk-full/)
})

test('sendRound 在内存基准落后于 SQLite 时自动权威重载、保留库内新消息并成功发送', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const repository = createSqliteSessionRepository(driver)

  const staleSnapshot = {
    id: 'branch-high-school',
    title: '（高中篇）',
    rootMessageId: 'u1',
    createdAt: 1,
    updatedAt: 1,
    branchOf: { sessionId: 'origin-1', messageId: 'orig-a1' },
    messages: [
      userMsg('u1', '先聊第一段', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '第一段回复', { parentId: 'u1', selectedChildId: null }),
    ],
  }
  const newerInDb = {
    ...staleSnapshot,
    updatedAt: 2,
    messages: [
      userMsg('u1', '先聊第一段', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '第一段回复', { parentId: 'u1', selectedChildId: 'u2' }),
      userMsg('u2', '库里已有的一轮', { parentId: 'a1', selectedChildId: 'a2' }),
      assistantMsg('a2', '库里已有的回复', { parentId: 'u2', selectedChildId: null }),
    ],
  }
  await repository.saveSession(newerInDb)

  const { ports, seenContexts } = makeSqliteChatPorts(repository, { replyText: '换到教室后排' })
  const persistedSnapshots = []
  const result = await sendRound(ports, {
    session: staleSnapshot,
    text: '(抬头) 换到哪',
    files: [],
    onQuestionPersisted: (persisted) => persistedSnapshots.push(persisted.session),
  })

  assert.equal(result.ok, true)
  assert.equal(seenContexts.length, 1, '首次保存被拒时不发模型请求，权威重载后仅发 1 次')
  assert.equal(seenContexts[0].history.length, 4, '重算后的上下文必须包含库里已有的 4 条消息')
  assert.equal(persistedSnapshots.length, 1)
  assert.equal(persistedSnapshots[0].messages.length, 6)

  const stored = await repository.loadSession('branch-high-school')
  assert.equal(stored.messages.length, 6)
  assert.equal(stored.messages[2].id, 'u2', '库内已有消息不得被旧快照覆盖丢失')
  assert.equal(stored.messages[3].id, 'a2')
  assert.equal(stored.messages[4].content, '(抬头) 换到哪')
  assert.equal(stored.messages[5].blocks[0].text, '换到教室后排')
})

test('regenerateRound / editRound / continueRound 在旧快照过期或首存漂移时自动自愈', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const repository = createSqliteSessionRepository(driver)

  const staleSnapshot = {
    id: 'sess-ops',
    title: '操作漂移测试',
    rootMessageId: 'u1',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      userMsg('u1', '原问题1', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '原回答1', { parentId: 'u1', selectedChildId: null }),
    ],
  }
  const dbSnapshot = {
    ...staleSnapshot,
    updatedAt: 2,
    messages: [
      userMsg('u1', '原问题1', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '原回答1', { parentId: 'u1', selectedChildId: 'u2' }),
      userMsg('u2', '新增问题2', { parentId: 'a1', selectedChildId: 'a2' }),
      assistantMsg('a2', '截断的一半', { parentId: 'u2', selectedChildId: null, status: 'stopped' }),
    ],
  }
  await repository.saveSession(dbSnapshot)

  // 1) continueRound：旧快照根本没有 a2，计划阶段回退读库并成功续写
  const contHarness = makeSqliteChatPorts(repository, {
    replyText: '补全后半段',
    canContinue: (reply) => reply.status === 'stopped',
  })
  const contResult = await continueRound(contHarness.ports, {
    sessionId: 'sess-ops',
    session: staleSnapshot,
    messageId: 'a2',
  })
  assert.equal(contResult.ok, true)
  assert.equal(contResult.value.reply.blocks.map((b) => b.text).join(''), '截断的一半补全后半段')

  // 2) regenerateRound：旧快照里有 a1，进入首存时撞漂移 → 权威重载后保留 u2/a2 并为 u1 新增版本
  const regenHarness = makeSqliteChatPorts(repository, { replyText: '重新生成的回答1' })
  const regenResult = await regenerateRound(regenHarness.ports, {
    sessionId: 'sess-ops',
    session: staleSnapshot,
    messageId: 'a1',
  })
  assert.equal(regenResult.ok, true)
  const afterRegen = await repository.loadSession('sess-ops')
  assert.equal(afterRegen.messages.length, 5, '保留原有 4 条并新增 1 条重试回答')
  assert.equal(afterRegen.messages.some((m) => m.id === 'u2'), true)
  assert.equal(afterRegen.messages.at(-1).blocks[0].text, '重新生成的回答1')

  // 3) editRound：旧快照仍只有 2 条，编辑 u1 撞漂移 → 权威重载后成功新增同父版本且不丢库内旧分支
  const editHarness = makeSqliteChatPorts(repository, { replyText: '修改后的回答' })
  const editResult = await editRound(editHarness.ports, {
    sessionId: 'sess-ops',
    session: staleSnapshot,
    messageId: 'u1',
    content: '改写后的问题1',
  })
  assert.equal(editResult.ok, true)
  const afterEdit = await repository.loadSession('sess-ops')
  assert.equal(afterEdit.messages.length, 7)
  assert.equal(afterEdit.messages.some((m) => m.id === 'u2'), true)
  assert.equal(afterEdit.messages.at(-2).content, '改写后的问题1')
  assert.equal(afterEdit.messages.at(-1).blocks[0].text, '修改后的回答')
})

test('ChatScreenCore 遇到拒绝或首存超时后自动对齐存储快照，避免陈旧快照卡死', async () => {
  const staleSession = {
    id: 's1',
    title: '分支会话',
    rootMessageId: 'u1',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      userMsg('u1', '第一句', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '第一答', { parentId: 'u1', selectedChildId: null }),
    ],
  }
  const latestSession = {
    ...staleSession,
    updatedAt: 2,
    messages: [
      userMsg('u1', '第一句', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '第一答', { parentId: 'u1', selectedChildId: 'u2' }),
      userMsg('u2', '最新已落盘提问', { parentId: 'a1', selectedChildId: 'a2' }),
      assistantMsg('a2', '最新已落盘回答', { parentId: 'u2', selectedChildId: null }),
    ],
  }

  let dbSession = staleSession
  let loadCalls = 0
  let seq = 0
  let nextSendResult = { ok: false, code: 'chat-initial-save-timeout', message: '首次保存超时', retryable: true }
  const core = createChatScreenCore({
    sessionId: 's1',
    clock: { now: () => 1000 + ++seq },
    ids: { next: () => `ui-${++seq}` },
    checkpoints: { recoverInterruptedCheckpoints: async () => [] },
    useCases: {
      load: async () => {
        loadCalls += 1
        return { ok: true, session: dbSession }
      },
      send: async () => nextSendResult,
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: false, code: 'chat-round-not-allowed', message: '不是可重新生成的回答', retryable: false }),
      edit: async () => ({ ok: true, session: latestSession, replyId: 'a2', text: 'ok', status: 'done' }),
    },
  })

  await core.boot()
  await flush()
  assert.equal(loadCalls, 1)
  assert.equal(core.getSnapshot().messages.length, 2)

  // 场景 1：数据库已经落盘最新 4 条，但前端还拿着 2 条旧快照；发送触发首存超时 → 自动重载对齐到 4 条
  dbSession = latestSession
  core.actions.draftChange('再发一句')
  core.actions.submit()
  await flush()

  assert.equal(loadCalls, 2, '首存超时后必须自动从存储重载对齐')
  assert.equal(core.getSnapshot().messages.length, 4, '列表应立即对齐到库里最新的 4 条消息')
  assert.equal(core.getSnapshot().error?.code, 'chat-initial-save-timeout', '错误提示仍对用户可见')
  assert.equal(core.getSnapshot().composer.draft, '再发一句', '用户输入草稿应保留')

  // 场景 2：库里又新增一条 u3/a3，重新生成被拒 chat-round-not-allowed → 自动对齐到 6 条
  const evenNewer = {
    ...latestSession,
    updatedAt: 3,
    messages: [
      ...latestSession.messages.slice(0, -1),
      assistantMsg('a2', '最新已落盘回答', { parentId: 'u2', selectedChildId: 'u3' }),
      userMsg('u3', '第三句', { parentId: 'a2', selectedChildId: 'a3' }),
      assistantMsg('a3', '第三答', { parentId: 'u3', selectedChildId: null }),
    ],
  }
  dbSession = evenNewer
  core.actions.retry('a2')
  await flush()

  assert.equal(loadCalls, 3)
  assert.equal(core.getSnapshot().messages.length, 6)
  assert.equal(core.getSnapshot().error?.code, 'chat-round-not-allowed')
  core.dispose()
})

test('recoverInterruptedReplies 写盘后仅同步更新已命中的 chatSessionCache 条目', async () => {
  const scope = {}
  const cachedInterrupted = {
    id: 's-cached',
    title: '缓存中的会话',
    rootMessageId: 'u1',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      userMsg('u1', '问', { parentId: null, selectedChildId: 'a1' }),
      assistantMsg('a1', '半截回答', { parentId: 'u1', selectedChildId: null, status: 'streaming' }),
    ],
  }
  const uncachedInterrupted = {
    id: 's-uncached',
    title: '未缓存的会话',
    rootMessageId: 'u2',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      userMsg('u2', '问2', { parentId: null, selectedChildId: 'a2' }),
      assistantMsg('a2', '半截2', { parentId: 'u2', selectedChildId: null, status: 'pending' }),
    ],
  }
  setCachedSession(scope, cachedInterrupted)

  const db = new Map([
    ['s-cached', cachedInterrupted],
    ['s-uncached', uncachedInterrupted],
  ])
  const recovered = await recoverInterruptedReplies({
    store: {
      loadSessionSummaries: async () => [...db.values()],
      loadSession: async (id) => db.get(id),
      saveSession: async (session) => {
        db.set(session.id, session)
      },
    },
    onSessionRecovered: (session) => updateCachedSessionIfPresent(scope, session),
    now: () => 5000,
  })

  assert.equal(recovered.length, 2)
  assert.equal(getCachedSession(scope, 's-cached')?.messages[1]?.status, 'stopped')
  assert.equal(getCachedSession(scope, 's-uncached'), undefined, '未缓存会话不应被无故塞进 LRU')
})
