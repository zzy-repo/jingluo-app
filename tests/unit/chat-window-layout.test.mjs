import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveChatWindowLayout } from '../../apps/mobile/src/presentation/chat/chatWindowLayout.ts'

const noInsets = { left: 0, right: 0 }

test('folded and split-screen windows retain an overlay drawer and a dismissal area', () => {
  assert.deepEqual(resolveChatWindowLayout(360, noInsets), {
    persistentSidebar: false, drawerWidth: 300, chatWidth: 360,
  })
  assert.deepEqual(resolveChatWindowLayout(320, { left: 24, right: 16 }), {
    persistentSidebar: false, drawerWidth: 232, chatWidth: 280,
  })
})

test('the persistent sidebar breakpoint uses safe content width', () => {
  const landscapeInsets = { left: 24, right: 16 }
  assert.equal(resolveChatWindowLayout(999, landscapeInsets).persistentSidebar, false)
  assert.deepEqual(resolveChatWindowLayout(1000, landscapeInsets), {
    persistentSidebar: true, drawerWidth: 300, chatWidth: 660,
  })
  assert.equal(resolveChatWindowLayout(1024, landscapeInsets).chatWidth, 684)
})
