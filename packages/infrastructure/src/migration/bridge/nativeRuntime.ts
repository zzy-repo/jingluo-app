/**
 * C 线：把桥接迁移引擎装到**原生宿主**上（不碰 `IDBFactory`，不碰 `localStorage`）。
 *
 * ## 与 Web 版（`runtime.ts`）的关系
 *
 * `createBridgeRuntime` 是 Web 的装配：它自己开 `IDBFactory`、自己按 `chat-demo:*` 从
 * `localStorage` 读设置。原生宿主两样都没有（`IDBFactory` 在 Capacitor WebView 里，
 * 原生侧拿不到；`localStorage` 更不存在），所以那套装配在原生上根本跑不起来 ——
 * 这里换个装法，引擎本身（`pipeline.ts`）一行不改：
 *
 *  · 源：调用方注入一个**只读** `LegacySourcePort`。原生侧的现实来源是
 *    A 线的提取器（隐藏 WebView 导出的 `LegacyExport` → `legacySourceFromExport`）或
 *    一个离线的 `chat-demo` 数据库文件，两者都只是「按 store 读行 + 读原件字节」，
 *    端口一样，装配就不用再分叉。
 *  · 设置：注入 `LegacySettingsPort`（同样来自提取结果的 `settings` 快照），
 *    再由 `settingsMapping.ts` 决定落到原生哪一处 —— **不假设 localStorage 还在**。
 *  · staging：直接注入现成的 `StagingPort`（原生就是主库连接上的那几张 staging 表）。
 *
 * ## 与 Web 版**行为**上的三处加强（都是原生必须的）
 *
 *  1. **合并**：目标库可能已经有用户在用 2.0.3 期间产生的会话。搬运前先按
 *     `merge.ts` 的规则判一遍（同 id 同内容复用、同 id 不同内容落确定性副本、墓碑不复活），
 *     详见 `mergedApply.ts`。
 *  2. **读回校验**：搬完必须按仓储**读路径**把会话读回来逐项核对（`readBack.ts`），
 *     不通过就抛错 —— 于是 journal 停在失败，调用方**没有机会**写「迁移完成」。
 *  3. **中断恢复 + 互斥**：入口内部串行化（`lock.ts`），并且处理
 *     「主库已提交、完成标记还没写就退出」：下一次启动**先探主库记录**，确认每条会话都在
 *     且内容一致，才补写完成标记，**绝不盲目再导一遍**（再导一遍会按 upsert 覆盖掉
 *     崩溃与重启之间用户新写的改动）。
 *
 * ## 结局仍是四态
 *
 * 与 `migrateLegacyIdbToMain` 同名同义：`migrated` / `already-migrated` / `refused` / `failed`。
 * 另外多带 `merge` / `readBack` / `settings` 三份报告，便于救援页说清「哪些没迁、为什么」。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { webCryptoSha256 } from '../canonical.js'
import { BridgeRefusedError, messageOf } from './errors.js'
import {
  beginBridgeAttempt,
  bridgeCompletionStatus,
  emptyBridgeJournal,
  finishBridgeAttempt,
  interruptedBridgeAttempt,
  lastBridgeAttempt,
  readBridgeJournal,
  writeBridgeJournal,
} from './journal.js'
import { createSerialMigrationLock, runExclusive, type MigrationLockPort } from './lock.js'
import { STAGED_TARGET_WITNESS, type StagedTargetBinaryWitness } from './targetApply.js'
import { applyMergedStagedToTarget, inspectAppliedTarget, type MergeReport, type MergedApplyDeps } from './mergedApply.js'
import type { MergeChecksum } from './merge.js'
import type { TargetMergeProbePort, TargetReadBackPort } from './nativePorts.js'
import { planBridgeMigration, runBridgeMigration, type BridgePlan, type BridgeRunResult } from './pipeline.js'
import type { BridgeDeps, DiskSpacePort, JournalTextStore, LegacySettingsPort, LegacySourcePort, StagingPort, TargetApplier } from './ports.js'
import { BridgeReadBackError, verifyTargetReadBack, type ReadBackReport } from './readBack.js'
import { createFileObjectIdentityResolver } from './verificationReuse.js'
import { applyLegacySettingsMapping, type NativeSettingsWritePort, type SettingsApplyReport } from './settingsMapping.js'
import { STAGING_META_KEYS, type BridgeFailureCode, type CorruptAttachment, type HealedMigrationAnomaly, type TargetApplyResult } from './types.js'

export type NativeBridgeRuntimeOptions = {
  /** 主库连接（staging 表与主库共用它）。 */
  readonly driver: SqliteDriverPort
  /** 旧数据只读源。**不许**在这里面自己开 `IDBFactory`：那是装配层的事（见文件头）。 */
  readonly source: LegacySourcePort
  /** 旧设置快照。 */
  readonly settings: LegacySettingsPort
  /** staging（原生 = 主库连接上的那几张 staging 表）。 */
  readonly staging: StagingPort
  /** journal 文本存储。 */
  readonly journalStore: JournalTextStore
  /** 合并判定要问的目标库现状（读路径）。 */
  readonly probe: TargetMergeProbePort
  /** 读回校验用（读路径）。 */
  readonly readBack: TargetReadBackPort
  /** 磁盘余量。不给 = 查不出来，按 `insufficient-space` 拒绝（不赌不会满）。 */
  readonly disk?: DiskSpacePort
  /** 旧设置写到原生落点用的端口（不给 = 设置如实报告为未迁）。 */
  readonly settingsTarget?: NativeSettingsWritePort
  /** Display-only stage events; observer failures cannot affect migration. */
  readonly onTargetPhase?: (phase: 'applying' | 'readback') => void
  /** 准备迁移/写入/读回阶段的细粒度进度通知（抛错不影响迁移）。 */
  readonly onTargetProgress?: (progress: {
    readonly phase: 'migrating' | 'applying' | 'readback'
    readonly processedItems: number
    readonly totalItems: number
    readonly unit?: 'sessions' | 'originals'
  }) => void
  /** 是否隔离损坏附件（默认 false；移动端生产入口默认开启）。 */
  readonly quarantineCorruptAttachments?: boolean
  /** 是否在导出期对历史脏树与异构 branchOf 执行确定性自愈（默认 false；移动端生产入口默认开启）。 */
  readonly sanitizeHistoricalRecords?: boolean
  readonly onBeforeTargetApply?: () => Promise<void> | void
  readonly objects?: MergedApplyDeps['objects']
  readonly stagedObjects?: NonNullable<MergedApplyDeps['stagedObjects']>
  /** 互斥端口。缺省 = 进程内串行队列（启动 / 重试 / 后台共用同一入口时必须共用一个实例）。 */
  readonly lock?: MigrationLockPort
  /** 账号作用域（墓碑按 scope 读）。不给 = 不读墓碑，并在报告里标注。 */
  readonly scopeId?: string
  readonly checksum?: MergeChecksum
  readonly now?: () => number
  readonly nextId?: () => string
}

export type NativeMigrationOutcome =
  | {
      readonly status: 'migrated'
      readonly applied: TargetApplyResult
      readonly merge: MergeReport
      readonly readBack: ReadBackReport
      readonly settings?: SettingsApplyReport
      readonly attemptId?: string
      readonly quarantinedAttachments?: readonly CorruptAttachment[]
      readonly healedAnomalies?: readonly HealedMigrationAnomaly[]
    }
  | {
      readonly status: 'already-migrated'
      /** true = 这次是靠「主库已提交但完成标记没写」的补救路径判定的（不是走 journal）。 */
      readonly recovered: boolean
      /** true = 本轮补写了 journal 的完成记录。 */
      readonly journalRepaired: boolean
      readonly merge?: MergeReport
      readonly settings?: SettingsApplyReport
    }
  | { readonly status: 'refused'; readonly code: BridgeFailureCode; readonly message: string }
  | { readonly status: 'failed'; readonly code: BridgeFailureCode; readonly message: string }

export type NativeBridgeRuntime = {
  readonly deps: BridgeDeps
  /** 只读预检。 */
  readonly plan: () => Promise<BridgePlan>
  /** 直接跑引擎（不含恢复/设置；正常调用方走 `migrate`）。 */
  readonly run: () => Promise<BridgeRunResult>
  /** **唯一入口**：恢复判定 → 预检 → 迁移 → 合并 → 读回校验 → 设置映射，全过程串行。 */
  readonly migrate: () => Promise<NativeMigrationOutcome>
}

const fallbackIds = (): { next(): string } => {
  let counter = 0
  return {
    next: () => {
      counter += 1
      return `native-bridge-${Date.now().toString(36)}-${counter}`
    },
  }
}

/** 查不出磁盘余量 → 拒绝（不知道余量就开始写，等于赌不会满）。 */
const unknownDiskSpace = (): DiskSpacePort => ({
  freeBytes: async () => {
    throw new Error('磁盘余量不可用：拒绝在「不知道还剩多少空间」的情况下开始迁移')
  },
})

const messageOfError = messageOf
const codeOfError = (error: unknown): BridgeFailureCode => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? (code as BridgeFailureCode) : 'unknown'
}

/**
 * 进程内的**默认**互斥锁：整个进程共用一把。
 *
 * 为什么不是「每个 runtime 实例一把」：启动流程、救援页的重试按钮、后台补迁是三次
 * `createNativeBridgeRuntime`（或三次装配），各拿一把锁等于没有锁 —— 两条任务同时判重、
 * 同时写主库，后写的那条按主键 upsert 覆盖先写的那条。跨进程（多进程宿主）由壳注入
 * 基于文件的 `MigrationLockPort`，这里只管住进程内。
 */
const PROCESS_WIDE_LOCK = createSerialMigrationLock()

/**
 * 组装原生宿主上的桥接迁移。
 *
 * `target`（staging → 主库）在这里闭成「合并 + 搬运 + 读回校验」三合一的一条链：
 * 引擎只看见一个函数，于是「引擎在哪种宿主上跑」「合并规则」「读回口径」三件事互不污染，
 * 而 `pipeline.ts` 的 `apply-failed` 语义正好覆盖「合并/读回不通过」——它们都属于
 * 「staging 已提交、没搬成 / 搬得不对」，重跑是安全的（判重让重跑幂等）。
 */
export const createNativeBridgeRuntime = async (options: NativeBridgeRuntimeOptions): Promise<NativeBridgeRuntime> => {
  const now = options.now ?? (() => Date.now())
  const checksum: MergeChecksum = options.checksum ?? { sha256: webCryptoSha256 }
  const lock = options.lock ?? PROCESS_WIDE_LOCK
  const mergedDeps: MergedApplyDeps = {
    streamSessions: true,
    driver: options.driver,
    staging: options.staging,
    checksum,
    now,
    probe: options.probe,
    ...(options.objects === undefined ? {} : { objects: options.objects }),
    ...(options.stagedObjects ? { stagedObjects: options.stagedObjects } : {}),
    ...(options.scopeId === undefined ? {} : { scopeId: options.scopeId }),
  }

  /**
   * 读回校验的**物理身份解析器**（一次 `WHERE attachment_id IN (…)`）。
   *
   * 它只回答「这个 id 的字节从哪儿取」，**不回答「一致不一致」** —— 复用省掉的是「同一个对象
   * 被重复真算 sha256」，判等仍然逐条做（见 `verificationReuse.ts` 文件头）。宿主查询失败或
   * 老 schema 没这些列时解析器自己返回空映射 ⇒ 退回逐条真校验，强度不变、只是没提速。
   */
  const physicalObjectOf = createFileObjectIdentityResolver(options.driver)

  const verifyStagedBinaries = async (fingerprint: string): Promise<boolean> => {
    const raw = await options.staging.readMeta(STAGED_TARGET_WITNESS)
    if (raw === undefined) return false
    const witness = JSON.parse(raw) as { fingerprint?: string; binaries?: StagedTargetBinaryWitness[] }
    if (witness.fingerprint !== fingerprint || !Array.isArray(witness.binaries)) throw new Error('Staged target witness mismatch')
    for (const [kind, key, detail, digest] of witness.binaries) {
      if (kind !== 'asset' && kind !== 'vector') throw new Error('Invalid staged binary witness')
      const sql = kind === 'asset' ? 'SELECT bytes FROM app_assets WHERE key = ? AND mime_type = ?'
        : 'SELECT vector AS bytes FROM session_memory WHERE session_id = ? AND memory_key = ?'
      const row = await (await options.driver.prepare(sql)).get([key, detail])
      if (!(row?.bytes instanceof Uint8Array) || await checksum.sha256(row.bytes) !== digest) {
        throw new Error('Staged target binary readback mismatch')
      }
    }
    return true
  }

  let lastMerge: MergeReport | undefined
  let lastReadBack: ReadBackReport | undefined

  const reportTargetPhase = (phase: Parameters<NonNullable<NativeBridgeRuntimeOptions['onTargetPhase']>>[0]): void => {
    try { options.onTargetPhase?.(phase) } catch { /* Display feedback must not interrupt migration. */ }
  }
  const reportTargetProgress = (
    phase: 'migrating' | 'applying' | 'readback',
    processedItems: number,
    totalItems: number,
    unit?: 'sessions' | 'originals',
  ): void => {
    try {
      options.onTargetProgress?.({
        phase,
        processedItems,
        totalItems,
        ...(unit === undefined ? {} : { unit }),
      })
    } catch { /* Display feedback must not interrupt migration. */ }
  }

  const target: TargetApplier = async (input) => {
    reportTargetPhase('applying')
    const stagedWitnessFingerprint = options.stagedObjects ? await input.staging.readMeta(STAGING_META_KEYS.sourceFingerprint) : undefined
    if (options.stagedObjects && !stagedWitnessFingerprint) throw new Error('Missing staged source fingerprint')
    const merged = await applyMergedStagedToTarget({
      ...mergedDeps,
      staging: input.staging,
      now: input.now,
      ...(stagedWitnessFingerprint ? { stagedWitnessFingerprint } : {}),
      ...(options.onTargetProgress === undefined
        ? {}
        : { onSessionApplied: (processed, total) => reportTargetProgress('applying', processed, total) }),
    })
    reportTargetPhase('readback')
    if (stagedWitnessFingerprint && !await verifyStagedBinaries(stagedWitnessFingerprint)) throw new Error('Missing staged target witness')
    // 作用域被擦除是「不许迁」而不是「迁了一半」：正常情况下入口已经拦过，
    // 这里是最后一道，宁可让这一轮失败也不把数据写回一个被注销的账号。
    if (merged.merge.scopeErased) {
      throw new BridgeRefusedError('unknown', '账号作用域已被整体擦除（scope 墓碑在案）：拒绝把旧数据写回')
    }
    const readBack = await verifyTargetReadBack({
      reuse: {
        physicalObjectOf,
        ...(options.onTargetProgress === undefined
          ? {}
          : {
              onSessionProgress: (processed, total) => reportTargetProgress('readback', processed, total),
              onOriginalProgress: (processed, total) => reportTargetProgress('readback', processed, total, 'originals'),
            }),
      },
      readBack: options.readBack,
      checksum: input.checksum,
      expected: {
        sessions: merged.expectedSessions,
        ...(merged.iterateExpectedSessions === undefined
          ? {}
          : {
              iterateSessions: merged.iterateExpectedSessions,
              summaryIds: merged.expectedSummaryIds,
            }),
        originals: merged.originals.map((original) => ({
          id: original.id,
          sha256: original.sha256,
          ...(original.bytes === null ? {} : { bytes: original.bytes }),
        })),
      },
    })
    lastMerge = merged.merge
    lastReadBack = readBack
    if (!readBack.ok) {
      // 不写完成标记的唯一办法就是在这里抛：pipeline 会把它记成 apply-failed 并回滚这一轮。
      throw new BridgeReadBackError(readBack.checks)
    }
    return merged.applied
  }

  const deps: BridgeDeps = {
    clock: { now },
    ids: { next: options.nextId ?? (globalThis.crypto?.randomUUID?.bind(globalThis.crypto) ?? fallbackIds().next) },
    checksum,
    source: options.source,
    ...(options.stagedObjects !== undefined && options.source.hashOriginal
      ? { hashStagedOriginal: (id: string) => options.source.hashOriginal?.(id) ?? Promise.resolve(undefined) }
      : {}),
    sealedOriginalsExternal: options.stagedObjects !== undefined,
    settings: options.settings,
    staging: options.staging,
    disk: options.disk ?? unknownDiskSpace(),
    journalStore: options.journalStore,
    ...(options.quarantineCorruptAttachments === undefined ? {} : { quarantineCorruptAttachments: options.quarantineCorruptAttachments }),
    ...(options.sanitizeHistoricalRecords === undefined ? {} : { sanitizeHistoricalRecords: options.sanitizeHistoricalRecords }),
    target,
  }

  /** 旧设置映射。**不因它失败而否定数据迁移**：设置不是用户内容，如实报告即可。 */
  const mapSettings = async (): Promise<SettingsApplyReport | undefined> => {
    let rows: readonly { readonly key: string; readonly explicit?: boolean; readonly value?: string | null; readonly semantics?: string }[]
    try {
      rows = (await options.staging.readAll('settings')) as unknown as typeof rows
    } catch (error) {
      return {
        written: [],
        pendingConsumer: [],
        applied: [],
        deferredToSecret: [],
        unmappable: [],
        dirty: [],
        portMissing: [],
        failed: `读 staging 设置失败：${messageOfError(error)}`,
      }
    }
    try {
      return await applyLegacySettingsMapping({
        rows: rows.map((row) => ({
          key: row.key,
          ...(row.explicit === undefined ? {} : { explicit: row.explicit }),
          ...(row.value === undefined ? {} : { value: row.value }),
          ...(row.semantics === undefined ? {} : { semantics: row.semantics }),
        })),
        ...(options.settingsTarget === undefined ? {} : { port: options.settingsTarget }),
      })
    } catch (error) {
      return {
        written: [],
        pendingConsumer: [],
        applied: [],
        deferredToSecret: [],
        unmappable: [],
        dirty: [],
        portMissing: [],
        failed: `写原生设置失败：${messageOfError(error)}`,
      }
    }
  }

  /**
   * 补完成标记：**只在「主库确实已经提交」之后调用**。
   *
   * 为什么不直接写一条 succeeded：journal 里那条 `running` 记录是「上次走到哪」的唯一证据，
   * 就地把它结束成 `succeeded` + `committed` 才是「补救」；另起一条新尝试会让
   * `seq`/`attempts` 多算一次，重放判定会以为多迁了一轮。
   */
  const sealJournal = async (fallback: {
    readonly sourceVersion?: number
    readonly targetVersion?: number
    readonly sourceFingerprint?: string
  }): Promise<boolean> => {
    const read = await readBridgeJournal(options.journalStore)
    if (read.kind === 'corrupt') {
      // 读不懂就是损坏：不猜、不覆盖，交给上层（journal 已坏的情况下还去写它只会丢掉旁证）。
      return false
    }
    const journal = read.kind === 'ok' ? read.journal : emptyBridgeJournal()
    if (bridgeCompletionStatus(journal).migrated) {
      return false
    }
    const at = now()
    const interrupted = interruptedBridgeAttempt(journal)
    if (interrupted !== undefined) {
      await writeBridgeJournal(
        options.journalStore,
        finishBridgeAttempt(journal, interrupted.attemptId, { outcome: 'succeeded', phase: 'committed', at }),
      )
      return true
    }
    const last = lastBridgeAttempt(journal)
    const sourceVersion = last?.sourceVersion ?? fallback.sourceVersion
    const targetVersion = last?.targetVersion ?? fallback.targetVersion
    const sourceFingerprint = last?.sourceFingerprint ?? fallback.sourceFingerprint
    if (sourceVersion === undefined || targetVersion === undefined || sourceFingerprint === undefined) {
      // 缺字段就不编：编一个指纹会让下一轮的 `stale` 判定（源变了拒绝重迁）彻底失效。
      return false
    }
    const begun = beginBridgeAttempt(journal, { attemptId: deps.ids.next(), sourceVersion, targetVersion, at, sourceFingerprint })
    await writeBridgeJournal(
      options.journalStore,
      finishBridgeAttempt(begun.journal, begun.entry.attemptId, { outcome: 'succeeded', phase: 'committed', at }),
    )
    return true
  }

  const migrate = async (): Promise<NativeMigrationOutcome> =>
    runExclusive(lock, async () => {
      lastMerge = undefined
      lastReadBack = undefined

      // ① 账号作用域被整体擦除：一个字都不能写回。
      if (options.scopeId !== undefined && options.probe.scopeErased !== undefined) {
        if (await options.probe.scopeErased(options.scopeId)) {
          return {
            status: 'refused',
            code: 'unknown',
            message: '账号作用域已被整体擦除（scope 墓碑在案）：拒绝把旧数据写回一个已注销的账号',
          } as const
        }
      }

      // ② 中断恢复：staging 已提交（有见证人），但 journal 还没写完成记录。
      let committedAt: string | undefined
      try {
        committedAt = await options.staging.readMeta(STAGING_META_KEYS.committedAt)
      } catch (error) {
        return { status: 'failed', code: 'staging-failed', message: `读 staging 见证人失败：${messageOfError(error)}` } as const
      }
      let journalSaysMigrated = false
      if (committedAt !== undefined) {
        const journalRead = await readBridgeJournal(options.journalStore)
        journalSaysMigrated = journalRead.kind === 'ok' && bridgeCompletionStatus(journalRead.journal).migrated
      }
      if (committedAt !== undefined && !journalSaysMigrated) {
        reportTargetPhase('readback')
        let inspected
        let hasStagedWitness = false
        try {
          const fingerprint = await options.staging.readMeta(STAGING_META_KEYS.sourceFingerprint)
          hasStagedWitness = Boolean(options.stagedObjects && fingerprint && await verifyStagedBinaries(fingerprint))
          if (!options.stagedObjects || hasStagedWitness) {
            inspected = await inspectAppliedTarget(mergedDeps)
          }
        } catch (error) {
          return {
            status: 'failed',
            code: 'apply-failed',
            message: `探主库记录失败：${messageOfError(error)}`,
          } as const
        }
        // 探到「记录都在」还不够：**必须重新读回一次**（消息正文、顺序、分支、附件引用、原件摘要）。
        // 只探摘要会漏掉两类真事故：跨对象引用被改坏（摘要口径不比引用）、原件字节被换掉。
        let recoveredReport: Awaited<ReturnType<typeof verifyTargetReadBack>> | undefined
        if (hasStagedWitness && !inspected?.complete) {
          return { status: 'failed', code: 'apply-failed', message: 'Staged target commit exists but recovery verification is incomplete' } as const
        }
        if (inspected?.complete) {
          recoveredReport = await verifyTargetReadBack({
            reuse: {
              physicalObjectOf,
              ...(options.onTargetProgress === undefined
                ? {}
                : {
                    onSessionProgress: (processed, total) => reportTargetProgress('readback', processed, total),
                    onOriginalProgress: (processed, total) => reportTargetProgress('readback', processed, total, 'originals'),
                  }),
            },
            readBack: options.readBack,
            checksum,
            expected: inspected.expected,
          })
        }
        if (hasStagedWitness && !recoveredReport?.ok) {
          return { status: 'failed', code: 'apply-failed', message: 'Staged target commit exists but readback failed' } as const
        }
        if (inspected?.complete && recoveredReport !== undefined && recoveredReport.ok) {
          // **先探主库、再读回校验、最后补标记**：不盲目重导（重导会按 upsert 覆盖用户这期间的改动）。
          const journalRepaired = await sealJournal({})
          const settings = await mapSettings()
          return {
            status: 'already-migrated',
            recovered: true,
            journalRepaired,
            merge: inspected.merge,
            ...(settings === undefined ? {} : { settings }),
          } as const
        }
      }

      // ③ 正常预检（保留快照与一次性缓存供同一把锁内紧随其后的 ④ 直接复用，消除双倍全库导出与重哈希）。
      let plan: BridgePlan
      try {
        plan = await planBridgeMigration(deps, {
          retainForImmediateRun: true,
          ...(options.onTargetProgress === undefined
            ? {}
            : {
                // 导出阶段预留后续 staging + 8 项对账的步数下界（至少 10 步），保证进度条在 60%→66% 单调推进不倒退。
                onStoreExported: (done, totalStores) => reportTargetProgress('migrating', done, totalStores + 10),
              }),
        })
      } catch (error) {
        return { status: 'refused', code: codeOfError(error), message: messageOfError(error) } as const
      }
      if (plan.action === 'refuse') {
        return { status: 'refused', code: plan.failureCode ?? 'unknown', message: plan.reason } as const
      }
      if (plan.action === 'noop') {
        const settings = await mapSettings()
        return {
          status: 'already-migrated',
          recovered: false,
          journalRepaired: false,
          ...(settings === undefined ? {} : { settings }),
        } as const
      }

      // ④ 跑一遍：复用预检快照 → staging → 对账 → 提交 → (合并 + 搬运 + 读回校验)。
      try {
        const preflightSnapshot = plan.snapshot
        plan = { ...plan, snapshot: undefined }
        const result = await runBridgeMigration(deps, {
          ...(preflightSnapshot === undefined ? {} : { preflightSnapshot }),
          releasePreflightRecordsBeforeTarget: true,
          ...(options.onBeforeTargetApply === undefined ? {} : { onBeforeTargetApply: options.onBeforeTargetApply }),
          ...(options.onTargetProgress === undefined
            ? {}
            : { onMigratingProgress: (done, total) => reportTargetProgress('migrating', done, total) }),
        })
        if (result.action === 'noop') {
          const settings = await mapSettings()
          return {
            status: 'already-migrated',
            recovered: false,
            journalRepaired: false,
            ...(settings === undefined ? {} : { settings }),
          } as const
        }
        const settings = await mapSettings()
        const merge = lastMerge
        const readBack = lastReadBack
        if (merge === undefined || readBack === undefined) {
          // 走到这里说明 target 没被调用（引擎行为变了）：不能声称迁移完成。
          return {
            status: 'failed',
            code: 'apply-failed',
            message: '迁移流程没有执行到「合并 + 读回校验」：拒绝声称完成',
          } as const
        }
        return {
          status: 'migrated',
          applied: result.applied ?? {
            sessions: 0,
            messages: 0,
            blocks: 0,
            messageAttachments: 0,
            attachmentMeta: 0,
            fileObjects: 0,
            attachmentTexts: 0,
            memoryRows: 0,
            appAssets: 0,
            settingsDeferred: 0,
          },
          merge,
          readBack,
          ...(settings === undefined ? {} : { settings }),
          ...(result.attemptId === undefined ? {} : { attemptId: result.attemptId }),
          ...(result.quarantinedAttachments ? { quarantinedAttachments: result.quarantinedAttachments } : {}),
          ...(result.healedAnomalies ? { healedAnomalies: result.healedAnomalies } : {}),
        } as const
      } catch (error) {
        return { status: 'failed', code: codeOfError(error), message: messageOfError(error) } as const
      }
    })

  return {
    deps,
    plan: async () => planBridgeMigration(deps),
    run: async () => runBridgeMigration(deps),
    migrate,
  }
}

/**
 * 原生宿主的**唯一迁移入口**（启动 / 重试 / 后台补迁都走它）。
 *
 * 为什么把恢复、互斥、合并、读回、设置全收在这一个函数里：
 * 这三条调用路径如果各写一遍，就会出现「启动路径有恢复、重试路径没有」这种分叉，
 * 而分叉的后果是同一个库被两种口径写过 —— 排查时几乎不可能复现。
 */
export const migrateLegacySourceToMain = async (runtime: NativeBridgeRuntime): Promise<NativeMigrationOutcome> =>
  runtime.migrate()
