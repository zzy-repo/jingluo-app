/**
 * `src/infrastructure/attachments` 的公开入口（W13-04 新建）。
 *
 * 装配层从这里拿三样东西：
 *   · `parsers/`：解析器实现 + 注册表（`createParserRegistry`，缓存键 = sha256 + parserVersion）；
 *   · `attachmentRepository`：三张附件表的 SQLite 仓储（`AttachmentPorts` + 解析文本缓存）；
 *   · `externalImportPort`：外部文件（用鲸落打开 / 分享）→ 草稿的端口契约与内存 fake。
 *
 * 边界：本目录**只**做映射、SQL、解码与端口实现，不含业务判断（去重、引用计数、预算、
 * 渠道能力都在 `src/features/attachments/**`）。唯一的反向依赖是 `import type` 引
 * `features/attachments` 的端口形状 —— 编译期擦除，运行时没有 features → infra 的边。
 */

export * from './parsers/index.js'
export * from './attachmentRepository.js'
export * from './externalImportPort.js'
