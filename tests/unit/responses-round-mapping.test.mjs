// [layer: unit | 依赖: 无（纯函数） | 耗时: <200ms]
// 定向：ChatRoundRequest(+四段式装配结果) → RoundRequest 的纯映射。
//
// 要证明的四件事：
//   1. **沿用真实 payload 语义**：段 0+1 → instructions、段 2+3 → input、role 原样；
//      附件正文（「【附件：名称】\n正文」）逐字搬运，不重解析、不改写。
//   2. **不新增 Files API**：产出的 JSON 里没有任何 file_id / file / image_url / serverId。
//   3. **delta 是 full.input 的后缀**（continuation.ts:70 的硬要求）。
//   4. **缺信息就保守全量**：lineage 缺省 / prefix / thinking / search 一律 delta 为空，
//      并留下对应 note；不猜。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const mapping = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundMapping.ts')
const { instructionsOf, inputItemsOf } = mapping
const { mapRoundRequest, deltaItemsOf } = await import('../helpers/stateful-responses-mapping.mjs')

const KEY = { accountId: 'acct-1', endpointId: 'ep-1', sessionId: 'sess-1', branchId: 'branch-1' }

// 附件已经解析完、正文已注入的提问（`composeUserTextWithAttachments` 的产出形态）
const QUESTION_WITH_ATTACHMENT = '【附件：note.txt】\n附件正文 K7Q2M9XZ4T1L8W3R5V6B0N2C9F4D7H1J\n\n这份文件说了什么'

const assembled = () => ({
  segments: {
    system: [{ role: 'system', content: '你是鲸落助手' }],
    epochs: [
      { role: 'system', content: '【纪元摘要】此前讨论过部署' },
      { role: 'system', content: '' },
    ],
    hotWindow: [
      { role: 'user', content: '历史问题' },
      { role: 'assistant', content: '历史回答' },
    ],
    input: [{ role: 'user', content: QUESTION_WITH_ATTACHMENT }],
  },
})

const request = (overrides = {}) => ({
  context: {
    history: [{ id: 'm1', role: 'user', content: '历史问题' }],
    question: { id: 'm2', role: 'user', content: '这份文件说了什么', files: [] },
    ...overrides.context,
  },
  switches: { model: 'deepseek-chat', thinking: false, search: false, ...overrides.switches },
})

const base = (extra = {}) => ({
  request: request(),
  assembled: assembled(),
  key: KEY,
  model: 'deepseek-chat',
  ...extra,
})

const noteCodes = (result) => result.notes.map((note) => note.code)

test('MAP-A1 段 0+段 1 → instructions（空串丢弃、\\n\\n 连接）', () => {
  assert.equal(instructionsOf(assembled()), '你是鲸落助手\n\n【纪元摘要】此前讨论过部署')
})

test('MAP-A2 段 2+段 3 → input，顺序与 role 原样，system 不进 input', () => {
  const items = inputItemsOf(assembled())
  assert.deepEqual(
    items.map((item) => item.role),
    ['user', 'assistant', 'user'],
  )
  assert.ok(
    items.every((item) => item.role !== 'system'),
    'system 必须只走 instructions，不能混进 input',
  )
  assert.equal(items[2].content, QUESTION_WITH_ATTACHMENT)
})

test('MAP-A3 附件注入正文逐字保留（不重解析、不加前后缀）', () => {
  const { round } = mapRoundRequest(base({ allowIncremental: true }))
  const last = round.full.input[round.full.input.length - 1]
  assert.equal(last.content, QUESTION_WITH_ATTACHMENT)
  assert.ok(last.content.includes('【附件：note.txt】'))
  assert.ok(last.content.includes('K7Q2M9XZ4T1L8W3R5V6B0N2C9F4D7H1J'), '正文里的指纹必须原样在里面')
})

test('MAP-A4 不新增 Files API：产出里没有任何文件块字段', () => {
  const { round } = mapRoundRequest(base({ allowIncremental: true }))
  const text = JSON.stringify(round)
  for (const forbidden of ['file_id', '"file"', 'files', 'image_url', 'input_file', 'serverId', 'attachment_id']) {
    assert.ok(!text.includes(forbidden), `产出里不该出现 ${forbidden}`)
  }
})

test('MAP-A5 delta 必须是 full.input 的后缀（prepare 的硬要求）', () => {
  const { round } = mapRoundRequest(base({ allowIncremental: true }))
  assert.ok(round.delta.length > 0)
  assert.deepEqual(round.full.input.slice(round.full.input.length - round.delta.length), round.delta)
  assert.deepEqual(round.delta, deltaItemsOf(assembled()))
})

test('MAP-A6 lineage 缺省 → 不发增量，并留 lineage 差口 note', () => {
  const result = mapRoundRequest(base())
  assert.equal(result.round.lineage, 'continue')
  assert.deepEqual(result.round.delta, [])
  assert.deepEqual(noteCodes(result), ['lineage-not-expressed'])
  assert.equal(result.round.full.input.length, 3, 'full 仍然完整（全量的语义不受影响）')
})

test('MAP-A7 allowIncremental + lineage:continue → 才发增量', () => {
  const result = mapRoundRequest(base({ allowIncremental: true, lineage: 'continue' }))
  assert.equal(result.round.delta.length, 1)
  assert.deepEqual(result.notes, [])
})

test('MAP-A8 续写（context.prefix）→ delta 为空 + prefix-forces-full', () => {
  const result = mapRoundRequest(
    base({ allowIncremental: true, request: request({ context: { prefix: { id: 'm9', role: 'assistant' } } }) }),
  )
  assert.deepEqual(result.round.delta, [])
  assert.ok(noteCodes(result).includes('prefix-forces-full'))
})

test('MAP-A9 thinking 开关 → delta 为空 + thinking-forces-full（RequestSemantics 表达不了）', () => {
  const result = mapRoundRequest(
    base({ allowIncremental: true, request: request({ switches: { thinking: true } }) }),
  )
  assert.deepEqual(result.round.delta, [])
  assert.ok(noteCodes(result).includes('thinking-forces-full'))
})

test('MAP-A10 search 开关 → delta 为空 + search-forces-full', () => {
  const result = mapRoundRequest(base({ allowIncremental: true, request: request({ switches: { search: true } }) }))
  assert.deepEqual(result.round.delta, [])
  assert.ok(noteCodes(result).includes('search-forces-full'))
})

test('MAP-A11 lineage 非 continue → 原样透传且不发增量（编辑/重生成/切分支都不许续旧链）', () => {
  for (const lineage of ['edit', 'regenerate', 'branch-switch']) {
    const result = mapRoundRequest(base({ allowIncremental: true, lineage }))
    assert.equal(result.round.lineage, lineage)
    assert.deepEqual(result.round.delta, [])
  }
})

test('MAP-A12 semantics 只含 model/instructions/tools，且 tools 缺省时不留空键', () => {
  const plain = mapRoundRequest(base({ allowIncremental: true }))
  assert.deepEqual(plain.round.semantics, {
    model: 'deepseek-chat',
    instructions: '你是鲸落助手\n\n【纪元摘要】此前讨论过部署',
  })
  assert.equal('tools' in plain.round.semantics, false)

  const tools = [{ type: 'web_search' }]
  const withTools = mapRoundRequest(base({ allowIncremental: true, tools }))
  assert.equal(withTools.round.semantics.tools, tools, 'tools 原样透传（参与指纹）')
})

test('MAP-A13 空 input 段 → delta 为空，不抛', () => {
  const empty = assembled()
  empty.segments.input = []
  const result = mapRoundRequest(base({ allowIncremental: true, assembled: empty }))
  assert.deepEqual(result.round.delta, [])
  assert.equal(result.round.full.input.length, 2)
})

test('MAP-A14 纯函数：不改入参（深冻结后仍可调用），同输入两次结果深相等，key/stream 原样', () => {
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child)
      Object.freeze(value)
    }
    return value
  }
  const frozen = deepFreeze(base({ allowIncremental: true }))
  const first = mapRoundRequest(frozen)
  const second = mapRoundRequest(deepFreeze(base({ allowIncremental: true })))
  assert.deepEqual(first, second)
  assert.deepEqual(first.round.key, KEY)
  assert.equal(first.round.full.stream, true)
  assert.equal(first.round.full.model, 'deepseek-chat')
  assert.equal('previous_response_id' in first.round.full, false, 'previous_response_id 只能由 SDK 填')
})
