/**
 * 端口子入口：**只**导出原生宿主契约。
 *
 * 契约层的 `ParserPort` / `ParserInput` / `ParserOutput` / `ParsedDocument` / `ParserCachePort`
 * **不在本包重新定义**，直接复用 `@jingluo/contracts/attachments`（已知结论 3：契约够用，
 * 接原生实现不需要改类型）。这里再导出一次会造成「两个 ParserPort」的结构不兼容陷阱，故不做。
 */
export type {
  NativeAttachmentFormat,
  NativeAttachmentHost,
  NativeParseFailureCode,
  NativeParseRequest,
  NativeParseResult,
} from './nativeAttachmentHost.js'
