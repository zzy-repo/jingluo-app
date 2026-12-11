import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createWebBackNavigationPort } = await loadTsModule('apps/mobile/src/infrastructure/platform/backNavigationPortWeb.ts')

test('settings focus during wallet back waits for the settings history entry', () => {
  let href = 'https://app.test/wallet'
  let focused = true
  let handled = 0
  let movedBack = 0
  const listeners = new Set()
  const queued = []
  const pushed = []
  const port = createWebBackNavigationPort({
    host: {
      currentHref: () => href,
      pushSentinel: () => pushed.push(href),
      back: () => { movedBack += 1 },
      onPopState: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    schedule: (task) => queued.push(task),
  })
  const pop = () => { for (const listener of [...listeners]) listener() }
  const scope = { pathname: '/settings', isFocused: () => focused }
  const unsubscribe = port.subscribe(() => { handled += 1 }, scope)
  assert.deepEqual(pushed, [], 'refocus must not push a wallet history entry')
  pop()
  href = 'https://app.test/settings?page=account'
  queued.shift()()
  assert.equal(handled, 0, 'the navigation that focuses settings must not consume the account page')
  assert.deepEqual(pushed, [href])
  pop()
  assert.equal(handled, 1, 'a subsequent browser back still closes the account subpage')
  unsubscribe()

  const blur = port.subscribe(() => { handled += 1 }, scope)
  focused = false
  blur()
  queued.shift()()
  assert.equal(movedBack, 0, 'blur must never back out while the browser still displays settings')
})
