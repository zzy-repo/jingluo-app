/**
 * W8-12：桥接迁移 journal（08 §5.1 `migration_journal` / §5.2 第 3–5 步）。
 *
 * 磁盘格式：JSONL，第一行头（schemaVersion / engineVersion），之后一行一次尝试。
 * 三条与「半迁移不得标完成」直接相关的取舍：
 *
 *  1. **先落盘再动数据**。`beginBridgeAttempt` 写的 `running` 记录必须在任何 staging 写入之前
 *     进磁盘：进程在下一行代码被杀时，这份记录就是「上次没走完」的唯一证据。
 *  2. **读不懂就是损坏**。解析器不猜、不补字段、不返回「尽力而为的部分结果」。
 *     漏读一条 failed 记录，启动判定就会把半迁移当完成——这正是 08 明令禁止的伪成功。
 *  3. **一次尝试一条记录、就地覆盖**。这里不做事件溯源：进程被杀后我们只关心「最后一步走到哪、
 *     有没有到 committed」，追加流水只会把判断变成「读全量再总结」。
 *
 * 本文件不含任何「清空 staging / 删表」的路径：重放靠主键 upsert，失败只能重跑或恢复。
 */
import { canonicalJson } from '../canonical.js'
import {
  BRIDGE_ENGINE_VERSION,
  BRIDGE_JOURNAL_SCHEMA_VERSION,
  BRIDGE_PHASES,
  BRIDGE_FAILURE_CODES,
  type BridgeFailure,
  type BridgeJournal,
  type BridgeJournalEntry,
  type BridgeOutcome,
  type BridgePhase,
} from './types.js'
import type { FinishAttemptInput, JournalTextStore } from './ports.js'

/** journal 的存储键（真机是应用私有目录下的一个文件；单测里是 Map 的一个键）。 */
export const BRIDGE_JOURNAL_KEY = 'bridge-migration-journal.jsonl'

/**
 * 保留最近多少次尝试。journal 要可读，但不是无限增长的历史库；
 * 超窗时丢最旧的那条（最新一条永远在，判「上次是否完成」不受影响）。
 */
export const BRIDGE_JOURNAL_RETENTION = 32

export type BridgeJournalRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'corrupt'; readonly detail: string }
  | { readonly kind: 'ok'; readonly journal: BridgeJournal }

const OUTCOMES: readonly BridgeOutcome[] = ['running', 'succeeded', 'failed']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const isPhase = (value: unknown): value is BridgePhase =>
  typeof value === 'string' && (BRIDGE_PHASES as readonly string[]).includes(value)

const isOutcome = (value: unknown): value is BridgeOutcome =>
  typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value)

const parseFailure = (value: unknown): BridgeFailure | undefined | 'invalid' => {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value)) {
    return 'invalid'
  }
  const { code, message, at } = value
  if (typeof code !== 'string' || !(BRIDGE_FAILURE_CODES as readonly string[]).includes(code)) {
    return 'invalid'
  }
  if (typeof message !== 'string' || !isFiniteNumber(at)) {
    return 'invalid'
  }
  return { code: code as BridgeFailure['code'], message, at }
}

const parseStaged = (value: unknown): Readonly<Record<string, number>> | undefined | 'invalid' => {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value)) {
    return 'invalid'
  }
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(value)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      return 'invalid'
    }
    out[key] = count
  }
  return out
}

/** 一条尝试的严格解析：任何一处不合格返回 undefined（调用方据此判损坏）。 */
export const parseBridgeJournalEntry = (value: unknown): BridgeJournalEntry | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const { attemptId, seq, sourceVersion, targetVersion, startedAt, endedAt, outcome, phase } = value
  if (typeof attemptId !== 'string' || attemptId.length === 0) {
    return undefined
  }
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    return undefined
  }
  if (typeof sourceVersion !== 'number' || !Number.isInteger(sourceVersion)) {
    return undefined
  }
  if (typeof targetVersion !== 'number' || !Number.isInteger(targetVersion)) {
    return undefined
  }
  if (!isFiniteNumber(startedAt)) {
    return undefined
  }
  if (endedAt !== undefined && !isFiniteNumber(endedAt)) {
    return undefined
  }
  if (!isOutcome(outcome) || !isPhase(phase)) {
    return undefined
  }
  const failure = parseFailure(value.failure)
  if (failure === 'invalid') {
    return undefined
  }
  const staged = parseStaged(value.staged)
  if (staged === 'invalid') {
    return undefined
  }
  const sourceFingerprint = value.sourceFingerprint
  if (sourceFingerprint !== undefined && typeof sourceFingerprint !== 'string') {
    return undefined
  }
  return {
    attemptId,
    seq,
    sourceVersion,
    targetVersion,
    startedAt,
    outcome,
    phase,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
    ...(staged === undefined ? {} : { staged }),
    ...(failure === undefined ? {} : { failure }),
  }
}

/**
 * 解析 journal 全文。**失败关闭**：任何一行读不懂都返回 `corrupt`。
 * 特别针对「写第 N 行时被杀」：那行的 JSON 是半截，必须判损坏而不是跳过它。
 */
export const parseBridgeJournal = (text: string): BridgeJournalRead => {
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length === 0) {
    return { kind: 'corrupt', detail: 'empty-file' }
  }
  let header: unknown
  try {
    header = JSON.parse(lines[0] as string)
  } catch {
    return { kind: 'corrupt', detail: 'header-not-json' }
  }
  if (!isRecord(header) || header.schemaVersion !== BRIDGE_JOURNAL_SCHEMA_VERSION) {
    return { kind: 'corrupt', detail: 'header-schema-unsupported' }
  }
  if (header.engineVersion !== BRIDGE_ENGINE_VERSION) {
    return { kind: 'corrupt', detail: 'header-engine-unsupported' }
  }
  const entries: BridgeJournalEntry[] = []
  let lastSeq = 0
  for (const line of lines.slice(1)) {
    let decoded: unknown
    try {
      decoded = JSON.parse(line)
    } catch {
      return { kind: 'corrupt', detail: `line-not-json:${entries.length + 2}` }
    }
    const entry = parseBridgeJournalEntry(decoded)
    if (!entry) {
      return { kind: 'corrupt', detail: `entry-invalid:${entries.length + 2}` }
    }
    if (entry.seq <= lastSeq) {
      return { kind: 'corrupt', detail: `entry-seq-not-increasing:${entries.length + 2}` }
    }
    lastSeq = entry.seq
    entries.push(entry)
  }
  return { kind: 'ok', journal: emptyBridgeJournalWith(entries) }
}

const emptyBridgeJournalWith = (entries: readonly BridgeJournalEntry[]): BridgeJournal => ({
  schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
  engineVersion: BRIDGE_ENGINE_VERSION,
  entries,
})

export const emptyBridgeJournal = (): BridgeJournal => emptyBridgeJournalWith([])

/** 序列化：头一行 + 每条尝试一行，末行也带换行（这样截断能被识别出来）。 */
export const serializeBridgeJournal = (journal: BridgeJournal): string => {
  const header = canonicalJson({
    schemaVersion: BRIDGE_JOURNAL_SCHEMA_VERSION,
    engineVersion: BRIDGE_ENGINE_VERSION,
    kind: 'header',
  })
  return `${[header, ...journal.entries.map((entry) => canonicalJson(entry))].join('\n')}\n`
}

/** 读 journal：键不存在 → absent；有内容 → 严格解析。 */
export const readBridgeJournal = async (store: JournalTextStore): Promise<BridgeJournalRead> => {
  const text = await store.read(BRIDGE_JOURNAL_KEY)
  if (text === undefined) {
    return { kind: 'absent' }
  }
  return parseBridgeJournal(text)
}

/** 写 journal（超窗丢最旧的一条）。 */
export const writeBridgeJournal = async (store: JournalTextStore, journal: BridgeJournal): Promise<void> => {
  const bounded: BridgeJournal = emptyBridgeJournalWith(journal.entries.slice(-BRIDGE_JOURNAL_RETENTION))
  await store.write(BRIDGE_JOURNAL_KEY, serializeBridgeJournal(bounded))
}

/** 就地插入或替换一条尝试（按 attemptId），不改入参。 */
export const upsertBridgeAttempt = (
  journal: BridgeJournal,
  entry: BridgeJournalEntry,
): BridgeJournal => {
  const index = journal.entries.findIndex((item) => item.attemptId === entry.attemptId)
  const entries = index === -1
    ? [...journal.entries, entry]
    : journal.entries.map((item, i) => (i === index ? entry : item))
  return emptyBridgeJournalWith(entries)
}

const nextSeq = (journal: BridgeJournal): number =>
  journal.entries.reduce((max, entry) => (entry.seq > max ? entry.seq : max), 0) + 1

export const findBridgeAttempt = (
  journal: BridgeJournal,
  attemptId: string,
): BridgeJournalEntry | undefined => journal.entries.find((entry) => entry.attemptId === attemptId)

export const lastBridgeAttempt = (journal: BridgeJournal): BridgeJournalEntry | undefined =>
  journal.entries.length === 0 ? undefined : journal.entries[journal.entries.length - 1]

/** 上一次尝试没写结局（`running`）→ 「进程在任意阶段被杀」的判据。 */
export const interruptedBridgeAttempt = (journal: BridgeJournal): BridgeJournalEntry | undefined => {
  const last = lastBridgeAttempt(journal)
  return last?.outcome === 'running' ? last : undefined
}

/** 开始一次尝试。调用方必须**立刻**把它写进 journal 再动数据。 */
export const beginBridgeAttempt = (
  journal: BridgeJournal,
  input: {
    readonly attemptId: string
    readonly sourceVersion: number
    readonly targetVersion: number
    readonly at: number
    readonly sourceFingerprint: string
  },
): { readonly journal: BridgeJournal; readonly entry: BridgeJournalEntry } => {
  const entry: BridgeJournalEntry = {
    attemptId: input.attemptId,
    seq: nextSeq(journal),
    sourceVersion: input.sourceVersion,
    targetVersion: input.targetVersion,
    startedAt: input.at,
    outcome: 'running',
    phase: 'preflight',
    sourceFingerprint: input.sourceFingerprint,
  }
  return { journal: upsertBridgeAttempt(journal, entry), entry }
}

/** 推进阶段：仍是 running，只改 phase（进程被杀时这就是「走到哪一步」）。 */
export const advanceBridgeAttempt = (
  journal: BridgeJournal,
  attemptId: string,
  phase: BridgePhase,
): BridgeJournal => {
  const entry = findBridgeAttempt(journal, attemptId)
  if (!entry) {
    throw new Error(`advanceBridgeAttempt: 未知 attemptId ${attemptId}`)
  }
  if (entry.outcome !== 'running') {
    throw new Error(`advanceBridgeAttempt: 尝试 ${attemptId} 已终结（${entry.outcome}），不得再推进`)
  }
  return upsertBridgeAttempt(journal, { ...entry, phase })
}

/** 结束一次尝试。终态不可再改（重复结束直接抛错，避免把 failed 覆盖成 succeeded）。 */
export const finishBridgeAttempt = (
  journal: BridgeJournal,
  attemptId: string,
  input: FinishAttemptInput,
): BridgeJournal => {
  const entry = findBridgeAttempt(journal, attemptId)
  if (!entry) {
    throw new Error(`finishBridgeAttempt: 未知 attemptId ${attemptId}`)
  }
  if (entry.outcome !== 'running') {
    throw new Error(`finishBridgeAttempt: 尝试 ${attemptId} 已终结（${entry.outcome}），不得重复结束`)
  }
  return upsertBridgeAttempt(journal, {
    ...entry,
    outcome: input.outcome,
    phase: input.phase,
    endedAt: input.at,
    ...(input.staged === undefined ? {} : { staged: input.staged }),
    ...(input.failure === undefined ? {} : { failure: input.failure }),
  })
}

/**
 * 「这次迁移算不算完成」。
 *
 * 三条同时成立才算：最后一次尝试 succeeded、阶段停在 committed、有结束时间。
 * 只看 outcome 不够：`succeeded` + `phase: 'verifying'` 说明结论写错了，宁可判未完成，
 * 让下一次重跑（重跑是安全的，upsert 不产生重复记录）。
 */
export const bridgeCompletionStatus = (
  journal: BridgeJournal,
): { readonly migrated: boolean; readonly reason: string; readonly attemptId?: string } => {
  const last = lastBridgeAttempt(journal)
  if (!last) {
    return { migrated: false, reason: 'journal 里没有任何尝试' }
  }
  if (last.outcome === 'running') {
    return { migrated: false, reason: `尝试 ${last.attemptId} 没有写完结局（进程被杀或掉电）`, attemptId: last.attemptId }
  }
  if (last.outcome === 'failed') {
    return { migrated: false, reason: `上一次尝试失败：${last.failure?.code ?? 'unknown'}`, attemptId: last.attemptId }
  }
  if (last.phase !== 'committed' || last.endedAt === undefined) {
    return {
      migrated: false,
      reason: `尝试 ${last.attemptId} 记为成功但阶段是 ${last.phase}（应停在 committed）`,
      attemptId: last.attemptId,
    }
  }
  return { migrated: true, reason: `尝试 ${last.attemptId} 已提交`, attemptId: last.attemptId }
}

/** 重放决策：决定这次是「从头来」「接着上次」「已经完成」还是「源变了不能动」。 */
export type BridgeReplayAction = 'fresh' | 'resume' | 'done' | 'stale'

export const bridgeReplayAction = (
  journal: BridgeJournal,
  sourceFingerprint: string,
): { readonly action: BridgeReplayAction; readonly reason: string } => {
  const last = lastBridgeAttempt(journal)
  if (!last) {
    return { action: 'fresh', reason: 'journal 里没有任何尝试：首次迁移' }
  }
  if (last.outcome === 'running') {
    return { action: 'resume', reason: `尝试 ${last.attemptId} 没写完结局：按重放处理（upsert 覆盖，不产生重复记录）` }
  }
  if (last.outcome === 'failed') {
    return {
      action: 'resume',
      reason: `上次失败（${last.failure?.code ?? 'unknown'}）：重放 staging，已提交的批次靠主键 upsert 覆盖`,
    }
  }
  if (last.sourceFingerprint !== undefined && last.sourceFingerprint !== sourceFingerprint) {
    return {
      action: 'stale',
      reason: `已提交的尝试属于另一批源数据（指纹 ${last.sourceFingerprint} ≠ ${sourceFingerprint}）：拒绝自动重迁`,
    }
  }
  if (last.phase !== 'committed') {
    return { action: 'resume', reason: `上次记为成功但阶段是 ${last.phase}，按未完成重放` }
  }
  return { action: 'done', reason: `尝试 ${last.attemptId} 已提交且源指纹一致` }
}
