// Issue #216: neither settings panel exposes a whole-store destructive action.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createSettingsDangerousHandlers } = await loadTsModule('apps/mobile/src/presentation/settings/useSettingsMaintenance.ts')
const { executeDangerousAction, isDangerousActionWired } = await loadTsModule('apps/mobile/src/presentation/settings/settingsRuntime.ts')
const { resolveSettingsBlocks } = await loadTsModule('apps/mobile/src/presentation/settings/settingsBlocks.ts')
const { armDangerousAction, createDangerGate, selectDangerDialog } = await loadTsModule('apps/mobile/src/presentation/settings/dangerousAction.ts')

const { createSessionsScreen } = await loadTsModule('apps/mobile/src/presentation/sessions/useSessionsScreen.ts')

const removedActions = ['sessionsDelete', 'historyClear']
const ports = { sessionsStore: {}, historyStore: {} }

test('shared data management renders backup and import/export without a delete-all entry or confirmation', () => {
  const file = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')
  const dataPage = file.slice(file.indexOf('export function SettingsDataPage'), file.indexOf('export function SettingsAnnouncePage'))
  assert.doesNotMatch(dataPage, /deleteAllSessions|DangerConfirmDialog|onArmDangerous/)
  assert.match(dataPage, /<DataBackupFields surface=\{dataBackupSurface\}/)
  assert.match(dataPage, /onPress=\{data.exportAll\}/)
  for (const id of ['sessions', 'history']) {
    assert.equal(resolveSettingsBlocks(ports).find((block) => block.id === id).dangerousAction, null)
  }
})

test('sessions route offers single deletion but cannot clear all history', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
  const route = read('apps/mobile/app/(screen)/sessions.tsx')
  assert.equal(/screen\.clearHistory|>清空历史</.test(route), false)
  const controller = createSessionsScreen({ clearHistory: { clear: () => assert.fail('removed action executed') } })
  assert.equal('clearHistory' in controller, false)
  assert.equal('clear-history' in controller.getState().blocks, false)
  assert.equal(typeof controller.removeSession, 'function')
  assert.doesNotMatch(read('apps/mobile/src/shell/sessionsScreenWiring.ts'), /clearHistory/)
})

test('old action IDs cannot be armed or executed, even with legacy ports and injected callbacks', async () => {
  const store = new Proxy({}, { get() { assert.fail('settings must not touch the session store') } })
  const handlers = createSettingsDangerousHandlers({
    container: { ports: { features: { sessions: { store } } } },
    resetPreferences: () => undefined,
  })
  for (const id of removedActions) {
    assert.equal(Object.hasOwn(handlers, id), false)
    const armed = armDangerousAction(createDangerGate(), id)
    assert.equal(selectDangerDialog(armed).visible, false)
    const injected = { ...handlers, [id]: () => assert.fail('removed action executed') }
    assert.equal(isDangerousActionWired(id, ports, injected), false)
    const result = await executeDangerousAction({ gate: { armed: id, acknowledged: true }, id, ports, handlers: injected })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'unsupported')
  }
})
