/**
 * W11-06 移动端主聊天工作台：逻辑层用例。
 *
 * 覆盖范围（对应用户要求逐条）：
 *   · 发送 / 停止 / 重试 / 分支切换（每条都有正例 + 负例）；
 *   · 滚动锚点：上滑脱离底部不自动跟随 + 出现「回到底部」；回到底部恢复跟随；负例是阈值内不出现按钮；
 *   · 中文输入法：组合态回车不发送（负例：组合结束后的回车必须发送）；
 *   · 中断态：注入未提交检查点 → 显示未保存字数；端口缺失 → 「本机装配未完成」，且**不出现**「已保存」；
 *   · 静态：`src/presentation/chat/**` 没有 idb / @capacitor / 网络客户端 import，跨特性只走 index.ts。
 *
 * 能测到哪一层：`.ts` 的逻辑模块（imeGuard / checkpointRecovery / chatScreenModel / chatScreenCore）
 * 由 node 直接加载并驱动；`.tsx` 组件在 node 里不可加载（无 RN 运行时），因此
 * **组件与真机交互一律未验证** —— 见 W11-06-REPORT.md 的「只在逻辑层验证」一节。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHAT_DIR = path.join(ROOT, 'apps/mobile/src/presentation/chat')

const ime = await loadTsModule('apps/mobile/src/presentation/chat/imeGuard.ts')
const checkpoints = await loadTsModule('apps/mobile/src/presentation/chat/checkpointRecovery.ts')
const model = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const coreModule = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { createStartupChatHandoff } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const testIDs = await loadTsModule('packages/ui-native/src/testIDs.ts')
const chatIds = testIDs

const flush = () => new Promise((resolve) => setImmediate(resolve))

// --------------------------- 消息夹具（userMessage / reply）见 helpers/chat-message-fixtures.mjs

/** 直线会话：一问一答 */
const linearSession = (overrides = {}) => ({
  id: 's1',
  title: '示例会话',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', '什么是鲸落？', null, 'a1'),
    reply('a1', '鲸落是鲸鱼死后沉入海底形成的生态系统。', 'u1'),
  ],
  ...overrides,
})

/**
 * 一轮落定后「盘上」的直线会话：回复 a1 的正文与终态由参数给定。
 * #156（e0e85a9）起，一轮落定统一按盘上会话整段重灌（id / 正文 / 终态都以盘上那条为准），
 * 所以用例返回的 `session` 必须如实反映这一轮的结局，不能再塞一份与 `text/status` 对不上的固定会话。
 */
const settledSession = (text, status = 'done', errorMessage) => {
  const base = linearSession()
  return {
    ...base,
    messages: [
      base.messages[0],
      {
        ...reply('a1', text, 'u1', status),
        ...(errorMessage === undefined ? {} : { errorMessage }),
      },
    ],
  }
}

/** 分支会话：u1 下面两个兄弟回答，当前选 a1 */
const branchSession = (selected = 'a1') => ({
  id: 's1',
  title: '示例会话',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', '什么是鲸落？', null, selected),
    reply('a1', '第一个回答：鲸落是深海绿洲。', 'u1', 'done', 1_100),
    reply('a2', '第二个回答：鲸落是营养沉降。', 'u1', 'done', 1_200),
  ],
})

/** 空会话：还没聊过（没有 rootMessageId，也没有消息） */
const emptySession = () => ({ id: 's1', title: '新对话', createdAt: 1_000, updatedAt: 1_000, messages: [] })

/**
 * 端口工厂。所有依赖都是假的：时钟可推、id 可数、用例的返回值由用例自己决定
 * —— 这正是「全部依赖注入」的可测性收益：不需要真存储、真网络、真时钟。
 */
const makePorts = (options = {}) => {
  let now = 10_000
  let sequence = 0
  const calls = { load: 0, send: [], stop: 0, regenerate: [], switchVersion: [] }
  const pendingSends = []
  const pendingRegenerates = []

  const ports = {
    sessionId: options.sessionId ?? 's1',
    clock: { now: () => now },
    ids: { next: () => `gen-${(sequence += 1)}` },
    ...(options.checkpoints === undefined ? {} : { checkpoints: options.checkpoints }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
    ...options.attachmentPorts,
    useCases: {
      load: async () => {
        calls.load += 1
        if (options.loadThrows === true) {
          throw new Error('存储读不出来')
        }
        return options.loadResult ?? { ok: true, session: linearSession() }
      },
      send: (text) => {
        calls.send.push(text)
        if (options.sendRejects === true) {
          return Promise.reject(new Error('传输层炸了'))
        }
        return new Promise((resolve) => pendingSends.push(resolve))
      },
      stop: async () => {
        calls.stop += 1
        return { ok: true, message: null }
      },
      regenerate: (messageId) => {
        calls.regenerate.push(messageId)
        return new Promise((resolve) => pendingRegenerates.push(resolve))
      },
      switchVersion: async (messageId) => {
        calls.switchVersion.push(messageId)
        return { ok: true, session: branchSession(messageId) }
      },
    },
  }

  return {
    ports,
    calls,
    advance: (ms) => {
      now += ms
      return now
    },
    /** 让「在飞的一轮」返回前端结果 */
    resolveSend: (result) => {
      const next = pendingSends.shift()
      assert.ok(next, '没有在飞的发送请求')
      next(result)
    },
    resolveRegenerate: (result) => {
      const next = pendingRegenerates.shift()
      assert.ok(next, '没有在飞的重新生成请求')
      next(result)
    },
  }
}

const roundOk = (session, text, status = 'done') => ({
  ok: true,
  session,
  replyId: 'a1',
  text,
  status,
  errorMessage: null,
})

const roundFailed = (code = 'chat-transport-failed') => ({
  ok: false,
  code,
  message: '传输失败',
  retryable: true,
})

test('recent history is visible before full hydration and cannot become a mutation baseline', async () => {
  const { ports, calls } = makePorts()
  const complete = linearSession()
  let releaseLoad
  ports.loadRecentHistory = async () => ({ title: 'Preview', messages: [{ id: 'a1', role: 'assistant' }] })
  ports.useCases.load = () => new Promise((resolve) => { releaseLoad = resolve })
  const core = coreModule.createChatScreenCore(ports)
  const opening = core.boot()
  await Promise.resolve()
  assert.equal(core.getSnapshot().title, 'Preview')
  assert.deepEqual(core.getSnapshot().messages.map(({ id }) => id), ['a1'])
  assert.equal(core.getSnapshot().session, null)
  core.actions.draftChange('follow up')
  core.actions.submit()
  core.actions.submit()
  assert.deepEqual(calls.send, [])
  releaseLoad({ ok: true, session: complete })
  await opening
  assert.equal(core.getSnapshot().session, complete)
  assert.deepEqual(calls.send, ['follow up'])
  core.dispose()
})

test('a disposed history controller cannot release a queued mutation', async () => {
  const { ports, calls } = makePorts()
  let releaseLoad
  ports.loadRecentHistory = async () => ({ title: 'Preview', messages: [{ id: 'a1', role: 'assistant' }] })
  ports.useCases.load = () => new Promise((resolve) => { releaseLoad = resolve })
  const core = coreModule.createChatScreenCore(ports)
  const opening = core.boot()
  await Promise.resolve()
  core.actions.draftChange('follow up')
  core.actions.submit()
  core.dispose()
  releaseLoad({ ok: true, session: linearSession() })
  await opening
  assert.deepEqual(calls.send, [])
})

test('composer draft survives switching controllers and is only consumed after a persisted question', async () => {
  const { ports } = makePorts()
  let savedText = '待发送'
  let persistQuestion
  let finishRound
  ports.draft = {
    load: async () => ({ text: savedText, attachments: [] }),
    restoreAttachments: () => {},
    save: async (text) => { savedText = text },
  }
  ports.useCases.send = (_text, _roundId, persisted) => {
    persistQuestion = persisted
    return new Promise((resolve) => { finishRound = resolve })
  }
  let core = coreModule.createChatScreenCore(ports)
  await core.boot()
  assert.equal(core.getSnapshot().composer.draft, '待发送')
  core.actions.draftChange('修改后')
  core.dispose()
  core = coreModule.createChatScreenCore(ports)
  await core.boot()
  assert.equal(core.getSnapshot().composer.draft, '修改后')
  core.actions.submit()
  assert.equal(savedText, '修改后')
  finishRound(roundFailed())
  await flush()
  assert.equal(core.getSnapshot().composer.draft, '修改后')
  core.actions.submit()
  persistQuestion()
  assert.equal(savedText, '')
  finishRound(roundOk(settledSession('已收到'), '已收到'))
  await flush()
  core.dispose()
})

const booted = async (options) => {
  const harness = makePorts(options)
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()
  return { core, harness }
}

test('startup chat has messages on the first snapshot, skips reopening, and never reapplies the preload over later changes', async (t) => {
  let recover
  const harness = makePorts({
    loadThrows: true,
    checkpoints: { recoverInterruptedCheckpoints: () => new Promise((resolve) => { recover = resolve }) },
  })
  const handoff = createStartupChatHandoff({ requestedSessionId: 's1', session: branchSession() })
  const ports = { ...harness.ports, preloadedSession: handoff.preload }
  const core = coreModule.createChatScreenCore(ports)
  t.after(core.dispose)
  assert.equal(core.getSnapshot().messages.at(-1).id, 'a1')
  assert.equal(core.getSnapshot().error, null)
  const booting = core.boot()
  assert.equal(handoff.preload.peek(), undefined, 'committed chat released the startup payload')
  core.actions.switchVersion('a2')
  await flush()
  recover([{ messageId: 'a2', sessionId: 's1', replyStatus: 'stopped', savedChars: 8, savedAt: 9_000 }])
  await booting
  assert.equal(harness.calls.load, 0)
  assert.equal(core.getSnapshot().messages.at(-1).id, 'a2')
  assert.equal(core.getSnapshot().recovery.kind, 'interrupted')

  const remounted = coreModule.createChatScreenCore({ ...ports, checkpoints: undefined })
  t.after(remounted.dispose)
  await remounted.boot()
  assert.equal(harness.calls.load, 1, 'a later core must read current storage, not the startup snapshot')
  assert.equal(remounted.getSnapshot().error.code, 'session-load-threw')
})

test('chat list projections survive draft, scroll and notice changes and update on branch switch', async (t) => {
  const { core } = await booted({ loadResult: { ok: true, session: branchSession() } })
  t.after(core.dispose)
  const initial = core.getSnapshot()
  const assertListsReused = () => {
    const view = core.getSnapshot()
    assert.notStrictEqual(view, initial)
    assert.strictEqual(view.messages, initial.messages)
    assert.strictEqual(view.branches, initial.branches)
    return view
  }

  core.actions.draftChange('draft')
  assert.equal(assertListsReused().composer.draft, 'draft')
  core.actions.scroll({ offsetY: 100, contentHeight: 2_000, viewportHeight: 600 })
  assert.equal(assertListsReused().scroll.pinnedToBottom, false)
  core.actions.retry()
  assert.equal(assertListsReused().error?.code, 'chat-retry-no-target')
  core.actions.dismissError()
  assert.equal(assertListsReused().error, null)

  core.actions.switchVersion('a2')
  await flush()
  const switched = core.getSnapshot()
  assert.notStrictEqual(switched.messages, initial.messages)
  assert.notStrictEqual(switched.branches, initial.branches)
  assert.equal(switched.messages.at(-1).id, 'a2')
  assert.equal(switched.branches[0].messageId, 'a2')
})

test('chat list projections update on visible stream changes and retain the inline error on dismissal', async (t) => {
  let emitDelta
  const { core, harness } = await booted({
    stream: {
      subscribe(listener) {
        emitDelta = (text) => listener({ kind: 'delta', text })
        return () => {
          emitDelta = undefined
        }
      },
    },
  })
  t.after(core.dispose)
  const { branches } = core.getSnapshot()
  core.actions.draftChange('question')
  core.actions.submit()
  const pending = core.getSnapshot().messages
  assert.equal(pending.at(-1).status, 'pending')

  emitDelta('first')
  const streaming = core.getSnapshot().messages
  assert.strictEqual(streaming, pending)
  assert.equal(core.getLiveMessage().status, 'streaming')
  assert.equal(core.getLiveMessage().text, '')
  emitDelta(' second')
  assert.strictEqual(core.getSnapshot().messages, streaming)

  harness.advance(30)
  emitDelta(' third')
  const flushed = core.getSnapshot()
  assert.strictEqual(flushed.messages, streaming)
  assert.equal(core.getLiveMessage().text, 'first second third')
  assert.strictEqual(flushed.branches, branches)

  harness.resolveSend(roundFailed())
  await flush()
  const failed = core.getSnapshot()
  assert.notStrictEqual(failed.messages, flushed.messages)
  assert.equal(failed.streaming, false)
  assert.equal(failed.messages.at(-1).status, 'error')
  assert.equal(failed.messages.at(-1).error?.code, 'chat-transport-failed')
  core.actions.dismissError()
  assert.equal(core.getSnapshot().error, null)
  assert.strictEqual(core.getSnapshot().messages, failed.messages)
})

// ---------------------------------------------------------------- 输入法组合态（纯函数）

test('中文输入法：组合期间的回车不构成发送意图，组合结束后必须发送', () => {
  const typing = ime.stepIme(ime.IDLE_IME, { type: 'compositionStart' })
  assert.equal(typing.state.composing, true)

  const duringComposition = ime.stepIme(typing.state, { type: 'enter' })
  assert.equal(duringComposition.send, false, '拼音没上屏时按回车绝不能发送')
  assert.equal(duringComposition.state.suppressed, 1, '被拦下要留痕（可诊断）')

  const afterComposition = ime.stepIme(ime.stepIme(duringComposition.state, { type: 'compositionEnd' }).state, {
    type: 'enter',
  })
  assert.equal(afterComposition.send, true, '上屏之后的回车必须能发（否则中文用户每次都要点按钮）')
  assert.equal(afterComposition.state.composing, false)
})

test('中文输入法：只有回车系按键算发送意图（空格/Process 不算）', () => {
  assert.equal(ime.isSubmitKey('Enter'), true)
  assert.equal(ime.isSubmitKey('NumpadEnter'), true)
  assert.equal(ime.isSubmitKey(' '), false)
  assert.equal(ime.isSubmitKey('Process'), false)
  assert.equal(ime.isSubmitKey('Unidentified'), false)
})

// ---------------------------------------------------------------- 发送

test('发送：一次 submit 只调一次用例，界面落成「提问 + 待答」两条并清空草稿', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('什么是鲸落？')
  core.actions.submit()

  assert.deepEqual(harness.calls.send, ['什么是鲸落？'])
  const view = core.getSnapshot()
  assert.equal(view.messages.length, 2)
  assert.equal(view.messages[0].role, 'user')
  assert.equal(view.messages[0].text, '什么是鲸落？')
  assert.equal(view.messages[0].status, 'done')
  assert.equal(view.messages[1].role, 'assistant')
  assert.ok(['pending', 'streaming'].includes(view.messages[1].status), '回答在生成中')
  assert.equal(view.composer.draft, '', '发出去后草稿必须清空')
  assert.equal(view.streaming, true, '生成中要让界面能切成「停止」')

  harness.resolveSend(roundOk(settledSession('鲸落是深海绿洲。'), '鲸落是深海绿洲。'))
  await flush()
  const settled = core.getSnapshot()
  assert.equal(settled.messages[1].status, 'done')
  assert.equal(settled.messages[1].text, '鲸落是深海绿洲。', '终态正文以盘上那条回复为准')
  assert.equal(settled.streaming, false)
  core.dispose()
})

test('发送：图片附件变化更新发送状态，空正文原样提交', async () => {
  const image = { id: 'image', name: 'pixel.png', mimeType: 'image/png', size: 100 }
  let files = []
  let notify
  const { core, harness } = await booted({
    loadResult: { ok: true, session: emptySession() },
    attachmentPorts: {
      pendingFiles: () => files,
      hasPendingFiles: () => files.length > 0,
      subscribePendingFiles(listener) {
        notify = listener
        return () => { notify = undefined }
      },
    },
  })
  assert.equal(core.getSnapshot().blockedReason, 'empty')
  files = [image]
  notify()
  assert.equal(core.getSnapshot().blockedReason, null)
  files = []
  notify()
  assert.equal(core.getSnapshot().blockedReason, 'empty')
  core.actions.submit()
  assert.deepEqual(harness.calls.send, [])
  files = [image]
  notify()
  core.actions.submit()
  assert.deepEqual(harness.calls.send, [''])
  const user = core.getSnapshot().messages.find((message) => message.role === 'user')
  assert.equal(user.text, '')
  assert.deepEqual(user.files, [image])
  core.dispose()
  assert.equal(notify, undefined)
})

test('发送（负例）：空草稿不调用用例，也不留半条消息', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('   ')
  core.actions.submit()
  assert.deepEqual(harness.calls.send, [], '空内容不许请求上游')
  assert.equal(core.getSnapshot().messages.length, 0)
  assert.equal(core.getSnapshot().blockedReason, 'empty')
  core.dispose()
})

test('发送（负例）：生成中再按发送不会重复请求', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('第一句')
  core.actions.submit()
  core.actions.draftChange('第二句')
  core.actions.submit()
  assert.deepEqual(harness.calls.send, ['第一句'], '在飞时第二次发送必须被挡下')
  assert.equal(core.getSnapshot().blockedReason, 'streaming')
  harness.resolveSend(roundOk(linearSession(), '答'))
  await flush()
  core.dispose()
})

test('发送：用例拒绝时消息落 error 并保留原因（不静默、不重试）', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('问题')
  core.actions.submit()
  harness.resolveSend(roundFailed('chat-transport-failed'))
  await flush()
  const view = core.getSnapshot()
  assert.equal(view.messages[1].status, 'error')
  assert.equal(view.streaming, false)
  assert.equal(view.error?.code, 'chat-transport-failed')
  core.dispose()
})

// ---------------------------------------------------------------- 停止

test('停止：按下即落 stopped（保住已收到的内容），并调用上游取消', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('问题')
  core.actions.submit()
  core.actions.stop()

  assert.equal(harness.calls.stop, 1, '停止必须真的通知上游')
  const view = core.getSnapshot()
  assert.equal(view.messages[1].status, 'stopped')
  assert.equal(view.streaming, false, '停止后要能继续发下一条')

  // 上游晚到的整轮结果不得把结论改回 done（这才是「停止」的意思）
  harness.resolveSend(roundOk(settledSession('完整回答', 'stopped'), '完整回答', 'stopped'))
  await flush()
  const late = core.getSnapshot()
  assert.equal(late.messages[1].status, 'stopped')
  assert.equal(late.streaming, false)
  core.dispose()
})

test('停止后可以继续发下一条（不是死锁）', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('第一句')
  core.actions.submit()
  core.actions.stop()
  harness.resolveSend(roundOk(linearSession(), '半句', 'stopped'))
  await flush()

  core.actions.draftChange('第二句')
  core.actions.submit()
  assert.deepEqual(harness.calls.send, ['第一句', '第二句'])
  core.dispose()
})

// ---------------------------------------------------------------- 重试

test('重试：失败的回答可以重试，调用 regenerate 并带上那条回答的 id', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('问题')
  core.actions.submit()
  // 传输失败的真实形态（w11-56 ①）：用例返回 ok:true + status:'error'，盘上有那条 error 回复；
  // 界面落定后按盘上重灌，所以失败回答的 id 是盘上的 'a1'，重试锚定的就是它（#156）
  harness.resolveSend(roundOk(settledSession('', 'error', '传输失败'), '', 'error'))
  await flush()
  const failedId = core.getSnapshot().messages[1].id
  assert.equal(core.getSnapshot().messages[1].status, 'error')

  core.actions.retry()
  assert.deepEqual(harness.calls.regenerate, [failedId], '重试要锚定失败的那条回答')

  harness.resolveRegenerate(roundOk(branchSession('a2'), '重新生成的回答'))
  await flush()
  const view = core.getSnapshot()
  assert.equal(view.streaming, false)
  assert.equal(view.messages.length, 2, '新版回答替换了旧版的可见位置，不是追加一条')
  assert.equal(
    view.messages[1].text,
    '第二个回答：鲸落是营养沉降。',
    '重新生成落地后以盘上会话树为准（新版本已经在树里）'
  )
  assert.equal(view.branches[0].index, 2, '重试后切换器指向新版本')
  core.dispose()
})

test('重试（负例）：没有失败/被停止的回答时不给重试，也不调用用例', async () => {
  const { core, harness } = await booted()
  core.actions.retry()
  assert.deepEqual(harness.calls.regenerate, [], '全是 done 的时候不该瞎重试')
  assert.equal(core.getSnapshot().error?.code, 'chat-retry-no-target')
  core.dispose()
})

// ---------------------------------------------------------------- 分支切换

test('分支切换：一处兄弟版本显示 1/2，切换后重灌成 2/2 并换了正文', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: branchSession('a1') } })
  const before = core.getSnapshot()
  assert.equal(before.messages.length, 2, '只显示当前选中路径')
  assert.equal(before.branches.length, 1)
  assert.equal(before.branches[0].index, 1)
  assert.equal(before.branches[0].total, 2)
  assert.equal(before.messages[1].text, '第一个回答：鲸落是深海绿洲。')

  core.actions.switchVersion('a2')
  await flush()

  assert.deepEqual(harness.calls.switchVersion, ['a2'])
  const after = core.getSnapshot()
  assert.equal(after.messages[1].text, '第二个回答：鲸落是营养沉降。')
  assert.equal(after.branches[0].index, 2, '切换后序号牌要跟着变')
  assert.equal(after.branches[0].total, 2)
  core.dispose()
})

test('分支切换（负例）：生成中不许切（避免和在飞事件抢同一棵树）', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: branchSession('a1') } })
  core.actions.draftChange('问题')
  core.actions.submit()
  core.actions.switchVersion('a2')
  assert.deepEqual(harness.calls.switchVersion, [], '生成中切换必须被拒')
  assert.equal(core.getSnapshot().error?.code, 'chat-round-busy')
  harness.resolveSend(roundOk(branchSession('a1'), '答'))
  await flush()
  core.dispose()
})

test('high-frequency stream publishes merged snapshots and preserves the scroll anchor', async (t) => {
  let emitDelta
  const { core, harness } = await booted({
    stream: {
      subscribe(listener) {
        emitDelta = (text) => listener({ kind: 'delta', text })
        return () => {}
      },
    },
  })
  t.after(core.dispose)
  core.actions.draftChange('长回复')
  core.actions.submit()
  core.actions.scroll({ offsetY: 100, contentHeight: 2_000, viewportHeight: 600 })
  let notifications = 0
  t.after(core.subscribe(() => { notifications++ }))
  let rowNotifications = 0
  t.after(core.subscribeLiveMessage(() => { rowNotifications++ }))
  const stableWorkbench = core.getSnapshot()
  const chunk = '**模拟内容**\n\n'
  for (let i = 0; i < 1_200; i++) {
    harness.advance(1)
    emitDelta(chunk)
  }
  assert.equal(notifications, 0)
  assert.equal(core.getSnapshot().scroll.pinnedToBottom, false)
  assert.equal(core.getSnapshot().scroll.showJumpToBottom, true)
  harness.advance(30)
  emitDelta('尾声')
  assert.equal(core.getLiveMessage().text, chunk.repeat(1_200) + '尾声')
  assert.equal(core.getSnapshot(), stableWorkbench)
  assert.equal(rowNotifications, 40)
})

// ---------------------------------------------------------------- 滚动锚点

test('滚动锚点：上滑脱离底部后不自动跟随，并出现「回到底部」', async () => {
  const { core } = await booted()
  // 内容 2000、视口 600、滚到 100 → 距底 1300px
  core.actions.scroll({ offsetY: 100, contentHeight: 2_000, viewportHeight: 600 })
  const view = core.getSnapshot()
  assert.equal(view.scroll.pinnedToBottom, false, '离开底部就不能再自称跟随')
  assert.equal(view.scroll.showJumpToBottom, true, '离开底部要给出回到底部的入口')
  core.dispose()
})

test('identical scroll geometry preserves the snapshot and does not notify', async () => {
  const { core } = await booted()
  let notifications = 0
  const unsubscribe = core.subscribe(() => { notifications++ })
  const offsets = { offsetY: 100, contentHeight: 2_000, viewportHeight: 600 }
  core.actions.scroll(offsets)
  const snapshot = core.getSnapshot()
  assert.equal(notifications, 1)
  core.actions.scroll({ ...offsets })
  assert.strictEqual(core.getSnapshot(), snapshot)
  assert.equal(notifications, 1)
  core.actions.scroll({ ...offsets, offsetY: 101 })
  assert.equal(notifications, 2)
  assert.equal(core.getSnapshot().scroll.pinnedToBottom, false)
  unsubscribe()
  core.dispose()
})

test('回前台恢复原回复，离线和连续点击均不会发出重复请求', async (t) => {
  const harness = makePorts()
  let disk = settledSession('旧检查点', 'streaming')
  let checkpointReads = 0
  let lifecycleListener
  const continues = []
  const emit = (visibility, connectivity) => lifecycleListener({ visibility, connectivity, connectivityProvesService: false })
  const core = coreModule.createChatScreenCore({
    ...harness.ports,
    lifecycle: {
      capability: () => ({ status: 'available' }),
      subscribe(listener) {
        lifecycleListener = listener
        emit('foreground', 'online')
        return () => { lifecycleListener = undefined }
      },
    },
    checkpoints: {
      async recoverInterruptedCheckpoints() {
        if (++checkpointReads === 1) return []
        disk = { ...settledSession('落盘的部分回答', 'stopped'), messages: [disk.messages[0], {
          ...settledSession('落盘的部分回答', 'stopped').messages[1], prefix: true,
        }] }
        return [{ sessionId: 's1', messageId: 'a1', replyStatus: 'stopped', savedChars: 7, savedAt: 10_000 }]
      },
    },
    useCases: {
      ...harness.ports.useCases,
      load: async () => ({ ok: true, session: disk }),
      continueGeneration(id) {
        continues.push(id)
        return new Promise(() => {})
      },
    },
  })
  t.after(core.dispose)
  await core.boot()
  emit('background', 'offline')
  emit('foreground', 'offline')
  await flush()
  assert.equal(core.getSnapshot().recovery.kind, 'interrupted')
  assert.equal(core.getSnapshot().messages.at(-1).id, 'a1')
  assert.equal(core.getSnapshot().messages.at(-1).text, '落盘的部分回答')
  assert.equal(core.getSnapshot().canContinueMessageId, 'a1')
  assert.equal(core.getSnapshot().connectivity, 'offline')
  core.actions.continueGeneration('a1')
  assert.deepEqual(continues, [])
  emit('foreground', 'online')
  core.actions.continueGeneration('a1')
  core.actions.continueGeneration('a1')
  emit('background', 'online')
  emit('foreground', 'online')
  await flush()
  assert.equal(checkpointReads, 2)
  assert.deepEqual(continues, ['a1'])
  assert.deepEqual(harness.calls.send, [])
  assert.deepEqual(harness.calls.regenerate, [])
})

test('弱网中断后的重试沿用原回答 id，并保留部分正文', async (t) => {
  const harness = makePorts()
  const disk = settledSession('已经收到的正文', 'error')
  disk.messages[1] = { ...disk.messages[1], prefix: true, error: { kind: 'interrupted', message: 'stream disconnected' } }
  const continues = []
  const core = coreModule.createChatScreenCore({
    ...harness.ports,
    useCases: {
      ...harness.ports.useCases,
      load: async () => ({ ok: true, session: disk }),
      continueGeneration(id) {
        continues.push(id)
        return new Promise(() => {})
      },
    },
  })
  t.after(core.dispose)
  await core.boot()
  assert.equal(core.getSnapshot().canContinueMessageId, 'a1')
  core.actions.retry('a1')
  core.actions.retry('a1')
  await flush()
  assert.deepEqual(continues, ['a1'])
  assert.deepEqual(harness.calls.send, [])
  assert.deepEqual(harness.calls.regenerate, [])
  assert.deepEqual(core.getSnapshot().messages.map(({ id }) => id), ['u1', 'a1'])
  assert.equal(core.getSnapshot().messages.at(-1).text, '已经收到的正文')
})

test('滚动锚点：回到底部后恢复跟随，「回到底部」消失', async () => {
  const { core } = await booted()
  core.actions.scroll({ offsetY: 100, contentHeight: 2_000, viewportHeight: 600 })
  assert.equal(core.getSnapshot().scroll.showJumpToBottom, true)

  core.actions.jumpToBottom()
  const view = core.getSnapshot()
  assert.equal(view.scroll.pinnedToBottom, true)
  assert.equal(view.scroll.showJumpToBottom, false, '已经贴底了就不该再显示按钮')
  core.dispose()
})

test('滚动锚点（负例）：阈值内（差 10px）仍算贴底，不弹按钮', async () => {
  const { core } = await booted()
  core.actions.scroll({ offsetY: 1_390, contentHeight: 2_000, viewportHeight: 600 })
  const view = core.getSnapshot()
  assert.equal(view.scroll.pinnedToBottom, true, '64px 阈值内算还在底部')
  assert.equal(view.scroll.showJumpToBottom, false, '轻微抖动不该弹出按钮打扰用户')
  core.dispose()
})

test('滚动锚点：上滑期间新内容到达也不会把视野拽回底部', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('问题')
  core.actions.submit()
  core.actions.scroll({ offsetY: 0, contentHeight: 2_000, viewportHeight: 600 })
  assert.equal(core.getSnapshot().scroll.pinnedToBottom, false)

  harness.resolveSend(roundOk(linearSession(), '一段很长的回答'))
  await flush()
  const view = core.getSnapshot()
  assert.equal(view.scroll.pinnedToBottom, false, '用户在看历史时不许抢滚动位置')
  assert.equal(view.scroll.showJumpToBottom, true)
  core.dispose()
})

// ---------------------------------------------------------------- 输入法（行为层）

test('中文输入法：组合态回车不发送，草稿原样保留并给出可见原因', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('jingluo')
  core.actions.compositionStart()
  core.actions.submit()

  assert.deepEqual(harness.calls.send, [], '组合中的回车一律不发')
  const view = core.getSnapshot()
  assert.equal(view.composer.draft, 'jingluo', '草稿不能被吞掉')
  assert.equal(view.messages.length, 0)
  assert.equal(view.blockedReason, 'ime-composing', '要让用户看见「为什么没发」')
  core.dispose()
})

test('中文输入法（负例）：组合结束后的回车必须真的发送', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  core.actions.draftChange('鲸落')
  core.actions.compositionStart()
  core.actions.submit()
  core.actions.compositionEnd()
  core.actions.submit()

  assert.deepEqual(harness.calls.send, ['鲸落'], '上屏后回车要发')
  harness.resolveSend(roundOk(linearSession(), '答'))
  await flush()
  core.dispose()
})

// ---------------------------------------------------------------- 中断态

test('中断态：注入未提交检查点 → 显示未保存字数，并按中断态标记那一条', async () => {
  const recoveryPort = {
    recoverInterruptedCheckpoints: async () => [
      { messageId: 'a1', sessionId: 's1', replyStatus: 'stopped', savedChars: 42, savedAt: 9_000 },
    ],
  }
  const { core } = await booted({ checkpoints: recoveryPort })
  const view = core.getSnapshot()
  assert.equal(view.recovery.kind, 'interrupted')
  assert.equal(view.recovery.unsavedChars, 42)

  const banner = checkpoints.recoveryBanner(view.recovery)
  assert.match(banner.title, /42/, '未保存字数必须出现在界面上')
  assert.equal(banner.claimsSaved, false)
  assert.equal(checkpoints.interruptedCharsOf(view.recovery, 'a1'), 42)
  assert.equal(checkpoints.interruptedCharsOf(view.recovery, 'a2'), null, '没有检查点的消息不许编字数')
  core.dispose()
})

test('中断态（负例）：检查点端口缺失 → 「本机装配未完成」，且绝不声称已保存', async () => {
  const { core } = await booted({ checkpoints: undefined })
  const view = core.getSnapshot()
  assert.equal(view.recovery.kind, 'unwired', '端口没接就是未装配，不是「没有未保存内容」')

  const banner = checkpoints.recoveryBanner(view.recovery)
  assert.match(banner.title, /本机装配未完成/)
  assert.equal(banner.claimsSaved, false)
  assert.ok(!banner.title.includes('已保存'), '标题不许出现「已保存」')
  assert.ok(!banner.detail.includes('已保存'), '说明不许出现「已保存」')
  core.dispose()
})

test('中断态（负例）：端口抛错或返回垃圾 → 失败态，不当成「没有未保存内容」', async () => {
  const throwing = await booted({
    checkpoints: {
      recoverInterruptedCheckpoints: async () => {
        throw new Error('idb 打不开')
      },
    },
  })
  const first = throwing.core.getSnapshot()
  assert.equal(first.recovery.kind, 'failed')
  assert.match(checkpoints.recoveryBanner(first.recovery).detail, /idb 打不开/)
  throwing.core.dispose()

  const garbage = await booted({ checkpoints: { recoverInterruptedCheckpoints: async () => ({}) } })
  const second = garbage.core.getSnapshot()
  assert.equal(second.recovery.kind, 'failed', '形状不对不许退化成 clear')
  garbage.core.dispose()
})

test('中断态：盘上确实没有检查点时才是 clear（空数组 = 查过且没有）', async () => {
  const { core } = await booted({ checkpoints: { recoverInterruptedCheckpoints: async () => [] } })
  const view = core.getSnapshot()
  assert.equal(view.recovery.kind, 'clear')
  assert.equal(checkpoints.unsavedCharsOf([]), 0)
  core.dispose()
})

// ---------------------------------------------------------------- 装配未完成

test('装配：端口没注入时界面如实说「未装配」，发送入口关闭且不抛异常', async () => {
  const core = coreModule.createChatScreenCore(null)
  await core.boot()
  core.actions.draftChange('还想发')
  core.actions.submit()
  core.actions.stop()
  core.actions.retry()

  const view = core.getSnapshot()
  assert.equal(view.assembly.ready, false)
  assert.ok(typeof view.assembly.reason === 'string' && view.assembly.reason.length > 0, '要说明缺什么')
  assert.equal(view.blockedReason, 'assembly-missing')
  assert.equal(view.messages.length, 0, '没端口就不许凭空造消息')
  assert.equal(view.recovery.kind, 'idle', '没端口时连检查都没跑（不是 clear）')
  core.dispose()
})

test('装配：会话读不出来时报错，不当成空会话', async () => {
  const { core } = await booted({
    loadResult: { ok: false, code: 'session-not-found', message: '没有这条会话' },
  })
  const view = core.getSnapshot()
  assert.equal(view.error?.code, 'session-not-found')
  assert.equal(view.messages.length, 0)
  assert.equal(view.blockedReason, 'session-missing', '读不到会话时不许当成「空对话可以发」')
  core.dispose()
})

test('装配：会话盘上已经没有（被删后路由残留）且壳给了降级出口 → 降级为新对话，不进 blocked 死状态', async () => {
  const missing = []
  const logs = []
  const harness = makePorts({
    sessionId: 'deleted-1',
    loadResult: { ok: false, code: 'session-not-found', message: 'session deleted-1 不在存储里' },
  })
  harness.ports.onSessionMissing = (id) => missing.push(id)
  harness.ports.log = (event, detail) => logs.push({ event, detail })
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()

  const view = core.getSnapshot()
  assert.deepEqual(missing, ['deleted-1'], '必须把缺的会话 id 交给壳去换路由')
  assert.equal(view.error, null, '错误不再占满界面（红色横幅不出现）')
  assert.notEqual(view.blockedReason, 'session-missing', '不得停在「会话还没读出来」')
  const fresh = await booted({ loadResult: { ok: true, session: null } })
  assert.equal(view.blockedReason, fresh.core.getSnapshot().blockedReason, '降级后与全新对话完全同态（只是「还没输入」，不是错误）')
  fresh.core.dispose()
  assert.equal(view.messages.length, 0)
  assert.equal(logs[0]?.event, 'chat.session-missing', '错误只留日志')
  assert.equal(logs[0]?.detail.sessionId, 'deleted-1')
  core.dispose()

  // 负向对照：壳没给降级出口时仍然失败关闭（不把读不到当成空会话）
  const { core: closed } = await booted({
    loadResult: { ok: false, code: 'session-not-found', message: '没有这条会话' },
  })
  assert.equal(closed.getSnapshot().blockedReason, 'session-missing')
  closed.dispose()

  // 只有 session-not-found 才降级：存储故障（可重试）依旧是错误态，不能悄悄换成新对话
  const storeFailure = makePorts({
    loadResult: { ok: false, code: 'session-store-failed', message: '存储坏了' },
  })
  const calledFor = []
  storeFailure.ports.onSessionMissing = (id) => calledFor.push(id)
  const failedCore = coreModule.createChatScreenCore(storeFailure.ports)
  await failedCore.boot()
  await flush()
  assert.deepEqual(calledFor, [], '存储故障不是「会话被删了」，不得降级')
  assert.equal(failedCore.getSnapshot().error?.code, 'session-store-failed')
  failedCore.dispose()
})

test('装配：load 抛错也落成错误态（不炸屏幕）', async () => {
  const { core } = await booted({ loadThrows: true })
  const view = core.getSnapshot()
  assert.equal(view.error?.code, 'session-load-threw')
  assert.equal(view.messages.length, 0)
  core.dispose()
})

// ---------------------------------------------------------------- 静态约束

const listChatSources = async () => {
  const entries = await readdir(CHAT_DIR, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map((entry) => path.join(CHAT_DIR, entry.name))
}

const importSpecifiersOf = (source) =>
  [...source.matchAll(/(?:^|\n)\s*(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])

test('静态：presentation/chat 不许出现 idb / @capacitor / 网络客户端', async () => {
  const forbidden = [/^idb$/, /^idb\//, /@capacitor\//, /net\/web/, /api\/client/, /^axios$/, /node-fetch/]
  const offenders = []
  for (const file of await listChatSources()) {
    const source = await readFile(file, 'utf8')
    for (const specifier of importSpecifiersOf(source)) {
      if (forbidden.some((pattern) => pattern.test(specifier))) {
        offenders.push(`${path.basename(file)} → ${specifier}`)
      }
    }
  }
  assert.deepEqual(offenders, [], 'presentation 不许直接接存储/桥接/网络（必须注入）')
})

test('静态：presentation/chat 只能 import 特性契约的 index.ts（D01，不许深导）', async () => {
  const offenders = []
  for (const file of await listChatSources()) {
    const source = await readFile(file, 'utf8')
    for (const specifier of importSpecifiersOf(source)) {
      if (specifier.includes('src/features/') && !specifier.endsWith('/index.js')) {
        offenders.push(`${path.basename(file)} → ${specifier}`)
      }
    }
  }
  assert.deepEqual(offenders, [], '跨特性只走 index.ts')
})

test('静态：hook 只做接线（checklist：useSyncExternalStore + core.subscribe/getSnapshot）', async () => {
  const source = await readFile(path.join(CHAT_DIR, 'useChatScreen.ts'), 'utf8')
  assert.match(source, /useSyncExternalStore\(/)
  assert.match(source, /core\.subscribe/)
  assert.match(source, /core\.getSnapshot/)
  assert.match(source, /createChatScreenCore/)
  assert.ok(!/useState\s*\(/.test(source), 'hook 不许另存一份状态（否则界面与状态机会分叉）')
})

test('静态：渲染层没有自己的状态（无 useState）', async () => {
  for (const name of ['ChatWorkbench.tsx', 'ChatComposer.tsx', 'BranchSwitcher.tsx']) {
    const source = await readFile(path.join(CHAT_DIR, name), 'utf8')
    assert.ok(!/useState\s*\(/.test(source), `${name} 只许渲染，不许拥有独立状态`)
  }
})

test('静态：组合态必须真的挂到输入框上（不是只写注释）', async () => {
  const source = await readFile(path.join(CHAT_DIR, 'ChatComposer.tsx'), 'utf8')
  const adapter = await readFile(path.join(CHAT_DIR, 'chatPlatformAdapter.ts'), 'utf8')
  assert.match(source, /bindWebComposerKeyboard\(inputRef.current,/)
  assert.match(adapter, /addEventListener\('compositionstart', start\)/)
  assert.match(adapter, /addEventListener\('compositionend', end\)/)
  assert.match(adapter, /shouldSubmitWebEnter\(/)
  assert.match(source, /onSubmitEditing=\{nativeSubmit \? (?:props\.onSubmit|handleSubmit) : undefined\}/)
  assert.doesNotMatch(source, /onKeyPress=/)
})

test('Web 回车设置区分选词、普通回车、修饰键和只换行', () => {
  const enter = { key: 'Enter', keyCode: 13 }
  const submit = (mode, event = enter, composing = false) => ime.shouldSubmitWebEnter(mode, event, composing)
  assert.equal(submit('enter-send'), true)
  assert.equal(submit('enter-send', enter, true), false)
  assert.equal(submit('enter-send', { ...enter, isComposing: true }), false)
  assert.equal(submit('enter-send', { ...enter, keyCode: 229 }), false)
  assert.equal(submit('enter-send', { ...enter, shiftKey: true }), false)
  assert.equal(submit('enter-send', { ...enter, ctrlKey: true }), false)
  assert.equal(submit('modifier-send'), false)
  assert.equal(submit('modifier-send', { ...enter, ctrlKey: true }), true)
  assert.equal(submit('modifier-send', { ...enter, key: 'NumpadEnter', metaKey: true }), true)
  assert.equal(submit('button-only', { ...enter, metaKey: true }), false)
})

test('静态：testID 与 ui-native 的管理表不撞号，且全部由 testId()/itemTestId() 派生', async () => {
  const collect = (node, out = []) => {
    if (typeof node === 'string') {
      out.push(node)
      return out
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node)) {
        collect(value, out)
      }
    }
    return out
  }
  const managed = new Set(collect(testIDs.TEST_IDS))
  for (const [key, value] of Object.entries(chatIds.CHAT_WORKBENCH_IDS)) {
    const built = value
    assert.equal(typeof built, 'string')
    assert.ok(built.startsWith('w8.chat.'), `${key} 必须由 testId('chat', …) 派生`)
    assert.ok(!managed.has(built), `${key}（${built}）与 TEST_IDS 撞号`)
  }
  assert.ok(chatIds.chatInterruptedRowId('a1').startsWith('w8.chat.interruptedRow.'))
  assert.ok(!managed.has(chatIds.chatInterruptedRowId('a1')))
})

test('静态：flash-list 尚未安装 → 允许本地声明；装了真包 → 必须删掉本地声明', async () => {
  const installed = existsSync(path.join(ROOT, 'apps/mobile/node_modules/@shopify/flash-list/package.json'))
  const declaration = path.join(CHAT_DIR, 'flash-list.d.ts')
  if (installed) {
    assert.ok(!existsSync(declaration), '已装 @shopify/flash-list，本地声明会遮蔽官方类型，必须删除')
    return
  }
  assert.ok(existsSync(declaration), '未装 @shopify/flash-list 时必须保留最小声明，否则 tsc 整片假红')
  const source = await readFile(declaration, 'utf8')
  assert.match(source, /declare module '@shopify\/flash-list'/)
})

test('模型：分支 chip 只给可见路径上的兄弟，被切走的不占界面位置', () => {
  const chips = model.branchChipsOf(branchSession('a2'))
  assert.equal(chips.length, 1)
  assert.equal(chips[0].messageId, 'a2')
  assert.equal(chips[0].index, 2)
  assert.equal(chips[0].total, 2)
  assert.deepEqual(chips[0].siblingIds, ['a1', 'a2'])
  assert.deepEqual(model.branchChipsOf(null), [], '没有会话就没有切换器')
})

test('模型：会话消息 → 界面消息时，回复只取文本块（与 getReplyText 同口径）', () => {
  const session = linearSession({
    messages: [
      userMessage('u1', '问题', null, 'a1'),
      {
        ...reply('a1', '', 'u1'),
        blocks: [
          { type: 'text', text: '前半' },
          { type: 'file', id: 'f1', name: 'a.png' },
          { type: 'text', text: '后半' },
        ],
      },
    ],
  })
  const items = model.toMessageItems(session)
  assert.equal(items[1].text, '前半后半')
  assert.equal(items[0].text, '问题')
  assert.equal(items[1].status, 'done')
})

test('模型：重试锚点只认失败/被停止的回答', () => {
  const items = [
    { id: 'u1', role: 'user', text: '问', status: 'done', statusLabel: null },
    { id: 'a1', role: 'assistant', text: '答', status: 'done', statusLabel: null },
    { id: 'a2', role: 'assistant', text: '答2', status: 'stopped', statusLabel: null },
  ]
  assert.equal(coreModule.retryTargetOf(items), 'a2')
  assert.equal(coreModule.retryTargetOf(items.slice(0, 2)), null)
})


test('older history pages are display-only and leave authoritative context unchanged', async () => {
  const { ports } = makePorts()
  const page = [{ id: 'older-1', role: 'user', text: 'older' }]
  ports.loadOlderHistoryPage = async () => page
  const core = coreModule.createChatScreenCore(ports)
  await core.boot()
  const authoritative = core.getSnapshot().messages
  assert.deepEqual(await core.actions.loadOlderHistoryPage(), page)
  assert.equal(core.getSnapshot().messages, authoritative)
  assert.deepEqual(core.getSnapshot().messages.map(({ id }) => id), ['u1', 'a1'])
  core.dispose()
})

 test('reasoning deltas notify the active row without publishing the workbench', async (t) => {
  let emit
  const { core } = await booted({ stream: { subscribe(listener) { emit = listener; return () => {} } } })
  t.after(core.dispose)
  core.actions.draftChange('reason')
  core.actions.submit()
  const initial = core.getSnapshot()
  let workbench = 0
  let row = 0
  t.after(core.subscribe(() => { workbench++ }))
  t.after(core.subscribeLiveMessage(() => { row++ }))
  emit({ kind: 'reasoning', text: 'first' })
  emit({ kind: 'reasoning', text: ' second' })
  assert.equal(core.getLiveReasoning().text, 'first second')
  assert.equal(core.getSnapshot(), initial)
  assert.equal(workbench, 0)
  assert.equal(row, 2)
})
