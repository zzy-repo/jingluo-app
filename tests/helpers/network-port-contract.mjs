// P3-c：NetworkPort 合同套件（适配器无关）。Web 适配器（注入假 fetch）与 fake 适配器各自传一个 harness 进来，
// 必须得到同样的结果。本文件不 import 任何 src，被测对象全部由调用方注入。
//
//   harness.create(spec) → { port, seen }
//     spec = { status?, headers?, steps?, connect?: { delayMs?, error?, hang? } }   // steps 见 FakeStep
//     seen() → 适配器实际收到的请求 [{ url, method, headers, body }]
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FIXTURES, collect, concatBytes, sliceSeeded, utf8 } from './sse-fixtures.mjs'

const drain = async (body) => {
  const reader = body.getReader()
  const parts = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      return concatBytes(parts)
    }
    parts.push(value)
  }
}

const rejection = async (promise) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected rejection, got resolution')
}

const REQ = { url: 'https://api.test.invalid/v1/chat', method: 'POST', headers: { 'X-Test': '1' }, body: '{"a":1}' }

export const defineNetworkPortContract = ({ name, harness, NetworkError, readServerSentEvents }) => {
  const label = (text) => `[${name}] ${text}`
  const isKind = (error, kind) => error instanceof NetworkError && error.kind === kind

  test(label('fetchStream 2xx：status / 小写 headers / 字节正文，请求原样透传'), async () => {
    const { port, seen } = harness.create({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'r1' },
      steps: [utf8('data: a\n\n'), utf8('data: b\n\n')],
    })
    const res = await port.fetchStream(REQ)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'text/event-stream')
    assert.equal(res.headers['x-request-id'], 'r1')
    assert.equal(new TextDecoder().decode(await drain(res.body)), 'data: a\n\ndata: b\n\n')
    const [got] = seen()
    assert.equal(got.url, REQ.url)
    assert.equal(got.method, 'POST')
    assert.equal(got.body, '{"a":1}')
    assert.equal(new Headers(got.headers).get('x-test'), '1')
  })

  test(label('fixture 回放经端口 + readServerSentEvents，事件与字面量一致'), async () => {
    for (const item of FIXTURES) {
      const chunks = sliceSeeded(item.bytes, 7, item.bytes.length > 400 ? 9000 : 5)
      const { port } = harness.create({ steps: chunks })
      const res = await port.fetchStream(REQ)
      const { items, error } = await collect(readServerSentEvents(res.body))
      assert.equal(error, undefined, item.name)
      assert.deepEqual(items, item.expected, item.name)
    }
  })

  test(label('非 2xx：http-status，带 status / headers / bodyText（有长度上限）'), async () => {
    for (const status of [400, 401, 404, 429, 500, 503]) {
      const { port } = harness.create({
        status,
        headers: { 'Retry-After': '3' },
        steps: [utf8(`{"error":"e${status}"}`)],
      })
      for (const call of [(p) => p.fetchStream(REQ), (p) => p.fetchJson(REQ)]) {
        const error = await rejection(call(port))
        assert.ok(isKind(error, 'http-status'), `${status}`)
        assert.equal(error.status, status)
        assert.equal(error.headers['retry-after'], '3')
        assert.equal(error.bodyText, `{"error":"e${status}"}`)
      }
    }
    const { port } = harness.create({ status: 502, steps: [utf8('z'.repeat(30000))] })
    const error = await rejection(port.fetchStream(REQ))
    assert.equal(error.bodyText.length, 8192)
  })

  test(label('abort：请求前已取消不发请求；连接阶段取消 → aborted'), async () => {
    const pre = new AbortController()
    pre.abort()
    const first = harness.create({ steps: [utf8('x')] })
    assert.ok(isKind(await rejection(first.port.fetchStream(REQ, { signal: pre.signal })), 'aborted'))
    assert.ok(isKind(await rejection(first.port.fetchJson(REQ, { signal: pre.signal })), 'aborted'))
    assert.equal(first.seen().length, 0, '已取消的请求不应到达网络')
    const live = new AbortController()
    const hung = harness.create({ connect: { hang: true } })
    setTimeout(() => live.abort(), 15)
    assert.ok(isKind(await rejection(hung.port.fetchStream(REQ, { signal: live.signal })), 'aborted'))
  })

  test(label('abort：正文读取阶段取消 → 挂起的 read 以 aborted 拒绝，之后不再有数据'), async () => {
    const controller = new AbortController()
    const { port } = harness.create({ steps: [utf8('data: a\n\n'), { hang: true }] })
    const res = await port.fetchStream(REQ, { signal: controller.signal })
    const reader = res.body.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: a\n\n')
    const pending = reader.read()
    controller.abort()
    assert.ok(isKind(await rejection(pending), 'aborted'))
  })

  test(label('timeout：连接阶段超预算 → timeout；到响应头后预算失效，慢正文不被掐（stream）'), async () => {
    const hung = harness.create({ connect: { hang: true } })
    const started = Date.now()
    const error = await rejection(hung.port.fetchStream({ ...REQ, timeoutMs: 40 }))
    assert.ok(isKind(error, 'timeout'))
    assert.ok(Date.now() - started < 2000)
    const slow = harness.create({ steps: [utf8('a'), { delayMs: 120 }, utf8('b')] })
    const res = await slow.port.fetchStream({ ...REQ, timeoutMs: 40 })
    assert.equal(new TextDecoder().decode(await drain(res.body)), 'ab')
  })

  test(label('timeout：fetchJson 的预算覆盖到正文读完'), async () => {
    const { port } = harness.create({ steps: ['{"a":', { hang: true }] })
    assert.ok(isKind(await rejection(port.fetchJson({ ...REQ, timeoutMs: 40 })), 'timeout'))
  })

  test(label('network：连接失败 → network（保留 cause）；流中途断开 → 已收数据可读，之后 read 以 network 拒绝'), async () => {
    const cause = new TypeError('Failed to fetch')
    const down = harness.create({ connect: { error: cause } })
    const error = await rejection(down.port.fetchStream(REQ))
    assert.ok(isKind(error, 'network'))
    assert.equal(error.cause, cause)
    const cut = harness.create({ steps: [utf8('data: a\n\n'), { error: new Error('reset') }] })
    const res = await cut.port.fetchStream(REQ)
    const reader = res.body.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: a\n\n')
    assert.ok(isKind(await rejection(reader.read()), 'network'))
  })

  test(label('body.cancel() 不抛错，且之后读取视为结束'), async () => {
    const { port } = harness.create({ steps: [utf8('a'), { hang: true }] })
    const res = await port.fetchStream(REQ)
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel()
    assert.equal((await reader.read()).done, true)
  })

  test(label('fetchJson：解析 / 空正文为 null / 非法 JSON 为 protocol'), async () => {
    const ok = harness.create({ headers: { 'Content-Type': 'application/json' }, steps: ['{"a":', '[1,2]}'] })
    const parsed = await ok.port.fetchJson(REQ)
    assert.deepEqual(parsed.data, { a: [1, 2] })
    assert.equal(parsed.status, 200)
    assert.equal(parsed.headers['content-type'], 'application/json')
    assert.equal((await harness.create({ steps: [] }).port.fetchJson(REQ)).data, null)
    const bad = harness.create({ steps: ['<html>'] })
    assert.ok(isKind(await rejection(bad.port.fetchJson(REQ)), 'protocol'))
  })
}
