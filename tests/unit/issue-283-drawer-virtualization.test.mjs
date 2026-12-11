import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const drawer = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatDrawer.tsx', import.meta.url), 'utf8')
const transition = readFileSync(new URL('../../apps/mobile/src/presentation/chat/useChatDrawerTransition.ts', import.meta.url), 'utf8')

test('#283 history mounts individual rows through a virtualized section list', () => {
  assert.match(drawer, /<SectionList\b/)
  assert.match(drawer, /stickySectionHeadersEnabled/)
  assert.match(drawer, /initialNumToRender=\{12\}/)
  assert.doesNotMatch(drawer, /group\.sessions\.map/)
})

test('#283 native drawer animation does not defer virtual list batches', () => {
  assert.match(transition, /useSharedValue\(0\)/)
  assert.match(transition, /progress\.value = withTiming\(/)
  assert.doesNotMatch(transition, /InteractionManager|Animated\.timing/)
})
