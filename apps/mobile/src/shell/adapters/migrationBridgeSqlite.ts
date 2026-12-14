/**
 * D 线：**原生宿主**的桥接迁移装配（`_layout.tsx` 唯一需要碰的那一层的下一层）。
 */
import { bridge as legacyBridge } from '@jingluo/infrastructure/migration'
import { readAvailableDiskSpaceBytes } from '@jingluo/infrastructure/filesystem/native'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import type { ContentStoreBinding } from '@jingluo/infrastructure/storage/sqlite/repository'
import { extractLegacyInsufficientSpace } from './legacyStageError.js'

/** Minimum physical host free disk headroom (24 MiB) enforced even when sealed originals are already staged on disk. */
export const MIN_PHYSICAL_HOST_HEADROOM_BYTES = 24 * 1024 * 1024

export type NativeLegacyMigrationInput = {
  /** 主库连接（staging / journal / 读路径 / 墓碑 / 租约共用它）。 */
  readonly driver: SqliteDriverPort
  /** 旧数据只读源（A 线提取结果折成的那份）。 */
  readonly source: legacyBridge.LegacySourcePort
  /** 旧设置快照。 */
  readonly settings: legacyBridge.LegacySettingsPort
  /** 账号作用域（墓碑按 scope 读；不给 = 不读墓碑，报告里会标注 `tombstonesChecked: false`）。 */
  readonly scopeId?: string
  /** 内容寻址原件仓绑定（与 `features.attachments` 同一份；不给 = 兼容窗口老路径）。 */
  readonly stagedObjects?: NonNullable<legacyBridge.SqliteNativeBridgeRuntimeOptions['stagedObjects']>
  readonly objects?: ContentStoreBinding
  /**
   * 流式封存阶段已经提前落盘在 `legacy-import/` 目录下的原件总字节数。
   * 当启用 `stagedObjects` 时，`stageSnapshot` 只写百字节摘要行而不重复写 SQLite BLOB，且完成后立即释放暂存目录；
   * 计入该已分配预算（同时强制真实物理余量不低于 24 MiB）可消除对大附件库的重复峰值空间索要。
   */
  readonly preStagedOriginalBytes?: number
  /** 旧设置写到原生落点的端口（不给 = 设置如实报告为未迁，不影响会话数据迁移）。 */
  readonly settingsTarget?: legacyBridge.NativeSettingsWritePort
  readonly onTargetPhase?: NonNullable<legacyBridge.SqliteNativeBridgeRuntimeOptions['onTargetPhase']>
  readonly onTargetProgress?: NonNullable<legacyBridge.SqliteNativeBridgeRuntimeOptions['onTargetProgress']>
  /** 磁盘余量读数（默认 = 原生文件系统读数 + Kotlin usableSpace 兜底）。 */
  readonly freeBytes?: legacyBridge.FreeSpaceProbe
  /** Kotlin 原生 `filesDir.usableSpace` 兜底读数（`expo-file-system` 返回 null 时启用）。 */
  readonly fallbackUsableSpaceBytes?: () => Promise<number | null> | number | null
  /** 是否隔离损坏的旧缓存附件（默认 `true`：保留全部聊天正文与完好附件，损坏附件降级为只留文件名）。 */
  readonly quarantineCorruptAttachments?: boolean
  /** 是否对历史悬空消息指针与旧版异构 `branchOf` 执行确定性自愈（默认 `true`）。 */
  readonly sanitizeHistoricalRecords?: boolean
  readonly onBeforeTargetApply?: () => Promise<void> | void
  readonly crossProcessLock?: boolean
  /** 是否读墓碑（默认 `true`；宿主没有墓碑后端时传 `false`，报告会如实标注）。 */
  readonly tombstones?: boolean
  readonly checksum?: { sha256(bytes: Uint8Array): Promise<string> }
  readonly now?: () => number
  readonly nextId?: () => string
}

/**
 * 原生磁盘余量 → `FreeSpaceProbe`。
 *
 * 优先走 `readAvailableDiskSpaceBytes()`；若部分定制 ROM 下 `expo-file-system` 返回 `null`，
 * 自动回落到 Kotlin 原生 `filesDir.usableSpace` 兜底读数。两者都读不到才抛错（拒绝盲写）。
 */
export const nativeAvailableDiskSpace = (
  read: () => number | null = readAvailableDiskSpaceBytes,
  fallbackRead?: () => Promise<number | null> | number | null,
  preStagedOriginalBytes = 0,
): legacyBridge.FreeSpaceProbe => async () => {
  const resolveRawBytes = async (): Promise<number | null> => {
    const direct = read()
    if (direct !== null && Number.isFinite(direct) && direct >= 0) {
      return Math.floor(direct)
    }
    if (fallbackRead !== undefined) {
      try {
        const fallback = await fallbackRead()
        if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0) {
          return Math.floor(fallback)
        }
      } catch {
        /* fall through to explicit refusal */
      }
    }
    return null
  }
  const physicalBytes = await resolveRawBytes()
  if (physicalBytes === null) {
    throw new Error(
      '原生宿主没有报告剩余空间（expo-file-system 的 Paths.availableDiskSpace 与原生 filesDir.usableSpace 均不可读）：拒绝在不知道余量时开始迁移',
    )
  }
  const stagedCredit =
    physicalBytes >= MIN_PHYSICAL_HOST_HEADROOM_BYTES &&
    Number.isSafeInteger(preStagedOriginalBytes) &&
    preStagedOriginalBytes > 0
      ? preStagedOriginalBytes
      : 0
  return physicalBytes + stagedCredit
}

/** 建运行时（建表 + 五个真端口 + 四态引擎）。启动路径只需要拿它的 `migrate()`。 */
export const createNativeLegacyMigrationRuntime = async (
  input: NativeLegacyMigrationInput,
): Promise<legacyBridge.NativeBridgeRuntime> =>
  legacyBridge.createSqliteNativeBridgeRuntime({
    driver: input.driver,
    source: input.source,
    settings: input.settings,
    freeBytes:
      input.freeBytes ??
      nativeAvailableDiskSpace(
        readAvailableDiskSpaceBytes,
        input.fallbackUsableSpaceBytes,
        input.stagedObjects !== undefined ? (input.preStagedOriginalBytes ?? 0) : 0,
      ),
    quarantineCorruptAttachments: input.quarantineCorruptAttachments ?? true,
    sanitizeHistoricalRecords: input.sanitizeHistoricalRecords ?? true,
    ...(input.onBeforeTargetApply === undefined ? {} : { onBeforeTargetApply: input.onBeforeTargetApply }),
    ...(input.scopeId === undefined ? {} : { scopeId: input.scopeId }),
    ...(input.settingsTarget === undefined ? {} : { settingsTarget: input.settingsTarget }),
    ...(input.onTargetPhase === undefined ? {} : { onTargetPhase: input.onTargetPhase }),
    ...(input.onTargetProgress === undefined ? {} : { onTargetProgress: input.onTargetProgress }),
    ...(input.stagedObjects ? { stagedObjects: input.stagedObjects } : {}),
    ...(input.objects === undefined ? {} : { objects: input.objects }),
    ...(input.tombstones === undefined ? {} : { tombstones: input.tombstones }),
    ...(input.crossProcessLock === undefined ? {} : { crossProcessLock: input.crossProcessLock }),
    ...(input.checksum === undefined ? {} : { checksum: input.checksum }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.nextId === undefined ? {} : { nextId: input.nextId }),
  })

export const migrateLegacySourceToMainOnNative = async (
  input: NativeLegacyMigrationInput,
): Promise<legacyBridge.NativeMigrationOutcome> => {
  try {
    const runtime = await createNativeLegacyMigrationRuntime(input)
    return await legacyBridge.migrateLegacySourceToMain(runtime)
  } catch (error) {
    const space = extractLegacyInsufficientSpace(error)
    return {
      status: 'failed',
      code: space !== null ? 'insufficient-space' : 'unknown',
      message: `原生桥接迁移在装配/执行阶段抛错：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
