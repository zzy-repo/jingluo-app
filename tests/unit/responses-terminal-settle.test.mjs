// [layer: unit | 依赖: 无（假 store / 假 transport / 假 gateway） | 耗时: <300ms]
// 定向：终态落盘回调「按单轮身份关联」的接线。
//
//   A. runRound 级（真 runRound + 假 ChatPorts）——保存成功 / 保存失败 / 取消 / 并发。
//   B. 适配器级（responsesTransport）——每轮一个 stream 实例、互不串轮；
//      与 SDK 的延后提交契约一致：只传 deferCommit、有 pending 就兑现（含失败终态）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation, planPorts } from '../helpers/responses-test-bits.mjs'

installTsResolve()

const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')

// ─────────────────────────── A. runRound 级 ───────────────────────────

/** 假 transport：事件可空，收尾结论记在数组里（一个实例 = 一轮）。 */
const fakeTransport = (options = {}) => {
  const settlements = []
  return {
    settlements,
    transport: {
      stream: (_request, cancel) => ({
        async *[Symbol.asyncIterator]() {
          if (options.onIterate !== undefined) options.onIterate(cancel)
          for (const event of options.events ?? []) yield event
        },
        settleTerminal: async (settlement) => {
          settlements.push(settlement)
        },
      }),
    },
  }
}

const portsOf = ({ transport, cancel, failOnSave = 0, saves = [] }) => ({
  store: {
    saveSession: async (session) => {
      saves.push(session)
      if (failOnSave !== 0 && saves.length === failOnSave) throw new Error('disk-full')
    },
  },
  registry: { begin: () => true, end: () => {} },
  transport,
  newCancellation: () => cancel ?? cancellation(),
  plan: planPorts(),
  canContinue: () => false,
})

const planOf = (text = '你好') => planSend({ session: null, text, files: [] }, planPorts())

test('SET-A1 保存成功 → 收到 {persisted:true, status:done}，结果仍是 ok', async () => {
  const fake = fakeTransport()
  const result = await runRound(portsOf({ transport: fake.transport }), planOf())
  assert.equal(result.ok, true)
  assert.deepEqual(fake.settlements, [{ persisted: true, status: 'done', deliveryVerdict: 'delivered', receivedAnswerChars: 0 }])
})

test('SET-A2 终态保存失败 → 收到 {persisted:false}，且返回 chat-store-failed（不掩盖失败）', async () => {
  const fake = fakeTransport()
  const saves = []
  const result = await runRound(portsOf({ transport: fake.transport, failOnSave: 2, saves }), planOf())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'chat-store-failed')
  assert.equal(saves.length, 2, '第 2 次是终态落盘')
  assert.deepEqual(fake.settlements, [{ persisted: false, status: 'done', deliveryVerdict: 'delivered', receivedAnswerChars: 0 }])
})

test('SET-A3 visible-prefix stop preserves exact multi-block UI prefix and cancels remaining SSE', async () => {
  const cancel = cancellation()
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world — full SSE tail' } },
    { type: 'content_block_stop', index: 1 },
  ]
  let consumed = 0
  const transport = {
    stream: (_request, _token) => ({
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          consumed += 1
          yield event
          if (consumed === 5) {
            cancel.fire('Hello wor')
          }
          if (cancel.cancelled) {
            return
          }
        }
      },
      settleTerminal: async () => {},
    }),
  }
  const saves = []
  const result = await runRound({ ...portsOf({ transport, cancel, saves }), store: { saveSession: async (session) => saves.push(session) } }, planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.equal(result.value.reply.blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'Hello wor')
  assert.equal(saves.at(-1).messages.at(-1).blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'Hello wor')
  assert.ok(consumed < events.length, 'cancel stops consuming the remaining SSE stream')
})

test('SET-A3c invalid visible prefix fails closed for initial reply (never persists hidden SSE tail)', async () => {
  const cancel = cancellation()
  const fake = fakeTransport({
    events: [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'private tail' } },
      { type: 'content_block_stop', index: 0 },
    ],
    onIterate: (token) => token.fire('not-a-prefix'),
  })
  const saves = []
  const result = await runRound({ ...portsOf({ transport: fake.transport, cancel }), store: { saveSession: async (session) => saves.push(session) } }, planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.equal(result.value.reply.blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), '')
  assert.equal(saves.at(-1).messages.at(-1).blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), '')
})

test('SET-A3d invalid continuation prefix fails closed to the persisted prior reply', async () => {
  const cancel = cancellation()
  const fake = fakeTransport({
    events: [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' old plus hidden tail' } },
      { type: 'content_block_stop', index: 0 },
    ],
    onIterate: (token) => token.fire('not-a-prefix'),
  })
  const saves = []
  const plan = planOf()
  const previous = { ...plan.reply, status: 'stopped', blocks: [{ type: 'text', text: 'old' }] }
  plan.prefix = previous
  plan.reply = { ...previous, status: 'pending', blocks: [{ type: 'text', text: 'old' }] }
  plan.session = { ...plan.session, messages: plan.session.messages.map((message) => message.id === plan.reply.id ? plan.reply : message) }
  const result = await runRound({ ...portsOf({ transport: fake.transport, cancel }), store: { saveSession: async (session) => saves.push(session) } }, plan)
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.equal(result.value.reply.blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'old')
  assert.equal(saves.at(-1).messages.find((message) => message.id === plan.reply.id).blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'old')
})

test('SET-A3b cancellation without a visible prefix still preserves received text (legacy behavior)', async () => {
  const fake = fakeTransport({ onIterate: (cancel) => cancel.fire() })
  const result = await runRound(portsOf({ transport: fake.transport }), planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.deepEqual(fake.settlements, [{ persisted: true, status: 'stopped', deliveryVerdict: 'undelivered', receivedAnswerChars: 0, stopReason: 'user_stop' }])
})

test('SET-A4 并发两轮（不同会话）：各自只收到自己那轮的结论，不串轮', async () => {
  const bad = fakeTransport()
  const good = fakeTransport()
  const [failed, ok] = await Promise.all([
    runRound(portsOf({ transport: bad.transport, failOnSave: 2, saves: [] }), planOf('第一轮')),
    runRound(portsOf({ transport: good.transport, saves: [] }), planOf('第二轮')),
  ])
  assert.equal(failed.ok, false)
  assert.equal(ok.ok, true)
  assert.deepEqual(bad.settlements, [{ persisted: false, status: 'done', deliveryVerdict: 'delivered', receivedAnswerChars: 0 }])
  assert.deepEqual(good.settlements, [{ persisted: true, status: 'done', deliveryVerdict: 'delivered', receivedAnswerChars: 0 }])
})

test('SET-A5 不支持收尾的传输（默认 transport 形态）→ 不抛、行为不变', async () => {
  const transport = {
    stream: () => ({
      async *[Symbol.asyncIterator]() {},
    }),
  }
  const result = await runRound(portsOf({ transport }), planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'done')
})

test('SET-A5b transport.stream 同步抛错 → 错误终态仍权威落盘', async () => {
  const saves = []
  const transport = {
    stream: () => {
      throw new Error('sync-transport-failure')
    },
  }
  const result = await runRound(portsOf({ transport, saves }), planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'error')
  assert.match(result.value.reply.error.message, /sync-transport-failure/)
  assert.equal(saves.length, 2, '初始 pending 与最终 error 均落盘')
})

test('SET-A6 收尾回调自己抛错 → 不影响本轮结果（用户可见结果已落盘）', async () => {
  const transport = {
    stream: () => ({
      async *[Symbol.asyncIterator]() {},
      settleTerminal: async () => {
        throw new Error('sdk blew up')
      },
    }),
  }
  const result = await runRound(portsOf({ transport }), planOf())
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'done')
})

// ───────────────────────── B. 适配器级（单轮身份 + 兑现契约） ─────────────────────────

const ROUND = {
  key: { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' },
  full: { model: 'deepseek-chat', input: [{ role: 'user', content: '你好' }] },
  delta: [],
  semantics: { model: 'deepseek-chat' },
  lineage: 'continue',
}
const CHAT_REQUEST = {
  context: { history: [], question: { id: 'u1', role: 'user', content: '你好', createdAt: 1 } },
  switches: { model: null, thinking: false, search: false },
}
const cancelToken = () => ({ cancelled: false, onCancel: () => () => {} })
const drain = async (iterable) => {
  for await (const _event of iterable) {
    // 消费掉
  }
}

/** 假网关：按真实 `RoundResult` 形状回结果，`commitPending` 的结论可注入。 */
const fakeGateway = ({ withPending = true, outcome } = {}) => {
  const calls = { seen: [], commitPending: [] }
  let seq = 0
  return {
    calls,
    gateway: {
      async sendRound(_round, options) {
        calls.seen.push(options)
        options.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } })
        const base = {
          status: 'done',
          mode: 'full',
          reason: 'no-point',
          text: 'hi',
          attempts: [],
          committed: false,
        }
        return withPending ? { ...base, pending: { id: `p-${(seq += 1)}` } } : base
      },
      async commitPending(pending, input) {
        calls.commitPending.push([pending, input])
        return outcome ?? { committed: true, responseId: 'resp-x' }
      },
    },
  }
}

const transportOf = (gateway) => {
  const diags = []
  const transport = createResponsesChatTransport({
    gateway,
    toRoundRequest: () => ROUND,
    diagnostic: (event, detail) => diags.push([event, detail]),
  })
  return { transport, diags }
}
const settledOf = (diags) => diags.filter(([event]) => event === 'round-settled')

test('SET-B1 每轮独立 state：两轮各自兑现自己的句柄，不串轮', async () => {
  const { gateway, calls } = fakeGateway()
  const { transport } = transportOf(gateway)
  const first = transport.stream(CHAT_REQUEST, cancelToken())
  const second = transport.stream(CHAT_REQUEST, cancelToken())
  await drain(first)
  await drain(second)

  await first.settleTerminal({ persisted: false, status: 'done' })
  await second.settleTerminal({ persisted: true, status: 'done' })

  assert.equal(calls.commitPending.length, 2)
  assert.deepEqual(calls.commitPending[0][0], { id: 'p-1' }, '第一轮兑现自己的句柄')
  assert.deepEqual(calls.commitPending[1][0], { id: 'p-2' }, '第二轮兑现自己的句柄')
  assert.deepEqual(calls.commitPending[0][1], { persisted: false, status: 'done' })
  assert.deepEqual(calls.commitPending[1][1], { persisted: true, status: 'done' })
})

test('SET-B2 SendOptions 里只有 deferCommit（互斥：绝不能同时给 persisted）', async () => {
  const { gateway, calls } = fakeGateway()
  const { transport } = transportOf(gateway)
  await drain(transport.stream(CHAT_REQUEST, cancelToken()))
  assert.equal(calls.seen.length, 1)
  assert.equal(calls.seen[0].deferCommit, true)
  assert.equal('persisted' in calls.seen[0], false)
})

test('SET-B3 网关没交回句柄 → 不兑现、不假设，只报 no-pending', async () => {
  const { gateway, calls } = fakeGateway({ withPending: false })
  const { transport, diags } = transportOf(gateway)
  const round = transport.stream(CHAT_REQUEST, cancelToken())
  await drain(round)
  await round.settleTerminal({ persisted: true, status: 'done' })

  assert.equal(calls.commitPending.length, 0)
  const settled = settledOf(diags)
  assert.equal(settled.length, 1)
  assert.equal(settled[0][1].reason, 'no-pending')
  assert.equal(settled[0][1].persisted, true)
})

test('SET-B4 落盘成功 → 兑现并推进（reason:committed + responseId）', async () => {
  const { gateway, calls } = fakeGateway()
  const { transport, diags } = transportOf(gateway)
  const round = transport.stream(CHAT_REQUEST, cancelToken())
  await drain(round)
  await round.settleTerminal({ persisted: true, status: 'done' })

  assert.deepEqual(calls.commitPending, [[{ id: 'p-1' }, { persisted: true, status: 'done' }]])
  assert.equal(settledOf(diags)[0][1].reason, 'committed')
  assert.equal(settledOf(diags)[0][1].responseId, 'resp-x')
})

test('SET-B5 停止/出错/落盘失败 → **照样兑现**（消费句柄 + 清旧点），不自作主张跳过', async () => {
  const cases = [
    { settlement: { persisted: true, status: 'stopped' }, outcome: { committed: false, reason: 'not-done' } },
    { settlement: { persisted: true, status: 'error' }, outcome: { committed: false, reason: 'not-done' } },
    { settlement: { persisted: false, status: 'done' }, outcome: { committed: false, reason: 'not-persisted' } },
  ]
  for (const { settlement, outcome } of cases) {
    const { gateway, calls } = fakeGateway({ outcome })
    const { transport, diags } = transportOf(gateway)
    const round = transport.stream(CHAT_REQUEST, cancelToken())
    await drain(round)
    await round.settleTerminal(settlement)

    assert.equal(calls.commitPending.length, 1, `${settlement.status}/${settlement.persisted} 必须兑现句柄`)
    assert.deepEqual(calls.commitPending[0][1], settlement, '把真实结论原样交给 SDK')
    assert.equal(settledOf(diags)[0][1].reason, outcome.reason, 'SDK 的拒绝原因原样带出来')
  }
})

test('SET-B6 收尾只生效一次（重复调用不会二次兑现）', async () => {
  const { gateway, calls } = fakeGateway()
  const { transport, diags } = transportOf(gateway)
  const round = transport.stream(CHAT_REQUEST, cancelToken())
  await drain(round)
  await round.settleTerminal({ persisted: true, status: 'done' })
  await round.settleTerminal({ persisted: true, status: 'done' })

  assert.equal(calls.commitPending.length, 1)
  assert.equal(settledOf(diags)[1][1].dedupe, true)
})
