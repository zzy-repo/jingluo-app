/**
 * `@jingluo/core/context` 的公开出口：上下文压缩的纯业务内核。
 *
 * 五个组件（都不碰 IO、平台、时钟、随机）：
 *   · `BranchPathHasher`（`hash.ts`）—— 分支路径指纹，`sha256(coveredTurnIds.join(NUL))`；
 *   · `CompactionPlanner`（`planner.ts`）—— 水位分档（70/85/90，可配）+ 双闸窗口 + 低水位迟滞
 *     + 「哪一段原文该冻结」（**未越线时也给候选**）+ 二级归并计划（Segment 1 超 30% 时）；
 *   · `selectEpochs`（`epochs.ts`）—— 只挂载「祖先链连续前缀片段 + 指纹相符 + 链上不跳段 +
 *     版本受支持 + 区间不重叠」的纪元，并保证「选中 + 被拒 = 全部输入」；
 *     同文件的 `isEpochEffective` 是「这枚纪元此刻生效吗」的唯一判定（界面层从本包取）；
 *   · `FourSegmentAssembler`（`assembler.ts`）—— 四段式确定性拼接，未越线时原文逐字节透传；
 *   · `assembleContext` —— 上面三步的编排入口（选纪元 → 规划 → 拼装）。
 *
 * 依赖方向：本目录只允许 import `@jingluo/contracts/context`；不得 import 根 `src/`、
 * `@jingluo/infrastructure`、`@jingluo/testing` 与任何平台库（`MONO-CORE-PURE`）。
 */

export * from './types.js'
export * from './hash.js'
export * from './planner.js'
export * from './epochs.js'
export * from './assembler.js'
