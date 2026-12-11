// W13-08 子项 A：代码块行号（上游 #486 / #821 的纯逻辑部分，不涉及 UI）
//
// 守四件事，每件都用**真解析**（`parse.ts` 的 `toMdAst`）拿到的 `code` 节点做输入，不手搓 AST：
//   1. 三种换行（LF / CRLF / CR）：按源码行编号，`\r` 不许出现在行文本里，更不许算成两行。
//   2. 末尾换行 ≠ 多一个空行；作者手写的空行要保留；空代码块是 0 行（不是 1 行）。
//   3. 软换行的续行**不编号**（`no: null`）—— 上游口径「折行不算新的一行」就落在这里。
//   4. 语言 → 下载扩展名；未知语言回落 `.txt`。
//
// 负向对照：每个正向断言旁边都有一条「输入变一个字节结果必须变」的断言，防止断言写空。
//
// 加载 `.ts` 走 dom-env 的解析钩子（裸 import 会 ERR_MODULE_NOT_FOUND）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { computeCodeLines, guessExtensionByLanguage, numberVisualLines, FALLBACK_EXTENSION } =
  await loadTsModule('src/services/markdown/codeLines.ts')
const { toMdAst } = await loadTsModule('src/services/markdown/parse.ts')

/** 真解析一段 Markdown，按文档顺序取里面所有 `code` 节点 */
const codeBlocksOf = (markdown) => {
  const found = []
  const walk = (node) => {
    if (node.type === 'code') {
      found.push(node)
    }
    for (const child of node.children ?? []) {
      walk(child)
    }
  }
  walk(toMdAst(markdown, { sources: undefined, disableLink: false }))
  return found
}

/** 取第 index 个代码块；拿不到就当场失败（否则后面的断言会对着 undefined 空转） */
const codeOf = (markdown, index = 0) => {
  const block = codeBlocksOf(markdown)[index]
  assert.ok(block, `真解析没拿到第 ${index} 个 code 节点，本用例失效`)
  return block
}

/** 行文本列表（断言用，避免把 no 一起卷进来） */
const texts = (result) => result.lines.map((line) => line.text)

test('LF：按源码行逐行编号 1..n', () => {
  const block = codeOf('```js\nconst a = 1\nconst b = 2\n```')
  const result = computeCodeLines(block.value)

  assert.deepEqual(result.lines, [
    { no: 1, text: 'const a = 1' },
    { no: 2, text: 'const b = 2' },
  ])
  assert.equal(result.lineCount, 2)

  // 负向对照：多一行源码就必须多一个号（断言不是恒真）
  const longer = computeCodeLines(`${block.value}\nconst c = 3`)
  assert.equal(longer.lineCount, 3)
  assert.deepEqual(longer.lines.map((line) => line.no), [1, 2, 3])
})

test('CRLF / CR：不折成两行，也不把 \\r 留在行文本里', () => {
  // 真解析确认 mdast 原样保留了 CRLF / CR（不是我们自己造的输入）
  const crlf = codeOf('```js\r\nconst a = 1\r\nconst b = 2\r\n```')
  assert.equal(crlf.value, 'const a = 1\r\nconst b = 2')

  const crlfResult = computeCodeLines(crlf.value)
  assert.deepEqual(texts(crlfResult), ['const a = 1', 'const b = 2'])
  assert.equal(crlfResult.lineCount, 2)

  const cr = codeOf('```js\rconst a = 1\rconst b = 2\r```')
  assert.equal(cr.value, 'const a = 1\rconst b = 2')

  const crResult = computeCodeLines(cr.value)
  assert.deepEqual(texts(crResult), ['const a = 1', 'const b = 2'])
  assert.equal(crResult.lineCount, 2)

  // 行文本里绝不许残留终结符 —— 否则 RN 的 Text 里会多一个不可见回车
  for (const result of [crlfResult, crResult]) {
    for (const line of result.lines) {
      assert.ok(!/[\r\n]/.test(line.text), `行文本残留了换行符：${JSON.stringify(line.text)}`)
    }
  }

  // 负向对照：CRLF 若被当成两个终结符，行数会变成 4
  assert.notEqual(computeCodeLines('a\r\nb\r\n').lineCount, 4)
})

test('末尾换行不产生多余空行；作者手写的空行保留', () => {
  // 围栏内容 "a\nb\n"：末尾那个终结符是「b 这一行的结束」，不是第三行
  const trailing = codeOf('```\na\nb\n\n```')
  assert.equal(trailing.value, 'a\nb\n')
  const trailingResult = computeCodeLines(trailing.value)
  assert.deepEqual(texts(trailingResult), ['a', 'b'])
  assert.equal(trailingResult.lineCount, 2)

  // 围栏内容 "a\nb\n\n"：第二个空行是作者写的，必须留下
  const blank = codeOf('```\na\nb\n\n\n```')
  assert.equal(blank.value, 'a\nb\n\n')
  const blankResult = computeCodeLines(blank.value)
  assert.deepEqual(texts(blankResult), ['a', 'b', ''])
  assert.equal(blankResult.lineCount, 3)

  // 单个换行 = 一行空行（不是两行）
  assert.deepEqual(texts(computeCodeLines('\n')), [''])

  // 负向对照：`a\nb` 与 `a\nb\n` 行数相同，但 `a\nb\n\n` 必须多一行
  assert.equal(computeCodeLines('a\nb').lineCount, computeCodeLines('a\nb\n').lineCount)
  assert.equal(computeCodeLines('a\nb\n\n').lineCount, 3)
})

test('空代码块是 0 行', () => {
  const empty = codeOf('```\n```')
  assert.equal(empty.value, '')

  const result = computeCodeLines(empty.value)
  assert.deepEqual(result.lines, [])
  assert.equal(result.lineCount, 0)

  // 负向对照：只要有一个字符，就不是 0 行
  assert.equal(computeCodeLines(' ').lineCount, 1)
})

test('软换行的续行不编号（折行不算新的一行）', () => {
  // 视觉行（软换行结果）由渲染层按容器宽度算出来，解析层给不出来，所以这里直接喂视觉行：
  // 源码第 1 行折成 3 个视觉行，第 2 行折成 2 个。
  const numbered = numberVisualLines([
    { text: 'const veryLong = a + b +', sourceLine: 1 },
    { text: '  c + d + e', sourceLine: 1 },
    { text: '  + f', sourceLine: 1 },
    { text: 'const short = 1', sourceLine: 2 },
    { text: '  + 2', sourceLine: 2 },
  ])

  assert.deepEqual(numbered, [
    { no: 1, text: 'const veryLong = a + b +' },
    { no: null, text: '  c + d + e' },
    { no: null, text: '  + f' },
    { no: 2, text: 'const short = 1' },
    { no: null, text: '  + 2' },
  ])

  // 负向对照：视觉行数比源码行数多，但编号序列里只有两个「非空号」
  const numbers = numbered.map((line) => line.no).filter((no) => no !== null)
  assert.deepEqual(numbers, [1, 2])
  assert.equal(numbered.length, 5)
})

test('语言 → 下载扩展名（含未知语言回落 .txt）', () => {
  const markdown = [
    '```js',
    'x',
    '```',
    '```TypeScript',
    'x',
    '```',
    '```brainfuck',
    'x',
    '```',
    '```',
    'x',
    '```',
  ].join('\n\n')

  const langs = codeBlocksOf(markdown).map((block) => block.lang)
  assert.deepEqual(langs, ['js', 'TypeScript', 'brainfuck', null])

  assert.deepEqual(langs.map((lang) => guessExtensionByLanguage(lang)), [
    '.js',
    '.ts',
    FALLBACK_EXTENSION,
    FALLBACK_EXTENSION,
  ])

  // info string 只取第一个词 / 大小写不敏感 / 前导点忽略
  assert.equal(guessExtensionByLanguage('js title="a"'), '.js')
  assert.equal(guessExtensionByLanguage('  PYTHON  '), '.py')
  assert.equal(guessExtensionByLanguage('.tsx'), '.tsx')
  assert.equal(guessExtensionByLanguage('c++'), '.cpp')
  assert.equal(guessExtensionByLanguage(''), FALLBACK_EXTENSION)
  assert.equal(guessExtensionByLanguage(undefined), FALLBACK_EXTENSION)
  assert.equal(guessExtensionByLanguage(null), FALLBACK_EXTENSION)

  // 负向对照：认不出来的语言不许猜（猜错的扩展名比 .txt 更烦人）
  assert.equal(guessExtensionByLanguage('not-a-real-language'), '.txt')
  assert.notEqual(guessExtensionByLanguage('js'), FALLBACK_EXTENSION)
})
