import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createStatelessResponsesRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const { ResponsesGateway } = await loadTsModule('packages/responses-sdk/src/index.ts')
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { cancellation } = await import('../helpers/responses-test-bits.mjs')

const round = (thinking) => ({
  context: { history: [], question: { id: 'q', role: 'user', content: 'Question' } },
  switches: { model: 'gpt-5.4', thinking, search: false },
})
const direct = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' }
const builder = (endpoint) => createStatelessResponsesRoundRequest({ resolveEndpoint: async () => endpoint })
const { createChatRequestPreferences, effectiveThinking } = await loadTsModule('apps/mobile/src/shell/adapters/chatRequestPreferences.ts')

const memoryStore = (entries = []) => {
  const data = new Map(entries)
  return { read: async (key) => data.get(key) ?? null, write: async (key, value) => { data.set(key, value) } }
}

const initial = { thinking: true, search: false, customPrompt: '', model: null }

test('explicit thinking off uses none on the wire and survives restart', async () => {
  const store = memoryStore()
  const holder = createChatRequestPreferences(initial)
  await holder.bindReasoningStore(store)
  const reasoning = async (prefs) => (await builder(direct)(round(effectiveThinking(prefs.get())))).reasoning
  assert.deepEqual(await reasoning(holder), { effort: 'high', summary: 'auto' })
  holder.set({ thinking: false })
  assert.equal(holder.get().thinking, false)
  assert.deepEqual(await reasoning(holder), { effort: 'none' })
  await new Promise((resolve) => setImmediate(resolve))
  const restarted = createChatRequestPreferences(initial)
  await restarted.bindReasoningStore(store)
  assert.equal(restarted.get().thinking, false)
  assert.deepEqual(await reasoning(restarted), { effort: 'none' })
  restarted.set({ thinking: true })
  assert.deepEqual(await reasoning(restarted), { effort: 'high', summary: 'auto' })
})

test('legacy stored thinking/mode migrates cleanly and a late hydration cannot override a click', async () => {
  const holder = createChatRequestPreferences(initial)
  await holder.bindReasoningStore(memoryStore([['chat-demo:thinking', 'false']]))
  assert.equal(holder.get().thinking, false)
  holder.set({ thinking: true })
  assert.equal(holder.get().thinking, true)

  const fromLegacyMode = createChatRequestPreferences(initial)
  await fromLegacyMode.bindReasoningStore(memoryStore([['chat-demo:chat-mode', 'fast']]))
  assert.equal(fromLegacyMode.get().thinking, false)

  let resolveRead
  const hydration = holder.bindReasoningStore({
    read: () => new Promise((resolve) => { resolveRead = resolve }),
    write: async () => {},
  })
  while (!resolveRead) await new Promise((resolve) => setImmediate(resolve))
  holder.set({ thinking: false })
  resolveRead('{"thinking":true,"reasoning":"on"}')
  await hydration
  assert.equal(holder.get().thinking, false)
})

test('composer thinking is enabled by default and an explicit choice survives model changes and restart', async () => {
  const store = memoryStore()
  const holder = createChatRequestPreferences(initial)
  await holder.bindReasoningStore(store)
  assert.equal(effectiveThinking(holder.get()), true)
  const saved = new Promise((resolve) => {
    const write = store.write
    store.write = async (key, value) => { await write(key, value); resolve() }
  })
  holder.set({ reasoning: 'off' })
  holder.set({ model: 'another-model' })
  assert.equal(effectiveThinking(holder.get()), false)
  await saved
  const restarted = createChatRequestPreferences(initial)
  await restarted.bindReasoningStore(store)
  assert.equal(effectiveThinking(restarted.get()), false)
  restarted.set({ reasoning: 'on' })
  assert.equal(effectiveThinking(restarted.get()), true)
})

test('Responses toggle sends only documented reasoning settings for eligible direct endpoints', async () => {
  const build = builder(direct)
  assert.deepEqual((await build(round(true))).reasoning, { effort: 'high', summary: 'auto' })
  assert.deepEqual((await build(round(false))).reasoning, { effort: 'none' })
  const explicit = (mode, legacy) => ({ ...round(legacy), switches: { ...round(legacy).switches, reasoning: mode } })
  assert.deepEqual((await build(explicit('on', false))).reasoning, { effort: 'high', summary: 'auto' })
  assert.deepEqual((await build(explicit('off', true))).reasoning, { effort: 'none' })
  const request = await build(round(true))
  assert.equal(request.store, false)
  assert.equal(request.stream, true)
  assert.ok(!('include' in request))
  assert.ok(!('previous_response_id' in request))
  for (const endpoint of [
    { ...direct, baseUrl: 'https://api.nekoai.com.cn/v1' },
    { ...direct, baseUrl: 'https://api.nekoai.com.cn.example.invalid/v1', model: 'deepseek-v4.1-flash' },
    { ...direct, baseUrl: 'https://api.openai.com.example.invalid/v1' },
    { ...direct, baseUrl: 'https://api.openai.com/v2' },
    { ...direct, baseUrl: 'http://api.openai.com/v1' },
    { ...direct, protocol: 'anthropic' },
    { ...direct, model: 'gpt-4o' },
    { ...direct, model: 'gpt-5.4-pro' },
  ]) {
    for (const thinking of [true, false]) assert.ok(!('reasoning' in await builder(endpoint)(round(thinking))))
  }
})

test('managed gateway sends the exact enabled field or omits reasoning for auto and unsupported settings', async () => {
  const endpoint = {
    protocol: 'openai', baseUrl: 'https://gateway.example.invalid/v1', model: 'deepseek-v4.1-flash', managed: true,
    reasoningControl: { control: 'supported', supportsDisable: true, transports: ['http', 'sse'] },
  }
  const withMode = (reasoning) => ({ ...round(true), switches: { ...round(true).switches, reasoning } })
  assert.deepEqual((await builder(endpoint)(withMode('on'))).reasoning, { enabled: true })
  assert.deepEqual((await builder(endpoint)(withMode('off'))).reasoning, { enabled: false })
  assert.ok(!('reasoning' in await builder(endpoint)(withMode('auto'))))
  assert.ok(!('reasoning' in await builder(endpoint)(round(true))))
  for (const reasoningControl of [
    undefined,
    { control: 'supported', supportsDisable: false, transports: ['http', 'sse'] },
    { control: 'supported', supportsDisable: true, transports: ['http'] },
  ]) {
    assert.ok(!('reasoning' in await builder({ ...endpoint, reasoningControl })(withMode('off'))))
  }
})

const frame = (type, fields = {}) => `data: ${JSON.stringify({ type, ...fields })}\n\n`
const part = (type, fields, summary_index = 0) => frame(`response.reasoning_summary_${type}`, { output_index: 0, summary_index, ...fields })
const gatewayOf = (sse) => new ResponsesGateway({
  baseUrl: 'https://unused.invalid',
  fetchImpl: async () => ({
    ok: true, status: 200,
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close() } }),
  }),
})

test('provider summary parts stream once, while ordinary text, usage and terminal events stay separate', async () => {
  const events = []
  const gateway = gatewayOf([
    frame('response.output_item.added', { output_index: 0, item: { type: 'reasoning', encrypted_content: 'opaque' } }),
    frame('response.reasoning_text.delta', { delta: 'internal' }),
    part('part.added', { part: { type: 'summary_text', text: '' } }),
    part('text.delta', { delta: 'Summary' }),
    part('text.delta', { delta: ' one' }),
    part('text.done', { text: 'Summary one' }),
    part('part.done', { part: { type: 'summary_text', text: 'Summary one' } }),
    part('part.done', { part: { type: 'summary_text', text: 'Summary two' } }, 1),
    frame('response.output_item.done', { output_index: 0, item: {
      type: 'reasoning', encrypted_content: 'opaque', content: [{ type: 'reasoning_text', text: 'internal' }],
      summary: [
        { type: 'summary_text', text: 'Summary one' }, { type: 'summary_text', text: 'Summary two' },
        { type: 'summary_text', text: 'Summary three' }, { type: 'reasoning_text', text: 'internal' },
      ],
    } }),
    frame('response.output_item.added', { output_index: 1, item: { type: 'message' } }),
    frame('response.output_text.delta', { output_index: 1, delta: 'Answer' }),
    frame('response.output_text.done', { output_index: 1, text: 'Answer' }),
    frame('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 4 } } }),
  ].join(''))
  const result = await gateway.sendStatelessRound(await builder(direct)(round(true)), { onEvent: (e) => events.push(e) })
  assert.equal(result.status, 'done')
  assert.equal(result.text, 'Answer')
  const starts = events.filter((e) => e.type === 'content_block_start' && e.content_block?.type === 'thinking')
  assert.ok(starts.length > 0)
  assert.ok(starts.every((e) => e.content_block.signature === ''))
  const thinking = events.filter((e) => e.delta?.type === 'thinking_delta')
  assert.deepEqual(thinking.map((e) => e.delta.thinking), ['Summary', ' one', 'Summary two', 'Summary three'])
  assert.equal(thinking[0].index, thinking[1].index)
  assert.notEqual(thinking[0].index, thinking[2].index)
  const answer = events.find((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta')
  assert.ok(answer)
  assert.deepEqual(events.filter((e) => e.type === 'content_block_stop').map((e) => e.index), [thinking[0].index, thinking[2].index, thinking[3].index, answer.index])
  assert.deepEqual(events.slice(-2).map((e) => e.type), ['message_delta', 'message_stop'])
  assert.equal(events.at(-2).usage.output_tokens, 4)
  assert.doesNotMatch(JSON.stringify(events), /internal|opaque/)
})

test('a summary completion alone is not a successful response terminal', async () => {
  const result = await gatewayOf(part('text.done', { text: 'Visible' }))
    .sendStatelessRound(await builder(direct)(round(true)))
  assert.notEqual(result.status, 'done')
})

test('the round toggle hides unsolicited thinking when upstream control is unavailable', async () => {
  const endpoint = { ...direct, managed: true }
  for (const reasoning of ['on', 'off']) {
    const chat = { ...round(reasoning === 'on'), switches: { ...round(reasoning === 'on').switches, reasoning } }
    const request = await builder(endpoint)(chat)
    assert.equal(request.reasoning, undefined)
    const gateway = gatewayOf([
      part('text.delta', { delta: 'Summary' }),
      part('text.done', { text: 'Summary' }),
      frame('response.output_text.delta', { output_index: 1, delta: 'Answer' }),
      frame('response.completed', { response: {} }),
    ].join(''))
    const transport = createStatelessResponsesChatTransport({ prepare: async () => ({ gateway, request }) })
    const events = []
    for await (const event of transport.stream(chat, cancellation())) events.push(event)
    assert.equal(events.some((event) => event.delta?.type === 'thinking_delta'), reasoning === 'on')
    assert.equal(events.some((event) => event.content_block?.type === 'thinking'), reasoning === 'on')
    assert.ok(events.some((event) => event.delta?.text === 'Answer'))
    assert.equal(events.at(-1)?.type, 'message_stop')
  }
})

test('HTTP and SSE reasoning errors arrive as safe structured reply errors', async () => {
  for (const code of ['unsupported_reasoning_control', 'invalid_reasoning_control']) {
    const providerError = { code, message: 'provider-private detail' }
    for (const gateway of [
      new ResponsesGateway({
        baseUrl: 'https://unused.invalid',
        fetchImpl: async () => new Response(JSON.stringify({ error: providerError }), { status: 400 }),
      }),
      gatewayOf(frame('error', providerError)),
      gatewayOf(frame('response.failed', { response: { error: providerError } })),
    ]) {
      const request = await builder(direct)(round(true))
      const transport = createStatelessResponsesChatTransport({ prepare: async () => ({ gateway, request }) })
      await assert.rejects(async () => {
        for await (const event of transport.stream(round(true), cancellation())) void event
      }, (error) => {
        assert.equal(error.upstreamCode, code)
        assert.match(error.message, code === 'unsupported_reasoning_control' ? /切换模型后重试/ : /设置无效/)
        assert.doesNotMatch(JSON.stringify(error), /provider-private/)
        return true
      })
    }
  }
})
