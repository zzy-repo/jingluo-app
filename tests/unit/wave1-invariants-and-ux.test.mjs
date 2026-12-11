// [layer: unit | dependencies: none | no network]
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { createChatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { checkSendGuard } = await loadTsModule('apps/mobile/src/presentation/chat/sendGuard.ts')
const { assembleResponsesContext } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const { getSpec } = await loadTsModule('src/services/api/providers.ts')

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('Wave 1 INV-01: registry abort 不提前释放槽位，防止并发穿入与 inFlight 永久泄漏', () => {
  const registry = createChatRoundRegistry()
  let cancel1Count = 0
  let cancel2Count = 0
  const cancel1 = {
    cancelled: false,
    cancel() {
      this.cancelled = true
      cancel1Count += 1
    },
  }
  const cancel2 = {
    cancelled: false,
    cancel() {
      this.cancelled = true
      cancel2Count += 1
    },
  }

  assert.equal(registry.begin('s1', cancel1), true)
  assert.equal(registry.isActive('s1'), true)

  // 第一次 abort 触发取消，但条目在 end('s1') 前依然占位
  assert.equal(registry.abort('s1'), true)
  assert.equal(cancel1Count, 1)
  assert.equal(registry.isActive('s1'), true)
  // 重复 abort 幂等返回 false，不二次触发 cancel
  assert.equal(registry.abort('s1'), false)
  assert.equal(cancel1Count, 1)

  // R1 尚未 end('s1') 前，R2 绝对不能穿入
  assert.equal(registry.begin('s1', cancel2), false)
  assert.equal(cancel2Count, 0)

  // R1 真正收尾调用 end('s1') 后，槽位彻底释放，无 inFlight 泄漏
  registry.end('s1')
  assert.equal(registry.isActive('s1'), false)
  assert.equal(registry.begin('s1', cancel2), true)
  registry.end('s1')
  assert.equal(registry.isActive('s1'), false)
})

test('Wave 1 INV-02: 切出再切回正在生成的会话时自动重挂流式增量，完成后自动刷新到终态', async () => {
  const bus = createChatStreamBus()
  const sessionId = 's-bg-stream'
  const roundId = 'round-1'
  const streamingSession = {
    id: sessionId,
    title: '后台流式会话',
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'u1',
    messages: [
      { id: 'u1', role: 'user', content: '你好', parentId: null, selectedChildId: 'a1', createdAt: 1 },
      { id: 'a1', role: 'assistant', status: 'streaming', blocks: [{ type: 'text', text: '前两字' }], parentId: 'u1', createdAt: 2 },
    ],
  }
  const terminalSession = {
    ...streamingSession,
    updatedAt: 5,
    messages: [
      streamingSession.messages[0],
      { id: 'a1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '前两字后半句完结' }], parentId: 'u1', createdAt: 2 },
    ],
  }
  let currentDisk = streamingSession

  // 模拟后台流已运行并产出一段缓冲正文与思考
  bus.startRound(sessionId, roundId)
  bus.emit('前两字后半', 'delta', { sessionId, roundId })
  bus.emit('推理过程', 'reasoning', { sessionId, roundId })

  let clockMs = 100
  let scheduledTick = null
  const core = createChatScreenCore({
    sessionId,
    clock: { now: () => clockMs },
    ids: { next: () => 'id-next' },
    schedule: (_ms, tick) => {
      scheduledTick = tick
      return () => { scheduledTick = null }
    },
    stream: {
      subscribe: (listener, rid, sid) => bus.subscribe((text, kind) => listener({ kind, text }), rid, sid),
      getActiveRound: (sid) => bus.getActiveRound(sid),
      subscribeCompletion: (sid, listener) => bus.subscribeCompletion(sid, listener),
    },
    checkpoints: { recoverInterruptedCheckpoints: async () => ({ kind: 'clean' }) },
    useCases: {
      load: async () => ({ ok: true, session: currentDisk }),
      send: async () => ({ ok: false, code: 'unused', message: 'unused', retryable: false }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: false, code: 'unused', message: 'unused', retryable: false }),
      switchVersion: async () => ({ ok: false, code: 'unused', message: 'unused' }),
    },
  })

  await core.boot()
  // 重挂后界面立即处于流式状态、展示最新缓冲正文与思考内容
  assert.equal(core.getSnapshot().streaming, true)
  assert.equal(core.getSnapshot().messages[1].text, '前两字后半')
  assert.equal(core.getLiveReasoning()?.text, '推理过程')

  // 继续接收实时增量并触发 30ms 调度帧
  bus.emit('句', 'delta', { sessionId, roundId })
  clockMs += 50
  scheduledTick?.()
  assert.equal(core.getLiveMessage()?.text, '前两字后半句')

  // 后台完成落盘并广播完成，挂载中的 core 自动刷新到终态
  currentDisk = terminalSession
  bus.finishRound(sessionId, roundId)
  await flushMicrotasks()

  assert.equal(core.getSnapshot().streaming, false)
  assert.equal(core.getSnapshot().messages[1].status, 'done')
  assert.equal(core.getSnapshot().messages[1].text, '前两字后半句完结')
  core.dispose()
})

test('Wave 1 P3/P4/P5 + INV-03B + INV-06: 重复建表跳过冗余写入、索引查中断、原子置顶与窄写切分支不抹标题', async () => {
  const driver = createMemorySqliteDriver()
  let tick = 1000
  await applySqliteSchema(driver, { now: () => tick })
  const firstStamp = await (await driver.prepare("SELECT updated_at FROM schema_tables WHERE table_name = 'sessions'")).get()
  assert.equal(firstStamp?.updated_at, 1000)

  // P3：第二次无 options.now 冷启动，版本一致则不重写 schema_tables.updated_at
  tick = 9999
  await applySqliteSchema(driver)
  const secondStamp = await (await driver.prepare("SELECT updated_at FROM schema_tables WHERE table_name = 'sessions'")).get()
  assert.equal(secondStamp?.updated_at, 1000)

  const repo = createSqliteSessionRepository(driver, { now: () => 2000 })
  const session = {
    id: 's-branch',
    title: '初始标题',
    createdAt: 10,
    updatedAt: 20,
    rootMessageId: 'u1',
    messages: [
      { id: 'u1', role: 'user', content: '问题', files: [], parentId: null, selectedChildId: 'a1', createdAt: 10 },
      { id: 'a1', role: 'assistant', status: 'streaming', blocks: [{ type: 'text', text: '版本1' }], parentId: 'u1', createdAt: 15 },
      { id: 'a2', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '版本2' }], parentId: 'u1', createdAt: 18 },
    ],
  }
  await repo.saveSession(session)

  // P5：首次与二次（纯索引）调用 loadInterruptedReplySessionIds 均精准命中
  assert.deepEqual(await repo.loadInterruptedReplySessionIds(), ['s-branch'])
  assert.deepEqual(await repo.loadInterruptedReplySessionIds(), ['s-branch'])

  // 外部重命名 + 原子置顶（P4 + INV-03B）
  await repo.renameSession('s-branch', '已重命名标题')
  await repo.pinSession('s-branch', 5555)

  // 原子窄写切分支（P4 + INV-06）：只改 selectedChildId 与 activeTip，不动标题、置顶与其余消息内容
  await repo.updateSelectedChild('s-branch', 'u1', 'a2', 'a2')
  const loaded = await repo.loadSession('s-branch')
  assert.equal(loaded?.title, '已重命名标题')
  assert.equal(loaded?.pinnedAt, 5555)
  assert.equal(loaded?.messages.find((m) => m.id === 'u1')?.selectedChildId, 'a2')
  assert.equal(loaded?.messages.find((m) => m.id === 'a1')?.blocks?.[0]?.text, '版本1')

  // 切到已完成分支后，再把 a1 终态落盘，纯索引查询立即可见清空
  await repo.saveSession({
    ...loaded,
    messages: loaded.messages.map((m) => (m.id === 'a1' ? { ...m, status: 'done' } : m)),
  })
  assert.deepEqual(await repo.loadInterruptedReplySessionIds(), [])
})

test('Wave 1 INV-04: assembleResponsesContext 按 sessionId 异步读取自定义提示词不串台', async () => {
  const promptsBySession = new Map([
    ['session-A', '你是会话A专属助手'],
    ['session-B', '你是会话B专属助手'],
  ])
  const result = await assembleResponsesContext(
    {
      readCustomPrompt: async (sessionId) => promptsBySession.get(sessionId ?? '') ?? '',
    },
    {
      context: {
        sessionId: 'session-A',
        history: [],
        question: { id: 'u1', role: 'user', content: '你好', createdAt: 1 },
      },
      switches: { thinking: false, search: false, model: 'deepseek-v4.1-flash' },
    },
    {
      baseUrl: 'https://gateway.example.invalid/v1',
      protocol: 'openai',
      auth: 'bearer',
      model: 'deepseek-v4.1-flash',
      providerKind: 'ours',
    },
    'session-A',
  )
  const serialized = JSON.stringify(result.assembled.segments)
  assert.ok(
    serialized.includes('你是会话A专属助手'),
    '应携带会话 A 的提示词',
  )
  assert.equal(
    serialized.includes('你是会话B专属助手'),
    false,
    '不得混入会话 B 的提示词',
  )
})

test('Wave 1 INV-07: sendGuard 对不支持的协议（如 anthropic）在落库前显式拦截', () => {
  const verdict = checkSendGuard({
    updateRequired: false,
    authenticated: true,
    apiKey: 'sk-valid-test-key-123456',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-3-5-sonnet',
    spec: getSpec('anthropic'),
    unsupportedProtocol: true,
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'protocol_unsupported')
  assert.equal(verdict.action, 'models')
})

test('Wave 1 U6/U7: 文本草稿写盘 300ms 尾防抖，dispose/submit 立即冲刷且 guardChecking 态准确暴露', async () => {
  const savedLog = []
  let releaseGuard
  let submittedCallbacks = 0
  const core = createChatScreenCore({
    sessionId: 's-draft',
    clock: { now: () => 100 },
    ids: { next: (() => { let n = 0; return () => `id-${++n}` })() },
    draft: {
      load: async () => null,
      restoreAttachments: () => {},
      save: async (text) => { savedLog.push(text) },
    },
    sendGuard: {
      check: () => new Promise((resolve) => { releaseGuard = resolve }),
    },
    checkpoints: { recoverInterruptedCheckpoints: async () => ({ kind: 'clean' }) },
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: async () => ({ ok: false, code: 'cancelled', message: 'cancelled', retryable: false }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: false, code: 'unused', message: 'unused', retryable: false }),
      switchVersion: async () => ({ ok: false, code: 'unused', message: 'unused' }),
    },
  })
  await core.boot()
  core.actions.draftChange('你')
  core.actions.draftChange('你好')
  core.actions.draftChange('你好呀')
  // 防抖窗口内不会同步连写 3 次磁盘
  assert.equal(savedLog.length, 0)

  // 点发送立刻 flush 最新草稿，并进入 guardChecking，且尚未触发收键盘回调
  core.actions.submit(() => { submittedCallbacks += 1 })
  await Promise.resolve()
  assert.deepEqual(savedLog, ['你好呀'])
  assert.equal(core.getSnapshot().guardChecking, true)
  assert.equal(submittedCallbacks, 0)

  // 守卫拦截时不触发 onSubmitted 收键盘，且退出 guardChecking
  releaseGuard({ ok: false, code: 'no_api_key', message: '缺少 Key', actionLabel: '去设置', action: 'models' })
  await flushMicrotasks()
  assert.equal(core.getSnapshot().guardChecking, undefined)
  assert.equal(submittedCallbacks, 0)

  // 改稿后直接 dispose，必须立刻 flush 不丢稿
  core.actions.draftChange('最后一句')
  assert.equal(savedLog.length, 1)
  core.dispose()
  assert.deepEqual(savedLog, ['你好呀', '最后一句'])
})

test('Wave 1 零新增 UI 静态契约：保持零 useState、外层 View 防误触、原生常开 scrollEnabled 与键盘下滑收起', () => {
  const read = (rel) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
  const composer = read('apps/mobile/src/presentation/chat/ChatComposer.tsx')
  const workbench = read('apps/mobile/src/presentation/chat/ChatWorkbench.tsx')
  const drawer = read('apps/mobile/src/presentation/chat/ChatDrawer.tsx')
  const bubble = read('packages/ui-native/src/components/ChatBubble.tsx')

  assert.equal(/useState\s*\(/.test(composer), false, 'ChatComposer 不得含 useState(')
  assert.equal(/useState\s*\(/.test(workbench), false, 'ChatWorkbench 不得含 useState(')
  assert.ok(composer.includes('<View style={[styles.cardShadow, cardShadow]}>'), '输入卡外层应为 View 而非整卡 Pressable')
  assert.ok(composer.includes('minHeight: textareaMinHeight'), '原生输入框 minHeight 应固定基准最小高防止只长不缩棘轮')
  assert.ok(workbench.includes('keyboardDismissMode={listKeyboardDismissMode()}'), '消息列表应支持滑动收键盘')
  assert.ok(drawer.includes('keyboardDismissMode={listKeyboardDismissMode()}'), '抽屉列表应支持滑动收键盘')
  assert.ok(workbench.includes('onContentSizeChange={handleListContentSizeChange}'), '流式长文应支持自动跟底')
  assert.ok(bubble.includes('<ImagePreviewOverlay'), '聊天图片预览应复用 ImagePreview 组件')
})
