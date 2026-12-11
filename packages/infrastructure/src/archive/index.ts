/**
 * `@jingluo/infrastructure/archive` —— 归档 ZIP 与加密信封的**纯编解码**（Phase 4 归档切片）。
 *
 * 为什么在基础设施包：`fflate`（ZIP）与 WebCrypto（AES-GCM / PBKDF2）都是纯算法能力，
 * 而业务包 `@jingluo/core` 被 MONO-CORE-PURE 明令禁止 import `fflate`、DOM 全局与平台库。
 * 所以「字节进、字节出」的这一层下沉到这里，`@jingluo/core/history` 只处理归档**文档**语义。
 *
 * 安全防线（迁移时逐条保留，不许「重构掉」）：
 *   ① Zip Slip / 路径穿越 —— `zipReader.decodePath`（`../evil.json`、盘符、反斜杠、NUL 一律拒）
 *   ② 压缩炸弹 · 解压总字节 —— `zipReader.readDirectory` 的 `MAX_INFLATE_TOTAL_BYTES`（读字节前判）
 *   ③ 压缩炸弹 · 压缩比 —— `MAX_INFLATE_RATIO` + `RATIO_MIN_OUTPUT_BYTES`（专拦全零包）
 *   ④ 同名条目 —— 中央目录重复路径 → `ArchiveError('duplicate', path)`
 *   ⑤ 清单必须在首位 —— 属归档文档语义，由 `@jingluo/core/history` 的 `decodeArchive` 判定
 *   ⑥ 导出侧体积闸 —— `zipWriter.assertWithinExportLimit`（写第一个字节之前拒）
 */

export * from './zipReader.js'
export * from './zipWriter.js'
export * from './encryptedArchive.js'
export * from './encryptedArchiveWebCrypto.js'
