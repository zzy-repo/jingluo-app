// [layer: unit | 依赖: 无（假 network） | 耗时: <5s]
// C3：后端压缩适配器 —— `POST /api/v1/context/compact` 的协议头、幂等键与**五类错误分级降级**。
//
// 这张用例表就是方案 §5.2 的「错误码分级契约」：
//   200 → 摘要返回；401/403 → 鉴权失效本轮降级（不重试）；
//   402 → **绝不重发**（只标记暂停后台压缩）；413 → 切片二分重试**一次**；
//   429/5xx/timeout → 指数退避 + 熔断，耗尽后降级；取消 → 立刻降级；
//   没有令牌 → 一条请求都不发。
// 端点与超时全部来自 `config/endpoints.json`：用例只读那份 JSON，断言的是「适配器按配置拼出来的 URL」，
// 自己绝不抄一份地址（抄了就成了第二个真源）。
//
// M1 起：被测线程已从 904 行的单文件拆成 `providers/compaction/`（8 个子模块 + index 出口），
// 本用例一律从**出口** `index.ts` 取运行时函数，契约常量从 `@jingluo/contracts/context` 取 ——
// 用例里出现的算法版本不再是适配器自己的镜像常量，而是契约真源那一个。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ENDPOINTS_CONFIG = JSON.parse(readFileSync(new URL('../../config/endpoints.json', import.meta.url), 'utf8'))
const COMPACTION = ENDPOINTS_CONFIG.contextCompaction

const { COMPACTION_ALGORITHM_VERSION } = await loadTsModule('packages/contracts/src/context.ts')
const {
  buildCompactionUrl,
  computeCompactionIdempotencyKey,
  createBackendCompactionAdapter,
  createCancellationScope,
  resolveContextCompactionEndpoints,
} = await loadTsModule('packages/infrastructure/src/providers/compaction/index.ts')

const httpStatus = (status) => Object.assign(new Error(`HTTP ${status}`), { kind: 'http-status', status })
const timeoutError = () => Object.assign(new Error('timeout'), { kind: 'timeout' })
const abortedError = () => Object.assign(new Error('aborted'), { kind: 'aborted' })

/** 一份能通过响应校验的 200 载荷（五段摘要 + 冻结文本块 + 指标 + 计费） */
const okPayload = (patch = {}) => ({
  schemaVersion: 1,
  algorithmVersion: 'compact-v1.2',
  summary: {
    establishedFacts: ['主角是江南来的剑客'],
    timelineEvents: ['第一夜进城'],
    openThreads: ['师父的下落'],
    referencedEntities: [{ id: 'att_1', label: '设定集.docx', note: '世界观' }],
    styleConstraints: ['第三人称，克制描写'],
  },
  renderedBlock: '<compacted_history epoch="1">一</compacted_history>',
  metrics: { inputTokens: 100, outputTokens: 10, compressionRatio: 0.1 },
  billing: { charged: true, costCredits: 2, requestId: 'req_1' },
  ...patch,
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

const TURNS = [
  { turnId: 'm1', role: 'user', content: '第一章：进城' },
  { turnId: 'm2', role: 'assistant', content: '城门开着' },
  { turnId: 'm3', role: 'user', content: '第二章：夜雨' },
  { turnId: 'm4', role: 'assistant', content: '屋檐水声不断' },
]

const INPUT = {
  idempotencyKey: computeCompactionIdempotencyKey({
    scopeId: 'scope-1',
    sessionId: 'sess-1',
    branchPathHash: 'hash-a',
    algorithmVersion: COMPACTION_ALGORITHM_VERSION,
  }),
  scopeId: 'scope-1',
  sessionId: 'sess-1',
  branchPathHash: 'hash-a',
  turns: TURNS,
  priorContextHint: '人物：沈砚（剑客）',
  targetMaxTokens: COMPACTION.targetMaxTokens,
  mode: 'creative',
  locale: 'zh-CN',
  schemaVersion: 1,
}

const adapterFor = (transport, overrides = {}) =>
  createBackendCompactionAdapter({
    network: transport,
    endpoints: COMPACTION,
    readAccessToken: () => 'jwt-account-token',
    clientVersion: '9.9.9-test',
    sleep: async () => undefined,
    ...overrides,
  })

test('1. 200：URL / 请求头 / body 全部按 endpoints.json 拼装，返回结构化摘要', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: okPayload() }))
  const adapter = adapterFor(transport)
  const cancel = createCancellationScope().cancellation

  const result = await adapter.compact(INPUT, cancel)

  assert.equal(adapter.kind, 'backend-service')
  assert.equal(transport.calls.length, 1)
  const { request } = transport.calls[0]
  // 端点来自配置（不是代码里的字面量）：拿同一份 JSON 再算一次，逐字节相同
  assert.equal(request.url, buildCompactionUrl(resolveContextCompactionEndpoints(COMPACTION)))
  assert.ok(request.url.endsWith(`${COMPACTION.apiV1Prefix}${COMPACTION.endpoint}`))
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.Authorization, 'Bearer jwt-account-token')
  assert.equal(request.headers['Idempotency-Key'], INPUT.idempotencyKey)
  assert.match(request.headers['Idempotency-Key'], /^[0-9a-f]{64}$/)
  assert.equal(request.headers['X-Client-Version'], '9.9.9-test')
  // 超时也来自配置：缺省走后台档
  assert.equal(request.timeoutMs, COMPACTION.timeoutMs.background)

  const body = JSON.parse(request.body)
  assert.equal(body.schemaVersion, 1)
  // 算法版本必须**真的进请求体**（方案 §5.1）：服务端靠它选提示词模板。
  // 原来这个值只算不传（TS6133 抓到的那条死变量），根因就在这里。
  assert.equal(body.algorithmVersion, COMPACTION_ALGORITHM_VERSION)
  assert.equal(body.mode, 'creative')
  assert.equal(body.locale, 'zh-CN')
  assert.equal(body.targetMaxTokens, COMPACTION.targetMaxTokens)
  assert.equal(body.turns.length, 4)
  assert.equal(body.turns[0].turnId, 'm1')
  assert.equal(body.priorContextHint, '人物：沈砚（剑客）')

  assert.equal(result.kind, 'compacted')
  assert.deepEqual(result.summary.establishedFacts, ['主角是江南来的剑客'])
  assert.equal(result.renderedBlock, '<compacted_history epoch="1">一</compacted_history>')
  assert.equal(result.billing.charged, true)

  // sync 轨道用短超时档
  const syncTransport = makeTransport(async () => ({ status: 200, headers: {}, data: okPayload() }))
  await adapterFor(syncTransport).compact({ ...INPUT, phase: 'sync' }, cancel)
  assert.equal(syncTransport.calls[0].request.timeoutMs, COMPACTION.timeoutMs.sync)
})

test('2. 401 / 403：鉴权失效，本轮降级且**不重试**', async () => {
  for (const status of [401, 403]) {
    const transport = makeTransport(async () => {
      throw httpStatus(status)
    })
    const delays = []
    const adapter = adapterFor(transport, {
      sleep: async (ms) => {
        delays.push(ms)
      },
    })

    const result = await adapter.compact(INPUT, createCancellationScope().cancellation)

    assert.equal(transport.calls.length, 1, `${status} 不该重试`)
    assert.deepEqual(delays, [])
    assert.equal(result.kind, 'disabled')
    assert.equal(result.reason, 'auth-invalid')
    assert.equal(result.authInvalid, true)
    assert.equal(result.status, status)
  }
})

test('3. 402：余额不足 —— **一次都不重发**，只标记该会话暂停后台压缩', async () => {
  const transport = makeTransport(async () => {
    throw httpStatus(402)
  })
  const delays = []
  const adapter = adapterFor(transport, {
    sleep: async (ms) => {
      delays.push(ms)
    },
  })

  const result = await adapter.compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, 1)
  assert.deepEqual(delays, [])
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'insufficient-credit')
  assert.equal(result.pauseBackgroundForSession, true)
  assert.equal(result.authInvalid, undefined)
})

test('4. 413：切片二分重试一次，两半各自单发后合并摘要', async () => {
  const transport = makeTransport(async (request, _options, callIndex) => {
    if (callIndex === 1) {
      throw httpStatus(413)
    }
    const half = JSON.parse(request.body).turns
    return {
      status: 200,
      headers: {},
      data: okPayload({
        summary: {
          establishedFacts: [`半段${half[0].turnId}`],
          timelineEvents: [],
          openThreads: [],
          referencedEntities: [],
          styleConstraints: [],
        },
        renderedBlock: `<compacted_history epoch="half-${half[0].turnId}">x</compacted_history>`,
      }),
    }
  })

  const result = await adapterFor(transport).compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, 3, '一次整段 + 两次半段，绝不无限二分')
  const firstTurns = JSON.parse(transport.calls[0].request.body).turns
  assert.equal(firstTurns.length, 4)
  for (const index of [1, 2]) {
    const halfTurns = JSON.parse(transport.calls[index].request.body).turns
    assert.equal(halfTurns.length, 2)
  }
  // 两半的幂等键必须不同（否则服务端去重会让第二半拿回第一半的结果），但仍是 64 位 hex
  const keys = transport.calls.map((call) => call.request.headers['Idempotency-Key'])
  assert.match(keys[1], /^[0-9a-f]{64}$/)
  assert.notEqual(keys[1], keys[2])

  assert.equal(result.kind, 'compacted')
  assert.equal(result.bisected, true)
  assert.deepEqual(result.summary.establishedFacts, ['半段m1', '半段m3'])
  assert.equal(result.renderedBlock.split('\n').length, 2)
})

test('5. 413 但切片只剩一轮：没法二分，直接降级为窗口裁剪', async () => {
  const transport = makeTransport(async () => {
    throw httpStatus(413)
  })
  const result = await adapterFor(transport).compact(
    { ...INPUT, turns: [TURNS[0]] },
    createCancellationScope().cancellation
  )

  assert.equal(transport.calls.length, 1)
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'payload-too-large')
})

test('6. 429：指数退避重试到上限，之后本轮降级（退避档位来自配置）', async () => {
  const transport = makeTransport(async () => {
    throw httpStatus(429)
  })
  const delays = []
  const adapter = adapterFor(transport, {
    sleep: async (ms) => {
      delays.push(ms)
    },
  })

  const result = await adapter.compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, COMPACTION.retry.maxAttempts)
  assert.deepEqual(
    delays,
    Array.from({ length: COMPACTION.retry.maxAttempts - 1 }, (_, index) =>
      Math.min(COMPACTION.retry.baseDelayMs * 2 ** index, COMPACTION.retry.maxDelayMs)
    )
  )
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'rate-limited')
})

test('7. 5xx：熔断按「一次 compact 调用」计数；冷却后的探针失败立刻开闸、不退避', async () => {
  const transport = makeTransport(async () => {
    throw httpStatus(503)
  })
  const delays = []
  let clock = 1_000
  const adapter = adapterFor(transport, {
    nowMs: () => clock,
    sleep: async (ms) => {
      delays.push(ms)
    },
  })

  // 第一次调用内部重试 maxAttempts 次，但熔断器只 +1 —— 一次抖动不该把整条轨道关停一分钟
  const first = await adapter.compact(INPUT, createCancellationScope().cancellation)
  assert.equal(first.kind, 'disabled')
  assert.equal(first.reason, 'server-error')
  assert.equal(transport.calls.length, COMPACTION.retry.maxAttempts)
  assert.equal(
    adapter.circuitOpen,
    false,
    '熔断按「一次 compact 调用」计失败：一次 5xx（哪怕内部重试 3 次）不该直接熔断'
  )

  // 攒到阈值（3 次调用）才真的开闸
  for (let call = 1; call < COMPACTION.retry.breakerThreshold; call += 1) {
    const degraded = await adapter.compact(INPUT, createCancellationScope().cancellation)
    assert.equal(degraded.reason, 'server-error')
  }
  assert.equal(transport.calls.length, COMPACTION.retry.maxAttempts * COMPACTION.retry.breakerThreshold)
  assert.equal(adapter.circuitOpen, true)

  // 冷却期内：一条请求都不发
  const callsBeforeShortCircuit = transport.calls.length
  const shortCircuited = await adapter.compact(INPUT, createCancellationScope().cancellation)
  assert.equal(shortCircuited.reason, 'circuit-open')
  assert.equal(transport.calls.length, callsBeforeShortCircuit, '熔断期内不许再发请求')
  assert.ok(shortCircuited.retryAfterMs > 0)

  // 冷却到点后放行一枚探针（半开语义）：失败就立刻重新开闸，**不再先退避一轮**
  clock += COMPACTION.retry.breakerCooldownMs + 1
  const delaysBeforeProbe = delays.length
  const probe = await adapter.compact(INPUT, createCancellationScope().cancellation)
  assert.equal(transport.calls.length, callsBeforeShortCircuit + 1, '探针只许一枪')
  assert.equal(probe.reason, 'circuit-open')
  assert.equal(adapter.circuitOpen, true)
  assert.equal(delays.length, delaysBeforeProbe, '探针失败必须立刻开闸，不许先 waitOrCancel 白等一轮')
})

test('8. timeout：按退避重试，耗尽后本轮降级', async () => {
  const transport = makeTransport(async () => {
    throw timeoutError()
  })
  const result = await adapterFor(transport).compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, COMPACTION.retry.maxAttempts)
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'timeout')
})

test('9. 取消：请求在途被撤掉立刻降级，不算失败也不重试', async () => {
  const calls = []
  const hanging = {
    calls,
    fetchJson: (request, options) =>
      new Promise((_resolve, reject) => {
        calls.push({ request, options })
        const signal = options?.signal
        if (signal?.aborted === true) {
          reject(abortedError())
          return
        }
        signal?.addEventListener('abort', () => reject(abortedError()), { once: true })
      }),
  }
  const delays = []
  const scope = createCancellationScope()
  const adapter = adapterFor(hanging, {
    sleep: async (ms) => {
      delays.push(ms)
    },
  })

  const pending = adapter.compact(INPUT, scope.cancellation)
  // 让请求先发出去，再撤作用域（模拟账号切换）
  await new Promise((resolve) => setImmediate(resolve))
  scope.cancel('account-switch')
  const result = await pending

  assert.equal(calls.length, 1)
  assert.deepEqual(delays, [])
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'cancelled')
  // cancel(reason) 的原因必须真的透出来（原来那个 `reason` 变量写了从不读，TS6133 抓的就是它）
  assert.match(result.message, /account-switch/)
})

test('10. 没有账户令牌：不发注定 401 的请求，直接降级', async () => {
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: okPayload() }))
  const result = await adapterFor(transport, { readAccessToken: () => null }).compact(
    INPUT,
    createCancellationScope().cancellation
  )

  assert.equal(transport.calls.length, 0)
  assert.equal(result.kind, 'disabled')
  assert.equal(result.reason, 'not-configured')
})

test('11. 幂等键：同输入逐字节稳定（64 位 hex），三段作用域任一变化就换键', async () => {
  const base = { scopeId: 'scope-1', sessionId: 'sess-1', branchPathHash: 'hash-a', algorithmVersion: 'compact-v1' }
  const key = computeCompactionIdempotencyKey(base)

  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(computeCompactionIdempotencyKey({ ...base }), key)
  assert.notEqual(computeCompactionIdempotencyKey({ ...base, branchPathHash: 'hash-b' }), key)
  assert.notEqual(computeCompactionIdempotencyKey({ ...base, sessionId: 'sess-2' }), key)
  assert.notEqual(computeCompactionIdempotencyKey({ ...base, scopeId: 'scope-2' }), key)
  assert.notEqual(computeCompactionIdempotencyKey({ ...base, algorithmVersion: 'compact-v2' }), key)

  // 请求头里的键必须就是同一函数的结果 —— 重试时才会命中服务端的 24h 幂等窗口
  const transport = makeTransport(async () => ({ status: 200, headers: {}, data: okPayload() }))
  await adapterFor(transport).compact(INPUT, createCancellationScope().cancellation)
  assert.equal(transport.calls[0].request.headers['Idempotency-Key'], INPUT.idempotencyKey)
})

test('12. 端点域校验：字段缺一不可（不合法当场抛，不给半套默认值）', () => {
  const resolved = resolveContextCompactionEndpoints(COMPACTION)
  assert.equal(resolved.baseUrl, COMPACTION.baseUrl)
  // JSON 键 `apiV1Prefix` / `endpoint` 在契约里叫 `apiVersion` / `compactPath`（解析器负责这层映射）
  assert.equal(resolved.apiVersion, COMPACTION.apiV1Prefix)
  assert.equal(resolved.compactPath, COMPACTION.endpoint)
  assert.equal(resolved.timeoutMs.sync, COMPACTION.timeoutMs.sync)
  assert.equal(resolved.watermarks.backgroundRatio, COMPACTION.watermarks.backgroundRatio)

  assert.throws(() => resolveContextCompactionEndpoints({ baseUrl: COMPACTION.baseUrl }), /不合法/)
  assert.throws(() => resolveContextCompactionEndpoints(null), /缺失/)
  assert.throws(
    () =>
      resolveContextCompactionEndpoints({
        ...COMPACTION,
        watermarks: { backgroundRatio: 0.95, syncRatio: 0.9 },
      }),
    /不能高于 syncRatio/
  )
})

test('13. 413 二分半成：前半成功、后半失败 → 保留已成功的半段并如实标 bisected', async () => {
  const logs = []
  const transport = makeTransport(async (request, _options, callIndex) => {
    if (callIndex === 1) {
      throw httpStatus(413)
    }
    if (callIndex === 2) {
      const half = JSON.parse(request.body).turns
      return {
        status: 200,
        headers: {},
        data: okPayload({
          summary: {
            establishedFacts: [`半段${half[0].turnId}`],
            timelineEvents: [],
            openThreads: [],
            referencedEntities: [],
            styleConstraints: [],
          },
          renderedBlock: '<compacted_history epoch="half-1">x</compacted_history>',
        }),
      }
    }
    throw httpStatus(500)
  })
  const adapter = adapterFor(transport, {
    log: (event, detail) => {
      logs.push({ event, detail })
    },
  })

  const result = await adapter.compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, 3)
  // 前半已经扣过费：结果不许丢，也不许整次退化成 disabled
  assert.equal(result.kind, 'compacted')
  assert.equal(result.bisected, true, '半成产物必须如实标 bisected')
  assert.deepEqual(result.summary.establishedFacts, ['半段m1'])
  assert.equal(result.billing.charged, true)
  // 已成功的半段必须写进诊断日志（钱花在哪、留了几段、扣费凭据）
  const partial = logs.find((entry) => entry.event === 'compaction.bisect.partial')
  assert.ok(partial !== undefined, '已扣费的半段结果必须进诊断日志')
  assert.equal(partial.detail.keptHalves, 1)
  assert.equal(partial.detail.reason, 'server-error')
  assert.equal(partial.detail.charged, true)
})

test('14. 413 二分预算耗尽：不再发第二枪（已成功半段保留，不白扣一次费）', async () => {
  let clock = 1_000
  const logs = []
  const transport = makeTransport(async (request, _options, callIndex) => {
    if (callIndex === 1) {
      throw httpStatus(413)
    }
    // 第一半就把二分总预算（两枪的档位超时之和）用光
    clock += COMPACTION.timeoutMs.background * 2
    const half = JSON.parse(request.body).turns
    return {
      status: 200,
      headers: {},
      data: okPayload({
        summary: {
          establishedFacts: [`半段${half[0].turnId}`],
          timelineEvents: [],
          openThreads: [],
          referencedEntities: [],
          styleConstraints: [],
        },
        renderedBlock: '<compacted_history epoch="half-1">x</compacted_history>',
      }),
    }
  })
  const adapter = adapterFor(transport, {
    nowMs: () => clock,
    log: (event, detail) => {
      logs.push({ event, detail })
    },
  })

  const result = await adapter.compact(INPUT, createCancellationScope().cancellation)

  assert.equal(transport.calls.length, 2, '预算耗尽后第二枪不许再发（发出去只会超时 + 白扣费）')
  assert.equal(result.kind, 'compacted')
  assert.equal(result.bisected, true)
  assert.deepEqual(result.summary.establishedFacts, ['半段m1'])
  assert.ok(logs.some((entry) => entry.event === 'compaction.bisect.budget-exhausted'))
})

test('15. level：缺省与 1 都不出键（请求字节与改动前逐字节相同）；2（二级归并）才出现', async () => {
  const bodyOf = async (patch) => {
    const transport = makeTransport(async () => ({ status: 200, headers: {}, data: okPayload() }))
    await adapterFor(transport).compact({ ...INPUT, ...patch }, createCancellationScope().cancellation)
    return transport.calls[0].request.body
  }
  const baseline = await bodyOf({})
  assert.equal('level' in JSON.parse(baseline), false)
  // 显式 1 = 缺省：服务端同样按 1 处理，所以不写键，老服务端看到的字节也不变
  assert.equal(await bodyOf({ level: 1 }), baseline)
  const lvl2 = JSON.parse(await bodyOf({ level: 2 }))
  assert.equal(lvl2.level, 2)
  // 除 level 外其余字段一个不变：二级归并复用同一份请求结构，不是另一套协议
  const { level: _omit, ...rest } = lvl2
  assert.deepEqual(rest, JSON.parse(baseline))
})
