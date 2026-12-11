import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadTsModule } from '../helpers/dom-env.mjs'

const { captureDrawerScrollAnchor, restoreDrawerScrollOffset } = await loadTsModule('apps/mobile/src/presentation/chat/drawerScrollAnchor.ts')
const row = (id, offset) => ({ id, offset, length: 44 })
const rows = [row('a', 33), row('b', 77), row('c', 170)]

test('restores the first visible session after insertion or a new date group', () => {
  const anchor = captureDrawerScrollAnchor(rows, 60, 29)
  assert.equal(anchor?.id, 'b')
  assert.equal(restoreDrawerScrollOffset([row('new', 33), row('a', 77), row('b', 170)], anchor), 153)
})

test('falls back to the adjacent slot or last row after deletion', () => {
  const anchor = captureDrawerScrollAnchor(rows, 60, 29)
  assert.equal(restoreDrawerScrollOffset([row('a', 33), row('c', 77)], anchor), 60)
  assert.equal(restoreDrawerScrollOffset([row('a', 33)], anchor), 16)
  assert.equal(restoreDrawerScrollOffset([], anchor), 0)
})

test('preserves the true top and a viewport positioned in a section gap', () => {
  assert.equal(captureDrawerScrollAnchor(rows, 0, 29), undefined)
  const anchor = captureDrawerScrollAnchor(rows, 127, 29)
  assert.equal(anchor?.id, 'c')
  assert.equal(restoreDrawerScrollOffset(rows, anchor), 127)
})
