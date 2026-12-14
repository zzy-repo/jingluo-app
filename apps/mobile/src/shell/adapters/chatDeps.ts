/**
 * F04 chat 的真实端口接线（W15-02 子项 A）。
 *
 * 六块依赖（`ChatPorts`）：
 *   · `store: ChatSessionStore` —— 复用 `SessionStorePort`（`loadSession` / `saveSession`）；
 *   · `registry: ChatRoundRegistry` —— 内存同步轮次占用表（`begin` / `end` / `abort`），
 *     保证同一会话并发第二轮在同步阶段被拦截；
 *   · `transport: ChatTransport` —— 将 Responses SDK 事件桥接为领域事件，
 *     统一使用无状态 Responses。
 *   · `newCancellation: () => Cancellation` —— 每一轮独立的取消句柄；
 *   · `plan: PlanPorts` —— `{ clock, ids, settings, model }`；
 *   · `canContinue` —— 直接复用 `canContinueReply`（`src/services/chat/pure/reply.ts`）。
 */
import type {
  Cancellation,
  ChatPorts,
  ChatRoundRegistry,
  ChatRoundRequest,
  ChatSessionStore,
  ChatTransport,
} from '../../../../../src/features/chat/index.js'
import { translateUntrusted } from '../../../../../src/i18n/index.js'
import type { Clock, Ids, ModelPort, PlanPorts, SettingsPort } from '../../../../../src/services/chat/pure/chatPlans.js'
import { canContinueReply, getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { AssistantMessage } from '../../../../../src/services/contracts/chat.js'
import {
  composeRecencyAttachmentTexts,
  type AttachmentCasCache,
  type AttachmentTextReader,
} from './chatAttachmentContext.js'
import { chatRequestPreferences, effectiveThinking } from './chatRequestPreferences.js'
import { createStatelessResponsesChatTransport, type StatelessResponsesTransportInput } from './responsesTransport.js'
// 上下文装配（C1 + M6）：窗口预算 + 四段式拼接 + 纪元选片的内核在 `@jingluo/core/context`
// （纯函数、零平台依赖）。这里只做「端口接线」：把已拼好附件正文的原文轮次与纪元喂进去，
// 拿回确定性的四段式结果，再交给 Responses 请求映射。
import {
  DEFAULT_CONTEXT_BUDGET,
  assembleContext,
  createBranchPathHasher,
  type BranchPathHasher,
  type ContextTurn,
} from '@jingluo/core/context'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { estimateTokens as estimateCjkAwareTokens } from '@jingluo/core/assets'
import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionEpoch,
  type CompactionSourceTurn,
  type CompactionStorePort,
  type ContextAssemblyResult,
} from '@jingluo/contracts/context'
import type { CompactionWatermarkInput, MobileCompactionDeps } from './compactionDeps.js'

/** 没有任何模型选择时的默认模型（与旧实现写死的值一致，只在「什么都没选」时才用） */
export const DEFAULT_CHAT_MODEL = 'deepseek-v4.1-flash'

export type MutableCancellation = Cancellation & {
  cancel(visiblePrefix?: string): void
}

export const createChatCancellation = (): MutableCancellation => {
  const listeners: (() => void)[] = []
  let cancelled = false
  let visiblePrefix: string | undefined
  return {
    get cancelled(): boolean {
      return cancelled
    },
    get visiblePrefix() { return visiblePrefix },
    onCancel(listener: () => void): () => void {
      if (cancelled) {
        listener()
        return () => undefined
      }
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) {
          listeners.splice(index, 1)
        }
      }
    },
    cancel(prefix?: string): void {
      if (cancelled) {
        return
      }
      visiblePrefix = prefix
      cancelled = true
      const pending = listeners.splice(0, listeners.length)
      for (const listener of pending) {
        listener()
      }
    },
  }
}

/**
 * 比 `ChatRoundRegistry` 多一个 `abortAll`：新会话的**第一轮**，界面这一侧还不知道会话 id
 * （id 是 `planSend` 在用例里才生成的），停止键只能「中止当前在飞的所有轮」。
 * 聊天工作台同一时刻只有一轮在飞，所以这等价于「停掉这一轮」。
 */
export type MobileChatRoundRegistry = ChatRoundRegistry & { abortAll(visiblePrefix?: string): number }

export const createChatRoundRegistry = (): MobileChatRoundRegistry => {
  // 单 Map 令牌状态机（INV-01）：abort 仅标记 aborted 并触发取消，绝不提前移除条目；
  // 只有对应轮次真正收尾调用 end(sessionId) 才释放槽位，从构造上杜绝并发穿入与 inFlight 泄漏。
  const entries = new Map<string, { readonly cancel: Cancellation; aborted: boolean }>()
  const flushers = new Map<string, () => Promise<void>>()
  const abortOne = (sessionId: string, visiblePrefix?: string): boolean => {
    const entry = entries.get(sessionId)
    if (entry === undefined || entry.aborted) {
      return false
    }
    entry.aborted = true
    if (typeof (entry.cancel as { cancel?: unknown }).cancel === 'function') {
      ;(entry.cancel as MutableCancellation).cancel(visiblePrefix)
    }
    return true
  }
  return {
    abortAll(visiblePrefix?: string): number {
      let count = 0
      for (const sessionId of [...entries.keys()]) {
        if (abortOne(sessionId, visiblePrefix)) {
          count += 1
        }
      }
      return count
    },
    begin(sessionId: string, cancel: Cancellation): boolean {
      if (entries.has(sessionId)) {
        return false
      }
      entries.set(sessionId, { cancel, aborted: false })
      return true
    },
    isActive: (sessionId) => entries.has(sessionId),
    end(sessionId: string): void {
      entries.delete(sessionId)
      flushers.delete(sessionId)
    },
    abort: abortOne,
    registerCheckpointFlusher(sessionId: string, flush: () => Promise<void>): () => void {
      if (entries.has(sessionId)) {
        flushers.set(sessionId, flush)
      }
      return () => {
        if (flushers.get(sessionId) === flush) {
          flushers.delete(sessionId)
        }
      }
    },
    async flushCheckpoints(sessionId?: string): Promise<void> {
      if (sessionId !== undefined) {
        const flush = flushers.get(sessionId)
        if (flush !== undefined) {
          await flush().catch(() => undefined)
        }
        return
      }
      await Promise.all([...flushers.values()].map((flush) => flush().catch(() => undefined)))
    },
  }
}

/**
 * 请求体里的 messages。提问落盘只存用户文字，附件正文在这里按 `files[].id` 取回再拼进去
 *（历史里的提问、本轮提问、重新生成复用的原提问走同一条路径，所以每一轮模型都看得到附件）。
 * 取不到正文只发文字并 warn；旧数据（content 已拼好）原样发送，不重复注入。
 *
 * 上下文装配（C1 + M6）：这里原来是**全量透传** `request.context.history` —— 长会话在移动端
 * 必然撞上下文上限硬失败（Web 端早有 `contextBudget.ts` 的双闸窗口，移动端一直没有）。
 * 现在统一走 `@jingluo/core/context` 的四段式装配，并把压缩纪元（Segment 1）真正挂上：
 *   · 未越线：原文逐字节透传（不 trim、不归一换行、不重排），行为与改动前完全一致；
 *   · 越线：一次裁到低水位（50%），不是「刚好塞满」—— 否则边界每轮前移一格，前缀缓存全废（#345）；
 *   · 被裁掉的整轮由 `plan.frozenTurnIds` 如实报出，这正是 C2 要冻结成新 Epoch 的那一段原文。
 *
 * ── 预算口径（M6 的一处修正）────────────────────────────────────────────────
 * `customPrompt`（自定义提示词）原来是在装配**外面**拼上去的（OpenAI 侧塞一条 system 消息、
 * Anthropic 侧塞顶层 `system`），于是它**不进 token 预算**：2000 字符的提示词 ≈ 667 token
 * 凭空消失在水位之外（`estimateTokens = ceil(chars / 3)`）。按 120k 预算、70% 预警水位算，
 * 等于把「84k 就该预压缩」推迟到真实用量约 84.7k 才触发；提示词再长一点，越线判定就晚一整轮，
 * 而越线的代价是一次裁掉一半轮次（低水位迟滞）。现在它作为 **Segment 0（静态系统前缀）**
 * 传进 `assembleContext`：进 `fixedChars`、进 `trim.tokensBefore`、也进水位比例，
 * 位置仍在最前面 —— 前缀缓存的稳定性不变。
 *
 * ── 迟滞锚点的键（M6 的另一处修正）──────────────────────────────────────────
 * 原来是 `request.context.history[0]?.id`（= 这条分支的根消息 id）。缺陷：**同一根消息下的两条
 * 不同分支共用同一个锚点** —— 用户在根消息之后分叉，两条分支各自回写/覆盖同一个锚点，
 * 边界会被另一条分支的窗口长度牵着走（串戏）。现在键是
 * `scopeId + sessionId + 根消息 id + 预算口径(maxTokens/maxRounds)`，
 * 值里再带一枚「锚点之前那段祖先链的指纹」（`sha256(turnIds[0..锚点))`）：
 * 键管会话与预算，指纹管分支 —— 分支一分叉，指纹立刻对不上，锚点作废、边界重新算。
 */
const WINDOW_ANCHOR_LIMIT = 64

/** 一条迟滞锚点：边界消息 id + 它之前那段祖先链的指纹（指纹用来识别「还是不是同一条分支」） */
export type CompactionAnchor = {
  readonly anchorTurnId: string
  readonly prefixHash: string
}

/**
 * 迟滞锚点表。为什么由装配层持有而不是模块级单例：切号时它必须被清空
 *（旧账号的边界带到新账号 = 新账号第一轮就带着别人的窗口边界），而模块级 map 没有清空入口。
 */
export type CompactionAnchorTable = {
  read(key: string): CompactionAnchor | undefined
  write(key: string, anchor: CompactionAnchor): void
  clear(): void
}

export const createCompactionAnchorTable = (limit: number = WINDOW_ANCHOR_LIMIT): CompactionAnchorTable => {
  const entries = new Map<string, CompactionAnchor>()
  return {
    read: (key) => entries.get(key),
    write: (key, anchor) => {
      // 重新插入到末尾 = 最近写过的在最后，LRU 淘汰最久没写过的那一条
      entries.delete(key)
      entries.set(key, anchor)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) {
          break
        }
        entries.delete(oldest)
      }
    },
    clear: () => entries.clear(),
  }
}

/**
 * 一轮的**冻结候选快照**：本轮装配算出来的「若此刻触发压缩该冻哪一段」+ 那一段的原文。
 *
 * 为什么把原文留在内存里而不是等到要压时再读库：轨道 A 在 `settle` 之后才跑，那一刻请求上下文
 * 已经没了；从会话仓储重放一遍原文（含附件正文解析）既慢又会重复做一次附件拼装。原文是 A 类数据，
 * 本表只**暂存一轮**（每会话一条，LRU 上限 8），下一轮装配即覆盖。
 */
export type CompactionRoundSlice = {
  readonly scopeId: string
  readonly sessionId: string
  /** 这一段原文的路径指纹（= 未来的 `CompactionEpoch.branchPathHash`，两者必须同一口径） */
  readonly branchPathHash: string
  readonly turns: readonly CompactionSourceTurn[]
  /**
   * 触发口径（与内核 `CompactionPlan.freezeTrigger` 同义）：
   * `preemptive` = **候选**（这段原文此刻仍在热窗口里照发，只是提前压好）；
   * `required` = 原文真的被挤出窗口了。两者都值得压，区别只在诊断口径 ——
   * 绝不因为 `preemptive` 就把候选当成「已裁掉」再冻一遍（那会在请求里双份计入 token）。
   */
  readonly freezeTrigger: 'preemptive' | 'required'
  /** 水位口径：`usageRatio × maxTokens`（与内核同一份，轮次闸已经折算进来） */
  readonly estimatedTokens: number
  readonly maxTokens: number
}

export type CompactionRoundTable = {
  read(scopeId: string, sessionId: string): CompactionRoundSlice | undefined
  write(slice: CompactionRoundSlice): void
  drop(scopeId: string, sessionId: string): void
  clear(): void
}

const ROUND_SLICE_LIMIT = 8

export const createCompactionRoundTable = (limit: number = ROUND_SLICE_LIMIT): CompactionRoundTable => {
  const entries = new Map<string, CompactionRoundSlice>()
  const keyOf = (scopeId: string, sessionId: string): string => `${scopeId}\u0000${sessionId}`
  return {
    read: (scopeId, sessionId) => entries.get(keyOf(scopeId, sessionId)),
    write: (slice) => {
      const key = keyOf(slice.scopeId, slice.sessionId)
      entries.delete(key)
      entries.set(key, slice)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) {
          break
        }
        entries.delete(oldest)
      }
    },
    drop: (scopeId, sessionId) => {
      entries.delete(keyOf(scopeId, sessionId))
    },
    clear: () => entries.clear(),
  }
}

/**
 * 当前在飞的那一轮属于哪个会话。
 *
 * 依据：`runRound` 在**发流之前**必定先 `saveSession` 一次（`src/features/chat/application/runRound.ts`），
 * 所以聊天 transporte 取上下文时，落盘口刚记下的就是本轮会话 id。`ChatTransport` 的入参里
 * 没有 sessionId（它是窄端口，不该知道会话），这是 Shell 层唯一拿得到它的地方。
 */
export type ChatRoundSessionTracker = {
  touch(sessionId: string): void
  current(): string | null
}

export const createChatRoundSessionTracker = (): ChatRoundSessionTracker => {
  let last: string | null = null
  return {
    touch: (sessionId) => {
      last = sessionId
    },
    current: () => last,
  }
}

/**
 * 聊天链路需要的压缩接线（M6 由装配层注入；本文件只消费，不装配）。
 *
 * `store` 是**取值器**而不是实例：纪元库与账号作用域一对一绑定（`assertBoundScope` 会直接抛
 * `cross-scope`），装配期快照一个实例 = 切号后仍在用旧账号的库。这与 `productionAssembly` 里
 * 内容寻址仓的 `scopeId` 用 getter 是同一条纪律。
 */
export interface MobileChatCompactionWiring {
  /** 双轨调度器（M1：`afterSettle` / `beforeSend` / `cancelAll`） */
  readonly deps: MobileCompactionDeps
  /** 当前作用域的 B 类派生存储（**现取**；拿不到 scope 会抛，不许当成「没有纪元」） */
  readonly store: () => CompactionStorePort
  /** 当前活动 scope（现取） */
  readonly readScopeId: () => string
  /** 分支路径哈希（与 `CompactionEpoch.branchPathHash` 同一口径） */
  readonly hasher: BranchPathHasher
  readonly anchors: CompactionAnchorTable
  readonly rounds: CompactionRoundTable
  readonly locale?: string
  readonly mode?: 'creative' | 'general' | 'coding'
  readonly log?: (event: string, detail: Record<string, unknown>) => void
}

type CompactionLog = (event: string, detail: Record<string, unknown>) => void

const noopLog: CompactionLog = () => undefined

/**
 * 没注入压缩接线时的**兜底锚点表与哈希器**。
 *
 * 为什么要有：迟滞锚点（#345 的「边界消息不动，只在尾部增长」）是 C1 就有的行为，
 * 与「挂不挂纪元」无关 —— 少了它，每一轮都会重新算一次窗口边界，请求前缀逐轮变化、
 * 上游前缀缓存全废。哈希器同理：锚点的分支校验（`prefixHash`）不该因为没接纪元库就退化成
 * 「按根消息 id 共用」 —— 那正是两个分支互相污染边界的那条老缺陷。
 */
export const defaultBranchPathHasher: BranchPathHasher = createBranchPathHasher((text) =>
  sha256Hex(new TextEncoder().encode(text)),
)
const defaultCompactionAnchors = createCompactionAnchorTable()

/**
 * 纪元读口：**读失败必须抛**，不许折成空集。
 *
 * 为什么这条不能「降级成没有纪元」：热窗口的预算来自 `assembleContext`，而它只会跳过**被选中
 * 纪元覆盖过**的那段原文。读纪元失败却照常装配 ⇒ 那段原文既不在 Segment 1（没摘要）又回到热窗口
 * 参与预算 ⇒ 一旦越线就被窗口裁剪挤掉 ⇒ **静默丢历史**，而用户以为它只是被压缩过。
 * 所以失败的影响面只能是一条明确的发送错误，不能是「看起来正常」。
 */
const readEpochs = async (
  wiring: MobileChatCompactionWiring,
  scopeId: string,
  sessionId: string,
): Promise<readonly CompactionEpoch[]> => {
  try {
    return await wiring.store().listBySession(scopeId, sessionId)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `context-compaction: 读纪元失败（scope=${scopeId} session=${sessionId}）：${detail}。` +
        '拒绝在没有纪元的情况下继续装配 —— 那会把已经压缩过的原文当没压过重新塞回热窗口，越线时静默丢历史',
    )
  }
}

/**
 * 取活动 scope：拿不到就抛。
 *
 * 压缩纪元（B 类）与增量同步游标都没有「无作用域」这一档：拿不到 scope 就无从判断
 * 这一行属于谁，继续读下去只可能读到别人的东西（或把别人的行覆盖掉）。
 * 作用域每次调用现取（`readScopeId()`），不是构造时快照 —— 切号后立刻生效。
 */
const requireScope = (readScopeId: () => string, who: string): string => {
  const scopeId = readScopeId()
  if (typeof scopeId !== 'string' || scopeId.trim() === '') {
    throw new Error(
      `context-compaction: ${who} 拿不到活动 scope，拒绝在无作用域下读写上下文数据（纪元没有「无主」这一档）`,
    )
  }
  return scopeId.trim()
}

/**
 * 触发口径：内核的 `CompactionPlan.freezeTrigger` 只存在于 `@jingluo/core/context` 的本地计划里，
 * 契约的 `ContextAssemblyPlanSummary` 没有这个字段（契约只描述装配结果）。这里的判据与
 * `packages/core/src/context/planner.ts` 逐字一致（`frozenRounds.length === 0 ? 'none' :
 * required ? 'required' : 'preemptive'`），**不另立阈值**；两种口径的语义差别见
 * `packages/core/src/context/types.ts` 的 `FreezeTrigger` 注释。
 */
const freezeTriggerOf = (assembled: ContextAssemblyResult): 'none' | 'preemptive' | 'required' => {
  if (assembled.plan.frozenTurnIds.length === 0) {
    return 'none'
  }
  return assembled.trim.reason !== 'none' ? 'required' : 'preemptive'
}

/** 锚点表的键：会话 + 根消息 + 预算口径（分支由值里的 `prefixHash` 再判一次） */
const anchorKeyOf = (scopeId: string, sessionId: string, rootTurnId: string): string =>
  [
    scopeId,
    sessionId,
    rootTurnId,
    `t${DEFAULT_CONTEXT_BUDGET.maxTokens}`,
    `r${DEFAULT_CONTEXT_BUDGET.maxRounds}`,
  ].join('\u0000')

/** 锚点是否仍可用：边界消息还在，且它之前的祖先链指纹没变（= 还是同一条分支的同一个边界） */
const isUsableAnchor = (
  anchor: CompactionAnchor,
  turns: readonly ContextTurn[],
  hasher: BranchPathHasher,
): boolean => {
  const index = turns.findIndex((turn) => turn.turnId === anchor.anchorTurnId)
  if (index < 0) {
    return false
  }
  return hasher.hashTurnIds(turns.slice(0, index).map((turn) => turn.turnId)) === anchor.prefixHash
}

/** `ContextTurn` → 压缩请求里的 `CompactionSourceTurn`（附件正文已经拼在 content 里） */
const asSourceTurn = (turn: ContextTurn): CompactionSourceTurn => ({
  turnId: turn.turnId,
  role: turn.role,
  content: turn.content,
})

/**
 * ── Segment 0 的拼装 ──────────────────────────────────────────────────────────
 *
 * 顺序固定为 **[系统默认提示] → [本会话自定义提示词]**：
 *   · 系统默认提示放最前：它是产品的身份约束（「你是……」），自定义提示词是**用户**写的内容，
 *     只能在这条身份约束之下生效，不能把它挤到后面去；
 *   · 自定义提示词是「仅对当前聊天生效」的设定（聊天设置抽屉里填、按会话存进设置表），
 *     段 0 是固定前缀、永不参与窗口裁剪，所以长对话里它不会被挤掉；
 *   · 两段合成**一条** `system` 而不是两条消息：`assembleContext` 的 Segment 0 只有一个字符串槽位，
 *     且它按 `estimateMessageChars` 计入 `fixedChars` 预算 —— 拆成多条会多算结构开销，
 *     与实际请求体的形状也对不上。
 *
 * 两段都按「去掉首尾空白后为空即视为没有」处理。落盘原文一个字不动，只在这里裁掉首尾空白：
 * 否则用户多敲一个回车，段 0 就多一条空行，每轮的前缀指纹都在飘。
 */
export const composeSystemPrompt = (parts: {
  /** 系统默认提示（V1 移动端不发默认系统提示，留空；V2 要开时从这里进，不必改装配顺序） */
  readonly base?: string | undefined
  /** 用户自定义提示词（`chatRequestPreferences` 的 `customPrompt`） */
  readonly customPrompt?: string | null
}): string | undefined => {
  const blocks = [parts.base, parts.customPrompt ?? undefined]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value !== '')
  return blocks.length === 0 ? undefined : blocks.join('\n\n')
}

/**
 * ── 单轮超限的判据（A2 的 Fail-Closed 触发条件）──────────────────────────────
 *
 * `plan.oversizeLastTurn` 是纯内核的**本地**字段（`packages/core/src/context/types.ts`），
 * 契约的 `ContextAssemblyPlanSummary` 不带它 —— `assembleContext` 交回的是契约形状，读不到。
 * 本切片不改包（`packages/**` 不在写域），于是用**等价**判据推出来：
 *
 *   planner 里 `oversize = chars > limitChars`，`limitChars = maxTokens × CHARS_PER_TOKEN`；
 *   而同一次规划的 `trim.tokensAfter = estimateTokens(chars) = ceil(chars / CHARS_PER_TOKEN)`。
 *   对整数 `chars`：`ceil(chars / 3) > maxTokens ⟺ chars / 3 > maxTokens ⟺ chars > 3 × maxTokens`，
 *   两边逐字等价（C1-24 / C1-25 钉的正是这两个口径：单个巨轮超限、fixedChars 自己超限）。
 *
 * 为什么必须是 `>` 而不是 `>=`：`chars == limitChars` 时 `ceil(chars/3) == maxTokens`，
 * 恰好装满、没超，内核也不认为它 oversize。
 */
const oversizeLastTurnOf = (assembled: ContextAssemblyResult): boolean =>
  assembled.trim.tokensAfter > assembled.trim.maxTokens

/**
 * 单轮超限的业务错误（A2 Fail-Closed）。
 *
 * 为什么要在**发请求之前**抛：这种超限是「裁也裁不掉」—— 热窗口已经只剩最后一轮
 * （或段 0 / 段 3 的固定开销本身就越了上限），再裁就是裁空历史或裁掉本轮提问，两条都错。
 * 照原样发出去只会换来一次注定失败的 413 / `context_length_exceeded`：用户白等十几秒，
 * 看到的还是一句上游原文。
 *
 * 抛业务错误 = 立刻告诉界面「这条太大了，拆一下 / 少带点附件 / 缩短自定义提示词」，并且
 * **本轮输入原样保留**：抛错发生在装配之后、发流之前，本文件这一路上没有任何写入 ——
 * 不落盘截断、不动草稿（草稿归 Presentation 层，见 A4）。
 *
 * `code` 用独立字段而不是 `kind: 'http'`：它不是上游 / 传输层的错误，不该被 `toReplyError`
 * 认成「已经是回复错误形状」（那会让它冒充上游返回）；带 `estimatedTokens` / `maxTokens`
 * 是为了让界面能说清「用了多少、上限多少」，而不是只给一句「发送失败」。
 */
export type ContextTurnTooLargeError = Error & {
  readonly code: 'context-turn-too-large'
  readonly estimatedTokens: number
  readonly maxTokens: number
}

export const contextTurnTooLarge = (input: {
  readonly estimatedTokens: number
  readonly maxTokens: number
}): ContextTurnTooLargeError =>
  Object.assign(
    new Error(
      `context-turn-too-large: 这一轮太大 —— 估算 ${input.estimatedTokens} token，上限 ${input.maxTokens} token，` +
        '裁剪也裁不掉（窗口里只剩这一轮，或自定义提示词 / 本轮输入本身就超预算）。' +
        '请拆成多次发送，或减少附件、缩短自定义提示词',
    ),
    {
      code: 'context-turn-too-large' as const,
      estimatedTokens: input.estimatedTokens,
      maxTokens: input.maxTokens,
    },
  )

/**
 * 发送前的一次装配（轨道 B 的同步兜底也在这里）：顺序不能换。
 *
 *   0. Segment 0 拼装：系统默认提示 + 本会话自定义提示词，
 *      按 [系统默认提示] → [自定义提示] 合成一条 `system`；
 *   1. 轨道 B：拿**上一轮**的快照（`plan.frozenTurnIds` 那一段原文）撞 90% 硬水位；同步压成功时，
 *      落盘由 `compactionDeps` 的 `onCompacted` 在把结果交回之前完成（durable-write-before-reference），
 *      所以紧接着的 `listBySession` 就能读到它 —— 这一步必须在读纪元之前；
 *   2. 读纪元（失败即抛，见 `readEpochs`）；
 *   3. 装配（迟滞锚点用 `isUsableAnchor` 二次校验分支归属）；
 *   4. **Fail-Closed**：装配结果「裁也裁不掉」时直接抛 `context-turn-too-large`，
 *      不进日志统计、不推进锚点（这一轮不发请求，边界不该动）；
 *   5. 把**本轮**的冻结候选写进快照，供 settle 后的轨道 A 与下一轮的轨道 B 使用。
 */
/**
 * 「当前账号自定义提示词」的**唯一**读口解析器。
 *
 * 传 `override`（装配层注入的读口）就用它，否则回落到内存偏好 `chatRequestPreferences`。
 * 注意它返回的是**取值器**，不是值：每轮现读，自定义提示词改了下一轮立刻生效。
 */
export const resolveCustomPromptReader = (
  override?: (() => string) | undefined,
): (() => string) => override ?? (() => chatRequestPreferences.get().customPrompt)

export const buildContextPayload = async (args: {
  readonly request: ChatRoundRequest
  readonly attachments: AttachmentTextReader | undefined
  readonly log: CompactionLog
  /** 用户自定义提示词（已 trim；`undefined` = 没有）—— Segment 0 的最后一段 */
  readonly customPrompt: string | undefined
  /** 系统默认提示（Segment 0 的最前一段；V1 移动端不发默认提示，故通常为 `undefined`） */
  readonly baseSystemPrompt: string | undefined
  readonly sessionId: string | null
  readonly compaction: MobileChatCompactionWiring | undefined
  readonly accountScope?: string
  readonly reuseCas?: boolean
  readonly casCache?: AttachmentCasCache
}): Promise<ContextAssemblyResult> => {
  const { request, attachments, log, compaction } = args
  const cachedReader = attachments === undefined ? undefined : {
    readParseProgress: (
      id: string,
      parserVersion: Parameters<NonNullable<typeof attachments>['readParseProgress']>[1],
      opts: Parameters<NonNullable<typeof attachments>['readParseProgress']>[2],
    ) => attachments.readParseProgress(id, parserVersion, opts),
  }
  const { historyUserTexts: userTextById, questionText: question } = await composeRecencyAttachmentTexts({
    history: request.context.history,
    question: request.context.question,
    reader: cachedReader,
    sessionId: args.sessionId,
    onMissing: (detail) => log('attachment-text-missing', detail),
    ...(args.accountScope === undefined ? {} : { accountScope: args.accountScope }),
    ...(args.reuseCas === undefined ? {} : { reuseCas: args.reuseCas }),
    ...(args.casCache === undefined ? {} : { casCache: args.casCache }),
  })
  const turns: ContextTurn[] = []
  for (const msg of request.context.history) {
    if (msg.role === 'user') {
      turns.push({ turnId: msg.id, role: 'user', content: userTextById.get(msg.id) ?? msg.content })
    } else if (msg.role === 'assistant') {
      turns.push({ turnId: msg.id, role: 'assistant', content: getReplyText(msg) })
    }
  }
  const prefix = request.context.prefix === undefined ? undefined : getReplyText(request.context.prefix)
  const rootTurnId = turns[0]?.turnId ?? ''

  const scopeId = compaction === undefined ? null : requireScope(compaction.readScopeId, 'chat.assemble')
  const sessionId = compaction === undefined ? null : args.sessionId
  if (compaction !== undefined && (scopeId === null || sessionId === null)) {
    // 会话 id 来自落盘口（`runRound` 发流之前必先 saveSession）。拿不到就不许猜：猜错会话 =
    // 读到别的会话的纪元，而纪元按「祖先链连续前缀」挂载，宁可这次不挂也不能串。
    throw new Error('context-compaction: 拿不到本轮会话 id（saveSession 尚未发生），拒绝按「没有纪元」继续装配')
  }

  // ── Segment 0：系统默认提示 + 本会话的自定义提示词 ─────────────────────────────
  // 自定义提示词是「仅对当前聊天生效」的用户设定（聊天设置抽屉里填，按会话存进设置表），
  // 段 0 是固定前缀、永不参与窗口裁剪，所以聊得再久它也一直带给模型。
  // 它同样进 `fixedChars` 预算（`assembleContext` 对 `system` 调 `estimateMessageChars`）：
  // 凡是发出去的字节都要进预算，否则水位判定比真实用量低一截，越线来得又晚又猛。
  const systemText = composeSystemPrompt({
    base: args.baseSystemPrompt,
    customPrompt: args.customPrompt,
  })

  // ── 轨道 B：发送前同步兜底（达 90% 硬水位才动；失败一律降级，绝不阻塞发送）─────────
  let watermarkSlice: CompactionRoundSlice | undefined
  if (compaction !== undefined && scopeId !== null && sessionId !== null) {
    watermarkSlice = compaction.rounds.read(scopeId, sessionId)
    if (watermarkSlice !== undefined) {
      const input: CompactionWatermarkInput = {
        scopeId,
        sessionId,
        branchPathHash: watermarkSlice.branchPathHash,
        turns: watermarkSlice.turns,
        estimatedTokens: watermarkSlice.estimatedTokens,
        maxTokens: watermarkSlice.maxTokens,
        ...(compaction.mode === undefined ? {} : { mode: compaction.mode }),
        ...(compaction.locale === undefined ? {} : { locale: compaction.locale }),
      }
      try {
        const outcome = await compaction.deps.beforeSend(input)
        if (outcome.kind === 'compacted') {
          ;(compaction.log ?? noopLog)('compaction.sync.compacted', {
            sessionId,
            covered: watermarkSlice.turns.length,
            bisected: outcome.bisected === true,
          })
        }
      } catch (error) {
        // 调度器本身不该抛（端口错误已被它收成 `kind: 'disabled'`）；真抛了就只记一笔，
        // 本轮照旧走窗口裁剪 —— 轨道 B 的承诺是「不阻塞发送」，不是「保证压成」。
        ;(compaction.log ?? noopLog)('compaction.sync.failed', {
          sessionId,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  // ── Segment 1 的输入：当前作用域、当前会话的纪元 ────────────────────────────────
  const epochs =
    compaction === undefined || scopeId === null || sessionId === null
      ? []
      : await readEpochs(compaction, scopeId, sessionId)

  // 锚点表与哈希器在两种情况下都要有（见 `defaultCompactionAnchors` 的注释）：
  // 接了压缩就用装配层那份（切号时会清空），没接就用进程内的兜底表。
  const hasher = compaction === undefined ? defaultBranchPathHasher : compaction.hasher
  const anchors = compaction === undefined ? defaultCompactionAnchors : compaction.anchors
  const anchorKey = anchorKeyOf(scopeId ?? '', sessionId ?? '', rootTurnId)
  const storedAnchor = rootTurnId === '' ? undefined : anchors.read(anchorKey)
  const anchorTurnId =
    storedAnchor !== undefined && isUsableAnchor(storedAnchor, turns, hasher)
      ? storedAnchor.anchorTurnId
      : undefined

  const assembled = assembleContext({
    // Segment 0（系统默认提示 + 本会话的自定义提示词，顺序见 `composeSystemPrompt`）：
    // 进了这里就进 `fixedChars` 预算，并且结构上永不参与裁剪
    ...(systemText === undefined || systemText === '' ? {} : { system: systemText }),
    turns,
    question,
    ...(prefix === undefined ? {} : { prefix }),
    budget: { maxTokens: DEFAULT_CONTEXT_BUDGET.maxTokens, maxRounds: DEFAULT_CONTEXT_BUDGET.maxRounds },
    ...(anchorTurnId === undefined ? {} : { anchorTurnId }),
    // 纪元与校验参数只在接线存在时给：没接线时 Segment 1 结构性为空（不是「读失败被忽略」）
    ...(compaction === undefined || scopeId === null || sessionId === null
      ? {}
      : {
          epochs,
          hasher: compaction.hasher,
          scopeId,
          sessionId,
          // 版本校验显式给（缺省值同样是当前版本，写在这里只为一眼看出「按哪一版校验」）
          supportedSchemaVersion: COMPACTION_SCHEMA_VERSION,
          supportedAlgorithmVersion: COMPACTION_ALGORITHM_VERSION,
        }),
  })

  // ── Fail-Closed：单轮超限（裁也裁不掉）不许发出去 ───────────────────────────────
  // 位置在装配之后、锚点与快照写入之前：这一轮本来就不发请求，窗口边界不该因此推进一格
  // （推进了 = 下一轮从一个「凭空变出来的边界」开始，前缀缓存白丢）。
  if (oversizeLastTurnOf(assembled)) {
    log('context-turn-too-large', {
      sessionId: args.sessionId,
      estimatedTokens: assembled.trim.tokensAfter,
      maxTokens: assembled.trim.maxTokens,
      roundsKept: assembled.trim.roundsKept,
      systemChars: systemText === undefined ? 0 : systemText.length,
    })
    // 抛之前不写任何东西：本轮输入原样留在会话 / 草稿里，由界面提示用户拆分或精简
    throw contextTurnTooLarge({
      estimatedTokens: assembled.trim.tokensAfter,
      maxTokens: assembled.trim.maxTokens,
    })
  }

  if (assembled.trim.roundsDropped > 0) {
    log('context-window-trim', {
      roundsTotal: assembled.trim.roundsTotal,
      roundsKept: assembled.trim.roundsKept,
      roundsDropped: assembled.trim.roundsDropped,
      tokensBefore: assembled.trim.tokensBefore,
      tokensAfter: assembled.trim.tokensAfter,
      reason: assembled.trim.reason,
    })
  }

  // ① 迟滞锚点：本轮边界消息 id + 「它之前的祖先链指纹」（分支归属判据，见 `anchorKeyOf` 注释）。
  //    这一步与压缩接线**无关**（迟滞本身是 C1 的行为），所以不在下面的接线分支里。
  const nextAnchor = assembled.plan.anchorTurnId
  if (rootTurnId !== '' && nextAnchor !== undefined) {
    const index = turns.findIndex((turn) => turn.turnId === nextAnchor)
    if (index >= 0) {
      anchors.write(anchorKey, {
        anchorTurnId: nextAnchor,
        prefixHash: hasher.hashTurnIds(turns.slice(0, index).map((turn) => turn.turnId)),
      })
    }
  }

  if (compaction !== undefined && scopeId !== null && sessionId !== null) {
    // ② 冻结候选快照：`preemptive` 与本轮热窗口重叠也无妨 —— 快照只用于「提前把这段压好」，
    //    真正的裁剪仍由内核按 `keptTurnIds` 决定，这里绝不把候选当成「已裁掉」。
    const trigger = freezeTriggerOf(assembled)
    const frozenIds = new Set(assembled.plan.frozenTurnIds)
    const frozenTurns = turns.filter((turn) => frozenIds.has(turn.turnId)).map(asSourceTurn)
    if (trigger !== 'none' && frozenTurns.length > 0) {
      // 结合 CJK 感知估算校准真实 Token 水位（保留内核 CHARS_PER_TOKEN=3 窗口算术契约不变，防止纯中文长会话低估实际 Token 水位）
      let cjkPayloadTokens = systemText ? estimateCjkAwareTokens(systemText) : 0
      for (const segMsg of assembled.segments.hotWindow) {
        cjkPayloadTokens += estimateCjkAwareTokens(segMsg.content) + 16
      }
      for (const inMsg of assembled.segments.input) {
        cjkPayloadTokens += estimateCjkAwareTokens(inMsg.content) + 16
      }
      const plannerEstimatedTokens = Math.round(assembled.plan.usageRatio * assembled.trim.maxTokens)
      compaction.rounds.write({
        scopeId,
        sessionId,
        // 路径指纹就是这枚候选纪元将来要落的 `branchPathHash`：`sha256(coveredTurnIds)`
        branchPathHash: compaction.hasher.hashTurnIds(frozenTurns.map((turn) => turn.turnId)),
        turns: frozenTurns,
        freezeTrigger: trigger,
        // 水位口径与内核同源，并取 CJK 感知估算上界避免纯中文对话漏判高水位
        estimatedTokens: Math.max(plannerEstimatedTokens, cjkPayloadTokens),
        maxTokens: assembled.trim.maxTokens,
      })
      log('compaction.slice.candidate', {
        sessionId,
        trigger,
        covered: frozenTurns.length,
        level: assembled.plan.level,
        usageRatio: assembled.plan.usageRatio,
      })
    }
  }

  return assembled
}

/**
 * 没有可用 Key 时的预检失败：形状是回复错误（`kind` + `message`），`toReplyError` 会原样落盘。
 *
 * #125：这里原先还存着一份中文兜底 `'请先在 设置→账户 登录，或在 模型 页配置 Key 后再发送'`，
 * 而那两条路径在界面里都不存在 —— 设置里叫「账户与消费」，模型来源是它的子页，
 * 用户按提示找不到入口。兜底文案本身就是病根，所以**整条删掉**：注入的译函数缺位时，
 * 也走主词典的 `chatNoApiKeyHint`（同一句话，路径是 设置 → 账户与消费 → 模型来源），
 * 顺带跟着当前语言走。这样「文案里写死一条不存在的路径」这件事在代码里没有第二个副本可漂移。
 */
export const noApiKeyError = (
  translate: ((key: string) => string) | undefined,
): Error & { kind: 'http'; status: 401; upstreamCode: 'invalid_api_key' } => {
  const translated = translate?.('chatNoApiKeyHint')
  const message =
    translated !== undefined && translated !== '' && translated !== 'chatNoApiKeyHint'
      ? translated
      : translateUntrusted('chatNoApiKeyHint')
  return Object.assign(new Error(message), {
    kind: 'http' as const,
    status: 401 as const,
    upstreamCode: 'invalid_api_key' as const,
  })
}

/**
 * 把会话落盘口包一层：**先把会话原样落盘，再决定要不要异步预压缩**（轨道 A 的唯一触发点）。
 * 三条纪律：
 *   1. 落盘失败原样冒出去（chat 用例据此返回 `chat-store-failed`）—— 压缩绝不掺进落盘的成败；
 *   2. 只在「这一轮真的收尾」时触发（最后一条是带终态的回答；`pending` / `streaming` 不算），
 *      否则每轮开头那次「先落盘提问」也会触发一次，白白多压一遍；
 *   3. 触发是 `void` 旁路：不 await、不阻塞返回；70% 水位以下 `afterSettle` 自己会立刻返回。
 */
const withCompactionSettle = (
  store: ChatSessionStore,
  compaction: MobileChatCompactionWiring | undefined,
  roundSession: ChatRoundSessionTracker,
  log: CompactionLog,
): ChatSessionStore => {
  if (compaction === undefined) {
    return store
  }
  const schedule = (session: Parameters<ChatSessionStore['saveSession']>[0]): void => {
    const last = session.messages[session.messages.length - 1]
    if (last === undefined || last.role !== 'assistant') {
      return
    }
    if (last.status === 'pending' || last.status === 'streaming') {
      return
    }
    let scopeId: string
    try {
      scopeId = requireScope(compaction.readScopeId, 'chat.after-settle')
    } catch (error) {
      log('compaction.after-settle-skipped', {
        sessionId: session.id,
        detail: error instanceof Error ? error.message : String(error),
      })
      return
    }
    // 快照按 (scope, session) 存：切号后读不到旧账号的那一条，因此不会把别人的分段压过来
    const slice = compaction.rounds.read(scopeId, session.id)
    if (slice === undefined) {
      return
    }
    const input: CompactionWatermarkInput = {
      scopeId,
      sessionId: session.id,
      branchPathHash: slice.branchPathHash,
      turns: slice.turns,
      estimatedTokens: slice.estimatedTokens,
      maxTokens: slice.maxTokens,
      ...(compaction.mode === undefined ? {} : { mode: compaction.mode }),
      ...(compaction.locale === undefined ? {} : { locale: compaction.locale }),
    }
    void compaction.deps
      .afterSettle(input)
      .then((outcome) => {
        log('compaction.after-settle', {
          sessionId: session.id,
          trigger: slice.freezeTrigger,
          status: outcome.status,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        })
      })
      .catch((error: unknown) => {
        // 预压缩失败不影响这一轮已经落盘的会话，但必须留在诊断里（不许静默当成「压过了」）
        log('compaction.after-settle-failed', {
          sessionId: session.id,
          detail: error instanceof Error ? error.message : String(error),
        })
      })
  }
  const saveRoundChanges = store.saveRoundChanges?.bind(store)
  return {
    loadSession: async (sessionId) => {
      roundSession.touch(sessionId)
      return await store.loadSession(sessionId)
    },
    saveSession: async (session, guard) => {
      await store.saveSession(session, guard)
      if (guard?.() === false) return
      roundSession.touch(session.id)
      schedule(session)
    },
    ...(saveRoundChanges === undefined ? {} : {
      saveRoundChanges: async (...change: Parameters<NonNullable<ChatSessionStore['saveRoundChanges']>>) => {
        await saveRoundChanges(...change)
        if (change[3]?.() === false) return
        roundSession.touch(change[0].id)
        schedule(change[0])
      },
    }),
  }
}

type ChatDepsBase = {
  readonly compaction?: MobileChatCompactionWiring
  readonly log?: CompactionLog
  readonly store: ChatSessionStore
  readonly clock: Clock
  readonly ids: Ids
  readonly settings?: SettingsPort
  readonly model?: ModelPort
  readonly registry?: ChatRoundRegistry
  readonly newCancellation?: () => Cancellation
  readonly canContinue?: (reply: AssistantMessage) => boolean
}

export const createProductionChatDeps = (
  input: ChatDepsBase & {
    readonly responses: (readSessionId: () => string | null) => StatelessResponsesTransportInput
  },
): ChatPorts => assembleChatDeps(input, (readSessionId) =>
  createStatelessResponsesChatTransport(input.responses(readSessionId)),
)

const assembleChatDeps = (
  input: ChatDepsBase,
  createTransport: (readSessionId: () => string | null) => ChatTransport,
): ChatPorts => {
  const plan: PlanPorts = {
    clock: input.clock,
    ids: input.ids,
    // 默认读运行期偏好持有者：深度思考 / 智能搜索随本轮提交进请求（`createReply` 同步读）
    settings: input.settings ?? {
      read: () => {
        const prefs = chatRequestPreferences.get()
        const thinking = effectiveThinking(prefs)
        return {
          thinking,
          search: prefs.search,
          reasoning: thinking ? 'on' : 'off',
        }
      },
    },
    // 模型：跟随 `models.selection`（持有者里的同步缓存）；什么都没选才回落默认
    model: input.model ?? { current: () => chatRequestPreferences.get().model ?? DEFAULT_CHAT_MODEL },
  }
  const log: CompactionLog = input.log ?? ((event, detail) => console.warn(`[chat] ${event}`, detail))
  // 本轮会话 id 的共享槽：落盘口（写一次）与装配口（读一次）必须看到同一个值
  const roundSession = createChatRoundSessionTracker()
  return {
    store: withCompactionSettle(input.store, input.compaction, roundSession, log),
    registry: input.registry ?? createChatRoundRegistry(),
    transport: createTransport(roundSession.current),
    newCancellation: input.newCancellation ?? (() => createChatCancellation()),
    plan,
    canContinue: input.canContinue ?? canContinueReply,
  }
}
