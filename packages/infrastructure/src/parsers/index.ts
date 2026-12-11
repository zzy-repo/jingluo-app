/**
 * 解析器注册表（W13-04 子项 C 的装配面）。
 *
 * 这里放的三件事都**不能**放进各个解析器里，否则每个实现都要自己写一遍（迟早各写各的）：
 *   1. **选谁解析**：按注册顺序选第一个 `accepts` 的（顺序敏感：`docx` 必须排在 `txt` 前）；
 *   2. **预算**：字节上限在选之前判（别把 200MB 读进内存），字符上限由解析器在自己出口处判；
 *   3. **缓存**：键 = `sha256 + parserVersion`。同一份原件、同一个版本只解析一次；
 *      版本一变键就变 —— 这是「解析器升级后老缓存不会盖住新行为」的唯一保证。
 *
 * 缓存什么、不缓存什么：
 *   · **只缓存成功结果**。失败（加密 / 损坏 / 无能力）不缓存 —— 加密文件的 `/Encrypt` 也可能
 *     来自一次误判，失败被缓存住就再也不会重试；而成功结果的重算代价是最大的那一份。
 *   · `warnings` 是否完整随实现而定（`attachmentRepository` 的 SQLite 缓存只存正文，
 *     读回来 `warnings` 为空）；这一点在 `attachmentRepository.ts` 的文件头写清了。
 */

import {
  parseCacheKey,
  parserFail,
  selectParser,
  type ParsedDocument,
  type ParserCachePort,
  type ParserInput,
  type ParserLimits,
  type ParserPort,
} from '@jingluo/contracts/attachments'
import { DEFAULT_PARSER_LIMITS } from '@jingluo/contracts/limits'
import { docParser } from './doc.js'
import { docxParser } from './docx.js'
import { pdfParser } from './pdf.js'
import { txtParser } from './txt.js'

export { docxParser, extractDocxText, decodeXmlEntities } from './docx.js'
export { pdfParser, PDF_NO_CAPABILITY_MESSAGE, PDF_REQUIRED_DEPENDENCY, looksEncryptedPdf } from './pdf.js'
export { txtParser, normalizeNewlines } from './txt.js'

/**
 * 默认注册顺序。`docx` 在前、`txt` 在后：`txt` 的 `accepts` 兜底范围很宽
 * （任何 `text/*` 与一长串扩展名），排在前面会把压缩包抢走。
 */
export const DEFAULT_PARSERS: readonly ParserPort[] = [docxParser, docParser, pdfParser, txtParser]

export type ParserRegistryOptions = {
  readonly parsers?: readonly ParserPort[]
  /** 缺省用一次性内存缓存（键仍是 sha256+版本，只是不跨进程） */
  readonly cache?: ParserCachePort
  /** 输入没带 `sha256` 时用它算；两者都没有就报错（不允许退化成「每次重解析」） */
  readonly hash?: (bytes: Uint8Array) => Promise<string>
  readonly limits?: Partial<ParserLimits>
}

export type ParserRegistryResult = {
  readonly document: ParsedDocument
  /** true = 命中缓存（没真的跑解析器） */
  readonly cached: boolean
  /** 本次用的缓存键（`<sha256>@<parserVersion>`），便于日志与断言 */
  readonly cacheKey: string
}

export type ParserRegistry = {
  readonly parsers: readonly ParserPort[]
  readonly parse: (input: ParserInput) => Promise<ParserRegistryResult>
}

/** 内存缓存实现（顺序无关，`Map` 保留插入序，便于断言「命中了哪条」）。 */
export const createMemoryParserCache = (): ParserCachePort & {
  readonly size: number
  readonly keys: readonly string[]
  clear: () => void
} => {
  const entries = new Map<string, ParsedDocument>()
  return {
    get size() {
      return entries.size
    },
    get keys() {
      return [...entries.keys()]
    },
    read: async (key) => entries.get(key),
    write: async (key, document) => {
      entries.set(key, document)
    },
    clear: () => {
      entries.clear()
    },
  }
}

export const createParserRegistry = (options: ParserRegistryOptions = {}): ParserRegistry => {
  const parsers = options.parsers ?? DEFAULT_PARSERS
  const cache = options.cache ?? createMemoryParserCache()
  const limits: ParserLimits = { ...DEFAULT_PARSER_LIMITS, ...options.limits }
  const hash = options.hash

  const parse = async (input: ParserInput): Promise<ParserRegistryResult> => {
    // 预算先判：选解析器之前就拒，免得把一个明显超限的大文件先读进来
    if (input.bytes.byteLength > limits.maxBytes) {
      parserFail('too-large', { name: input.name, byteLength: input.bytes.byteLength, maxBytes: limits.maxBytes })
    }

    const parser = selectParser(parsers, { name: input.name, mimeType: input.mimeType })

    let sha256 = input.sha256
    if (sha256 === undefined || sha256 === '') {
      if (hash === undefined) {
        throw new Error(
          'createParserRegistry：既没有注入 hash，输入也没带 sha256 —— 缓存键无法确定（不允许静默退化成每次重解析）',
        )
      }
      sha256 = await hash(input.bytes)
    }

    const cacheKey = parseCacheKey({ sha256, parserVersion: parser.parserVersion })
    const cached = await cache.read(cacheKey)
    if (cached !== undefined) {
      return { document: cached, cached: true, cacheKey }
    }

    const output = await parser.parse({ ...input, sha256 }, limits)
    const document: ParsedDocument = {
      parserId: parser.parserId,
      parserVersion: parser.parserVersion,
      sha256,
      text: output.text,
      warnings: output.warnings ?? [],
    }
    await cache.write(cacheKey, document)
    return { document, cached: false, cacheKey }
  }

  return { parsers, parse }
}
