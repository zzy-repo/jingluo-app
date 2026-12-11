// [layer: unit | dependencies: none | no network]
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const adapters = 'apps/mobile/src/shell/adapters/'

test('shared Web/Android production assembly cannot select a legacy generation transport', () => {
  const assembly = read(`${adapters}productionAssembly.ts`)
  assert.match(assembly, /\bcreateProductionChatDeps\s*\(/)
  for (const obsolete of [/\bcreateMobileChatDeps\b/, /\bcreateMobileChatTransport\b/, /\bselectChatTransport\b/, /\bcreateExperimentResponsesGateway\b/]) {
    assert.doesNotMatch(assembly, obsolete)
  }
  const deps = read(`${adapters}chatDeps.ts`)
  const start = deps.indexOf('export const createProductionChatDeps')
  assert.notEqual(start, -1)
  const nextExport = deps.indexOf('\nexport ', start + 1)
  const factory = deps.slice(start, nextExport < 0 ? undefined : nextExport)
  assert.match(factory, /\bcreateStatelessResponsesChatTransport\s*\(/)
  assert.doesNotMatch(factory, /\b(?:selectChatTransport|createMobileChatTransport)\b/)
  const layout = read('apps/mobile/app/_layout.tsx')
  assert.doesNotMatch(layout, /\bsetResponsesSdkEnabled\b/)
})

test('removed mobile transports and experiment gates are not present in shell source', () => {
  for (const file of ['responsesToggle.ts', 'responsesExperiment.ts']) {
    assert.equal(existsSync(new URL(`../../${adapters}${file}`, import.meta.url)), false, file)
  }
  for (const file of ['chatDeps.ts', 'responsesTransport.ts']) {
    const source = read(`${adapters}${file}`)
    // commitPending belongs to the managed Responses continuation SDK, not a removed transport.
    // Its isolation and persistence contract is exercised by responses-continuation-e2e.test.mjs.
    assert.doesNotMatch(source, /\b(?:createMobileChatDeps|createMobileChatTransport|createResponsesChatTransport|selectChatTransport|isResponsesSdkEnabled)\b/)
    assert.doesNotMatch(source, /\/chat\/completions|["'`]\/v1\/messages/)
  }
})

test('production auto-title has no legacy generation path', () => {
  const title = read(`${adapters}autoTitleDeps.ts`)
  assert.doesNotMatch(title, /\/chat\/completions|["'`]\/v1\/messages|\bgetMessagesUrl\b/)
  assert.match(title, /\/responses/)
})
