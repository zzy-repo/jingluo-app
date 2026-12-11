// W13-08 子项 C：表格复制为 GFM（上游 #821 的纯逻辑部分，不涉及 UI）
//
// 上游口径：「表格可复制为 GFM —— 复制出来的就是可直接粘回 Markdown 的表格源码」。
// 所以这里最有价值的断言是**往返一致性**：`parse(表格原文)` → `tableToGfm` → `parse` 回来，
// 结构必须一致（对齐 + 每个单元格的文字）。只断言「输出里有 `|`」这种便宜的断言挡住了回归。
//
// 另外守四件事（每条都是写死的口径，见 `toGfm.ts` 文件头）：
//   1. 对齐：left/right/center/null → `:---` / `---:` / `:---:` / `---`；
//   2. 单元格里的 `|` 转义成 `\|`（含代码段里的竖线）；
//   3. 单元格里的换行折成 `<br>`（不选空格）；
//   4. 行长度不齐补齐、只有表头、空表都有确定结果。

import test from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { tableToGfm } = await loadTsModule('src/services/markdown/toGfm.ts')
const { toMdAst } = await loadTsModule('src/services/markdown/parse.ts')

const parse = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

/** 真解析一段 Markdown，取第一张表格（拿不到就当场失败，别让后面的断言空转） */
const tableOf = (markdown) => {
  const table = parse(markdown).children.find((node) => node.type === 'table')
  assert.ok(table, `真解析没拿到 table 节点，本用例失效：${JSON.stringify(markdown)}`)
  return table
}

/** 单元格文字（把行内节点拍平成字符串，够用来比对往返） */
const cellText = (children) =>
  (children ?? []).map((node) => (node.type === 'text' ? node.value : (node.value ?? ''))).join('')

/**
 * 表格结构快照：对齐 + 单元格文字矩阵，**按最宽的列补齐**。
 *
 * 为什么要补齐再比：原文里「分隔行列数 < 某一行单元格数」这种脏数据，mdast 会照原样留着
 * （实测对齐数组 2 项、第三行 3 个单元格）。`tableToGfm` 会把它规整成 3 列，
 * 所以两边都补齐到同一宽度再比，比的是「信息有没有丢」，不是「数组长度凑不凑巧相等」。
 */
const structureOf = (table) => {
  const rows = table.children.map((row) => row.children.map((cell) => cellText(cell.children)))
  const columns = Math.max(table.align?.length ?? 0, ...rows.map((row) => row.length), 0)
  return {
    align: Array.from({ length: columns }, (_, index) => table.align?.[index] ?? null),
    rows: rows.map((row) => Array.from({ length: columns }, (_, index) => row[index] ?? '')),
  }
}

/** 往返：原文 → GFM → 再解析，结构必须一致；返回 GFM 供后续断言 */
const assertRoundTrip = (markdown) => {
  const original = tableOf(markdown)
  const gfm = tableToGfm(original)
  const reparsed = tableOf(gfm)
  assert.deepEqual(structureOf(reparsed), structureOf(original), `往返回不来：\n${gfm}`)
  return gfm
}

test('基本表：对齐映射到 GFM 标记，且能再解析回同样的对齐', () => {
  const markdown = '| a | b | c | d |\n| :-- | --: | :-: | --- |\n| 1 | 2 | 3 | 4 |'
  const gfm = assertRoundTrip(markdown)

  const delimiter = gfm.split('\n')[1]
  assert.ok(delimiter.includes(':---'), `缺左对齐标记：${delimiter}`)
  assert.ok(delimiter.includes('---:'), `缺右对齐标记：${delimiter}`)
  assert.ok(delimiter.includes(':---:'), `缺居中标记：${delimiter}`)
  assert.ok(delimiter.includes('| --- '), `缺无对齐标记（默认不该补成左对齐）：${delimiter}`)

  // null 不许被默认成 left —— 那是把「原文没表态」写成事实
  assert.deepEqual(structureOf(tableOf(gfm)).align, ['left', 'right', 'center', null])

  // 输出不带末尾换行
  assert.ok(!gfm.endsWith('\n'), '复制出来的源码多了末尾换行')

  // 负向对照：改一个单元格，结构快照必须不同
  const changed = tableToGfm(
    tableOf('| a | b | c | d |\n| :-- | --: | :-: | --- |\n| 1 | 2 | 3 | 999 |')
  )
  assert.notDeepEqual(structureOf(tableOf(changed)), structureOf(tableOf(gfm)))
})

test('单元格里的 | 转义成 \\|（不转义会把表格切成多列）', () => {
  const markdown = '| a \\| b | c |\n| --- | --- |\n| x | y |'
  const gfm = assertRoundTrip(markdown)

  assert.ok(gfm.includes('a \\| b'), `竖线没转义：${JSON.stringify(gfm)}`)
  // 负向对照：原文里未转义的 `|` 会整块退化成段落 —— 证明「转义」这一步不是多余的
  assert.equal(parse('| `a|b` | x |\n| --- | --- |').children[0].type, 'paragraph')

  const structure = structureOf(tableOf(gfm))
  assert.equal(structure.rows[0][0], 'a | b')
  assert.equal(structure.rows[0].length, 2, '竖线把单元格切成了多列')
})

test('代码段里的竖线也要转义，且往返后仍是行内代码', () => {
  const markdown = '| `a|b` | **x** |\n| --- | --- |\n| 1 | 2 |'
  // 上面这段原文本身就不合法（裸竖线），先确认这点，再用转义后的原文做往返
  assert.equal(parse(markdown).children[0].type, 'paragraph')

  const escaped = '| `a\\|b` | **x** |\n| --- | --- |\n| 1 | 2 |'
  const gfm = assertRoundTrip(escaped)
  assert.ok(gfm.includes('`a\\|b`'), `代码段里的竖线没转义：${JSON.stringify(gfm)}`)

  const cell = tableOf(gfm).children[0].children[0]
  assert.equal(cell.children[0].type, 'inlineCode')
  assert.equal(cell.children[0].value, 'a|b')
})

test('行长度不齐：按最宽的行补齐，产出仍是合法 GFM', () => {
  const markdown = '| a | b |\n| --- | --- |\n| 1 |\n| 1 | 2 | 3 |'
  const gfm = assertRoundTrip(markdown)
  const lines = gfm.split('\n')

  // 每行的竖线数一致（补齐后列数统一），否则粘回去会错列
  const pipes = lines.map((line) => line.split('|').length)
  assert.deepEqual(new Set(pipes).size, 1, `列数没对齐：${JSON.stringify(lines)}`)

  const structure = structureOf(tableOf(gfm))
  assert.deepEqual(structure.rows, [
    ['a', 'b', ''],
    ['1', '', ''],
    ['1', '2', '3'],
  ])
  // 多出来的第 3 列内容没被丢掉
  assert.equal(structure.rows[2][2], '3')
  assert.equal(structure.align.length, 3)
})

test('只有表头：表头 + 分隔行，合法 GFM', () => {
  const markdown = '| a | b |\n| --- | --- |'
  const gfm = assertRoundTrip(markdown)

  assert.equal(gfm.split('\n').length, 2, `只有表头的表不应带数据行：\n${gfm}`)
  assert.deepEqual(structureOf(tableOf(gfm)).rows, [['a', 'b']])
})

test('空表 / 只有对齐 / 非表格节点：都有确定结果且不抛错', () => {
  // 一列都没有：没有任何可复制的内容 → 空串（硬造 `|  |` 只会粘出一张假表）
  assert.equal(tableToGfm({ type: 'table', align: [], children: [] }), '')
  // 结构不认识：不抛错，给空串（复制按钮最不该做的事就是崩）
  assert.doesNotThrow(() => tableToGfm(null))
  assert.equal(tableToGfm(null), '')
  assert.equal(tableToGfm(undefined), '')
  assert.equal(tableToGfm({}), '')

  // 有 align 却没有行：按 align 的列数产出一张空表头的合法表格
  const alignOnly = tableToGfm({ type: 'table', align: ['left'], children: [] })
  assert.equal(alignOnly, '|      |\n| :--- |')
  assert.equal(parse(alignOnly).children[0].type, 'table')
})

test('单元格里的换行折成 <br>', () => {
  // 单元格内换行**解析不出来**（GFM 表格的行在换行处就结束了），所以这一条只能直接喂节点，
  // 不是偷懒：`| a` 换行 `b |` 在 GFM 里根本不成表格。
  const synthesized = {
    type: 'table',
    align: [null],
    children: [
      {
        type: 'tableRow',
        children: [
          { type: 'tableCell', children: [{ type: 'text', value: 'a\nb' }] },
        ],
      },
    ],
  }
  const gfm = tableToGfm(synthesized)

  assert.ok(gfm.includes('a<br>b'), `换行没折成 <br>：${JSON.stringify(gfm)}`)
  assert.ok(!gfm.includes('\n\n'), '折行后出现了空行，粘回去会断成两张表')
  assert.equal(gfm.split('\n').length, 2, `一行单元格被折成了多行：\n${gfm}`)

  // 折出来的 GFM 本身仍能被解析成表格（结构合法），`<br>` 作为 html 节点保留
  const reparsed = tableOf(gfm)
  assert.equal(reparsed.children[0].children[0].children[1].value, '<br>')

  // 真解析里的 `<br>` 原样保留（这是同一条口径的另一半）
  const roundTripped = assertRoundTrip('| a<br>b | c |\n| --- | --- |\n| 1 | 2 |')
  assert.ok(roundTripped.includes('a<br>b'))
})

test('中文与反斜杠单元格往返后逐字一致', () => {
  const markdown = '| 名称 | 路径 |\n| :-- | --- |\n| 中文 | C:\\\\Users\\\\a |'
  const gfm = assertRoundTrip(markdown)

  const structure = structureOf(tableOf(gfm))
  // rows[0] 是表头行，数据行从 rows[1] 开始
  assert.equal(structure.rows[1][0], '中文')
  assert.equal(structure.rows[1][1], 'C:\\Users\\a')

  // 负向对照：反斜杠若不加倍，`\\|` 会被读成「转义反斜杠 + 列分隔符」，表格当场切错
  assert.ok(gfm.split('\n')[2].includes('C:\\\\Users\\\\a'), `反斜杠没加倍：${gfm}`)
})
