// [layer: unit | dependencies: none | no build, browser, network or Android]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const notice = readFileSync(new URL('../../apps/mobile/src/presentation/chat/StructuredErrorBanner.tsx', import.meta.url), 'utf8')
const workbench = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')

test('#227 all chat failures share a small danger icon and an unframed explanation', () => {
  assert.match(notice, /<IconToastError16 size=\{16\} color=\{tokens\.color\.danger\}/)
  assert.match(notice, /accessibilityRole="alert"/)
  assert.doesNotMatch(notice, /<ErrorState\b|\b(?:borderWidth|backgroundColor|borderRadius):/)
  assert.match(notice, /<ChatErrorLine[\s\S]*?description=\{props\.error\.userMessage\}/)
  assert.match(workbench, /const renderChatError = \(messageId\?: string, card = errorCard,/)
  assert.match(workbench, /<ChatErrorLine\b[^>]*description=\{card\.description\}/)
})

test('#227 failed replies own their notice and errors without a reply follow the message list', () => {
  assert.match(workbench, /const failureNotice = errorCardOwnsFailure\s*\? renderChatError\(item\.id\)/)
  assert.match(workbench, /<ChatBubble\b(?:(?!<ChatBubble\b)[\s\S])*?\/>\s*\{failureNotice === null \? null : \(\s*<View[^\n]*>\s*\{failureNotice\}\s*<\/View>\s*\)\}/)
  assert.match(workbench, /ListFooterComponent=\{\s*!errorBelongsToMessage && \(structuredError !== null \|\| errorCard !== null\) \? \(\s*<View[^\n]*>\s*\{renderChatError\(\)\}\s*<\/View>\s*\) : null\s*\}/)
  assert.match(workbench, /const waiting =[\s\S]*?item\.status !== 'error'/)
  assert.match(workbench, /regenerate=\{\s*item\.status === 'error'\s*\|\|\s*\(savedChars !== null && view\.canContinueMessageId === item\.id\)\s*\? undefined/)
})
