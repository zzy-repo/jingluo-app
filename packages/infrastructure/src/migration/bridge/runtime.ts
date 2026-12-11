/**
 * W17-Lane1：把「桥接迁移」装成一件**能直接调用**的事（导出 → staging → 对账 → 提交 → 搬进主库）。
 *
 * 为什么需要这一层：`runBridgeMigration` 的依赖有 9 个端口（读源、设置、staging、磁盘余量、journal、
 * 时钟、id、校验、搬运）。让 `_layout.tsx` 或 `productionAssembly.ts` 自己去拼这 9 个端口，
 * 就等于把「接线细节」散到两个壳文件里，漏一个的表征是**运行期一次莫名其妙的失败**，
 * 而不是编译错误。这里把它收成一处，壳只决定「用哪个 IDBFactory / 哪条 SQLite 连接 / 哪个文本存储」。
 *
 * 三件必须由壳注入、本层不猜的事：
 *  · `legacyFactory`：真机是 `window.indexedDB`，用例是 `fake-indexeddb`；
 *  · `driver`：主库连接（staging 与主库共用它，见 `sqliteStaging.ts` 的文件头）；
 *  · `journalStore` / `settings`：journal 的文本存储与旧设置（localStorage 快照）。
 *
 * 结局是**可判定的四态**（migrated / already-migrated / refused / failed），不是一个布尔：
 * 调用方要能区分「本来就迁好了（可以进主界面）」与「出事了（必须进救援页）」。
 */
import { canonicalJson, webCryptoSha256 } from '../canonical.js'
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { exportLegacySnapshot } from './exporter.js'
import { createIdbLegacySource } from './idbLegacySource.js'
import { lastBridgeAttempt, readBridgeJournal } from './journal.js'
import { planBridgeMigration, runBridgeMigration, type BridgePlan, type BridgeRunResult } from './pipeline.js'
import type { BridgeDeps, DiskSpacePort, LegacySettingsPort, TargetApplier } from './ports.js'
import { reconcileStaged } from './reconcile.js'
import { createSqliteStaging, stagingRowKeyOf } from './sqliteStaging.js'
import { applyStagedToTarget, type TargetApplyResult } from './targetApply.js'
import { LEGACY_SETTINGS_PREFIX, legacyStagingTableOf, STAGING_META_KEYS, STAGING_TABLES, type BridgeFailureCode } from './types.js'

/** 旧库名（线上 2.0.2 起就是这个名字；与 `CHAT_DB_NAME` 同一个字面量）。 */
export const LEGACY_BRIDGE_DB_NAME = 'chat-demo'

/**
 * journal 的文本键。**必须**是引擎自己用的那个（`journal.ts` 的 `BRIDGE_JOURNAL_KEY`）——
 * 壳层注入的文本存储按这个键读写，写错键的表征是「每次启动都从头迁一遍」。
 * 这里 re-export 而不是另写字面量：抄一份就会在引擎改键名时静默错位。
 */
export { BRIDGE_JOURNAL_KEY } from './journal.js'

export type BridgeRuntimeOptions = {
  readonly driver: SqliteDriverPort
  readonly legacyFactory: IDBFactory
  /** 旧库名，默认 `chat-demo`。 */
  readonly legacyDbName?: string
  /** journal 的原子文本存储（Web：localStorage 单键；原生：文件）。 */
  readonly journalStore: { read(key: string): Promise<string | undefined>; write(key: string, text: string): Promise<void> }
  /** 旧壳设置快照（localStorage 里的 `chat-demo:*`）。 */
  readonly settings: LegacySettingsPort
  /** Web shares a mutable settings namespace with the old shell. Use sealed settings only to verify a completed replay. */
  readonly verifyCommittedWebReplay?: boolean
  /** 磁盘余量。不给 = 查不出来，按 `insufficient-space` 拒绝（不赌不会满）。 */
  readonly disk?: DiskSpacePort
  /** 时钟（默认 `Date.now`）。 */
  readonly now?: () => number
  /** 尝试 id（默认 `crypto.randomUUID`，拿不到就退化成时间+计数，**只用于日志关联**）。 */
  readonly nextId?: () => string
}

export type BridgeRuntime = {
  readonly deps: BridgeDeps
  readonly plan: () => Promise<BridgePlan>
  readonly run: () => Promise<BridgeRunResult>
  readonly checkCommittedReplay?: () => Promise<LegacyMigrationOutcome | undefined>
}

/** 查不出磁盘余量时用的端口：**抛错**（不知道余量就开始写，等于赌不会满）。 */
const unknownDiskSpace = (): DiskSpacePort => ({
  freeBytes: async () => {
    throw new Error('磁盘余量不可用：拒绝在「不知道还剩多少空间」的情况下开始迁移')
  },
})

/** `crypto.randomUUID` 不可用时（非安全上下文）的退路：只用于日志关联，不参与任何业务判定。 */
const fallbackIds = (): { next(): string } => {
  let counter = 0
  return {
    next: () => {
      counter += 1
      return `bridge-${Date.now().toString(36)}-${counter}`
    },
  }
}

/**
 * 组装一次桥接迁移的全部依赖。
 *
 * `target`（staging → 主库）在这里闭到具体驱动上：桥接引擎只看见一个函数，
 * 于是「引擎该在哪种宿主上跑」与「主库怎么开」彻底解耦。
 */
export const createBridgeRuntime = async (options: BridgeRuntimeOptions): Promise<BridgeRuntime> => {
  const now = options.now ?? (() => Date.now())
  const clock = { now }
  const ids = { next: options.nextId ?? (globalThis.crypto?.randomUUID?.bind(globalThis.crypto) ?? fallbackIds().next) }
  const checksum = { sha256: webCryptoSha256 }
  const staging = await createSqliteStaging(options.driver)
  const source = createIdbLegacySource({
    factory: options.legacyFactory,
    dbName: options.legacyDbName ?? LEGACY_BRIDGE_DB_NAME,
  })
  const target: TargetApplier = (input) =>
    applyStagedToTarget({
      driver: options.driver,
      staging: input.staging,
      checksum: input.checksum,
      now: input.now,
    })

  const deps: BridgeDeps = {
    clock,
    ids,
    checksum,
    source,
    settings: options.settings,
    staging,
    disk: options.disk ?? unknownDiskSpace(),
    journalStore: options.journalStore,
    target,
  }

  return {
    deps,
    plan: async () => planBridgeMigration(deps),
    run: async () => runBridgeMigration(deps),
    ...(options.verifyCommittedWebReplay === true
      ? { checkCommittedReplay: () => checkCommittedWebReplay(deps) }
      : {}),
  }
}

/**
 * 迁移结局（四态）。
 *
 * 为什么要分 `refused` 与 `failed`：前者「一个字都没动」（旧库不可读 / 磁盘不够 / 源变了），
 * 后者「staging 写过、主库事务回滚了」。两者都进救援页，但给用户/排障的话不一样。
 */
export type LegacyMigrationOutcome =
  | { readonly status: 'migrated'; readonly applied: TargetApplyResult; readonly attemptId?: string }
  | { readonly status: 'already-migrated' }
  | { readonly status: 'refused'; readonly code: BridgeFailureCode; readonly message: string }
  | { readonly status: 'failed'; readonly code: BridgeFailureCode; readonly message: string }

const incompleteReplay = (message: string): LegacyMigrationOutcome => ({ status: 'refused', code: 'journal-corrupt', message })

/** Verify with the settings sealed at migration time, without writing them back to live Web Storage. */
const checkCommittedWebReplay = async (deps: BridgeDeps): Promise<LegacyMigrationOutcome | undefined> => {
  const read = await readBridgeJournal(deps.journalStore)
  if (read.kind === 'corrupt') return incompleteReplay('Web 迁移日志损坏：拒绝自动重迁')
  const last = read.kind === 'ok' ? lastBridgeAttempt(read.journal) : undefined
  const committedAt = await deps.staging.readMeta(STAGING_META_KEYS.committedAt)
  const migratedFrom = await deps.staging.readMeta(STAGING_META_KEYS.migratedFrom)
  if (last?.outcome !== 'succeeded') {
    // A commit marker alone precedes target publication, so it proves neither success nor a safe retry.
    if (committedAt !== undefined || migratedFrom !== undefined ||
        (read.kind === 'ok' && read.journal.entries.some((entry) => entry.outcome === 'succeeded'))) {
      return incompleteReplay('Web 迁移提交见证与完成日志不一致：拒绝自动重迁')
    }
    if (last === undefined && (
      await deps.staging.readMeta(STAGING_META_KEYS.sourceFingerprint) !== undefined ||
      await deps.staging.count(STAGING_TABLES.settings) > 0
    )) {
      return incompleteReplay('Web 迁移 staging 存在但日志缺失：拒绝自动重迁')
    }
    return undefined
  }

  const fingerprint = last.sourceFingerprint
  if (last.phase !== 'committed' || last.endedAt === undefined || !fingerprint ||
      committedAt !== String(last.endedAt) || migratedFrom !== String(last.sourceVersion) ||
      await deps.staging.readMeta(STAGING_META_KEYS.sourceFingerprint) !== fingerprint ||
      await deps.staging.readMeta(STAGING_META_KEYS.sourceVersion) !== String(last.sourceVersion) ||
      await deps.staging.readMeta(STAGING_META_KEYS.targetSchema) !== String(last.targetVersion)) {
    return incompleteReplay('Web 迁移完成日志与 staging 提交见证不一致：拒绝自动重迁')
  }

  const rows = await deps.staging.readAll(STAGING_TABLES.settings)
  if (rows.length === 0 || rows.length !== last.staged?.[STAGING_TABLES.settings]) {
    return incompleteReplay('Web 迁移封存设置缺失或条数不符：拒绝自动重迁')
  }
  const originalSettings: Record<string, string> = {}
  for (const row of rows) {
    if (typeof row.key !== 'string' || !row.key.startsWith(LEGACY_SETTINGS_PREFIX) ||
        (row.explicit === true ? typeof row.value !== 'string' : row.explicit !== false || row.value !== null)) {
      return incompleteReplay('Web 迁移封存设置不合法：拒绝自动重迁')
    }
    if (row.explicit === true && typeof row.value === 'string') originalSettings[row.key] = row.value
  }

  const snapshot = await exportLegacySnapshot({ ...deps, settings: { readAll: async () => originalSettings } })
  if (snapshot.corruptAttachments.length > 0) {
    return { status: 'refused', code: 'attachment-corrupt', message: '旧库原件无法读取：拒绝自动重迁' }
  }
  if (snapshot.sourceFingerprint !== fingerprint) {
    return { status: 'refused', code: 'source-changed', message: '现有旧库与已提交迁移的源指纹不一致：拒绝自动重迁' }
  }
  const report = await reconcileStaged(deps, snapshot)
  if (!report.ok) {
    return { status: 'refused', code: 'reconcile-failed', message: 'Web 迁移 staging 与封存快照不一致：拒绝自动重迁' }
  }
  // Report checks include row identities and structure, not every payload field. Compare the sealed
  // rows as well, so a changed message body (with the same tree) cannot pass as consistent evidence.
  for (const store of snapshot.stores) {
    const table = legacyStagingTableOf(store.name)
    const expected = new Map(store.records.map((row) => [stagingRowKeyOf(table, row), row]))
    const stagedRows = deps.staging.iterateRows?.(table) ?? await deps.staging.readAll(table)
    for await (const row of stagedRows) {
      const key = stagingRowKeyOf(table, row)
      const original = expected.get(key)
      if (original === undefined || canonicalJson(row) !== canonicalJson(original)) {
        return { status: 'refused', code: 'reconcile-failed', message: 'Web 迁移 staging 的记录内容不符：拒绝自动重迁' }
      }
      expected.delete(key)
    }
    if (expected.size > 0) {
      return { status: 'refused', code: 'reconcile-failed', message: 'Web 迁移 staging 缺记录：拒绝自动重迁' }
    }
  }
  return { status: 'already-migrated' }
}

const messageOfError = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const codeOfError = (error: unknown): BridgeFailureCode => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? (code as BridgeFailureCode) : 'unknown'
}

/**
 * 跑一次「旧 IDB → 主库」的完整迁移，返回可判定的结局（**不抛错**）。
 *
 * 为什么不抛：调用点在启动装配里，抛错会被外层当成「装配失败」从而丢掉结论；
 * 而这里要表达的恰恰是「哪一类失败」，好让救援页说清「旧数据还在，请先导出备份」。
 */
export const migrateLegacyIdbToMain = async (runtime: BridgeRuntime): Promise<LegacyMigrationOutcome> => {
  let plan: BridgePlan
  try {
    const replay = await runtime.checkCommittedReplay?.()
    if (replay !== undefined) return replay
    plan = await runtime.plan()
  } catch (error) {
    return { status: 'refused', code: codeOfError(error), message: messageOfError(error) }
  }
  if (plan.action === 'refuse') {
    return { status: 'refused', code: plan.failureCode ?? 'unknown', message: plan.reason }
  }
  if (plan.action === 'noop') {
    // `committed_at` + journal succeeded 都在：上次已经搬完了。重复搬会让行数翻倍，
    // 所以这里**直接返回**，一个字都不写。
    return { status: 'already-migrated' }
  }
  try {
    const result = await runtime.run()
    if (result.action === 'noop') {
      return { status: 'already-migrated' }
    }
    return {
      status: 'migrated',
      applied: result.applied ?? { sessions: 0, messages: 0, blocks: 0, messageAttachments: 0, attachmentMeta: 0, fileObjects: 0, attachmentTexts: 0, memoryRows: 0, appAssets: 0, settingsDeferred: 0 },
      ...(result.attemptId === undefined ? {} : { attemptId: result.attemptId }),
    }
  } catch (error) {
    return { status: 'failed', code: codeOfError(error), message: messageOfError(error) }
  }
}
