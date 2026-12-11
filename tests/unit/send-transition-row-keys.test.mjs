import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const snapshot = (messages) => ({
  id: 'saved-session', title: 'Synthetic chat', createdAt: 1000, updatedAt: 2000,
  rootMessageId: 'saved-user-1', messages,
})

const firstTurn = [
  userMessage('saved-user-1', 'First', null, 'saved-reply-1'),
  reply('saved-reply-1', 'Answer 1', 'saved-user-1', 'done'),
]

const secondTurn = [
  userMessage('saved-user-2', 'Second', 'saved-reply-1', 'saved-reply-2'),
  reply('saved-reply-2', 'Answer 2', 'saved-user-2', 'done'),
]

const rowKeys = (view) => view.messages.map(({ id }) => view.messageRenderKeys?.get(id) ?? id)

test('completing two sends keeps message row keys while replacing action IDs', async (t) => {
  let nextId = 0
  let now = 1000
  let receiveDelta
  let pending = Promise.withResolvers()
  const actionIds = []
  const alternate = reply('alternate-reply', 'A different answer', 'saved-user-1')
  const alternateSession = snapshot([
    { ...firstTurn[0], selectedChildId: alternate.id }, firstTurn[1], alternate,
  ])
  const core = createChatScreenCore({
    sessionId: 'draft', clock: { now: () => now }, ids: { next: () => `optimistic-${++nextId}` },
    stream: { subscribe: (listener) => { receiveDelta = listener; return () => { receiveDelta = undefined } } },
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: () => pending.promise,
      switchVersion: async (id) => { actionIds.push(id); return { ok: true, session: alternateSession } },
      regenerate: async (id) => {
        actionIds.push(id)
        return { ok: true, replyId: alternate.id, status: 'done', errorMessage: null, session: alternateSession }
      },
    },
  })
  t.after(core.dispose)
  await core.boot()

  const observed = []
  const unsubscribe = core.subscribe(() => observed.push(core.getSnapshot()))
  t.after(unsubscribe)

  for (const [text, messages, replyId, visibleIds] of [
    ['First', firstTurn, 'saved-reply-1', ['saved-user-1', 'saved-reply-1']],
    ['Second', [firstTurn[0], { ...firstTurn[1], selectedChildId: 'saved-user-2' }, ...secondTurn], 'saved-reply-2',
      ['saved-user-1', 'saved-reply-1', 'saved-user-2', 'saved-reply-2']],
  ]) {
    core.actions.draftChange(text)
    observed.length = 0
    core.actions.submit()
    const sending = core.getSnapshot()
    assert.equal(sending.streaming, true)
    assert.equal(sending.empty, false)
    assert.equal(sending.composer.draft, '')
    assert.ok(observed.every((view) => view.empty === false))
    const keysBefore = rowKeys(sending)
    assert.equal(sending.streamingMessageId, sending.messages.at(-1).id)
    assert.equal(sending.messages.at(-1).text, '')

    now += 100
    receiveDelta({ kind: 'delta', text: 'Answer' })
    now += 100
    receiveDelta({ kind: 'delta', text: ' ' })
    const streaming = core.getSnapshot()
    assert.match(core.getLiveMessage()?.text ?? '', /^Answer/)
    assert.deepEqual(rowKeys(streaming), keysBefore)
    for (let index = 0; index < sending.messages.length - 1; index++) {
      assert.equal(streaming.messages[index], sending.messages[index])
    }

    pending.resolve({ ok: true, replyId, text: 'Answer', status: 'done', errorMessage: null, session: snapshot(messages) })
    await setImmediate()
    const settled = core.getSnapshot()
    assert.equal(settled.streaming, false)
    assert.deepEqual(settled.messages.map(({ id }) => id), visibleIds)
    assert.deepEqual(rowKeys(settled), keysBefore)
    assert.ok(observed.every((view) => view.empty === false))
    pending = Promise.withResolvers()
  }

  const beforeSwitch = core.getSnapshot()
  core.actions.switchVersion(alternate.id)
  await setImmediate()
  const afterSwitch = core.getSnapshot()
  assert.deepEqual(afterSwitch.messages.map(({ id }) => id), ['saved-user-1', alternate.id])
  assert.deepEqual(rowKeys(afterSwitch), [rowKeys(beforeSwitch)[0], alternate.id])

  core.actions.retry(afterSwitch.messages.at(-1).id)
  const retrying = core.getSnapshot()
  const retryKeys = rowKeys(retrying)
  assert.equal(retryKeys[0], rowKeys(afterSwitch)[0])
  assert.notEqual(retryKeys.at(-1), rowKeys(afterSwitch).at(-1))
  await setImmediate()
  assert.deepEqual(actionIds, [alternate.id, alternate.id])
  assert.deepEqual(rowKeys(core.getSnapshot()), retryKeys)
})
