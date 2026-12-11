/**
 * P3-b：迁移状态文件（「最后完成步骤」）与**双见证收敛**。
 *
 * 权威在哪（08 §5.1 / 10 §5.8）：状态文件与 journal 是「进度见证」，目标库的 `meta` 是「结果见证」。
 * 只信一处都不够：状态文件可能被截断/篡改，`meta` 可能因为「先写 meta 再写状态」的窗口而超前。
 * 所以启动时必须把两者对读，对不上就**拒启动**（不猜、不重建、不清库）。
 *
 * ── 借鉴与自研的分界（供审阅） ───────────────────────────────────────────────
 * 借鉴（只作设计参考，未复制代码）：远端 `origin/release/931-merge-candidate`
 * `src/services/storage/migration/state.ts` @ c2b55806 / d973a5bb 的
 * `reconcileWitnesses`（约 :304）里的三条收敛思路 ——
 *   a) 进度文件缺失但结果见证已提交 → 以结果见证为真源重建；
 *   b) 进度文件损坏且结果见证未提交 → 当作 idle，损坏文件原样保留（不改写、不删除）；
 *   c) 两处见证矛盾 → blocked，不猜。命名沿用该文件 `blocked.detail` 的字面量
 *      （`state-file-corrupt-and-sqlite-meta-committed` 等由 `protection/restoreSafeMode.ts` 的
 *      SAFE_MODE_REASONS 统一持有；`launch.ts` 直接复用，本文件只定义 journal 侧自己的码，不另抄一份）。
 * 自研：本文件的见证人是 **journal（逐次尝试）** 而不是单个状态文件；判定粒度按「最近一次尝试」，
 * 并额外覆盖「journal 说 committed、但库里的数据比元数据更强（hasData）」这一条
 * ——该条同样来自上述远端的 #924 结论，但本分支的 `migrated_from` 取自 journal 而非状态文件。
 * 未覆盖：`state-file-corrupt-and-sqlite-meta-committed` 这个**具体缺陷**在本分支并未复现
 * （状态文件为什么会损坏尚未证实），本文件只做「检测 + 拒启动」，不宣称修复了它。
 */
import { canonicalJson } from '../canonical.js'
import type { Journal } from './types.js'
import type { JournalRead } from './journal.js'
import { interruptedAttempt, lastAttempt } from './journal.js'
import type { Checksum, StorageWitness, TextStore } from './ports.js'
import {
  MIGRATION_ENGINE_VERSION,
  PHASES,
  STATE_SCHEMA_VERSION,
  type MigrationPhase,
  type MigrationStateFile,
} from './types.js'

/** 状态文件的存储键。 */
export const STATE_KEY = 'migration-state.json'

export type StateRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'corrupt'; readonly detail: string }
  | { readonly kind: 'ok'; readonly file: MigrationStateFile }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const isPhase = (value: unknown): value is MigrationPhase =>
  typeof value === 'string' && (PHASES as readonly string[]).includes(value)

/** 校验和覆盖的正文：除 `checksum` 自身外的全部字段（键排序，避免字段顺序影响）。 */
export const stateChecksumBody = (file: Record<string, unknown>): string => {
  const rest: Record<string, unknown> = { ...file }
  delete rest.checksum
  return canonicalJson(rest)
}

/** 状态文件的结构解析（不含校验和；校验和需要哈希端口，见 `readStateFile`）。 */
export const parseStateFile = (value: unknown): StateRead => {
  if (!isRecord(value)) {
    return { kind: 'corrupt', detail: 'not-an-object' }
  }
  if (value.schemaVersion !== STATE_SCHEMA_VERSION) {
    return { kind: 'corrupt', detail: 'schema-unsupported' }
  }
  if (value.engineVersion !== MIGRATION_ENGINE_VERSION) {
    return { kind: 'corrupt', detail: 'engine-unsupported' }
  }
  if (!isPhase(value.phase)) {
    return { kind: 'corrupt', detail: 'phase-invalid' }
  }
  if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 0) {
    return { kind: 'corrupt', detail: 'seq-invalid' }
  }
  if (!isFiniteNumber(value.updatedAt) || typeof value.checksum !== 'string' || value.checksum.length === 0) {
    return { kind: 'corrupt', detail: 'checksum-or-time-missing' }
  }
  const file: MigrationStateFile = {
    schemaVersion: STATE_SCHEMA_VERSION,
    engineVersion: MIGRATION_ENGINE_VERSION,
    phase: value.phase,
    seq: value.seq,
    updatedAt: value.updatedAt,
    checksum: value.checksum,
    ...(typeof value.attemptId === 'string' ? { attemptId: value.attemptId } : {}),
    ...(typeof value.fromVersion === 'number' ? { fromVersion: value.fromVersion } : {}),
    ...(typeof value.toVersion === 'number' ? { toVersion: value.toVersion } : {}),
    ...(typeof value.sourceFingerprint === 'string' ? { sourceFingerprint: value.sourceFingerprint } : {}),
  }
  return { kind: 'ok', file }
}

/** 读状态文件并校验校验和。读不懂 = `corrupt`（文件原样保留，调用方不得改写它）。 */
export const readStateFile = async (store: TextStore, checksum: Checksum): Promise<StateRead> => {
  const text = await store.read(STATE_KEY)
  if (text === undefined) {
    return { kind: 'absent' }
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return { kind: 'corrupt', detail: 'not-json' }
  }
  const parsed = parseStateFile(decoded)
  if (parsed.kind !== 'ok') {
    return parsed
  }
  if (!isRecord(decoded)) {
    return { kind: 'corrupt', detail: 'not-an-object' }
  }
  const expected = await checksum.sha256(stateChecksumBody(decoded))
  if (expected !== parsed.file.checksum) {
    return { kind: 'corrupt', detail: 'checksum-mismatch' }
  }
  return parsed
}

/** 写状态文件（补校验和、seq +1）。 */
export const writeStateFile = async (
  store: TextStore,
  checksum: Checksum,
  input: Omit<MigrationStateFile, 'checksum' | 'schemaVersion' | 'engineVersion'> & { seq?: number },
): Promise<MigrationStateFile> => {
  const body = {
    schemaVersion: STATE_SCHEMA_VERSION,
    engineVersion: MIGRATION_ENGINE_VERSION,
    phase: input.phase,
    seq: input.seq ?? 1,
    updatedAt: input.updatedAt,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    ...(input.fromVersion === undefined ? {} : { fromVersion: input.fromVersion }),
    ...(input.toVersion === undefined ? {} : { toVersion: input.toVersion }),
    ...(input.sourceFingerprint === undefined ? {} : { sourceFingerprint: input.sourceFingerprint }),
    ...(input.failure === undefined ? {} : { failure: input.failure }),
  }
  const file: MigrationStateFile = { ...body, checksum: await checksum.sha256(canonicalJson(body)) }
  await store.write(STATE_KEY, canonicalJson(file))
  return file
}

/**
 * journal / 状态文件 / 存储元数据三方对读时用的 reason 码。
 * 状态文件损坏那几条不在这里 —— 它们复用 `SAFE_MODE_REASONS`，全仓一份字面量。
 */
export const MIGRATION_REASONS = {
  journalCorrupt: 'journal-corrupt',
  journalUnfinished: 'journal-attempt-unfinished',
  journalCommittedButMetaMissing: 'journal-committed-but-storage-meta-missing',
  metaCommittedButJournalNotCommitted: 'storage-meta-committed-but-journal-not-committed',
  journalSourceVersionMismatch: 'journal-source-version-mismatch',
  stateAttemptMissingFromJournal: 'state-attempt-missing-from-journal',
  /** 存储元数据读不了 —— 语义上**不等于**「没提交」，所以不借用 SAFE_MODE_REASONS 里的合成条件码。 */
  storageUnreadable: 'storage-metadata-unreadable',
} as const

export type ConsistencyVerdict = {
  /** 三方一致 = 可以按 journal 的说法行动。 */
  readonly consistent: boolean
  /** 不一致的原因码（空数组 = 一致）。 */
  readonly reasons: readonly string[]
  /** 只有「上次尝试没写完结局」这一种不一致是可以直接重跑的（08 §5.2 第 5 步「失败可重试」）。 */
  readonly resumable: boolean
}

const verdict = (reasons: readonly string[], resumable = false): ConsistencyVerdict => ({
  consistent: reasons.length === 0,
  reasons,
  // 只有「单条可重跑原因」或「单条可重跑原因都没有但确实可继续」时才允许直接重跑。
  resumable: resumable && reasons.length <= 1,
})

/** journal 最后一条尝试的「已提交」判据：outcome=succeeded 且 phase=committed。 */
const lastSaysCommitted = (journal: Journal): boolean => {
  const last = lastAttempt(journal)
  return last !== undefined && last.outcome === 'succeeded' && last.phase === 'committed'
}

/**
 * 三方收敛（纯函数，不读盘、不写盘、不猜）。
 *
 * 规则表（顺序即优先级）：
 *  1. journal 损坏 → `journal-corrupt`（不重建、不改写；损坏文件保留，交人工/恢复入口）。
 *  2. 存储元数据读不了（`unavailable`）→ 拒（`storage-unreadable`）：**不能**把「读不了」当「没提交」。
 *  3. journal 最后一条说 committed：
 *     · 元数据也 committed → 一致；
 *     · 元数据没有 committed 但库里有业务数据（hasData）→ 一致（数据比一行元数据更强，
 *       借鉴远端 #924 的结论；此时由调用方补写见证，见 migrator.commitFromEvidence）；
 *     · 否则 → `journal-committed-but-storage-meta-missing`（journal 说完成、库里没有证据 = 不一致）。
 *  4. 元数据说 committed，但 journal 最后一条不是 committed：
 *     · journal 缺失 → 一致（进度见证丢了，用结果见证重建，借鉴参考实现规则 a）；
 *     · journal 有内容但对不上 → `storage-meta-committed-but-journal-not-committed`。
 *  5. journal 最后一条没写完结局（running）→ `journal-attempt-unfinished`，且 `resumable: true`。
 *  6. 状态文件指向的 attemptId 在 journal 里找不到 → `state-attempt-missing-from-journal`。
 *  7. 其余 → 一致。
 */
export const reconcileJournalAndWitness = (input: {
  readonly journal: JournalRead
  readonly state: StateRead
  readonly witness: StorageWitness
}): ConsistencyVerdict => {
  const { journal, state, witness } = input
  if (journal.kind === 'corrupt') {
    return verdict([MIGRATION_REASONS.journalCorrupt])
  }
  if (witness.unavailable === true) {
    return verdict([MIGRATION_REASONS.storageUnreadable])
  }
  const metaCommitted = typeof witness.committedAt === 'string' && witness.committedAt.length > 0
  const book: Journal | undefined = journal.kind === 'ok' ? journal.journal : undefined
  const bookCommitted = book !== undefined && lastSaysCommitted(book)
  const bookInterrupted = book !== undefined && interruptedAttempt(book) !== undefined

  if (bookCommitted) {
    if (metaCommitted || witness.hasData === true) {
      return stateAttemptMissing(book, state) ?? verdict([])
    }
    return verdict([MIGRATION_REASONS.journalCommittedButMetaMissing])
  }
  if (metaCommitted) {
    if (book === undefined) {
      // 进度见证丢了、结果见证还在：以结果为准重建（不据此清库、不据此重跑迁移）。
      return verdict([])
    }
    if (bookInterrupted) {
      // 迁移写到一半被杀，但库说已切换：这不是矛盾，是「先写 meta 再写 journal」的窗口。
      return verdict([], true)
    }
    return verdict([MIGRATION_REASONS.metaCommittedButJournalNotCommitted])
  }
  if (bookInterrupted) {
    return verdict([MIGRATION_REASONS.journalUnfinished], true)
  }
  if (book !== undefined) {
    const last = lastAttempt(book)
    if (last !== undefined && witness.migratedFrom !== undefined && witness.migratedFrom !== String(last.fromVersion)) {
      return verdict([MIGRATION_REASONS.journalSourceVersionMismatch])
    }
    return stateAttemptMissing(book, state) ?? verdict([])
  }
  return verdict([])
}

/** 状态文件与 journal 是否指向同一次尝试。不一致 → 返回单条 reason。 */
const stateAttemptMissing = (book: Journal, state: StateRead): ConsistencyVerdict | undefined => {
  if (state.kind !== 'ok' || state.file.attemptId === undefined) {
    return undefined
  }
  const found = book.entries.some((entry) => entry.attemptId === state.file.attemptId)
  return found ? undefined : verdict([MIGRATION_REASONS.stateAttemptMissingFromJournal])
}
