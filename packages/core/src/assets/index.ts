/**
 * F08 attachments 的公开出口。
 *
 * 只导出行为与类型；端口实现（IndexedDB / SQLite / 内存）由装配方提供 ——
 * 这样同一个用例既能在无浏览器环境下跑，也能在真机上跑同一套断言。
 */

export * from './types.js'
export * from './errors.js'
export * from './refCounts.js'
export * from './add.js'
export * from './parse.js'
export * from './upload.js'
export * from './resolve.js'
export * from './release.js'
// W13-04：发送前的上下文注入计划（子项 A）、渠道能力闸门与缺失附件降级（子项 B）、
// 解析器端口（子项 C 的端口面，实现位于 `src/infrastructure/attachments/parsers/**`）。
export * from './contextBuilder.js'
export * from './providerCapabilityGate.js'
export * from './parserPort.js'
