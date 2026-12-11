// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// 切片 C1：上下文压缩的契约 + 纯业务内核 + 移动端窗口接入。
//
// 这一份钉住方案 §2.1 / §6.1 / §七 C1 的四条验收事实，每条都配一个「改坏了立刻红」的对照：
//   [1] 未越线**逐字节透传**：四段拼出来的 messages 与「原文按顺序直接拼」完全相同
//       （制表符 / 空行 / CRLF / 行尾空格都不许被动过 —— 改写原文会打废上游前缀缓存并压平排版）；
//   [2] 越线**一次裁到低水位**（50%），而不是「刚好塞满」：后者每轮前移一格边界，缓存全废（#345）；
//       并配迟滞断言：历史只尾部增长时，上一轮的边界消息不回退、请求前缀逐字节不变；
//   [3] **追加新 Epoch 不改旧 Epoch 字节**：旧块在消息数组里的位置与内容都不变（前缀缓存的前置条件）；
//   [4] **零串戏**：切分支 / 编辑历史 / 跳段 / 指纹不符的纪元一律不被选中；
//   [5] 内核**纯**：`packages/core/src/context` 不 import 任何平台 / 网络 / 时钟 / 随机。
//
// M3 波次补进的五条真实缺陷回归（都在纯内核里，逐条一个用例）：
//   [D1] 未越线时 `frozenTurnIds` 也是「可冻结候选」（C1-16 / C1-17）；
//   [D2] 部分重叠的纪元进 `rejected` 而不是凭空消失，且记账闭合（C1-18 / C1-19）；
//   [D3] `algorithmVersion` / `schemaVersion` / 首尾边界不自洽的纪元被拒（C1-20 / C1-21）；
//   [D4] Segment 1 超预算 30% 时产出 level-2 归并计划（C1-22 / C1-23）；
//   [D5] 单个巨轮 / fixedChars 超预算时 `reason` 是 'tokens' 且标 `oversizeLastTurn`（C1-24 / C1-25）；
//   另有 `isEpochEffective`（界面层收口的判定，C1-26）。
//
// 跑法：node --import ./tests/helpers/injected.mjs --test tests/unit/c1-context-compaction.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve } from '../helpers/dom-env.mjs'
import { stripComments } from '../../scripts/check-mono-boundaries.mjs'

// 仓库没有 pnpm workspace 链接：`@jingluo/*` 裸包名靠这条解析钩子（与其它单测同一口径）。
installTsResolve()

const core = await import('@jingluo/core/context')
const contracts = await import('@jingluo/contracts/context')

const {
  CHARS_PER_TOKEN,
  MESSAGE_OVERHEAD_CHARS,
  CONTEXT_LOW_WATERMARK_RATIO,
  DEFAULT_COMPACTION_WATERMARKS,
  META_EPOCH_TRIGGER_RATIO,
  assembleContext,
  assembleFourSegments,
  createBranchPathHasher,
  groupRounds,
  isEpochEffective,
  planCompaction,
  resolveCompactionWatermarks,
  selectEpochs,
  watermarkLevel,
} = core

const { BRANCH_PATH_TURN_SEPARATOR, COMPACTION_ALGORITHM_VERSION, COMPACTION_SCHEMA_VERSION } = contracts

// ───────────────────────── 工具 ─────────────────────────

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const hasher = createBranchPathHasher(sha256)

/** 逐字节比较（`assert.equal` 比的是值，这里明写「字节序列相等」这件事）。 */
const assertSameBytes = (actual, expected, message) => {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  assert.ok(a.equals(b), `${message ?? '字节不同'}：${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`)
}

/** 造一条正文长度精确可控的原文（长度是断言里的算术基础，不要用随机串）。 */
const pad = (label, size) => label + 'x'.repeat(Math.max(0, size - label.length))

const turn = (turnId, role, content) => ({ turnId, role, content })

/** 造 count 个「提问 + 回答」整轮：每轮 2 条消息，每条正文恰为 size 字符。 */
const makeTurns = (count, { size = 20, from = 1 } = {}) => {
  const turns = []
  for (let index = from; index < from + count; index += 1) {
    turns.push(turn(`u${index}`, 'user', pad(`第${index}轮问：`, size)))
    turns.push(turn(`a${index}`, 'assistant', pad(`第${index}轮答：`, size)))
  }
  return turns
}

/** 均匀交替的单条轮次（给纪元选片用：t1 user / t2 assistant / …）。 */
const altTurns = (count) => {
  const turns = []
  for (let index = 1; index <= count; index += 1) {
    turns.push(turn(`t${index}`, index % 2 === 1 ? 'user' : 'assistant', pad(`t${index}：`, 30)))
  }
  return turns
}

const emptySummary = () => ({
  establishedFacts: [],
  timelineEvents: [],
  openThreads: [],
  referencedEntities: [],
  styleConstraints: [],
})

/** 造一枚纪元：`branchPathHash` 默认按内核算出的口径给（要造「指纹不符」时用 overrides 覆盖）。 */
const makeEpoch = (id, coveredTurnIds, extra = {}) => ({
  epochId: id,
  scopeId: 'scope-a',
  sessionId: 'session-a',
  branchPathHash: hasher.hashTurnIds(coveredTurnIds),
  coveredTurnIds: [...coveredTurnIds],
  startMessageId: coveredTurnIds[0],
  endMessageId: coveredTurnIds[coveredTurnIds.length - 1],
  level: 1,
  algorithmVersion: COMPACTION_ALGORITHM_VERSION,
  summary: emptySummary(),
  renderedBlock: `【纪元 ${id}】覆盖 ${coveredTurnIds.join(',')}`,
  sourceTokensEst: 120,
  compressedTokensEst: 12,
  status: 'ready',
  createdAt: 1_700_000_000_000,
  schemaVersion: COMPACTION_SCHEMA_VERSION,
  ...extra,
})

/**
 * `selectEpochs` 的默认调用口径：**受支持的版本显式传入**。
 * 这两个参数在缺陷 3 之后是必填的（缺省即 fmt-closed 全拒），用例里写明当前契约版本，
 * 「版本不对就全拒」另见 C1-20。
 */
const select = (epochs, activeTurnIds, extra = {}) =>
  selectEpochs({
    epochs,
    activeTurnIds,
    hasher,
    supportedSchemaVersion: COMPACTION_SCHEMA_VERSION,
    supportedAlgorithmVersion: COMPACTION_ALGORITHM_VERSION,
    ...extra,
  })

/**
 * 未越线时的冻结口径（缺陷 1）：`frozenTurnIds` 是**候选**，与 `keptTurnIds`（全部照发的原文）
 * 一起**覆盖**全部原文 —— 是覆盖而不是划分（候选此刻仍在热窗口里）。
 */
const assertCandidateCoversAll = (result, turns) => {
  const covered = new Set([...result.plan.frozenTurnIds, ...result.plan.keptTurnIds])
  assert.equal(covered.size, turns.length, '候选 / 保留段合起来没覆盖到全部原文')
}

/**
 * 「刚好塞满」的对照实现（低水位要否定的那个策略）。
 * 与内核无关：这里只有「从最新一轮往回塞，塞不下就停」这一条，用来证明内核丢得比它更多。
 */
const justFitKept = (roundChars, budget, fixedChars) => {
  const limit = budget.maxTokens * CHARS_PER_TOKEN
  let kept = 0
  let chars = fixedChars
  for (let index = roundChars.length - 1; index >= 0; index -= 1) {
    if (kept > 0 && chars + roundChars[index] > limit) {
      break
    }
    chars += roundChars[index]
    kept += 1
  }
  return kept
}

// ───────────────────────── [1] 未越线：逐字节透传 ─────────────────────────

test('C1-1 未越线：四段拼出的 messages 与「原文按顺序直接拼」逐字节相同', () => {
  // 故意带上制表符 / 连续空行 / CRLF / 行尾空格 / 无结尾换行：任何归一化都会在这里现形
  const RAW_A = '第一段\t带制表符\n\n\n  两个空行后缩进  \r\n行尾有空格   '
  const RAW_B = '第二段没有结尾换行符，且带全角空格　和 emoji 🙂'
  const SYSTEM = '你是长篇创作的助手，保持排版原样。'
  const QUESTION = '本轮提问：继续写下一段。'
  const PREFIX = '续写前缀（旧回复尾部）。'
  const turns = [turn('t1', 'user', RAW_A), turn('t2', 'assistant', RAW_B), turn('t3', 'user', '第三段')]

  const result = assembleContext({ system: SYSTEM, turns, question: QUESTION, prefix: PREFIX })

  // 未越线：一轮都不裁（正常会话永远走这一支）
  assert.equal(result.trim.reason, 'none')
  assert.equal(result.trim.roundsTotal, 2)
  assert.equal(result.trim.roundsDropped, 0)
  // 本用例用量远低于 50% 低水位 → 连「可冻结候选」都没有（70% 以上的候选见 C1-16 / C1-17）
  assert.equal(result.plan.frozenTurnIds.length, 0)
  assert.equal(result.plan.keptTurnIds.length, turns.length)

  // 段顺序：system → (epochs) → 原文 → 本轮提问 → 续写前缀
  assert.deepEqual(result.messages, [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: RAW_A },
    { role: 'assistant', content: RAW_B },
    { role: 'user', content: '第三段' },
    { role: 'user', content: QUESTION },
    { role: 'assistant', content: PREFIX },
  ])
  // 再按字节序列逐一钉一遍（deepEqual 之外，明确「字节没被动过」）
  assertSameBytes(result.messages[1].content, RAW_A, '制表符/空行/CRLF 被改写了')
  assertSameBytes(result.messages[2].content, RAW_B, '正文被改写了')
  assertSameBytes(result.segments.hotWindow[0].content, RAW_A, '热窗口改写了原文')

  // 四段拼接的顺序与总数：messages === 四段顺序拼接
  assert.deepEqual(result.messages, [
    ...result.segments.system,
    ...result.segments.epochs,
    ...result.segments.hotWindow,
    ...result.segments.input,
  ])
})

// ───────────────────────── [2] 越线：一次裁到低水位 + 迟滞 ─────────────────────────

test('C1-2 越线：一次裁到低水位（丢得比「刚好塞满」更多），且只裁最旧的整轮', () => {
  const budget = { maxTokens: 200, maxRounds: 400 }
  const turns = makeTurns(40, { size: 20 })
  const question = pad('q', 40)
  const result = assembleContext({ turns, question, budget })

  const roundChars = groupRounds(turns).map((round) => round.chars)
  const fixedChars = question.length + MESSAGE_OVERHEAD_CHARS
  const fit = justFitKept(roundChars, budget, fixedChars)

  // 越线的证据：确实裁了，且裁掉的都是最旧的整轮（尾部完整保留）
  assert.equal(result.trim.reason, 'tokens')
  assert.ok(result.trim.roundsDropped > 0, '越线却一轮没裁')
  // 低水位的证据：保留轮数严格少于「刚好塞满」能保留的轮数（一次性裁够，不是刚好塞满）
  assert.ok(
    result.trim.roundsKept < fit,
    `低水位没生效：kept=${result.trim.roundsKept}，刚好塞满能保留 ${fit} 轮`
  )
  // 裁到低水位附近的证据：剩余体积不超过「上限的一半 + 一轮」
  const limitChars = budget.maxTokens * CHARS_PER_TOKEN
  const oneRound = roundChars[roundChars.length - 1]
  assert.ok(
    result.trim.charsAfter <= limitChars * CONTEXT_LOW_WATERMARK_RATIO + oneRound,
    `没裁到低水位：charsAfter=${result.trim.charsAfter}`
  )
  // 保留的必须是「最新的若干整轮」：窗口内容 === 原文尾部
  const keptTurns = turns.slice(turns.length - result.trim.roundsKept * 2)
  assert.deepEqual(
    result.segments.hotWindow.map((message) => message.content),
    keptTurns.map((item) => item.content)
  )
  // 被裁掉的那一段 = 该冻结成新 Epoch 的原文（不重不漏）
  assert.deepEqual(result.plan.frozenTurnIds, turns.slice(0, turns.length - result.trim.roundsKept * 2).map((item) => item.turnId))
})

test('C1-3 迟滞：历史只在尾部增长时，上一轮的边界消息不回退（请求前缀逐字节不变）', () => {
  const budget = { maxTokens: 1000, maxRounds: 400 }
  const question = pad('q', 40)
  const base = makeTurns(30, { size: 20 })

  const first = assembleContext({ turns: base, question, budget })
  assert.ok(first.trim.roundsDropped > 0, '这个预算下应当越线')
  const boundary = first.plan.anchorTurnId
  assert.equal(typeof boundary, 'string')

  // 三个新轮次接在尾部：预算没变、边界那一轮还在历史里
  const grown = [...base, ...makeTurns(3, { size: 20, from: 31 })]
  const second = assembleContext({ turns: grown, question, budget, anchorTurnId: boundary })

  // 边界不动：同一轮仍是窗口第一轮，只是尾部多长了几轮
  assert.equal(second.plan.anchorTurnId, boundary, '边界消息被挪动了（前缀缓存会失效）')
  assert.ok(second.trim.roundsKept > first.trim.roundsKept, '锚定后窗口应当只增不减')
  // 前缀字节不变：上一轮的整个热窗口是本轮热窗口的前缀
  assert.deepEqual(second.segments.hotWindow.slice(0, first.segments.hotWindow.length), first.segments.hotWindow)
})

// ───────────────────────── [3] 追加 Epoch 不改旧 Epoch 字节 ─────────────────────────

test('C1-4 追加新 Epoch：旧 Epoch 块在消息数组里的位置与字节都不变', () => {
  const turns = altTurns(8)
  const question = '本轮提问：接着说。'
  const e1 = makeEpoch('e1', ['t1', 't2', 't3', 't4'])
  const e2 = makeEpoch('e2', ['t5', 't6', 't7', 't8'])

  const before = assembleContext({
    turns,
    epochs: [e1],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question,
  })
  const after = assembleContext({
    turns,
    epochs: [e1, e2],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question,
  })

  assert.equal(before.epochs.length, 1)
  assert.equal(after.epochs.length, 2)
  // 旧块：同一条消息、同一个下标、逐字节相同（前缀缓存的全部前提）
  assert.equal(after.segments.epochs[0].content, before.segments.epochs[0].content)
  assert.equal(after.messages[0].content, before.messages[0].content)
  assertSameBytes(after.segments.epochs[0].content, before.segments.epochs[0].content, '旧纪元块被改写了')
  // 新块只能接在后面（追加式，不允许插队 / 重排 / 改写旧块）
  assert.equal(after.messages[1].content, e2.renderedBlock)
  // 结果确定：同一输入重算一次，两次逐字节相同
  const again = assembleContext({
    turns,
    epochs: [e1],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question,
  })
  assert.equal(JSON.stringify(again.messages), JSON.stringify(before.messages))
})

// ───────────────────────── [4] 零串戏 ─────────────────────────

test('C1-5 切分支 / 编辑历史：旧 Epoch 不被选中，原文照常透传', () => {
  const turns = altTurns(8)
  const e1 = makeEpoch('e1', ['t1', 't2', 't3', 't4'])
  const question = '本轮提问。'

  // 编辑第 3 条（重新生成 / 改历史）：祖先链换了一条消息
  const edited = turns.map((item) => (item.turnId === 't3' ? { ...item, turnId: 't3-edited' } : item))
  const switched = assembleContext({
    turns: edited,
    epochs: [e1],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question,
  })
  assert.equal(switched.epochs.length, 0, '编辑历史后旧纪元仍然被挂载（串戏）')
  assert.equal(switched.segments.epochs.length, 0)
  assert.ok(
    !switched.messages.some((message) => message.content === e1.renderedBlock),
    '旧纪元块泄漏进了请求体'
  )
  // 原文没有被丢掉：8 条原文全部还在热窗口里
  assert.deepEqual(
    switched.segments.hotWindow.map((message) => message.content),
    edited.map((item) => item.content)
  )

  // 整条祖先链换成另一条分支：同样必须拒绝
  const otherBranch = altTurns(8).map((item) => ({ ...item, turnId: `${item.turnId}-branch-b` }))
  const selection = select([e1], otherBranch.map((item) => item.turnId))
  assert.equal(selection.selected.length, 0)
  assert.equal(selection.rejected[0].reason, 'not-contiguous')
})

test('C1-6 跳段（非连续）：第二枚纪元不被选中，且中间那段原文照常进窗口', () => {
  const turns = altTurns(8)
  const e1 = makeEpoch('e1', ['t1', 't2'])
  const e3 = makeEpoch('e3', ['t5', 't6']) // t3/t4 没人覆盖 → 跳段

  const selection = select([e1, e3], turns.map((item) => item.turnId))
  assert.deepEqual(selection.selected.map((epoch) => epoch.epochId), ['e1'])
  assert.deepEqual(selection.coveredTurnIds, ['t1', 't2'])
  assert.deepEqual(
    selection.rejected.map((item) => `${item.epochId}:${item.reason}`),
    ['e3:gap']
  )

  // 装配侧：只挂载 e1，t3..t8 原样进热窗口（中间那段绝不消失）
  const result = assembleContext({ turns, epochs: [e1, e3], hasher, question: 'q' })
  assert.deepEqual(result.epochs.map((epoch) => epoch.epochId), ['e1'])
  assert.deepEqual(
    result.segments.hotWindow.map((message) => message.content),
    turns.slice(2).map((item) => item.content)
  )
})

test('C1-7 指纹不符 / 状态非 ready / 跨作用域的纪元一律不选', () => {
  const turns = altTurns(6)
  const ids = turns.map((item) => item.turnId)

  // ① 拼接口径错了（少了 NUL 分隔）→ 指纹对不上
  const wrongHash = makeEpoch('e-wrong', ['t1', 't2'], {
    branchPathHash: createHash('sha256').update('t1t2').digest('hex'),
  })
  const byHash = select([wrongHash], ids)
  assert.equal(byHash.selected.length, 0)
  assert.equal(byHash.rejected[0].reason, 'hash-mismatch')

  // ② 已作废 / 已被归并取代
  const superseded = makeEpoch('e-sup', ['t1', 't2'], { status: 'superseded' })
  assert.equal(select([superseded], ids).rejected[0].reason, 'status')

  // ③ 跨账号 / 跨会话
  const foreign = makeEpoch('e-foreign', ['t1', 't2'], { scopeId: 'scope-b' })
  const byScope = select([foreign], ids, { scopeId: 'scope-a' })
  assert.equal(byScope.rejected[0].reason, 'scope')
  const otherSession = makeEpoch('e-other-session', ['t1', 't2'], { sessionId: 'session-b' })
  const bySession = select([otherSession], ids, { sessionId: 'session-a' })
  assert.equal(bySession.rejected[0].reason, 'session')
})

// ───────────────────────── [5] 确定性与预算口径 ─────────────────────────

test('C1-8 同轮重发：同样输入两次装配逐字节相同（不触发新压缩）', () => {
  const turns = altTurns(10)
  const e1 = makeEpoch('e1', ['t1', 't2', 't3', 't4'])
  const input = {
    system: '系统前缀',
    turns,
    epochs: [e1],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question: '本轮提问',
    prefix: '续写前缀',
  }
  const first = assembleContext(input)
  const second = assembleContext(input)
  assert.equal(JSON.stringify(second), JSON.stringify(first))
  assert.deepEqual(second.trim, first.trim)
})

test('C1-9 Epoch 覆盖段不再参与原文预算（同一段历史不重复计体积）', () => {
  const turns = altTurns(8)
  const e1 = makeEpoch('e1', ['t1', 't2', 't3', 't4'])
  const withEpoch = assembleContext({ turns, epochs: [e1], hasher, question: 'q' })
  const withoutEpoch = assembleContext({ turns, question: 'q' })
  assert.equal(withoutEpoch.trim.roundsTotal, 4)
  // 4 条原文被 1 枚纪元覆盖 = 2 个整轮，不再进窗口预算
  assert.equal(withEpoch.trim.roundsTotal, 2)
  assert.equal(withEpoch.trim.roundsDropped, 0)
})

test('C1-10 三档水位（70/85/90）可配，且窗口规划如实反映档位', () => {
  const w = DEFAULT_COMPACTION_WATERMARKS
  assert.deepEqual({ ...w }, { warn: 0.7, high: 0.85, hard: 0.9 })
  assert.equal(watermarkLevel(0, w), 'normal')
  assert.equal(watermarkLevel(0.69, w), 'normal')
  assert.equal(watermarkLevel(0.7, w), 'warn')
  assert.equal(watermarkLevel(0.849, w), 'warn')
  assert.equal(watermarkLevel(0.85, w), 'high')
  assert.equal(watermarkLevel(0.899, w), 'high')
  assert.equal(watermarkLevel(0.9, w), 'hard')
  assert.equal(watermarkLevel(1.4, w), 'hard')

  // 配错顺序时向上取 max（保证 warn ≤ high ≤ hard，不允许静默颠倒）
  assert.deepEqual(resolveCompactionWatermarks({ warn: 0.5, high: 0.4, hard: 0.3 }), {
    warn: 0.5,
    high: 0.5,
    hard: 0.5,
  })

  // 规划侧：轮次占比驱动档位（maxRounds 固定 20，maxTokens 足够大 → 只看轮次）
  // 20 轮基数下 0.7 = 14 轮、0.85 = 17 轮、0.9 = 18 轮
  const budget = { maxTokens: 10_000_000, maxRounds: 20 }
  const levelFor = (rounds) =>
    planCompaction({ rounds: groupRounds(makeTurns(rounds, { size: 20 })), budget }).level
  assert.equal(levelFor(5), 'normal')
  assert.equal(levelFor(13), 'normal')
  assert.equal(levelFor(14), 'warn')
  assert.equal(levelFor(16), 'warn')
  assert.equal(levelFor(17), 'high')
  assert.equal(levelFor(18), 'hard')
})

test('C1-11 冻结段与保留段不重不漏（冻结是搬运，不是删除）', () => {
  const turns = makeTurns(40, { size: 20 })
  const result = assembleContext({ turns, question: 'q', budget: { maxTokens: 200, maxRounds: 400 } })
  const all = turns.map((item) => item.turnId)
  const union = [...result.plan.frozenTurnIds, ...result.plan.keptTurnIds]
  assert.equal(union.length, all.length, '有 turnId 被静默丢掉了')
  assert.deepEqual([...new Set(union)], all, '冻结段 / 保留段不是原文的一个划分')
})

test('C1-12 有 Epoch 却没给 hasher：fail-closed 抛错（不猜分支归属）', () => {
  const turns = altTurns(4)
  const e1 = makeEpoch('e1', ['t1', 't2'])
  assert.throws(
    () => assembleContext({ turns, epochs: [e1], question: 'q' }),
    /hasher-required-for-epochs/
  )
})

// ───────────────────────── [6] 内核纯性 ─────────────────────────

test('C1-13 core/context 不 import 任何平台 / 网络 / 时钟（MONO-CORE-PURE 口径）', () => {
  const dir = path.join(ROOT, 'packages/core/src/context')
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 5, `内核文件太少：${files.join(',')}`)

  const forbiddenImport =
    /^(node:|react($|\/)|react-|expo($|[-/])|idb($|\/)|@capacitor\/|fflate$|@jingluo\/infrastructure|@jingluo\/testing)/
  const importSpecifier = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g
  const offenders = []

  for (const name of files) {
    // 注释里会提到 node:crypto / Date.now 之类的「反面教材」，先剥注释再判
    const code = stripComments(readFileSync(path.join(dir, name), 'utf8'))
    let match
    importSpecifier.lastIndex = 0
    while ((match = importSpecifier.exec(code)) !== null) {
      const specifier = match[1]
      const relative = specifier.startsWith('.')
      const contractOnly = /^@jingluo\/contracts\/[\w-]+$/.test(specifier)
      if (!relative && !contractOnly) {
        offenders.push(`${name}: import ${specifier}`)
      }
      if (forbiddenImport.test(specifier)) {
        offenders.push(`${name}: 禁用 ${specifier}`)
      }
    }
    // 时间 / 随机必须注入（内核里出现直接调用就是不确定性来源）
    for (const token of ['Date.now', 'Math.random', 'new Date(', 'performance.now', 'crypto.']) {
      if (code.includes(token)) {
        offenders.push(`${name}: 直接使用 ${token}`)
      }
    }
  }

  assert.deepEqual(offenders, [], `内核出现平台/时钟/随机依赖：\n${offenders.join('\n')}`)
})

test('C1-14 分支路径哈希口径 = sha256(coveredTurnIds.join(NUL))', () => {
  assert.equal(BRANCH_PATH_TURN_SEPARATOR, '\u0000')
  assert.equal(hasher.pathText(['a', 'b']), 'a\u0000b')
  assert.equal(
    hasher.hashTurnIds(['a', 'b']),
    createHash('sha256').update('a\u0000b', 'utf8').digest('hex')
  )
  // 单射：["ab"] 与 ["a","b"] 不许撞成同一个指纹
  assert.notEqual(hasher.hashTurnIds(['ab']), hasher.hashTurnIds(['a', 'b']))
  // 空覆盖段：空字符串的 sha256（不是 'undefined' 之类）
  assert.equal(hasher.hashTurnIds([]), sha256(''))
})

test('C1-15 四段拼接的顺序与角色固定（system → epochs → 原文 → 本轮输入）', () => {
  const e1 = makeEpoch('e1', ['t1', 't2'])
  const assembly = assembleFourSegments({
    system: 'S',
    epochs: [e1],
    hotWindow: [turn('t3', 'user', 'h3'), turn('t4', 'assistant', 'h4')],
    question: 'Q',
    prefix: 'P',
  })
  assert.deepEqual(
    assembly.messages.map((message) => `${message.role}:${message.content}`),
    ['system:S', `system:${e1.renderedBlock}`, 'user:h3', 'assistant:h4', 'user:Q', 'assistant:P']
  )
  // 空 system 不产出空消息（不多发一条空 system，避免无意义的前缀差异）
  const noSystem = assembleFourSegments({ hotWindow: [], question: 'Q' })
  assert.deepEqual(noSystem.messages, [{ role: 'user', content: 'Q' }])
})

// ═════════════════════ 缺陷 1：未越线时也必须给出可冻结候选 ═════════════════════

test('C1-16 未越线（70% 档）时仍报可冻结候选，但不改变已装配的 messages', () => {
  const budget = { maxTokens: 10_000_000, maxRounds: 20 }
  const turns = makeTurns(14, { size: 20 })
  const result = assembleContext({ turns, question: 'q', budget })

  // 70% 档：只是预警，一轮都没越线、一轮都没裁
  assert.equal(result.plan.level, 'warn')
  assert.equal(result.plan.usageRatio, 0.7)
  assert.equal(result.trim.reason, 'none')
  assert.equal(result.trim.roundsDropped, 0)
  assert.equal(result.trim.roundsKept, 14)

  // 缺陷 1：未越线同样要报出「若此刻触发压缩该冻结哪一段」——
  // 口径与越线时一致：裁到 50% 低水位 = 保留最近 10 轮 → 前 4 轮是候选
  assert.deepEqual(
    result.plan.frozenTurnIds,
    turns.slice(0, (14 - 10) * 2).map((item) => item.turnId),
    '70% 档拿不到可冻结候选：后台预压缩无切片可用'
  )
  assert.ok(result.plan.frozenTurnIds.length > 0)

  // 候选是「已发送段」的子集：未越线时全部原文照发（不是划分，也不改变装配结果）
  const kept = new Set(result.plan.keptTurnIds)
  assert.deepEqual(result.plan.keptTurnIds, turns.map((item) => item.turnId))
  assert.ok(result.plan.frozenTurnIds.every((turnId) => kept.has(turnId)))

  // 逐字节透传这条不变量没有被候选破坏
  assert.deepEqual(
    result.segments.hotWindow.map((message) => message.content),
    turns.map((item) => item.content)
  )
  assert.equal(result.messages.length, turns.length + 1)
  assertCandidateCoversAll(result, turns)
})

test('C1-17 三档水位（70/85/90）都拿得到冻结候选，且口径同为「裁到 50% 低水位」', () => {
  const budget = { maxTokens: 10_000_000, maxRounds: 20 }
  const cases = [
    { rounds: 14, level: 'warn' },
    { rounds: 17, level: 'high' },
    { rounds: 18, level: 'hard' },
  ]
  for (const item of cases) {
    const turns = makeTurns(item.rounds, { size: 20 })
    const plan = planCompaction({ rounds: groupRounds(turns), budget })

    assert.equal(plan.level, item.level, `档位不对：${plan.level} ≠ ${item.level}`)
    // 低水位 = 20 * 0.5 = 10 轮 → 候选段 = 前 rounds-10 轮（每条 2 条消息）
    const expected = turns.slice(0, (item.rounds - 10) * 2).map((turnItem) => turnItem.turnId)
    assert.deepEqual(plan.frozenTurnIds, expected, `${item.level} 档拿不到候选切片（双轨调度空转）`)
    assert.ok(plan.frozenTurnIds.length >= 8)
    // 未越线：窗口一轮不少，触发口径是「预压缩候选」而非「必须裁」
    assert.equal(plan.window.reason, 'none', '未越线不该裁窗口')
    assert.equal(plan.keptTurnIds.length, item.rounds * 2)
    assert.equal(plan.freezeTrigger, 'preemptive')
    // 候选必须来自同一套低水位口径：候选 = 全部轮次 - 低水位保留轮次
    assert.equal(plan.frozenTurnIds.length / 2 + 10, item.rounds)
  }
  // 对照：真正越线时口径切换成「必须裁」，冻结段与保留段才是原文的划分
  const over = planCompaction({ rounds: groupRounds(makeTurns(40, { size: 20 })), budget: { maxTokens: 200, maxRounds: 400 } })
  assert.notEqual(over.window.reason, 'none')
  assert.equal(over.freezeTrigger, 'required')
  assert.equal(over.frozenTurnIds.length + over.keptTurnIds.length, 80)
})

// ═════════════════════ 缺陷 2：任何纪元都不许凭空消失 ═════════════════════

test('C1-18 部分重叠的纪元进 rejected（overlap）而不是凭空消失，且记账闭合', () => {
  const turns = altTurns(8)
  const ids = turns.map((item) => item.turnId)
  // A 覆盖 [0..4)，B 覆盖 [2..6)：旧实现只按「起点相同」判重叠，
  // 于是选中 A 后 cursor=4，B 既不进 selected 也不进 rejected —— 凭空消失。
  const a = makeEpoch('eA', ['t1', 't2', 't3', 't4'])
  const b = makeEpoch('eB', ['t3', 't4', 't5', 't6'])

  const selection = select([a, b], ids)
  assert.deepEqual(selection.selected.map((epoch) => epoch.epochId), ['eA'])
  assert.deepEqual(selection.rejected.map((item) => `${item.epochId}:${item.reason}`), ['eB:overlap'])
  assert.equal(
    selection.selected.length + selection.rejected.length,
    2,
    '有纪元凭空消失了（既没挂载也没进 rejected）'
  )
  assert.deepEqual(selection.coveredTurnIds, ['t1', 't2', 't3', 't4'])

  // 装配侧：只挂 eA，eB 覆盖的 t3..t6 里没进纪元的 t5/t6 照常进热窗口
  const result = assembleContext({
    turns,
    epochs: [a, b],
    hasher,
    scopeId: 'scope-a',
    sessionId: 'session-a',
    question: 'q',
  })
  assert.deepEqual(result.epochs.map((epoch) => epoch.epochId), ['eA'])
  assert.deepEqual(
    result.segments.hotWindow.map((message) => message.content),
    turns.slice(4).map((item) => item.content)
  )
})

test('C1-19 level-2 归并纪元覆盖的区间视为已覆盖：被覆盖的 level-1 不重复挂载', () => {
  const turns = altTurns(12)
  const ids = turns.map((item) => item.turnId)
  const meta = makeEpoch('meta1', ids.slice(0, 8), { level: 2 })
  const e1 = makeEpoch('e1', ['t1', 't2']) // 与 meta1 同起点 → 让位
  const e2 = makeEpoch('e2', ['t3', 't4']) // 整段落在 meta1 内 → covered
  const e5 = makeEpoch('e5', ['t9', 't10']) // 接在 meta1 之后 → 照常挂载

  const selection = select([e1, e2, meta, e5], ids)
  assert.deepEqual(selection.selected.map((epoch) => epoch.epochId), ['meta1', 'e5'])
  assert.deepEqual(selection.coveredTurnIds, ids.slice(0, 10))
  const reasons = Object.fromEntries(selection.rejected.map((item) => [item.epochId, item.reason]))
  assert.equal(reasons.e1, 'covered', '同起点时 level-2 应当赢（它是 level-1 的替代物）')
  assert.equal(reasons.e2, 'covered', 'level-2 覆盖区间内的 level-1 不得重复挂载')
  assert.equal(selection.selected.length + selection.rejected.length, 4, '有纪元凭空消失了')
  // 挂载顺序即祖先链顺序（level-2 在前，接续的 level-1 在后）
  assert.deepEqual(
    selection.selected.map((epoch) => epoch.level),
    [2, 1]
  )
})

// ═════════════════════ 缺陷 3：版本与边界自洽 ═════════════════════

test('C1-20 算法 / 结构版本不匹配的纪元一律不挂载（supported* 必填，缺省也 fail-closed）', () => {
  const turns = altTurns(6)
  const ids = turns.map((item) => item.turnId)
  const staleAlgorithm = makeEpoch('e-algo', ['t1', 't2'], { algorithmVersion: 'compact-v0' })
  const staleSchema = makeEpoch('e-schema', ['t1', 't2'], { schemaVersion: COMPACTION_SCHEMA_VERSION - 1 })

  const byAlgorithm = select([staleAlgorithm], ids)
  assert.equal(byAlgorithm.selected.length, 0, '算法换版后旧纪元仍被挂载（前缀缓存会崩）')
  assert.deepEqual(byAlgorithm.rejected.map((item) => `${item.epochId}:${item.reason}`), ['e-algo:algorithm-version'])

  const bySchema = select([staleSchema], ids)
  assert.equal(bySchema.selected.length, 0)
  assert.deepEqual(bySchema.rejected.map((item) => `${item.epochId}:${item.reason}`), ['e-schema:schema-version'])

  // 校验参数是必填的：不传时不能「自动等于当前版本」把校验悄悄关掉，而是一律拒绝
  const missing = selectEpochs({
    epochs: [makeEpoch('e1', ['t1', 't2'])],
    activeTurnIds: ids,
    hasher,
  })
  assert.equal(missing.selected.length, 0, 'supported* 缺省时校验被静默关掉了')
  assert.deepEqual(missing.rejected.map((item) => `${item.epochId}:${item.reason}`), ['e1:schema-version'])
})

test('C1-21 首尾边界与 coveredTurnIds 不自洽的纪元被拒（boundary-mismatch）', () => {
  const turns = altTurns(6)
  const ids = turns.map((item) => item.turnId)

  const badStart = makeEpoch('e-start', ['t1', 't2'], { startMessageId: 't9' })
  const badEnd = makeEpoch('e-end', ['t1', 't2'], { endMessageId: 't9' })
  // 覆盖段为空：首尾无从对齐（落盘行被改过 / 拼装错误），一律不可信
  const emptyCovered = makeEpoch('e-empty', [], { startMessageId: 't1', endMessageId: 't2' })

  for (const epoch of [badStart, badEnd, emptyCovered]) {
    const selection = select([epoch], ids)
    assert.equal(selection.selected.length, 0, `${epoch.epochId} 边界不自洽却被挂载`)
    assert.deepEqual(selection.rejected.map((item) => item.reason), ['boundary-mismatch'])
  }
  // 自洽的对照：同样覆盖 [t1,t2] 但首尾写对 → 正常挂载
  assert.deepEqual(select([makeEpoch('e-ok', ['t1', 't2'])], ids).selected.map((epoch) => epoch.epochId), ['e-ok'])
})

// ═════════════════════ 缺陷 4：二级归并（Meta-Epoch）计划 ═════════════════════

test('C1-22 Segment 1 超过预算 30% 时产出 level-2 归并计划（只出计划，不执行归并）', () => {
  const budget = { maxTokens: 1000, maxRounds: 100 }
  const epochs = [
    makeEpoch('meta1', ['t1', 't2'], { level: 2, compressedTokensEst: 100 }),
    makeEpoch('e1', ['t1', 't2'], { compressedTokensEst: 120 }),
    makeEpoch('e2', ['t3', 't4'], { compressedTokensEst: 120 }),
    makeEpoch('e3', ['t5', 't6'], { compressedTokensEst: 60 }),
  ]
  const plan = planCompaction({ rounds: [], budget, segment1Epochs: epochs })

  // 合计 400 > 1000 * 0.3 = 300 → 该归并（30% 是方案 §2.1 的口径）
  assert.equal(META_EPOCH_TRIGGER_RATIO, 0.3)
  assert.equal(plan.segment1CompressedTokens, 400)
  assert.equal(plan.metaEpochNeeded, true)
  // 只有 level-1 能作为归并输入：level-2 本身就是归并产物，不能再拿去归并
  assert.deepEqual(plan.metaEpochCandidates, ['e1', 'e2', 'e3'])
  assert.equal(plan.metaEpochNeeded && plan.metaEpochCandidates.length >= 2, true)
  assert.ok(!plan.metaEpochCandidates.includes('meta1'))
  // 只出计划：planner 不产出新纪元、不发请求（结果里没有任何 level-2 产物）
  assert.deepEqual(plan.trim.roundsTotal, 0)
})

test('C1-23 归并阈值口径：恰好 30% 不算超过，且少于两枚 level-1 不触发', () => {
  const budget = { maxTokens: 1000, maxRounds: 100 }
  const exact = planCompaction({
    rounds: [],
    budget,
    segment1Epochs: [
      makeEpoch('a', ['t1'], { compressedTokensEst: 150 }),
      makeEpoch('b', ['t2'], { compressedTokensEst: 150 }),
    ],
  })
  // 恰好 30%（300 / 1000）：「超过 30%」才归并，边界值不触发（阈值是严格大于）
  assert.equal(exact.segment1CompressedTokens, 300)
  assert.equal(exact.metaEpochNeeded, false)
  assert.deepEqual(exact.metaEpochCandidates, [])

  // 超阈值但只有一枚 level-1：归并成自己就是空转（还白白多一次服务端调用与计费）
  const single = planCompaction({
    rounds: [],
    budget,
    segment1Epochs: [makeEpoch('a', ['t1'], { compressedTokensEst: 900 })],
  })
  assert.equal(single.segment1CompressedTokens, 900)
  assert.equal(single.metaEpochNeeded, false)
  assert.deepEqual(single.metaEpochCandidates, [])

  // 未传 Segment 1：视为 0，不猜、不触发
  const none = planCompaction({ rounds: [], budget })
  assert.equal(none.segment1CompressedTokens, 0)
  assert.equal(none.metaEpochNeeded, false)
})

// ═════════════════════ 缺陷 5：裁剪也解决不了的超预算 ═════════════════════

test('C1-24 单个巨轮超预算：reason 是 tokens 且标 oversizeLastTurn（不再静默 none）', () => {
  const budget = { maxTokens: 50, maxRounds: 400 }
  const turns = makeTurns(1, { size: 400 })
  const plan = planCompaction({ rounds: groupRounds(turns), budget })

  // 只剩最后一轮，且它自己就撑破上限：没有任何整轮可再裁
  assert.equal(plan.trim.roundsKept, 1)
  assert.equal(plan.trim.roundsDropped, 0)
  assert.ok(plan.trim.tokensAfter > plan.trim.maxTokens, '这条用例的巨轮应当真的超预算')
  assert.equal(plan.trim.reason, 'tokens', '巨轮超预算却报 none（上层拿不到「必须裁」的信号）')
  assert.equal(plan.oversizeLastTurn, true)
  assert.equal(plan.freezeTrigger, 'none')
  assert.deepEqual(plan.frozenTurnIds, [])

  // 装配侧：这一轮仍然照发（预算再小也要发得出去），只是上层能拿到提示信号
  const result = assembleContext({ turns, question: 'q', budget })
  assert.equal(result.trim.reason, 'tokens')
  assert.equal(result.segments.hotWindow.length, 2)

  // 对照：预算充足时不带这个标记
  const normal = planCompaction({ rounds: groupRounds(turns), budget: { maxTokens: 100_000, maxRounds: 400 } })
  assert.equal(normal.trim.reason, 'none')
  assert.equal(normal.oversizeLastTurn, false)
})

test('C1-25 fixedChars（Segment 0/1/3）自己就超预算时同样报 tokens + oversizeLastTurn', () => {
  const budget = { maxTokens: 20, maxRounds: 10 }
  const fixedChars = 900 + MESSAGE_OVERHEAD_CHARS
  const plan = planCompaction({ rounds: [], budget, fixedChars })

  assert.equal(plan.trim.roundsTotal, 0)
  assert.ok(plan.trim.tokensAfter > plan.trim.maxTokens)
  assert.equal(plan.trim.reason, 'tokens')
  assert.equal(plan.oversizeLastTurn, true)

  // 装配侧同样透出这一档（本轮提问本身就超预算）
  const assembled = assembleContext({ turns: [], question: pad('q', 900), budget })
  assert.equal(assembled.trim.reason, 'tokens')
  assert.ok(assembled.trim.tokensAfter > assembled.trim.maxTokens)
})

// ═════════════════════ 界面层收口：isEpochEffective ═════════════════════

test('C1-26 isEpochEffective：ready + 分支一致 + 版本受支持才生效', () => {
  const e1 = makeEpoch('e1', ['t1', 't2'])

  // 单参调用只判「这枚派生数据本身还有效吗」（分支归属由 selectEpochs 在装配侧判）
  assert.equal(isEpochEffective(e1), true)
  assert.equal(isEpochEffective(e1, { branchPathHash: e1.branchPathHash }), true)
  // 分支不一致：切分支 / 编辑历史后旧纪元不再生效
  assert.equal(isEpochEffective(e1, { branchPathHash: 'branch-b' }), false)
  // 状态：superseded / invalidated 都还在库里，但不得算作「已压缩到第 N 轮」
  assert.equal(isEpochEffective({ ...e1, status: 'superseded' }), false)
  assert.equal(isEpochEffective({ ...e1, status: 'invalidated' }), false)
  // 版本：算法 / 结构换版后旧派生作废
  assert.equal(isEpochEffective({ ...e1, algorithmVersion: 'compact-v0' }), false)
  assert.equal(isEpochEffective({ ...e1, schemaVersion: COMPACTION_SCHEMA_VERSION + 1 }), false)
  assert.equal(
    isEpochEffective(e1, {
      supportedSchemaVersion: COMPACTION_SCHEMA_VERSION,
      supportedAlgorithmVersion: COMPACTION_ALGORITHM_VERSION,
    }),
    true
  )
  assert.equal(isEpochEffective({ ...e1, algorithmVersion: 'compact-v2' }, { supportedAlgorithmVersion: 'compact-v2' }), true)
  // 空值一律不生效（组件据此 return null，不画空壳折叠条）
  assert.equal(isEpochEffective(null), false)
  assert.equal(isEpochEffective(undefined), false)
})
