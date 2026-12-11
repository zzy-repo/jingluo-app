// W13-08 子项 B：公式源码提取（上游 #821 的纯逻辑部分，不涉及 UI）
//
// 上游口径：行内公式与行间公式都提供「复制」，拿到的是原始 TeX —— 不是渲染后的文本。
// 所以这里断言的核心只有一句：**`source` 与原文里的 TeX 逐字相等**（含中文、含反斜杠）。
//
// 另外守三件事：
//   1. 形态归一：`inlineMath` / `math` / `mathBlock` / `inlineCode('$x$')` 都要认；
//      认不出来的（普通行内代码、纯文本）必须返回 `null`，不许猜。
//   2. 未闭合 `$$` 不崩：流式输出到一半时 `closed: false`，行内未闭合则压根不成节点。
//   3. trim 口径写明白：`$ x + 1 $` → `'x + 1'` 是**解析器**吃掉的，不是本层二次 trim。
//
// 输入一律来自 `parse.ts` 的真解析结果，不手搓 AST。

import test from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { collectMathBlocks, extractMathSource } = await loadTsModule('src/services/markdown/mathSource.ts')
const { normalizeMathNode, isMathNode } = await loadTsModule('src/services/markdown/mathCompat.ts')
const { toMdAst } = await loadTsModule('src/services/markdown/parse.ts')
const { mathPresentationOf } = await loadTsModule('apps/mobile/src/presentation/chat/chatRichViewModel.ts')

const parse = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

/** 解析 + 收集（把原文一起传进去，才能判 `closed`） */
const collect = (markdown) => collectMathBlocks(parse(markdown), markdown)

test('double-dollar parsing preserves static inline behavior and unclosed streaming fallback', () => {
  const delimiter = String.fromCharCode(36).repeat(2)
  const partial = `${delimiter}\nx^2`
  const partialAst = parse(partial)
  assert.equal(partialAst.children[0].type, 'math')
  assert.deepEqual(mathPresentationOf({
    node: partialAst.children[0],
    source: partial,
    raw: partial,
  }), {
    mode: 'plain-text',
    text: partial,
    reason: 'unclosed',
    notice: '公式还没输出完（$$ 未闭合），先按原文显示',
  })

  const closed = `${delimiter}x^2${delimiter}`
  const closedAst = parse(closed)
  assert.equal(closedAst.children.length, 1)
  assert.equal(closedAst.children[0].type, 'paragraph')
  assert.equal(closedAst.children[0].children[0].type, 'inlineMath')
  assert.deepEqual(mathPresentationOf({
    node: closedAst.children[0].children[0],
    source: closed,
    raw: closed,
  }), { mode: 'math', kind: 'inline', copyText: 'x^2' })

  // Existing inline/static behavior remains unchanged for single-dollar formulas and prose-wrapped math.
  assert.equal(parse('$x^2$').children[0].children[0].type, 'inlineMath')
  const mixed = parse(`text ${closed} end`)
  assert.equal(mixed.children[0].children[1].type, 'inlineMath')
  const escaped = parse(String.raw`\\$\\$x^2\\$\\$`)
  assert.equal(escaped.children[0].children.some((node) => node.type === 'math'), false)
  const escapedDollars = [String.fromCharCode(92, 36, 92, 36), 'x^2', String.fromCharCode(92, 36, 92, 36)].join('')
  const escapedDollarAst = parse(escapedDollars)
  assert.equal(escapedDollarAst.children[0].type, 'paragraph')
  assert.equal(escapedDollarAst.children.some((node) => node.type === 'math'), false)
  const fenced = parse(['```', closed, '```'].join('\n'))
  assert.equal(fenced.children[0].type, 'code')
})

test('行内公式：$x$ 取到原始 TeX', () => {
  const markdown = '前后各一段 $x$ 文字'
  const items = collect(markdown)

  assert.equal(items.length, 1)
  assert.deepEqual(items[0], { kind: 'inline', source: 'x', index: 0, closed: true })

  // 负向对照：公式换了内容，取到的东西就得变（断言不是恒等）
  assert.equal(collect('前后各一段 $y+1$ 文字')[0].source, 'y+1')
  assert.notEqual(collect('前后各一段 $y+1$ 文字')[0].source, items[0].source)
})

test('行间公式：$$…$$ 取到原始 TeX 逐字（含反斜杠）', () => {
  const markdown = ['$$', String.raw`\frac{1}{2}`, '$$'].join('\n')
  const items = collect(markdown)

  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'block')
  assert.equal(items[0].source, String.raw`\frac{1}{2}`)
  assert.equal(items[0].closed, true)

  // 逐字：反斜杠没有被转义成 `\\frac`，也没有被吃掉
  assert.ok(items[0].source.startsWith('\\frac'), `反斜杠丢了：${JSON.stringify(items[0].source)}`)
  assert.ok(!items[0].source.includes('\\\\'), '反斜杠被二次转义了')
})

test('公式含中文与反斜杠：逐字一致，不做任何改写', () => {
  const inline = collect('前 $\\alpha 中文$ 后')[0]
  assert.equal(inline.kind, 'inline')
  assert.equal(inline.source, String.raw`\alpha 中文`)

  const block = collect(['$$', String.raw`\sum_{i=1}^{n} 中文 \times 2`, '$$'].join('\n'))[0]
  assert.equal(block.kind, 'block')
  assert.equal(block.source, String.raw`\sum_{i=1}^{n} 中文 \times 2`)

  // 负向对照：中文被丢掉 / 反斜杠被吃掉，断言就会红
  assert.notEqual(block.source, block.source.replace('中文', ''))
  assert.notEqual(block.source, block.source.replace('\\', ''))
})

test('未闭合的 $$ 不崩：标成未闭合公式，源码仍逐字', () => {
  const markdown = ['text', '', '$$', 'x + 1', ''].join('\n')

  let items
  assert.doesNotThrow(() => {
    items = collect(markdown)
  }, '未闭合 $$ 让提取崩了')

  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'block')
  assert.equal(items[0].source, 'x + 1')
  // mdast 对「未闭合的 $$」和「已闭合的 $$」给的是同一种节点，只能回原文看收尾定界符
  assert.equal(items[0].closed, false, '未闭合的 $$ 没被标出来，用户会复制到半截 TeX')

  // 负向对照：同一段 TeX，补上收尾的 $$ 就必须变成已闭合
  const closed = collect([markdown.trimEnd(), '$$'].join('\n'))
  assert.deepEqual(closed.map((item) => item.closed), [true])
  assert.equal(closed[0].source, items[0].source)
})

test('未闭合的行内 $：不进公式列表，也不抛错（当普通文本）', () => {
  const markdown = 'text $x + 1'
  assert.doesNotThrow(() => parse(markdown))
  assert.deepEqual(collect(markdown), [])

  // 负向对照：补上收尾的 $ 就成了一条行内公式
  assert.equal(collect('text $x + 1$')[0].source, 'x + 1')
})

test('trim 口径：行内首尾空白由解析器吃掉，行间缩进原样保留，本层不二次 trim', () => {
  // micromark-extension-llm-math 切**行内**定界符时已把首尾空白吃掉；这里把这件事**测出来**，
  // 免得以后有人以为是 mathSource 自己 trim 的，又去加一次。
  const padded = collect('a $ x + 1 $ b')[0]
  assert.equal(padded.source, 'x + 1')

  // 中间空白原样保留（多 trim 一次会把靠空白排版的公式压变形）
  const inner = collect('a $a  +   b$ b')[0]
  assert.equal(inner.source, 'a  +   b')

  // 行间公式**不** trim：缩进是排版信息，不是噪声
  const block = collect(['$$', '  x^2  ', '$$'].join('\n'))[0]
  assert.equal(block.source, '  x^2  ')
  assert.notEqual(block.source, block.source.trim())
})

test('形态归一：四种形状认得出，认不出的返回 null 而不是猜', () => {
  assert.deepEqual(normalizeMathNode({ type: 'inlineMath', value: 'x' }), {
    kind: 'inline',
    source: 'x',
  })
  assert.deepEqual(normalizeMathNode({ type: 'math', value: 'x^2' }), { kind: 'block', source: 'x^2' })
  // astContract.ts 的窄契约用的是 mathBlock
  assert.deepEqual(normalizeMathNode({ type: 'mathBlock', value: 'x^2' }), {
    kind: 'block',
    source: 'x^2',
  })
  // 没装公式扩展的解析器：`$x$` 会留成行内代码，定界符在 value 里
  assert.deepEqual(normalizeMathNode({ type: 'inlineCode', value: '$x$' }), {
    kind: 'inline',
    source: 'x',
  })
  assert.deepEqual(normalizeMathNode({ type: 'inlineCode', value: '$$x^2$$' }), {
    kind: 'block',
    source: 'x^2',
  })

  // 认不出来的一律 null（不猜）：普通行内代码 / 纯文本 / 未知类型 / 非对象 / 缺 value
  assert.equal(normalizeMathNode({ type: 'inlineCode', value: 'plain code' }), null)
  assert.equal(normalizeMathNode({ type: 'text', value: '价格 $5' }), null)
  assert.equal(normalizeMathNode({ type: 'mysteryMath', value: 'x' }), null)
  assert.equal(normalizeMathNode({ type: 'inlineMath' }), null)
  assert.equal(normalizeMathNode({ type: 'inlineMath', value: 42 }), null)
  assert.equal(normalizeMathNode(null), null)
  assert.equal(normalizeMathNode('$x$'), null)

  // 真假判断与归一结果同一个口径
  assert.equal(isMathNode({ type: 'inlineMath', value: 'x' }), true)
  assert.equal(isMathNode({ type: 'text', value: '$x$' }), false)
})

test('extractMathSource：公式节点给源码，非公式节点给 null', () => {
  const ast = parse('a $x$ b\n\n$$\ny^2\n$$\n')
  const inline = ast.children[0].children[1]
  const block = ast.children[1]

  assert.equal(extractMathSource(inline), 'x')
  assert.equal(extractMathSource(block), 'y^2')
  assert.equal(extractMathSource(ast.children[0].children[0]), null, '普通文本节点不该有公式源码')

  // 负向对照：把公式节点换成普通文本，同一个函数必须给 null
  assert.equal(extractMathSource({ type: 'text', value: 'x' }), null)
})

test('index 按文档顺序递增，行内行间共用计数器', () => {
  const items = collect(['a $x$ b', '', '$$', 'y', '$$', '', 'c $z$ d'].join('\n'))

  assert.deepEqual(items.map((item) => item.kind), ['inline', 'block', 'inline'])
  assert.deepEqual(items.map((item) => item.source), ['x', 'y', 'z'])
  assert.deepEqual(items.map((item) => item.index), [0, 1, 2])
  assert.deepEqual(items.map((item) => item.closed), [true, true, true])

  // 负向对照：只取行间公式时，kind 过滤真的起作用（否则说明 kind 全填成了同一个值）
  assert.deepEqual(items.filter((item) => item.kind === 'block').map((item) => item.source), ['y'])
})

test('不给原文时 closed 一律 true（无从判断，不凭空报未闭合）', () => {
  const markdown = ['$$', 'x', ''].join('\n')
  const withoutSource = collectMathBlocks(parse(markdown))
  assert.deepEqual(withoutSource.map((item) => item.closed), [true])

  // 同一个 AST，给了原文才判得出来 —— 证明 `closed` 只由第二个参数驱动
  assert.deepEqual(collectMathBlocks(parse(markdown), markdown).map((item) => item.closed), [false])
})
