import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/* ══════════════════════════════════════════════════════════════════════════
 * RD-1：超长输入的保护闸（audit/domains/03-render.md）
 *
 * 实测（V8，仓库内脚本）：同一段文本「中间没有空白」时解析耗时是**二次方**的 ——
 * 2 万 162ms、4 万 682ms、8 万 2927ms、20 万 35632ms；而带空格的长文本是线性的
 * （10 万字符 59ms）。聊天页对每个流式 delta 都会重解析整段正文，所以一条「无空格长串」
 * 就能把主线程吃满（真机 Hermes 更慢）。
 *
 * 闸门的口径：**超阈值就不进入完整解析**，改由调用方按纯文本渲染（内容一字不少）。
 * 阈值不是「猜的」：单 token 8000 字符时解析约 30~40ms，是「一条消息可接受的单次代价」上限。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 单 token（连续非空白字符）长度上限；超过就放弃富文本解析 */
export const MARKDOWN_MAX_TOKEN_CHARS = 8000

/** 正文总长上限；超过就放弃富文本解析（再长也不值得为排版付解析代价） */
export const MARKDOWN_MAX_TOTAL_CHARS = 400_000

/** 解析闸门的判定结果：`plain` 表示「不要交给 fromMarkdown」 */
export type MarkdownRenderPlan =
  | { readonly mode: 'rich' }
  | { readonly mode: 'plain'; readonly reason: 'too-long' | 'long-token'; readonly size: number }

/** 围栏行（``` / ~~~）。围栏**内部**允许有超长的单行（minified JSON / base64），不算长 token。 */
const FENCE_LINE = /^\s{0,3}(```|~~~)/

/** 围栏之外的「最长连续非空白串」长度（线性扫描，不构造 AST） */
const longestTokenOutsideFence = (input: string): number => {
  let longest = 0
  let inFence = false
  for (const line of input.split('\n')) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || line.length <= longest) {
      continue
    }
    for (const match of line.matchAll(/\S+/g)) {
      if (match[0].length > longest) {
        longest = match[0].length
      }
    }
  }
  return longest
}

/**
 * 解析闸门：**纯函数、O(n)、不构造 AST**，调用方可以先用它决定「要不要富文本」。
 * 顺序有意为之 —— 先按总长掐掉（一次比较），再扫 token（避免为 50 万字符做无用的扫描）。
 */
export const planMarkdownRender = (input: string): MarkdownRenderPlan => {
  if (input.length > MARKDOWN_MAX_TOTAL_CHARS) {
    return { mode: 'plain', reason: 'too-long', size: input.length }
  }
  const longest = longestTokenOutsideFence(input)
  if (longest > MARKDOWN_MAX_TOKEN_CHARS) {
    return { mode: 'plain', reason: 'long-token', size: longest }
  }
  return { mode: 'rich' }
}

/**
 * RD-6：链接 scheme 白名单 —— 只放行 `http:` / `https:`。
 *
 * 解析层用它在出 AST 前把 `javascript:` / `data:` 等降级成纯文字，渲染层在用之前再判一次
 * （同一份判定，防止上层直接把 url 塞进打开逻辑）。**两端共用这一个函数**，不要各写一份。
 *
 * 不用 `new URL()` 是有意的：`javascript:alert(1)` 在部分运行时也能构造出 URL 对象，
 * 而这里要的只是「协议头是不是 http(s) 且真有主机名」这一条确定性判断。
 */
export const isOpenableLinkUrl = (raw: string): boolean => {
  const value = raw.trim()
  if (value === '') {
    return false
  }
  const scheme = /^([a-zA-Z][a-zA-Z\d+.-]*):/.exec(value)?.[1]?.toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') {
    return false
  }
  // `https:/broken`（缺主机名）也不算可打开
  return /^https?:\/\/[^\s/?#]+/i.test(value)
}

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  { sources, disableLink, skipPlanCheck }: { sources: Source[] | undefined; disableLink: boolean; skipPlanCheck?: boolean }
): Root {
  // RD-1：超阈值直接降级成「一个纯文本段落」返回，**不进入 fromMarkdown**。
  // 内容一字不改（整段原文都在这个 text 节点里），只是不再给富文本排版；
  // 调用方可以再用 `planMarkdownRender` 判一次，给用户一句「已简化显示」。
  if (skipPlanCheck !== true && planMarkdownRender(input).mode === 'plain') {
    return { type: 'root', children: [{ type: 'paragraph', children: [text(input)] }] }
  }
  const ast = fromMarkdown(input, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  const raw = (node: Nodes) => input.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      ;(node as Parent).children = node.children.flatMap(simplify) as RootContent[]
    }
    switch (node.type) {
      case 'link':
        // RD-6：只留 http(s) 链接；`javascript:` / `data:` / `file:` 等一律降级成纯文字
        // （文字保留，不给任何可点入口 —— 打开链接的出口也用它再挡一次）
        return disableLink || !isOpenableLinkUrl(node.url ?? '') ? node.children : [node]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...node.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}

export type IncrementalPoint = { readonly offset?: number }

export type IncrementalBlockNode<Node> = {
  readonly type: string
  readonly children?: readonly Node[] | undefined
  readonly position?: { readonly start?: IncrementalPoint; readonly end?: IncrementalPoint }
}

export type StreamingMarkdownSnapshot<Node> = {
  readonly text: string
  readonly blocks: readonly Node[]
  readonly stableCount: number
  readonly tailOffset: number
}

const REFERENCE_DEFINITION_LINE = /^[ \t]{0,3}\[[^\]]+\]:/m
const BLANK_LINE_GAP = /^\r?\n[ \t]*\r?\n[\r\n \t]*$/
const NEWLINE_GAP = /^\r?\n[\r\n \t]*$/
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/

function shiftPoint(point: IncrementalPoint | undefined, offset: number): IncrementalPoint | undefined {
  if (point === undefined || point.offset === undefined) {
    return point
  }
  return { ...point, offset: point.offset + offset }
}

function shiftOffsets<Node extends IncrementalBlockNode<Node>>(node: Node, offset: number): Node {
  return {
    ...node,
    ...(node.children && { children: node.children.map((child) => shiftOffsets(child, offset)) }),
    ...(node.position && {
      position: {
        start: shiftPoint(node.position.start, offset),
        end: shiftPoint(node.position.end, offset),
      },
    }),
  }
}

function freezeBlockTree<Node extends IncrementalBlockNode<Node>>(node: Node): Node {
  if (Object.isFrozen(node)) {
    return node
  }
  if (node.children) {
    for (const child of node.children) {
      freezeBlockTree(child)
    }
    Object.freeze(node.children)
  }
  if (node.position) {
    if (node.position.start) {
      Object.freeze(node.position.start)
    }
    if (node.position.end) {
      Object.freeze(node.position.end)
    }
    Object.freeze(node.position)
  }
  return Object.freeze(node)
}

function isClosedFenceRaw(raw: string): boolean {
  const firstBreak = raw.indexOf('\n')
  if (firstBreak < 0) {
    return false
  }
  const openMatch = FENCE_OPEN.exec(raw.slice(0, firstBreak))
  if (openMatch === null) {
    return false
  }
  const fence = openMatch[1]
  if (fence === undefined) {
    return false
  }
  const lastBreak = raw.lastIndexOf('\n')
  const lastLine = raw.slice(lastBreak + 1).trimEnd()
  const closePattern = fence[0] === '`' ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/
  const closeMatch = closePattern.exec(lastLine)
  return closeMatch !== null && (closeMatch[1]?.length ?? 0) >= fence.length
}

function isClosedMathRaw(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('$$') || !trimmed.endsWith('$$') || trimmed.length < 4) {
    return false
  }
  return trimmed.lastIndexOf('$$') >= 2
}

function isStableBoundary<Node extends IncrementalBlockNode<Node>>(
  text: string,
  block: Node,
  nextBlock: Node,
): boolean {
  const start = block.position?.start?.offset
  const end = block.position?.end?.offset
  const next = nextBlock.position?.start?.offset
  if (start === undefined || end === undefined || next === undefined) {
    return false
  }
  if (text[next - 1] !== '\n' || text[next] === '\uFEFF') {
    return false
  }
  const gap = text.slice(end, next)
  if (block.type === 'paragraph' || block.type === 'heading' || block.type === 'thematicBreak') {
    return BLANK_LINE_GAP.test(gap)
  }
  if (block.type === 'code') {
    const raw = text.slice(start, end)
    return NEWLINE_GAP.test(gap) && isClosedFenceRaw(raw)
  }
  if (block.type === 'math' || block.type === 'mathBlock') {
    const raw = text.slice(start, end)
    return BLANK_LINE_GAP.test(gap) && isClosedMathRaw(raw)
  }
  // 列表 / 表格 / 引用块之后已出现空行分隔的异类稳定前导块，语义上不会再与后续内容合并，可以安全冻结复用（P1）。
  if (block.type === 'list' || block.type === 'table' || block.type === 'blockquote') {
    const nextDifferentClosed = nextBlock.type !== block.type
    return nextDifferentClosed && BLANK_LINE_GAP.test(gap)
  }
  return false
}

/**
 * 增量 Markdown 块级 AST 解析与不可变前缀缓存：
 * - 对已闭合的段落、围栏代码块（```...``` / ~~~...~~~）、KaTeX 公式块（$$...$$）、标题与分隔线冻结复用；
 * - 仅对最后一个未闭合活跃块（及其当前上下文尾部）执行解析；
 * - 遇到引用式链接定义（`[id]: ...`）、非追加改写或终态结算时自动回落全量解析，确保 AST 与全量解析严格一致。
 */
export function parseStreamingMarkdown<Node extends IncrementalBlockNode<Node>>(
  text: string,
  streaming: boolean,
  previous: StreamingMarkdownSnapshot<Node> | null,
  parse: (source: string) => readonly Node[],
): StreamingMarkdownSnapshot<Node> {
  if (!streaming) {
    return { text, blocks: parse(text), stableCount: 0, tailOffset: 0 }
  }

  const prevLen = previous?.text.length ?? 0
  const samePrefix = previous !== null && text.length >= prevLen && (
    text === previous.text ||
    (text.slice(0, prevLen) === previous.text)
  )
  // 若已有前置校验无引用定义且为纯追加，只需检查新增片段（含换行起始衔接）是否存在引用定义，避免每帧扫全文。
  const refScanSlice = samePrefix && prevLen > 0
    ? text.slice(Math.max(0, text.lastIndexOf('\n', prevLen - 1)))
    : text
  if (REFERENCE_DEFINITION_LINE.test(refScanSlice)) {
    return { text, blocks: parse(text), stableCount: 0, tailOffset: 0 }
  }

  const retained = samePrefix ? previous : null
  const offset = retained?.tailOffset ?? 0
  const prefix = retained ? retained.blocks.slice(0, retained.stableCount) : []
  const parsed = parse(text.slice(offset))
  const tail = offset === 0 ? parsed : parsed.map((node) => shiftOffsets(node, offset))
  let tailOffset = offset
  let stableCount = prefix.length

  for (let index = tail.length - 2; index >= 0; index -= 1) {
    const block = tail[index]
    const nextBlock = tail[index + 1]
    if (block === undefined || nextBlock === undefined) {
      continue
    }
    const nextOffset = nextBlock.position?.start?.offset
    if (nextOffset !== undefined && isStableBoundary(text, block, nextBlock)) {
      for (let i = 0; i <= index; i += 1) {
        const stableNode = tail[i]
        if (stableNode !== undefined) {
          freezeBlockTree(stableNode)
        }
      }
      tailOffset = nextOffset
      stableCount += index + 1
      break
    }
  }

  return { text, blocks: [...prefix, ...tail], stableCount, tailOffset }
}
