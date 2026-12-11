// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W13-05 · F01 会话级分支完整化（上游 #831）+ 每会话背景优先级
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-05-session-branch.test.mjs
//
// 被测对象：
//   [1] `branchPointOf`：分叉点 kept / dropped（0 条 / 全量 / 中间 / 锚点不在可见路径）
//   [2] `planBranchSession`：只带可见路径、消息 id 重新生成、branchOf 记录来源、源会话零改动
//   [3] 双向独立性：改父标题 / 删父消息 / 继续聊父 都不影响子会话；改子也不影响父
//   [4] 附件按引用共享：同一个附件 id 出现在两边，且是同一个数组引用（不复制本体）
//   [5] `unavailableAttachmentIds`：原件缺失时命中且**不抛**
//   [6] `forkSession` 用例：只读源、落盘新会话、把 kept/dropped 与降级附件带回去
//   [7] `planSessionBackground`：会话级 > 全局 > 默认 三级回落；原件缺失降级不崩
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const sessions = await loadTsModule('src/features/sessions/index.ts')

// ───────────────────────── 夹具 ─────────────────────────

const file = (id, isImage = false) => ({
  id,
  serverId: null,
  name: `${id}.bin`,
  size: 1024,
  isImage,
  mimeType: isImage ? 'image/png' : 'application/pdf',
})

const user = (id, parentId, content, files = []) => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1,
  parentId,
})

const assistant = (id, parentId) => ({
  id,
  role: 'assistant',
  createdAt: 2,
  parentId,
  model: null,
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text: id }],
})

const makeIds = (prefix = 'new') => {
  let count = 0
  return {
    next: () => {
      count += 1
      return `${prefix}-${count}`
    },
  }
}

/** 线性会话 m1→m5（可见路径 = 全部 5 条） */
const linearSession = () => ({
  id: 'src',
  title: '父会话',
  createdAt: 100,
  updatedAt: 900,
  rootMessageId: 'm1',
  messages: [
    user('m1', null, '第一问', [file('att-1'), file('img-9', true)]),
    assistant('m2', 'm1'),
    user('m3', 'm2', '第二问', [file('att-2')]),
    assistant('m4', 'm3'),
    user('m5', 'm4', '第三问'),
  ],
})
/** 给可见路径补 selectedChildId（线性链） */
const linkedLinearSession = () => {
  const session = linearSession()
  const [m1, m2, m3, m4] = session.messages
  m1.selectedChildId = 'm2'
  m2.selectedChildId = 'm3'
  m3.selectedChildId = 'm4'
  m4.selectedChildId = 'm5'
  return session
}

/** 带未选中兄弟版本的会话：可见 m1→m2a（m2b 与 m3 都看不见） */
const branchingSession = () => ({
  id: 'src',
  title: '分叉父会话',
  createdAt: 100,
  updatedAt: 900,
  rootMessageId: 'm1',
  messages: [
    { ...user('m1', null, '第一问'), selectedChildId: 'm2a' },
    assistant('m2a', 'm1'),
    assistant('m2b', 'm1'),
    user('m3', 'm2b', '走到了看不见的那一版'),
  ],
})

const emptySession = () => ({
  id: 'empty',
  title: '空会话',
  createdAt: 1,
  updatedAt: 1,
  messages: [],
  rootMessageId: null,
})

// ───────────────────────── [1] branchPointOf ─────────────────────────

test('#831 branchPointOf：中间分叉 = kept 3 / dropped 2（「之后的 2 条不会带入」）', () => {
  const point = sessions.branchPointOf(linkedLinearSession(), 'm3')
  assert.deepEqual(point, { found: true, anchorId: 'm3', kept: 3, dropped: 2, total: 5 })
})

test('#831 branchPointOf：在首条分叉 = kept 1 / dropped 4（只带入第一条）', () => {
  const point = sessions.branchPointOf(linkedLinearSession(), 'm1')
  assert.equal(point.kept, 1)
  assert.equal(point.dropped, 4)
})

test('#831 branchPointOf：完整分支（不指定锚点）kept = 全量，dropped 恒为 0', () => {
  const point = sessions.branchPointOf(linkedLinearSession())
  assert.deepEqual(point, { found: true, anchorId: 'm5', kept: 5, dropped: 0, total: 5 })
})

test('#831 branchPointOf：0 条（空会话）kept 0 / dropped 0，且没有锚点', () => {
  const point = sessions.branchPointOf(emptySession())
  assert.deepEqual(point, { found: true, anchorId: null, kept: 0, dropped: 0, total: 0 })
})

test('#831 branchPointOf：锚点在「看不见的兄弟版本」上 → found:false（不猜、不降级成末条）', () => {
  const point = sessions.branchPointOf(branchingSession(), 'm3')
  assert.equal(point.found, false)
  assert.equal(point.reason, 'anchor-not-on-visible-path')
  assert.equal(point.total, 2, '可见路径只有 m1 → m2a')
})

test('#831 branchPointOf：分支会话的完整分支只数可见路径（2 条），不是 4 条', () => {
  const point = sessions.branchPointOf(branchingSession())
  assert.equal(point.kept, 2)
  assert.equal(point.dropped, 0)
})

// ───────────────────────── [2] planBranchSession ─────────────────────────

test('#831 planBranchSession：只复制可见路径、消息 id 全部重生成、末条无 selectedChildId', () => {
  const source = linkedLinearSession()
  const before = structuredClone(source)
  const ids = makeIds('fork')
  const plan = sessions.planBranchSession(source, 'm3', ids, 5_000)

  assert.ok(plan, '锚点可见时必须产出计划')
  assert.equal(plan.session.id, 'fork-4', '消息先取 id，会话 id 最后')
  assert.deepEqual(
    plan.session.messages.map((message) => message.id),
    ['fork-1', 'fork-2', 'fork-3']
  )
  assert.equal(plan.point.kept, 3)
  assert.equal(plan.point.dropped, 2)
  assert.equal(plan.session.messages[0].parentId, null)
  assert.equal(plan.session.messages[0].selectedChildId, 'fork-2')
  assert.equal(plan.session.messages[1].parentId, 'fork-1')
  assert.equal(plan.session.messages[2].parentId, 'fork-2')
  assert.equal(plan.session.messages[2].selectedChildId, undefined, '末条不得留悬空指针')
  assert.equal(plan.session.rootMessageId, 'fork-1')
  assert.equal(plan.session.createdAt, 5_000)
  assert.equal(plan.session.updatedAt, 5_000)
  assert.deepEqual(plan.session.branchOf, { sessionId: 'src', messageId: 'm3' })
  assert.deepEqual(
    [...plan.messageIdMap.entries()],
    [
      ['m1', 'fork-1'],
      ['m2', 'fork-2'],
      ['m3', 'fork-3'],
    ]
  )
  assert.deepEqual(source, before, '源会话一个字节都不许动（复制不是移动）')
})

test('#831 planBranchSession：分叉点之后的消息一条都不带入（m4 / m5 不在新会话里）', () => {
  const plan = sessions.planBranchSession(linkedLinearSession(), 'm3', makeIds('fork'), 1)
  assert.ok(plan)
  const contents = plan.session.messages.map((message) =>
    message.role === 'user' ? message.content : message.blocks[0].text
  )
  assert.deepEqual(contents, ['第一问', 'm2', '第二问'])
  assert.ok(!plan.session.messages.some((message) => message.id === 'm4'))
})

test('#831 planBranchSession：空会话的完整分支 = 一条空会话（rootMessageId null）', () => {
  const plan = sessions.planBranchSession(emptySession(), undefined, makeIds('empty'), 7)
  assert.ok(plan)
  assert.equal(plan.session.messages.length, 0)
  assert.equal(plan.session.rootMessageId, null)
  assert.deepEqual(plan.session.branchOf, { sessionId: 'empty', messageId: null })
})

test('#831 planBranchSession：锚点不可见 → null（由用例转成 fork-point-not-found）', () => {
  assert.equal(sessions.planBranchSession(branchingSession(), 'm3', makeIds('x'), 1), null)
})

// ───────────────────────── [3] 双向独立性 ─────────────────────────

const planOf = () => {
  const parent = linkedLinearSession()
  const plan = sessions.planBranchSession(parent, 'm3', makeIds('fork'), 1)
  assert.ok(plan)
  return { parent, child: plan.session }
}

test('#831 改父标题不影响子会话（且改子也不影响父）', () => {
  const { parent, child } = planOf()
  parent.title = '父会话改名了'
  assert.equal(child.title, '父会话', '子标题是值复制，不是同一个字段')

  child.title = '子会话改名了'
  assert.equal(parent.title, '父会话改名了', '反方向同样独立')
})

test('#831 删父消息不影响子会话', () => {
  const { parent, child } = planOf()
  parent.messages.length = 0
  assert.equal(parent.messages.length, 0)
  assert.equal(child.messages.length, 3, '子会话自带消息列表，父会话清空不影响它')
  assert.equal(child.messages[0].content, '第一问')
})

test('#831 继续聊父（追加消息 + 改 selectedChildId）不影响子会话', () => {
  const { parent, child } = planOf()
  const last = parent.messages[parent.messages.length - 1]
  last.selectedChildId = 'm6'
  parent.messages.push(user('m6', 'm5', '父会话继续聊'))

  assert.equal(parent.messages.length, 6)
  assert.equal(child.messages.length, 3, '子会话不会跟着长出新消息')
  assert.equal(child.messages[2].selectedChildId, undefined, '子会话末条仍然没有子节点')
  assert.ok(!child.messages.some((message) => message.parentId === 'm5'))
})

// ───────────────────────── [4] 附件按引用共享 ─────────────────────────

test('#831 附件按引用共享：同一个附件 id 出现在两边，且不复制本体（同一个数组引用）', () => {
  const { parent, child } = planOf()
  const parentFiles = parent.messages[0].files
  const childFiles = child.messages[0].files

  assert.equal(childFiles, parentFiles, '共享同一个数组引用：复制数组会假装子会话有独立副本')
  assert.deepEqual(
    childFiles.map((item) => item.id),
    ['att-1', 'img-9'],
    '图片原件 id 与文档附件 id 原样带过去'
  )
  assert.deepEqual(
    childFiles.map((item) => item.id),
    parentFiles.map((item) => item.id)
  )
  assert.equal(child.messages[0].files[0].size, parent.messages[0].files[0].size)
  // 消息对象本身是新的（id 重新生成），只有附件条目共享
  assert.notEqual(child.messages[0], parent.messages[0])
})

test('#831 collectAttachmentIds：跨消息去重并按首次出现顺序', () => {
  const session = {
    id: 's',
    title: 't',
    createdAt: 1,
    updatedAt: 1,
    rootMessageId: 'a',
    messages: [
      { ...user('a', null, 'q1', [file('att-1')]), selectedChildId: 'b' },
      { ...assistant('b', 'a'), selectedChildId: 'c' },
      user('c', 'b', 'q2', [file('att-2'), file('att-1')]),
    ],
  }
  assert.deepEqual(sessions.collectAttachmentIds(session.messages), ['att-1', 'att-2'])
})

// ───────────────────────── [5] unavailableAttachmentIds ─────────────────────────

test('#831 unavailableAttachmentIds：原件不在本机时命中，且**不抛错**', () => {
  const messages = linearSession().messages
  const missing = sessions.unavailableAttachmentIds(messages, (id) => id !== 'att-1')
  assert.deepEqual(missing, ['att-1'])
})

test('#831 unavailableAttachmentIds：判定函数自己抛错时按「不可用」处理，不把异常升级成失败', () => {
  const messages = linearSession().messages
  const missing = sessions.unavailableAttachmentIds(messages, () => {
    throw new Error('attachment index unavailable')
  })
  assert.deepEqual(missing, ['att-1', 'img-9', 'att-2'])
})

test('#831 unavailableAttachmentIds：没有附件就是空数组（不是 undefined）', () => {
  assert.deepEqual(sessions.unavailableAttachmentIds([assistant('a', null)], () => false), [])
})

// ───────────────────────── [6] forkSession 用例 ─────────────────────────

const makeStore = (seed = []) => {
  const saved = new Map(seed.map((session) => [session.id, session]))
  const calls = []
  return {
    saved,
    calls,
    loadSessionSummaries: async () =>
      [...saved.values()].map((session) => ({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      })),
    loadSession: async (id) => saved.get(id),
    saveSession: async (session) => {
      calls.push(`save:${session.id}`)
      saved.set(session.id, session)
    },
    renameSession: async (id, title) => {
      calls.push(`rename:${id}`)
      const session = saved.get(id)
      if (session) {
        saved.set(id, { ...session, title })
      }
    },
    deleteSession: async (id) => {
      calls.push(`delete:${id}`)
      saved.delete(id)
    },
  }
}

const clock = () => {
  let now = 9_000
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

test('#831 forkSession：落盘新会话、只读源会话、带回 kept/dropped 与不可用附件', async () => {
  const parent = linkedLinearSession()
  const before = structuredClone(parent)
  const store = makeStore([parent])
  const result = await sessions.forkSession(
    {
      store,
      clock: clock(),
      ids: makeIds('fork'),
      attachments: { hasLocalOriginal: (id) => id !== 'att-1' },
    },
    { sessionId: 'src', atMessageId: 'm3', title: '  新剧情  ' }
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.id, 'fork-4')
  assert.equal(result.value.title, '新剧情')
  assert.deepEqual(result.value.branchPoint, { kept: 3, dropped: 2 })
  assert.deepEqual(result.value.branchOf, { sessionId: 'src', messageId: 'm3' })
  assert.deepEqual(result.value.unavailableAttachmentIds, ['att-1'])
  assert.equal(result.value.createdAt, 9_000)

  const forked = store.saved.get('fork-4')
  assert.ok(forked, '新会话必须落盘（只在内存里存在过的分支刷新就没了）')
  assert.equal(forked.title, '新剧情')
  assert.equal(forked.messages.length, 3)
  assert.deepEqual(forked.branchOf, { sessionId: 'src', messageId: 'm3' })
  assert.deepEqual(store.calls, ['save:fork-4'], '只保存新会话：没有 rename / delete / 重存父会话')
  assert.deepEqual(store.saved.get('src'), before, '父会话在存储里也没被动过')
})

test('#831 forkSession 负向：锚点不在可见路径上 → fork-point-not-found，且不落盘', async () => {
  const store = makeStore([branchingSession()])
  const result = await sessions.forkSession(
    { store, clock: clock(), ids: makeIds('fork') },
    { sessionId: 'src', atMessageId: 'm3' }
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'fork-point-not-found')
  assert.deepEqual(store.calls, [], '拒绝时分叉函数不许写存储')
})

test('#831 forkSession 负向：源会话不存在 → session-not-found（不是空会话）', async () => {
  const store = makeStore([])
  const result = await sessions.forkSession(
    { store, clock: clock(), ids: makeIds('fork') },
    { sessionId: 'ghost' }
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-not-found')
})

// ───────────────────────── [7] 每会话背景优先级 ─────────────────────────

test('背景优先级：会话级设置优先（三级里最高）', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: 's-bg' }, global: { assetId: 'g-bg' }, default: { assetId: 'd-bg' } },
    () => true
  )
  assert.deepEqual(plan, { tier: 'session', assetId: 's-bg', missingAssetIds: [], degraded: false })
})

test('背景优先级：会话级没设 → 落到全局（这不算降级）', () => {
  const plan = sessions.planSessionBackground(
    { session: null, global: { assetId: 'g-bg' }, default: { assetId: 'd-bg' } },
    () => true
  )
  assert.equal(plan.tier, 'global')
  assert.equal(plan.assetId, 'g-bg')
  assert.equal(plan.degraded, false, '用户本来就没设会话级，不是降级')
})

test('背景优先级：都没设 → 落到默认背景', () => {
  const plan = sessions.planSessionBackground({ default: { assetId: 'd-bg' } }, () => true)
  assert.deepEqual(plan, { tier: 'default', assetId: 'd-bg', missingAssetIds: [], degraded: false })
})

test('背景降级：会话级那张原件不在本机 → 退到全局，并如实报告缺了哪张', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: 's-bg' }, global: { assetId: 'g-bg' }, default: { assetId: 'd-bg' } },
    (id) => id !== 's-bg'
  )
  assert.deepEqual(plan, {
    tier: 'global',
    assetId: 'g-bg',
    missingAssetIds: ['s-bg'],
    degraded: true,
  })
})

test('背景降级：会话级与全局都缺原件 → 退到默认，缺的两张都报出来', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: 's-bg' }, global: { assetId: 'g-bg' }, default: { assetId: 'd-bg' } },
    (id) => id === 'd-bg'
  )
  assert.equal(plan.tier, 'default')
  assert.equal(plan.assetId, 'd-bg')
  assert.deepEqual(plan.missingAssetIds, ['s-bg', 'g-bg'])
  assert.equal(plan.degraded, true)
})

test('背景降级：一张都取不到 → 纯色兜底（assetId null），不抛错', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: 's-bg' } },
    () => false
  )
  assert.deepEqual(plan, { tier: 'default', assetId: null, missingAssetIds: ['s-bg'], degraded: true })
})

test('背景降级：判定函数自己抛错时也降级而不是崩（背景是展示事实，不许打挂会话界面）', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: 's-bg' }, global: { assetId: 'g-bg' } },
    () => {
      throw new Error('appAssets unreadable')
    }
  )
  assert.equal(plan.tier, 'default')
  assert.equal(plan.assetId, null)
  assert.deepEqual(plan.missingAssetIds, ['s-bg', 'g-bg'])
})

test('背景：空 assetId / 缺省设置都不算「配了一张图」', () => {
  const plan = sessions.planSessionBackground(
    { session: { assetId: '' }, global: undefined, default: { assetId: 'd-bg' } },
    () => true
  )
  assert.equal(plan.tier, 'default')
  assert.equal(plan.assetId, 'd-bg')
  assert.equal(plan.degraded, false)
})
