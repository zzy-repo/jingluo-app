// [layer: unit | Node, no native host or storage]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-dev-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    zustand: inlineModule(
      'export const create = (fn) => { let s; const set = (p) => { s = typeof p === "function" ? { ...s, ...p(s) } : { ...s, ...p }; }; const get = () => s; s = typeof fn === "function" ? fn(set, get) : {}; return Object.assign(() => s, { getState: get, setState: set, subscribe: () => () => {} }); };',
    ),
    'expo-sqlite': inlineModule('export const defaultDatabaseDirectory = undefined'),
    'react-native': inlineModule(
      'export const View = "View"; export const Text = "Text"; export const Platform = { OS: "android", select: (m) => m.android ?? m.default }; export const StyleSheet = { create: (styles) => styles };',
    ),
    '@jingluo/ui-native': inlineModule(
      'const tok = new Proxy({ color: {}, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { sm: 4, md: 8, lg: 12 }, layout: {} }, { get: (t, k) => (k in t ? t[k] : new Proxy({}, { get: () => 8 })) }); export const useTokens = () => tok;',
    ),
    './chatScreenLabels.js': inlineModule('export const useWorkbenchI18n = () => ({ drawer: {} })'),
  },
})

const { ExpoSqliteOpenError } = await loadTsModule('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
const { createStartupFeedbackDiagnostics } = await loadTsModule('apps/mobile/src/shell/startupFeedbackDiagnostics.ts')
const { isTransientSqliteAssembleError, runWithTransientSqliteRetry } = await loadTsModule(
  'apps/mobile/src/bootstrap/transientAssembleRetry.ts',
)
const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')

const readRepoFile = (relPath) => readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')

test('ExpoSqliteOpenError exposes machine-readable stage code and startup diagnostics retains it', async () => {
  for (const stage of ['open', 'pragma', 'verify']) {
    const err = new ExpoSqliteOpenError(stage, 'database is locked')
    assert.equal(err.code, `sqlite-${stage}-failed`)
  }
  const diagnostics = createStartupFeedbackDiagnostics(() => 120_000)
  await diagnostics.record({ outcome: 'blocked', stage: 'assemble', failureCode: 'sqlite-open-failed' })
  assert.equal(diagnostics.entries()[0]?.failureCode, 'sqlite-open-failed')
})

test('runWithTransientSqliteRetry retries transient SQLite locks and fails fast on hard errors', async () => {
  const sleeps = []
  let attempts = 0
  const value = await runWithTransientSqliteRetry(
    async () => {
      attempts += 1
      if (attempts < 3) {
        throw new ExpoSqliteOpenError('pragma', 'PRAGMA journal_mode = WAL 执行失败：database is locked')
      }
      return 'opened'
    },
    {
      delaysMs: [150, 300, 600],
      delay: async (ms) => {
        sleeps.push(ms)
      },
    },
  )
  assert.equal(value, 'opened')
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [150, 300])

  assert.equal(isTransientSqliteAssembleError(new Error('Access to closed resource')), true)
  assert.equal(
    isTransientSqliteAssembleError(new ExpoSqliteOpenError('verify', 'user_version 低于或高于支持版本')),
    false,
  )
  const hardErr = Object.assign(new Error('refused'), { name: 'BootDatabaseRefusedError', code: 'legacy-store-probe-failed' })
  assert.equal(isTransientSqliteAssembleError(hardErr), false)

  let hardAttempts = 0
  await assert.rejects(
    () =>
      runWithTransientSqliteRetry(
        async () => {
          hardAttempts += 1
          throw hardErr
        },
        { delaysMs: [150, 300], delay: async () => {} },
      ),
    (err) => err === hardErr,
  )
  assert.equal(hardAttempts, 1)
})

test('useChatDrawerSessions recovers session list automatically after ports transition from null to ready', async (t) => {
  let api = null
  const scope = {}
  const root = createRoot(
    ({ ports }) => {
      api = useChatDrawerSessions({
        ports,
        cacheScope: scope,
        drawerOpen: true,
        viewedSessionId: null,
        onViewedSessionRemoved: () => {},
      })
      return null
    },
    { ports: null },
  )
  t.after(() => unmount(root))
  await settle(root)
  assert.equal(api.loadFailed, true)
  assert.equal(api.sessions, null)

  let listCalls = 0
  const recoveredPorts = {
    listSummaries: async () => {
      listCalls += 1
      return [{ id: 's1', title: '恢复后的对话', updatedAt: 1000, pinnedAt: undefined }]
    },
    openSession: async () => null,
    saveSession: async () => {},
    renameSession: async () => true,
    deleteSession: async () => true,
    readSessionPrompt: async () => '',
    writeSessionPrompt: async () => {},
    readSessionBackground: async () => null,
    writeSessionBackground: async () => {},
    readSessionBackgroundImage: async () => null,
    writeSessionBackgroundImage: async () => {},
    removeSessionBackgroundImage: async () => {},
    resetSessionBackground: async () => {},
    resetSessionPrompt: async () => {},
    listAnnouncements: async () => ({ unread: 0, items: [] }),
    markAnnouncementRead: async () => {},
    readGateBook: () => ({}),
    saveGateBook: () => {},
    readModelSelection: async () => null,
    generateSessionTitle: null,
  }

  root.props = { ports: recoveredPorts }
  root.dirty = true
  await settle(root)
  assert.equal(api.loadFailed, false)
  assert.equal(listCalls, 1)
  assert.deepEqual(api.sessions?.map((s) => s.id), ['s1'])
})

test('drawer retry wiring, runtime retryBoot, and settings forced-update readOnly guard match contracts', () => {
  const layout = readRepoFile('apps/mobile/app/_layout.tsx')
  const drawer = readRepoFile('apps/mobile/src/presentation/chat/ChatDrawer.tsx')
  const index = readRepoFile('apps/mobile/app/index.tsx')
  const settings = readRepoFile('apps/mobile/app/(main)/settings.tsx')

  assert.match(layout, /runWithTransientSqliteRetry/)
  assert.match(layout, /driver\.close\(\)\.catch/)
  assert.match(layout, /retryBoot:\s*retry\b/)
  assert.match(drawer, /placeholderKey === 'sessionListLoadFailed' && props\.onRetryLoad !== undefined/)
  assert.match(drawer, /testID=\{DRAWER_RETRY_ID\}/)
  assert.match(index, /onRetryLoad=\{\(\) => \{\s*if \(shellPorts === null\) \{\s*runtime\.retryBoot\?\.\(\)/)
  assert.match(settings, /const forcedUpdate = runtime\.updateGate\.forced/)
  assert.doesNotMatch(settings, /runtime\.readOnly \? \{ readOnly: true, reason: 'forced-update'/)
})
