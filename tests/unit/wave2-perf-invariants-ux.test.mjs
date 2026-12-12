// [layer: unit | dependencies: none | no network]
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'

installTsResolve()

const {
  createSha256Stream,
  registerNativeSha256StreamFactory,
  sha256Hex,
  SHA256_TEST_VECTORS,
} = await loadTsModule('packages/infrastructure/src/crypto/sha256.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const {
  acquireInFlightAttachment,
  createSqliteSessionRepository,
  publishFileObject,
} = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createSqliteAttachmentRepository } = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const { parseStreamingMarkdown, toMdAst } = await loadTsModule('src/services/markdown/parse.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { createChatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')
const { ResponsesGateway } = await loadTsModule('packages/responses-sdk/src/gateway.ts')
const { readShareBridge, shareReadScript, SHARE_BROWSER_LIMIT } = await loadTsModule('apps/mobile/src/presentation/settings/shareBrowserBridge.ts')
const {
  attachSettingsPersistence,
  COMPACTION_SETTINGS_CUSTOM_MODEL_KEY,
  COMPACTION_SETTINGS_ENABLED_KEY,
  COMPACTION_SETTINGS_MODEL_SOURCE_KEY,
  compactionSettingsNow,
  dispatchSettings,
  resetSettingsToDefault,
  SETTINGS_THEME_KEY,
  settingsStateNow,
  useSettingsStore,
} = await loadTsModule('apps/mobile/src/presentation/settings/settingsStore.ts')

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('Wave 2 P2: 原生 SHA-256 流式工厂向量校验启用与去重零冗余 staging 写', async (t) => {
  t.after(() => registerNativeSha256StreamFactory(null))
  // 故意注册错误摘要工厂应被拒绝并保持回落
  const rejected = registerNativeSha256StreamFactory(() => ({
    update() {},
    digest: () => '0'.repeat(64),
  }))
  assert.equal(rejected, false)

  // 注册真 node:crypto 兼容原生工厂，通过标准测试向量后激活
  const activated = registerNativeSha256StreamFactory(() => {
    const hash = createHash('sha256')
    return {
      update: (chunk) => { hash.update(chunk) },
      digest: () => hash.digest('hex'),
    }
  })
  assert.equal(activated, true)

  const encoder = new TextEncoder()
  for (const vec of SHA256_TEST_VECTORS) {
    assert.equal(sha256Hex(encoder.encode(vec.ascii)), vec.hex)
    const stream = createSha256Stream()
    stream.update(encoder.encode(vec.ascii))
    assert.equal(stream.digest(), vec.hex)
  }

  // content-store putObject 不再先全量 writeBytes 到 staging/
  const memory = createMemoryDurablePort()
  const store = createContentAddressedStore({
    files: memory.port,
    now: () => 1000,
    hash: async (bytes) => sha256Hex(bytes),
  })
  const payload = encoder.encode('wave2-attachment-bytes')
  const receipt = await publishFileObject(payload, undefined, { store, scopeId: 'scope-1' }, 'test-img')
  assert.equal(receipt.deduplicated, false)
  assert.equal(memory.writes.plain, 0, '不应再冗余全量写入 staging/')
  assert.equal(memory.writes.atomic, 1)
})

function withSourceRanges(nodes, source) {
  return nodes.map(({ position, children, ...node }) => ({
    ...node,
    ...(position && {
      start: position.start.offset,
      end: position.end.offset,
      raw: source.slice(position.start.offset, position.end.offset),
    }),
    ...(children && { children: withSourceRanges(children, source) }),
  }))
}

test('Wave 2 P1: 空行分隔的不同类型列表/表格块可冻结复用，且 skipPlanCheck 结果一致', () => {
  const parse = (source) => toMdAst(source, { sources: undefined, disableLink: false, skipPlanCheck: true }).children
  const step1 = '- 列表项1\n- 列表项2\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n后续'
  const snap1 = parseStreamingMarkdown(step1, true, null, parse)
  assert.ok(snap1.stableCount >= 2, '列表与表格后跟异类段落应被冻结复用')

  const step2 = `${step1}正在继续打字中`
  const snap2 = parseStreamingMarkdown(step2, true, snap1, (tail) => {
    assert.equal(tail, '后续正在继续打字中')
    return parse(tail)
  })
  assert.equal(snap2.blocks[0], snap1.blocks[0], '前置列表块应保持引用复用')
  assert.equal(snap2.blocks[1], snap1.blocks[1], '前置表格块应保持引用复用')
  assert.deepEqual(
    withSourceRanges(snap2.blocks, step2),
    withSourceRanges(parseStreamingMarkdown(step2, false, snap2, parse).blocks, step2),
  )
})

test('Wave 2 P9: Gateway 多帧同包游标分帧 + UTF-8 Emoji 零分配字节计数准确', async () => {
  const sentBodyText = '测试中文🎉和普通ASCII文本'
  const expectedBytes = new TextEncoder().encode(
    JSON.stringify({ model: 'gpt-4o', input: [{ role: 'user', content: sentBodyText }], stream: true, store: false }),
  ).length

  const ssePayload = [
    'data: {"type":"response.created","response":{"id":"resp_1"}}',
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"你好"}',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"，世界"}',
    'data: {"type":"response.completed","response":{"id":"resp_1","output":[{"type":"message","content":[{"type":"output_text","text":"你好，世界"}]}]}}',
    '',
  ].join('\n\n')

  const streamBody = new ReadableStream({
    start(controller) {
      // 故意单包一次性送入全部 5 个 SSE 帧
      controller.enqueue(new TextEncoder().encode(ssePayload))
      controller.close()
    },
  })

  const gateway = new ResponsesGateway({
    baseUrl: 'https://gateway.example.invalid',
    fetchImpl: async () => new Response(streamBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  const result = await gateway.sendStatelessRound({
    model: 'gpt-4o',
    input: [{ role: 'user', content: sentBodyText }],
    store: false,
  })
  assert.equal(result.status, 'done')
  assert.equal(result.text, '你好，世界')
  assert.equal(result.attempts[0].requestBytes, expectedBytes)
})

test('Wave 2 P9: chatScreenCore 流式增量帧直接更新 liveMessage 不重建全量 snapshot 数组', async () => {
  const bus = createChatStreamBus()
  let clockMs = 100
  let tickFn = null
  const core = createChatScreenCore({
    sessionId: 's-fast',
    clock: { now: () => clockMs },
    ids: { next: (() => { let i = 0; return () => `m-${++i}` })() },
    schedule: (_ms, cb) => { tickFn = cb; return () => {} },
    stream: {
      subscribe: (listener, rid, sid) => bus.subscribe((text, kind) => listener({ kind, text }), rid, sid),
    },
    checkpoints: { recoverInterruptedCheckpoints: async () => ({ kind: 'clean' }) },
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: () => new Promise(() => {}),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: false, code: 'unused', message: 'unused', retryable: false }),
      switchVersion: async () => ({ ok: false, code: 'unused', message: 'unused' }),
    },
  })
  await core.boot()
  core.actions.draftChange('问一个问题')
  core.actions.submit()
  const beforeMsgsRef = core.getSnapshot().messages

  const rid = core.getSnapshot().streamingMessageId ? core.getSnapshot().messages[1].id : ''
  assert.ok(rid !== '')
  // 拿到当前 requestId 通过 bus 推字
  let capturedReq = null
  bus.subscribe((_t, _k, scope) => { capturedReq = scope?.roundId })
  // 直接通过内部 roundId 无关订阅测试：以 m-1 作为 requestId（ids 首个为 requestId）
  bus.emit('首字', 'delta', { sessionId: 's-fast', roundId: 'm-1' })
  clockMs += 50
  tickFn?.()
  assert.equal(core.getLiveMessage()?.text, '首字')
  assert.equal(core.getSnapshot().messages, beforeMsgsRef, 'liveOnly 阶段不应替换全量 snapshot.messages 引用')
  void capturedReq
  core.dispose()
})

test('Wave 2 INV-08: 并发删旧会话不会误回收持有在途租约的共用附件', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  const attRepo = createSqliteAttachmentRepository(driver, { now: () => 1000 })

  const sha = 'b'.repeat(64)
  const attId = `att:${sha}`
  await attRepo.ports.writeMeta({ id: attId, name: 'shared.txt', size: 12, mimeType: 'text/plain', sha256: sha })
  await attRepo.ports.saveParseProgress(
    {
      attachmentId: attId,
      cursor: 6,
      text: '共有文档正文',
      carryHex: '',
      done: true,
    },
    'v1',
  )
  await repo.saveSession({
    id: 'session-old',
    title: '旧会话',
    createdAt: 100,
    updatedAt: 200,
    rootMessageId: 'u-old',
    messages: [
      {
        id: 'u-old',
        role: 'user',
        content: '旧问题',
        files: [{ id: attId, serverId: '', name: 'shared.txt', size: 12, isImage: false, mimeType: 'text/plain' }],
        parentId: null,
        createdAt: 100,
      },
    ],
  })

  // 会话 A 准备发送共用附件时获取在途租约
  const releaseLease = acquireInFlightAttachment(attId)
  // 此时删除旧会话 B：dropUnreferencedAttachments 必须保留该共用附件
  await repo.deleteSession('session-old')
  const stillThere = await attRepo.ports.readParseProgress(attId, 'v1')
  assert.equal(stillThere?.text, '共有文档正文', '持有在途租约时不得回收附件正文')

  // 释放租约后若再次触发无引用清理，才会正常回收
  releaseLease()
  await repo.saveSession({
    id: 'session-other',
    title: '空会话',
    createdAt: 300,
    updatedAt: 400,
    messages: [],
  })
  // 直接插入再删以触发一次 dropUnreferencedAttachments 清理周期
  await repo.saveSession({
    id: 'session-temp',
    title: '临时',
    createdAt: 300,
    updatedAt: 400,
    rootMessageId: 'u-t',
    messages: [
      {
        id: 'u-t',
        role: 'user',
        content: 'tmp',
        files: [{ id: attId, serverId: '', name: 'shared.txt', size: 12, isImage: false, mimeType: 'text/plain' }],
        parentId: null,
        createdAt: 300,
      },
    ],
  })
  await repo.deleteSession('session-temp')
  const cleaned = await attRepo.ports.readParseProgress(attId, 'v1')
  assert.equal(cleaned, undefined, '无租约且无引用后应正常回收')
})

test('Wave 2 INV-09: ShareBrowser 二次 JSON 转义超 BRIDGE_TEXT_LIMIT 时主动回传 413 不静默挂死', async () => {
  const page = 'https://chat.deepseek.com/share/oversize_1'
  const origin = 'https://chat.deepseek.com'
  const messages = []
  const location = { href: page }
  const window = { ReactNativeWebView: { postMessage: (data) => messages.push(data) } }
  window.top = window
  // 构造未超 SHARE_BROWSER_LIMIT 原始长度、但每字节都被 JSON.stringify 膨胀成 6 字符（\u0001）从而超 BRIDGE_TEXT_LIMIT 的负载
  const rawControlText = '\u0001'.repeat(Math.floor(SHARE_BROWSER_LIMIT / 2))
  const script = shareReadScript(page, 'att-1').replace(/^void /, '').replace(/; true;$/, '')
  await runInNewContext(script, {
    window,
    location,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response(rawControlText, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  })
  assert.equal(messages.length, 1)
  assert.deepEqual(readShareBridge(messages[0], origin, page, 'att-1'), { status: 413, body: null })
  void SHARE_BROWSER_LIMIT
})

test('Wave 2 INV-10: settingsStore 读盘并发期用户修改不被覆盖，且 reset 即使部分 erase 抛错仍清完其余隐私键', async () => {
  const backing = new Map([
    [SETTINGS_THEME_KEY, 'light'],
    [COMPACTION_SETTINGS_ENABLED_KEY, 'false'],
    [COMPACTION_SETTINGS_CUSTOM_MODEL_KEY, 'true'],
    [COMPACTION_SETTINGS_MODEL_SOURCE_KEY, 'byok'],
  ])
  let releaseRead
  const slowPort = {
    async read(key) {
      if (key === SETTINGS_THEME_KEY) {
        await new Promise((resolve) => { releaseRead = resolve })
      }
      return backing.get(key) ?? null
    },
    async write(key, raw) {
      backing.set(key, raw)
    },
    async erase(key) {
      if (key === COMPACTION_SETTINGS_ENABLED_KEY) {
        throw new Error('simulated single-key erase failure')
      }
      backing.delete(key)
    },
  }
  useSettingsStore.setState(useSettingsStore.getInitialState())

  // 同时发起两次 attachSettingsPersistence，仅执行一次读盘且在等待期间用户将主题改为 dark
  const p1 = attachSettingsPersistence(slowPort, 'native-store')
  const p2 = attachSettingsPersistence(slowPort, 'native-store')
  dispatchSettings({ type: 'setTheme', theme: 'dark' })
  releaseRead?.()
  await Promise.all([p1, p2])

  assert.equal(settingsStateNow().theme, 'dark', '读盘期间用户的最新选择不得被磁盘旧值 light 覆盖')
  assert.equal(compactionSettingsNow().useCustomModel, true)

  // resetSettingsToDefault 即使 COMPACTION_SETTINGS_ENABLED_KEY 删除失败，仍必须删完后续键
  await resetSettingsToDefault()
  await flushMicrotasks()
  assert.equal(backing.has(SETTINGS_THEME_KEY), false)
  assert.equal(backing.has(COMPACTION_SETTINGS_CUSTOM_MODEL_KEY), false, '即使前一 erase 失败也必须清理后续敏感键')
  assert.equal(backing.has(COMPACTION_SETTINGS_MODEL_SOURCE_KEY), false)
})

test('Wave 2 U8/U11/U12 静态契约确认：思考可复制、防白闪、模型首开初始目录、按压态与 380ms 双击窗口', () => {
  const read = (rel) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
  assert.ok(read('apps/mobile/src/presentation/chat/ThinkingPreview.tsx').includes('<Text selectable'))
  assert.ok(read('packages/ui-native/src/chat/ReplyArea.tsx').includes('hitSlop={{ top: 5, bottom: 5 }}'))
  assert.ok(read('apps/mobile/app/(main)/settings.tsx').includes("const pageReady = page !== 'data' || preparedPages.has(page)"))
  assert.ok(read('apps/mobile/src/presentation/chat/ComposerModelPicker.tsx').includes('initialCatalog'))
  assert.ok(read('apps/mobile/src/presentation/chat/chatDrawerViewModel.ts').includes('TITLE_DOUBLE_TAP_MS = 380'))
})
