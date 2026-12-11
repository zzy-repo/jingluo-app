import assert from 'node:assert/strict'
import test from 'node:test'
import { installChatEnv, loadTsModule } from '../helpers/dom-env.mjs'
installChatEnv()
const { createRoundCancellation, withinRoundStage } = await loadTsModule('src/features/chat/application/roundLifecycle.ts')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
test('attachment and subsequent stage share one absolute deadline', async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const cancel = createRoundCancellation(1045)
  try {
    await withinRoundStage('attachment', async () => { now = 1025 }, cancel)
    await assert.rejects(withinRoundStage('later', async () => { now = 1046 }, cancel), e => !e.stopped)
    assert.equal(cancel.expired, true)
  } finally { cancel.dispose() }
})
test('user cancellation invalidates late guards without becoming deadline expiry', async () => {
  const cancel = createRoundCancellation(Date.now() + 1000)
  let guard
  const work = withinRoundStage('write', async canWrite => { guard = canWrite; await pause(30) }, cancel)
  await pause(2)
  cancel.abort()
  await assert.rejects(work, e => e.stopped === true)
  assert.equal(guard(), false)
  assert.equal(cancel.expired, false)
  cancel.dispose()
})
test('tightening cannot extend original budget and disposal clears listeners', async () => {
  const cancel = createRoundCancellation()
  const original = cancel.deadlineAt
  cancel.tighten(100)
  const tightened = cancel.deadlineAt
  assert.ok(tightened < original)
  await pause(10)
  cancel.tighten(1000)
  assert.equal(cancel.deadlineAt, tightened)
  let called = 0
  cancel.onCancel(() => called++)
  cancel.dispose()
  await pause(110)
  assert.equal(called, 0)
})
test('bounded cleanup cannot revive ordinary guards or keep late cleanup writes live', async () => {
  const cancel = createRoundCancellation(Date.now() + 10)
  let ordinary, cleanup
  await assert.rejects(withinRoundStage('ordinary', async guard => { ordinary = guard; await pause(30) }, cancel))
  await assert.rejects(withinRoundStage('cleanup', async guard => { cleanup = guard; await pause(30) }, undefined, 10))
  assert.equal(ordinary(), false)
  assert.equal(cleanup(), false)
  cancel.dispose()
})

const { sendRound } = await loadTsModule('src/features/chat/application/send.ts')
const makePorts = stream => {
  let seq = 0
  const writes = []
  const registry = { begin: () => true, end: () => {}, abort: () => false }
  return { writes, ports: { registry, store: { saveSession: async (session, guard) => { if (!guard || guard()) writes.push(session) } },
    transport: { stream }, newCancellation: () => ({ cancelled: false, onCancel: () => () => {} }),
    plan: { clock: { now: Date.now }, ids: { next: () => String(++seq) }, settings: { read: () => ({ thinking: false, search: false }) }, model: { current: () => 'm' } }, canContinue: () => true } }
}
test('deadline retains partial text and stores timeout terminal without another request', async () => {
  let requests = 0
  const { ports, writes } = makePorts(() => { requests++; return { async *[Symbol.asyncIterator]() {
    yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }
    await new Promise(() => {})
  } } })
  const cancel = createRoundCancellation(Date.now() + 25)
  try {
    const result = await sendRound(ports, { session: null, text: 'question', files: [], cancellation: cancel })
    assert.equal(result.ok, true)
    assert.equal(result.value.status, 'error')
    assert.equal(result.value.reply.error.kind, 'timeout')
    assert.match(JSON.stringify(result.value.reply), /partial/)
    assert.equal(writes.length, 2)
    assert.equal(requests, 1)
  } finally { cancel.dispose() }
})

test('replacement round revokes old terminal write and old registry release', async () => {
  let endCalls = 0, entered
  const started = new Promise(resolve => { entered = resolve })
  const release = []
  const { ports, writes } = makePorts(() => ({ async *[Symbol.asyncIterator]() { entered(); await new Promise(resolve => release.push(resolve)) } }))
  ports.registry.end = () => endCalls++
  const session = { id: 'shared', title: 't', createdAt: 1, updatedAt: 1, messages: [] }
  const oldCancel = createRoundCancellation(Date.now() + 500)
  const newerCancel = createRoundCancellation(Date.now() + 500)
  try {
    const old = sendRound(ports, { session, text: 'old', files: [], cancellation: oldCancel })
    await started
    const newer = sendRound(ports, { session, text: 'new', files: [], cancellation: newerCancel })
    await pause(2)
    oldCancel.abort()
    await old
    assert.equal(endCalls, 0)
    assert.equal(writes.length, 2)
    newerCancel.abort()
    await newer
    assert.equal(endCalls, 1)
    assert.equal(writes.length, 3)
  } finally { oldCancel.dispose(); newerCancel.dispose(); release.forEach(resolve => resolve()) }
})
