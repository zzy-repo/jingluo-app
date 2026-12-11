/**
 * Attachment SDK 的对外类型面。
 *
 * 契约类型（`ParserPort` / `ParserInput` / `ParserOutput` / `ParsedDocument` / `ParserCachePort`）
 * **一律从 `@jingluo/contracts/attachments` 复用**，本文件不重新定义它们 —— 重新定义会造出
 * 两套结构相似但不兼容的类型，调用方迟早各拿一份。
 * 这里只定义「本 SDK 自己」的概念：模式、诊断、选路结果。
 */
import type {
  ParsedDocument,
  ParserCachePort,
  ParserInput,
  ParserLimits,
  ParserPort,
} from '@jingluo/contracts/attachments'

import type { NativeAttachmentHost } from './ports/nativeAttachmentHost.js'

/** 调用方**请求**的模式。 */
export type AttachmentParserMode = 'auto' | 'native' | 'fallback'

/** 实际**生效**的引擎（`auto` 会收敛到其中之一）。 */
export type AttachmentParserEngine = 'native' | 'fallback'

export type AttachmentParserDiagnosticEvent =
  /** 选路完成（成功路径，两种 mode 都会发） */
  | 'selected'
  /** auto 模式下没有宿主（或宿主不可用），已降级 */
  | 'native-unavailable'
  /** 原生抽取抛错（诊断用，错误本身照常上抛） */
  | 'native-failed'
  /** 某次解析实际由降级路径完成（原生不认这个格式） */
  | 'fallback-used'

export type AttachmentParserDiagnostic = {
  readonly event: AttachmentParserDiagnosticEvent
  readonly mode: AttachmentParserEngine
  readonly detail: Readonly<Record<string, string | number>>
}

export type AttachmentParserOptions = {
  /** 缺省 `'auto'`：有宿主走原生，没有则降级（并上报诊断）。 */
  readonly mode?: AttachmentParserMode
  /** 原生宿主。`null` / 不传 = 本平台没有原生实现（Web、未登记、或 SDK 关闭）。 */
  readonly host?: NativeAttachmentHost | null
  /** 降级解析器表，缺省 `DEFAULT_PARSERS`（docx / pdf / txt）。 */
  readonly fallback?: readonly ParserPort[]
  /** 持久化缓存。不传 = 注册表自带的内存缓存（进程内、随实例重建）。 */
  readonly cache?: ParserCachePort
  /** sha256 实现。`ParserInput` 不带 `sha256` 时用它现算（移动端注入 `fallbackSha256Hex`）。 */
  readonly hash?: (bytes: Uint8Array) => Promise<string>
  /** 预算覆盖，缺省 `DEFAULT_PARSER_LIMITS`（64MB / 4M 字符）。 */
  readonly limits?: Partial<ParserLimits>
  readonly onDiagnostic?: (diagnostic: AttachmentParserDiagnostic) => void
}

export type AttachmentParseResult = {
  readonly document: ParsedDocument
  readonly cached: boolean
  /** `sha256@parserVersion`，验收要抓这个值判断缓存是否按引擎版本失效。 */
  readonly cacheKey: string
  /** 本次正文的实际来源。缓存命中时按 `document.parserId` 反推，不按请求模式猜。 */
  readonly via: AttachmentParserEngine
}

export type AttachmentParser = {
  /** 实际生效的引擎（构造期定死，不随单次解析变化）。 */
  readonly mode: AttachmentParserEngine
  /**
   * 实际生效的引擎版本**描述符**：原生 = 宿主上报的那一串（标量 `xberg-1.5.5`，或
   * `xlsx=calamine-0.39.0;txt=builtin-text-1` 这样的逐格式映射），降级 = `repo-js@1`。
   *
   * 它只用于诊断与展示，**不是**逐格式版本的权威来源：一个原生装配里可能同时有几种引擎，
   * 想知道某个格式究竟按哪个版本解析/缓存，看该次 `AttachmentParseResult.document.parserVersion`
   * （`calamine-xlsx@calamine-0.39.0`）或 `ParserPort.parserVersion`。**不要解析这个字符串**。
   */
  readonly engineVersion: string
  /** 实际参与选路的顺序表（原生在前，降级兜底）。 */
  readonly parsers: readonly ParserPort[]
  readonly parse: (input: ParserInput) => Promise<AttachmentParseResult>
}
