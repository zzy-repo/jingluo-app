/**
 * F08 parser port：把「把原件变成正文」抽成**可注入的端口**（W13-04 子项 C 的一半）。
 *
 * 为什么是端口而不是直接 import 一个 PDF / DOCX 库：
 *   1. 本仓 `package.json` 里**没有** PDF / DOCX 解析依赖，W13-04 被明确禁止安装新依赖。
 *      把解析器做成端口，实现可以分批落地（`txt` / `docx` 用仓里已有的 `fflate` 真做，
 *      `pdf` 当前构建没有实现 → 明确失败），而**调用方一行不用改**；
 *   2. 解析器的失败面必须**分类清楚**（加密 / 损坏 / 不支持 / 超限 / 无能力），
 *      不能笼统报「解析失败」—— 折叠之后界面只能显示一句「解析失败」，用户点不出原因，
 *      这正是 E10「不静默丢失」要防的形态；
 *   3. 解析是 CPU + 内存密集操作，它必须能在没有浏览器、没有网络的环境里被逐条断言。
 *
 * 另一条硬纪律：**无能力时失败，不返回空正文**。空正文会让上游把「解析不出来」当成
 * 「这份文件是空的」，于是文档被静默吃掉（这是 W13-04 明确要求 fail-closed 的地方）。
 */

/**
 * F08 附件解析契约（Phase 2 解耦：真源从 `src/features/attachments/parserPort.ts` 迁入本包）。
 *
 * 本文件只放**形状与纯函数**：错误分类、解析器端口、缓存键、预算断言、解析器选择。
 * 两个「带数值」的导出（`DEFAULT_PARSER_LIMITS`）留在 `./limits.ts`：契约文件不写策略。
 *
 * 为什么端口要放在 contracts：解析器实现（`@jingluo/infrastructure/parsers`）与业务编排
 * （`@jingluo/core/assets`）分处两个包，两边都要用同一套形状；放在任一侧都会造成跨包反向依赖。
 */

/** 摘要函数端口（`sha256` 由调用方注入：本层与 contracts 都不摸 WebCrypto / node:crypto）。 */
export type HashFn = (data: Uint8Array) => Promise<string>

/**
 * 解析失败分类。**每一种都是一个独立机器码**，调用方据此决定文案 / 是否重试 / 是否降级：
 *  · `encrypted`   —— 文件加密（加密 DOCX 实际是 CFB 容器；加密 PDF 带 `/Encrypt`）；
 *  · `corrupt`     —— 容器/结构坏了（zip 解不开、缺 `word/document.xml`、没有 `%PDF-` 头）；
 *  · `unsupported` —— 本仓不认识这个格式（不是「坏文件」，重试也没用）；
 *  · `too-large`   —— 超过字节或字符上限（**拒绝而不是截断**：截断后的正文会被当成完整正文）；
 *  · `no-capability` —— 格式认识，但**当前构建没有对应的解析实现**（PDF 就属于这一档）。
 *    单独一档的价值：它告诉用户「换个构建/开个开关就能读」，而 `unsupported` 只能换格式。
 */
export type ParserErrorCode = 'encrypted' | 'corrupt' | 'unsupported' | 'too-large' | 'no-capability'

export type ParserErrorDetail = Readonly<Record<string, string | number>>

export class AttachmentParseError extends Error {
  readonly code: ParserErrorCode
  readonly detail: ParserErrorDetail | undefined

  constructor(code: ParserErrorCode, detail?: ParserErrorDetail) {
    super(code)
    this.name = 'AttachmentParseError'
    this.code = code
    this.detail = detail === undefined ? undefined : Object.freeze({ ...detail })
  }
}

/** 抛错并返回 `never`（函数声明才能让 TS 的控制流收窄生效，见 `errors.ts` 的同类说明）。 */
export function parserFail(code: ParserErrorCode, detail?: ParserErrorDetail): never {
  throw new AttachmentParseError(code, detail)
}

export const isAttachmentParseError = (error: unknown): error is AttachmentParseError =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AttachmentParseError'

/** 解析预算：字节上限在前（别把 200MB 读进内存），字符上限在后（输出不许无限膨胀）。 */
export type ParserLimits = {
  readonly maxBytes: number
  readonly maxChars: number
}

/** 解析入参：文件名 / MIME 用来选解析器，字节是原件，`sha256` 是缓存键的一半。 */
export type ParserInput = {
  readonly bytes: Uint8Array
  readonly name: string
  readonly mimeType: string
  /**
   * 原件摘要（调用方通常已经在入库时算过）。
   * 缺省时由注册表用注入的 `hash` 现场算 —— 端口本身**不**摸 WebCrypto / node:crypto。
   */
  readonly sha256?: string
}

/** 解析器产出的「原料」：正文 + 可见的告警（被忽略的结构，不静默）。 */
export type ParserOutput = {
  readonly text: string
  /** 例如「跳过 N 个嵌入对象」；空数组表示一切结构都被理解并保留 */
  readonly warnings?: readonly string[]
}

/**
 * 解析器端口。实现方（`src/infrastructure/attachments/parsers/*.ts`）只需要回答两件事：
 * 「这个文件归不归我」和「把字节变成正文」。缓存、预算、版本比对**不**在实现里
 * —— 那些是注册表的职责，否则每个解析器都要各写一遍（迟早各写各的）。
 */
export type ParserPort = {
  /** 稳定标识，如 `txt` / `docx` / `pdf`；进日志与错误详情 */
  readonly parserId: string
  /**
   * 解析器版本。**缓存键的一半**：同一份原件、同一个版本只解析一次；
   * 解析逻辑一旦改动就必须 +1，否则老缓存会把新算法挡在门外（用户看到的是旧正文）。
   */
  readonly parserVersion: string
  /** 是否接收这个文件（按扩展名 / MIME，不读内容） */
  readonly accepts: (file: { readonly name: string; readonly mimeType: string }) => boolean
  /** 解析；失败必须抛 `AttachmentParseError`（分类明确），**不许**返回空正文冒充成功 */
  readonly parse: (input: ParserInput, limits: ParserLimits) => Promise<ParserOutput>
}

/** 解析结果（注册表补齐版本 / 摘要，缓存里存的就是这个形状）。 */
export type ParsedDocument = {
  readonly parserId: string
  readonly parserVersion: string
  /** 原件摘要（小写十六进制）；缓存键的另一半 */
  readonly sha256: string
  readonly text: string
  readonly warnings: readonly string[]
}

/**
 * 解析结果缓存端口。键恒为 `parseCacheKey({sha256, parserVersion})`。
 * 两个实现：内存（测试 / 单次会话）与 `attachment_texts` 表（`attachmentRepository`）。
 */
export type ParserCachePort = {
  read: (key: string) => Promise<ParsedDocument | undefined>
  write: (key: string, document: ParsedDocument) => Promise<void>
}

/**
 * 缓存键 = `sha256 + parserVersion`。
 *
 * 为什么两个都要：只按 sha256 缓存 → 解析器升级后仍然命中旧正文（改动等于没上线）；
 * 只按版本缓存 → 同一份文件每轮都重解析（大文档每次发送都卡一次）。
 * 用 `@` 分隔而不是拼接：摘要与版本各自是定长/无歧义片段，分隔符让「谁是谁」在日志里一眼可读。
 */
export const parseCacheKey = (input: { readonly sha256: string; readonly parserVersion: string }): string =>
  `${input.sha256}@${input.parserVersion}`

/** 取小写扩展名（不含点）；没有扩展名时为空串。 */
export const fileExtensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * 按注册顺序选第一个接收该文件的解析器；都不接收 → `unsupported`（重试无意义，换格式才有用）。
 * 顺序敏感：`docx` 必须排在 `txt` 前面（否则「只要是字节就当文本」的解析器会先把 zip 抢走）。
 */
export const selectParser = <P extends ParserPort>(
  parsers: readonly P[],
  file: { readonly name: string; readonly mimeType: string }
): P => {
  for (const parser of parsers) {
    if (parser.accepts(file)) {
      return parser
    }
  }
  return parserFail('unsupported', { name: file.name, mimeType: file.mimeType })
}

export type AttachmentLibraryKind = 'photos' | 'files'
export type AttachmentLibraryAccess = 'granted' | 'limited' | 'denied' | 'unavailable'

export interface AttachmentLibraryEntry {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly kind: 'file' | 'directory'
}

export interface AttachmentLibraryPort {
  access(kind: AttachmentLibraryKind, request?: boolean): Promise<AttachmentLibraryAccess>
  list(kind: AttachmentLibraryKind, offset?: number, limit?: number, parentId?: string | null): Promise<readonly AttachmentLibraryEntry[]>
  select(kind: AttachmentLibraryKind, id: string): Promise<{
    readonly uri: string
    readonly name: string
    readonly mimeType: string
    readonly size: number
  }>
}

/** 字节 / 字符预算的统一判定（各解析器都用它，避免各写一份阈值）。 */
export const assertWithinParserLimits = (
  input: { readonly byteLength: number; readonly chars: number; readonly name: string },
  limits: ParserLimits
): void => {
  if (input.byteLength > limits.maxBytes) {
    parserFail('too-large', { name: input.name, byteLength: input.byteLength, maxBytes: limits.maxBytes })
  }
  if (input.chars > limits.maxChars) {
    parserFail('too-large', { name: input.name, chars: input.chars, maxChars: limits.maxChars })
  }
}
