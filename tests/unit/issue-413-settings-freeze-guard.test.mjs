// [layer: unit | dependency: none]
// 定向回归（Issue #413）：
//   1. 设置页 `?page=` 同步状态机杜绝空串/非法值死循环与快切回弹；
//   2. hiddenUnderStackedModal 仅在离开 /settings 路由且失焦时隐藏，防止焦点抖动锁死交互；
//   3. SettingsDialogShell 移除永久卡死风险的 renderToHardwareTextureAndroid={transitioning} 并加固下拉关闭中断复位；
//   4. Android LiquidGlassRegistry 具备 isFinishing/isDestroyed/isAttachedToWindow 保护与步进节流；
//   5. 设置页卡顿看门狗与面包屑：前台 >=2s 卡顿上报精确子页与动作，切后台不误报，并进入 recentBugDiagnostics。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(import.meta.dirname, '..', '..')

const {
  isSettingsRoutePathname,
  planSettingsUrlSync,
  shouldHideSettingsUnderStackedModal,
} = await loadTsModule('apps/mobile/src/presentation/settings/settingsNavigation.ts')
const { createSettingsStallMonitor } = await loadTsModule('apps/mobile/src/presentation/settings/settingsDiagnostics.ts')
const { createRecentBugDiagnostics } = await loadTsModule('apps/mobile/src/shell/recentBugDiagnostics.ts')

test('planSettingsUrlSync 杜绝空串/非法 pageParam 死循环，且快切子页不被滞后参数回弹', () => {
  // 1) Expo Router 将 page: undefined 序列化为空串 '' 时，不得反复触发 setParams 清理
  const emptyParam = planSettingsUrlSync({
    pageParam: '',
    urlPage: 'home',
    lastUrlPage: 'home',
    pendingLocalPage: null,
    lastCleanedParam: undefined,
  })
  assert.equal(emptyParam.nextPage, null)
  assert.equal(emptyParam.shouldCleanInvalidParam, false)

  // 2) 非法非空 pageParam 仅清理一次，相同非法值不重复清洗
  const firstInvalid = planSettingsUrlSync({
    pageParam: 'bogus',
    urlPage: 'home',
    lastUrlPage: 'home',
    pendingLocalPage: null,
    lastCleanedParam: undefined,
  })
  assert.equal(firstInvalid.shouldCleanInvalidParam, true)

  const repeatInvalid = planSettingsUrlSync({
    pageParam: 'bogus',
    urlPage: 'home',
    lastUrlPage: 'home',
    pendingLocalPage: null,
    lastCleanedParam: 'bogus',
  })
  assert.equal(repeatInvalid.shouldCleanInvalidParam, false)

  // 3) 快切子页：本地先切 general 再立刻切 appearance，滞后的 general 参数到达时绝不能把页面拽回 general
  const staleArrival = planSettingsUrlSync({
    pageParam: 'general',
    urlPage: 'general',
    lastUrlPage: 'home',
    pendingLocalPage: 'appearance',
    lastCleanedParam: undefined,
  })
  assert.equal(staleArrival.nextPage, null)
  assert.equal(staleArrival.clearPendingLocal, false)

  // 目标 appearance 参数到达后清除 pendingLocalPage
  const targetArrival = planSettingsUrlSync({
    pageParam: 'appearance',
    urlPage: 'appearance',
    lastUrlPage: 'general',
    pendingLocalPage: 'appearance',
    lastCleanedParam: undefined,
  })
  assert.equal(targetArrival.nextPage, null)
  assert.equal(targetArrival.clearPendingLocal, true)

  // 4) 外部深链跳转（无未回流本地切页）：正常采纳新页面
  const deepLink = planSettingsUrlSync({
    pageParam: 'auth',
    urlPage: 'auth',
    lastUrlPage: 'home',
    pendingLocalPage: null,
    lastCleanedParam: undefined,
  })
  assert.equal(deepLink.nextPage, 'auth')
  assert.equal(deepLink.clearPendingLocal, false)
})

test('shouldHideSettingsUnderStackedModal 仅在离开 /settings 路由且失焦时隐藏底层设置页', () => {
  assert.equal(isSettingsRoutePathname('/settings'), true)
  assert.equal(isSettingsRoutePathname('/settings/data'), true)
  assert.equal(isSettingsRoutePathname('/models'), false)
  assert.equal(isSettingsRoutePathname('/wallet'), false)

  // 焦点抖动 / 预测性返回取消 / 系统弹窗：路由仍在 /settings，严禁锁死交互
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: false, pathname: '/settings' }),
    false,
  )
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: false, pathname: '/settings/appearance' }),
    false,
  )

  // 真正推入同栈或上层路由（/models, /wallet, /login）且失焦：隐藏底层设置页避免毛玻璃双重叠白
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: false, pathname: '/models' }),
    true,
  )
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: false, pathname: '/wallet' }),
    true,
  )
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: false, pathname: '/login' }),
    true,
  )

  // 聚焦态或经典主题不隐藏
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: true, isFocused: true, pathname: '/models' }),
    false,
  )
  assert.equal(
    shouldHideSettingsUnderStackedModal({ isLiquidGlass: false, isFocused: false, pathname: '/models' }),
    false,
  )
})

test('createSettingsStallMonitor 准确记录面包屑、识别前台 >=2s 卡顿且切后台不误报', () => {
  let nowMs = 10_000
  let intervalCb = null
  let cleared = false
  const breadcrumbs = []
  const stalls = []

  const monitor = createSettingsStallMonitor({
    initialPage: 'home',
    tickMs: 1000,
    thresholdMs: 2000,
    now: () => nowMs,
    setIntervalFn: (fn) => {
      intervalCb = fn
      return 1
    },
    clearIntervalFn: () => {
      cleared = true
    },
    onBreadcrumb: (action, meta) => breadcrumbs.push({ action, ...meta }),
    onStall: (event) => stalls.push(event),
  })

  monitor.markBreadcrumb('settings:open', 'home')
  monitor.markBreadcrumb('settings:page=data', 'data')

  // 正常心跳 1000ms：不误报
  nowMs += 1000
  intervalCb()
  assert.equal(stalls.length, 0)

  // 前台卡顿 3400ms（超出 tick 1000ms 达 2400ms >= 2000ms）：精准记录子页与动作
  nowMs += 3400
  intervalCb()
  assert.equal(stalls.length, 1)
  assert.deepEqual(stalls[0], { page: 'data', lastAction: 'settings:page=data', stallMs: 2400 })

  // 切后台挂起 60 秒后切回前台：绝不误报卡顿
  monitor.setForeground(false)
  nowMs += 60_000
  intervalCb()
  monitor.setForeground(true)
  nowMs += 1000
  intervalCb()
  assert.equal(stalls.length, 1)

  assert.deepEqual(breadcrumbs, [
    { action: 'settings:open', page: 'home' },
    { action: 'settings:page=data', page: 'data' },
  ])

  monitor.dispose()
  assert.equal(cleared, true)
})

test('recentBugDiagnostics 白名单放行 settingsUiStall', () => {
  const diag = createRecentBugDiagnostics(() => 1_797_228_000_000)
  diag.record('settingsUiStall')
  const recent = diag.recent()
  assert.equal(recent.length, 1)
  assert.equal(recent[0].code, 'settingsUiStall')
})

test('源码门禁：SettingsDialogShell / settings.tsx / LiquidGlassRegistry 均已消除死机隐患', () => {
  const dialogShellSrc = readFileSync(
    path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShell.tsx'),
    'utf8',
  )
  const settingsRouteSrc = readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/settings.tsx'), 'utf8')
  const mainLayoutSrc = readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/_layout.tsx'), 'utf8')
  const registryKt = readFileSync(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt'),
    'utf8',
  )

  assert.doesNotMatch(
    dialogShellSrc,
    /renderToHardwareTextureAndroid=\{transitioning\}/,
    'SettingsDialogShell 严禁在全高 ScrollView 外层挂载可卡死在 true 的 renderToHardwareTextureAndroid',
  )
  assert.match(dialogShellSrc, /dismissResetTimerRef/, 'dismissSheetDownward 必须维护可清理的复位定时器')
  assert.match(dialogShellSrc, /if \(!finished\)\s*\{\s*isDismissingRef\.current = false/, '下拉关闭动画被打断时必须立即复位防锁死')

  assert.match(settingsRouteSrc, /planSettingsUrlSync/, 'settings.tsx 必须使用单向幂等的 URL 同步状态机')
  assert.match(settingsRouteSrc, /shouldHideSettingsUnderStackedModal/, 'settings.tsx 必须结合 pathname 守卫 hiddenUnderStackedModal')
  assert.match(settingsRouteSrc, /startRuntimeSettingsStallMonitor/, 'settings.tsx 必须挂载设置页卡顿看门狗')
  assert.match(mainLayoutSrc, /settings:blur=acquire/, '(main)/_layout.tsx 必须记录模糊获取/释放面包屑')

  assert.match(registryKt, /activity\.isFinishing \|\| activity\.isDestroyed/, 'LiquidGlassRegistry 必须拦截销毁中 Activity 的 RenderEffect 调用')
  assert.match(registryKt, /isAttachedToWindow/, 'LiquidGlassRegistry 必须拦截 detached View 的 RenderEffect 调用')
  assert.match(registryKt, /abs\(px - prevPx\) >= 1\.5f/, 'LiquidGlassRegistry 必须按 >=1.5px 量化步进节流 RenderEffect 重建')
})
