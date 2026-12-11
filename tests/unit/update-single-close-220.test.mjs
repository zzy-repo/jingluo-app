import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('#220 settings update keeps one visible close action', () => {
  const view = read('apps/mobile/src/shell/settingsAppUpdateView.ts')
  const settings = read('apps/mobile/src/presentation/settings/SettingsScreen.tsx')
  const dialog = read('packages/ui-native/src/update/UpdateDialog.tsx')
  assert.match(view, /secondaryLabel: state === 'latest' \? null : t\('close'\)/)
  assert.match(settings, /hideHeaderClose: dialog.state === 'latest' \|\| dialog.secondaryLabel === t\('close'\)/)
  assert.match(dialog, /dismissible && !props\.hideHeaderClose \? \(/)
  assert.match(dialog, /onRequestClose=\{requestClose\}/)
})
