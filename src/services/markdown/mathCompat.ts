/**
 * 公式节点的形态归一 —— 「同一段公式在不同解析器下节点形状不同」这一层兼容（上游 #821）。
 *
 * 现状：正文解析走 `parse.ts`（`micromark-extension-llm-math` + `mdast-util-math`），
 * 行内公式是 `inlineMath`、行间公式是 `math`。但公式节点的形状不止这两种：
 *
 *   - `inlineMath` / `math`：mdast 的标准形状（本仓当前解析器）；
 *   - `mathBlock`：`astContract.ts` 的窄契约（渲染层真正消费的那一份）；
 *   - `inlineCode` / `code`：没装公式扩展的解析器会把 `$x$` 原样留成行内代码，
 *     `value` 里连定界符一起（`'$x$'`）。这种情况下定界符是**结构证据**，不是内容。
 *
 * 所以「取原始 TeX」不能直接读 `node.value`：得先看它是哪种形状。
 * 本文件只做归一，不做渲染，也不猜 —— 认不出来的形状返回 `null`，
 * 由调用方决定「当普通文本」还是「当未闭合公式」（见 `mathSource.ts`）。
 *
 * 两条硬口径：
 *   1. `source` 是**原始 TeX 逐字**：不转义、不加反斜杠、不折叠空白。
 *   2. 只有「结构上确定是公式」才归一出 `source`；靠猜（例如纯文本 `text` 节点里恰好有 `$`）
 *      一律 `null` —— 猜错就会把正文里的金额 `$5` 当成公式。
 */

/** 公式种类。行内 `$x$` / 行间 `$$x$$`。 */
export type MathKind = 'inline' | 'block'

/** 归一之后的公式节点：种类 + 原始 TeX。 */
export interface NormalizedMath {
  readonly kind: MathKind
  /** 原始 TeX 逐字（定界符已去掉；本层不 trim、不转义） */
  readonly source: string
}

/** `$$…$$` 整串被包住（`inlineCode` / `code` 形状的块级公式） */
const blockFenced = /^\$\$([\s\S]*)\$\$$/

/** `$…$` 整串被包住，且里面不再有 `$`（有的话是「代码里恰好像公式」，不当公式） */
const inlineFenced = /^\$([^$]*)\$$/

const asRecord = (node: unknown): Readonly<Record<string, unknown>> | null =>
  typeof node === 'object' && node !== null ? (node as Readonly<Record<string, unknown>>) : null

/**
 * 把任意解析器给出的公式节点归一到 `{ kind, source }`；认不出来返回 `null`。
 *
 * 认得的形状（其余一律 `null`，不猜）：
 *
 * | `type`                             | 结果                                    |
 * | ---------------------------------- | --------------------------------------- |
 * | `inlineMath`                       | `{ inline, value }`                     |
 * | `math` / `mathBlock`               | `{ block, value }`                      |
 * | `inlineCode`（值形如 `$x$`）       | `{ inline, 'x' }`（剥掉定界符）         |
 * | `inlineCode`（值形如 `$$x$$`）     | `{ block, 'x' }`（剥掉定界符）          |
 * | `inlineCode`（其它）               | `null`（就是普通代码，不是公式）        |
 * | 其它（`text` / `code` / 非对象…）  | `null`                                  |
 *
 * `value` 不是字符串时也返回 `null`：宁可显示原文，也不拼一个 `"[object Object]"` 出来。
 */
export const normalizeMathNode = (node: unknown): NormalizedMath | null => {
  const record = asRecord(node)
  if (record === null) {
    return null
  }
  const { type, value } = record
  if (typeof value !== 'string') {
    return null
  }
  switch (type) {
    case 'inlineMath':
      return { kind: 'inline', source: value }
    case 'math':
    case 'mathBlock':
      return { kind: 'block', source: value }
    case 'inlineCode': {
      const block = blockFenced.exec(value)
      if (block !== null) {
        return { kind: 'block', source: block[1] }
      }
      const inline = inlineFenced.exec(value)
      return inline === null ? null : { kind: 'inline', source: inline[1] }
    }
    default:
      return null
  }
}

/** 是不是公式节点（认得出来才算）—— 渲染层据此决定要不要显示「复制」按钮。 */
export const isMathNode = (node: unknown): boolean => normalizeMathNode(node) !== null
