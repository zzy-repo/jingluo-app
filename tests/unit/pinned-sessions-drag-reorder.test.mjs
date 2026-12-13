// [layer: unit | 依赖: node:sqlite + mini-react + TypeScript 转译 | 耗时: <3s]
//
// 侧边栏置顶会话自行拖拽排序（Pinned Sessions Drag Reorder）全链路与 120fps 零闪烁回归测试：
//   1. 真实 SQLite 持久化端到端：复现多卷长篇剧情置顶会话（修仙剧情续 1~6）在 SQLite `ORDER BY id ASC`
//      返回下的置顶排序、乐观无闪烁拖拽重排、落库成功后 0 次冗余 `listSummaries` 全表重查（杜绝二次闪绘）、
//      关闭重开 App 后顺序 100% 保持、后续新回复刷新 `updatedAt` 不打乱用户手调置顶顺序、以及新置顶自动置首；
//   2. 增量最小写库与无 `pinSession` 窄写口时的 `openSession` + `saveSession` 回退路径验证，以及写库失败自动回滚重查；
//   3. 拖拽位移边界钳制（不越出置顶分组）、半行高悬停槽位判定与兄弟行让位偏移纯函数验证；
//   4. 零掉帧 / 零闪烁 UI 线程不变量门禁：0 React `useState`、兄弟让位 `useAnimatedReaction` 与 `dragY` 词法隔离、
//      起拖扣除 `dragOriginY` 零跳变、平滑吸附 `finished` 静止后微任务同帧无损交接、非置顶行零动画挂载与双主题对称接线。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    '../../../../../src/features/sessions/index.js': moduleUrl('src/features/sessions/application/groupSessions.ts'),
    '../../../../../src/i18n/index.js': inlineModule('export const translateUntrusted = String'),
    '../../i18n/index.js': inlineModule('export const translate = String'),
    './chatScreenLabels.js': inlineModule(
      "export const useWorkbenchI18n = () => ({ appTitle: '鲸落', nav: { settings: '设置' }, drawer: { renameFailed: 'renameFailed', selectUnavailable: 'selectUnavailable' } })",
    ),
    '../../shell/adapters/autoTitleDeps.js': inlineModule('export const isUntouchedSessionTitle = () => false'),
  },
})

const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const {
  PINNED_GROUP_KEY,
  buildDrawerGroups,
  clampPinnedDragOffset,
  computePinnedHoverIndex,
  computePinnedSiblingShift,
  moveArrayItem,
  planPinnedSessionReorder,
} = await loadTsModule('apps/mobile/src/presentation/chat/chatDrawerViewModel.ts')
const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')

const waitForQueue = () => new Promise((resolve) => setTimeout(resolve, 25))

test('1. 真实 SQLite 全链路：6 条置顶剧情拖拽重排乐观即刻生效、落库零冗余全表重查、重启 App 持久保持且后续聊天刷新 updatedAt 不乱序', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(async () => {
    await driver.close()
  })
  await applySqliteSchema(driver)
  const repo = createSqliteSessionRepository(driver)

  const baseNow = 1_765_000_000_000
  // 复现用户截图中 6 条乱序置顶剧情（故意让 UUID 字典序与剧情卷号、置顶时间戳交错）
  const initialPinnedSpecs = [
    { id: 'uuid-c-ep5', title: '修仙剧情续5', pinnedAt: baseNow + 6000, updatedAt: baseNow + 1000 },
    { id: 'uuid-a-ep1', title: '修仙剧情续1', pinnedAt: baseNow + 5000, updatedAt: baseNow + 2000 },
    { id: 'uuid-f-ep3', title: '修仙剧情续3', pinnedAt: baseNow + 4000, updatedAt: baseNow + 3000 },
    { id: 'uuid-b-ep4', title: '修仙剧情续4', pinnedAt: baseNow + 3000, updatedAt: baseNow + 4000 },
    { id: 'uuid-e-ep6', title: '修仙剧情续6', pinnedAt: baseNow + 2000, updatedAt: baseNow + 5000 },
    { id: 'uuid-d-ep2', title: '修仙剧情续2', pinnedAt: baseNow + 1000, updatedAt: baseNow + 6000 },
  ]
  const unpinnedSpecs = [
    { id: 'uuid-g-normal-1', title: '世界观灵根设定', updatedAt: baseNow + 9000 },
    { id: 'uuid-h-normal-2', title: '宗门人物谱', updatedAt: baseNow + 8000 },
  ]

  for (const spec of [...initialPinnedSpecs, ...unpinnedSpecs]) {
    const session = {
      id: spec.id,
      title: spec.title,
      createdAt: baseNow,
      updatedAt: spec.updatedAt,
      ...(spec.pinnedAt === undefined ? {} : { pinnedAt: spec.pinnedAt }),
      rootMessageId: 'm1',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: spec.title,
          createdAt: baseNow,
          parentId: null,
          files: [],
        },
      ],
    }
    await repo.saveSession(session)
  }

  // 底层 SQLite loadSessionSummaries 按 `id ASC` 返回，验证 buildDrawerGroups 依然按 pinnedAt 倒序展示初始置顶顺序
  const rawFromDb = await repo.loadSessionSummaries()
  assert.deepEqual(
    rawFromDb.slice(0, 3).map((s) => s.id),
    ['uuid-a-ep1', 'uuid-b-ep4', 'uuid-c-ep5'],
    '底层 SQLite 摘要读口按 id ASC 返回',
  )
  const initialGroups = buildDrawerGroups(rawFromDb, baseNow + 10_000, String)
  assert.equal(initialGroups[0]?.key, PINNED_GROUP_KEY)
  assert.deepEqual(
    initialGroups[0]?.sessions.map((s) => s.title),
    ['修仙剧情续5', '修仙剧情续1', '修仙剧情续3', '修仙剧情续4', '修仙剧情续6', '修仙剧情续2'],
  )

  const pinCalls = []
  let listSummariesCount = 0
  const makePorts = () => ({
    listSummaries: async () => {
      listSummariesCount += 1
      return repo.loadSessionSummaries()
    },
    openSession: async (id) => (await repo.loadSession(id)) ?? null,
    saveSession: async (session) => repo.saveSession(session),
    pinSession: async (id, pinnedAt) => {
      pinCalls.push({ id, pinnedAt })
      await repo.pinSession(id, pinnedAt)
    },
    renameSession: async () => true,
    deleteSession: async () => true,
  })

  // 挂载第一轮 App 抽屉会话状态
  const ports1 = makePorts()
  let drawer1
  const root1 = createRoot(() => {
    drawer1 = useChatDrawerSessions({
      ports: ports1,
      drawerOpen: true,
      viewedSessionId: 'uuid-a-ep1',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  await settle(root1)

  assert.equal(listSummariesCount, 1, '首次打开抽屉仅查询 1 次 listSummaries')
  const normalRefBeforeDrag = drawer1.sessions.find((s) => s.id === 'uuid-g-normal-1')
  assert.ok(normalRefBeforeDrag)

  assert.deepEqual(
    drawer1.visibleGroups[0]?.sessions.map((s) => s.title),
    ['修仙剧情续5', '修仙剧情续1', '修仙剧情续3', '修仙剧情续4', '修仙剧情续6', '修仙剧情续2'],
  )

  // 第一次拖动：把「修仙剧情续1」拖到第 1 位
  const step1Order = [
    'uuid-a-ep1',
    'uuid-c-ep5',
    'uuid-f-ep3',
    'uuid-b-ep4',
    'uuid-e-ep6',
    'uuid-d-ep2',
  ]
  drawer1.reorderPinned(step1Order)
  await settle(root1)
  assert.equal(drawer1.visibleGroups[0]?.sessions[0]?.title, '修仙剧情续1')

  // 紧接着连续拖动整理成完整的 1 → 2 → 3 → 4 → 5 → 6 顺序
  const targetOrder = [
    'uuid-a-ep1', // 续1
    'uuid-d-ep2', // 续2
    'uuid-f-ep3', // 续3
    'uuid-b-ep4', // 续4
    'uuid-c-ep5', // 续5
    'uuid-e-ep6', // 续6
  ]
  drawer1.reorderPinned(targetOrder)
  await settle(root1)
  assert.deepEqual(
    drawer1.visibleGroups[0]?.sessions.map((s) => s.title),
    ['修仙剧情续1', '修仙剧情续2', '修仙剧情续3', '修仙剧情续4', '修仙剧情续5', '修仙剧情续6'],
  )

  await waitForQueue()
  await settle(root1)

  assert.equal(
    listSummariesCount,
    1,
    '置顶拖拽写库成功后严禁冗余调用 reload() 重查全表，杜绝松手落库后整表二次闪绘',
  )
  assert.equal(
    drawer1.sessions.find((s) => s.id === 'uuid-g-normal-1'),
    normalRefBeforeDrag,
    '非置顶普通会话的对象引用在置顶重排及落库全流程后必须保持严格全等（100% 命中 React.memo）',
  )
  unmount(root1)

  // 模拟完全关闭并冷启动重开 App（全新缓存作用域 + 重新从 SQLite 读取）
  const ports2 = makePorts()
  let drawer2
  const root2 = createRoot(() => {
    drawer2 = useChatDrawerSessions({
      ports: ports2,
      drawerOpen: true,
      viewedSessionId: 'uuid-a-ep1',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root2))
  await settle(root2)

  const persistedPinned = drawer2.visibleGroups[0]?.sessions ?? []
  assert.deepEqual(
    persistedPinned.map((s) => s.title),
    ['修仙剧情续1', '修仙剧情续2', '修仙剧情续3', '修仙剧情续4', '修仙剧情续5', '修仙剧情续6'],
    '关闭重开 App 后置顶自定义顺序必须 100% 持久保留',
  )
  for (let i = 0; i < persistedPinned.length; i += 1) {
    const ts = persistedPinned[i].pinnedAt
    assert.equal(typeof ts, 'number')
    assert.ok(Number.isSafeInteger(ts) && ts >= 1, `pinnedAt 必须为安全正整数，实际: ${ts}`)
    if (i > 0) {
      assert.ok(
        persistedPinned[i - 1].pinnedAt > ts,
        '重排后的置顶时间戳必须严格单调递减，彻底隔绝 updatedAt 干扰',
      )
    }
  }

  // 在「修仙剧情续4」中继续聊天推进剧情，updatedAt 大幅刷新到未来时间，绝不能打乱用户手调的置顶顺序
  const ep4Full = await repo.loadSession('uuid-b-ep4')
  assert.ok(ep4Full)
  await repo.saveSession({
    ...ep4Full,
    updatedAt: Date.now() + 99_999_999,
  })
  await drawer2.reload()
  await settle(root2)
  assert.deepEqual(
    drawer2.visibleGroups[0]?.sessions.map((s) => s.title),
    ['修仙剧情续1', '修仙剧情续2', '修仙剧情续3', '修仙剧情续4', '修仙剧情续5', '修仙剧情续6'],
    '置顶会话产生新聊天回复刷新 updatedAt 后，仍严格维持用户拖拽排好的顺序',
  )

  // 新置顶一条普通会话（「世界观灵根设定」），应自动排在置顶第 1 位；再取消置顶后其余 6 条顺序完好无损
  const readsBeforeToggle = listSummariesCount
  const normalSummary = drawer2.sessions.find((s) => s.id === 'uuid-g-normal-1')
  assert.ok(normalSummary)
  drawer2.togglePinned(normalSummary)
  await waitForQueue()
  await settle(root2)
  assert.deepEqual(
    drawer2.visibleGroups[0]?.sessions.map((s) => s.title),
    ['世界观灵根设定', '修仙剧情续1', '修仙剧情续2', '修仙剧情续3', '修仙剧情续4', '修仙剧情续5', '修仙剧情续6'],
  )

  const newlyPinnedSummary = drawer2.sessions.find((s) => s.id === 'uuid-g-normal-1')
  drawer2.togglePinned(newlyPinnedSummary)
  await waitForQueue()
  await settle(root2)
  assert.deepEqual(
    drawer2.visibleGroups[0]?.sessions.map((s) => s.title),
    ['修仙剧情续1', '修仙剧情续2', '修仙剧情续3', '修仙剧情续4', '修仙剧情续5', '修仙剧情续6'],
  )
  assert.equal(listSummariesCount, readsBeforeToggle, '置顶/取消置顶写库成功后同样零冗余全表重查')
  assert.equal(drawer2.actionError, null)
})

test('2. planPinnedSessionReorder 具备前缀零冗余增量写库特性，无 pinSession 时回退 saveSession，且写库失败时自动 reload 回滚真值', async (t) => {
  const summaries = [
    { id: 'p1', title: '卷一', createdAt: 100, updatedAt: 100, pinnedAt: 5000 },
    { id: 'p2', title: '卷二', createdAt: 100, updatedAt: 100, pinnedAt: 4999 },
    { id: 'p3', title: '卷三', createdAt: 100, updatedAt: 100, pinnedAt: 4998 },
    { id: 'p4', title: '卷四', createdAt: 100, updatedAt: 100, pinnedAt: 4997 },
  ]

  // 顺序未变时零更新
  const noOp = planPinnedSessionReorder(summaries, ['p1', 'p2', 'p3', 'p4'], 6000)
  assert.equal(noOp.changed, false)
  assert.equal(noOp.updates.length, 0)

  // 仅互换最后两项 p3 与 p4 时，前缀 p1(5000)、p2(4999) 已在目标锚点位置，仅生成 p3/p4 两条写库指令
  const tailSwap = planPinnedSessionReorder(summaries, ['p1', 'p2', 'p4', 'p3'], 6000)
  assert.equal(tailSwap.changed, true)
  assert.deepEqual(tailSwap.updates, [
    { id: 'p4', pinnedAt: 4998 },
    { id: 'p3', pinnedAt: 4997 },
  ])

  // 验证无 pinSession 方法的旧式端口通过 openSession + saveSession 回退持久化重排，且当写库抛错时自动回滚真值
  const memoryStore = new Map(
    summaries.map((s) => [
      s.id,
      { ...s, rootMessageId: null, messages: [] },
    ]),
  )
  const savedIds = []
  let failWrites = false
  const fallbackPorts = {
    listSummaries: async () => [...memoryStore.values()].map(({ messages: _m, rootMessageId: _r, ...rest }) => rest),
    openSession: async (id) => memoryStore.get(id) ?? null,
    saveSession: async (session) => {
      if (failWrites) throw new Error('disk full')
      savedIds.push(session.id)
      memoryStore.set(session.id, { ...session })
    },
    renameSession: async () => true,
    deleteSession: async () => true,
  }

  let api
  const root = createRoot(() => {
    api = useChatDrawerSessions({
      ports: fallbackPorts,
      drawerOpen: true,
      viewedSessionId: null,
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)

  api.reorderPinned(['p4', 'p1', 'p2', 'p3'])
  await waitForQueue()
  await settle(root)

  assert.deepEqual(
    api.visibleGroups[0]?.sessions.map((s) => s.id),
    ['p4', 'p1', 'p2', 'p3'],
  )
  assert.ok(savedIds.length > 0)
  assert.equal(api.actionError, null)

  // 模拟底层写库失败，乐观重排必须自动触发 reload 回滚到数据库已落盘顺序
  failWrites = true
  api.reorderPinned(['p3', 'p2', 'p1', 'p4'])
  await waitForQueue()
  await settle(root)
  assert.equal(api.actionError, 'sessionPinFailed')
  assert.deepEqual(
    api.visibleGroups[0]?.sessions.map((s) => s.id),
    ['p4', 'p1', 'p2', 'p3'],
    '写库失败时必须回滚到数据库持久顺序',
  )
})

test('3. 置顶拖拽几何纯函数：严格钳制在置顶分组边界内、半行高切换悬停槽位并精确计算兄弟行 ±44px 让位偏移', () => {
  const rowH = 44
  const count = 6

  // 第 0 行向上拖不会越过顶部边界 0，向下最多拖 5 * 44 = 220px（不会滑进下方普通分组）
  assert.equal(clampPinnedDragOffset(0, count, rowH, -80), 0)
  assert.equal(clampPinnedDragOffset(0, count, rowH, 500), 220)
  // 第 2 行可向上拖 -88px，向下拖 +132px
  assert.equal(clampPinnedDragOffset(2, count, rowH, -200), -88)
  assert.equal(clampPinnedDragOffset(2, count, rowH, 200), 132)

  // 半行高阈值计算目标槽位
  assert.equal(computePinnedHoverIndex(1, count, rowH, 10), 1)
  assert.equal(computePinnedHoverIndex(1, count, rowH, 23), 2)
  assert.equal(computePinnedHoverIndex(1, count, rowH, -23), 0)
  assert.equal(computePinnedHoverIndex(4, count, rowH, -44 * 4), 0)

  // 向下把 index=1 拖到 hover=4 时：index 2,3,4 均向上让位 -44px，index 0 和 5 不动
  assert.equal(computePinnedSiblingShift(0, 1, 4, rowH), 0)
  assert.equal(computePinnedSiblingShift(1, 1, 4, rowH), 0)
  assert.equal(computePinnedSiblingShift(2, 1, 4, rowH), -44)
  assert.equal(computePinnedSiblingShift(3, 1, 4, rowH), -44)
  assert.equal(computePinnedSiblingShift(4, 1, 4, rowH), -44)
  assert.equal(computePinnedSiblingShift(5, 1, 4, rowH), 0)

  // 向上把 index=4 拖到 hover=1 时：index 1,2,3 均向下让位 +44px，index 0 和 5 不动
  assert.equal(computePinnedSiblingShift(0, 4, 1, rowH), 0)
  assert.equal(computePinnedSiblingShift(1, 4, 1, rowH), 44)
  assert.equal(computePinnedSiblingShift(2, 4, 1, rowH), 44)
  assert.equal(computePinnedSiblingShift(3, 4, 1, rowH), 44)
  assert.equal(computePinnedSiblingShift(4, 4, 1, rowH), 0)
  assert.equal(computePinnedSiblingShift(5, 4, 1, rowH), 0)

  assert.deepEqual(moveArrayItem(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c'])
  assert.deepEqual(moveArrayItem(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd'])
})

test('4. 120fps 零掉帧与零闪烁架构门禁：0 React setState、兄弟让位解耦 dragY、起拖扣除初始偏移、静止后微任务同帧交接及双主题非置顶行零动画挂载', () => {
  const indexSrc = readFileSync(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  const dragHookSrc = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/usePinnedSessionDrag.tsx'),
    'utf8',
  )
  const transitionSrc = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/useChatDrawerTransition.ts'),
    'utf8',
  )

  assert.match(indexSrc, /onReorderPinned=\{sessions\.reorderPinned\}/, '主页面必须向 ChatDrawer 透传 onReorderPinned')

  // 门禁 A：拖拽控制器全程 0 次 React useState，起拖与松手绝不触发 SectionList 重渲染
  assert.doesNotMatch(dragHookSrc, /\buseState\b/, 'usePinnedSessionDrag 严禁使用 React useState 在起拖/松手时重渲染列表')

  // 门禁 B：useAnimatedReaction 必须与每帧变化的 dragY 词法隔离，防止每帧重置兄弟行 withTiming
  const reactionStart = dragHookSrc.indexOf('useAnimatedReaction<')
  const reactionEnd = dragHookSrc.indexOf('const rowAnimatedStyle = useAnimatedStyle(', reactionStart)
  assert.ok(reactionStart > 0 && reactionEnd > reactionStart)
  const reactionBlock = dragHookSrc.slice(reactionStart, reactionEnd)
  assert.doesNotMatch(
    reactionBlock,
    /\bdragY\b/,
    '兄弟行让位 useAnimatedReaction 词法作用域严禁引用 dragY，防止每帧重复重置 withTiming',
  )

  // 门禁 C：长按与手柄起拖必须扣除初始 translationY，松手必须等待 withTiming finished 后在微任务同帧切换
  assert.match(dragHookSrc, /\.activateAfterLongPress\(PIN_LONG_PRESS_MS\)/, '置顶会话整行应支持 200ms 长按激活拖拽')
  assert.match(dragHookSrc, /\.activeOffsetY\(\[-3, 3\]\)/, '右侧图钉图标应支持即按即拖')
  assert.match(dragHookSrc, /dragOriginY\.value = event\.translationY/, '起拖瞬间必须记录初始偏移基准消除首帧跳变')
  assert.match(dragHookSrc, /const dy = event\.translationY - dragOriginY\.value/, '拖拽更新必须扣除起手偏移基准')
  assert.match(dragHookSrc, /if \(finished && dragToken\.value === releaseToken\)/, '松手必须等待吸附动画完全静止后再提交列表重排')
  assert.match(dragHookSrc, /zIndex:\s*elevated\s*\?\s*50\s*:\s*0/, '拖拽与吸附期的外层 Cell 必须在 UI 线程抬升 zIndex: 50 防止被兄弟行遮挡')

  // 门禁 D：侧滑关闭手势通过 SharedValue 在 UI 线程直接互斥，双主题仅对置顶行挂载 PinnedSessionRowShell
  assert.match(transitionSrc, /if \(blocked\?\.value\)/, 'useChatDrawerTransition 必须支持 SharedValue UI 线程互斥')

  for (const relPath of [
    'apps/mobile/src/presentation/chat/ChatDrawer.tsx',
    'apps/mobile/src/presentation/chat/ChatDrawerClassic.tsx',
  ]) {
    const src = readFileSync(path.join(ROOT, relPath), 'utf8')
    assert.doesNotMatch(
      src,
      /scrollEnabled=\{!pinnedDrag/,
      `${relPath} 严禁在起拖/松手时动态翻转 SectionList scrollEnabled 引发整表重绘`,
    )
    assert.match(
      src,
      /makeClosePan\?\.\(-1, dragEnabled, pinnedDrag\.isDraggingShared\)/,
      `${relPath} 必须通过 isDraggingShared 在 UI 线程互斥暂停侧栏水平关闭手势`,
    )
    assert.match(src, /<PinnedDraggingScope value=\{pinnedDrag\.activeCellId\}>/, `${relPath} 必须提供恒定引用的 activeCellId Scope`)
    assert.match(src, /CellRendererComponent=\{PinnedAwareCellRenderer\}/, `${relPath} 必须挂载静态 CellRendererComponent`)
    assert.match(src, /if \(props\.pinned && props\.pinnedDrag !== undefined\)/, `${relPath} 必须仅对置顶行挂载拖拽动画壳`)
    assert.match(src, /pinnedDrag=\{isPinned \? pinnedDrag : undefined\}/, `${relPath} 必须为非置顶行隔离 pinnedDrag 引用`)
  }
})
