/**
 * DOCX 解析器（W13-04 子项 C）—— **真实现，只用仓里已有的 `fflate`（0.8.3）**。
 *
 * 为什么可以零新增依赖：`.docx` 是一个 zip，正文在 `word/document.xml`。抽取正文只需要
 * 「解压一个条目 + 从 XML 里取文本节点」这两步，`fflate` 的 `unzipSync` 就能做完第一步，
 * 第二步是几十行状态机 —— 不需要任何 OOXML 全家桶。
 *
 * 抽取口径（每一步都对应一个真实失真源）：
 *   · 只认 `word/document.xml`（含 `Word/document.xml` 这类大小写变体）：正文在这里，
 *     页眉页脚、批注、脚注、样式表都在别的部件里，混进来会得到「文档里根本没有的句子」；
 *   · `<w:p>` = 段落结束 → 换行。不做这一步，所有段落会连成一大坨，下游按行分析全错；
 *   · `<w:br/>` / `<w:cr/>` → 换行，`<w:tab/>` → 制表符（否则表格/缩进结构消失）；
 *   · `<w:t>` 里是**转义过的 XML**（`&amp;` / `&lt;` / `&#10;`），必须解回来，
 *     否则用户会看到 `&amp;` 这种字面量；
 *   · `<w:delText>`（修订删除的文字）与 `<w:instrText>`（域代码）**不计入正文**，
 *     但计入 `warnings` —— 「我删掉的句子怎么出现在回答里」是最典型的信任崩塌点。
 *
 * 失败面（分类明确，**绝不返回空正文冒充成功**）：
 *   · `encrypted` —— 加密的 .docx 实际是 OLE/CFB 容器（`D0 CF 11 E0 A1 B1 1A E1`），不是 zip；
 *   · `corrupt`   —— 不是 zip / zip 解不开 / 里面没有 `word/document.xml`；
 *   · `too-large` —— 超过字节或字符上限。
 */

import { unzipSync } from 'fflate'

import {
  assertWithinParserLimits,
  fileExtensionOf,
  parserFail,
  type ParserInput,
  type ParserLimits,
  type ParserOutput,
  type ParserPort,
} from '@jingluo/contracts/attachments'
import { DEFAULT_PARSER_LIMITS } from '@jingluo/contracts/limits'

/** OLE2 / Compound File Binary 魔数：密码保护（加密）的 OOXML 与旧式二进制 .doc 都是这个容器。 */
const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const
/** zip 本地文件头。空包 `PK\x05\x06` / 分卷 `PK\x07\x08` 也接受，交给解压去报具体问题。 */
const ZIP_MAGIC = [0x50, 0x4b] as const

const startsWith = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte)

/** 正文部件名（大小写不敏感匹配尾段）。 */
const isDocumentPart = (name: string): boolean => /(^|\/)word\/document\.xml$/i.test(name)

/** XML 实体解码：命名实体 + 十进制/十六进制字符引用（`&#10;` 就是 docx 里的软换行）。 */
export const decodeXmlEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          return match
        }
        return String.fromCodePoint(codePoint)
      }
    }
  })

/**
 * 从 `word/document.xml` 抽正文。
 *
 * 用一个 token 正则而不是 DOM 解析器：Node 侧没有 DOM，引入一个 XML 解析器就是新增依赖
 * （W13-04 明确禁止），而 OOXML 的正文抽取需要的只是「段落边界 + 文本节点 + 少量换行标记」。
 */
export const extractDocxText = (xml: string): { readonly text: string; readonly warnings: readonly string[] } => {
  const token =
    /<\/w:p>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<w:tab\b[^>]*\/>|<w:t\b[^>]*\/>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g
  const lines: string[] = []
  let buffer = ''
  let match: RegExpExecArray | null = token.exec(xml)
  while (match !== null) {
    const raw = match[0]
    if (raw === '</w:p>') {
      lines.push(buffer)
      buffer = ''
    } else if (raw.startsWith('<w:tab')) {
      // 必须先判 `<w:tab`：它也以 `<w:t` 开头，判断顺序反过来会让制表符被当成空文本节点吞掉
      buffer += '\t'
    } else if (raw.startsWith('<w:t')) {
      const captured = match[1]
      // `<w:t/>`（自闭合空文本节点）没有捕获组，跳过即可
      if (captured !== undefined) {
        buffer += decodeXmlEntities(captured)
      }
    } else {
      // <w:br/> / <w:cr/>
      buffer += '\n'
    }
    match = token.exec(xml)
  }
  // 文档最后一个段落可能没有闭合 `</w:p>`（被截断的 XML）：不能把这段已读到的文字丢掉
  if (buffer !== '') {
    lines.push(buffer)
  }

  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()

  const warnings: string[] = []
  const deleted = xml.match(/<w:delText\b/g)?.length ?? 0
  if (deleted > 0) {
    warnings.push(`跳过 ${deleted} 处修订删除文字（w:delText）`)
  }
  const fieldCodes = xml.match(/<w:instrText\b/g)?.length ?? 0
  if (fieldCodes > 0) {
    warnings.push(`跳过 ${fieldCodes} 处域代码（w:instrText）`)
  }
  const drawings = (xml.match(/<w:drawing\b/g)?.length ?? 0) + (xml.match(/<w:pict\b/g)?.length ?? 0)
  if (drawings > 0) {
    warnings.push(`跳过 ${drawings} 个嵌入图片/对象（本解析器只取文字）`)
  }
  return { text, warnings }
}

export const docxParser: ParserPort = {
  parserId: 'docx',
  /** v1 = 段落/换行映射 + 实体解码 + 修订删除文字排除 + 加密与损坏分类 */
  parserVersion: 'docx@1',
  accepts: (file) => {
    const mime = file.mimeType.toLowerCase()
    if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      return true
    }
    return fileExtensionOf(file.name) === 'docx'
  },
  parse: async (input: ParserInput, limits: ParserLimits = DEFAULT_PARSER_LIMITS): Promise<ParserOutput> => {
    assertWithinParserLimits({ byteLength: input.bytes.byteLength, chars: 0, name: input.name }, limits)

    if (startsWith(input.bytes, CFB_MAGIC)) {
      // 加密的 docx 用 CFB 包着 OOXML 的密文；解压前就拦，避免吐出一堆二进制碎片
      parserFail('encrypted', { name: input.name, reason: 'cfb-container', hint: '文件被加密（或为旧式二进制 .doc）' })
    }
    if (!startsWith(input.bytes, ZIP_MAGIC)) {
      parserFail('corrupt', { name: input.name, reason: 'not-a-zip' })
    }

    // 只解正文部件：一份 50MB 的 docx 里媒体文件能占九成，全都解出来只为取一段文字不值
    let entries: Record<string, Uint8Array>
    try {
      entries = unzipSync(input.bytes, { filter: (file) => isDocumentPart(file.name) })
    } catch (error) {
      parserFail('corrupt', {
        name: input.name,
        reason: 'zip-broken',
        detail: error instanceof Error ? error.message : String(error),
      })
    }

    const partName = Object.keys(entries).find((name) => isDocumentPart(name))
    if (partName === undefined) {
      parserFail('corrupt', { name: input.name, reason: 'missing-document-xml' })
    }
    const part: Uint8Array | undefined = entries[partName]
    if (part === undefined) {
      parserFail('corrupt', { name: input.name, reason: 'missing-document-xml' })
    }

    const xml = new TextDecoder('utf-8').decode(part)
    const extracted = extractDocxText(xml)
    assertWithinParserLimits(
      { byteLength: input.bytes.byteLength, chars: extracted.text.length, name: input.name },
      limits
    )
    return { text: extracted.text, warnings: extracted.warnings }
  },
}
