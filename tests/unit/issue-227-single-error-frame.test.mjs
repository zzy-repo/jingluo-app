import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../../apps/mobile/src/presentation/chat/StructuredErrorBanner.tsx', import.meta.url), 'utf8')

test('#227 compact error preserves retry availability and expandable diagnostics', () => {
  assert.match(source, /retryable=\{props\.error\.retryable\}/)
  assert.match(source, /onRetry=\{props\.onRetry\}/)
  assert.match(source, /\{props\.retryable \? \([\s\S]*?testID=\{TEST_IDS\.common\.errorStateRetry\}/)
  assert.match(source, /upstream=\{requestId === null \? undefined/)
  assert.match(source, /useState\(false\)/)
  assert.match(source, /accessibilityState=\{\{ expanded: open \}\}/)
  assert.match(source, /open && detail !== undefined \? \([\s\S]*?selectable>\{detail\.text\}/)
})
