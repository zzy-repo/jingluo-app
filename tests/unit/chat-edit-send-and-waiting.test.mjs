/**
 * 聊天页两处交互缺陷的回归用例（逻辑层）：
 *   ① 编辑一条已发出的提问后按发送 —— 必须**真的发出**（改提问 + 立刻按改后的提问重来一轮 +
 *      落盘 + 退出编辑态），不能只改消息树然后停在那儿；
 *   ② 「正在回答」那块 UI 的落点 —— 判据必须是「这一轮在飞的那条回复」，不能是
 *      「某条消息的状态 === streaming」（占位回复先落 pending，首字一到正文又不再为空，
 *      两头一夹，用户真正在等的那几秒里它一次都不出现）。
 *
 * 能测到哪一层：`.ts` 逻辑模块（chatScreenCore / chatScreenModel）由 node 直接加载并驱动；
 * `.tsx`（ChatWorkbench 里那段 `waiting` 的渲染）在 node 里不可加载（无 RN 运行时），
 * 它在渲染层只做一件事 —— 把等待提示画在 `view.streamingMessageId` 那条下面，**未验证**。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { reply, userMessage } from '../helpers/chat-message-fixtures.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const coreModule = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const pureMessages = await loadTsModule('src/services/chat/pureMessages.ts')

const flush = () => new Promise((resolve) => setImmediate(resolve))

/** 直线会话：一问一答（u1 → a1） */
const linearSession = () => ({
  id: 's1',
  title: '示例会话',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [userMessage('u1', '什么是鲸落？', null, 'a1'), reply('a1', '鲸落是鲸鱼尸体沉入海底形成的生态系统。', 'u1')],
})

const emptySession = () => ({ id: 's1', title: '新对话', createdAt: 1_000, updatedAt: 1_000, messages: [] })

/**
 * 「编辑落定后」盘上那条会话的**真实形状**：用真源 `appendBranch` 造，不手搓树。
 *
 * `planEdit`（`pure/chatPlans.ts:149`）做的就是 `appendBranch(session, 原提问的父节点, [新提问, pending 回复])`：
 * 父节点是 null 时 `rootMessageId` 会换成新提问（u2），u1 退成同父兄弟（版本 1/2），
 * 可见路径因此是 `u2 → a2` —— 也就是「改后的提问 + 新回答」，旧问答都还在，只是不在可见路径上。
 */
const editedSession = (answerText = '鲸落是深海绿洲。') =>
  pureMessages.appendBranch(linearSession(), null, [
    userMessage('u2', '改后的问题：鲸落是什么？', null),
    reply('a2', answerText, 'u2'),
  ])

const roundOk = (session, text, status = 'done') => ({
  ok: true,
  session,
  replyId: 'a2',
  text,
  status,
  errorMessage: null,
})

const roundRejected = (code = 'chat-round-not-allowed') => ({
  ok: false,
  code,
  message: '这条消息不是可编辑的提问',
  retryable: false,
})

/**
 * 端口工厂：全部依赖注入，用例返回的结论由测试自己决定。
 * `edit` 是**可选**用例（装配层没接时界面要如实提示没落盘），所以这里按需挂。
 */
const makePorts = (options = {}) => {
  let now = 10_000
  let sequence = 0
  const calls = { load: 0, send: [], edit: [], regenerate: [], switchVersion: [] }
  const pendingEdits = []
  const pendingSends = []

  const ports = {
    sessionId: 's1',
    clock: { now: () => now },
    ids: { next: () => `gen-${(sequence += 1)}` },
    useCases: {
      load: async () => {
        calls.load += 1
        return options.loadResult ?? { ok: true, session: linearSession() }
      },
      send: (text) => {
        calls.send.push(text)
        return new Promise((resolve) => pendingSends.push(resolve))
      },
      stop: async () => ({ ok: true, message: null }),
      regenerate: async (messageId) => {
        calls.regenerate.push(messageId)
        return roundOk(linearSession(), '答')
      },
      switchVersion: async (messageId) => {
        calls.switchVersion.push(messageId)
        return { ok: true, session: linearSession() }
      },
      ...(options.withoutEdit === true
        ? {}
        : {
            edit: (input) => {
              calls.edit.push({ messageId: input.messageId, content: input.content })
              return new Promise((resolve) => pendingEdits.push(resolve))
            },
          }),
    },
  }

  return {
    ports,
    calls,
    advance: (ms) => {
      now += ms
      return now
    },
    resolveEdit: (result) => {
      const next = pendingEdits.shift()
      assert.ok(next, '没有在飞的编辑请求')
      next(result)
    },
    resolveSend: (result) => {
      const next = pendingSends.shift()
      assert.ok(next, '没有在飞的发送请求')
      next(result)
    },
  }
}

const booted = async (options) => {
  const harness = makePorts(options)
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()
  return { core, harness }
}

// ------------------------------------------------ ① 编辑后按发送必须真的发出

test('编辑：按发送要走「改提问 + 立刻重来一轮」的用例，并进入「正在回答」', async () => {
  const { core, harness } = await booted()
  assert.equal(core.getSnapshot().editing.messageId, null, '初始不在编辑态')

  core.actions.beginEdit('u1')
  assert.equal(core.getSnapshot().editing.messageId, 'u1')
  assert.equal(core.getSnapshot().editing.canSend, true, '草稿非空 + 没有在飞的一轮 → 可提交')

  core.actions.changeEditDraft('改后的问题：鲸落是什么？')
  core.actions.commitEdit('u1', '改后的问题：鲸落是什么？')

  assert.deepEqual(
    harness.calls.edit,
    [{ messageId: 'u1', content: '改后的问题：鲸落是什么？' }],
    '提交编辑必须调用「改提问」用例（不是只改内存文本）'
  )
  const running = core.getSnapshot()
  assert.equal(running.streaming, true, '编辑提交后必须真的开一轮：界面要能切成「停止」')
  assert.equal(running.blockedReason, 'streaming')
  assert.equal(running.editing.messageId, 'u1', '这一轮落定之前编辑态保持（用户改的字还在）')

  harness.resolveEdit(roundOk(editedSession(), '鲸落是深海绿洲。'))
  await flush()

  const settled = core.getSnapshot()
  assert.equal(settled.streaming, false)
  assert.equal(settled.editing.messageId, null, '落定后编辑态必须退出')
  assert.equal(settled.messages.length, 2)
  assert.equal(settled.messages[0].role, 'user')
  assert.equal(settled.messages[0].text, '改后的问题：鲸落是什么？', '列表里是改后的提问')
  assert.equal(settled.messages[1].role, 'assistant')
  assert.equal(settled.messages[1].text, '鲸落是深海绿洲。', '改后的提问真的得到了回答（这是缺陷①的要害）')
  assert.equal(settled.messages[1].status, 'done')
  core.dispose()
})

test('编辑：初次落盘即显示新分支，增量无需等待整轮结束', async () => {
  const harness = makePorts()
  let sendDelta
  let finishEdit
  let editCount = 0
  const core = coreModule.createChatScreenCore({
    ...harness.ports,
    stream: {
      subscribe(listener) {
        sendDelta = listener
        return () => { sendDelta = undefined }
      },
    },
    useCases: {
      ...harness.ports.useCases,
      edit: async ({ onInitialPersisted }) => {
        editCount += 1
        return new Promise((resolve) => {
          finishEdit = resolve
          const session = editedSession('')
          const pending = { ...session, messages: session.messages.map((message) =>
            message.id === 'a2' ? { ...message, status: 'pending', blocks: [] } : message) }
          onInitialPersisted?.(pending, 'a2')
        })
      },
    },
  })
  await core.boot()
  core.actions.beginEdit('u1')
  core.actions.commitEdit('u1', '改后的问题：鲸落是什么？')
  assert.equal(editCount, 1)
  assert.equal(core.getSnapshot().editing.messageId, null)
  assert.equal(core.getSnapshot().messages[0].id, 'u2')
  assert.equal(core.getSnapshot().streamingMessageId, 'a2')
  sendDelta({ kind: 'text', text: '鲸落' })
  harness.advance(80)
  sendDelta({ kind: 'text', text: '是深海' })
  assert.match(core.getLiveMessage()?.text ?? '', /鲸落/)
  assert.equal(core.getSnapshot().streaming, true)
  finishEdit(roundOk(editedSession(), '鲸落是深海绿洲。'))
  await flush()
  assert.equal(core.getSnapshot().messages[1].id, 'a2')
  assert.equal(core.getSnapshot().messages[1].text, '鲸落是深海绿洲。')
  assert.equal(core.getSnapshot().streaming, false)
  core.dispose()
})

test('编辑（负例）：在飞的一轮没落定时不许再开一轮，编辑态与草稿都保住', async () => {
  const { core, harness } = await booted()
  core.actions.beginEdit('u1')
  core.actions.changeEditDraft('改后的问题')
  // 编辑框开着的时候先发了一条新消息（「编辑中触发回答」那一档）
  core.actions.draftChange('另一句话')
  core.actions.submit()
  assert.equal(core.getSnapshot().streaming, true)

  core.actions.commitEdit('u1', '改后的问题')
  assert.deepEqual(harness.calls.edit, [], '在飞时再提交编辑不许并发出第二轮')
  assert.equal(core.getSnapshot().editing.messageId, 'u1', '被挡下时编辑态必须保持，不能把用户改的字丢掉')
  assert.equal(core.getSnapshot().editing.draft, '改后的问题')
  assert.equal(core.getSnapshot().error?.code, 'chat-round-busy', '要给出原因，不许静默')

  // 那一轮落定后，编辑态由整段重灌清掉（不会卡在「编辑中」）
  harness.resolveSend(roundOk(linearSession(), '答'))
  await flush()
  assert.equal(core.getSnapshot().editing.messageId, null)
  assert.equal(core.getSnapshot().streaming, false)
  core.dispose()
})

test('编辑（负例）：用例拒绝时编辑态保持、列表不动、原因可见', async () => {
  const { core, harness } = await booted()
  core.actions.beginEdit('u1')
  core.actions.changeEditDraft('改后的问题')
  core.actions.commitEdit('u1', '改后的问题')
  harness.resolveEdit(roundRejected())
  await flush()

  const view = core.getSnapshot()
  assert.equal(view.editing.messageId, 'u1', '拒绝了就不是改完了：编辑态保持')
  assert.equal(view.streaming, false, '被拒后不许把界面卡在「正在回答」')
  assert.equal(view.messages.length, 2, '这一轮没有产生任何新消息，列表不许变')
  assert.equal(view.messages[0].text, '什么是鲸落？', '盘上没改，界面也不许装作改了')
  assert.equal(view.error?.code, 'chat-round-not-allowed')
  core.dispose()
})

test('编辑（负例）：空内容不提交、不调用例', async () => {
  const { core, harness } = await booted()
  core.actions.beginEdit('u1')
  core.actions.changeEditDraft('   ')
  core.actions.commitEdit('u1', '   ')
  assert.deepEqual(harness.calls.edit, [], '空内容不许发出去')
  assert.equal(core.getSnapshot().editing.messageId, 'u1', '空内容也不关编辑框')
  core.dispose()
})

test('编辑：装配层没有「改提问」用例时，只改内存并明说没落盘（不假装保存成功）', async () => {
  const { core } = await booted({ withoutEdit: true })
  core.actions.beginEdit('u1')
  core.actions.changeEditDraft('改后的问题')
  core.actions.commitEdit('u1', '改后的问题')

  const view = core.getSnapshot()
  assert.equal(view.messages[0].text, '改后的问题')
  assert.equal(view.editing.messageId, null, '没有落库通道时退出编辑态')
  assert.equal(view.error?.code, 'chat-edit-not-persisted')
  core.dispose()
})

test('编辑后紧接着发送：接续操作不丢消息、不串台', async () => {
  const { core, harness } = await booted()
  core.actions.beginEdit('u1')
  core.actions.commitEdit('u1', '改后的问题')
  harness.resolveEdit(roundOk(editedSession(), '鲸落是深海绿洲。'))
  await flush()
  assert.equal(core.getSnapshot().messages.length, 2)

  // 紧接着再发一条新消息：草稿通道没被编辑态污染
  core.actions.draftChange('再问一句')
  core.actions.submit()
  assert.deepEqual(harness.calls.send, ['再问一句'])
  const view = core.getSnapshot()
  assert.equal(view.messages.length, 4, '改后的提问与回答都还在，新的一问一答追加在后')
  assert.equal(view.messages[0].text, '改后的问题：鲸落是什么？', '落定后以盘上那条为准')
  assert.equal(view.messages[1].text, '鲸落是深海绿洲。')
  assert.equal(view.messages[2].text, '再问一句')
  harness.resolveSend(roundOk(linearSession(), '答'))
  await flush()
  core.dispose()
})

// ------------------------------------------------ ② 「正在回答」的落点

test('正在回答：占位回复还是 pending 时就要指出「本轮在飞的是哪一条」', async () => {
  const { core, harness } = await booted({ loadResult: { ok: true, session: emptySession() } })
  assert.equal(core.getSnapshot().streamingMessageId, null, '还没发东西 → 没有落点')

  core.actions.draftChange('什么是鲸落？')
  core.actions.submit()
  const view = core.getSnapshot()
  const placeholder = view.messages[1]
  assert.equal(placeholder.role, 'assistant')
  assert.equal(placeholder.status, 'pending', '占位回复先落 pending（首字未到）')
  assert.equal(placeholder.text, '')
  assert.equal(
    view.streamingMessageId,
    placeholder.id,
    '「正在回答」必须落在这一条上 —— 这正是缺陷②：按旧判据（status === streaming）这里拿不到落点，等待提示不出现'
  )

  harness.resolveSend(roundOk(linearSession(), '鲸落是深海绿洲。'))
  await flush()
  assert.equal(core.getSnapshot().streamingMessageId, null, '落定后不许再指认任何一条「正在生成」')
  core.dispose()
})

test('正在回答：没有在飞的一轮时，盘上残留的非终态消息不会被当成「正在回答」', async () => {
  const stuck = linearSession()
  stuck.messages = [stuck.messages[0], reply('a1', '写了一半的回答', 'u1', 'streaming')]
  const { core } = await booted({ loadResult: { ok: true, session: stuck } })

  const view = core.getSnapshot()
  assert.equal(view.messages[1].status, 'streaming', '盘上确实是一条 streaming 的回复（上次被杀进程留下的）')
  assert.equal(view.streamingMessageId, null, '但这一轮并不在飞 → 不许在它下面挂「正在回答」')
  core.dispose()
})

test('正在回答：编辑 / 重新生成这一档也必须有落点判据（列表里没有占位消息）', async () => {
  const { core } = await booted()
  core.actions.beginEdit('u1')
  core.actions.commitEdit('u1', '改后的问题')
  const running = core.getSnapshot()
  assert.equal(running.streaming, true)
  assert.equal(
    running.streamingMessageId,
    null,
    '编辑这一轮在盘上新建回复、列表里没有占位行 —— 由 composer 的「停止」与提示条承担状态，不许挂在错的消息下',
  )
  core.dispose()
})

test('停止：编辑这一轮没有承载消息时，按停止也要立刻解除占用（不许卡在「正在回答」）', async () => {
  const { core, harness } = await booted()
  core.actions.beginEdit('u1')
  core.actions.changeEditDraft('改后的问题')
  core.actions.commitEdit('u1', '改后的问题')
  assert.equal(core.getSnapshot().streaming, true)

  core.actions.stop()
  const stopped = core.getSnapshot()
  assert.equal(stopped.streaming, false, '按了停止就必须立刻解除占用，否则输入区一直停在「正在回答」')
  assert.notEqual(stopped.blockedReason, 'streaming', '解除占用之后不许再报「正在回答」')
  assert.equal(stopped.editing.messageId, 'u1', '编辑态仍在：用户要么再按一次，要么取消')

  // 上游的取消已经发出（不改变界面结论）；之后这一轮真正落定仍然整段重灌
  harness.resolveEdit(roundOk(editedSession(), '鲸落是深海绿洲。'))
  await flush()
  assert.equal(core.getSnapshot().editing.messageId, null)
  core.dispose()
})
