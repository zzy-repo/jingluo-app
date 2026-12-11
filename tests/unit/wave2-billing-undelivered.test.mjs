// [layer: unit | 依赖: 无（纯模块与内存桩） | 耗时: <3s]
//
// Wave 2 对照测试 1：计费幂等键、BYOK 隐私头隔离、未收到有效结果免单裁决与钱包退避查单。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wave2-billing-undelivered.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const gatewayRequest = await loadTsModule('src/services/net/gatewayRequest.ts')
const sse = await loadTsModule('src/services/api/sse.ts')
const replyPure = await loadTsModule('src/services/chat/pure/reply.ts')
const chatFeature = await loadTsModule('src/features/chat/index.ts')
const chatPlans = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const walletRuntime = await loadTsModule('apps/mobile/src/presentation/wallet/walletRuntime.ts')

test('gatewayRequest 为内置渠道注入计费幂等头并严格隔离第三方 BYOK 私有头', () => {
  const ours = gatewayRequest.beginGatewayRequest(
    { Authorization: 'Bearer test-key' },
    {
      url: 'https://api.nekoai.com.cn/v1/responses',
      providerKind: 'ours',
      billingRoundId: 'round-abc',
      attempt: 2,
      feature: 'chat',
      isStream: true,
    },
  )
  assert.equal(ours.builtin, true)
  assert.ok(ours.clientRequestId && ours.clientRequestId.length > 0)
  assert.equal(ours.headers[gatewayRequest.GATEWAY_HEADERS.clientRequestId], ours.clientRequestId)
  assert.equal(ours.headers[gatewayRequest.GATEWAY_HEADERS.billingRoundId], 'round-abc:2')
  assert.equal(ours.headers[gatewayRequest.GATEWAY_HEADERS.feature], 'chat')
  assert.equal(ours.headers[gatewayRequest.GATEWAY_HEADERS.wire], gatewayRequest.JINGLUO_WIRE_COMPACT_V1)

  // 负向对照：显式第三方 BYOK（即使请求头中意外夹带私有头）也绝不能外发 X-Jingluo-* / X-Billing-* / X-Client-Request-Id
  for (const kind of ['deepseek', 'anthropic', 'openai']) {
    const byok = gatewayRequest.beginGatewayRequest(
      {
        Authorization: 'Bearer user-byok',
        'X-Client-Request-Id': 'leak-id',
        'X-Billing-Round-Id': 'leak-round:1',
        'X-Jingluo-Feature': 'chat',
        'X-Jingluo-Wire': 'compact-v1',
        'X-Tenant-Id': 'evil-tenant',
      },
      {
        url: 'https://api.openai.com/v1/responses',
        providerKind: kind,
        billingRoundId: 'should-not-send',
        attempt: 1,
        feature: 'chat',
        isStream: true,
      },
    )
    assert.equal(byok.builtin, false)
    assert.equal(byok.headers['X-Client-Request-Id'], undefined)
    assert.equal(byok.headers['X-Billing-Round-Id'], undefined)
    assert.equal(byok.headers['X-Jingluo-Feature'], undefined)
    assert.equal(byok.headers['X-Jingluo-Wire'], undefined)
    assert.equal(byok.headers['X-Tenant-Id'], undefined)
  }
})

test('sse compact-v1 增量帧与 billing_receipt 解析', () => {
  const thinkFrame = sse.parseCompactSseFrame(JSON.stringify({ k: 'r', v: '先推演' }))
  assert.equal(thinkFrame?.compact, true)
  assert.equal(thinkFrame?.thinkingDelta, '先推演')
  assert.equal(thinkFrame?.done, undefined)

  const textFrame = sse.parseCompactSseFrame(JSON.stringify({ k: 't', v: '结论如下' }))
  assert.equal(textFrame?.compact, true)
  assert.equal(textFrame?.textDelta, '结论如下')

  const tailFrame = sse.parseCompactSseFrame(JSON.stringify({
    t: 'done',
    f: 'stop',
    br: {
      request_id: 'srv-req-1',
      status: 'delivered',
      u: { i: 120, cr: 20, cw: 0, o: 45 },
    },
  }))
  assert.equal(tailFrame?.done, true)
  assert.equal(tailFrame?.billingReceipt?.requestId, 'srv-req-1')
  assert.equal(tailFrame?.billingReceipt?.verdict, 'delivered')
  assert.deepEqual(tailFrame?.billingReceipt?.usage, {
    input_tokens: 120,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 20,
    output_tokens: 45,
  })
})

test('evaluateDeliveryVerdict 严格裁决“未收到有效正文不买单”', () => {
  const baseReply = {
    id: 'msg-1',
    role: 'assistant',
    createdAt: 1000,
    status: 'done',
    blocks: [],
  }

  // 只有 thinking 没有正式回答：绝对不能判 delivered
  const thinkingOnly = replyPure.evaluateDeliveryVerdict({
    reply: {
      ...baseReply,
      blocks: [{ type: 'thinking', thinking: '想了半天但没写出答案', startedAt: 1000, endedAt: 1005 }],
    },
    status: 'done',
    receivedMessageStop: true,
  })
  assert.equal(thinkingOnly.deliveryVerdict, 'undelivered')
  assert.equal(thinkingOnly.hasThinkingOnly, true)
  assert.equal(thinkingOnly.receivedAnswerChars, 0)

  // 中途断流（未收到 message_stop）且非主动停止：判 undelivered
  const cutMidStream = replyPure.evaluateDeliveryVerdict({
    reply: {
      ...baseReply,
      blocks: [{ type: 'text', text: '半截回答' }],
    },
    status: 'done',
    receivedMessageStop: false,
  })
  assert.equal(cutMidStream.deliveryVerdict, 'undelivered')

  // 主动停止且已有正文：允许 partial（仅结算已送达部分）
  const userStoppedPartial = replyPure.evaluateDeliveryVerdict({
    reply: {
      ...baseReply,
      status: 'stopped',
      blocks: [{ type: 'text', text: '已生成的一半' }],
    },
    status: 'stopped',
    userStopped: true,
  })
  assert.equal(userStoppedPartial.deliveryVerdict, 'partial')

  // 主动停止但 0 正文：仍判 undelivered
  const userStoppedEmpty = replyPure.evaluateDeliveryVerdict({
    reply: { ...baseReply, status: 'stopped', blocks: [{ type: 'text', text: '   ' }] },
    status: 'stopped',
    userStopped: true,
  })
  assert.equal(userStoppedEmpty.deliveryVerdict, 'undelivered')

  // 正常收尾且有正文：delivered
  const delivered = replyPure.evaluateDeliveryVerdict({
    reply: {
      ...baseReply,
      blocks: [{ type: 'text', text: '完整回答' }],
    },
    status: 'done',
    receivedMessageStop: true,
  })
  assert.equal(delivered.deliveryVerdict, 'delivered')
  assert.equal(delivered.receivedAnswerChars, 4)
})

const createRoundHarness = (streamGenImpl, onBillingDeliveryFailed) => {
  let storedSession = {
    id: 'sess-1',
    title: '新对话',
    createdAt: 1000,
    updatedAt: 1000,
    model: 'deepseek-v4.1-flash',
    source: 'ours',
    messages: [],
  }
  const capturedRequests = []
  let seq = 0
  const cancelRegistry = new Set()
  const ports = {
    plan: {
      clock: { now: () => 2000 },
      ids: { next: () => `id-${++seq}` },
      settings: { read: () => ({ thinking: false, search: false }) },
      model: { current: () => 'deepseek-v4.1-flash' },
    },
    store: {
      async saveSession(session) {
        storedSession = session
      },
    },
    transport: {
      stream(req, cancel) {
        capturedRequests.push(req)
        return streamGenImpl(req, cancel)
      },
    },
    newCancellation() {
      return {
        cancelled: false,
        onCancel() { return () => {} },
        cancel() { this.cancelled = true },
      }
    },
    registry: {
      begin(id) {
        if (cancelRegistry.has(id)) { return false }
        cancelRegistry.add(id)
        return true
      },
      end(id) { cancelRegistry.delete(id) },
    },
    ...(onBillingDeliveryFailed ? { onBillingDeliveryFailed } : {}),
  }
  return { ports, capturedRequests, getSession: () => storedSession }
}

test('runRound 透传 billingRoundId:attempt 并对内置渠道零正文中断触发免单上报', async () => {
  const deliveryFailures = []
  const h = createRoundHarness(async function* () {
    yield { type: 'message_start', message: { id: 'r1', model: 'deepseek-v4.1-flash' } }
    yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }
    yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考中但没来得及输出正文' } }
    yield { type: 'content_block_stop', index: 0 }
    // 模拟异常断流：既无 text_delta 也无 message_stop
  }, (event) => {
    deliveryFailures.push(event)
  })

  const plan = chatPlans.planSend(
    { session: h.getSession(), text: '你好', files: [] },
    h.ports.plan,
  )

  const res = await chatFeature.runRound(
    h.ports,
    { ...plan, billingRoundId: 'round-99', attempt: 2 },
    undefined,
    undefined,
    undefined,
    { billingRoundId: 'round-99', attempt: 2, providerKind: 'ours' },
  )
  assert.equal(res.ok, true)
  assert.equal(h.capturedRequests[0].billingRoundId, 'round-99')
  assert.equal(h.capturedRequests[0].attempt, 2)
  assert.equal(h.capturedRequests[0].providerKind, 'ours')
  assert.equal(deliveryFailures.length, 1)
  assert.equal(deliveryFailures[0].billingRoundId, 'round-99')
  assert.equal(deliveryFailures[0].receivedAnswerChars, 0)
  // 最终落盘绝不可伪装成 done
  const lastMsg = h.getSession().messages.at(-1)
  assert.equal(lastMsg.status, 'error')

  // 负向对照：第三方 BYOK 异常中断不触发内置免单上报
  const byokFailures = []
  const hByok = createRoundHarness(async function* () {
    yield { type: 'message_start', message: { id: 'r2', model: 'deepseek-chat' } }
    throw Object.assign(new Error('upstream down'), { kind: 'upstream', status: 502 })
  }, (event) => {
    byokFailures.push(event)
  })
  const byokPlan = chatPlans.planSend(
    { session: hByok.getSession(), text: 'hello', files: [] },
    hByok.ports.plan,
  )
  await chatFeature.runRound(
    hByok.ports,
    byokPlan,
    undefined,
    undefined,
    undefined,
    { providerKind: 'deepseek' },
  )
  assert.equal(byokFailures.length, 0)
})

test('runWalletPayReturnWithBackoff 按 0/2s/5s/10s 退避只读查单且 0 次自动兑换', async () => {
  const scheduledDelays = []
  const anomalies = []
  let redeemCalls = 0
  let fetchCount = 0

  const deterministicSchedule = (cb, ms) => {
    scheduledDelays.push(ms)
    cb()
    return () => {}
  }

  // 用例 A：第 2 次查询到账即提前终止，后续 5s/10s 不再查
  const dispatches = []
  const outcomePaid = await walletRuntime.runWalletPayReturnWithBackoff(
    (action) => dispatches.push(action),
    {
      schedule: deterministicSchedule,
      onBillingAnomaly: (evt) => anomalies.push(evt),
      redeemCard: async () => { redeemCalls += 1 },
      loadWalletFacts: async () => {
        fetchCount += 1
        return {
          balanceUsd: fetchCount >= 2 ? 20 : 10,
          balanceUpdatedAtMs: 5000,
          orders: [{
            orderId: 'ord-1',
            status: fetchCount >= 2 ? 'fulfilled' : 'pending',
            amountYuan: 10,
            amountYuanKnown: true,
            createdAtMs: 1000,
          }],
          errorKey: null,
          errorKind: null,
          errorRequestId: null,
          errorStatus: null,
          cardsErrorKey: null,
          usageErrorKey: null,
          usageErrorKind: null,
          usageErrorRequestId: null,
          usageErrorStatus: null,
        }
      },
    },
    { targetOrderId: 'ord-1', payReturnQuery: 'status=paid' },
  )
  assert.equal(outcomePaid.outcome, 'paid')
  assert.equal(outcomePaid.attempts, 2)
  assert.deepEqual(scheduledDelays, [2000])
  assert.equal(redeemCalls, 0)
  assert.equal(anomalies.length, 0)

  // 用例 B：4 次全为 pending → 收起轮询并返回 still-pending，上报 pay_return_still_pending
  scheduledDelays.length = 0
  const outcomePending = await walletRuntime.runWalletPayReturnWithBackoff(
    () => {},
    {
      schedule: deterministicSchedule,
      onBillingAnomaly: (evt) => anomalies.push(evt),
      redeemCard: async () => { redeemCalls += 1 },
      loadWalletFacts: async () => ({
        balanceUsd: 0,
        balanceUpdatedAtMs: 5000,
        orders: [{ orderId: 'ord-pending', status: 'pending', amountYuan: 10, amountYuanKnown: true, createdAtMs: 1000 }],
        errorKey: null,
        errorKind: null,
        errorRequestId: null,
        errorStatus: null,
        cardsErrorKey: null,
        usageErrorKey: null,
        usageErrorKind: null,
        usageErrorRequestId: null,
        usageErrorStatus: null,
      }),
    },
    { targetOrderId: 'ord-pending' },
  )
  assert.equal(outcomePending.outcome, 'still-pending')
  assert.equal(outcomePending.attempts, 4)
  assert.deepEqual(scheduledDelays, [2000, 5000, 10000])
  assert.equal(redeemCalls, 0)
  assert.ok(anomalies.some((a) => a.kind === 'pay_return_still_pending' && a.orderId === 'ord-pending'))

  // 用例 C：URL 声称 paid 但服务端订单明确 failed → 触发 client_claim_rejected 告警
  anomalies.length = 0
  const outcomeFailed = await walletRuntime.runWalletPayReturnWithBackoff(
    () => {},
    {
      schedule: deterministicSchedule,
      onBillingAnomaly: (evt) => anomalies.push(evt),
      loadWalletFacts: async () => ({
        balanceUsd: 0,
        balanceUpdatedAtMs: 5000,
        orders: [{ orderId: 'ord-fail', status: 'failed', amountYuan: 10, amountYuanKnown: true, createdAtMs: 1000 }],
        errorKey: null,
        errorKind: null,
        errorRequestId: null,
        errorStatus: null,
        cardsErrorKey: null,
        usageErrorKey: null,
        usageErrorKind: null,
        usageErrorRequestId: null,
        usageErrorStatus: null,
      }),
    },
    { targetOrderId: 'ord-fail', payReturnQuery: 'trade_status=TRADE_SUCCESS' },
  )
  assert.equal(outcomeFailed.outcome, 'failed')
  assert.ok(anomalies.some((a) => a.kind === 'client_claim_rejected' && a.orderId === 'ord-fail'))
})
