/**
 * F09 history 的公开出口（真源已迁入 `@jingluo/core/history`，Phase 4 归档切片）。
 *
 * 装配方（`backup.ts` / `commitImport` 的调用方）只需要提供端口：会话读取、原件读取、导入事务、保护点。
 * 本层自己不碰 IndexedDB、不碰定时器、不写日志；ZIP 字节层面的编解码在
 * `@jingluo/infrastructure/archive`（`zipReader` / `zipWriter` / 加密信封），本包只吃「有序条目 + 字节」。
 *
 * 导出用显式清单而不是一路 `export *`：`paths.ts` 与 `archive.ts` 都有一个 `MANIFEST_PATH`
 * （值同为 `manifest.json`，一个描述 ZIP 条目名、一个描述归档文档首条目），`export *` 会让这个名字
 * 变成「模糊导出」而被 ESM 静默丢掉 —— 显式列出才不会有「本地能 import、打包后没了」的坑。
 */

export * from './types.js'
export * from './errors.js'
export * from './archive.js'
export * from './format.js'
export * from './inspect.js'
export * from './planImport.js'
export * from './merge.js'
export * from './mergeSessions.js'
export * from './commitImport.js'
export * from './protection.js'
export * from './export.js'
export { getReplyText } from './replyText.js'
// `MANIFEST_PATH` 只取 `archive.js` 那一份（文档首条目）；`paths.ts` 的同名常量等价，不再重复导出。
export {
  USER_PATH,
  INDEX_PATH,
  sessionPath,
  sessionFilesDir,
  parseSessionPath,
  imagePath,
} from './paths.js'
