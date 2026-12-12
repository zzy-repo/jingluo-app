import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { loadTsModule } from '../helpers/dom-env.mjs'

const { computeEditingEnsureVisibleOffset } = await loadTsModule('apps/mobile/src/presentation/chat/editingViewportAnchor.ts')

test('computeEditingEnsureVisibleOffset does not scroll when editing item is already inside shrunk viewport', () => {
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 260,
    itemHeight: 140,
    scrollOffset: 200,
    viewportHeight: 420,
    margin: 16,
  })
  assert.equal(next, null)
})

test('computeEditingEnsureVisibleOffset scrolls only enough to uncover bottom of editor above keyboard', () => {
  // Editor bottom is at 560, viewport shrunk from 900 to 400 -> visibleBottom = 200 + 400 - 16 = 584 vs itemBottom = 640
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 500,
    itemHeight: 140,
    scrollOffset: 200,
    viewportHeight: 400,
    margin: 16,
  })
  assert.equal(next, 256)
})

test('computeEditingEnsureVisibleOffset pulls top edge back into view when editor clipped above viewport top', () => {
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 150,
    itemHeight: 120,
    scrollOffset: 220,
    viewportHeight: 420,
    margin: 16,
  })
  assert.equal(next, 134)
})

test('computeEditingEnsureVisibleOffset keeps bottom editor visible on tall message with attachments above it', () => {
  // Tall message (100..700): attachments sit above viewport top (100 < 376), editor at bottom (700 <= 704) is visible.
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 100,
    itemHeight: 600,
    scrollOffset: 360,
    viewportHeight: 360,
    margin: 16,
  })
  assert.equal(next, null)
})

test('ChatWorkbench suppresses all bottom auto-scroll paths during edit and anchors edited bubble', () => {
  const workbench = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')
  const composer = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatComposer.tsx', import.meta.url), 'utf8')

  assert.match(workbench, /messageFollow\.syncPinned\(pinned && !editing\)/)
  assert.match(workbench, /if \(!editing\) messageFollow\.request\(\)/)
  assert.match(workbench, /if \(!editingRef\.current && !draggingRef\.current && !momentumRef\.current && !scrollingToFirstRef\.current\)/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*keyboardFollow\.cancel\(\)\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*notifyBottomSettled\(\)\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.doesNotMatch(workbench, /autoscrollToBottomThreshold/)
  assert.match(workbench, /<ChatComposer[\s\S]*?editing=\{/)
  assert.doesNotMatch(workbench, /useState\s*\(/)

  assert.match(composer, /TEST_IDS\.chat\.composerEditHeader/)
  assert.match(composer, /TEST_IDS\.chat\.composerEditCancel/)
  assert.match(composer, /inputRef\.current\?\.focus\(\)/)
  assert.match(composer, /\{editingMode \? null : \(/)
})
