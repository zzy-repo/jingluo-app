/**
 * 六态启动状态的**词汇**（叶子文件：不 import 同目录任何文件）。
 *
 * 为什么单独一个文件：`types.ts` 的 `LaunchDecision.bootState` 要引用它，`bootStates.ts`（决策矩阵）要引用
 * `types.ts` 的 `INSTALL_STATES` 等 —— 词汇若放在任一边，两文件就互相 import（门禁 check:cycles）。
 * 放进叶子文件两边都单向依赖它；`bootStates.ts` 原样 re-export，对外导出集合不变。
 */

/** 六态（规范判定）。行序即词汇顺序，不含稳态 `migrated`。 */
export const BOOT_STATES = [
  'confirmed-fresh',
  'legacy-readable',
  'legacy-unreadable',
  'unknown',
  'migration-incomplete',
  'migration-verify-failed',
] as const
export type BootState = (typeof BOOT_STATES)[number]

/** 稳态：已迁移完成、四方一致 → 正常启动。不属于六态。 */
export const STEADY_BOOT_STATE = 'migrated' as const
export type BootStateOrSteady = BootState | typeof STEADY_BOOT_STATE
