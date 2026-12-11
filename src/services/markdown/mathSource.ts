/**
 * 公式的「复制源码」—— 拿到的是原始 TeX，不是渲染后的文本（上游 #821 的纯逻辑部分）。
 *
 * 上游口径：**行内公式与行间公式都提供「复制」，拿到的是原始 TeX。**
 * 所以不能拿渲染结果（KaTeX 的 HTML / RN 的 `View` 树）反推文本 —— 那里已经没有 `\frac` 了。
 * 唯一可信的来源是解析结果里的 `value`（配合 `mathCompat.ts` 做形态归一）。
 *
 * 本文件只产出数据，不碰剪贴板、不碰 UI：
 *   `collectMathBlocks(ast, source?)` → `[{ kind, source, index, closed }]`
 *   渲染器把 `source` 原样塞给剪贴板 API 即可（行内 / 行间走同一个函数，不会出现
 *   「行内复制出来少了两块钱符号、行间多了一个换行」这类两处口径）。
 *
 * ── 三条口径 ─────────────────────────────────────────────────────────────
 *
 * 1. **逐字**：`source` 就是解析器给的 TeX 内容，本层不转义、不加反斜杠、不折叠空白。
 *    实测 `inlineMath.value` 是 `'\alpha 中文'`、`math.value` 是 `'\frac{1}{2}'`，
 *    与原文一致（单测逐字断言）。
 *
 * 2. **trim 只有一处，而且不是本层做的**：`micromark-extension-llm-math` 在切**行内**
 *    定界符时已经把内容首尾的空白吃掉（`$ x + 1 $` → `'x + 1'`）；**行间**公式不 trim，
 *    缩进原样保留（`$$\n  x^2  \n$$` → `'  x^2  '`）—— 这两条都在单测里逐字断言了。
 *    本层**不再**二次 trim：多 trim 一次，`$ a\ b $` 这类靠空白排版的公式就会变形，
 *    行间公式的缩进也会丢（那是排版信息，不是噪声）。
 *
 * 3. **未闭合不崩**：流式输出到一半时 `$$\n x + 1` 这种没有收尾的公式，
 *    mdast 会照常吐一个 `math` 节点（形状上与已闭合的一模一样），此时 `closed` 为 `false`，
 *    渲染器据此标「未闭合公式 / 还在输出」，不要让用户复制一段半截 TeX。
 *    行内 `$x + 1`（没闭合）压根不会产生节点 —— 它是普通文本，天然不崩。
 */

import { normalizeMathNode } from './mathCompat.js'
import type { MathKind } from './mathCompat.js'

/** 一条公式的源码记录。 */
export interface MathSourceItem {
  readonly kind: MathKind
  /** 原始 TeX 逐字（见文件头三条口径） */
  readonly source: string
  /** 该公式在文档中的出现顺序，从 0 开始；行内行间共用同一个计数器 */
  readonly index: number
  /**
   * 定界符是否闭合。`false` = 流式还没输出完（或原文确实少了一个 `$$`）。
   * 只有把原文（第二个参数）传给 `collectMathBlocks` 时才判得出来 ——
   * mdast 对「未闭合的 `$$`」和「已闭合的 `$$`」给的是同一种节点，形状上分不出来
   * （`astContract.ts` 里 `scanFence` 为同一件事留过同样的注释）。
   * 不传原文时一律 `true`（无从判断，不能凭空报未闭合）。
   */
  readonly closed: boolean
}

/** 节点的源码区间（字符偏移）；mdast 的 `position` 带 offset 时才有。 */
const offsetSpan = (node: unknown): { readonly start: number; readonly end: number } | null => {
  if (typeof node !== 'object' || node === null) {
    return null
  }
  const position = (node as { position?: { start?: { offset?: unknown }; end?: { offset?: unknown } } }).position
  const start = position?.start?.offset
  const end = position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number' || end < start) {
    return null
  }
  return { start, end }
}

/**
 * 看原文切片是否真的以收尾定界符结束。
 *
 * 为什么不用节点字段：mdast 的 `math` 节点**没有** `closed` / `partial` 之类的字段，
 * 未闭合的 `$$` 与已闭合的节点形状完全相同（都是吃到文末的 `math`），
 * 只能回原文看一眼。`trimEnd` 是必须的：收尾的 `$$` 后面常有行尾空白，`$$   `。
 */
const hasClosingDelimiter = (node: unknown, kind: MathKind, source: string): boolean => {
  const span = offsetSpan(node)
  if (span === null) {
    return true
  }
  const raw = source.slice(span.start, span.end).trimEnd()
  return kind === 'block' ? raw.endsWith('$$') : raw.endsWith('$')
}

/**
 * 单个公式节点 → 原始 TeX；不是公式（认不出来）返回 `null`。
 *
 * 想在渲染层给公式加「复制」按钮时用它：`null` 就是「这不是公式，别加按钮」。
 */
export const extractMathSource = (node: unknown): string | null => normalizeMathNode(node)?.source ?? null

/**
 * 递归收集一份 AST 里的全部公式（行内 + 行间），按文档顺序编号。
 *
 * 名字沿用上游的 `collectMathBlocks`，但**行内公式也会收**（上游把两者当同一件事：
 * 「两种公式都要能复制源码」）。要只取行间就自己按 `kind === 'block'` 过滤。
 *
 * @param ast    `parse.ts` / `astContract.ts` 产出的任意一层 AST（结构宽松，见 `mathCompat.ts`）
 * @param source 原文。给了才能判定 `closed`；不给则一律按已闭合处理
 */
export const collectMathBlocks = (ast: unknown, source?: string): readonly MathSourceItem[] => {
  const items: MathSourceItem[] = []
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) {
      return
    }
    const normalized = normalizeMathNode(node)
    if (normalized !== null) {
      items.push({
        kind: normalized.kind,
        source: normalized.source,
        index: items.length,
        closed: source === undefined ? true : hasClosingDelimiter(node, normalized.kind, source),
      })
      return
    }
    const children = (node as { children?: unknown }).children
    if (Array.isArray(children)) {
      for (const child of children) {
        visit(child)
      }
    }
  }
  visit(ast)
  return items
}
