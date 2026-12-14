// [layer: unit | 跨端全链路延迟与带宽优化回归契约 | 零外部网络]
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const { createPersistedContinuationAnchorStore } = await loadTsModule(
  'apps/mobile/src/shell/adapters/productionAssembly.ts',
)

const {
  createNativeNetworkPort,
  resetNativeUnsupportedGzipCache,
} = await loadTsModule(
  'apps/mobile/src/infrastructure/platform/native/netSseNative.ts',
)
const { createManagedModelDirectory } = await loadTsModule('src/services/net/managedModelDirectory.ts')
const {
  compressGzipPayload,
  createAttachmentCasCache,
  readResponsesImage,
  registerUploadedAttachmentCas,
  supportsResponsesImages,
  wrapFetchWithCasMissRecovery,
} = await loadTsModule('apps/mobile/src/shell/adapters/responsesImages.ts')
const { createResponsesRoundPayload } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesRoundRequest.ts',
)
const {
  DEFAULT_CONTINUATION_MAX_AGE_MS,
  ResponsesContinuationSdk,
  ResponsesGateway,
  nextInputOf,
} = await loadTsModule('src/services/api/responses/index.ts')
const { createMobileTitleGenerator } = await loadTsModule('apps/mobile/src/shell/adapters/autoTitleDeps.ts')
const { composeRecencyAttachmentTexts } = await loadTsModule(
  'apps/mobile/src/shell/adapters/chatAttachmentContext.ts',
)
const { createAnnouncementPort } = await loadTsModule('src/infrastructure/announcements/remoteAdapter.ts')
const { NetworkError } = await loadTsModule('src/services/net/port.ts')
const { createStatelessResponsesChatTransport } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesTransport.ts',
)
const { binaryBytesOf, webCryptoSha256 } = await loadTsModule(
  'packages/infrastructure/src/crypto/canonical.ts',
)
const { createFallbackParserPorts } = await loadTsModule(
  'packages/attachment-sdk/src/adapters/wasm-or-js.ts',
)

const okStreamResponse = (bodyText = '{"ok":true}', status = 200, headers = { 'content-type': 'application/json' }) => {
  const bytes = new TextEncoder().encode(bodyText)
  return {
    status,
    headers,
    body: {
      getReader() {
        let done = false
        return {
          async read() {
            if (done) return { done: true }
            done = true
            return { done: false, value: bytes }
          },
          cancel() {},
        }
      },
    },
  }
}

test('1. 受管网关上行 Gzip + 追踪计费头闭环 + 415 自动明文降级（第三方 BYOK 零污染）', async () => {
  const calls = []
  let rejectGzip415 = false
  const port = createNativeNetworkPort({
    fetch: async (url, init) => {
      calls.push({ url, init })
      const enc = Object.entries(init.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-encoding')?.[1]
      if (rejectGzip415 && enc === 'gzip') {
        return okStreamResponse('{"error":"unsupported"}', 415)
      }
      return okStreamResponse('{"ok":true}', 200)
    },
  })

  const largeJson = JSON.stringify({ model: 'deepseek-r1', input: '性能优化验证段落'.repeat(300) })
  const res1 = await port.fetchJson({
    url: 'https://gateway.example.invalid/v1/responses',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: largeJson,
    providerKind: 'ours',
    feature: 'chat',
    billingRoundId: 'round-1',
    attempt: 2,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers['Content-Encoding'], 'gzip')
  assert.ok(calls[0].init.body instanceof Uint8Array)
  assert.ok(calls[0].init.body.byteLength < Buffer.byteLength(largeJson) * 0.3)
  assert.equal(zlib.gunzipSync(calls[0].init.body).toString('utf8'), largeJson)
  assert.ok(calls[0].init.headers['X-Client-Request-Id'])
  assert.equal(calls[0].init.headers['X-Billing-Round-Id'], 'round-1:2')
  assert.equal(calls[0].init.headers['X-Jingluo-Feature'], 'chat')
  assert.equal(res1.headers['x-client-request-id'], calls[0].init.headers['X-Client-Request-Id'])

  // 第三方 BYOK：剥离私有头且不自动加未授权压缩或私有追踪头
  await port.fetchJson({
    url: 'https://api.openai.com/v1/responses',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Jingluo-Feature': 'should-strip' },
    body: largeJson,
    providerKind: 'openai',
  })
  assert.equal(calls[1].init.headers['Content-Encoding'], undefined)
  assert.equal(calls[1].init.headers['X-Client-Request-Id'], undefined)
  assert.equal(calls[1].init.headers['X-Jingluo-Feature'], undefined)

  // 415 自动降级并记忆该端点不再发 gzip
  rejectGzip415 = true
  await port.fetchJson({
    url: 'https://gateway.example.invalid/v1/custom-no-gzip',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: largeJson,
    providerKind: 'ours',
  })
  assert.equal(calls.length, 4, '收到 415 后应自动以明文重发一次')
  assert.equal(calls[3].init.headers['Content-Encoding'], undefined)
  assert.equal(calls[3].init.body, largeJson)
})

test('2. ManagedModelDirectory 5 分钟新鲜 TTL + 过期后 SWR 0ms 返回快照并后台单飞刷新', async () => {
  const realNow = Date.now
  let now = 10_000_000
  Date.now = () => now
  try {
    let probeCount = 0
    let currentModels = ['model-v1']
    let releaseBackgroundProbe = null
    let backgroundProbeDone = null
    const readDir = createManagedModelDirectory({
      readScope: () => 1,
      readModelApiKey: async () => 'sk-managed',
      baseUrl: 'https://gateway.example.invalid',
      network: {
        fetchStream: async () => {
          probeCount += 1
          if (releaseBackgroundProbe !== null) {
            await releaseBackgroundProbe.promise
          }
          const bytes = new TextEncoder().encode(
            JSON.stringify({ data: currentModels.map((id) => ({ id, object: 'model' })) }),
          )
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            hadBody: true,
            body: new ReadableStream({
              start(c) {
                c.enqueue(bytes)
                c.close()
                backgroundProbeDone?.()
              },
            }),
          }
        },
      },
    })

    const initial = await readDir()
    assert.deepEqual(initial.options, ['model-v1'])
    assert.equal(probeCount, 1)

    // 5 秒后（15 秒短新鲜窗口内零请求）
    now += 5_000
    const warm = await readDir()
    assert.equal(probeCount, 1)
    assert.deepEqual(warm.options, ['model-v1'])

    // 20 秒后（超出 15 秒新鲜窗口：普通读走 SWR 立即返回旧快照并后台单飞刷新；strict maxAgeMs 必须等待最新结果）
    now += 20_000
    currentModels = ['model-v2']
    let unblock
    releaseBackgroundProbe = {
      promise: new Promise((resolve) => {
        unblock = resolve
      }),
    }
    const donePromise = new Promise((resolve) => {
      backgroundProbeDone = resolve
    })
    const swrImmediate = await readDir()
    assert.deepEqual(swrImmediate.options, ['model-v1'], '后台探测挂起期间 SWR 必须立即返回上次可用快照')
    // 严格新鲜校验必须等待最新探测完成，立刻感知服务端已下架 model-v1 并上线 model-v2
    const strictPromise = readDir({ maxAgeMs: 5_000 })
    unblock()
    await donePromise
    releaseBackgroundProbe = null
    const strictFresh = await strictPromise
    assert.equal(probeCount, 2)
    assert.deepEqual(strictFresh.options, ['model-v2'], '严格新鲜校验必须返回服务端最新模型列表')
    const refreshed = await readDir()
    assert.deepEqual(refreshed.options, ['model-v2'])
  } finally {
    Date.now = realNow
  }
})

test('3. 多模态图片：禁止无 casRef 的伪缓存生成失效 cas://，放行受管本地回环视觉识图', async () => {
  assert.equal(
    supportsResponsesImages({
      protocol: 'openai',
      sourceId: 'builtin',
      baseUrl: 'http://127.0.0.1:8090/v1',
      model: 'deepseek-v4.1-flash',
      managed: true,
      vision: true,
    }),
    true,
  )
  assert.equal(
    supportsResponsesImages({
      protocol: 'openai',
      sourceId: 'thirdparty',
      baseUrl: 'http://127.0.0.1:8090/v1',
      model: 'gpt-4o',
      managed: false,
      vision: true,
    }),
    false,
    '非受管渠道不得放行明文 http',
  )

  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xd9])
  const sha = 'b'.repeat(64)
  const cas = createAttachmentCasCache()
  registerUploadedAttachmentCas('acct:1', { sha256: sha, kind: 'image', mimeType: 'image/jpeg', size: jpegBytes.length }, cas)

  const out = await readResponsesImage(
    {
      readMeta: async () => ({ id: `att:${sha}`, name: 'a.jpg', mimeType: 'image/jpeg', size: jpegBytes.length, sha256: sha }),
      readOriginal: async () => jpegBytes,
    },
    { id: `att:${sha}`, name: 'a.jpg', mimeType: 'image/jpeg' },
    1024 * 1024,
    { accountScope: 'acct:1', reuseCas: true, casCache: cas },
  )
  assert.ok(out.block.image_url.startsWith('data:image/jpeg;base64,'), '无 casRef 时必须回退真实 data URL')

  registerUploadedAttachmentCas(
    'acct:1',
    { sha256: sha, kind: 'image', mimeType: 'image/jpeg', size: jpegBytes.length, casRef: `cas://sha256/${sha}` },
    cas,
  )
  const reused = await readResponsesImage(
    {
      readMeta: async () => ({ id: `att:${sha}`, name: 'a.jpg', mimeType: 'image/jpeg', size: jpegBytes.length, sha256: sha }),
      readOriginal: async () => jpegBytes,
    },
    { id: `att:${sha}`, name: 'a.jpg', mimeType: 'image/jpeg' },
    1024 * 1024,
    { accountScope: 'acct:1', reuseCas: true, casCache: cas },
  )
  assert.equal(reused.casReused, true)
  assert.equal(reused.block.image_url, `cas://sha256/${sha}`)
})

test('4. 自动标题生成：<=12 字短提问零网络短路 + 支持推理关闭的模型自动附带 reasoning.enabled=false', async () => {
  const calls = []
  const gen = createMobileTitleGenerator({
    baseUrl: 'https://gateway.example.invalid',
    shortCircuitMaxChars: 12,
    resolveEndpoint: async () => ({
      baseUrl: 'https://gateway.example.invalid',
      protocol: 'openai',
      auth: 'bearer',
      apiKey: 'sk-1',
      model: 'deepseek-r1',
      managed: true,
      reasoningControl: { control: 'supported', supportsDisable: true },
    }),
    network: {
      fetchJson: async (req) => {
        calls.push(req)
        return {
          status: 200,
          headers: {},
          data: {
            status: 'completed',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '长文本自动标题' }] }],
          },
        }
      },
    },
  })

  assert.equal(await gen('React 性能优化'), 'React 性能优化')
  assert.equal(calls.length, 0, '短且干净的首条消息应直接作为标题，零 LLM 调用')

  assert.equal(await gen('请帮我详细分析一下跨平台移动端应用在弱网环境下的首字延迟优化策略'), '长文本自动标题')
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].body).reasoning, { enabled: false })
})

test('5. 历史文档折叠单调锚点与公告 ETag 304 零正文条件缓存', async () => {
  const docs = new Map([
    ['att:' + '1'.repeat(64), '甲'.repeat(45_000)],
    ['att:' + '2'.repeat(64), '乙'.repeat(45_000)],
  ])
  const reader = {
    readParseProgress: async (id) => ({ attachmentId: id, cursor: 90_000, text: docs.get(id) ?? '', carryHex: '', done: true }),
  }
  const turn2 = await composeRecencyAttachmentTexts({
    sessionId: 'sess-anchor-test',
    accountScope: 'acct:1',
    budgetTokens: 45_000,
    sessionBudgetTokens: 45_000,
    history: [{ id: 'u1', role: 'user', content: '看第一份', files: [{ id: 'att:' + '1'.repeat(64), name: 'd1.txt' }] }],
    question: { content: '看第二份', files: [{ id: 'att:' + '2'.repeat(64), name: 'd2.txt' }] },
    reader,
  })
  assert.match(turn2.historyUserTexts.get('u1') ?? '', /历史附件已折叠/)

  const turn3 = await composeRecencyAttachmentTexts({
    sessionId: 'sess-anchor-test',
    accountScope: 'acct:1',
    budgetTokens: 45_000,
    sessionBudgetTokens: 72_000,
    history: [
      { id: 'u1', role: 'user', content: '看第一份', files: [{ id: 'att:' + '1'.repeat(64), name: 'd1.txt' }] },
      { id: 'u2', role: 'user', content: '看第二份', files: [{ id: 'att:' + '2'.repeat(64), name: 'd2.txt' }] },
    ],
    question: { content: '综合对比一下' },
    reader,
  })
  assert.match(turn3.historyUserTexts.get('u1') ?? '', /历史附件已折叠/)

  const seenIfNoneMatch = []
  let hitCount = 0
  const annPort = createAnnouncementPort({
    baseUrls: ['https://cdn.example.invalid'],
    network: {
      fetchJson: async (req) => {
        hitCount += 1
        seenIfNoneMatch.push(req.headers?.['if-none-match'] ?? null)
        if (req.headers?.['if-none-match'] === '"etag-v1"') {
          throw new NetworkError('http-status', 'HTTP 304', { status: 304, headers: { etag: '"etag-v1"' } })
        }
        return {
          status: 200,
          headers: { etag: '"etag-v1"' },
          data: [{ id: 'a1', title: '通知', body: '正文', level: 'info', publishedAt: '2026-12-01T00:00:00Z' }],
        }
      },
    },
  })
  const rows1 = await annPort.list()
  const rows2 = await annPort.list()
  assert.equal(rows1.length, 1)
  assert.deepEqual(rows2, rows1)
  assert.deepEqual(seenIfNoneMatch, [null, '"etag-v1"'])
  assert.equal(hitCount, 2)
})

test('6. Transport prepareRound 并行预备/取消联动、零拷贝 SHA-256 子视图与按需惰性文档解析器', async () => {
  let prepareCalls = 0
  let capturedSignal = null
  const transport = createStatelessResponsesChatTransport({
    prepare: async (_req, signal) => {
      prepareCalls += 1
      capturedSignal = signal
      return {
        request: { model: 'deepseek-r1', input: [] },
        gateway: {
          sendStatelessRound: async (_payload, opts) => {
            opts.onEvent({ type: 'message_start', message: { id: 'm1' } })
            opts.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
            opts.onEvent({ type: 'message_stop' })
            return { status: 'done', attempts: [{ status: 200, completed: true }] }
          },
        },
      }
    },
  })

  const makeCancel = () => {
    let cancelled = false
    const listeners = []
    return {
      get cancelled() {
        return cancelled
      },
      onCancel(fn) {
        listeners.push(fn)
        return () => {}
      },
      abort() {
        cancelled = true
        for (const fn of listeners) fn()
      },
    }
  }

  const reqA = {
    context: { history: [], question: { id: 'q1', role: 'user', content: 'hi' }, sessionId: 's1' },
    switches: { thinking: false, search: false, model: null },
  }
  const cancelA = makeCancel()
  transport.prepareRound(reqA, cancelA)
  assert.equal(prepareCalls, 1)
  const received = []
  for await (const ev of transport.stream(reqA, cancelA)) {
    received.push(ev.type)
  }
  assert.equal(prepareCalls, 1, 'stream() 应直接消费 prepareRound 预热的 Promise，不重复调用 prepare')
  assert.deepEqual(received, ['message_start', 'content_block_delta', 'message_stop'])

  // 落库中止时 prepareRound 持有的 AbortSignal 必须同步中止，且不进远端发送
  const reqB = {
    context: { history: [], question: { id: 'q2', role: 'user', content: 'abort' }, sessionId: 's1' },
    switches: { thinking: false, search: false, model: null },
  }
  const cancelB = makeCancel()
  transport.prepareRound(reqB, cancelB)
  cancelB.abort()
  assert.equal(capturedSignal.aborted, true)

  // 零拷贝子视图摘要精确性（带非零 byteOffset 的 ArrayBuffer 子切片绝不能把前后字节混入哈希）
  const backing = new Uint8Array([9, 9, 1, 2, 3, 4, 5, 9, 9])
  const subView = backing.subarray(2, 7)
  const extracted = await binaryBytesOf(subView)
  assert.equal(extracted.buffer, backing.buffer, '标准 ArrayBuffer 视图应保持零拷贝共享底层缓冲')
  assert.equal(extracted.byteOffset, 2)
  assert.equal(extracted.byteLength, 5)
  const expectedSha = crypto.createHash('sha256').update(Buffer.from([1, 2, 3, 4, 5])).digest('hex')
  assert.equal(await webCryptoSha256(extracted), expectedSha)

  // 惰性默认解析器契约一致性
  const parsers = createFallbackParserPorts()
  assert.deepEqual(
    parsers.map((p) => `${p.parserId}:${p.parserVersion}`),
    ['docx:docx@1', 'doc:doc@1', 'pdf:pdf@0', 'txt:txt@1'],
  )
  const txtPort = parsers.find((p) => p.parserId === 'txt')
  assert.equal(txtPort.accepts({ name: 'notes.md', mimeType: 'application/octet-stream', size: 12 }), true)
  const parsedTxt = await txtPort.parse(
    { name: 'notes.md', mimeType: 'text/markdown', bytes: new TextEncoder().encode('hello lazy parser') },
    { maxFileBytes: 1024, maxExtractedChars: 1024 },
  )
  assert.equal(parsedTxt.text, 'hello lazy parser')
})

test('7. Android Hermes 无 CompressionStream 且无 Worker 环境下，>64 KiB 大载荷仍走纯 JS 流式 fflate 无损压缩', async () => {
  const origCompressionStream = globalThis.CompressionStream
  const origWorker = globalThis.Worker
  const origCreateObjectUrl = globalThis.URL?.createObjectURL
  delete globalThis.CompressionStream
  delete globalThis.Worker
  if (globalThis.URL && 'createObjectURL' in globalThis.URL) {
    delete globalThis.URL.createObjectURL
  }
  resetNativeUnsupportedGzipCache()
  try {
    const calls = []
    const port = createNativeNetworkPort({
      fetch: async (url, init) => {
        calls.push({ url, init })
        return okStreamResponse('{"ok":true}', 200)
      },
    })
    const largeJson = JSON.stringify({ model: 'deepseek-v4.1-flash', input: '无CompressionStream环境fflate压缩验证'.repeat(250) })
    await port.fetchJson({
      url: 'https://gateway.example.invalid/v1/responses',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: largeJson,
      providerKind: 'ours',
      feature: 'chat',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.headers['Content-Encoding'], 'gzip')
    assert.ok(calls[0].init.body instanceof Uint8Array)
    assert.equal(zlib.gunzipSync(calls[0].init.body).toString('utf8'), largeJson)

    // 超过 64 KiB 的大载荷：Hermes 无 Worker/Blob URL 时不能报错或静默发未压缩明文
    const oversizedJson = JSON.stringify({ model: 'deepseek-v4.1-flash', input: '超大文档Hermes分片压缩验证-'.repeat(4000) })
    assert.ok(Buffer.byteLength(oversizedJson) > 100 * 1024)
    await port.fetchJson({
      url: 'https://gateway.example.invalid/v1/responses',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizedJson,
      providerKind: 'ours',
      feature: 'chat',
    })
    assert.equal(calls.length, 2)
    assert.equal(calls[1].init.headers['Content-Encoding'], 'gzip')
    assert.ok(calls[1].init.body instanceof Uint8Array)
    assert.ok(calls[1].init.body.byteLength < Buffer.byteLength(oversizedJson) * 0.1)
    assert.equal(zlib.gunzipSync(calls[1].init.body).toString('utf8'), oversizedJson)

    const oversizedDoc = '超长文本附件分片压缩内容-'.repeat(4000)
    assert.ok(Buffer.byteLength(oversizedDoc) > 100 * 1024)
    const packedDoc = await compressGzipPayload(oversizedDoc)
    assert.equal(packedDoc.compressed, true)
    assert.equal(packedDoc.contentEncoding, 'gzip')
    assert.equal(zlib.gunzipSync(packedDoc.body).toString('utf8'), oversizedDoc)
  } finally {
    globalThis.CompressionStream = origCompressionStream
    globalThis.Worker = origWorker
    if (globalThis.URL && origCreateObjectUrl !== undefined) {
      globalThis.URL.createObjectURL = origCreateObjectUrl
    }
  }
})

test('8. 用户主动停止生成联动 notifyStop 单飞通知服务端止损（超时取消不误标 user_stop）', async () => {
  const stopNotifications = []
  let releaseStream
  const streamHold = new Promise((resolve) => {
    releaseStream = resolve
  })
  const transport = createStatelessResponsesChatTransport({
    prepare: async () => ({
      request: { model: 'deepseek-v4.1-flash', input: [] },
      onUserStop: async (info) => {
        stopNotifications.push(info)
      },
      gateway: {
        sendStatelessRound: async (_payload, opts) => {
          opts.onEvent({ type: 'message_start', message: { id: 'm-stop' } })
          opts.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '已生成半句' } })
          await Promise.race([
            streamHold,
            new Promise((resolve) => opts.signal.addEventListener('abort', resolve, { once: true })),
          ])
          return { status: 'stopped', attempts: [{ status: 200, completed: false, aborted: true }] }
        },
      },
    }),
  })

  let cancelled = false
  const listeners = []
  const userCancel = {
    get cancelled() {
      return cancelled
    },
    expired: false,
    onCancel(fn) {
      listeners.push(fn)
      return () => {}
    },
    stopNow() {
      cancelled = true
      for (const fn of listeners) fn()
    },
  }

  const stream = transport.stream(
    {
      context: { history: [], question: { id: 'q1', role: 'user', content: '写一篇长文' }, sessionId: 's-stop' },
      switches: { thinking: false, search: false, model: null },
    },
    userCancel,
  )
  for await (const ev of stream) {
    if (ev.type === 'content_block_delta') {
      userCancel.stopNow()
    }
  }
  await stream.notifyStop({ stopReason: 'user_stop', receivedAnswerChars: 5 })
  releaseStream()
  assert.equal(stopNotifications.length, 1, '取消回调与 notifyStop 共用单飞，严格通知服务端一次')
  assert.equal(stopNotifications[0].stopReason, 'user_stop')
  assert.equal(stopNotifications[0].receivedAnswerChars, 5)
})

test('9. 长文档无损 text/plain CAS 上传复用 + 409 cas_miss 自动重传/内联透明自愈', async () => {
  const casCache = createAttachmentCasCache({ maxEntries: 16, ttlMs: 60_000, now: () => 5_000 })
  const docId = `att:${'d'.repeat(64)}`
  const longDocText = '【章节】架构带宽无损压缩设计说明。'.repeat(400)
  const attachments = {
    readParseProgress: async () => ({
      attachmentId: docId,
      cursor: longDocText.length,
      text: longDocText,
      carryHex: '',
      done: true,
    }),
  }

  let casUploads = 0
  const serverCasStore = new Map()
  const buildPayload = createResponsesRoundPayload({
    attachments,
    accountScope: 'acct:doc-cas',
    casCache,
    resolveEndpoint: async () => ({
      id: 'builtin',
      baseUrl: 'https://gateway.example.invalid/v1',
      protocol: 'openai',
      model: 'deepseek-v4.1-flash',
      managed: true,
    }),
    uploadCas: async (input) => {
      casUploads += 1
      assert.equal(input.kind, 'document')
      assert.equal(input.mimeType, 'text/plain')
      serverCasStore.set(input.sha256, new TextDecoder().decode(input.bytes))
      return `cas://sha256/${input.sha256}`
    },
  })

  // 第 1 轮：上传 1 次 text/plain CAS，出站 content 仅 77 字节 cas://sha256/<hex>
  const round1 = await buildPayload({
    context: {
      sessionId: 'sess-doc-cas',
      history: [],
      question: { id: 'u1', role: 'user', content: '总结核心观点', files: [{ id: docId, name: 'spec.md', isImage: false }] },
    },
    switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
  })
  assert.equal(casUploads, 1)
  const turn1Content = round1.full.input[0].content
  assert.match(turn1Content, /^cas:\/\/sha256\/[a-f0-9]{64}$/)
  const uploadedSha = turn1Content.slice('cas://sha256/'.length)
  assert.ok(serverCasStore.get(uploadedSha).includes(longDocText))
  assert.ok(serverCasStore.get(uploadedSha).includes('总结核心观点'))

  // 第 2 轮：历史携带同一份长文档，命中本地 CAS 登记表，0 次重传
  const round2 = await buildPayload({
    context: {
      sessionId: 'sess-doc-cas',
      history: [
        { id: 'u1', role: 'user', content: '总结核心观点', files: [{ id: docId, name: 'spec.md', isImage: false }] },
        { id: 'a1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '已总结' }] },
      ],
      question: { id: 'u2', role: 'user', content: '列出前三条细节' },
    },
    switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
  })
  assert.equal(casUploads, 1, '次轮追问不得重复上传长文档')
  assert.equal(round2.full.input[0].content, turn1Content)

  // 模拟服务端 Redis 重启丢失 CAS -> 返回 409 cas_miss，客户端自动重传/内联自愈并重试成功
  serverCasStore.clear()
  let inferenceCalls = 0
  const recoverableFetch = wrapFetchWithCasMissRecovery(
    async (_url, init) => {
      inferenceCalls += 1
      if (init.body.includes(`cas://sha256/${uploadedSha}`) && !serverCasStore.has(uploadedSha)) {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: { type: 'cas_miss', code: 'cas_miss', missing_sha256: [uploadedSha] } }),
          body: null,
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () => '{"status":"completed"}',
        body: null,
      }
    },
    {
      accountScope: 'acct:doc-cas',
      casCache,
      uploadCas: async (input) => {
        casUploads += 1
        serverCasStore.set(input.sha256, new TextDecoder().decode(input.bytes))
        return `cas://sha256/${input.sha256}`
      },
    },
  )

  const recoveredRes = await recoverableFetch('https://gateway.example.invalid/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(round2.full),
  })
  assert.equal(recoveredRes.status, 200)
  assert.equal(inferenceCalls, 2)
  assert.equal(casUploads, 2, '收到 409 cas_miss 后应自动补传一次并透明重试成功')
})

test('10. 409 need_full_context 携带 X-Jingluo-Full-Context-Permit 同 turn_id 恢复 + 5.5h 冷启动锚点 hydrate', async () => {
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  const key = { accountId: 'acc-1', endpointId: 'https://gw.test/v1', sessionId: 's-1', branchId: 'b-1' }
  const seenRequests = []
  let failIncrementalOnce = true

  const sseResponse = (id, text) =>
    new Response(
      [
        { type: 'response.created', response: { id } },
        { type: 'response.output_text.delta', output_index: 0, delta: text },
        { type: 'response.completed', response: { id, usage: {} } },
      ]
        .map((f) => `data: ${JSON.stringify(f)}\n\n`)
        .join(''),
    )

  const gw = new ResponsesGateway({
    baseUrl: 'https://gw.test/v1',
    sdk,
    stream: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      seenRequests.push({ headers: init.headers, body })
      if (body.previous_response_id && failIncrementalOnce) {
        failIncrementalOnce = false
        return new Response(
          JSON.stringify({ error: { code: 'need_full_context', permit: 'permit-hmac-xyz' } }),
          { status: 409 },
        )
      }
      return sseResponse(`resp-${seenRequests.length}`, `reply-${seenRequests.length}`)
    },
  })

  const u1 = { role: 'user', content: '第一问' }
  const r1 = await gw.sendRound(
    { key, full: { model: 'm1', input: [u1], store: true }, delta: [u1], semantics: { model: 'm1' }, lineage: 'continue', idempotencyKey: 'turn-1' },
    { persisted: true },
  )
  assert.equal(r1.committed, true)

  // 第 2 轮触发 409 need_full_context + permit：重传必须保持同一 Idempotency-Key 并带上 X-Jingluo-Full-Context-Permit
  const u2 = { role: 'user', content: '第二问' }
  const full2 = [u1, { role: 'assistant', content: 'reply-1' }, u2]
  const r2 = await gw.sendRound(
    { key, full: { model: 'm1', input: full2, store: true }, delta: [u2], semantics: { model: 'm1' }, lineage: 'continue', idempotencyKey: 'turn-2' },
    { persisted: true },
  )
  assert.equal(r2.status, 'done')
  assert.equal(seenRequests.length, 3)
  assert.equal(seenRequests[1].headers['Idempotency-Key'], 'turn-2')
  assert.equal(seenRequests[2].headers['Idempotency-Key'], 'turn-2', '携带 permit 恢复时必须保持原 turn_id')
  assert.equal(seenRequests[2].headers['X-Jingluo-Full-Context-Permit'], 'permit-hmac-xyz')
  assert.equal(seenRequests[2].body.previous_response_id, undefined)

  // 模拟 App 重启新建空 SDK 实例，从 SQLite 恢复刚刚持久化的锚点：首轮直接走增量（1 条 delta）
  const savedPoint = sdk.inspect(key)
  assert.ok(savedPoint)
  const coldBootSdk = new ResponsesContinuationSdk({ enabled: true })
  assert.equal(
    coldBootSdk.hydrate(key, savedPoint, { now: savedPoint.committedAt + DEFAULT_CONTINUATION_MAX_AGE_MS + 1_000 }),
    false,
    '超过 5.5h 安全期的锚点必须拒绝恢复',
  )
  assert.equal(coldBootSdk.hydrate(key, savedPoint, { now: savedPoint.committedAt + 60_000 }), true)

  const u3 = { role: 'user', content: '重启后第三问' }
  const full3 = [...nextInputOf({ model: 'm1', input: full2 }, 'reply-3'), u3]
  const preparedAfterRestart = coldBootSdk.prepare({
    key,
    full: { model: 'm1', input: full3, store: true },
    delta: [u3],
    semantics: { model: 'm1' },
    lineage: 'continue',
  })
  assert.equal(preparedAfterRestart.mode, 'incremental')
  assert.equal(preparedAfterRestart.body.previous_response_id, 'resp-3')
  assert.deepEqual(preparedAfterRestart.body.input, [u3])
})

test('11. 持久化续接锚点：冷启动并发 hydrate + save/remove 交错写入不得覆盖既有会话且写盘有序', async () => {
  const now = 1_760_000_000_000
  const makeAnchor = (sid, respId) => ({
    persistIdentity: 'id-1',
    key: { accountId: 'acc-1', endpointId: 'https://gw.test/v1', sessionId: sid, branchId: `b-${sid}` },
    point: {
      responseId: respId,
      semanticsHash: 'sem',
      nextInputHash: 'nxt',
      fullInputLength: 1,
      committedAt: now,
    },
    head: ['q1', 'r1'],
    branch: `b-${sid}`,
    contextVersion: 1,
  })

  let diskValue = JSON.stringify({
    s1: makeAnchor('s1', 'resp-s1'),
    s2: makeAnchor('s2', 'resp-s2'),
  })
  let releaseRead
  let readStarted
  const readEntered = new Promise((resolve) => {
    readStarted = resolve
  })
  let readCalls = 0
  let releaseFirstWrite
  let firstWriteStarted
  const firstWriteEntered = new Promise((resolve) => {
    firstWriteStarted = resolve
  })
  let writeCalls = 0
  const writeHistory = []

  const store = createPersistedContinuationAnchorStore({
    read: async () => {
      readCalls += 1
      readStarted()
      await new Promise((resolve) => {
        releaseRead = resolve
      })
      return diskValue
    },
    write: async (_key, value) => {
      writeCalls += 1
      const callIndex = writeCalls
      if (callIndex === 1) {
        firstWriteStarted()
        await new Promise((resolve) => {
          releaseFirstWrite = resolve
        })
      }
      diskValue = value
      writeHistory.push(Object.keys(JSON.parse(value)).sort())
    },
    now: () => now + 10_000,
  })

  // 冷启动尚未 read 完成时并发 read(s1) + save(s3) + remove(s2)
  const pReadS1 = store.read('s1')
  const pSaveS3 = store.save('s3', makeAnchor('s3', 'resp-s3'))
  const pRemoveS2 = store.remove('s2')

  await readEntered
  assert.equal(readCalls, 1, '并发冷启动只能触发一次单飞底层 read')
  releaseRead()

  assert.equal((await pReadS1)?.point.responseId, 'resp-s1', '首个并发读必须拿到已有锚点')
  await firstWriteEntered
  releaseFirstWrite()
  await Promise.all([pSaveS3, pRemoveS2])

  const parsedFinal = JSON.parse(diskValue)
  assert.deepEqual(Object.keys(parsedFinal).sort(), ['s1', 's3'], 's1 绝不能在并发冷启动中被空 Map 覆盖，s2 必须被准确移除')
  assert.deepEqual(writeHistory.at(-1), ['s1', 's3'])
})
