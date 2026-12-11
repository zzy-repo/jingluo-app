// [layer: unit | 依赖: 无（假网关 + 内存输入） | 耗时: <1s]
// Stateless mobile event bridge and optional SDK stateful test host.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')

const REQ = { context: {}, switches: {} }
const ROUND = { key: { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' } }

const makeCancel = () => {
  const handlers = []
  return {
    cancelled: false,
    onCancel(callback) {
      handlers.push(callback)
      return () => {
        const index = handlers.indexOf(callback)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    trigger() {
      this.cancelled = true
      for (const handler of [...handlers]) handler()
    },
  }
}

/**
 * 假网关：**复刻** `packages/responses-sdk/src/gateway.ts` 的收尾语义 ——
 * 流结束后**同步**读 `options.persisted`，再据此 commit（`?? true`，读到的 false 就 not-persisted）。
 * 这条复刻是断言「适配器有没有偷偷传 true」的唯一手段。
 */
const makeGateway = (options = {}) => {
  const { frames = [], failWith = null, hang = false } = options
  const calls = { sendRound: 0, persistedSeen: null, commit: null, signal: null, round: null }
  const gateway = {
    async sendRound(round, sendOptions) {
      calls.sendRound += 1
      calls.round = round
      calls.signal = sendOptions.signal
      if (failWith !== null) throw failWith
      for (const frame of frames) {
        if (sendOptions.signal?.aborted) break
        sendOptions.onEvent?.(frame)
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (hang) {
        await new Promise((resolve) => {
          if (sendOptions.signal?.aborted) resolve()
          else sendOptions.signal?.addEventListener('abort', resolve)
        })
      }
      const persisted = sendOptions.persisted ?? true
      calls.persistedSeen = persisted
      calls.commit = persisted
        ? { committed: true, reason: null }
        : { committed: false, reason: 'not-persisted' }
      return {
        status: 'done',
        mode: persisted ? 'incremental' : 'full',
        reason: persisted ? 'continuation-available' : 'no-continuation',
        text: 't',
        attempts: [],
        committed: persisted,
        ...(persisted ? {} : { commitReason: 'not-persisted' }),
      }
    },
  }
  return { gateway, calls }
}

const drain = async (iterable) => {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

// ── 适配器本体 ────────────────────────────────────────────────────────────────
const buildTransport = (gateway, extra = {}) =>
  createStatelessResponsesChatTransport({
    prepare: async () => ({ request: { model: 'fixture', input: [] }, gateway: { sendStatelessRound: gateway.sendRound } }),
    ...extra,
  })
const buildStatefulTestHost = (gateway, extra = {}) =>
  createResponsesChatTransport({ gateway, toRoundRequest: () => ROUND, ...extra })

test('TRN-A10 transport forwards SDK timing events to its caller', async () => {
  const timing = []
  const event = { phase: 'first-progress', at: 1234, requestId: '8d4292a9-8708-49b3-b9ed-6bcbad0d1a01' }
  const gateway = {
    async sendRound(_round, options) {
      options.onTiming?.(event)
      return { status: 'done', text: '', attempts: [] }
    },
  }
  const transport = buildTransport(gateway, { onTiming: (received) => timing.push(received) })
  await drain(transport.stream(REQ, makeCancel()))
  assert.deepEqual(timing, [event])
})

test('TRN-A1 事件按序原样流出', async () => {
  const frames = [
    { type: 'message_start' },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '你' } },
    { type: 'message_stop' },
  ]
  const { gateway } = makeGateway({ frames })
  const events = await drain(buildTransport(gateway).stream(REQ, makeCancel()))
  assert.deepEqual(
    events.map((event) => event.type),
    ['message_start', 'content_block_delta', 'message_stop'],
  )
})

test('TRN-A9 Responses 把两段正文各广播一次，首段先于终态；异常仍交给业务', async () => {
  const { createChatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')
  const bus = createChatStreamBus()
  const progress = []
  const unrelated = []
  const unsubscribe = bus.subscribe((text) => progress.push(text), 'round-a', 'session-a')
  bus.subscribe((text) => unrelated.push(text), 'round-b', 'session-a')
  bus.subscribe((text) => unrelated.push(text), 'round-a', 'session-b')
  let continueStream
  const barrier = new Promise((resolve) => { continueStream = resolve })
  const gateway = {
    async sendRound(_round, { onEvent }) {
      onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'first' } })
      await barrier
      onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'second' } })
      onEvent({ type: 'content_block_stop' })
      return { status: 'error', mode: 'full', reason: 'no-point', text: 'firstsecond', attempts: [] }
    },
  }
  const scopedRequest = { ...REQ, streamRoundId: 'round-a', context: { ...REQ.context, sessionId: 'session-a' } }
  const iterator = buildTransport(gateway, { streamBus: bus }).stream(scopedRequest, makeCancel())[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.delta.text, 'first')
  assert.deepEqual(progress, ['first'])
  continueStream()
  assert.equal((await iterator.next()).value.delta.text, 'second')
  assert.equal((await iterator.next()).value.type, 'content_block_stop')
  await assert.rejects(iterator.next(), { kind: 'interrupted' })
  assert.deepEqual(progress, ['first', 'second'])
  assert.deepEqual(unrelated, [])
  unsubscribe()
})

test('TRN-A2 网关失败 → 生成器抛出同一个错误对象（不吞成空流）', async () => {
  const boom = new Error('gateway-boom')
  const { gateway } = makeGateway({ failWith: boom })
  let caught = null
  try {
    await drain(buildTransport(gateway).stream(REQ, makeCancel()))
  } catch (error) {
    caught = error
  }
  assert.equal(caught, boom)
})

test('TRN-A3 取消 → AbortSignal 被 abort，且流以 done 收尾（不抛）', async () => {
  const { gateway, calls } = makeGateway({ frames: [{ type: 'message_start' }], hang: true })
  const cancel = makeCancel()
  const iterator = buildTransport(gateway).stream(REQ, cancel)[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  cancel.trigger()
  const second = await iterator.next()
  assert.equal(second.done, true)
  assert.equal(calls.signal.aborted, true)
})

test('TRN-A4 延后提交约定：只传 deferCommit，绝不传 persisted（SDK 二者互斥会抛）', async () => {
  const seen = []
  const gateway = {
    async sendRound(_round, options) {
      seen.push(options)
      options.onEvent({ type: 'message_stop' })
      return { status: 'done', mode: 'full', reason: 'no-point', text: '', attempts: [], committed: false, pending: { id: 'p-1' } }
    },
    commitPending: async () => ({ committed: true, responseId: 'resp-1' }),
  }
  await drain(buildStatefulTestHost(gateway).stream(REQ, makeCancel()))
  assert.equal(seen[0].deferCommit, true, '必须声明延后提交')
  assert.equal('persisted' in seen[0], false, 'persisted 与 deferCommit 互斥，SendOptions 里不许出现')
})

test('TRN-A5 落盘结论只经 settleTerminal 进来；网关未交句柄时不提交', async () => {
  const diagnostics = []
  const seen = []
  const gateway = {
    async sendRound(_round, options) {
      seen.push(options)
      options.onEvent({ type: 'message_stop' })
      return { status: 'done', mode: 'full', reason: 'no-point', text: 'hi', attempts: [], committed: false }
    },
    commitPending: async () => {
      throw new Error('没有 pending 时不该被调用')
    },
  }
  const round = buildStatefulTestHost(gateway, {
    diagnostic: (event, detail) => diagnostics.push({ event, detail }),
  }).stream(REQ, makeCancel())
  await drain(round)
  await round.settleTerminal({ persisted: true, status: 'done' })
  assert.equal('persisted' in seen[0], false, 'SendOptions 里不该有 persisted（与 deferCommit 互斥）')
  assert.equal(
    diagnostics.find((entry) => entry.event === 'round-settled').detail.reason,
    'no-pending',
  )
})

test('TRN-A6 消费者提前 break → 网关请求被 abort（不留悬挂连接）', async () => {
  const { gateway, calls } = makeGateway({ frames: [{ type: 'message_start' }, { type: 'message_stop' }] })
  for await (const event of buildTransport(gateway).stream(REQ, makeCancel())) {
    assert.equal(event.type, 'message_start')
    break
  }
  assert.equal(calls.signal.aborted, true)
})

test('TRN-A7 prep failure is surfaced with no stream sent', async () => {
  const { gateway, calls } = makeGateway({ frames: [] })
  const fail = () => { throw new Error('no-round') }
  const stateless = createStatelessResponsesChatTransport({ prepare: fail })
  const statefulHost = createResponsesChatTransport({ gateway, toRoundRequest: fail })
  for (const transport of [stateless, statefulHost]) {
    await assert.rejects(() => drain(transport.stream(REQ, makeCancel())), /no-round/)
  }
  assert.equal(calls.sendRound, 0)
})

test('TRN-A8 收尾诊断可查：commitReason 与 persisted 一起报出来', async () => {
  const diagnostics = []
  const { gateway } = makeGateway({ frames: [{ type: 'message_stop' }] })
  const round = buildStatefulTestHost(gateway, {
    diagnostic: (event, detail) => diagnostics.push({ event, detail }),
  }).stream(REQ, makeCancel())
  await drain(round)
  // 收尾诊断由**宿主落盘结论**驱动（settleTerminal），不再在流结束时自己编
  await round.settleTerminal({ persisted: true, status: 'done' })
  const settled = diagnostics.find((entry) => entry.event === 'round-settled')
  assert.ok(settled, '必须有一条 round-settled')
  assert.equal(settled.detail.persisted, true, '报的是宿主给的真实结论')
  assert.equal(settled.detail.reason, 'no-pending', '网关没交句柄 → 没有可兑现的东西，如实说')
})
