/**
 * 过渡期兼容门面（Phase 4）：迁移切片真源已迁到 `packages/infrastructure/src/migration/boot/idbPorts.js`。
 *
 * 保留本路径只为不打断既有调用方（apps/mobile/src/shell 的深层 import、src/services/chat/db.ts、tests/unit/w5-*）；Phase 5 收口后删除，
 * 调用方改走 `@jingluo/infrastructure/migration`。
 *
 * 门面只有 `export *` 一行：导出集合与真源逐字相同（`tests/unit/p4m-migration-ports.test.mjs` 用
 * 硬编码清单核对两侧），这样「门面可用」不是靠人肉记得，而是有断言钉住。
 */
export * from '../../../../../packages/infrastructure/src/migration/boot/idbPorts.js'
