// [layer: unit | 依赖: 无（纯函数与静态契约校验） | 耗时: <5s]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const tokensModule = await loadTsModule('packages/ui-native/src/theme/tokens.ts')
const guardsModule = await loadTsModule('packages/ui-native/src/guards.ts')
const tierPolicy = await loadTsModule('apps/mobile/src/shell/adapters/glassTierPolicy.ts')

const { pickTokens } = tokensModule
const { blankCommentsAndStrings } = guardsModule
const { ANDROID_MIN_AGSL_API_LEVEL, ANDROID_MIN_BLUR_API_LEVEL, parseAndroidApiLevel, resolveGlassTier } = tierPolicy

test('tokens：完整保留现有色板，同时提供 Liquid Glass 2.0 光学折射参数、高透表面与动效阶梯', () => {
  const light = pickTokens('light')
  const dark = pickTokens('dark')

  // 1. 现有色板零改动
  assert.equal(light.color.accent, '#3964fe')
  assert.equal(dark.color.accent, '#5686fe')
  assert.equal(light.color.bg, '#ffffff')
  assert.equal(dark.color.bg, '#151517')
  assert.equal(light.color.toastBg, '#353638')
  assert.equal(dark.color.toastBg, '#43454a')

  // 2. Liquid Glass 弹簧与凝胶微膨胀量化参数
  assert.deepEqual(light.motion.springPress, { mass: 1, stiffness: 256, damping: 19.2 })
  assert.deepEqual(light.motion.springSlide, { mass: 1, stiffness: 196, damping: 21 })
  assert.deepEqual(light.motion.springLiquid, { mass: 0.9, stiffness: 280, damping: 18 })
  assert.deepEqual(light.motion.springToast, { mass: 1, stiffness: 256, damping: 19.2 })
  assert.equal(light.motion.pressScale, 0.97)
  assert.equal(light.motion.pressSwellScale, 1.05)
  assert.equal(light.motion.dialogEnterScale, 0.92)
  assert.equal(light.motion.dialogExitScale, 0.97)
  assert.equal(light.motion.dialogExitMs, 150)
  assert.equal(light.motion.toastEnterScale, 0.8)
  assert.equal(light.motion.toastExitScale, 1.03)
  assert.equal(light.motion.toastExitMs, 150)

  // 3. Liquid Glass 2.0 光学透镜三档参数与去粉刷高透叠层
  assert.equal(light.glass.minControlGap, 8)
  assert.deepEqual(light.glass.radius, {
    toast: 22,
    popup: 24,
    popover: 26,
    card: 28,
    dialog: 38,
    pill: 4096,
  })
  assert.ok(light.glass.optics.clear.refractionDp >= 24)
  assert.ok(light.glass.optics.clear.saturation >= 1.7)
  assert.ok(light.glass.optics.regular.dispersion > 0)
  assert.ok(dark.glass.optics.tinted.rimIntensity > 0.8)
  assert.ok(light.shadow.glassCapsule.shadowRadius >= 20)
  assert.ok(light.shadow.glassLens.shadowRadius >= 10)
  assert.equal(dark.glass.minControlGap, 8)
})

test('resolveGlassTier：支持 Tier 3 AGSL 折射透镜、Tier 2 实时模糊及 Tier 1 受限安全回退', () => {
  assert.equal(ANDROID_MIN_BLUR_API_LEVEL, 31)
  assert.equal(ANDROID_MIN_AGSL_API_LEVEL, 33)
  assert.equal(parseAndroidApiLevel(30), 30)
  assert.equal(parseAndroidApiLevel('33'), 33)
  assert.equal(parseAndroidApiLevel(undefined), null)

  const baseAndroidEligible = {
    os: 'android',
    androidApiLevel: 33,
    isDom: false,
    reducedMotion: false,
    lowPower: false,
    hasBlurTarget: true,
    surfaceScope: 'same-window',
    variant: 'capsule',
  }

  // API >= 33 + 原生透镜模块就绪 → Tier 3 (AGSL SDF 折射透镜)
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, hasNativeLens: true }), 'tier3')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: 34, hasNativeLens: true, variant: 'control' }), 'tier3')

  // API 31–32（Android 12）或未挂载原生透镜时的 API >= 31 → Tier 2
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: 32, hasNativeLens: true }), 'tier2')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: 31 }), 'tier2')
  assert.equal(resolveGlassTier(baseAndroidEligible), 'tier2')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, variant: 'toast' }), 'tier2')

  // API < 31 / 缺失版本 → 强制 Tier 1（绝不挂载 BlurView）
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: 30, hasNativeLens: true }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: 29 }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, androidApiLevel: null }), 'tier1')

  // 独立原生 Modal 窗口 / Dialog / 嵌套子玻璃（防二次穿透采样底图黑字）→ Android 下强制 Tier 1
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, hasNativeLens: true, surfaceScope: 'modal-window' }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, hasNativeLens: true, surfaceScope: 'nested' }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, hasNativeLens: true, variant: 'dialog' }), 'tier1')

  // 缺失同级采样目标 / Web / reducedMotion / lowPower → 强制 Tier 1
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, hasBlurTarget: false }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, isDom: true, hasNativeLens: true }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, reducedMotion: true, hasNativeLens: true }), 'tier1')
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, lowPower: true, hasNativeLens: true }), 'tier1')

  // iOS 在常规且非受限场景下走 Tier 2
  assert.equal(resolveGlassTier({ ...baseAndroidEligible, os: 'ios', androidApiLevel: null }), 'tier2')
})

test('源码门禁：原生 AGSL 重入保护、ui-native 零原生依赖、三岛悬浮顶栏与无遮挡墙视口结构正确', async () => {
  const glassSurfaceRaw = await readFile(
    path.join(ROOT, 'packages/ui-native/src/components/GlassSurface.tsx'),
    'utf8',
  )
  const glassSurfaceSource = blankCommentsAndStrings(glassSurfaceRaw)
  assert.doesNotMatch(glassSurfaceRaw, /from\s+['"]expo-blur['"]/, 'ui-native 不得直接依赖 expo-blur')
  assert.doesNotMatch(glassSurfaceRaw, /from\s+['"]expo-linear-gradient['"]/, 'ui-native 不得直接依赖 expo-linear-gradient')
  assert.doesNotMatch(glassSurfaceSource, /Platform\.OS/, 'GlassSurface 不得耦合平台身份判断')

  const adapterSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'),
    'utf8',
  )
  const gateIndex = adapterSource.indexOf("if (tier !== 'tier2')")
  const blurViewIndex = adapterSource.indexOf('<BlurView')
  assert.ok(gateIndex > 0 && blurViewIndex > gateIndex, 'BlurView 必须受 resolveGlassTier === "tier2" 严格门控，确保 API < 31 绝不挂载')
  assert.match(adapterSource, /blurTarget=\{blurTargetRef\}/, 'Android BlurView 必须指向局部同级 blurTargetRef')
  assert.match(adapterSource, /targetId="chat-backdrop"/, '列表内部控件应采样纯背景层防前景文字重影')
  assert.match(adapterSource, /targetId="chat-primary"/, '悬浮胶囊应采样完整背景+消息列表层')
  assert.match(adapterSource, /targetId="drawer-primary"/, '侧边栏悬浮胶囊与顶底渐进模糊必须采样 drawer-primary')
  assert.doesNotMatch(adapterSource, /0\.98\)/, '底部不得保留 0.98 不透明实色渐变遮挡墙')

  const kotlinLensSource = await readFile(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt'),
    'utf8',
  )
  assert.match(kotlinLensSource, /uniform shader backdrop;/)
  assert.match(kotlinLensSource, /isCapturingSelf/)
  assert.match(kotlinLensSource, /super\.dispatchDraw\(canvas\)/)

  const headerRaw = await readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatHeader.tsx'), 'utf8')
  const headerCode = blankCommentsAndStrings(headerRaw)
  assert.doesNotMatch(headerCode, /useState\s*\(/, 'ChatHeader 保持零 useState')
  assert.doesNotMatch(headerCode, /radius=\{0\}/, 'ChatHeader 已彻底移除直角通栏灰条')

  const modalSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/Modal.tsx'), 'utf8')
  const menuSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/Menu.tsx'), 'utf8')
  const selectSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/Select.tsx'), 'utf8')
  const modelPickerSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/ComposerModelPicker.tsx'),
    'utf8',
  )
  assert.match(modalSource, /surfaceScope="modal-window"/)
  assert.match(menuSource, /surfaceScope="modal-window"/)
  assert.match(modalSource, /useGlassModalBackdropEffect/, '重模态确认弹窗保留底层模糊')
  assert.doesNotMatch(menuSource, /useGlassModalBackdropEffect/, '小模块操作菜单不得触发全屏背景模糊')
  assert.doesNotMatch(selectSource, /useGlassModalBackdropEffect/, '小模块下拉选择器不得触发全屏背景模糊')
  assert.doesNotMatch(modelPickerSource, /useGlassModalBackdropEffect/, '输入栏模型选择小浮层不得触发全屏背景模糊')

  const drawerSource = await readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatDrawer.tsx'), 'utf8')
  assert.match(drawerSource, /<DrawerGlassViewport/, '侧边栏必须接入 DrawerGlassViewport 支持顶底渐进模糊与高透折射胶囊')
  assert.match(drawerSource, /stickySectionHeadersEnabled=\{false\}/, '侧边栏分组标题随列表自然滚入渐进模糊带，杜绝“今天”与会话行重叠')

  const buttonSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/Button.tsx'), 'utf8')
  assert.match(buttonSource, /Animated\.createAnimatedComponent\(Pressable\)/)
  assert.match(buttonSource, /props\.style/)

  assert.match(kotlinLensSource, /smoothRoundBoxSdf/, 'AGSL 透镜必须采用 C1 平滑 SDF 消除 45° 对角折痕与灰色条纹')
  assert.match(kotlinLensSource, /uDarkMode/, 'AGSL 透镜必须支持深浅色自适应菲涅尔边缘')
  assert.match(kotlinLensSource, /uProgressiveEdge/, 'AGSL 透镜必须支持会话页顶/底渐进羽化边缘模糊')
  assert.match(adapterSource, /ProgressiveViewportEdgeBlur/, 'ChatGlassViewport 必须挂载会话页顶/底渐进模糊层')

  const kotlinRegistrySource = await readFile(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt'),
    'utf8',
  )
  assert.match(kotlinRegistrySource, /ValueAnimator/, '主窗口背景 GPU 模糊必须支持平滑插值过渡动画')

  const mainLayoutSource = await readFile(
    path.join(ROOT, 'apps/mobile/app/(main)/_layout.tsx'),
    'utf8',
  )
  assert.match(mainLayoutSource, /RootModalGlassProvider/, '全局透明模态栈必须接入 RootModalGlassProvider')
  assert.match(mainLayoutSource, /useInWindowRouteBackdropBlur/, '同窗口透明模态栈必须仅对底层 chat-route-root 施加模糊')
  assert.doesNotMatch(mainLayoutSource, /useGlassModalBackdropEffect/, '同窗口 (main) 路由严禁模糊整颗 android.R.id.content 导致自身前景被糊化')
  assert.match(kotlinRegistrySource, /setTargetBackdropBlur/, 'LiquidGlassRegistry 必须支持按 targetId 精准模糊底层主聊天路由')

  const authSegmentSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthSegment.tsx'),
    'utf8',
  )
  assert.match(authSegmentSource, /4 \* p \* \(1 - p\)/, '登录/注册分段器必须同步具备水滴钟形拉伸物理动效')

  const workbenchSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    'utf8',
  )
  assert.match(workbenchSource, /<ChatGlassViewport/)
  assert.doesNotMatch(workbenchSource, /fullscreenBlurTargetRef/)
})

test('账号与全局液态玻璃弹层：原地零跳闪切换、水滴拖拽发光透镜、一体无接缝半透明玻璃面板与全端跟手下滑关闭', async () => {
  const rootLayoutSource = await readFile(path.join(ROOT, 'apps/mobile/app/_layout.tsx'), 'utf8')
  const authLayoutSource = await readFile(path.join(ROOT, 'apps/mobile/app/(auth)/_layout.tsx'), 'utf8')
  const loginRouteSource = await readFile(path.join(ROOT, 'apps/mobile/app/(auth)/login.tsx'), 'utf8')
  const authPartsSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthGateParts.tsx'),
    'utf8',
  )
  const authSegmentSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthSegment.tsx'),
    'utf8',
  )
  const dialogShellSource = await readFile(
    path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShell.tsx'),
    'utf8',
  )
  const chatSettingsSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx'),
    'utf8',
  )
  const sourceSheetSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/wallet/SourceSheet.tsx'),
    'utf8',
  )

  // 1. (auth) 透明模态栈 + 双作用域底层模糊，消除顶部 #101011 死黑背景墙且不模糊自身前景
  assert.match(rootLayoutSource, /name="\(auth\)"[\s\S]*?presentation:\s*'transparentModal'/)
  assert.match(authLayoutSource, /useInWindowAuthBackdropBlur/)
  assert.doesNotMatch(authLayoutSource, /useGlassModalBackdropEffect/)

  // 2. 登录↔注册原地零跳闪切换（UnifiedAuthScreen 持久挂载同一个水滴分段器与玻璃面板）
  assert.match(loginRouteSource, /<UnifiedAuthScreen/)
  assert.doesNotMatch(loginRouteSource, /router\.push\(['"]\/register/)

  // 3. 水滴分段器支持手指横向跟手拖拽与浮起冰晶透镜光晕，且消除顶栏下方环境光水平分界线
  assert.match(authSegmentSource, /PanResponder\.create/)
  assert.match(authSegmentSource, /lensHalo/)
  assert.doesNotMatch(authPartsSource, /backdrop="opaque"/)
  assert.match(authPartsSource, /useSettingsSheetScrollBinding/)

  // 4. 所有底部弹层均支持 1:1 跟手下滑关闭与顶部抓手胶囊条，紧凑表单自适应贴底无大片空白
  assert.match(dialogShellSource, /PanResponder\.create/)
  assert.match(dialogShellSource, /grabberPill/)
  assert.match(dialogShellSource, /useSettingsSheetScrollBinding/)
  assert.match(dialogShellSource, /dialogFitContent/, '紧凑表单弹层必须自适应内容贴底，消除底部大片空白')
  assert.match(chatSettingsSource, /PanResponder\.create/)
  assert.match(sourceSheetSource, /PanResponder\.create/)
})

test('全页面液态玻璃在线切换与持久化：Reanimated SharedValue 同步、常驻 transparentModal、冰霜胶囊按钮与全量浮层覆盖', async () => {
  const drawerTransitionSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/useChatDrawerTransition.ts'),
    'utf8',
  )
  assert.match(drawerTransitionSource, /const liquidMode = useSharedValue\(isLiquidGlass \? 1 : 0\)/)
  assert.match(drawerTransitionSource, /liquidMode\.value > 0\.5/)
  assert.match(drawerTransitionSource, /\[drawerWidth, isLiquidGlass, liquidMode, progress\]/)

  const settingsStoreSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/settings/settingsStore.ts'),
    'utf8',
  )
  const themeBlock = settingsStoreSource.split('if (next.state.theme !== prev.state.theme)')[1]?.split('if (next.state.uiTheme !== prev.state.uiTheme)')[0] ?? ''
  assert.doesNotMatch(themeBlock, /uiThemeRevision\s*\+=\s*1/, '色板切换不得误递增 uiThemeRevision 阻断冷启动 SQLite uiTheme 恢复')

  const rootLayoutSource = await readFile(path.join(ROOT, 'apps/mobile/app/_layout.tsx'), 'utf8')
  const authScreenBlock = rootLayoutSource.split('name="(auth)"')[1]?.split('</Stack>')[0] ?? ''
  assert.doesNotMatch(authScreenBlock, /isLiquidGlass\s*\?\s*\{[\s\S]*?presentation:\s*'transparentModal'/, '(auth) 必须常驻 transparentModal 保证 Android 真机在线切换后仍具备透明模态窗口')

  const buttonSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/Button.tsx'), 'utf8')
  assert.match(buttonSource, /borderColor:\s*look\.borderColor/, 'LiquidGlassButton 各变体必须按光学材质渲染清晰冰霜/水晶描边，杜绝白底隐形按钮')
  assert.match(buttonSource, /useGlassControlSheen/, 'LiquidGlassButton 必须采用 100% 满幅单轮廓连续玻璃光泽')
  assert.doesNotMatch(buttonSource, /height:\s*'4\d%'/, 'LiquidGlassButton 严禁使用半高内嵌胶囊以免圆角蒙版错位')

  const tokenUsageSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/MessageTokenUsageEntry.tsx'),
    'utf8',
  )
  assert.match(tokenUsageSource, /useUiTheme\(\)\s*===\s*'liquid-glass'/)
  assert.match(tokenUsageSource, /<GlassSurface/)
  assert.match(tokenUsageSource, /useGlassModalBackdropEffect/)

  const updateDialogSource = await readFile(path.join(ROOT, 'packages/ui-native/src/update/UpdateDialog.tsx'), 'utf8')
  assert.match(updateDialogSource, /<GlassSurface/)
  assert.match(updateDialogSource, /useGlassModalBackdropEffect/)

  const sessionsRouteSource = await readFile(path.join(ROOT, 'apps/mobile/app/(screen)/sessions.tsx'), 'utf8')
  assert.match(sessionsRouteSource, /borderRadius:\s*999/, '全屏会话页操作按钮在液态玻璃下必须呈现冰霜胶囊态')
})

test('单轮廓液态玻璃零错位门禁：严禁半高内嵌圆角蒙版、顶边横切白条与外框/内框双描边环', async () => {
  const glassSurfaceSource = await readFile(
    path.join(ROOT, 'packages/ui-native/src/components/GlassSurface.tsx'),
    'utf8',
  )
  assert.doesNotMatch(glassSurfaceSource, /convexDomeHighlight|topSpecularSheen/, 'GlassSurface 严禁渲染半高穹顶或顶边直线白条')
  assert.match(glassSurfaceSource, /!bordered \|\| liveBackdrop !== null\s*\?\s*NO_BORDER_STYLE/, 'liveBackdrop 激活时外层 root 必须关闭边框，根除双层错位白圈')

  const noPartialOverlayFiles = [
    'packages/ui-native/src/components/Button.tsx',
    'packages/ui-native/src/components/Select.tsx',
    'packages/ui-native/src/components/Modal.tsx',
    'packages/ui-native/src/components/ContentColumn.tsx',
    'packages/ui-native/src/settings/SettingsDialogShell.tsx',
    'apps/mobile/src/presentation/chat/ChatComposer.tsx',
    'apps/mobile/src/presentation/chat/ComposerModelPicker.tsx',
    'apps/mobile/src/presentation/chat/MessageTokenUsageEntry.tsx',
    'apps/mobile/src/presentation/settings/SettingsScreen.tsx',
  ]
  for (const rel of noPartialOverlayFiles) {
    const content = await readFile(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(content, /height:\s*'[34]\d%'/, `${rel} 不得包含 30%-49% 半高内嵌圆角蒙版`)
    assert.doesNotMatch(content, /outerContour/, `${rel} 不得包含重复内嵌边框环`)
  }

  const tokenUsageSource = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/MessageTokenUsageEntry.tsx'),
    'utf8',
  )
  assert.match(tokenUsageSource, /isLiquidGlass\s*\?\s*\{\s*backgroundColor:\s*'transparent',\s*borderWidth:\s*0,/, '本轮消耗额度外层容器在液态玻璃下必须设 borderWidth: 0 由 GlassSurface 唯一承担圆角描边')
})

test('登录/认证与弹层顶栏自适应 Flex 布局 + 软键盘未补偿偏移避让：彻底根除固定坐标遮盖与聚焦框裁剪', async () => {
  const [authParts, authClassic, unifiedAuth, registerScreen, dialogShell, dialogClassic] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthGateParts.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthGatePartsClassic.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/accounts/UnifiedAuthScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/accounts/RegisterScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShell.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShellClassic.tsx'), 'utf8'),
  ])

  for (const [label, content] of [
    ['AuthGateParts.tsx', authParts],
    ['AuthGatePartsClassic.tsx', authClassic],
  ]) {
    assert.doesNotMatch(content, /position:\s*'absolute'/, `${label} 不得使用绝对定位硬编码密码眼标或获取验证码坐标`)
    assert.doesNotMatch(content, /boxShadow:/, `${label} 输入框不得使用盒外 boxShadow 聚焦环以免被父容器顶边裁切`)
    assert.match(content, /inputTrailingSlot/, `${label} 尾部控件必须通过 Flex trailing 槽位同行自适应排布`)
  }

  assert.doesNotMatch(unifiedAuth, /paddingRight=\{108\}/, 'UnifiedAuthScreen 验证码框不得硬编码 paddingRight={108}')
  assert.doesNotMatch(registerScreen, /paddingRight=\{108\}/, 'RegisterScreen 验证码框不得硬编码 paddingRight={108}')
  assert.match(authParts, /!isMorphing \|\| reducedMotion \|\| stageHeight\.value <= 0/, 'SharedAuthCard 静止态必须释放固定像素高度与 overflow 裁剪')
  assert.doesNotMatch(dialogShell, /backOrb:\s*\{[\s\S]*?position:\s*'absolute'/, 'SettingsDialogShell 顶栏返回球必须走三栏 Flex 自适应布局')
  assert.doesNotMatch(dialogShell, /closeOrb:\s*\{[\s\S]*?position:\s*'absolute'/, 'SettingsDialogShell 顶栏关闭球必须走三栏 Flex 自适应布局')
  assert.match(dialogShell, /uncompensatedKeyboardInset/, 'SettingsDialogShell 必须计算未补偿软键盘高度以避免双扣并保障全高面板滚动避让')
  assert.match(dialogClassic, /uncompensatedKeyboardInset/, 'SettingsDialogShellClassic 必须同步保障软键盘底部滚动留白')
})

test('新会话/短对话防空白推顶与防滚动卡死 + 消息气泡液态玻璃材质门禁', async () => {
  const { shouldEnableBottomRenderAnchor } = await loadTsModule(
    'apps/mobile/src/presentation/chat/useInitialBottomReady.ts',
  )

  // 1. 新建 1 轮短会话（"你好" -> "你好呀"，总高 500dp < 视口 852dp）：严禁开启 startRenderingFromBottom 产生 516dp 顶部假空白
  assert.equal(
    shouldEnableBottomRenderAnchor({
      visibleMessageCount: 2,
      measuredContentHeight: 500,
      viewportHeight: 852,
      bottomPadding: 164,
      currentlyAnchored: false,
    }),
    false,
  )

  // 2. 4 条短消息未撑满视口（items + top = 760 - 164 = 596dp < 852dp）：严禁开启 startRenderingFromBottom
  assert.equal(
    shouldEnableBottomRenderAnchor({
      visibleMessageCount: 4,
      measuredContentHeight: 760,
      viewportHeight: 852,
      bottomPadding: 164,
      currentlyAnchored: false,
    }),
    false,
  )

  // 3. 多轮长会话真正超出视口（items + top = 1420 - 164 = 1256dp >= 852 + 8）：安全开启贴底锚定且 FlashList adjustmentMargin 恒为 0
  assert.equal(
    shouldEnableBottomRenderAnchor({
      visibleMessageCount: 10,
      measuredContentHeight: 1420,
      viewportHeight: 852,
      bottomPadding: 164,
      currentlyAnchored: false,
    }),
    true,
  )

  const [workbench, workbenchClassic, chatBubble, messageBubble, adapterSrc] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/ChatBubble.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/chat/MessageBubble.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'), 'utf8'),
  ])

  assert.match(workbench, /if \(pinned && canAnchorFromBottom\) return \{ startRenderingFromBottom: true \}/)
  assert.match(workbenchClassic, /if \(pinned && canAnchorFromBottom\) return \{ startRenderingFromBottom: true \}/)
  assert.doesNotMatch(workbench, /\[pinned,\s*messageCount,\s*props\.historySessionId/, '被动滚过贴底阈值不得触发同步 scrollToBottomImmediate 抢夺手势')

  assert.match(chatBubble, /<GlassSurface[\s\S]*?variant="capsule"[\s\S]*?material="clear"/, '液态玻璃主题下用户消息气泡必须挂载 GlassSurface 实时折射/冰霜胶囊')
  assert.match(messageBubble, /<GlassSurface[\s\S]*?variant="capsule"[\s\S]*?material="clear"/, '独立 MessageBubble 在液态玻璃主题下必须同步支持 GlassSurface')
  assert.match(adapterSrc, /targetId:\s*scopeMode === 'inside-list' \? 'chat-backdrop' : 'chat-primary'[\s\S]*?allowDomBackdrop:\s*true/, 'ChatGlassViewport 必须对列表内消息气泡同时开启原生 chat-backdrop 与 DOM 冰霜模糊')
})

test('全端控件扁平化液态玻璃边缘折射统一 + 去蓝化纯中性色调门禁', async () => {
  const {
    liquidGlassInsetRimShadow,
    liquidGlassRimBorderColor,
    liquidGlassRimStyle,
  } = await loadTsModule('packages/ui-native/src/components/GlassSurface.tsx')

  // 1. 边缘折射原语必须产出内向 inset 弯月面折射阴影（零盒外扩散防裁剪）并命中静态冻结缓存
  for (const dark of [false, true]) {
    for (const tone of ['control', 'active', 'card', 'field', 'danger']) {
      const s1 = liquidGlassRimStyle(dark, tone)
      const s2 = liquidGlassRimStyle(dark, tone)
      assert.equal(s1, s2, `liquidGlassRimStyle(${dark}, ${tone}) 常态必须复用同一冻结对象`)
      assert.equal(Object.isFrozen(s1), true)
      assert.match(String(s1.boxShadow), /^inset /, '边缘折射必须全部为内向 inset 阴影，严禁盒外阴影错位或被裁剪')
      assert.doesNotMatch(
        String(s1.boxShadow),
        /inset\s+[-0-9.]+(?:px)?\s+[-0-9.]+(?:px)?\s+(?:0\.[1-9]|[1-9])/,
        'inset 阴影模糊半径必须严格为 0，杜绝 Android InsetBoxShadowDrawable 触发 CPU BlurMaskFilter 软件掩码掉帧',
      )
      assert.equal(typeof liquidGlassRimBorderColor(dark, tone), 'string')
      if (tone !== 'field') assert.match(liquidGlassInsetRimShadow(dark, tone, true), /inset 0 0 0 1\.4px/)
    }
  }

  // 2. 关键交互控件与分组卡片必须统一接入边缘折射与满幅连续光泽
  const [
    adapterSrc,
    kotlinLensSrc,
    buttonSrc,
    selectSrc,
    sectionCardSrc,
    composerSrc,
    pickerSrc,
    settingsSrc,
    modelsSrc,
    walletSrc,
    authPartsSrc,
  ] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'), 'utf8'),
    readFile(
      path.join(
        ROOT,
        'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt',
      ),
      'utf8',
    ),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/Button.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/Select.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/ContentColumn.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatComposer.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ComposerModelPicker.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/models/ModelsScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/wallet/WalletScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/accounts/AuthGateParts.tsx'), 'utf8'),
  ])

  assert.doesNotMatch(
    adapterSrc,
    /renderControlSheenNode\s*=\s*\([^)]*\)\s*:\s*ReactNode\s*=>\s*null/,
    'renderControlSheenNode 必须渲染满幅连续对角折射光泽而非空返回',
  )
  assert.match(sectionCardSrc, /liquidGlassRimStyle\(isDark,\s*'card'\)/)
  assert.match(selectSrc, /liquidGlassInsetRimShadow/)
  assert.match(composerSrc, /liquidGlassRimStyle/)
  assert.match(pickerSrc, /liquidGlassRimStyle/)
  assert.match(settingsSrc, /liquidGlassRimStyle/)
  assert.match(modelsSrc, /liquidGlassRimStyle/)
  assert.match(walletSrc, /liquidGlassRimStyle/)
  assert.match(authPartsSrc, /liquidGlassRimStyle/)

  // 3. 液态玻璃专属实现文件零刻意蓝色点缀（纯中性白/炭黑玻璃色调统一）
  const pureLiquidFiles = [
    ['Button.tsx', buttonSrc],
    ['ChatComposer.tsx', composerSrc],
    ['ComposerModelPicker.tsx', pickerSrc],
    ['AuthGateParts.tsx', authPartsSrc],
  ]
  for (const [name, content] of pureLiquidFiles) {
    assert.doesNotMatch(
      content,
      /tokens\.color\.(accent|brandText|primaryHover|switchSelectedFill)|rgba\(\s*(86,\s*134,\s*254|57,\s*100,\s*254|78,\s*124,\s*255|216,\s*230,\s*255)|#(9ec2ff|eaf2ff|dce8ff|e6f0ff)/i,
      `${name} 液态玻璃实现不得残留刻意蓝色填充/描边/文字色值`,
    )
  }
  assert.doesNotMatch(
    kotlinLensSrc,
    /224,\s*236,\s*255|200,\s*218,\s*255|148,\s*168,\s*204/,
    '原生 AGSL 边缘折射描边必须采用纯中性无蓝偏色阶',
  )
})

test('P0 回归 1：Select 向上展开（字重/行高）使用 bottom 贴合触发器上缘并归一化 Modal 根节点坐标，消除 176dp 悬空漂移', async () => {
  const [selectSrc, selectClassicSrc, menuSrc] = await Promise.all([
    readFile(path.join(ROOT, 'packages/ui-native/src/components/Select.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/SelectClassic.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'packages/ui-native/src/components/Menu.tsx'), 'utf8'),
  ])

  for (const [label, src] of [['Select.tsx', selectSrc], ['SelectClassic.tsx', selectClassicSrc]]) {
    assert.doesNotMatch(
      src,
      /anchor\.y\s*-\s*ANCHOR_OFFSET\s*-\s*maxHeight/,
      `${label} 向上展开严禁减去 MENU_MAX_HEIGHT(320) 导致 3 项短菜单向上漂移`,
    )
    assert.match(src, /viewportH\s*-\s*relY\s*\+\s*(?:offset|ANCHOR_OFFSET)/, `${label} 向上展开必须使用 bottom 贴合触发器上缘`)
    assert.match(src, /modalRootRef/, `${label} 必须通过 modalRootRef.measureInWindow 归一化 RNModal 窗口坐标`)
  }
  assert.match(menuSrc, /modalRootRef/, 'Menu.tsx 必须同步归一化 RNModal 窗口坐标')
})

test('P0 回归 2：字号与背景滑动条复刻 Liquid Glass RangeSlider 宽透镜折射与两端内缩对齐，全程原生 UI 线程 GestureDetector + Reanimated 驱动', async () => {
  const [settingsSrc, chatSettingsSrc] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx'), 'utf8'),
  ])

  assert.doesNotMatch(settingsSrc, /const \[dragX,\s*setDragX\]/, 'ReadingSizePanel 拖动期间严禁逐帧调用 setDragX 引发整树重渲染')
  assert.match(settingsSrc, /LENS_THUMB_W\s*=\s*54/, 'ReadingSizePanel 必须具备 RangeSlider 宽折射玻璃透镜几何')
  assert.match(settingsSrc, /Gesture\.Pan\(\)[\s\S]{0,160}\.activeOffsetX\(\[-3,\s*3\]\)[\s\S]{0,80}\.failOffsetY\(\[-10,\s*10\]\)/, 'ReadingSizePanel 必须通过原生 UI 线程 Gesture.Pan 锁定横向拖拽并让渡纵向滚动')
  assert.match(settingsSrc, /1 - 0\.44 \* pc/, 'ReadingSizePanel 必须实现 RangeSlider 两端内缩钳制，杜绝 0% / 100% 胶囊悬出轨道')
  assert.match(settingsSrc, /frostPillAnimStyle/, 'ReadingSizePanel 常态白霜胶囊按住时必须平滑消融为清透折射透镜')
  assert.match(chatSettingsSrc, /SHEET_LENS_W/, 'ChatSettingsSheet SettingsSlider 必须同步支持液态玻璃宽透镜滑块')
  assert.doesNotMatch(chatSettingsSrc, /<RNModal\b|<GestureHandlerRootView\b/, 'ChatSettingsSheet 必须作为同窗浮层复用根级 GestureHandlerRootView，避免 RNModal 窗口销毁焦点阻塞')
  assert.match(chatSettingsSrc, /useGlassRouteBackdropEffect\(props\.visible\)/, 'ChatSettingsSheet 背景模糊必须绑定 props.visible 与退场动画并行解除')
  assert.match(chatSettingsSrc, /Gesture\.Pan\(\)[\s\S]{0,200}\.activeOffsetX\(\[-3,\s*3\]\)[\s\S]{0,80}\.failOffsetY\(\[-10,\s*10\]\)/, 'SettingsSlider 必须使用原生 UI 线程 Gesture.Pan 解决 Android ACTION_DOWN 不绑定导致滑不动的问题')
  assert.match(chatSettingsSrc, /1 - 0\.44 \* pc/, 'SettingsSlider 必须实现 RangeSlider 两端内缩钳制，解决 0 px 白色胶囊向左溢出轨道边缘')
})

test('P0 回归 3：Android 原生相册与跨端句柄支持多选图片上传（photoPickMultiple + EXTRA_ALLOW_MULTIPLE）', async () => {
  const [kotlinModSrc, handlesSrc] = await Promise.all([
    readFile(
      path.join(
        ROOT,
        'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt',
      ),
      'utf8',
    ),
    readFile(path.join(ROOT, 'apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts'), 'utf8'),
  ])

  assert.match(kotlinModSrc, /AsyncFunction\("photoPickMultiple"\)/)
  assert.match(kotlinModSrc, /android\.provider\.extra\.PICK_IMAGES_MAX/)
  assert.match(kotlinModSrc, /Intent\.EXTRA_ALLOW_MULTIPLE/)
  assert.match(kotlinModSrc, /for \(index in 0 until clip\.itemCount\)/)

  const { loadJingluoNativeHandles } = await loadTsModule('apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts')
  let capturedLimit = 0
  const handles = loadJingluoNativeHandles({
    photoPick: async () => ({ uri: 'file:///cache/one.jpg', name: 'one.jpg', mimeType: 'image/jpeg', size: 120 }),
    photoPickMultiple: async (maxItems) => {
      capturedLimit = maxItems
      return [
        { uri: 'file:///cache/a.jpg', name: 'a.jpg', mimeType: 'image/jpeg', size: 120 },
        { uri: 'file:///cache/b.png', name: 'b.png', mimeType: 'image/png', size: 240 },
      ]
    },
  })
  assert.ok(handles.photoPicker?.pickMultiple, '原生宿主提供 photoPickMultiple 时应暴露 pickMultiple 句柄')
  const picked = await handles.photoPicker.pickMultiple({ maxItems: 12 })
  assert.equal(capturedLimit, 12)
  assert.equal(picked?.length, 2)
  assert.equal(handlesSrc.includes('PHOTO_PICKER_MALFORMED_RESULT'), true)
})

test('P0 回归 4：深浅色互切与字号字重切换时 WhaleFallRichBody 渲染期同步推送 updateProps 且 MemoHistoryRow 立即刷新', async () => {
  const [wfSrc, wbSrc, wbcSrc] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/WhaleFallRichBody.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx'), 'utf8'),
  ])

  const syncCallIdx = wfSrc.indexOf('syncSurfaceOptionsNow()')
  const sliceRenderIdx = wfSrc.indexOf('rawHandle.renderSliceItem')
  assert.ok(syncCallIdx > 0 && sliceRenderIdx > syncCallIdx, 'WhaleFallRichBody 必须在读取 renderSliceItem 和写入 rowCache 前同步调用 syncSurfaceOptionsNow()')
  assert.match(wfSrc, /rowCache\.bodyFontKey !== bodyFontKey/, 'rowCache 必须在字号/行高/字重变化时立即清空')

  for (const [label, src] of [['ChatWorkbench.tsx', wbSrc], ['ChatWorkbenchClassic.tsx', wbcSrc]]) {
    assert.match(src, /prev\.themeSignature === next\.themeSignature/, `${label} MemoHistoryRow 比较器必须校验 themeSignature 防止深浅色切换锁死旧配色`)
    assert.match(src, /replyExtras: props\.replyExtras,\s*themeSignature,/, `${label} FlashList extraData 必须携带 themeSignature`)
  }
})

test('P0 回归 5：设置/外观/弹层 120fps 丝滑滚动门禁（零 pullScrollLocked 锁死、滑块纵向让渡、模糊背景层休眠与零 selectable 抢焦点跳滚）', async () => {
  const [dialogShellSrc, settingsSrc, chatSettingsSrc, registryKt, targetKt] = await Promise.all([
    readFile(path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShell.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx'), 'utf8'),
    readFile(
      path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt'),
      'utf8',
    ),
    readFile(
      path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt'),
      'utf8',
    ),
  ])

  // 1. SettingsDialogShell 严禁在触控中段翻转 pullScrollLocked / scrollEnabled={false} 或捕获正文纵向滑动
  assert.doesNotMatch(dialogShellSrc, /pullScrollLocked|onTouchMoveCapture/, 'SettingsDialogShell 严禁在手指微抖时锁死 ScrollView.scrollEnabled')
  assert.match(
    dialogShellSrc,
    /const effectiveScrollEnabled = fitContent \? \(fitContentOverflows \|\| uncompensatedKeyboardInset > 0\) : true/,
    '全高设置弹层必须常驻开启原生 UI 线程 ScrollView 滚动',
  )
  assert.match(
    dialogShellSrc,
    /return startedInHeaderRef\.current \|\| canPullNonScrollingBody/,
    '下拉关闭 PanResponder 仅允许从顶部抓手/标题栏或无滚动短面板触发，严禁与正文纵向滚动争抢手势',
  )

  // 1b. SettingsDialogShell 严禁在全高滚动页把 sheetPanResponder 挂在包裹 ScrollView 的外层容器上或向 Android 注入 contentOffset 属性
  assert.doesNotMatch(
    dialogShellSrc,
    /\{\.\.\.sheetPanResponder\.panHandlers\}[\s\S]{0,120}testID=\{props\.testID/,
    'SettingsDialogShell 外层根容器严禁挂载 PanResponder Capture 拦截 ScrollView 120Hz 原生触控流',
  )
  assert.doesNotMatch(
    dialogShellSrc,
    /contentOffset:\s*initialOffset/,
    'SettingsDialogShell 严禁向 Android ScrollView 传递静态 contentOffset 属性以免子视图重排重置滚动条',
  )

  // 2. 外观字号滑块与聊天背景滑块统一采用原生 UI 线程 Gesture.Exclusive(Pan, Tap) + failOffsetY 纵向零阻力让渡
  assert.match(
    settingsSrc,
    /Gesture\.Exclusive\(pan,\s*tap\)/,
    'ReadingSizePanel 必须通过 Gesture.Exclusive(pan, tap) 兼顾丝滑横向拖拽、轨道点选与纵向滚动让渡',
  )
  assert.match(
    chatSettingsSrc,
    /Gesture\.Exclusive\(pan,\s*tap\)/,
    'ChatSettingsSheet SettingsSlider 必须通过 Gesture.Exclusive(pan, tap) 兼顾横向拖拽、点选与纵向滚动让渡',
  )

  // 3. 设置页普通说明文案与字号预览气泡不得设置 selectable，防止 Android TextView focusableInTouchMode 引发 ScrollView.requestChildFocus 跳滚
  assert.doesNotMatch(
    settingsSrc,
    /selectable[\s\S]{0,120}settingDialogReadingSample/,
    '字号预览气泡不得启用 selectable 以免触摸滚动时触发 Android TextView 选词控制器抢焦点跳滚',
  )

  // 4. Android 原生层：被模态背景模糊遮挡的底层路由暂停快照刷新，全局 OnScrollChangedListener 严格限定在当前路由子树且消除 dispatchDraw 自激循环
  assert.match(registryKt, /fun isTargetUnderBlurredAncestor\(/, 'LiquidGlassRegistry 必须识别被模态模糊遮挡的底层 TargetView 并暂停其高频刷新')
  assert.match(targetKt, /accumulateScrollDigest\(scopeRoot/, 'LiquidGlassTargetView 必须校验所属路由子树真实滚动偏移，忽略顶层设置弹层 ScrollView 的全局滚动广播')
  assert.match(targetKt, /if \(pendingPostDrawNotify && hasActiveObservers && activeCaptureDepth == 0\)/, 'LiquidGlassTargetView.dispatchDraw 必须通过 pendingPostDrawNotify 门控，严禁每帧无条件自激广播')
})

test('P0 回归 6：聊天背景选择页全屏宽自适应弹性 Bento 网格（根除液态玻璃 2px 边框引发的单列塌缩与右侧留白，覆盖小屏/主流直板/折叠屏）', async () => {
  const [chatSettingsSrc, bgLayerSrc] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatBackgroundLayer.tsx'), 'utf8'),
  ])

  const { CHAT_BACKGROUND_STYLE_KEYS, planChatBackgroundGridRows } = await loadTsModule(
    'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx',
  )

  // 1. 主流手机全尺寸（360dp / 393dp / 412dp / 430dp -> contentWidth ~ 326..388）：3 + 2 对称双行满宽排布，零右侧空缺
  for (const w of [308, 326, 355, 390, 440]) {
    const plan = planChatBackgroundGridRows(CHAT_BACKGROUND_STYLE_KEYS, w)
    assert.deepEqual(plan.rows, [
      ['default', 'mountain', 'sunset'],
      ['forest', 'aurora'],
    ])
  }

  // 2. 超窄分屏小窗（contentWidth < 296）：2 + 2 + 1 满宽自适应排布，每行 flex: 1 完整撑满
  const narrowPlan = planChatBackgroundGridRows(CHAT_BACKGROUND_STYLE_KEYS, 260)
  assert.deepEqual(narrowPlan.rows, [
    ['default', 'mountain'],
    ['sunset', 'forest'],
    ['aurora'],
  ])

  // 3. 折叠屏展开 / 平板 / 横屏宽视口（contentWidth >= 456）：单行 5 等分铺满
  const widePlan = planChatBackgroundGridRows(CHAT_BACKGROUND_STYLE_KEYS, 518)
  assert.deepEqual(widePlan.rows, [['default', 'mountain', 'sunset', 'forest', 'aurora']])

  // 4. 静态防回退：彻底淘汰固定像素 width: tileWidth + margin: -5 脆弱换行与 SVG rgba() stopColor 浅色发黑缺陷
  assert.doesNotMatch(chatSettingsSrc, /width:\s*tileWidth|margin:\s*-5/, '聊天背景网格必须采用 flex: 1 等分行，严禁固定像素 tileWidth 导致液态玻璃下溢出塌缩成单列')
  assert.doesNotMatch(chatSettingsSrc, /defaultTo=\{tokens\.color\.interactiveHover\}/, 'SVG 线性渐变不得传入 rgba() interactiveHover 导致浅色模式下默认背景块发黑')
  assert.match(bgLayerSrc, /width=\{props\.fillContainer === true \? '100%' : safeW\}/, 'GradientArt 必须支持 fillContainer 100% 弹性铺满容器')
})

test('P0 回归 7：Android 原生透镜/目标层实现 ReactPointerEventsView 且外包 pointerEvents="none" 宿主，根除侧边栏渐进模糊层吞掉「选择」按钮点击', async () => {
  const [lensKt, targetKt, adapterSrc, drawerSrc, drawerClassicSrc] = await Promise.all([
    readFile(
      path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt'),
      'utf8',
    ),
    readFile(
      path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt'),
      'utf8',
    ),
    readFile(path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatDrawer.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatDrawerClassic.tsx'), 'utf8'),
  ])

  // 1. Android TouchTargetHelper 对未实现 ReactPointerEventsView 的 ExpoView 一律回退为 PointerEvents.AUTO
  assert.match(lensKt, /ReactPointerEventsView/, 'LiquidGlassLensView 必须实现 ReactPointerEventsView')
  assert.match(lensKt, /private var reactPointerEvents:\s*PointerEvents\s*=\s*PointerEvents\.NONE/, 'LiquidGlassLensView 默认必须为 PointerEvents.NONE 严禁拦截下方按钮点击')
  assert.match(lensKt, /Prop\("pointerEvents"\)/, 'LiquidGlassLensModule 必须注册 pointerEvents 属性')
  assert.match(targetKt, /ReactPointerEventsView/, 'LiquidGlassTargetView 必须实现 ReactPointerEventsView')
  assert.match(targetKt, /Prop\("pointerEvents"\)/, 'LiquidGlassTargetModule 必须注册 pointerEvents 属性')

  // 2. JS 适配层同时使用 React <View pointerEvents="none"> 包裹 NativeLensView，在父节点 O(1) 短路命中测试
  assert.match(
    adapterSrc,
    /<View pointerEvents="none" style=\{edgeStyle\}>\s*<NativeLensView/,
    'ProgressiveViewportEdgeBlur 必须用 React View pointerEvents="none" 包裹 NativeLensView，杜绝侧边栏顶部渐进模糊带遮挡下方「选择」按钮',
  )
  assert.match(
    adapterSrc,
    /<View pointerEvents="none" style=\{StyleSheet\.absoluteFill\}>\s*<NativeLensView/,
    'renderTieredViewportBackdropLayer 必须用 React View pointerEvents="none" 包裹 NativeLensView',
  )

  // 3. 双主题侧边栏「选择 / 全选 / 取消」均具备稳定 testID 并在进入多选前冲刷在途重命名
  for (const [name, src] of [['ChatDrawer.tsx', drawerSrc], ['ChatDrawerClassic.tsx', drawerClassicSrc]]) {
    assert.match(src, /const SELECTION_ENTER_ID = testId\('chat', 'siderSelectionEnter'\)/, `${name} 必须暴露 siderSelectionEnter testID`)
    assert.match(src, /onPress=\{\(\) => \{ flushActiveRename\(\); props\.onEnterSelection\(\) \}\}/, `${name} 点击「选择」时必须先冲刷在途改名再进入多选模式`)
  }
})

test('P0 回归 8：本轮消耗额度弹窗原生下滑使用 GestureHandlerRootView + UI 线程 GestureDetector/Reanimated 驱动', async () => {
  const usageSrc = await readFile(
    path.join(ROOT, 'apps/mobile/src/presentation/chat/MessageTokenUsageEntry.tsx'),
    'utf8',
  )
  assert.match(usageSrc, /<GestureHandlerRootView\b/, 'Modal 内部必须包入 GestureHandlerRootView 确保 Android 原生手势可用')
  assert.match(usageSrc, /Gesture\.Simultaneous\(contentPan,\s*nativeScroll\)/, '内容下滑手势必须与 Gesture.Native() 协同避免与 ScrollView 互相拉扯')
  assert.match(
    usageSrc,
    /<GestureDetector gesture=\{contentGesture\}>\{\s*scrollNode\s*\}<\/GestureDetector>/,
    '内容区 GestureDetector 必须直接包裹 ScrollView（scrollNode），不得再隔 View 导致 Android ScrollView 无法滑动',
  )
  assert.match(usageSrc, /useAnimatedStyle\(\(\)\s*=>\s*\{\s*'worklet'/, '面板位移必须走 UI 线程 Reanimated worklet')
  assert.doesNotMatch(usageSrc, /\bPanResponder\.create\b|import\b[^\n]*\bPanResponder\b/, '原生弹窗下滑不得回退 JS 线程 PanResponder 导致慢滑掉帧')
})
