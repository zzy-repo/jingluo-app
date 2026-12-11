/**
 * P3-b：迁移编排器（journal 驱动、失败关闭、可重入）。
 *
 * 顺序照 08 §5.2 第 1–5 步：检测 → 操作前快照并验证 → 复制到 staging → 全量结构对账 →
 * 提交（先写目标库的 `meta`，再写 journal/状态文件）→ 旧快照保留。
 *
 * 三条不可退让的性质：
 *  A. **先落盘再动数据**：`beginAttempt` 在复制之前写 journal，进程此刻被杀也留得下「正在迁」。
 *  B. **不吞异常**：任何一步抛错都写一条 `failed` 记录（带失败码与原因）然后**原样抛出**；
 *     写记录本身失败也照样抛，绝不让调用方以为成功（DS01）。
 *  C. **可重入且幂等**：目标库按主键 put，重复运行不产生重复记录（08 §5.2 第 5 步）；
 *     本文件没有任何 clear/delete 目标库的路径 —— 失败只能重跑或恢复，不能清库重来。
 */
import { canonicalJson } from '../canonical.js'
import type { Journal, MigrationFailure, MigrationFailureCode } from './types.js'
import { SUPPORTED_SOURCE_VERSIONS, TARGET_SCHEMA_VERSION } from './types.js'
import {
  advanceAttempt,
  beginAttempt,
  emptyJournal,
  finishAttempt,
  interruptedAttempt,
  readJournal,
  writeJournal,
} from './journal.js'
import type { MigrationDeps } from './ports.js'
import { writeStateFile } from './state.js'

/** 目标库里各 store 的主键（与 db.ts 的 v12 结构一致；`meta` 是本 WP 新增的结果见证）。 */
export const STORE_KEY_PATHS: Readonly<Record<string, string>> = {
  sessions: 'id',
  sessionSummaries: 'id',
  files: 'id',
  sessionsStaging: 'id',
  filesStaging: 'id',
  appAssets: 'key',
  meta: 'key',
}

export const keyPathFor = (store: string): string => STORE_KEY_PATHS[store] ?? 'id'

/** journal 与状态文件都记的目标版本（本实现迁移到 v15 结构；db.ts 的 v12 升级路径不动）。 */
export const TARGET_VERSION = TARGET_SCHEMA_VERSION

/**
 * 不迁移的旧 store：`sessionsStaging` / `filesStaging` 是历史导入的中间态（见 db.ts 注释：
 * 「导入过程中会话与原件只写入这两个存储…失败时只清空暂存」），不是用户数据的一部分。
 * 迁移它们既无意义，也会把「上次导入没做完」残渣带进新库。
 */
export const DEFAULT_SKIP_STORES: readonly string[] = ['sessionsStaging', 'filesStaging']

/** 迁移被拒绝（还没动任何数据）：journal 损坏、版本不支持等。 */
export class MigrationRefusedError extends Error {
  readonly code: MigrationFailureCode
  constructor(code: MigrationFailureCode, message: string) {
    super(message)
    this.name = 'MigrationRefusedError'
    this.code = code
  }
}

/** 迁移执行失败（可能已经写了一部分 staging）：已记 journal，调用方应重试或走恢复。 */
export class MigrationFailedError extends Error {
  readonly code: MigrationFailureCode
  readonly attemptId: string
  constructor(code: MigrationFailureCode, attemptId: string, message: string) {
    super(message)
    this.name = 'MigrationFailedError'
    this.code = code
    this.attemptId = attemptId
  }
}

export type MigrationRunResult = {
  readonly attemptId: string
  readonly fromVersion: number
  readonly toVersion: number
  readonly startedAt: number
  readonly endedAt: number
  /** 每个 store 复制的记录数（08 §5.1「计数」）。 */
  readonly copied: Readonly<Record<string, number>>
  readonly sourceFingerprint: string
}

/** 内部步骤标记：异常→失败码的映射靠它，不靠错误消息字符串匹配。 */
type Step = 'preflight' | 'backing-up' | 'copying' | 'verifying' | 'committing'

const failureCodeFor = (step: Step): MigrationFailureCode => {
  switch (step) {
    case 'preflight':
      return 'source-unavailable'
    case 'backing-up':
      return 'backup-failed'
    case 'copying':
      return 'copy-failed'
    case 'verifying':
      return 'verify-failed'
    case 'committing':
      return 'metadata-mismatch'
  }
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`
  }
  return String(error)
}

/** 源数据指纹（08 §5.1 sourceFingerprint）：版本 + 每个 store 的主键集合，规范化后取哈希。 */
export const computeSourceFingerprint = async (
  deps: Pick<MigrationDeps, 'source' | 'checksum'>,
  version: number,
  stores: readonly string[],
): Promise<string> => {
  const shape: Record<string, readonly string[]> = {}
  for (const store of [...stores].sort()) {
    const rows = await deps.source.readAll(store)
    shape[store] = rows.map((row) => String((row as { id?: unknown; key?: unknown }).id ?? (row as { key?: unknown }).key ?? '')).sort()
  }
  return deps.checksum.sha256(canonicalJson({ version, stores: shape }))
}

/** 逐 store 对账：条数必须一致，且主键集合必须逐一对上（08 §5.2 第 4 步）。 */
const reconcileStores = async (
  deps: Pick<MigrationDeps, 'source' | 'target'>,
  stores: readonly string[],
): Promise<{ ok: boolean; detail: string }> => {
  const idOf = (row: Record<string, unknown>): string =>
    String((row as { id?: unknown; key?: unknown }).id ?? (row as { key?: unknown }).key ?? '')
  for (const store of stores) {
    const sourceRows = await deps.source.readAll(store)
    const sourceIds = sourceRows.map(idOf)
    if (sourceIds.some((id) => id.length === 0)) {
      return { ok: false, detail: `${store}: 源记录缺主键` }
    }
    const targetCount = await deps.target.count(store)
    if (targetCount !== sourceRows.length) {
      return { ok: false, detail: `${store}: 条数 ${targetCount} !== ${sourceRows.length}` }
    }
    const targetIds = new Set(await deps.target.readIds(store))
    const missing = sourceIds.filter((id) => !targetIds.has(id))
    if (missing.length > 0) {
      return { ok: false, detail: `${store}: 目标缺 ${missing.length} 个主键（首个 ${missing[0]}）` }
    }
  }
  return { ok: true, detail: '' }
}

/**
 * 执行（或重跑）一次迁移。
 *
 * 重跑：若 journal 里上一次尝试停在 `running`，先把它如实补记为 `failed/interrupted`
 * ——那是「上次被杀」，不是「上次成功」；然后开一条新尝试。这样任何时刻 journal 都不会
 * 出现两条 running 或把中断说成完成。
 */
export const runMigration = async (
  deps: MigrationDeps,
  options: { readonly label?: string; readonly skipStores?: readonly string[] } = {},
): Promise<MigrationRunResult> => {
  const read = await readJournal(deps.journalStore)
  if (read.kind === 'corrupt') {
    // 读不懂 journal 就不能判断上次是否完成 —— 失败关闭，且**不覆盖**损坏文件（保留证据）。
    throw new MigrationRefusedError('journal-corrupt', `journal 无法解析：${read.detail}`)
  }
  let journal: Journal = read.kind === 'ok' ? read.journal : emptyJournal()

  const version = await deps.source.version()
  if (!SUPPORTED_SOURCE_VERSIONS.includes(version)) {
    throw new MigrationRefusedError(
      'unsupported-version',
      `旧库版本 v${version} 不在支持范围（v12–v15），按 08 §5.2 失败关闭，不猜也不硬迁`,
    )
  }

  // 上次被杀留下的 running 记录：如实补记，再开新尝试。
  const stale = interruptedAttempt(journal)
  if (stale !== undefined) {
    journal = finishAttempt(journal, stale.attemptId, {
      outcome: 'failed',
      phase: 'failed',
      at: deps.clock.now(),
      failure: { code: 'interrupted', message: '上一次迁移尝试没有写完结局（进程被杀/掉电）', at: deps.clock.now() },
    })
    await writeJournal(deps.journalStore, journal)
  }

  const startedAt = deps.clock.now()
  const begun = beginAttempt(journal, {
    attemptId: deps.ids.next(),
    fromVersion: version,
    toVersion: TARGET_VERSION,
    at: startedAt,
  })
  const entry = begun.entry
  journal = begun.journal
  await writeJournal(deps.journalStore, journal) // A：先落盘

  let step: Step = 'preflight'
  let copied: Record<string, number> = {}
  const advance = async (next: Step, phase: Parameters<typeof advanceAttempt>[2]): Promise<void> => {
    step = next
    journal = advanceAttempt(journal, entry.attemptId, phase)
    await writeJournal(deps.journalStore, journal)
  }

  try {
    const skip = options.skipStores ?? DEFAULT_SKIP_STORES
    const stores = (await deps.source.storeNames()).filter((store) => !skip.includes(store))
    if (stores.length === 0) {
      throw new Error('旧库没有任何可迁移的 object store：不像是可迁移的数据')
    }
    await advance('backing-up', 'backing-up')
    const snapshot = await deps.snapshot.capture(options.label ?? 'pre-migration')
    if (!snapshot.verified) {
      // DS02：没有验证通过的快照不得继续做破坏性操作。
      throw new Error(`操作前快照未通过验证（${snapshot.snapshotId}），拒绝继续迁移`)
    }
    await advance('copying', 'backup-verified')
    const sourceFingerprint = await computeSourceFingerprint(deps, version, stores)

    copied = {}
    for (const store of stores) {
      await deps.target.ensureStore(store, keyPathFor(store))
      const rows = await deps.source.readAll(store)
      await deps.target.writeAll(store, rows)
      copied[store] = rows.length
    }
    await advance('verifying', 'verifying')
    const reconciled = await reconcileStores(deps, stores)
    if (!reconciled.ok) {
      throw new Error(`对账失败：${reconciled.detail}`)
    }
    await advance('committing', 'verified')
    const at = deps.clock.now()
    // 提交：先写目标库的第二见证人，再写 journal/状态文件（与产品实现同序，窗口方向已知）。
    await deps.target.markCommitted({ fromVersion: version, toVersion: TARGET_VERSION, at })
    journal = finishAttempt(journal, entry.attemptId, { outcome: 'succeeded', phase: 'committed', at })
    await writeJournal(deps.journalStore, journal)
    await writeStateFile(deps.stateStore, deps.checksum, {
      phase: 'committed',
      seq: 2,
      attemptId: entry.attemptId,
      fromVersion: version,
      toVersion: TARGET_VERSION,
      updatedAt: at,
      sourceFingerprint,
    })
    return {
      attemptId: entry.attemptId,
      fromVersion: version,
      toVersion: TARGET_VERSION,
      startedAt,
      endedAt: at,
      copied,
      sourceFingerprint,
    }
  } catch (error) {
    const code = error instanceof MigrationRefusedError ? error.code : failureCodeFor(step)
    const failure: MigrationFailure = { code, message: messageOf(error), at: deps.clock.now() }
    // B：把失败写进 journal（写不进去就带着原始错误抛出，不掩盖）。
    try {
      journal = finishAttempt(journal, entry.attemptId, { outcome: 'failed', phase: 'failed', at: failure.at, failure })
      await writeJournal(deps.journalStore, journal)
      await writeStateFile(deps.stateStore, deps.checksum, {
        phase: 'failed',
        seq: 2,
        attemptId: entry.attemptId,
        fromVersion: version,
        toVersion: TARGET_VERSION,
        updatedAt: failure.at,
        failure,
      })
    } catch (journalError) {
      throw new MigrationFailedError(code, entry.attemptId, `${failure.message}（journal 补记也失败：${messageOf(journalError)}）`)
    }
    throw new MigrationFailedError(code, entry.attemptId, failure.message)
  }
}

/**
 * 修复「journal 说已提交、目标库里也有数据，但 `meta.committed_at` 丢了」这一种。
 *
 * 借鉴远端 #924 的结论：迁移备份是提交**之前**拍的，用它覆盖主库后元数据为 NULL 属于正常结果，
 * 库里真有数据比一行元数据更强。补写见证即可，**不重跑迁移、不清库、不覆盖任何业务记录**。
 */
export const repairCommittedWitness = async (
  deps: Pick<MigrationDeps, 'target' | 'checksum' | 'stateStore' | 'clock'>,
  input: { readonly fromVersion: number; readonly toVersion?: number; readonly attemptId?: string },
): Promise<void> => {
  const toVersion = input.toVersion ?? TARGET_VERSION
  const at = deps.clock.now()
  await deps.target.markCommitted({ fromVersion: input.fromVersion, toVersion, at })
  await writeStateFile(deps.stateStore, deps.checksum, {
    phase: 'committed',
    seq: 2,
    updatedAt: at,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    fromVersion: input.fromVersion,
    toVersion,
  })
}
