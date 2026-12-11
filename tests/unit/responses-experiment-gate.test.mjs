// [layer: unit | 依赖: 无（假 NetworkPort） | 耗时: <300ms]
// 定向：Responses FetchLike 适配（认证按轮）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createResponsesFetch } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesFetch.ts',
)
const { NetworkError } = await loadTsModule('src/services/net/port.ts')

const streamOf = (...chunks) => {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

/** 假 NetworkPort：记录每次调用的请求，按脚本返回 / 抛错。 */
const fakeNetwork = (script) => {
  const calls = []
  return {
    calls,
    async fetchStream(request, options) {
      calls.push({ request, options })
      return await script(request, calls.length)
    },
    async fetchJson() {
      throw new Error('不该被调用')
    },
  }
}

// ───────────────────── FetchLike 适配（认证按轮） ─────────────────────

const okResponse = () => ({ status: 200, headers: {}, body: streamOf('a', 'b'), hadBody: true })

test('FETCH-B1 每轮现取 token：两次调用各读一次，不缓存、不共享', async () => {
  const tokens = ['tok-1', 'tok-2']
  let reads = 0
  const network = fakeNetwork(async () => okResponse())
  const fetchLike = createResponsesFetch({
    network,
    readAuthorization: () => tokens[reads++] ?? null,
  })

  await fetchLike('https://sr.test/v1/responses', { method: 'POST', headers: {}, body: '{}' })
  await fetchLike('https://sr.test/v1/responses', { method: 'POST', headers: {}, body: '{}' })

  assert.equal(reads, 2, '每次出站前各读一次')
  assert.equal(network.calls[0].request.headers.authorization, 'Bearer tok-1')
  assert.equal(network.calls[1].request.headers.authorization, 'Bearer tok-2')
})

test('FETCH-B2 读不到 token ⇒ 不带 authorization（不写空串冒充）', async () => {
  const network = fakeNetwork(async () => okResponse())
  const fetchLike = createResponsesFetch({ network, readAuthorization: () => null })
  await fetchLike('https://sr.test/v1/responses', { method: 'POST', headers: {}, body: '{}' })
  assert.equal('authorization' in network.calls[0].request.headers, false)
})

test('FETCH-B3 x-api-key 渠道按自己的头形态放（不套 Bearer）', async () => {
  const network = fakeNetwork(async () => okResponse())
  const fetchLike = createResponsesFetch({
    network,
    readAuthorization: () => 'k-1',
    authHeader: 'x-api-key',
  })
  await fetchLike('https://sr.test/v1/responses', { method: 'POST', headers: {}, body: '{}' })
  assert.equal(network.calls[0].request.headers['x-api-key'], 'k-1')
  assert.equal('authorization' in network.calls[0].request.headers, false)
})

test('FETCH-B4 端口把非 2xx 当错误抛出 → 翻回 ok:false（不吞别的错误）', async () => {
  const network = fakeNetwork(async () => {
    throw new NetworkError('http-status', 'boom', { status: 500, bodyText: 'sr-boom' })
  })
  const fetchLike = createResponsesFetch({ network, readAuthorization: () => 'tok' })
  const response = await fetchLike('https://sr.test/v1/responses', {
    method: 'POST',
    headers: {},
    body: '{}',
  })
  assert.equal(response.ok, false)
  assert.equal(response.status, 500)
  assert.equal(await response.text(), 'sr-boom')
  assert.equal(response.body, null)
})

test('FETCH-B5 2xx 流式正文原样交给 SDK（body 透传 + text() 能读完）', async () => {
  const network = fakeNetwork(async () => okResponse())
  const fetchLike = createResponsesFetch({ network, readAuthorization: () => 'tok' })
  const response = await fetchLike('https://sr.test/v1/responses', {
    method: 'POST',
    headers: {},
    body: '{}',
  })
  assert.equal(response.ok, true)
  assert.equal(response.status, 200)
  assert.ok(response.body instanceof ReadableStream, 'body 必须是真 ReadableStream')
  assert.equal(await response.text(), 'ab')
})
