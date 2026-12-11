// [layer: unit | Node, no native host or storage]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { createRoot, settle, textOf, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-dev-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    zustand: inlineModule(
      'export const create = (fn) => { let s; const set = (p) => { s = typeof p === "function" ? { ...s, ...p(s) } : { ...s, ...p }; }; const get = () => s; s = typeof fn === "function" ? fn(set, get) : {}; return Object.assign(() => s, { getState: get, setState: set, subscribe: () => () => {} }); };',
    ),
    'react-native': inlineModule(
      'export const View = "View"; export const Text = "Text"; export const ActivityIndicator = "ActivityIndicator"; export const Platform = { OS: "android", select: (m) => m.android ?? m.default }; export const StyleSheet = { create: (styles) => styles };',
    ),
    '@jingluo/ui-native': inlineModule(
      'const tok = new Proxy({ color: {}, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { sm: 4, md: 8, lg: 12 }, layout: {} }, { get: (t, k) => (k in t ? t[k] : new Proxy({}, { get: () => 8 })) }); export const useTokens = () => tok; export const pickTokens = () => tok; export const themeStore = { getState: () => ({}), subscribe: () => () => {} };',
    ),
    './chatScreenLabels.js': inlineModule('export const useWorkbenchI18n = () => ({ drawer: {} })'),
    '../../shell/adapters/autoTitleDeps.js': inlineModule('export const isUntouchedSessionTitle = () => false'),
  },
})

const cache = await loadTsModule('apps/mobile/src/presentation/chat/chatSessionCache.ts')
const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { SESSION_LOADING_DELAY_MS, SessionLoadingIndicator } = await loadTsModule(
  'apps/mobile/src/presentation/chat/SessionLoadingIndicator.tsx',
)
const { useInitialBottomReady, useSessionListResetKey } = await loadTsModule(
  'apps/mobile/src/presentation/chat/useInitialBottomReady.ts',
)

const makeSession = (id, title, updatedAt = 2_000, text = 'hello') => ({
  id,
  title,
  createdAt: 1_000,
  updatedAt,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', 'question', null, 'a1'),
    reply('a1', text, 'u1'),
  ],
})

test('chatSessionCache enforces scope isolation, LRU cap 12, metadata patch and eviction', () => {
  const scopeA = {}
  const scopeB = {}

  for (let i = 1; i <= 12; i += 1) {
    cache.setCachedSession(scopeA, makeSession(`s${i}`, `Session ${i}`))
  }
  assert.equal(cache.getCachedSession(scopeB, 's1'), undefined)
  // 命中 s1 提升 LRU 顺序，新增 s13 时应淘汰最久未用的 s2 而保留 s1
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Session 1')
  cache.setCachedSession(scopeA, makeSession('s13', 'Session 13'))
  assert.equal(cache.getCachedSession(scopeA, 's2'), undefined)
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Session 1')

  cache.patchCachedSessionMeta(scopeA, 's1', { title: 'Renamed 1', hasPinnedAt: true, pinnedAt: 999 })
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Renamed 1')
  assert.equal(cache.getCachedSessionSummary(scopeA, 's1')?.pinnedAt, 999)

  cache.setCachedSummaries(scopeA, [{ id: 's1', title: 'Renamed 1', createdAt: 1000, updatedAt: 2000 }])
  assert.equal(cache.getCachedSummaries(scopeA)?.length, 1)
  cache.evictCachedSession(scopeA, 's1')
  assert.equal(cache.getCachedSession(scopeA, 's1'), undefined)
  assert.equal(cache.getCachedSummaries(scopeA)?.length, 0)
})

test('useChatDrawerSessions hydrates cached summaries immediately across remount when cacheScope is shared', async (t) => {
  const containerScope = {}
  const initialSummaries = [
    { id: 's1', title: 'First Chat', createdAt: 1_000, updatedAt: 2_000 },
  ]
  const refreshedSummaries = [
    { id: 's1', title: 'First Chat', createdAt: 1_000, updatedAt: 2_000 },
    { id: 's2', title: 'Second Chat', createdAt: 1_500, updatedAt: 3_000 },
  ]
  let loadCount = 0
  let releaseSecondLoad
  const ports = {
    listSummaries: () => {
      loadCount += 1
      if (loadCount === 1) return Promise.resolve(initialSummaries)
      return new Promise((resolve) => {
        releaseSecondLoad = () => resolve(refreshedSummaries)
      })
    },
  }

  let firstDrawer
  const root1 = createRoot(() => {
    firstDrawer = useChatDrawerSessions({
      ports,
      cacheScope: containerScope,
      drawerOpen: true,
      viewedSessionId: 's1',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root1))
  await settle(root1)
  assert.equal(firstDrawer.allSessionIds.length, 1)
  unmount(root1)

  // 模拟切会话路由重挂载：后台 listSummaries 尚未 resolve 时，首轮渲染即可同步读出缓存会话
  let secondDrawer
  const root2 = createRoot(() => {
    secondDrawer = useChatDrawerSessions({
      ports,
      cacheScope: containerScope,
      drawerOpen: true,
      viewedSessionId: 's2',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root2))
  await settle(root2)
  assert.deepEqual(secondDrawer.allSessionIds, ['s1'])
  assert.equal(secondDrawer.groups.length, 1)

  // 后台静默刷新完成后无缝更新到最新列表
  releaseSecondLoad()
  await settle(root2)
  assert.deepEqual(secondDrawer.allSessionIds, ['s1', 's2'])

  // 负例：未传 cacheScope 时，不同 ports 实例之间不共享缓存
  let isolatedDrawer
  const isolatedRoot = createRoot(() => {
    isolatedDrawer = useChatDrawerSessions({
      ports: { listSummaries: async () => [] },
      drawerOpen: false,
      viewedSessionId: null,
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(isolatedRoot))
  await settle(isolatedRoot)
  assert.deepEqual(isolatedDrawer.allSessionIds, [])
  assert.equal(isolatedDrawer.groups.length, 0)
})

test('chatScreenCore with refreshOnBoot preload renders immediately and settles silently when disk unchanged', async () => {
  const cached = makeSession('s-switch', 'Cached Title', 2_000, 'cached reply')
  let diskSession = cached
  let releaseLoad
  const core = createChatScreenCore({
    sessionId: 's-switch',
    preloadedSession: {
      peek: () => cached,
      consume: () => undefined,
      refreshOnBoot: true,
    },
    clock: { now: () => 5_000 },
    ids: { next: () => 'id-1' },
    useCases: {
      load: () => new Promise((resolve) => {
        releaseLoad = () => resolve({ ok: true, session: diskSession })
      }),
      send: async () => ({ ok: true, session: cached, round: {} }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: true, session: cached }),
      switchVersion: async () => ({ ok: true, session: cached }),
    },
  })

  // 首帧未等待 boot() 异步读盘时，标题与消息已立即可见且不会落回 session-missing
  const initialSnap = core.getSnapshot()
  assert.equal(initialSnap.session, cached)
  assert.notEqual(initialSnap.blockedReason, 'session-missing')
  assert.equal(initialSnap.title, 'Cached Title')
  assert.equal(initialSnap.messages.length, 2)

  let sessionChanges = 0
  let lastSession = initialSnap.session
  const unsub = core.subscribe(() => {
    const snap = core.getSnapshot()
    if (snap.session !== lastSession) {
      sessionChanges += 1
      lastSession = snap.session
    }
  })
  const booting = core.boot()
  releaseLoad()
  await booting
  // 磁盘数据与缓存一致时，不重灌 session 引用也不触发闪烁重排
  assert.equal(sessionChanges, 0)
  assert.equal(core.getSnapshot().session, cached)
  unsub()
  core.dispose()

  // 当磁盘有较新内容时，静默刷新并更新视图
  const updated = makeSession('s-switch', 'Updated Title', 3_000, 'newer reply')
  let releaseSecond
  const core2 = createChatScreenCore({
    sessionId: 's-switch',
    preloadedSession: {
      peek: () => cached,
      consume: () => undefined,
      refreshOnBoot: true,
    },
    clock: { now: () => 6_000 },
    ids: { next: () => 'id-2' },
    useCases: {
      load: () => new Promise((resolve) => {
        releaseSecond = () => resolve({ ok: true, session: updated })
      }),
      send: async () => ({ ok: true, session: updated, round: {} }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: true, session: updated }),
      switchVersion: async () => ({ ok: true, session: updated }),
    },
  })
  const booting2 = core2.boot()
  releaseSecond()
  await booting2
  assert.equal(core2.getSnapshot().title, 'Updated Title')
  assert.equal(core2.getSnapshot().session?.messages[1]?.blocks[0]?.text, 'newer reply')
  core2.dispose()
})

test('SessionLoadingIndicator delays 150ms before displaying spinner and ChatWorkbench keeps anti-flicker invariants', async (t) => {
  assert.equal(SESSION_LOADING_DELAY_MS, 150)

  // 默认 150ms 延迟内（首屏 settle ~数毫秒）不显示 loading 文案，避免本地快读白屏闪烁
  const fastRoot = createRoot(() => SessionLoadingIndicator({
    label: '正在加载会话…',
    errorTitle: '加载失败',
    hasError: false,
    textColor: '#111111',
    compact: true,
  }), {})
  t.after(() => unmount(fastRoot))
  await settle(fastRoot, { maxTicks: 2, idleTicks: 1 })
  assert.equal(textOf(fastRoot.tree), '')

  // 超过延迟阈值后正常显示 loading 提示
  const slowRoot = createRoot(() => SessionLoadingIndicator({
    label: '正在加载会话…',
    errorTitle: '加载失败',
    hasError: false,
    textColor: '#111111',
    compact: true,
    delayMs: 25,
  }), {})
  t.after(() => unmount(slowRoot))
  await settle(slowRoot, { maxTicks: 2, idleTicks: 1 })
  assert.equal(textOf(slowRoot.tree), '')
  await new Promise((resolve) => setTimeout(resolve, 40))
  await settle(slowRoot, { maxTicks: 4, idleTicks: 2 })
  assert.equal(textOf(slowRoot.tree), '正在加载会话…')

  const workbenchSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')
  assert.match(workbenchSrc, /startRenderingFromBottom:\s*true/)
  assert.match(workbenchSrc, /initialScrollIndex=\{pinned && visibleMessages\.length > 0 \? visibleMessages\.length - 1 : undefined\}/)
  assert.match(workbenchSrc, /view\.historyPreview && visibleMessages\.length === 0 && view\.error === null/)
  assert.match(workbenchSrc, /case 'session-missing': return view\.error === null \? undefined : labels\.blockedSession/)
  assert.match(workbenchSrc, /listRef\.current\?\.getNativeScrollRef\(\)/)
  assert.match(workbenchSrc, /key=\{listKey\}/)
  assert.doesNotMatch(workbenchSrc, /useState\s*\(/)

  const indexSrc = readFileSync(new URL('../../apps/mobile/app/index.tsx', import.meta.url), 'utf8')
  assert.match(indexSrc, /cacheScope:\s*runtime\.container/)
  assert.match(indexSrc, /getCachedSessionSummary\(runtime\.container, headerSessionId\)/)
  assert.match(indexSrc, /marginRight:\s*screenInsets\.right,\s*\},\s*drawer\.chatStyle\]/)
  assert.doesNotMatch(indexSrc, /chatSurfaceReset/)
  assert.doesNotMatch(indexSrc, /router\.replace\(`\/\?sessionId=/)
})

test('prefetchCachedSession deduplicates inflight loads and prewarms cache scope cleanly', async () => {
  const scope = {}
  let calls = 0
  let release
  const loader = (id) => {
    calls += 1
    return new Promise((resolve) => {
      release = () => resolve(makeSession(id, `Loaded ${id}`))
    })
  }
  const p1 = cache.prefetchCachedSession(scope, 's-pre', loader)
  const p2 = cache.prefetchCachedSession(scope, 's-pre', loader)
  assert.equal(calls, 1)
  assert.equal(p1, p2)
  release()
  const resolved = await p1
  assert.equal(resolved?.title, 'Loaded s-pre')
  assert.equal(cache.getCachedSession(scope, 's-pre')?.title, 'Loaded s-pre')

  const warmCalls = []
  await cache.prefetchCachedSessions(
    scope,
    ['s-pre', 'new', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9'],
    async (id) => {
      warmCalls.push(id)
      return makeSession(id, id)
    },
    3,
  )
  assert.deepEqual(warmCalls, ['w1', 'w2', 'w3'])
})

test('useSessionListResetKey preserves new chat send adoption and resets FlashList on switches', async (t) => {
  let sessionId = null
  let count = 1
  let key
  const root = createRoot(() => {
    key = useSessionListResetKey(sessionId, count)
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)
  const initialNewKey = key

  // 首条发送期间：有消息的 'new' 领养落库后的真实 sessionId，不应重挂 FlashList
  sessionId = 'adopted-1'
  count = 2
  root.dirty = true
  await settle(root)
  assert.equal(key, initialNewKey)

  // 从已有会话切到另一个会话时，必须生成新 key 重置 RecyclerViewManager
  sessionId = 'other-2'
  count = 10
  root.dirty = true
  await settle(root)
  assert.notEqual(key, initialNewKey)
  const secondKey = key

  // 切回空新对话后再切去会话，也必须重置 key
  sessionId = null
  count = 0
  root.dirty = true
  await settle(root)
  assert.notEqual(key, secondKey)
  const emptyNewKey = key

  sessionId = 'other-3'
  count = 5
  root.dirty = true
  await settle(root)
  assert.notEqual(key, emptyNewKey)
})

test('useInitialBottomReady hides only until settled frame on multi-message pinned lists', async (t) => {
  let api
  let listKey = 's1:0'
  let count = 10
  const root = createRoot(() => {
    api = useInitialBottomReady(listKey, true, count)
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root, { maxTicks: 2, idleTicks: 1 })
  assert.equal(api.visible, false)

  api.notifyBottomSettled()
  await new Promise((resolve) => setTimeout(resolve, 25))
  await settle(root, { maxTicks: 4, idleTicks: 2 })
  assert.equal(api.visible, true)

  // 单条消息列表直接可见，无需隐藏等待
  listKey = 's2:1'
  count = 1
  root.dirty = true
  await settle(root, { maxTicks: 2, idleTicks: 1 })
  assert.equal(api.visible, true)
})
