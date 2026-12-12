// [layer: unit | mobile reply extras with a simulated clock]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createRoot, jsx, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { pinLocale } from '../helpers/locale.mjs'
import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')
installTsResolve({
  stubs: {
    '@jingluo/ui-native': inlineModule("export const SiteThumbnails = 'site-thumbnails'; export const pickTokens = () => ({ space: {}, radius: {}, layout: {} })"),
  },
  onResolve: (specifier, { parentURL }) =>
    parentURL?.endsWith('/useChatReplyExtras.tsx') && (specifier === 'react' || specifier === 'react/jsx-runtime')
      ? react
      : undefined,
})
installEndpointsGlobals()
const { useSettings } = await loadTsModule('src/services/settings.ts')
pinLocale(useSettings)
const { useChatReplyExtras } = await loadTsModule('apps/mobile/src/presentation/chat/useChatReplyExtras.tsx')
const { createWorkbenchState, reduceWorkbench, selectWorkbench } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')

const START = 1_700_000_000_000

const Probe = (view) => jsx('reply-probe', { read: useChatReplyExtras(view).replyExtras })

const mount = async (t, session = null) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  let state = reduceWorkbench(createWorkbenchState(), { type: 'snapshotLoaded', session })
  const view = () => selectWorkbench(state, { ready: true })
  const root = createRoot(Probe, view())
  t.after(() => unmount(root))
  await settle(root)
  return {
    activeReply: () => root.props.streamingMessageId,
    wait: (id) => root.tree.props.read(id)?.wait ?? null,
    async dispatch(event) {
      state = reduceWorkbench(state, { type: 'chat', event })
      root.props = view()
      root.dirty = true
      await settle(root)
    },
    async advance(ms) {
      t.mock.timers.tick(ms)
      await settle(root)
    },
    epoch: () => state.chat.epoch,
  }
}

const submit = (sequence) => ({
  type: 'submit',
  nowMs: Date.now(),
  requestId: `request-${sequence}`,
  userMessageId: `user-${sequence}`,
  assistantMessageId: `reply-${sequence}`,
  text: 'A slow reply',
})

test('a new optimistic reply displays all three wait tiers and stops waiting at its first visible text', async (t) => {
  const chat = await mount(t)
  await chat.dispatch(submit(1))
  await chat.advance(4_999)
  assert.equal(chat.wait('reply-1'), null)
  await chat.advance(1)
  assert.equal(chat.wait('reply-1')?.phaseLabel, '已连接，等待模型首字')
  assert.equal(chat.wait('reply-1')?.startedAtMs, START)
  assert.equal(chat.wait('reply-1')?.formatElapsed(5), '已等待 5s')
  assert.equal(chat.wait('reply-1')?.tierLabel, undefined)
  await chat.advance(25_000)
  assert.equal(chat.wait('reply-1')?.tierLabel, '服务响应较慢，仍在等待')
  await chat.advance(30_000)
  assert.equal(chat.wait('reply-1')?.tierLabel, '等待时间有些长，请稍后重试')

  const delta = { type: 'delta', requestId: 'request-1', messageId: 'reply-1', epoch: chat.epoch(), text: 'First text' }
  await chat.dispatch({ ...delta, nowMs: Date.now() })
  assert.equal(chat.wait('reply-1')?.startedAtMs, START, 'keep waiting until the buffered text is visible')
  await chat.dispatch({ type: 'tick', nowMs: Date.now() + 30 })
  assert.equal(chat.wait('reply-1'), null)
})

test('retry and subsequent send use their own start times and ignore a stopped round', async (t) => {
  const chat = await mount(t, {
    id: 'session', title: '', createdAt: START - 80_000, updatedAt: START - 80_000,
    rootMessageId: 'user',
    messages: [userMessage('user', 'prompt', null, 'stored'), reply('stored', 'previous answer', 'user')],
  })
  await chat.dispatch({ type: 'beginRound', requestId: 'retry', epoch: chat.epoch() + 1,
    retry: { targetId: 'stored', replyId: 'retry-reply', nowMs: Date.now() } })
  const retryEpoch = chat.epoch()
  await chat.advance(30_000)
  assert.equal(chat.activeReply(), 'retry-reply')
  assert.equal(chat.wait('retry-reply')?.tierLabel, '服务响应较慢，仍在等待')
  await chat.dispatch({ type: 'stop', requestId: 'retry', nowMs: Date.now() })
  assert.equal(chat.wait('retry-reply'), null)

  const nextStarted = Date.now()
  await chat.dispatch(submit(2))
  await chat.dispatch({ type: 'delta', requestId: 'retry', messageId: 'retry-reply', epoch: retryEpoch,
    text: 'Late text', nowMs: Date.now() })
  assert.equal(chat.wait('reply-2'), null)
  await chat.advance(5_000)
  assert.equal(chat.wait('retry-reply'), null)
  assert.equal(chat.wait('reply-2')?.startedAtMs, nextStarted)
  assert.equal(chat.wait('reply-2')?.phaseLabel, '已连接，等待模型首字')
  assert.equal(chat.wait('reply-2')?.tierLabel, undefined)
})
