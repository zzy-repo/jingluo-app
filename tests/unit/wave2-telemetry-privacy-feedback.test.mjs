// [layer: unit | 依赖: 无（内存桩与 fflate） | 耗时: <3s]
//
// Wave 2 对照测试 3：遥测隐私零泄漏脱敏、采样与高优淘汰保护、离线切后台批量上报与两步反馈失败关闭。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wave2-telemetry-privacy-feedback.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gunzipSync } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const collector = await loadTsModule('src/services/diagnostics/collector.ts')
const shellLogging = await loadTsModule('apps/mobile/src/shell/logging.ts')
const feedbackDraftVm = await loadTsModule('apps/mobile/src/presentation/settings/feedbackDraftViewModel.ts')
const feedbackDeps = await loadTsModule('apps/mobile/src/shell/adapters/feedbackDeps.ts')

test('scrubTelemetryPayload 彻底脱敏所有密钥、卡密、正文与敏感 PII，仅放行白名单错误码', () => {
  const dirty = {
    password: 'MySecretPassword!',
    token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    secret: 'top-secret',
    apiKey: 'sk-live-secret-123456789',
    authorization: 'Bearer jwt-token-xyz',
    card: 'JL-ABCD-1234-5678',
    code: '654321',
    content: '用户私密聊天内容',
    prompt: '我的提示词正文',
    text: '一段聊天回答正文',
    androidId: '9774d56d682e549c',
    note: '报错详情 Bearer secret-abc sk-abc123def456 联系 alice@example.com',
    errorCode: 'stream_empty',
    statusCode: 502,
    upstreamCode: 'upstream_timeout',
  }

  const scrubbed = collector.scrubTelemetryPayload(dirty)
  for (const sensitiveKey of [
    'password', 'token', 'secret', 'apiKey', 'authorization',
    'card', 'code', 'content', 'prompt', 'text', 'androidId',
  ]) {
    assert.equal(scrubbed[sensitiveKey], '[REDACTED]', `${sensitiveKey} 必须被脱敏`)
  }
  assert.equal(scrubbed.note.includes('secret-abc'), false)
  assert.equal(scrubbed.note.includes('sk-abc123def456'), false)
  assert.equal(scrubbed.note.includes('alice@example.com'), false)
  // 白名单枚举码原样保留
  assert.equal(scrubbed.errorCode, 'stream_empty')
  assert.equal(scrubbed.statusCode, 502)
  assert.equal(scrubbed.upstreamCode, 'upstream_timeout')
})

test('遥测队列采样、200 条满载高优不淘汰与 fflate Gzip 批量上报', async () => {
  collector.resetTelemetryForTest()
  let randValue = 0.5
  const sentBatches = []
  let seqNow = 10_000
  collector.configureTelemetry({
    endpointUrl: 'https://api.nekoai.com.cn/api/v1/telemetry/batch',
    random: () => randValue,
    now: () => ++seqNow,
    transport: async (req) => {
      sentBatches.push(req)
      return { ok: true, status: 202 }
    },
  })

  // 普通指标受 10% 采样约束：0.5 被跳过，0.05 入队
  assert.equal(collector.enqueueTelemetry('perf.tick', { durationMs: 12 }), null)
  randValue = 0.05
  assert.notEqual(collector.enqueueTelemetry('perf.tick', { durationMs: 12 }), null)

  // 异常与计费事件 100% 入队（即使 random=0.99）
  randValue = 0.99
  const criticalEvt = collector.enqueueTelemetry('billing.delivery.failed', {
    billingRoundId: 'r-critical',
    errorCode: 'stream_empty',
  }, { level: 'error', forceCritical: true })
  assert.equal(criticalEvt?.priority, 'critical')

  // 塞满 205 条普通事件时，总队列不超过 200 且高优计费异常必须仍在队列中
  collector.configureTelemetry({
    endpointUrl: null,
    transport: null,
    random: () => 0.01,
    now: () => ++seqNow,
  })
  for (let i = 0; i < 205; i += 1) {
    collector.enqueueTelemetry('perf.normal', { idx: i })
  }
  const q = collector.getTelemetryQueue()
  assert.equal(q.length, collector.TELEMETRY_QUEUE_MAX)
  assert.ok(q.some((e) => e.event === 'billing.delivery.failed' && e.payload.billingRoundId === 'r-critical'))

  // 开启 transport 触发 gzip 批量上报并验证可解压还原
  sentBatches.length = 0
  collector.configureTelemetry({
    endpointUrl: 'https://api.nekoai.com.cn/api/v1/telemetry/batch',
    random: () => 0.01,
    now: () => ++seqNow,
    transport: async (req) => {
      sentBatches.push(req)
      return { ok: true, status: 202 }
    },
  })
  const flushRes = await collector.flushTelemetryBatch('background_suspend')
  assert.equal(flushRes.ok, true)
  assert.equal(sentBatches.length, 1)
  assert.equal(sentBatches[0].headers['Content-Encoding'], 'gzip')
  const parsedBatch = JSON.parse(new TextDecoder().decode(gunzipSync(sentBatches[0].compressedBody)))
  assert.equal(parsedBatch.reason, 'background_suspend')
  assert.ok(Array.isArray(parsedBatch.events) && parsedBatch.events.length > 0)
  collector.resetTelemetryForTest()
})

test('createFeedbackDiagnosticPreview 与 submitFeedbackToGateway 脱敏及失败关闭', async () => {
  collector.resetTelemetryForTest()
  await collector.clearLogs()
  collector.record('error', 'error', 'chat failed Authorization: Bearer secret-xyz sk-testkey1234', {
    requestId: 'req-feed-1',
    password: 'hidden',
  })

  const preview = collector.createFeedbackDiagnosticPreview({
    requestId: 'req-feed-1',
    errorTier: 'upstream_5xx',
    errorCode: 'http_502',
  })
  assert.equal(preview.requestId, 'req-feed-1')
  assert.equal(preview.errorTier, 'upstream_5xx')
  assert.equal(preview.summaryText.includes('secret-xyz'), false)
  assert.equal(preview.summaryText.includes('sk-testkey1234'), false)

  // 未配端口时必须失败关闭，绝不返回假成功
  const missingEndpoint = await collector.submitFeedbackToGateway(preview, '补充说明', { endpointUrl: '' })
  assert.equal(missingEndpoint.ok, false)

  // 正常提交应脱敏 note 并携带 X-Client-Request-Id / X-Jingluo-Feature
  let capturedBody = null
  let capturedHeaders = null
  const okRes = await collector.submitFeedbackToGateway(preview, '输入密码时带着 sk-usersecret999 报错', {
    endpointUrl: 'https://api.nekoai.com.cn/api/v1/feedback',
    fetchImpl: async (_url, init) => {
      capturedHeaders = init.headers
      capturedBody = JSON.parse(init.body)
      return new Response(JSON.stringify({ id: 'fb-ticket-42' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.id, 'fb-ticket-42')
  assert.ok(capturedHeaders['X-Client-Request-Id'])
  assert.equal(capturedHeaders['X-Jingluo-Feature'], 'telemetry')
  assert.equal(capturedBody.feedback.description.includes('sk-usersecret999'), false)

  // 附言限 500 字 + FeedbackPanelPortBridge 未装配提交能力时必须失败关闭
  assert.equal(feedbackDraftVm.clampFeedbackNote('a'.repeat(600)).length, feedbackDraftVm.MAX_FEEDBACK_NOTE_CHARS)
  const bridge = feedbackDeps.adaptFeedbackContainerForPanel({
    feedbackPreview: async () => ({
      lines: ['line1'],
      text: 'line1',
      diagnosticsCount: 1,
      availableCapabilities: [],
      missingCapabilities: [],
      requestId: null,
      errorTier: null,
      preview: { schemaVersion: 1, generatedAt: 1000, summaryText: 'line1', app: {}, device: {}, requestId: null, clientRequestId: null, serverRequestId: null, errorTier: null, errorCode: null, category: 'bug', breadcrumbs: [] },
    }),
  })
  const draft = { description: 'hello', category: 'bug', contact: '', allowUserContent: false, updatedAt: 1000 }
  const previewObj = await bridge.preview(draft)
  const refused = await bridge.submit(draft, previewObj)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'transport-failed')
  collector.resetTelemetryForTest()
})

test('移动端 shell/logging 离线环形缓冲落盘与切后台批量脱敏上报', async () => {
  await shellLogging.clearOfflineTelemetry()
  let persistedJson = '[]'
  const flushedBatches = []
  shellLogging.bindTelemetryPersistence({
    async read() { return persistedJson },
    async write(serialized) { persistedJson = serialized },
  })
  shellLogging.bindTelemetryBatchReporter(async (entries, reason) => {
    flushedBatches.push({ entries, reason })
  })

  shellLogging.record('error', 'error', 'boot.failed token=abc123', {
    flow: 'app',
    stage: 'boot',
    apiKey: 'sk-never-leak',
  })
  // 等异步持久化 microtask
  await Promise.resolve()
  assert.ok(shellLogging.getOfflineTelemetryEntries().length >= 1)
  assert.equal(persistedJson.includes('sk-never-leak'), false)

  const out = await shellLogging.flushOfflineTelemetry({ reason: 'background_suspend' })
  assert.equal(out.persisted, true)
  assert.equal(out.reported, true)
  assert.ok(out.count >= 1)
  assert.equal(flushedBatches.length, 1)
  assert.equal(flushedBatches[0].reason, 'background_suspend')
  await shellLogging.clearOfflineTelemetry()
  shellLogging.bindTelemetryPersistence(null)
  shellLogging.bindTelemetryBatchReporter(null)
})

test('移动端帮助与反馈 createMobileFeedbackContainerPorts 直连 POST /api/v1/feedback：双契约字段齐备、<180KiB 裁剪、嵌套回执兼容与零泄漏', async () => {
  const requests = []
  let nextResponseData = { code: 0, data: { id: 'fb-repo-8801' } }

  const containerPorts = feedbackDeps.createMobileFeedbackContainerPorts({
    network: {
      fetchJson: async (req) => {
        requests.push(req)
        return { status: 200, headers: {}, data: nextResponseData }
      },
      openSse: () => {
        throw new Error('unused')
      },
    },
    baseUrl: 'https://test.nekoai.com.cn:18442/api/v1/feedback',
    readAccessToken: () => 'jwt-access-token-123',
    generateClientRequestId: () => 'req-fb-fixed-01',
    capabilities: { chat: 'available' },
    versionCode: 55,
    collectBaseSnapshot: () => ({
      app: { version: '2.0.3', platform: 'android' },
      logs: Array.from({ length: 120 }, (_, idx) => ({
        t: 1000 + idx,
        level: idx === 119 ? 'error' : 'info',
        msg: `entry-${idx} ${'诊断日志内容'.repeat(240)}`,
      })),
    }),
    now: () => 1_765_500_000_000,
  })

  // 1) 用户未填文字直接一键提交问题反馈：URL 不重复拼路径、content 自动给合法非空标题、log 与总包 < 180 KiB、解析 data.id 回执
  const draftEmpty = {
    description: '',
    category: 'bug',
    contact: '',
    allowUserContent: false,
    updatedAt: 1_765_500_000_000,
  }
  const preview1 = await containerPorts.feedbackReport.preview(draftEmpty)
  const submit1 = await containerPorts.feedbackReport.submit(draftEmpty, preview1)
  assert.deepEqual(submit1, { ok: true, id: 'fb-repo-8801' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://test.nekoai.com.cn:18442/api/v1/feedback')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers['X-Client-Request-Id'], 'req-fb-fixed-01')
  assert.equal(requests[0].headers.Authorization, 'Bearer jwt-access-token-123')
  assert.ok(Buffer.byteLength(requests[0].body, 'utf8') <= 48 * 1024, 'POST 请求体必须控制在 48 KiB 以内')

  const body1 = JSON.parse(requests[0].body)
  assert.equal(body1.type, 'bug')
  assert.equal(body1.category, 'bug')
  assert.equal(body1.version, '2.0.3')
  assert.equal(body1.content, '[diagnostics:bug] v2.0.3')
  assert.equal(typeof body1.log, 'string')
  assert.ok(body1.log.includes('entry-119'), '裁剪超长日志时必须保留最新的尾部错误记录')
  assert.equal(body1.diagnostics.logs, undefined, '结构化 diagnostics 不得重复嵌套全量 logs 数组')
  assert.equal(body1.diagnostics.logsCount, 120)
  assert.equal(body1.diagnostics.buildNumber, '55')
  assert.equal(body1.diagnostics.versionCode, undefined, '不得再输出易被网关脱敏成 [GW_REDACTED] 的 versionCode 键')
  assert.equal(body1.diagnostics.capabilityStatus, 'all-available')
  assert.equal(body1.diagnostics.capabilities, undefined)

  // 2) 用户切换「功能建议」并填写说明：自动脱敏说明中的密钥并原样送达 content 与 userContent
  nextResponseData = { id: 'fb-repo-8802' }
  const draftFeature = {
    description: '希望能支持分组折叠，测试 token sk-live-secret999888777666555',
    category: 'feature',
    contact: '',
    allowUserContent: true,
    updatedAt: 1_765_500_000_100,
  }
  const preview2 = await containerPorts.feedbackReport.preview(draftFeature)
  const submit2 = await containerPorts.feedbackReport.submit(draftFeature, preview2)
  assert.deepEqual(submit2, { ok: true, id: 'fb-repo-8802' })
  const body2 = JSON.parse(requests[1].body)
  assert.equal(body2.type, 'feature')
  assert.equal(body2.content.includes('sk-live-secret999888777666555'), false, '提交正文不得泄漏原始 sk- 密钥')
  assert.ok(body2.content.includes('希望能支持分组折叠'))

  // 3) 对话内单条回复诊断包通过 extraDiagnostics 直连 POST /api/v1/feedback：自动生成 model-feedback 标题、保留 usageSummary 与 .txt 诊断正文且零泄漏
  const { buildModelFeedbackDiagnosticPack } = await loadTsModule('apps/mobile/src/presentation/chat/modelFeedbackTxt.ts')
  const pack = buildModelFeedbackDiagnosticPack({
    exportedAt: '2026-12-13 16:35:00',
    fileStamp: '20261213-163500',
    appVersion: '2.0.3',
    appVersionCode: 56,
    platform: 'android',
    connectivity: 'online',
    channel: 'builtin',
    managedBilling: true,
    message: {
      id: 'reply-901',
      role: 'assistant',
      createdAt: 1797150900000,
      model: 'deepseek-reasoner',
      thinking: true,
      search: false,
      prefix: false,
      status: 'error',
      usage: {
        input_tokens: 320,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 120,
        output_tokens: 18,
      },
      blocks: [
        { type: 'thinking', thinking: '绝密思考内容不应出现', startedAt: 100, endedAt: 1300 },
        { type: 'text', text: '绝密回答正文不应出现' },
      ],
      error: {
        kind: 'http',
        status: 502,
        code: 'stream_interrupted',
        message: 'upstream reset via sk-live-secret1234567890abcdef',
      },
    },
    roundMeta: {
      messageId: 'reply-901',
      clientRequestId: 'creq-901',
      requestId: 'req-901',
      billingRoundId: 'br-901',
      attempt: 1,
      channel: 'builtin',
      managedBilling: true,
      model: 'deepseek-reasoner',
      ttftMs: 420,
      durationMs: 3100,
    },
    recentEvents: [],
    redactText: (text) => text,
  })
  nextResponseData = { data: { id: 'fb_20261213_chat01' } }
  const chatDraftEmpty = {
    description: '',
    category: 'bug',
    contact: '',
    allowUserContent: false,
    updatedAt: 1_765_500_000_200,
  }
  const preview3 = await containerPorts.feedbackReport.preview(chatDraftEmpty, {
    extraDiagnostics: { modelFeedback: pack.structured },
  })
  const submit3 = await containerPorts.feedbackReport.submit(chatDraftEmpty, preview3)
  assert.deepEqual(submit3, { ok: true, id: 'fb_20261213_chat01' })
  const body3 = JSON.parse(requests[2].body)
  assert.match(body3.content, /^\[model-feedback\] v2\.0\.3 \| model=deepseek-reasoner \| status=error/)
  assert.equal(body3.diagnostics.modelFeedback.requestId, 'req-901')
  assert.equal(body3.diagnostics.modelFeedback.usageSummary, 'in=320 out=18 cache_read=120 cache_write=0')
  assert.match(body3.diagnostics.modelFeedback.diagnosticReportTxt, /message_id: reply-901/)
  assert.match(body3.log, /jingluo-diag-20261213-163500\.txt/)
  assert.equal(requests[2].body.includes('绝密思考内容不应出现'), false)
  assert.equal(requests[2].body.includes('绝密回答正文不应出现'), false)
  assert.equal(requests[2].body.includes('sk-live-secret1234567890abcdef'), false)
})

test('反馈载荷瘦身：过滤 info 噪音、折叠同分钟重复事件、规避 [GW_REDACTED] 键名并仅列出异常能力', async () => {
  const { recentBugDiagnostics, RECENT_DIAGNOSTIC_LOG_LIMIT } = await loadTsModule(
    'apps/mobile/src/shell/recentBugDiagnostics.ts',
  )
  const { startupFeedbackDiagnostics } = await loadTsModule(
    'apps/mobile/src/shell/startupFeedbackDiagnostics.ts',
  )

  assert.equal(RECENT_DIAGNOSTIC_LOG_LIMIT, 12)
  const diagStore = new Map()
  await startupFeedbackDiagnostics.attach({
    get: async (k) => diagStore.get(k) ?? null,
    set: async (k, v) => {
      diagStore.set(k, v)
    },
    remove: async (k) => {
      diagStore.delete(k)
    },
  })
  await startupFeedbackDiagnostics.record({
    outcome: 'blocked',
    stage: 'assemble',
    subStage: 'isolated-merge',
    failureCode: 'isolated-merge-failed',
    retry: false,
    isolated: false,
    buildVersion: '2.0.3',
    buildNumber: '56',
  })
  await startupFeedbackDiagnostics.record({
    outcome: 'blocked',
    stage: 'assemble',
    subStage: 'isolated-merge',
    failureCode: 'isolated-merge-failed',
    retry: true,
    isolated: false,
    buildVersion: '2.0.3',
    buildNumber: '56',
  })
  recentBugDiagnostics.record('chatAssemblyUnavailable')

  const tBase = Date.now()
  shellLogging.record('chat_first_token', 'info', 'chat first token observed')
  shellLogging.record('nav', 'info', 'action:chat_send:send-message')
  shellLogging.record('state_snapshot', 'info', 'chat.round.settled')
  shellLogging.record('error', 'error', 'app.boot.outcome')
  shellLogging.record('error', 'error', 'app.boot.unavailable:isolated-merge-failed')
  shellLogging.record('error', 'error', 'app.boot.unavailable:isolated-merge-failed')

  const events = recentBugDiagnostics.recentSanitizedEvents()
  assert.ok(events.length <= 12)
  assert.equal(events.some((e) => e.kind === 'chat_first_token' || e.kind === 'nav'), false, '低价值 info 流水应被过滤')
  assert.equal(events.some((e) => e.message === 'chatAssemblyUnavailable'), false, '已有具体 startup 故障码时剔除次生回声')
  assert.equal(events.some((e) => e.message === 'app.boot.outcome'), false, '剔除空壳重复 app.boot.outcome')
  assert.equal(events.some((e) => 'code' in e && e.code !== undefined), false, '不输出易被网关抹成 [GW_REDACTED] 的 code 字段')
  assert.ok(
    events.some((e) => e.source === 'startup' && e.message.includes('assemble:isolated-merge-failed sub=isolated-merge (x2)')),
    '同分钟重复 startup 事件应折叠计数',
  )
  assert.ok(
    events.some((e) => e.source === 'telemetry' && e.message.includes('app.boot.unavailable:isolated-merge-failed (x2)')),
    '同分钟重复 error 遥测应折叠计数',
  )

  const body = feedbackDeps.buildFeedbackPostBody({
    schemaVersion: 1,
    category: 'bug',
    diagnostics: {
      app: { version: '2.0.3', versionCode: 56, platform: 'android' },
      appVersion: '2.0.3',
      platform: 'android',
      device: {
        model: 'DNP-AN00',
        androidVersion: '37',
        webviewVersion: 'unknown',
        system: { appVersionName: '2.0.3', appVersionCode: 56, androidSdk: 37, brand: 'HONOR', manufacturer: 'HONOR' },
      },
      capabilities: {
        speech: 'available',
        'sqlite-main-store': 'unavailable',
        'secure-credentials': 'unavailable',
      },
      lastFailure: null,
      recentEvents: [],
    },
    userContent: { description: '测试精简', contact: '' },
    draftFingerprint: 'fp-1',
    submittedAt: tBase,
  })
  assert.equal(body.diagnostics.appVersion, undefined)
  assert.equal(body.diagnostics.platform, undefined)
  assert.equal(body.diagnostics.app.buildNumber, '56')
  assert.equal(body.diagnostics.app.versionCode, undefined)
  assert.equal(body.diagnostics.device.webviewVersion, undefined)
  assert.equal(body.diagnostics.device.androidVersion, undefined)
  assert.equal(body.diagnostics.device.system.manufacturer, undefined)
  assert.equal(body.diagnostics.device.system.appVersionName, undefined)
  assert.deepEqual(body.diagnostics.degradedCapabilities, ['sqlite-main-store:unavailable', 'secure-storage:unavailable'])
  assert.equal(body.diagnostics.capabilities, undefined)
  assert.equal(body.diagnostics.lastFailure, undefined)
  assert.equal(body.diagnostics.recentEvents, undefined)
})
