import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation } from '../helpers/responses-test-bits.mjs'

installTsResolve()
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { createNativeNetworkPort } = await loadTsModule('apps/mobile/src/infrastructure/platform/native/netSseNative.ts')
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')
const { ResponsesGateway } = await loadTsModule('src/services/api/responses/index.ts')

const { createMarkdownCommitter } = await loadTsModule('apps/mobile/src/presentation/chat/markdownCommitter.ts')
const { createChatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')

function fixture() {
  const timers = new Map()
  const paints = []
  let now = 0
  const schedule = (fn, delay) => {
    const token = Symbol()
    timers.set(token, [now + delay, fn])
    return () => timers.delete(token)
  }
  const advance = (end) => {
    for (const [token, [deadline, fn]] of timers) {
      if (deadline > end) continue
      now = deadline
      timers.delete(token)
      fn()
    }
    now = end
  }
  return { paints, advance, commit: (text) => paints.push([now, text]), schedule }
}

test('continuously arriving text paints periodically before the final chunk', () => {
  const { paints, advance, commit, schedule } = fixture()
  const fixed = createMarkdownCommitter('', commit, schedule)
  const legacyPaints = []
  let cancelLegacy
  let text = ''
  const bus = createChatStreamBus()
  bus.subscribe((delta) => {
    text += delta
    fixed.update(text)
    // Former RichMessageBody effect cleared and restarted a 120ms timer each update.
    cancelLegacy?.()
    cancelLegacy = schedule(() => legacyPaints.push(text), 120)
  })
  const paragraph = '### 分段\n\n**模拟回复**\n\n'.repeat(25)
  for (let i = 0; i < 96; i++) {
    advance(i * 33)
    bus.emit(paragraph)
  }
  assert.equal(legacyPaints.length, 0)
  assert.equal(paints[0][0], 0)
  assert.equal(paints.length, 24)
  assert.ok(paints[0][1].length < text.length)
  advance(3300)
  assert.equal(paints.at(-1)[1], text)
  assert.deepEqual(legacyPaints, [text])
})

test('timed SSE is broadcast before the mock upstream closes', async () => {
  const { paints, advance, commit, schedule } = fixture()
  const render = createMarkdownCommitter('', commit, schedule)
  const bus = createChatStreamBus()
  let text = ''
  let seen
  bus.subscribe((delta) => {
    text += delta
    render.update(text)
    seen?.()
  })
  let source
  let opened
  const ready = new Promise((resolve) => { opened = resolve })
  const responseBody = new ReadableStream({ start(controller) { source = controller } })
  const network = createNativeNetworkPort({
    fetch: async () => {
      opened()
      return new Response(responseBody, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const gateway = new ResponsesGateway({
    baseUrl: 'https://example.invalid', stream: true,
    fetchImpl: createResponsesFetch({ network, readAuthorization: async () => undefined }),
  })
  const transport = createStatelessResponsesChatTransport({
    prepare: async () => ({ gateway, request: { model: 'test-model', input: [], store: false } }),
    streamBus: bus,
  })
  const stream = transport.stream({
    context: { history: [], question: { id: 'u1', role: 'user', content: 'test', createdAt: 1 } },
    switches: { model: null, thinking: false, search: false },
  }, cancellation())
  const drain = (async () => { for await (const _event of stream) { /* consume */ } })()
  await ready
  const frame = (data) => source.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`))
  frame({ type: 'response.created', response: { id: 'local-test' } })
  frame({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } })
  for (let i = 0; i < 8; i++) {
    advance(i * 33)
    const emitted = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE delta not broadcast while upstream open')), 500)
      seen = () => { clearTimeout(timer); resolve() }
    })
    frame({ type: 'response.output_text.delta', output_index: 0, delta: `part-${i}\n` })
    await emitted
  }
  assert.equal(paints.length, 2)
  assert.match(paints[0][1], /part-0/)
  assert.doesNotMatch(paints[0][1], /part-1/)
  assert.match(paints[1][1], /part-3/)
  assert.doesNotMatch(paints[1][1], /part-4/)
  const terminalText = `${text}terminal tail`
  frame({ type: 'response.completed', response: { id: 'local-test', usage: {}, output: [
    { type: 'message', content: [{ type: 'output_text', text: terminalText }] },
  ] } })
  source.close()
  await drain
  render.update(text, false)
  assert.equal(text, terminalText)
  assert.equal(paints.at(-1)[1], terminalText)
  assert.match(text, /part-7/)
})

test('short streaming reply leads with real text and settles pending snapshots immediately', () => {
  for (const finalText of ['abc', 'abc!']) {
    const { paints, advance, commit, schedule } = fixture()
    const render = createMarkdownCommitter('', commit, schedule)
    for (const [time, text] of [[30, 'a'], [65, 'ab'], [100, 'abc']]) {
      advance(time)
      render.update(text)
    }
    assert.deepEqual(paints, [[30, 'a']])
    advance(110)
    render.update(finalText, false)
    assert.deepEqual(paints, [[30, 'a'], [110, finalText]])
    advance(300)
    assert.equal(paints.length, 2)
  }
})

test('terminal settlement cancels a pending paint and ignores a late timer callback', () => {
  const paints = []
  let now = 0
  let staleCallback
  let cancelCount = 0
  const render = createMarkdownCommitter('', (text) => paints.push([now, text]), (callback) => {
    staleCallback = callback
    return () => { cancelCount += 1 }
  })

  render.update('visible prefix')
  assert.deepEqual(paints, [[0, 'visible prefix']])
  render.update('visible prefix + pending')
  const terminalText = 'visible prefix + pending terminal tail'
  // RichMessageBody renders this exact terminal prop directly, then settles its
  // committer without calling the state setter used by streaming paint commits.
  render.settle(terminalText)
  assert.equal(cancelCount, 1)
  assert.deepEqual(paints, [[0, 'visible prefix']])

  // Simulate a callback already queued when cancellation happened. The current
  // internal snapshot is terminal, so it cannot publish an older/pending value.
  staleCallback?.()
  assert.deepEqual(paints, [[0, 'visible prefix']])
  render.update(terminalText, false)
  now = 500
  staleCallback?.()
  assert.deepEqual(paints, [[0, 'visible prefix']])
})

test('does not invent output during an input gap or paint pending text after replacement/disposal', () => {
  const { paints, advance, commit, schedule } = fixture()
  const fixed = createMarkdownCommitter('', commit, schedule)
  advance(800)
  assert.deepEqual(paints, [])
  fixed.update('a')
  fixed.update('replacement')
  assert.deepEqual(paints, [[800, 'a'], [800, 'replacement']])
  fixed.update('replacement pending')
  fixed.dispose()
  advance(1100)
  assert.deepEqual(paints, [[800, 'a'], [800, 'replacement']])
})
