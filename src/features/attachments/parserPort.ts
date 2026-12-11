/**
 * Phase 2 门面：附件业务域真源已迁到 `packages/core/src/assets/parserPort.ts`（`@jingluo/core/assets`）。
 *
 * 保留本路径只为零改动：Web 侧与 apps/mobile 的既有 import 继续按老名字解析，
 * 本文件不再持有任何实现（改逻辑请改 packages/core，别在这里加代码）。
 */
export * from '../../../packages/core/src/assets/parserPort.js'
