// [layer: unit | 依赖: fake-indexeddb | 耗时: <10s]
// P3-h：旧版本归档兼容。仓库内没有 v3 以前的格式定义（history/README 只描述 v3；tests/fixtures 无旧版夹具），
// 所以「旧版」按两类可构造的样本验证：
//   (a) formatVersion < 3（2/1/0）：现状 = 结构化拒绝 backupInvalidVersion，不污染（见 KD-H6：与 E10「旧档完整导入」不一致）；
//   (b) v3 里「可选字段尚未出现」的最早形态（无 status / stage_id / snippet / site_name / pattern / site_icon）：必须完整无损导入，
//       且重新导出为当前版本、固定点稳定。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3h-legacy-shape.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importInto, rawDump, rejectsWithKey, setupP3hEnv, unpack } from '../helpers/p3h-env.mjs'
import { archiveOf } from '../fixtures/p3h/archive.mjs'
import { message, sessionFile } from '../fixtures/domain05/archive.mjs'

const env = await setupP3hEnv()
const plain = (v) => JSON.parse(JSON.stringify(v))

const earliestShape = () => sessionFile({
  id: 'old-shape',
  messages: [
    message(1, null, 'USER', '老问题'),
    message(2, 1, 'ASSISTANT', '', { fragments: [
      { type: 'THINK', content: '想', elapsed_secs: null },
      { type: 'TOOL_SEARCH', queries: ['q1', 'q2'], results: [{ url: 'https://a.test/', title: 'A', snippet: 's', published_at: null, site_name: null }] },
      { type: 'TOOL_OPEN', status: 'FINISHED', url: 'https://a.test/', title: 'A', published_at: null },
      { type: 'TOOL_FIND', status: 'FINISHED' },
      { type: 'RESPONSE', content: '老回答' },
    ] }),
  ],
})

const regenerate = async (file) => {
  await env.resetStores()
  const result = await importInto(env, file)
  const session = await env.db.loadSession('old-shape')
  return { result, session, blob: await env.exportArchive([session]) }
}

test('(b) 最早形态 v3：完整导入（无跳过），文本/搜索结果/思考保留', async () => {
  const { result, session } = await regenerate(archiveOf([earliestShape()]))
  assert.deepEqual(result.skipped, [])
  const blocks = session.messages[1].blocks
  assert.equal(blocks.at(-1).text, '老回答')
  assert.ok(blocks.some((b) => b.type === 'thinking' && b.thinking === '想'))
  const search = blocks.find((b) => b.type === 'web_search_tool_result')
  assert.equal(search.content[0].url, 'https://a.test/')
})

test('(b) 最早形态 v3：重新导出为当前版本，且再导入再导出固定点稳定（逐字节）', async () => {
  const first = await regenerate(archiveOf([earliestShape()]))
  const j1 = await unpack(env, first.blob)
  assert.equal(JSON.parse(j1['manifest.json']).export_format_version, 3)
  const second = await regenerate(new File([first.blob], 'g1.zip'))
  assert.deepEqual(await unpack(env, second.blob), j1)
  const frags = JSON.parse(j1['chat_sessions/old-shape.json']).messages[1].fragments
  assert.deepEqual(frags.map((f) => f.type), ['THINK', 'TOOL_SEARCH', 'TOOL_OPEN', 'TOOL_FIND', 'RESPONSE'])
})

test('(a) 旧版本号（2 / 1 / 0）：结构化拒绝 backupInvalidVersion，正式库与暂存不污染 [KD-H6]', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'keep' })]))
  const before = JSON.stringify(await rawDump())
  for (const version of [2, 1, 0]) {
    await rejectsWithKey(assert, env, () => importInto(env, archiveOf([earliestShape()], { version })), 'backupInvalidVersion')
  }
  assert.equal(JSON.stringify(await rawDump()), before)
})

test('负控：最早形态缺失一个片段（TOOL_FIND 缺必填 status 被丢）时，片段类型断言必须变红', async () => {
  const damaged = earliestShape()
  delete damaged.messages[1].fragments[3].status
  const { blob } = await regenerate(archiveOf([plain(damaged)]))
  const types = JSON.parse((await unpack(env, blob))['chat_sessions/old-shape.json']).messages[1].fragments.map((f) => f.type)
  assert.throws(() => assert.deepEqual(types, ['THINK', 'TOOL_SEARCH', 'TOOL_OPEN', 'TOOL_FIND', 'RESPONSE']))
})
