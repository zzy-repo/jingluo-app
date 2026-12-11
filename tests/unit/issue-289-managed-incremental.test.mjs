import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation } from '../helpers/responses-test-bits.mjs'

installTsResolve()
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { ResponsesGateway, ResponsesContinuationSdk } = await loadTsModule('src/services/api/responses/index.ts')

const item = (role, content) => ({ role, content })
const a = item('user', 'one')
const b = item('user', 'two')
const firstHistory = [a, item('assistant', 'answer-1')]
const key = { accountId: 'account-A', endpointId: 'official', sessionId: 'session', branchId: 'main' }

const fixture = () => {
  const calls = []
  let errorCode
  let current = true
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  const transport = createStatelessResponsesChatTransport({
    prepare: async ({ context }) => {
      const gateway = new ResponsesGateway({
        baseUrl: 'https://api.nekoai.com.cn', sdk, stream: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body)
          calls.push(body)
          if (body.previous_response_id && errorCode) return new Response(JSON.stringify({ error: { code: errorCode } }), { status: 404 })
          const n = calls.length
          const id = `response-${n}`
          return new Response([
            { type: 'response.created', response: { id } },
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
            { type: 'response.output_text.delta', output_index: 0, delta: `answer-${n}` },
            { type: 'response.output_text.done', output_index: 0 },
            { type: 'response.completed', response: { id, usage: {} } },
          ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''))
        },
      })
      const request = { model: 'test-model', input: context.input, store: false, ...(context.reasoning ? { reasoning: context.reasoning } : {}) }
      return { gateway, request, ...(context.managed ? { continuation: {
        gateway, isCurrent: async () => current, onCommitted: () => {},
        round: { key: context.key, full: { ...request, store: true }, delta: context.delta, lineage: 'continue', semantics: { model: request.model } },
      } } : {}) }
    },
  })
  const start = (input, delta, options = {}) => transport.stream({ switches: { thinking: false }, context: { input, delta, managed: true, key, ...options } }, cancellation())
  return { calls, start, invalidate: (code) => { errorCode = code }, switchAccount: () => { current = false } }
}
const drain = async (stream) => { for await (const _event of stream) { /* exercise production event stream */ } }
const done = (stream, persisted = true) => stream.settleTerminal({ persisted, status: 'done' })

test('build uses production managed policy and leaves BYOK outside the continuation path', async () => {
  const source = await readFile(new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url), 'utf8')
  assert.match(source, /supportsOfficialContinuation = isOfficial && endpoint\.model === payload\.model/)
  assert.match(source, /current\.apiKey !== endpoint\.apiKey/)
  assert.match(source, /if \(active === undefined[^\n]+return \{ gateway, request: payload, \.\.\.roundUsage \}/)
  const f = fixture()
  await drain(f.start([a], [a], { managed: false }))
  assert.equal(f.calls[0].store, false)
  assert.equal(f.calls[0].previous_response_id, undefined)
})

test('production settles a stale continuation without replay and sends a user-initiated retry in full', async () => {
  const f = fixture()
  const first = f.start([a], [a])
  await drain(first)
  assert.equal(f.calls[0].store, true)
  await done(first)
  const second = f.start([...firstHistory, b], [b])
  await drain(second)
  assert.equal(f.calls[1].previous_response_id, 'response-1')
  assert.deepEqual(f.calls[1].input, [b])
  await done(second)
  const c = item('user', 'three')
  const thirdInput = [...firstHistory, b, item('assistant', 'answer-2'), c]
  f.invalidate('previous_response_not_found')
  const stale = f.start(thirdInput, [c])
  await assert.rejects(drain(stale), { kind: 'interrupted', upstreamCode: 'previous_response_not_found' })
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].previous_response_id, 'response-2')
  await stale.settleTerminal({ persisted: true, status: 'error' })
  await drain(f.start(thirdInput, [c]))
  assert.equal(f.calls.length, 4)
  assert.equal(f.calls[3].previous_response_id, undefined)
  assert.deepEqual(f.calls[3].input, thirdInput)
})

test('reasoning wire settings changing force full rather than continuing an old response', async () => {
  const f = fixture()
  const first = f.start([a], [a], { reasoning: { effort: 'high', summary: 'auto' } })
  await drain(first)
  await done(first)
  const full = [...firstHistory, b]
  await drain(f.start(full, [b], { reasoning: { effort: 'none' } }))
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].previous_response_id, undefined)
  assert.deepEqual(f.calls[1].reasoning, { effort: 'none' })
  assert.deepEqual(f.calls[1].input, full)
})

test('failed persistence and lost account identity do not mint a continuation', async () => {
  for (const failure of ['disk', 'account']) {
    const f = fixture()
    const first = f.start([a], [a])
    await drain(first)
    if (failure === 'account') f.switchAccount()
    await done(first, failure !== 'disk')
    await drain(f.start([...firstHistory, b], [b]))
    assert.equal(f.calls[1].previous_response_id, undefined)
    assert.deepEqual(f.calls[1].input, [...firstHistory, b])
  }
})

test('account, endpoint, session and branch identities do not share response ids', async () => {
  for (const field of Object.keys(key)) {
    const f = fixture()
    const first = f.start([a], [a])
    await drain(first)
    await done(first)
    await drain(f.start([...firstHistory, b], [b], { key: { ...key, [field]: 'different' } }))
    assert.equal(f.calls[1].previous_response_id, undefined, field)
    assert.deepEqual(f.calls[1].input, [...firstHistory, b], field)
  }
})

test('unrelated 404 is not replayed as full', async () => {
  const f = fixture()
  const first = f.start([a], [a])
  await drain(first)
  await done(first)
  f.invalidate('unrelated_error')
  await assert.rejects(drain(f.start([...firstHistory, b], [b])), { kind: 'http', status: 404 })
  assert.equal(f.calls.length, 2)
})
