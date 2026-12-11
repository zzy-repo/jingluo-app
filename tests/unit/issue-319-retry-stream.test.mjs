import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const originalSession = {
  id: 'session',
  title: '会话',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'question',
  messages: [
    userMessage('question', '第一条提问', null, 'old'),
    { ...reply('old', '旧回答', 'question'), selectedChildId: 'follow-up' },
    userMessage('follow-up', '后续提问', 'old', 'follow-up-reply'),
    reply('follow-up-reply', '后续回答', 'follow-up'),
  ],
}

const result = (status, text, session = originalSession) => ({
  ok: true,
  replyId: 'new',
  status,
  text,
  errorMessage: null,
  session: {
    ...session,
    messages: [
      userMessage('question', '第一条提问', null, 'new'),
      ...session.messages.slice(1),
      reply('new', text, 'question', status, 2_100),
    ],
  },
})

async function openChat(t, session = originalSession) {
  const regenerate = Promise.withResolvers()
  const targets = []
  let stops = 0
  let now = 1_000
  let id = 0
  let streamListener
  let flush
  const core = createChatScreenCore({
    sessionId: originalSession.id,
    clock: { now: () => now },
    ids: { next: () => `local-${++id}` },
    stream: {
      subscribe(listener) {
        streamListener = listener
        return () => { streamListener = undefined }
      },
    },
    schedule(_intervalMs, tick) {
      flush = tick
      return () => { flush = undefined }
    },
    useCases: {
      load: async () => ({ ok: true, session }),
      regenerate(messageId) {
        targets.push(messageId)
        return regenerate.promise
      },
      stop: async () => {
        stops += 1
        return { ok: true, message: null }
      },
      switchVersion: async (messageId) => {
        assert.equal(messageId, 'old')
        return { ok: true, session: originalSession }
      },
    },
    log: () => {},
  })
  t.after(core.dispose)
  await core.boot()
  return {
    core,
    regenerate,
    targets,
    stops: () => stops,
    emit(text) { streamListener?.({ kind: 'delta', text }) },
    tick() {
      now += 60
      flush?.()
    },
  }
}

test('#319: assistant retry projects waiting and incremental text before the persisted version', async (t) => {
  const { core, regenerate, targets, emit, tick } = await openChat(t)
  core.actions.retry('old')
  assert.deepEqual(targets, ['old'])
  const waiting = core.getSnapshot()
  const pending = waiting.messages.at(-1)
  assert.equal(pending.status, 'pending', '点击旧回答的重试后应立即展示等待行')
  assert.equal(pending.text, '')
  assert.equal(waiting.streamingMessageId, pending.id)
  assert.deepEqual(waiting.messages.map(({ id }) => id), ['question', pending.id])
  assert.equal(waiting.session, originalSession)

  emit('首段')
  tick()
  const streaming = core.getSnapshot()
  assert.equal(core.getLiveMessage()?.text, '首段')
  assert.equal(core.getLiveMessage()?.status, 'streaming')
  assert.equal(streaming.streamingMessageId, pending.id)
  emit('追加')
  tick()
  assert.equal(core.getLiveMessage()?.text, '首段追加')

  regenerate.resolve(result('done', '首段追加与完整尾段'))
  await setImmediate()
  const done = core.getSnapshot()
  assert.equal(done.streamingMessageId, null)
  assert.deepEqual(done.messages.map(({ id }) => id), ['question', 'new'])
  assert.equal(done.messages.at(-1).text, '首段追加与完整尾段')
  assert.equal(done.branches.find(({ messageId }) => messageId === 'new')?.total, 2)
  assert.equal(done.messageRenderKeys.get('new'), pending.id)
  core.actions.switchVersion('old')
  await setImmediate()
  assert.deepEqual(core.getSnapshot().messages.map(({ id }) => id), originalSession.messages.map(({ id }) => id))
})

test('#319: retrying a failed assistant reply replaces its error with waiting and streams', async (t) => {
  const failedReply = { ...reply('old', '失败前收到的正文', 'question', 'error'), errorMessage: '失败' }
  const session = { ...originalSession, messages: [originalSession.messages[0], failedReply] }
  const { core, regenerate, targets, emit, tick } = await openChat(t, session)
  assert.equal(core.getSnapshot().messages.at(-1).status, 'error')
  core.actions.retry('old')
  const pending = core.getSnapshot().messages.at(-1)
  assert.deepEqual(targets, ['old'])
  assert.equal(pending.status, 'pending')
  assert.equal(pending.error, null)
  assert.equal(core.getSnapshot().streamingMessageId, pending.id)
  emit('重试正文')
  tick()
  assert.equal(core.getLiveMessage()?.text, '重试正文')
  regenerate.resolve(result('done', '重试正文和尾段', session))
  await setImmediate()
  const done = core.getSnapshot()
  assert.equal(done.messages.at(-1).text, '重试正文和尾段')
  assert.equal(done.session.messages.find(({ id }) => id === 'old').status, 'error')
})

for (const throws of [false, true]) {
  test(`#319: a rejected retry restores the old path (${throws ? 'throw' : 'typed failure'})`, async (t) => {
    const { core, regenerate, emit, tick } = await openChat(t)
    const originalMessages = core.getSnapshot().messages
    core.actions.retry('old')
    emit('临时正文')
    tick()
    assert.equal(core.getLiveMessage()?.text, '临时正文')
    core.actions.draftChange('未发送草稿')
    if (throws) regenerate.reject(new Error('传输错误'))
    else regenerate.resolve({ ok: false, code: 'retry-rejected', message: '重试被拒', retryable: true })
    await setImmediate()
    const view = core.getSnapshot()
    assert.deepEqual(view.messages, originalMessages)
    assert.equal(view.streaming, false)
    assert.equal(view.error?.code, throws ? 'chat-round-threw' : 'retry-rejected')
    assert.equal(view.composer.draft, '未发送草稿')
  })
}

test('#319: stopping a streaming retry preserves partial text and ignores late deltas', async (t) => {
  const { core, regenerate, stops, emit, tick } = await openChat(t)
  core.actions.retry('old')
  emit('部分')
  core.actions.stop()
  assert.equal(stops(), 1)
  assert.equal(core.getSnapshot().messages.at(-1).status, 'stopped')
  assert.equal(core.getSnapshot().messages.at(-1).text, '部分')
  emit('迟到')
  tick()
  assert.equal(core.getSnapshot().messages.at(-1).text, '部分')
  regenerate.resolve(result('stopped', '已保存部分'))
  await setImmediate()
  assert.equal(core.getSnapshot().messages.at(-1).id, 'new')
  assert.equal(core.getSnapshot().messages.at(-1).text, '已保存部分')
})
