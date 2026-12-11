import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const readSource = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8')

test('#234 composer search preserves an explicit label and defaults to the localized search label', async () => {
  const [composer, workbench, chatScreen, chinese, english] = await Promise.all([
    readSource('apps/mobile/src/presentation/chat/ChatComposer.tsx'),
    readSource('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    readSource('apps/mobile/app/index.tsx'),
    readSource('src/i18n/zh.ts'),
    readSource('src/i18n/en.ts'),
  ])

  assert.match(composer, /const t = useTranslate\(\)/)
  assert.match(composer, /testID=\{testId\('chat', 'composerSearch'\)\}\s+label=\{props\.searchLabel \?\? t\('search'\)\}/)
  assert.match(workbench, /onToggleSearch=\{prefs\.setSearchOn\}\s+thinkingLabel=\{labels\.thinking\}\s+searchLabel=\{labels\.search\}/)
  assert.match(chatScreen, /^\s+search: translateUntrusted\('search'\),/m)
  assert.match(chinese, /^\s+search: '智能搜索',/m)
  assert.match(english, /^\s+search: 'Search',/m)
})
