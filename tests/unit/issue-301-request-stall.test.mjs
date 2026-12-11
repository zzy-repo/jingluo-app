import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installChatEnv, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation } from '../helpers/responses-test-bits.mjs'

installChatEnv()
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')
const { ResponsesGateway, ResponsesContinuationSdk } = await loadTsModule('src/services/api/responses/index.ts')

const deferred = () => Promise.withResolvers()
const never = () => new Promise(() => {})
const flush = () => new Promise((resolve) => setImmediate(resolve))
const drain = async (stream, events = []) => { for await (const event of stream) events.push(event) }
const request = { model: 'test', input: [{ role: 'user', content: 'test' }] }
const chatRequest = {
  context: { history: [], question: { id: 'u1', role: 'user', content: 'test', createdAt: 1 } },
  switches: { model: null, thinking: false, search: false },
}
const bytes = (frames) => new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''))
const partial = [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
]
const timeout = (error) => error?.kind === 'timeout'

test('prepare timeout and cancellation fence off late outbound requests', { timeout: 1000 }, async () => {
  for (const stop of [false, true]) {
    const ready = deferred()
    let sent = 0
    const cancel = cancellation()
    const transport = createStatelessResponsesChatTransport({ prepare: () => ready.promise, prepareTimeoutMs: 25 })
    const done = drain(transport.stream(chatRequest, cancel))
    if (stop) {
      cancel.fire()
      await done
    } else {
      await assert.rejects(done, timeout)
    }
    ready.resolve({ request, gateway: { sendStatelessRound: async () => { sent++ } } })
    await flush()
    assert.equal(sent, 0)
  }
})

test('credential timeout or cancellation prevents outbox after late key', { timeout: 1000 }, async () => {
  for (const stop of [false, true]) {
    const key = deferred()
    const entered = deferred()
    let sent = 0
    const gateway = new ResponsesGateway({ baseUrl: 'https://example.invalid', timeoutMs: 25,
      fetchImpl: createResponsesFetch({ readAuthorization: () => { entered.resolve(); return key.promise },
        network: { fetchStream: async () => { sent++; return never() } } }) })
    const transport = createStatelessResponsesChatTransport({ prepare: async () => ({ gateway, request }) })
    const cancel = cancellation()
    const done = drain(transport.stream(chatRequest, cancel))
    if (stop) {
      await entered.promise
      cancel.fire()
      await done
    } else await assert.rejects(done, timeout)
    key.resolve('test')
    await flush()
    assert.equal(sent, 0)
  }
})

test('ignored abort while waiting for headers or body ends without retries, retaining received deltas', { timeout: 1000 }, async () => {
  for (const phase of ['headers', 'first', 'idle', 'http-error-body']) {
    let requests = 0
    const gateway = new ResponsesGateway({ baseUrl: 'https://example.invalid', timeoutMs: 25,
      fetchImpl: async () => {
        requests++
        if (phase === 'headers') return never()
        if (phase === 'http-error-body') return { ok: false, status: 404, text: never, body: null }
        let sent = false
        return { ok: true, status: 200, body: { getReader: () => ({ cancel: never, read: () => {
          if (phase === 'idle' && !sent) { sent = true; return Promise.resolve({ done: false, value: bytes(partial) }) }
          return never()
        } }) } }
      } })
    const transport = createStatelessResponsesChatTransport({ prepare: async () => ({ gateway, request }) })
    const events = []
    await assert.rejects(drain(transport.stream(chatRequest, cancellation()), events), timeout)
    assert.equal(requests, 1)
    assert.deepEqual(events.filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text), phase === 'idle' ? ['partial'] : [])
  }
})

test('cancellation preserves accepted reply and discards a late abort-ignoring body', { timeout: 1000 }, async () => {
  const nextRead = deferred()
  const waiting = deferred()
  const cancel = cancellation()
  let reads = 0
  let calls = 0
  const gateway = new ResponsesGateway({ baseUrl: 'https://example.invalid', fetchImpl: async () => {
    calls++
    return { ok: true, status: 200, body: { getReader: () => ({ cancel: never, read: () => {
      if (++reads === 1) return Promise.resolve({ done: false, value: bytes(partial) })
      waiting.resolve()
      return nextRead.promise
    } }) } }
  } })
  const transport = createStatelessResponsesChatTransport({ prepare: async () => ({ gateway, request }) })
  const events = []
  const done = drain(transport.stream(chatRequest, cancel), events)
  await waiting.promise
  cancel.fire()
  await done
  nextRead.resolve({ done: false, value: bytes([{ type: 'response.output_text.delta', output_index: 0, delta: 'late' }]) })
  await flush()
  assert.equal(calls, 1)
  assert.equal(reads, 2)
  assert.deepEqual(events.filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text), ['partial'])
})

test('late credential verification cannot advance continuation after bounded settlement or cancellation', { timeout: 1000 }, async () => {
  for (const stop of [false, true]) {
    const check = deferred()
    const entered = deferred()
    const sdk = new ResponsesContinuationSdk({ enabled: true })
    const calls = []
    let committed = 0
    const gateway = new ResponsesGateway({ baseUrl: 'https://example.invalid', sdk, stream: true,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        return new Response(bytes([...partial, { type: 'response.completed', response: { id: 'r1' } }]))
      } })
    const key = { accountId: 'account', endpointId: 'source', sessionId: 'session', branchId: 'branch' }
    const transport = createStatelessResponsesChatTransport({ settlementTimeoutMs: 25, prepare: async ({ context }) => ({ gateway, request, continuation: {
      gateway, isCurrent: () => { entered.resolve(); return check.promise }, onCommitted: () => { committed++ },
      round: { key, full: { ...request, input: context.input, store: true }, delta: context.delta, semantics: { model: request.model }, lineage: 'continue' },
    } }) })
    const cancel = cancellation()
    const first = transport.stream({
      ...chatRequest,
      context: { ...chatRequest.context, input: request.input, delta: request.input },
    }, cancel)
    await drain(first)
    const settled = first.settleTerminal({ persisted: true, status: 'done' })
    if (stop) { await entered.promise; cancel.fire() }
    await settled
    check.resolve(true)
    await flush()
    const next = { role: 'user', content: 'again' }
    const second = transport.stream({
      ...chatRequest,
      context: {
        ...chatRequest.context,
        input: [...request.input, { role: 'assistant', content: 'partial' }, next],
        delta: [next],
      },
    }, cancellation())
    await drain(second)
    await second.settleTerminal({ persisted: false, status: 'error' })
    assert.equal(committed, 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].previous_response_id, undefined)
  }
})


test('installation entry uses the fenced transport; lock covers authoritative save and is released after bounded settlement', { timeout: 2000 }, async () => {
  const { readFile } = await import('node:fs/promises')
  const [assembly, deps] = await Promise.all(['productionAssembly', 'chatDeps'].map((name) =>
    readFile(new URL(`../../apps/mobile/src/shell/adapters/${name}.ts`, import.meta.url), 'utf8')))
  assert.match(assembly, /prepare: async \(request, signal\)/)
  assert.match(assembly, /createProductionChatDeps\(/)
  assert.match(deps, /createStatelessResponsesChatTransport\(input.responses\(readSessionId\)\)/)
  const chat = await loadTsModule('src/features/chat/index.ts')
  const { createChatCancellation, createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
  const saving = deferred()
  const saved = deferred()
  const verifying = deferred()
  const waiting = deferred()
  const sdk = new ResponsesContinuationSdk({ enabled: true })
  let sent = 0
  let persisted = 0
  let sequence = 0
  let committed = 0
  const gateway = new ResponsesGateway({ baseUrl: 'https://example.invalid', sdk, stream: true, fetchImpl: async () => {
    sent++
    return new Response(bytes([...partial, { type: 'response.completed', response: { id: 'r1' } }]))
  } })
  let session = { id: 'session', title: 'test', createdAt: 1, updatedAt: 1, rootMessageId: 'u0', messages: [
    { id: 'u0', role: 'user', content: 'old question', createdAt: 1, selectedChildId: 'a0' },
    { id: 'a0', parentId: 'u0', role: 'assistant', blocks: [{ type: 'text', text: 'old answer' }], status: 'done', createdAt: 1 },
  ] }
  const ports = {
    store: { loadSession: async () => session, saveSession: async (next) => {
      if (++persisted === 2) { saving.resolve(); await saved.promise }
      session = next
    } },
    registry: createChatRoundRegistry(), newCancellation: createChatCancellation,
    plan: { clock: { now: () => 100 }, ids: { next: () => `n-${++sequence}` }, settings: { read: () => ({ thinking: false, search: false }) }, model: { current: () => 'test' } },
    transport: createStatelessResponsesChatTransport({ settlementTimeoutMs: 35, prepare: async () => ({ gateway, request, continuation: {
      gateway, isCurrent: () => { verifying.resolve(); return waiting.promise }, onCommitted: () => { committed++ },
      round: { key: { accountId: 'a', endpointId: 'e', sessionId: 'session', branchId: `b-${sent}` }, full: { ...request, store: true }, delta: [], semantics: { model: 'test' }, lineage: 'continue' },
    } }) }),
  }
  const send = () => chat.sendRound(ports, { session, text: 'reply', files: [] })
  const first = send()
  await saving.promise
  assert.equal((await send()).error?.code, 'chat-round-busy')
  assert.equal(sent, 1)
  saved.resolve()
  await verifying.promise
  assert.equal(session.messages.at(-1).blocks[0].text, 'partial')
  assert.equal((await first).value.status, 'done')
  assert.equal((await send()).value.status, 'done')
  assert.equal(sent, 2)
  waiting.resolve(true)
  await flush()
  assert.equal(committed, 0)
})
