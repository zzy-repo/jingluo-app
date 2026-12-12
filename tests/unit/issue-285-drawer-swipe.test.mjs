import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { drawerTouchAllowed, drawerDragProgress, drawerReleaseTarget } = await loadTsModule('apps/mobile/src/presentation/chat/chatDrawerSwipe.ts')
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const page = read('apps/mobile/app/index.tsx')
const hook = read('apps/mobile/src/presentation/chat/useChatDrawerTransition.ts')
const platform = read('apps/mobile/src/presentation/chat/chatPlatformAdapter.ts')
const workbench = read('apps/mobile/src/presentation/chat/ChatWorkbench.tsx')
const drawer = read('apps/mobile/src/presentation/chat/ChatDrawer.tsx')

test('#292 middle starts are allowed; system edges and multitouch are not', () => {
  assert.equal(drawerTouchAllowed(190, 390, 1), true)
  assert.equal(drawerTouchAllowed(20, 390, 1), false)
  assert.equal(drawerTouchAllowed(372, 390, 1), false)
  assert.equal(drawerTouchAllowed(190, 390, 2), false)
})

test('#292 drag maps continuously from interrupted progress and supports reversal', () => {
  assert.equal(drawerDragProgress(0, 150, 300), 0.5)
  assert.equal(drawerDragProgress(0, 75, 300), 0.25)
  assert.equal(drawerDragProgress(0.5, -75, 300), 0.25)
  assert.equal(drawerDragProgress(1, -150, 300), 0.5)
  assert.equal(drawerDragProgress(0.75, 200, 300), 1)
  assert.equal(drawerDragProgress(0.25, -150, 300), 0)
})

test('#292 release settles by direction of a fling or nearest endpoint, without overshoot', () => {
  assert.equal(drawerReleaseTarget(0.45, 0), 0)
  assert.equal(drawerReleaseTarget(0.55, 0), 1)
  assert.equal(drawerReleaseTarget(0.25, 750), 1)
  assert.equal(drawerReleaseTarget(0.75, -750), 0)
  assert.equal(drawerReleaseTarget(0, 1000), 0)
  assert.equal(drawerReleaseTarget(1, -1000), 1)
})

test('#285/#292 history is behind the persistent translated chat; only safe zones pan', () => {
  assert.ok(page.indexOf('<ChatDrawer\n') < page.indexOf('<Animated.View pointerEvents={overlayDrawerOpen'))
  assert.match(page, /left: screenInsets\.left \+ drawerWidth, zIndex: 2/)
  assert.match(page, /persistentSidebar\s*\?\s*\{\}\s*:\s*\{[\s\S]*?onOpenMenu:[\s\S]*?drawer\.openDrawer\(\)/)
  assert.match(page, /drawerPan=\{drawer\.makePan\}/)
  assert.match(page, /onPress=\{drawer\.closeDrawer\}/)
  assert.match(page, /drawer\.makePan\(-1, drawer\.open\)/)
  assert.match(page, /drawerSwipeEnabled=\{!persistentSidebar && !settingsOpen && !drawer\.open && !keyboardVisible\}/)
  // 键盘可见性照旧由屏幕层持有；iOS 换成 will 事件，好让输入区下沿的安全区跟键盘同一条时间线收放（#345）
  assert.match(page, /const keyboardVisible = useChatKeyboardVisible\(\)/)
  assert.match(workbench, /props\.drawerSwipeEnabled === true && view\.editing\.messageId === null/)
  assert.match(workbench, /<ChatDrawerDragRegion pan=\{pan\} onHeightChange=\{handleDragRegionHeightChange\}>[\s\S]*?<FlashList/)
  assert.match(drawer, /<DrawerHistoryDragRegion pan=\{closePan\}>\s*<SectionList/)
  assert.match(hook, /\.failOffsetY\(\[-9, 9\]\)/)
  assert.match(hook, /Date\.now\(\) - tappedAt\.value > 300/)
  assert.match(hook, /\.enabled\(enabled && supportsNativeDrawerSwipe\(\)\)/)
  for (const region of [workbench, drawer]) {
    assert.match(region, /!supportsNativeDrawerSwipe\(\) \? surface : <GestureDetector/)
  }
  assert.match(platform, /usesWebChatRenderer = \(\): boolean => Platform\.OS === 'web'/)
  assert.match(platform, /supportsNativeDrawerSwipe = \(\): boolean => !usesWebChatRenderer\(\)/)
})

test('an open drawer subscribes to native hardware back only while chat has focus', () => {
  assert.match(hook, /useEffect\(\(\) => \{\s*return handleHardwareBack && open && screenFocused \? subscribeToDrawerHardwareBack\(closeDrawer\) : undefined\s*\}, \[handleHardwareBack, open, screenFocused, closeDrawer\]\)/)
  assert.match(platform, /if \(usesWebChatRenderer\(\)\) return\s*return createNativeBackNavigationPort\(\{ backHandler: BackHandler \}\)\.subscribe\(close\)/)
})

test('#292 one shared value drives displacement and mask, cancellation and taps share settlement', () => {
  assert.match(hook, /const progress = useSharedValue\(0\)/)
  assert.match(hook, /translateX: drawerWidth \* progress\.value/)
  assert.match(hook, /opacity: progress\.value/)
  assert.match(hook, /origin\.value = progress\.value/)
  assert.match(hook, /progress\.value = drawerDragProgress\(/)
  assert.match(hook, /const next = success \? drawerReleaseTarget[^\n]+target\.value/)
  assert.match(hook, /runOnUI\(animate\)\(1\)/)
  assert.match(hook, /runOnUI\(animate\)\(0\)/)
  assert.match(hook, /duration: reducedMotion \? 0/)
  assert.match(page, /surface\.inert = drawer\.open/)
  assert.match(drawer, /accessibilityViewIsModal=\{props\.open && !props\.persistent\}/)
})
