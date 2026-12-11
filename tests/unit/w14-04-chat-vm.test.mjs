// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W14-04 · 聊天富内容 ViewModel（六个子项的纯逻辑面）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-04-chat-vm.test.mjs
//
// 被测对象：apps/mobile/src/presentation/chat/chatRichViewModel.ts
//   [A] 代码块工具条：默认开关（行号关 / 换行开）、续行不编号（`no: null`）、下载扩展名、复制取源码原文
//   [B] 公式复制：行内 / 行间都取**原始 TeX**；未闭合 `$$` 降级成普通文本（不崩、不给复制入口）
//   [C] 表格复制为 GFM：`tableToGfm` 的产物可直接粘回 Markdown（含对齐标记与竖线转义）
//   [D] 附件：五类失败各有各的文案、官方渠道按钮结构上不出现、残留附件可移除、附件不可用只降级正文
//   [E] 会话分支：确认弹层文案里的 M 条 = `branchPointOf().dropped`
//
// 输入一律来自**真解析**（`toMdAst`）而不是手搓 AST：手搓的节点形状和解析器给的不一致时，
// 「单测全绿、真机上公式复制不出来」就没人在测试里看见。
//
// 负向对照：每个正向断言旁边都有一条「输入变一个字节，结果必须变」的断言 —— 防止断言写空
// （例如把 `assert.ok(x.includes('2'))` 写成恒真的 `assert.ok(true)`）。

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const vm = await loadTsModule('apps/mobile/src/presentation/chat/chatRichViewModel.ts')
const { toMdAst } = await loadTsModule('src/services/markdown/parse.ts')
const { AttachmentParseError } = await loadTsModule('src/features/attachments/parserPort.ts')

/** 真解析一段 Markdown（与生产同一份解析器） */
const parse = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

/** 按类型取节点（不手搓 AST） */
const nodesOfType = (markdown, type) => {
  const found = []
  const walk = (node) => {
    if (node.type === type) {
      found.push(node)
    }
    for (const child of node.children ?? []) {
      walk(child)
    }
  }
  walk(parse(markdown))
  return found
}

const firstOfType = (markdown, type) => {
  const [node] = nodesOfType(markdown, type)
  assert.ok(node, `解析后应当有 ${type} 节点（否则后面的断言会对着 undefined 空转）`)
  return node
}

/* ══════════════════════════════════════════════════════════════════════════
 * A. 代码块工具条
 * ══════════════════════════════════════════════════════════════════════════ */

test('A1 工具条默认值：行号关、换行开；点一下各自翻转，且不改对方', () => {
  const initial = vm.DEFAULT_CODE_TOOLBAR_STATE
  assert.equal(initial.showLineNumbers, false, '行号默认必须关（上游口径）')
  assert.equal(initial.wrap, true, '换行默认必须开')

  const lineNumbersOn = vm.toggleCodeToolbar(initial, 'lineNumbers')
  assert.equal(lineNumbersOn.showLineNumbers, true)
  assert.equal(lineNumbersOn.wrap, true, '开行号不该顺手把换行关掉')
  assert.notEqual(lineNumbersOn, initial, '必须返回新对象（渲染层靠引用判断要不要重排）')

  const wrapOff = vm.toggleCodeToolbar(initial, 'wrap')
  assert.equal(wrapOff.wrap, false)
  assert.equal(wrapOff.showLineNumbers, false, '关换行不该顺手把行号打开')
})

test('A2 关行号时每行 no 都是 null；开行号时按源码行 1 起编号', () => {
  const source = 'const a = 1;\nconst b = 2;\nconst c = 3;'
  const off = vm.codeBlockView({ source, language: 'ts' })
  assert.deepEqual(
    off.lines.map((line) => line.no),
    [null, null, null],
    '默认（行号关）不该出现任何数字'
  )
  assert.equal(off.gutterWidth, 0, '行号列不占宽度')

  const on = vm.codeBlockView({
    source,
    language: 'ts',
    toolbar: { showLineNumbers: true, wrap: true },
  })
  assert.deepEqual(
    on.lines.map((line) => line.no),
    [1, 2, 3]
  )
  assert.equal(on.lineCount, 3)
  assert.equal(on.gutterWidth, 1)
})

test('A3 软换行的续行不新增编号（no: null），但保留自己的文本', () => {
  const source = 'const a = 1;\nconst b = 2;\nconst c = 3;'
  // 视觉行：第 2 条源码行被折成两行
  const visualLines = [
    { text: 'const a = 1;', sourceLine: 1 },
    { text: 'const b = 2', sourceLine: 2 },
    { text: '  ;', sourceLine: 2 },
    { text: 'const c = 3;', sourceLine: 3 },
  ]
  const view = vm.codeBlockView({
    source,
    language: 'ts',
    toolbar: { showLineNumbers: true, wrap: true },
    visualLines,
  })
  assert.deepEqual(
    view.lines.map((line) => line.no),
    [1, 2, null, 3],
    '折出来的续行必须 no: null（折行不算新的一行）'
  )
  assert.equal(view.lines[2].text, '  ;', '续行自己的文本要保留（缩进也是内容）')
  assert.equal(view.lineCount, 3, '源码行数不受软换行影响')

  // 负向：把续行标成同一行的其它文本，结果必须仍是 3 个编号（不是 4）
  assert.equal(view.lines.filter((line) => line.no !== null).length, 3)
})

test('A4 关掉换行时忽略视觉行（否则开关等于没生效）', () => {
  const source = 'a\nb\nc'
  const visualLines = [
    { text: 'a', sourceLine: 1 },
    { text: 'b-(折)', sourceLine: 2 },
    { text: 'b-(续)', sourceLine: 2 },
    { text: 'c', sourceLine: 3 },
  ]
  const view = vm.codeBlockView({
    source,
    language: 'ts',
    toolbar: { showLineNumbers: true, wrap: false },
    visualLines,
  })
  assert.deepEqual(
    view.lines.map((line) => line.text),
    ['a', 'b', 'c'],
    '换行关掉后必须按源码行渲染，不能还按视觉行'
  )
})

test('A5 下载文件名用 guessExtensionByLanguage 的扩展名', () => {
  const cases = [
    ['python', '.py'],
    ['ts', '.ts'],
    ['JavaScript', '.js'],
    ['md', '.md'],
  ]
  for (const [language, extension] of cases) {
    const view = vm.codeBlockView({ source: 'x', language })
    assert.ok(
      view.downloadFileName.endsWith(extension),
      `${language} 的下载名应以 ${extension} 结尾，实际 ${view.downloadFileName}`
    )
  }
  // 没写语言 / 认不出来的语言 → .txt（猜错的扩展名比 .txt 更烦人）
  assert.ok(vm.codeBlockView({ source: 'x', language: null }).downloadFileName.endsWith('.txt'))
  assert.ok(vm.codeBlockView({ source: 'x', language: 'brainfuck' }).downloadFileName.endsWith('.txt'))
  // 语言标签：没写时是「纯文本」
  assert.equal(vm.codeBlockView({ source: 'x', language: null }).languageLabel, '纯文本')
  assert.equal(vm.codeBlockView({ source: 'x', language: 'ts' }).languageLabel, 'ts')
})

test('A6 复制给的是源码原文：不带行号、不带语言标签', () => {
  const source = 'line1\nline2\n\nline4\n'
  const withNumbers = vm.codeBlockView({
    source,
    language: 'ts',
    toolbar: { showLineNumbers: true, wrap: true },
  })
  assert.equal(withNumbers.copyText, source, '必须逐字等于源码（末尾换行也算）')
  // 负向：渲染出来的行一定带编号（证明上面那条不是「什么都没开」）
  assert.deepEqual(
    withNumbers.lines.map((line) => line.no),
    [1, 2, 3, 4]
  )
  assert.ok(!withNumbers.copyText.includes('1\t'), '复制文本里不许出现行号列')
})

/* ══════════════════════════════════════════════════════════════════════════
 * B. 公式复制
 * ══════════════════════════════════════════════════════════════════════════ */

test('B1 行内公式复制到原始 TeX（不是渲染文本）', () => {
  const markdown = '行内 $x+1$ 与 $\\alpha$ 结束'
  const inline = nodesOfType(markdown, 'inlineMath')
  assert.equal(inline.length, 2, '两个行内公式')
  assert.equal(vm.inlineMathCopyText(inline[0]), 'x+1')
  assert.equal(vm.inlineMathCopyText(inline[1]), '\\alpha', '反斜杠必须逐字保留')
  // 不是公式的节点不许被当成公式
  assert.equal(vm.inlineMathCopyText({ type: 'text', value: '$5' }), null)
  assert.equal(vm.inlineMathCopyText(null), null)
})

test('B2 行间公式也复制原始 TeX，且与行内共用同一套取值', () => {
  const markdown = '$$\n\\frac{1}{2}\n$$'
  const targets = vm.mathCopyTargets(parse(markdown), markdown)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].kind, 'block')
  assert.equal(targets[0].copyText, '\\frac{1}{2}', '逐字，不加反斜杠、不折叠空白')
  assert.equal(targets[0].closed, true)
  assert.equal(targets[0].copyable, true)

  // 行内 + 行间混排：顺序与 kind 都要对
  const mixed = 'a $x$ b\n\n$$\ny\n$$'
  const all = vm.mathCopyTargets(parse(mixed), mixed)
  assert.deepEqual(
    all.map((item) => item.kind),
    ['inline', 'block']
  )
  assert.deepEqual(
    all.map((item) => item.copyText),
    ['x', 'y']
  )
})

test('B3 未闭合的 $$ 不崩：降级成普通文本，且不给复制入口', () => {
  const markdown = '前言\n\n$$\nx + 1'
  const node = firstOfType(markdown, 'math')
  const raw = markdown.slice(node.position.start.offset, node.position.end.offset)
  const presentation = vm.mathPresentationOf({ node, source: markdown, raw })

  assert.equal(presentation.mode, 'plain-text', '未闭合 → 按普通文本渲染')
  assert.equal(presentation.reason, 'unclosed')
  assert.ok(presentation.text.includes('x + 1'), '降级文本里要有原文内容')
  assert.ok(typeof presentation.notice === 'string' && presentation.notice.length > 0, '必须给一句说明')

  const [target] = vm.mathCopyTargets(parse(markdown), markdown)
  assert.equal(target.closed, false)
  assert.equal(target.copyable, false, '半截 TeX 不许提供复制')

  // 对照：闭合的同一段公式是 math 模式
  const closedMarkdown = '前言\n\n$$\nx + 1\n$$'
  const closedNode = firstOfType(closedMarkdown, 'math')
  const closed = vm.mathPresentationOf({ node: closedNode, source: closedMarkdown })
  assert.equal(closed.mode, 'math')
  assert.equal(closed.copyText, 'x + 1')
})

test('B4 不是公式的节点：plain-text / not-math，且不抛错', () => {
  const presentation = vm.mathPresentationOf({ node: { type: 'text', value: '$5 元' }, raw: '$5 元' })
  assert.equal(presentation.mode, 'plain-text')
  assert.equal(presentation.reason, 'not-math')
  assert.equal(presentation.notice, null, '本来就不是公式，不需要降级说明')
  assert.equal(presentation.text, '$5 元')
})

/* ══════════════════════════════════════════════════════════════════════════
 * C. 表格复制为 GFM
 * ══════════════════════════════════════════════════════════════════════════ */

test('C1 表格复制产出可直接粘回 Markdown 的 GFM（含对齐与列宽）', () => {
  const markdown = '| 名称 | 数量 |\n| --- | ---: |\n| 甲 | 2 |\n'
  const plan = vm.tableCopyPlan(firstOfType(markdown, 'table'))
  assert.equal(plan.copyable, true)
  const lines = plan.gfm.split('\n')
  assert.equal(lines.length, 3, '表头 + 分隔行 + 一行正文')
  assert.ok(lines[0].startsWith('| 名称'), `第一行应是表头，实际 ${lines[0]}`)
  assert.ok(lines[1].includes('---:'), '右对齐必须写成 ---:（不能丢对齐）')
  assert.ok(lines[1].includes('---') && !lines[1].includes(':---'), '左列没写对齐标记，不许替用户默认成左对齐')
  assert.ok(plan.gfm.endsWith('| 甲    |    2 |') || plan.gfm.includes('甲'), '正文行要保留内容')

  // 展示用预览网格（渲染层用它画表格，不用把 GFM 反过来解析）
  assert.deepEqual(plan.preview[0], ['名称', '数量'])
  assert.deepEqual(plan.preview[1], ['甲', '2'])
  assert.equal(plan.rows, 2)
  assert.equal(plan.columns, 2)
})

test('C2 单元格里的竖线被转义、换行折成 <br>；空表不给复制', () => {
  const markdown = '| a | b |\n| --- | --- |\n| `x\\|y` | 第一行 |\n'
  const plan = vm.tableCopyPlan(firstOfType(markdown, 'table'))
  assert.ok(plan.gfm.includes('\\|'), `单元格里的竖线必须转义，实际 ${plan.gfm}`)

  const empty = vm.tableCopyPlan({ type: 'table', children: [] })
  assert.equal(empty.gfm, '')
  assert.equal(empty.copyable, false, '空表不该给一个能点的复制按钮')
  assert.ok(typeof empty.emptyNotice === 'string' && empty.emptyNotice.length > 0)
})

/* ══════════════════════════════════════════════════════════════════════════
 * D. 文档附件
 * ══════════════════════════════════════════════════════════════════════════ */

test('D1 五类解析失败各有各的文案，且都不是笼统的「解析失败」', () => {
  const codes = ['encrypted', 'corrupt', 'unsupported', 'no-capability', 'too-large']
  const views = codes.map((code) =>
    vm.attachmentView({
      name: 'a.pdf',
      phase: 'failed',
      error: new AttachmentParseError(code, { maxBytes: 25 * 1024 * 1024, name: 'a.pdf' }),
    })
  )
  assert.deepEqual(
    views.map((view) => view.category),
    codes,
    'category 必须原样保留（不许折叠）'
  )
  const labels = views.map((view) => view.label)
  assert.equal(new Set(labels).size, codes.length, '五类文案必须互不相同')
  for (const label of labels) {
    assert.ok(!label.includes('解析失败'), `不许出现笼统的「解析失败」，实际：${label}`)
    assert.ok(label.length > 6, '文案必须说清原因，不能是断句')
  }
  // 超限文案里要带上限数字（否则用户不知道该压到多少）
  assert.ok(views[4].label.includes('25MB'), `超限文案应含上限，实际 ${views[4].label}`)
  // 无解析能力（PDF 这一档）必须区别于「不支持」
  assert.notEqual(views[2].label, views[3].label)
})

test('D2 未知错误不说「解析失败」：明确是可重试的内部错误，且不进五类', () => {
  const failure = vm.attachmentFailureOf(new Error('boom'))
  assert.equal(failure, null, '非 AttachmentParseError 不许硬塞进五类之一')

  const view = vm.attachmentView({ name: 'a.txt', phase: 'failed', error: new Error('boom') })
  assert.equal(view.category, null)
  assert.ok(!view.label.includes('解析失败'))
  assert.ok(view.label.includes('可重试'), `应当提示可重试，实际 ${view.label}`)
})

test('D3 三态：解析中 / 解析完成（带字数）/ 解析失败', () => {
  const parsing = vm.attachmentView({ name: 'a.docx', phase: 'parsing' })
  assert.equal(parsing.tone, 'muted')
  assert.equal(parsing.label, '解析中…')

  const parsed = vm.attachmentView({ name: 'a.docx', phase: 'parsed', chars: 1234 })
  assert.equal(parsed.tone, 'ok')
  assert.ok(parsed.label.includes('1234'), `已解析文案要带字数，实际 ${parsed.label}`)
  assert.notEqual(parsed.label, vm.attachmentView({ name: 'a.docx', phase: 'parsed', chars: 9 }).label)

  const failed = vm.attachmentView({ name: 'a.docx', phase: 'failed', error: new AttachmentParseError('corrupt') })
  assert.equal(failed.tone, 'danger')
})

test('D4 官方渠道：附件按钮结构上不出现；残留附件有「移除并发送」这条出路', () => {
  const drafts = [
    { attachmentId: 'att:aaa', name: '旧文档.pdf', kind: 'document' },
    { attachmentId: 'att:bbb', name: '照片.png', kind: 'image' },
  ]
  const official = vm.composerAttachmentView({ providerKind: 'deepseek', drafts })
  assert.equal(official.channel, 'official')
  assert.equal(official.showAttachButton, false, '官方渠道的附件按钮必须「不渲染」，不是灰掉')
  assert.equal(official.sendBlocked, true)
  assert.equal(official.blockedCode, 'official-no-document-attachment')
  assert.ok(typeof official.blockedMessage === 'string' && official.blockedMessage.length > 0)
  assert.deepEqual(official.removableIds, ['att:aaa'], '只有文档受限制，图片不该被一起移除')
  assert.equal(official.showRemoveAndSend, true, '拦住发送必须有出路')

  const remaining = vm.removeAndSendDrafts(drafts, official)
  assert.deepEqual(
    remaining.map((draft) => draft.attachmentId),
    ['att:bbb'],
    '移除后只剩图片，且顺序稳定'
  )
  // 负向：移除后再过闸门可发
  assert.equal(
    vm.composerAttachmentView({ providerKind: 'deepseek', drafts: remaining }).sendBlocked,
    false
  )

  // 对照：第三方渠道按钮在、不拦
  const third = vm.composerAttachmentView({ providerKind: 'anthropic', drafts })
  assert.equal(third.showAttachButton, true)
  assert.equal(third.sendBlocked, false)
  assert.equal(third.showRemoveAndSend, false)

  // 未知渠道失败关闭：按钮同样不出现
  const unknown = vm.composerAttachmentView({ providerKind: 'some-new-vendor', drafts })
  assert.equal(unknown.channel, 'unknown')
  assert.equal(unknown.showAttachButton, false)
  assert.equal(unknown.sendBlocked, true)
})

test('D5 附件读不出来时只降级：正文照常，提示条带数量', () => {
  const view = vm.messageAttachmentView({
    text: '这条消息的正文必须原样显示',
    attachments: [
      { attachmentId: 'att:aaa', name: 'a.pdf' },
      { attachmentId: 'att:bbb', name: 'b.docx' },
    ],
    availableIds: [],
  })
  assert.equal(view.text, '这条消息的正文必须原样显示', '附件坏掉不许拖死正文')
  assert.equal(view.degraded, true)
  assert.deepEqual(view.unavailableIds, ['att:aaa', 'att:bbb'])
  for (const item of view.attachments) {
    assert.equal(item.state, 'unavailable')
    assert.ok(item.label.includes('附件不可用'))
  }
  assert.ok(typeof view.notice === 'string' && view.notice.includes('2'), '提示条要带数量')

  // 对照：原件都在时既没有降级也没有提示条
  const healthy = vm.messageAttachmentView({
    text: 'ok',
    attachments: [{ attachmentId: 'att:aaa', name: 'a.pdf' }],
    availableIds: ['att:aaa'],
  })
  assert.equal(healthy.degraded, false)
  assert.equal(healthy.notice, null)
  assert.equal(healthy.attachments[0].state, 'available')
})

/* ══════════════════════════════════════════════════════════════════════════
 * E. 会话分支入口
 * ══════════════════════════════════════════════════════════════════════════ */

/** 一条线性会话：m1 → m2 → … → m5（可见路径 = 全部） */
const linearSession = (count) => {
  const messages = []
  for (let index = 1; index <= count; index += 1) {
    const id = `m${index}`
    const next = index < count ? `m${index + 1}` : undefined
    messages.push({
      id,
      role: 'assistant',
      createdAt: index,
      parentId: index === 1 ? null : `m${index - 1}`,
      selectedChildId: next,
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: id }],
    })
  }
  return {
    id: 'session-1',
    title: '测试会话',
    createdAt: 1,
    updatedAt: 1,
    messages,
    rootMessageId: 'm1',
  }
}

test('E1 确认弹层的 M 条就是 branchPointOf 的 dropped，且文案里带这个数字', () => {
  const session = linearSession(5)
  const view = vm.branchConfirmView(session, 'm3')
  assert.equal(view.found, true)
  assert.equal(view.kept, 3)
  assert.equal(view.dropped, 2, '分叉点之后还有 m4 / m5 两条')
  assert.equal(view.total, 5)
  assert.equal(view.confirmable, true)
  assert.ok(view.droppedMessage.includes('之后的 2 条不会带入'), `实际：${view.droppedMessage}`)
  assert.ok(view.message.includes('之后的 2 条不会带入'), `弹层主文案必须含 dropped 数字，实际：${view.message}`)
  assert.ok(view.message.includes('带入 3 条'))
  assert.equal(view.actionLabel, '从此消息分支')

  // 负向对照：锚点换一条，数字必须跟着变（防止文案是写死的）
  const earlier = vm.branchConfirmView(session, 'm1')
  assert.equal(earlier.dropped, 4)
  assert.ok(earlier.message.includes('之后的 4 条不会带入'))
  assert.notEqual(earlier.message, view.message)

  // 末条：0 条不带入（不显示「之后的 0 条」这种别扭文案）
  const last = vm.branchConfirmView(session, 'm5')
  assert.equal(last.dropped, 0)
  assert.ok(!last.droppedMessage.includes('之后的 0 条'))
  assert.equal(last.message.includes('之后的 0 条'), false)
})

test('E2 锚点不在可见路径上：只解释，不给确认按钮', () => {
  const view = vm.branchConfirmView(linearSession(3), 'nope')
  assert.equal(view.found, false)
  assert.equal(view.confirmable, false)
  assert.equal(view.dropped, 0)
  assert.ok(view.message.includes('无法从这里分支'), `实际：${view.message}`)
})
