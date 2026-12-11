import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
installTsResolve()
const { safeResponsesRoundTiming } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundTiming.ts')
const id = '12345678-1234-1234-1234-123456789abc'
test('round timing uses a strict field, phase, number and UUID allowlist', () => {
  const safe = safeResponsesRoundTiming({ phase: 'headers', elapsedMs: 12, roundId: id, requestId: id,
    content: 'private', authorization: 'Bearer secret', url: 'https://secret/?key=secret', error: 'private', at: 999 })
  assert.deepEqual(safe, { flow: 'chat', stage: 'chat.request', event: 'headers', elapsedMs: 12, correlationId: id, requestId: id })
  assert.deepEqual(safeResponsesRoundTiming({ phase: 'outbound', elapsedMs: 0, roundId: 'secret', requestId: 'Bearer secret' }),
    { flow: 'chat', stage: 'chat.request', event: 'outbound', elapsedMs: 0 })
  for (const phase of ['content', 'secret', undefined]) assert.equal(safeResponsesRoundTiming({ phase, elapsedMs: 1 }), undefined)
  for (const elapsedMs of [-1, NaN, Infinity, '1']) assert.equal(safeResponsesRoundTiming({ phase: 'headers', elapsedMs }), undefined)
})
test('production transport diagnostics are connected to the safe mobile buffer entry', async () => {
  const source = await readFile(new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url), 'utf8')
  assert.match(source, /diagnostic: \(event, detail\) =>/)
  assert.match(source, /safeResponsesRoundTiming\(detail\)/)
  assert.match(source, /logBuffer.record\(\{ kind: 'chat_send', msg: 'Responses round timing', meta \}\)/)
})
