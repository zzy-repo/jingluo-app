/**
 * D 线：把桥接引擎需要的**全部真库端口**一次装配好（宿主只需要一条 `SqliteDriverPort`）。
 *
 * ## 这个文件解决的是「接线」而不是「逻辑」
 *
 * `nativeRuntime.ts` 的 `createNativeBridgeRuntime(options)` 要 9 个端口；之前原生宿主必须自己
 * 一个个拼：staging 得自己 `createSqliteStaging`、journal 得自己挑个文本存储、probe / readBack
 * 两份**根本没有真实现**（只有用例里的手写替身）、磁盘余量只有一个「永远抛」的兜底。于是
 * 「把桥接接进启动流程」这件事在原生侧只做了一半 —— 报告能跑，主界面照样空。
 *
 * 本文件把它们收成一个入口，并且**建表也在这里做**（`ensureStagingSchema` /
 * `ensureBridgeJournalSchema` / `applyTombstoneSchema` / `ensureBridgeLockSchema`：
 * 四组 DDL 都带 `IF NOT EXISTS`，可重复执行，且不进业务事务）。
 *
 * ## 建齐之后，宿主只需要关心两件真事实
 *
 *  1. **哪条连接**（`driver`）：staging、journal、读路径、墓碑、租约全落在这一条连接 / 这一个库文件上，
 *     于是「进程被杀」时它们一起留在同一份落盘状态里，不会出现两本账。
 *  2. **磁盘余量从哪来**（`freeBytes`）：SQLite 读不到文件系统剩余空间（见 `sqliteDiskSpace.ts`），
 *     所以必须由宿主注入。没注入 = `insufficient-space` 拒绝开始（失败关闭），**不会**「先跑再说」。
 *
 * ## 为什么读路径仓储只建一份
 *
 * `probe`（合并判定）与 `readBack`（读回校验）必须用**同一个**仓储实例：两份实例会在
 * `objects`（内容寻址仓绑定）与 `now`/`hasher` 上悄悄分叉，症状是「判定说字节一样、读回说不一样」。
 * 所以这里建一次 `repository`，同时喂给两个端口。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import type { ContentStoreBinding } from '../../storage/sqlite/repository.js'
import { applyTombstoneSchema } from '../../storage/tombstone/schema.js'
import type { MergeChecksum } from './merge.js'
import type { NativeSettingsWritePort } from './settingsMapping.js'
import {
  createSqliteBridgeJournalStore,
  ensureBridgeJournalSchema,
} from './sqliteJournalStore.js'
import { createSqliteDiskSpacePort, type FreeSpaceProbe } from './sqliteDiskSpace.js'
import { createSqliteMigrationLock, ensureBridgeLockSchema } from './sqliteMigrationLock.js'
import { createSqliteStaging, ensureStagingSchema } from './sqliteStaging.js'
import {
  createSqliteTargetProbePort,
  createSqliteTargetReadBackPort,
  sqliteReadRepositoryOf,
  type SqliteFileDigestSource,
  type SqliteReadRepository,
} from './sqliteTargetPorts.js'
import type { MigrationLockPort } from './lock.js'
import { createNativeBridgeRuntime, type NativeBridgeRuntime } from './nativeRuntime.js'
import type { TargetMergeProbePort, TargetReadBackPort } from './nativePorts.js'
import type { DiskSpacePort, JournalTextStore, LegacySettingsPort, LegacySourcePort, StagingPort } from './ports.js'

export type SqliteBridgeHostPortsOptions = {
  /** 主库连接（staging / journal / 读路径 / 墓碑 / 租约共用它）。 */
  readonly driver: SqliteDriverPort
  readonly now?: () => number
  /** 内容寻址原件仓绑定（与 `features.attachments` 同一份；不给 = 兼容窗口老路径）。 */
  readonly objects?: ContentStoreBinding
  /** 仓储算摘要用；不给 = 仓储默认（WebCrypto / 纯 TS SHA-256）。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  /** 合并判定算内容摘要用；不给 = `webCryptoSha256`（与 `nativeRuntime` 同一个默认）。 */
  readonly checksum?: MergeChecksum
  /** 原件摘要口径（默认 `'bytes'`：现算）。 */
  readonly fileDigest?: SqliteFileDigestSource
  /** 是否提供墓碑读端（默认 `true`，并由本函数建表）。 */
  readonly tombstones?: boolean
  /** 宿主磁盘余量读数（原生 `readAvailableDiskSpaceBytes`）。不给 = 查不出 ⇒ 拒绝开始。 */
  readonly freeBytes?: FreeSpaceProbe
  /** 是否把库内可复用页计入可用空间（默认 `true`）。 */
  readonly includeReusablePages?: boolean
  /** 是否建表（默认 `true`；调用方自己建过时传 `false`）。 */
  readonly ensureSchema?: boolean
}

export type SqliteBridgeHostPorts = {
  readonly staging: StagingPort
  readonly journalStore: JournalTextStore
  readonly probe: TargetMergeProbePort
  readonly readBack: TargetReadBackPort
  readonly disk: DiskSpacePort
  /** 合并判定与读回校验共用的那一份读路径仓储（排障时也能直接拿来 `loadSession`）。 */
  readonly repository: SqliteReadRepository
}

/**
 * 建齐四组表 + 装配五个端口。
 *
 * 建表顺序无依赖（四组表互不引用），但**全部在业务写入之前**：staging 的 `committed_at`
 * 见证人必须与 staging 行同库同事务域（见 `sqliteStaging.ts` 文件头）。
 */
export const createSqliteBridgeHostPorts = async (
  options: SqliteBridgeHostPortsOptions,
): Promise<SqliteBridgeHostPorts> => {
  const driver = options.driver
  const tombstones = options.tombstones !== false

  if (options.ensureSchema !== false) {
    await ensureStagingSchema(driver)
    await ensureBridgeJournalSchema(driver)
    await ensureBridgeLockSchema(driver)
    if (tombstones) {
      await applyTombstoneSchema(driver)
    }
  }

  const repositoryOptions = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.hasher === undefined ? {} : { hasher: options.hasher }),
    ...(options.objects === undefined ? {} : { objects: options.objects }),
  } as const

  const repository = sqliteReadRepositoryOf(driver, repositoryOptions)
  const readBackOptions = { ...repositoryOptions, repository }
  const probeOptions = {
    ...readBackOptions,
    ...(options.fileDigest === undefined ? {} : { fileDigest: options.fileDigest }),
    ...(options.checksum === undefined ? {} : { checksum: options.checksum }),
    tombstones,
  }

  return {
    staging: await createSqliteStaging(driver, { ensureSchema: false }),
    journalStore: await createSqliteBridgeJournalStore(driver, {
      ensureSchema: false,
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    probe: createSqliteTargetProbePort(driver, probeOptions),
    readBack: createSqliteTargetReadBackPort(driver, readBackOptions),
    disk: createSqliteDiskSpacePort(driver, {
      ...(options.freeBytes === undefined ? {} : { probe: options.freeBytes }),
      ...(options.includeReusablePages === undefined
        ? {}
        : { includeReusablePages: options.includeReusablePages }),
    }),
    repository,
  }
}

export type SqliteNativeBridgeRuntimeOptions = SqliteBridgeHostPortsOptions & {
  /** 旧数据只读源（A 线提取结果折成的那份；**不许**在这里面开 IDB）。 */
  readonly source: LegacySourcePort
  /** 旧设置快照。 */
  readonly settings: LegacySettingsPort
  /** 账号作用域（墓碑按 scope 读；不给 = 不读墓碑，并在报告里标注）。 */
  readonly scopeId?: string
  /** 旧设置写到原生落点的端口（不给 = 设置如实报告为未迁）。 */
  readonly stagedObjects?: NonNullable<Parameters<typeof createNativeBridgeRuntime>[0]['stagedObjects']>
  readonly settingsTarget?: NativeSettingsWritePort
  readonly onTargetPhase?: NonNullable<Parameters<typeof createNativeBridgeRuntime>[0]['onTargetPhase']>
  readonly onTargetProgress?: NonNullable<Parameters<typeof createNativeBridgeRuntime>[0]['onTargetProgress']>
  readonly quarantineCorruptAttachments?: boolean
  readonly sanitizeHistoricalRecords?: boolean
  readonly onBeforeTargetApply?: () => Promise<void> | void
  /**
   * 互斥端口。不给 = `nativeRuntime` 的**进程内**默认锁（只能护住单进程并发）。
   *
   * 跨进程（宿主 RN 实例 + WebView/Web 运行时各开一份）必须传
   * `createSqliteMigrationLock({ driver })` —— 见 `sqliteMigrationLock.ts` 文件头。
   */
  readonly lock?: MigrationLockPort
  /** 是否顺带用主库租约表做跨进程互斥（默认 `false`：这是个会「等一会儿」的行为，要宿主显式选择）。 */
  readonly crossProcessLock?: boolean
  readonly nextId?: () => string
}

/**
 * 原生宿主的**一步到位**入口：建表 + 五个真端口 + 运行时。
 *
 * 返回值就是 `createNativeBridgeRuntime` 的产物（`migrate` / `plan` / `run` / `deps`），
 * 调用口径不变：`migrateLegacySourceToMain(runtime)` 是唯一入口。
 */
export const createSqliteNativeBridgeRuntime = async (
  options: SqliteNativeBridgeRuntimeOptions,
): Promise<NativeBridgeRuntime> => {
  const ports = await createSqliteBridgeHostPorts(options)
  const lock =
    options.lock ??
    (options.crossProcessLock === true
      ? createSqliteMigrationLock({
          driver: options.driver,
          ...(options.now === undefined ? {} : { now: options.now }),
        })
      : undefined)

  return createNativeBridgeRuntime({
    driver: options.driver,
    source: options.source,
    settings: options.settings,
    staging: ports.staging,
    journalStore: ports.journalStore,
    probe: ports.probe,
    readBack: ports.readBack,
    disk: ports.disk,
    ...(options.scopeId === undefined ? {} : { scopeId: options.scopeId }),
    ...(options.objects === undefined ? {} : { objects: options.objects }),
    ...(options.stagedObjects ? { stagedObjects: options.stagedObjects } : {}),
    ...(options.settingsTarget === undefined ? {} : { settingsTarget: options.settingsTarget }),
    ...(options.onTargetPhase === undefined ? {} : { onTargetPhase: options.onTargetPhase }),
    ...(options.onTargetProgress === undefined ? {} : { onTargetProgress: options.onTargetProgress }),
    ...(options.quarantineCorruptAttachments === undefined ? {} : { quarantineCorruptAttachments: options.quarantineCorruptAttachments }),
    ...(options.sanitizeHistoricalRecords === undefined ? {} : { sanitizeHistoricalRecords: options.sanitizeHistoricalRecords }),
    ...(options.onBeforeTargetApply === undefined ? {} : { onBeforeTargetApply: options.onBeforeTargetApply }),
    ...(lock === undefined ? {} : { lock }),
    ...(options.nextId === undefined ? {} : { nextId: options.nextId }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.checksum === undefined ? {} : { checksum: options.checksum }),
  })
}

/**
 * 只建表、不装配（救援页 / 诊断脚本在「还没有数据源」时也要能把结构准备好）。
 * 与 `createSqliteBridgeHostPorts({ ensureSchema: true })` 等价，但不需要任何端口参数。
 */
export const ensureSqliteBridgeSchema = async (input: {
  readonly driver: Pick<SqliteDriverPort, 'exec'>
  readonly tombstones?: boolean
}): Promise<void> => {
  await ensureStagingSchema(input.driver)
  await ensureBridgeJournalSchema(input.driver)
  await ensureBridgeLockSchema(input.driver)
  if (input.tombstones !== false) {
    await applyTombstoneSchema(input.driver)
  }
}
