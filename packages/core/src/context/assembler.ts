/**
 * `FourSegmentAssembler`：按 Segment 0/1/2/3 顺序拼出**确定性**消息数组。
 *
 * ```text
 * Segment 0 · 静态系统前缀      高度稳定，99% 命中上游缓存
 * Segment 1 · 冻结的压缩纪元    追加式只增不改：新 Epoch 接在旧 Epoch 后面，旧块逐字节不变
 * Segment 2 · 活跃原文窗口      锚点冻结，只尾部增长；原文逐字节透传
 * Segment 3 · 本轮输入 + 续写前缀
 * ```
 *
 * 两条硬纪律：
 *   · **逐字节透传**：本层从不改写 `content`（不 trim、不归一换行、不重排、不补空行）。
 *     未越线时装配结果与「把原文按顺序直接拼起来」逐字节相等，这是可被单测钉死的事实。
 *     （缺陷 1 修好之后「未越线时会报出可冻结候选」也不再破坏这条：候选只进 `plan`，
 *     热窗口仍由 `plan.keptTurnIds` 决定，未越线时它就是全部原文。）
 *   · **确定性**：同样的输入（含同一个锚点）永远得到同样的输出，不读时钟、不取随机、不排序。
 *     同轮重试 / 重新生成因此拿到逐字节相同的请求体，不会触发新压缩，也不会打废前缀缓存。
 */

import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionEpoch,
  type ContextAssemblyMessage,
  type ContextAssemblyPlanSummary,
  type ContextAssemblyResult,
  type ContextAssemblySegments,
} from '@jingluo/contracts/context'
import { selectEpochs } from './epochs.js'
import type { BranchPathHasher } from './hash.js'
import {
  estimateMessageChars,
  estimateTokens,
  groupRounds,
  planCompaction,
  resolveContextBudget,
} from './planner.js'
import type { CompactionWatermarks, ContextBudget, ContextTurn } from './types.js'

export type FourSegmentInput = {
  /** Segment 0：静态系统前缀（空串 / 缺省 = 本段不产出消息） */
  readonly system?: string
  /** Segment 1：已通过 `selectEpochs` 校验的纪元（顺序即祖先链顺序） */
  readonly epochs?: readonly CompactionEpoch[]
  /** Segment 2：本轮活跃原文窗口（有序、逐字节透传） */
  readonly hotWindow: readonly ContextTurn[]
  /** Segment 3：本轮提问 */
  readonly question: string
  /** Segment 3：续写前缀（旧回复文本） */
  readonly prefix?: string
}

export type FourSegmentAssembly = {
  readonly messages: readonly ContextAssemblyMessage[]
  readonly segments: ContextAssemblySegments
  readonly chars: number
  readonly tokensEst: number
}

/** 纯拼接：只决定顺序与角色，不改一个字节。 */
export const assembleFourSegments = (input: FourSegmentInput): FourSegmentAssembly => {
  const system: ContextAssemblyMessage[] =
    input.system === undefined || input.system === ''
      ? []
      : [{ role: 'system', content: input.system }]
  // 每枚纪元一块（块内容 `renderedBlock` 在生成时就已锁定字节）：
  // 追加新纪元只在数组尾部新增一条，旧块的 content 逐字节不变 → 请求前缀不变。
  const epochs: ContextAssemblyMessage[] = (input.epochs ?? []).map((epoch) => ({
    role: 'system',
    content: epoch.renderedBlock,
  }))
  const hotWindow: ContextAssemblyMessage[] = input.hotWindow.map((turn) => ({
    role: turn.role,
    content: turn.content,
  }))
  const tail: ContextAssemblyMessage[] = [{ role: 'user', content: input.question }]
  if (input.prefix !== undefined) {
    tail.push({ role: 'assistant', content: input.prefix })
  }
  const segments: ContextAssemblySegments = { system, epochs, hotWindow, input: tail }
  const messages = [...system, ...epochs, ...hotWindow, ...tail]
  const chars = messages.reduce((sum, message) => sum + estimateMessageChars(message.content), 0)
  return { messages, segments, chars, tokensEst: estimateTokens(chars) }
}

export type ContextAssemblyInput = {
  readonly system?: string
  /** 有序原文轮次（不含本轮提问、不含续写前缀） */
  readonly turns: readonly ContextTurn[]
  /** 该会话的压缩纪元（未经校验，本函数内部用 `hasher` 逐条校验） */
  readonly epochs?: readonly CompactionEpoch[]
  /** 分支路径哈希器；只有真要挂载纪元时才必需 */
  readonly hasher?: BranchPathHasher
  readonly scopeId?: string
  readonly sessionId?: string
  readonly question: string
  readonly prefix?: string
  /** 预算双闸；缺省用 `DEFAULT_CONTEXT_BUDGET`（120k token / 200 轮） */
  readonly budget?: Partial<ContextBudget>
  /**
   * 受支持的结构 / 算法版本（缺省 = 契约里的**当前**版本）。
   *
   * 缺省值给的是「当前协议版本」而不是「不校验」：算法 / 结构换版后旧纪元必须一枚都不挂载
   *（否则 `renderedBlock` 字节与新版不一致，前缀缓存逐字节崩掉）。要按别的口径校验（例如
   * 灰度期同时接受两版）就显式传入，而不是靠不传把校验关掉。
   */
  readonly supportedSchemaVersion?: number
  readonly supportedAlgorithmVersion?: string
  /**
   * 上一轮窗口的**边界锚点**（`plan.anchorTurnId` 回传）—— 迟滞的关键输入。
   *
   * 为什么传 turnId 而不是「保留轮数」：保留轮数只增不减（历史在尾部增长），
   * 真正要钉死的是**边界那一条消息**。按 id 找回它在当前轮次里的位置，保留轮数随新轮次
   * 自动增长、边界一动不动 —— 这正是 #345「冻结」的口径。找不到（用户删/改了那一轮）
   * 就当作没有锚点，重新算一次。
   */
  readonly anchorTurnId?: string
  readonly watermarks?: Partial<CompactionWatermarks>
}

/**
 * 一次完整装配 = 选纪元 → 判定水位与窗口 → 四段拼接。
 *
 * 顺序不能换：被纪元覆盖的那些原文**不再参与**窗口预算（它们已经以摘要块的形式进了 Segment 1），
 * 否则同一段历史会被算两遍体积，越线判定就会虚高。
 */
export const assembleContext = (input: ContextAssemblyInput): ContextAssemblyResult => {
  const wantedEpochs = input.epochs ?? []
  if (wantedEpochs.length > 0 && input.hasher === undefined) {
    // fail-closed：没有哈希器就无法校验分支归属，宁可一枚都不挂载也不能猜
    throw new Error('context-assembly: hasher-required-for-epochs')
  }
  const selection =
    wantedEpochs.length === 0 || input.hasher === undefined
      ? { selected: [] as readonly CompactionEpoch[], coveredTurnIds: [] as readonly string[] }
      : selectEpochs({
          epochs: wantedEpochs,
          activeTurnIds: input.turns.map((turn) => turn.turnId),
          hasher: input.hasher,
          scopeId: input.scopeId,
          sessionId: input.sessionId,
          supportedSchemaVersion: input.supportedSchemaVersion ?? COMPACTION_SCHEMA_VERSION,
          supportedAlgorithmVersion: input.supportedAlgorithmVersion ?? COMPACTION_ALGORITHM_VERSION,
        })

  const covered = selection.coveredTurnIds.length
  const rest = covered === 0 ? input.turns : input.turns.slice(covered)
  const budget = resolveContextBudget(input.budget)
  const systemChars =
    input.system === undefined || input.system === '' ? 0 : estimateMessageChars(input.system)

  // 固定字符量 = Segment 0 + Segment 1 + Segment 3（谁都不参与裁剪）
  const epochMessages = selection.selected.map((epoch) => epoch.renderedBlock)
  const tailChars =
    estimateMessageChars(input.question) +
    (input.prefix === undefined ? 0 : estimateMessageChars(input.prefix))
  const fixedChars =
    systemChars +
    epochMessages.reduce((sum, block) => sum + estimateMessageChars(block), 0) +
    tailChars

  const rounds = groupRounds(rest)
  // 锚点：找回上一轮边界那一轮在当前轮次里的位置，折算成「保留轮数」
  let anchoredKept: number | undefined
  if (input.anchorTurnId !== undefined) {
    const index = rounds.findIndex((round) => round.turnIds[0] === input.anchorTurnId)
    if (index >= 0) {
      anchoredKept = rounds.length - index
    }
  }

  const plan = planCompaction({
    rounds,
    budget,
    fixedChars,
    anchoredKept,
    watermarks: input.watermarks,
    // 二级归并阈值要看 Segment 1 的真实体积，所以把「实际挂载的纪元」传进去
    // （不是 `wantedEpochs`：被校验拒绝的纪元不占 Segment 1）。
    segment1Epochs: selection.selected,
  })

  const keptSet = new Set(plan.keptTurnIds)
  const hotWindow = rest.filter((turn) => keptSet.has(turn.turnId))
  const assembly = assembleFourSegments({
    system: input.system,
    epochs: selection.selected,
    hotWindow,
    question: input.question,
    prefix: input.prefix,
  })

  const planSummary: ContextAssemblyPlanSummary = {
    level: plan.level,
    usageRatio: plan.usageRatio,
    roundsTotal: plan.trim.roundsTotal,
    roundsKept: plan.trim.roundsKept,
    anchorTurnId: plan.anchorTurnId,
    frozenTurnIds: plan.frozenTurnIds,
    keptTurnIds: plan.keptTurnIds,
  }

  return {
    messages: assembly.messages,
    segments: assembly.segments,
    epochs: selection.selected,
    plan: planSummary,
    trim: plan.trim,
  }
}
