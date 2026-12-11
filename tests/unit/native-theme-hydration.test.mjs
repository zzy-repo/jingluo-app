// [layer: unit | 依赖: node:sqlite（Android 宿主模拟，无真机） | 耗时: <5s]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, setupDom } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
const { hydrateSettingsPersistenceFromContainer } = await loadTsModule('apps/mobile/src/shell/rootLayoutWiring.ts')
const { createSqlSettingsStore } = await loadTsModule('apps/mobile/src/shell/adapters/settingsDeps.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { SETTINGS_THEME_KEY, useSettingsStore, settingsStateNow, resetSettingsToDefault, dispatchSettings } =
  await loadTsModule('apps/mobile/src/presentation/settings/settingsStore.ts')
const { getThemePreference } = await loadTsModule('packages/ui-native/src/theme/themePreference.ts')

const OLD_THEME_KEY = 'chat-demo:theme-preference'
const now = () => 1700000000000

const hydrate = (platform, store) => hydrateSettingsPersistenceFromContainer({
  platform, ports: { features: { settings: { store } } },
})

const createFixture = async (t, platform) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now })
  const store = createSqlSettingsStore(driver, now)
  // Each startup binds a new adapter to the same SQLite data. A write on
  // hydration would change updated_at, so this also detects write-back.
  const boot = () => hydrate(platform, createSqlSettingsStore(driver, () => now() + 1))
  return { driver, store, boot }
}

const startWithSystemTheme = async () => {
  // Detach the previous native writer before resetting the singleton to the
  // state of a fresh JS process. No SQLite rows are changed here.
  await hydrate('web', { read: async () => null, write: async () => {} })
  useSettingsStore.setState(useSettingsStore.getInitialState())
  dispatchSettings({ type: 'setTheme', theme: 'system' })
}

const useNoLocalStorage = (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
}

test('Android cold-start hydration does not consume the migrated SQLite theme row', async (t) => {
  useNoLocalStorage(t)
  const { store, boot } = await createFixture(t, 'android')
  // Exact row the sealed production migration publishes for an old dark preference.
  await store.write(SETTINGS_THEME_KEY, 'dark')
  for (let launch = 1; launch <= 2; launch++) {
    await startWithSystemTheme()
    assert.equal(settingsStateNow().theme, 'system')
    await boot()
    assert.equal(settingsStateNow().theme, 'dark', `theme applied at cold start ${launch}`)
    assert.equal(getThemePreference(), 'dark')
    assert.deepEqual([await store.read(SETTINGS_THEME_KEY), await store.read(OLD_THEME_KEY)], ['dark', null],
      'native hydration must retain the canonical row and must not create an old-key duplicate')
  }
})

test('Android hydration preserves the existing target choice; later selections and reset persist', async (t) => {
  useNoLocalStorage(t)
  const { driver, store, boot } = await createFixture(t, 'android')
  await startWithSystemTheme()
  // Target had a newer explicit preference rather than the old WebView's dark seed.
  await store.write(SETTINGS_THEME_KEY, 'light')
  const query = await driver.prepare('SELECT value, updated_at FROM settings WHERE key = ?')
  await boot()
  assert.equal(settingsStateNow().theme, 'light')
  assert.deepEqual(await query.get([SETTINGS_THEME_KEY]), { value: 'light', updated_at: now() })

  dispatchSettings({ type: 'setTheme', theme: 'system' })
  await new Promise(setImmediate)
  assert.equal(await store.read(SETTINGS_THEME_KEY), 'system')
  await startWithSystemTheme()
  await boot()
  assert.equal(settingsStateNow().theme, 'system')
  await resetSettingsToDefault()
  assert.equal(await store.read(SETTINGS_THEME_KEY), null)
})

test('Android ignores invalid saved theme values without rewriting them', async (t) => {
  useNoLocalStorage(t)
  await startWithSystemTheme()
  const { store, boot } = await createFixture(t, 'android')
  await store.write(SETTINGS_THEME_KEY, 'purple')
  await boot()
  assert.equal(settingsStateNow().theme, 'system')
  assert.equal(await store.read(SETTINGS_THEME_KEY), 'purple')
})

test('Web still consumes historical SQLite theme once and persists in localStorage', async (t) => {
  const browser = setupDom()
  t.after(() => browser.restore())
  await startWithSystemTheme()
  const { store, boot } = await createFixture(t, 'web')
  await store.write(SETTINGS_THEME_KEY, 'dark')
  await boot()
  assert.equal(settingsStateNow().theme, 'dark')
  assert.equal(await store.read(SETTINGS_THEME_KEY), null)
  assert.equal(browser.localStorage.getItem(OLD_THEME_KEY), 'dark')

  await store.write(SETTINGS_THEME_KEY, 'light')
  await boot()
  assert.equal(settingsStateNow().theme, 'dark', 'existing browser preference wins')
  assert.equal(await store.read(SETTINGS_THEME_KEY), null)
  dispatchSettings({ type: 'setTheme', theme: 'light' })
  assert.equal(browser.localStorage.getItem(OLD_THEME_KEY), 'light')
  assert.equal(await store.read(SETTINGS_THEME_KEY), null)
})
