/**
 * P3-b 迁移 journal 的出口。
 *
 * P3-i（W5-3）起，本目录**已经**接进真实启动入口：`boot.ts` 是「取事实 → 判四态 → 决定是否继续
 * 启动」的唯一通路，`src/main.tsx` 用它把 `state-unknown` / `migration-failed` 落到只读恢复入口，
 * `src/services/chat/db.ts` 在启动初始化处按「先记开始再碰数据」「meta 先于状态文件」写 journal。
 * `store.ts` 仍不接线（那属于别的 WP）。本文件只导出合同、纯逻辑、IDB 端口实现与启动通路，
 * 供接线与用例使用（详见 evidence/w4-b-report.md、evidence/w5-3-report.md）。
 */
export * from './types.js'
export * from './ports.js'
export * from './journal.js'
export * from './state.js'
export * from './launch.js'
export * from './boot.js'
export * from './migrator.js'
export * from './idbPorts.js'
