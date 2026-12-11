// [layer: test helper | 依赖: 无 | 纯内存]
//
// 热态增量同步（Delta Sync）网关侧协议的**内存模拟**。
//
// ⚠ 这是**协议模拟**，不是真实网关。真实网关实现在 Go（`HotStateSync`），本文件按同一份协议文档
//   重新写了一遍，唯一用途是让客户端（真 tracker + 真 contextSyncTransport/web.ts）在端到端测试里
//   遇到「网关该有的所有分支」：full / delta 命中 / 未命中 / 过期 / seq 不符 / kind 不符 / 409 / 提交时机。
//   用它通过的测试只能说明「**客户端**对该协议的各分支反应正确」，**不能**说明真实网关实现正确
//   （网关是否真按本文件的语义落地，要靠网关仓库自己的测试与联调）。
//
// 协议要点（与 packages/contracts/src/contextSync.ts 一致）：
//   · 请求头 `X-Context-Mode`：空 / 非法 → 透传（不碰状态）；`full` / `delta`
//   · full：分配新 stateId，响应 `X-Context-State-Id` + `X-Context-Seq: 1`；若带旧 `X-Context-State-Id`
//           则删旧句柄；上游「回复」**流完整结束后**才提交状态 = 本次 messages + 一条 assistant(回复文本)
//   · delta：按 `X-Context-State-Id` 与 `X-Context-Base-Seq` 查状态；未命中 / 过期 / seq 不符 / kind 不符
//           → HTTP 409 `{"error":{"type":"context_resync_required"}}`；命中 → 还原完整请求
//           （chat：messages = cached ++ delta；messages：system = cached.system，messages = cached ++ delta），
//           响应 `X-Context-Seq: base+1`，流完整结束后提交
//   · 状态 10 分钟**滑动** TTL（命中即续期），按 tenant（这里取 Authorization 头）隔离
//
// 本模拟**没有**覆盖的东西（诚实清单，见测试文件顶部同样列出）：
//   并发请求竞争同一 stateId、网关进程内存上限/LRU 淘汰、多实例/负载均衡下的粘性、真实 SSE 的
//   心跳/usage 帧、上游错误码、计费、鉴权失败、网关侧 thinking/tool_use 内容块的还原细节、
//   二进制/大请求体的限制、Go 侧 canonical JSON 与 JS 侧的字节级差异。
//
// 用法：
//   const gw = createFakeSyncGateway({ nowMs: () => clock.value, reply: (n) => 'R' + n })
//   createWebNetworkPort({ fetch: gw.fetch })
//   gw.received / gw.upstreamSeen / gw.stats / gw.dropAllStates() / gw.forceConflict({ onFull: 1 }) …

const TTL_MS = 10 * 60 * 1000
const RESYNC_BODY = JSON.stringify({ error: { type: 'context_resync_required', message: 'hot state missing' } })

/** 若这些头出现在请求上，说明客户端越权（V1 明确不发）；记入 forbiddenSeen 供测试断言 */
export const FORBIDDEN_HEADER_NAMES = [
  'x-tenant-id',
  'x-memory-project-id',
  'x-internal-secret',
  'x-internal-bypass',
  'x-forwarded-user',
]

const encoder = new TextEncoder()

const lowerHeaders = (headers) => {
  const out = {}
  const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers ?? {})
  for (const [key, value] of entries) {
    out[String(key).toLowerCase()] = String(value)
  }
  return out
}

const clone = (value) => JSON.parse(JSON.stringify(value))

const protocolOf = (url) => {
  const path = new URL(url).pathname.replace(/\/+$/, '')
  if (path.endsWith('/chat/completions')) {
    return 'chat'
  }
  if (path.endsWith('/messages')) {
    return 'messages'
  }
  return null
}

const splitReply = (text) => {
  // 3 段：保证流里有多帧，便于「中途停止」用例在帧间 abort
  const size = Math.max(1, Math.ceil(text.length / 3))
  const parts = []
  for (let at = 0; at < text.length; at += size) {
    parts.push(text.slice(at, at + size))
  }
  return parts.length > 0 ? parts : ['']
}

const sseFrames = (protocol, text) => {
  const parts = splitReply(text)
  if (protocol === 'chat') {
    return [
      ...parts.map((part) => `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`),
      'data: [DONE]\n\n',
    ]
  }
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { role: 'assistant' } })}\n\n`,
    ...parts.map(
      (part) =>
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: part },
        })}\n\n`
    ),
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ]
}

export const createFakeSyncGateway = (options = {}) => {
  const nowMs = options.nowMs ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? TTL_MS
  let replyOf = options.reply ?? ((n) => `R${n}`)

  /** key = `${tenant}\0${stateId}` → { seq, kind, system, messages, touchedAt } */
  const states = new Map()
  const received = []
  const upstreamSeen = []
  const forbiddenSeen = []
  const stats = {
    requests: 0,
    full: 0,
    delta: 0,
    deltaHit: 0,
    passthrough: 0,
    conflict409: 0,
    committed: 0,
    aborted: 0,
  }
  let stateCounter = 0
  let upstreamCalls = 0
  let forcedFullConflicts = 0

  const keyOf = (tenant, stateId) => `${tenant}\u0000${stateId}`

  const live = (tenant, stateId) => {
    const key = keyOf(tenant, stateId)
    const entry = states.get(key)
    if (entry === undefined) {
      return null
    }
    if (nowMs() - entry.touchedAt >= ttlMs) {
      states.delete(key)
      return null
    }
    return entry
  }

  const conflict = (record) => {
    stats.conflict409 += 1
    record.status = 409
    return new Response(RESYNC_BODY, { status: 409, headers: { 'content-type': 'application/json' } })
  }

  const streamResponse = ({ protocol, tenant, request, record, stateId, seq, signal }) => {
    upstreamCalls += 1
    upstreamSeen.push(clone(request))
    const text = replyOf(upstreamCalls, request)
    record.replyText = text
    const frames = sseFrames(protocol, text)
    let index = 0
    let closed = false
    const body = new ReadableStream({
      start(controller) {
        signal?.addEventListener('abort', () => {
          if (!closed) {
            closed = true
            stats.aborted += 1
            record.aborted = true
            controller.error(new DOMException('The operation was aborted.', 'AbortError'))
          }
        })
      },
      async pull(controller) {
        await Promise.resolve()
        if (closed) {
          return
        }
        if (index < frames.length) {
          controller.enqueue(encoder.encode(frames[index]))
          index += 1
        }
        if (index >= frames.length && !closed) {
          closed = true
          // 回复流完整发出 → 提交状态（中途 abort 的请求不会走到这里 → 不提交）
          if (stateId !== null) {
            states.set(keyOf(tenant, stateId), {
              seq,
              kind: protocol,
              system: request.system,
              messages: [...clone(request.messages), { role: 'assistant', content: text }],
              touchedAt: nowMs(),
            })
            stats.committed += 1
            record.committed = true
          }
          controller.close()
        }
      },
      cancel() {
        if (!closed) {
          closed = true
          stats.aborted += 1
          record.aborted = true
        }
      },
    })
    const headers = { 'content-type': 'text/event-stream' }
    if (stateId !== null) {
      headers['X-Context-State-Id'] = stateId
      headers['X-Context-Seq'] = String(seq)
    }
    return new Response(body, { status: 200, headers })
  }

  const fetch = async (url, init = {}) => {
    stats.requests += 1
    const protocol = protocolOf(url)
    if (protocol === null) {
      return new Response('not found', { status: 404 })
    }
    const headers = lowerHeaders(init.headers)
    for (const name of FORBIDDEN_HEADER_NAMES) {
      if (name in headers) {
        forbiddenSeen.push(name)
      }
    }
    const tenant = headers.authorization ?? 'anonymous'
    const rawBody = typeof init.body === 'string' ? init.body : ''
    const body = JSON.parse(rawBody)
    const mode = headers['x-context-mode']
    const record = {
      n: received.length + 1,
      url,
      protocol,
      tenant,
      mode: mode === 'full' || mode === 'delta' ? mode : 'passthrough',
      headers,
      rawBody,
      bytes: new TextEncoder().encode(rawBody).length,
      restored: null,
      status: 200,
      committed: false,
      aborted: false,
      replyText: null,
    }
    received.push(record)

    // ── 空 / 非法 → 透传：不加状态头，不碰状态表 ──
    if (record.mode === 'passthrough') {
      stats.passthrough += 1
      record.restored = clone(body)
      return streamResponse({ protocol, tenant, request: body, record, stateId: null, seq: 0, signal: init.signal })
    }

    // ── full ──
    if (record.mode === 'full') {
      stats.full += 1
      const oldId = headers['x-context-state-id']
      if (oldId !== undefined && oldId !== '') {
        states.delete(keyOf(tenant, oldId)) // 替代提示：删旧句柄
      }
      if (forcedFullConflicts > 0) {
        forcedFullConflicts -= 1
        return conflict(record)
      }
      record.restored = clone(body)
      stateCounter += 1
      return streamResponse({
        protocol,
        tenant,
        request: body,
        record,
        stateId: `st-${stateCounter}`,
        seq: 1,
        signal: init.signal,
      })
    }

    // ── delta ──
    stats.delta += 1
    const stateId = headers['x-context-state-id'] ?? ''
    const baseSeq = Number(headers['x-context-base-seq'])
    const entry = stateId === '' ? null : live(tenant, stateId)
    if (entry === null || entry.seq !== baseSeq || entry.kind !== protocol) {
      return conflict(record)
    }
    stats.deltaHit += 1
    entry.touchedAt = nowMs() // 滑动续期
    const restored = { ...clone(body), messages: [...clone(entry.messages), ...clone(body.messages)] }
    if (protocol === 'messages' && entry.system !== undefined) {
      restored.system = clone(entry.system)
    }
    record.restored = clone(restored)
    return streamResponse({
      protocol,
      tenant,
      request: restored,
      record,
      stateId,
      seq: baseSeq + 1,
      signal: init.signal,
    })
  }

  return {
    fetch,
    received,
    upstreamSeen,
    forbiddenSeen,
    stats,
    /** 注入回复文本：`(upstreamCallNo, restoredRequest) => string` */
    setReply: (fn) => {
      replyOf = fn
    },
    /** 模拟网关重启 / 淘汰：丢光全部状态 */
    dropAllStates: () => states.clear(),
    /** 让接下来 n 次 full 请求也回 409（用于「重发的 full 也 409」） */
    forceConflict: ({ onFull = 1 } = {}) => {
      forcedFullConflicts = onFull
    },
    hasState: (tenant, stateId) => live(tenant, stateId) !== null,
    stateCount: () => states.size,
  }
}
