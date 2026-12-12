// [layer: unit | Node, no native host or storage]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'
import { advanceStartupProgress, completeStartupProgress, initialStartupProgress } from '../../apps/mobile/src/bootstrap/startupProgress.ts'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createStartupChatHandoff, verifyStartupSessionReadiness } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')

// Exercise the production root's render and callbacks, replacing native components and boot I/O.
// Keep render/effect scheduling separate so an intermediate render is not hidden by flushing effects.
const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
const body = layout.slice(layout.indexOf('function AppShellLayout()'), layout.indexOf('const styles = StyleSheet.create'))
const compiled = stripTypeScriptTypes(transformJsx(body).replace(/^.*\n/, ''))
const run = new Function('scope', `with (scope) { ${compiled}; return AppShellLayout }`)

const harness = ({ sessionId = null, sessions } = {}) => {
  const state = []
  const dependencies = []
  let effects = []
  let index = 0
  let updateCheck = null
  const boot = []
  const readiness = []
  let themeHydration = Promise.resolve()
  let reportProgress
  let completed = 0
  const scope = {
    advanceStartupProgress,
    completeStartupProgress: () => { completed++; return completeStartupProgress() },
    initialStartupProgress,
    __jsx: (type, props) => ({ type, props }),
    __jsxs: (type, props) => ({ type, props }),
    Appearance: { setColorScheme() {} },
    useState: (initial) => {
      const slot = index++
      if (!(slot in state)) state[slot] = initial
      return [state[slot], (value) => { state[slot] = typeof value === 'function' ? value(state[slot]) : value }]
    },
    useEffect: (effect, deps) => {
      const slot = index++
      if (deps.some((value, i) => !Object.is(value, dependencies[slot]?.[i])) || dependencies[slot] === undefined) {
        dependencies[slot] = deps
        effects.push(effect)
      }
    },
    useLayoutEffect: (effect, deps) => scope.useEffect(effect, deps),
    useRef: (current) => {
      const slot = index++
      if (!(slot in state)) state[slot] = { current }
      return state[slot]
    },
    useCallback: (callback) => callback,
    useMemo: (factory) => factory(),
    useRouter: () => ({}),
    useGlobalSearchParams: () => ({}),
    usePathname: () => '/',
    useReducedMotion: () => false,
    readSessionIdParam: () => null,
    resolveActiveChatSession: () => sessionId,
    useScreenInsets: () => ({}),
    useSettingsStore: () => 'system',
    useUiTheme: () => 'classic',
    useStartupUpdateGate: () => updateCheck,
    NO_UPDATE_GATE: { forced: false },
    recentBugDiagnostics: { record() {} },
    startupFeedbackDiagnostics: { record() {} },
    Platform: { OS: 'web' },
    Constants: {},
    runStartupRecovery: () => Promise.resolve(null),
    describePortSlots: () => [],
    createProductionHostLoader: (_sessionLost, _degraded, _workspace, report) => { reportProgress = report },
    createStartupChatHandoff,
    verifyStartupSessionReadiness: sessions ? verifyStartupSessionReadiness : (_sessions, requestedSessionId) =>
      new Promise((resolve, reject) => readiness.push({ resolve: () => resolve({ requestedSessionId, session: null }), reject })),
    hydrateSettingsPersistenceFromContainer: () => themeHydration,
    runStartupSequence: ({ verifyReady }) => new Promise((resolve) => boot.push(async (kind) => {
      if (kind === 'ready') {
        try { await verifyReady({ features: { sessions }, ports: { features: { sessions: { store: {} } } } }) }
        catch { kind = 'blocked' }
      }
      resolve({ state: { kind }, steps: ['assemble'] })
    })),
    toShellResult: ({ state }) => ({ state: state.kind === 'ready' ? 'ready' : 'recovery', container: null }),
    mayRenderMainUi: ({ kind }) => kind === 'ready',
    resolveChatScreenPorts: (_sequence, options) => options.startupChat,
    setSessionId: (value) => { sessionId = value },
    hostBackNavigationPort: () => null,
    readPortDiagnostics: () => ({}),
    styles: {},
  }
  for (const name of [
    'MobileProviders', 'BackNavigationProvider', 'ShellRuntimeProvider', 'Shell',
    'ForcedUpdateDialog', 'AppAlertHost', 'AppShareToastHost', 'LoadingScreen',
    'VersionTooNewScreen', 'ChatScreenPortsProvider', 'ThemeRootSurface', 'View', 'BlurTargetView', 'LazyMathWorkHostSlot', 'FullscreenZoomHost', 'ReadOnlyBanner',
    'Slot', 'Stack', 'RescueScreen',
  ]) scope[name] = name
  scope.Stack = { Screen: 'Stack.Screen' }
  const render = run(scope)
  return {
    render: () => { index = 0; effects = []; return render() },
    flushEffects: () => effects.forEach((effect) => effect()),
    beginReady: () => boot.shift()('ready'),
    settleReadiness: (ok) => {
      const pending = readiness.shift()
      if (ok) pending.resolve()
      else pending.reject(new Error('readback failed'))
    },
    settleRender: async () => { await Promise.resolve(); await Promise.resolve() },
    resolveBoot: async (kind) => {
      const pending = boot.shift()(kind)
      if (kind === 'ready') readiness.shift().resolve()
      await pending
      await Promise.resolve()
    },
    reportProgress: (status) => reportProgress(status),
    currentReporter: () => reportProgress,
    completed: () => completed,
    setUpdateCheck: (value) => { updateCheck = value },
    setThemeHydration: (promise) => { themeHydration = promise },
    stack: scope.Stack,
    setSessionId: scope.setSessionId,
  }
}

const find = (node, type) => {
  if (node == null || typeof node !== 'object') return undefined
  if (node.type === type) return node
  for (const child of [node.props?.children].flat()) {
    const found = find(child, type)
    if (found) return found
  }
}

test('cold boot shows loading through an offline update failure, then opens the ready route', async () => {
  const app = harness()
  const initial = app.render()
  assert.ok(find(initial, 'LoadingScreen'))
  assert.equal(find(initial, 'RescueScreen'), undefined)
  app.flushEffects()
  app.setUpdateCheck({ checked: false, gate: { forced: false } })
  const pending = app.render()
  assert.ok(find(pending, 'LoadingScreen'))
  assert.equal(find(pending, 'RescueScreen'), undefined)
  app.flushEffects()
  await app.resolveBoot('ready')
  const ready = app.render()
  assert.ok(find(ready, app.stack))
  assert.equal(find(ready, 'RescueScreen'), undefined)
})

const assertExclusiveSplash = (app, root, phase) => {
  const snapshot = find(root, 'LoadingScreen')?.props.snapshot
  assert.equal(snapshot?.status.phase, phase)
  assert.ok(snapshot.position < 1, 'pending startup has not been granted permission to finish')
  for (const host of ['Shell', 'ShellRuntimeProvider', 'RescueScreen', 'VersionTooNewScreen',
    'ForcedUpdateDialog', 'AppAlertHost', 'AppShareToastHost', 'Slot', app.stack]) {
    assert.equal(find(root, host), undefined, `pending startup must not mount ${String(host)}`)
  }
}

test('even a forced update does not mount interactive UI before verification and repository readiness', async () => {
  const app = harness()
  assertExclusiveSplash(app, app.render(), 'checking')
  app.flushEffects()
  app.reportProgress({ phase: 'transfer', processedBytes: 8, totalBytes: 8 })
  app.setUpdateCheck({ checked: true, gate: { forced: true } })
  assertExclusiveSplash(app, app.render(), 'transfer')
  app.reportProgress({ phase: 'verifying' })
  assertExclusiveSplash(app, app.render(), 'verifying')
  const pending = app.beginReady()
  assertExclusiveSplash(app, app.render(), 'preparing')
  let finishTheme
  app.setThemeHydration(new Promise((resolve) => { finishTheme = resolve }))
  app.settleReadiness(true)
  await app.settleRender()
  assertExclusiveSplash(app, app.render(), 'preparing')
  assert.equal(app.completed(), 0)
  finishTheme()
  await pending
  await app.settleRender()
  const ready = app.render()
  assert.ok(find(ready, app.stack))
  assert.ok(find(ready, 'ForcedUpdateDialog'))
  assert.equal(app.completed(), 1)
})

test('a deep-link open holds the splash until the exact session can seed the first route commit', async () => {
  const exact = { id: 'linked-session', messages: [{ id: 'first-visible-message' }] }
  const opened = []
  let finishOpen
  const app = harness({ sessionId: exact.id, sessions: {
    list: async () => ({ ok: true, value: [{ id: exact.id }] }),
    open: (id) => { opened.push(id); return new Promise((resolve) => { finishOpen = resolve }) },
  } })
  app.render()
  app.flushEffects()
  const pending = app.beginReady()
  await app.settleRender()
  assert.deepEqual(opened, [exact.id])
  assertExclusiveSplash(app, app.render(), 'preparing')
  finishOpen({ ok: true, value: exact })
  await pending
  await app.settleRender()
  const ready = app.render()
  const handoff = find(ready, 'ChatScreenPortsProvider').props.ports
  assert.ok(find(ready, app.stack))
  assert.equal(handoff.preload.peek(), exact)
  assert.deepEqual(opened, [exact.id])
  app.setSessionId('other-session')
  app.render()
  app.flushEffects()
  assert.equal(find(app.render(), 'ChatScreenPortsProvider').props.ports, null, 'navigating away discards an unconsumed startup snapshot')
})

test('a readiness failure keeps normal navigation without exposing writable ports', async () => {
  const app = harness()
  app.render()
  app.flushEffects()
  const pending = app.beginReady()
  assertExclusiveSplash(app, app.render(), 'preparing')
  app.settleReadiness(false)
  await pending
  await app.settleRender()
  const blocked = app.render()
  assert.equal(find(blocked, 'RescueScreen'), undefined)
  assert.ok(find(blocked, app.stack))
  assert.equal(find(blocked, 'ChatScreenPortsProvider').props.ports, null)
  assert.equal(find(blocked, 'ShellRuntimeProvider').props.value.readOnly, true)
  assert.equal(app.completed(), 0)
})

test('version-too-new stays distinct and a real forced update still mounts', async () => {
  const app = harness()
  app.setUpdateCheck({ checked: true, gate: { forced: true } })
  assertExclusiveSplash(app, app.render(), 'checking')
  app.flushEffects()
  await app.resolveBoot('version-too-new')
  const blocked = app.render()
  assert.ok(find(blocked, 'VersionTooNewScreen'))
  assert.ok(find(blocked, 'ForcedUpdateDialog'))
  assert.equal(find(blocked, 'RescueScreen'), undefined)
  assert.equal(find(blocked, app.stack), undefined)
})

test('a retry after a schema block immediately shows loading; compatibility still gates writes', async () => {
  const app = harness()
  app.render()
  app.flushEffects()
  app.reportProgress({ phase: 'transfer', processedBytes: 12, totalBytes: 16 })
  const previousAttempt = app.currentReporter()
  await app.resolveBoot('version-too-new')
  const gate = find(app.render(), 'VersionTooNewScreen')
  assert.ok(gate)
  gate.props.onRetry()
  previousAttempt({ phase: 'readback' })
  const retrying = app.render()
  assert.equal(find(retrying, 'RescueScreen'), undefined, 'stale failed attempt is not the result of this retry')
  assertExclusiveSplash(app, retrying, 'checking')
  assert.equal(find(retrying, 'LoadingScreen').props.snapshot.position, 0)
  app.flushEffects()
  previousAttempt({ phase: 'readback' })
  assertExclusiveSplash(app, app.render(), 'checking')
  await app.resolveBoot('blocked')
  const blocked = app.render()
  assert.ok(find(blocked, app.stack))
  assert.equal(find(blocked, 'ChatScreenPortsProvider').props.ports, null)
  assert.equal(find(blocked, 'RescueScreen'), undefined)
})
