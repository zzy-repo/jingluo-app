/**
 * `@jingluo/attachment-sdk` 唯一公开入口。
 *
 * 对外只有一件东西：`createAttachmentParser()`。其余导出都是类型 / 常量（诊断与验收要用）。
 * 故意**不**导出 `selectParsers` / `createNativeParserPorts` 这类内部装配件：
 * 一旦导出，调用方就会绕过工厂自己拼表，`mode` 的语义（尤其 native 模式的装配期失败）就守不住了。
 *
 * 本包与 Responses 无关：任何文件都不得出现 `responses` 的 import，反之亦然。
 */
export { createAttachmentParser } from './createAttachmentParser.js'
export { readBoundedPickedBytes, type PickedByteReader } from './boundedPickedBytes.js'
export { NATIVE_PARSER_ID_PREFIX, nativeParserVersionOf } from './adapters/native.js'
export { FALLBACK_ENGINE_VERSION } from './adapters/wasm-or-js.js'
export type {
  NativeAttachmentFormat,
  NativeAttachmentHost,
  NativeParseFailureCode,
  NativeParseRequest,
  NativeParseResult,
} from './ports/nativeAttachmentHost.js'
export type {
  AttachmentParseResult,
  AttachmentParser,
  AttachmentParserDiagnostic,
  AttachmentParserDiagnosticEvent,
  AttachmentParserEngine,
  AttachmentParserMode,
  AttachmentParserOptions,
} from './types.js'
