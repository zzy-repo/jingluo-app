/**
 * Phase 2 门面：Responses / SR 协议 SDK 的真源已迁到 `packages/responses-sdk/src/`
 * （`@jingluo/responses-sdk`）。
 *
 * 保留本路径只为零改动：`tests/unit/sr-incremental-sdk.test.mjs` 与 `tests/manual/sr-*.mjs`
 * 都按老路径 `src/services/api/responses/index.ts` 加载。本文件不再持有任何实现
 * （改逻辑请改 packages/responses-sdk，别在这里加代码）。
 */
export * from '../../../../packages/responses-sdk/src/index.js'
