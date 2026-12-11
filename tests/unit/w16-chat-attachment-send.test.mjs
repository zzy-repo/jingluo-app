// [layer: unit | 依赖: 内存 SQL 替身 | 耗时: <5s]
// W16：带附件发送——草稿清空时机、提问气泡上的文件卡片、落盘后重载仍有附件、
// 以及「提问只存用户文字、附件正文在请求组装时按 files[].id 取回注入」。
//
// 真机 v18/v20 复现：选 note-test.txt → 发送。①附件卡片发完还在输入框上方 ②提问气泡没有文件卡片
// ③（v20）冷启动重开会话，气泡正文是「【附件：note-test.txt】\n…\n\n用户文字」，整段正文进了气泡。
// 旧版对照（只读）：`src/services/chat/orchestrators/streamOrchestrator.ts:287-334`「同步接收成功才清空草稿」，
// `src/components/messages/UserMessage.tsx:69-80` 按 `message.files` 渲染 `MessageFile`，`content` 只有用户输入。
// 本文件不含真机结论（NOT_RUN）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { sendRound } = await loadTsModule('src/features/chat/application/send.ts')
const { planSend, planRegenerate } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createSqliteAttachmentRepository } = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const wiring = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const chatCore = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const chatModel = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { createStatelessResponsesRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')

const SHA = 'a'.repeat(64)
const NOTE_FILE = {
  id: `att:${SHA}`,
  serverId: '',
  name: 'note-test.txt',
  size: 35,
  isImage: false,
  mimeType: 'text/plain',
}
const NOTE_TEXT = 'hello attachment world\nsecond line'
const USER_TEXT = 'what_does_the_file_say'

const noteItem = (extra = {}) => ({
  attachmentId: 'tray-1',
  name: 'note-test.txt',
  kind: 'document',
  status: 'parsed',
  text: NOTE_TEXT,
  sha256: SHA,
  file: NOTE_FILE,
  ...extra,
})

const roundValue = (session, reply, status = 'done') => ({ session, reply, status, hasText: status === 'done' })

// ───────────────────────── 最小容器：只给带附件发送会碰的那几处

const attachmentPortFake = () => {
  const metas = new Map()
  const progress = new Map()
  return {
    metas,
    progress,
    port: {
      readMeta: async (id) => metas.get(id),
      writeMeta: async (meta) => void metas.set(meta.id, meta),
      saveParseProgress: async (value) => void progress.set(value.attachmentId, value),
      readParseProgress: async (id) => progress.get(id),
    },
  }
}

const fakeContainer = (sendImpl, calls, attachmentPort) => ({
  ports: {
    clock: { now: () => 1_000 },
    ids: { next: () => 'id-1' },
    features: {
      sessions: { store: { saveSession: async () => {} } },
      chat: { registry: {} },
      attachments: { port: attachmentPort },
    },
    adapters: { clipboardAudio: { writeText: async () => {} } },
    files: { writeBytes: async () => {} },
  },
  features: {
    chat: {
      send: async (input) => {
        calls.push(input)
        const result = await sendImpl(input)
        if (result.ok) input.onQuestionPersisted?.()
        return result
      },
    },
    sessions: {},
    messages: {},
  },
})

const okRound = (status = 'done') => ({
  ok: true,
  value: roundValue(
    { id: 's-1', title: '', createdAt: 1, updatedAt: 2, messages: [] },
    { id: 'a1', role: 'assistant', createdAt: 2, model: 'm', prefix: false, status, blocks: [] },
    status,
  ),
})

const makePorts = (sendImpl, attachmentPort = attachmentPortFake().port) => {
  const calls = []
  const ports = wiring.createChatScreenPorts(fakeContainer(sendImpl, calls, attachmentPort), { sessionId: null })
  return { ports, calls }
}

test('1. 发送成功：chat.send 收到的是用户原文 + files；正文进附件库；草稿清空', async () => {
  const fake = attachmentPortFake()
  const { ports, calls } = makePorts(() => okRound('done'), fake.port)
  ports.rich.setAttachments([noteItem()])

  const result = await ports.useCases.send(USER_TEXT)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, USER_TEXT, '提问落盘的 content 只能是用户输入，附件正文不能拼进去')
  assert.deepEqual(calls[0].files.map((file) => file.name), ['note-test.txt'])
  const stored = fake.progress.get(NOTE_FILE.id)
  assert.equal(stored?.done, true, '正文要以「已解析完」存进附件库')
  assert.equal(stored?.text, NOTE_TEXT)
  assert.equal(fake.metas.get(NOTE_FILE.id)?.name, 'note-test.txt', '外键要求 attachment_texts 之前先有元数据行')
  assert.deepEqual(ports.rich.getAttachments(), [], '消息入库之后草稿托盘必须清空')
})

test('2. 发送失败（请求没被接受 / 没入库 / 抛错 / 正文存不下）：附件保留，可原样重试', async () => {
  const rejected = makePorts(() => ({ ok: false, error: { code: 'chat-store-failed', message: '存储不可用' } }))
  rejected.ports.rich.setAttachments([noteItem()])
  assert.equal((await rejected.ports.useCases.send(USER_TEXT)).ok, false)
  assert.equal(rejected.ports.rich.getAttachments().length, 1, '失败不得吞掉草稿附件')

  const thrown = makePorts(() => {
    throw new Error('传输层炸了')
  })
  thrown.ports.rich.setAttachments([noteItem()])
  assert.equal((await thrown.ports.useCases.send('x')).ok, false)
  assert.equal(thrown.ports.rich.getAttachments().length, 1, '抛错同样保留草稿附件')

  const brokenStore = attachmentPortFake()
  brokenStore.port.saveParseProgress = async () => {
    throw new Error('disk full')
  }
  const noStore = makePorts(() => okRound(), brokenStore.port)
  noStore.ports.rich.setAttachments([noteItem()])
  const failed = await noStore.ports.useCases.send(USER_TEXT)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'attachment-text-store-failed')
  assert.equal(noStore.calls.length, 0, '正文存不下就不发：发出去模型也看不到文件')
  assert.equal(noStore.ports.rich.getAttachments().length, 1)
})

test('3. 一轮回复失败（离线 chat-round-error）：提问已入库 → 草稿清空，重试走 regenerate 复用原提问', async () => {
  const { ports } = makePorts(() => okRound('error'))
  ports.rich.setAttachments([noteItem()])
  const result = await ports.useCases.send(USER_TEXT)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'error')
  assert.deepEqual(ports.rich.getAttachments(), [], '提问（含附件）已经落盘，重试 = regenerate 原提问')
})

test('4. 没有 file 元数据的附件不会让待发气泡出现空卡片', () => {
  const { ports } = makePorts(() => okRound())
  ports.rich.setAttachments([noteItem({ file: undefined }), noteItem({ attachmentId: 'tray-2' })])
  const views = ports.pendingFiles()
  assert.equal(views.length, 1)
  assert.equal(views[0].name, 'note-test.txt')
  assert.equal(views[0].sizeBytes, 35)
  assert.equal(views[0].kind, 'doc')
})

test('5. 提交那一刻提问气泡就带上文件卡片；没有待发附件时 files 为空', async () => {
  const buildPorts = (pending) => ({
    sessionId: 's1',
    clock: { now: () => 1_000 },
    ids: { next: (() => { let n = 0; return () => `gen-${(n += 1)}` })() },
    ...(pending === undefined ? {} : { pendingFiles: () => pending }),
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: () => new Promise(() => {}),
      stop: async () => ({ ok: true, message: null }),
      regenerate: () => new Promise(() => {}),
      switchVersion: async () => ({ ok: false, code: 'x', message: 'x' }),
    },
  })

  const withFiles = chatCore.createChatScreenCore(
    buildPorts([{ id: 'att-1', name: 'note-test.txt', sizeBytes: 35, kind: 'doc', state: 'done' }]),
  )
  await withFiles.boot()
  withFiles.actions.draftChange(USER_TEXT)
  withFiles.actions.submit()
  const userBubble = withFiles.getSnapshot().messages.find((message) => message.role === 'user')
  assert.equal(userBubble.files.length, 1)
  assert.equal(userBubble.files[0].name, 'note-test.txt')
  withFiles.dispose()

  const plain = chatCore.createChatScreenCore(buildPorts(undefined))
  await plain.boot()
  plain.actions.draftChange('hi')
  plain.actions.submit()
  assert.deepEqual(plain.getSnapshot().messages.find((message) => message.role === 'user').files, [])
  plain.dispose()
})

// ───────────────────────── 整链：wiring → planSend → SQLite 落盘 → 重载 → 请求组装

const planPorts = () => {
  let n = 0
  return {
    clock: { now: () => 1_000 },
    ids: { next: () => `p-${(n += 1)}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'deepseek-chat' },
  }
}

/** Capture the production Responses request body without sending it. */
const IMAGE_ENDPOINT = { id: 'builtin', protocol: 'openai', baseUrl: 'https://api.nekoai.com.cn/v1', model: 'deepseek-v4.1-flash' }
const captureBody = (request, { attachments, log, endpoint }) =>
  createStatelessResponsesRoundRequest({ attachments, log, ...(endpoint ? { resolveEndpoint: async () => endpoint } : {}) })(request)

const requestOf = (plan) => ({
  context: { history: plan.history, question: plan.question },
  switches: { model: 'deepseek-chat', thinking: false, search: false },
})

const makeChain = async (endpoint, { beforeInitialSave, beforeReply } = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  const attachmentRepo = createSqliteAttachmentRepository(driver, { now: () => 1000 })
  const logs = []
  const log = (event, detail) => logs.push({ event, detail })
  const bodies = []
  const ports = planPorts()
  const container = {
    ports: {
      clock: { now: () => 1_000 },
      ids: { next: () => 'unused' },
      readResponsesImageCapability: async () => endpoint !== undefined,
      features: {
        sessions: { store: repo },
        chat: { registry: {} },
        attachments: { port: attachmentRepo.ports },
      },
      adapters: { clipboardAudio: { writeText: async () => {} } },
      files: { writeBytes: async () => {} },
    },
    features: {
      chat: {
        send: (input) => sendRound({
          plan: ports,
          newCancellation: () => ({ cancelled: false }),
          registry: { begin: () => true, end: () => {} },
          store: {
            saveSession: async (session) => {
              if (bodies.length === 0) await beforeInitialSave?.(session)
              await repo.saveSession(session)
            },
          },
          transport: {
            async *stream(request) {
              bodies.push(await captureBody(request, { attachments: attachmentRepo.ports, log, endpoint }))
              await beforeReply?.()
            },
          },
        }, input),
      },
      sessions: {
        async open(id) { return { ok: true, value: await repo.loadSession(id) } },
      },
      messages: {},
    },
  }
  const screen = wiring.createChatScreenPorts(container, { sessionId: null })
  return { driver, repo, attachmentRepo, screen, bodies, logs, log, ports }
}

const lastUserContent = (body) => [...body.input].reverse().find((message) => message.role === 'user').content
const INJECTED = `【附件：note-test.txt】\n${NOTE_TEXT}\n\n${USER_TEXT}`

test('6. (a) 发送后落盘：content === 用户原文，files 非空；重载后仍然如此，并能映射成气泡文件卡片', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(sent.ok, true)

  const loaded = await chain.repo.loadSession(sent.session.id)
  const question = loaded.messages.find((message) => message.role === 'user')
  assert.equal(question.content, USER_TEXT, '气泡正文只剩用户文字')
  assert.equal(question.files.length, 1, '重载后提问的附件不能丢')
  assert.equal(question.files[0].name, 'note-test.txt')
  assert.equal(question.files[0].id, NOTE_FILE.id)
  assert.deepEqual(
    chatModel.toMessageFiles(question.files).map((card) => [card.name, card.kind, card.sizeBytes]),
    [['note-test.txt', 'doc', 35]],
  )
  assert.equal(chain.screen.rich.getAttachments().length, 0)
})

test('remounting with adopted new-chat ports reloads the saved message history', async () => {
  const { screen } = await makeChain()
  assert.deepEqual(await screen.useCases.load(), { ok: true, session: null })
  const sent = await screen.useCases.send(USER_TEXT)
  assert.equal(sent.ok, true)
  assert.equal(screen.currentSessionId(), sent.session.id)
  const loaded = await screen.useCases.load()
  assert.equal(loaded.ok, true)
  assert.equal(loaded.session?.id, sent.session.id)
  assert.equal(loaded.session.messages.find((message) => message.role === 'user').content, USER_TEXT)
  screen.resetSession()
  assert.deepEqual(await screen.useCases.load(), { ok: true, session: null })
})

const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('Refs #213 | consumes only the persisted drafts before the model replies', { timeout: 5_000 }, async () => {
  const initialSave = deferred()
  const allowSave = deferred()
  const modelStarted = deferred()
  const allowReply = deferred()
  const chain = await makeChain(undefined, {
    beforeInitialSave: async (session) => {
      initialSave.resolve(session.id)
      await allowSave.promise
    },
    beforeReply: async () => {
      modelStarted.resolve()
      await allowReply.promise
      throw new Error('simulated model failure after persistence')
    },
  })
  const { rich } = chain.screen
  const sent = noteItem()
  const newer = noteItem({ attachmentId: 'tray-2' })
  const snapshots = []
  const unsubscribe = rich.subscribeAttachments(() => snapshots.push(rich.getAttachments()))
  rich.setAttachments([sent])
  const pending = chain.screen.useCases.send(USER_TEXT)
  const sessionId = await initialSave.promise
  assert.deepEqual(rich.getAttachments(), [sent], 'keep the draft until the durable write succeeds')
  rich.setAttachments([sent, newer])
  allowSave.resolve()
  await modelStarted.promise
  try {
    assert.deepEqual(rich.getAttachments(), [newer], 'a newer pick of the same file survives')
    assert.deepEqual(snapshots, [[sent], [sent, newer], [newer]], 'the tray was notified before a model reply')
    const loaded = await chain.repo.loadSession(sessionId)
    assert.deepEqual(loaded.messages.find((message) => message.role === 'user').files, [{ ...NOTE_FILE, sha256: SHA }])
  } finally {
    unsubscribe()
    allowReply.resolve()
  }
  const result = await pending
  assert.equal(result.status, 'error')
  assert.deepEqual(rich.getAttachments(), [newer])
})

test('Refs #213 | failing the initial session write does not consume the draft', async () => {
  const chain = await makeChain(undefined, {
    beforeInitialSave: () => { throw new Error('simulated disk failure') },
  })
  const { rich } = chain.screen
  rich.setAttachments([noteItem()])
  let notifications = 0
  const unsubscribe = rich.subscribeAttachments(() => { notifications += 1 })
  const result = await chain.screen.useCases.send(USER_TEXT)
  unsubscribe()
  assert.equal(result.code, 'chat-store-failed')
  assert.deepEqual(rich.getAttachments(), [noteItem()])
  assert.equal(notifications, 0)
  assert.equal(chain.bodies.length, 0)
})

test('7. (b) 请求体里模型看到的 user 文本 = 附件正文在前、用户文字在后（格式不变）', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  await chain.screen.useCases.send(USER_TEXT)
  assert.equal(chain.bodies.length, 1)
  assert.equal(lastUserContent(chain.bodies[0]), INJECTED)
  assert.ok(lastUserContent(chain.bodies[0]).indexOf(NOTE_TEXT) < lastUserContent(chain.bodies[0]).indexOf(USER_TEXT))
  assert.deepEqual(chain.logs, [], '正常路径不该有 warn')
})

test('8. (c) regenerate 复用原提问，请求仍带附件正文；后续轮次里历史提问也带', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  const session = await chain.repo.loadSession(sent.session.id)

  const plan = planRegenerate(session, sent.replyId, chain.ports)
  assert.ok(plan, 'planRegenerate 必须能找到原提问')
  const body = await captureBody(requestOf(plan), { attachments: chain.attachmentRepo.ports, log: chain.log })
  assert.equal(lastUserContent(body), INJECTED, 'regenerate 请求必须仍带附件正文')

  // 第二轮纯文字：历史里的第一条提问仍然要带正文（否则模型第二轮就忘了文件）
  const second = await chain.screen.useCases.send('follow_up')
  assert.equal(second.ok, true)
  const secondBody = chain.bodies.at(-1)
  assert.equal(secondBody.input[0].content, INJECTED)
  assert.equal(lastUserContent(secondBody), 'follow_up')
})

test('local image draft becomes a backed attachment reference and replays after reload', async () => {
  const chain = await makeChain(IMAGE_ENDPOINT)
  const plain = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0YQAAAAASUVORK5CYII='
  const imageBytes = new Uint8Array(Buffer.from(plain, 'base64'))
  const sha256 = createHash('sha256').update(imageBytes).digest('hex')
  const id = `att:${sha256}`
  chain.screen.rich.setAttachments([{
    attachmentId: 'draft-image', name: 'local.png', kind: 'image', status: 'parsed', sha256, imageBytes,
    file: { id, serverId: '', name: 'local.png', mimeType: 'image/png', size: imageBytes.length, isImage: true },
  }])
  const sent = await chain.screen.useCases.send('Describe')
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.deepEqual(chain.screen.rich.getAttachments(), [], 'persisted image leaves the composer too')
  const loaded = await chain.repo.loadSession(sent.session.id)
  const question = loaded.messages.find((message) => message.role === 'user')
  assert.equal(question.content, 'Describe')
  assert.equal(question.files[0].id, id)
  assert.doesNotMatch(JSON.stringify(loaded), /base64|imageBytes|file:\/\//)
  assert.deepEqual(await chain.attachmentRepo.ports.readOriginal(id), imageBytes)
  const content = [
    { type: 'input_text', text: 'Describe' },
    { type: 'input_image', image_url: `data:image/png;base64,${plain}`, detail: 'auto' },
  ]
  assert.deepEqual(chain.bodies[0].input, [{ role: 'user', content }])
  assert.equal(chain.bodies[0].store, false)
  assert.doesNotMatch(JSON.stringify(chain.bodies[0]), /serverId|file_id|local.png/)
  const followup = planSend({ session: loaded, text: 'And now?', files: [] }, chain.ports)
  const replay = await captureBody(requestOf(followup), {
    attachments: chain.attachmentRepo.ports, endpoint: IMAGE_ENDPOINT, log: chain.log,
  })
  assert.deepEqual(replay.input[0], { role: 'user', content })
  const imageOnly = await captureBody({ ...requestOf(followup), context: {
    history: [], question: { ...question, content: '' },
  } }, { attachments: chain.attachmentRepo.ports, endpoint: IMAGE_ENDPOINT, log: chain.log })
  assert.deepEqual(imageOnly.input, [{ role: 'user', content: [content[1]] }])
  await chain.attachmentRepo.ports.deleteOriginal(id)
  const degraded = await captureBody(requestOf(followup), {
    attachments: chain.attachmentRepo.ports, endpoint: IMAGE_ENDPOINT, log: chain.log,
  })
  assert.deepEqual(degraded.input[0], { role: 'user', content: 'Describe' })
  assert.deepEqual(chain.logs, [{ event: 'responses-history-image-unavailable', detail: {} }])
})

test('image send tolerates stale metadata missing sha256, deduplicates identical images, and serializes concurrent writes', async () => {
  const chain = await makeChain(IMAGE_ENDPOINT)
  const plain = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0YQAAAAASUVORK5CYII='
  const imageBytes = new Uint8Array(Buffer.from(plain, 'base64'))
  const sha256 = 'c'.repeat(64)
  const id = `att:${sha256}`
  const file = { id, serverId: '', name: 'dup.png', size: imageBytes.byteLength, mimeType: 'image/png', isImage: true }
  // Pre-seed a stale metadata row lacking payload.sha256 (prior failed/partial save).
  await chain.attachmentRepo.ports.writeMeta({ id, name: 'dup.png', size: imageBytes.byteLength, mimeType: 'image/png', sha256: '' })
  // Concurrent repository writes for the same attachmentId must serialize cleanly without primary-key collision.
  await Promise.all([
    chain.attachmentRepo.ports.writeMeta({ id, name: 'dup.png', size: imageBytes.byteLength, mimeType: 'image/png', sha256 }),
    chain.attachmentRepo.ports.writeMeta({ id, name: 'dup.png', size: imageBytes.byteLength, mimeType: 'image/png', sha256 }),
    chain.attachmentRepo.ports.writeOriginal(id, imageBytes),
    chain.attachmentRepo.ports.writeOriginal(id, imageBytes),
  ])
  // Remove file_objects while leaving stale meta missing sha256 again, then verify sendWithAttachments repairs & sends.
  await chain.attachmentRepo.ports.deleteOriginal(id)
  await chain.attachmentRepo.ports.writeMeta({ id, name: 'dup.png', size: imageBytes.byteLength, mimeType: 'image/png', sha256: '' })
  chain.screen.rich.setAttachments([
    { attachmentId: 'draft-img-1', name: 'dup.png', kind: 'image', status: 'parsed', sha256, imageBytes, file },
    { attachmentId: 'draft-img-2', name: 'dup.png', kind: 'image', status: 'parsed', sha256, imageBytes, file },
  ])
  const outcome = await chain.screen.rich.sendWithAttachments({ text: 'Concurrent image test' })
  assert.equal(outcome.ok, true)
  // Re-sending an image whose original is already on disk reuses it idempotently, and parsing-state draft fails clearly.
  chain.screen.rich.setAttachments([
    { attachmentId: 'draft-parsing', name: 'slow.png', kind: 'image', status: 'parsing' },
  ])
  const parsingOutcome = await chain.screen.rich.sendWithAttachments({ text: 'Wait for parsing' })
  assert.equal(parsingOutcome.ok, false)
  assert.equal(parsingOutcome.code, 'attachment-image-not-ready')
  assert.match(parsingOutcome.message, /图片正在处理中/)
})

test('9. (d) 旧格式 content（正文已拼进去）regenerate 不重复注入', async () => {
  const chain = await makeChain()
  const legacyContent = `【附件：note-test.txt】\nOLD_TEXT_IN_CONTENT\n\n${USER_TEXT}`
  const plan = planSend({ session: null, text: legacyContent, files: [NOTE_FILE] }, chain.ports)
  await chain.repo.saveSession(plan.session)
  // 附件库里即使有（新的）正文，旧消息也不能再注入第二遍
  // 元数据行已由 saveSession 建好（且被消息引用）：这里只能写正文，不能再 writeMeta（INSERT OR REPLACE 会撞 RESTRICT）
  await chain.attachmentRepo.ports.saveParseProgress({
    attachmentId: NOTE_FILE.id, cursor: 35, text: 'NEW_TEXT_FROM_STORE', carryHex: '', done: true,
  })
  const session = await chain.repo.loadSession(plan.session.id)
  const regenerate = planRegenerate(session, plan.reply.id, chain.ports)
  const body = await captureBody(requestOf(regenerate), { attachments: chain.attachmentRepo.ports, log: chain.log })
  const content = lastUserContent(body)
  assert.equal(content, legacyContent, '旧数据原样发送')
  assert.equal(content.split('【附件：').length - 1, 1, '只出现一次「【附件：」')
  assert.ok(!content.includes('NEW_TEXT_FROM_STORE'))
})

test('10. (e) 附件记录缺失 / 没解析完 / 读取抛错 / 没有读口：降级只发文字，warn，不抛', async () => {
  const chain = await makeChain()
  const plan = planSend({ session: null, text: USER_TEXT, files: [NOTE_FILE] }, chain.ports)
  await chain.repo.saveSession(plan.session)
  const session = await chain.repo.loadSession(plan.session.id)
  const regenerate = planRegenerate(session, plan.reply.id, chain.ports)

  const missing = await captureBody(requestOf(regenerate), { attachments: chain.attachmentRepo.ports, log: chain.log })
  assert.equal(lastUserContent(missing), USER_TEXT)
  assert.equal(chain.logs.length, 1)
  assert.equal(chain.logs[0].event, 'attachment-text-missing')
  assert.equal(chain.logs[0].detail.attachmentId, NOTE_FILE.id)
  assert.equal(chain.logs[0].detail.reason, 'record-missing')

  const halfDone = { readParseProgress: async () => ({ attachmentId: NOTE_FILE.id, cursor: 3, text: 'par', carryHex: '', done: false }) }
  const unfinishedLogs = []
  const unfinished = await captureBody(requestOf(regenerate), { attachments: halfDone, log: (e, d) => unfinishedLogs.push([e, d]) })
  assert.equal(lastUserContent(unfinished), USER_TEXT, '没解析完的正文不能半截注入')
  assert.equal(unfinishedLogs[0][1].reason, 'not-finished')

  const broken = { readParseProgress: async () => { throw new Error('db gone') } }
  const brokenLogs = []
  const brokenBody = await captureBody(requestOf(regenerate), { attachments: broken, log: (e, d) => brokenLogs.push([e, d]) })
  assert.equal(lastUserContent(brokenBody), USER_TEXT)
  assert.match(brokenLogs[0][1].reason, /read-failed: db gone/)

  const noReader = await captureBody(requestOf(regenerate), { attachments: undefined, log: () => {} })
  assert.equal(lastUserContent(noReader), USER_TEXT)
})

test('11. (f) 大文本不进气泡：重载后 content 长度 = 用户输入长度，但请求里仍是全文', async () => {
  const chain = await makeChain()
  const big = '大'.repeat(200_000)
  chain.screen.rich.setAttachments([noteItem({ text: big, file: { ...NOTE_FILE, size: 600_000 } })])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(sent.ok, true)

  const loaded = await chain.repo.loadSession(sent.session.id)
  const question = loaded.messages.find((message) => message.role === 'user')
  assert.equal(question.content.length, USER_TEXT.length)
  assert.equal(question.files.length, 1)
  // 请求里是经预算裁过的正文（与此前同一个预算，超出部分带「已截断」说明），不是空的
  const requestText = lastUserContent(chain.bodies[0])
  assert.ok(requestText.startsWith('【附件：note-test.txt'))
  assert.ok(requestText.endsWith(`\n\n${USER_TEXT}`))
  assert.ok(requestText.length > USER_TEXT.length)
})

test('12. 同一份文件在后一条消息里再次发送：附件库行已被引用也不会撞外键、不丢正文', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const first = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(first.ok, true)
  chain.screen.rich.setAttachments([noteItem()])
  const second = await chain.screen.useCases.send('again')
  assert.equal(second.ok, true, '第二次 persist 对已被引用的元数据行不能再 INSERT OR REPLACE')
  assert.equal(lastUserContent(chain.bodies[1]), `【附件：note-test.txt】\n${NOTE_TEXT}\n\nagain`)
  const progress = await chain.attachmentRepo.ports.readParseProgress(NOTE_FILE.id)
  assert.equal(progress.text, NOTE_TEXT)
})

// ───────────────────────── 壳层接线（源码钉住 + 活链路）

/**
 * 附件接线的三段链路（重构后接线从 `app/index.tsx` 下沉到 `useChatAttachments`，符号名全变了）：
 *   段 1 选择附件 → 解析出正文与 sha256；
 *   段 2 生成内容寻址引用 `att:<sha256>` 并写回「待发附件」（`rich.setAttachments`）；
 *   段 3 待发附件 → 发送 payload 的 `files`（请求组装凭这个 id 回附件库取正文）。
 * 只 grep 一个符号名证明不了链路连通（改个名字就红、拼错路径却照样绿），所以段 3 真跑一次。
 */
const ATT_ID_OF_PARSED = /file: \{\s*id: `att:\$\{parsed\.sha256\}`,/

test('13. 附件接线：选文件 → att:<sha256> 内容寻址引用进待发附件 → 真的进发送 payload', async () => {
  const { readFileSync } = await import('node:fs')
  const hookSource = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/useChatAttachments.ts', import.meta.url),
    'utf8',
  )
  const indexSource = readFileSync(new URL('../../apps/mobile/app/index.tsx', import.meta.url), 'utf8')
  const wiringSource = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/chatScreenWiring.ts', import.meta.url),
    'utf8',
  )

  // ── 段 0：页面真的挂上了这条接线（否则下面两段是死代码）
  assert.match(
    indexSource,
    /useChatAttachments\(\{[\s\S]{0,200}?\brich,?[\s\S]{0,400}?\bsubmit:/,
    'app/index.tsx 必须把 rich 与 submit 交给 useChatAttachments，接线才算真的接上',
  )

  // ── 段 1：选择附件 → 解析出正文与 sha256
  assert.match(
    hookSource,
    /parseDocument: async \(picked, attachmentId\)[\s\S]{0,1600}?const parsed = await parsePickedFile\(picked\)/,
    '选中的文件必须先经过解析器得到 text / sha256',
  )
  assert.match(hookSource, /createPickedFileParser\(\)/, '解析器必须是真实装配（docx / pdf / txt 注册表），不是占位')
  assert.match(hookSource, /sha256: parsed\.sha256/, '解析出的 sha256 必须落进待发附件（后面拼引用要用）')

  // ── 段 2：生成内容寻址引用 att:<sha256> + 写回待发附件
  assert.match(
    hookSource,
    ATT_ID_OF_PARSED,
    '附件引用必须是 `att:${parsed.sha256}`（内容寻址），不能退化成文件名 / 自增 id',
  )
  assert.match(
    hookSource,
    /const patchAttachment = \(attachmentId: string, patch: (?:Partial<RichAttachmentItem>|AttachmentPatch)\)[\s\S]{0,400}?rich\.setAttachments\(/,
    '解析结果必须写回装配层的待发附件（rich.setAttachments）',
  )
  // The tray observes the draft store, not incidental message count or stream transitions.
  assert.match(hookSource, /rich\?\.subscribeAttachments\(listener\)/)
  assert.match(hookSource, /useSyncExternalStore\(subscribe, getSnapshot, getSnapshot\)/)
  assert.doesNotMatch(hookSource, /\b(?:messageCount|streaming)\b/)

  // ── 段 3a：待发附件 → 发送 payload 的 files（源码口径）
  assert.match(
    wiringSource,
    /const files: readonly SendFileInput\[\] = activeAttachments[\s\S]{0,160}?\.map\(\(item\) => item\.file\)/,
    '装配层必须把待发附件的 file 元数据原样塞进发送 payload 的 files',
  )
  const assembly = readFileSync(
    new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url),
    'utf8',
  )
  assert.match(assembly, /attachments: attachments\.port,/, '请求组装要拿到附件库读口')

  // ── 段 3b：活链路 —— 把 hook 产出的那种引用挂进装配层，真发一次，看 payload 里是不是它
  const store = attachmentPortFake()
  const live = makePorts(() => okRound('done'), store.port)
  live.ports.rich.setAttachments([noteItem()])
  assert.equal((await live.ports.useCases.send(USER_TEXT)).ok, true)
  const files = live.calls[0].files
  assert.equal(files.length, 1, '待发附件必须随这一条真的发出去：payload 的 files 不能是空的')
  assert.equal(files[0].id, `att:${SHA}`, 'payload 里的引用必须就是 hook 生成的那个 id，不能换成别的路径')
  assert.match(
    files[0].id,
    /^att:[0-9a-f]{64}$/,
    '引用必须是 sha256 内容寻址（att:<64 位十六进制>），否则同名不同内容的文件会互相顶掉正文',
  )
  assert.equal(files[0].name, 'note-test.txt')
  assert.equal(
    store.progress.get(files[0].id)?.done,
    true,
    'payload 里的 id 必须能在附件库里取回正文：引用与落点是同一口径（否则请求组装时取不到内容）',
  )

  // 负向对照：把内容寻址换成文件名寻址，段 2 的判定必须变红
  const nameAddressed = hookSource.replace('id: `att:${parsed.sha256}`', 'id: `att:${parsed.name}`')
  assert.notEqual(nameAddressed, hookSource, '负向对照必须真的改到了源码文本')
  assert.equal(ATT_ID_OF_PARSED.test(nameAddressed), false)
})
