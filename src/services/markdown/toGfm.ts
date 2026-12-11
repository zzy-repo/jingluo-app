/**
 * 表格 → GFM 源码（上游 #821：「表格可复制为 GFM」）。
 *
 * 上游口径：复制出来的必须是**可以直接粘回 Markdown** 的表格源码，
 * 不再是「把单元格文字用空格拼起来」的散乱纯文本 —— 粘到别处还得手工重排。
 *
 * 本文件只做 AST → 字符串，不碰剪贴板：
 *
 *   const gfm = tableToGfm(tableNode)
 *
 * ── 写死的口径（每条都有单测，改动请连带改测）─────────────────────────────
 *
 * 1. **对齐**：`left → :---`、`right → ---:`、`center → :---:`、`null → ---`。
 *    `null` 表示原文没写对齐标记，**不**替用户默认成左对齐（那会把「没表态」变成事实）。
 *
 * 2. **单元格里的 `|`**：转义成 `\|`。整格文本先按节点渲染、再统一转义，
 *    所以代码段里的竖线也会被转义 —— GFM 要求如此（不转义的话表格会被切成多列，
 *    实测 `` | `a|b` | `` 会整块退化成段落）。
 *
 * 3. **单元格里的换行**：折成 `<br>`（写死，不选空格）。
 *    空格会把两句话粘成一个词，`<br>` 粘回 Markdown 后仍是语义换行。
 *    注意：粘回去再解析时它是 `html` 节点（`<br>` 原文），不是 `\n` 文本 —— 视觉等价、节点不等价。
 *
 * 4. **行长度不齐 / 缺行**：按**最宽**的那一行补齐（缺的补空单元格，多的保留）。
 *    列数 = `max(align.length, 各行单元格数)`，因此「分隔行的列数比内容少」这种脏数据也能救活，
 *    不会丢内容。补齐后产出的仍是合法 GFM。
 *
 * 5. **空表 / 只有表头**：
 *    - 只有表头（`rows.length === 1`）→ 表头行 + 分隔行，合法 GFM；
 *    - 一列都没有（没有行也没有 align）→ 返回 `''`。这种表没有任何可复制内容，
 *      硬造一个 `|  |` 只会让用户粘出一张假表；
 *    - 有 `align` 但没有任何行 → 按 align 的列数产出一张空表头的合法表格。
 *
 * 6. 结果**不带**末尾换行：调用方拼到剪贴板 / 文件里时自己决定加不加。
 *
 * 兼容两种表格节点：mdast 的 `table`（`children` = 行，第一行是表头）与
 * `astContract.ts` 的窄契约 `MdTable`（`head` + `rows`，单元格在 `cells` 里）。
 */

/** 单元格内的换行折成什么。写死成 `<br>`，理由见文件头第 3 条。 */
const CELL_BREAK = '<br>'

type UnknownRecord = Readonly<Record<string, unknown>>

const asRecord = (value: unknown): UnknownRecord | null =>
  typeof value === 'object' && value !== null ? (value as UnknownRecord) : null

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * 纯文本节点转义：反斜杠加倍。
 *
 * 为什么必须先加倍反斜杠：下一步会把 `|` 转义成 `\|`，如果原文单元格里本来就有一个反斜杠
 * （`C:\Users`、`a\|b`），拼出来的 `\\|` 会被解析成「转义的反斜杠 + 列分隔符」——
 * 表格当场被切错列。加倍后 `\\` 还原成 `\`、`\|` 还原成 `|`，粘回去逐字一致。
 *
 * 只对**文本**节点做；代码段里的反斜杠是内容，不动（代码段里只有 `|` 需要转义）。
 */
const escapeText = (value: string): string => value.replaceAll('\\', '\\\\')

/**
 * 行内代码 → GFM 代码段。
 *
 * 内容里有反引号时用更长的定界符包住；首尾是反引号或空格时定界符内侧补一个空格，
 * 否则 ` `` ` + `` `x` `` 会被解析成两个空代码段。
 */
const codeSpan = (value: string): string => {
  const longestRun = Math.max(0, ...Array.from(value.matchAll(/`+/g), (match) => match[0].length))
  const fence = '`'.repeat(longestRun + 1)
  const padded =
    value.startsWith('`') || value.endsWith('`') || value.startsWith(' ') || value.endsWith(' ')
      ? ` ${value} `
      : value
  return `${fence}${padded}${fence}`
}

/** 链接目标：含空白或括号时必须用 `<>` 包住，否则 `)` 会提前结束链接。 */
const linkTarget = (target: string): string => (/[\s()<>]/.test(target) ? `<${target}>` : target)

/** 行内节点 → GFM 片段（未识别的节点优先吐原文，绝不吞内容）。 */
const renderInline = (node: unknown): string => {
  const record = asRecord(node)
  if (record === null) {
    return typeof node === 'string' ? escapeText(node) : ''
  }
  const value = asString(record.value) ?? ''
  const inner = (): string => asArray(record.children).map(renderInline).join('')
  switch (record.type) {
    case 'text':
    case 'rawText':
      return escapeText(value)
    case 'inlineCode':
      return codeSpan(value)
    // 单元格里只能放行内公式：块级公式降级成 `$…$`，保证粘回去还是合法表格
    case 'inlineMath':
    case 'math':
    case 'mathBlock':
      return `$${value}$`
    case 'strong':
      return `**${inner()}**`
    case 'emphasis':
      return `*${inner()}*`
    case 'delete':
      return `~~${inner()}~~`
    case 'link':
      return `[${inner()}](${linkTarget(asString(record.url) ?? asString(record.href) ?? '')})`
    case 'image':
      return `![${asString(record.alt) ?? ''}](${linkTarget(asString(record.url) ?? asString(record.src) ?? '')})`
    case 'break':
      return CELL_BREAK
    case 'html':
      return value
    case 'footnoteReference':
    case 'footnoteRef':
      return `[^${asString(record.label) ?? value}]`
    default:
      return value === '' ? inner() : escapeText(value)
  }
}

/** 单元格最终文本：折换行 → 转义竖线（顺序不能反：`<br>` 里没有竖线，先折再转义最省事）。 */
const escapeCell = (text: string): string =>
  text.replace(/\r\n|\r|\n/g, CELL_BREAK).replaceAll('|', '\\|')

const cellSource = (cell: unknown): string => {
  const record = asRecord(cell)
  if (record === null) {
    return typeof cell === 'string' ? escapeCell(escapeText(cell)) : ''
  }
  const children = asArray(record.children)
  const raw =
    children.length > 0
      ? children.map(renderInline).join('')
      : escapeText(asString(record.value) ?? '')
  return escapeCell(raw)
}

/** 表格节点 → 行数组（mdast 用 `children`，窄契约用 `head` + `rows`）。 */
const rowsOf = (table: UnknownRecord): readonly unknown[] => {
  const children = asArray(table.children)
  if (children.length > 0) {
    return children
  }
  const head = table.head === null || table.head === undefined ? [] : [table.head]
  return [...head, ...asArray(table.rows)]
}

/** 行节点 → 单元格数组（mdast 用 `children`，窄契约用 `cells`）。 */
const cellsOf = (row: unknown): readonly unknown[] => {
  const record = asRecord(row)
  if (record === null) {
    return []
  }
  const children = asArray(record.children)
  return children.length > 0 ? children : asArray(record.cells)
}

const alignsOf = (table: UnknownRecord): readonly (string | null)[] =>
  asArray(table.align).map((align) =>
    align === 'left' || align === 'right' || align === 'center' ? align : null
  )

/** 对齐 → 分隔行里的标记 */
const delimiterOf = (align: string | null): string => {
  switch (align) {
    case 'left':
      return ':---'
    case 'right':
      return '---:'
    case 'center':
      return ':---:'
    default:
      return '---'
  }
}

/**
 * 表格节点 → 可直接粘回 Markdown 的 GFM 表格源码。
 *
 * 入参可以是 mdast 的 `table` 节点，也可以是 `astContract.ts` 的 `MdTable`；
 * 结构不认识（非对象）时返回 `''`，不抛错 —— 复制按钮最不该做的事就是崩。
 */
export const tableToGfm = (node: unknown): string => {
  const table = asRecord(node)
  if (table === null) {
    return ''
  }
  const rows = rowsOf(table).map(cellsOf)
  const aligns = alignsOf(table)
  const columns = Math.max(aligns.length, ...rows.map((cells) => cells.length), 0)
  if (columns === 0) {
    return ''
  }
  const alignAt = (index: number): string | null => aligns[index] ?? null
  const grid = rows.map((cells) =>
    Array.from({ length: columns }, (_, index) => cellSource(cells[index]))
  )
  const header = grid.length > 0 ? grid[0] : Array.from({ length: columns }, () => '')
  const body = grid.slice(1)
  // 列宽 = max(内容最宽, 该列的对齐标记长)：`:---:` 比 `---` 长两位，不把列撑开就会错位
  const widths = Array.from({ length: columns }, (_, index) =>
    Math.max(
      delimiterOf(alignAt(index)).length,
      header[index].length,
      ...body.map((cells) => cells[index].length)
    )
  )
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, index) => cell.padEnd(widths[index])).join(' | ')} |`
  const delimiterLine = line(
    Array.from({ length: columns }, (_, index) => delimiterOf(alignAt(index)))
  )
  return [line(header), delimiterLine, ...body.map(line)].join('\n')
}
