/**
 * D 线：**原生宿主**的桥接迁移装配（`_layout.tsx` 唯一需要碰的那一层的下一层）。
 *
 * ## 为什么在这里、而不是在 `_layout.tsx`
 *
 * `_layout.tsx` 只该决定「用哪条连接、用哪份旧数据」，不该知道 staging 表叫什么、journal
 * 落在哪、磁盘余量从哪个原生属性读。真端口与建表全在
 * `@jingluo/infrastructure/migration` 的 `bridge.createSqliteNativeBridgeRuntime` 里
 * （见 `bridge/sqliteHost.ts`），本文件只做两件这一层才有的事：
 *
 *  1. **把原生磁盘余量端口接上**：`readAvailableDiskSpaceBytes()` 是
 *     `expo-file-system` 在全仓唯一被 import 的地方（`@jingluo/infrastructure/filesystem/native`），
 *     读不到时回退到 Kotlin 原生 `filesDir.usableSpace` 兜底；两者均读不到才翻成抛错，
 *     于是既防住部分定制 ROM 下 `expo-file-system` 返回 `null` 导致的误拒，也绝不赌不会满。
 *  2. **把异常收成可判定的结局**：`migrate` 正常情况下只返回四态之一，但「建表失败」「磁盘余量端口抛」
 *     这类错误会以异常形式冒出来；装配层把它们收成 `failed` 并带上原始消息，调用方就不必
 *     在启动路径上写 try/catch（启动路径最怕的就是一个没接住的 rejection）。
 *
 * ## 调用口径（给集成人）
 *
 * ```ts
 * const outcome = await migrateLegacySourceToMainOnNative({ driver, source, settings, scopeId })
 * // migrated / already-migrated → 进主界面；refused / failed → 什么都不给（救援页）
 * ```
 *
 * 本文件**不 import 平台库**（`expo-file-system` 的读法已经封装在
 * `@jingluo/infrastructure/filesystem/native` 里），所以它可以在裸 Node 用例里被直接驱动。
 */
import { bridge as legacyBridge } from '@jingluo/infrastructure/migration'
import { readAvailableDiskSpaceBytes } from '@jingluo/infrastructure/filesystem/native'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import type { ContentStoreBinding } from '@jingluo/infrastructure/storage/sqlite/repository'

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
  /**
   * 是否用主库租约表做**跨进程**互斥（默认 `false`）。
   *
   * 默认关的原因写在 `bridge/sqliteMigrationLock.ts` 文件头：租约靠到期失效，进程被 kill 后
   * 其它进程要等租约过期才能接手（释放是同步签名，只能 fire-and-forget）。宿主确认「同一份库会被
   * 多个运行时打开」时才打开它；打开后本次迁移会争一条 `bridge_lock` 行，抢不到返回 `failed`
   * 而不是两份写入交错。
   */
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
): legacyBridge.FreeSpaceProbe => async () => {
  const bytes = read()
  if (bytes !== null) {
    return bytes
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
  throw new Error(
    '原生宿主没有报告剩余空间（expo-file-system 的 Paths.availableDiskSpace 与原生 filesDir.usableSpace 均不可读）：拒绝在不知道余量时开始迁移',
  )
}

/** 建运行时（建表 + 五个真端口 + 四态引擎）。启动路径只需要拿它的 `migrate()`。 */
export const createNativeLegacyMigrationRuntime = async (
  input: NativeLegacyMigrationInput,
): Promise<legacyBridge.NativeBridgeRuntime> =>
  legacyBridge.createSqliteNativeBridgeRuntime({
    driver: input.driver,
    source: input.source,
    settings: input.settings,
    freeBytes: input.freeBytes ?? nativeAvailableDiskSpace(readAvailableDiskSpaceBytes, input.fallbackUsableSpaceBytes),
    quarantineCorruptAttachments: input.quarantineCorruptAttachments ?? true,
    sanitizeHistoricalRecords: input.sanitizeHistoricalRecords ?? true,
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

/**
 * 原生宿主的**一步入口**：建运行时 → 跑 `migrateLegacySourceToMain` → 把异常收成 `failed`。
 *
 * 返回四态：`migrated` / `already-migrated` / `refused` / `failed`。
 * `refused` 与 `failed` 都**不写**任何用户数据（`refused` 一个字都不写；`failed` 走的是
 * 「staging 已提交、主库还没搬完」的可重放路径），调用方照旧走救援页，旧数据原样可读。
 */
export const migrateLegacySourceToMainOnNative = async (
  input: NativeLegacyMigrationInput,
): Promise<legacyBridge.NativeMigrationOutcome> => {
  try {
    const runtime = await createNativeLegacyMigrationRuntime(input)
    return await legacyBridge.migrateLegacySourceToMain(runtime)
  } catch (error) {
    return {
      status: 'failed',
      code: 'unknown',
      message: `原生桥接迁移在装配/执行阶段抛错：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
