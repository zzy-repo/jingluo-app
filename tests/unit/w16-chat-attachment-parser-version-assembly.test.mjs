// [layer: unit | 依赖: 无（内存 SQL 替身，不是真 SQLite） | 耗时: <2s]
// 回归：**保存了非默认解析器版本的正文，读/拼必须还读得到**（主代理发现的正文 loss）。
//
// 断链长这样：写入端按解析器自报的版本落槽（`parse-progress@docx@1`），读取端却恒按默认版本
// `1` 去读（`parse-progress@1`）—— 两个键不同，历史轮次组装请求时读不到正文，附件被当成
// 「记录缺失」跳过，模型看不到文件，用户以为发了。
//
// 本文件走**真实装配链**：真仓储（内存 SQL 替身）→ `persistAttachmentTexts` 落盘 →
// `composeUserTextWithAttachments` 按消息里的 `files[].parserVersion` 取回并拼进请求文本。
// 覆盖四条：
//   1. 非默认版本写入 → 读/拼得到（断链本身）；
//   2. 重启 / 历史恢复：换一个仓储实例（只靠落盘数据 + 消息元数据）仍拼得出来；
//   3. 同附件 A/B 两版并存：各按自己那版读，不串；
//   4. 老消息（无 `parserVersion`）：历史槽兼容路径仍然读得到。
//
// node --import ./tests/helpers/injected.mjs --test tests/unit/w16-chat-attachment-parser-version-assembly.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repoModule = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const ctx = await loadTsModule('apps/mobile/src/shell/adapters/chatAttachmentContext.ts')

const { createSqliteAttachmentRepository } = repoModule
const { persistAttachmentTexts, composeUserTextWithAttachments } = ctx
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createResponsesRoundRequest } = await import('../helpers/stateful-responses-transport.mjs')
const { createChatScreenPorts } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createChatCancellation, createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { createResponsesChatTransport } = await import('../helpers/stateful-responses-transport.mjs')
const { sendRound } = await loadTsModule('src/features/chat/application/send.ts')

const makePlanPorts = () => {
  let id = 0
  return {
    clock: { now: () => 1000 },
    ids: { next: () => `id-${++id}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'fixture-model' },
  }
}

const toSendFile = (item) => ({
  id: item.id,
  name: item.name,
  size: item.size,
  mimeType: item.mimeType,
  serverId: '',
  isImage: false,
  ...(item.parserVersion === undefined ? {} : { parserVersion: item.parserVersion }),
})

const SHIFTED = 'docx@1'
const itemOf = (overrides = {}) => ({
  id: 'att:' + 'b'.repeat(64),
  name: '报告.docx',
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: 1234,
  sha256: 'b'.repeat(64),
  text: '新解析器抽出的正文',
  ...overrides,
})

/** 一份干净的库 + 仓储；`driver` 可复用，用来模拟「重启」。 */
const makePort = async (driver = createMemorySqliteDriver()) => {
  await applySqliteSchema(driver, { now: () => 1000 })
  return { driver, port: createSqliteAttachmentRepository(driver, { now: () => 2000 }).ports }
}

const compose = (files, port) =>
  composeUserTextWithAttachments({ content: '这是用户的问题', files, reader: port })

test('ASSEMBLY-01 | 非默认解析器版本：存进去之后读/拼得到（正文 loss 回归）', async () => {
  const { port } = await makePort()
  const item = itemOf()
  await persistAttachmentTexts(port, [{ ...item, parserVersion: SHIFTED }])

  const text = await compose([{ id: item.id, name: item.name, parserVersion: SHIFTED }], port)
  assert.match(text, /新解析器抽出的正文/, '按消息记的版本必须读回正文')
  assert.match(text, /这是用户的问题/)
})

test('ASSEMBLY-02 | 重启 / 历史恢复：换一个仓储实例，只靠落盘数据与消息元数据仍拼得出来', async () => {
  const { driver, port: before } = await makePort()
  const item = itemOf()
  await persistAttachmentTexts(before, [{ ...item, parserVersion: SHIFTED }])

  // 「重启」= 丢掉进程内一切，只留 SQLite 里的行；消息侧只剩 {id, name, parserVersion}
  const { port: after } = await makePort(driver)
  const text = await compose([{ id: item.id, name: item.name, parserVersion: SHIFTED }], after)
  assert.match(text, /新解析器抽出的正文/)
})

test('ASSEMBLY-03 | 同附件 A/B 两版：各读各的，不串', async () => {
  const { port } = await makePort()
  const item = itemOf()
  await persistAttachmentTexts(port, [itemOf({ text: '旧解析器的正文', parserVersion: 'txt@1' })])
  await persistAttachmentTexts(port, [itemOf({ text: '新解析器的正文', parserVersion: SHIFTED })])

  const oldText = await compose([{ id: item.id, name: item.name, parserVersion: 'txt@1' }], port)
  const newText = await compose([{ id: item.id, name: item.name, parserVersion: SHIFTED }], port)

  assert.match(oldText, /旧解析器的正文/)
  assert.doesNotMatch(oldText, /新解析器的正文/)
  assert.match(newText, /新解析器的正文/)
  assert.doesNotMatch(newText, /旧解析器的正文/)
})

test('ASSEMBLY-04 | 老消息没有 parserVersion：历史槽兼容路径仍然读得到', async () => {
  const { port } = await makePort()
  const item = itemOf({ text: '版本槽之前落下的正文', parserVersion: undefined })
  await persistAttachmentTexts(port, [item]) // 不传版本 ⇒ 落默认槽 parse-progress@1

  const text = await compose([{ id: item.id, name: item.name }], port)
  assert.match(text, /版本槽之前落下的正文/)
})

test('ASSEMBLY-05 | 真实发送计划 → Responses 全量请求按消息版本装入附件正文', async () => {
  const { port } = await makePort()
  const item = itemOf({ parserVersion: SHIFTED })
  await persistAttachmentTexts(port, [itemOf({ text: '不得从默认槽串入的正文' }), item])

  const plan = planSend({ session: null, text: '这是用户的问题', files: [toSendFile(item)] }, makePlanPorts())
  const buildRound = createResponsesRoundRequest({
    attachments: port,
    readAccountId: () => 'fixture-account',
    readEndpointId: () => 'fixture-endpoint',
  })
  const round = await buildRound({
    context: { sessionId: plan.session.id, history: plan.history, question: plan.question },
    switches: { model: plan.reply.model, thinking: false, search: false },
  })
  const content = round.full.input.at(-1).content

  assert.match(content, /【附件：报告\.docx】/)
  assert.match(content, /新解析器抽出的正文/)
  assert.doesNotMatch(content, /不得从默认槽串入的正文/)
  assert.match(content, /这是用户的问题/)
  assert.equal(plan.question.files[0].parserVersion, SHIFTED)
  assert.equal(plan.session.messages.find((message) => message.id === plan.question.id).files[0].parserVersion, SHIFTED)
  assert.equal(plan.question.content, '这是用户的问题', '附件正文不进消息正文')
})

test('ASSEMBLY-06 | 展示层保存 → 发送用例 → Responses 网关边界不丢 PDF 正文', async () => {
  const { driver, port } = await makePort()
  const store = createSqliteSessionRepository(driver, { now: () => 2000 })
  const item = itemOf({
    name: 'pdf_cn_single.pdf', mimeType: 'application/pdf',
    text: '这是 PDF 中的测试标题', parserVersion: 'android-pdfrenderer-pdf@fixture',
  })
  const plan = makePlanPorts()
  const logs = []
  const pendingSeen = []
  const sentRounds = []
  const transport = createResponsesChatTransport({
    toRoundRequest: createResponsesRoundRequest({
      attachments: port,
      readAccountId: () => 'fixture-account',
      readEndpointId: () => 'fixture-endpoint',
      log: (event, detail) => logs.push({ event, detail }),
    }),
    // 只替换远端 I/O；展示、存储、用例和请求映射均走生产实现。
    gateway: {
      async sendRound(round, options) {
        pendingSeen.push(await store.loadSession(round.key.sessionId))
        sentRounds.push(round)
        options.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'fixture reply' } })
        return { status: 'done', mode: 'full', reason: 'no-point', text: 'fixture reply', attempts: [], committed: false }
      },
    },
  })
  const dependencies = {
    plan, store, transport, registry: createChatRoundRegistry(), newCancellation: createChatCancellation,
  }
  const screen = createChatScreenPorts({
    ports: {
      clock: plan.clock, ids: plan.ids,
      features: { sessions: { store }, chat: { registry: dependencies.registry }, attachments: { port } },
      adapters: { clipboardAudio: { writeText: async () => {} } },
      files: { writeBytes: async () => {} },
    },
    features: { chat: { send: (input) => sendRound(dependencies, input) }, sessions: {}, messages: {} },
  }, { sessionId: null })
  const question = 'PDF 告诉了我什么？'
  screen.rich.setAttachments([{
    attachmentId: 'picker-fixture', name: item.name, kind: 'document', status: 'parsed',
    text: item.text, sha256: item.sha256, parserVersion: item.parserVersion, file: toSendFile(item),
  }])
  const result = await screen.useCases.send(question)

  assert.equal(result.ok, true)
  assert.equal(result.status, 'done')
  assert.equal(sentRounds.length, 1)
  assert.equal(sentRounds[0].full.input.at(-1).content, `【附件：${item.name}】\n${item.text}\n\n${question}`)
  assert.equal(logs.some(({ event }) => event === 'attachment-text-missing'), false)
  const savedQuestion = pendingSeen[0].messages.find((message) => message.role === 'user')
  assert.equal(savedQuestion.content, question)
  assert.equal(savedQuestion.files[0].name, item.name)
  assert.equal(savedQuestion.files[0].parserVersion, item.parserVersion)
  assert.equal((await port.readParseProgress(item.id, item.parserVersion)).text, item.text)
})
