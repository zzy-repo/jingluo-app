/**
 * P3-b：迁移 journal 的读写与尝试记录（08 §5.1 `migration_journal`、§5.2 第 3–5 步）。
 *
 * 磁盘格式：JSONL —— 第一行是头（schemaVersion / engineVersion），之后**一行一次迁移尝试**，
 * 字段刻意做成可读（起止时间、from→to 版本、结果、失败原因），出问题时能直接人眼读。
 *
 * 三条设计取舍：
 *  1. **一次尝试一条记录，就地更新**（同 attemptId 覆写，不追加流水）。理由：08 要的是「可读记录」，
 *     不是事件溯源；进程被杀后我们只需要知道「最后一步走到哪、有没有到 committed」。
 *  2. **seq 单调**。重复/回退的 seq（例如旧副本被覆盖回来）不是可修复的噪声，直接判损坏 → 失败关闭。
 *  3. **读不懂就是损坏**。`parseJournal` 不猜、不补字段、不返回「尽力而为的部分结果」，
 *     因为「少了一条失败记录」会让启动判定把半迁移当成完成（DS01）。
 */
import { canonicalJson } from '../canonical.js'
import type { TextStore } from './ports.js'
import {
  FAILURE_CODES,
  JOURNAL_RETENTION,
  JOURNAL_SCHEMA_VERSION,
  MIGRATION_ENGINE_VERSION,
  PHASES,
  type Journal,
  type JournalEntry,
  type JournalOutcome,
  type MigrationFailure,
  type MigrationPhase,
} from './types.js'

/** journal 的存储键（真实接线时是应用私有目录下的一行；单测里是 Map 的一个键）。 */
export const JOURNAL_KEY = 'migration-journal.jsonl'

/** journal 的读取结果：`absent` = 从没迁移过；`corrupt` = 有内容但读不懂（必须拒启动，不许重建）。 */
export type JournalRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'corrupt'; readonly detail: string }
  | { readonly kind: 'ok'; readonly journal: Journal }

const OUTCOMES: readonly JournalOutcome[] = ['running', 'succeeded', 'failed']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const isPhase = (value: unknown): value is MigrationPhase =>
  typeof value === 'string' && (PHASES as readonly string[]).includes(value)

const isOutcome = (value: unknown): value is JournalOutcome =>
  typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value)

const parseFailure = (value: unknown): MigrationFailure | undefined | 'invalid' => {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value)) {
    return 'invalid'
  }
  const { code, message, at } = value
  if (typeof code !== 'string' || !(FAILURE_CODES as readonly string[]).includes(code)) {
    return 'invalid'
  }
  if (typeof message !== 'string' || !isFiniteNumber(at)) {
    return 'invalid'
  }
  return { code: code as MigrationFailure['code'], message, at }
}

/** 一条尝试的严格解析。任何一处不合格都返回 undefined（调用方据此判损坏）。 */
export const parseJournalEntry = (value: unknown): JournalEntry | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const { attemptId, seq, fromVersion, toVersion, startedAt, endedAt, outcome, phase } = value
  if (typeof attemptId !== 'string' || attemptId.length === 0) {
    return undefined
  }
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    return undefined
  }
  if (typeof fromVersion !== 'number' || !Number.isInteger(fromVersion)) {
    return undefined
  }
  if (typeof toVersion !== 'number' || !Number.isInteger(toVersion)) {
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
  return {
    attemptId,
    seq,
    fromVersion,
    toVersion,
    startedAt,
    outcome,
    phase,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(failure === undefined ? {} : { failure }),
  }
}

/**
 * 解析 journal 全文。**失败关闭**：任何一行读不懂都返回 `corrupt`，绝不返回部分条目
 * ——漏读一条 failed 记录就会把半迁移误判成已完成。
 */
export const parseJournal = (text: string): JournalRead => {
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
  if (!isRecord(header) || header.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    return { kind: 'corrupt', detail: 'header-schema-unsupported' }
  }
  if (header.engineVersion !== MIGRATION_ENGINE_VERSION) {
    return { kind: 'corrupt', detail: 'header-engine-unsupported' }
  }
  const entries: JournalEntry[] = []
  let lastSeq = 0
  for (const line of lines.slice(1)) {
    let decoded: unknown
    try {
      decoded = JSON.parse(line)
    } catch {
      // 最常见的一种：进程在写第 N 行时被杀 → 最后一行是半截 JSON。
      return { kind: 'corrupt', detail: `line-not-json:${entries.length + 2}` }
    }
    const entry = parseJournalEntry(decoded)
    if (!entry) {
      return { kind: 'corrupt', detail: `entry-invalid:${entries.length + 2}` }
    }
    if (entry.seq <= lastSeq) {
      return { kind: 'corrupt', detail: `entry-seq-not-increasing:${entries.length + 2}` }
    }
    lastSeq = entry.seq
    entries.push(entry)
  }
  return { kind: 'ok', journal: { schemaVersion: JOURNAL_SCHEMA_VERSION, engineVersion: MIGRATION_ENGINE_VERSION, entries } }
}

/** 序列化：头一行 + 每条尝试一行 + 末尾换行（最后一行也有换行，截断检测才有意义）。 */
export const serializeJournal = (journal: Journal): string => {
  const header = canonicalJson({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    engineVersion: MIGRATION_ENGINE_VERSION,
    kind: 'header',
  })
  return `${[header, ...journal.entries.map((entry) => canonicalJson(entry))].join('\n')}\n`
}

export const emptyJournal = (): Journal => ({
  schemaVersion: JOURNAL_SCHEMA_VERSION,
  engineVersion: MIGRATION_ENGINE_VERSION,
  entries: [],
})

/** 读 journal。键不存在 → `absent`；有内容 → 严格解析。 */
export const readJournal = async (store: TextStore): Promise<JournalRead> => {
  const text = await store.read(JOURNAL_KEY)
  if (text === undefined) {
    return { kind: 'absent' }
  }
  return parseJournal(text)
}

/** 写 journal（原子替换由 TextStore 合同保证）。超出保留窗口时丢最旧的尝试。 */
export const writeJournal = async (store: TextStore, journal: Journal): Promise<void> => {
  const bounded: Journal = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    engineVersion: MIGRATION_ENGINE_VERSION,
    entries: journal.entries.slice(-JOURNAL_RETENTION),
  }
  await store.write(JOURNAL_KEY, serializeJournal(bounded))
}

/** 就地插入或替换一条尝试（按 attemptId）。返回新 journal，不改入参。 */
export const upsertAttempt = (journal: Journal, entry: JournalEntry): Journal => {
  const index = journal.entries.findIndex((item) => item.attemptId === entry.attemptId)
  const entries = index === -1
    ? [...journal.entries, entry]
    : journal.entries.map((item, i) => (i === index ? entry : item))
  return { ...journal, entries }
}

/** 下一个可用 seq（同一 journal 内单调）。 */
export const nextSeq = (journal: Journal): number =>
  journal.entries.reduce((max, entry) => (entry.seq > max ? entry.seq : max), 0) + 1

/** 开始一次尝试：写一条 `running` 记录（**先落盘再动数据**，见 08 §5.2 第 1 步）。 */
export const beginAttempt = (
  journal: Journal,
  input: { attemptId: string; fromVersion: number; toVersion: number; at: number },
): { readonly journal: Journal; readonly entry: JournalEntry } => {
  const entry: JournalEntry = {
    attemptId: input.attemptId,
    seq: nextSeq(journal),
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    startedAt: input.at,
    outcome: 'running',
    phase: 'preflight',
  }
  return { journal: upsertAttempt(journal, entry), entry }
}

/** 推进阶段：仍是 `running`，只更新 phase（进程被杀时这就是「走到哪一步」）。 */
export const advanceAttempt = (journal: Journal, attemptId: string, phase: MigrationPhase): Journal => {
  const entry = findAttempt(journal, attemptId)
  if (!entry) {
    throw new Error(`advanceAttempt: 未知 attemptId ${attemptId}`)
  }
  if (entry.outcome !== 'running') {
    throw new Error(`advanceAttempt: 尝试 ${attemptId} 已终结（${entry.outcome}），不得再推进`)
  }
  return upsertAttempt(journal, { ...entry, phase })
}

/** 结束一次尝试：写 `succeeded` / `failed` + 结束时间（+ 失败原因）。终态不可再改。 */
export const finishAttempt = (
  journal: Journal,
  attemptId: string,
  result: { outcome: Exclude<JournalOutcome, 'running'>; phase: MigrationPhase; at: number; failure?: MigrationFailure },
): Journal => {
  const entry = findAttempt(journal, attemptId)
  if (!entry) {
    throw new Error(`finishAttempt: 未知 attemptId ${attemptId}`)
  }
  if (entry.outcome !== 'running') {
    throw new Error(`finishAttempt: 尝试 ${attemptId} 已终结（${entry.outcome}），不得重复结束`)
  }
  return upsertAttempt(journal, {
    ...entry,
    outcome: result.outcome,
    phase: result.phase,
    endedAt: result.at,
    ...(result.failure === undefined ? {} : { failure: result.failure }),
  })
}

export const findAttempt = (journal: Journal, attemptId: string): JournalEntry | undefined =>
  journal.entries.find((entry) => entry.attemptId === attemptId)

/** 最近一次尝试（判「上次迁移是否完成」的入口）。 */
export const lastAttempt = (journal: Journal): JournalEntry | undefined =>
  journal.entries.length === 0 ? undefined : journal.entries[journal.entries.length - 1]

/**
 * 上一次尝试是否**没写完结局**（`running`）。
 *
 * 这是「进程在任意阶段被杀」的判据：有 running 记录 = 上次没走到 committed；
 * 但不能因此就清库重来 —— `launch.ts` 会把它判成 `migration-failed`（重试/恢复）。
 */
export const interruptedAttempt = (journal: Journal): JournalEntry | undefined => {
  const last = lastAttempt(journal)
  return last?.outcome === 'running' ? last : undefined
}
