// [layer: unit | 依赖: 无（无网络、无磁盘） | 耗时: <300ms]
// 定向：实验路径与默认路径的 **prompt / system 输入完全同一份**。
//
// 断言对象是「两条路径各自吃到的装配材料」，不是我自己另写的一份期望值：
// 期望值由同一个 `buildContextPayload` 现场算出，再与 `createResponsesRoundRequest` 的产物比对。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { buildContextPayload, resolveCustomPromptReader } = await loadTsModule(
  'apps/mobile/src/shell/adapters/chatDeps.ts',
)
const { createResponsesRoundRequest } = await import('../helpers/stateful-responses-transport.mjs')

const SESSION = 'sess-1'

const requestOf = (text = '问题一') => ({
  context: {
    history: [],
    question: { id: `q-${text}`, role: 'user', content: text, files: [] },
    sessionId: SESSION,
  },
  switches: { model: 'deepseek-chat', thinking: false, search: false },
})

const builderOf = ({ baseSystemPrompt, readCustomPrompt, log = () => undefined }) =>
  createResponsesRoundRequest({
    readAccountId: () => 'acct',
    readEndpointId: () => 'ep',
    resolveEndpoint: async () => ({ baseUrl: 'https://sr-lab.test/v1', model: 'deepseek-chat' }),
    readCustomPrompt,
    ...(baseSystemPrompt === undefined ? {} : { baseSystemPrompt }),
    log,
  })

/** 默认路径那一份：同一个 `buildContextPayload`，同一个 customPrompt 口径。 */
const defaultAssembled = async (request, { baseSystemPrompt, readCustomPrompt }) => {
  const custom = (readCustomPrompt?.() ?? '').trim()
  return await buildContextPayload({
    request,
    attachments: undefined,
    log: () => undefined,
    customPrompt: custom === '' ? undefined : custom,
    baseSystemPrompt,
    sessionId: SESSION,
    compaction: undefined,
  })
}

const instructionsOf = (assembled) =>
  [...assembled.segments.system, ...assembled.segments.epochs]
    .map((message) => message.content)
    .filter((text) => text !== '')
    .join('\n\n')

test('PAR-A1 系统段逐字对等：baseSystemPrompt + 自定义提示词，顺序与内容都一致', async () => {
  const readCustomPrompt = () => '我的自定义提示词'
  const request = requestOf()
  const assembled = await defaultAssembled(request, {
    baseSystemPrompt: 'BASE-SYSTEM',
    readCustomPrompt,
  })
  const round = await builderOf({ baseSystemPrompt: 'BASE-SYSTEM', readCustomPrompt })(request)

  assert.equal(round.full.instructions, instructionsOf(assembled), '系统段必须逐字相同')
  assert.ok(round.full.instructions.startsWith('BASE-SYSTEM'), '基础系统提示在最前')
  assert.ok(round.full.instructions.endsWith('我的自定义提示词'), '自定义提示词在最后一段')
  assert.equal(
    round.full.input.at(-1).content,
    assembled.segments.input.at(-1).content,
    '本轮用户输入也必须同源（附件注入只在 buildContextPayload 里做一次）',
  )
})

test('PAR-A2 没有自定义提示词时不多空段（与默认路径同为「仅基础系统提示」）', async () => {
  const readCustomPrompt = () => ''
  const request = requestOf()
  const assembled = await defaultAssembled(request, {
    baseSystemPrompt: 'BASE-SYSTEM',
    readCustomPrompt,
  })
  const round = await builderOf({ baseSystemPrompt: 'BASE-SYSTEM', readCustomPrompt })(request)
  assert.equal(round.full.instructions, 'BASE-SYSTEM')
  assert.equal(round.full.instructions, instructionsOf(assembled))
})

test('PAR-A3 取值器按轮现读：构造时不冻结，改了下一轮就生效（两条路径同时生效）', async () => {
  let current = '第一版'
  const readCustomPrompt = () => current
  const build = builderOf({ baseSystemPrompt: 'BASE', readCustomPrompt })
  const request = requestOf()

  const first = await build(request)
  const firstDefault = await defaultAssembled(request, { baseSystemPrompt: 'BASE', readCustomPrompt })
  current = '第二版'
  const second = await build(request)
  const secondDefault = await defaultAssembled(request, { baseSystemPrompt: 'BASE', readCustomPrompt })

  assert.ok(first.full.instructions.endsWith('第一版'))
  assert.ok(second.full.instructions.endsWith('第二版'))
  assert.equal(first.full.instructions, instructionsOf(firstDefault))
  assert.equal(second.full.instructions, instructionsOf(secondDefault))
})

test('PAR-A4 装配层解析器：给了 override 就用它，没给才回落到内存偏好', () => {
  const mine = () => 'override'
  assert.equal(resolveCustomPromptReader(mine)(), 'override')
  const fallback = resolveCustomPromptReader()
  assert.equal(typeof fallback(), 'string', '回落也必须给出同步字符串，不能抛')
})

test('PAR-A5 日志里不出现提示词正文（只记事件名与结构信息）', async () => {
  const events = []
  const request = requestOf()
  const round = await builderOf({
    baseSystemPrompt: 'BASE-SYSTEM',
    readCustomPrompt: () => '绝不该出现在日志里的正文',
    log: (event, detail) => events.push(JSON.stringify({ event, detail })),
  })(request)

  assert.ok(round.full.instructions.includes('绝不该出现在日志里的正文'), '正文照常进请求')
  for (const line of events) {
    assert.equal(line.includes('绝不该出现在日志里的正文'), false, `日志泄露正文: ${line}`)
  }
})
