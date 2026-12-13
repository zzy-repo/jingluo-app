// [layer: unit | dependencies: none | no build, browser, network or Android]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { createRoot, jsx, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { fixtureUrl, inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'
import { pinLocale } from '../helpers/locale.mjs'

const reactStub = fixtureUrl('domain06-07/mini-react.mjs')
installTsResolve({
  stubs: {
    '@jingluo/ui-native': inlineModule(
      "export const SiteThumbnails = 'site-thumbnails'; export const pickTokens = () => ({ space: {}, radius: {}, layout: {} })",
    ),
  },
  onResolve: (specifier, { parentURL }) =>
    (parentURL?.endsWith('/useChatReplyExtras.tsx') || parentURL?.endsWith('/useChatHistoryWindow.ts')) &&
    (specifier === 'react' || specifier === 'react/jsx-runtime')
      ? reactStub
      : undefined,
})
installEndpointsGlobals()

const { useSettings } = await loadTsModule('src/services/settings.ts')
pinLocale(useSettings)

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const cache = await loadTsModule('apps/mobile/src/presentation/chat/chatSessionCache.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { createWorkbenchState, reduceWorkbench, selectWorkbench } = await loadTsModule(
  'apps/mobile/src/presentation/chat/chatScreenModel.ts',
)
const { useChatReplyExtras } = await loadTsModule('apps/mobile/src/presentation/chat/useChatReplyExtras.tsx')
const { useChatHistoryWindow } = await loadTsModule('apps/mobile/src/presentation/chat/useChatHistoryWindow.ts')
const { BOTTOM_REVEAL_FADE_MS } = await loadTsModule('apps/mobile/src/presentation/chat/useInitialBottomReady.ts')
const models = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRuntime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const appConfig = (await loadTsModule('apps/mobile/app.config.ts')).default

const readRepoFile = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

test('P0-1: MessageTokenUsageEntry 拆分为行内轻量 Trigger 与工作台单例 SheetHost，控制器状态开合幂等', () => {
  const entrySrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/MessageTokenUsageEntry.tsx'))
  const workbenchSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'))

  assert.match(entrySrc, /export const createMessageTokenUsageSheetController/)
  assert.match(entrySrc, /export function MessageTokenUsageTrigger/)
  assert.match(entrySrc, /export function MessageTokenUsageSheetHost/)
  // Trigger 本体不得包含 Modal 或 PanResponder.create
  const triggerSlice = entrySrc.slice(
    entrySrc.indexOf('export function MessageTokenUsageTrigger'),
    entrySrc.indexOf('export function MessageTokenUsageSheetHost'),
  )
  assert.doesNotMatch(triggerSlice, /<Modal\b|PanResponder\.create/)

  // ChatWorkbench 行内挂 Trigger，底部仅挂 1 处 SheetHost，不再在每条回复行挂完整 MessageTokenUsageEntry
  assert.equal((workbenchSrc.match(/<MessageTokenUsageTrigger\b/g) ?? []).length, 1)
  assert.equal((workbenchSrc.match(/<MessageTokenUsageSheetHost\b/g) ?? []).length, 1)
  assert.doesNotMatch(workbenchSrc, /<MessageTokenUsageEntry\b/)
})

test('P0-2: FlashList 区分 user/assistant 回收池，隔离行级可见态与稳定 renderText，且正文输出阶段停掉 1s 计时器', async (t) => {
  const workbenchSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'))
  const indexSrc = stripComments(readRepoFile('apps/mobile/app/index.tsx'))

  assert.match(workbenchSrc, /getItemType=\{\(item:\s*MessageItemView\)\s*=>\s*\(item\.role === 'user' && item\.id === editingId \? 'user-editing' : item\.role\)\}/)
  assert.match(workbenchSrc, /const createViewabilityStore = \(\):\s*ViewabilityStore =>/)
  assert.match(workbenchSrc, /const MemoHistoryRow = memo\(/)
  assert.match(workbenchSrc, /const getStableRenderText =/)
  assert.doesNotMatch(workbenchSrc, /useState/)

  // 首页在 core 存在时把流式行计时完全下沉给 ActiveReplyRow，不在顶层重复跑每秒刷新
  assert.match(indexSrc, /streamingMessageId:\s*core !== null \? null : view\.streamingMessageId/)

  // 行为验证：首字等待期（activeText === ''）每秒唤醒以推进等待阶梯；一旦普通正文开始输出（无 liveReasoning），1s 定时器立即停表
  const START = 1_700_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  let renders = 0
  const Probe = (view) => {
    renders += 1
    return jsx('probe', { read: useChatReplyExtras(view).replyExtras })
  }
  let state = reduceWorkbench(createWorkbenchState(), { type: 'snapshotLoaded', session: null })
  state = reduceWorkbench(state, {
    type: 'chat',
    event: {
      type: 'submit',
      nowMs: START,
      requestId: 'req-1',
      userMessageId: 'u-1',
      assistantMessageId: 'a-1',
      text: 'hello',
    },
  })
  const root = createRoot(Probe, selectWorkbench(state, { ready: true }))
  t.after(() => unmount(root))
  await settle(root)
  const rendersDuringWaitStart = renders
  t.mock.timers.tick(3_000)
  await settle(root)
  assert.ok(renders > rendersDuringWaitStart, '首字等待阶段仍须按秒推进等待时间')

  // 首字到达并刷出可见正文（且无 liveReasoning）：后续时间流逝不再触发 1Hz 重渲染
  state = reduceWorkbench(state, {
    type: 'chat',
    event: { type: 'delta', requestId: 'req-1', messageId: 'a-1', epoch: state.chat.epoch, text: '首段正文', nowMs: Date.now() },
  })
  state = reduceWorkbench(state, {
    type: 'chat',
    event: { type: 'tick', nowMs: Date.now() + 40 },
  })
  root.props = selectWorkbench(state, { ready: true })
  root.dirty = true
  await settle(root)
  const rendersAfterTextStarted = renders
  t.mock.timers.tick(5_000)
  await settle(root)
  assert.equal(renders, rendersAfterTextStarted, '无思考流的正文输出阶段不得再每秒唤醒组件')
})

test('P0-3: loadSessionMeta 仅查 sessions 单行信封元数据，零 messages / message_blocks 读取，且与改名置顶保持一致', async () => {
  const baseDriver = createMemorySqliteDriver()
  await applySqliteSchema(baseDriver, { now: () => 1_000 })

  const executedSql = []
  const spiedDriver = {
    ...baseDriver,
    async prepare(sql) {
      executedSql.push(sql)
      return baseDriver.prepare(sql)
    },
  }
  const store = createMobileSessionStore(spiedDriver, { now: () => 1_000 })
  await store.saveSession({
    id: 's-long',
    title: '初始长会话',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'u1',
    messages: [
      userMessage('u1', '第一问', null, 'a1'),
      reply('a1', '第一答'.repeat(400), 'u1'),
    ],
  })

  executedSql.length = 0
  const meta1 = await store.loadSessionMeta('s-long')
  assert.deepEqual(meta1, { title: '初始长会话' })
  assert.equal('pinnedAt' in meta1, false, '未置顶时不带 undefined pinnedAt 键')
  assert.equal(
    executedSql.some((sql) => /\bmessages\b|\bmessage_blocks\b|\bmessage_attachments\b/i.test(sql)),
    false,
    `loadSessionMeta 不得扫描消息或内容块表，实际执行 SQL: ${executedSql.join(' | ')}`,
  )

  await store.renameSession('s-long', '抽屉新标题')
  await store.pinSession('s-long', 9_876)
  const meta2 = await store.loadSessionMeta('s-long')
  assert.deepEqual(meta2, { title: '抽屉新标题', pinnedAt: 9_876 })
  assert.equal(await store.loadSessionMeta('missing-id'), undefined)

  const wiringSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/chatScreenWiring.ts'))
  assert.match(wiringSrc, /typeof store\.loadSessionMeta === 'function'\s*\?\s*store\.loadSessionMeta\(current\.id\)/)
})

test('P0-4 & P0-5: _layout 消除装配前冗余恢复调用，后台会话预热逐条让出空闲帧，WhaleFallRichBody 视口同步带精确依赖数组', async () => {
  const layoutSrc = stripComments(readRepoFile('apps/mobile/app/_layout.tsx'))
  const recoveryCalls = layoutSrc.match(/runStartupRecovery\s*\(/g) ?? []
  assert.equal(recoveryCalls.length, 1, '_layout.tsx 只应在注册恢复端口后调用 1 次 runStartupRecovery')

  const richBodySrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/WhaleFallRichBody.tsx'))
  assert.match(
    richBodySrc,
    /useLayoutEffect\(\(\)\s*=>\s*\{[\s\S]*?setSliceViewportRange[\s\S]*?\},\s*\[handle,\s*rawHandle,\s*blockCount,\s*sliceCount\]\)/,
  )

  const scope = {}
  const events = []
  await cache.prefetchCachedSessions(
    scope,
    ['new', '', 's1', 's2', 's3'],
    async (id) => {
      events.push(`load:${id}`)
      return { id, title: id, createdAt: 1, updatedAt: 2, rootMessageId: null, messages: [] }
    },
    8,
    {
      initialDelay: async () => { events.push('initial-yield') },
      yieldBetween: async () => { events.push('slice-yield') },
    },
  )
  assert.deepEqual(events, [
    'initial-yield',
    'load:s1',
    'slice-yield',
    'load:s2',
    'slice-yield',
    'load:s3',
  ])
})

test('P1-1 & P1-2: Android 配置 softwareKeyboardLayoutMode=resize 避免与 KeyboardAvoidingView 双重让位，编辑态复用底部输入栏且隐藏附件工具，ChatDrawer 搜索零重建 SectionList', () => {
  assert.equal(appConfig.android.softwareKeyboardLayoutMode, 'resize')

  const workbenchSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'))
  const composerSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatComposer.tsx'))
  assert.doesNotMatch(workbenchSrc, /inputGutterHidden/)
  assert.match(workbenchSrc, /<ChatComposer[\s\S]*?editing=\{/)
  assert.match(composerSrc, /props\.attachmentTray !== undefined/)
  assert.doesNotMatch(composerSrc, /!editingMode && props\.attachmentTray/)
  assert.doesNotMatch(composerSrc, /\{editingMode \? null : \(/)
  assert.match(composerSrc, /CHAT_TOOL_IDS\.chatToolAttachmentPanel/)

  const drawerSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatDrawer.tsx'))
  assert.match(drawerSrc, /key=\{hasRows \? 'rows' : 'empty'\}/)
  assert.doesNotMatch(drawerSrc, /key=\{`\$\{hasRows\}:\$\{filter\}`\}/)
  assert.match(drawerSrc, /useDeferredValue/)
})

test('P1-3: 自动标题/改名经 patchCachedSessionMeta 实时同步活跃 ChatScreenCore 标题，且停止截断优先走 saveRoundChanges 窄写口', async () => {
  const scope = {}
  const initialSession = {
    id: 's-live',
    title: '新对话',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'u1',
    messages: [userMessage('u1', '帮我总结代码架构', null, 'a1'), reply('a1', '好的，如下：', 'u1')],
  }
  cache.setCachedSession(scope, initialSession)

  const core = createChatScreenCore({
    sessionId: 's-live',
    preloadedSession: {
      peek: () => cache.getCachedSession(scope, 's-live'),
      consume: () => {},
    },
    clock: { now: () => 3_000 },
    ids: { next: () => 'id-1' },
    subscribeSessionMeta: (listener) => cache.subscribeCachedSessionMeta(scope, listener),
    useCases: {
      load: async () => ({ ok: true, session: cache.getCachedSession(scope, 's-live') ?? initialSession }),
      send: async () => ({ ok: true, session: initialSession, round: {} }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: true, session: initialSession }),
      switchVersion: async () => ({ ok: true, session: initialSession }),
    },
  })
  assert.equal(core.getSnapshot().title, '新对话')

  // 模拟自动标题生成或抽屉手动重命名完成
  cache.patchCachedSessionMeta(scope, 's-live', { title: '代码架构总结', hasPinnedAt: true, pinnedAt: 5_555 })
  assert.equal(core.getSnapshot().title, '代码架构总结')
  assert.equal(core.getSnapshot().session?.title, '代码架构总结')
  assert.equal(core.getSnapshot().session?.pinnedAt, 5_555)

  // 负向对照：别的会话改名不应污染当前活跃会话
  cache.patchCachedSessionMeta(scope, 's-other', { title: '无关会话' })
  assert.equal(core.getSnapshot().title, '代码架构总结')
  core.dispose()

  const wiringSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/chatScreenWiring.ts'))
  const narrowSaves = wiringSrc.match(/typeof store\.saveRoundChanges === 'function'/g) ?? []
  assert.ok(narrowSaves.length >= 2, 'clampRoundToText 与附件发送停止截断均应优先走 saveRoundChanges 窄写口')
})

test('P1-4: 首页跳二级页统一立即卸载抽屉防透明蒙版残影，且编辑态由底部 ChatComposer 统一接管不触发列表行重渲染', () => {
  const indexSrc = stripComments(readRepoFile('apps/mobile/app/index.tsx'))
  const openSettingsBody = indexSrc.slice(indexSrc.indexOf('const openDrawerSettings ='), indexSrc.indexOf('const go ='))
  const goBody = indexSrc.slice(indexSrc.indexOf('const go ='), indexSrc.indexOf('const alreadyOnNewConversation ='))
  assert.doesNotMatch(openSettingsBody, /drawer\.dismissNow\(\)/, '从侧边栏打开设置保持侧边栏挂载，以便关闭设置后原路返回侧边栏')
  assert.match(goBody, /if \(!persistentSidebar && drawer\.mounted\) drawer\.dismissNow\(\)/)
  assert.doesNotMatch(goBody, /drawer\.closeDrawer\(\)/)

  const workbenchSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'))
  assert.match(workbenchSrc, /onChangeDraft:\s*props\.actions\.changeEditDraft/)
  assert.match(workbenchSrc, /props\.actions\.cancelEdit\(\)/)
  assert.match(workbenchSrc, /props\.actions\.commitEdit\(editingId,\s*view\.editing\.draft\)/)
  assert.doesNotMatch(workbenchSrc, /editingDraftCacheRef/)
})

test('P2-1 & P2-2: revealAllHistory 合并多页历史为单次批量提交，首屏贴底 90ms 渐显，且 ComposerModelPicker 前置测量锚点坐标', async (t) => {
  assert.equal(BOTTOM_REVEAL_FADE_MS, 90)
  const pickerSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ComposerModelPicker.tsx'))
  assert.match(pickerSrc, /button\.measureInWindow\(\(anchorX,\s*anchorY,\s*anchorWidth\)\s*=>\s*\{[\s\S]*?applyMenuPosition\(computeMenuPosition\(anchorX,\s*anchorY,\s*anchorWidth\)\)[\s\S]*?setExpanded\(true\)/)

  // 构造 5 页历史磁盘分页（每页 2 条，时间顺序 p5 -> p4 -> p3 -> p2 -> p1 -> initial）
  const diskPages = [
    [{ id: 'm9' }, { id: 'm10' }],
    [{ id: 'm7' }, { id: 'm8' }],
    [{ id: 'm5' }, { id: 'm6' }],
    [{ id: 'm3' }, { id: 'm4' }],
    [{ id: 'm1' }, { id: 'm2' }],
  ]
  let cursor = 0
  const initialMessages = [{ id: 'm11' }, { id: 'm12' }]
  let api
  let renderCommits = 0
  const root = createRoot(() => {
    renderCommits += 1
    api = useChatHistoryWindow(
      initialMessages,
      's-paged',
      async () => (cursor < diskPages.length ? diskPages[cursor++] : []),
      false,
    )
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)

  const beforeRevealRenders = renderCommits
  await api.revealAllHistory()
  await settle(root)
  const revealRenderDelta = renderCommits - beforeRevealRenders

  assert.deepEqual(
    api.visibleMessages.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12'],
  )
  assert.equal(api.hasMoreHistory, false)
  assert.ok(
    revealRenderDelta <= 3,
    `5 页历史拉取应合并为单次状态提交（预期渲染增量 <= 3，实际 ${revealRenderDelta}）`,
  )
})

test('P2-3: ChatComposer 窄屏紧凑胶囊与单容器纵向堆叠浮层无重叠，且 Models 凭证保存/探测自动 trim 首尾空白与换行', async () => {
  const composerSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatComposer.tsx'))
  const classicComposerSrc = stripComments(readRepoFile('apps/mobile/src/presentation/chat/ChatComposerClassic.tsx'))
  assert.match(composerSrc, /COMPACT_TOOLBAR_BREAKPOINT = (?:390|400)/)
  assert.match(classicComposerSrc, /COMPACT_TOOLBAR_BREAKPOINT = 390/)
  assert.doesNotMatch(composerSrc, /flexBasis:\s*compact \? 68/)
  assert.match(composerSrc, /adjustsFontSizeToFit/)
  assert.match(composerSrc, /minimumFontScale=\{0\.7[26]\}/)
  assert.match(composerSrc, /styles\.floatingBannerStack/)
  assert.doesNotMatch(composerSrc, /marginBottom:\s*showBlockedHint \? 34/)
  assert.doesNotMatch(composerSrc, /useState\s*\(/)

  const modelsScreenSrc = stripComments(readRepoFile('apps/mobile/src/presentation/models/ModelsScreen.tsx'))
  assert.match(modelsScreenSrc, /onBlur=\{\(\)\s*=>\s*\{\s*const trimmed = props\.value\.trim\(\)/)

  // 运行时行为验证：粘贴首尾空格与换行的 baseUrl / model / apiKey 在确认保存时全部自动 trim 并回写干净草稿
  let state = models.createModelsState()
  state = models.reduceModels(state, { type: 'open-row', row: 'thirdparty' })
  state = models.reduceModels(state, {
    type: 'edit-draft',
    row: 'thirdparty',
    patch: {
      baseUrl: '  https://relay.example.com/v1 \n',
      model: '  gpt-4o-mini\t',
      apiKey: '  sk-test-trimmed-secret\r\n',
    },
  })
  const savedPayloads = []
  const outcome = await modelsRuntime.runModelsConfirm(
    state,
    (event) => { state = models.reduceModels(state, event) },
    {
      saveSource: async (input) => {
        savedPayloads.push(input)
        return { ok: true }
      },
    },
  )
  assert.equal(outcome.status, 'saved')
  assert.deepEqual(savedPayloads, [
    {
      sourceId: 'thirdparty',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-trimmed-secret',
    },
  ])
  const afterView = models.modelsScreenView(state)
  assert.equal(afterView.subPage.draft.baseUrl, 'https://relay.example.com/v1')
  assert.equal(afterView.subPage.draft.model, 'gpt-4o-mini')
  assert.equal(afterView.subPage.draft.apiKey, '', '保存成功后草稿中的明文 Key 必须清空')
})
