/**
 * TXT 解析器（W13-04 子项 C）—— **真实现，零依赖**。
 *
 * 覆盖的现实：一份「纯文本」文件在真实世界里至少有四种姿态，全都必须读对：
 *   1. **BOM**：Windows 记事本存 UTF-8 时带 `EF BB BF`。不剥掉，正文第一个字符会是一个
 *      看不见的 U+FEFF，拼进上下文后模型偶尔会把它当成内容（也污染「首行是否为空」的判断）。
 *   2. **UTF-16**：记事本「Unicode」存的是 UTF-16LE（`FF FE`），「Unicode big endian」是
 *      `FE FF`。不认 BOM 就会把每个字符之间读成 NUL，整份文件变成乱码。
 *   3. **CRLF / CR**：换行是 `\r\n` 还是 `\r` 会影响「按行切」「行数」这类下游判断，
 *      统一归一成 `\n`，让后续处理只有一个换行口径。
 *   4. **坏字节**：图片被改名成 `.txt`、或者文件是 GBK 编码时，UTF-8 解码会产出 U+FFFD。
 *      这里**失败关闭**报 `corrupt`，而不是把一串替换字符当正文解析成功 ——
 *      「解析成功但满屏 �」是用户最难自查的一种失败。
 *
 * 空文件是合法输入：返回空正文（**不是**错误）。它和「解析失败」是两件事，
 * 调用方在上下文预算里对空正文有单独的处理（`contextBuilder` 的 `empty-text`）。
 */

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

/** 认作文本的扩展名（与 `services/uploadExts.ts` 的白名单同口径，但不 import 它：本解析器只按自己认识的判） */
const TEXT_EXTENSIONS = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'log',
  'yml',
  'yaml',
  'xml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'java',
  'go',
  'rs',
  'c',
  'h',
  'cpp',
  'hpp',
  'sh',
  'bat',
  'ini',
  'toml',
  'conf',
  'sql',
])

const startsWith = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte)

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const
const UTF16LE_BOM = [0xff, 0xfe] as const
const UTF16BE_BOM = [0xfe, 0xff] as const

/** 换行归一：`\r\n` 与单独的 `\r` 都变成 `\n`（顺序敏感：先处理两字节的，再处理单字节的）。 */
export const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

/** 解码结果 + 实际采用的编码（进 `warnings`，让「为什么这份文件读出来是这样」有迹可循）。 */
type DecodedText = { readonly text: string; readonly encoding: 'utf-8' | 'utf-16le' | 'utf-16be' }

const decode = (bytes: Uint8Array, name: string): DecodedText => {
  if (startsWith(bytes, UTF16LE_BOM)) {
    // TextDecoder 的 'utf-16le' 会**自己吞掉** BOM，这里显式切片只是为了不依赖那个行为
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le' }
  }
  if (startsWith(bytes, UTF16BE_BOM)) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be' }
  }
  const body = startsWith(bytes, UTF8_BOM) ? bytes.subarray(3) : bytes

  // NUL 字节只出现在二进制里：宁可报「看起来是二进制」，也不要把一段二进制当正文
  for (const byte of body) {
    if (byte === 0x00) {
      parserFail('corrupt', { name, reason: 'binary-content', hint: '文件含 NUL 字节，不像文本文件' })
    }
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(body)
  if (text.includes('\ufffd')) {
    // 非法 UTF-8 序列（典型来源：GBK 文件、被改名的二进制）
    parserFail('corrupt', { name, reason: 'invalid-utf8', hint: '不是合法的 UTF-8 文本（可能是 GBK 编码或非文本文件）' })
  }
  return { text, encoding: 'utf-8' }
}

export const txtParser: ParserPort = {
  parserId: 'txt',
  /**
   * 版本号是缓存键的一半：解码/归一逻辑一改就必须 +1，否则老缓存里的正文会盖住新行为。
   * v1 = BOM 剥离 + UTF-16 支持 + 换行归一 + 坏字节失败关闭。
   */
  parserVersion: 'txt@1',
  accepts: (file) => {
    if (file.mimeType.toLowerCase().startsWith('text/')) {
      return true
    }
    const mime = file.mimeType.toLowerCase()
    if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/x-yaml') {
      return true
    }
    return TEXT_EXTENSIONS.has(fileExtensionOf(file.name))
  },
  parse: async (input: ParserInput, limits: ParserLimits = DEFAULT_PARSER_LIMITS): Promise<ParserOutput> => {
    assertWithinParserLimits({ byteLength: input.bytes.byteLength, chars: 0, name: input.name }, limits)
    const decoded = decode(input.bytes, input.name)
    // 少数写入方会在剥离 BOM 后仍残留一个 U+FEFF（例如二次拼接），一并去掉
    const withoutBom = decoded.text.startsWith('\ufeff') ? decoded.text.slice(1) : decoded.text
    const text = normalizeNewlines(withoutBom)
    assertWithinParserLimits({ byteLength: input.bytes.byteLength, chars: text.length, name: input.name }, limits)
    return {
      text,
      warnings: decoded.encoding === 'utf-8' ? [] : [`按 ${decoded.encoding} 解码（BOM 指示）`],
    }
  },
}
