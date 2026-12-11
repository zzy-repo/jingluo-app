// [layer: integration（真 socket / 真 HTTP） | 依赖: node:http 本地 mock SR + 真 runRound | 耗时: <2s]
// 定向：**真网络** E2E ——
//
//   runRound（权威落盘）→ ResponsesTransport（deferCommit/settleTerminal）
//     → ResponsesGateway → **createResponsesFetch（生产适配器）** → HTTP/TCP
//       → 本地 mock「Responses API」服务（有状态、真持久化 response id）
//
// 与 `responses-mock-persistence-e2e` 的区别：那边 fetch 是内存假件，这边**真的过 socket**，
// 因此额外覆盖了三件只有在真连接上才会暴露的事：
//   1) 我的 FetchLike 适配器把真 `ReadableStream` 交给 SDK，流式帧能被解析；
//   2) per-round 认证确实作用在真实请求头上（且不带任何真 Key）；
//   3) HTTP 状态码（4xx）经 `NetworkPort` → `NetworkError('http-status')` → `ok:false` 的往返。
//
// 全程 127.0.0.1 + 随机端口：不碰任何既有服务（本机 :8000/:3000/:8080/:6379 一律不动），
// 不触生产端点，不改 SDK 开关默认。
import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { ResponsesContinuationSdk, ResponsesGateway } = await loadTsModule('src/services/api/responses/index.ts')
const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')
const { createResponsesRoundRequest } = await import('../helpers/stateful-responses-transport.mjs')
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')

// ─────────────────────────── 本地 mock SR（真 HTTP） ───────────────────────────

const requestIdFor = (index) => `12345678-1234-4123-8123-${String(index).padStart(12, '0')}`

const startMockSr = async ({ structuredMissing = false } = {}) => {
  const stored = new Map()
  const calls = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !(req.url ?? '').startsWith('/v1/responses')) {
      res.writeHead(404).end('not found')
      return
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const index = calls.length + 1
      const previous = body.previous_response_id ?? null
      calls.push({
        index,
        url: req.url,
        previous,
        inputLength: Array.isArray(body.input) ? body.input.length : null,
        input: body.input,
        bytes: Buffer.concat(chunks).length,
        stream: body.stream === true,
        authorization: req.headers.authorization ?? null,
      })

      res.setHeader('x-request-id', index === 2 && !structuredMissing ? 'Bearer fixture-private' : requestIdFor(index))
      if (previous !== null && !stored.has(previous)) {
        res.writeHead(structuredMissing ? 404 : 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: structuredMissing
          ? { type: 'invalid_request_error', code: 'previous_response_not_found', message: 'previous response was not found', param: null }
          : { message: 'previous_response_id not found' } }))
        return
      }

      const id = `resp_${index}`
      const text = `答案${index}`
      stored.set(id, { id, previous, output_text: text })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const frames = [
        { type: 'response.created', response: { id, model: body.model } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
        { type: 'response.output_text.delta', output_index: 0, delta: text },
        { type: 'response.output_text.done', output_index: 0 },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
        { type: 'response.completed', response: { id, usage: {} } },
      ]
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  return {
    baseUrl,
    stored,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 最小真 NetworkPort：只为把真 HTTP 接进生产适配器（web 端口的同一形状）。 */
const makeNetwork = () => ({
  async fetchStream(request, options = {}) {
    const response = await fetch(request.url, {
      method: request.method ?? 'POST',
      headers: request.headers,
      body: request.body,
      signal: options.signal,
    })
    const headers = Object.fromEntries(response.headers)
    if (!response.ok) {
      const bodyText = await response.text()
      const { NetworkError } = await loadTsModule('src/services/net/port.ts')
      throw new NetworkError('http-status', 'upstream-not-ok', {
        status: response.status,
        headers,
        bodyText,
      })
    }
    return { status: response.status, headers, body: response.body, hadBody: true }
  },
  async fetchJson() {
    throw new Error('不该被调用')
  },
})

// ─────────────────────────── 客户端装配 ───────────────────────────

const cancellation = () => {
  const listeners = new Set()
  const token = {
    cancelled: false,
    onCancel(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fire() {
      token.cancelled = true
      for (const listener of listeners) listener()
    },
  }
  return token
}

const planPorts = () => {
  let id = 0
  let now = 1_000
  return {
    clock: { now: () => (now += 1) },
    ids: { next: () => `id-${(id += 1)}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'deepseek-chat' },
  }
}

const portsOf = ({ transport, cancel }) => ({
  store: { saveSession: async () => undefined },
  registry: { begin: () => true, end: () => {} },
  transport,
  newCancellation: () => cancel ?? cancellation(),
  plan: planPorts(),
  canContinue: () => false,
})

const buildStack = async ({ token = null, onCall, mock: providedMock, structuredMissing } = {}) => {
  const mock = providedMock ?? await startMockSr({ structuredMissing })
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  let calls = 0
  const gateway = new ResponsesGateway({
    baseUrl: mock.baseUrl,
    sdk,
    stream: true,
    fetchImpl: createResponsesFetch({
      network: makeNetwork(),
      readAuthorization: () => {
        calls += 1
        return token
      },
    }),
  })
  const diags = []
  const keys = []
  const build = createResponsesRoundRequest({
    baseSystemPrompt: 'SYS',
    readCustomPrompt: () => '',
    readAccountId: () => 'acct-local',
    readEndpointId: () => 'sr-mock-http',
    resolveEndpoint: async () => ({ baseUrl: mock.baseUrl, model: 'deepseek-chat' }),
    log: () => undefined,
  })
  const transport = createResponsesChatTransport({
    gateway,
    toRoundRequest: async (request) => {
      if (typeof onCall === 'function') onCall(mock.calls.length + 1)
      const round = await build(request)
      keys.push(round.key)
      return round
    },
    diagnostic: (event, detail) => diags.push([event, detail]),
  })
  return { mock, sdk, transport, diags, keys, authReads: () => calls }
}

const attemptsOf = (stack) => stack.diags.findLast(([event]) => event === 'round-attempts')[1].attempts
const attemptSummary = ({ mode, reason, inputItems, hasPreviousResponseId, status, requestId }) =>
  [mode, reason, inputItems, hasPreviousResponseId, status, requestId]

const settledOf = (diags) => diags.filter(([event]) => event === 'round-settled').map(([, detail]) => detail)

// ─────────────────────────── 用例 ───────────────────────────

test('HTTP-E2E-1 真 socket 两轮续接：第二轮带第一轮的 response id，且只发本轮新增', async () => {
  const stack = await buildStack()
  try {
    const ports = portsOf({ transport: stack.transport })
    const plan = planPorts()

    const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
    assert.equal(first.ok, true)
    assert.equal(first.value.status, 'done')
    assert.match(JSON.stringify(first.value.session), /答案1/, '流式帧真的解码成正文并落进了会话')
    assert.equal(stack.mock.calls[0].previous, null)

    const second = await runRound(
      ports,
      planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
    )
    assert.equal(second.ok, true)
    assert.equal(second.value.status, 'done')
    assert.equal(stack.mock.calls[1].previous, 'resp_1', '真 HTTP 上第二轮带了上一轮 id')
    assert.equal(stack.mock.calls[1].inputLength, 1, '增量只发新增项')
    assert.deepEqual(
      settledOf(stack.diags).map((detail) => detail.reason),
      ['committed', 'committed'],
    )
  } finally {
    await stack.mock.close()
  }
})

test('HTTP-E2E-2 认证按轮作用在真实请求头上，且没有任何真 Key', async () => {
  const stack = await buildStack({ token: 'tok-local-not-a-real-key' })
  try {
    const ports = portsOf({ transport: stack.transport })
    const plan = planPorts()
    const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
    assert.equal(first.ok, true)
    const second = await runRound(
      ports,
      planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
    )
    assert.equal(second.ok, true)
    for (const call of stack.mock.calls) {
      assert.equal(call.authorization, 'Bearer tok-local-not-a-real-key', '头是按轮现取后注入的')
    }
    assert.equal(stack.authReads() >= 2, true, '每轮各读一次，不是构造时快照')
  } finally {
    await stack.mock.close()
  }
})

test('HTTP-E2E-3 真 400（无机器可读失效标记）：不重试，落盘明确 HTTP 错误', async () => {
  // 只有错误消息、没有机器可读标记的 400 不自动补发完整历史。
  const stack = await buildStack()
  try {
    const ports = portsOf({ transport: stack.transport })
    const plan = planPorts()
    const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
    assert.equal(first.ok, true)

    stack.mock.stored.clear()
    const second = await runRound(
      ports,
      planSend({ session: first.value.session, text: '问题二', files: [] }, plan),
    )

    assert.equal(stack.mock.calls.length, 2, '没有自动重试（一次请求就结束）')
    assert.equal(stack.mock.calls.at(-1).previous, 'resp_1', '第二轮按续接发出')
    assert.equal(second.ok, true, '业务编排正常完成，回复落盘为错误')
    assert.equal(second.value.status, 'error', '非 2xx 绝不能伪装成空的成功回复')
    assert.equal(second.value.reply.error.kind, 'http')
    assert.equal(second.value.reply.error.status, 400)
    const attempts = attemptsOf(stack)
    assert.deepEqual(attempts.map(attemptSummary), [['incremental', 'continue', 1, true, 400, undefined]])
    assert.equal(attempts[0].invalidated, false)
    assert.ok(!JSON.stringify(attempts).includes('fixture-private'))
    assert.equal(settledOf(stack.diags).at(-1).reason, 'not-done')
    assert.equal(stack.sdk.inspect(stack.keys.at(-1)), undefined, '错误轮次不推进旧点')
  } finally {
    await stack.mock.close()
  }
})

test('HTTP-E2E-5 结构化 404 只补发一次，恢复完整历史并为下一轮续接', async (t) => {
  const stack = await buildStack({ structuredMissing: true })
  try {
    const ports = portsOf({ transport: stack.transport })
    const plan = planPorts()
    const first = await runRound(ports, planSend({ session: null, text: '问题一', files: [] }, plan))
    assert.equal(first.value.status, 'done')
    stack.mock.stored.clear()
    const next = await runRound(ports, planSend({ session: first.value.session, text: '问题二', files: [] }, plan))
    assert.equal(next.value.status, 'done')
    assert.deepEqual(stack.mock.calls.map(({ previous }) => previous), [null, 'resp_1', null])
    assert.deepEqual(stack.mock.calls[2].input.map(({ role, content }) => [role, content]), [
      ['user', '问题一'], ['assistant', '答案1'], ['user', '问题二'],
    ])
    const { bytes: incrementalBytes } = stack.mock.calls[1]
    const { bytes: fullBytes } = stack.mock.calls[2]
    assert.ok(incrementalBytes < fullBytes)
    t.diagnostic(`同一轮尝试的请求体 UTF-8：incremental=${incrementalBytes}B full=${fullBytes}B`)
    assert.equal(stack.sdk.inspect(stack.keys.at(-1)).responseId, 'resp_3')
    assert.equal(settledOf(stack.diags).at(-1).preparedReason, 'recovered')
    const attempts = attemptsOf(stack)
    assert.deepEqual(attempts.map(attemptSummary), [
      ['incremental', 'continue', 1, true, 404, requestIdFor(2)],
      ['full', 'recovered', 3, false, 200, requestIdFor(3)],
    ])
    assert.equal(attempts[0].invalidated, true)
    assert.equal(attempts[1].completed, true)
    assert.deepEqual(Object.keys(attempts[1]).sort(), [
      'aborted', 'completed', 'durationMs', 'hasPreviousResponseId', 'inputItems',
      'invalidated', 'mode', 'reason', 'requestBytes', 'requestId', 'status',
    ])
    const third = await runRound(ports, planSend({ session: next.value.session, text: '问题三', files: [] }, plan))
    assert.equal(third.value.status, 'done')
    assert.equal(stack.mock.calls[3].previous, 'resp_3')
  } finally {
    await stack.mock.close()
  }
})

test('HTTP-E2E-6 SDK 重建后，以宿主序列化再读取的会话全量恢复', async () => {
  const stack = await buildStack()
  const directory = await mkdtemp(join(tmpdir(), 'jingluo-responses-'))
  const savedPath = join(directory, 'session.json')
  try {
    const plan = planPorts()
    const first = await runRound({
      ...portsOf({ transport: stack.transport }),
      store: { saveSession: async (session) => {
        assert.equal(stack.sdk.size(), 0, '包含终态写入在内，落盘完成前都不能立点')
        const handle = await open(savedPath, 'w')
        try {
          await handle.writeFile(JSON.stringify(session))
          await handle.sync()
        } finally {
          await handle.close()
        }
      } },
    }, planSend({ session: null, text: '问题一', files: [] }, plan))
    assert.equal(first.value.status, 'done')
    assert.equal(stack.sdk.inspect(stack.keys.at(-1)).responseId, 'resp_1')
    const restarted = await buildStack({ mock: stack.mock })
    assert.equal(restarted.sdk.size(), 0)
    const saved = JSON.parse(await readFile(savedPath, 'utf8'))
    const second = await runRound(portsOf({ transport: restarted.transport }),
      planSend({ session: saved, text: '问题二', files: [] }, plan))
    assert.equal(second.value.status, 'done')
    assert.equal(stack.mock.calls[1].previous, null)
    assert.deepEqual(stack.mock.calls[1].input.map(({ role, content }) => [role, content]), [
      ['user', '问题一'], ['assistant', '答案1'], ['user', '问题二'],
    ])
    assert.equal(settledOf(restarted.diags).at(-1).preparedReason, 'no-point')
  } finally {
    await Promise.all([stack.mock.close(), rm(directory, { recursive: true, force: true })])
  }
})

test('HTTP-E2E-4 取消：stopped 且不成为下一轮的续接点', async () => {
  const cancel = cancellation()
  const stack = await buildStack({ onCall: (index) => { if (index === 2) cancel.fire() } })
  try {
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
    assert.notEqual(stack.mock.calls.at(-1).previous, 'resp_2', '被取消那轮不许变成续接点')
  } finally {
    await stack.mock.close()
  }
})
