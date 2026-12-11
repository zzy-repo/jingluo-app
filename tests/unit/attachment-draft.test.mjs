// [layer: unit | 依赖: 无（纯函数契约层，不起 RN、不联网、无 IO） | 耗时: <2s]
//
// 聊天附件草稿仓（`attachmentDraft.ts`）的契约用例。
//
//   node tests/run-layer.mjs unit --case attachment-draft.test.mjs
//
// 被测对象：apps/mobile/src/presentation/chat/attachmentDraft.ts
//
// 这里只钉「数据与判定」，不碰渲染：状态怎么改由调用方推，本层负责「改完列表长什么样」
// 「迟到的异步结果还要不要」「现在能不能提交」。四条最容易写错的规则各有独立用例：
//   1. 追加不能因为「重选同一张」多出一行，删除不能抛错；
//   2. `prepState` 一离开 failed，上一轮的 errorCode 必须消失（否则 UI 同时说「准备中」和「已损坏」）；
//   3. 排序看 selectionIndex，序号撞车保持原相对顺序；
//   4. `unknown` 绝不当 `supported` —— 否则用户选好图、发出去，才发现模型收不了。
//
// 负向对照：每条正向断言旁边都有「输入改一个字段、结论必须变」的断言，防止断言写空。

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求（见 helpers/dom-env.mjs 文件头）：hook 必须先装好，被测源码才能按 `.js→.ts` 解析。
installTsResolve()

const draftModule = await loadTsModule(
  'apps/mobile/src/presentation/chat/attachmentDraft.ts'
)
const {
  addDraft,
  evaluateSubmit,
  isStaleResult,
  limitAttachments,
  maxAttachments,
  patchDraft,
  removeDraft,
  reorderToSelectionOrder,
} = draftModule

/** 一条「已就绪的相册图片」，只覆盖用例关心的字段，其余取缺省 */
const makeDraft = (overrides = {}) => ({
  id: 'd1',
  origin: 'gallery',
  kind: 'image',
  displayName: 'IMG_0001.jpg',
  mimeType: 'image/jpeg',
  byteSize: 1024,
  selectionIndex: 0,
  sourceUri: 'file:///tmp/IMG_0001.jpg',
  thumbnailUri: '',
  prepState: 'ready',
  generation: 1,
  ...overrides,
})

const ids = (list) => list.map((draft) => draft.id)

test('addDraft 按选择顺序追加，同一 id 重复加入保持原位置不重复', () => {
  const first = makeDraft({ id: 'a', selectionIndex: 0 })
  const second = makeDraft({ id: 'b', selectionIndex: 1 })

  const list = addDraft(addDraft([], first), second)
  assert.deepEqual(ids(list), ['a', 'b'], '追加顺序必须就是调用顺序（排序留给 reorderToSelectionOrder）')

  // 重选同一张（用户又点了一次相册里的那张图）不能再冒出一行。
  const again = addDraft(list, makeDraft({ id: 'a', selectionIndex: 9, displayName: '重选.jpg' }))
  assert.deepEqual(ids(again), ['a', 'b'], '同一 id 重复加入必须留在原位置且不新增')
  assert.equal(again[0].displayName, 'IMG_0001.jpg', '重复加入不覆盖已有草稿的字段')
  assert.notEqual(again, list, '每次都返回新数组（调用方可无条件 setState）')

  // 不可变：原数组没被改动。
  assert.deepEqual(ids(list), ['a', 'b'])
  assert.equal(list.length, 2)

  // 负向对照：换个 id 就必须真的多一条，否则上面的「不重复」可能是恒真。
  assert.deepEqual(ids(addDraft(list, makeDraft({ id: 'c', selectionIndex: 2 }))), ['a', 'b', 'c'])
})

test('removeDraft 只删指定 id，删不存在的不动内容也不抛错', () => {
  const list = [makeDraft({ id: 'a' }), makeDraft({ id: 'b' }), makeDraft({ id: 'c' })]

  assert.deepEqual(ids(removeDraft(list, 'b')), ['a', 'c'])
  // 连点两下删除 / 上层已先删过：第二次必须是空操作而不是异常。
  assert.deepEqual(ids(removeDraft(list, 'not-there')), ['a', 'b', 'c'])
  // 不可变。
  assert.deepEqual(ids(list), ['a', 'b', 'c'])
})

test('patchDraft 合并字段；failed→preparing / failed→ready 必须清掉 errorCode', () => {
  const failed = makeDraft({ id: 'a', prepState: 'failed', errorCode: 'corrupt', generation: 1 })

  // 用户在失败卡片上点了重试：代次 +1，回到 preparing，上一轮的 errorCode 必须消失。
  const retrying = patchDraft([failed], 'a', { prepState: 'preparing', generation: 2 })
  assert.equal(retrying[0].prepState, 'preparing')
  assert.equal(retrying[0].generation, 2, '重试要换代次，否则迟到的旧结果会再盖上来')
  assert.equal(retrying[0].errorCode, undefined, 'failed→preparing 必须清掉 errorCode')
  assert.equal('errorCode' in retrying[0], false, '要真的删掉这个键，不是留一个值为 undefined 的键')

  // 直接跳到就绪（例如缩略图与解析一步完成）同样不能带着旧错误。
  const ready = patchDraft([failed], 'a', { prepState: 'ready' })
  assert.equal(ready[0].prepState, 'ready')
  assert.equal('errorCode' in ready[0], false, 'failed→ready 也不能留旧 errorCode')

  // 显式给了 errorCode 就按补丁来（同一轮里把失败原因改细）。
  const refailed = patchDraft([failed], 'a', { prepState: 'failed', errorCode: 'encrypted' })
  assert.equal(refailed[0].errorCode, 'encrypted', '显式给 errorCode 时必须尊重补丁')

  // 不涉及 prepState 的补丁不许顺手清掉错误信息。
  const untouched = patchDraft([failed], 'a', { displayName: '改个名.jpg' })
  assert.equal(untouched[0].displayName, '改个名.jpg')
  assert.equal(untouched[0].errorCode, 'corrupt', '只改展示字段时 errorCode 必须原样保留')

  // 未命中的 id 原样返回，且不就地改。
  assert.deepEqual(patchDraft([failed], 'zzz', { prepState: 'ready' }), [failed])
  assert.equal(failed.prepState, 'failed', '不可变：入参不能被改')
  assert.equal(failed.errorCode, 'corrupt')
})

test('reorderToSelectionOrder 按选择序号排，序号撞车时保持原相对顺序', () => {
  // 完成顺序与选择顺序相反：后选的先 ready。
  const list = [
    makeDraft({ id: 'c', selectionIndex: 2 }),
    makeDraft({ id: 'a', selectionIndex: 0 }),
    makeDraft({ id: 'tie-late', selectionIndex: 1 }),
    makeDraft({ id: 'b', selectionIndex: 1 }),
  ]

  const sorted = reorderToSelectionOrder(list)
  assert.deepEqual(
    ids(sorted),
    ['a', 'tie-late', 'b', 'c'],
    '必须按 selectionIndex 升序；序号相同的两条保持它们在入参里的先后'
  )
  // 不可变：排序不能动到入参顺序。
  assert.deepEqual(ids(list), ['c', 'a', 'tie-late', 'b'])
  // 幂等：重排过的再排一次结果不变（UI 反复取快照不该抖动）。
  assert.deepEqual(ids(reorderToSelectionOrder(sorted)), ids(sorted))
  // 负向对照：交换两条的序号，顺序必须跟着变。
  const swapped = reorderToSelectionOrder([
    makeDraft({ id: 'x', selectionIndex: 5 }),
    makeDraft({ id: 'y', selectionIndex: 3 }),
  ])
  assert.deepEqual(ids(swapped), ['y', 'x'])
})

test('isStaleResult 丢弃已删除的草稿与上一代次的迟到结果', () => {
  const list = [makeDraft({ id: 'a', generation: 2 })]

  assert.equal(isStaleResult(list, 'a', 2), false, 'id 还在且代次相同 ⇒ 必须落地（否则一直转圈）')
  assert.equal(isStaleResult(list, 'a', 1), true, '上一代次的结果必须丢弃（用户已重试）')
  assert.equal(isStaleResult(list, 'gone', 2), true, '草稿已被删掉 ⇒ 结果只能是幽灵')
  assert.equal(isStaleResult([], 'a', 2), true, '整份草稿被清空后，任何结果都得丢')
})

test('evaluateSubmit：preparing / failed / 图片不支持 / 图片未知 / 空 五类阻断与优先级', () => {
  // 空列表
  assert.deepEqual(evaluateSubmit([], 'supported'), {
    ok: false,
    blocker: 'empty',
    offendingIds: [],
  })

  // 全部就绪且模型能看图 ⇒ 放行
  assert.deepEqual(
    evaluateSubmit([makeDraft({ id: 'a' }), makeDraft({ id: 'b', kind: 'document' })], 'supported'),
    { ok: true }
  )

  // preparing
  const preparing = evaluateSubmit(
    [makeDraft({ id: 'a', prepState: 'preparing' }), makeDraft({ id: 'b', prepState: 'preparing' })],
    'supported'
  )
  assert.equal(preparing.ok, false)
  assert.equal(preparing.blocker, 'preparing')
  assert.deepEqual(preparing.offendingIds, ['a', 'b'], 'offendingIds 只报正在准备的那些')

  // failed（报出来让调用方决定，不替用户丢掉他选的文件）
  const failed = evaluateSubmit(
    [
      makeDraft({ id: 'ok' }),
      makeDraft({ id: 'bad', prepState: 'failed', errorCode: 'unreadable' }),
    ],
    'supported'
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.blocker, 'failed')
  assert.deepEqual(failed.offendingIds, ['bad'])

  // 图片 + 能力明确不支持
  const unsupported = evaluateSubmit(
    [makeDraft({ id: 'img' }), makeDraft({ id: 'doc', kind: 'document' })],
    'unsupported'
  )
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.blocker, 'image-unsupported')
  assert.deepEqual(unsupported.offendingIds, ['img'], '只报图片，文档不受视觉能力影响')

  // 图片 + 能力读不出来 ⇒ unknown 绝不当作 supported
  const unknown = evaluateSubmit([makeDraft({ id: 'img' })], 'unknown')
  assert.equal(unknown.ok, false, 'unknown 必须阻断：当成 supported 就等于让用户白选一遍')
  assert.equal(unknown.blocker, 'image-unknown')
  assert.deepEqual(unknown.offendingIds, ['img'])

  // 纯文档草稿不受模型视觉能力影响：unknown / unsupported 都放行。
  const docsOnly = [makeDraft({ id: 'doc', kind: 'document' })]
  assert.deepEqual(evaluateSubmit(docsOnly, 'unknown'), { ok: true })
  assert.deepEqual(evaluateSubmit(docsOnly, 'unsupported'), { ok: true })

  // 优先级：preparing > failed > image-unsupported > image-unknown
  const preparingWins = evaluateSubmit(
    [
      makeDraft({ id: 'p', prepState: 'preparing' }),
      makeDraft({ id: 'f', prepState: 'failed' }),
      makeDraft({ id: 'i' }),
    ],
    'unsupported'
  )
  assert.equal(preparingWins.blocker, 'preparing')
  assert.deepEqual(preparingWins.offendingIds, ['p'], '有更要紧的障碍时不许把 failed 也一起报出来')

  const failedWins = evaluateSubmit(
    [makeDraft({ id: 'f', prepState: 'failed' }), makeDraft({ id: 'i' })],
    'unsupported'
  )
  assert.equal(failedWins.blocker, 'failed')
  assert.deepEqual(failedWins.offendingIds, ['f'])

  const unsupportedWins = evaluateSubmit([makeDraft({ id: 'i' })], 'unsupported')
  assert.equal(unsupportedWins.blocker, 'image-unsupported', 'unsupported 排在 unknown 之前')
})

test('maxAttachments 是 4，limitAttachments 丢弃多出来的并原样退回', () => {
  assert.equal(maxAttachments, 4)

  const incoming = ['n1', 'n2', 'n3'].map((id, index) =>
    makeDraft({ id, selectionIndex: index })
  )

  // 空仓：三张全收
  const fresh = limitAttachments([], incoming)
  assert.deepEqual(ids(fresh.kept), ['n1', 'n2', 'n3'])
  assert.deepEqual(ids(fresh.rejected), [])

  // 已有 2 张：还能收 2 张，第 3 张退回（顺序就是用户的选择顺序，提示才对得上）
  const partial = limitAttachments([makeDraft({ id: 'a' }), makeDraft({ id: 'b' })], incoming)
  assert.deepEqual(ids(partial.kept), ['n1', 'n2'])
  assert.deepEqual(ids(partial.rejected), ['n3'])

  // 已满 4 张：一张都不收
  const full = limitAttachments(
    ['a', 'b', 'c', 'd'].map((id) => makeDraft({ id })),
    incoming
  )
  assert.deepEqual(ids(full.kept), [])
  assert.deepEqual(ids(full.rejected), ['n1', 'n2', 'n3'], '满仓时全部退回，不许静默丢弃')

  // 超限（理论上不该发生，但上限被别处放宽/数据被外部塞进来时要能兜住）
  const over = limitAttachments(
    ['a', 'b', 'c', 'd', 'e'].map((id) => makeDraft({ id })),
    incoming
  )
  assert.deepEqual(ids(over.kept), [], '负数余量要夹到 0，不能靠 slice 的负下标反收几条')
  assert.deepEqual(ids(over.rejected), ['n1', 'n2', 'n3'])
})
