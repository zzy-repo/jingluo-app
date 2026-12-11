import assert from 'node:assert/strict'
import test from 'node:test'

import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

installTsResolve({ stubs: {
  react: fixtureUrl('domain06-07/mini-react.mjs'),
  '../../../../../src/features/sessions/index.js': moduleUrl('src/features/sessions/application/groupSessions.ts'),
  '../../../../../src/i18n/index.js': inlineModule('export const translateUntrusted = String'),
  '../../i18n/index.js': inlineModule('export const translate = String'),
  './chatScreenLabels.js': inlineModule('export const useWorkbenchI18n = () => ({ drawer: {} })'),
  '../../shell/adapters/autoTitleDeps.js': inlineModule('export const isUntouchedSessionTitle = () => false'),
} })
const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')

test('drawer search defers ID collection and Select All uses the current groups in display order', async (t) => {
  let idReads = 0
  let listCalls = 0
  const now = Date.now()
  const summary = (id, title, extra = {}) => ({
    get id() { idReads += 1; return id },
    title,
    createdAt: now,
    updatedAt: now,
    ...extra,
  })
  const summaries = [
    summary('recent', 'Blue notebook'),
    summary('pinned', 'Blue calendar', { pinnedAt: now }),
    summary('other', 'Red clock', { updatedAt: now - 1000 }),
  ]
  const ports = { listSummaries: async () => { listCalls += 1; return summaries } }
  let drawer
  const root = createRoot(() => {
    drawer = useChatDrawerSessions({ ports, drawerOpen: true, viewedSessionId: null })
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)
  assert.deepEqual(drawer.allSessionIds, ['recent', 'pinned', 'other'])

  idReads = 0
  drawer.setQuery(' BLUE ')
  await settle(root)
  assert.equal(idReads, 0, 'search should not collect IDs for an action the user has not invoked')
  assert.equal(listCalls, 1)
  assert.deepEqual(drawer.selectedIds, [])

  drawer.selectAll()
  await settle(root)
  assert.deepEqual(drawer.selectedIds, ['pinned', 'recent'])

  drawer.setQuery('no match')
  await settle(root)
  assert.deepEqual(drawer.selectedIds, ['pinned', 'recent'])
  drawer.selectAll()
  await settle(root)
  assert.deepEqual(drawer.selectedIds, [])

  drawer.setQuery('   ')
  await settle(root)
  drawer.selectAll()
  await settle(root)
  assert.deepEqual(drawer.selectedIds, ['pinned', 'recent', 'other'])
  assert.equal(listCalls, 1)
})

test('refresh failure keeps the last successful session snapshot', async (t) => {
  let shouldFail = false
  const ports = {
    listSummaries: async () => {
      if (shouldFail) throw new Error('temporary read failure')
      return [{ id: 'cached', title: 'Cached', createdAt: 1, updatedAt: 1 }]
    },
  }
  let drawer
  const root = createRoot(() => {
    drawer = useChatDrawerSessions({ ports, drawerOpen: true, viewedSessionId: null, onViewedSessionRemoved: () => {} })
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)
  assert.deepEqual(drawer.allSessionIds, ['cached'])
  assert.equal(drawer.loadFailed, false)

  shouldFail = true
  await drawer.reload()
  await settle(root)
  assert.deepEqual(drawer.allSessionIds, ['cached'])
  assert.equal(drawer.loadFailed, false)
})

test('delete confirmation closes during storage work and mixed results keep only failed selections', async (t) => {
  const gate = Promise.withResolvers()
  const summaries = new Map(['new', 'imported', 'failed'].map((id) => [id, { id, title: id, createdAt: 1, updatedAt: 1 }]))
  let removedViewed = 0
  const ports = {
    listSummaries: async () => [...summaries.values()],
    deleteSession: async (id) => {
      if (id === 'failed') throw new Error('storage unavailable')
      await gate.promise
      return summaries.delete(id)
    },
  }
  let drawer
  const root = createRoot(() => {
    drawer = useChatDrawerSessions({ ports, drawerOpen: true, viewedSessionId: 'new', onViewedSessionRemoved: () => { removedViewed += 1 } })
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)
  drawer.selectAll()
  await settle(root)
  drawer.openDelete(['new', 'failed', 'imported'])
  await settle(root)
  const deleting = drawer.confirmDelete()
  await settle(root)
  assert.equal(drawer.deletingIds, null)
  assert.equal(drawer.busy, true)
  gate.resolve()
  await deleting
  await settle(root)
  assert.equal(drawer.busy, false)
  assert.equal(removedViewed, 1)
  assert.deepEqual(drawer.allSessionIds, ['failed'])
  assert.deepEqual(drawer.selectedIds, ['failed'])
  assert.equal(drawer.actionError, 'sessionDeleteFailed')
})
