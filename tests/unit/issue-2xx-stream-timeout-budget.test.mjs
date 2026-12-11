// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// 2026-12「一个会话可能等待 1000+ 秒没有返回」的回归用例。
//
// 线上症状：发一条消息，界面停在 streaming 态，没有正文、没有错误、点停止之前一直等下去。
// 源码取证见本文件每条用例的注释；核心结论是**三段预算全缺**：
//   ① 建连：移动端自己开 SSE、绕开 `request()`，`fetchStream` 没给 `timeoutMs`
//      → `services/net/call.ts` 的 `beginCall` 把预算当 0（不设定时器），TCP/TLS 卡住就无限等；
//   ② 首字：`readServerSentEvents` 只传了两个参数，空闲预算缺省 0 = 不设任何定时器；
//   ③ 空闲：即使补上第三参，改动前是「收到任意字节就重置」，网关每 20s 一个
//      `: keep-alive` / `event: ping` 就能把阈值无限续命 —— 上游真死了客户端也永远不超时。
//
// 本文件钉的是后两段（①是单参数接线，由 chatDeps 侧的装配断言与类型检查承担）。
// 判据：
//   [1] 保活帧不许续命（改动前：永不超时 —— 这是 1000+ 秒的成因之一）
//   [2] 零字节必须靠首字预算收口，且与「正文空闲」是**两个不同的错误**
//   [3] 首字到手后静默 → 走空闲预算
//   [4] 一直在出字的正常长回答，总时长远超阈值也不许杀
//   [5] 首字预算在第一个有效事件之后就失效，不会退化成「总超时」
//   [6] 整轮墙钟上限只防「一直缓慢滴水」
//   [7] 注释保活（`: keep-alive`）同样不续命
//   [8] 取消立刻结束，不靠预算兜底也不死等
//   [9] 四段的 kind / code 搭配正确（界面文案表与「零字可重试」判定都按它分档）
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-stream-timeout-budget.test.mjs --no-record
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { collect, makeFakeStream } from '../helpers/sse-fixtures.mjs'

installTsResolve()

const {
  StreamFirstTokenTimeoutError,
  StreamIdleTimeoutError,
  StreamTotalTimeoutError,
  readServerSentEvents,
} = await loadTsModule('src/services/api/sse.ts')

/** 一条完整 SSE 帧（末尾空行收尾）：少一个空行，事件就会和下一段粘成一包 */
const frame = (event, data) => `event: ${event}\ndata: ${data}\n\n`

const deltaFrame = (text) =>
  frame(
    'content_block_delta',
    JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
  )

/** Anthropic 的保活帧：**有 data 也有事件名**，所以它是「字节」但不是「进展」 */
const pingFrame = () => frame('ping', JSON.stringify({ type: 'ping' }))

/** SSE 注释保活：解析器根本不为它产出事件（`processLine` 里 `:` 开头直接丢弃） */
const commentFrame = () => ': keep-alive\n\n'

/**
 * 跑一次 `readServerSentEvents`，收成 { items, error, elapsed, state }。
 * `elapsed` 是墙钟——超时用例要断言「在阈值附近收口」而不是「最终收口」。
 */
const replay = async (steps, { signal, idleMs = 0, budget = {} } = {}) => {
  const { stream, state } = makeFakeStream(steps)
  const startedAt = Date.now()
  const { items, error } = await collect(readServerSentEvents(stream, signal, idleMs, budget))
  return { items, error, elapsed: Date.now() - startedAt, state }
}

/** n 个「等 gap 毫秒再来一帧」的重复脚本段 */
const repeated = (count, gapMs, makeFrame) =>
  Array.from({ length: count }, () => ({ delay: gapMs })).flatMap((wait) => [wait, makeFrame()])

test('[1] 保活帧不许续命：只有 ping 没有正文时必须空闲超时（改动前：永不超时）', async () => {
  // 首段正文到手之后，网关每 20ms 一个 ping，一共 15 个（总跨度 300ms，是阈值的 3 倍）
  const steps = [deltaFrame('开头'), ...repeated(15, 20, pingFrame)]
  const { error, elapsed, state } = await replay(steps, { idleMs: 100 })

  assert.ok(
    error instanceof StreamIdleTimeoutError,
    `改动前「任意字节就重置计时」：15 个 ping 会把 100ms 阈值无限续命，最后 steps 用完正常关闭 → ` +
      `error 是 undefined，界面停在 streaming。实际: ${error?.name ?? 'undefined'}`
  )
  assert.equal(error.idleMs, 100, '报出来的阈值就是配置的那个')
  assert.ok(
    elapsed >= 90 && elapsed < 290,
    `应在阈值附近收口（阈值 100ms），实际 ${elapsed}ms —— 若接近 300ms 说明 ping 仍在续命`
  )
  assert.equal(state.cancelled, true, '超时后必须真的断开底层连接，不留悬挂 socket')
})

test('[2] 零字节：首字预算收口，且与「正文空闲」是两个不同的错误', async () => {
  // 连上了、响应头也到了，但一个字节都不发（对应「点了没反应」那种现场）
  const { error, elapsed } = await replay([{ hang: true }], {
    idleMs: 5000,
    budget: { firstTokenMs: 120 },
  })

  assert.ok(
    error instanceof StreamFirstTokenTimeoutError,
    `首字没来必须报首字超时，实际 ${error?.name ?? 'undefined'}`
  )
  assert.equal(error.firstTokenMs, 120)
  assert.notEqual(
    error.name,
    new StreamIdleTimeoutError(1).name,
    '首字超时不能并进正文空闲超时：前者一个字都没生成（可零成本重发），后者可能已吐半句'
  )
  assert.ok(elapsed >= 110 && elapsed < 400, `应在首字阈值附近收口，实际 ${elapsed}ms`)
})

test('[3] 首字到手后静默 → 交给空闲预算', async () => {
  const { error, items } = await replay([deltaFrame('已经收到的半句'), { hang: true }], {
    // 首字预算给得很宽：本例要证明的是「首字到手之后」按空闲口径判
    idleMs: 120,
    budget: { firstTokenMs: 10_000 },
  })

  assert.ok(error instanceof StreamIdleTimeoutError, `应报正文空闲超时，实际 ${error?.name ?? 'undefined'}`)
  assert.equal(items.length, 1, '超时前收到的事件必须已经产出（调用方靠它保住半句正文）')
  assert.equal(JSON.parse(items[0].data).delta.text, '已经收到的半句')
})

test('[4] 反例：一直在出字的正常长回答，总时长远超阈值也不许杀', async () => {
  // 12 段正文，每段间隔 20ms，总时长约 240ms = 空闲阈值的 2.4 倍
  const steps = repeated(12, 20, () => deltaFrame('字'))
  const { error, items, elapsed } = await replay(steps, { idleMs: 100 })

  assert.equal(error, undefined, `一直在出字却被杀：elapsed=${elapsed}ms，阈值 100ms。空闲是「多久没动静」不是总时长`)
  assert.equal(items.length, 12, '每一段都要产出，一个不许少')
  assert.ok(elapsed > 100, `本例总时长必须超过阈值才有意义（实际 ${elapsed}ms）`)
})

test('[5] 首字预算在第一个有效事件之后失效，不会退化成「总超时」', async () => {
  // 首字 60ms，但整轮跑 300ms 以上：只要第一个事件到了，首字段就该永久关闭
  const steps = [deltaFrame('首字'), ...repeated(15, 20, () => deltaFrame('后续'))]
  const { error, items, elapsed } = await replay(steps, {
    idleMs: 1000,
    budget: { firstTokenMs: 60 },
  })

  assert.equal(error, undefined, '首字到了就该闭嘴：否则 60ms 的首字预算会变成 60ms 的总超时，长回答全废')
  assert.equal(items.length, 16)
  assert.ok(elapsed > 60, `本例总时长必须超过首字阈值才有意义（实际 ${elapsed}ms）`)
})

test('[6] 整轮墙钟上限：一直有进展也必须收口（防「永远缓慢滴水」）', async () => {
  // 每 20ms 一个字，持续有进展 → 空闲预算（1000ms）永远不会触发；总上限 200ms 必须拦住
  const steps = repeated(40, 20, () => deltaFrame('滴'))
  const { error, elapsed } = await replay(steps, { idleMs: 1000, budget: { totalMs: 200 } })

  assert.ok(
    error instanceof StreamTotalTimeoutError,
    `只防缓慢滴水的总上限没生效，实际 ${error?.name ?? 'undefined'}（elapsed=${elapsed}ms）`
  )
  assert.equal(error.totalMs, 200)
  assert.ok(elapsed >= 190 && elapsed < 600, `应在总上限附近收口，实际 ${elapsed}ms`)
})

test('[7] 注释保活（: keep-alive）同样不续命', async () => {
  // 注释行不产生事件，因此「一个事件都没有」→ 不许推进空闲计时
  const steps = [deltaFrame('半句'), ...repeated(15, 20, commentFrame)]
  const { error, elapsed } = await replay(steps, { idleMs: 100 })

  assert.ok(
    error instanceof StreamIdleTimeoutError,
    `注释保活把空闲计时续命了（实际 ${error?.name ?? 'undefined'}，elapsed=${elapsed}ms）`
  )
  assert.ok(elapsed >= 90 && elapsed < 290, `应在阈值附近收口，实际 ${elapsed}ms`)
})

test('[8] 取消立刻结束：不靠预算兜底，也不死等挂起的 read', async () => {
  const controller = new AbortController()
  // 预算给到 60s：本例要证明的是「用户点停止马上就走」，不是「等到超时」
  const work = replay([deltaFrame('半句'), { hang: true }], {
    signal: controller.signal,
    idleMs: 60_000,
    budget: { firstTokenMs: 60_000, totalMs: 60_000 },
  })
  setTimeout(() => controller.abort(), 100)
  const { error, elapsed, state } = await work

  assert.equal(error, undefined, '取消是上层知道的事，生成器自己不许抛（否则会被误判成故障）')
  assert.ok(elapsed < 1000, `取消后应立刻收口，实际 ${elapsed}ms（挂起的 read 必须被打断）`)
  assert.equal(state.cancelled, true, '取消必须真的断开底层连接')
})

test('[10] 上层能给更精确的保活口径（data:{"type":"ping"} 也不续命）', async () => {
  // 有的网关把 ping 包成普通 message 事件（事件名是 message、正文里 type:'ping'），
  // 缺省只认 `event === 'ping'`，这时必须由上层传入自己的判定
  const steps = [
    deltaFrame('开头'),
    ...repeated(15, 20, () => frame('message', JSON.stringify({ type: 'ping' }))),
  ]
  const { error } = await replay(steps, {
    idleMs: 100,
    budget: {
      isKeepAlive: (event) => {
        if (event.event === 'ping') {
          return true
        }
        try {
          return JSON.parse(event.data)?.type === 'ping'
        } catch {
          return false
        }
      },
    },
  })

  assert.ok(
    error instanceof StreamIdleTimeoutError,
    `自定义保活判定没生效，实际 ${error?.name ?? 'undefined'}`
  )
})

// ── [9] 四段的 kind / code 搭配：界面文案表与「零字可重试」都按它分档 ────────────────
// 这一段要 import 请求层（有构建期常量与 localStorage 依赖），所以放在最后单独加载。

globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.INTERNAL_BUILD = false

const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
}

const { ApiError, streamTimedOut } = await loadTsModule('src/services/api/client.ts')
const { classifyApiError, isRetryableApiError } = await loadTsModule('src/services/api/errors.ts')

test('[9] 四段错误的 kind / code 搭配正确，且都能被分类与重试判定认出', () => {
  const connect = streamTimedOut('connect', 15_000)
  assert.ok(connect instanceof ApiError)
  assert.equal(connect.kind, 'timeout', '建连段是「没拿到响应头」，与 idle 不同一层')
  assert.equal(connect.code, 'connect_timeout')

  const first = streamTimedOut('first_token', 60_000)
  assert.ok(first instanceof ApiError)
  assert.equal(first.kind, 'idle', '首字段发生在响应头到手之后，归类为 idle')
  assert.equal(first.code, 'first_token_timeout', '首字要有自己的码：它决定「能不能零成本重发」')
  assert.equal(classifyApiError(first), 'idle')
  assert.equal(isRetryableApiError(first), true, '一个字都没生成，重发安全')

  const idle = streamTimedOut('idle', 45_000)
  assert.equal(idle.code, 'idle_timeout')
  assert.equal(classifyApiError(idle), 'idle')

  const total = streamTimedOut('total', 900_000)
  assert.equal(total.code, 'idle_timeout', '总上限与正文空闲同一档文案：都是「等了太久」')
  assert.equal(total.kind, 'idle')

  // 每段都要有可读文案 key，否则界面落到兜底「未知错误」
  for (const [stage, error] of [
    ['connect', connect],
    ['first_token', first],
    ['idle', idle],
    ['total', total],
  ]) {
    assert.ok(error.localMessage?.key, `${stage} 段缺少界面文案 key`)
    assert.ok(error.message.length > 0, `${stage} 段文案不能是空串`)
    assert.ok(error.detail, `${stage} 段要留诊断原文（只进日志，不上界面）`)
  }
})
