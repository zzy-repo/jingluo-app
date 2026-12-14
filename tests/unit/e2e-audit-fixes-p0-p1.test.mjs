// [layer: unit | dependencies: none | no network]
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const { createDeepSeekOfficialGateway } = await loadTsModule('apps/mobile/src/shell/adapters/deepseekOfficialGateway.ts')
const {
  createOpenAIChatCompletionsGateway,
  createThirdPartyAnthropicGateway,
  createThirdPartyOpenAIGateway,
} = await loadTsModule('apps/mobile/src/shell/adapters/thirdPartyGateway.ts')
const { checkSendGuard, SEND_GUARD_COPY } = await loadTsModule('apps/mobile/src/presentation/chat/sendGuard.ts')
const { getSpec } = await loadTsModule('src/services/api/providers.ts')
const modelsVm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRt = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const hostShim = await loadTsModule('apps/mobile/accept-env/hostCapabilityShim.ts')
const testIDsMod = await loadTsModule('packages/ui-native/src/testIDs.ts')

test('问题 1：createDeepSeekOfficialGateway 对接官方 /anthropic/v1/messages 流式事件、深度思考与 HTTP 错误映射', async () => {
  const captured = []
  const encoder = new TextEncoder()
  const sseChunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ds_01","type":"message","role":"assistant","model":"deepseek-flash","content":[],"usage":{"input_tokens":28,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先分析用户意图"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好，我是官方服务回复。"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":16}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]

  const gateway = createDeepSeekOfficialGateway({
    baseUrl: 'https://api.deepseek.com/',
    thinking: true,
    search: true,
    now: () => 1000,
    fetchImpl: async (url, init) => {
      captured.push({ url, init })
      const body = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk))
          controller.close()
        },
      })
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': 'req-ds-official-1' }),
        body,
        text: async () => '',
      }
    },
  })

  const events = []
  const result = await gateway.sendStatelessRound(
    {
      model: 'deepseek-flash',
      instructions: '系统提示词',
      input: [
        { role: 'user', content: '历史提问' },
        { role: 'assistant', content: '历史回答' },
        { role: 'user', content: [{ type: 'input_text', text: '本轮新提问' }] },
      ],
    },
    { onEvent: (e) => events.push(e) },
  )

  assert.equal(result.status, 'done')
  assert.equal(result.responseId, 'msg_ds_01')
  assert.equal(result.text, '你好，我是官方服务回复。')
  assert.equal(captured.length, 1)
  assert.equal(captured[0].url, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(captured[0].init.headers['anthropic-version'], '2023-06-01')

  const sentBody = JSON.parse(captured[0].init.body)
  assert.equal(sentBody.model, 'deepseek-flash')
  assert.equal(sentBody.stream, true)
  assert.equal(sentBody.system, '系统提示词')
  assert.deepEqual(sentBody.thinking, { type: 'enabled' })
  assert.ok(Array.isArray(sentBody.tools) && sentBody.tools.some((t) => t.type === 'deepseek_web_search'))
  assert.deepEqual(sentBody.messages, [
    { role: 'user', content: '历史提问' },
    { role: 'assistant', content: [{ type: 'text', text: '历史回答' }] },
    { role: 'user', content: '本轮新提问' },
  ])
  assert.ok(events.some((e) => e.type === 'content_block_delta' && e.delta.type === 'thinking_delta'))
  assert.ok(events.some((e) => e.type === 'message_stop'))

  // HTTP 400 无效模型名映射为 model_not_found
  const errGateway = createDeepSeekOfficialGateway({
    baseUrl: 'https://api.deepseek.com',
    thinking: false,
    search: false,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () =>
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed bad-model.',
          },
        }),
    }),
  })
  const errResult = await errGateway.sendStatelessRound({ model: 'bad-model', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(errResult.status, 'error')
  assert.equal(errResult.attempts[0].error.upstreamCode, 'model_not_found')
})

test('问题 1 & 第三方全协议：chatScreenWiring 与 productionAssembly 放行 openai / anthropic 全渠道并挂载第三方网关', () => {
  const wiringSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/chat/chatScreenWiring.ts'), 'utf8')
  assert.match(wiringSrc, /const isSupportedCatalogProtocol =/)
  assert.match(wiringSrc, /unsupportedProtocol:\s*!isSupportedCatalogProtocol\(facts\?\.protocol\)/)

  const assemblySrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/shell/adapters/productionAssembly.ts'), 'utf8')
  assert.match(assemblySrc, /if\s*\(endpoint\.protocol\s*!==\s*'openai'\s*&&\s*endpoint\.protocol\s*!==\s*'anthropic'\)\s*throw new Error\('responses-endpoint-unsupported'\)/)
  assert.match(assemblySrc, /createDeepSeekOfficialGateway\(/)
  assert.match(assemblySrc, /createThirdPartyAnthropicGateway\(/)
  assert.match(assemblySrc, /createThirdPartyOpenAIGateway\(/)

  const blocked = checkSendGuard({
    updateRequired: false,
    authenticated: true,
    apiKey: 'sk-valid-test-key-123456',
    baseUrl: 'https://api.unknown.invalid',
    model: 'future-model',
    spec: getSpec('anthropic'),
    unsupportedProtocol: true,
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'protocol_unsupported')
  assert.equal(blocked.message, SEND_GUARD_COPY.sendBlockedProtocolUnsupported)

  const anthropicAllowed = checkSendGuard({
    updateRequired: false,
    authenticated: false,
    apiKey: 'sk-ant-valid-thirdparty-key-9999',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
    spec: getSpec('anthropic'),
    unsupportedProtocol: false,
  })
  assert.equal(anthropicAllowed.ok, true)
})

test('第三方多协议网关：OpenAI /v1/responses -> /v1/chat/completions 自动回退与缓存 + Anthropic /v1/messages 思考降级与 CORS 剥头兼容', async () => {
  const encoder = new TextEncoder()

  // 1) OpenAI Responses HTML 反代兜底或 404 -> 自动回退 /v1/chat/completions（含 reasoning_content 思考流），成功后缓存基址
  const preferred = new Set()
  const hitUrls = []
  const primaryGateway = {
    async sendStatelessRound() {
      hitUrls.push('https://oneapi.example.com/v1/responses')
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        committed: false,
        attempts: [
          {
            mode: 'full',
            reason: 'disabled',
            requestBytes: 42,
            inputItems: 1,
            hasPreviousResponseId: false,
            status: 200,
            text: '',
            emitted: false,
            completed: false,
            streamed: true,
            invalidated: false,
            aborted: false,
            durationMs: 12,
            error: { code: 'invalid_content_type', message: 'Expected text/event-stream, received text/html' },
          },
        ],
      }
    },
  }
  const chatCompletionsGateway = createOpenAIChatCompletionsGateway({
    baseUrl: 'https://oneapi.example.com/v1/',
    fetchImpl: async (url, init) => {
      hitUrls.push(url)
      const body = JSON.parse(init.body)
      // 模拟老中转首次不认识 stream_options 返回 400，验证自动剥离重试
      if (body.stream_options) {
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => '{"error":{"message":"Unknown parameter: stream_options"}}',
        }
      }
      const chunks = [
        'data: {"id":"cmpl_tp_1","choices":[{"index":0,"delta":{"reasoning_content":"先推理一步"},"finish_reason":null}]}\n\n',
        'data: {"id":"cmpl_tp_1","choices":[{"index":0,"delta":{"content":"这是中转站回复"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n',
        'data: [DONE]\n\n',
      ]
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(c) {
            for (const ch of chunks) c.enqueue(encoder.encode(ch))
            c.close()
          },
        }),
        text: async () => '',
      }
    },
  })

  const tpOpenAI = createThirdPartyOpenAIGateway({
    baseUrl: 'https://oneapi.example.com/v1',
    primaryGateway,
    chatCompletionsGateway,
    isChatCompletionsPreferred: (b) => preferred.has(b),
    markChatCompletionsPreferred: (b) => {
      preferred.add(b)
    },
  })

  const round1Events = []
  const r1 = await tpOpenAI.sendStatelessRound(
    { model: 'deepseek-r1', instructions: 'sys', input: [{ role: 'user', content: 'hello' }] },
    { onEvent: (e) => round1Events.push(e) },
  )
  assert.equal(r1.status, 'done')
  assert.equal(r1.text, '这是中转站回复')
  assert.ok(round1Events.some((e) => e.type === 'content_block_delta' && e.delta.type === 'thinking_delta'))
  assert.equal(preferred.has('https://oneapi.example.com/v1'), true)

  // 第二轮命中基址偏好缓存，不再打 /v1/responses
  const beforeLen = hitUrls.length
  const r2 = await tpOpenAI.sendStatelessRound({ model: 'deepseek-r1', input: [{ role: 'user', content: 'next' }] })
  assert.equal(r2.status, 'done')
  assert.equal(hitUrls.slice(beforeLen).includes('https://oneapi.example.com/v1/responses'), false)

  // 2) 第三方 Anthropic：Web 跨域 CORS 剥离 anthropic-version 重试 + 模型不支持 thinking 时自动降级重试
  const antCalls = []
  const antGateway = createThirdPartyAnthropicGateway({
    baseUrl: 'https://claude-proxy.example.com',
    thinking: true,
    platform: 'web',
    fetchImpl: async (url, init) => {
      antCalls.push({ url, headers: { ...init.headers }, body: JSON.parse(init.body) })
      if (init.headers['anthropic-version']) {
        throw new TypeError('Failed to fetch (CORS preflight blocked anthropic-version)')
      }
      if (JSON.parse(init.body).thinking) {
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => '{"type":"error","error":{"type":"invalid_request_error","message":"thinking is not supported for this model"}}',
        }
      }
      const sse =
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ant_tp","type":"message","role":"assistant","model":"claude-3-5-haiku","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude 中转流式成功"}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(sse))
            c.close()
          },
        }),
        text: async () => '',
      }
    },
  })

  const antRes = await antGateway.sendStatelessRound({
    model: 'claude-3-5-haiku',
    input: [{ role: 'user', content: 'hi claude' }],
  })
  assert.equal(antRes.status, 'done')
  assert.equal(antRes.text, 'Claude 中转流式成功')
  assert.equal(antCalls.length, 3)
  assert.equal(antCalls[0].url, 'https://claude-proxy.example.com/v1/messages')
  assert.equal(antCalls[0].headers['anthropic-version'], '2023-06-01')
  assert.equal(antCalls[1].headers['anthropic-version'], undefined)
  assert.deepEqual(antCalls[1].body.thinking, { type: 'enabled', budget_tokens: 4096 })
  assert.equal(antCalls[2].body.thinking, undefined)
})

test('连接测试动态鉴权头、真实协议校准、协议缓存持久化与同主机跨槽凭证继承', async () => {
  // 1) 自定义域名（不含 anthropic、模型名不含 claude）首次点连接测试：Bearer 401 -> 自动换 x-api-key 200 测通并校准为 anthropic + 落盘缓存
  const kv = new Map()
  const credMap = new Map()
  let savedSelection = null
  const authAttempts = []

  const container = {
    features: {
      models: {
        select: async (input) => {
          savedSelection = {
            sourceId: input.sourceId,
            baseUrl: input.baseUrl ?? '',
            model: input.model ?? '',
            explicitModel: true,
          }
          return savedSelection
        },
        current: async () => savedSelection,
      },
    },
    ports: {
      features: {
        models: {
          catalog: {
            get: async (id) => {
              if (id === 'anthropic') {
                return { sourceId: 'anthropic', protocol: 'anthropic', auth: 'x-api-key', defaults: {}, locked: false }
              }
              return { sourceId: 'thirdparty', protocol: 'openai', auth: 'bearer', defaults: {}, locked: false }
            },
          },
          credentials: {
            read: async (id) => credMap.get(id) ?? null,
            write: async (id, secret) => {
              credMap.set(id, secret)
            },
          },
        },
        settings: {
          store: {
            read: async (k) => kv.get(k) ?? null,
            write: async (k, v) => {
              kv.set(k, v)
            },
          },
        },
      },
    },
  }

  const deps = modelsRt.createModelsRuntimeDeps(container, {
    probeConnectivity: async (input) => {
      authAttempts.push({ auth: input.auth, modelsPath: input.modelsPath })
      if (input.auth === 'bearer') {
        return { ok: false, status: 401, models: [], reason: 'http', message: 'x-api-key required' }
      }
      return { ok: true, status: 200, models: ['sonnet-enterprise-v1'] }
    },
  })

  let state = modelsVm.createModelsState()
  const dispatch = (e) => {
    state = modelsVm.reduceModels(state, e)
  }
  dispatch({ type: 'open-row', row: 'thirdparty' })
  dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://custom-gateway.example.org/v1', model: 'sonnet-enterprise-v1', apiKey: 'sk-ant-relay-key' },
  })
  assert.equal(state.detect.protocol, 'openai-compatible', '连接测试前无域名与前缀特征时兜底 OpenAI 兼容')

  const testOutcome = await modelsRt.runModelsConnectivityTest(state, dispatch, deps)
  assert.equal(testOutcome.tested, true)
  assert.equal(testOutcome.result.ok, true)
  assert.deepEqual(authAttempts, [
    { auth: 'bearer', modelsPath: '/models' },
    { auth: 'x-api-key', modelsPath: '/models' },
  ])
  assert.equal(state.detect.protocol, 'anthropic', 'x-api-key 复探成功后自动校准为 anthropic')

  // 验证协议探测缓存已持久化写入 settings.store
  const persistedCache = JSON.parse(kv.get(modelsRt.MODEL_PROTOCOL_CACHE_SETTING_KEY))
  assert.equal(persistedCache['custom-gateway.example.org'], 'anthropic')

  // 保存为 anthropic 来源
  const save1 = await modelsRt.runModelsConfirm(state, dispatch, deps)
  assert.equal(save1.status, 'saved')
  assert.equal(save1.sourceId, 'anthropic')
  assert.equal(credMap.get('anthropic'), 'sk-ant-relay-key')

  // 模拟重启页面重新 hydrate：即使域名不含 anthropic、模型不以 claude 开头，也能通过持久化缓存 + existing 还原为 anthropic！
  let freshState = modelsVm.createModelsState()
  const freshDispatch = (e) => {
    freshState = modelsVm.reduceModels(freshState, e)
  }
  await modelsRt.runModelsHydrate(freshDispatch, deps)
  assert.equal(freshState.accordion.activeRow, 'thirdparty')
  assert.equal(freshState.detect.protocol, 'anthropic', '重新打开设置页必须还原已持久化的 Anthropic 协议')

  // 同主机切换为 OpenAI 协议（假设清掉缓存改填新同主机模型，不重填 Key）可继承同主机兄弟槽凭证；换陌生主机则严禁借用！
  kv.delete(modelsRt.MODEL_PROTOCOL_CACHE_SETTING_KEY)
  let switchState = modelsVm.createModelsState()
  const switchDispatch = (e) => {
    switchState = modelsVm.reduceModels(switchState, e)
  }
  switchDispatch({ type: 'open-row', row: 'thirdparty' })
  switchDispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://custom-gateway.example.org/v1', model: 'gpt-4.1-mini', apiKey: '' },
  })
  const sameHostSave = await modelsRt.runModelsConfirm(switchState, switchDispatch, deps)
  assert.equal(sameHostSave.status, 'saved')
  assert.equal(sameHostSave.sourceId, 'thirdparty')
  assert.equal(credMap.get('thirdparty'), 'sk-ant-relay-key', '同主机切换模型协议时自动同步兄弟槽凭证')

  // 换成不同主机且未填新 Key（先清空 thirdparty 槽以模拟只有 anthropic 槽有旧主机 Key）必须拒绝借用防泄露
  credMap.delete('thirdparty')
  savedSelection = { sourceId: 'anthropic', baseUrl: 'https://custom-gateway.example.org/v1', model: 'claude-3-7-sonnet', explicitModel: true }
  let crossHostState = modelsVm.createModelsState()
  const crossDispatch = (e) => {
    crossHostState = modelsVm.reduceModels(crossHostState, e)
  }
  crossDispatch({ type: 'open-row', row: 'thirdparty' })
  crossDispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://untrusted-other.example.net/v1', model: 'gpt-4o-mini', apiKey: '' },
  })
  const crossHostSave = await modelsRt.runModelsConfirm(crossHostState, crossDispatch, deps)
  assert.deepEqual(crossHostSave, { status: 'failed', reason: 'credential-missing' })
})

test('问题 2：hostCapabilityShim 导出签名必须与 hostCapabilityAdapter 100% 对齐，防验收构建白屏崩溃', () => {
  const adapterSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/settings/hostCapabilityAdapter.ts'), 'utf8')
  const adapterExports = [...adapterSrc.matchAll(/export\s+const\s+([A-Za-z0-9_]+)\s*=/g)].map((m) => m[1]).sort()
  const shimExports = Object.keys(hostShim).sort()
  assert.deepEqual(shimExports, adapterExports, 'accept-env/hostCapabilityShim.ts 必须完整覆盖 hostCapabilityAdapter.ts 的所有导出')
  assert.equal(typeof hostShim.shareBrowserUserAgent, 'function')
  assert.equal(hostShim.shareBrowserUserAgent(), undefined)
})

test('问题 3：第三方服务缺必填项时 isConfigured 为 false 且 canConfirmSubPage 禁用确认按钮，错误提示为 danger 色调', () => {
  let state = modelsVm.createModelsState()
  state = modelsVm.reduceModels(state, { type: 'open-row', row: 'thirdparty' })
  state = modelsVm.reduceModels(state, { type: 'edit-draft', row: 'thirdparty', patch: { apiKey: 'sk-only-key' } })

  let view = modelsVm.modelsScreenView(state)
  const tpIncomplete = view.rows.find((r) => r.id === 'thirdparty')
  assert.equal(tpIncomplete.hasDraft, true, '保留既有 hasDraft 语义')
  assert.equal(tpIncomplete.isConfigured, false, '未填服务地址与模型时不得误标为已配置')
  assert.equal(modelsVm.canConfirmSubPage(view.subPage), false, '缺服务地址或模型时确认按钮应禁用')

  state = modelsVm.reduceModels(state, {
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://gateway.example.com', model: 'deepseek-reasoner' },
  })
  view = modelsVm.modelsScreenView(state)
  const tpComplete = view.rows.find((r) => r.id === 'thirdparty')
  assert.equal(tpComplete.isConfigured, true)
  assert.equal(modelsVm.canConfirmSubPage(view.subPage), true)

  const screenSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/models/ModelsScreen.tsx'), 'utf8')
  assert.match(screenSrc, /row\.isConfigured\s*\?\s*'models\.rowConfigured'\s*:\s*'models\.rowUnconfigured'/)
  assert.match(screenSrc, /testID=\{testId\('models',\s*'confirmNote'\)\}\s+variant="caption"\s+tone="danger"/)
  assert.match(screenSrc, /disabled=\{saveDisabled\}/)
})

test('问题 4：Modal 与 ModalClassic 背景遮罩禁用抢焦点与浏览器橙色焦点外框，且与底部取消按钮不重复共用 modalCancel', () => {
  assert.equal(testIDsMod.TEST_IDS.common.modalBackdrop, 'w8.common.modalBackdrop')
  for (const rel of ['packages/ui-native/src/components/Modal.tsx', 'packages/ui-native/src/components/ModalClassic.tsx']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /TEST_IDS\.common\.modalBackdrop\s*:\s*TEST_IDS\.common\.modalCancel/)
    assert.match(src, /focusable=\{false\}/)
    assert.match(src, /accessible=\{false\}/)
    assert.match(src, /outlineWidth:\s*0,\s*outlineStyle:\s*'none'/)
  }
})

test('第三方与官方网关适配器：识别 INSUFFICIENT_BALANCE / 402 且不回退重复请求，聊天界面额度终态禁重试', async () => {
  const { createThirdPartyAnthropicGateway, shouldFallbackToChatCompletions } = await loadTsModule(
    'apps/mobile/src/shell/adapters/thirdPartyGateway.ts',
  )
  const officialQuota = createDeepSeekOfficialGateway({
    baseUrl: 'https://api.deepseek.com',
    thinking: false,
    search: false,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () => JSON.stringify({ code: 'INSUFFICIENT_BALANCE', message: 'Access denied' }),
    }),
  })
  const officialRes = await officialQuota.sendStatelessRound({ model: 'deepseek-chat', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(officialRes.status, 'error')
  assert.equal(officialRes.attempts[0].error.upstreamCode, 'insufficient_quota')

  const tpQuota = createThirdPartyAnthropicGateway({
    baseUrl: 'https://relay.example.test',
    thinking: false,
    platform: 'android',
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () => JSON.stringify({ error: { type: 'insufficient_quota', message: 'Quota exceeded' } }),
    }),
  })
  const tpRes = await tpQuota.sendStatelessRound({ model: 'claude-sonnet-4-5', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(tpRes.status, 'error')
  assert.equal(tpRes.attempts[0].error.upstreamCode, 'insufficient_quota')
  assert.equal(shouldFallbackToChatCompletions(tpRes, false, false), false)

  for (const rel of [
    'apps/mobile/src/presentation/chat/ChatWorkbench.tsx',
    'apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /errorCard\?\.tier === 'insufficientBalance' \? false : \(failedError\?\.retryable \?\? false\)/)
  }
})

test('第三方与官方网关非额度异常映射：200 HTML 识别、/v1/responses HTML 回退与终态禁回退', async () => {
  const { shouldFallbackToChatCompletions } = await loadTsModule(
    'apps/mobile/src/shell/adapters/thirdPartyGateway.ts',
  )

  const officialHtml = createDeepSeekOfficialGateway({
    baseUrl: 'https://api.deepseek.com',
    thinking: false,
    search: false,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      body: null,
      text: async () => '<html><body>Gateway Maintenance</body></html>',
    }),
  })
  const officialHtmlRes = await officialHtml.sendStatelessRound({ model: 'deepseek-chat', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(officialHtmlRes.status, 'error')
  assert.equal(officialHtmlRes.attempts[0].error.code, 'upstream_returned_html')
  assert.match(officialHtmlRes.attempts[0].error.detail ?? '', /Gateway Maintenance/)

  const encoder = new TextEncoder()
  const officialSseFilter = createDeepSeekOfficialGateway({
    baseUrl: 'https://api.deepseek.com',
    thinking: false,
    search: false,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      text: async () => '',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: error\ndata: ${JSON.stringify({ error: { type: 'content_filter', message: 'Content safety triggered' } })}\n\n`,
            ),
          )
          controller.close()
        },
      }),
    }),
  })
  const officialSseRes = await officialSseFilter.sendStatelessRound({ model: 'deepseek-chat', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(officialSseRes.attempts[0].error.upstreamCode, 'content_filter')

  for (const [status, payload, expected] of [
    [403, { code: 'API_KEY_DISABLED', message: 'disabled' }, 'invalid_api_key'],
    [400, { error: { code: 'content_filter', message: 'unsafe' } }, 'content_filter'],
    [400, { error: { code: 'context_length_exceeded', message: 'too long' } }, 'context_length_exceeded'],
  ]) {
    const gw = createThirdPartyAnthropicGateway({
      baseUrl: 'https://relay.example.test',
      thinking: false,
      platform: 'android',
      fetchImpl: async () => ({
        ok: false,
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        text: async () => JSON.stringify(payload),
      }),
    })
    const res = await gw.sendStatelessRound({ model: 'claude-sonnet-4-5', input: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.attempts[0].error.upstreamCode, expected)
    assert.equal(shouldFallbackToChatCompletions(res, false, false), false, expected)
  }

  let chatCalled = false
  const htmlFallbackGateway = createThirdPartyOpenAIGateway({
    baseUrl: 'https://relay.example.test',
    primaryGateway: {
      async sendStatelessRound() {
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text: '',
          committed: false,
          attempts: [{ attempt: 1, endpoint: 'https://relay.example.test/v1/responses', status: 200, error: { code: 'upstream_returned_html', message: '网页' } }],
        }
      },
    },
    chatCompletionsGateway: createOpenAIChatCompletionsGateway({
      baseUrl: 'https://relay.example.test',
      platform: 'android',
      fetchImpl: async () => {
        chatCalled = true
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/html' }),
          body: null,
          text: async () => '<html><body>SPA Fallback</body></html>',
        }
      },
    }),
  })
  const fallbackRes = await htmlFallbackGateway.sendStatelessRound({ model: 'gpt-4o', input: [{ role: 'user', content: 'hi' }] })
  assert.equal(chatCalled, true)
  assert.equal(fallbackRes.attempts.at(-1).error.code, 'upstream_returned_html')
  assert.match(fallbackRes.attempts.at(-1).error.detail ?? '', /SPA Fallback/)
})
