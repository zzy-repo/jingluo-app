// [layer: unit | 依赖: 无（浏览器 fetch 与归档写入口替身）]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { canonicalSharePage, readShareBridge, shareCaptureScript, shareReadScript, SHARE_BROWSER_LIMIT } = await loadTsModule('apps/mobile/src/presentation/settings/shareBrowserBridge.ts')
const { importSharedConversation } = await loadTsModule('apps/mobile/src/presentation/settings/shareLinkImport.ts')
const page = 'https://chat.deepseek.com/share/probe_1'
const origin = 'https://chat.deepseek.com'
const responseBody = { code: 0, data: { biz_code: 0, biz_data: { messages: [
  { message_id: 1, role: 'USER', fragments: [{ type: 'REQUEST', content: 'test' }] },
  { message_id: 2, parent_id: 1, role: 'ASSISTANT', fragments: [{ type: 'RESPONSE', content: 'example' }] },
] } } }
const pack = (fields) => JSON.stringify({ page, attempt: 'attempt-1', status: 200, text: JSON.stringify(responseBody), ...fields })

const scriptResponse = (response, { href = page, afterFetch } = {}) => {
  const calls = [], messages = []
  const location = { href }
  const window = { ReactNativeWebView: { postMessage: (data) => messages.push(data) } }
  window.top = window
  // Return the injected async promise for deterministic testing. Real WebView evaluates a trailing true.
  const script = shareReadScript(page, 'attempt-1').replace(/^void /, '').replace(/; true;$/, '')
  return runInNewContext(script, { window, location, TextDecoder, AbortController, setTimeout, clearTimeout,
    fetch: async (...args) => { calls.push(args); afterFetch?.(location); return response },
  }).then(() => ({ calls, messages }))
}

test('only canonical HTTPS DeepSeek share navigation is accepted', () => {
  assert.equal(canonicalSharePage(`${page}/?from=other#x`), page)
  assert.equal(canonicalSharePage('https://chat.deepseek.com.evil.test/share/probe_1'), null)
  assert.equal(canonicalSharePage('https://chat.deepseek.com:444/share/probe_1'), null)
  assert.equal(canonicalSharePage('http://chat.deepseek.com/share/probe_1'), null)
})

test('confirmed script makes one same-origin GET with session cookies and its payload enters existing share importer', async () => {
  const { calls, messages } = await scriptResponse(new Response(JSON.stringify(responseBody), { headers: { 'Content-Type': 'application/json; charset=utf-8' } }))
  assert.equal(calls.length, 1)
  const [url, options] = calls[0]
  assert.equal(url, '/api/v0/share/content?share_id=probe_1')
  assert.equal(options.method, 'GET')
  assert.equal(options.credentials, 'same-origin')
  assert.equal(options.redirect, 'error')
  assert.deepEqual(Object.entries(options.headers), [['Accept', 'application/json']])
  const bridge = readShareBridge(messages[0], origin, page, 'attempt-1')
  assert.deepEqual(bridge, { status: 200, body: responseBody })
  let writes = 0
  const result = await importSharedConversation({ now: () => 1800000000000, fetchShare: async () => bridge, writeEntries: async () => { writes++ } }, page)
  assert.equal(result.ok, true)
  assert.equal(result.messageCount, 2)
  assert.equal(writes, 1)
})

test('guard rejects stale attempt, other source/page and malformed or oversized bridge messages', () => {
  assert.equal(readShareBridge(pack(), origin, page, 'new-attempt'), null)
  assert.equal(readShareBridge(pack(), 'https://evil.test', page, 'attempt-1'), null)
  assert.equal(readShareBridge(pack(), `${origin}/share/other`, page, 'attempt-1'), null)
  assert.equal(readShareBridge(pack({ page: `${origin}/share/other` }), origin, page, 'attempt-1'), null)
  assert.equal(readShareBridge('not json', origin, page, 'attempt-1'), null)
  assert.deepEqual(readShareBridge(pack({ text: '鲸'.repeat(SHARE_BROWSER_LIMIT / 2) }), page, page, 'attempt-1'), { status: 200, body: null })
})

test('navigation before/after consent prevents fetch/handoff; 429 and streamed oversize are not parsed', async () => {
  const limited = new Response('hidden html', { status: 429 })
  const before = await scriptResponse(limited, { href: `${page}/other` })
  assert.equal(before.calls.length, 0)
  const after = await scriptResponse(limited, { afterFetch: (location) => { location.href = `${page}/other` } })
  assert.deepEqual(after.messages, [])
  const blocked = await scriptResponse(limited)
  assert.deepEqual(readShareBridge(blocked.messages[0], origin, page, 'attempt-1'), { status: 429, body: null })
  const huge = await scriptResponse(new Response('x'.repeat(SHARE_BROWSER_LIMIT + 1), { headers: { 'Content-Type': 'application/json' } }))
  assert.deepEqual(readShareBridge(huge.messages[0], origin, page, 'attempt-1'), { status: 200, body: null })
})

test('shareCaptureScript caches SPA response so shareReadScript reuses it without duplicate fetch and accepts origin trailing slash', async () => {
  const messages = []
  const secondaryCalls = []
  const location = { href: page }
  const window = { ReactNativeWebView: { postMessage: (data) => messages.push(data) } }
  window.top = window
  const spaResponse = new Response(JSON.stringify(responseBody), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
  window.fetch = async (url) => {
    if (String(url).includes('share_id=other')) {
      return new Response(JSON.stringify(responseBody), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return spaResponse
  }
  const sandbox = { window, location, URL, Symbol, TextDecoder, AbortController, setTimeout, clearTimeout }
  const captureCode = shareCaptureScript(page).replace(/^void /, '').replace(/; true;$/, '')
  runInNewContext(captureCode, sandbox)
  // Cross-share response must not populate cache; matching share_id does.
  await window.fetch('/api/v0/share/content?share_id=other')
  await window.fetch('/api/v0/share/content?share_id=probe_1')
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Replace window.fetch to ensure shareReadScript uses captured payload instead of re-fetching.
  sandbox.fetch = async (...args) => {
    secondaryCalls.push(args)
    return new Response('', { status: 500 })
  }
  const readCode = shareReadScript(page, 'attempt-cap').replace(/^void /, '').replace(/; true;$/, '')
  await runInNewContext(readCode, sandbox)
  assert.equal(secondaryCalls.length, 0)
  assert.deepEqual(readShareBridge(messages[0], `${origin}/`, page, 'attempt-cap'), { status: 200, body: responseBody })
})
