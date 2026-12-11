import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { isBuiltinResponsesContinuationRoute: matches } = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const builtin = { id: 'builtin', managed: true }
const upstream = 'https://api.nekoai.com.cn'
const proxy = { origin: 'http://127.0.0.1:8087', upstream }

test('official direct and explicitly bound Web routes can continue', () => {
  assert.equal(matches(builtin, new URL(`${upstream}/v1`)), true)
  assert.equal(matches({ managed: true }, new URL(upstream)), true)
  assert.equal(matches(builtin, new URL(`${proxy.origin}/v1`), proxy), true)
})

test('unbound, third-party and malformed routes stay stateless', () => {
  assert.equal(matches(builtin, new URL(proxy.origin)), false)
  assert.equal(matches({ id: 'thirdparty', managed: false }, new URL(proxy.origin), proxy), false)
  assert.equal(matches({ id: 'thirdparty', managed: true }, new URL(upstream), proxy), false)
  for (const path of ['/v2', '/v1?tenant=other', '/v1#alternate']) {
    assert.equal(matches(builtin, new URL(proxy.origin + path), proxy), false)
  }
  assert.equal(matches(builtin, new URL('https://another.example/v1'), proxy), false)
  assert.equal(matches(builtin, new URL(proxy.origin), { ...proxy, upstream: 'https://api.nekoai.com.cn.example/v1' }), false)
  const insecure = 'http://another.example'
  assert.equal(matches(builtin, new URL(insecure), { origin: insecure, upstream }), false)
})

test('the Web host declares proxy trust by build-time origin and excludes labs', () => {
  const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
  assert.match(layout, /lab === undefined && typeof process\.env\.EXPO_PUBLIC_BUILTIN_RESPONSES_PROXY_ORIGIN/)
  assert.match(layout, /EXPO_PUBLIC_BUILTIN_RESPONSES_PROXY_ORIGIN === resolveConsumeBaseUrl\(\)/)
  assert.match(layout, /builtinResponsesProxy: \{ origin: resolveConsumeBaseUrl\(\), upstream: endpointsConfig\.consume\.baseUrl \}/)
})
