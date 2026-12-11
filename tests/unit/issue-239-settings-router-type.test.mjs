import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')

test('#239 settings page fallback uses the typed settings container route and page query', () => {
  assert.match(source, /router\.push\(\{\s*pathname:\s*'\/settings',\s*params:\s*\{\s*page\s*\}\s*\}\)/)
  assert.doesNotMatch(source, /router\.push\(`\/settings\/\$\{page\}`\)/)
})
