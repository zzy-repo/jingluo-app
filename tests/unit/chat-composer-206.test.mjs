import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createAttachmentPanelDismissTracker } from '../../apps/mobile/src/presentation/chat/attachmentPanelDismissTracker.ts'

// React Native is not booted by the Node layer; the real layout and panel visibility
// at 360/390 are checked separately by the chat-home visual case.
const readRepo = (relPath) => readFile(new URL(`../../${relPath}`, import.meta.url), 'utf8')
const source = () => readRepo('apps/mobile/src/presentation/chat/ChatComposer.tsx')

test('#206 renders the old file button only in the no-panel fallback branch', async () => {
  const src = await source()
  assert.match(src, /attachmentPanel === undefined \? \([\s\S]*?testId\('chat', 'composerAttach'\)[\s\S]*?pickerRef\?\.current[\s\S]*?pickFile\(\)[\s\S]*?onNotice\?\.\(props\.attachUnavailableHint\)[\s\S]*?\) : null\s*\) : \(\s*<CircleIconButton\s+testID=\{CHAT_TOOL_IDS\.chatToolAttachmentPanel\}/)
})

test('#206 renders the full thinking label without a collapse path', async () => {
  const src = await source()
  assert.match(src, /<ToggleChip\s+testID=\{THINKING_CHIP_ID\}/)
  assert.match(src, /<Text[^>]*>\s*\{props\.label\}\s*<\/Text>/)
  assert.doesNotMatch(src, /labelHidden/)
})

test('#211 only offers search when the caller provides a supported toggle', async () => {
  const src = await source()
  assert.match(src, /props\.onToggleSearch === undefined \? null : \(\s*<ToggleChip[\s\S]*?composerSearch[\s\S]*?props\.onToggleSearch\?\.\(props\.searchOn !== true\)/)
})

test('#206 forwards distinct album and file actions to the attached panel', async () => {
  const src = await source()
  assert.match(src, /<AttachmentPanel\s+visible=\{attachmentPanelVisible\}\s+onPickFromLibrary=\{attachmentPanel\.onPickFromLibrary\}\s+onPickFile=\{attachmentPanel\.onPickFile\}/)
})

test('outside-tap tracker: native outside tap dismisses panel, while keep-open tap, scroll cancel, and open-tap transition do not mis-fire', () => {
  let visible = false
  let dismissed = 0
  const tracker = createAttachmentPanelDismissTracker({
    isVisible: () => visible,
    onDismiss: () => {
      dismissed += 1
      visible = false
    },
  })

  // 1. Opening tap: touch starts while visible=false, button flips visible=true before touchEnd -> must NOT close
  tracker.handleRegionTouchStart()
  visible = true
  tracker.handleRegionTouchEnd()
  assert.equal(dismissed, 0)
  assert.equal(visible, true)

  // 2. Tap inside keep-open zone (AttachmentPanel / × button / AttachmentTray / toggles) -> stays open (no double-toggle)
  tracker.markKeepOpenTouchStart()
  tracker.handleRegionTouchStart()
  tracker.handleRegionTouchEnd()
  assert.equal(dismissed, 0)
  assert.equal(visible, true)

  // 3. Scroll gesture intercepted by native ScrollView -> touchCancel prevents touchEnd double-close
  tracker.handleRegionTouchStart()
  tracker.handleRegionTouchCancel()
  tracker.handleRegionTouchEnd()
  assert.equal(dismissed, 0)
  assert.equal(visible, true)

  // 4. Multi-touch while first finger started inside keep-open zone -> stays protected
  tracker.markKeepOpenTouchStart()
  tracker.handleRegionTouchStart()
  tracker.handleRegionTouchStart()
  tracker.handleRegionTouchEnd()
  assert.equal(dismissed, 0)
  assert.equal(visible, true)

  // 5. Tap anywhere outside keep-open zones (blank chat area, header, message list, caveat, input, etc.) -> dismisses immediately on touchEnd
  tracker.handleRegionTouchStart()
  assert.equal(dismissed, 0, 'must not shift layout on finger down before touchEnd')
  tracker.handleRegionTouchEnd()
  assert.equal(dismissed, 1)
  assert.equal(visible, false)
})

test('outside-tap tracker: Web pointer down/up dismisses outside registered keep-open DOM nodes and respects node cleanup', () => {
  let visible = true
  let dismissed = 0
  const tracker = createAttachmentPanelDismissTracker({
    isVisible: () => visible,
    onDismiss: () => {
      dismissed += 1
      visible = false
    },
  })

  const panelChild = { id: 'album-btn' }
  const panelNode = {
    contains: (candidate) => candidate === panelNode || candidate === panelChild,
  }
  const outsideNode = { id: 'chat-empty-blank' }

  tracker.registerKeepOpenNode(panelNode)

  // Clicking inside AttachmentPanel or × button does not trigger outside dismiss
  tracker.handleWebPointerDown(panelChild)
  tracker.handleWebPointerUp(panelChild)
  assert.equal(dismissed, 0)
  assert.equal(visible, true)

  // Canceled touch drag does not fire pointer-up dismiss
  tracker.handleWebPointerDown(outsideNode)
  tracker.handleWebPointerCancel()
  tracker.handleWebPointerUp(outsideNode)
  assert.equal(dismissed, 0)

  // Clicking blank area outside dismisses panel on release
  tracker.handleWebPointerDown(outsideNode)
  assert.equal(dismissed, 0)
  tracker.handleWebPointerUp(outsideNode)
  assert.equal(dismissed, 1)
  assert.equal(visible, false)

  // Unregistered node is no longer protected when reopened
  visible = true
  tracker.unregisterKeepOpenNode(panelNode)
  tracker.handleWebPointerDown(panelChild)
  tracker.handleWebPointerUp(panelChild)
  assert.equal(dismissed, 2)
})

test('outside-tap dismissal is wired across Liquid Glass + Classic composers, workbenches, AttachmentPanel, and home route', async () => {
  const [panelSrc, composerSrc, classicComposerSrc, workbenchSrc, classicWorkbenchSrc, indexSrc] = await Promise.all([
    readRepo('apps/mobile/src/presentation/chat/AttachmentPanel.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatComposer.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatComposerClassic.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx'),
    readRepo('apps/mobile/app/index.tsx'),
  ])

  assert.match(panelSrc, /useAttachmentPanelKeepOpenProps\(props\.visible\)/)
  for (const src of [composerSrc, classicComposerSrc]) {
    assert.match(src, /keepAttachmentPanelOpen=\{attachmentPanelVisible\}/)
    assert.match(src, /inputRef\.current\?\.blur\(\)/)
    assert.match(src, /if \(attachmentPanel\?\.visible === true\) attachmentPanel\.onClose\(\)[\s\S]*?inputRef\.current\?\.focus\(\)/)
  }
  for (const wbSrc of [workbenchSrc, classicWorkbenchSrc]) {
    assert.match(wbSrc, /<AttachmentPanelDismissRegion[\s\S]*?visible=\{props\.attachmentPanel\?\.visible === true\}/)
    assert.match(wbSrc, /onScrollBeginDrag=\{\(\) => \{[\s\S]*?if \(props\.attachmentPanel\?\.visible === true\) props\.attachmentPanel\.onClose\(\)/)
  }
  assert.match(indexSrc, /<AttachmentPanelDismissRegion[\s\S]*?visible=\{attachmentPanelOpen\}[\s\S]*?onDismiss=\{closeAttachmentPanel\}/)
})
