// [layer: unit | session-switch continuity during streaming/regenerate + large session P0/P1 optimizations]
import assert from 'node:assert/strict'
import { setImmediate as yieldImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createRoot, markDirty, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-dev-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    zustand: inlineModule(
      'export const create = (fn) => { const subs = new Set(); let s; const set = (p) => { s = typeof p === "function" ? { ...s, ...p(s) } : { ...s, ...p }; for (const cb of subs) cb(s); }; const get = () => s; s = typeof fn === "function" ? fn(set, get) : {}; return Object.assign(() => s, { getState: get, setState: set, subscribe: (cb) => { subs.add(cb); return () => subs.delete(cb); } }); };',
    ),
    'react-native': inlineModule(
      'export const View = "View"; export const Text = "Text"; export const ActivityIndicator = "ActivityIndicator"; export const Platform = { OS: "android", select: (m) => m.android ?? m.default }; export const StyleSheet = { create: (styles) => styles }; export const AppState = { addEventListener: () => ({ remove: () => {} }) };',
    ),
    '@jingluo/ui-native': inlineModule(
      'const tok = new Proxy({ color: {}, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { sm: 4, md: 8, lg: 12 }, layout: {} }, { get: (t, k) => (k in t ? t[k] : new Proxy({}, { get: () => 8 })) }); export const useTokens = () => tok; export const pickTokens = () => tok; export const themeStore = { getState: () => ({}), subscribe: () => () => {} }; export const Icon = "Icon";',
    ),
  },
})

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createExpoSqliteDriver, SQLITE_DRIVER_USER_VERSION } = await loadTsModule('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
const { applyStagedToTarget } = await loadTsModule('packages/infrastructure/src/migration/bridge/targetApply.ts')
const { createSqliteStaging } = await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteStaging.ts')
const { createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { chatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')
const { sendRound, regenerateRound, editRound, continueRound } = await loadTsModule('src/features/chat/index.ts')
const { canContinueReply } = await loadTsModule('src/services/chat/index.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { createChatScreenPorts } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const {
  getCachedSession,
  getCachedSummaries,
  setCachedSummaries,
  setCachedSession,
  subscribeCachedSummaries,
  prefetchCachedSessions,
  MAX_CACHED_TOTAL_MESSAGES,
  MAX_PREFETCH_SESSION_MESSAGES,
} = await loadTsModule('apps/mobile/src/presentation/chat/chatSessionCache.ts')
const {
  createWorkbenchSelector,
  createWorkbenchState,
  reduceWorkbench,
  toMessageItems,
  visibleAssistantMapOf,
} = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { compileMessageBlocks } = await loadTsModule('apps/mobile/src/presentation/chat/whalefall/compileMessageBlocks.js')

const waitUntil = async (predicate, maxTicks = 500) => {
  for (let i = 0; i < maxTicks; i += 1) {
    if (await predicate()) return
    await yieldImmediate()
  }
}

const createTestChatHarness = async ({ generateTitle } = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1_000 })
  const store = createSqliteSessionRepository(driver, { now: () => 1_000 })
  const registry = createChatRoundRegistry()
  let nowMs = 10_000
  let seq = 0
  const clock = { now: () => (nowMs += 10) }
  const ids = { next: () => `id-${++seq}` }

  const pendingGates = []
  const transport = {
    stream(request, cancel) {
      return {
        async *[Symbol.asyncIterator]() {
          const gate = {}
          gate.promise = new Promise((resolve) => { gate.resolve = resolve })
          gate.request = request
          gate.cancel = cancel
          pendingGates.push(gate)

          const scope =
            request.streamRoundId && request.context.sessionId
              ? { roundId: request.streamRoundId, sessionId: request.context.sessionId }
              : undefined

          yield { type: 'message_start', message: { id: request.context.replyId } }
          yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }

          const chunks = await gate.promise
          for (const text of chunks) {
            if (cancel.cancelled) return
            chatStreamBus.emit(text, 'delta', scope)
            yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
          }
          yield { type: 'content_block_stop', index: 0 }
          yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } }
          yield { type: 'message_stop' }
        },
      }
    },
  }

  const chatPorts = {
    store,
    registry,
    transport,
    newCancellation: () => {
      let cancelled = false
      const listeners = []
      return {
        get cancelled() { return cancelled },
        onCancel(cb) {
          if (cancelled) { cb(); return () => {} }
          listeners.push(cb)
          return () => {}
        },
        cancel() {
          if (cancelled) return
          cancelled = true
          for (const cb of listeners.splice(0)) cb()
        },
      }
    },
    plan: {
      clock,
      ids,
      settings: { read: () => ({ thinking: false, search: false }) },
      model: { current: () => 'deepseek-chat' },
    },
    canContinue: canContinueReply,
  }

  const filesMap = new Map()
  const files = {
    readText: async (p) => filesMap.get(p) ?? null,
    writeText: async (p, v) => { filesMap.set(p, v) },
    deleteFile: async (p) => { filesMap.delete(p) },
  }

  const container = {
    platform: 'android',
    ports: {
      clock,
      ids,
      files,
      generateSessionTitle: generateTitle ?? null,
      adapters: {
        lifecycle: {
          capability: () => ({ status: 'supported' }),
          subscribe: () => () => {},
        },
      },
      features: {
        sessions: { store },
        chat: { registry },
        models: {
          selection: { read: async () => ({ sourceId: 'custom', model: 'deepseek-chat', baseUrl: 'https://api.example.com' }) },
          catalog: { get: async () => ({ locked: false, protocol: 'openai', defaults: { baseUrl: 'https://api.example.com', model: 'deepseek-chat' } }) },
          credentials: { read: async () => 'sk-test-key' },
        },
        attachments: {
          port: {
            readMeta: async () => undefined,
            readOriginal: async () => undefined,
            writeMeta: async () => {},
            writeOriginal: async () => {},
          },
        },
      },
    },
    features: {
      accounts: {
        service: { getSnapshot: () => ({ identity: { userId: 'u1' } }) },
        sessionProvider: { getModelApiKey: async () => 'sk-test-key' },
      },
      attachments: {
        resolve: async () => ({ ok: false, error: { code: 'not-found', message: 'missing' } }),
      },
      models: {
        current: async () => null,
        capabilities: async () => ({ capabilities: {} }),
      },
      sessions: {
        open: async (id) => {
          const s = await store.loadSession(id)
          return s ? { ok: true, value: s } : { ok: false, error: { code: 'session-not-found', message: 'missing' } }
        },
        rename: async (id, title) => {
          await store.renameSession(id, title)
          return { ok: true, value: undefined }
        },
      },
      messages: {
        selectVersion: () => ({ ok: false, error: { code: 'not-used', message: '' } }),
      },
      chat: {
        send: (input) => sendRound(chatPorts, input),
        regenerate: (input) => regenerateRound(chatPorts, input),
        edit: (input) => editRound(chatPorts, input),
        continue: (input) => continueRound(chatPorts, input),
        stop: async (sessionId) => ({ ok: registry.abort(sessionId), message: null }),
      },
    },
  }

  return { driver, store, registry, container, pendingGates }
}

test('1. 新对话流式刷新期间切换到别的对话：首次落盘即同步侧边栏列表不消失，且后台完成后自动补齐会话标题', async (t) => {
  let titleCalls = 0
  const { driver, store, container, pendingGates } = await createTestChatHarness({
    generateTitle: async (prompt) => {
      titleCalls += 1
      return `角色设定：${prompt.slice(0, 6)}`
    },
  })
  t.after(() => driver.close())

  // 预置一条既有会话 B，并初始化抽屉摘要缓存（模拟常驻侧边栏或已打开过的抽屉）
  await store.saveSession({
    id: 'session-b',
    title: '既有对话 B',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'ub-1',
    messages: [
      { id: 'ub-1', role: 'user', content: '你好', files: [], parentId: null, selectedChildId: 'ab-1', createdAt: 1_000 },
      { id: 'ab-1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '世界' }], parentId: 'ub-1', createdAt: 1_010 },
    ],
  })
  const initialSummaries = await store.loadSessionSummaries()
  setCachedSummaries(container, initialSummaries)

  const summarySnapshots = []
  let resolveAutoTitled
  const autoTitledPromise = new Promise((resolve) => { resolveAutoTitled = resolve })
  const unsubSummaries = subscribeCachedSummaries(container, (list) => {
    summarySnapshots.push(list)
    if (list.some((item) => item.title === '角色设定：周京尧角色扮')) {
      resolveAutoTitled()
    }
  })
  t.after(unsubSummaries)

  // 用户在「新对话」(sessionId: null) 发送第一条消息
  const newChatPorts = createChatScreenPorts(container, { sessionId: null })
  const coreNew = createChatScreenCore({ ...newChatPorts, sendGuard: undefined })
  await coreNew.boot()

  coreNew.actions.draftChange('周京尧角色扮演群像开场')
  coreNew.actions.submit()

  // 等待首次落盘进入流式生成阶段
  await waitUntil(() => pendingGates.length > 0)
  assert.equal(pendingGates.length, 1, '新对话应已通过首次落盘并进入流式传输')

  const createdSessionId = newChatPorts.currentSessionId()
  assert.ok(createdSessionId && createdSessionId !== 'new', '流式尚未结束时 currentSessionId 必须已绑定新会话 ID')
  assert.equal(coreNew.getSnapshot().session?.id, createdSessionId, 'core.state.session 应在首次落盘瞬间同步新会话')
  assert.ok(
    getCachedSummaries(container)?.some((item) => item.id === createdSessionId),
    '新对话在流式期间必须已实时出现在侧边栏缓存摘要列表中，绝不消失',
  )
  assert.ok(
    chatStreamBus.getActiveRound?.(createdSessionId) !== undefined,
    '新对话首次落盘后必须立即注册到 chatStreamBus 在途轮次表',
  )

  // 用户在流式刷新中途点开「既有对话 B」：原页面 coreNew 卸载 dispose
  coreNew.dispose()
  const portsB = createChatScreenPorts(container, { sessionId: 'session-b' })
  const coreB = createChatScreenCore({ ...portsB, sendGuard: undefined })
  await coreB.boot()
  assert.equal(coreB.getSnapshot().session?.id, 'session-b')

  // 后台流式继续吐完正文并落定
  pendingGates[0].resolve(['好的，我们来把镜头拉远，', '写成完整群像。'])
  await autoTitledPromise

  const persistedNew = await store.loadSession(createdSessionId)
  assert.ok(persistedNew, '切走后原新对话必须在 SQLite 中完整保留')
  assert.equal(persistedNew.title, '角色设定：周京尧角色扮', '即使页面已切走，后台完成后仍应自动补齐新对话标题')
  assert.equal(titleCalls, 1)
  assert.equal(
    getCachedSummaries(container)?.find((item) => item.id === createdSessionId)?.title,
    '角色设定：周京尧角色扮',
    '侧边栏摘要缓存应实时收到后台自动标题更新',
  )
  assert.ok(summarySnapshots.length >= 2, '摘要订阅者应依次收到新会话插入与自动标题更新广播')
  coreB.dispose()
})

test('2. 已有对话点击刷新（regenerate）流式进行中切去别的对话再切回：卸载即时刷盘、拒绝旧缓存回滚并完整保留新分支', async (t) => {
  const { driver, store, container, pendingGates } = await createTestChatHarness()
  t.after(() => driver.close())

  // 构造一条已有失败回复的会话 A（模拟 <1/2> 或 <6/7> 失败状态点重新生成）
  const initialSessionA = {
    id: 'session-roleplay',
    title: '周京尧角色扮演设定',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'u-1',
    messages: [
      { id: 'u-1', role: 'user', content: '继续描写墙角危机', files: [], parentId: null, selectedChildId: 'a-err', createdAt: 1_000 },
      {
        id: 'a-err',
        role: 'assistant',
        status: 'error',
        error: { kind: 'network', message: '网络中断', retryable: true },
        blocks: [{ type: 'text', text: '旧的半截失败文本' }],
        parentId: 'u-1',
        createdAt: 1_500,
      },
    ],
  }
  await store.saveSession(initialSessionA)
  setCachedSession(container, initialSessionA)

  const portsA1 = createChatScreenPorts(container, {
    sessionId: 'session-roleplay',
    preloadedSession: { peek: () => getCachedSession(container, 'session-roleplay'), consume: () => {}, refreshOnBoot: true },
  })
  const coreA1 = createChatScreenCore({ ...portsA1, sendGuard: undefined })
  await coreA1.boot()

  // 点击刷新（重新生成 a-err）
  coreA1.actions.retry('a-err')
  await waitUntil(() => pendingGates.length > 0)
  assert.equal(pendingGates.length, 1, '重新生成轮次应已进入流式阶段')

  // 确认首次落盘后 chatSessionCache 已被更新为包含第 2 条新分支的会话，而非停留在旧分支
  const cachedDuringRegen = getCachedSession(container, 'session-roleplay')
  assert.equal(cachedDuringRegen?.messages.length, 3, '重新生成首次落盘后缓存必须立即包含新回复分支')

  // 用户在刷新中途切去别的对话，触发 coreA1.dispose()，然后再切回会话 A
  let flushCountOnDispose = 0
  const origFlush = container.ports.features.chat.registry.flushCheckpoints
  container.ports.features.chat.registry.flushCheckpoints = async (sid) => {
    flushCountOnDispose += 1
    return origFlush?.(sid)
  }
  coreA1.dispose()
  assert.equal(flushCountOnDispose, 1, '刷新流式期间切换会话卸载必须立即触发检查点刷盘')

  // 切回会话 A：即便外层传入了旧 preloadedSession，在途流式守卫也必须拒绝滞后快照并重挂实时流
  const portsA2 = createChatScreenPorts(container, {
    sessionId: 'session-roleplay',
    preloadedSession: { peek: () => initialSessionA, consume: () => {}, refreshOnBoot: true },
  })
  assert.equal(portsA2.preloadedSession, undefined, '后台仍有流式轮次在飞时必须拒绝滞后的静态 preloadedSession')
  const coreA2 = createChatScreenCore({ ...portsA2, sendGuard: undefined })
  await coreA2.boot()
  assert.equal(coreA2.getSnapshot().streaming, true, '切回正在刷新的会话后必须自动恢复流式生成态与停止能力')

  // 后台流完成收尾
  pendingGates[0].resolve(['全新生成的群像正文：镜头拉回你所在的角落。'])
  await waitUntil(() => !coreA2.getSnapshot().streaming)

  const finalView = coreA2.getSnapshot()
  assert.equal(finalView.streaming, false)
  assert.equal(finalView.messages.at(-1)?.text, '全新生成的群像正文：镜头拉回你所在的角落。', '新刷新的分支正文必须完整展示，绝不退回旧失败消息')
  assert.equal(finalView.branches[0]?.index, 2)
  assert.equal(finalView.branches[0]?.total, 2)
  coreA2.dispose()
})

test('3. ExpoSqliteDriver 主连接遭遇跨连接写事务瞬时 SQLITE_BUSY 自动退避重试成功', async () => {
  let busyRemaining = 2
  const fakeDb = {
    async execAsync() {},
    async runAsync() {
      if (busyRemaining > 0) {
        busyRemaining -= 1
        throw new Error('Error code 5: SQLITE_BUSY: database is locked')
      }
      return { changes: 1, lastInsertRowId: 1 }
    },
    async getAllAsync(sql) {
      if (sql === 'PRAGMA user_version') return [{ user_version: SQLITE_DRIVER_USER_VERSION }]
      if (sql === 'PRAGMA journal_mode') return [{ journal_mode: 'wal' }]
      if (sql === 'PRAGMA foreign_keys') return [{ foreign_keys: 1 }]
      if (busyRemaining > 0) {
        busyRemaining -= 1
        throw new Error('database table is locked (SQLITE_LOCKED)')
      }
      return [{ id: 's-1', title: '不因瞬时写锁丢失' }]
    },
    async withExclusiveTransactionAsync(task) {
      await task(fakeDb)
    },
    async closeAsync() {},
  }

  const driver = await createExpoSqliteDriver({
    databaseName: 'busy-retry.db',
    openDatabase: async () => fakeDb,
  })
  const stmt = await driver.prepare('SELECT id, title FROM sessions')
  const rows = await stmt.all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.id, 's-1')
  assert.equal(busyRemaining, 0)
  await driver.close()
})

test('4. P0 存储与缓存守卫：targetApply 写入尾指针、合法大型分享会话秒开首屏分页、大会话预热防 OOM', async (t) => {
  const driver = createMemorySqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: () => 1_000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1_000 })

  // 4A. targetApply 写入会话必须打上 __activeHistoryTipV1，避免首次打开全表扫
  const migratedMsgs = []
  for (let i = 0; i < 60; i += 1) {
    const uid = `u-${i}`
    const aid = `a-${i}`
    migratedMsgs.push({
      id: uid,
      role: 'user',
      content: `提问 ${i}`,
      files: [],
      parentId: i === 0 ? null : `a-${i - 1}`,
      selectedChildId: aid,
      createdAt: 1_000 + i * 2,
    })
    migratedMsgs.push({
      id: aid,
      role: 'assistant',
      status: 'done',
      blocks: [{ type: 'text', text: `回答 ${i}` }],
      parentId: uid,
      ...(i < 59 ? { selectedChildId: `u-${i + 1}` } : {}),
      createdAt: 1_001 + i * 2,
    })
  }
  const staging = await createSqliteStaging(driver)
  await staging.transaction(async (tx) => {
    await tx.putRows('sessions', [
      {
        id: 'migrated-big',
        title: '迁移长会话',
        createdAt: 1_000,
        updatedAt: 2_000,
        rootMessageId: 'u-0',
        messages: migratedMsgs,
      },
    ])
  })
  await applyStagedToTarget({
    driver,
    staging,
    checksum: { sha256: async () => '0'.repeat(64) },
    now: () => 1_000,
  })
  const rawSessionRow = await (await driver.prepare('SELECT payload FROM sessions WHERE id = ?')).get(['migrated-big'])
  assert.equal(JSON.parse(rawSessionRow.payload).__activeHistoryTipV1, 'a-59', 'targetApply 必须写入 __activeHistoryTipV1 尾指针')
  const firstPage = await repo.loadRecentHistoryPage('migrated-big', 40)
  assert.equal(firstPage?.messages.length, 40)
  assert.equal(firstPage?.messages.at(-1)?.id, 'a-59')

  // 4B. 合法根尾链路的 deepseek-share-* 支持首屏分页；旧 #281 坏根无尾指针记录仍回退 undefined
  await repo.saveSession({
    id: 'deepseek-share-valid_large',
    title: '大型合法分享会话',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'u-0',
    messages: migratedMsgs,
  })
  const sharePage = await repo.loadRecentHistoryPage('deepseek-share-valid_large', 40)
  assert.equal(sharePage?.messages.length, 40, '具备合法尾指针的分享会话应直接走首屏 40 条快速分页')

  await repo.saveSession({
    id: 'deepseek-share-legacy_bad_root',
    title: '历史坏根分享会话',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'a-1', // parentId 为 u-1 而非 null，projectHistoryTip 不写尾指针
    messages: migratedMsgs.slice(0, 6),
  })
  const legacySharePage = await repo.loadRecentHistoryPage('deepseek-share-legacy_bad_root', 40)
  assert.equal(legacySharePage, undefined, '无合法尾指针的旧 #281 分享会话必须返回 undefined 交由领域层修复根')

  // 4C. chatSessionCache 大会话后台预热跳过常驻 + 累计消息预算自动淘汰
  const cacheScope = {}
  const makeDummySession = (id, count) => ({
    id,
    title: id,
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'm0',
    messages: Array.from({ length: count }, (_, idx) => ({
      id: `m${idx}`,
      role: 'user',
      content: 'x',
      files: [],
      parentId: idx === 0 ? null : `m${idx - 1}`,
      createdAt: idx,
    })),
  })
  const huge = makeDummySession('huge-prefetch', MAX_PREFETCH_SESSION_MESSAGES + 300)
  const small = makeDummySession('small-prefetch', 20)
  await prefetchCachedSessions(cacheScope, ['huge-prefetch', 'small-prefetch'], async (id) =>
    id === 'huge-prefetch' ? huge : small,
  )
  assert.equal(getCachedSession(cacheScope, 'huge-prefetch'), undefined, '后台预热不得把超阈值巨型会话常驻进内存缓存')
  assert.equal(getCachedSession(cacheScope, 'small-prefetch')?.id, 'small-prefetch', '普通体量会话正常预热缓存')

  setCachedSession(cacheScope, makeDummySession('big-1', 2_500))
  setCachedSession(cacheScope, makeDummySession('big-2', 2_500))
  assert.ok(2_500 + 2_500 > MAX_CACHED_TOTAL_MESSAGES)
  assert.equal(getCachedSession(cacheScope, 'big-1'), undefined, '累计消息超 MAX_CACHED_TOTAL_MESSAGES 时应自动淘汰较早的大会话')
  assert.equal(getCachedSession(cacheScope, 'big-2')?.id, 'big-2', '当前刚打开的活跃大会话保留在缓存中')
})

test('5. P0 + P1 渲染与分页提速：单遍 WeakMap 树投影、useChatHistoryWindow 同帧防重入步进锁与 compileMessageBlocks 静态 LRU', async () => {
  // 5A. 构造 2,000 条消息会话验证 WeakMap 单遍投影复用
  const msgs = []
  for (let i = 0; i < 1_000; i += 1) {
    const uid = `u-${i}`
    const aid = `a-${i}`
    msgs.push({
      id: uid,
      role: 'user',
      content: `问题 ${i}`,
      files: [],
      parentId: i === 0 ? null : `a-${i - 1}`,
      selectedChildId: aid,
      createdAt: i * 2,
    })
    msgs.push({
      id: aid,
      role: 'assistant',
      status: 'done',
      blocks: [{ type: 'text', text: `回答正文 ${i}` }],
      parentId: uid,
      ...(i < 999 ? { selectedChildId: `u-${i + 1}` } : {}),
      createdAt: i * 2 + 1,
    })
  }
  const session = {
    id: 'perf-2000',
    title: '2000条压测',
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'u-0',
    messages: msgs,
  }
  const items1 = toMessageItems(session)
  const items2 = toMessageItems(session)
  assert.equal(items1, items2, '同一不可变 Session 实例重复调用 toMessageItems 必须 O(1) 命中同一缓存数组引用')
  const asstMap = visibleAssistantMapOf(session)
  assert.equal(asstMap.size, 1_000)
  assert.equal(visibleAssistantMapOf(session), asstMap, 'visibleAssistantMapOf 必须复用同一投影 Map')

  const selector = createWorkbenchSelector({ ready: true, reason: null })
  const st = reduceWorkbench(createWorkbenchState(), { type: 'snapshotLoaded', session })
  const view = selector(st, false)
  assert.equal(view.messages.length, 2_000)

  // 5B. compileMessageBlocks 静态消息 LRU 命中与文本变化失效
  const md = '## 标题\n\n这是一段包含 `inline code` 与多段叙述的静态回复。\n\n```ts\nconst x = 42;\n```'
  const c1 = compileMessageBlocks('msg-lru-1', md, { streaming: false, revision: md.length })
  const c2 = compileMessageBlocks('msg-lru-1', md, { streaming: false, revision: md.length })
  assert.equal(c1, c2, '静态消息二次编译必须直接返回 LRU 缓存对象引用')
  const c3 = compileMessageBlocks('msg-lru-1', md + '\n补充', { streaming: false, revision: md.length })
  assert.notEqual(c1, c3, '正文内容变化时即使 revision 相同也必须重编译而不误命中旧缓存')

  // 5C. useChatHistoryWindow 同帧连续触发 loadOlderHistory 只步进 1 页（40 条），提交后可正常步进下一页
  const { useChatHistoryWindow } = await loadTsModule('apps/mobile/src/presentation/chat/useChatHistoryWindow.ts')
  let windowApi
  const root = createRoot(() => {
    windowApi = useChatHistoryWindow(view.messages, 'perf-2000', undefined, true)
    return null
  })
  await settle(root)
  assert.equal(windowApi.visibleMessages.length, 40)

  // 模拟同一滑动帧内 onStartReached 与多次 onScroll 同时调用 loadOlderHistory
  windowApi.loadOlderHistory()
  windowApi.loadOlderHistory()
  windowApi.loadOlderHistory()
  markDirty(root)
  await settle(root)
  assert.equal(windowApi.visibleMessages.length, 80, '同次提交前连续多次触发 loadOlderHistory 只能推进 1 页 40 条')

  // 下一帧再次上滑应正常推进到 120 条
  windowApi.loadOlderHistory()
  markDirty(root)
  await settle(root)
  assert.equal(windowApi.visibleMessages.length, 120, '渲染提交落地后再次上滑应正常推进下一页')
  unmount(root)
})
