import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { caveatBottomPadding } from '../../apps/mobile/src/presentation/chat/chatKeyboardInset.ts'
import { createKeyboardViewportFollow } from '../../apps/mobile/src/presentation/chat/keyboardViewportFollow.ts'

const setup = (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 })
  let calls = 0
  const follow = createKeyboardViewportFollow(() => { calls += 1 })
  follow.layout(680)
  return { follow, tick: (time) => context.mock.timers.tick(time), calls: () => calls }
}

test('composer follows the end once after shrinking layout on the next frame, including after reopening', (context) => {
  const { follow, tick, calls } = setup(context)
  follow.request(true)
  follow.request(true)
  assert.equal(calls(), 0)
  follow.layout(530)
  follow.layout(370)
  assert.equal(calls(), 0)
  tick(1)
  assert.equal(calls(), 1)
  follow.layout(350)
  tick(500)
  assert.equal(calls(), 1)
  follow.layout(680)
  follow.request(true)
  follow.layout(350)
  tick(1)
  assert.equal(calls(), 2)
})

test('manual scroll or blur cancels pending follow; focus alone never scrolls desktop Web', (context) => {
  const { follow, tick, calls } = setup(context)
  follow.request(true)
  tick(1501)
  follow.layout(470)
  tick(100)
  assert.equal(calls(), 0)
  follow.layout(680)
  follow.request(true)
  follow.layout(370)
  follow.cancel()
  tick(100)
  follow.layout(350)
  tick(100)
  assert.equal(calls(), 0)
})

test('a reader above the bottom keeps their place while the keyboard opens', (context) => {
  const { follow, tick, calls } = setup(context)
  follow.request(false)
  follow.layout(530)
  tick(80)
  follow.layout(320)
  tick(500)
  assert.equal(calls(), 0)
})

test('the keyboard follow expires if the layout arrives after the 1500ms window', (context) => {
  const { follow, tick, calls } = setup(context)
  follow.request(true)
  tick(1501)
  follow.layout(360)
  tick(1)
  assert.equal(calls(), 0)
})

test('bottom safe area is not paid twice while the keyboard covers the home indicator', () => {
  // 键盘弹出：手势条已被键盘盖住，不再补 34pt（否则输入区离键盘上沿留一道空缝）
  assert.equal(caveatBottomPadding(true, 34), 0)
  assert.equal(caveatBottomPadding(true, 0), 0)
  // 收起后回到系统手势条高度（iOS 34 / Android 手势条），无手势条的设备仍留 8
  assert.equal(caveatBottomPadding(false, 34), 34)
  assert.equal(caveatBottomPadding(false, 21), 21)
  assert.equal(caveatBottomPadding(false, 0), 8)
})

test('main input, viewport and drawer button wire the timed follow and keyboard dismissal', () => {
  const source = (file) => readFileSync(new URL(`../../apps/mobile/${file}`, import.meta.url), 'utf8')
  const composer = source('src/presentation/chat/ChatComposer.tsx')
  const workbench = source('src/presentation/chat/ChatWorkbench.tsx')
  const drawer = source('src/presentation/chat/useChatDrawerTransition.ts')
  const route = source('app/index.tsx')
  assert.match(composer, /onPressIn=\{props\.onInputActivate\}[\s\S]*?onFocus=\{\(\) => \{\s*props\.onInputActivate\?\.\(\)/)
  assert.match(workbench, /messageCount > 0 && !isSoftwareKeyboardVisible\(\)\) keyboardFollow\.request\(pinned\)/)
  assert.match(workbench, /keyboardFollow\.layout\(height\)/)
  assert.match(workbench, /onScrollBeginDrag=\{\(\) => \{[\s\S]*?keyboardFollow\.cancel\(\)/)
  assert.match(drawer, /const openDrawer = useCallback\(\(\) => \{\s*dismissKeyboard\(\)\s*requestOpen\(\)/)
  assert.doesNotMatch(drawer.slice(drawer.indexOf('const makePan'), drawer.indexOf('const openDrawer')), /dismissKeyboard/)
  assert.match(route, /persistentSidebar\s*\?\s*\{\}\s*:\s*\{[\s\S]*?onOpenMenu:[\s\S]*?drawer\.openDrawer\(\)/)
  assert.match(route, /drawerSwipeEnabled=\{!persistentSidebar && !settingsOpen && !drawer\.open && !keyboardVisible\}/)
})

test('keyboard avoidance pads instead of shrinking itself, on both platforms', () => {
  const source = (file) => readFileSync(new URL(`../../apps/mobile/${file}`, import.meta.url), 'utf8')
  const workbench = source('src/presentation/chat/ChatWorkbench.tsx')
  const route = source('app/index.tsx')
  const viewport = source('src/presentation/chat/ChatKeyboardViewport.tsx')
  const sheet = source('src/presentation/chat/ChatSettingsSheet.tsx')
  assert.match(workbench, /<ChatKeyboardViewport\b[\s\S]*?keyboardVerticalOffset=\{props\.insets\.top\}/)
  assert.match(sheet, /<ChatKeyboardViewport\b/)
  assert.match(viewport, /behavior="padding" enabled=\{Platform\.OS !== 'web'\}/)
  assert.doesNotMatch(sheet, /keyboardInset|panelMaxHeight/)
  assert.match(sheet, /PANEL_BOTTOM_INSET_MIN \+ uncoveredBottomInset\(keyboardOpen,/)
  assert.match(sheet, /paddingTop: PANEL_TOP_GUTTER/)
  // 键盘可见性由屏幕层传入（渲染层不许持有 useState），输入区下沿的安全区据此归零。
  assert.match(workbench, /caveatBottomPadding\(props\.keyboardVisible === true, props\.insets\.bottom\)/)
  assert.match(route, /keyboardVisible=\{keyboardVisible\}/)
  // iOS 用 will 事件，安全区才能跟键盘同一条时间线收放，而不是动画结束再跳一下。
  assert.match(route, /const keyboardVisible = useChatKeyboardVisible\(\)/)
  assert.match(viewport, /Platform\.OS === 'ios' \? 'keyboardWillShow' : 'keyboardDidShow'/)
  assert.match(viewport, /Platform\.OS === 'ios' \? 'keyboardWillHide' : 'keyboardDidHide'/)
})

test('drawer slide starts only after its panel has been committed, so opening never shows a blank surface', () => {
  const source = (file) => readFileSync(new URL(`../../apps/mobile/${file}`, import.meta.url), 'utf8')
  const drawer = source('src/presentation/chat/useChatDrawerTransition.ts')
  // 首帧：面板子树还没提交就先推 translateX，露出来的只会是底色（用户看到的就是白屏）。
  assert.match(drawer, /const pendingOpen = useRef\(false\)/)
  assert.match(drawer, /useLayoutEffect\(\(\) => \{\s*panelCommitted\.value = mounted/)
  assert.match(drawer, /if \(!mounted \|\| !pendingOpen\.current\) return\s*pendingOpen\.current = false/)
  assert.match(drawer, /requestAnimationFrame\(\(\) => \{\s*runOnUI\(animate\)\(1\)/)
  // 拖拽同样不能越过提交门禁
  assert.match(drawer, /if \(!panelCommitted\.value\) return/)
  // 关闭/卸载要清掉待开标记，否则下一次打开会沿用上一轮的意图
  assert.match(drawer, /const closeDrawer = useCallback\(\(\) => \{\s*pendingOpen\.current = false/)
  assert.match(drawer, /const dismissNow = useCallback\(\(\) => \{\s*pendingOpen\.current = false/)
})