/**
 * #156 失败轮次持久化 + 可重试（回归用例）。
 *
 * 覆盖的四条（对应用户要求逐条，成对给出「失败轮次」与「成功轮次」两个对照）：
 *   ① 失败轮次**落盘**：一轮传输失败之后，盘上有那条 `status: 'error'` 的回复；
 *   ② 界面与盘上对齐：落定之后界面消息的 id 就是盘上的 id（不是界面自己造的乐观 id），
 *      失败原因挂在**那条回复自己**身上（刷新后还认得出来）；
 *   ③ 重试真的重发：点「重试」传给用例的是盘上那条回复的 id（以前传乐观 id →
 *      `chat-round-not-allowed`），并且这一轮结束后输入框**不再**停在「正在回答」；
 *   ④ 刷新后仍在：换一条全新的驱动重开同一份快照，失败轮次与成功轮次都还在，
 *      失败那条**带着失败原因**（不是只剩一个空壳状态）。
 *
 * 另有一条负例：重试被用例拒绝（并发 / 会话没了 / 目标不允许）时，占用必须解开、
 * 且原因要变成提示 —— 不静默、也不假装成功。
 *
 * 这一层能测到哪：真实用例（`src/features/chat`）+ 真实存储（sqlite 仓储 + 整库快照）
 * + 真实的展示层状态机（`chatScreenCore` / `chatScreenModel` / `chatViewModel`）。
 * `.tsx` 组件在 node 里加载不了，所以「错误卡画在哪一行」这类断言在 `ChatWorkbench` 源码里
 * 由静态检查覆盖（见 `tests/unit/w11-05-*` 的同一口径），本文件不假装测过。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { installChatEnv, loadTsModule } from '../helpers/dom-env.mjs'

installChatEnv()

const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const chat = await loadTsModule('src/features/chat/index.ts')
const coreModule = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const NOW = 1_000
const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** 一份「整库 JSON 快照」的落点：换一条新驱动、读同一份字符串 = 模拟刷新（#155 的 web 那条路同构） */
const makeSnapshotHost = () => {
  const disk = { text: null }
  return { disk, persistence: { load: async () => disk.text, save: async (text) => { disk.text = text } } }
}

const openStore = async (host) => {
  const driver = createPersistentSqliteDriver(host.persistence)
  await driver.ready()
  await applySqliteSchema(driver, { now: () => NOW })
  const repository = createSqliteSessionRepository(driver, { now: () => NOW })
  return {
    driver,
    store: {
      loadSessionSummaries: () => repository.loadSessionSummaries(),
      loadSession: (id) => repository.loadSession(id),
      saveSession: async (session) => {
        await repository.saveSession(session)
      },
    },
  }
}

const makeRegistry = () => {
  const active = new Set()
  return {
    begin: (id) => (active.has(id) ? false : (active.add(id), true)),
    end: (id) => {
      active.delete(id)
    },
    abort: () => false,
  }
}

let useCaseSeq = 0
const planPorts = {
  clock: { now: () => NOW },
  ids: { next: () => `uc-${(useCaseSeq += 1)}` },
  settings: { read: () => ({ thinking: false, search: false }) },
  model: { current: () => 'test-model' },
}

const FAILURE_TEXT = 'net::ERR_FAILED（模拟断网）'

/** 传输层：无论怎么调都抛（一轮必然失败） / 或者给一句正文（一轮成功） */
const transportOf = (mode) => ({
  stream: () => ({
    async *[Symbol.asyncIterator]() {
      if (mode === 'fail') {
        throw new Error(FAILURE_TEXT)
      }
      yield { kind: 'delta', text: '你好' }
    },
  }),
})

const roundDeps = (store, mode) => ({
  store,
  registry: makeRegistry(),
  transport: transportOf(mode),
  newCancellation: () => ({ cancelled: false, onCancel: () => () => undefined }),
  plan: planPorts,
  canContinue: () => true,
})

/**
 * 复刻 `chatScreenWiring` 的适配：`send` 只给正文、会话由装配层持有并由用例返回值更新；
 * 一轮的结局折算成 `RoundResultView`（正文取盘上那条回复）。
 */
const makePorts = (store, sessionId, mode) => {
  let current = null
  const calls = { send: [], regenerate: [] }
  const toView = (round) => {
    current = round.session
    return {
      ok: true,
      session: round.session,
      replyId: round.reply.id,
      text: '',
      status: round.status,
      errorMessage: round.reply.error === undefined ? null : round.reply.error.message,
    }
  }
  const rejected = (code, message) => ({ ok: false, code, message, retryable: true })
  return {
    calls,
    ports: {
      sessionId,
      clock: { now: () => NOW },
      ids: { next: () => `ui-${(useCaseSeq += 1)}` },
      useCases: {
        load: async () => {
          if (sessionId === null || sessionId === 'new') {
            return { ok: true, session: null }
          }
          const opened = await store.loadSession(sessionId)
          if (opened === undefined) {
            return { ok: false, code: 'session-store-failed', message: '没有这条会话' }
          }
          current = opened
          return { ok: true, session: opened }
        },
        send: async (text) => {
          calls.send.push(text)
          const result = await chat.sendRound(roundDeps(store, mode), { session: current, text, files: [] })
          return result.ok ? toView(result.value) : rejected(result.error.code, result.error.message)
        },
        stop: async () => ({ ok: true, message: null }),
        regenerate: async (messageId) => {
          calls.regenerate.push(messageId)
          if (current === null) {
            return rejected('chat-no-session', '还没有会话')
          }
          const result = await chat.regenerateRound(roundDeps(store, mode), { sessionId: current.id, messageId })
          return result.ok ? toView(result.value) : rejected(result.error.code, result.error.message)
        },
        switchVersion: async () => rejected('chat-round-not-allowed', '用例里没接切版本'),
      },
    },
  }
}

const diskMessages = async (store) => {
  const summaries = await store.loadSessionSummaries()
  const head = summaries[0]
  if (head === undefined) {
    return []
  }
  const session = await store.loadSession(head.id)
  return session === undefined ? [] : session.messages
}

const viewMessages = (core) =>
  core.getSnapshot().messages.map((message) => ({
    id: message.id,
    role: message.role,
    status: message.status,
    error: message.error,
  }))

test('#156 失败轮次：落盘、界面 id 对齐盘上、重试真的重发、刷新后带着失败原因仍在', async () => {
  const host = makeSnapshotHost()
  const live = await openStore(host)
  const harness = makePorts(live.store, 'new', 'fail')
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()

  // ── 一轮（新对话的第一条）必然失败 ─────────────────────────────
  core.actions.draftChange('这条会失败')
  core.actions.submit()
  await flush()
  await live.driver.flush()

  const onDisk = await diskMessages(live.store)
  assert.equal(onDisk.length, 2, '失败轮次必须落盘（提问 + 那条失败的回复）')
  const failed = onDisk.at(-1)
  assert.equal(failed.role, 'assistant')
  assert.equal(failed.status, 'error', '失败的回复以 error 终态落盘，不许写成 done')

  // ── 界面必须与盘上同一份事实（id 与失败原因） ─────────────────
  const shown = viewMessages(core)
  assert.deepEqual(
    shown.map((message) => message.id),
    onDisk.map((message) => message.id),
    '落定之后界面消息 id 必须是盘上的 id（以前留下的是界面自造的乐观 id）'
  )
  assert.equal(shown.at(-1).status, 'error')
  assert.equal(shown.at(-1).error?.message, FAILURE_TEXT, '失败原因要挂在失败那条回复自己身上')
  assert.equal(core.getSnapshot().streaming, false, '一轮落定后不能还显示「正在回答」')

  // ── 重试：锚点必须是盘上那条回复，并且真的重发 ────────────────
  const retryId = shown.at(-1).id
  assert.equal(retryId, failed.id, '界面上失败气泡的 id 就是盘上那条失败回复的 id')
  core.actions.retry(retryId)
  await flush()
  assert.deepEqual(harness.calls.regenerate, [failed.id], '重试必须拿盘上的 id 去重新生成')
  const afterRetry = core.getSnapshot()
  assert.equal(afterRetry.streaming, false, '重试这一轮跑完之后不能把输入框钉在「正在回答」')
  assert.equal(afterRetry.error ?? null, null, '重试这一轮照常跑完，不该挂一条「被拒绝」的提示')

  // ── 刷新（换一条驱动读同一份快照）───────────────────────────
  await live.driver.flush()
  const reloaded = await openStore(host)
  const boot = makePorts(reloaded.store, (await diskMessages(reloaded.store)).length === 0 ? 'new' : (await reloaded.store.loadSessionSummaries())[0].id, 'fail')
  const booted = coreModule.createChatScreenCore(boot.ports)
  await booted.boot()
  await flush()
  const afterReload = viewMessages(booted)
  assert.equal(afterReload.length, 2, '刷新之后失败轮次仍在（不是空列表）')
  assert.equal(afterReload.at(-1).status, 'error', '刷新之后失败态仍在')
  assert.equal(afterReload.at(-1).error?.message, FAILURE_TEXT, '刷新之后失败原因仍在（不是只剩一个空壳状态）')
})

test('#156 对照组：成功轮次照旧落盘、刷新后仍在，且不会被标成失败', async () => {
  const host = makeSnapshotHost()
  const live = await openStore(host)
  const harness = makePorts(live.store, 'new', 'ok')
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()
  core.actions.draftChange('这条会成功')
  core.actions.submit()
  await flush()
  await live.driver.flush()

  const onDisk = await diskMessages(live.store)
  const done = onDisk.at(-1)
  assert.equal(done.status, 'done', '成功轮次照旧以 done 落盘')
  const shown = viewMessages(core)
  assert.deepEqual(shown.map((message) => message.id), onDisk.map((message) => message.id))
  assert.equal(shown.at(-1).status, 'done')
  assert.equal(shown.at(-1).error ?? null, null, '成功那条不许挂错误（失败不能被伪装成成功，反之亦然）')

  const reloaded = await openStore(host)
  const head = (await reloaded.store.loadSessionSummaries())[0]
  const boot = makePorts(reloaded.store, head.id, 'ok')
  const booted = coreModule.createChatScreenCore(boot.ports)
  await booted.boot()
  await flush()
  const afterReload = viewMessages(booted)
  assert.equal(afterReload.length, 2, '刷新之后成功轮次仍在')
  assert.equal(afterReload.at(-1).status, 'done')
})

test('#156 负例：界面给的 id 在盘上找不到时，重试回落到盘上那条真实失败回复（不是死按钮）', async () => {
  const host = makeSnapshotHost()
  const live = await openStore(host)
  const harness = makePorts(live.store, 'new', 'fail')
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()
  core.actions.draftChange('这条会失败')
  core.actions.submit()
  await flush()
  await live.driver.flush()

  const failed = (await diskMessages(live.store)).at(-1)
  // 拿一个盘上不存在的 id（乐观记录 / 旧列表残留）去重试
  core.actions.retry('ui-ghost')
  await flush()
  assert.deepEqual(
    harness.calls.regenerate,
    [failed.id],
    '盘上找不到的 id 不许直接丢给用例（那正是 chat-round-not-allowed 的来源），要回落到盘上那条失败回复'
  )
  const snapshot = core.getSnapshot()
  assert.equal(snapshot.streaming, false, '这一轮跑完之后输入框不能停在「正在回答」')
  assert.equal(snapshot.notice ?? null, null, '回落到真实目标后这一轮照常执行，不该挂「被拒绝」的提示')
})

test('#156 负例：重试被用例拒绝时，占用必须解开并给出原因（不许卡在「正在回答」）', async () => {
  const host = makeSnapshotHost()
  const live = await openStore(host)
  const harness = makePorts(live.store, 'new', 'fail')
  const core = coreModule.createChatScreenCore(harness.ports)
  await core.boot()
  await flush()
  core.actions.draftChange('这条会失败')
  core.actions.submit()
  await flush()
  await live.driver.flush()
  const before = viewMessages(core).map((message) => message.status)

  // 让「重新生成」这一轮被用例拒绝（并发被占 / 目标不允许 / 会话没了都归这一类）
  harness.ports.useCases.regenerate = async () => ({
    ok: false,
    code: 'chat-round-not-allowed',
    message: '这条回答已经不能重新生成了',
    retryable: false,
  })
  core.actions.retry()
  await flush()
  const snapshot = core.getSnapshot()
  assert.equal(snapshot.streaming, false, '被拒的一轮必须解开占用（以前会一直显示「正在回答，先停止再发送」）')
  assert.equal(snapshot.error?.code, 'chat-round-not-allowed', '被拒的原因要变成提示（工作台级 error 承载），不许静默')
  assert.deepEqual(
    viewMessages(core).map((message) => message.status),
    before,
    '被拒的一轮不改消息状态（既不假装成功，也不凭空多一条记录）'
  )
})
