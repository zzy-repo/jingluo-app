// [layer: unit/integration | 依赖: 真 ResponsesGateway + 真 ResponsesContinuationSdk + 可控 fetch/store | 耗时: <1s]
// 定向：**合并态**的增量续接闭环。
//
// 这一段刻意用真 SDK（`packages/responses-sdk`）+ 假 fetch / 假 store，而不是复刻语义：
//   · 真 `ResponsesGateway`（延后提交、pending 账本、失效重建都在里面）；
//   · 真 `ResponsesContinuationSdk({ enabled: true })`（续接点、指纹、拒绝原因都在里面）；
//   · 真 `runRound`（权威落盘 + `settleTerminal` 接线）；
//   · 测试宿主的续接映射（复用生产的无状态输入构造）。
//
// 已知缺口（撞到但**没改 SDK**，交 sdk-protocol-audit 判定）：流式分支下假 fetch 返回
// HTTP 500 且 body 为 null 时，网关把它当成「空流正常结束」，本轮被判 done（没有校验
// response.ok）。所以「服务端报错 → 本轮 error」这条在本文件里测不出来，改为由
// E2E-2（真实终态落盘失败）覆盖「失败之后下一轮回到全量」。
//
// 用流式请求（与产品链路一致）：假 fetch 直接吐 Responses SSE 帧。这样事件真的流过
// `onEvent` → `applyEvent`，宿主落盘的正文与 SDK 记的 `nextInput` 是同一份文本 ——
// 非流式下根本没有事件，回复正文为空，下一轮必然 `history-mismatch`（第一版就踩过）。
//
// 不声称真机 E2E：没有真 SR 端点、没有 React Native。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation, planPorts } from '../helpers/responses-test-bits.mjs'

installTsResolve()

const { ResponsesContinuationSdk, ResponsesGateway } = await loadTsModule(
  'src/services/api/responses/index.ts',
)
const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { getReplyText } = await loadTsModule('src/services/chat/pure/reply.ts')
const { mapRoundRequest } = await import('../helpers/stateful-responses-mapping.mjs')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')
const { outboundModelOf, outboundToolsOf } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesOutbound.ts',
)
const { createResponsesRoundRequest } = await import('../helpers/stateful-responses-transport.mjs')

const KEY = { accountId: 'acct', endpointId: 'ep', sessionId: 'sess', branchId: 'br' }

/** 与 `buildContextPayload`（chatDeps.ts:542-549）同一口径：assistant 取 `getReplyText`。 */
const assembledOf = (request) => ({
  segments: {
    system: [{ role: 'system', content: 'SYS' }],
    epochs: [],
    hotWindow: request.context.history.map((message) => ({
      role: message.role,
      content: message.role === 'user' ? message.content : getReplyText(message),
    })),
    input: [{ role: 'user', content: request.context.question.content }],
  },
})

const roundOf = (request) =>
  mapRoundRequest({
    request,
    assembled: assembledOf(request),
    key: KEY,
    model: 'deepseek-chat',
    allowIncremental: true,
  }).round

/** 可控 fetch：流式 Responses SSE。`failOn` 让第 N 次调用返回 HTTP 500。 */
const sse = (frames) => {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
      controller.close()
    },
  })
}

const makeFetch = ({ failOn = 0, onCall } = {}) => {
  const calls = []
  let seq = 0
  const fetchImpl = async (url, init) => {
    const index = calls.length + 1
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
    if (typeof onCall === 'function') onCall(index)

    const id = `resp-${(seq += 1)}`
    if (failOn === index) {
      return { ok: false, status: 500, text: async () => 'sr-boom', body: null }
    }
    const frames = [
      { type: 'response.created', response: { id, model: 'deepseek-chat' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: `答案${index}` },
      { type: 'response.output_text.done', output_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
      { type: 'response.completed', response: { id, usage: {} } },
    ]
    return {
      ok: true,
      status: 200,
      text: async () => '',
      body: sse(frames),
    }
  }
  return { calls, fetchImpl }
}

const buildStack = ({ failOn, onCall } = {}) => {
  const { calls, fetchImpl } = makeFetch({ failOn, onCall })
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  const gateway = new ResponsesGateway({ baseUrl: 'http://sr.test', sdk, fetchImpl })
  const diags = []
  // 生产实例：与装配层将要接的是同一个函数（不是测试里另写一份）
  const build = createResponsesRoundRequest({
    baseSystemPrompt: 'SYS',
    readCustomPrompt: () => '',
    readAccountId: () => 'acct',
    readEndpointId: () => 'ep',
    resolveEndpoint: async () => ({ baseUrl: 'http://sr.test', model: 'deepseek-chat' }),
    log: () => undefined,
  })
  const keys = []
  const transport = createResponsesChatTransport({
    gateway,
    toRoundRequest: async (request) => {
      const round = await build(request)
      keys.push(round.key)
      return round
    },
    diagnostic: (event, detail) => diags.push([event, detail]),
  })
  return { calls, transport, diags, sdk, keys }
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

const settled = (diags) => diags.filter(([event]) => event === 'round-settled').map(([, detail]) => detail)

test('E2E-1 第一轮真落盘 → 第二轮实际发 previous_response_id，且只发本轮新增', async () => {
  const stack = buildStack()
  const ports = portsOf({ transport: stack.transport })
  const plan = planPorts()

  const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
  assert.equal(first.ok, true)
  assert.equal(stack.calls.length, 1)
  assert.equal(stack.calls[0].body.previous_response_id, undefined, '第一轮没有可续的点')
  assert.equal(stack.calls[0].body.input.length, 1)
  assert.equal(settled(stack.diags)[0].reason, 'committed', '落盘成功才推进')

  const second = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
  )
  assert.equal(second.ok, true)
  assert.equal(stack.calls.length, 2)
  const secondRound = settled(stack.diags)[1]
  assert.equal(
    `${secondRound.mode}/${secondRound.preparedReason}`,
    'incremental/continue',
    '第二轮必须被判为增量（否则下面的 previous_response_id 无从谈起）',
  )
  assert.equal(stack.calls[1].body.previous_response_id, 'resp-1', '第二轮必须带上一轮真落盘后的 id')
  assert.equal(stack.calls[1].body.input.length, 1, '增量只发本轮新增那一项')
  assert.equal(settled(stack.diags)[1].reason, 'committed')
})

test('E2E-2 终态落盘失败 → 旧续接点被清掉，下一轮回到全量', async () => {
  const stack = buildStack()
  const saves = []
  const ports = portsOf({ transport: stack.transport, saves })
  const plan = planPorts()

  const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
  assert.equal(first.ok, true)
  assert.ok(stack.sdk.inspect(stack.keys.at(-1)), '第一轮成功后有续接点')

  // 第二轮：启动落盘（第 3 次）成功、终态落盘（第 4 次）失败
  portsOf.failOnSave = 4
  const second = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
  )
  portsOf.failOnSave = 0
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'chat-store-failed')
  assert.equal(settled(stack.diags).at(-1).persisted, false, '交出去的是真实结论')
  assert.equal(settled(stack.diags).at(-1).reason, 'not-persisted', 'SDK 按既有语义拒绝')
  assert.equal(stack.sdk.inspect(stack.keys.at(-1)), undefined, '旧续接点必须被清掉')

  const third = await runRound(
    ports,
    planSend({ session: first.value.session, text: '问题三', files: [] }, plan),
  )
  assert.equal(third.ok, true)
  assert.equal(stack.calls.at(-1).body.previous_response_id, undefined, '失败之后不许续')
  assert.equal(stack.calls.at(-1).body.input.length, 3, '全量：历史 2 项 + 本轮 1 项')
})

test('E2E-3 取消 → 本轮 stopped，下一轮回到全量', async () => {
  const cancel = cancellation()
  const stack = buildStack({
    onCall: (index) => {
      if (index === 2) cancel.fire()
    },
  })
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
  // 关键性质：被取消的这一轮**不许**把自己变成新续接点（resp-2）。
  // 上一轮那个仍然自洽的点是否保留，是 SDK 策略，不在本测试的断言范围。
  assert.notEqual(stack.calls.at(-1).body.previous_response_id, 'resp-2', '取消这一轮不许推进续接点')
})

test('E2E-5 重入：晚到的收尾拿到 stale-pending，不会写歪续接点', async () => {
  const stack = buildStack()
  const plan = planPorts()
  const reqA = {
    context: { history: [], question: { id: 'q-a', content: 'A' }, sessionId: 'sess' },
    switches: { model: 'deepseek-chat' },
  }
  // 同一个根 turn + 同一个会话 ⇒ 同一个续接 scope，才谈得上「后到的句柄作废」
  const reqB = {
    context: {
      history: [{ id: 'q-a', role: 'user', content: 'A' }],
      question: { id: 'q-b', content: 'B' },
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

  const reasons = settled(stack.diags).map((detail) => detail.reason)
  assert.deepEqual(reasons, ['committed', 'stale-pending'], '后一轮已提交，前一轮的句柄只剩作废')
  assert.equal(stack.calls.length, 2, 'A 被拒也没多打一次网络')
})

// ─────── 共用判定（默认路径与 Responses 路径同一份：responsesOutbound.ts） ───────

test('OUT-1 outboundModelOf：端点配了就覆盖，空白按没配处理', () => {
  assert.equal(outboundModelOf('deepseek-reasoner', 'fallback'), 'deepseek-reasoner')
  assert.equal(outboundModelOf(undefined, 'fallback'), 'fallback')
  assert.equal(outboundModelOf('', 'fallback'), 'fallback')
  assert.equal(outboundModelOf('   ', 'fallback'), 'fallback')
})

test('OUT-2 outboundToolsOf：条件不成立时不求值（惰性），成立才取', () => {
  let calls = 0
  const make = () => {
    calls += 1
    return [{ type: 'web_search' }]
  }
  assert.equal(outboundToolsOf(false, make), undefined)
  assert.equal(calls, 0, '条件不成立时不得调用 make（原实现就是惰性的）')
  assert.deepEqual(outboundToolsOf(true, make), [{ type: 'web_search' }])
  assert.equal(calls, 1)
})
