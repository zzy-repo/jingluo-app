// [layer: unit | Node, no native host or storage]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { createRoot, settle, textOf, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-dev-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    zustand: inlineModule(
      'export const create = (fn) => { let s; const set = (p) => { s = typeof p === "function" ? { ...s, ...p(s) } : { ...s, ...p }; }; const get = () => s; s = typeof fn === "function" ? fn(set, get) : {}; return Object.assign(() => s, { getState: get, setState: set, subscribe: () => () => {} }); };',
    ),
    'react-native': inlineModule(
      'export const View = "View"; export const Text = "Text"; export const ActivityIndicator = "ActivityIndicator"; export const Platform = { OS: "android", select: (m) => m.android ?? m.default }; export const StyleSheet = { create: (styles) => styles };',
    ),
    '@jingluo/ui-native': inlineModule(
      'const tok = new Proxy({ color: {}, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { sm: 4, md: 8, lg: 12 }, layout: {} }, { get: (t, k) => (k in t ? t[k] : new Proxy({}, { get: () => 8 })) }); export const useTokens = () => tok; export const pickTokens = () => tok; export const themeStore = { getState: () => ({}), subscribe: () => () => {} };',
    ),
    './chatScreenLabels.js': inlineModule('export const useWorkbenchI18n = () => ({ drawer: {} })'),
    '../../shell/adapters/autoTitleDeps.js': inlineModule('export const isUntouchedSessionTitle = () => false'),
  },
})

const cache = await loadTsModule('apps/mobile/src/presentation/chat/chatSessionCache.ts')
const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { SESSION_LOADING_DELAY_MS, SessionLoadingIndicator } = await loadTsModule(
  'apps/mobile/src/presentation/chat/SessionLoadingIndicator.tsx',
)
const { BOTTOM_REVEAL_FADE_MS, useInitialBottomReady, useSessionListResetKey } = await loadTsModule(
  'apps/mobile/src/presentation/chat/useInitialBottomReady.ts',
)

const makeSession = (id, title, updatedAt = 2_000, text = 'hello') => ({
  id,
  title,
  createdAt: 1_000,
  updatedAt,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', 'question', null, 'a1'),
    reply('a1', text, 'u1'),
  ],
})

test('chatSessionCache enforces scope isolation, LRU cap 24, metadata patch and eviction', () => {
  const scopeA = {}
  const scopeB = {}

  for (let i = 1; i <= 24; i += 1) {
    cache.setCachedSession(scopeA, makeSession(`s${i}`, `Session ${i}`))
  }
  assert.equal(cache.getCachedSession(scopeB, 's1'), undefined)
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Session 1')
  cache.setCachedSession(scopeA, makeSession('s25', 'Session 25'))
  assert.equal(cache.getCachedSession(scopeA, 's2'), undefined)
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Session 1')

  cache.patchCachedSessionMeta(scopeA, 's1', { title: 'Renamed 1', hasPinnedAt: true, pinnedAt: 999 })
  assert.equal(cache.getCachedSession(scopeA, 's1')?.title, 'Renamed 1')
  assert.equal(cache.getCachedSessionSummary(scopeA, 's1')?.pinnedAt, 999)

  cache.setCachedSummaries(scopeA, [{ id: 's1', title: 'Renamed 1', createdAt: 1000, updatedAt: 2000 }])
  assert.equal(cache.getCachedSummaries(scopeA)?.length, 1)
  cache.evictCachedSession(scopeA, 's1')
  assert.equal(cache.getCachedSession(scopeA, 's1'), undefined)
  assert.equal(cache.getCachedSummaries(scopeA)?.length, 0)
})

test('useChatDrawerSessions hydrates cached summaries immediately across remount and supports onPressIn prefetch', async (t) => {
  const containerScope = {}
  const initialSummaries = [
    { id: 's1', title: 'First Chat', createdAt: 1_000, updatedAt: 2_000 },
  ]
  const refreshedSummaries = [
    { id: 's1', title: 'First Chat', createdAt: 1_000, updatedAt: 2_000 },
    { id: 's2', title: 'Second Chat', createdAt: 1_500, updatedAt: 3_000 },
  ]
  let loadCount = 0
  let releaseSecondLoad
  const prefetchedIds = []
  const ports = {
    listSummaries: () => {
      loadCount += 1
      if (loadCount === 1) return Promise.resolve(initialSummaries)
      return new Promise((resolve) => {
        releaseSecondLoad = () => resolve(refreshedSummaries)
      })
    },
    openSession: async (id) => {
      prefetchedIds.push(id)
      return makeSession(id, `Title ${id}`)
    },
  }

  let firstDrawer
  const root1 = createRoot(() => {
    firstDrawer = useChatDrawerSessions({
      ports,
      cacheScope: containerScope,
      drawerOpen: true,
      viewedSessionId: 's1',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root1))
  await settle(root1)
  assert.equal(firstDrawer.allSessionIds.length, 1)
  firstDrawer.prefetchSession('s2')
  assert.deepEqual(prefetchedIds, ['s2'])
  unmount(root1)

  let secondDrawer
  const root2 = createRoot(() => {
    secondDrawer = useChatDrawerSessions({
      ports,
      cacheScope: containerScope,
      drawerOpen: true,
      viewedSessionId: 's2',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root2))
  await settle(root2)
  assert.deepEqual(secondDrawer.allSessionIds, ['s1'])
  releaseSecondLoad()
  await settle(root2)
  assert.deepEqual(secondDrawer.allSessionIds, ['s1', 's2'])
})

test('chatScreenCore with refreshOnBoot preload renders immediately and settles silently when disk unchanged', async () => {
  const cached = makeSession('s-switch', 'Cached Title', 2_000, 'cached reply')
  let diskSession = cached
  let releaseLoad
  const core = createChatScreenCore({
    sessionId: 's-switch',
    preloadedSession: {
      peek: () => cached,
      consume: () => undefined,
      refreshOnBoot: true,
    },
    clock: { now: () => 5_000 },
    ids: { next: () => 'id-1' },
    useCases: {
      load: () => new Promise((resolve) => {
        releaseLoad = () => resolve({ ok: true, session: diskSession })
      }),
      send: async () => ({ ok: true, session: cached, round: {} }),
      stop: async () => ({ ok: true, message: null }),
      regenerate: async () => ({ ok: true, session: cached }),
      switchVersion: async () => ({ ok: true, session: cached }),
    },
  })

  const initialSnap = core.getSnapshot()
  assert.equal(initialSnap.session, cached)
  assert.notEqual(initialSnap.blockedReason, 'session-missing')
  assert.equal(initialSnap.title, 'Cached Title')
  assert.equal(initialSnap.messages.length, 2)

  let sessionChanges = 0
  let lastSession = initialSnap.session
  const unsub = core.subscribe(() => {
    const snap = core.getSnapshot()
    if (snap.session !== lastSession) {
      sessionChanges += 1
      lastSession = snap.session
    }
  })
  const booting = core.boot()
  releaseLoad()
  await booting
  assert.equal(sessionChanges, 0)
  assert.equal(core.getSnapshot().session, cached)
  unsub()
  core.dispose()
})

test('anti-flicker & seamless top integration structural gates hold across Workbench, Header, Layout and AGSL', async (t) => {
  assert.equal(SESSION_LOADING_DELAY_MS, 150)
  assert.ok(BOTTOM_REVEAL_FADE_MS >= 90 && BOTTOM_REVEAL_FADE_MS <= 160)

  const fastRoot = createRoot(() => SessionLoadingIndicator({
    label: '正在加载会话…',
    errorTitle: '加载失败',
    hasError: false,
    textColor: '#111111',
    compact: true,
  }), {})
  t.after(() => unmount(fastRoot))
  await settle(fastRoot, { maxTicks: 2, idleTicks: 1 })
  assert.equal(textOf(fastRoot.tree), '')

  const workbenchSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')
  assert.match(workbenchSrc, /startRenderingFromBottom:\s*true/)
  assert.doesNotMatch(workbenchSrc, /autoscrollToBottomThreshold/)
  assert.doesNotMatch(workbenchSrc, /<FlashList[\s\S]{0,120}key=\{/, 'FlashList 必须保持持久挂载以复用容器测量尺寸，严禁因 key 变化卸载重建产生 1 帧 onLayout 白闪')
  assert.match(workbenchSrc, /view\.historyPreview && visibleMessages\.length === 0 && view\.error === null/)
  assert.match(workbenchSrc, /case 'session-missing': return view\.error === null \? undefined : labels\.blockedSession/)
  assert.match(workbenchSrc, /listRef\.current\?\.getNativeScrollRef\(\)/)
  assert.match(workbenchSrc, /useSessionListResetKey/)
  assert.match(workbenchSrc, /BOTTOM_REVEAL_FADE_MS/)
  assert.doesNotMatch(workbenchSrc, /useState\s*\(/)
  // ChatGlassViewport / ChatComposer 常驻，不因 session-missing 提前 return 导致顶栏与输入舱闪退重排
  assert.ok(workbenchSrc.indexOf('<ChatGlassViewport') < workbenchSrc.indexOf('<SessionLoadingIndicator'))

  const indexSrc = readFileSync(new URL('../../apps/mobile/app/index.tsx', import.meta.url), 'utf8')
  assert.match(indexSrc, /cacheScope:\s*runtime\.container/)
  assert.match(indexSrc, /getCachedSessionSummary\(runtime\.container, headerSessionId\)/)
  assert.match(indexSrc, /optimisticSwitchSession\?\.\(target\)/)
  assert.match(indexSrc, /onPrefetchSession=\{sessions\.prefetchSession\}/)
  assert.match(indexSrc, /marginRight:\s*screenInsets\.right,\s*\},\s*drawer\.chatStyle\]/)
  assert.match(indexSrc, /isLiquidGlass \? \{\} : \{ paddingTop: insets\.top \}/, '液态玻璃主题下 chatSurface 外层不得切出 paddingTop: insets.top，默认主题保持经典安全区内边距')
  assert.match(indexSrc, /<ChatHeader[\s\S]{0,120}topInset=\{insets\.top\}/)
  assert.doesNotMatch(indexSrc, /router\.replace\(`\/\?sessionId=/)

  const adapterSrc = readFileSync(new URL('../../apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx', import.meta.url), 'utf8')
  assert.match(adapterSrc, /plateauRatio=\{0\.56\}/, '会话页顶部渐进模糊必须具备状态栏+顶栏平台区与长尾平滑过渡')
  assert.match(adapterSrc, /blurRadius=\{24\}/)
  assert.doesNotMatch(adapterSrc, /drawerRightSeamShadow/, '严禁在侧边栏右缘绘制直通顶底的垂直阴影切线，阴影必须由圆角会话卡片自身轮廓投射')
  assert.match(adapterSrc, /contentWidth/, 'DrawerGlassViewport 必须全屏贯通底板并仅按 contentWidth 约束左侧交互列')
  assert.match(indexSrc, /drawer\.chatClipStyle/, '会话主面板外层承载圆角轮廓阴影、内层按 chatClipStyle 裁切圆角内容')

  const lensKotlin = readFileSync(
    new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt', import.meta.url),
    'utf8',
  )
  assert.match(lensKotlin, /evalUnpremul/, 'AGSL 采样必须对离屏高斯模糊做预乘 Alpha 反归一化，消除顶边透明黑混入灰边')

  const authGateSrc = readFileSync(new URL('../../apps/mobile/src/presentation/accounts/AuthGateParts.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(authGateSrc, /elevation:\s*[1-9]/, '半透明 AuthGateCard 严禁启用 Android elevation > 0 以免投出 24dp 灰色外框与直角内洞')
  assert.doesNotMatch(authGateSrc, /marginHorizontal:\s*-24/, 'formStageClip 严禁负边距超出卡片 20dp 内边距引发边缘溢出')

  const tokensSrc = readFileSync(new URL('../../packages/ui-native/src/theme/tokens.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(tokensSrc, /glassCapsule:\s*Object\.freeze\(\{[\s\S]{0,180}elevation:\s*[1-9]/, '半透明液态胶囊严禁携带 Android elevation > 0')
  assert.doesNotMatch(tokensSrc, /glassLens:\s*Object\.freeze\(\{[\s\S]{0,180}elevation:\s*[1-9]/, '半透明液态透镜严禁携带 Android elevation > 0')

  // 5-Issue Real-Device Regression Guards:
  // 1) Drawer swipe-open blur active throughout mounted (never delayed until open=true finger release)
  const drawerSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatDrawer.tsx', import.meta.url), 'utf8')
  assert.match(drawerSrc, /active=\{props\.mounted\}/, '侧边栏滑开手势挂载首帧即须激活顶底模糊与胶囊透镜，严禁等到松手 open=true 才突变开启')
  assert.match(drawerSrc, /initialTopHeight=\{effectiveTopInset\}/)
  const targetKotlin = readFileSync(
    new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt', import.meta.url),
    'utf8',
  )
  assert.match(targetKotlin, /override fun onDescendantInvalidated/, 'LiquidGlassTargetView 必须监听子视图重绘与滚动以实时刷新透镜快照')
  assert.match(targetKotlin, /OnScrollChangedListener/)

  // 2) SettingsRow pressed highlight spans 100% full visible card width
  const settingsScreenSrc = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')
  assert.match(settingsScreenSrc, /rowTouch:\s*\{[\s\S]{0,120}marginHorizontal:\s*-CARD_PADDING_H[\s\S]{0,80}paddingHorizontal:\s*CARD_PADDING_H/, 'SettingsRow 按压高亮区必须横向铺满整张圆角卡片')

  // 3) Closing /settings when launched from ChatDrawer returns to open ChatDrawer (never force-dismisses drawer)
  assert.doesNotMatch(
    indexSrc,
    /if \(!drawerSettingsPending\.current\) return[\s\S]{0,120}drawer\.dismissNow\(\)/,
    '从侧边栏进入设置后退出必须回到原侧边栏，严禁在 useFocusEffect 中强行关闭侧边栏',
  )

  // 4) Inline ControlledHtml & ChatGraphic WebViews stay GPU hardware-accelerated (`androidLayerType="none"`)
  // and shield WebView via `WebViewSnapshotGuard` (`skipDuringSnapshot` + `isOffscreenCapturing()`) + zero-saveLayer
  // opaque edge-fade fast-path so neither 0.5x RenderNode capture nor software-layer demand-clipping can cause half-white strobing.
  const controlledHtmlSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/whalefall/controlled-html/ControlledHtml.tsx', import.meta.url), 'utf8')
  const chatGraphicSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/whalefall/math-mermaid/ChatGraphic.tsx', import.meta.url), 'utf8')
  const snapshotGuardSrc = readFileSync(new URL('../../apps/mobile/src/presentation/chat/whalefall/WebViewSnapshotGuard.tsx', import.meta.url), 'utf8')
  assert.match(controlledHtmlSrc, /androidLayerType="none"/)
  assert.doesNotMatch(controlledHtmlSrc, /androidLayerType=[\s\S]{0,80}'software'/)
  assert.match(controlledHtmlSrc, /<WebViewSnapshotGuard\b/)
  assert.doesNotMatch(controlledHtmlSrc, /const identity = JSON\.stringify\(\[[\s\S]{0,160}screen(?:Height|Width)/)
  assert.match(chatGraphicSrc, /androidLayerType="none"/)
  assert.doesNotMatch(chatGraphicSrc, /androidLayerType=[\s\S]{0,80}'software'/)
  assert.match(chatGraphicSrc, /<WebViewSnapshotGuard\b/)
  assert.match(snapshotGuardSrc, /skipDuringSnapshot/)
  assert.match(targetKotlin, /if \(skipDuringSnapshot\)\s*\{\s*if \(LiquidGlassRegistry\.isOffscreenCapturing\(\)\)\s*\{\s*return\s*\}/)
  assert.match(targetKotlin, /target is WebView/)
  assert.match(targetKotlin, /Color\.alpha\(edgeFadeSolidColor\) == 255/)

  // 5) Settings & subpages share uniform full sheet height, and SettingsDialogShell back/close orbs are symmetrical 34x34 without stuck 46dp orbHalo
  const settingsRouteSrc = readFileSync(new URL('../../apps/mobile/app/(main)/settings.tsx', import.meta.url), 'utf8')
  const dialogShellSrc = readFileSync(new URL('../../packages/ui-native/src/settings/SettingsDialogShell.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(settingsRouteSrc, /fitContent/, '设置主页与所有设置子页面必须保持一致面板高度，不得缩矮跳变')
  assert.doesNotMatch(dialogShellSrc, /orbHalo/, 'SettingsDialogShell 左上角返回球与右上角关闭球严禁嵌套外溢光环导致卡死放大')

})

test('useSessionListResetKey & useInitialBottomReady preserve new chat adoption and hide multi-message jump', async (t) => {
  let sessionId = null
  let count = 1
  let key
  const root = createRoot(() => {
    key = useSessionListResetKey(sessionId, count)
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)
  const initialNewKey = key

  sessionId = 'adopted-1'
  count = 2
  root.dirty = true
  await settle(root)
  assert.equal(key, initialNewKey)

  sessionId = 'other-2'
  count = 10
  root.dirty = true
  await settle(root)
  assert.notEqual(key, initialNewKey)

  let api
  let listKey = 's1:0'
  let msgCount = 10
  const root2 = createRoot(() => {
    api = useInitialBottomReady(listKey, true, msgCount)
    return null
  }, {})
  t.after(() => unmount(root2))
  await settle(root2, { maxTicks: 2, idleTicks: 1 })
  assert.equal(api.visible, false)

  api.notifyBottomSettled()
  await new Promise((resolve) => setTimeout(resolve, 25))
  await settle(root2, { maxTicks: 4, idleTicks: 2 })
  assert.equal(api.visible, true)
})

test('dual UI theme defaults to liquid-glass and switches live to classic + wallpaper-adaptive colorless edge dissolve', async () => {
  const uiThemeMod = await loadTsModule('packages/ui-native/src/theme/uiThemePreference.ts')
  const tokensMod = await loadTsModule('packages/ui-native/src/theme/tokens.ts')
  const settingsVmMod = await loadTsModule('apps/mobile/src/presentation/settings/settingsViewModel.ts')
  const kernelSettingsMod = await loadTsModule('src/services/settings.ts')
  assert.equal(uiThemeMod.DEFAULT_UI_THEME, 'liquid-glass')
  assert.equal(uiThemeMod.getUiTheme(), 'liquid-glass')
  assert.equal(settingsVmMod.createSettingsState().uiTheme, 'liquid-glass')
  assert.equal(kernelSettingsMod.useSettings.getState().uiTheme, 'liquid-glass')
  assert.equal(tokensMod.pickTokens('light', undefined, 'classic').motion.drawerMs, 240)
  assert.equal(tokensMod.pickTokens('light', undefined, 'liquid-glass').motion.drawerMs, 280)

  let notifications = 0
  const unsub = uiThemeMod.subscribeUiTheme(() => {
    notifications += 1
  })
  uiThemeMod.setUiTheme('classic')
  assert.equal(uiThemeMod.getUiTheme(), 'classic')
  assert.equal(notifications, 1)
  uiThemeMod.setUiTheme('liquid-glass')
  assert.equal(uiThemeMod.getUiTheme(), 'liquid-glass')
  assert.equal(notifications, 2)
  unsub()

  // Settings -> Appearance -> Theme exposes both Default (classic) and Liquid Glass cards
  const settingsScreenSrc = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')
  assert.match(settingsScreenSrc, /uiThemeClassic/)
  assert.match(settingsScreenSrc, /uiThemeLiquidGlass/)

  // Wallpaper-adaptive colorless progressive content dissolve (zero solid white/black block over backgrounds)
  const adapterSrc = readFileSync(new URL('../../apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx', import.meta.url), 'utf8')
  assert.match(adapterSrc, /targetId="chat-messages"/, '会话页边缘模糊与消融必须仅作用于消息内容层 chat-messages，保持底层任意壁纸 100% 原色通透')
  assert.match(adapterSrc, /mistPeakAlpha=\{0\}/, '会话页顶底渐进模糊必须为 0 纯色遮罩（mistPeakAlpha=0），严禁在彩色或图片背景上压出纯白/纯黑色块')
  const lensKt = readFileSync(
    new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt', import.meta.url),
    'utf8',
  )
  assert.match(lensKt, /uTintColor\.a <= 0\.002/, 'AGSL 边缘着色器支持无纯色透明散景消融分支')
  const targetKt = readFileSync(
    new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt', import.meta.url),
    'utf8',
  )
  assert.match(targetKt, /PorterDuff\.Mode\.DST_IN/, 'LiquidGlassTargetView 原生支持硬件缓存 DST_IN 渐隐遮罩')
  assert.doesNotMatch(adapterSrc, /edgeFadeColor=\{props\.backgroundColor\}/, 'ChatGlassViewport 严禁无条件把不透明 backgroundColor 传给 chat-messages 导致自定义壁纸上下出现黑边/白边')
  assert.match(adapterSrc, /props\.backdrop != null \? 'transparent'/, 'ChatGlassViewport 在存在自定义图片或预设渐变背景时必须强制 edgeFadeColor 为 transparent')
})

test('ControlledHtml runtime & viewability gates prevent offscreen capture thrashing, keyboard-resize remounts, and tall-card viewability flicker', async () => {
  const { measureReply, renderDocument } = await import('../../apps/mobile/src/presentation/chat/whalefall/controlled-html/runtime.mjs')

  // 1) measureReply accepts <= 2px subpixel/hairline border tolerance while still blocking real horizontal overflow
  assert.equal(
    measureReply(JSON.stringify({ type: 'wf-controlled-measure', token: 7, width: 342, height: 916 }), 7, 340),
    916,
  )
  assert.equal(
    measureReply(JSON.stringify({ type: 'wf-controlled-measure', token: 7, width: 345, height: 916 }), 7, 340),
    null,
  )

  // 2) renderDocument posts both ReactNativeWebView and Web parent iframe height replies + handles wf-update-root
  const doc = renderDocument('<style>.chat{padding:12px}</style><div class="chat">老婆 我错了还不行吗</div>', 42, false, false, 'light')
  assert.ok(typeof doc === 'string' && doc.includes('window.parent.postMessage'))
  assert.ok(doc.includes("d.type==='wf-update-root'"))

  // 3) ChatWorkbench & ChatWorkbenchClassic use viewAreaCoveragePercentThreshold: 0.1 and decouple fallbackVisible from pinnedToBottom
  const wbGlass = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')
  const wbClassic = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx', import.meta.url), 'utf8')
  for (const [label, src] of [['ChatWorkbench', wbGlass], ['ChatWorkbenchClassic', wbClassic]]) {
    assert.match(src, /viewAreaCoveragePercentThreshold:\s*0\.1/, `${label} must use viewAreaCoveragePercentThreshold: 0.1 so >8000px tall messages stay viewable`)
    assert.doesNotMatch(src, /itemVisiblePercentThreshold/, `${label} must not use itemVisiblePercentThreshold which drops tall HTML cards below 1% item height`)
    assert.doesNotMatch(src, /visibleMessageIds === null[\s\S]{0,120}pinnedToBottom/, `${label} fallbackVisible must not depend on pinnedToBottom`)
    assert.match(src, /!seen\.has\(messageId\) \? fallbackVisible : ids\.has\(messageId\)/, `${label} ViewabilityStore must preserve fallbackVisible for newly appended rows not yet observed by onViewableItemsChanged`)
  }
})
