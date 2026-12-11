// [layer: unit | dependencies: in-process Responses gateway, no network]
// Mobile sends local history in full. The old Delta Sync tracker remains covered
// in v1-context-sync-tracker and v1-context-sync-transport independently.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatCancellation } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { createStatelessResponsesRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { ResponsesGateway } = await loadTsModule('packages/responses-sdk/src/index.ts')

const frame = (type, fields) => `data: ${JSON.stringify({ type, ...fields })}\n\n`
const user = (id, content) => ({ id, role: 'user', content })
const assistant = (id, text) => ({
  id, role: 'assistant', status: 'done', blocks: [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text }],
})
const request = (history = [], context = {}) => ({
  context: { history, question: user('current', 'next question'), ...context },
  switches: { model: 'model', search: false, thinking: false },
})
const drain = async (iterable) => { for await (const _ of iterable) void _ }

const fixture = (baseUrl, { finish = true } = {}) => {
  const calls = []
  const gateway = new ResponsesGateway({
    baseUrl,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init })
      return { ok: true, status: 200, body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            frame('response.output_text.delta', { delta: finish ? 'reply' : 'partial' }) +
            (finish ? frame('response.completed', { response: { id: 'never-reuse-this' } }) : ''),
          ))
          controller.close()
        },
      }) }
    },
  })
  const build = createStatelessResponsesRoundRequest({ baseSystemPrompt: 'fixed instructions' })
  const transport = createStatelessResponsesChatTransport({ prepare: async (round) => ({ gateway, request: await build(round) }) })
  return { calls, stream: (round, cancel = createChatCancellation()) => transport.stream(round, cancel) }
}

for (const base of ['https://official.invalid/v1', 'https://custom.invalid']) {
  test(`mobile resends complete local history without any cursor for ${base}`, async () => {
    const { calls, stream } = fixture(base)
    const firstQuestion = user('first', 'first question')
    const first = stream(request([], { sessionId: 'session-a', question: firstQuestion }))
    await drain(first)
    await first.settleTerminal?.({ persisted: true, status: 'done' })
    const history = [firstQuestion, assistant('answer', 'reply')]
    await drain(stream(request(history, { sessionId: 'session-a' })))
    await drain(stream(request(history, { sessionId: 'session-b' })))
    await drain(stream(request([user('first', 'edited question')], { sessionId: 'session-a' })))
    assert.equal(calls.length, 4)
    for (const call of calls) {
      assert.match(call.url, /\/v1\/responses$/)
      assert.doesNotMatch(JSON.stringify([...new Headers(call.headers)]), /x-context-|x-session-id/i)
      const payload = JSON.parse(call.body)
      assert.equal(payload.store, false)
      assert.equal(payload.instructions, 'fixed instructions')
      assert.ok(!('previous_response_id' in payload))
      assert.ok(!('messages' in payload))
    }
    assert.equal(calls[1].body, calls[2].body, 'same history, byte-stable despite distinct local session IDs')
    assert.deepEqual(JSON.parse(calls[0].body).input, [{ role: 'user', content: 'first question' }])
    assert.deepEqual(JSON.parse(calls[1].body).input, [
      { role: 'user', content: 'first question' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'next question' },
    ])
    assert.deepEqual(JSON.parse(calls[3].body).input, [
      { role: 'user', content: 'edited question' }, { role: 'user', content: 'next question' },
    ])
  })
}

test('early cancellation sends nothing; an interrupted round leaves no server reference to reuse', async () => {
  const { calls, stream } = fixture('https://official.invalid', { finish: false })
  const cancel = createChatCancellation()
  cancel.cancel()
  await drain(stream(request(), cancel))
  assert.deepEqual(calls, [])
  const firstQuestion = user('first', 'first question')
  const round = stream(request([], { sessionId: 'session-a', question: firstQuestion }))
  await assert.rejects(drain(round), { kind: 'interrupted' })
  await round.settleTerminal?.({ persisted: true, status: 'error' })
  const history = [firstQuestion, assistant('answer', 'partial')]
  await assert.rejects(drain(stream(request(history, { sessionId: 'session-a' }))), { kind: 'interrupted' })
  assert.equal(calls.length, 2)
  const [first, second] = calls.map(({ body }) => JSON.parse(body))
  for (const payload of [first, second]) {
    assert.equal(payload.store, false)
    assert.ok(!('previous_response_id' in payload))
  }
  assert.deepEqual(first.input, [{ role: 'user', content: 'first question' }])
  assert.deepEqual(second.input, [
    { role: 'user', content: 'first question' },
    { role: 'assistant', content: 'partial' },
    { role: 'user', content: 'next question' },
  ])
})
