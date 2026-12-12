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
  const switchSource = await readFile(path.join(ROOT, 'packages/ui-native/src/components/ChatModeSwitch.tsx'), 'utf8')
  assert.match(buttonSource, /Animated\.createAnimatedComponent\(Pressable\)/)
  assert.match(buttonSource, /props\.style/)
  assert.match(switchSource, /onLayout=/)
  assert.match(switchSource, /withSpring\(activeRect\.x/)
  assert.match(switchSource, /withSpring\(activeRect\.width/)

  assert.match(kotlinLensSource, /smoothRoundBoxSdf/, 'AGSL 透镜必须采用 C1 平滑 SDF 消除 45° 对角折痕与灰色条纹')
  assert.match(kotlinLensSource, /uDarkMode/, 'AGSL 透镜必须支持深浅色自适应菲涅尔边缘')
  assert.match(kotlinLensSource, /uProgressiveEdge/, 'AGSL 透镜必须支持会话页顶/底渐进羽化边缘模糊')
  assert.match(adapterSource, /ProgressiveViewportEdgeBlur/, 'ChatGlassViewport 必须挂载会话页顶/底渐进模糊层')

  const kotlinRegistrySource = await readFile(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt'),
    'utf8',
  )
  assert.match(kotlinRegistrySource, /ValueAnimator/, '主窗口背景 GPU 模糊必须支持平滑插值过渡动画')

  assert.match(switchSource, /4 \* p \* \(1 - p\)/, '水滴滑块必须采用中点峰值速度钟形拉伸曲线')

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
