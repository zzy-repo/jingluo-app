import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')

test('#286 message-list touches do not dismiss the keyboard before the inline editor can handle them', () => {
  assert.equal(source.includes('dismissKeyboardOnListTouch'), false, 'list-wide dismissal bypasses editable child handling')
  assert.match(source, /keyboardShouldPersistTaps="handled"/)
})
