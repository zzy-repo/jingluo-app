/**
 * W8-12：桥接迁移的**编排**（预检 / 执行 / 复核三个入口）。
 *
 * 为什么这三个函数单独成文件、而不是留在 `index.ts`（`check:cycles` 报的 `index ↔ runtime`）：
 * `runtime.ts` 要把 plan/run 装成「一次调用」（`migrateLegacyIdbToMain`），
 * 而这几个函数的定义原本就在 `index.ts` 里 —— 于是 `index → runtime`（转出运行时）
 * 与 `runtime → index`（取 plan/run）互为反向，形成真正的**运行期**环（两条都是值边，擦不掉）。
 * 现在两者都只指向本文件：`index → pipeline ← runtime`，桶只剩转出，不再被内部实现反向依赖。
 *
 * 三个入口各管一件事，不互相代替：
 *   · `planBridgeMigration`  只读：算出「该做什么」（首次 / 重放 / 已完成 / 拒绝）+ 体积与磁盘余量。
 *     它不写 staging、不动 journal，所以可以给「开始迁移」按钮做预检。
 *   · `runBridgeMigration`   真跑：导出 → staging（分批事务）→ 全量对账 → 提交 → 搬进主库 → journal。
 *     失败一律写 journal 再抛错；成功必须三件事同时成立（对账通过、staging 有 committed_at、
 *     journal 记为 succeeded/committed）。
 *   · `verifyBridgeMigration` 复核：重新导出旧库、重新对账、重新看 journal 与见证人。
 *     给「迁移后自检 / 事故取证」用；它不写任何东西。
 *
 * 顺序上的硬约束（每一条都对应一种真实的半迁移）：**
 *   1. journal 的 `running` 记录必须**早于**任何 staging 写入落盘；
 *   2. `committed_at` 必须**晚于**全部对账通过；
 *   3. journal 的 succeeded 必须**晚于** `committed_at`（先写见证，再写「我成功了」）。
 * 反过来任何一条，进程在两步之间被杀都会留下「说成功但其实没有」的记录。
 */
import { clearPreparedCanonicalTexts } from './bytes.js'
import { releaseSourceContentCache } from './contentCache.js'
import { BridgeFailedError, BridgeRefusedError, messageOf } from './errors.js'
import { exportLegacySnapshot } from './exporter.js'
import {
  advanceBridgeAttempt,
  beginBridgeAttempt,
  bridgeCompletionStatus,
  bridgeReplayAction,
  emptyBridgeJournal,
  finishBridgeAttempt,
  interruptedBridgeAttempt,
  lastBridgeAttempt,
  readBridgeJournal,
  writeBridgeJournal,
} from './journal.js'
import type { BridgeDeps } from './ports.js'
import { reconcileStaged } from './reconcile.js'
import { commitStaging, estimateStagingBytes, stageSnapshot, type StagingSpaceEstimate } from './staging.js'
import type { TargetApplyResult } from './targetApply.js'
import {
  RECONCILE_CHECKS,
  STAGING_BATCH_ROWS,
  STAGING_META_KEYS,
  type BridgeFailure,
  type BridgeFailureCode,
  type BridgePhase,
  type CorruptAttachment,
  type HealedMigrationAnomaly,
  type ReconcileCheck,
  type ReconcileReport,
  type SourceSnapshot,
} from './types.js'

/** 预检结论。`refuse` 表示**不要开始**（旧库不可读 / 损坏 / 磁盘不够 / 源变了）。 */
export type BridgeAction = 'migrate' | 'resume' | 'noop' | 'refuse'

export type BridgePlan = {
  readonly action: BridgeAction
  readonly ok: boolean
  readonly reason: string
  readonly reasons: readonly string[]
  readonly targetVersion: number
  readonly sourceVersion?: number
  readonly sourceFingerprint?: string
  /** journal 里已有多少次尝试（0 = 从没迁移过）。 */
  readonly attempts: number
  readonly snapshot?: SourceSnapshot
  readonly estimate?: StagingSpaceEstimate
  readonly freeBytes?: number
  readonly corruptAttachments?: readonly CorruptAttachment[]
  readonly quarantinedAttachments?: readonly CorruptAttachment[]
  readonly healedAnomalies?: readonly HealedMigrationAnomaly[]
  readonly failureCode?: BridgeFailureCode
}

export type BridgeRunResult = {
  readonly action: 'migrated' | 'resumed' | 'noop'
  readonly attemptId?: string
  readonly sourceVersion: number
  readonly targetVersion: number
  readonly sourceFingerprint: string
  readonly staged: Readonly<Record<string, number>>
  readonly batches: number
  readonly reconcile?: ReconcileReport
  /** staging → 主库实际搬了多少行（W17-Lane1）。 */
  readonly applied?: TargetApplyResult
  readonly quarantinedAttachments?: readonly CorruptAttachment[]
  readonly healedAnomalies?: readonly HealedMigrationAnomaly[]
  readonly startedAt: number
  readonly endedAt: number
}

export type BridgeVerifyResult = {
  readonly ok: boolean
  readonly checks: readonly ReconcileCheck[]
  readonly journal: { readonly migrated: boolean; readonly reason: string; readonly attemptId?: string }
  /** staging 里的第二见证人；没有就是没提交。 */
  readonly committedAt?: string
  readonly sourceVersion: number
  readonly sourceFingerprint: string
}

/** 内部步骤标记：异常 → 失败码的映射靠它，不靠错误消息字符串匹配。 */
type Step = 'staging' | 'verifying' | 'committing' | 'applying'

const failureCodeFor = (step: Step): BridgeFailureCode => {
  switch (step) {
    case 'staging':
      return 'staging-failed'
    case 'verifying':
      return 'reconcile-failed'
    case 'committing':
      // 提交本身就是一次 staging 写（meta 行）；写不进去与写数据失败同类。
      return 'staging-failed'
    case 'applying':
      // staging 与见证人都已写好，没成的是「搬进主库」——必须与 staging 失败分开记，
      // 否则排障会去查磁盘/事务，而真正的原因是某张表的字段形状对不上。
      return 'apply-failed'
  }
}

const reconcileFailureMessage = (report: ReconcileReport): string => {
  const failed = report.checks.filter((check) => !check.ok)
  const parts = failed.map((check) => `${check.id}: ${check.detail}`)
  return `对账失败（${failed.length}/${report.checks.length} 项不一致）—— ${parts.join(' | ')}`
}

/**
 * 预检（只读）。
 *
 * 为什么不在这里抛错：预检的三种结局（能迁 / 已完成 / 拒绝）都是调用方要显示给用户的
 * 正常结论；只有 `runBridgeMigration` 才用异常表达「没做成」。
 */
export type PlanBridgeOptions = {
  /**
   * 仅供同一互斥锁内紧接着调用 `runBridgeMigration(deps, { preflightSnapshot })` 的编排入口开启：
   * 当预检结论为 `migrate` / `resume` 时保留源侧摘要缓存与一次性规范化 JSON 旁存，免去二次全库导出。
   * 预检结论为 `noop` / `refuse` 时仍会立即释放全部缓存。默认 `false`。
   */
  readonly retainForImmediateRun?: boolean
  /** 可选显示观测回调：导出每张旧表后推进进度。 */
  readonly onStoreExported?: (completedStores: number, totalStores: number) => void
}

export type RunBridgeOptions = {
  /** 同一互斥锁内 `planBridgeMigration` 刚产出的快照；传入后不再跑第二遍 `exportLegacySnapshot`。 */
  readonly preflightSnapshot?: SourceSnapshot
  /** 可选显示观测回调：准备迁移阶段（导出 / staging 落表 / 8 项对账）的细粒度进度。 */
  readonly onMigratingProgress?: (processedItems: number, totalItems: number) => void
  /** 对账与见证提交完成后、进入主库 target 搬运前释放快照中的全量记录引用，避免 500MB 大库双份驻留。 */
  readonly releasePreflightRecordsBeforeTarget?: boolean
  readonly onBeforeTargetApply?: () => Promise<void> | void
}

const releaseSnapshotCaches = (deps: BridgeDeps, snapshot?: SourceSnapshot): void => {
  if (snapshot !== undefined) {
    for (const store of snapshot.stores) {
      clearPreparedCanonicalTexts(store.records)
    }
  }
  releaseSourceContentCache(deps.source, 'plan-cleanup')
}

export const planBridgeMigration = async (deps: BridgeDeps, options: PlanBridgeOptions = {}): Promise<BridgePlan> => {
  const read = await readBridgeJournal(deps.journalStore)
  if (read.kind === 'corrupt') {
    return {
      action: 'refuse',
      ok: false,
      reason: `journal 无法解析：${read.detail}（保留现场，不覆盖损坏文件）`,
      reasons: ['journal-corrupt'],
      targetVersion: 0,
      attempts: 0,
      failureCode: 'journal-corrupt',
    }
  }
  const journal = read.kind === 'ok' ? read.journal : emptyBridgeJournal()
  const attempts = journal.entries.length

  if (deps.target === undefined) {
    // 没有搬运端 = 搬不进主库。此时「能迁」是假结论：跑完只会留下一份 staging 与一句
    // 「迁移成功」，主界面照样是空的。所以在此就拒绝，且一个字都不写。
    return {
      action: 'refuse',
      ok: false,
      reason: '主库搬运端（TargetApplier）未接线：搬不进主库的迁移不算迁移',
      reasons: ['apply-failed'],
      targetVersion: 0,
      attempts,
      failureCode: 'apply-failed',
    }
  }

  const retainForImmediateRun = options.retainForImmediateRun === true
  let snapshot: SourceSnapshot
  try {
    snapshot = await exportLegacySnapshot(deps, {
      retainCanonicalTexts: retainForImmediateRun,
      ...(options.onStoreExported === undefined ? {} : { onStoreExported: options.onStoreExported }),
    })
  } catch (error) {
    const code = error instanceof BridgeRefusedError ? error.code : 'legacy-unavailable'
    return {
      action: 'refuse',
      ok: false,
      reason: messageOf(error),
      reasons: [code],
      targetVersion: 0,
      attempts,
      failureCode: code,
    }
  }

  if (snapshot.corruptAttachments.length > 0) {
    releaseSnapshotCaches(deps, snapshot)
    return {
      action: 'refuse',
      ok: false,
      reason: `旧库有 ${snapshot.corruptAttachments.length} 个附件原件读不出来：迁移必须先修数据或走既有降级契约`,
      reasons: ['attachment-corrupt'],
      targetVersion: snapshot.targetVersion,
      sourceVersion: snapshot.sourceVersion,
      sourceFingerprint: snapshot.sourceFingerprint,
      attempts,
      snapshot,
      corruptAttachments: snapshot.corruptAttachments,
      failureCode: 'attachment-corrupt',
    }
  }

  const estimate = estimateStagingBytes(snapshot)
  const replay = bridgeReplayAction(journal, snapshot.sourceFingerprint)
  const base = {
    targetVersion: snapshot.targetVersion,
    sourceVersion: snapshot.sourceVersion,
    sourceFingerprint: snapshot.sourceFingerprint,
    attempts,
    snapshot,
    estimate,
    ...(snapshot.quarantinedAttachments ? { quarantinedAttachments: snapshot.quarantinedAttachments } : {}),
    ...(snapshot.healedAnomalies ? { healedAnomalies: snapshot.healedAnomalies } : {}),
  }

  if (replay.action === 'done') {
    releaseSnapshotCaches(deps, snapshot)
    return { ...base, action: 'noop', ok: true, reason: replay.reason, reasons: ['already-committed'] }
  }
  if (replay.action === 'stale') {
    releaseSnapshotCaches(deps, snapshot)
    return { ...base, action: 'refuse', ok: false, reason: replay.reason, reasons: ['source-changed'], failureCode: 'source-changed' }
  }

  let freeBytes: number
  try {
    freeBytes = await deps.disk.freeBytes()
  } catch (error) {
    releaseSnapshotCaches(deps, snapshot)
    throw error
  }
  if (freeBytes < estimate.requiredBytes) {
    releaseSnapshotCaches(deps, snapshot)
    return {
      ...base,
      action: 'refuse',
      ok: false,
      reason: `磁盘余量 ${freeBytes} 字节 < 需要 ${estimate.requiredBytes} 字节（含保留量 ${estimate.reserveBytes}）`,
      reasons: ['insufficient-space'],
      freeBytes,
      failureCode: 'insufficient-space',
    }
  }

  if (!retainForImmediateRun) {
    releaseSnapshotCaches(deps, snapshot)
  }
  return {
    ...base,
    action: replay.action === 'resume' ? 'resume' : 'migrate',
    ok: true,
    reason: replay.reason,
    reasons: [replay.action],
    freeBytes,
  }
}

/**
 * 执行（或重放）一次桥接迁移。
 *
 * 「已完成」时返回 `noop` 且一个字节都不写；「拒绝」时抛 `BridgeRefusedError`（旧数据原样留着）；
 * 真正开始之后的失败抛 `BridgeFailedError`（已记 journal，可重试）。
 */
export const runBridgeMigration = async (deps: BridgeDeps, options: RunBridgeOptions = {}): Promise<BridgeRunResult> => {
  const read = await readBridgeJournal(deps.journalStore)
  if (read.kind === 'corrupt') {
    releaseSnapshotCaches(deps, options.preflightSnapshot)
    throw new BridgeRefusedError('journal-corrupt', `journal 无法解析：${read.detail}（保留现场，不覆盖损坏文件）`)
  }
  let journal = read.kind === 'ok' ? read.journal : emptyBridgeJournal()

  const target = deps.target
  if (target === undefined) {
    releaseSnapshotCaches(deps, options.preflightSnapshot)
    // 见 `planBridgeMigration` 的同名检查：没有搬运端就不许开始（否则「成功」是假的）。
    throw new BridgeRefusedError('apply-failed', '主库搬运端（TargetApplier）未接线：拒绝开始一次搬不进主库的迁移')
  }

  const snapshot = options.preflightSnapshot ?? await exportLegacySnapshot(deps, { retainCanonicalTexts: true })
  if (snapshot.corruptAttachments.length > 0) {
    releaseSnapshotCaches(deps, snapshot)
    const first = snapshot.corruptAttachments[0]
    throw new BridgeRefusedError(
      'attachment-corrupt',
      `旧库有 ${snapshot.corruptAttachments.length} 个附件原件读不出来（首个 ${first?.fileId ?? ''}: ${first?.reason ?? ''}）：拒绝迁移`,
    )
  }

  const replay = bridgeReplayAction(journal, snapshot.sourceFingerprint)
  if (replay.action === 'done') {
    releaseSnapshotCaches(deps, snapshot)
    const last = lastBridgeAttempt(journal)
    const at = deps.clock.now()
    return {
      action: 'noop',
      ...(last === undefined ? {} : { attemptId: last.attemptId }),
      sourceVersion: snapshot.sourceVersion,
      targetVersion: snapshot.targetVersion,
      sourceFingerprint: snapshot.sourceFingerprint,
      staged: last?.staged ?? {},
      batches: 0,
      startedAt: last?.startedAt ?? at,
      endedAt: last?.endedAt ?? at,
    }
  }
  if (replay.action === 'stale') {
    releaseSnapshotCaches(deps, snapshot)
    throw new BridgeRefusedError('source-changed', replay.reason)
  }

  // 上次没写完结局的尝试：如实补记为 failed/interrupted，再开新尝试。
  // 不这么做的话，journal 里会同时存在两条 running，谁也说不清哪一条才是「上次」。
  const stale = interruptedBridgeAttempt(journal)
  if (stale !== undefined) {
    const at = deps.clock.now()
    journal = finishBridgeAttempt(journal, stale.attemptId, {
      outcome: 'failed',
      phase: 'failed',
      at,
      failure: { code: 'interrupted', message: '上一次尝试没有写完结局（进程被杀/掉电）', at },
    })
    await writeBridgeJournal(deps.journalStore, journal)
  }

  const startedAt = deps.clock.now()
  const begun = beginBridgeAttempt(journal, {
    attemptId: deps.ids.next(),
    sourceVersion: snapshot.sourceVersion,
    targetVersion: snapshot.targetVersion,
    at: startedAt,
    sourceFingerprint: snapshot.sourceFingerprint,
  })
  journal = begun.journal
  const entry = begun.entry
  await writeBridgeJournal(deps.journalStore, journal)

  let step: Step = 'staging'
  const advance = async (next: Step, phase: BridgePhase): Promise<void> => {
    step = next
    journal = advanceBridgeAttempt(journal, entry.attemptId, phase)
    await writeBridgeJournal(deps.journalStore, journal)
  }

  const exportSteps = Math.max(1, snapshot.stores.length)
  const estimatedStagingBatches = Math.max(
    1,
    snapshot.stores.reduce((sum, s) => sum + Math.ceil(s.records.length / STAGING_BATCH_ROWS), 0) +
      Math.ceil(snapshot.attachments.length / STAGING_BATCH_ROWS) +
      ((snapshot.binaries?.length ?? 0) > 0 ? Math.ceil((snapshot.binaries?.length ?? 0) / STAGING_BATCH_ROWS) : 0) +
      2,
  )
  const reconcileSteps = RECONCILE_CHECKS.length
  let stageBatchesObserved = 0
  const reportMigrating = (completedStageBatches: number, totalStageBatches: number, completedChecks: number): void => {
    if (options.onMigratingProgress === undefined) return
    const total = exportSteps + totalStageBatches + reconcileSteps
    const done = Math.min(total, exportSteps + completedStageBatches + completedChecks)
    try { options.onMigratingProgress(done, total) } catch { /* observer */ }
  }

  try {
    reportMigrating(0, estimatedStagingBatches, 0)
    await advance('staging', 'staging')
    const staged = await stageSnapshot(deps, snapshot, {
      verifySource: deps.source.hashOriginal !== undefined ? 'cached' : 'rehash',
      ...(deps.sealedOriginalsExternal === undefined ? {} : { sealedOriginalsExternal: deps.sealedOriginalsExternal }),
      ...(options.onMigratingProgress === undefined
        ? {}
        : {
            onBatchStaged: (completed, total) => {
              stageBatchesObserved = total
              reportMigrating(completed, total, 0)
            },
          }),
    })
    const finalStageBatches = Math.max(staged.batches, stageBatchesObserved, 1)
    await advance('verifying', 'verifying')
    const report = await reconcileStaged(
      deps,
      snapshot,
      options.onMigratingProgress === undefined
        ? {}
        : {
            onCheckCompleted: (completedChecks) => {
              reportMigrating(finalStageBatches, finalStageBatches, completedChecks)
            },
          },
    )
    if (!report.ok) {
      throw new Error(reconcileFailureMessage(report))
    }
    await advance('committing', 'committing')
    const at = await commitStaging(deps, {
      fromVersion: snapshot.sourceVersion,
      toVersion: snapshot.targetVersion,
      sourceFingerprint: snapshot.sourceFingerprint,
    })
    /**
     * W17-Lane1：把 staging 行**搬进主库**（一个事务）。
     *
     * 顺序不可调换：`committed_at` 见证人已写（上一行）→ 搬数据 → 才允许记 succeeded。
     *  · 搬之前就记 succeeded：进程被杀就留下「说成功、主库空」的记录；
     *  · 搬数据失败就当成成功：用户的会话进不了主界面，比不做更糟。
     * 幂等由两件事共同保证：搬运端只做按主键 upsert；`committed_at` 与 journal 的
     * succeeded 一起把「已经搬完」挡在重放之前（重放也不会产生重复行）。
     */
    releaseSnapshotCaches(deps, snapshot)
    if (options.releasePreflightRecordsBeforeTarget === true) {
      for (const store of snapshot.stores) {
        ;(store as { records: readonly unknown[] }).records = []
      }
    }
    if (options.onBeforeTargetApply !== undefined) {
      await options.onBeforeTargetApply()
    }
    await advance('applying', 'committing')
    const applied = await target({
      staging: deps.staging,
      checksum: deps.checksum,
      now: () => deps.clock.now(),
    })
    journal = finishBridgeAttempt(journal, entry.attemptId, {
      outcome: 'succeeded',
      phase: 'committed',
      at,
      staged: staged.staged,
    })
    await writeBridgeJournal(deps.journalStore, journal)
    return {
      action: replay.action === 'resume' ? 'resumed' : 'migrated',
      attemptId: entry.attemptId,
      sourceVersion: snapshot.sourceVersion,
      targetVersion: snapshot.targetVersion,
      sourceFingerprint: snapshot.sourceFingerprint,
      staged: staged.staged,
      batches: staged.batches,
      reconcile: report,
      applied,
      ...(snapshot.quarantinedAttachments ? { quarantinedAttachments: snapshot.quarantinedAttachments } : {}),
      ...(snapshot.healedAnomalies ? { healedAnomalies: snapshot.healedAnomalies } : {}),
      startedAt,
      endedAt: at,
    }
  } catch (error) {
    releaseSnapshotCaches(deps, snapshot)
    const code = error instanceof BridgeRefusedError ? error.code : failureCodeFor(step)
    const failure: BridgeFailure = { code, message: messageOf(error), at: deps.clock.now() }
    try {
      journal = finishBridgeAttempt(journal, entry.attemptId, {
        outcome: 'failed',
        phase: 'failed',
        at: failure.at,
        failure,
      })
      await writeBridgeJournal(deps.journalStore, journal)
    } catch (journalError) {
      // journal 补记也失败：照样抛，绝不出现「补记失败 → 当成功」。
      throw new BridgeFailedError(
        code,
        entry.attemptId,
        `${failure.message}（journal 补记也失败：${messageOf(journalError)}）`,
      )
    }
    throw new BridgeFailedError(code, entry.attemptId, failure.message)
  }
}

/**
 * 复核（只读）：迁移后自检与事故取证都用它。
 *
 * 三件事同时成立才算 ok：全量对账通过、journal 最后一次尝试已完成、staging 有 `committed_at`。
 * 少任何一项都返回 ok:false —— 复核的价值全在「不自欺」，所以这里不抛错而是给结论，
 * 让人能看到到底是哪一项没过。
 */
export const verifyBridgeMigration = async (deps: BridgeDeps): Promise<BridgeVerifyResult> => {
  const snapshot = await exportLegacySnapshot(deps)
  const report = await reconcileStaged(deps, snapshot)
  const read = await readBridgeJournal(deps.journalStore)
  const journal = read.kind === 'ok' ? read.journal : emptyBridgeJournal()
  const status = bridgeCompletionStatus(journal)
  const committedAt = await deps.staging.readMeta(STAGING_META_KEYS.committedAt)
  const journalOk = read.kind === 'ok' && status.migrated
  return {
    ok: report.ok && journalOk && committedAt !== undefined,
    checks: report.checks,
    journal: status,
    sourceVersion: snapshot.sourceVersion,
    sourceFingerprint: snapshot.sourceFingerprint,
    ...(committedAt === undefined ? {} : { committedAt }),
  }
}
