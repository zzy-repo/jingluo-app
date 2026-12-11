// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// E 线 · 安卓「点会话闪退」的**原子切换**守卫
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/e-line-session-switch-atomic.test.mjs
//
// 现场（真机 `fc987824`，2.0.3 / versionCode 51，`logcat -b crash`）：
//   java.lang.IllegalStateException: addViewAt: failed to insert view [222] into parent [282] at index 0
//     at com.facebook.react.fabric.mounting.SurfaceMountingManager.addViewAt
//     Caused by: The specified child already has a parent. You must call removeView() ...
//       at com.facebook.react.views.view.ReactClippingViewManager.addView
// 异常在 Android 主线程（Fabric 的 `addViewAt`）里抛，**JS 的 try/catch 接不住** ——
// 所以这一层能守的不是「兜住异常」，而是「别让那个状态发生」：
//
//   1. 行为层：`createSessionSwitchController` 把切换收敛成一次原子操作 —— 连续快速点击只认第一次，
//      抽屉退出挂载（`mounted === false`）之后才放行**一次**导航，放行完才能开始下一次。
//   2. 源码层：两个入口（聊天页抽屉 / 全部会话整屏）都不得再出现「先关抽屉、紧接着换会话」
//      或「一次点击直接 router.replace」的写法 —— 那是本次崩溃的形态本身。
//
// UI 真机行为无法在这里单测，人工验收步骤见交付报告。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const CONTROLLER = new URL('../../apps/mobile/src/presentation/sessions/sessionSwitchController.ts', import.meta.url)
const { createSessionSwitchController } = await import(CONTROLLER.href)

const ROOT = new URL('../../', import.meta.url)
const read = (relPath) => readFileSync(new URL(relPath, ROOT), 'utf8')
/** 去掉注释再断言：本仓库大量文档注释里就写着 `router.replace` / `closeDrawer()`，不能误判成代码。 */
const codeOnly = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

/** 取出一个具名函数的函数体（`const NAME = (` … 到下一个顶层 `}`/`const`），够扫 3 行邻近距离。 */
const bodyOf = (source, name) => {
  const start = source.indexOf(`const ${name} =`)
  assert.ok(start >= 0, `没找到 const ${name} = ...（改名了就要同步改这条守卫）`)
  return source.slice(start, start + 1400)
}

// ───────────────────────── 行为层：一次原子操作 ─────────────────────────

test('连续快速点击只执行一次切换：第二次起 request 返回 false', () => {
  const controller = createSessionSwitchController()
  assert.equal(controller.request('s-1'), true, '第一次点击必须被接受')
  assert.equal(controller.pendingTarget, 's-1')
  for (let i = 0; i < 5; i += 1) {
    assert.equal(controller.request(`s-${i + 2}`), false, `在飞期间第 ${i + 2} 次点击必须被丢弃`)
  }
  assert.equal(controller.pendingTarget, 's-1', '在飞的目标不能被后来的点击顶掉')
})

test('抽屉未退出挂载前不会放出导航；退出后只放行一次', () => {
  const controller = createSessionSwitchController()
  const navigations = []
  // 与 `app/index.tsx` 同一套接线：request → dismissNow()；mounted 翻假后的下一次 flush 才导航
  let drawerMounted = true
  const flush = () => {
    if (drawerMounted) return
    const target = controller.takeReady()
    if (target !== null) navigations.push(target)
  }
  const tap = (target) => {
    if (!controller.request(target)) return
    drawerMounted = false // dismissNow()
    flush()
  }

  tap('s-1')
  assert.deepEqual(navigations, ['s-1'], '抽屉已卸载的那次提交之后才导航，且只导航一次')
  flush()
  flush()
  assert.deepEqual(navigations, ['s-1'], '重复 flush 不许重复导航')

  // 下一次切换照常可用（不是一次性锁死）
  drawerMounted = true
  tap('s-2')
  assert.deepEqual(navigations, ['s-1', 's-2'])
})

test('同一帧里连点 6 次只产生 1 次导航', () => {
  const controller = createSessionSwitchController()
  const navigations = []
  let drawerMounted = true
  const flush = () => {
    if (drawerMounted) return
    const target = controller.takeReady()
    if (target !== null) navigations.push(target)
  }
  // 模拟「抽屉还在树上时连点」：6 次点击都发生在 mounted 翻假之前
  for (const target of ['a', 'b', 'c', 'd', 'e', 'f']) {
    if (controller.request(target)) continue
  }
  assert.equal(navigations.length, 0, '抽屉没退出挂载之前一次导航都不许放')
  drawerMounted = false
  flush()
  assert.deepEqual(navigations, ['a'], '只认第一次点击的目标')
})

test('抽屉本来就没挂载时同样能切换（点会话一次就够）', () => {
  const controller = createSessionSwitchController()
  const navigations = []
  const drawerMounted = false
  const tap = (target) => {
    if (!controller.request(target)) return
    if (drawerMounted) return
    const ready = controller.takeReady()
    if (ready !== null) navigations.push(ready)
  }
  tap('only')
  assert.deepEqual(navigations, ['only'])
})

test('reset() 放弃在飞态，之后可以重新发起', () => {
  const controller = createSessionSwitchController()
  assert.equal(controller.request('s-1'), true)
  controller.reset()
  assert.equal(controller.pendingTarget, null)
  assert.equal(controller.takeReady(), null)
  assert.equal(controller.request('s-2'), true, 'reset 之后必须能重新切换')
})

test('「开启新对话」用 new 哨兵，与路由 ?sessionId=new 同口径', () => {
  const controller = createSessionSwitchController()
  assert.equal(controller.request('new'), true)
  assert.equal(controller.takeReady(), 'new')
})

// ───────────────────────── 源码层：不许再写回竞态形态 ─────────────────────────

test('聊天页：switchSession 只能经闸门，不许「先关抽屉、紧接着 replace」', () => {
  const source = codeOnly(read('apps/mobile/app/index.tsx'))
  const switching = bodyOf(source, 'switchSession')
  assert.match(switching, /requestSessionSwitch\(/, 'switchSession 必须交给 requestSessionSwitch（先卸抽屉再放行导航）')
  assert.doesNotMatch(switching, /router\.replace\(/, 'switchSession 里不许直接 router.replace —— 那正是 2.0.3 闪退的写法')
  const switchingWithoutSameSessionClose = switching.replace(
    /if\s*\(sessionId === activeSessionId[\s\S]*?return\s*\}/,
    '',
  )
  assert.doesNotMatch(
    switchingWithoutSameSessionClose,
    /drawer\.closeDrawer\(/,
    'switchSession 切去不同会话时不许用只改 open 的 closeDrawer()（抽屉还要挂在树上 240ms）',
  )

  // 全文件扫：任何 `drawer.closeDrawer()` 后面 3 行内都不许跟 `router.replace(`
  const lines = source.split('\n')
  lines.forEach((line, index) => {
    if (!line.includes('drawer.closeDrawer()')) return
    const window = lines.slice(index, index + 4).join('\n')
    assert.doesNotMatch(
      window,
      /router\.replace\(/,
      `第 ${index + 1} 行 closeDrawer() 后紧跟 replace：这会重新引入「抽屉退场动画期间换路由」的崩溃`,
    )
  })
})

test('聊天页：抽屉退出挂载之后才放行导航（effect 里先看 mounted）', () => {
  const source = codeOnly(read('apps/mobile/app/index.tsx'))
  const flushEffect = /useEffect\(\(\) => \{\s*if \(drawer\.mounted\) return\s*const target = switchControllerRef\.current\.takeReady\(\)/
  assert.match(source, flushEffect, '放行导航的 effect 必须先 `if (drawer.mounted) return`，再 takeReady()')
  assert.match(
    source,
    /requestSessionSwitch[\s\S]{0,220}drawer\.dismissNow\(\)/,
    'requestSessionSwitch 里必须调 drawer.dismissNow()（立刻卸载抽屉，不留退场动画）',
  )
})

test('聊天页：卸载抽屉后仍屏蔽旧路由连点，当前会话只关抽屉', () => {
  const source = codeOnly(read('apps/mobile/app/index.tsx'))
  assert.match(bodyOf(source, 'requestSessionSwitch'), /if \(departingRouteRef\.current\?\.source === routeSessionToken\) return[\s\S]*\.request\(target\)/)
  assert.match(source, /takeReady\(\)\s*if \(target === null \|\| target === routeSessionToken\) return\s*departingRouteRef\.current = \{ source: routeSessionToken \}/)
  assert.match(source, /if \(departingRouteRef\.current\?\.source !== routeSessionToken\) departingRouteRef\.current = null/)
})

test('聊天页：生成时仍接受手动切换，自动补齐新会话 ID 则等待当前轮完成', () => {
  const source = codeOnly(read('apps/mobile/app/index.tsx'))
  assert.match(source, /if \(knownSessionId === null \|\| routedSessionId !== null \|\| view\.streaming\) return\s*requestSessionSwitchRef\.current\?\.\(knownSessionId\)/)
  const handlers = source.slice(source.indexOf('const requestSessionSwitch ='), source.indexOf('requestSessionSwitchRef.current = requestSessionSwitch'))
  assert.doesNotMatch(handlers, /view\.streaming|actions\.stop\(/)
  assert.match(handlers, /target === knownSessionId && routedSessionId === null[\s\S]*?router\.setParams\(\{ sessionId: target \}\)/)
})

test('聊天页：会话切换期间不再从抽屉发起设置导航', () => {
  const source = codeOnly(read('apps/mobile/app/index.tsx'))
  assert.match(bodyOf(source, 'openDrawerSettings'), /switchControllerRef\.current\.pendingTarget !== null \|\| departingRouteRef\.current !== null/)
  assert.match(bodyOf(source, 'switchSession'), /if \(drawerSettingsPending\.current\) return[\s\S]*requestSessionSwitch\(sessionId\)/)
})

test('抽屉钩子：dismissNow 一次性把 open 与 mounted 都翻假，并掐掉在飞的动画', () => {
  const source = codeOnly(read('apps/mobile/src/presentation/chat/useChatDrawerTransition.ts'))
  const dismissNow = bodyOf(source, 'dismissNow')
  assert.match(dismissNow, /cancelAnimation\(progress\)/, '必须先停掉可能还在飞的原生驱动动画')
  assert.match(dismissNow, /setOpen\(false\)/, 'dismissNow 必须关掉 open')
  assert.match(dismissNow, /setMounted\(false\)/i, 'dismissNow 必须同时卸载（mounted=false），不能只改 open')
  assert.match(bodyOf(source, 'closeDrawer'), /runOnUI\(animate\)\(0\)/, '点遮罩/返回仍然走退场动画')
})

test('全部会话整屏：点会话也经同一把闸门，一次点击只换一次路由', () => {
  const source = codeOnly(read('apps/mobile/app/(screen)/sessions.tsx'))
  const replaceToSession = bodyOf(source, 'replaceToSession')
  assert.match(replaceToSession, /switchControllerRef\.current\.request\(/, '必须先同步占位')
  assert.match(replaceToSession, /takeReady\(\)/, '占位成功后放行一次')
  assert.match(replaceToSession, /router\.replace\(buildSessionSwitchHref/, '目标路由口径不变（buildSessionSwitchHref）')

  const onSelect = bodyOf(source, 'onSelectSession')
  assert.match(onSelect, /replaceToSession\(/, 'onSelectSession 必须走 replaceToSession')
  assert.doesNotMatch(onSelect, /router\.replace\(/, 'onSelectSession 不许直接 replace（连点会叠出多次切换）')
})
