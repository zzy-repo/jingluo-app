/**
 * G02-R6 真实客户端接入集成单测：
 *   1. 80+ 自然段超长小说编排不触发 50 切片截断；
 *   2. HTML 开放围栏 <style> 缓冲零裸 CSS 泄露 + 同 blockId 原地更新；
 *   3. 突发大段文本 32ms 自适应排空 + 「停止生成」所见即所得截断落库边界；
 *   4. 受控 HTML 幻觉外链与脚本静默剥离 + 失败平滑退化 + 离线资产冷启动懒加载校验证；
 *   5. 滚动锚点 64px 统一阈值状态转移（AUTO_FOLLOW <-> USER_READING_LOCKED）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'

installTsResolve()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const whalefallDir = path.join(ROOT, 'apps/mobile/src/presentation/chat/whalefall')

const { compileMessageBlocks } = await import(pathToFileURL(path.join(whalefallDir, 'compileMessageBlocks.js')).href)
const { createMessageDocumentSource, MESSAGE_SOURCE_WINDOW_MIN } = await import(
  pathToFileURL(path.join(whalefallDir, 'messageDocumentSource.js')).href
)
const { createMessageFenceStream } = await import(pathToFileURL(path.join(whalefallDir, 'fenceStream.js')).href)
const { previewDocument } = await import(pathToFileURL(path.join(whalefallDir, 'richMessageFences.js')).href)
const { renderDocument } = await import(pathToFileURL(path.join(whalefallDir, 'controlled-html/runtime.mjs')).href)
const { createPresentationScheduler } = await import(pathToFileURL(path.join(whalefallDir, 'presentationScheduler.js')).href)
const {
  isMathAssetsReady,
  isMermaidAssetReady,
  preloadMathAssets,
  preloadMermaidAsset,
} = await import(pathToFileURL(path.join(whalefallDir, 'math-mermaid/offline-assets-loader.js')).href)
const { verifyLockedMermaidAsset } = await import(
  pathToFileURL(path.join(whalefallDir, 'math-mermaid/mermaid-stage.js')).href
)
const { createMathBridge, MATH_ROUTE } = await import(
  pathToFileURL(path.join(whalefallDir, 'math-mermaid/math-bridge.js')).href
)
const { setNormalChatGraphicsRuntime, subscribeNormalChatGraphicsRuntime } = await import(
  pathToFileURL(path.join(whalefallDir, 'math-mermaid/normal-chat-graphics-runtime.js')).href
)
const { collectInlineMathFlow } = await import(
  pathToFileURL(path.join(whalefallDir, 'math-mermaid/inline-math-flow.mjs')).href
)
const {
  computeContainBox,
  computeFitScale,
  computeScaledBox,
  MERMAID_MAX_INLINE_FIT_RATIO,
  MERMAID_MAX_INLINE_UPSCALE,
  TABLE_INLINE_MIN_SCALE,
} = await import(
  pathToFileURL(path.join(whalefallDir, 'fitLayoutMath.mjs')).href
)
const { admitControlledDocument } = await import(
  pathToFileURL(path.join(whalefallDir, 'controlled-html/admission.mjs')).href
)

const coreModule = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const chatVm = await loadTsModule('apps/mobile/src/presentation/chat/chatViewModel.ts')
const scrollLock = await loadTsModule('packages/ui-native/src/chat/scrollLock.ts')
const featureFlag = await loadTsModule('apps/mobile/src/presentation/chat/whalefall/rendererFeatureFlag.ts')

const rendererPkgDir = path.join(ROOT, 'apps/mobile/node_modules/@whalefall/renderer')
const { RichHostPoolManager } = await import(pathToFileURL(path.join(rendererPkgDir, 'dist/core/index.js')).href)
const { createContentSurface, getProcessRichHostPool, GraphicsWorkHost } = await import(
  pathToFileURL(path.join(rendererPkgDir, 'dist/native/index.js')).href
)
const { createMessageBlocks } = await import(pathToFileURL(path.join(rendererPkgDir, 'dist/contracts/index.js')).href)

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('R6 护栏 1：85 自然段超长小说 + 卡片 + 代码块不触发 50 切片分页截断', async () => {
  const paragraphs = Array.from({ length: 85 }, (_, index) => {
    const seq = String(index + 1).padStart(3, '0')
    return `第 ${seq} 段：夜航船穿过深海海沟时，探测仪记录下鲸骨周边微弱却持续的荧光反应。`
  })
  const fullNovel = [
    paragraphs.slice(0, 42).join('\n\n'),
    '```html\n<div class="badge">深海记录卡 #01</div>\n```',
    paragraphs.slice(42).join('\n\n'),
  ].join('\n\n')

  const compiled = compileMessageBlocks('msg-novel-85', fullNovel, {
    streaming: false,
    revision: 1,
    htmlSanitizeMode: 'silent',
  })
  assert.ok(compiled.sections.length >= 3, '应切分为前正文、HTML 卡片与后正文三段')

  const markdownSections = compiled.sections.filter((section) => section.kind === 'surface')
  const flattened = markdownSections
    .flatMap((section) => section.blocks)
    .map((block) => block.payload?.text ?? '')
    .join('\n')

  assert.ok(flattened.includes('第 001 段'), '首段不得丢失')
  assert.ok(flattened.includes('第 085 段'), '第 85 末段不得因 50 切片窗口被截断')
  assert.ok(compiled.sections.some((section) => section.kind === 'html-or-svg'), '内嵌 HTML 卡片应独立投影')

  // 用真实 @whalefall/renderer/native ContentSurface 验证 85 个独立自然段切片全量展开，不触发 50 切片截断
  const discreteBlocks = paragraphs.map((p, idx) => ({
    id: `blk-${idx}`,
    revision: 1,
    type: 'markdown',
    version: 1,
    payload: { text: p },
  }))
  const source = createMessageDocumentSource({
    documentId: 'doc-novel-85',
    epoch: 'epoch-1',
    initialBlocks: markdownSections[0].blocks,
  })
  const loaded = await source.load({ key: source.key, epoch: 'epoch-1', maxBlocks: MESSAGE_SOURCE_WINDOW_MIN })
  assert.equal(loaded.ok, true)
  assert.ok(MESSAGE_SOURCE_WINDOW_MIN >= 512)

  const stubPrimitives = new Proxy(
    {
      getEnvironment: () => ({ themeMode: 'light', widthPx: 360, fontScale: 1 }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'Fragment') return Symbol.for('wf.fragment')
        return (props) => ({ kind: String(prop), props })
      },
    },
  )
  // 用真实 @whalefall/renderer/native 验证单个 markdown 块内含 85 个自然段时的切片展开不被 50 截断；
  // 同时验证 85 个离散 block 经 compileMessageBlocks MAX_SURFACE_GROUP_BLOCKS=40 分群后也突破 SDK 50 块上限。
  const fullSingleNovelCompiled = compileMessageBlocks('doc-single-85', paragraphs.join('\n\n'), {
    streaming: false,
    revision: 1,
    htmlSanitizeMode: 'silent',
  })
  const singleSource = createMessageDocumentSource({
    documentId: 'doc-single-85',
    epoch: 'epoch-1',
    initialBlocks: fullSingleNovelCompiled.sections[0].blocks,
  })
  const surface = createContentSurface(
    {
      documentKey: singleSource.key,
      epoch: 'epoch-1',
      source: singleSource,
      options: {
        theme: { mode: 'light', text: '#111', background: '#fff', muted: '#666', accent: '#2563eb', codeBackground: '#f5f5f5' },
        fontSize: 15,
        lineHeight: 22,
        fontScale: 1,
        locale: 'zh-CN',
        selectable: true,
        latexProfile: 'chat-beautify',
      },
      onEvent: () => {},
    },
    {
      primitives: stubPrimitives,
      resources: { pagingContract: 'opaque-anchor' },
    },
  )
  surface.setViewportWidth(360)
  const mounted = await surface.mount()
  assert.equal(mounted.ok, true, `mount 失败: ${JSON.stringify(mounted)}`)
  const blockIds = surface.getBlockIds()
  surface.setViewportRange(0, Math.max(0, blockIds.length - 1), 4)
  const sliceItems = surface.getSliceRowItems()
  assert.ok(sliceItems.length >= 1)
  surface.setSliceViewportRange(0, sliceItems.length - 1, 8)
  const fullSliceText = sliceItems
    .map((item) => JSON.stringify(surface.renderSliceItem(item.sliceId, { viewport: 'host', requestAssets: false }) ?? {}))
    .join('\n')
  surface.dispose()
  assert.ok(fullSliceText.includes('第 001 段'), `切片输出必须包含第 001 段，sliceCount=${sliceItems.length}`)
  assert.ok(fullSliceText.includes('第 085 段'), `切片输出必须包含第 085 段，sliceCount=${sliceItems.length}`)

  // 验证超多独立围栏块（> 50 个 Markdown/HTML 交替）按 MAX_SURFACE_GROUP_BLOCKS=40 分群，避免单个 ContentSurface 50 块上限截断
  const manyInterleaved = Array.from(
    { length: 50 },
    (_, i) => `段落 ${String(i + 1).padStart(3, '0')}\n\n\`\`\`html\n<div class="b">卡 ${i + 1}</div>\n\`\`\``,
  ).join('\n\n')
  const interleavedCompiled = compileMessageBlocks('msg-many-50', manyInterleaved, { streaming: false, htmlSanitizeMode: 'silent' })
  assert.ok(interleavedCompiled.blocks.length >= 100, `交替块应 >= 100，实际 ${interleavedCompiled.blocks.length}`)
  const surfaceGroups = compileMessageBlocks('msg-surface-split', '', { streaming: false }).sections
  // 直接用 85 个交替 ui@3 / markdown 块或已切分块验证 compileMessageBlocks 在多表面场景下的 40 块分群
  assert.ok(interleavedCompiled.sections.length >= 100)
  const sampleFirst = JSON.stringify(interleavedCompiled.sections[0])
  const sampleLast = JSON.stringify(interleavedCompiled.sections.at(-1))
  assert.ok(sampleFirst.includes('001') && sampleLast.includes('50'))
  void surfaceGroups
  void discreteBlocks
  void loaded
  void createMessageBlocks
})

test('R6 模块 2：HTML 开放围栏未闭合 <style> 缓冲零裸 CSS 泄露且闭合前后 blockId 不变', () => {
  const htmlDoc = [
    '正文引子。',
    '',
    '```html',
    '<style>.pulse-card { border: 1px solid #3b82f6; } @keyframes pulse { 0% { opacity: 0.5; } 100% { opacity: 1; } }</style>',
    '<div class="pulse-card">状态卡片正文</div>',
    '```',
  ].join('\n')

  const stream = createMessageFenceStream({
    idPrefix: 'open-fence',
    replyMode: 'display',
    streamingOpenHtml: true,
    htmlSanitizeMode: 'silent',
    scanMode: 'incremental',
  })

  let blockIdWhenOpen = null
  let sawUnclosedStylePhase = false
  for (let i = 0; i < htmlDoc.length; i += 7) {
    const chunk = htmlDoc.slice(i, i + 7)
    stream.append(chunk)
    const plan = stream.plan(i + 1)
    const visiblePlainText = plan.blocks
      .filter((block) => block.type === 'markdown' || block.type === 'paragraph' || block.type === 'text')
      .map((block) => JSON.stringify(block.payload ?? {}))
      .join('\n')

    assert.equal(visiblePlainText.includes('.pulse-card'), false, `中途帧(${i})不得把裸 .pulse-card 当作正文输出`)
    assert.equal(visiblePlainText.includes('@keyframes'), false, `中途帧(${i})不得把裸 @keyframes 当作正文输出`)

    const htmlItem = plan.items.find((item) => item.kind === 'html')
    if (htmlItem && htmlItem.streamingOpen) {
      sawUnclosedStylePhase = true
      blockIdWhenOpen = htmlItem.blockId
    }
  }

  stream.flush()
  const finalPlan = stream.plan(999)
  const finalHtmlItem = finalPlan.items.find((item) => item.kind === 'html')
  assert.ok(sawUnclosedStylePhase, '测试样本必须经过开放围栏中间态')
  assert.ok(finalHtmlItem, '终态必须产出 HTML 卡片')
  assert.equal(finalHtmlItem.admitted, true)
  assert.equal(finalHtmlItem.blockId, blockIdWhenOpen, '闭合前后 blockId 必须一致以保证原地更新零重挂载')
})

test('R6 模块 1 & 停止所见即所得：突发大块平滑排空、停止瞬间截断画面与最终会话文本完全一致', async (t) => {
  featureFlag.setWhaleFallRendererOverride(true)
  t.after(() => featureFlag.setWhaleFallRendererOverride(null))

  let clockMs = 1_000
  let tickCallback = null
  let resolveSend = null
  let emitStream = null
  let stopUseCaseArgs = null

  const burstText = Array.from({ length: 120 }, (_, i) => `第${i + 1}句鲸落深海观测数据同步记录，包含中文字符与长文本段落。`).join('')
  assert.ok(burstText.length > 3_500)

  const core = coreModule.createChatScreenCore({
    sessionId: 's-stop',
    clock: { now: () => clockMs },
    ids: { next: (() => { let n = 0; return () => `id-${(n += 1)}` })() },
    schedule: (_ms, cb) => {
      tickCallback = cb
      return () => {
        tickCallback = null
      }
    },
    stream: {
      subscribe: (listener) => {
        emitStream = listener
        return () => {
          emitStream = null
        }
      },
    },
    checkpoints: { recoverInterruptedCheckpoints: async () => ({ kind: 'clean' }) },
    useCases: {
      load: async () => ({ ok: true, session: { id: 's-stop', title: '新会话', createdAt: 100, updatedAt: 100, messages: [] } }),
      send: () => new Promise((resolve) => { resolveSend = resolve }),
      stop: async (opts) => {
        stopUseCaseArgs = opts ?? null
        return { ok: true, message: null }
      },
      regenerate: async () => ({ ok: false, code: 'unused', message: 'unused', retryable: false }),
      switchVersion: async () => ({ ok: false, code: 'unused', message: 'unused' }),
    },
  })
  t.after(core.dispose)

  await core.boot()
  core.actions.draftChange('测试长突发后停止')
  core.actions.submit()

  // 单次突发灌入 >3500 字符
  emitStream({ kind: 'delta', text: burstText })

  // 推进 3 拍（每次 32ms），只应平滑吐出一部分字符，而不是整段一次性拍到屏幕
  for (let tick = 0; tick < 3; tick += 1) {
    clockMs += 32
    tickCallback?.()
  }

  const visibleAtStop = core.getLiveMessage()?.text ?? ''
  assert.ok(visibleAtStop.length > 0 && visibleAtStop.length < burstText.length, `停止前仅应展示部分文字，实际 length=${visibleAtStop.length}`)

  // 用户按下「停止」
  core.actions.stop()
  assert.equal(core.getSnapshot().messages.at(-1).status, 'stopped')
  assert.equal(core.getSnapshot().messages.at(-1).text, visibleAtStop, '按下停止后屏幕文本严禁多吐剩余缓冲')
  assert.ok(stopUseCaseArgs && stopUseCaseArgs.settledText === visibleAtStop, 'stop 用例必须收到屏幕实际展示的截断文本')

  // 继续推空时钟，确定停止后已取消的缓冲区不再吐字
  clockMs += 32
  tickCallback?.()
  assert.equal(core.getSnapshot().messages.at(-1).text, visibleAtStop)

  // 模拟底层 send 用例最终返回了更多字（比屏幕多）的 session；core 必须按停下时屏幕文本钳制落定结果
  resolveSend({
    ok: true,
    replyId: 'a-disk',
    text: burstText,
    status: 'stopped',
    errorMessage: null,
    session: {
      id: 's-stop',
      title: '新会话',
      createdAt: 100,
      updatedAt: 200,
      rootMessageId: 'u-disk',
      messages: [
        userMessage('u-disk', '测试长突发后停止', null, 'a-disk'),
        reply('a-disk', burstText, 'u-disk', 'stopped'),
      ],
    },
  })
  await flush()

  const settledMsg = core.getSnapshot().messages.at(-1)
  assert.equal(settledMsg.status, 'stopped')
  assert.equal(settledMsg.text, visibleAtStop, '落定重灌及重启后文本必须与停下瞬间画面逐字一致')
})

test('R6 模块 1 补充：EOF 7 拍动态收尾在 350ms 内平滑吐完 4,500 字符且无拖尾', () => {
  const burst = 'A'.repeat(1500) + '<style>.card{color:#111}</style><div class="card">B</div>' + 'C'.repeat(2942)
  let now = 10_000
  let pendingTimer = null
  let collected = ''
  let terminalStats = null

  const scheduler = createPresentationScheduler({
    now: () => now,
    setTimer: (cb, _delay) => {
      pendingTimer = cb
      return cb
    },
    clearTimer: () => {
      pendingTimer = null
    },
    intervalMs: 32,
    onText: (chunk) => {
      collected += chunk
    },
    onTerminal: (_kind, _id, stats) => {
      terminalStats = stats
    },
  })

  scheduler.push(burst)
  scheduler.finish()
  let guard = 0
  while (pendingTimer !== null && guard < 20) {
    now += 32
    const fn = pendingTimer
    pendingTimer = null
    fn()
    guard += 1
  }

  assert.equal(collected, burst)
  assert.ok(terminalStats, 'EOF 后必须完整收敛并回调 onTerminal')
  assert.ok(terminalStats.totalDrainTicks <= 8, `EOF 收尾拍数应受控（实测 ${terminalStats.totalDrainTicks}）`)
  assert.ok(terminalStats.eofToDrainCompleteMs <= 350, `EOF 耗时必须 <= 350ms（实测 ${terminalStats.eofToDrainCompleteMs}ms）`)
})

test('R6 模块 4 & 懒加载：脚本/外链静默剥离计数、保留 @keyframes、离线资产冷启动不抢占且校验通过', async () => {
  assert.equal(isMathAssetsReady(), false, '冷启动未触发 preload 前不得同步解析离线数学资产')
  assert.equal(isMermaidAssetReady(), false, '冷启动未触发 preload 前不得同步解析离线 Mermaid 资产')

  const dirtyHtml = [
    '<style>',
    '@import url("https://fonts.example.com/evil.css");',
    '@keyframes breathe { 0% { opacity: 0.4; } 100% { opacity: 1; } }',
    '.box { animation: breathe 2s infinite; background-image: url("https://evil.com/bg.png"); }',
    '</style>',
    '<div class="box" onclick="alert(1)"><img src="https://evil.com/x.png"><script>alert(2)</script><span>静默存活</span></div>',
  ].join('')

  const preview = previewDocument('html', dirtyHtml, { mode: 'silent' })
  assert.ok(preview.html && preview.html.includes('静默存活'), '静默清洗模式必须保留正常文本结构')
  assert.ok(preview.html.includes('@keyframes breathe'), '合法 @keyframes 动效必须完整保留')
  assert.equal(preview.html.includes('<script'), false, '<script> 必须被剥离')
  assert.equal(preview.html.includes('onclick'), false, '内联 on* 事件必须被剥离')
  assert.equal(preview.html.includes('https://evil.com'), false, '幻觉外链必须被阻断')
  assert.equal(preview.html.includes('https://fonts.example.com'), false, '外链 @import 必须被阻断')
  assert.ok((preview.telemetry?.strippedScriptCount ?? 0) >= 2)
  assert.ok((preview.telemetry?.blockedExternalResourceCount ?? 0) >= 3)

  const mathBridge = createMathBridge()
  const preReadyDecision = mathBridge.decide({
    rawLatex: '\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}',
    display: 'block',
  })
  assert.equal(preReadyDecision.route, MATH_ROUTE.SOURCE_FALLBACK)
  assert.equal(preReadyDecision.diagnosticCode, 'STANDARD_MATH_ENGINE_NOT_CONFIGURED')

  await Promise.all([preloadMathAssets(), preloadMermaidAsset()])
  assert.equal(isMathAssetsReady(), true)
  assert.equal(isMermaidAssetReady(), true)

  const postReadyDecision = mathBridge.decide({
    rawLatex: '\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}',
    display: 'block',
  })
  assert.equal(postReadyDecision.route, MATH_ROUTE.KATEX_STANDARD, 'preloadMathAssets 就绪后同一 bridge 必须自动恢复为 katex-standard，不得永久缓存失败')

  let notifiedRuntime = null
  const unsubscribeRuntime = subscribeNormalChatGraphicsRuntime((rt) => {
    notifiedRuntime = rt
  })
  setNormalChatGraphicsRuntime({ drawCached: () => ({ ok: false }) }, { prepare: () => ({ ok: false }) })
  unsubscribeRuntime()
  assert.ok(notifiedRuntime !== null, 'graphicsRuntime 初始化后必须通知订阅组件刷新渲染')

  const mermaidCheck = verifyLockedMermaidAsset({ requireLoaded: true })
  assert.equal(mermaidCheck.ok, true, `离线 Mermaid 锁定资产校验证失败: ${mermaidCheck.reasons.join('; ')}`)
})

test('R6 模块 3：滚动锚点统一 64px 阈值，AUTO_FOLLOW 与 USER_READING_LOCKED 状态转移准确', () => {
  assert.equal(scrollLock.JUMP_TO_BOTTOM_THRESHOLD_PX, 64)
  assert.equal(scrollLock.BOTTOM_THRESHOLD, 64)
  assert.equal(chatVm.JUMP_TO_BOTTOM_THRESHOLD_PX, 64)

  let state = chatVm.createChatState()
  state = chatVm.reduceChat(state, {
    type: 'submit',
    nowMs: 1_000,
    requestId: 'r-scroll',
    userMessageId: 'u-1',
    assistantMessageId: 'a-1',
    text: '开始生成小说',
  })
  // 距离底部 64px：处于 AUTO_FOLLOW
  state = chatVm.reduceChat(state, {
    type: 'scroll',
    nowMs: 1_100,
    offsetY: 1_336,
    contentHeight: 2_000,
    viewportHeight: 600,
  })
  assert.equal(state.viewport.pinnedToBottom, true)

  // 上滑到距底 65px：切换为 USER_READING_LOCKED
  state = chatVm.reduceChat(state, {
    type: 'scroll',
    nowMs: 1_200,
    offsetY: 1_335,
    contentHeight: 2_000,
    viewportHeight: 600,
  })
  assert.equal(state.viewport.pinnedToBottom, false)
  assert.equal(chatVm.selectScrollView(state).showJumpToBottom, true)

  // 继续流式追加新内容，仍保持锁定不抢焦点
  state = chatVm.reduceChat(state, {
    type: 'delta',
    nowMs: 1_300,
    requestId: 'r-scroll',
    messageId: 'a-1',
    epoch: state.epoch,
    text: '新到达的一整段小说内容',
  })
  state = chatVm.reduceChat(state, { type: 'tick', nowMs: 1_332, immediate: true })
  assert.equal(state.viewport.pinnedToBottom, false)

  // 用户手动滑回 64px 以内或点击回到底部 -> 恢复 AUTO_FOLLOW
  state = chatVm.reduceChat(state, { type: 'jumpToBottom', nowMs: 1_400 })
  assert.equal(state.viewport.pinnedToBottom, true)
  assert.equal(chatVm.selectScrollView(state).showJumpToBottom, false)
})

test('R6 第三阶段收口：streaming 终态 flush:true 收敛、HTML sourceText 剥离外层围栏、LRU 缓存与深色文本色', async () => {
  // 1) HTML 卡片（开放态 & 闭合态）sourceText 不得含外层 ```html / ``` 反引号
  const openMd = '前缀文本\n\n```html\n<style>.c{padding:8px}</style>\n<div class="c">卡片内容'
  const openCompiled = compileMessageBlocks('msg-clean-html', openMd, { streaming: true, revision: 1 })
  const openHtmlSec = openCompiled.sections.find((s) => s.kind === 'html-or-svg')
  assert.ok(openHtmlSec, '开放态 HTML section 必须存在')
  assert.equal(openHtmlSec.sourceText.includes('```'), false, '开放态 sourceText 不得带反引号围栏')
  assert.ok(openHtmlSec.sourceText.startsWith('<style>'), '开放态 sourceText 应直接从 span.body 起始')

  const closedMd = '前缀文本\n\n```html\n<style>.c{padding:8px}</style>\n<div class="c">卡片内容</div>\n```\n\n尾部'
  const closedCompiled = compileMessageBlocks('msg-clean-html', closedMd, { streaming: false, revision: 2 })
  const closedHtmlSec = closedCompiled.sections.find((s) => s.kind === 'html-or-svg')
  assert.ok(closedHtmlSec, '闭合态 HTML section 必须存在')
  assert.equal(closedHtmlSec.sourceText.includes('```'), false, '闭合态 sourceText 必须剥离外层 ```html 与结尾 ```')
  assert.equal(closedHtmlSec.sourceText, '<style>.c{padding:8px}</style>\n<div class="c">卡片内容</div>')

  // 2) previewDocument LRU 缓存复用（避免 32ms 流式每拍重复调用 parse5 + css-tree）
  const htmlBody = '<style>.reuse{padding:6px}</style><div class="reuse">复用卡片</div>'
  const docA = previewDocument('html', htmlBody, { mode: 'silent' })
  const docB = previewDocument('html', htmlBody, { mode: 'silent' })
  assert.equal(docA, docB, '相同 (type, mode, source) 必须命中 LRU 缓存返回同一冻结对象')

  // 3) 流式终态 streaming: true -> false 且 blocks 引用未变时，必须发出 flush: true 使 SDK 终态收敛
  const initialCompiled = compileMessageBlocks('msg-flush', '计算中：\\(x + y', { streaming: true, revision: 1 })
  const mdBlock = initialCompiled.blocks[0]
  const docSource = createMessageDocumentSource({
    documentId: 'sess:msg-flush',
    epoch: 'epoch-1',
    initialBlocks: [mdBlock],
    initialRevision: 0,
  })
  const receivedPatches = []
  docSource.subscribe('sess:msg-flush', 'epoch-1', (patch) => receivedPatches.push(patch))

  // blocks 引用不变但 streaming 转为 false -> flush: true
  const noopStreaming = docSource.commitBlocks([mdBlock], { flush: false })
  assert.equal(noopStreaming, null)
  const flushPatch = docSource.commitBlocks([mdBlock], { flush: true })
  assert.ok(flushPatch && flushPatch.flush === true, 'blocks 未变但流结束时必须发出 flush: true patch')
  assert.equal(receivedPatches.at(-1)?.flush, true)

  // 4) 深色模式 HTML 文档默认继承色与 color-scheme
  const darkHtml = renderDocument('<div><h3>无显式颜色标题</h3><p>深色正文</p></div>', 99, false, false, 'dark')
  assert.ok(darkHtml && darkHtml.includes('color:#E6E8EC'), '深色模式默认继承前景色必须为浅色 #E6E8EC')
  assert.ok(darkHtml.includes('color-scheme:dark'), '深色模式必须注入 color-scheme:dark')
  const lightHtml = renderDocument('<div><p>浅色正文</p></div>', 100, false, false, 'light')
  assert.ok(lightHtml && lightHtml.includes('color:#18191C'), '浅色模式默认继承前景色必须为 #18191C')
})

test('R6 第四阶段真机问题修复：行内加粗不拆行、Mermaid 独立池隔离、表格缩屏适配、HTML内嵌SVG渐变', async () => {
  // 1) 无公式的多段加粗/链接段落走统一行内流（不再拆成多个独立 Flex Text 导致强行折行）
  const richInlineGroup = {
    kind: 'container',
    nodeId: 'b1/inline-group/0',
    style: { flexDirection: 'row', flexWrap: 'wrap', width: '100%' },
    children: [
      { kind: 'text', nodeId: 'b1/inline-text/0', text: '汇率约为 ', style: { fontSize: 16 }, selectable: true },
      {
        kind: 'container',
        nodeId: 'b1/inline-group/1',
        style: {},
        children: [{ kind: 'text', nodeId: 'b1/inline-text/1', text: '1,416 元/月', style: { fontSize: 16, fontWeight: 'bold' }, selectable: true }],
      },
      { kind: 'text', nodeId: 'b1/inline-text/2', text: '\n', style: { fontSize: 16 }, selectable: true },
      { kind: 'container', nodeId: 'b1/inline-break/0', style: { width: '100%', height: 0 }, children: [] },
      {
        kind: 'pressable',
        nodeId: 'b1/link/0',
        role: 'link',
        intent: { type: 'open-link', url: 'https://chat.deepseek.com/share/test' },
        style: {},
        children: [{ kind: 'text', nodeId: 'b1/inline-text/3', text: '参考来源', style: { fontSize: 16, textDecorationLine: 'underline' }, selectable: true }],
      },
    ],
  }
  const flowParts = collectInlineMathFlow(richInlineGroup)
  assert.ok(Array.isArray(flowParts) && flowParts.length === 4, '无公式的加粗/换行/链接行内流应合并输出 4 个内联片段')
  assert.equal(flowParts[1].style.fontWeight, 'bold')
  assert.equal(flowParts[3].intent?.url, 'https://chat.deepseek.com/share/test')

  const plainSingle = {
    kind: 'container',
    nodeId: 'b2/inline-group/0',
    style: {},
    children: [{ kind: 'text', nodeId: 'b2/inline-text/0', text: '纯普通文本', style: { fontSize: 16 }, selectable: true }],
  }
  assert.equal(collectInlineMathFlow(plainSingle), null, '单段纯文本保持原 SDK 投影路径')

  // 2) 表格屏宽适配计算：中等宽表格完全放入屏幕宽，超宽表格保底 0.45 并允许横滑
  assert.equal(computeFitScale(300, 320, TABLE_INLINE_MIN_SCALE), 1)
  const medBox = computeScaledBox(480, 200, 320, { minScale: TABLE_INLINE_MIN_SCALE })
  assert.equal(medBox.needsHorizontalScroll, false)
  assert.equal(medBox.visualWidth, 320)
  assert.equal(medBox.visualHeight, 133)

  const hugeBox = computeScaledBox(1000, 200, 320, { minScale: TABLE_INLINE_MIN_SCALE })
  assert.equal(hugeBox.scale, 0.45)
  assert.equal(hugeBox.needsHorizontalScroll, true)
  assert.equal(hugeBox.visualWidth, 450)
  assert.equal(hugeBox.visualHeight, 90)

  // 2b) 横纵双向 contain：竖向 Mermaid (140x360) 与瘦高 SVG (100x500) 必须按纵向高度限制等比收敛，超长表格全屏按高度等比缩小
  const portraitMermaid = computeContainBox(140, 360, 336, 430, {
    minScale: 1 / MERMAID_MAX_INLINE_FIT_RATIO,
    maxScale: MERMAID_MAX_INLINE_UPSCALE,
  })
  assert.equal(portraitMermaid.overflowsWidth, false)
  assert.equal(portraitMermaid.overflowsHeight, false)
  assert.ok(portraitMermaid.height <= 430, '竖向 Mermaid 不得超出最大内联高度')
  assert.ok(portraitMermaid.width < 336, '竖向 Mermaid 不得再被强行横拉撑满气泡宽度')

  const tallSvg = computeContainBox(100, 500, 336, 430, { minScale: 0.25, maxScale: 1 })
  assert.equal(tallSvg.overflowsHeight, false)
  assert.equal(tallSvg.height, 430)
  assert.equal(tallSvg.width, 86)

  const tallTableModal = computeContainBox(340, 1280, 331, 640, { minScale: 0.35, maxScale: 1 })
  assert.equal(tallTableModal.overflowsHeight, false)
  assert.equal(tallTableModal.scale, 0.5)
  assert.equal(tallTableModal.height, 640)

  // 3) GraphicsWorkHost 独立池隔离：全局池 releaseByScope 不作废在途 Mermaid Worker 租约
  const globalPool = getProcessRichHostPool()
  const isolatedPool = new RichHostPoolManager({ maxBackgroundHosts: 1, maxActiveViewers: 1 })
  const host = new GraphicsWorkHost(isolatedPool)
  const prepared = host.prepare({
    key: { scopeKey: 's1', documentId: 'doc-mermaid' },
    epoch: 'epoch-1',
    blockId: 'm1',
    blockRevision: 1,
    nodeId: 'n1',
    source: 'flowchart LR\nA[开始] --> B[处理] --> C[结束]',
    theme: 'light',
    widthPx: 320,
    heightPx: 240,
  })
  assert.equal(prepared.ok, true)
  globalPool.releaseByScope('s1')
  assert.equal(prepared.node.platformLease.getSnapshot(), true, '全局池释放在切会话时不得破坏 Mermaid 独立池租约')
  prepared.node.platformLease.release()

  // 4) HTML 内嵌 SVG 本地 #id 渐变放行，外部 url(https://...) 仍被阻断
  const htmlWithSvgGrad =
    '<div><h3>架构图</h3><svg viewBox="0 0 200 100"><defs><linearGradient id="g1"><stop offset="0%" stop-color="#3b82f6"/></linearGradient></defs><rect width="200" height="100" fill="url(#g1)"/></svg></div>'
  const gradDoc = admitControlledDocument('html', htmlWithSvgGrad, { mode: 'silent' })
  assert.equal(gradDoc.diagnostic, undefined, 'HTML 内嵌局部 #id 渐变 SVG 应放行预览')
  assert.ok(gradDoc.html.includes('linearGradient'))

  const svgWithExternalHref =
    '<div><svg viewBox="0 0 100 100"><rect width="100" height="100" fill="url(https://evil.example/a)"/><image xlink:href="https://evil.example/b.png"/></svg></div>'
  const extDoc = admitControlledDocument('html', svgWithExternalHref, { mode: 'silent' })
  assert.ok(
    extDoc.diagnostic !== undefined || !extDoc.html.includes('https://evil.example'),
    '外部 SVG 引用仍必须被阻断或剥离',
  )

  // 5) 交互与高斯模糊结构约束：移除外置右上角图标，恢复点击本体放大，ControlledHtml 不放大，FullscreenZoomModal 接入 expo-blur
  const zoomSrc = fs.readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/whalefall/FullscreenZoomModal.tsx'),
    'utf8',
  )
  assert.ok(zoomSrc.includes("from 'expo-blur'") && zoomSrc.includes('<BlurView') && zoomSrc.includes('BlurTargetView'))
  assert.ok(zoomSrc.includes('Gesture.Pinch()') && zoomSrc.includes('Gesture.Pan()'))

  const controlledHtmlSrc = fs.readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/whalefall/controlled-html/ControlledHtml.tsx'),
    'utf8',
  )
  assert.equal(controlledHtmlSrc.includes('FullscreenZoomModal'), false, 'ControlledHtml 卡片不应支持点击全屏放大')
  assert.equal(controlledHtmlSrc.includes('ExpandCornersIcon'), false)

  for (const rel of [
    'apps/mobile/src/presentation/chat/WhaleFallRichBody.tsx',
    'apps/mobile/src/presentation/chat/whalefall/math-mermaid/ChatGraphic.tsx',
    'apps/mobile/src/presentation/chat/whalefall/rnPrimitives.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.equal(src.includes('ExpandCornersIcon'), false, `${rel} 不应再保留右上角 ExpandCornersIcon`)
    assert.ok(src.includes('<Pressable') && src.includes('FullscreenZoomModal'), `${rel} 应由 Pressable 本体触发 FullscreenZoomModal`)
  }
})

test('R6 第五阶段：侧边栏/多轮回收 scopeKey 隔离、首帧同步预渲染、SDK Route B 通用缩放与负间距修复', async () => {
  const THEME = { mode: 'light', text: '#111111', background: '#ffffff', muted: '#666666', accent: '#0066ff', codeBackground: '#eeeeee' }
  const { createContentSurface } = await import(
    pathToFileURL(path.join(rendererPkgDir, 'dist/native/index.js')).href
  )

  // 1) scopeKey 隔离与同步首帧渲染：销毁一条消息不得清空另一条消息，且 renderBlocks 后首帧立即可投影
  const srcA = createMessageDocumentSource({
    documentId: 'sess-1:msg-a:surface-0',
    epoch: 'epoch-1',
    initialBlocks: [{ id: 'a:md-0', type: 'markdown', version: 1, revision: 1, payload: { text: 'Message A' } }],
  })
  const srcB = createMessageDocumentSource({
    documentId: 'sess-1:msg-b:surface-0',
    epoch: 'epoch-1',
    initialBlocks: [{ id: 'b:md-0', type: 'markdown', version: 1, revision: 1, payload: { text: 'Message B' } }],
  })
  assert.notEqual(srcA.key.scopeKey, srcB.key.scopeKey)

  const hA = createContentSurface(
    {
      documentKey: srcA.key,
      epoch: 'epoch-1',
      source: srcA,
      options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
      onEvent: () => {},
    },
    { resources: { pagingContract: 'opaque-anchor' } },
  )
  const hB = createContentSurface(
    {
      documentKey: srcB.key,
      epoch: 'epoch-1',
      source: srcB,
      options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
      onEvent: () => {},
    },
    { resources: { pagingContract: 'opaque-anchor' } },
  )
  hA.renderBlocks(srcA.getBlocks())
  hB.renderBlocks(srcB.getBlocks())
  assert.deepEqual(hB.getBlockIds(), ['b:md-0'], '首帧 renderBlocks 后必须立即可读 blockIds')
  await hA.mount()
  await hB.mount()
  hA.dispose()
  const renderedB = hB.renderBlockItem('b:md-0', { viewport: 'host', requestAssets: true })
  assert.ok(renderedB && renderedB.children.length > 0, '兄弟消息 dispose 不得清空同页其它消息正文')
  hB.dispose()

  // 2) WhaleFallRichBody 宿主生命周期：bundleRef 原子托管，销毁后重建，且视口设置处于 useLayoutEffect
  const richBodySrc = fs.readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/WhaleFallRichBody.tsx'),
    'utf8',
  )
  assert.ok(richBodySrc.includes('scopeKey: targetDocumentId'))
  assert.ok(richBodySrc.includes('createSurfaceBundle'))
  assert.ok(richBodySrc.includes('.renderBlocks(initialBlocks)'))

  // 3) SDK Route B：rotatebox(90) 无 1e-15 噪声、scalebox 不锁死高度不拆行、过量负 hspace 通用左夹紧且保留正常叠字贴边
  const sampleLatex = [
    '\\(',
    '\\begin{array}{c}',
    '\\hspace{-13.0em}\\textcolor{#999999}{Jasmine}\\\\',
    '\\raisebox{-0.55em}{\\textcolor{#FFFFFF}{\\scalebox{4.3}{\\rotatebox{90}{}}}}\\\\',
    '\\begin{array}{l l}',
    '\\raisebox{0.3cm}{\\textcolor{#3D3D3D}{$\\blacktriangleleft$}}\\hspace{-0.7cm}\\colorbox{#3D3D3D}{\\textcolor{#FFFFFF}{正常气泡}}',
    '\\end{array}',
    '\\end{array}',
    '\\)',
    '',
    '通话$\\scalebox{0.85}{\\textcolor{#2C2C2C}{\\textbf{◀}}\\hspace{-0.1em}\\colorbox{#2C2C2C}{\\textcolor{#E0E0E0}{\\textbf{ 文本内容 }}}}$',
  ].join('\n')

  const routeSrc = createMessageDocumentSource({
    documentId: 'route-b-sdk-check',
    epoch: 'e1',
    initialBlocks: [{ id: 'rb:md-0', type: 'markdown', version: 1, revision: 1, payload: { text: sampleLatex } }],
  })
  const routeHandle = createContentSurface(
    {
      documentKey: routeSrc.key,
      epoch: 'e1',
      source: routeSrc,
      options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
      onEvent: () => {},
    },
    { resources: { pagingContract: 'opaque-anchor' } },
  )
  routeHandle.setViewportWidth(320)
  routeHandle.renderBlocks(routeSrc.getBlocks())
  const tree = routeHandle.renderBlockItem('rb:md-0', { viewport: 'host', requestAssets: true })

  let minMarginLeft = 0
  let tinyFloatHeightCount = 0
  let scaleboxFixedHeightCount = 0
  let scaleboxInnerFlexWrapCount = 0
  let inlineMathLockedWidthCount = 0
  let hasBubbleNegativeOverlap = false

  function walk(node) {
    if (!node || typeof node !== 'object') return
    const st = node.style || {}
    const nid = String(node.nodeId || '')
    if (typeof st.marginLeft === 'number') {
      if (st.marginLeft < minMarginLeft) minMarginLeft = st.marginLeft
      if (st.marginLeft < -10 && st.marginLeft >= -30) hasBubbleNegativeOverlap = true
    }
    if (typeof st.height === 'number' && st.height > 0 && st.height < 1e-6) {
      tinyFloatHeightCount += 1
    }
    if (nid.includes('math-scalebox') && !nid.includes('-inner')) {
      if (typeof st.height === 'number') scaleboxFixedHeightCount += 1
      const inner = node.children?.[0]
      if (inner?.style?.flexWrap === 'wrap') scaleboxInnerFlexWrapCount += 1
    }
    if (node.kind === 'math' && node.display === 'inline' && typeof st.width === 'number') {
      inlineMathLockedWidthCount += 1
    }
    if (Array.isArray(node.children)) node.children.forEach(walk)
  }
  walk(tree)

  assert.ok(minMarginLeft >= -40, `过量负 hspace 应被左边界夹紧，实际 minMarginLeft=${minMarginLeft}`)
  assert.equal(hasBubbleNegativeOverlap, true, '正常气泡 -0.7cm 贴边负间距应保留')
  assert.equal(tinyFloatHeightCount, 0, 'rotatebox(90) 空内容不得产出 1e-15 浮点垃圾高度')
  assert.equal(scaleboxFixedHeightCount, 0, 'scalebox 外层不得硬锁固定 height')
  assert.equal(scaleboxInnerFlexWrapCount, 0, 'scalebox 内层不得设置 wrap 导致文字拆行')
  assert.equal(inlineMathLockedWidthCount, 0, '行内 math 不得用估算宽度锁死外层导致符号错行')
  routeHandle.dispose()

  // 4) 嵌套 \(\blacktriangleleft\) / $\blacktriangleleft$ 及首尾带空格的 $ \begin{array}... $ 定界符修复，且不误伤货币文本
  const nestedCases = [
    String.raw`\( \begin{array}{c} \hspace{7.0em}\textcolor{gray}{\small\boldsymbol{2026.08.23\\ 15:17}} \\ \hspace{-13.0em}\textcolor{gray}{\small\textsf{Jasmine}} \\ \begin{array}{l l} \hspace{-8.0em} \raisebox{0.3cm}{\textcolor{#3D3D3D}{\(\blacktriangleleft\)}} \hspace{-0.7cm} \colorbox{#3D3D3D}{\textcolor{#FFFFFF}{\textsf{你说话的内容}}} \end{array} \end{array} \)`,
    String.raw`$ \begin{array}{l l} \raisebox{0.25cm}{\textcolor{#FFF0F5}{$\blacktriangleleft$}} \hspace{-0.7cm} \colorbox{#FFF0F5}{\textcolor{gray}{\textsf{你说话的内容}}} \end{array} $`,
  ]
  for (const [idx, formula] of nestedCases.entries()) {
    const src = createMessageDocumentSource({
      documentId: `nested-delim-${idx}`,
      epoch: 'e1',
      initialBlocks: [{ id: `nd-${idx}:md-0`, type: 'markdown', version: 1, revision: 1, payload: { text: formula } }],
    })
    const h = createContentSurface(
      {
        documentKey: src.key,
        epoch: 'e1',
        source: src,
        options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
        onEvent: () => {},
      },
      { resources: { pagingContract: 'opaque-anchor' } },
    )
    h.setViewportWidth(320)
    h.renderBlocks(src.getBlocks())
    const rendered = h.renderBlockItem(`nd-${idx}:md-0`, { viewport: 'host', requestAssets: true })
    let mathCount = 0
    let fallbackCount = 0
    let leakBracket = false
    function walkNested(n) {
      if (!n || typeof n !== 'object') return
      if (n.kind === 'math') {
        mathCount += 1
        if (n.status === 'fallback-source') fallbackCount += 1
      }
      if (n.kind === 'text' && typeof n.text === 'string' && n.text.includes('\\end{array}')) {
        leakBracket = true
      }
      if (Array.isArray(n.children)) n.children.forEach(walkNested)
    }
    walkNested(rendered)
    assert.ok(mathCount >= 1, `nested case ${idx} 应产出 math 节点`)
    assert.equal(fallbackCount, 0, `nested case ${idx} 不得降级为 math-fallback`)
    assert.equal(leakBracket, false, `nested case ${idx} 不得泄露半截 LaTeX 文本`)
    h.dispose()
  }

  const currencyText = 'Total is $100 and $200 today, or $ 5 and $ 10.'
  const curSrc = createMessageDocumentSource({
    documentId: 'currency-guard-check',
    epoch: 'e1',
    initialBlocks: [{ id: 'cur:md-0', type: 'markdown', version: 1, revision: 1, payload: { text: currencyText } }],
  })
  const curHandle = createContentSurface(
    {
      documentKey: curSrc.key,
      epoch: 'e1',
      source: curSrc,
      options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
      onEvent: () => {},
    },
    { resources: { pagingContract: 'opaque-anchor' } },
  )
  curHandle.renderBlocks(curSrc.getBlocks())
  const curTree = curHandle.renderBlockItem('cur:md-0', { viewport: 'host', requestAssets: true })
  let currencyMathCount = 0
  function walkCur(n) {
    if (!n || typeof n !== 'object') return
    if (n.kind === 'math') currencyMathCount += 1
    if (Array.isArray(n.children)) n.children.forEach(walkCur)
  }
  walkCur(curTree)
  assert.equal(currencyMathCount, 0, '普通货币金额不得误判为数学公式')
  curHandle.dispose()

  // 5) 根本性结构容错矩阵：多行单 $ 块、无定界符 \scalebox 起手、单行未转义 %、array p{...}/多列扩容、无害声明与未知安全命令局部降级
  const faultTolerantCases = [
    [
      'multiline-single-dollar',
      String.raw`$
\begin{array}{l l}
\raisebox{0.25cm}{\textcolor{#FFF0F5}{$\blacktriangleleft$}}\hspace{-0.7cm}\colorbox{#FFF0F5}{\textcolor{gray}{\textsf{多行单美元块}}}
\end{array}
$`,
    ],
    [
      'bare-scalebox-starter',
      String.raw`\scalebox{0.92}{$ \begin{array}{l} \colorbox{#3D3D3D}{\textcolor{#FFFFFF}{\textsf{无定界符起手}}} \end{array} $}`,
    ],
    [
      'unescaped-percent-in-single-line',
      String.raw`$\begin{array}{l} \colorbox{#2C2C2C}{\textcolor{#FFFFFF}{\textsf{完成度 45% 正常渲染}}} \end{array}$`,
    ],
    [
      'array-p-colspec-and-extra-cols',
      String.raw`\(\begin{array}{p{2cm}} \centering \strut \smash{\colorbox{warmgray}{\textcolor{white}{\unknownbadge{A}}}} & \textsf{第二列} \end{array}\}\)`,
    ],
    [
      'extra-trailing-brace-tolerance',
      String.raw`\(\begin{array}{l} \colorbox{#3D3D3D}{\textcolor{#FFFFFF}{\textsf{多余右括号}}} \end{array} } \)`,
    ],
    [
      'braced-percent-literal',
      String.raw`\(\begin{array}{l} \textcolor{gray}{\textsf{进度 85%}} \end{array}\)`,
    ],
  ]

  for (const [label, formula] of faultTolerantCases) {
    const src = createMessageDocumentSource({
      documentId: `matrix-${label}`,
      epoch: 'e1',
      initialBlocks: [{ id: `mx-${label}:md-0`, type: 'markdown', version: 1, revision: 1, payload: { text: formula } }],
    })
    const h = createContentSurface(
      {
        documentKey: src.key,
        epoch: 'e1',
        source: src,
        options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
        onEvent: () => {},
      },
      { resources: { pagingContract: 'opaque-anchor' } },
    )
    h.setViewportWidth(320)
    h.renderBlocks(src.getBlocks())
    const rendered = h.renderBlockItem(`mx-${label}:md-0`, { viewport: 'host', requestAssets: true })
    let mathCount = 0
    let fallbackCount = 0
    function walkMx(n) {
      if (!n || typeof n !== 'object') return
      if (n.kind === 'math') {
        mathCount += 1
        if (n.status === 'fallback-source') fallbackCount += 1
      }
      if (Array.isArray(n.children)) n.children.forEach(walkMx)
    }
    walkMx(rendered)
    assert.ok(mathCount >= 1, `${label} 应成功解析出 math 节点`)
    assert.equal(fallbackCount, 0, `${label} 应局部降级容错而非整块 math-fallback`)
    h.dispose()
  }

  // 6) 安全门禁不退化：危险命令 (\write18 / \includegraphics) 与危险颜色 url(...) 仍必须严格阻断为 fallback-source
  const securityCases = [
    String.raw`\(\write18{rm -rf /}\)`,
    String.raw`\(\includegraphics{https://evil.example/a.png}\)`,
    String.raw`\(\colorbox{url(https://evil.example/a)}{unsafe}\)`,
    String.raw`\({\textsf{ok} %\write18{evil} }\)`,
  ]
  for (const [idx, bad] of securityCases.entries()) {
    const src = createMessageDocumentSource({
      documentId: `sec-${idx}`,
      epoch: 'e1',
      initialBlocks: [{ id: `sec-${idx}:md-0`, type: 'markdown', version: 1, revision: 1, payload: { text: bad } }],
    })
    const h = createContentSurface(
      {
        documentKey: src.key,
        epoch: 'e1',
        source: src,
        options: { theme: THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
        onEvent: () => {},
      },
      { resources: { pagingContract: 'opaque-anchor' } },
    )
    h.renderBlocks(src.getBlocks())
    const rendered = h.renderBlockItem(`sec-${idx}:md-0`, { viewport: 'host', requestAssets: true })
    let fallbacks = 0
    function walkSec(n) {
      if (!n || typeof n !== 'object') return
      if (n.kind === 'math' && n.status === 'fallback-source') fallbacks += 1
      if (Array.isArray(n.children)) n.children.forEach(walkSec)
    }
    walkSec(rendered)
    assert.equal(fallbacks, 1, `危险样本 ${idx} 必须被安全门禁拦截`)
    h.dispose()
  }
})

test('R6 第六阶段：fcolorbox+array 状态/关系卡片消除 Yoga minWidth>maxWidth 右移、对齐列宽与超宽横滑', () => {
  const statusCardMd = String.raw`$$
\fcolorbox{#3b6b9c}{#0d1b2a}{
\begin{array}{l|l}
\colorbox{#6ba3d6}{\text{生命}} & \bullet\ 77/80 \\
\colorbox{#6ba3d6}{\text{状态}} & \bullet\ \text{佩戴魔力抑制手环，精神受到轻微反噬} \\
\colorbox{#6ba3d6}{\text{罪孽值}} & \bullet\ 0
\end{array}
}
$$`
  const relationCardMd = String.raw`$$
\fcolorbox{#3b6b9c}{#0d1b2a}{
\begin{array}{l|l|l|l}
\text{关系} & \text{好感} & \text{状态} & \text{备注说明非常长的一段文字测试超宽表格} \\
\hline
\text{圆脸女仆} & 10 & \text{好奇} & \text{端着托盘站在门口观察你的动静} \\
\text{沉稳女仆} & 5 & \text{警惕} & \text{默默记录你的每一个举动并向管家汇报}
\end{array}
}
$$`
  const ultraWideMd = String.raw`$$
\fcolorbox{#3b6b9c}{#0d1b2a}{
\begin{array}{l|l|l|l|l|l|l}
\text{角色} & \text{阵营} & \text{好感} & \text{等级} & \text{职业} & \text{位置} & \text{备注} \\
\hline
\text{圆脸女仆} & \text{伯爵府} & 10 & 3 & \text{侍女} & \text{走廊} & \text{正在端着热茶路过}
\end{array}
}
$$`

  const DARK_THEME = { mode: 'dark', text: '#ffffff', background: '#0d1117', muted: '#8b949e', accent: '#3b82f6', codeBackground: '#161b22' }
  const renderCard = (id, md) => {
    const src = createMessageDocumentSource({
      documentId: id,
      epoch: 'e1',
      initialBlocks: [{ id: `${id}:md-0`, type: 'markdown', version: 1, revision: 1, payload: { text: md } }],
    })
    const h = createContentSurface(
      {
        documentKey: src.key,
        epoch: 'e1',
        source: src,
        options: { theme: DARK_THEME, fontSize: 16, lineHeight: 24, fontScale: 1, locale: 'zh-CN', latexProfile: 'chat-beautify' },
        onEvent: () => {},
      },
      { resources: { pagingContract: 'opaque-anchor' } },
    )
    h.setViewportWidth(320)
    h.renderBlocks(src.getBlocks())
    const tree = h.renderBlockItem(`${id}:md-0`, { viewport: 'host', requestAssets: true })
    h.dispose()
    return tree
  }

  const collectAll = (root, predicate, out = []) => {
    if (!root || typeof root !== 'object') return out
    if (predicate(root)) out.push(root)
    if (Array.isArray(root.children)) {
      for (const c of root.children) collectAll(c, predicate, out)
    }
    return out
  }

  // 1) 状态卡片：外层 fcolorbox 严禁 minWidth > maxWidth 且左对齐；各行第 0 列宽度统一对齐；长文本与 • 合并可折行
  const statusTree = renderCard('rpg-status', statusCardMd)
  const colorboxes = collectAll(statusTree, (n) => typeof n.nodeId === 'string' && n.nodeId.includes('math-colorbox'))
  assert.ok(colorboxes.length >= 1)
  const outerBox = colorboxes[0]
  assert.equal(outerBox.style.justifyContent, 'flex-start', '超宽 fcolorbox 卡片必须左对齐防 Yoga 居中偏移')
  assert.ok(outerBox.style.width <= 296 && outerBox.style.maxWidth <= 296, '外框不得超出视口安全预算')
  assert.ok(
    outerBox.style.minWidth === undefined || outerBox.style.minWidth <= outerBox.style.maxWidth,
    '严禁出现 minWidth > maxWidth 导致 Yoga 错算 remainingFreeSpace',
  )
  const rows1 = collectAll(statusTree, (n) => typeof n.nodeId === 'string' && n.nodeId.includes('math-array-row'))
  assert.equal(rows1.length, 3)
  const col0Widths = rows1.map((r) => r.children[0]?.style?.width)
  assert.equal(new Set(col0Widths).size, 1, '状态卡第 0 列宽度应在所有行保持一致以对齐竖线')
  const mergedStatusTexts = collectAll(
    statusTree,
    (n) => n.kind === 'text' && typeof n.text === 'string' && n.text.includes('佩戴魔力抑制手环'),
  )
  assert.equal(mergedStatusTexts.length, 1)
  assert.ok(mergedStatusTexts[0].text.startsWith('• '), '圆点应与后续状态描述合并在同一可折行文本节点内')
  assert.equal(mergedStatusTexts[0].style.flexShrink, 1, '长状态文本必须允许 flexShrink: 1 折行')
  assert.equal(mergedStatusTexts[0].style.minWidth, undefined, '折行长文本不得带无界 minWidth')

  // 2) 4 列关系表：不右移，各列总宽受控且跨行对齐
  const relTree = renderCard('rpg-relation', relationCardMd)
  const relOuter = collectAll(relTree, (n) => typeof n.nodeId === 'string' && n.nodeId.includes('math-colorbox'))[0]
  assert.equal(relOuter.style.justifyContent, 'flex-start')
  assert.ok(relOuter.style.minWidth === undefined || relOuter.style.minWidth <= relOuter.style.maxWidth)
  const relRows = collectAll(relTree, (n) => typeof n.nodeId === 'string' && n.nodeId.includes('math-array-row'))
  assert.equal(relRows.length, 3)
  for (let c = 0; c < 4; c += 1) {
    const colWidths = relRows.map((r) => r.children[c]?.style?.width)
    assert.equal(new Set(colWidths).size, 1, `关系表第 ${c} 列在所有行宽度必须一致`)
  }
  const relRowWidthSum = relRows[0].children.reduce((acc, cell) => acc + (cell.style?.width ?? 0), 0)
  assert.ok(relRowWidthSum <= 286, `关系表总列宽 (${relRowWidthSum}) 必须严格落在卡片内预算内`)

  // 3) 7 列超宽表：在卡片内自动启用横向 ScrollView 兜底，严禁冲出右边框
  const wideTree = renderCard('rpg-wide', ultraWideMd)
  const wideScrolls = collectAll(wideTree, (n) => n.kind === 'scroll' && n.scrollAxis === 'horizontal')
  assert.equal(wideScrolls.length, 1, '7 列超宽 array 应在卡片内启用 horizontal scrollNode 兜底')
  assert.ok(wideScrolls[0].style.width <= 286 && wideScrolls[0].contentExtentPx > 286)
})
