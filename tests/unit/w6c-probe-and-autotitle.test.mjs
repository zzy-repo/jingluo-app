// [layer: unit | 依赖: 无（纯 Node，零浏览器/零网络/零真机） | 耗时: <2s] W6-c
//
// W6-C（`net-probe-and-autotitle-pure`）收口两处结构性遗留：
//
//   [A] 探测走端口：`probeProvider` 不再自己判平台、自己拿 fetch / CapacitorHttp。传输在
//       `net/probe.ts` 的两个适配器里，本文件逐档验「web 与 native 对同一种失败给同一个 reason」，
//       并验 reason 用的是 `port.ts` 那一套五档词汇（与 `NETWORK_ERROR_KINDS` 同键）。
//   [B] 探测对外行为不变：`ProviderProbeResult` 形状、非法地址、401 记账、参数透传，
//       用一个 fake `NetProbe` 注入验证（不碰真网络）。
//   [C] `autoTitleQueue` 纯化：限流判定改成注入，限流器本身的并发 / 有界队列 / 溢出 / 取消 /
//       限流计数原样成立，且注入的判定器**真的被调用**（不是摆设）。
//
//   node tests/unit/w6c-probe-and-autotitle.test.mjs
//
// 只 import 真实源码；fetch / CapacitorHttp 用注入的桩，平台判定也用注入的桩。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installChatEnv } from '../helpers/dom-env.mjs'

// 原生桥替身（probe.ts 顶层 import @capacitor/core，单测必须挡掉）；顺带挡掉诊断入口
installChatEnv()

// 构建期注入的常量与 localStorage（apiConfig 的读写在 Node 里没有宿主）
globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.__INTERNAL_BUILD__ = false
globalThis.__log = { records: [], events: [], actions: [] }
const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
}

const apiConfig = await import('../../src/services/api/apiConfig.ts')
const client = await import('../../src/services/api/client.ts')
const keyRejection = await import('../../src/services/api/keyRejection.ts')
const probeModule = await import('../../src/services/net/probe.ts')
const { createWebNetProbe, createNativeNetProbe, PROBE_REASON_OF_NETWORK_KIND } = probeModule
const pureQueue = await import('../../src/services/chat/pure/autoTitleQueue.ts')
const queueAdapter = await import('../../src/services/chat/autoTitleQueue.ts')

const { ApiError, NETWORK_ERROR_KINDS, probeProvider } = client

apiConfig.setBaseUrl('https://api.test.invalid')
apiConfig.setApiKey('sk-w6c')

const PROBE_URL = 'https://api.test.invalid/v1/models'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 记录一次调用并复用它：桩要能证明「注入的东西真的被用上了」 */
const spy = (impl) => {
  const calls = []
  const fn = (...args) => {
    calls.push(args)
    return impl(...args)
  }
  fn.calls = calls
  return fn
}

/** 永不自己结束的 fetch 桩：只有 budget / 取消能让它失败 */
const hangingFetch = (url, init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  })

/** 普通 JSON 响应 */
const jsonResponse = (body, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

// ───────────────────────── [A] NetProbe：web 适配器 ─────────────────────────

test('[A1] web 适配器：拿到模型列表就算通，url / 鉴权头来自注入的构造器', async () => {
  const fetch = spy(async () => jsonResponse({ data: [{ id: 'm-alpha' }, { id: 'm-beta' }] }))
  const headers = spy(() => ({ 'x-api-key': 'sk-w6c' }))
  const probe = createWebNetProbe({ modelsPath: '/v1/models', headers, fetch })

  const result = await probe.probe({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })

  assert.deepEqual(result, { ok: true, status: 200, models: ['m-alpha', 'm-beta'] })
  assert.equal(fetch.calls[0][0], PROBE_URL, '端口自己拼 baseUrl + modelsPath')
  assert.deepEqual(fetch.calls[0][1].headers, { 'x-api-key': 'sk-w6c' }, '鉴权头必须来自注入的构造器')
  assert.deepEqual(headers.calls[0][0], { baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
  assert.ok(fetch.calls[0][1].signal, '预算/取消必须挂在底层请求上')
})

test('[A2] web 适配器：超时 / 网络错 / 非 2xx / 非 JSON / 网页 各归各档', async () => {
  const base = 'https://api.test.invalid'
  const run = (fetch) => createWebNetProbe({ modelsPath: '/v1/models', fetch }).probe({ baseUrl: base, apiKey: 'k', timeoutMs: 20 })

  assert.deepEqual(await run(hangingFetch), { ok: false, models: [], reason: 'timeout' })

  const network = await run(async () => {
    throw new TypeError('fetch failed')
  })
  assert.equal(network.reason, 'network')
  assert.equal(network.message, 'fetch failed', 'network 档要带原文，界面才有东西可展示')

  const http = await run(async () =>
    jsonResponse({ error: { message: 'Invalid API Key' } }, 401)
  )
  assert.deepEqual(http, { ok: false, status: 401, models: [], reason: 'http', message: 'Invalid API Key' })

  const notJson = await run(async () => jsonResponse('definitely not json'))
  assert.deepEqual(notJson, { ok: false, status: 200, models: [], reason: 'json', message: 'definitely not json' })

  const html = await run(
    async () => new Response('<html>gateway</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  )
  assert.deepEqual(html, { ok: false, status: 200, models: [], reason: 'html' })
})

test('[A3] 网页先于状态码判定：401 + HTML 报错页算 html（不去记「Key 失效」）', async () => {
  const probe = createWebNetProbe({
    modelsPath: '/v1/models',
    fetch: async () => new Response('<html>401</html>', { status: 401, headers: { 'content-type': 'text/html' } }),
  })
  const result = await probe.probe({ baseUrl: 'https://api.test.invalid', apiKey: 'k' })
  assert.equal(result.reason, 'html')
  assert.equal(result.status, 401)
})

// ───────────────────────── [A] NetProbe：native 适配器 ─────────────────────────

test('[A4] native 适配器：与 web 同形状同分档（CapacitorHttp 的 data 直接当正文）', async () => {
  const base = 'https://api.test.invalid'
  const make = (get) => createNativeNetProbe({ modelsPath: '/v1/models', http: { get } })
  const run = (get, timeoutMs) => make(get).probe({ baseUrl: base, apiKey: 'k', timeoutMs })

  const ok = await run(async () => ({ status: 200, data: { data: [{ id: 'n-1' }] } }))
  assert.deepEqual(ok, { ok: true, status: 200, models: ['n-1'] })

  // 原生桥给字符串正文：原样解析；给的不是 JSON 就落 json 档（与 web 一致）
  const asText = await run(async () => ({ status: 200, data: JSON.stringify({ models: ['n-2'] }) }))
  assert.deepEqual(asText, { ok: true, status: 200, models: ['n-2'] })

  const notJson = await run(async () => ({ status: 200, data: 'not json at all' }))
  assert.equal(notJson.reason, 'json')

  const http = await run(async () => ({ status: 503, data: 'upstream down' }))
  assert.deepEqual(http, { ok: false, status: 503, models: [], reason: 'http', message: 'upstream down' })

  const network = await run(async () => {
    throw new Error('bridge exploded')
  })
  assert.equal(network.reason, 'network')
  assert.equal(network.message, 'bridge exploded')

  // 原生端没有 content-type 可读（CapacitorHttp 只给 data）：按接口数据当 JSON，
  // 所以 HTML 正文在这里落 json 档 —— 接线前就是这个口径，不能因为换成端口而变化
  const htmlLike = await run(async () => ({ status: 200, data: '<html>gateway</html>' }))
  assert.equal(htmlLike.reason, 'json')
})

test('[A5] native 适配器：超预算算 timeout（桥不支持 AbortSignal，用守卫竞速）', async () => {
  const never = () => new Promise(() => {})
  const result = await createNativeNetProbe({ modelsPath: '/v1/models', http: { get: never } }).probe({
    baseUrl: 'https://api.test.invalid',
    apiKey: 'k',
    timeoutMs: 20,
  })
  assert.deepEqual(result, { ok: false, models: [], reason: 'timeout' })
})

// ───────────────────────── [A] 错误词汇表同源 ─────────────────────────

test('[A6] 探测 reason 与 request() 用同一套五档词汇（NETWORK_ERROR_KINDS 同键）', () => {
  assert.deepEqual(
    Object.keys(PROBE_REASON_OF_NETWORK_KIND).sort(),
    Object.keys(NETWORK_ERROR_KINDS).sort(),
    '两张映射表必须同键：键集合变化意味着有人开了第二套错误词汇'
  )
  assert.deepEqual(PROBE_REASON_OF_NETWORK_KIND, {
    network: 'network',
    timeout: 'timeout',
    'http-status': 'http',
    protocol: 'json',
    aborted: 'timeout',
  })
})

// ───────────────────────── [B] probeProvider 对外行为不变 ─────────────────────────

test('[B1] probeProvider 非法地址：不发请求，直接 invalid', async () => {
  const built = spy(() => ({ probe: async () => ({ ok: true, models: ['should-not-happen'] }) }))
  probeModule.setNetProbeFactory((options) => built(options))
  try {
    const result = await probeProvider({ baseUrl: '', apiKey: 'k' })
    assert.deepEqual(result, { ok: false, models: [], reason: 'invalid' })
    assert.equal(built.calls.length, 0, '地址非法时不该建端口、更不该发请求')
  } finally {
    probeModule.setNetProbeFactory(null)
  }
})

test('[B2] probeProvider 原样交回端口结果，并把 spec / Key / 预算透传下去', async () => {
  const spec = apiConfig.getCurrentSpec()
  const canned = { ok: false, status: 500, models: [], reason: 'http', message: 'boom' }
  const probed = spy(async () => canned)
  const built = spy(() => ({ probe: probed }))
  probeModule.setNetProbeFactory((options) => built(options))
  try {
    const result = await probeProvider({ baseUrl: 'https://api.test.invalid/', apiKey: 'sk-w6c' })
    // 返回类型/形状不变：端口给什么就交回什么（差一个字段都算破坏）
    assert.deepEqual(result, canned)

    assert.equal(built.calls.length, 1)
    const options = built.calls[0][0]
    assert.equal(options.modelsPath, spec.paths.models, '路径来自当前 spec')
    assert.equal(typeof options.headers, 'function', '鉴权头由 api 层构造后注入')

    const headers = options.headers({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
    assert.ok(JSON.stringify(headers).includes('sk-w6c'), '注入的鉴权头必须真的带上这把 Key')
    assert.equal(probed.calls.length, 1)
  } finally {
    probeModule.setNetProbeFactory(null)
  }
})

test('[B3] probeProvider 传给端口的是规范化地址 + Key + 默认预算；401 仍记一次「Key 已失效」', async () => {
  keyRejection.clearKeyRejection()
  const calls = []
  probeModule.setNetProbeFactory(() => ({
    probe: async (input) => {
      calls.push(input)
      return { ok: false, status: 401, models: [], reason: 'http', message: 'Invalid API Key' }
    },
  }))
  try {
    const result = await probeProvider({ baseUrl: 'https://api.test.invalid///', apiKey: 'sk-w6c' })
    assert.deepEqual(result, { ok: false, status: 401, models: [], reason: 'http', message: 'Invalid API Key' })
    assert.deepEqual(calls[0], {
      baseUrl: 'https://api.test.invalid',
      apiKey: 'sk-w6c',
      timeoutMs: client.DEFAULT_REQUEST_TIMEOUT_MS,
    })
    assert.equal(keyRejection.isKeyRejected(), true, '401 → markKeyRejected(probe)，与接线前一致')
  } finally {
    probeModule.setNetProbeFactory(null)
    keyRejection.clearKeyRejection()
  }
})

test('[B4] probeProvider 的 401 记账只在 http 档：401 + 网页不记「Key 失效」', async () => {
  keyRejection.clearKeyRejection()
  probeModule.setNetProbeFactory(() => ({
    probe: async () => ({ ok: false, status: 401, models: [], reason: 'html' }),
  }))
  try {
    const result = await probeProvider({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
    assert.equal(result.reason, 'html')
    assert.equal(keyRejection.isKeyRejected(), false)
  } finally {
    probeModule.setNetProbeFactory(null)
  }
})

test('[B5] probeProvider 不抛异常：端口自己炸了也回 { ok: false, reason: network }', async () => {
  probeModule.setNetProbeFactory(() => ({
    probe: async () => {
      throw new Error('port impl violated the contract')
    },
  }))
  try {
    const result = await probeProvider({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
    assert.deepEqual(result, { ok: false, models: [], reason: 'network', message: 'port impl violated the contract' })
  } finally {
    probeModule.setNetProbeFactory(null)
  }
})

test('[B6] 端到端（web 适配器 + 真 probeProvider）：同样的输入还是同样的两档结果', async () => {
  // 不换 factory：走 client.ts 的真实建端口路径（按平台选 → 单测里是 web），只把 fetch 换掉
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => jsonResponse({ data: [{ id: 'real-path-model' }] })
    const ok = await probeProvider({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
    assert.deepEqual(ok, { ok: true, status: 200, models: ['real-path-model'] })

    globalThis.fetch = async () => new Response('<html/>', { status: 200, headers: { 'content-type': 'text/html' } })
    const html = await probeProvider({ baseUrl: 'https://api.test.invalid', apiKey: 'sk-w6c' })
    assert.deepEqual(html, { ok: false, status: 200, models: [], reason: 'html' })
  } finally {
    globalThis.fetch = original
  }
})

// ───────────────────────── [C] pure/autoTitleQueue ─────────────────────────

/** 受控任务：自己决定什么时候完成 */
const deferred = () => {
  let settle
  let fail
  const promise = new Promise((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  return { promise, settle, fail }
}

test('[C1] 纯层只留机制：预算数值由适配层从 limits.ts 组装（搬家没搬丢常量、也没搬出第二份）', async () => {
  const { LIMITS } = await import('../../src/services/limits.ts')
  assert.equal(queueAdapter.AUTO_TITLE_MAX_CONCURRENCY, LIMITS.autoTitle.concurrency)
  assert.equal(queueAdapter.AUTO_TITLE_MAX_QUEUE, LIMITS.autoTitle.maxQueue)
  assert.deepEqual(queueAdapter.AUTO_TITLE_DEFAULT_LIMITS, {
    concurrency: LIMITS.autoTitle.concurrency,
    maxQueue: LIMITS.autoTitle.maxQueue,
  })
  // 纯层没有默认预算（工厂必须显式给数）：这样「2 / 6」不会在仓里出现第二份
  assert.equal(pureQueue.AUTO_TITLE_DEFAULT_LIMITS, undefined)
  assert.equal(pureQueue.autoTitleLimiter, undefined, '单例是接线，留在适配层')
})

test('[C2] 并发上限 + 有界队列：第 N+1 个排队，不是直接发', async () => {
  const limiter = pureQueue.createAutoTitleLimiter({ concurrency: 2, maxQueue: 4 })
  const tasks = [deferred(), deferred(), deferred()]
  const runs = tasks.map((t) => limiter.run(() => t.promise))

  let stats = limiter.stats()
  assert.equal(stats.active, 2, '同时最多 2 个在飞')
  assert.equal(stats.queued, 1, '第 3 个进队列')
  assert.equal(stats.peak, 2)

  tasks[0].settle('a')
  assert.deepEqual(await runs[0], { status: 'done', value: 'a' })
  await sleep(0)
  stats = limiter.stats()
  assert.equal(stats.active, 2, '坑位空出来立刻放行排队的那一个')
  assert.equal(stats.queued, 0)

  tasks[1].settle('b')
  tasks[2].settle('c')
  await Promise.all([runs[1], runs[2]])
  stats = limiter.stats()
  assert.equal(stats.started, 3)
  assert.equal(stats.completed, 3)
  assert.equal(stats.active, 0)
})

test('[C3] 队列溢出：明确 skipped(dropped) 并计数，不打上游', async () => {
  const limiter = pureQueue.createAutoTitleLimiter({ concurrency: 1, maxQueue: 1 })
  const holder = deferred()
  const started = spy(() => holder.promise)

  const first = limiter.run(started)
  const second = limiter.run(started)
  const third = limiter.run(started)

  assert.deepEqual(await third, { status: 'skipped', reason: 'dropped' })
  assert.equal(started.calls.length, 1, '被丢弃的那个不发请求')
  assert.equal(limiter.stats().dropped, 1)

  holder.settle('ok')
  await Promise.all([first, second])
  assert.equal(started.calls.length, 2)
})

test('[C4] 排队期间被调用方取消：skipped(aborted)，不占坑、不发请求', async () => {
  const limiter = pureQueue.createAutoTitleLimiter({ concurrency: 1, maxQueue: 2 })
  const holder = deferred()
  const controller = new AbortController()
  const queued = spy(() => Promise.resolve('queued-result'))

  const first = limiter.run(() => holder.promise)
  const second = limiter.run(queued, controller.signal)

  controller.abort()
  assert.deepEqual(await second, { status: 'skipped', reason: 'aborted' })
  const stats = limiter.stats()
  assert.equal(stats.aborted, 1)
  assert.equal(stats.queued, 0, '取消后必须从队列里摘掉')
  assert.equal(queued.calls.length, 0)

  holder.settle('done')
  assert.deepEqual(await first, { status: 'done', value: 'done' })
})

test('[C5] 注入的限流判定器真的被调用，且 throttled / failed 分开计数', async () => {
  // 纯层拿不到 classifyApiError：判定器完全来自注入。这里用一个「说真话的桩」——
  // 只有带 429 的那条算限流，其余一律不算
  const isRateLimited = spy((error) => error?.status === 429)
  const isThrottled = pureQueue.createIsAutoTitleThrottled(isRateLimited)
  const limiter = pureQueue.createAutoTitleLimiter({ concurrency: 1, maxQueue: 1 })

  const throttled = Object.assign(new Error('slow down'), { status: 429 })
  const plain = new Error('socket hang up')

  assert.equal(isThrottled(throttled), true)
  assert.equal(isThrottled(plain), false)
  assert.equal(isRateLimited.calls.length, 2, '注入的判定器每次都要被问一遍（不是摆设）')

  limiter.note(isThrottled(throttled) ? 'throttled' : 'failed')
  limiter.note(isThrottled(plain) ? 'throttled' : 'failed')

  const stats = limiter.stats()
  assert.equal(stats.throttled, 1, '限流单列')
  assert.equal(stats.failed, 1, '普通失败不混进限流')
  assert.equal(isRateLimited.calls.length, 4, '记账的两次也要问注入的判定器')
})

test('[C6] 报文兜底：非 429 的中转限流文案仍判得出（注入返回 false 也一样）', () => {
  const neverRateLimited = () => false
  const isThrottled = pureQueue.createIsAutoTitleThrottled(neverRateLimited)

  assert.equal(isThrottled(Object.assign(new Error('whatever'), { status: 400 })), false)
  assert.equal(isThrottled(new Error('Rate limit exceeded, retry later')), true)
  assert.equal(isThrottled('too many requests'), true)
  assert.equal(isThrottled(undefined), false)
})

test('[C7] 生产适配层把真实 classifyApiError 绑上了（既有 import 零改动）', () => {
  assert.equal(typeof queueAdapter.isAutoTitleThrottled, 'function')
  assert.equal(queueAdapter.isAutoTitleThrottled(new ApiError('http', 'rate limited', 429)), true)
  assert.equal(queueAdapter.isAutoTitleThrottled(new Error('boom')), false)
  // 生产单例与纯层工厂是同一个实现：搬家后 stats 口径不变
  assert.deepEqual(
    Object.keys(queueAdapter.autoTitleStats()).sort(),
    Object.keys(pureQueue.createAutoTitleLimiter({ concurrency: 2, maxQueue: 6 }).stats()).sort()
  )
})
