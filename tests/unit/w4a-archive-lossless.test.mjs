// [layer: unit | 依赖: fake-indexeddb | 耗时: <15s]
// W4-A：归档 / 导入无损。三组问题同一个根因 —— 导入走 schema 白名单重建对象、本地类型没有承载
// 未知内容的位置、导出只写已知字段。这里守住修好之后的行为：
//   [1] KD-H1~H4 已经在 p3h-import-matrix 改成「保留」断言，这里守**导出侧**（KD-H5）与三处
//       往返失真：不透明块的写出、archiveExtras 的写出、未知附件字段的写出；
//   [2] G1（T4 实测，踩「无数据丢失」出口条款）：本地 rootMessageId 指向别处时，不在 root 子树内
//       的消息曾被**静默丢弃且 skipped 为空**（messages 从 2 变 1）。现在保留并重挂；
//   [3] 往返保真：消息 id / rootMessageId / model 不再被重编号、重映射、归 null。
// 规范：06 卷 4.3.2「未知块不得因不支持呈现而丢失」、E10「不静默丢失、现有文本可读」。
//   node --import ./tests/helpers/injected.mjs tests/unit/w4a-archive-lossless.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importInto, rejectsWithKey, setupP3hEnv, unpack } from '../helpers/p3h-env.mjs'
import { archiveOf, unknownRichSession } from '../fixtures/p3h/archive.mjs'
import { UNKNOWN_MARKERS } from '../fixtures/p3h/sessions.mjs'
import { message, sessionFile } from '../fixtures/domain05/archive.mjs'

const env = await setupP3hEnv()
const T = 1_760_000_000_000
const SESSION_KEYS = ['archiveExtras', 'createdAt', 'id', 'messages', 'rootMessageId', 'title', 'updatedAt']

/**
 * 本地会话的「往返后」形态：未知内容落在旁路槽里（导入收下的就是这一份）。
 * 键名用 future 前缀，与 UNKNOWN_MARKERS 对齐，漏写一个就能扫出来。
 */
const carriedLocalSession = (id) => ({
  id,
  title: `演进-${id}`,
  createdAt: T,
  updatedAt: T + 1000,
  rootMessageId: 'u1',
  archiveExtras: { futureSessionField: { nested: [1, 'x', null], empty: [], zero: 0 } },
  messages: [
    {
      id: 'u1',
      role: 'user',
      content: '问题 🙂',
      createdAt: T,
      parentId: null,
      selectedChildId: 'a1',
      files: [
        {
          id: 'f1',
          serverId: null,
          name: 'f1.bin',
          size: 3,
          isImage: false,
          mimeType: 'audio/ogg',
          archiveExtras: { futureKind: 'audio', futureAttachmentField: { sampleRate: 44100 } },
        },
      ],
      archiveExtras: { futureMsgField: 'keep-me' },
      archiveFragmentExtras: { REQUEST: { future_request_field: [1, 2] } },
    },
    {
      id: 'a1',
      role: 'assistant',
      createdAt: T + 500,
      model: null,
      prefix: false,
      status: 'done',
      parentId: 'u1',
      archiveExtras: { futureMsgField: { reply: true } },
      blocks: [
        { type: 'thinking', thinking: '想', elapsedSeconds: 1, archiveExtras: { future_block: 'think' } },
        { type: 'opaque', payload: { type: 'FUTURE_AUDIO', url: 'blob:a', duration_ms: 1 } },
        { type: 'text', text: '答案', archiveExtras: { futureBlockField: 'on-known-block' } },
      ],
    },
  ],
})

/** 本地 session 的「根子树外挂一条回答」形态（G1 的现场）：root 是 u1，回答 a1 没有 parentId。 */
const orphanAnswerSession = (id) => ({
  id,
  title: id,
  createdAt: T,
  updatedAt: T,
  rootMessageId: 'u1',
  messages: [
    { id: 'u1', role: 'user', content: '问', createdAt: T, parentId: null, files: [] },
    {
      id: 'a1',
      role: 'assistant',
      createdAt: T + 1,
      model: null,
      prefix: false,
      status: 'done',
      parentId: null,
      blocks: [{ type: 'text', text: '答' }],
    },
  ],
})

test('KD-H5 导出：本地会话旁路槽里的未知会话/消息/块/附件字段全部写进归档', async () => {
  await env.resetStores()
  const session = carriedLocalSession('carry')
  const entries = await unpack(env, await env.exportArchive([session]))
  const text = Object.values(entries).join('\n')
  for (const marker of UNKNOWN_MARKERS) {
    assert.ok(text.includes(marker), `${marker} 必须原样写进导出`)
  }
  const file = JSON.parse(entries['chat_sessions/carry.json'])
  assert.equal(file.futureSessionField.nested.length, 3, '会话级未知字段摊在会话对象上')
  assert.equal(file.messages[0].futureMsgField, 'keep-me')
  assert.deepEqual(file.messages[0].fragments[1].future_request_field, [1, 2], '提问片段上的未知字段')
  assert.deepEqual(file.messages[0].fragments[0].files[0].futureKind, 'audio', '附件条目上的未知字段')
  assert.equal(file.messages[1].fragments[1].type, 'FUTURE_AUDIO', '不透明块按原位写回，类型不变')
  assert.equal(file.messages[1].fragments[2].futureBlockField, 'on-known-block')
  assert.equal(file.messages[1].fragments[2].content, '答案', '已知部分照旧')
})

test('往返固定点：本地会话导出 → 导入 → 再导出，两代会话 JSON 逐字节相等', async () => {
  await env.resetStores()
  const first = await unpack(env, await env.exportArchive([carriedLocalSession('fp')]))
  const { skipped } = await importInto(env, await env.exportArchive([carriedLocalSession('fp')]))
  assert.deepEqual(skipped, [], '保留 = 没有任何东西被跳过')
  const second = await unpack(env, await env.exportArchive([await env.db.loadSession('fp')]))
  assert.equal(second['chat_sessions/fp.json'], first['chat_sessions/fp.json'])
})

test('负控：把旁路槽抹掉后，同一「写进归档」断言必须变红', async () => {
  const stripped = carriedLocalSession('carry-strip')
  const dropExtras = (value) => {
    const { archiveExtras, archiveFragmentExtras, ...rest } = value
    return rest
  }
  const broken = {
    ...dropExtras(stripped),
    messages: stripped.messages.map((item) => ({
      ...dropExtras(item),
      ...(item.files ? { files: item.files.map(dropExtras) } : {}),
      ...(item.blocks ? { blocks: item.blocks.map(dropExtras) } : {}),
    })),
  }
  const text = Object.values(await unpack(env, await env.exportArchive([broken]))).join('\n')
  for (const marker of UNKNOWN_MARKERS) {
    assert.ok(!text.includes(marker), `负控：没有旁路槽时 ${marker} 不可能出现`)
  }
})

test('G1 保留：root 子树外的回答不再被静默丢弃（messages 仍是 2 条、skipped 为空）', async () => {
  await env.resetStores()
  const { skipped } = await importInto(env, await env.exportArchive([orphanAnswerSession('g1-keep')]))
  const local = await env.db.loadSession('g1-keep')
  assert.deepEqual(local.messages.map((item) => `${item.id}:${item.role}`), ['1:user', '2:assistant'])
  assert.equal(local.messages[1].blocks[0].text, '答', '内容一条不丢，文本仍可读')
  assert.equal(local.rootMessageId, '1')
  assert.deepEqual(skipped, [], '保留不是跳过，skipped 必须为空')
})

test('G1 往返：重挂之后树重新连通，再导出时父子关系不再断在原地', async () => {
  await env.resetStores()
  await importInto(env, await env.exportArchive([orphanAnswerSession('g1-tree')]))
  const once = await unpack(env, await env.exportArchive([await env.db.loadSession('g1-tree')]))
  const file = JSON.parse(once['chat_sessions/g1-tree.json'])
  assert.deepEqual(file.messages.map((item) => [item.id, item.parent_id]), [[1, null], [2, 1]])
  assert.equal(file.current_message_id, 1, 'rootMessageId 往返不变')
})

test('G1 负控：整个会话只有一条没有父消息的回答 —— 仍结构化报告为会话级跳过，不悄悄少一条消息', async () => {
  await env.resetStores()
  const result = await importInto(env, archiveOf([sessionFile({ id: 'g1-dead', messages: [message(1, null, 'ASSISTANT', '孤儿回答')] })]))
  const entry = result.skipped.find((item) => item.scope === 'session')
  assert.ok(entry, `必须有一条会话级 skipped：${JSON.stringify(result.skipped)}`)
  assert.equal(entry.sessionId, 'g1-dead')
  assert.equal(entry.reason, 'backupInvalidBranches')
  assert.equal(await env.db.loadSession('g1-dead'), undefined, '不可构造的会话不入库')
})

test('往返保真：消息 id / rootMessageId / model 不再重编号、重映射或归 null', async () => {
  await env.resetStores()
  // 归档里的 id 是不连续的 5 / 9，且记录了模型名：导入后本地就该是 "5" / "9" 和同一个模型
  const sparse = sessionFile({
    id: 'sparse',
    messages: [
      { ...message(5, null, 'USER', '你好'), fragments: [{ type: 'REQUEST', content: '你好' }] },
      { ...message(9, 5, 'ASSISTANT', '答案：你好'), model: 'deepseek-reasoner' },
    ],
  })
  // current_message_id 由 sessionFile 按最后一条算，这里显式写 9 保证分支指向回答
  await importInto(env, archiveOf([{ ...sparse, current_message_id: 9 }]))
  const local = await env.db.loadSession('sparse')
  assert.deepEqual(local.messages.map((item) => item.id), ['5', '9'], 'id 不重排')
  assert.equal(local.rootMessageId, '5')
  assert.equal(local.messages[1].model, 'deepseek-reasoner', 'model 不归 null')

  const back = JSON.parse((await unpack(env, await env.exportArchive([local])))['chat_sessions/sparse.json'])
  assert.deepEqual(back.messages.map((item) => [item.id, item.parent_id]), [[5, null], [9, 5]], '往返后 id/父子不变')
  assert.equal(back.current_message_id, 9, 'rootMessageId 没被重映射成别的编号')
  assert.equal(back.messages[1].model, 'deepseek-reasoner', 'model 原样写回')
})

test('未知片段的未知键与已知键互不覆盖：同一片段上两者共存，导出后各自都在', async () => {
  await env.resetStores()
  const file = sessionFile({
    id: 'both',
    messages: [
      message(1, null, 'USER', 'Q'),
      message(2, 1, 'ASSISTANT', 'A', {
        fragments: [{ type: 'THINK', content: '想', elapsed_secs: 2, future_think: { keep: 1 } }],
      }),
    ],
  })
  await importInto(env, archiveOf([file]))
  const back = JSON.parse((await unpack(env, await env.exportArchive([await env.db.loadSession('both')])))['chat_sessions/both.json'])
  assert.deepEqual(back.messages[1].fragments[0], {
    type: 'THINK',
    content: '想',
    elapsed_secs: 2,
    future_think: { keep: 1 },
  })
})

test('未来格式版本仍然结构化拒绝：v4 / 3.5 不因保留未知内容而放行', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'keep' })]))
  const before = JSON.stringify(await unpack(env, await env.exportArchive([await env.db.loadSession('keep')])))
  for (const version of [4, 3.5]) {
    await rejectsWithKey(assert, env, () => importInto(env, archiveOf([unknownRichSession()], { version })), 'backupNewerVersion')
  }
  const after = JSON.stringify(await unpack(env, await env.exportArchive([await env.db.loadSession('keep')])))
  assert.equal(after, before, '拒绝不污染正式库')
})

test('E10 现有文本可读：未知片段占位不影响同消息已知块，也不会被当成正文', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([unknownRichSession('readable')]))
  const local = await env.db.loadSession('readable')
  const blocks = local.messages[1].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['thinking', 'opaque', 'text'])
  assert.equal(blocks.at(-1).text, '答案：你好 🙂')
  assert.equal(blocks.at(-1).type, 'text', '不透明块不并入正文')
  assert.ok(local.messages[0].content === '你好')
  assert.deepEqual(Object.keys(local).sort(), SESSION_KEYS)
})
