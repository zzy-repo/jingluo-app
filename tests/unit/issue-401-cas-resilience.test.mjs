// [layer: unit | Issue #401 持久化分区 CAS 索引、双轨鉴权 401 refresh、409 按需补传与准备期自适应超时]
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import zlib from 'node:zlib'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation } from '../helpers/responses-test-bits.mjs'

installTsResolve()
installEndpointsGlobals()

const {
  casPartitionScope,
  computeCasExpiresAt,
  createPersistedAttachmentCasCache,
  readResponsesImage,
  rememberCasSourcePayload,
  wrapFetchWithCasMissRecovery,
} = await loadTsModule('apps/mobile/src/shell/adapters/responsesImages.ts')
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')
const { extractGatewayUpstreamLabels } = await loadTsModule('packages/responses-sdk/src/upstreamErrors.ts')
const { humanizeChatError } = await loadTsModule('apps/mobile/src/presentation/chat/chatErrorText.ts')
const { settleStream, beginCall } = await loadTsModule('src/services/net/call.ts')
const { createResponsesRoundPayload } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesRoundRequest.ts',
)
const { createStatelessResponsesChatTransport } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesTransport.ts',
)
const { computeCasUploadTimeoutMs, createManagedCasUploader, normalizeCasUploadBase } = await loadTsModule(
  'apps/mobile/src/shell/adapters/productionAssembly.ts',
)
const { createNativeNetworkPort } = await loadTsModule(
  'apps/mobile/src/infrastructure/platform/native/netSseNative.ts',
)
const { NetworkError } = await loadTsModule('src/services/net/port.ts')

const makePngBytes = (seedByte, size = 24 * 1024) => {
  const bytes = new Uint8Array(size).fill(seedByte)
  // PNG header + IHDR signature
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0)
  return bytes
}

const sha256Of = (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex')

test('1. 首轮多图 PUT -> 重启恢复持久化 CAS 索引 -> 次轮 0 次 PUT 与 expires_in 安全过期', async () => {
  let now = 1_760_000_000_000
  const kv = new Map()
  const img1 = makePngBytes(0x11, 20 * 1024)
  const img2 = makePngBytes(0x22, 24 * 1024)
  const sha1 = sha256Of(img1)
  const sha2 = sha256Of(img2)
  const files = new Map([
    [`att:${sha1}`, { bytes: img1, mimeType: 'image/png', sha256: sha1, size: img1.length }],
    [`att:${sha2}`, { bytes: img2, mimeType: 'image/png', sha256: sha2, size: img2.length }],
  ])

  const cacheA = createPersistedAttachmentCasCache({
    read: async (k) => kv.get(k) ?? null,
    write: async (k, v) => { kv.set(k, v) },
    now: () => now,
  })
  await cacheA.hydrate()

  const scope = casPartitionScope('user-401', 'https://api.example.test')
  const uploaded = []
  const attachments = {
    readMeta: async (id) => files.get(id),
    readOriginal: async (id) => files.get(id)?.bytes,
  }
  const uploadCas = async (input) => {
    uploaded.push(input.sha256)
    return { casRef: `cas://${input.sha256}`, expiresInSec: 7200 }
  }

  // 第 1 轮上传 2 张图
  const res1 = await readResponsesImage(attachments, { id: `att:${sha1}`, mimeType: 'image/png' }, 10_000_000, {
    accountScope: scope,
    reuseCas: true,
    casCache: cacheA,
    uploadCas,
    now: () => now,
  })
  const res2 = await readResponsesImage(attachments, { id: `att:${sha2}`, mimeType: 'image/png' }, 10_000_000, {
    accountScope: scope,
    reuseCas: true,
    casCache: cacheA,
    uploadCas,
    now: () => now,
  })
  assert.equal(uploaded.length, 2)
  assert.equal(res1.block.image_url, `cas://${sha1}`)
  assert.equal(res2.block.image_url, `cas://${sha2}`)
  await cacheA.flush()

  // 模拟冷启动新建持久缓存实例 B：从同一 store 恢复后次轮追问 0 次 PUT
  let nowB = now + 100 * 60 * 1000 // 100 分钟后，仍在 7200s - 600s = 110 分钟安全期内
  const cacheB = createPersistedAttachmentCasCache({
    read: async (k) => kv.get(k) ?? null,
    write: async (k, v) => { kv.set(k, v) },
    now: () => nowB,
  })
  await cacheB.hydrate()

  const buildPayload = createResponsesRoundPayload({
    attachments,
    accountScope: scope,
    casCache: cacheB,
    now: () => nowB,
    resolveEndpoint: async () => ({
      id: 'builtin',
      baseUrl: 'https://api.example.test/v1',
      protocol: 'openai',
      model: 'deepseek-v4.1-flash',
      managed: true,
      vision: true,
    }),
    uploadCas,
  })

  const round2 = await buildPayload({
    context: {
      sessionId: 'sess-401',
      history: [
        {
          id: 'u1',
          role: 'user',
          content: '对比这两张图',
          files: [
            { id: `att:${sha1}`, name: '1.png', isImage: true, mimeType: 'image/png' },
            { id: `att:${sha2}`, name: '2.png', isImage: true, mimeType: 'image/png' },
          ],
        },
        { id: 'a1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '已对比' }] },
      ],
      question: { id: 'u2', role: 'user', content: '补充第二张细节' },
    },
    switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
  })
  assert.equal(uploaded.length, 2, '重启恢复后的同会话追问必须 0 次重复 PUT')
  assert.equal(round2.full.input[0].content[1].image_url, `cas://${sha1}`)
  assert.equal(round2.full.input[0].content[2].image_url, `cas://${sha2}`)

  // 超过 (7200s - 600s) 安全窗口后必须判定过期并触发重新 PUT
  nowB = now + 111 * 60 * 1000
  await buildPayload({
    context: {
      sessionId: 'sess-401',
      history: [
        {
          id: 'u1',
          role: 'user',
          content: '再看一遍',
          files: [{ id: `att:${sha1}`, name: '1.png', isImage: true, mimeType: 'image/png' }],
        },
      ],
      question: { id: 'u3', role: 'user', content: '继续' },
    },
    switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
  })
  assert.equal(uploaded.length, 3, '超出安全提前量窗口后应触发重新 PUT 刷新服务端 TTL')
})

test('2. CAS 分区键严格按 (account + baseUrl + sha256) 隔离并在切号/清缓存时失效', async () => {
  let now = 1_760_000_000_000
  const kv = new Map()
  const cache = createPersistedAttachmentCasCache({
    read: async (k) => kv.get(k) ?? null,
    write: async (k, v) => { kv.set(k, v) },
    now: () => now,
  })
  await cache.hydrate()

  const sha = 'a'.repeat(64)
  const scopeAcct1Base1 = casPartitionScope('acct-1', 'https://gw-a.test')
  const scopeAcct1Base2 = casPartitionScope('acct-1', 'https://gw-b.test')
  const scopeAcct2Base1 = casPartitionScope('acct-2', 'https://gw-a.test')

  cache.set(scopeAcct1Base1, {
    sha256: sha,
    kind: 'image',
    mimeType: 'image/png',
    size: 20480,
    casRef: `cas://sha256/${sha}`,
    expiresAt: computeCasExpiresAt(now, 7200),
  })

  assert.ok(cache.get(scopeAcct1Base1, sha))
  assert.equal(cache.get(scopeAcct1Base2, sha), undefined, '切换网关 Base URL 后不得误命中')
  assert.equal(cache.get(scopeAcct2Base1, sha), undefined, '切换账号后不得误命中')

  cache.set(scopeAcct2Base1, {
    sha256: sha,
    kind: 'image',
    mimeType: 'image/png',
    size: 20480,
    casRef: `cas://sha256/${sha}`,
    expiresAt: computeCasExpiresAt(now, 7200),
  })
  assert.equal(cache.deleteByAccount('acct-1'), 1)
  assert.equal(cache.get(scopeAcct1Base1, sha), undefined, '清理 acct-1 后不得保留记录')
  assert.ok(cache.get(scopeAcct2Base1, sha), '清理 acct-1 不得影响 acct-2')

  cache.clear()
  await cache.flush()
  assert.equal(cache.size(), 0)
  assert.deepEqual(JSON.parse(kv.get('jingluo.attachments.casIndex.v1')), {})
})

test('3. HTTP 409 cas_miss 仅补传 missing_sha256、更新持久 TTL 并保持 Idempotency-Key 重放', async () => {
  let now = 1_760_000_000_000
  const kv = new Map()
  const cache = createPersistedAttachmentCasCache({
    read: async (k) => kv.get(k) ?? null,
    write: async (k, v) => { kv.set(k, v) },
    now: () => now,
  })
  await cache.hydrate()

  const scope = casPartitionScope('acct-409', 'https://gw.test')
  const img1 = makePngBytes(0x31, 20 * 1024)
  const img2 = makePngBytes(0x32, 22 * 1024)
  const img3 = makePngBytes(0x33, 24 * 1024)
  const s1 = sha256Of(img1)
  const s2 = sha256Of(img2)
  const s3 = sha256Of(img3)
  const disk = new Map([
    [`att:${s1}`, { bytes: img1, mimeType: 'image/png', size: img1.length, sha256: s1 }],
    [`att:${s2}`, { bytes: img2, mimeType: 'image/png', size: img2.length, sha256: s2 }],
    [`att:${s3}`, { bytes: img3, mimeType: 'image/png', size: img3.length, sha256: s3 }],
  ])

  for (const s of [s1, s2, s3]) {
    cache.set(scope, {
      sha256: s,
      kind: 'image',
      mimeType: 'image/png',
      size: disk.get(`att:${s}`).size,
      casRef: `cas://${s}`,
      expiresAt: now + 600_000,
    })
  }

  const reuploaded = []
  const seenRequests = []
  let cas2Present = false
  const recoverableFetch = wrapFetchWithCasMissRecovery(
    async (_url, init) => {
      seenRequests.push({ headers: init.headers, body: init.body })
      if (!cas2Present) {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({
            error: {
              type: 'cas_miss',
              code: 'cas_miss',
              missing_sha256: [s2],
            },
          }),
          body: null,
        }
      }
      return { ok: true, status: 200, text: async () => '{"status":"completed"}', body: null }
    },
    {
      accountScope: scope,
      casCache: cache,
      now: () => now,
      imageReader: {
        readMeta: async (id) => disk.get(id),
        readOriginal: async (id) => disk.get(id)?.bytes,
      },
      uploadCas: async (input) => {
        reuploaded.push(input.sha256)
        if (input.sha256 === s2) cas2Present = true
        return { casRef: `cas://${input.sha256}`, expiresInSec: 3600 }
      },
    },
  )

  const res = await recoverableFetch('https://gw.test/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'turn-401-idem' },
    body: JSON.stringify({
      input: [
        { type: 'input_image', image_url: `cas://${s1}` },
        { type: 'input_image', image_url: `cas://${s2}` },
        { type: 'input_image', image_url: `cas://${s3}` },
      ],
    }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(reuploaded, [s2], '409 cas_miss 只允许补传缺失的 sha256，不能重传全部 3 张图')
  assert.equal(seenRequests.length, 2)
  assert.equal(seenRequests[1].headers['Idempotency-Key'], 'turn-401-idem', '重放请求必须保留同轮次 Idempotency-Key')
  const updatedEntry = cache.get(scope, s2)
  assert.equal(updatedEntry?.expiresAt, computeCasExpiresAt(now, 3600))
})

test('4. CAS 上传鉴权对齐、JWT 401 单飞 refresh 重试、文本 Gzip 与图像跳过压缩', async () => {
  let jwt = 'jwt-expired'
  let refreshCount = 0
  const calls = []
  const origCompressionStream = globalThis.CompressionStream
  delete globalThis.CompressionStream

  try {
    const netPort = createNativeNetworkPort({
      fetch: async (url, init) => {
        calls.push({ url, init })
        const auth = init.headers?.Authorization ?? init.headers?.authorization
        if (auth === 'Bearer jwt-expired') {
          const body = JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'jwt expired' } })
          return {
            status: 401,
            headers: { 'content-type': 'application/json' },
            body: {
              getReader() {
                let done = false
                const bytes = new TextEncoder().encode(body)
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
        const okBytes = new TextEncoder().encode(JSON.stringify({ data: { cas_uri: 'cas://uploaded-ok', expires_in: 7200 } }))
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: {
            getReader() {
              let done = false
              return {
                async read() {
                  if (done) return { done: true }
                  done = true
                  return { done: false, value: okBytes }
                },
                cancel() {},
              }
            },
          },
        }
      },
    })

    const capturedTimeoutRequests = []
    const uploader = createManagedCasUploader({
      fetchJson: async (req, opts) => {
        capturedTimeoutRequests.push(req)
        return await netPort.fetchJson(req, opts)
      },
      readAccessToken: () => jwt,
      refreshOnce: async () => {
        refreshCount += 1
        jwt = 'jwt-fresh'
        return { status: 'ok' }
      },
      now: () => 10_000,
      baseWriteTimeoutMs: 15_000,
      createClientRequestId: () => 'cid-test',
    })

    // A) 走 JWT 且首次 401 -> 触发一次 refresh -> 用新 JWT 重试 PUT 成功；图片跳过 Gzip 且写入自适应放宽的超时
    const imgBytes = makePngBytes(0x44, 480 * 1024)
    const imgRes = await uploader.upload('https://gw.test', {
      sha256: 'b'.repeat(64),
      mimeType: 'image/png',
      size: imgBytes.byteLength,
      bytes: imgBytes,
      kind: 'image',
    })
    assert.deepEqual(imgRes, { casRef: 'cas://uploaded-ok', expiresInSec: 7200 })
    assert.equal(refreshCount, 1)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].init.headers['Content-Encoding'], undefined, '图片二进制 PUT 不应执行二次无收益 Gzip')
    assert.equal(calls[1].init.headers.Authorization, 'Bearer jwt-fresh')
    assert.ok(
      capturedTimeoutRequests[0].timeoutMs >= computeCasUploadTimeoutMs(imgBytes.byteLength, 15_000) &&
        capturedTimeoutRequests[0].timeoutMs >= 45_000,
      '大图 CAS PUT 超时必须随字节自适应放宽，不得停留在 15s 死阈值',
    )

    // B) 托管 API Key 优先使用且文本附件开启 Content-Encoding: gzip
    const docTextBytes = new TextEncoder().encode('文本类附件压缩传输校验。'.repeat(400))
    const docRes = await uploader.upload(
      'https://gw.test',
      {
        sha256: 'c'.repeat(64),
        mimeType: 'text/plain',
        size: docTextBytes.byteLength,
        bytes: docTextBytes,
        kind: 'document',
      },
      { auth: { apiKey: 'sk-managed-key', authHeader: 'bearer' } },
    )
    assert.equal(docRes?.casRef, 'cas://uploaded-ok')
    assert.equal(refreshCount, 1, '优先使用托管 API Key 时不得触发 JWT refresh')
    assert.equal(calls[2].init.headers.Authorization, 'Bearer sk-managed-key')
    assert.equal(calls[2].init.headers['Content-Encoding'], 'gzip')
    assert.ok(calls[2].init.body instanceof Uint8Array)
    assert.equal(Buffer.compare(zlib.gunzipSync(calls[2].init.body), Buffer.from(docTextBytes)), 0)
  } finally {
    globalThis.CompressionStream = origCompressionStream
  }
})

test('5. 准备阶段区分「本地序列化超时」与「附件上传超时」，进度推进可延长上传窗口', async () => {
  const createFakeTimers = () => {
    let current = 1_000
    let seq = 0
    const active = new Map()
    return {
      api: {
        now: () => current,
        setTimeout: (fn, ms) => {
          const id = ++seq
          active.set(id, { at: current + ms, fn })
          return id
        },
        clearTimeout: (id) => {
          active.delete(id)
        },
      },
      advance: async (deltaMs) => {
        const target = current + deltaMs
        for (;;) {
          let nextEntry = null
          for (const [id, entry] of active.entries()) {
            if (entry.at <= target && (nextEntry === null || entry.at < nextEntry.at)) {
              nextEntry = { id, ...entry }
            }
          }
          if (nextEntry === null) break
          current = nextEntry.at
          active.delete(nextEntry.id)
          nextEntry.fn()
          await Promise.resolve()
        }
        current = target
      },
    }
  }

  // Case A: 进入 attachment_upload 并按分片进度推进，总耗时超过 base prepareTimeoutMs(30s) 与单步(45s) 仍顺利放行
  const timersA = createFakeTimers()
  let finishUploadResolve
  const uploadHold = new Promise((resolve) => { finishUploadResolve = resolve })
  let step1Resolve
  const step1Entered = new Promise((resolve) => { step1Resolve = resolve })
  const progressTransport = createStatelessResponsesChatTransport({
    prepareTimeoutMs: 30_000,
    attachmentUploadStepTimeoutMs: 45_000,
    attachmentUploadMaxTimeoutMs: 150_000,
    prepareTimers: timersA.api,
    prepare: async (_req, _sig, controls) => {
      controls?.onStage('attachment_upload', { pendingBytes: 1_500_000 })
      step1Resolve(controls)
      await uploadHold
      return {
        request: { model: 'deepseek-v4.1-flash', input: [] },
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
  const okEvents = []
  const streamTask = (async () => {
    for await (const ev of progressTransport.stream(
      { context: { history: [], question: { id: 'q1', role: 'user', content: 'hi' }, sessionId: 's1' }, switches: { thinking: false, search: false, model: null } },
      cancellation(),
    )) {
      okEvents.push(ev.type)
    }
  })()
  const controlsA = await step1Entered
  await timersA.advance(35_000) // > base 30s
  controlsA?.onProgress({ uploadedBytes: 500_000 })
  await timersA.advance(35_000) // total 70s > step 45s，因为进度推进未超时
  finishUploadResolve()
  await streamTask
  assert.deepEqual(okEvents, ['message_start', 'content_block_delta', 'message_stop'])

  // Case B: 本地序列化卡死 -> code = prepare_serialization_timeout
  const timersB = createFakeTimers()
  const diagnosticB = []
  const serTransport = createStatelessResponsesChatTransport({
    prepareTimeoutMs: 30_000,
    prepareTimers: timersB.api,
    diagnostic: (event, detail) => diagnosticB.push({ event, detail }),
    prepare: () => new Promise(() => {}),
  })
  const serPromise = assert.rejects(
    async () => {
      for await (const _ev of serTransport.stream(
        { context: { history: [], question: { id: 'q2', role: 'user', content: 'hi' }, sessionId: 's1' }, switches: { thinking: false, search: false, model: null } },
        cancellation(),
      )) {
        // noop
      }
    },
    (err) => err?.kind === 'timeout' && err?.code === 'prepare_serialization_timeout',
  )
  await Promise.resolve()
  await timersB.advance(30_000)
  await serPromise
  assert.equal(diagnosticB.at(-1)?.detail?.errorCode, 'prepare_serialization_timeout')

  // Case C: 附件上传卡死（即使中途推进过一次，后续再卡住超过步长后） -> code = prepare_attachment_upload_timeout
  const timersC = createFakeTimers()
  const diagnosticC = []
  let enteredUploadC
  const enteredUploadPromiseC = new Promise((resolve) => { enteredUploadC = resolve })
  const uploadHangTransport = createStatelessResponsesChatTransport({
    prepareTimeoutMs: 30_000,
    attachmentUploadStepTimeoutMs: 45_000,
    attachmentUploadMaxTimeoutMs: 150_000,
    prepareTimers: timersC.api,
    diagnostic: (event, detail) => diagnosticC.push({ event, detail }),
    prepare: async (_req, _sig, controls) => {
      controls?.onStage('attachment_upload', { pendingBytes: 500_000 })
      enteredUploadC(controls)
      return await new Promise(() => {})
    },
  })
  const hangPromise = assert.rejects(
    async () => {
      for await (const _ev of uploadHangTransport.stream(
        { context: { history: [], question: { id: 'q3', role: 'user', content: 'hi' }, sessionId: 's1' }, switches: { thinking: false, search: false, model: null } },
        cancellation(),
      )) {
        // noop
      }
    },
    (err) => err?.kind === 'timeout' && err?.code === 'prepare_attachment_upload_timeout',
  )
  const controlsC = await enteredUploadPromiseC
  await timersC.advance(35_000)
  controlsC?.onProgress({ uploadedBytes: 250_000 })
  await timersC.advance(45_000)
  await hangPromise
  assert.equal(diagnosticC.at(-1)?.detail?.errorCode, 'prepare_attachment_upload_timeout')
})

test('6. Issue #403 回归：preuploadResponsesImageCas 与 prepare() 均去除 /v1 后缀，分片键与 PUT 路径严格一致', async () => {
  const { readFile } = await import('node:fs/promises')
  const path = await import('node:path')
  const assemblySrc = await readFile(
    path.resolve(process.cwd(), 'apps/mobile/src/shell/adapters/productionAssembly.ts'),
    'utf8',
  )

  const variants = [
    'https://example.com',
    'https://example.com/',
    'https://example.com/v1',
    'https://example.com/v1/',
    '  https://example.com/v1///  ',
  ]
  const normalizedBases = variants.map((v) => normalizeCasUploadBase(v))
  assert.deepEqual(normalizedBases, variants.map(() => 'https://example.com'))
  assert.equal(normalizeCasUploadBase('https://example.com/sub/v1/'), 'https://example.com/sub')

  const scopes = normalizedBases.map((base) => casPartitionScope('acct-403', base))
  assert.equal(new Set(scopes).size, 1, '带或不带 /v1 后缀必须生成相同的 casPartitionScope')

  // 确认 productionAssembly.ts 两处装配调用点均已收敛到 normalizeCasUploadBase，避免再次分裂
  const normalizeCalls = assemblySrc.match(/const casUploadBase = normalizeCasUploadBase\(/g) ?? []
  assert.equal(normalizeCalls.length, 3, 'preuploadResponsesImageCas、prepare 与 createManagedCasUploader 均须统一调用 normalizeCasUploadBase')

  // 验证 createManagedCasUploader 收到带 /v1/ 的地址时，PUT 请求仍落在 /api/v1/attachments/cas/... 且不会错拼成 /v1/api/v1/...
  const requestedUrls = []
  const uploader = createManagedCasUploader({
    fetchJson: async (req) => {
      requestedUrls.push(req.url)
      return { status: 200, data: { cas_uri: 'cas://ok-403', expires_in: 3600 } }
    },
    readAccessToken: () => 'jwt-403',
    refreshOnce: async () => ({ status: 'ok' }),
    now: () => 50_000,
    createClientRequestId: () => 'cid-403',
  })
  const sha = 'd'.repeat(64)
  const imgBytes = makePngBytes(0x55, 20 * 1024)
  const res = await uploader.upload('https://example.com/v1/', {
    sha256: sha,
    mimeType: 'image/png',
    size: imgBytes.byteLength,
    bytes: imgBytes,
    kind: 'image',
  })
  assert.equal(res?.casRef, 'cas://ok-403')
  assert.deepEqual(requestedUrls, [`https://example.com/api/v1/attachments/cas/${sha}`])
})

test('7. Issue #406 回归：Android expo/fetch 非 2xx 优先走 response.text() 完整读取 409 cas_miss 并触发重传与自愈', async () => {
  const scope = casPartitionScope('acct-406', 'https://gw406.test')
  const img = makePngBytes(0x66, 20 * 1024)
  const sha = sha256Of(img)
  rememberCasSourcePayload(scope, { sha256: sha, mimeType: 'image/png', kind: 'image', bytes: img })

  let postAttempts = 0
  let reuploadCalls = 0
  const diagnostics = []
  const casMissBody = JSON.stringify({ error: { code: 'cas_miss', missing_sha256: [sha] } })
  const netPort = createNativeNetworkPort({
    fetch: async () => {
      postAttempts += 1
      if (postAttempts === 1) {
        // 模拟 Android expo/fetch：409 时 ReadableStream 读不到数据，但原生 response.text() 完整返回 cas_miss JSON
        const brokenStream = {
          getReader() {
            return {
              read: async () => ({ done: false, value: undefined }),
              cancel: async () => {},
            }
          },
        }
        return {
          status: 409,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: brokenStream,
          text: async () => casMissBody,
        }
      }
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed"}\n\n'))
            controller.close()
          },
        }),
      }
    },
  })

  const rawFetch = createResponsesFetch({
    network: netPort,
    readAuthorization: () => 'sk-406',
  })
  const recoverableFetch = wrapFetchWithCasMissRecovery(rawFetch, {
    accountScope: scope,
    uploadCas: async (input) => {
      reuploadCalls += 1
      assert.equal(input.sha256, sha)
      return { casRef: `cas://sha256/${sha}`, expiresInSec: 3600 }
    },
    onRecoveryDiagnostic: (detail) => diagnostics.push(detail),
  })

  const res = await recoverableFetch('https://gw406.test/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: `cas://sha256/${sha}` }] }] }),
  })
  assert.equal(res.status, 200)
  assert.equal(postAttempts, 2, '拿到 409 cas_miss 正文后必须自动触发第 2 次 POST /v1/responses')
  assert.equal(reuploadCalls, 1, '命中 cas_miss 后必须先重传缺失附件')
  assert.deepEqual(diagnostics, [{ status: 409, bodyLen: casMissBody.length, missingCount: 1, sourceFound: true, outcome: 'reupload_ok' }])

  // 加固 call.ts readPreview 对 ArrayBuffer 块与 undefined 块的读取
  const guard = beginCall({ url: 'https://gw406.test/v1/responses', method: 'POST' })
  const abBody = new ReadableStream({
    start(controller) {
      controller.enqueue(undefined)
      controller.enqueue(new TextEncoder().encode('{"error":{"code":"cas_miss"}}').buffer)
      controller.close()
    },
  })
  await assert.rejects(
    () => settleStream(guard, { status: 409, headers: {}, body: abBody }),
    (err) => err instanceof NetworkError && err.kind === 'http-status' && err.bodyText.includes('cas_miss'),
  )

  // 未恢复 cas_miss 的 upstreamCode 识别与人性化提示文案
  const labels = extractGatewayUpstreamLabels(409, JSON.stringify({ error: { code: 'cas_miss', message: 'missing ref' } }))
  assert.equal(labels.upstreamCode, 'cas_miss')
  const humanized = humanizeChatError({ kind: 'http', status: 409, upstreamCode: 'cas_miss', message: 'HTTP 409' })
  assert.match(humanized.description, /附件缓存已失效/)
  assert.doesNotMatch(humanized.description, /不接受该请求/)
})
