// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// V1 热态增量同步（Delta Sync）纯逻辑层：契约常量 + 纯内存游标跟踪器。
// 钉住的事实：
//   · 首轮 full；commit 后下一轮 delta（只带最后一条 user，去掉 system，其余字段原样保留）；
//   · 9 分钟本地 TTL 边界（ttl-1ms 仍 delta，ttl 即 full）；
//   · 任何前缀变化（改历史 / 换分支 / 改 system / 窗口裁剪）→ prefix-changed，安全退回 full；
//   · byok 恒 off 且不带任何 X-Context-* 头；
//   · 内存纪律：不改入参、条目总数 256 上限、不同 scope 互不串。
//
// 跑法：node --test tests/unit/v1-context-sync-tracker.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve } from '../helpers/dom-env.mjs'
import { stripComments } from '../../scripts/check-mono-boundaries.mjs'

installTsResolve()

const core = await import('@jingluo/core/contextSync')
const contract = await import('@jingluo/contracts/contextSync')
const gateway = await import('@jingluo/contracts/gatewayErrors')

const { createContextSyncTracker, canonicalJson } = core
const {
  CONTEXT_SYNC_HEADERS: H,
  CONTEXT_SYNC_CLIENT_TTL_MS: TTL,
  CONTEXT_RESYNC_REQUIRED_TYPE,
} = contract

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// ───────────────────────── 工具 ─────────────────────────

const REF = { scopeId: 'scope-a', sessionId: 'sess-1' }
const ENDPOINT = 'https://api.example.com/v1/chat/completions'

const makeClock = (start = 1_000_000) => {
  let now = start
  return {
    nowMs: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

const makeTracker = (extra = {}) => {
  const clock = makeClock()
  const tracker = createContextSyncTracker({ hash: sha256, nowMs: clock.nowMs, ...extra })
  return { tracker, clock }
}

const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })

const payloadOf = (messages, overrides = {}) => ({
  model: 'deepseek-chat',
  stream: true,
  max_tokens: 4096,
  thinking: { type: 'enabled', budget_tokens: 2048 },
  system: 'You are a helpful assistant.',
  messages,
  ...overrides,
})

const inputOf = (payload, overrides = {}) => ({
  ...REF,
  endpointKey: ENDPOINT,
  protocol: 'chat',
  byok: false,
  payload,
  ...overrides,
})

const headersOf = (stateId, seq) => ({
  get: (name) => {
    const lower = name.toLowerCase()
    if (lower === H.stateId.toLowerCase()) return stateId ?? null
    if (lower === H.seq.toLowerCase()) return seq === undefined ? null : String(seq)
    return null
  },
})

/** 跑完一整轮：prepare → observeResponse(200) → commit。返回 prepare 的结果。 */
const runTurn = (tracker, payload, { stateId = 'st-1', seq = 1, text = 'ok-reply', ref = REF, ...rest } = {}) => {
  const prepared = tracker.prepare(inputOf(payload, { ...ref, ...rest }))
  tracker.observeResponse(ref, headersOf(stateId, seq))
  tracker.commit(ref, { assistantText: text })
  return prepared
}

const deepFreeze = (value) => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** 建立一个已有游标的 tracker：第一轮 [u1] → 回复 a1，下一轮历史应为 [u1, a1, u2]。 */
const primed = (opts = {}) => {
  const ctx = makeTracker(opts)
  const first = runTurn(ctx.tracker, payloadOf([user('u1')]), { text: 'a1' })
  assert.equal(first.mode, 'full')
  return ctx
}

const nextPayload = (extra = {}) => payloadOf([user('u1'), assistant('a1'), user('u2')], extra)

// ───────────────────────── 契约 ─────────────────────────

test('SYNC-00 契约常量逐字一致，409 登记为 context_resync_required', () => {
  assert.deepEqual(H, {
    mode: 'X-Context-Mode',
    sessionId: 'X-Session-Id',
    stateId: 'X-Context-State-Id',
    baseSeq: 'X-Context-Base-Seq',
    seq: 'X-Context-Seq',
  })
  assert.equal(TTL, 9 * 60 * 1000)
  assert.equal(CONTEXT_RESYNC_REQUIRED_TYPE, 'context_resync_required')
  assert.ok(gateway.GATEWAY_ERROR_TYPES.includes('context_resync_required'))
  assert.equal(gateway.GATEWAY_STATUS_TO_TYPE[409], 'context_resync_required')
  assert.equal(gateway.gatewayErrorTypeForStatus(409), 'context_resync_required')
})

// ───────────────────────── tracker ─────────────────────────

test('SYNC-01 首轮：无游标 → full，body === fullBody，只带 mode + sessionId 头', () => {
  const { tracker } = makeTracker()
  const payload = payloadOf([user('hello')])
  const prepared = tracker.prepare(inputOf(payload))
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'no-cursor')
  assert.equal(prepared.body, prepared.fullBody)
  assert.equal(prepared.fullBody, payload)
  assert.equal(prepared.savedBytes, 0)
  assert.deepEqual(prepared.headers, { [H.mode]: 'full', [H.sessionId]: 'sess-1' })
})

test('SYNC-02 commit 后第二轮 delta：只留最后一条、无 system、其余字段原样保留', () => {
  const { tracker } = primed()
  const payload = nextPayload()
  const prepared = tracker.prepare(inputOf(payload))
  assert.equal(prepared.mode, 'delta')
  assert.equal(prepared.reason, 'ok')
  assert.deepEqual(prepared.body.messages, [user('u2')])
  assert.equal(prepared.body.messages.length, 1)
  assert.equal('system' in prepared.body, false)
  assert.equal(prepared.body.model, 'deepseek-chat')
  assert.equal(prepared.body.stream, true)
  assert.equal(prepared.body.max_tokens, 4096)
  assert.deepEqual(prepared.body.thinking, { type: 'enabled', budget_tokens: 2048 })
  assert.equal(prepared.fullBody, payload)
  assert.equal(prepared.fullBody.messages.length, 3)
  assert.deepEqual(prepared.headers, {
    [H.mode]: 'delta',
    [H.sessionId]: 'sess-1',
    [H.stateId]: 'st-1',
    [H.baseSeq]: '1',
  })
})

test('SYNC-03 savedBytes = full 与 delta 序列化长度之差，且随历史变长而变大', () => {
  const { tracker } = primed()
  const payload = nextPayload()
  const prepared = tracker.prepare(inputOf(payload))
  assert.equal(
    prepared.savedBytes,
    JSON.stringify(payload).length - JSON.stringify(prepared.body).length,
  )
  assert.ok(prepared.savedBytes > 0)

  // 历史更长（a1 变大）→ 省得更多
  const ctx = makeTracker()
  const bigReply = 'x'.repeat(5000)
  runTurn(ctx.tracker, payloadOf([user('u1')]), { text: bigReply })
  const longer = ctx.tracker.prepare(
    inputOf(payloadOf([user('u1'), assistant(bigReply), user('u2')])),
  )
  assert.equal(longer.mode, 'delta')
  assert.ok(longer.savedBytes > prepared.savedBytes + 4000)
})

test('SYNC-04 9 分钟边界：ttl-1ms 仍 delta，ttl 变 full(expired)', () => {
  const a = primed()
  a.clock.advance(TTL - 1)
  assert.equal(a.tracker.prepare(inputOf(nextPayload())).mode, 'delta')

  const b = primed()
  b.clock.advance(TTL)
  const expired = b.tracker.prepare(inputOf(nextPayload()))
  assert.equal(expired.mode, 'full')
  assert.equal(expired.reason, 'expired')

  const c = primed({ ttlMs: 1000 })
  c.clock.advance(999)
  assert.equal(c.tracker.prepare(inputOf(nextPayload())).mode, 'delta')
  const d = primed({ ttlMs: 1000 })
  d.clock.advance(1000)
  assert.equal(d.tracker.prepare(inputOf(nextPayload())).reason, 'expired')
})

test('SYNC-05 unsettled：上一轮请求已发出但未 commit 就再 prepare → full(unsettled)', () => {
  const { tracker } = primed()
  const second = tracker.prepare(inputOf(nextPayload()))
  assert.equal(second.mode, 'delta')
  // 第二轮还没收尾（没有 commit），第三轮就来了
  const third = tracker.prepare(
    inputOf(payloadOf([user('u1'), assistant('a1'), user('u2'), assistant('a2'), user('u3')])),
  )
  assert.equal(third.mode, 'full')
  assert.equal(third.reason, 'unsettled')
})

test('SYNC-06 编辑历史 / 换分支 / 改 system / 窗口裁剪 → prefix-changed（full）', () => {
  const cases = {
    编辑历史: payloadOf([user('u1-EDITED'), assistant('a1'), user('u2')]),
    换分支: payloadOf([user('u1'), assistant('a1-other-branch'), user('u2')]),
    改system: nextPayload({ system: 'You are a pirate.' }),
    删system: (() => {
      const p = nextPayload()
      delete p.system
      return p
    })(),
    窗口裁剪: payloadOf([assistant('a1'), user('u2')]),
  }
  for (const [name, payload] of Object.entries(cases)) {
    const { tracker } = primed()
    const prepared = tracker.prepare(inputOf(payload))
    assert.equal(prepared.mode, 'full', name)
    assert.equal(prepared.reason, 'prefix-changed', name)
    assert.equal(prepared.body, prepared.fullBody, name)
  }
})

test('SYNC-07 最后一条不是 user（重新生成场景）或没有历史 → full', () => {
  const a = primed()
  const lastAssistant = a.tracker.prepare(inputOf(payloadOf([user('u1'), assistant('a1')])))
  assert.equal(lastAssistant.mode, 'full')

  const b = primed()
  const single = b.tracker.prepare(inputOf(payloadOf([user('u1')])))
  assert.equal(single.mode, 'full')
})

test('SYNC-08 byok → off：不加任何 X-Context-* 头，body 原样，不动游标', () => {
  const { tracker } = primed()
  const payload = nextPayload()
  const prepared = tracker.prepare(inputOf(payload, { byok: true }))
  assert.equal(prepared.mode, 'off')
  assert.equal(prepared.reason, 'byok')
  assert.deepEqual(prepared.headers, {})
  assert.equal(prepared.body, payload)
  assert.equal(prepared.fullBody, payload)
  assert.equal(prepared.savedBytes, 0)
  // 游标没被 byok 碰过：再走官方端点仍是 delta
  assert.equal(tracker.prepare(inputOf(payload)).mode, 'delta')
})

test('SYNC-09 sessionId 为空 → off(no-session)；messages 缺失 / 非数组 / 空 → off(bad-payload)', () => {
  const { tracker } = makeTracker()
  const noSession = tracker.prepare(inputOf(payloadOf([user('x')]), { sessionId: '' }))
  assert.equal(noSession.mode, 'off')
  assert.equal(noSession.reason, 'no-session')
  assert.deepEqual(noSession.headers, {})

  for (const payload of [{ model: 'm' }, { model: 'm', messages: 'nope' }, { model: 'm', messages: [] }]) {
    const prepared = tracker.prepare(inputOf(payload))
    assert.equal(prepared.mode, 'off')
    assert.equal(prepared.reason, 'bad-payload')
    assert.deepEqual(prepared.headers, {})
  }
})

test('SYNC-10 换 endpointKey → full(endpoint-changed)', () => {
  const { tracker } = primed()
  const prepared = tracker.prepare(
    inputOf(nextPayload(), { endpointKey: 'https://other.example.com/v1/messages' }),
  )
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'endpoint-changed')
})

test('SYNC-11 invalidate 后下一轮 full(no-cursor)，inspect 为 null', () => {
  const { tracker } = primed()
  assert.notEqual(tracker.inspect(REF), null)
  tracker.invalidate(REF)
  assert.equal(tracker.inspect(REF), null)
  const prepared = tracker.prepare(inputOf(nextPayload()))
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'no-cursor')
})

test('SYNC-12 commit 缺 pending（网关没回头）→ 清游标，下轮 full', () => {
  const { tracker } = primed()
  tracker.prepare(inputOf(nextPayload())) // 第二轮 delta 发出
  // 没有 observeResponse（网关没回 stateId/seq 头）
  tracker.commit(REF, { assistantText: 'a2' })
  assert.equal(tracker.inspect(REF), null)
  const third = tracker.prepare(
    inputOf(payloadOf([user('u1'), assistant('a1'), user('u2'), assistant('a2'), user('u3')])),
  )
  assert.equal(third.mode, 'full')
  assert.equal(third.reason, 'no-cursor')
})

test('SYNC-13 响应头缺失 / seq 非法 → 不记 pending，commit 后无游标', () => {
  const badHeaders = [
    headersOf('st-9', undefined),
    headersOf(undefined, 3),
    headersOf('st-9', 0),
    headersOf('st-9', -2),
    headersOf('st-9', 'abc'),
    headersOf('st-9', 1.5),
    headersOf('', 2),
  ]
  for (const headers of badHeaders) {
    const { tracker } = makeTracker()
    tracker.prepare(inputOf(payloadOf([user('u1')])))
    tracker.observeResponse(REF, headers)
    tracker.commit(REF, { assistantText: 'a1' })
    assert.equal(tracker.inspect(REF), null)
  }
})

test('SYNC-14 assistantText 为空 / 纯空白 → 清游标', () => {
  for (const text of ['', '   \n\t']) {
    const { tracker } = primed()
    tracker.prepare(inputOf(nextPayload()))
    tracker.observeResponse(REF, headersOf('st-2', 2))
    tracker.commit(REF, { assistantText: text })
    assert.equal(tracker.inspect(REF), null)
  }
})

test('SYNC-15 full 带旧 stateId 作为替代提示；无旧游标时不带', () => {
  const { tracker } = primed()
  const prepared = tracker.prepare(
    inputOf(payloadOf([user('u1-EDITED'), assistant('a1'), user('u2')])),
  )
  assert.equal(prepared.mode, 'full')
  assert.deepEqual(prepared.headers, {
    [H.mode]: 'full',
    [H.sessionId]: 'sess-1',
    [H.stateId]: 'st-1',
  })
  const fresh = makeTracker().tracker.prepare(inputOf(payloadOf([user('u1')])))
  assert.equal(H.stateId in fresh.headers, false)
})

test('SYNC-16 切 scope 互不串；clearScope 只清本 scope；clearAll 全清', () => {
  const { tracker } = makeTracker()
  const refA = { scopeId: 'scope-a', sessionId: 'sess-1' }
  const refB = { scopeId: 'scope-b', sessionId: 'sess-1' }
  runTurn(tracker, payloadOf([user('u1')]), { ref: refA, text: 'a1' })
  assert.notEqual(tracker.inspect(refA), null)
  assert.equal(tracker.inspect(refB), null)
  const bPrepared = tracker.prepare(inputOf(nextPayload(), { ...refB }))
  assert.equal(bPrepared.mode, 'full')
  assert.equal(bPrepared.reason, 'no-cursor')

  runTurn(tracker, payloadOf([user('u1')]), { ref: refB, text: 'a1' })
  tracker.clearScope('scope-a')
  assert.equal(tracker.inspect(refA), null)
  assert.notEqual(tracker.inspect(refB), null)
  tracker.clearAll()
  assert.equal(tracker.inspect(refB), null)
})

test('SYNC-17 prepare 不修改入参：深冻结的 payload 仍可跑完整流程', () => {
  const { tracker } = makeTracker()
  const first = deepFreeze(payloadOf([user('u1')]))
  runTurn(tracker, first, { text: 'a1' })
  const second = deepFreeze(nextPayload())
  const snapshot = JSON.stringify(second)
  const prepared = tracker.prepare(inputOf(second))
  assert.equal(prepared.mode, 'delta')
  assert.equal(JSON.stringify(second), snapshot)
  assert.equal(second.messages.length, 3)
  assert.equal('system' in second, true)
})

test('SYNC-18 条目上限 256：超出淘汰最久未用，最近用过的幸存', () => {
  const { tracker } = makeTracker()
  const refOf = (i) => ({ scopeId: 'scope', sessionId: `s-${i}` })
  for (let i = 0; i < 256; i += 1) {
    runTurn(tracker, payloadOf([user('u1')]), { ref: refOf(i), text: 'a1' })
  }
  // 触碰 s-0，让它成为最近使用
  tracker.prepare(inputOf(nextPayload(), { ...refOf(0) }))
  for (let i = 256; i < 300; i += 1) {
    runTurn(tracker, payloadOf([user('u1')]), { ref: refOf(i), text: 'a1' })
  }
  assert.notEqual(tracker.inspect(refOf(0)), null, '最近用过的 s-0 应幸存')
  assert.equal(tracker.inspect(refOf(1)), null, '最久未用的 s-1 应被淘汰')
  assert.equal(tracker.inspect(refOf(43)), null)
  assert.notEqual(tracker.inspect(refOf(299)), null)
  let alive = 0
  for (let i = 0; i < 300; i += 1) {
    if (tracker.inspect(refOf(i)) !== null) alive += 1
  }
  assert.ok(alive <= 256, `存活条目 ${alive} 应 ≤ 256`)
})

test('SYNC-19 resync：丢游标并计数，计数保留到下一次成功 commit 后清零', () => {
  const { tracker } = primed()
  tracker.prepare(inputOf(nextPayload()))
  tracker.resync(REF)
  assert.equal(tracker.inspect(REF), null)

  // 网络层随后 full 重发同一份 fullBody：重发成功后仍能 commit 出新游标
  tracker.observeResponse(REF, headersOf('st-7', 1))
  tracker.commit(REF, { assistantText: 'a2' })
  const info = tracker.inspect(REF)
  assert.equal(info.stateId, 'st-7')
  assert.equal(info.seq, 1)
  assert.equal(info.resyncCount, 0)

  // 再来一次 resync，计数在没有成功 commit 前保留为 1
  tracker.prepare(
    inputOf(payloadOf([user('u1'), assistant('a1'), user('u2'), assistant('a2'), user('u3')])),
  )
  tracker.resync(REF)
  tracker.invalidate(REF)
  tracker.prepare(inputOf(payloadOf([user('x')])))
  tracker.observeResponse(REF, headersOf('st-8', 1))
  tracker.commit(REF, { assistantText: 'r' })
  assert.equal(tracker.inspect(REF).resyncCount, 0)
})

test('SYNC-20 inspect 快照：stateId / seq / ageMs，不含任何对话正文', () => {
  const { tracker, clock } = primed()
  clock.advance(1234)
  const info = tracker.inspect(REF)
  assert.deepEqual(info, { stateId: 'st-1', seq: 1, ageMs: 1234, resyncCount: 0 })
  assert.equal(JSON.stringify(info).includes('u1'), false)
  assert.equal(JSON.stringify(info).includes('a1'), false)
})

test('SYNC-21 delta 链：连续多轮 delta，baseSeq 跟随网关返回的 seq', () => {
  const { tracker } = makeTracker()
  runTurn(tracker, payloadOf([user('u1')]), { stateId: 'st-1', seq: 1, text: 'a1' })
  const t2 = runTurn(tracker, nextPayload(), { stateId: 'st-1', seq: 2, text: 'a2' })
  assert.equal(t2.mode, 'delta')
  assert.equal(t2.headers[H.baseSeq], '1')
  const t3 = tracker.prepare(
    inputOf(payloadOf([user('u1'), assistant('a1'), user('u2'), assistant('a2'), user('u3')])),
  )
  assert.equal(t3.mode, 'delta')
  assert.equal(t3.headers[H.baseSeq], '2')
  assert.deepEqual(t3.body.messages, [user('u3')])
})

test('SYNC-22 assistant 形状不同（数组 content）→ 指纹不等 → 安全退回 full（fail-safe）', () => {
  const { tracker } = primed()
  const prepared = tracker.prepare(
    inputOf(
      payloadOf([user('u1'), { role: 'assistant', content: [{ type: 'text', text: 'a1' }] }, user('u2')]),
    ),
  )
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'prefix-changed')
})

test('SYNC-23 canonicalJson：键序无关、数组有序、undefined 省略、嵌套稳定', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }))
  assert.equal(
    canonicalJson({ x: { d: [1, { z: 1, y: 2 }], c: null }, a: 'k' }),
    canonicalJson({ a: 'k', x: { c: null, d: [1, { y: 2, z: 1 }] } }),
  )
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }))
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}')
  assert.equal(canonicalJson(undefined), 'null')
  assert.equal(canonicalJson('a"b'), '"a\\"b"')
  // 键序不同的消息体 → 同一前缀指纹 → 仍判 delta
  const { tracker } = primed()
  const reordered = payloadOf([user('u1'), { content: 'a1', role: 'assistant' }, { content: 'u2', role: 'user' }])
  assert.equal(tracker.prepare(inputOf(reordered)).mode, 'delta')
})

test('SYNC-24 纯度：core/contextSync 与 contracts/contextSync 无 import 平台 / 时钟 / 随机', () => {
  const dir = path.join(ROOT, 'packages/core/src/contextSync')
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 4)
  for (const file of files) {
    const code = stripComments(readFileSync(path.join(dir, file), 'utf8'))
    assert.equal(/Date\.now|new Date|Math\.random|performance\.now|crypto\./.test(code), false, file)
    assert.equal(/from\s+['"]node:/.test(code), false, file)
    for (const match of code.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1]
      assert.ok(
        spec.startsWith('./') || spec.startsWith('@jingluo/contracts/'),
        `${file}: 不允许 import ${spec}`,
      )
    }
  }
  const contractCode = stripComments(
    readFileSync(path.join(ROOT, 'packages/contracts/src/contextSync.ts'), 'utf8'),
  )
  assert.equal(/\bimport\b/.test(contractCode), false)
})
