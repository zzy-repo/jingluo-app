// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W4-D · SSE（src/services/api/sse.ts）三条已特征化缺陷的修复回归：
//   C1 预先 aborted 的 signal 不生效；C2 abort 发生在分片内部时剩余事件照旧产出；
//   C3 单行无长度上限 + 小分片拼长行的二次方复杂度。
//   node --import ./tests/helpers/injected.mjs tests/unit/w4d-sse-abort-limit.test.mjs
//
// 与 p3c-sse-contract 的分工：那边是「规范行为合同」（A/B 段），这里只钉修复点与性能回归线。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { collect, makeFakeStream, sliceEvery, utf8 } from '../helpers/sse-fixtures.mjs'

installTsResolve()
const { MAX_LINE_LENGTH, ServerSentEventDecoder, StreamProtocolError, readServerSentEvents } =
  await loadTsModule('src/services/api/sse.ts')

const replay = async (chunks, signal, idleMs) => {
  const { stream, state } = makeFakeStream(chunks)
  return { ...(await collect(readServerSentEvents(stream, signal, idleMs))), state }
}

test('C1 预中止：signal 调用前已 aborted → 零读取、零事件、底层流被取消', async () => {
  const controller = new AbortController()
  const reason = new Error('stop before start')
  controller.abort(reason)
  const { items, error, state } = await replay([utf8('data: a\n\n'), utf8('data: b\n\n')], controller.signal)
  assert.equal(error, undefined, '中止是「上层知道的事」，生成器自己不抛')
  assert.deepEqual(items, [])
  assert.equal(state.pulls, 0, '一个字节都不许读')
  assert.equal(state.cancelled, true)
  assert.equal(state.cancelReason, reason)
})

test('C1 预中止：上游永不动也必须立刻结束，不靠空闲超时兜底', async () => {
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  const { items, error, state } = await replay([{ hang: true }], controller.signal, 60_000)
  assert.equal(error, undefined, '不许退化成 StreamIdleTimeoutError')
  assert.deepEqual(items, [])
  assert.equal(state.cancelled, true)
  assert.ok(Date.now() - started < 1000, `预中止应立即返回，实测 ${Date.now() - started}ms`)
})

test('C2 分片内中止：abort 后同分片剩余事件一条都不产出（且后续分片不来）', async () => {
  const controller = new AbortController()
  const { stream } = makeFakeStream([utf8('data: a\n\ndata: b\n\ndata: c\n\n'), utf8('data: d\n\n')])
  const got = []
  for await (const event of readServerSentEvents(stream, controller.signal)) {
    got.push(event.data)
    if (got.length === 1) {
      controller.abort()
    }
  }
  assert.deepEqual(got, ['a'])
})

test('C2 产出一半时中止：已交出的事件保留，未交出的丢弃（不抛错）', async () => {
  const controller = new AbortController()
  // 让中止发生在「生成器已经解出 3 条事件、正在逐条产出」的窗口里
  const { stream, state } = makeFakeStream([utf8('data: 1\n\ndata: 2\n\ndata: 3\n\ndata: 4\n\n')])
  const { items, error } = await collect(
    (async function* () {
      const pending = readServerSentEvents(stream, controller.signal)
      for await (const event of pending) {
        yield event
        controller.abort()
      }
    })()
  )
  assert.equal(error, undefined)
  assert.deepEqual(
    items.map((i) => i.data),
    ['1'],
    '第一次产出后立刻 abort：后面的 2/3/4 都不许再来'
  )
  assert.equal(state.cancelled, true)
})

test('C3 长度上限：恰好等于上限照常解析，上限 +1 失败关闭并释放连接', async () => {
  const atLimit = new ServerSentEventDecoder()
  const payload = 'x'.repeat(MAX_LINE_LENGTH - 'data: '.length)
  assert.deepEqual(atLimit.push(`data: ${payload}\n`), [])
  assert.deepEqual(atLimit.push('\n').map((event) => event.data.length), [payload.length])

  const decoder = new ServerSentEventDecoder()
  assert.throws(
    () => decoder.push(`data: ${'x'.repeat(MAX_LINE_LENGTH)}\n`),
    (error) => error instanceof StreamProtocolError && error.kind === 'line-too-long' && error.limit === MAX_LINE_LENGTH
  )
  // 上限按「当前未完成行的累计长度」判定：分成两片也要在第二片到点时失败
  const split = new ServerSentEventDecoder()
  assert.deepEqual(split.push(`data: ${'x'.repeat(MAX_LINE_LENGTH - 10)}`), [])
  assert.throws(() => split.push('x'.repeat(20)), StreamProtocolError)
})

test('C3 超长行的失败关闭由生成器透出：结构化错误 + 底层流被取消 + 不产出半截事件', async () => {
  const line = 'y'.repeat(3 * 1024 * 1024)
  const { items, error, state } = await replay([utf8('data: ok\n\n'), ...sliceEvery(utf8(`data: ${line}\n\n`), 64 * 1024)])
  assert.deepEqual(
    items.map((i) => i.data),
    ['ok'],
    '出错前已完整的事件保留，超长行本身不许被截断成事件'
  )
  assert.ok(error instanceof StreamProtocolError, `期望 StreamProtocolError，实际 ${error}`)
  assert.equal(error.kind, 'line-too-long')
  assert.equal(state.cancelled, true, '协议错误必须释放连接')
})

test('C3 性能回归线：200KB 单行 × 7 字节分片必须是线性（修前实测 2540ms，修后 ~20-40ms）', async () => {
  const line = 'y'.repeat(200 * 1024)
  const chunks = sliceEvery(utf8(`data: ${line}\n\n`), 7)
  assert.ok(chunks.length > 20000, `分片数要真的够碎（实际 ${chunks.length}）`)
  const decoder = new ServerSentEventDecoder()
  const started = process.hrtime.bigint()
  let events = 0
  for (const chunk of chunks) {
    events += decoder.push(new TextDecoder().decode(chunk)).length
  }
  events += decoder.end().length
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  console.log(`  [C3] 200KB 单行 × ${chunks.length} 片, 7 字节/片: ${elapsedMs.toFixed(1)}ms`)
  assert.equal(events, 1)
  // 修前是二次方（同机实测 2540ms，上报机器 18s）；线性实现在同机 20-40ms，
  // 800ms 给足 20 倍机器差异余量，同时仍能把二次方实现判死。
  assert.ok(elapsedMs < 800, `200KB 单行 + 7B 分片耗时 ${elapsedMs.toFixed(1)}ms，超过 800ms 回归线`)
})
