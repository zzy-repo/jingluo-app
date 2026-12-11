/**
 * `CompactionPlanner`：水位判定 + 窗口裁决 + 「哪一段原文该冻结」+ 二级归并计划。
 *
 * 三条语义都继承自 #122 / #345 的既有实现（本文件是它们在 `@jingluo/core` 的收敛版）：
 *
 * 1. **双闸预算**：token 估算上限 + 轮次上限，从最新一轮往回累积，任一超限就停；
 *    永远至少保留最近一轮（哪怕它自己就超预算）—— 预算再小也要发得出去。
 * 2. **低水位迟滞**（`CONTEXT_LOW_WATERMARK_RATIO = 0.5`）：越线后**一次裁到上限的一半**，
 *    而不是「刚好塞满」。否则裁剪边界每轮前移一格，第一条历史消息每轮都不一样，
 *    上游前缀缓存从第一个 token 起全部作废（命中 0.19 分 vs 未命中 4.70 分，见 #345）。
 * 3. **边界冻结**：把上一轮窗口的边界（保留轮数）作为 `anchoredKept` 回传，只要它仍在两道闸之内
 *    就原样沿用 —— 历史只在尾部增长，请求前缀逐字节不变。
 *
 * 另外补了三件压缩纪元独有的事：
 * 4. **水位分档**（预警 70% / 高水 85% / 硬高水 90%）：决定「后台预压缩 / 该冻结了 / 同步兜底」，
 *    与是否越线无关 —— 越线是硬事实，分档是提前量。
 * 5. **冻结段**：被挤出窗口的那些整轮，就是「该冻结成新 Epoch 的那一段原文」，
 *    按原顺序给出 turnId，交给上层去生成摘要胶囊。**未越线时同样要给候选**（缺陷 1）：
 *    候选段与本轮热窗口同时存在，只多报一个信号，不改一个字节的既有装配结果。
 * 6. **二级归并计划**（缺陷 4）：Segment 1 超过预算的 30%（`META_EPOCH_TRIGGER_RATIO`，方案 §2.1）
 *    时，给出「该把哪些 level-1 纪元归并成 level-2」的候选。**只出计划，不执行归并** ——
 *    真正的归并请求走 `CompactionPort`，属于 infrastructure 侧。
 *
 * 全部纯函数：不读时钟、不取随机、不做 IO、不持有可变状态（锚点由调用方保存后回传）。
 */

import type { CompactionEpoch, ContextAssemblyTrim } from '@jingluo/contracts/context'
import type {
  CompactionPlan,
  CompactionWatermarkLevel,
  CompactionWatermarks,
  ContextBudget,
  ContextRound,
  ContextTurn,
  ContextTrimReason,
  ContextWindowPlan,
  FreezeTrigger,
} from './types.js'

/** 中英混排的粗略换算（英文约 4 字符/token，中文约 1.5 字符/token，取 3 作中性估算）。 */
export const CHARS_PER_TOKEN = 3

/** 单条消息的结构开销（字段名、引号、逗号），让估算贴近真实 JSON body 体积。 */
export const MESSAGE_OVERHEAD_CHARS = 64

/** 低水位比例：越线后一次裁到上限的这个比例（迟滞 / hysteresis）。 */
export const CONTEXT_LOW_WATERMARK_RATIO = 0.5

/**
 * 二级归并（Meta-Epoch）触发比例：**Segment 1 的估算体积超过预算的这个比例就该归并**。
 *
 * 30% 是方案 §2.1 的既有口径（「冻结纪元合计超过预算 30% 时归并成 level-2」），
 * 不是可以随手调的旋钮 —— 改它等于改压缩策略，要连同方案一起改。
 * 为什么必须有这一档：level-1 纪元只增不减，挂到十几枚之后 Segment 1 本身就成了大头，
 * 不归并的话「压缩省下的 token」会被「摘要块自身」吃回去。
 */
export const META_EPOCH_TRIGGER_RATIO = 0.3

/**
 * 默认预算：120k token（约 36 万字符）且最多 200 轮历史。
 * 与 `src/services/limits.ts` 的 `LIMITS.contextBudget` 逐项相同；本包不得 import 根 `src/`，
 * 因此这里是「注入用默认值」——生产装配应传入同一个数字，两端口径由调用方保证一致。
 */
export const DEFAULT_CONTEXT_BUDGET: ContextBudget = { maxTokens: 120_000, maxRounds: 200 }

/**
 * 默认三档水位（相对上限）：预警 70% / 高水 85% / 硬高水 90%。
 *  · warn（70%）：后台低优先级预压缩，用户零体感延迟；
 *  · high（85%）：该冻结一段原文了（C1 只判「该不该」）；
 *  · hard（90%）：发送前同步兜底，撞破则确定性降级到窗口裁剪。
 */
export const DEFAULT_COMPACTION_WATERMARKS: CompactionWatermarks = { warn: 0.7, high: 0.85, hard: 0.9 }

const positiveInt = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback

const ratioValue = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback

/** 合法的部分配置与默认值合并；0 / 负数 / NaN 一律回落默认，避免把历史裁空。 */
export const resolveContextBudget = (patch?: Partial<ContextBudget>): ContextBudget => ({
  maxTokens: positiveInt(patch?.maxTokens, DEFAULT_CONTEXT_BUDGET.maxTokens),
  maxRounds: positiveInt(patch?.maxRounds, DEFAULT_CONTEXT_BUDGET.maxRounds),
})

/** 水位合并：保持 `warn ≤ high ≤ hard` 的单调性（配错顺序时向上取 max，而不是静默颠倒）。 */
export const resolveCompactionWatermarks = (
  patch?: Partial<CompactionWatermarks>
): CompactionWatermarks => {
  const warn = ratioValue(patch?.warn, DEFAULT_COMPACTION_WATERMARKS.warn)
  const high = Math.max(ratioValue(patch?.high, DEFAULT_COMPACTION_WATERMARKS.high), warn)
  const hard = Math.max(ratioValue(patch?.hard, DEFAULT_COMPACTION_WATERMARKS.hard), high)
  return { warn, high, hard }
}

/** 估算 token（只用于预算相对判断，不是计费口径）。 */
export const estimateTokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)

/** 单条消息的估算字符量：正文长度 + 结构开销。 */
export const estimateMessageChars = (content: string): number =>
  content.length + MESSAGE_OVERHEAD_CHARS

/**
 * 把有序原文轮次切成「整轮」：user 开启新一轮，随后紧跟的 assistant 归入同一轮。
 * 开头的孤立 assistant（历史残缺）自成一轮 —— 宁可多占一轮预算，也不静默丢掉半轮。
 */
export const groupRounds = (turns: readonly ContextTurn[]): readonly ContextRound[] => {
  const rounds: { turnIds: string[]; chars: number }[] = []
  for (const turn of turns) {
    const chars = estimateMessageChars(turn.content)
    const last = rounds[rounds.length - 1]
    if (last === undefined || turn.role === 'user') {
      rounds.push({ turnIds: [turn.turnId], chars })
      continue
    }
    last.turnIds.push(turn.turnId)
    last.chars += chars
  }
  return rounds.map((round) => ({ turnIds: [...round.turnIds], chars: round.chars }))
}

/** 低水位预算：越线后一次性裁到的目标（两道闸同时按比例收紧）。 */
export const lowWatermarkBudget = (budget: ContextBudget): ContextBudget => ({
  maxTokens: Math.max(1, Math.floor(budget.maxTokens * CONTEXT_LOW_WATERMARK_RATIO)),
  maxRounds: Math.max(1, Math.floor(budget.maxRounds * CONTEXT_LOW_WATERMARK_RATIO)),
})

/**
 * 内部窗口结果：比 `ContextWindowPlan` 多一个 `oversize` 标记 ——
 * 「即便只留最后一轮，剩余体积仍超上限」（见 `windowFor` 里缺陷 5 的注释）。
 */
type WindowPlan = ContextWindowPlan & { readonly oversize: boolean }

/** 自然窗口：从最新一轮往回塞，任一闸超限就停（至少保留一轮）。 */
const windowFor = (
  roundChars: readonly number[],
  budget: ContextBudget,
  fixedChars: number
): WindowPlan => {
  const limitChars = budget.maxTokens * CHARS_PER_TOKEN
  let kept = 0
  let chars = fixedChars
  let tokensHit = false
  let roundsHit = false
  for (let index = roundChars.length - 1; index >= 0; index -= 1) {
    const size = roundChars[index]
    if (kept > 0) {
      if (kept >= budget.maxRounds) {
        roundsHit = true
        break
      }
      if (chars + size > limitChars) {
        tokensHit = true
        break
      }
    }
    chars += size
    kept += 1
  }
  // 缺陷 5：`kept > 0` 这个守卫让「最后一轮本身」从来没被检查过 —— 只剩一轮且它自己就超预算时，
  // 循环正常结束、`tokensHit` 仍是 false，于是 `tokensAfter > maxTokens` 却报 `reason: 'none'`，
  // 上层拿不到「必须裁」的信号（也没有任何整轮可再裁，只能提示用户拆分提问）。
  // 同理，固定开销（Segment 0/1/3）自己就超预算时也必须报 tokens，而不是假装正常。
  const oversize = chars > limitChars
  const tokensLike = tokensHit || oversize
  const reason: ContextTrimReason =
    tokensLike && roundsHit ? 'both' : tokensLike ? 'tokens' : roundsHit ? 'rounds' : 'none'
  return { kept, chars, reason, oversize }
}

/**
 * 窗口裁决三步（顺序即优先级）：
 * 1. 未越线 → 全量保留（正常会话永远走这一支，与 #122 一致；锚点不参与这一支）；
 * 2. 上一轮边界还在两道闸之内 → 原样沿用（前缀稳定的真正来源）；
 * 3. 必须新裁一次 → 一次裁到低水位，让下一次移动边界发生在「又长了一整截」之后。
 */
export const selectContextWindow = (
  roundChars: readonly number[],
  budget: ContextBudget,
  fixedChars = 0,
  anchoredKept?: number
): ContextWindowPlan & { readonly anchored: boolean; readonly oversize: boolean } => {
  const natural = windowFor(roundChars, budget, fixedChars)
  const limitChars = budget.maxTokens * CHARS_PER_TOKEN
  if (natural.reason === 'none') {
    return { kept: natural.kept, chars: natural.chars, reason: natural.reason, oversize: false, anchored: false }
  }
  if (
    typeof anchoredKept === 'number' &&
    anchoredKept >= 1 &&
    anchoredKept <= roundChars.length &&
    anchoredKept <= budget.maxRounds
  ) {
    let chars = fixedChars
    for (let index = roundChars.length - anchoredKept; index < roundChars.length; index += 1) {
      chars += roundChars[index]
    }
    if (chars <= limitChars) {
      return { kept: anchoredKept, chars, reason: natural.reason, oversize: false, anchored: true }
    }
  }
  const low = windowFor(roundChars, lowWatermarkBudget(budget), fixedChars)
  // 预算小到取整后反而更宽松时（maxTokens: 1 之类）退回自然窗口
  const chosen = low.kept <= natural.kept ? low : natural
  return {
    kept: chosen.kept,
    chars: chosen.chars,
    reason: natural.reason,
    oversize: chosen.oversize,
    anchored: false,
  }
}

/** 用量比例：token 占比与轮次占比取大者（任一闸越线就是越线）。 */
const usageOf = (
  rounds: readonly ContextRound[],
  budget: ContextBudget,
  fixedChars: number
): number => {
  const chars = rounds.reduce((sum, round) => sum + round.chars, fixedChars)
  const tokenRatio = estimateTokens(chars) / budget.maxTokens
  const roundRatio = rounds.length / budget.maxRounds
  return Math.max(tokenRatio, roundRatio)
}

/** 水位分档：`≥ hard` 硬高水、`≥ high` 高水、`≥ warn` 预警，其余正常。 */
export const watermarkLevel = (
  usageRatio: number,
  watermarks: CompactionWatermarks
): CompactionWatermarkLevel => {
  if (usageRatio >= watermarks.hard) {
    return 'hard'
  }
  if (usageRatio >= watermarks.high) {
    return 'high'
  }
  if (usageRatio >= watermarks.warn) {
    return 'warn'
  }
  return 'normal'
}

export type PlanCompactionInput = {
  /** 参与预算判断的整轮（已排除被 Epoch 覆盖的部分） */
  readonly rounds: readonly ContextRound[]
  readonly budget?: Partial<ContextBudget>
  /** 不参与裁剪的固定字符量（Segment 0 + Segment 1 + Segment 3） */
  readonly fixedChars?: number
  /** 上一轮冻结下来的保留轮数（迟滞锚点；`assembleContext` 由 turnId 折算而来） */
  readonly anchoredKept?: number
  readonly watermarks?: Partial<CompactionWatermarks>
  /**
   * 本轮已挂载的纪元（Segment 1，按祖先链顺序）。
   *
   * 只读它的 `level` 与 `compressedTokensEst` 两件事：前者决定谁有资格进二级归并候选，
   * 后者合计成 Segment 1 的体积占比（阈值 `META_EPOCH_TRIGGER_RATIO`）。
   * 不读 `renderedBlock` —— 体积口径与真实字节无关，估算是本包的既有口径。
   */
  readonly segment1Epochs?: readonly CompactionEpoch[]
}

/**
 * 一次规划：给出水位档位、本轮窗口、该冻结的那一段原文、二级归并计划，以及下一轮的锚点。
 *
 * 关键不变量：
 *   · **越线时** `frozenTurnIds` 与 `keptTurnIds` 一起恰好覆盖输入的全部轮次（不重不漏）——
 *     冻结段是原文的「搬运」而不是「删除」，漏一个 turnId 就等于静默丢历史；
 *   · **未越线时** 全部轮次都进 `keptTurnIds`（装配照旧逐字节透传），`frozenTurnIds` 只是
 *     「若此刻触发预压缩该切哪一段」的**候选**，是 `keptTurnIds` 的子集（见 `freezeTrigger`）。
 */
export const planCompaction = (input: PlanCompactionInput): CompactionPlan => {
  const budget = resolveContextBudget(input.budget)
  const watermarks = resolveCompactionWatermarks(input.watermarks)
  const fixedChars = Math.max(0, Math.floor(input.fixedChars ?? 0))
  const rounds = input.rounds
  const roundChars = rounds.map((round) => round.chars)
  // 局部变量名刻意不叫 window：门禁把 `window.` 判为 DOM 全局（MONO-CORE-PURE）
  const selected = selectContextWindow(roundChars, budget, fixedChars, input.anchoredKept)
  const droppedRounds = selected.kept === 0 ? [] : rounds.slice(0, rounds.length - selected.kept)
  const keptRounds = selected.kept === 0 ? [] : rounds.slice(rounds.length - selected.kept)
  const usageRatio = usageOf(rounds, budget, fixedChars)
  const totalChars = rounds.reduce((sum, round) => sum + round.chars, fixedChars)

  // ── 缺陷 1：冻结段独立于 `reason` 计算 ────────────────────────────────────────
  // 旧实现只在「已经越预算」时才填 `frozenTurnIds`，于是 `usageRatio` 落在 0.70 / 0.85 / 0.90
  // 这些档位时候选永远是空数组 —— 后台预压缩、高水位、硬水位三档全部拿不到切片，双轨调度空转。
  // 现在无论是否越线都按同一套低水位口径算一遍：若此刻触发压缩，裁到一半预算，
  // 被挤出去的那几整轮就是候选。口径只有一处（`lowWatermarkBudget`），不另立阈值。
  const lowCandidate = windowFor(roundChars, lowWatermarkBudget(budget), fixedChars)
  const lowCandidateKept = Math.min(lowCandidate.kept, rounds.length)
  const candidateFrozenRounds = rounds.slice(0, Math.max(0, rounds.length - lowCandidateKept))
  // 越线时以「真实被挤出的那一段」为准（否则与 keptTurnIds 构成不了划分，锚点命中时还会重复）；
  // 未越线时给出候选 —— 那些原文此刻仍在热窗口里照发，不变量「逐字节透传」不受影响。
  const required = selected.reason !== 'none'
  const frozenRounds = required ? droppedRounds : candidateFrozenRounds
  // 口径以「这一轮到底有没有段要冻结」为准：超预算但没有整轮可裁（单个巨轮 / fixedChars 超预算）
  // 时 `frozenTurnIds` 为空，此时触发口径就是 'none' —— 信号走 `oversizeLastTurn`，不混在冻结里。
  const freezeTrigger: FreezeTrigger =
    frozenRounds.length === 0 ? 'none' : required ? 'required' : 'preemptive'

  // ── 缺陷 4：二级归并（Meta-Epoch）计划 ───────────────────────────────────────
  // 只算「该不该归并、归并哪几枚」，不发请求、不产出 level-2 纪元：真正的归并走 `CompactionPort`。
  const segment1Epochs = input.segment1Epochs ?? []
  const segment1CompressedTokens = segment1Epochs.reduce(
    (sum, epoch) => sum + Math.max(0, epoch.compressedTokensEst),
    0
  )
  // 只有 level-1 才能作为归并输入：level-2 本身就是归并产物，再拿去归并只会层层塌缩、丢掉细节。
  const level1EpochIds = segment1Epochs
    .filter((epoch) => epoch.level === 1)
    .map((epoch) => epoch.epochId)
  // 「至少两枚才有意义」：一枚纪元归并成自己就是空转，还会白白消耗一次服务端调用与计费。
  const metaEpochNeeded =
    level1EpochIds.length >= 2 && segment1CompressedTokens > budget.maxTokens * META_EPOCH_TRIGGER_RATIO
  const metaEpochCandidates = metaEpochNeeded ? level1EpochIds : []

  const trim: ContextAssemblyTrim = {
    roundsTotal: rounds.length,
    roundsKept: selected.kept,
    roundsDropped: droppedRounds.length,
    charsBefore: totalChars,
    charsAfter: selected.chars,
    tokensBefore: estimateTokens(totalChars),
    tokensAfter: estimateTokens(selected.chars),
    maxTokens: budget.maxTokens,
    maxRounds: budget.maxRounds,
    reason: selected.reason,
  }
  const firstKept = keptRounds[0]
  return {
    level: watermarkLevel(usageRatio, watermarks),
    usageRatio,
    window: { kept: selected.kept, chars: selected.chars, reason: selected.reason },
    keptTurnIds: keptRounds.flatMap((round) => round.turnIds),
    frozenTurnIds: frozenRounds.flatMap((round) => round.turnIds),
    freezeTrigger,
    anchorTurnId: firstKept === undefined ? undefined : firstKept.turnIds[0],
    anchored: selected.anchored,
    oversizeLastTurn: selected.oversize,
    segment1CompressedTokens,
    metaEpochNeeded,
    metaEpochCandidates,
    trim,
  }
}
