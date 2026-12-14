import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const metaMod = await loadTsModule('apps/mobile/src/presentation/chat/roundDiagnosticMeta.ts')
const txtMod = await loadTsModule('apps/mobile/src/presentation/chat/modelFeedbackTxt.ts')
const copyMod = await loadTsModule('apps/mobile/src/presentation/chat/compactionCopy.ts')
const i18nMod = await loadTsModule('src/i18n/fragments/wave2-unify.ts')
const guardsMod = await loadTsModule('packages/ui-native/src/guards.ts')
const testIdsMod = await loadTsModule('packages/ui-native/src/testIDs.ts')

const { createRoundDiagnosticRegistry } = metaMod
const { buildModelFeedbackDiagnosticPack } = txtMod
const { scanMisleadingClaims } = copyMod
const { wave2UnifyZh, wave2UnifyEn } = i18nMod
const { blankCommentsAndStrings, scanForbiddenDomApis, scanTestIdSources } = guardsMod
const { TEST_IDS } = testIdsMod

const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1

test('完整性与LRU：done / stopped(0正文仅思考) / 仅报错横幅三种场景均输出完整段与真实字段，冷重启不伪造ID', () => {
  const registry = createRoundDiagnosticRegistry(64)
  for (let i = 1; i <= 65; i += 1) {
    registry.record({
      messageId: `m-${i}`,
      clientRequestId: `creq-${i}`,
      requestId: `req-${i}`,
      channel: 'builtin',
      managedBilling: true,
      model: 'deepseek-chat',
      ttftMs: 120 + i,
      durationMs: 900 + i,
    })
  }
  assert.equal(registry.size(), 64)
  assert.equal(registry.get('m-1'), undefined, '超出 64 条上限应淘汰最老记录')
  const hit = registry.get('m-65')
  assert.equal(hit?.requestId, 'req-65')

  // 1) 正常 done 回复（带完整结构块与内存元数据）
  const doneMessage = {
    id: 'm-65',
    role: 'assistant',
    createdAt: 1733800000000,
    model: 'deepseek-reasoner',
    thinking: true,
    search: true,
    prefix: false,
    status: 'done',
    stopReason: 'end_turn',
    usage: {
      input_tokens: 120,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 80,
      output_tokens: 45,
    },
    blocks: [
      { type: 'thinking', thinking: 'should never appear', startedAt: 1000, endedAt: 2650 },
      { type: 'text', text: 'secret answer' },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'srv_1',
        kind: 'search',
        content: [{ type: 'web_search_result', title: 'T', url: 'https://example.com', snippet: 'S', site_icon: null, site_name: null, encrypted_content: 'enc', page_age: null }],
      },
    ],
  }
  const donePack = buildModelFeedbackDiagnosticPack({
    exportedAt: '2026-12-11 03:00:00',
    fileStamp: '20261211-030000',
    appVersion: '2.0.3',
    appVersionCode: 55,
    platform: 'android',
    connectivity: 'online',
    message: doneMessage,
    roundMeta: hit,
    recentEvents: [
      {
        source: 'telemetry',
        kind: 'chat_done',
        level: 'info',
        message: 'chat round finished',
        utcMinute: '2026-12-11T03:00Z',
        requestId: 'req-65',
      },
    ],
  })
  assert.equal(donePack.fileName, 'jingluo-diag-20261211-030000.txt')
  assert.match(donePack.content, /\[环境摘要\]/)
  assert.match(donePack.content, /\[目标回复指纹\]/)
  assert.match(donePack.content, /\[最近运行事件 \(最新 20 条\)\]/)
  assert.match(donePack.content, /message_id: m-65/)
  assert.match(donePack.content, /client_request_id: creq-65/)
  assert.match(donePack.content, /request_id: req-65/)
  assert.match(donePack.content, /ttft_ms: 185/)
  assert.match(donePack.content, /thinking_ms: 1650/)
  assert.match(donePack.content, /thinking_chars: 19/)
  assert.match(donePack.content, /answer_chars: 13/)
  assert.match(donePack.content, /search_hits: 1/)
  assert.match(donePack.content, /tokens: in=120 out=45 cache_read=80 cache_write=10/)

  // 2) 重启后未命中 LRU 的 stopped 零正文（只思考未出字）回复：如实填 unavailable，绝不伪造
  const stoppedPack = buildModelFeedbackDiagnosticPack({
    exportedAt: '2026-12-11 03:05:00',
    fileStamp: '20261211-030500',
    appVersion: '2.0.3',
    appVersionCode: 55,
    platform: 'ios',
    connectivity: 'online',
    channel: 'official',
    managedBilling: false,
    message: {
      id: 'm-stopped',
      role: 'assistant',
      createdAt: 1733800100000,
      model: 'deepseek-chat',
      thinking: true,
      search: false,
      prefix: false,
      status: 'stopped',
      blocks: [{ type: 'thinking', thinking: 'thinking only', elapsedSeconds: 3.2 }],
    },
    roundMeta: null,
    recentEvents: [],
  })
  assert.match(stoppedPack.content, /\[目标回复指纹\]/)
  assert.match(stoppedPack.content, /status: stopped/)
  assert.match(stoppedPack.content, /answer_chars: 0/)
  assert.match(stoppedPack.content, /thinking_ms: 3200/)
  assert.match(stoppedPack.content, /client_request_id: unavailable/)
  assert.match(stoppedPack.content, /request_id: unavailable/)
  assert.match(stoppedPack.content, /ttft_ms: unavailable/)
  assert.equal(stoppedPack.structured.clientRequestId, undefined, 'structured 省略 unavailable 占位')
  assert.equal(stoppedPack.structured.requestId, undefined, 'structured 省略 unavailable 占位')
  assert.equal(stoppedPack.structured.ttftMs, undefined, 'structured 省略 null 占位')
  assert.equal(stoppedPack.structured.usageSummary, undefined, '无用量时不发全 unavailable 的 usageSummary')
  assert.equal('appVersion' in stoppedPack.structured, false, 'structured 不重复外层环境字段')

  // 3) 无 messageId 的报错横幅：切为 [当前报错指纹]
  const bannerPack = buildModelFeedbackDiagnosticPack({
    exportedAt: '2026-12-11 03:06:00',
    fileStamp: '20261211-030600',
    appVersion: '2.0.3',
    appVersionCode: 55,
    platform: 'web',
    connectivity: 'online',
    errorContext: {
      messageId: null,
      requestId: 'req_banner_999',
      errorTier: 'streamInterrupted',
      errorCode: 'stream_interrupted',
      upstreamSummary: 'connection reset mid-stream',
    },
    recentEvents: [],
  })
  assert.match(bannerPack.content, /\[当前报错指纹\]/)
  assert.match(bannerPack.content, /request_id: req_banner_999/)
  assert.match(bannerPack.content, /error_tier: streamInterrupted/)
  assert.match(bannerPack.content, /error_summary: code=stream_interrupted \| connection reset mid-stream/)
})

test('隐私零泄漏负向对照：私密提问/回答/思考/搜索/标题/提示词与三类密钥URL出现次数恒为0', () => {
  const forbiddenSecrets = [
    '我的密码是952788',
    '私密回答正文',
    '内部推理细节',
    '机密查询',
    '私人病历',
    '角色设定秘密',
    'sk-live-1234567890abcdef',
    'Bearer eyJhbGciOi',
    'https://secret-gateway.example.com:8443/v1/chat?token=abc',
    'secret-gateway.example.com',
  ]

  // 即使上游错误或会话对象夹带了全部敏感串，生成物中也不得出现任何一处
  const poisonedMessage = {
    id: 'msg-leak-test',
    role: 'assistant',
    createdAt: 1733800200000,
    model: 'deepseek-chat',
    thinking: true,
    search: true,
    prefix: false,
    status: 'error',
    latestReminder: '角色设定秘密',
    sessionTitle: '私人病历',
    userPrompt: '我的密码是952788',
    blocks: [
      { type: 'thinking', thinking: '内部推理细节', startedAt: 10, endedAt: 50 },
      {
        type: 'server_tool_use',
        id: 'tool_1',
        name: 'deepseek_web_search',
        kind: 'search',
        caller: { type: 'direct' },
        input: { action: 'search', query: '机密查询', queries: ['机密查询'] },
      },
      { type: 'text', text: '私密回答正文' },
    ],
    error: {
      kind: 'http',
      status: 500,
      message: 'upstream fail via https://secret-gateway.example.com:8443/v1/chat?token=abc',
      detail: 'headers contained sk-live-1234567890abcdef and Bearer eyJhbGciOi123456.payload.sig',
    },
  }

  const pack = buildModelFeedbackDiagnosticPack({
    exportedAt: '2026-12-11 03:10:00',
    fileStamp: '20261211-031000',
    appVersion: '2.0.3',
    appVersionCode: 55,
    platform: 'android',
    connectivity: 'online',
    channel: 'third-party',
    managedBilling: false,
    message: poisonedMessage,
    errorContext: {
      messageId: 'msg-leak-test',
      requestId: 'req-safe-1',
      errorTier: 'serverBusy',
      upstreamSummary: 'sk-live-1234567890abcdef | Bearer eyJhbGciOi.part2 | https://secret-gateway.example.com:8443/v1/chat?token=abc',
    },
    recentEvents: [
      {
        source: 'telemetry',
        kind: 'chat_fail',
        level: 'error',
        utcMinute: '2026-12-11T03:09Z',
        message: 'failed with Bearer eyJhbGciOi... at https://secret-gateway.example.com:8443/v1/chat?token=abc using sk-live-1234567890abcdef',
      },
    ],
  })

  for (const secret of forbiddenSecrets) {
    assert.equal(countOccurrences(pack.content, secret), 0, `诊断正文泄漏了敏感串: ${secret}`)
    assert.equal(countOccurrences(pack.fileName, secret), 0, `文件名泄漏了敏感串: ${secret}`)
    assert.equal(countOccurrences(JSON.stringify(pack.structured), secret), 0, `结构化诊断对象泄漏了敏感串: ${secret}`)
  }
  assert.match(pack.content, /\[REDACTED/)
  assert.match(pack.content, /channel: third-party/)
  assert.equal(pack.structured.scope, 'reply')
  assert.equal(pack.structured.channel, 'third-party')
  assert.equal(pack.structured.requestId, 'req-safe-1')
  assert.equal(pack.structured.diagnosticReportTxt, pack.content)
})

test('诚实文案扫描：新增中英文 modelFeedback 文案通过 scanMisleadingClaims 零命中', () => {
  const newZhEntries = Object.fromEntries(
    Object.entries(wave2UnifyZh).filter(([key]) => key.startsWith('chat.modelFeedback.')),
  )
  const newEnEntries = Object.fromEntries(
    Object.entries(wave2UnifyEn).filter(([key]) => key.startsWith('chat.modelFeedback.')),
  )
  assert.ok(Object.keys(newZhEntries).length >= 10, '缺少新增中文 modelFeedback 文案')
  assert.equal(Object.keys(newZhEntries).length, Object.keys(newEnEntries).length)
  assert.deepEqual(scanMisleadingClaims(newZhEntries), [])
  assert.deepEqual(scanMisleadingClaims(newEnEntries), [])
})

test('纯度与门禁兼容：modelFeedbackTxt / roundDiagnosticMeta 零时钟随机 DOM 且 testID 规范注册', () => {
  const pureFiles = [
    'apps/mobile/src/presentation/chat/modelFeedbackTxt.ts',
    'apps/mobile/src/presentation/chat/roundDiagnosticMeta.ts',
  ]
  const forbiddenPurity = [
    ['react-native', /from\s+['"]react-native/],
    ['Date', /\bDate\b/],
    ['setTimeout', /\bsetTimeout\b/],
    ['setInterval', /\bsetInterval\b/],
    ['Math.random', /\bMath\s*\.\s*random\b/],
    ['performance.now', /\bperformance\s*\.\s*now\b/],
  ]
  for (const relPath of pureFiles) {
    const source = readFileSync(path.join(ROOT, relPath), 'utf8')
    const cleaned = blankCommentsAndStrings(source)
    for (const [label, regex] of forbiddenPurity) {
      assert.equal(regex.test(cleaned), false, `${relPath} 违反纯度红线 (${label})`)
    }
    assert.deepEqual(scanForbiddenDomApis([{ file: relPath, source }]), [])
  }

  const sheetPath = 'apps/mobile/src/presentation/chat/ModelFeedbackSheet.tsx'
  const sheetSource = readFileSync(path.join(ROOT, sheetPath), 'utf8')
  const indexSource = readFileSync(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  const panelSource = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/settings/FeedbackReportPanel.tsx'), 'utf8')
  assert.deepEqual(scanTestIdSources([{ file: sheetPath, source: sheetSource }]), [])
  assert.deepEqual(scanForbiddenDomApis([{ file: sheetPath, source: sheetSource }]), [])
  assert.equal(TEST_IDS.chat.messageFeedback, 'w8.chat.messageFeedback')
  assert.equal(TEST_IDS.chat.modelFeedbackSuccessModal, 'w8.chat.modelFeedbackSuccessModal')
  assert.match(sheetSource, /extraDiagnostics:\s*\{\s*modelFeedback:\s*pack\.structured/)
  assert.match(sheetSource, /TEST_IDS\.chat\.modelFeedbackSuccessModal/)
  assert.match(sheetSource, /TEST_IDS\.chat\.modelFeedbackReceipt/)
  assert.match(sheetSource, /TEST_IDS\.chat\.modelFeedbackExportFile/)
  assert.match(indexSource, /previewPort=\{runtime\.container\?\.ports\.feedbackReport\?\.preview \?\? null\}/)
  assert.match(indexSource, /submitPort=\{runtime\.container\?\.ports\.feedbackReport\?\.submit \?\? null\}/)
  assert.match(panelSource, /issueContext:\s*sanitized/)
})
