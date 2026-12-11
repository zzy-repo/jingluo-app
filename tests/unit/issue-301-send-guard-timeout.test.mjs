import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const CHECK_TIMEOUT_MS = 5_000

const setup = async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sends = []
  const checks = []
  let nextId = 0
  const core = createChatScreenCore({
    sessionId: 's1',
    clock: { now: () => 10_000 },
    ids: { next: () => `message-${++nextId}` },
    sendGuard: {
      check: () => {
        const check = Promise.withResolvers()
        checks.push(check)
        return check.promise
      },
    },
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: (text) => {
        sends.push(text)
        return new Promise(() => {})
      },
    },
  })
  t.after(core.dispose)
  await core.boot()
  core.actions.draftChange('原稿')
  core.actions.submit()
  await setImmediate()
  assert.equal(checks.length, 1)
  return { core, checks, sends }
}

const assertUnsent = ({ core, sends }, draft) => {
  assert.deepEqual(sends, [], '不得调用发送用例')
  const view = core.getSnapshot()
  assert.deepEqual(view.messages, [], '不得追加乐观消息')
  assert.equal(view.composer.draft, draft)
  assert.equal(view.composer.canSend, true)
  assert.equal(view.streaming, false)
}

test('#301: a hung guard times out, keeping the draft and allowing an explicit retry', async (t) => {
  const harness = await setup(t)
  const { core, checks, sends } = harness
  t.mock.timers.tick(CHECK_TIMEOUT_MS - 1)
  assertUnsent(harness, '原稿')
  assert.equal(core.getSnapshot().sendBlock, null)

  t.mock.timers.tick(1)
  await setImmediate()
  assertUnsent(harness, '原稿')
  const block = core.getSnapshot().sendBlock
  assert.equal(block?.code, 'chat-send-guard-timeout')
  assert.match(block.message, /超时.*再试/)

  core.actions.submit()
  await setImmediate()
  assert.equal(checks.length, 2, '无需等到上一道守卫返回就能手动重试')
  checks[1].resolve({ ok: true })
  await setImmediate()
  assert.deepEqual(sends, ['原稿'])
  assert.equal(core.getSnapshot().sendBlock, null)
})

test('#301: late approval after timeout cannot send or alter the composer', async (t) => {
  const harness = await setup(t)
  const { core, checks } = harness
  t.mock.timers.tick(CHECK_TIMEOUT_MS)
  await setImmediate()
  const timedOut = core.getSnapshot()

  checks[0].resolve({ ok: true })
  await setImmediate()
  assertUnsent(harness, '原稿')
  assert.equal(core.getSnapshot(), timedOut, '过期结果不能清掉超时提示或覆盖状态')
})

for (const revert of [false, true]) {
  test(`#301: editing${revert ? ' and reverting' : ''} while the guard is pending invalidates the click`, async (t) => {
    const harness = await setup(t)
    const { core, checks, sends } = harness
    core.actions.draftChange('新稿')
    if (revert) core.actions.draftChange('原稿')
    const draft = revert ? '原稿' : '新稿'

    checks[0].resolve({ ok: true })
    await setImmediate()
    assertUnsent(harness, draft)

    core.actions.submit()
    await setImmediate()
    assert.equal(checks.length, 2)
    checks[1].resolve({ ok: true })
    await setImmediate()
    assert.deepEqual(sends, [draft], '新稿只在重新确认发送后出站')
  })
}
