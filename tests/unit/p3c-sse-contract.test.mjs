// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P3-c：src/services/api/sse.ts 的行为合同。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3c-sse-contract.test.mjs
//
// 分三段：
//   [A] 回放矩阵：每个具名 fixture × 多种切片（任意字节边界 / 逐字节 / 伪随机），事件必须与规范字面量一致
//   [B] 流的失败面：中途断开、空闲超时、abort、提前退出
//   [C] C1/C2/C3 三条已特征化缺陷的**修复后**断言（W4-D 修；修前这里是「现状特征用例」，
//       各自的修法 / 新断言见 02-交付台账/refactor-deliverables/evidence/w4-d-report.md）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import {
  FIXTURES,
  collect,
  concatBytes,
  everyTwoWaySplit,
  fixture,
  makeFakeStream,
  sliceAt,
  sliceEvery,
  sliceSeeded,
  utf8,
} from '../helpers/sse-fixtures.mjs'

installTsResolve()
const {
  MAX_LINE_LENGTH,
  ServerSentEventDecoder,
  StreamIdleTimeoutError,
  StreamProtocolError,
  readServerSentEvents,
} = await loadTsModule('src/services/api/sse.ts')

const replay = async (chunks, signal, idleMs) => {
  const { stream, state } = makeFakeStream(chunks)
  return { ...(await collect(readServerSentEvents(stream, signal, idleMs))), state }
}

const slicings = (bytes) => {
  // 长行 fixture 只用大分片：小分片喂 200KB 行在新实现里是线性的，但逐字节切法会把用例跑成几百毫秒
  // （最小分片的线性复杂度单独由 w4d-sse-abort-limit 的计时用例守）
  const long = bytes.length > 400
  const list = [
    ['whole', [bytes]],
    ['per-3', long ? sliceEvery(bytes, 4096) : sliceEvery(bytes, 3)],
    ['seeded-1', sliceSeeded(bytes, 1, long ? 9000 : 7)],
    ['seeded-2', sliceSeeded(bytes, 20260101, long ? 60000 : 13)],
  ]
  if (!long) {
    list.push(['per-byte', sliceEvery(bytes, 1)])
    everyTwoWaySplit(bytes).forEach((parts, at) => list.push([`split@${at}`, parts]))
  }
  return list
}

test('[A1] 每个 fixture 在任意切片下，事件与规范字面量一致', async () => {
  assert.ok(FIXTURES.length >= 15, 'fixture 语料不许被悄悄删空')
  for (const item of FIXTURES) {
    for (const [label, chunks] of slicings(item.bytes)) {
      const { items, error } = await replay(chunks)
      assert.equal(error, undefined, `${item.name}/${label}`)
      assert.deepEqual(items, item.expected, `${item.name}/${label}`)
    }
  }
})

test('[A2] 多字节字符在字节中间被切开：不出现 U+FFFD，CRLF 被切在 CR|LF 之间不多出事件', async () => {
  const text = fixture('utf8-multibyte')
  const bytes = text.bytes
  // 🙂 是 4 字节：它的每个内部边界都切一遍
  const start = bytes.indexOf(0xf0)
  for (let at = start + 1; at < start + 4; at += 1) {
    const { items } = await replay(sliceAt(bytes, [at]))
    assert.deepEqual(items, text.expected, `cut@${at}`)
    assert.ok(!items[0].data.includes('\ufffd'), `cut@${at} 不许有替换字符`)
  }
  const crlf = fixture('crlf')
  const cut = crlf.bytes.indexOf(0x0d) + 1
  const { items } = await replay(sliceAt(crlf.bytes, [cut]))
  assert.deepEqual(items, crlf.expected)
})

test('[A3] 解码器：lastEventId 跨事件保留，end() 清掉未完成事件且可复用', () => {
  const decoder = new ServerSentEventDecoder()
  assert.deepEqual(decoder.push('id: 1\ndata: a\n\ndata: b\n\n'), [
    { event: 'message', data: 'a', lastEventId: '1' },
    { event: 'message', data: 'b', lastEventId: '1' },
  ])
  assert.deepEqual(decoder.push('event: x\ndata: half'), [])
  assert.deepEqual(decoder.end(), [])
  // 上一轮残留的 event/data 不许串到下一轮
  assert.deepEqual(decoder.push('data: c\n\n'), [{ event: 'message', data: 'c', lastEventId: '1' }])
})

test('[B1] 连接中途断开：已完整的事件保留，半截事件不产出，错误原样抛出', async () => {
  const boom = new Error('socket hang up')
  const chunks = [utf8('data: a\n\ndata: b\n\ndata: hal'), { error: boom }]
  const { items, error } = await replay(chunks)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a', 'b']
  )
  assert.equal(error, boom)
})

test('[B2] 正常结束但最后一个事件没有空行：丢弃（规范口径），不当成错误', async () => {
  const { items, error } = await replay([utf8('data: a\n\ndata: tail\n')])
  assert.equal(error, undefined)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
})

test('[B3] 空闲超时：静默到点抛 StreamIdleTimeoutError，已收事件保留，底层流被取消', async () => {
  const { items, error, state } = await replay([utf8('data: a\n\n'), { hang: true }], undefined, 40)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
  assert.ok(error instanceof StreamIdleTimeoutError)
  assert.equal(error.name, 'StreamIdleTimeoutError')
  assert.equal(error.idleMs, 40)
  assert.equal(state.cancelled, true, '超时必须真的断开连接')
})

test('[B4] 空闲口径不是总时长：每片都重新计时；0/非有限值表示不启用；小数四舍五入', async () => {
  const drip = [utf8('data: 1\n\n'), { delay: 25 }, utf8('data: 2\n\n'), { delay: 25 }, utf8('data: 3\n\n')]
  const slow = await replay(drip, undefined, 60)
  assert.equal(slow.error, undefined)
  assert.equal(slow.items.length, 3)
  for (const off of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const quiet = await replay([{ delay: 70 }, utf8('data: x\n\n')], undefined, off)
    assert.equal(quiet.error, undefined, `idle=${off}`)
    assert.equal(quiet.items.length, 1)
  }
  const rounded = await replay([{ hang: true }], undefined, 30.4)
  assert.equal(rounded.error.idleMs, 30)
})

test('[B5] 读取中 abort：静默结束（不抛错），底层流带 reason 被取消，之后晚到的数据不再产出', async () => {
  const controller = new AbortController()
  const reason = new Error('user stop')
  const { stream, state } = makeFakeStream([utf8('data: a\n\n'), { hang: true }])
  setTimeout(() => controller.abort(reason), 20)
  const { items, error } = await collect(readServerSentEvents(stream, controller.signal))
  assert.equal(error, undefined, '上层靠 signal.aborted 判断，生成器自己不抛')
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
  assert.equal(state.cancelled, true)
  assert.equal(state.cancelReason, reason)
})

test('[B6] 调用方提前退出（break）：取消底层流，释放连接', async () => {
  const { stream, state } = makeFakeStream([utf8('data: a\n\ndata: b\n\n'), utf8('data: c\n\n')])
  for await (const event of readServerSentEvents(stream)) {
    assert.equal(event.data, 'a')
    break
  }
  assert.equal(state.cancelled, true)
})

test('[C1] 修复后：signal 在调用前就已 aborted → 一个字节都不读，立即断开连接并静默结束', async () => {
  const controller = new AbortController()
  const reason = new Error('already stopped')
  controller.abort(reason)
  const data = await replay([utf8('data: a\n\n'), utf8('data: b\n\n')], controller.signal)
  assert.deepEqual(data.items, [], '预中止不许产出任何事件')
  assert.equal(data.state.cancelled, true, '预中止必须断开底层连接')
  assert.equal(data.state.cancelReason, reason, '取消原因透传 signal.reason')
  assert.equal(data.state.pulls, 0, '预中止连一次读都不许发起')
  // 预中止的上游即使永远不动，也必须立刻结束（不再等空闲超时兜底）
  const hung = await replay([{ hang: true }], controller.signal, 5000)
  assert.equal(hung.error, undefined)
  assert.deepEqual(hung.items, [])
  assert.equal(hung.state.cancelled, true)
})

test('[C2] 修复后：abort 发生在一个分片内 → 同分片里剩下的事件一条都不产出', async () => {
  const controller = new AbortController()
  const { stream } = makeFakeStream([utf8('data: a\n\ndata: b\n\ndata: c\n\n'), utf8('data: d\n\n')])
  const got = []
  for await (const event of readServerSentEvents(stream, controller.signal)) {
    got.push(event.data)
    if (got.length === 1) {
      controller.abort()
    }
  }
  assert.deepEqual(got, ['a'], 'abort 之后同分片的 b、c 与后续分片的 d 都不许再产出')
})

test('[C3] 修复后：单行有长度上限，超限按协议错误失败关闭（不截断、不静默丢弃）', async () => {
  // 上限之内照常解析（长行 fixture 是 200KB）
  const ok = await replay(sliceEvery(utf8(`data: ${'y'.repeat(200_000)}\n\n`), 7))
  assert.equal(ok.error, undefined)
  assert.equal(ok.items.length, 1)
  assert.equal(ok.items[0].data.length, 200_000)
  // 超限：2MB 单行（无换行）必须抛结构化协议错误，且底层连接被取消
  const line = 'y'.repeat(2 * 1024 * 1024)
  const over = await replay(sliceEvery(utf8(`data: ${line}\n\n`), 256 * 1024))
  assert.ok(over.error instanceof StreamProtocolError, `期望 StreamProtocolError，实际 ${over.error}`)
  assert.equal(over.error.name, 'StreamProtocolError')
  assert.equal(over.error.kind, 'line-too-long')
  assert.equal(over.error.limit, MAX_LINE_LENGTH)
  assert.deepEqual(over.items, [], '失败关闭时不许把超长行当成一个事件产出')
  assert.equal(over.state.cancelled, true, '失败关闭必须释放连接')
  // 逐字节切分同样失败关闭（长度按累计值判定，不依赖分片大小）
  const slow = await replay(sliceEvery(utf8(`data: ${'z'.repeat(MAX_LINE_LENGTH + 1)}`), 64 * 1024))
  assert.ok(slow.error instanceof StreamProtocolError)
})
