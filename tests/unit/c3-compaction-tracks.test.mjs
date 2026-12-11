// [layer: unit | 依赖: 无（假 network） | 耗时: <5s]
// C3：双轨调度（70% 后台预压缩 / 90% 同步兜底）+ 端口选择（官方后端 / BYOK 直连 / 关闭）。
//
// 这张用例表对着方案 §2.2 与 §5.3 逐条验收：
//   · 70% 才进后台轨道，90% 才进同步轨道（水位来自 endpoints.json，不在代码里写死）；
//   · 同一 idempotencyKey 在途不重发、成功不重发；后台完成后同步兜底直接命中结果、不发第二枪；
//   · 402 只暂停该会话的后台压缩；账号切换撤掉全部在途并换新纪元；
//   · **BYOK 隔离**：直连模式下对自有后端（`contextCompaction.baseUrl` 的主机）0 次请求；
//     BYOK 开关关闭时端口是 `disabled`，同样 0 次请求；
//   · **超时按轨道选档**：同步兜底用 `timeoutMs.sync`，后台用 `timeoutMs.background`。
//
// M1 起：端口实现从 `providers/compaction/` 的**出口** index.ts 加载（原来两条子路径分别指向两个上帝文件）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    '@jingluo/infrastructure/providers/compaction':
      'packages/infrastructure/src/providers/compaction/index.ts',
  },
})

const ENDPOINTS_CONFIG = JSON.parse(readFileSync(new URL('../../config/endpoints.json', import.meta.url), 'utf8'))
const COMPACTION = ENDPOINTS_CONFIG.contextCompaction
const OWN_BACKEND_HOST = new URL(COMPACTION.baseUrl).host
// 用户自己填的 BYOK 端点（与自有后端是两台机器，这是「隔离」能被断言的前提）
const BYOK_BASE = 'https://byok-gateway.example.test/v1'
const BYOK_HOST = new URL(BYOK_BASE).host
const BYOK_MODEL = 'compaction-small'

const { createMobileCompactionDeps } = await loadTsModule('apps/mobile/src/shell/adapters/compactionDeps.ts')

const TURNS = [
  { turnId: 'm1', role: 'user', content: '第一章：进城' },
  { turnId: 'm2', role: 'assistant', content: '城门开着' },
]

const SERVER_SUMMARY = {
  establishedFacts: ['主角是江南来的剑客'],
  timelineEvents: ['第一夜进城'],
  openThreads: ['师父的下落'],
  referencedEntities: [{ id: 'att_1', label: '设定集.docx', note: '世界观' }],
  styleConstraints: ['第三人称'],
}

/** 自有后端的 200 载荷（服务端渲染好的文本块） */
const backendPayload = () => ({
  schemaVersion: 1,
  algorithmVersion: 'compact-v1.2',
  summary: SERVER_SUMMARY,
  renderedBlock: '<compacted_history epoch="1">后端渲染</compacted_history>',
  metrics: { inputTokens: 100, outputTokens: 10, compressionRatio: 0.1 },
  billing: { charged: true, costCredits: 2, requestId: 'req_1' },
})

/** BYOK 的 200 载荷：模型返回一段 JSON 文本（OpenAI 形） */
const directPayload = () => ({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(SERVER_SUMMARY) } }],
})

const watermark = (ratio, overrides = {}) => ({
  scopeId: 'scope-1',
  sessionId: 'sess-1',
  branchPathHash: 'hash-a',
  turns: TURNS,
  estimatedTokens: Math.round(1000 * ratio),
  maxTokens: 1000,
  ...overrides,
})

const makeTransport = (handler) => {
  const calls = []
  return {
    calls,
    fetchJson: async (request, options) => {
      calls.push({ request, options })
      return await handler(request, options, calls.length)
    },
  }
}

/** 挂起直到信号被撤（模拟「后台任务还在跑，账号切了」） */
const hangTransport = () => {
  const calls = []
  return {
    calls,
    fetchJson: (request, options) =>
      new Promise((_resolve, reject) => {
        calls.push({ request, options })
        const signal = options?.signal
        const onAbort = () => reject(Object.assign(new Error('aborted'), { kind: 'aborted' }))
        if (signal?.aborted === true) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
  }
}

/** 先挂住、等用例放行后才回 200（用来验证「在途去重」与「同步等后台」） */
const deferredTransport = (payload) => {
  const calls = []
  let release = () => undefined
  const gate = new Promise((resolve) => {
    release = resolve
  })
  return {
    calls,
    release: () => release(),
    fetchJson: async (request, options) => {
      calls.push({ request, options })
      await gate
      return { status: 200, headers: {}, data: payload }
    },
  }
}

const officialDeps = (transport, overrides = {}) =>
  createMobileCompactionDeps({
    mode: 'epoch-compaction',
    network: transport,
    endpoints: COMPACTION,
    modelSource: 'official',
    readAccessToken: () => 'jwt-official',
    clientVersion: '9.9.9-test',
    sleep: async () => undefined,
    ...overrides,
  })

const byokDeps = (transport, overrides = {}) =>
  createMobileCompactionDeps({
    mode: 'epoch-compaction',
    network: transport,
    endpoints: COMPACTION,
    modelSource: 'byok',
    useCustomCompactionModel: () => true,
    byokEndpoint: { baseUrl: BYOK_BASE, apiKey: 'sk-byok-user', model: BYOK_MODEL },
    ...overrides,
  })

test('BYOK opt-in without a wired endpoint never enables direct compaction', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: directPayload() }))
  const deps = byokDeps(transport, { byokEndpoint: undefined })
  assert.equal(deps.kind, 'disabled')
  assert.deepEqual(await deps.beforeSend(watermark(0.99)), { kind: 'skipped', reason: 'port-disabled' })
  assert.equal(transport.calls.length, 0)
})

test('1. 轨道 A 触发条件：70% 进后台预压缩，69% 什么都不做（0 次请求）', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: backendPayload() }))
  const deps = officialDeps(transport)

  const below = await deps.afterSettle(watermark(0.69))
  assert.equal(below.status, 'skipped')
  assert.equal(below.reason, 'below-watermark')
  assert.equal(transport.calls.length, 0)

  const atWatermark = await deps.afterSettle(watermark(0.7))
  assert.equal(atWatermark.status, 'scheduled')
  assert.match(atWatermark.idempotencyKey, /^[0-9a-f]{64}$/)

  await deps.whenIdle()
  assert.equal(transport.calls.length, 1)
  assert.equal(transport.calls[0].request.method, 'POST')
})

test('2. 轨道 B 触发条件：90% 才同步兜底，89% 直接放行走窗口裁剪', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: backendPayload() }))
  const deps = officialDeps(transport)

  const below = await deps.beforeSend(watermark(0.89))
  assert.equal(below.kind, 'skipped')
  assert.equal(below.reason, 'below-watermark')
  assert.equal(transport.calls.length, 0)
  assert.equal(deps.inFlight, 0)

  const result = await deps.beforeSend(watermark(0.9))
  assert.equal(result.kind, 'compacted')
  assert.equal(result.renderedBlock, '<compacted_history epoch="1">后端渲染</compacted_history>')
  assert.equal(transport.calls.length, 1)
})

test('3. 在途去重：同一 idempotencyKey 第二次 afterSettle 只报 deduped，不再发请求', async () => {
  const transport = deferredTransport(backendPayload())
  const deps = officialDeps(transport)

  const first = await deps.afterSettle(watermark(0.8))
  const second = await deps.afterSettle(watermark(0.8))

  assert.equal(first.status, 'scheduled')
  assert.equal(second.status, 'deduped')
  assert.equal(second.idempotencyKey, first.idempotencyKey)
  assert.equal(transport.calls.length, 1)

  transport.release()
  await deps.whenIdle()

  // 成功之后也不重发（同一分段只压一次）
  const third = await deps.afterSettle(watermark(0.8))
  assert.equal(third.status, 'deduped')
  assert.equal(transport.calls.length, 1)
})

test('4. 双轨撞车：后台已在压同一分段时，同步兜底只等结果，不发第二枪', async () => {
  const transport = deferredTransport(backendPayload())
  const deps = officialDeps(transport)

  assert.equal((await deps.afterSettle(watermark(0.7))).status, 'scheduled')
  const beforePromise = deps.beforeSend(watermark(0.95))
  transport.release()
  const result = await beforePromise

  assert.equal(result.kind, 'compacted')
  assert.equal(transport.calls.length, 1)
})

test('5. 402：不重发，只把该会话标记为「暂停后台压缩」', async () => {
  const transport = makeTransport(async () => {
    throw Object.assign(new Error('HTTP 402'), { kind: 'http-status', status: 402 })
  })
  const deps = officialDeps(transport)

  assert.equal((await deps.afterSettle(watermark(0.8))).status, 'scheduled')
  await deps.whenIdle()
  assert.equal(transport.calls.length, 1)
  assert.equal(deps.isBackgroundPaused('sess-1'), true)

  const again = await deps.afterSettle(watermark(0.8))
  assert.equal(again.status, 'skipped')
  assert.equal(again.reason, 'session-paused')
  assert.equal(transport.calls.length, 1, '暂停后不许再打后台请求')
})

test('6. 切号取消：账号切换撤掉在途任务，并换新纪元继续可用', async () => {
  const transport = hangTransport()
  const deps = officialDeps(transport)

  assert.equal((await deps.afterSettle(watermark(0.8))).status, 'scheduled')
  assert.equal(deps.inFlight, 1)

  deps.cancelAll('account-switch')
  await deps.whenIdle()

  assert.equal(deps.inFlight, 0)
  assert.equal(transport.calls.length, 1)
  assert.equal(deps.isBackgroundPaused('sess-1'), false)

  // 新账号（新纪元）照样能排任务：证明 cancelAll 只是撤旧的，不是把调度器废掉
  const next = await deps.afterSettle(watermark(0.8, { scopeId: 'scope-2' }))
  assert.equal(next.status, 'scheduled')
  assert.equal(transport.calls.length, 2)
  deps.cancelAll('test-cleanup')
  await deps.whenIdle()
})

test('7. BYOK 关闭「使用自定义模型压缩」：端口 disabled，一条请求都不发', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: directPayload() }))
  const deps = createMobileCompactionDeps({
    mode: 'epoch-compaction',
    network: transport,
    endpoints: COMPACTION,
    modelSource: 'byok',
    // 不开开关 = 默认行为
  })

  assert.equal(deps.kind, 'disabled')
  assert.equal((await deps.afterSettle(watermark(0.95))).reason, 'port-disabled')
  assert.equal((await deps.beforeSend(watermark(0.99))).reason, 'port-disabled')
  assert.equal(transport.calls.length, 0)
})

test('8. BYOK 直连：只打用户自己的端点，对自有后端 0 次请求；超时按轨道选档', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: directPayload() }))
  const deps = byokDeps(transport)

  assert.equal(deps.kind, 'direct-model')

  const scheduled = await deps.afterSettle(watermark(0.75))
  assert.equal(scheduled.status, 'scheduled')
  await deps.whenIdle()

  const result = await deps.beforeSend(watermark(0.95, { branchPathHash: 'hash-b' }))
  assert.equal(result.kind, 'compacted')
  assert.ok(result.renderedBlock.startsWith('<compacted_history'))
  assert.ok(result.renderedBlock.includes('established_facts'))

  assert.equal(transport.calls.length, 2)
  for (const call of transport.calls) {
    const url = new URL(call.request.url)
    assert.equal(url.host, BYOK_HOST, 'BYOK 的请求只能落在用户自己的端点上')
    // 结构上也不该出现自有后端主机（地址、路径、查询串任一位置）
    assert.ok(!call.request.url.includes(OWN_BACKEND_HOST))
    assert.equal(call.request.headers.Authorization, 'Bearer sk-byok-user')
    assert.equal(call.request.headers['Idempotency-Key'], undefined, '直连没有服务端幂等计费')
  }
  // 后台轨道吃长档、同步轨道必须吃短档（固定用 background 会把聊天发送拖到 45s）
  assert.equal(transport.calls[0].request.timeoutMs, COMPACTION.timeoutMs.background)
  assert.equal(
    transport.calls[1].request.timeoutMs,
    COMPACTION.timeoutMs.sync,
    'BYOK 同步兜底必须用 timeoutMs.sync（12s），不许固定用 background（45s）'
  )

  // 成功之后同一分段不再重发（completedByKey 只在 compacted 时写入 → 顺带证明第一次真的成功了）
  assert.equal((await deps.afterSettle(watermark(0.75))).status, 'deduped')
  assert.equal(transport.calls.length, 2)
})

test('9. BYOK 端点没配全（缺 Key）：不发注定 401 的请求，直接降级', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: directPayload() }))
  const deps = createMobileCompactionDeps({
    mode: 'epoch-compaction',
    network: transport,
    endpoints: COMPACTION,
    modelSource: 'byok',
    useCustomCompactionModel: () => true,
    byokEndpoint: { baseUrl: BYOK_BASE, apiKey: '', model: BYOK_MODEL },
  })

  const result = await deps.beforeSend(watermark(0.99))
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'not-configured')
  assert.equal(transport.calls.length, 0)
})

test('10. 水位全部来自 endpoints.json：配置改一档，触发点跟着动', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: backendPayload() }))
  const shifted = {
    ...COMPACTION,
    watermarks: { backgroundRatio: 0.5, syncRatio: 0.6 },
  }
  const deps = officialDeps(transport, { endpoints: shifted })

  // 以配置为准：0.55 在 50% 之上 → 排后台；0.55 < 60% → 同步轨道不动
  assert.equal((await deps.afterSettle(watermark(0.55))).status, 'scheduled')
  assert.equal((await deps.beforeSend(watermark(0.55))).reason, 'below-watermark')
  await deps.whenIdle()
  assert.equal(transport.calls.length, 1)
})

test('11. beforeSend 命中后台已完成的分段：直接返回那份结果，不再发第二枪', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: backendPayload() }))
  const logs = []
  const deps = officialDeps(transport, {
    log: (event, detail) => {
      logs.push({ event, detail })
    },
  })

  // 后台（70%）先把这一分段压完并写进 completedByKey
  assert.equal((await deps.afterSettle(watermark(0.7))).status, 'scheduled')
  await deps.whenIdle()
  assert.equal(transport.calls.length, 1)

  // 发送前（95%）撞到**同一个 idempotencyKey**：命中已完成结果，0 次新请求
  const result = await deps.beforeSend(watermark(0.95))
  assert.equal(result.kind, 'compacted')
  assert.equal(transport.calls.length, 1, '同一分段已压完就必须直接命中，不许再发一次（会白扣一次费）')
  assert.equal(result.renderedBlock, '<compacted_history epoch="1">后端渲染</compacted_history>')
  assert.ok(
    logs.some((entry) => entry.event === 'compaction.sync.deduped'),
    '命中已完成结果时要有可诊断的日志'
  )
})
