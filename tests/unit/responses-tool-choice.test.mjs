import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

/**
 * 内置渠道的联网搜索 = 标准 `tool_choice`，不是本地工具声明。
 *
 * 红绿口径：
 * - 内置渠道（ours）开搜索 → `tool_choice: 'auto'` 且**没有** tools（工具由网关注入、服务端执行）
 * - 内置渠道关搜索 → `tool_choice: 'none'`（网关据此不注入工具 = 零工具调用）
 * - 其它渠道（DeepSeek 官方 / OpenAI 兼容 / Anthropic）行为不变：只有 DeepSeek 扩展工具，从不发 tool_choice
 * - `tool_choice` 参与语义指纹：开关一变，增量链必须退回全量
 */

installTsResolve()
const { createStatelessResponsesRoundRequest } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesRoundRequest.ts',
)
const { ResponsesContinuationSdk } = await loadTsModule('packages/responses-sdk/src/index.ts')

const ask = ({ search = false, model = 'deepseek-v4.1-flash' } = {}) => ({
  context: { history: [], question: { id: 'current', role: 'user', content: 'Now?', files: [] } },
  switches: { model, thinking: false, search },
})

const builder = (providerKind) =>
  createStatelessResponsesRoundRequest({
    resolveEndpoint: async () => ({ baseUrl: 'https://test.invalid/v1', providerKind, protocol: 'openai', model: null }),
  })

test('内置渠道：开搜索只发 tool_choice=auto，不声明任何函数', async () => {
  const body = await builder('ours')(ask({ search: true }))
  assert.equal(body.tool_choice, 'auto')
  assert.equal('tools' in body, false)
})

test('内置渠道：关搜索发 tool_choice=none（网关据此不注入工具）', async () => {
  const body = await builder('ours')(ask({ search: false }))
  assert.equal(body.tool_choice, 'none')
  assert.equal('tools' in body, false)
})

test('DeepSeek 官方渠道不变：仍声明扩展工具，且不发 tool_choice', async () => {
  const on = await builder('deepseek')(ask({ search: true }))
  assert.equal('tool_choice' in on, false)
  assert.deepEqual(on.tools.map((tool) => tool.type), ['deepseek_read_url', 'deepseek_web_search'])
  const off = await builder('deepseek')(ask({ search: false }))
  // 关搜索时该渠道原本就一个 tools 字段都不带（沿用既有行为，本次不改）。
  assert.equal('tools' in off, false)
})

test('OpenAI 兼容 / Anthropic 渠道不变：无工具、无 tool_choice', async () => {
  for (const kind of ['openai', 'anthropic']) {
    const body = await builder(kind)(ask({ search: true }))
    assert.equal('tools' in body, false, kind)
    assert.equal('tool_choice' in body, false, kind)
  }
})

const KEY = { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' }
const msg = (role, content) => ({ role, content })
const roundOf = ({ full, delta, semantics }) => ({ key: KEY, full, delta, semantics, lineage: 'continue' })
const settle = (sdk, prepared, id, nextInput) =>
  sdk.commit({ handle: prepared.handle, responseId: id, persisted: true, status: 'done', nextInput })

test('tool_choice 参与语义指纹：开关一变必须退回全量', () => {
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  const semantics = { model: 'm' }
  const firstInput = [msg('user', 'q1')]
  const first = sdk.prepare(roundOf({
    full: { model: 'm', input: firstInput, tool_choice: 'auto' },
    delta: firstInput,
    semantics,
  }))
  assert.equal(first.mode, 'full')
  settle(sdk, first, 'resp-1', [...firstInput, msg('assistant', 'a1')])

  const next = [msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2')]
  const same = sdk.prepare(roundOf({
    full: { model: 'm', input: next, tool_choice: 'auto' },
    delta: [msg('user', 'q2')],
    semantics,
  }))
  assert.equal(same.mode, 'incremental')
  assert.equal(same.body.tool_choice, 'auto', '增量请求同样带 tool_choice')
  settle(sdk, same, 'resp-2', [...next, msg('assistant', 'a2')])

  const toggled = sdk.prepare(roundOf({
    full: { model: 'm', input: [...next, msg('assistant', 'a2'), msg('user', 'q3')], tool_choice: 'none' },
    delta: [msg('user', 'q3')],
    semantics,
  }))
  assert.equal(toggled.mode, 'full')
  assert.equal(toggled.reason, 'semantics-changed')
  assert.equal(toggled.body.tool_choice, 'none')
})
