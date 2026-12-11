import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const roundResult = (replyId, text, status) => ({
  ok: true,
  replyId,
  text,
  status,
  errorMessage: null,
  session: {
    id: 's1',
    title: '会话',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'u1',
    messages: [userMessage('u1', '提问', null, replyId), reply(replyId, text, 'u1', status)],
  },
})

test('retry from a newly rendered failure waits for release and sends once', async (t) => {
  const send = Promise.withResolvers()
  const regenerate = Promise.withResolvers()
  const calls = []
  let nextId = 0
  const core = createChatScreenCore({
    sessionId: 's1',
    clock: { now: () => 10_000 },
    ids: { next: () => `optimistic-${++nextId}` },
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: () => send.promise,
      regenerate: (id) => { calls.push(id); return regenerate.promise },
    },
  })
  t.after(core.dispose)
  await core.boot()
  core.actions.draftChange('hi')
  core.actions.submit()
  const unsubscribe = core.subscribe(() => {
    const view = core.getSnapshot()
    if (view.messages.at(-1)?.status !== 'error') return
    unsubscribe()
    core.actions.retry('persisted')
    core.actions.retry('persisted')
    assert.deepEqual(calls, [])
    assert.notEqual(core.getSnapshot().error?.code, 'chat-round-settling')
  })
  send.resolve(roundResult('persisted', '', 'error'))
  await setImmediate()
  assert.deepEqual(calls, ['persisted'])
  assert.equal(core.getSnapshot().streaming, true)
  regenerate.resolve(roundResult('retried', '重试回答', 'done'))
  await setImmediate()
  assert.equal(core.getSnapshot().messages.at(-1).id, 'retried')
  assert.equal(core.getSnapshot().error, null)
})

for (const explicit of [true, false]) {
  test(`#296: stop blocks ${explicit ? 'explicit' : 'implicit'} retry until the round settles`, async (t) => {
    const send = Promise.withResolvers()
    const regenerateCalls = []
    let stopCalls = 0
    let nextId = 0
    const core = createChatScreenCore({
      sessionId: 's1',
      clock: { now: () => 10_000 },
      ids: { next: () => `optimistic-${++nextId}` },
      useCases: {
        load: async () => ({ ok: true, session: null }),
        send: () => send.promise,
        stop: async () => {
          stopCalls += 1
          return { ok: true, message: null }
        },
        regenerate: async (messageId) => {
          regenerateCalls.push(messageId)
          return roundResult('retried', '重试回答', 'done')
        },
      },
    })
    t.after(core.dispose)

    await core.boot()
    core.actions.draftChange('提问')
    core.actions.submit()
    core.actions.draftChange('未发送草稿')
    core.actions.stop()
    await setImmediate() // stop 已返回，但 send 对应的一轮仍未收尾。
    const stopped = core.getSnapshot()
    const optimisticReply = stopped.messages.at(-1)
    assert.equal(stopCalls, 1)
    assert.equal(optimisticReply.status, 'stopped')

    core.actions.retry(explicit ? optimisticReply.id : undefined)
    assert.deepEqual(regenerateCalls, [], '原轮未收尾时不可调用 regenerate')
    const blocked = core.getSnapshot()
    assert.deepEqual(blocked.messages, stopped.messages)
    assert.equal(blocked.composer.draft, '未发送草稿')
    assert.equal(blocked.error?.code, 'chat-round-settling')

    send.resolve(roundResult('persisted', '部分回答', 'stopped'))
    await setImmediate()
    assert.deepEqual(regenerateCalls, [], '收尾不应自动重试')
    assert.equal(core.getSnapshot().messages.at(-1).id, 'persisted')

    core.actions.retry(explicit ? 'persisted' : undefined)
    assert.deepEqual(regenerateCalls, ['persisted'], '重新点击必须使用落盘 ID，且只调用一次')
    await setImmediate()
    assert.equal(core.getSnapshot().messages.at(-1).id, 'retried')
    assert.equal(core.getSnapshot().messages.at(-1).status, 'done')
  })
}
