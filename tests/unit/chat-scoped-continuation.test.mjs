import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { createChatStreamBus } = await loadTsModule('apps/mobile/src/shell/adapters/chatStreamBus.ts')

async function openContinuation(t) {
  const bus = createChatStreamBus()
  const pending = Promise.withResolvers()
  const session = {
    id: 'session', title: '会话', createdAt: 1000, updatedAt: 1100, rootMessageId: 'question',
    messages: [userMessage('question', '提问', null, 'answer'), reply('answer', '前缀', 'question', 'stopped')],
  }
  let tick
  let roundId
  let now = 1000
  const core = createChatScreenCore({
    sessionId: session.id,
    clock: { now: () => now },
    ids: { next: () => 'continue-unique-id' },
    stream: {
      subscribe: (listener, activeRoundId, sessionId) =>
        bus.subscribe((text, kind) => listener({ text, kind }), activeRoundId, sessionId),
    },
    schedule: (_intervalMs, callback) => {
      tick = callback
      return () => { tick = undefined }
    },
    useCases: {
      load: async () => ({ ok: true, session }),
      continueGeneration: (messageId, streamRoundId) => {
        assert.equal(messageId, 'answer')
        roundId = streamRoundId
        return pending.promise
      },
    },
    log: () => {},
  })
  t.after(core.dispose)
  await core.boot()
  core.actions.continueGeneration('answer')
  return {
    core, bus, pending, session, roundId,
    flush() { now += 60; tick?.() },
  }
}

test('continuation streams onto its existing reply and ignores unscoped or foreign deltas', async (t) => {
  const { core, bus, pending, session, roundId, flush } = await openContinuation(t)
  assert.equal(roundId, 'continue-unique-id')
  assert.equal(core.getSnapshot().streamingMessageId, 'answer')
  bus.emit('未标识')
  bus.emit('旧一轮', 'delta', { roundId: 'old-round', sessionId: session.id })
  bus.emit('其他会话', 'delta', { roundId, sessionId: 'other-session' })
  bus.emit('其他会话思考', 'reasoning', { roundId, sessionId: 'other-session' })
  bus.emit('新内容', 'delta', { roundId, sessionId: session.id })
  flush()
  assert.equal(core.getLiveMessage()?.text, '前缀新内容')
  assert.equal(core.getSnapshot().liveReasoning, undefined)

  pending.resolve({
    ok: true, replyId: 'answer', status: 'done', text: '前缀新内容', errorMessage: null,
    session: { ...session, messages: [session.messages[0], reply('answer', '前缀新内容', 'question')] },
  })
  await setImmediate()
  bus.emit('晚到', 'delta', { roundId, sessionId: session.id })
  assert.equal(core.getSnapshot().messages.at(-1).text, '前缀新内容')
  assert.equal(core.getSnapshot().streaming, false)
})

test('a rejected continuation restores the original reply and its terminal status', async (t) => {
  const { core, bus, pending, session, roundId, flush } = await openContinuation(t)
  bus.emit('临时增量', 'delta', { roundId, sessionId: session.id })
  flush()
  assert.equal(core.getLiveMessage()?.text, '前缀临时增量')
  pending.resolve({ ok: false, code: 'chat-round-busy', retryable: true, message: '上一轮正在收尾' })
  await setImmediate()
  assert.equal(core.getSnapshot().messages.at(-1).text, '前缀')
  assert.equal(core.getSnapshot().messages.at(-1).status, 'stopped')
})
