import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const workbench = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')

test('#288 Android retains a native boundary around each recycled message subtree', () => {
  assert.match(workbench, /<View\s+collapsable=\{Platform\.OS !== 'android'\}\s+style=\{styles\.messageRow\}/)
  assert.match(workbench, /<FlashList\s[\s\S]*?data=\{visibleMessages\}/)
})
