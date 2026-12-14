/**
 * 降级路径：仓内既有实现（`DEFAULT_PARSERS` = docx / doc / pdf / txt）。
 *
 * 「降级」不是「关掉优化」，而是**回到今天线上跑的那套解析器**：
 *   · docx 真实现（fflate 解 zip + document.xml 抽正文，packages/infrastructure/src/parsers/docx.ts）；
 *   · doc 真实现（有界 CFB / Word 97–2003 主正文）；
 *   · pdf 目前是 `no-capability` 桩（pdf.ts:70-76，`parserVersion: 'pdf@0'`）—— 如实失败，不造假；
 *   · txt 真实现（txt.ts）。
 * 因此 `mode:'fallback'` 的行为与「没有本 SDK 时」逐字节一致，这是可回滚的定义。
 *
 * 文件名里的 `wasm-or-js` 是**出口名**而不是现状描述：本包只保证「不走原生时用这套」，
 * 将来把 docx/pdf 换成 WASM 形态（同一个 `ParserPort` 契约）时，改这里即可，上层零改动。
 */
import { fileExtensionOf, type ParserPort } from '@jingluo/contracts/attachments'

/** 降级路径的「引擎版本」，进 `AttachmentParser.engineVersion`（诊断用，不参与缓存键 —— 缓存键由各端口自己的 parserVersion 决定）。 */
export const FALLBACK_ENGINE_VERSION = 'repo-js@1'

const LAZY_TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'yml', 'yaml', 'xml', 'html', 'htm',
  'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'sh', 'bat', 'ini', 'toml', 'conf', 'sql',
])

type ParsersMod = typeof import('@jingluo/infrastructure/parsers')
let cachedParsersPromise: Promise<ParsersMod> | null = null
const loadRepoParsers = (): Promise<ParsersMod> => {
  cachedParsersPromise ??= import('@jingluo/infrastructure/parsers')
  return cachedParsersPromise
}

/**
 * 按需异步加载的默认降级解析器描述表：
 *  · `parserId` / `parserVersion` / `accepts` 与 `@jingluo/infrastructure/parsers` 逐字同源，同步装配期零差异；
 *  · 真正调用 `parse()` 时才通过动态 `import()` 拉取 `fflate` / `docCompound` / XML 解析实现，将其从首屏主包 `__common.js` 剥离。
 */
const LAZY_DEFAULT_PARSERS: readonly ParserPort[] = [
  {
    parserId: 'docx',
    parserVersion: 'docx@1',
    accepts: (file) =>
      file.mimeType.toLowerCase() === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      fileExtensionOf(file.name) === 'docx',
    parse: async (input, limits) => (await loadRepoParsers()).docxParser.parse(input, limits),
  },
  {
    parserId: 'doc',
    parserVersion: 'doc@1',
    accepts: (file) => fileExtensionOf(file.name) === 'doc' || file.mimeType.toLowerCase() === 'application/msword',
    parse: async (input, limits) => {
      const mod = await loadRepoParsers()
      const doc = mod.DEFAULT_PARSERS.find((p) => p.parserId === 'doc')!
      return doc.parse(input, limits)
    },
  },
  {
    parserId: 'pdf',
    parserVersion: 'pdf@0',
    accepts: (file) => file.mimeType.toLowerCase() === 'application/pdf' || fileExtensionOf(file.name) === 'pdf',
    parse: async (input, limits) => (await loadRepoParsers()).pdfParser.parse(input, limits),
  },
  {
    parserId: 'txt',
    parserVersion: 'txt@1',
    accepts: (file) => {
      const mime = file.mimeType.toLowerCase()
      if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/x-yaml') {
        return true
      }
      return LAZY_TEXT_EXTENSIONS.has(fileExtensionOf(file.name))
    },
    parse: async (input, limits) => (await loadRepoParsers()).txtParser.parse(input, limits),
  },
]

export const createFallbackParserPorts = (
  parsers: readonly ParserPort[] = LAZY_DEFAULT_PARSERS,
): readonly ParserPort[] => parsers
