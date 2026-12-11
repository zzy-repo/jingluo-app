/**
 * Phase 4 迁移切片的公开面：`boot/`（F15 启动决策 + journal/状态机）+ `bridge/`（IDB v12–v15 → SQLite 桥）。
 *
 * 为什么用两个**命名空间**而不是把两者扁平 `export *` 出来：两套迁移各有一批同名符号，
 * 其中 `Checksum` / `Clock` / `IdSource` 是「名字一样、来路不同」的典型 —— 扁平导出会直接撞名
 * （TS2308），勉强改名又会把「谁是谁」的线索从调用点抹掉。命名空间让调用方一眼看出
 * `boot.decideBoot(...)` 与 `bridge.runBridgeMigration(...)` 分属哪套，也保留了各自的历史命名。
 *
 * 共用的端口在 `./ports.ts`（真源 `@jingluo/contracts/migration` + 字节版 `ByteChecksum`），
 * 这里额外扁平导出四个端口类型，方便调用方写 `import type { Clock } from '@jingluo/infrastructure/migration'`。
 */
export * as boot from './boot/index.js'
export * as bridge from './bridge/index.js'
export type { ByteChecksum, Checksum, Clock, IdSource } from './ports.js'
