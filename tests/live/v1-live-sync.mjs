#!/usr/bin/env node
// [layer: live | 依赖: 真 Go 网关(:16098 经隧道) + 假上游 tests/live/fake-upstream.py | 不属于 CI，不在 tests/unit]
//
// V1 热态增量同步 · 「真实 App 网络层(TS) ↔ 真实 Go 网关」口径对账。
//   node --import ./tests/helpers/injected.mjs tests/live/v1-live-sync.mjs
//
// 装配（全部真实，无任何模拟网关）：
//   · createContextSyncTracker（@jingluo/core/contextSync，hash=node:crypto sha256）
//   · createWebNetworkPort()（src/services/net/web.ts）→ 真 contextSyncTransport → Node 全局 fetch（仅包一层只读记录器）
//   · 对端 = 真 Go 网关 → 假上游（记录收到的完整请求体，并吐「跨语言探针」SSE）
//
// 环境变量（不写死秘密）：
//   V1_LIVE_KEY          Anthropic 账号分组的 API Key      必填（无缺省值，不得把 Key 写进仓库）
//   V1_LIVE_BASE         网关 base                         缺省 http://127.0.0.1:17098
//   V1_LIVE_UPSTREAM_CTL 假上游控制口（取日志/重启网关）     缺省 http://127.0.0.1:17099
//   V1_LIVE_KEY_OPENAI   OpenAI 兼容分组的 Key（缺省则跳过 OpenAI 线形）
//   V1_LIVE_RESTART_CMD  自定义「重启 sub2api-v1」命令（缺省走控制口 POST /__restart）
//   V1_LIVE_ONLY         逗号分隔的场景编号（如 S1,S2），缺省全跑
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

globalThis.__ctxLog = []
const { installTsResolve, loadTsModule } = await import('../helpers/dom-env.mjs')
installTsResolve({
  stubs: {
    '../diagnostics/collector.js':
      'data:text/javascript,export const record = (kind, level, msg, meta) => { globalThis.__ctxLog.push({ kind, level, msg, meta }) }',
  },
})
const { createContextSyncTracker } = await import('@jingluo/core/contextSync')
const { createWebNetworkPort } = await loadTsModule('src/services/net/web.ts')

const KEY = process.env.V1_LIVE_KEY ?? ''
if (KEY === '') {
  console.error('缺少环境变量 V1_LIVE_KEY（对打用的 API Key，不提供缺省值）')
  process.exit(2)
}
const BASE = (process.env.V1_LIVE_BASE ?? 'http://127.0.0.1:17098').replace(/\/+$/, '')
const CTL = (process.env.V1_LIVE_UPSTREAM_CTL ?? 'http://127.0.0.1:17099').replace(/\/+$/, '')
const KEY_OPENAI = process.env.V1_LIVE_KEY_OPENAI ?? ''
const RESTART_CMD = process.env.V1_LIVE_RESTART_CMD ?? ''
const ONLY = (process.env.V1_LIVE_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const RUN = Date.now().toString(36)

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const bytes = (text) => Buffer.byteLength(text, 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lc = (record) => Object.fromEntries(Object.entries(record ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
const cps = (s) => [...s].map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ')
const clip = (s, n = 300) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s))

// ───────────────────────── 记录器（只读，包全局 fetch） ─────────────────────────
const traces = []
const tfetch = async (url, init = {}) => {
  const t0 = performance.now()
  const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) }
  const rec = {
    url: String(url), method: init.method ?? 'GET', reqHeaders: headers,
    reqBytes: typeof init.body === 'string' ? bytes(init.body) : 0, t0, status: null,
    resHeaders: {}, tHeaders: null, error: null,
  }
  traces.push(rec)
  try {
    const res = await fetch(url, init)
    rec.status = res.status
    rec.tHeaders = performance.now() - t0
    rec.resHeaders = Object.fromEntries(res.headers)
    return res
  } catch (error) {
    rec.error = String(error?.cause?.code ?? error?.message ?? error)
    throw error
  }
}
const port = createWebNetworkPort({ fetch: tfetch })

// ───────────────────────── 假上游控制口 ─────────────────────────
const ctl = async (path, method = 'GET') => (await fetch(CTL + path, { method })).json()
let upCursor = 0
const upNew = async () => {
  const { entries } = await ctl(`/__log?since=${upCursor}`)
  if (entries.length > 0) upCursor = entries.at(-1).n
  return entries
}
const upRefresh = async (n) => (await ctl(`/__log?since=${n - 1}`)).entries.find((e) => e.n === n)

const waitHealth = async (timeoutMs = 40000) => {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const r = await fetch(BASE + '/health')
      if (r.status === 200) return true
    } catch { /* 网关重启中 */ }
    await sleep(300)
  }
  return false
}
const restartGateway = async () => {
  let info
  if (RESTART_CMD) {
    execSync(RESTART_CMD, { stdio: 'inherit' })
    info = { via: 'V1_LIVE_RESTART_CMD' }
  } else {
    info = await ctl('/__restart', 'POST')
  }
  const healthy = await waitHealth()
  return { ...info, healthy }
}

// ───────────────────────── 断言与打印 ─────────────────────────
const results = []
let cur = ''
const check = (name, ok, detail = '') => {
  results.push({ scn: cur, name, ok: Boolean(ok), detail })
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok || !detail ? '' : ' :: ' + clip(detail, 600)}`)
  return Boolean(ok)
}
const note = (text) => console.log(`  [NOTE] ${text}`)

const textOf = (c) => (typeof c === 'string' ? c : (JSON.stringify(c) ?? 'undefined'))
const digest = (m) => {
  const t = textOf(m?.content)
  return `${m?.role}:${t.length}ch#${sha256(t).slice(0, 8)} ${JSON.stringify(t.slice(0, 22))}`
}
const firstDiff = (a, b) => {
  const A = [...String(a)]
  const B = [...String(b)]
  let i = 0
  while (i < A.length && i < B.length && A[i] === B[i]) i += 1
  return `首个差异@码点${i} (a.len=${A.length}, b.len=${B.length}, utf8 ${bytes(String(a))}/${bytes(String(b))}) a=[${cps(A.slice(i, i + 6).join(''))}] b=[${cps(B.slice(i, i + 6).join(''))}]`
}
const LEAK_NAMES = ['x-tenant-id', 'x-internal-secret', 'x-internal-bypass', 'x-memory-project-id', 'x-forwarded-user']
const ctxHeaderOf = (h) => {
  const l = lc(h)
  return Object.fromEntries(Object.entries(l).filter(([k]) => k.startsWith('x-context') || k === 'x-session-id'))
}
const leaksOf = (h) => Object.fromEntries(Object.entries(lc(h)).filter(([k]) => LEAK_NAMES.includes(k) || k.startsWith('x-context') || k === 'x-session-id'))

// ───────────────────────── App 模型 ─────────────────────────
const LEAKED = {
  'X-Tenant-Id': 'tenant-evil', 'X-Internal-Secret': 'secret-evil', 'X-Forwarded-User': 'admin',
  'x-memory-project-id': 'proj-evil', 'X-INTERNAL-BYPASS': '1',
}
const readReply = async (response, protocol, { stopAfter, controller } = {}) => {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let frames = 0
  let terminated = false
  let tFirst = null
  let tFirstAbs = null
  const t0 = performance.now()
  const parseFrame = (frame) => {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data: ')) continue
      const data = line.slice(6)
      if (data === '[DONE]') { terminated = true; continue }
      const json = JSON.parse(data)
      if (protocol === 'chat') text += json.choices?.[0]?.delta?.content ?? ''
      else if (json.type === 'content_block_delta' && json.delta?.type === 'text_delta') text += json.delta.text ?? ''
      else if (json.type === 'message_stop') terminated = true
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    tFirst ??= performance.now() - t0
    tFirstAbs ??= performance.now()
    buffer += decoder.decode(value, { stream: true })
    let at
    while ((at = buffer.indexOf('\n\n')) >= 0) {
      parseFrame(buffer.slice(0, at))
      buffer = buffer.slice(at + 2)
      frames += 1
    }
    if (stopAfter !== undefined && frames >= stopAfter) {
      controller.abort()
      try { await reader.read() } catch { /* abort 后读取报错是预期 */ }
      return { text, completed: false, frames, tFirst, tFirstAbs, terminated }
    }
  }
  buffer += decoder.decode()
  return { text, completed: true, frames, tFirst, tFirstAbs, terminated }
}

const makeApp = ({ protocol = 'messages', scenario, key = KEY, eligible = true, leak = {}, thinking = false, system = '你是测试助手 SYS_V1 😀', tracker }) => {
  const chat = protocol === 'chat'
  const ref = { scopeId: 'live-scope', sessionId: `live-${RUN}-${scenario}` }
  const app = { protocol, ref, history: [], system, tracker: tracker ?? createContextSyncTracker({ hash: sha256, nowMs: () => Date.now() }), prevUp: null, prevReply: null, turn: 0 }
  app.buildPayload = (userText) => {
    const user = { role: 'user', content: userText }
    if (chat) {
      return {
        model: 'gpt-live', messages: [{ role: 'system', content: app.system }, ...app.history, user], stream: true,
        stream_options: { include_usage: true }, ...(thinking ? { thinking: { type: 'enabled', budget_tokens: 1024 } } : {}),
      }
    }
    return {
      model: 'claude-sonnet-4-5', max_tokens: thinking ? 4096 : 1024, system: app.system, messages: [...app.history, user], stream: true,
      ...(thinking ? { thinking: { type: 'enabled', budget_tokens: 1024 } } : {}),
    }
  }
  app.send = async (userText, { stopAfter, discard = false, quiet = false, label = '' } = {}) => {
    app.turn += 1
    const payload = app.buildPayload(userText)
    const body = JSON.stringify(payload)
    const controller = new AbortController()
    const request = {
      url: BASE + (chat ? '/v1/chat/completions' : '/v1/messages'), method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(chat ? {} : { 'anthropic-version': '2023-06-01' }), ...leak },
      body,
    }
    const t0 = traces.length
    const l0 = globalThis.__ctxLog.length
    const before = app.tracker.inspect(ref)
    let reply
    let error = null
    try {
      const response = await port.fetchStream(request, {
        signal: controller.signal, contextSync: { tracker: app.tracker, scopeId: ref.scopeId, sessionId: ref.sessionId, eligible },
      })
      reply = await readReply(response, chat ? 'chat' : 'messages', { stopAfter, controller })
    } catch (e) {
      error = e
      app.tracker.invalidate(ref)
    }
    if (!error) {
      if (!reply.completed) {
        app.tracker.invalidate(ref)
        if (!discard) app.history.push({ role: 'user', content: userText }, { role: 'assistant', content: reply.text })
      } else {
        app.tracker.commit(ref, { assistantText: reply.text })
        app.history.push({ role: 'user', content: userText }, { role: 'assistant', content: reply.text })
      }
    }
    await sleep(40) // 诊断日志是异步懒加载写入
    const reqs = traces.slice(t0)
    const logs = globalThis.__ctxLog.slice(l0).map((e) => e.meta ?? {})
    const up = await upNew()
    const res = { payload, expected: payload, fullBytes: bytes(body), reqs, logs, up, reply, error, before, turn: app.turn, userText }
    if (!quiet) printSend(app, res, label)
    return res
  }
  return app
}

const printSend = (app, res, label) => {
  console.log(`  ── ${label || `turn ${res.turn}`} [${app.protocol}] ──`)
  for (const r of res.reqs) {
    const sent = ctxHeaderOf(r.reqHeaders)
    console.log(`  → REQ  ${r.method} ${r.url.replace(BASE, '')}  上行体=${r.reqBytes}B（完整请求应为 ${res.fullBytes}B，${(100 * r.reqBytes / res.fullBytes).toFixed(1)}%）`)
    console.log(`         发出的同步头: ${JSON.stringify(sent)}`)
    const extra = Object.keys(lc(r.reqHeaders)).filter((k) => !k.startsWith('x-context') && k !== 'x-session-id' && k !== 'authorization' && k !== 'content-type')
    console.log(`         其它头: ${extra.join(', ')}`)
    if (r.error) { console.log(`  ← RES  网络错误 ${r.error}`); continue }
    const h = lc(r.resHeaders)
    console.log(`  ← RES  ${r.status}  头到达=${r.tHeaders?.toFixed(0)}ms  首包=${res.reply?.tFirst?.toFixed?.(0) ?? '-'}ms  content-type=${h['content-type']}  x-request-id=${h['x-request-id']}`)
    console.log(`         回显: ${JSON.stringify(ctxHeaderOf(r.resHeaders))}`)
  }
  if (res.error) console.log(`  ✗ 抛出: ${res.error?.kind ?? ''} ${res.error?.message ?? res.error}`)
  for (const e of res.up) {
    const b = e.body ?? {}
    const sys = app.protocol === 'chat' ? `(chat: 见 messages[0]; 上游 instructions=${JSON.stringify(b.instructions ?? null)?.slice(0, 30)})` : b.system === undefined ? '(无)' : digest({ role: 'system', content: b.system })
    console.log(`  ⇒ 上游#${e.n} ${e.path} ${e.len}B system=${sys} flags=${JSON.stringify(e.flags)} thinking=${e.thinking}`)
    const um = upMsgs(e, app.protocol)
    console.log(`         messages(${um.length})${app.protocol === 'chat' ? '[由上游 input/instructions 归一]' : ''}: ${um.map(digest).join(' | ')}`)
    console.log(`         上游收到的敏感/同步头: ${JSON.stringify(leaksOf(e.headers))}`)
  }
  if (res.up.length === 0) console.log('  ⇒ 上游无新请求')
  console.log(`  ✎ TS 侧读到的回复 ${res.reply ? res.reply.text.length + ' UTF-16 码元 / ' + bytes(res.reply.text) + ' B' : '(无)'}  completed=${res.reply?.completed} frames=${res.reply?.frames}`)
  const ctxMeta = res.logs.filter((m) => 'context.sync.mode' in m).map((m) => `${m['context.sync.mode']}/${m['context.sync.reason']}${m['context.sync.resynced'] ? '/resynced' : ''}`)
  console.log(`  ✎ tracker 日志: ${ctxMeta.join(' , ')}`)
}

// ───────────────────────── 通用校验 ─────────────────────────
/** 校验「上游看到的 == App 本该发的完整请求」，并与上一轮上游/回复做 Go↔TS 对账 */
const verifyUpstream = (app, res, label) => {
  const e = res.up.at(-1)
  if (!check(`${label}: 假上游收到该轮请求`, e !== undefined)) return null
  const got = upMsgs(e, app.protocol)
  const exp = res.expected.messages
  if (app.prevUp && app.prevReply) {
    const prevLen = upMsgs(app.prevUp, app.protocol).length
    check(`${label}: 前 ${prevLen} 条 == 上一轮上游收到的全部消息`, isDeepStrictEqual(got.slice(0, prevLen), upMsgs(app.prevUp, app.protocol)),
      `上一轮 ${prevLen} 条，本轮前缀不同`)
    const stored = got[prevLen]
    const storedText = typeof stored?.content === 'string' ? stored.content : JSON.stringify(stored?.content)
    check(`${label}: Go 存的 assistant 形状为 {role:assistant,content:string}`, stored?.role === 'assistant' && typeof stored?.content === 'string', JSON.stringify(stored).slice(0, 200))
    check(`${label}: Go 存的 assistant 正文 == TS commit 的 assistantText（逐字）`, storedText === app.prevReply.text, firstDiff(storedText, app.prevReply.text))
    check(`${label}: Go 存的 assistant 正文 == 假上游真实输出（ground truth）`, storedText === app.prevUp.reply_ref, firstDiff(storedText, app.prevUp.reply_ref))
  }
  check(`${label}: 上游 messages 与 App 完整请求逐条 role/content 相同（${exp.length} 条）`, isDeepStrictEqual(got, exp),
    (() => { const i = exp.findIndex((m, k) => !isDeepStrictEqual(m, got[k])); return i < 0 ? `长度 ${got.length}/${exp.length}` : `长度 ${got.length}/${exp.length}，首个不同下标 ${i}: got=${digest(got[i])} exp=${digest(exp[i])}` })())
  if (app.protocol === 'messages') {
    check(`${label}: 上游 system 与 App 相同`, isDeepStrictEqual(e.body.system, res.expected.system), `got=${clip(JSON.stringify(e.body.system))} exp=${clip(JSON.stringify(res.expected.system))}`)
  }
  return e
}
const upMsgs = (e, protocol) => (protocol === 'chat' ? e.norm_messages : e.body.messages) ?? []
const finalReq = (res) => res.reqs.at(-1)
const resH = (res, name) => lc(finalReq(res)?.resHeaders)[name]
const reqH = (res, i, name) => lc(res.reqs[i]?.reqHeaders)[name]

const BIG = 'BIG-' + '填充大段内容0123456789abcdef'.repeat(900)
const userTextOf = (n) => n === 1 ? `${BIG}\n第1轮 "q1" 😀` : `第${n}轮用户提问：「q${n}」😀\n含换行\t制表 "引号" <&> \\反斜杠 \u2028`

// ───────────────────────── 场景 ─────────────────────────
const scenarios = []
const scenario = (id, title, fn) => scenarios.push({ id, title, fn })
const shared = {}

const sixTurns = async (protocol, key, scn) => {
  const app = makeApp({ protocol, scenario: scn, key })
  let stateId = null
  for (let n = 1; n <= 6; n += 1) {
    const res = await app.send(userTextOf(n), { label: `第 ${n} 轮` })
    check(`T${n}: 仅 1 次 HTTP 请求且 200`, res.reqs.length === 1 && res.reqs[0].status === 200, JSON.stringify(res.reqs.map((r) => r.status ?? r.error)))
    check(`T${n}: mode=${n === 1 ? 'full' : 'delta'}`, reqH(res, 0, 'x-context-mode') === (n === 1 ? 'full' : 'delta'), `实际 ${reqH(res, 0, 'x-context-mode')}`)
    check(`T${n}: 响应 X-Context-Seq=${n}`, resH(res, 'x-context-seq') === String(n), `实际 ${resH(res, 'x-context-seq')}`)
    const sid = resH(res, 'x-context-state-id')
    if (n === 1) { stateId = sid; check('T1: 网关回 X-Context-State-Id', Boolean(sid), String(sid)) } else check(`T${n}: X-Context-State-Id 不变`, sid === stateId, `${sid} vs ${stateId}`)
    {
      const fr = finalReq(res)
      const hdrAbs = fr.t0 + fr.tHeaders
      check(`T${n}: 响应头(含 X-Context-*)在首个正文包被读到之前已到手`, Boolean(resH(res, 'x-context-seq')) && hdrAbs <= res.reply.tFirstAbs, `头@${hdrAbs.toFixed(1)} 首包@${res.reply.tFirstAbs.toFixed(1)}`)
    }
    check(`T${n}: 流以终止帧收尾 completed`, res.reply?.completed && res.reply.terminated, JSON.stringify(res.reply && { c: res.reply.completed, t: res.reply.terminated }))
    const e = verifyUpstream(app, res, `T${n}`)
    if (n === 6) {
      const pct = (100 * finalReq(res).reqBytes) / res.fullBytes
      check(`T6: 上行体 ${finalReq(res).reqBytes}B < 完整请求 ${res.fullBytes}B 的 10%（实际 ${pct.toFixed(2)}%）`, pct < 10)
    }
    app.prevUp = e
    app.prevReply = res.reply
  }
  return app
}

scenario('S1', '【Anthropic /v1/messages】6 轮连续对话（full→delta×5）+ 逐条口径对账', async () => {
  shared.s1 = await sixTurns('messages', KEY, 'S1')
})

scenario('S2', '真实 409 无感恢复：重启 sub2api-v1 → delta 得真 409 → 静默 full 重发 → 下一轮恢复 delta', async () => {
  const app = shared.s1
  if (!app) { check('依赖 S1 的会话', false, '先跑 S1'); return }
  const before = app.tracker.inspect(app.ref)
  const rs = await restartGateway()
  note(`重启: ${JSON.stringify(rs)}`)
  check('网关重启后 /health 恢复 200', rs.healthy)
  if (rs.pidBefore !== undefined) check('MainPID 改变（确实重启了）', rs.pidBefore !== rs.pidAfter, `${rs.pidBefore} → ${rs.pidAfter}`)
  const res = await app.send(userTextOf(7), { label: '第 7 轮（重启后，期望 delta→409→full 重发）' })
  check('T7: 共 2 次 HTTP 请求', res.reqs.length === 2, `实际 ${res.reqs.length}: ${JSON.stringify(res.reqs.map((r) => r.status ?? r.error))}`)
  check('T7: 第 1 次为 delta 且得到真实网关 409', reqH(res, 0, 'x-context-mode') === 'delta' && res.reqs[0].status === 409, `${reqH(res, 0, 'x-context-mode')}/${res.reqs[0]?.status}`)
  check('T7: 第 2 次为 full、不带旧 State-Id、200', reqH(res, 1, 'x-context-mode') === 'full' && reqH(res, 1, 'x-context-state-id') === undefined && res.reqs[1]?.status === 200,
    `${reqH(res, 1, 'x-context-mode')}/${reqH(res, 1, 'x-context-state-id')}/${res.reqs[1]?.status}`)
  check('T7: 重发那次上行体 ≈ 完整请求', res.reqs[1]?.reqBytes > 0.95 * res.fullBytes, `${res.reqs[1]?.reqBytes} vs ${res.fullBytes}`)
  check('T7: 日志出现 resynced=true（context sync resent as full）', res.logs.some((m) => m['context.sync.resynced'] === true))
  check('T7: 调用方未收到异常（无感）', res.error === null && res.reply?.completed === true, String(res.error))
  check('T7: 假上游仅收到 1 次（409 被网关拦在上游之前）', res.up.length === 1, `实际 ${res.up.length}`)
  const sid = resH(res, 'x-context-state-id')
  check('T7: 新 StateId ≠ 重启前 StateId，Seq=1', sid && sid !== before?.stateId && resH(res, 'x-context-seq') === '1', `${sid} vs ${before?.stateId}, seq=${resH(res, 'x-context-seq')}`)
  verifyUpstream(app, res, 'T7')
  app.prevUp = res.up.at(-1); app.prevReply = res.reply
  const res8 = await app.send(userTextOf(8), { label: '第 8 轮（恢复 delta）' })
  check('T8: 恢复 delta、1 次请求、Seq=2、State-Id 同 T7', res8.reqs.length === 1 && reqH(res8, 0, 'x-context-mode') === 'delta' && resH(res8, 'x-context-seq') === '2' && resH(res8, 'x-context-state-id') === sid,
    `${res8.reqs.length}/${reqH(res8, 0, 'x-context-mode')}/${resH(res8, 'x-context-seq')}/${resH(res8, 'x-context-state-id')}`)
  verifyUpstream(app, res8, 'T8')
  app.prevUp = res8.up.at(-1); app.prevReply = res8.reply
  // 原始 409 契约（客户端读走了正文，这里单独用 raw fetch 看网关到底回了什么）
  const raw = await rawPost('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'probe' }] },
    { 'X-Context-Mode': 'delta', 'X-Context-State-Id': 'no-such-state', 'X-Context-Base-Seq': '1', 'X-Session-Id': 'probe' })
  note(`原始 409 响应: status=${raw.status} content-type=${lc(raw.headers)['content-type']} body=${raw.text}`)
  let parsed = null
  try { parsed = JSON.parse(raw.text) } catch { /* 下面断言会失败 */ }
  check('原始 409: status 409 且 error.type=context_resync_required', raw.status === 409 && parsed?.error?.type === 'context_resync_required', raw.text)
})

const rawPost = async (path, body, headers = {}, key = KEY) => {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify(body),
  })
  const text = await r.text()
  return { status: r.status, headers: Object.fromEntries(r.headers), text }
}
const deltaProbe = (stateId, seq, key = KEY) => rawPost('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'ghost-probe' }] },
  { 'X-Context-Mode': 'delta', 'X-Context-State-Id': stateId, 'X-Context-Base-Seq': String(seq), 'X-Session-Id': 'probe' }, key)

scenario('S3', '中途停止：delta 读 1~4 帧后 abort → invalidate → 下一轮 full（无旧 stateId）；网关无幽灵 delta', async () => {
  const app = makeApp({ scenario: 'S3' })
  let n = 0
  for (; n < 3; n += 1) { const r = await app.send(userTextOf(n + 1), { quiet: true }); app.prevUp = r.up.at(-1); app.prevReply = r.reply }
  const snap = app.tracker.inspect(app.ref)
  check('铺垫 3 轮后游标存在', snap !== null, JSON.stringify(snap))
  // 变体 A：中断后 App 把「用户消息 + 半截 assistant」保留在历史里
  const abortA = await app.send(`INTERRUPTED-A 第4轮 [[f:slow]]`, { stopAfter: 4, label: '第 4 轮（delta，读 4 帧后 abort，历史保留半截）' })
  check('A: 本轮确为 delta 且被中断（completed=false）', reqH(abortA, 0, 'x-context-mode') === 'delta' && abortA.reply?.completed === false, `${reqH(abortA, 0, 'x-context-mode')}/${abortA.reply?.completed}`)
  check('A: 中断后 tracker 游标已丢（inspect=null）', app.tracker.inspect(app.ref) === null)
  const upA = abortA.up.at(-1)
  await sleep(300)
  const p1 = await deltaProbe(snap.stateId, snap.seq)
  note(`A 早期幽灵探测(用中断前的 stateId=${snap.stateId} seq=${snap.seq}): ${p1.status} ${clip(p1.text, 120)}`)
  check('A: 用旧句柄发 delta 得 409（无幽灵命中）[早期]', p1.status === 409, `${p1.status} ${clip(p1.text, 200)}`)
  const fin = await (async () => { const end = Date.now() + 8000; let e; while (Date.now() < end) { e = await upRefresh(upA.n); if (e?.completed) return e; await sleep(250) } return e })()
  note(`假上游那一轮最终 completed=${fin?.completed}（true=网关在客户端断开后仍把上游读完）`)
  await sleep(500)
  const p2 = await deltaProbe(snap.stateId, snap.seq)
  check('A: 用旧句柄发 delta 仍 409（上游读完后也没有迟到提交）[晚期]', p2.status === 409, `${p2.status} ${clip(p2.text, 200)}`)
  const p3 = await deltaProbe(snap.stateId, snap.seq + 1)
  check('A: 用 seq+1（若幽灵提交会命中的序号）发 delta 也 409', p3.status === 409, `${p3.status}`)
  const resA = await app.send(userTextOf(5), { label: '第 5 轮（中断后：期望 full、不带 State-Id）' })
  check('A: 下一轮 mode=full', reqH(resA, 0, 'x-context-mode') === 'full', reqH(resA, 0, 'x-context-mode'))
  check('A: 不带旧 X-Context-State-Id（invalidate 丢了 stateId，符合 S5 结论）', reqH(resA, 0, 'x-context-state-id') === undefined, reqH(resA, 0, 'x-context-state-id'))
  check('A: 带 X-Session-Id', Boolean(reqH(resA, 0, 'x-session-id')))
  check('A: 新 StateId ≠ 中断前，Seq=1', resH(resA, 'x-context-state-id') !== snap.stateId && resH(resA, 'x-context-seq') === '1', `${resH(resA, 'x-context-state-id')}/${resH(resA, 'x-context-seq')}`)
  app.prevUp = null; app.prevReply = null
  verifyUpstream(app, resA, 'A-T5')
  app.prevUp = resA.up.at(-1); app.prevReply = resA.reply
  // 变体 B：中断后 App 丢弃被中断的一轮（重新生成语义）
  const snapB = app.tracker.inspect(app.ref)
  const abortB = await app.send(`INTERRUPTED-B 第6轮 [[f:slow]]`, { stopAfter: 4, discard: true, label: '第 6 轮（delta，abort，历史丢弃该轮）' })
  const partialB = abortB.reply?.text ?? ''
  note(`B 半截回复 ${partialB.length} 码元: ${JSON.stringify(partialB.slice(0, 40))}`)
  const resB = await app.send(userTextOf(7), { label: '第 7 轮（丢弃中断轮后：期望 full，上游历史不含半截）' })
  check('B: 下一轮 mode=full', reqH(resB, 0, 'x-context-mode') === 'full')
  const upB = resB.up.at(-1)
  const all = JSON.stringify(upB?.body?.messages ?? [])
  check('B: 上游历史不含被中断轮的用户消息 INTERRUPTED-B', !all.includes('INTERRUPTED-B'))
  check('B: 上游历史不含半截 assistant 文本', partialB === '' || !(upB?.body?.messages ?? []).some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(partialB.slice(0, 40)) && m.content.length < 400), '')
  app.prevUp = null
  verifyUpstream(app, resB, 'B-T7')
  void snapB
  // 变体 C：第 1 轮 full 就被中断；它拿到的 stateId 不得可用
  const appC = makeApp({ scenario: 'S3C' })
  const c1 = await appC.send('INTERRUPTED-C 第1轮 [[f:slow]]', { stopAfter: 4, discard: true, label: 'C 第 1 轮 full 被中断' })
  const sidC = resH(c1, 'x-context-state-id')
  check('C: 被中断的 full 仍拿到了 StateId/Seq=1 头（头先于正文）', Boolean(sidC) && resH(c1, 'x-context-seq') === '1', `${sidC}/${resH(c1, 'x-context-seq')}`)
  await sleep(4500)
  const pc = await deltaProbe(sidC, 1)
  check('C: 中断的 full 没有提交：用其 stateId 发 delta 得 409', pc.status === 409, `${pc.status} ${clip(pc.text, 200)}`)
})

scenario('S4', '改历史：改第 2 轮用户消息 → 下一轮 full(prefix-changed)，上游收到改后完整历史，旧句柄被替代删除', async () => {
  const app = makeApp({ scenario: 'S4' })
  for (let n = 1; n <= 3; n += 1) { const r = await app.send(userTextOf(n), { quiet: true }); app.prevUp = r.up.at(-1); app.prevReply = r.reply }
  const snap = app.tracker.inspect(app.ref)
  app.history[2] = { role: 'user', content: '【被编辑】第2轮用户消息已改写 ✏️ "x"' } // 第 2 轮的 user 消息
  const res = await app.send(userTextOf(4), { label: '第 4 轮（历史第 2 轮用户消息被改）' })
  check('下一轮 mode=full', reqH(res, 0, 'x-context-mode') === 'full', reqH(res, 0, 'x-context-mode'))
  check('日志 reason=prefix-changed', res.logs.some((m) => m['context.sync.reason'] === 'prefix-changed'), JSON.stringify(res.logs))
  check('full 带旧 X-Context-State-Id 作替代提示', reqH(res, 0, 'x-context-state-id') === snap.stateId, `${reqH(res, 0, 'x-context-state-id')} vs ${snap.stateId}`)
  check('上行体 ≈ 完整请求', res.reqs[0].reqBytes > 0.95 * res.fullBytes)
  const e = res.up.at(-1)
  check('上游收到改后的第 2 轮用户消息', e?.body?.messages?.[2]?.content === '【被编辑】第2轮用户消息已改写 ✏️ "x"')
  app.prevUp = null
  verifyUpstream(app, res, 'S4-T4')
  check('新 StateId ≠ 旧，Seq=1', resH(res, 'x-context-state-id') !== snap.stateId && resH(res, 'x-context-seq') === '1')
  const p = await deltaProbe(snap.stateId, snap.seq)
  check('旧句柄已被网关删除：用旧 stateId 发 delta 得 409', p.status === 409, `${p.status}`)
})

scenario('S5', 'BYOK 对照：eligible:false → 无任何 X-Context-* / X-Session-Id；网关无状态头', async () => {
  const app = makeApp({ scenario: 'S5', eligible: false })
  for (let n = 1; n <= 2; n += 1) {
    const res = await app.send(userTextOf(n), { label: `BYOK 第 ${n} 轮` })
    check(`T${n}: 请求无 X-Context-* / X-Session-Id`, Object.keys(ctxHeaderOf(res.reqs[0].reqHeaders)).length === 0, JSON.stringify(ctxHeaderOf(res.reqs[0].reqHeaders)))
    check(`T${n}: 响应无 X-Context-*`, Object.keys(ctxHeaderOf(res.reqs[0].resHeaders)).length === 0, JSON.stringify(ctxHeaderOf(res.reqs[0].resHeaders)))
    check(`T${n}: 上行体 = 完整请求`, res.reqs[0].reqBytes === res.fullBytes, `${res.reqs[0].reqBytes} vs ${res.fullBytes}`)
    check(`T${n}: 上游未收到任何同步头`, Object.keys(leaksOf(res.up.at(-1)?.headers ?? {})).length === 0, JSON.stringify(leaksOf(res.up.at(-1)?.headers ?? {})))
    app.prevUp = null
    verifyUpstream(app, res, `T${n}`)
  }
})

scenario('S6', '伪造头：X-Tenant-Id / X-Internal-Secret / X-Forwarded-User 等 → 假上游收不到', async () => {
  const app = makeApp({ scenario: 'S6', leak: LEAKED })
  for (let n = 1; n <= 2; n += 1) {
    const res = await app.send(userTextOf(n), { label: `经客户端 第 ${n} 轮（调用方误传 5 个内部头）` })
    const sentLeaks = Object.keys(lc(res.reqs[0].reqHeaders)).filter((k) => LEAK_NAMES.includes(k))
    check(`T${n}: 客户端网络层已剔除（线上没发出）`, sentLeaks.length === 0, sentLeaks.join(','))
    const got = Object.keys(lc(res.up.at(-1)?.headers ?? {})).filter((k) => LEAK_NAMES.includes(k) || k.startsWith('x-context') || k === 'x-session-id')
    check(`T${n}: 假上游收不到内部头/同步头`, got.length === 0, got.join(','))
  }
  // 绕开客户端，直接伪造（隔离网关自身的剥离）
  const before = upCursor
  const raw = await rawPost('/v1/messages', { model: 'claude-sonnet-4-5', max_tokens: 16, stream: true, system: 's', messages: [{ role: 'user', content: 'raw-forged' }] },
    { 'X-Context-Mode': 'full', 'X-Session-Id': 'forged', ...LEAKED })
  const ups = await upNew()
  const g = ups.at(-1)
  check('绕过客户端直发伪造头：网关 200', raw.status === 200, `${raw.status} ${clip(raw.text, 100)}`)
  check('绕过客户端直发伪造头：上游仍收不到', g !== undefined && Object.keys(leaksOf(g.headers)).length === 0, JSON.stringify(leaksOf(g?.headers ?? {})))
  void before
})

scenario('S7', '【OpenAI /v1/chat/completions】6 轮（需 V1_LIVE_KEY_OPENAI）', async () => {
  if (!KEY_OPENAI) { note('未设置 V1_LIVE_KEY_OPENAI：跳过 OpenAI 线形'); return }
  await sixTurns('chat', KEY_OPENAI, 'S7')
})

scenario('S8', '虚假 409 统计：连续 20 轮快速发送（多种回复形态），409 次数应为 0', async () => {
  const runs = [['short', '短回复'], ['', '默认探针长回复(~5KB,多chunk)'], ['dribble', '23字节碎片写出']]
  const protos = KEY_OPENAI ? [['messages', KEY], ['chat', KEY_OPENAI]] : [['messages', KEY]]
  for (const [protocol, key] of protos) {
    for (const [flag, desc] of runs) {
      const app = makeApp({ protocol, scenario: `S8-${protocol}-${flag || 'default'}`, key })
      let n409 = 0
      let modes = ''
      let errors = 0
      const t0 = performance.now()
      for (let n = 1; n <= 20; n += 1) {
        const res = await app.send(`第${n}轮快速 ${flag ? `[[f:${flag}]]` : ''} 😀`, { quiet: true })
        n409 += res.reqs.filter((r) => r.status === 409).length
        if (res.error) errors += 1
        modes += reqH(res, 0, 'x-context-mode')?.[0] ?? '?'
      }
      console.log(`  ✎ [${protocol}/${desc}] 20 轮耗时 ${(performance.now() - t0).toFixed(0)}ms  模式序列=${modes}  409=${n409}  异常=${errors}`)
      check(`[${protocol}/${desc}] 20 轮连续发送 409 次数 == 0（实际 ${n409}）`, n409 === 0)
      check(`[${protocol}/${desc}] 模式序列 = f + d×19`, modes === 'f' + 'd'.repeat(19), modes)
      check(`[${protocol}/${desc}] 无异常`, errors === 0)
    }
  }
})

scenario('S9', 'thinking：请求带 thinking:{type:enabled}，上游回复含 thinking_delta → 思考内容不进下一轮历史', async () => {
  for (const [protocol, key] of KEY_OPENAI ? [['messages', KEY], ['chat', KEY_OPENAI]] : [['messages', KEY]]) {
    const app = makeApp({ protocol, scenario: `S9-${protocol}`, key, thinking: true })
    for (let n = 1; n <= 3; n += 1) {
      const res = await app.send(userTextOf(n), { label: `[${protocol}] thinking 第 ${n} 轮` })
      check(`[${protocol}] T${n}: 200 且 mode=${n === 1 ? 'full' : 'delta'}`, res.reqs.length === 1 && res.reqs[0].status === 200 && reqH(res, 0, 'x-context-mode') === (n === 1 ? 'full' : 'delta'), JSON.stringify(res.reqs.map((r) => r.status)))
      if (protocol === 'messages') check(`[${protocol}] T${n}: 请求体带 thinking 且上游确实回了思考块`, res.up.at(-1)?.thinking === true && JSON.stringify(res.up.at(-1)?.body?.thinking ?? null).includes('enabled'), JSON.stringify(res.up.at(-1)?.body?.thinking))
      else note(`chat 线形：上游 thinking 字段=${JSON.stringify(res.up.at(-1)?.body?.thinking ?? null)}（网关会转成 Responses 请求，不保证透传）`)
      check(`[${protocol}] T${n}: TS 侧回复文本不含思考内容`, !res.reply.text.includes('THINKING-MARKER') && !res.reply.text.includes('SIG-MARKER'))
      const e = verifyUpstream(app, res, `[${protocol}] T${n}`)
      check(`[${protocol}] T${n}: 上游历史不含思考内容`, !JSON.stringify(upMsgs(e, protocol)).includes('THINKING-MARKER') && !JSON.stringify(upMsgs(e, protocol)).includes('SIG-MARKER'))
      app.prevUp = e; app.prevReply = res.reply
    }
  }
})

scenario('S10', '跨语言文本矩阵：不同上游输出形态下 Go 存的 assistant 正文 vs TS commit 文本 vs 真实输出', async () => {
  for (const flag of ['', 'ascii', 'dribble', 'long', 'splitemoji']) {
    note(`── 形态 ${flag || 'default(探针文本)'} ──`)
    const app = makeApp({ scenario: `S10-${flag || 'default'}` })
    for (let n = 1; n <= 3; n += 1) {
      const res = await app.send(`第${n}轮 ${flag ? `[[f:${flag}]]` : ''} 文本矩阵`, { quiet: n !== 3, label: `形态 ${flag || 'default'} 第 ${n} 轮` })
      const e = res.up.at(-1)
      check(`[${flag || 'default'}] T${n}: 请求成功`, res.reqs.at(-1)?.status === 200 && e !== undefined, JSON.stringify(res.reqs.map((r) => r.status)))
      check(`[${flag || 'default'}] T${n}: TS 读到的正文 == 假上游真实输出`, res.reply?.text === e?.reply_ref, firstDiff(res.reply?.text ?? '', e?.reply_ref ?? ''))
      if (n >= 2 && e) {
        check(`[${flag || 'default'}] T${n}: mode=delta`, reqH(res, 0, 'x-context-mode') === 'delta', reqH(res, 0, 'x-context-mode'))
        verifyUpstream(app, res, `[${flag || 'default'}] T${n}`)
      }
      app.prevUp = e; app.prevReply = res.reply
    }
  }
})

// ───────────────────────── 主流程 ─────────────────────────
console.log(`# v1-live-sync  run=${RUN}  base=${BASE}  ctl=${CTL}  openai=${KEY_OPENAI ? '启用' : '跳过'}  时间=${new Date().toISOString()}`)
try {
  const ping = await ctl('/__ping')
  if (!ping.ok) throw new Error('假上游控制口无响应')
  await ctl('/__reset', 'POST')
  upCursor = 0
  const h = await fetch(BASE + '/health')
  console.log(`# 网关 /health = ${h.status}`)
} catch (e) {
  console.error(`环境不可用：${e?.message ?? e}（检查隧道 17098/17099 与假上游）`)
  process.exit(2)
}
for (const s of scenarios) {
  if (ONLY.length > 0 && !ONLY.includes(s.id)) continue
  cur = s.id
  console.log(`\n==================== ${s.id} ${s.title} ====================`)
  try { await s.fn() } catch (e) {
    check(`${s.id} 执行未抛异常`, false, `${e?.stack ?? e}`)
  }
}

console.log('\n==================== 汇总 ====================')
const by = new Map()
for (const r of results) {
  const x = by.get(r.scn) ?? { pass: 0, fail: 0 }
  r.ok ? (x.pass += 1) : (x.fail += 1)
  by.set(r.scn, x)
}
for (const [k, v] of by) console.log(`${k}: ${v.fail === 0 ? 'PASS' : 'FAIL'}  (通过 ${v.pass} / 失败 ${v.fail})`)
const total409 = traces.filter((t) => t.status === 409)
console.log(`全程 HTTP 请求 ${traces.length} 次，其中 409 共 ${total409.length} 次（含 S2 预期的 1 次与 S3/S4/S2 的 raw 探测）`)
const fails = results.filter((r) => !r.ok)
if (fails.length > 0) {
  console.log('\n失败项:')
  for (const f of fails) console.log(` - [${f.scn}] ${f.name} :: ${clip(f.detail, 400)}`)
}
process.exit(fails.length > 0 ? 1 : 0)
