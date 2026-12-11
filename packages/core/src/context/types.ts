/**
 * `@jingluo/core/context` 的本地形状（只在本包内流转，不对外暴露成契约）。
 *
 * 对外的 DTO（`CompactionEpoch` / `ContextAssemblyResult` / 错误码）全部来自
 * `@jingluo/contracts/context`；这里只放「纯内核自己的输入输出」：轮次、轮、预算、水位、计划。
 *
 * 为什么单开一份 `ContextBudget` 而不复用根 `src/services/limits.ts`：本包**不得** import 根 `src/`
 *（`MONO-CORE-PURE` / `MONO-CROSS-PKG-REL`），阈值因此以「默认值 + 注入」的方式进来，见 `planner.ts`。
 */

import type { CompactionWatermarkLevel, ContextAssemblyTrim, ContextTrimReason } from '@jingluo/contracts/context'

/**
 * 水位档位 / 越线闸**不在这里定义第二遍**：权威定义是 `@jingluo/contracts/context`
 * （见契约里 `CompactionWatermarkLevel` 的注释：「两处都写一遍联合字面量就是漂移」）。
 * 本文件只做**纯类型重导出**（不产生运行时依赖），调用方继续从 `./types.js` 取也不会断。
 */
export type { CompactionWatermarkLevel, ContextTrimReason } from '@jingluo/contracts/context'

/** 一条原文轮次的角色（只有 user / assistant：system 前缀是 Segment 0，不参与成对预算判断）。 */
export type ContextTurnRole = 'user' | 'assistant'

/**
 * 一条原文轮次：`turnId` 是这条消息在会话树里的**消息 id**（身份），`content` 是**逐字节原文**。
 *
 * 内核从不改写 `content`：不 trim、不归一换行、不重排 —— 一旦内核「顺手美化」历史，
 * 请求前缀就逐字节变了，上游缓存全废（#345 的 25 倍价差就是这么来的）。
 */
export type ContextTurn = {
  readonly turnId: string
  readonly role: ContextTurnRole
  readonly content: string
}

/** 一个「提问 + 回答」整轮：裁剪与冻结的最小单位（成对丢弃，不留没有提问的回答）。 */
export type ContextRound = {
  readonly turnIds: readonly string[]
  readonly chars: number
}

/** 请求侧预算双闸（token 估算上限 + 轮次上限）。 */
export type ContextBudget = {
  readonly maxTokens: number
  readonly maxRounds: number
}

/** 三档水位比例（相对上限）。可配；构造时会强制 `warn ≤ high ≤ hard`。 */
export type CompactionWatermarks = {
  readonly warn: number
  readonly high: number
  readonly hard: number
}

/** 本轮保留了几轮、多少字符、撞的是哪道闸。 */
export type ContextWindowPlan = {
  readonly kept: number
  readonly chars: number
  readonly reason: ContextTrimReason
}

/**
 * 冻结触发口径（`CompactionPlan.freezeTrigger`）：
 *   · `none`       —— 没有可冻结的段（连低水位都没到，或已超预算但没有任何整轮可再裁 ——
 *                    后者看 `oversizeLastTurn`）；
 *   · `preemptive` —— 已过分档水位（70%/85%/90%）但**还没越线**：`frozenTurnIds` 是**候选**，
 *                    这些原文此刻仍在热窗口里照发（后台预压缩据此提前切片）；
 *   · `required`   —— 已经越线：`frozenTurnIds` 是**真的被挤出窗口**的那一段，必须冻结。
 *
 * 上层用它区分「预压缩候选」与「必须裁」，避免把仍在发送的原文又冻一遍（那样会双份计入 token）。
 * 契约侧没有这个字段（它只描述装配结果），因此判据也可以退化为 `trim.reason !== 'none'`。
 */
export type FreezeTrigger = 'none' | 'preemptive' | 'required'

/** 一次规划的全部结论：水位档位、窗口、冻结段、二级归并计划、下一轮锚点、裁剪统计。 */
export type CompactionPlan = {
  /** 当前用量落在哪一档（normal / warn / high / hard） */
  readonly level: CompactionWatermarkLevel
  /** 用量比例 = max(token 占比, 轮次占比)；≥1 即越线 */
  readonly usageRatio: number
  readonly window: ContextWindowPlan
  /** 本轮窗口里发送出去的原文 turnId（有序） */
  readonly keptTurnIds: readonly string[]
  /**
   * 应当冻结成新 Epoch 的原文 turnId（有序）。
   *
   * **与 `reason` 解耦**（缺陷 1 的修法）：未越线时这里也给出「若此刻触发压缩该冻结哪一段」的
   * **候选**，口径与越线时完全一致 —— 裁到 `CONTEXT_LOW_WATERMARK_RATIO`（保留最近一半预算的轮次）。
   * 否则 `usageRatio` 落在 70% / 85% / 90% 三档时候选永远是空数组，双轨调度（后台预压缩、
   * 高水位、硬水位）全部拿不到切片，等于空转。
   *
   * 两种口径的区别见 `freezeTrigger`：`preemptive` 时这些 turnId 仍在本轮热窗口里（候选，不重不漏
   * 的划分被打破，是「子集」）；`required` 时它们已被挤出窗口，与 `keptTurnIds` 恰好构成原文的一个划分。
   */
  readonly frozenTurnIds: readonly string[]
  /** 冻结触发口径：`none` / `preemptive`（未越线的候选）/ `required`（已越线，必须冻结） */
  readonly freezeTrigger: FreezeTrigger
  /** 本轮窗口第一轮的首个 turnId；下一轮把它作为锚点回传，边界就不移动 */
  readonly anchorTurnId: string | undefined
  /** 是否沿用了上一轮冻结下来的边界（锚点命中） */
  readonly anchored: boolean
  /**
   * 「裁剪也解决不了的超预算」（缺陷 5 的修法）：只剩最后一轮、而它自己就撑破上限
   * （或者 Segment 0/1/3 的固定开销本身已超预算）。
   *
   * 此时 `trim.tokensAfter > trim.maxTokens` 但没有任何整轮可再裁 —— 上层据此提示
   * 「这条提问太长，请拆分或减少附件」，而不是把发送失败当成未知错误。
   * 纯内核本地字段，**不进契约**（契约只描述装配结果，不描述这类提示信号）。
   */
  readonly oversizeLastTurn: boolean
  /** Segment 1（已挂载纪元）的压缩后 token 估算合计（二级归并阈值的输入） */
  readonly segment1CompressedTokens: number
  /** Segment 1 是否已超过预算的 `META_EPOCH_TRIGGER_RATIO`（30%，方案 §2.1 口径）且有两枚以上 level-1 */
  readonly metaEpochNeeded: boolean
  /** 应当归并成 level-2 的 level-1 `epochId` 列表（有序；`metaEpochNeeded` 为假时为空） */
  readonly metaEpochCandidates: readonly string[]
  readonly trim: ContextAssemblyTrim
}
