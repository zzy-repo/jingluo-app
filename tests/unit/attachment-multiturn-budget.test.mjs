// [layer: unit | 依赖: 内存 SQL 替身 | 耗时: <2s]
// 回归：大文档静默 4096 截断、多轮文档预算「近优远汰」、文档伪 CAS 正文丢失、
// 以及 0 字/超限文档的前端拦截与明确截断标注。
//
// node --import ./tests/helpers/injected.mjs --test tests/unit/attachment-multiturn-budget.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const assets = await loadTsModule('packages/core/src/assets/index.ts')
const ctx = await loadTsModule('apps/mobile/src/shell/adapters/chatAttachmentContext.ts')
const chatDeps = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const responsesImages = await loadTsModule('apps/mobile/src/shell/adapters/responsesImages.ts')
const vm = await loadTsModule('apps/mobile/src/presentation/chat/chatRichViewModel.ts')
const wiring = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const w14 = await loadTsModule('src/i18n/fragments/w14-04.ts')
const compactionCopy = await loadTsModule('apps/mobile/src/presentation/chat/compactionCopy.ts')

const shaOf = (ch) => ch.repeat(64)

test('1. 单文档预算放宽至 60k tokens：45,000 字长文档完整注入，不再在 4096 字腰斩', async () => {
  assert.equal(ctx.DEFAULT_ATTACHMENT_TOKEN_BUDGET, 60_000)
  const docText = `开头${'中'.repeat(44_996)}结尾`
  const sha = shaOf('1')
  const id = `att:${sha}`
  const composed = await ctx.composeUserTextWithAttachments({
    content: '请总结重点',
    files: [{ id, name: '93kb-report.docx', isImage: false }],
    reader: {
      readParseProgress: async () => ({ attachmentId: id, cursor: 93_000, text: docText, carryHex: '', done: true }),
    },
  })
  assert.ok(composed.includes(docText), '4.5 万字中文文档应整篇完整注入')
  assert.ok(!composed.includes(assets.TRUNCATION_MARKER), '未超 60k 不得出现截断标记')
})

test('2. 超出单轮上限发生截断时，注入块同时保留兼容头与 [文档因长度限制已截断，仅展示前 X 字 / 共 Y 字]', () => {
  const fullText = '文'.repeat(70_000)
  const plan = assets.buildContextPlan({
    attachments: [{ attachmentId: 'att-big', name: '1.9mb.pdf', status: 'parsed', text: fullText }],
    budget: { availableTokens: 60_000 },
  })
  assert.equal(plan.truncated, true)
  const rendered = assets.renderContextText(plan)
  assert.ok(rendered.includes('【附件：1.9mb.pdf，已截断 10000 字符】'))
  assert.ok(rendered.includes(assets.TRUNCATION_MARKER))
  assert.ok(
    rendered.includes('[文档因长度限制已截断，仅展示前 60000 字 / 共 70000 字]'),
    `实际输出应含显式前 X / 共 Y 标注，实际片段：${rendered.slice(-120)}`,
  )
})

test('3. 多轮累计超限「近优远汰」：连续 4 轮大文档时，当前第 4 轮完整注入，更早历史优雅折叠且不撞 120k 窗口上限', async () => {
  const docs = new Map([
    [`att:${shaOf('a')}`, '甲'.repeat(30_000)],
    [`att:${shaOf('b')}`, '乙'.repeat(30_000)],
    [`att:${shaOf('c')}`, '丙'.repeat(30_000)],
    [`att:${shaOf('d')}`, `最新开头${'丁'.repeat(29_992)}最新结尾`],
  ])
  const reader = {
    readParseProgress: async (id) => ({
      attachmentId: id,
      cursor: 90_000,
      text: docs.get(id) ?? '',
      carryHex: '',
      done: true,
    }),
  }

  const assembled = await chatDeps.buildContextPayload({
    request: {
      context: {
        sessionId: 'sess-multi',
        history: [
          { id: 'u1', role: 'user', content: '分析第一份', files: [{ id: `att:${shaOf('a')}`, name: 'doc1.docx', isImage: false }] },
          { id: 'r1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '第一份总结' }] },
          { id: 'u2', role: 'user', content: '分析第二份', files: [{ id: `att:${shaOf('b')}`, name: 'doc2.docx', isImage: false }] },
          { id: 'r2', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '第二份总结' }] },
          { id: 'u3', role: 'user', content: '分析第三份', files: [{ id: `att:${shaOf('c')}`, name: 'doc3.docx', isImage: false }] },
          { id: 'r3', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '第三份总结' }] },
        ],
        question: {
          id: 'u4',
          role: 'user',
          content: '请结合最新文档分析',
          files: [{ id: `att:${shaOf('d')}`, name: 'doc4.docx', isImage: false }],
        },
      },
      switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
    },
    attachments: reader,
    log: () => {},
    customPrompt: undefined,
    baseSystemPrompt: undefined,
    sessionId: 'sess-multi',
    compaction: undefined,
  })

  const currentInput = assembled.segments.input[0].content
  assert.ok(currentInput.includes('最新开头') && currentInput.includes('最新结尾'), '当前第 4 轮最新文档必须完整保留')
  assert.ok(!currentInput.includes(assets.TRUNCATION_MARKER), '当前第 4 轮 3 万字文档不得被历史挤到截断')

  const hotUserTurns = assembled.segments.hotWindow.filter((m) => m.role === 'user')
  assert.equal(hotUserTurns.length, 3, '所有历史提问轮次仍保留在对话结构中')
  assert.ok(hotUserTurns[2].content.includes('【附件：doc3.docx】'), '紧邻上一轮 doc3 应优先保留正文')
  assert.ok(hotUserTurns[0].content.includes('【历史附件已折叠：doc1.docx'), `最早 doc1 超总预算应折叠，实际：${hotUserTurns[0].content}`)
  assert.ok(hotUserTurns[0].content.includes('分析第一份'), '折叠后仍须保留用户自己的提问文本')
})

test('4. 托管渠道文档未真正上传 CAS（无 casRef）时，不得误用 [CAS复用摘要] 抹掉正文', async () => {
  const cas = responsesImages.createAttachmentCasCache({ maxEntries: 8, ttlMs: 60_000, now: () => 1000 })
  const sha = shaOf('e')
  const id = `att:${sha}`
  // 模拟仅有本地大小登记、无服务端 casRef 的记录
  responsesImages.registerUploadedAttachmentCas('acct:1', {
    sha256: sha,
    kind: 'document',
    mimeType: 'application/pdf',
    size: 50_000,
  }, cas)

  const docText = '真实PDF正文内容'
  const composed = await ctx.composeUserTextWithAttachments({
    content: '继续提问',
    files: [{ id, name: '上.pdf', isImage: false }],
    reader: {
      readParseProgress: async () => ({ attachmentId: id, cursor: 50_000, text: docText, carryHex: '', done: true }),
    },
    accountScope: 'acct:1',
    reuseCas: true,
    casCache: cas,
  })
  assert.ok(composed.includes(docText), '未真传 CAS 的文档绝不能被替换成空摘要')
  assert.ok(!composed.includes('CAS复用摘要'))
})

test('5. 前端状态映射、空壳发送拦截与诚实文案校验', async () => {
  const partialView = vm.attachmentView({ name: 'huge.pdf', phase: 'partial', chars: 60_000 })
  assert.equal(partialView.tone, 'warn')
  assert.ok(partialView.label.includes('60000'))

  const emptyView = vm.attachmentView({ name: 'scan.docx', phase: 'failed', errorCode: 'empty-text' })
  assert.equal(emptyView.tone, 'danger')
  assert.ok(emptyView.label.includes('未提取到文字内容'))

  const exhaustedView = vm.attachmentView({ name: 'over.docx', phase: 'failed', errorCode: 'budget-exhausted' })
  assert.equal(exhaustedView.tone, 'danger')
  assert.ok(exhaustedView.label.includes('上限'))

  let sendCalled = 0
  const screen = wiring.createChatScreenPorts({
    ports: {
      clock: { now: () => 1_000 },
      ids: { next: () => 'id-1' },
      features: {
        sessions: { store: { saveSession: async () => {} } },
        chat: { registry: {} },
        attachments: { port: { readMeta: async () => undefined, writeMeta: async () => {}, saveParseProgress: async () => {}, readParseProgress: async () => undefined } },
      },
      adapters: { clipboardAudio: { writeText: async () => {} } },
      files: { writeBytes: async () => {} },
    },
    features: {
      chat: { send: async () => { sendCalled += 1; return { ok: false, error: { code: 'x', message: 'x' } } } },
      sessions: {},
      messages: {},
    },
  }, { sessionId: null })

  screen.rich.setAttachments([
    {
      attachmentId: 'empty-1',
      name: '空白扫描件.docx',
      kind: 'document',
      status: 'parsed',
      text: '   \n ',
      sha256: shaOf('f'),
      file: { id: `att:${shaOf('f')}`, serverId: '', name: '空白扫描件.docx', size: 1024, isImage: false, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    },
  ])
  const blockedEmpty = await screen.rich.sendWithAttachments({ text: '帮我看下这个' })
  assert.equal(blockedEmpty.ok, false)
  assert.equal(blockedEmpty.code, 'attachment-empty-text')
  assert.equal(sendCalled, 0, '空正文文档必须拦截，绝不向计费接口发空壳消息')

  const addedTexts = [
    w14.w14_04Zh['chat.attachment.truncatedCard'],
    w14.w14_04Zh['chat.attachment.truncatedToast'],
    w14.w14_04Zh['chat.attachment.error.emptyText'],
    w14.w14_04Zh['chat.attachment.error.budgetExhausted'],
    w14.w14_04En['chat.attachment.truncatedCard'],
    w14.w14_04En['chat.attachment.truncatedToast'],
    w14.w14_04En['chat.attachment.error.emptyText'],
    w14.w14_04En['chat.attachment.error.budgetExhausted'],
  ]
  for (const text of addedTexts) {
    assert.deepEqual(compactionCopy.scanMisleadingClaims(text), [], `新增文案不可触发诚实扫描告警：${text}`)
  }
})
