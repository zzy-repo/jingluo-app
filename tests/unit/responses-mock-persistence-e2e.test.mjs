// [layer: unit/integration（in-process） | 依赖: 真 runRound + 真 ResponsesGateway + 本地 mock SR 服务 | 耗时: <1s]
// 定向：**客户端真链路** E2E ——
//
//   runRound（权威落盘）→ ResponsesTransport（deferCommit + settleTerminal）
//     → ResponsesGateway（延后提交 / pending 账本 / 失效重建）
//       → 本地 mock「OpenAI Responses」服务（**有状态、真持久化** response id）
//
// mock 的关键点：它不是「按次回一段固定帧」，而是像真 SR 一样**记住**发出去的 response id，
// 并且对 `previous_response_id` 做存在性校验（引用不存在的 id ⇒ 400）。这样「第二轮真的带了
// 第一轮的 id」才是有意义的断言，而不是自说自话。
//
// 全部本地：无真实端点、无真实账号 / Key（mock 记录里断言**没有任何 authorization 头**）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation, planPorts } from '../helpers/responses-test-bits.mjs'

installTsResolve()

const { ResponsesContinuationSdk, ResponsesGateway } = await loadTsModule(
  'src/services/api/responses/index.ts',
)
const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { toMessageItems } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')
const { createResponsesRoundRequest } = await import('../helpers/stateful-responses-transport.mjs')
// ─────────────────────────── 本地 mock（有状态） ───────────────────────────

const sseOf = (frames) => {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
      controller.close()
    },
  })
}

const createOpenAiMock = ({ onCall, framesOf } = {}) => {
  /** 已落库的 response：真 SR 里这份存在服务端 Redis，这里存在内存 */
  const stored = new Map()
  const calls = []

  const fetchImpl = async (url, init) => {
    const index = calls.length + 1
    const body = JSON.parse(init.body)
    const previous = body.previous_response_id ?? null
    calls.push({
      index,
      url,
      model: body.model,
      previous,
      inputLength: Array.isArray(body.input) ? body.input.length : null,
      stream: body.stream === true,
      sentAuthorization: 'authorization' in init.headers,
    })
    if (typeof onCall === 'function') onCall(index, calls.at(-1))

    // 真 SR 语义：引用一个不存在的 response ⇒ 4xx（不是「忽略它当没传」）
    if (previous !== null && !stored.has(previous)) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'previous_response_id not found' } }),
        body: null,
      }
    }

    const id = `resp_${index}`
    const text = `答案${index}`
    stored.set(id, { id, previous, output_text: text })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id, output_text: text, status: 'completed' }),
      body: sseOf(framesOf?.(id) ?? [
        { type: 'response.created', response: { id, model: body.model } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
        { type: 'response.output_text.delta', output_index: 0, delta: text },
        { type: 'response.output_text.done', output_index: 0 },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
        { type: 'response.completed', response: { id, usage: {} } },
      ]),
    }
  }

  return { stored, calls, fetchImpl }
}

// ─────────────────────────── 客户端装配（真 runRound） ───────────────────────────

const buildStack = (options = {}) => {
  const mock = createOpenAiMock(options)
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  const gateway = new ResponsesGateway({
    baseUrl: 'http://sr.mock.local',
    sdk,
    fetchImpl: mock.fetchImpl,
    stream: true,
  })
  const diags = []
  const keys = []
  const build = createResponsesRoundRequest({
    baseSystemPrompt: 'SYS',
    readCustomPrompt: () => '',
    readAccountId: () => 'acct-local',
    readEndpointId: () => 'sr-mock',
    resolveEndpoint: async () => ({ baseUrl: 'http://sr.mock.local', model: 'deepseek-chat' }),
    log: () => undefined,
  })
  const transport = createResponsesChatTransport({
    gateway,
    toRoundRequest: async (request) => {
      const round = await build(request)
      keys.push(round.key)
      return round
    },
    diagnostic: (event, detail) => diags.push([event, detail]),
  })
  return { mock, sdk, transport, diags, keys }
}

const portsOf = ({ transport, saves = [], cancel }) => ({
  store: {
    saveSession: async (session) => {
      saves.push(session)
      if (portsOf.failOnSave !== 0 && saves.length === portsOf.failOnSave) throw new Error('disk-full')
    },
  },
  registry: { begin: () => true, end: () => {} },
  transport,
  newCancellation: () => cancel ?? cancellation(),
  plan: planPorts(),
  canContinue: () => false,
})
portsOf.failOnSave = 0

const settledOf = (diags) => diags.filter(([event]) => event === 'round-settled').map(([, detail]) => detail)

// ─────────────────────────── 用例 ───────────────────────────

const textPart = (text) => ({ type: 'output_text', text })
const messageItem = (...parts) => ({ type: 'message', content: parts.map(textPart) })
const textFrame = (type, fields, content_index = 0) => ({
  type: `response.output_text.${type}`, output_index: 1, content_index, ...fields,
})

for (const type of ['completed', 'incomplete', 'eof']) {
  test(`Responses ${type}: reconcile indexed final text and persist the real terminal outcome`, async () => {
    const complete = '前缀和句尾。'
    const second = '第二块。'
    const stack = buildStack({ framesOf: (id) => [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message' } },
      textFrame('delta', { delta: '前缀' }),
      textFrame('done', { text: '前缀' }),
      textFrame('done', { text: second }, 1),
      ...(type === 'eof' ? [] : [{
        type: `response.${type}`,
        response: {
          id, status: type,
          output: [{ type: 'reasoning' }, messageItem(complete, second)],
          ...(type === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        },
      }]),
    ] })
    const saves = []
    const result = await runRound(portsOf({ transport: stack.transport, saves }),
      planSend({ session: null, text: '问题', files: [] }, planPorts()))
    assert.equal(result.ok, true)
    const persisted = saves.at(-1).messages.at(-1)
    assert.equal(persisted.id, result.value.reply.id)
    assert.equal(persisted.status, result.value.reply.status)
    assert.deepEqual(persisted.blocks, result.value.reply.blocks)
    const expected = [type === 'eof' ? '前缀' : complete, second]
    assert.deepEqual(persisted.blocks.filter((block) => block.type === 'text').map((block) => block.text), expected)
    assert.equal(persisted.status, type === 'completed' ? 'done' : 'error')
    const projected = toMessageItems(saves.at(-1)).at(-1)
    assert.equal(projected.text, expected.join(''))
    assert.equal(projected.status, persisted.status)
    assert.equal(Boolean(stack.sdk.inspect(stack.keys.at(-1))), type === 'completed')
  })
}

test('MOCK-1 两轮真持久化：第二轮带第一轮 mock 分配的 id，且只发本轮新增', async () => {
  const stack = buildStack()
  const ports = portsOf({ transport: stack.transport })
  const plan = planPorts()

  const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
  assert.equal(first.ok, true)
  assert.equal(stack.mock.calls.length, 1)
  assert.equal(stack.mock.calls[0].previous, null, '第一轮没有可续的点')
  assert.equal(stack.mock.stored.has('resp_1'), true, 'mock 侧真的落了一条 response')
  assert.equal(settledOf(stack.diags)[0].reason, 'committed')

  const second = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
  )
  assert.equal(second.ok, true)
  assert.equal(stack.mock.calls.length, 2)
  assert.equal(stack.mock.calls[1].previous, 'resp_1', '第二轮必须引用 mock 真实分配的 id')
  assert.equal(stack.mock.calls[1].inputLength, 1, '增量只发本轮新增那一项')
  assert.equal(stack.mock.stored.get('resp_2').previous, 'resp_1', 'mock 也记下了续接关系')

  for (const call of stack.mock.calls) {
    assert.equal(call.sentAuthorization, false, '本地 mock 不该收到任何认证头')
  }
})

test('MOCK-2 回滚：终态落盘失败 → 旧点被清 → 下一轮不带 previous_response_id', async () => {
  const stack = buildStack()
  const saves = []
  const ports = portsOf({ transport: stack.transport, saves })
  const plan = planPorts()

  const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
  assert.equal(first.ok, true)
  assert.ok(stack.sdk.inspect(stack.keys.at(-1)), '第一轮成功后有续接点')

  portsOf.failOnSave = 4 // 第二轮：启动落盘(3) 成功、终态落盘(4) 失败
  const second = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
  )
  portsOf.failOnSave = 0
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'chat-store-failed')
  assert.equal(settledOf(stack.diags).at(-1).persisted, false)
  assert.equal(settledOf(stack.diags).at(-1).reason, 'not-persisted', 'SDK 按既有语义拒绝推进')
  assert.equal(stack.sdk.inspect(stack.keys.at(-1)), undefined, '旧续接点必须被清掉')

  const third = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题三', files: [] }, plan),
  )
  assert.equal(third.ok, true)
  assert.equal(stack.mock.calls.at(-1).previous, null, '失败之后不许续')
  assert.equal(stack.mock.calls.at(-1).inputLength, 3, '全量：历史 2 项 + 本轮 1 项')
})

test('MOCK-3 取消：本轮 stopped，下一轮不引用被取消那一轮的 response', async () => {
  const cancel = cancellation()
  const stack = buildStack({ onCall: (index) => { if (index === 2) cancel.fire() } })
  const ports = portsOf({ transport: stack.transport, cancel })
  const plan = planPorts()

  const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
  assert.equal(first.ok, true)

  const second = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
  )
  assert.equal(second.ok, true)
  assert.equal(second.value.status, 'stopped')

  const third = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题三', files: [] }, plan),
  )
  assert.equal(third.ok, true)
  assert.notEqual(stack.mock.calls.at(-1).previous, 'resp_2', '取消这一轮不许变成续接点')
})

test('MOCK-4 陈旧结算：后一轮先结算，前一轮的句柄只剩 stale-pending，且不重发', async () => {
  const stack = buildStack()
  const reqA = {
    context: { history: [], question: { id: 'q-a', role: 'user', content: 'A' }, sessionId: 'sess' },
    switches: { model: 'deepseek-chat' },
  }
  const reqB = {
    context: {
      history: [{ id: 'q-a', role: 'user', content: 'A' }],
      question: { id: 'q-b', role: 'user', content: 'B' },
      sessionId: 'sess',
    },
    switches: { model: 'deepseek-chat' },
  }

  const roundA = stack.transport.stream(reqA, cancellation())
  const roundB = stack.transport.stream(reqB, cancellation())
  for await (const _event of roundA) {
    // 消费
  }
  for await (const _event of roundB) {
    // 消费
  }
  await roundB.settleTerminal({ persisted: true, status: 'done' })
  await roundA.settleTerminal({ persisted: true, status: 'done' })

  assert.deepEqual(
    settledOf(stack.diags).map((detail) => detail.reason),
    ['committed', 'stale-pending'],
  )
  assert.equal(stack.mock.calls.length, 2, '被拒的陈旧句柄不会多打一次网络')
})
