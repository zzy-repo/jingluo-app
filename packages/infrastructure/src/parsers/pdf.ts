/**
 * PDF 解析器（W13-04 子项 C）—— **桩 + 明确失败（fail-closed）**。
 *
 * 现状（必须说清，别在别处被读成「已支持」）：本仓 `package.json` 里**没有**任何 PDF 解析依赖，
 * W13-04 又明确禁止 `pnpm install` / 改 `package.json`，而 PDF 正文抽取要求「流解码 +
 * 交叉引用表 + 字体编码表（ToUnicode CMap）」，自己从零实现等于重写一个 pdf.js。
 * 因此这一档的诚实做法是：**认识这个格式，但明确告诉你当前构建没有这项能力**。
 *
 * 三条不做的事（做了就是伪造能力）：
 *   1. 不返回空正文。空正文会被上游当成「这份 PDF 是空的」，于是用户上传的文件被静默吃掉；
 *   2. 不把原始字节按文本解码后当正文返回（那会变成一堆 `%PDF-1.7` 与二进制碎片的噪声，
 *      看起来「解析成功」，实际是在给模型喂垃圾）；
 *   3. 不假装重试有用。`no-capability` 是配置/构建层面的缺口，重试一百次都一样 ——
 *      所以它在错误分类里是独立的一档，而不是 `corrupt` / `unsupported`。
 *
 * 仍然**真做**的两件事（它们不依赖解析库，且能给出比「无能力」更有用的诊断）：
 *   · 头校验：没有 `%PDF-` 的「假 PDF」（改了扩展名的图片/文本）报 `corrupt`，而不是
 *     「无能力」—— 不然用户会去等一个永远不会来的 PDF 支持；
 *   · 加密检测：`/Encrypt` 存在时报 `encrypted`。加密文件即使将来接上 pdf.js 也需要口令，
 *     现在就把原因说准，用户才知道要「另存为不加密的 PDF」。
 *
 * 报告口径：`W13-04-REPORT.md` 把 PDF 一项标 **NOT_RUN**，并写明缺什么依赖、需要谁批准。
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

/** 给人看的一句话（界面可以直接显示；同时进错误详情，便于日志排查）。 */
export const PDF_NO_CAPABILITY_MESSAGE = '当前构建无 PDF 解析能力：需要先批准并加入 PDF 解析依赖后才能提取正文'

/** PDF 解析若获批准，最小可用依赖（写在这里是为了让「缺什么」有明确答案，而不是一句「缺库」）。 */
export const PDF_REQUIRED_DEPENDENCY = 'pdfjs-dist'

const ASCII_PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d] as const // "%PDF-"
/** 规范允许头部前有少量垃圾字节（最多 1024），所以在前 1KB 里找。 */
const HEADER_SCAN_BYTES = 1024

const findAscii = (bytes: Uint8Array, needle: readonly number[], from: number, to: number): number => {
  const limit = Math.min(to, bytes.length) - needle.length
  for (let index = Math.max(0, from); index <= limit; index += 1) {
    let hit = true
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (bytes[index + offset] !== needle[offset]) {
        hit = false
        break
      }
    }
    if (hit) {
      return index
    }
  }
  return -1
}

const asciiBytes = (text: string): number[] => [...text].map((char) => char.charCodeAt(0))

/** 是否含 `/Encrypt`（加密 PDF 的 trailer 标志）。 */
export const looksEncryptedPdf = (bytes: Uint8Array): boolean =>
  findAscii(bytes, asciiBytes('/Encrypt'), 0, bytes.length) !== -1

export const pdfParser: ParserPort = {
  parserId: 'pdf',
  /**
   * v0：**没有实现**。保留一个版本号是为了让缓存键在「将来接上真解析器」时自然失效
   * （v0 → v1 会让所有旧条目重算），也因为 `parseCacheKey` 需要它。
   */
  parserVersion: 'pdf@0',
  accepts: (file) => {
    const mime = file.mimeType.toLowerCase()
    if (mime === 'application/pdf') {
      return true
    }
    return fileExtensionOf(file.name) === 'pdf'
  },
  parse: async (input: ParserInput, limits: ParserLimits = DEFAULT_PARSER_LIMITS): Promise<ParserOutput> => {
    assertWithinParserLimits({ byteLength: input.bytes.byteLength, chars: 0, name: input.name }, limits)

    if (findAscii(input.bytes, ASCII_PDF_HEADER, 0, HEADER_SCAN_BYTES) === -1) {
      // 改了扩展名的图片 / 文本：这不是 PDF，报「无能力」会把用户引到错误的方向
      parserFail('corrupt', { name: input.name, reason: 'missing-pdf-header' })
    }
    if (looksEncryptedPdf(input.bytes)) {
      parserFail('encrypted', { name: input.name, reason: 'pdf-encrypt-flag', hint: 'PDF 已加密，需先另存为不加密版本' })
    }

    // 走到这里说明：确实是 PDF、没加密，但本构建没有解析实现 → 明确失败，**不返回空正文**
    parserFail('no-capability', {
      name: input.name,
      reason: 'pdf-parser-not-bundled',
      requiredDependency: PDF_REQUIRED_DEPENDENCY,
      message: PDF_NO_CAPABILITY_MESSAGE,
      parserVersion: 'pdf@0',
    })
  },
}
