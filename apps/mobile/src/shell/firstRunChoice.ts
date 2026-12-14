/**
 * 首次启动闸门 —— **显式启动判定表**（B 线：修掉「读不到旧库 = 全新安装」的错标）。
 *
 * ## 修的是什么（修前那条链，逐环都是真的）
 * 修前这里有一张 `AUTO_FRESH_STATUSES = ['capability-blocked', 'not-found']` 的状态字符串表：
 * 「没有探测能力」（桥已删除，**已知事实**）被当成「本机首次启动」⇒ 闸门自动写下一条含义模糊的
 * 「全新安装」标记 ⇒ 直接开库、跳过一切检查。后果有两条，第二条才是真正的伤害：
 *   1. 升级用户第一次启动看到一个空列表（旧库在另一个目录，其实没被删）；
 *   2. 标记一旦写下，**以后每次启动都命中它、永远跳过检查** —— 等探测能力补上之后，
 *      这批用户也再不会被重新检查一次，错标被固化成永久结论。
 *
 * ## 现在只有一种情况可以写「没有旧库」的记录：**这一次真的只读检查过，结论是 absent**
 * 记录里带这次核验的结论与来源版本（{@link FreshInstallVerification}）。旧版（2.0.3）写下的
 * 布尔/枚举标记**照读不误，但不再构成跳过检查的理由** —— 它只让闸门「保留现有 SQLite，
 * 再走一次新版只读检查」（判定表第 4 行），检查完再把结论升级成带证据的记录。
 *
 * ## 判定表（{@link decideFirstRunBoot}，纯函数，六行逐条可单测）
 *
 * | 情况 | situation | action |
 * |---|---|---|
 * | 主库有可复核的迁移完成记录 | `migration-record-verified` | `open-and-init`（跳过旧库探测，仍核验主库） |
 * | 找到旧库 + 目标库为空 | `legacy-found-target-empty` | `migrate-then-open` |
 * | 找到旧库 + 目标库已有会话 | `legacy-found-target-has-sessions` | `merge-then-open`（两边都保） |
 * | 只有 2.0.3 写过的「全新安装」标记 | `fresh-install-marker-unverified` | `recheck-legacy-store`（**不许跳过**） |
 * | 已可靠确认没有旧库（absent） | `legacy-absent-target-absent` / `-present` / `-unknown` | `init-empty-database` / `open-and-init` |
 * | 暂时读不到 / 迁移中断（unknown、中断态） | `legacy-unknown` / `migration-interrupted` | `preserve-and-retry`（保留数据 + 原因 + 重试；已有新会话只读可看） |
 *
 * 四条派生行（同一套词表，不再有「未登记状态 → 猜」）：没有这一次结论的
 * `legacy-not-checked`、找到旧库但目标库状态说不清的 `legacy-found-target-unknown`（合并从不丢数据）。
 *
 * ## 备份恢复（C 线的输入）：读不到旧库 ≠ 只剩「重试」一条路
 * 旧库 `unknown`（或上一次迁移中断）时，如果手机里还留着一份以前的自动备份，判定表给出
 * `offer-restore-from-backup` —— **由用户选**「恢复到那次备份」还是「先重试」，闸门不替用户决定、
 * 也不在这条路上开库。三条语义分开（都不许混成「迁移完成」）：
 *   · 备份 `available` ⇒ `legacy-unknown-backup-available` / `migration-interrupted-backup-available`
 *     → `offer-restore-from-backup`（**必须带上备份时间**，界面要显示「恢复到 <时间>」）；
 *   · 备份 `absent`    ⇒ `legacy-unknown-backup-absent` → `preserve-and-retry`（只能重试，如实说找过备份）；
 *   · 备份 `unknown`   ⇒ `legacy-unknown-backup-unknown` → `preserve-and-retry`（不许用「没有备份」搪塞）。
 * 备份是**某个时间点的旧数据**：用户选了恢复，走 {@link runBackupRestoreBoot}，结论是
 * `restored-from-backup`，**不是** `migrated` —— 备份之后的聊天不在那份备份里。
 *
 * ## 三条结构性保证（`runFirstRunBootGated`）
 *   1. `preserve-and-retry` / 任何拒绝的路上 `io.open` / `io.initSchema` **一次都不调**，也不写记录；
 *   2. 写记录在开库**之前**，写失败就不开库（不留「库建了、记录没有」的半成品）；
 *   3. 可复核迁移记录或已完成的「没有旧库」记录只允许跳过旧库探测，仍须核验现有主库；
 *      主库明确缺席时写入的待初始化记录，须在重试时重新只读检查旧库，初始化成功后才标为完成。
 *
 * ## 探测端口：按 A 线的三态契约依赖，不在本文件实现读取
 * {@link LegacyPresenceProbePort} 只有 `found` / `absent` / `unknown` 三态。A 线（`jingluo-native`
 * 的只读探测）落地后由装配层把它注入进来；在那之前 {@link adaptLegacyIdbProbePort} 可以把
 * 现有的 `LegacyIdbProbePort` 接过来 —— `capability-blocked` 一律翻成 `unknown`（**不是** absent），
 * 于是「没有探测能力」再也不可能变成「本机是新装」。
 *
 * 本文件零平台依赖（标记 / 探测 / 主库状态 / 迁移进度都是注入的端口），Node 单测可直接驱动整条闭环。
 */
import type { BootDatabaseIo, BootDatabaseStep, LegacyPreflight, LegacyPreflightStatus } from './adapters/bootPorts.js'
import type { LegacyIdbProbePort } from './adapters/legacyIdbProbe.js'
import type {
  LegacyMigrationMarkerRead,
  LegacyMigrationMarkerStore,
} from './adapters/legacyMigrationBridge.js'

const reasonOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/**
 * 探测结论不可信而被拒绝时给用户看的话（不含技术字样；仍然不许建库）。
 * 此时数据库没有打开，导入无处可写，所以**不许**再说「先导入旧版备份」：只给兑现得了的下一步。
 */
export const FIRST_RUN_UNSURE_MESSAGE =
  '暂时无法确认这台手机上有没有旧记录，旧数据可能还在，所以没有新建任何空白记录。请完全关闭应用后重新打开再试，并先不要卸载应用。'

/** 迁移中断（半路停下）时给用户看的话：保留原数据、给重试入口、已有新会话只读可看。 */
export const FIRST_RUN_INTERRUPTED_MESSAGE =
  '上次的数据迁移没有跑完，为了避免覆盖或重复，本次没有新建任何空白记录。请完全关闭应用后重新打开再试；已经有的新对话可以只读查看，先不要卸载应用。'

/**
 * 读不到旧库、**手机里也没有可用备份**：保留数据 + 重试。
 * 与 {@link FIRST_RUN_UNSURE_MESSAGE} 的区别是把「找过备份、没有」如实说出来 ——
 * 否则用户会以为「恢复到备份」这条路还没试过。
 */
export const FIRST_RUN_UNSURE_BACKUP_ABSENT_MESSAGE =
  '暂时无法确认这台手机上的旧聊天记录，手机里也没有找到可以用的自动备份，所以没有新建任何空白记录。请完全关闭应用后重新打开再试，并先不要卸载应用。'

/** 读不到旧库、**备份状态也说不清**：同样只是「重试」，但绝不假装「没有备份」。 */
export const FIRST_RUN_UNSURE_BACKUP_UNKNOWN_MESSAGE =
  '暂时无法确认这台手机上的旧聊天记录，也没能确认手机里有没有自动备份，所以没有新建任何空白记录。请完全关闭应用后重新打开再试，并先不要卸载应用。'

/**
 * 读不到旧库、但手机里有一份可用备份：**让用户选**（恢复 / 先重试）。
 * 这句话只说明「现在有什么可选项」，不承诺「已经恢复」，也不说「迁移完成」。
 */
export const FIRST_RUN_RESTORE_BACKUP_OFFER_MESSAGE =
  '暂时无法确认这台手机上的旧聊天记录，不过手机里留着一份以前的自动备份。请选择：恢复到那份备份，或者先重试读取旧记录。在你选择之前，没有新建任何空白记录。'

/** 用户没选就调恢复动作时的拒绝码（闸门不替用户决定）。 */
export const BACKUP_RESTORE_NOT_OFFERED_CODE = 'backup-restore-not-offered'

/** 「全新安装」记录没写成功：不建库（界面走救援页的通用文案）。 */
export const FIRST_RUN_MARKER_WRITE_FAILED_CODE = 'first-run-marker-write-failed'

// ───────────────── 探测端口：A 线的三态契约（found / absent / unknown） ─────────────────

/**
 * 三态，**没有第四态**。
 *   · `found`   旧库存在且读得到（只读打开成功、拿到版本/计数）；
 *   · `absent`  真的检查过、清单里确实没有旧库 —— **唯一**允许初始化空库的结论；
 *   · `unknown` 检查没做成 / 结论不可信（没有探测能力、读不懂、超时、通道抛错）。
 *     它与 `absent` 在类型上就是两个值：**看不到 ≠ 没有**。
 */
export const LEGACY_PRESENCE_STATUSES = ['found', 'absent', 'unknown'] as const
export type LegacyPresenceStatus = (typeof LEGACY_PRESENCE_STATUSES)[number]

/**
 * 一次只读检查的结论。**端口只许读，不许建库、不许写**（A 线实现 `jingluo-native` 的只读探测；
 * 本文件只依赖这个签名，不实现任何 WebView / 原生读取）。
 */
export type LegacyPresenceOutcome = {
  readonly status: LegacyPresenceStatus
  /** 旧库 schema 版本（`absent` 时为 null：没有库就没有版本，不编一个）。 */
  readonly sourceVersion: number | null
  /** 旧库记录数（`absent` 时为 0；`unknown` 时为 null）。 */
  readonly recordCount: number | null
  /** 结论的机器可读原因码（`unknown` 必有：`capability-blocked` / `unreadable` / `probe-failed` …）。 */
  readonly reason: string | null
  /** 一句话说明（进日志与诊断；不含用户内容）。 */
  readonly detail: string
  /** 这个结论从哪来：`live` = 这一轮真的检查过；`record` = 早先核验过并写进了记录（本轮零旧库探测）。 */
  readonly via: 'live' | 'record'
}

/** 检查实现的来源（写进「全新安装」记录，让「为什么结论是 absent」可复核）。 */
export type LegacyPresenceSource = {
  /** 实现来源标识（例如 `jingluo-native/legacy-presence`）。 */
  readonly source: string
  /** 该实现的版本号：**语义变了就 +1**，旧记录据此判定「要不要重新检查」。 */
  readonly sourceVersion: number
}

/** 只读检查端口（A 线三态契约）。**只许读**：绝不新建、绝不写入任何库。 */
export type LegacyPresenceProbePort = {
  /** 同步、不抛：本次用的是哪一版检查实现。 */
  readonly describe: () => LegacyPresenceSource
  /** 只读检查。它自己吞掉 IO 异常并返回 `unknown`（不许抛到闸门里当崩溃）。 */
  readonly check: () => Promise<LegacyPresenceOutcome>
}

/** 旧端口适配层的实现版本（把六态探测口翻成三态时的语义版本）。 */
// v1/v2 未覆盖华为 app_hws_webview 与平铺 app-webview-root 目录，升级 v3 让旧 absent 收据重查一次。
export const LEGACY_IDB_PROBE_ADAPTER_VERSION = 3

/**
 * 把现有的 `LegacyIdbProbePort`（六态：`ok` / `not-found` / `unreadable` / `version-unknown` /
 * `capability-blocked` / `probe-failed` / `not-probed`）接到三态契约上。
 *
 * **只有 `ok` → `found`、`not-found` → `absent`**；其余一律 `unknown`，原因码原样保留
 * （所以拒绝码仍是 `legacy-store-unreadable` 这种说得出是哪一步的值）。
 * `capability-blocked`（桥已删除、没有探测能力）在这条线上**只能**变成 `unknown` ——
 * 修前它变成 `absent` 的等价物（自动新装），那正是本次要修掉的错标。
 */
export const adaptLegacyIdbProbePort = (probe: LegacyIdbProbePort): LegacyPresenceProbePort => ({
  describe: () => ({ source: 'shell/adapters/legacyIdbProbe', sourceVersion: LEGACY_IDB_PROBE_ADAPTER_VERSION }),
  check: async () => {
    let capability
    try {
      capability = probe.capability()
    } catch (error) {
      return unknownOutcome('capability-unreadable', `探测能力自述读不出来：${reasonOf(error)}`)
    }
    if (capability.status !== 'available') {
      return unknownOutcome(
        'capability-blocked',
        `这台运行环境没有旧库检查通道（${capability.reason}${capability.detail === '' ? '' : `：${capability.detail}`}）：` +
          '不知道旧数据在不在 ⇒ 不是「没有旧库」',
      )
    }
    let result
    try {
      result = await probe.probe()
    } catch (error) {
      return unknownOutcome('probe-failed', `检查动作本身失败（不是「没有旧库」）：${reasonOf(error)}`)
    }
    if (result.status === 'ok') {
      return {
        status: 'found',
        sourceVersion: result.version ?? null,
        recordCount: result.recordCount ?? null,
        reason: result.reason ?? null,
        detail: '旧库存在且可读：必须先迁移或合并，绝不是「全新安装」',
        via: 'live',
      }
    }
    if (result.status === 'not-found') {
      return {
        status: 'absent',
        sourceVersion: null,
        recordCount: 0,
        reason: result.reason ?? null,
        detail: '检查真的跑完且清单里没有旧库：确认本机没有旧库',
        via: 'live',
      }
    }
    return unknownOutcome(result.status, `旧库状态无法确认（${result.status}）：不是「没有旧库」`)
  },
})

const unknownOutcome = (reason: string, detail: string): LegacyPresenceOutcome => ({
  status: 'unknown',
  sourceVersion: null,
  recordCount: null,
  reason,
  detail,
  via: 'live',
})

/**
 * 没有探测实现时的端口（装配层拿不到 A 线的实现就注入它）。
 * `check()` 恒 `unknown`：**绝不可能**产出 `absent`，所以不会有人因此建空库。
 */
export const createUnavailableLegacyPresenceProbe = (detail: string): LegacyPresenceProbePort => ({
  describe: () => ({ source: 'unavailable', sourceVersion: 0 }),
  check: async () => unknownOutcome('capability-blocked', detail),
})

// ───────────────── 主库（目标库）状态端口：只读，决定「迁移还是合并」 ─────────────────

/**
 * 主库（`jingluo-main.db`）当前的样子。**只读**：端口只许看，不许建库、不许写。
 *   · `absent`       文件不存在（真·第一次装）；
 *   · `empty`        存在但一条会话都没有（可以按「迁移」对待）；
 *   · `has-sessions` 已经有会话（旧库再来就必须**合并**，两边都保）；
 *   · `unknown`      读不到（说不清就不能猜是空）。
 */
export const TARGET_DATABASE_STATES = ['absent', 'empty', 'has-sessions', 'unknown'] as const
export type TargetDatabaseStatus = (typeof TARGET_DATABASE_STATES)[number]

export type TargetDatabaseState = {
  /** Independently verified in the published SQLite file, never a migration verdict. */
  readonly backupRecovery?: { readonly capturedAt: number; readonly sessionCount: number }
  readonly backupRecoveryInvalid?: boolean
  readonly status: TargetDatabaseStatus
  /** 只有 `has-sessions` 才有：会话条数（用于日志与「只读可看」的提示）。 */
  readonly sessionCount: number | null
  readonly detail: string
}

export type TargetDatabasePort = {
  readonly inspect: () => Promise<TargetDatabaseState>
}

/** 拿不到主库状态时用它：恒 `unknown`（判定表据此**不会**把「说不清」当成「新装」）。 */
export const createUnavailableTargetDatabasePort = (detail: string): TargetDatabasePort => ({
  inspect: async () => ({ status: 'unknown', sessionCount: null, detail }),
})

// ───────────────── 迁移进度端口：中断态必须失败关闭（C 线的 journal） ─────────────────

/**
 * 迁移跑到了哪一步。`interrupted` = 上一次迁移没跑完（中途崩 / 被杀）：
 * 此时**既不能当已迁移，也不能当新装** —— 只能保留数据、给重试。
 */
export const MIGRATION_RUN_STATES = ['none', 'committed', 'interrupted', 'unknown'] as const
export type MigrationRunStatus = (typeof MIGRATION_RUN_STATES)[number]

export type MigrationRunState = {
  readonly status: MigrationRunStatus
  /** 与 journal 的 attemptId 对得上 ⇒ 可复核。 */
  readonly attemptId: string | null
  readonly detail: string
}

export type MigrationRunStatePort = {
  readonly read: () => Promise<MigrationRunState>
}

// ───────────── 旧版自动备份（C 线）：三态 + 备份时间；读不到旧库时的第二条出路 ─────────────

/**
 * 备份的三态，与旧库探测同一套纪律：**没有第四态**。
 *   · `available` 找到一份可用备份，且有它的生成时间（`capturedAt`）；
 *   · `absent`    真的找过，手机里没有可用备份；
 *   · `unknown`   没找成 / 结论不可信（备份文件读不懂、超时、通道抛错）。
 * 「读不到旧库」时这三个值给出**三条不同的用户结果**：可选恢复 / 只能重试 / 只能重试但如实说没确认。
 */
export const LEGACY_BACKUP_STATUSES = ['available', 'absent', 'unknown'] as const
export type LegacyBackupStatus = (typeof LEGACY_BACKUP_STATUSES)[number]

export type LegacyBackupState = {
  readonly status: LegacyBackupStatus
  /**
   * 这份备份**生成**的时刻（ms since epoch）。`available` 时必填 ——
   * 没有时间点的备份对用户没有意义（界面上「恢复到 <时间>」的那个时间就是它），
   * 所以 `available` + `capturedAt === null` 会被 {@link normalizeLegacyBackupState} 降级成 `unknown`。
   */
  readonly capturedAt: number | null
  readonly detail: string
  /** 备份来源标识（C 线的实现自述，只进日志 / 诊断）。 */
  readonly source?: string | null
  readonly restore?: LegacyBackupRestorePort
}

/** 只读检查口（C 线 `legacyBackupArchive*` 落地后由装配层注入）。**只许列目录 / 读文件头，不恢复**。 */
export type LegacyBackupPort = {
  readonly inspect: () => Promise<LegacyBackupState>
}

/** 拿不到备份检查实现时用它：恒 `unknown`（既不会说「有备份」，也不会说「没有备份」）。 */
export const createUnavailableLegacyBackupPort = (detail: string): LegacyBackupPort => ({
  inspect: async () => ({ status: 'unknown', capturedAt: null, detail, source: null }),
})

/**
 * 把端口给的结论归一化。三条兜底规则（都是为了不给用户看一句「恢复到 时间未知」）：
 *   · 未登记的 `status` ⇒ `unknown`；
 *   · 非 `available` 一律把 `capturedAt` 抹成 null（`absent` / `unknown` 没有时间点）；
 *   · `available` 但时间点不合法 ⇒ 降级成 `unknown`（宁可让用户重试，也不让他选一个说不清的时间）。
 */
export const normalizeLegacyBackupState = (
  raw: LegacyBackupState | null | undefined,
): LegacyBackupState | null => {
  if (raw === null || raw === undefined) {
    return null
  }
  const source = raw.source ?? null
  if (!(LEGACY_BACKUP_STATUSES as readonly string[]).includes(raw.status)) {
    return {
      status: 'unknown',
      capturedAt: null,
      detail: `未登记的备份状态 ${String(raw.status)}：按「说不清」处理`,
      source,
    }
  }
  if (raw.status !== 'available') {
    return { status: raw.status, capturedAt: null, detail: raw.detail, source }
  }
  if (!isSafeCountOf(raw.capturedAt) || raw.capturedAt <= 0) {
    return {
      status: 'unknown',
      capturedAt: null,
      detail: `备份状态说「可用」但没有可用的时间点（${String(raw.capturedAt)}）：不能据此让用户选恢复`,
      source,
    }
  }
  return { status: 'available', capturedAt: raw.capturedAt, detail: raw.detail, source,
    ...(raw.restore === undefined ? {} : { restore: raw.restore }),
  }
}

// ───────────── 「全新安装」记录（旧标记照读，新记录带核验结论 + 来源版本） ─────────────

export const FRESH_INSTALL_MARKER_SCHEMA = 'jingluo.first-run.fresh-install' as const
/**
 * 记录格式版本。**只增不改**：
 *   · `1` = 2.0.3 写下的布尔/枚举标记（`state: 'confirmed'` + `userConfirmed: true`），
 *     只有「曾经这么判过」，**没有任何核验证据** ⇒ 照读，但**不构成跳过检查的理由**；
 *   · `2` = 本闸门核验之后写下的记录：带这次核验的结论（{@link FreshInstallVerification}）。
 */
export const FRESH_INSTALL_MARKER_VERSION = 2
export const FRESH_INSTALL_MARKER_VERSIONS: readonly number[] = Object.freeze([1, 2])
/** 存储键（SecureStore / 键值存储都按它取）。键名沿用，已写过标记的机器照常读得出来。 */
export const FRESH_INSTALL_MARKER_KEY = 'jingluo.first-run.fresh-install.v1'

/**
 * 写进记录的那次核验。**只有 `absent` 允许被写下来**（`found` 意味着该迁移，
 * `unknown` 意味着什么都不知道 —— 两者都不是「本机没有旧记录」）。
 */
export type FreshInstallVerification = {
  readonly conclusion: 'absent'
  /** 检查实现的来源标识（`LegacyPresenceSource.source`）。 */
  readonly source: string
  /** 检查实现的版本（`LegacyPresenceSource.sourceVersion`）：实现语义变了就重新检查。 */
  readonly sourceVersion: number
  /** 旧版应用版本（能从旧库/安装包读到就记，读不到写 null）。 */
  readonly legacyAppVersion: string | null
  /** 核验时刻（ms since epoch，注入时钟）。 */
  readonly checkedAt: number
}

/** 一条「全新安装」记录（格式 v2）：语义 = **本次核验结论是 absent，本机没有旧库**。 */
export type FreshInstallMarker = {
  readonly schema: typeof FRESH_INSTALL_MARKER_SCHEMA
  readonly markerVersion: typeof FRESH_INSTALL_MARKER_VERSION
  /** 写记录的的时刻（ms since epoch，注入时钟）。 */
  readonly confirmedAt: number
  /** 结论字面量：只有「确认没有旧库」这一种可以写。 */
  readonly verdict: 'legacy-absent'
  readonly initializationPending?: true
  readonly verification: FreshInstallVerification
}

/**
 * 记录的读取结论：
 *   · `confirmed`         格式 v2、带 `absent` 核验证据 ⇒ 可以跳过检查（放行依据是**证据**）；
 *   · `legacy-unverified`  2.0.3 写下的 v1 标记 ⇒ **只读兼容，不构成跳过检查的理由**；
 *   · `absent`            存储里没有；
 *   · `invalid`           读不懂（不认，也不当没有：本次会把它覆盖成带证据的新记录）；
 *   · `read-failed`       读口抛错。
 */
export type FreshInstallMarkerStatus = 'confirmed' | 'legacy-unverified' | 'absent' | 'invalid' | 'read-failed'

export type FreshInstallMarkerPin = {
  readonly status: FreshInstallMarkerStatus
  /** 一句话原因（进日志；不含用户内容）。 */
  readonly detail: string
  /** v2 记录命中时原样带出（供诊断复核「凭哪条证据跳过的检查」）。 */
  readonly marker?: FreshInstallMarker
}

const isRecordOf = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSafeCountOf = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** 解析 + 校验一条「全新安装」记录。每一步都拒，**不做字段补齐**。 */
export const parseFreshInstallMarker = (raw: unknown): FreshInstallMarkerPin => {
  if (!isRecordOf(raw)) {
    return { status: 'invalid', detail: '「全新安装」记录不是对象' }
  }
  if (raw['schema'] !== FRESH_INSTALL_MARKER_SCHEMA) {
    return { status: 'invalid', detail: `「全新安装」记录 schema 不是 ${FRESH_INSTALL_MARKER_SCHEMA}` }
  }
  const markerVersion = raw['markerVersion']
  if (!isSafeCountOf(markerVersion) || !FRESH_INSTALL_MARKER_VERSIONS.includes(markerVersion)) {
    return { status: 'invalid', detail: `未登记的「全新安装」记录版本 ${String(markerVersion)}` }
  }
  if (!isSafeCountOf(raw['confirmedAt'])) {
    return { status: 'invalid', detail: `「全新安装」记录 confirmedAt 不合法：${String(raw['confirmedAt'])}` }
  }
  if (markerVersion === 1) {
    // 2.0.3 写下的标记：读得懂，但只有「曾经这么判过」，没有核验证据。
    if (raw['state'] !== 'confirmed' || raw['userConfirmed'] !== true) {
      return { status: 'invalid', detail: '旧版「全新安装」标记字段不完整：不认' }
    }
    return {
      status: 'legacy-unverified',
      detail:
        `旧版「全新安装」标记（${new Date(raw['confirmedAt']).toISOString()}）：只有布尔/枚举结论，` +
        '没有核验证据 ⇒ 不再据此跳过检查，本次会重新做一次只读检查',
    }
  }
  if (raw['verdict'] !== 'legacy-absent') {
    return { status: 'invalid', detail: `「全新安装」记录 verdict 不是 legacy-absent：${String(raw['verdict'])}` }
  }
  if (raw['initializationPending'] !== undefined && raw['initializationPending'] !== true) {
    return { status: 'invalid', detail: '首启初始化状态不合法' }
  }
  const verification = raw['verification']
  if (!isRecordOf(verification)) {
    return { status: 'invalid', detail: '「全新安装」记录缺核验证据：不许当成「本机没有旧库」' }
  }
  if (verification['conclusion'] !== 'absent') {
    return {
      status: 'invalid',
      detail: `「全新安装」记录的核验结论不是 absent：${String(verification['conclusion'])}`,
    }
  }
  const source = verification['source']
  if (typeof source !== 'string' || source === '') {
    return { status: 'invalid', detail: '「全新安装」记录缺核验来源（source）' }
  }
  const sourceVersion = verification['sourceVersion']
  if (!isSafeCountOf(sourceVersion) || sourceVersion < 1) {
    return { status: 'invalid', detail: `「全新安装」记录核验来源版本不合法：${String(sourceVersion)}` }
  }
  const checkedAt = verification['checkedAt']
  if (!isSafeCountOf(checkedAt)) {
    return { status: 'invalid', detail: `「全新安装」记录核验时刻不合法：${String(checkedAt)}` }
  }
  const legacyAppVersion = verification['legacyAppVersion']
  if (legacyAppVersion !== null && typeof legacyAppVersion !== 'string') {
    return { status: 'invalid', detail: '「全新安装」记录旧版应用版本不合法（只能是非空字符串或 null）' }
  }
  return {
    status: 'confirmed',
    detail:
      `已核验：${new Date(checkedAt).toISOString()} 由 ${source}#${sourceVersion} 确认本机没有旧库` +
      (legacyAppVersion === null ? '' : `（旧版 ${legacyAppVersion}）`),
    marker: {
      schema: FRESH_INSTALL_MARKER_SCHEMA,
      markerVersion: FRESH_INSTALL_MARKER_VERSION,
      confirmedAt: raw['confirmedAt'],
      verdict: 'legacy-absent',
      ...(raw['initializationPending'] === true ? { initializationPending: true } : {}),
      verification: {
        conclusion: 'absent',
        source,
        sourceVersion,
        legacyAppVersion,
        checkedAt,
      },
    },
  }
}

/** 标记存储端口（生产 = SecureStore 键值口；单测 = 内存）。 */
export type FreshInstallMarkerStorePorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove?: () => Promise<void>
  readonly now: () => number
}

export type FreshInstallMarkerCommitInput = {
  readonly confirmedAt: number
  readonly initializationPending?: true
  /** 这次核验的证据（**必填**：没有证据就不许写「本机没有旧库」）。 */
  readonly verification: FreshInstallVerification
}

export type FreshInstallMarkerStore = {
  /** 只读加载。空 ⇒ absent；坏 ⇒ invalid；读不出来 ⇒ read-failed。**绝不写**。 */
  readonly read: () => Promise<FreshInstallMarkerPin>
  /** 记一条「已核验：本机没有旧库」。已有**带证据**的记录就直接返回它（幂等）。 */
  readonly commit: (input: FreshInstallMarkerCommitInput) => Promise<FreshInstallMarkerPin>
  /** 清掉记录（只在破坏性演练 / 重置时用；生产路径不该调它）。 */
  readonly clear: () => Promise<void>
}

export const createFreshInstallMarkerStore = (
  ports: FreshInstallMarkerStorePorts,
): FreshInstallMarkerStore => {
  const read = async (): Promise<FreshInstallMarkerPin> => {
    let raw: string | null
    try {
      raw = await ports.read()
    } catch (error) {
      return {
        status: 'read-failed',
        detail: `读「全新安装」记录失败：${reasonOf(error)}`,
      }
    }
    if (raw === null || raw === undefined || raw.trim() === '') {
      return { status: 'absent', detail: '存储里没有「全新安装」记录（这台机器还没被核验过）' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return { status: 'invalid', detail: '「全新安装」记录的 JSON 解不开（当没有，本次写入会覆盖它）' }
    }
    return parseFreshInstallMarker(parsed)
  }

  const commit = async (input: FreshInstallMarkerCommitInput): Promise<FreshInstallMarkerPin> => {
    const existing = await read()
    if (existing.status === 'confirmed' && existing.marker?.verification.source === input.verification.source &&
        existing.marker.verification.sourceVersion === input.verification.sourceVersion &&
        (existing.marker.initializationPending !== true || input.initializationPending === true)) {
      return existing
    }
    // 旧版标记 / 坏记录不构成证据；这一次写下的是带核验结论与来源版本的完整记录，允许覆盖。
    const marker: FreshInstallMarker = {
      schema: FRESH_INSTALL_MARKER_SCHEMA,
      markerVersion: FRESH_INSTALL_MARKER_VERSION,
      confirmedAt: input.confirmedAt,
      verdict: 'legacy-absent',
      ...(input.initializationPending === true ? { initializationPending: true } : {}),
      verification: input.verification,
    }
    const checked = parseFreshInstallMarker(marker)
    if (checked.status !== 'confirmed') {
      return checked
    }
    try {
      await ports.write(JSON.stringify(marker))
    } catch (error) {
      return { status: 'read-failed', detail: `写「全新安装」记录失败：${reasonOf(error)}` }
    }
    return checked
  }

  const clear = async (): Promise<void> => {
    if (ports.remove === undefined) {
      await ports.write('')
      return
    }
    await ports.remove()
  }

  return { read, commit, clear }
}

// ───────────────────────────── 判定：这一次启动该走哪条路 ─────────────────────────────

/** 判定表的「情况」列（每一行都能单独单测）。 */
export const BOOT_SITUATIONS = [
  /** 主库有可复核的迁移完成记录。 */
  'migration-record-verified',
  'marker-target-unverified',
  /** 找到旧库 + 目标库为空（或文件不存在）。 */
  'legacy-found-target-empty',
  /** 找到旧库 + 目标库已有会话。 */
  'legacy-found-target-has-sessions',
  /** 找到旧库，但目标库状态说不清。 */
  'legacy-found-target-unknown',
  /** 只有 2.0.3 写过的「全新安装」标记（没有核验证据）。 */
  'fresh-install-marker-unverified',
  /** 还没有这一次的检查结论（无记录 / 记录坏 / 读不出来）。 */
  'legacy-not-checked',
  /** 已可靠确认没有旧库 + 主库文件不存在：确实新装。 */
  'legacy-absent-target-absent',
  /** 已可靠确认没有旧库 + 主库存在（空或有会话）。 */
  'legacy-absent-target-present',
  /** 已可靠确认没有旧库 + 主库状态说不清。 */
  'legacy-absent-target-unknown',
  /** 暂时读不到（结论不可信）。 */
  'legacy-unknown',
  /** 上一次迁移中断。 */
  'migration-interrupted',
  /** 暂时读不到旧库，但手机里有一份以前的自动备份（带时间）：让用户选「恢复到该时间」。 */
  'legacy-unknown-backup-available',
  /** 暂时读不到旧库，且确实找不到可用备份：只能重试（如实告诉用户找过备份）。 */
  'legacy-unknown-backup-absent',
  /** 暂时读不到旧库，备份到底有没有也说不清：只能重试（不许说成「没有备份」）。 */
  'legacy-unknown-backup-unknown',
  /** 上一次迁移中断，且手机里有一份以前的自动备份：可以先重试，也可以选择恢复到该备份。 */
  'migration-interrupted-backup-available',
  'backup-recovery-verified',
  'backup-recovery-unverified',
] as const
export type BootSituation = (typeof BOOT_SITUATIONS)[number]

/** 判定表的「行为」列。 */
export const BOOT_ACTIONS = [
  /** 直接开库 + 初始化 schema（可信标记路径先核验主库）。 */
  'open-and-init',
  /** 走迁移流程，核对通过后进聊天。 */
  'migrate-then-open',
  /** 走合并流程，两边都保。 */
  'merge-then-open',
  /** 先跑一次只读检查再定（旧标记 / 无记录都走这里）。 */
  'recheck-legacy-store',
  /** 确实新装：初始化空库。 */
  'init-empty-database',
  /** 失败关闭：保留原数据 + 暴露原因 + 给重试入口（已有新会话只读可看）。 */
  'preserve-and-retry',
  /**
   * 有一份带时间的旧版自动备份可用：**让用户选**「恢复到那次备份」还是「先重试」。
   * 闸门自己不恢复、也不开库（{@link runBackupRestoreBoot} 只在用户选了之后动）。
   */
  'offer-restore-from-backup',
] as const
export type FirstRunBootAction = (typeof BOOT_ACTIONS)[number]

export type FirstRunBootDecision = {
  readonly situation: BootSituation
  readonly action: FirstRunBootAction
  /** 这次启动是否**必须**真的跑一次只读检查（false = 零探测）。 */
  readonly requiresLegacyCheck: boolean
  /** 检查结论为 `absent` 且现存记录没有证据时，是否把它升级成带证据的记录。 */
  readonly writeFreshInstallRecord: boolean
  /** 这一行是不是「旧标记曾经能跳过检查」的修复点（诊断 / 单测点名用）。 */
  readonly causedByLegacyMarker: boolean
  /** 拒绝码；允许开库时为 null。 */
  readonly code: string | null
  readonly reason: string
  /**
   * 这件事牵扯到的那份备份的生成时刻（ms since epoch）。只有 `offer-restore-from-backup`
   * 才可能非 null —— 界面必须把它显示出来（「恢复到 <时间>」），所以它是判定结论的一部分，
   * 不是渲染时再回去猜的。
   */
  readonly backupCapturedAt: number | null
}

export type BootDecisionInput = {
  /** 迁移完成记录（可复核：带 attemptId / 目标版本 / verified）。不给 = 没接这条存储。 */
  readonly migrationRecord?: LegacyMigrationMarkerRead | null
  /** 迁移进度（中断态）。不给 = 没接这条存储。 */
  readonly migrationRun?: MigrationRunState | null
  /** 「全新安装」记录的读取结论。不给 = 没接这条存储。 */
  readonly freshInstall?: FreshInstallMarkerPin | null
  /** 这一次（或早先记录里）的旧库结论。null = 还没有任何结论。 */
  readonly legacy?: LegacyPresenceOutcome | null
  /** 主库状态。null / 不给 = 说不清。 */
  readonly target?: TargetDatabaseState | null
  /**
   * 旧版自动备份的结论（C 线三态 + 时间）。不给 = 没接这条存储 ⇒ 保持修前行为（只有重试）。
   * 只在「读不到旧库」与「迁移中断」两处参与判定：`found` 走迁移/合并、`absent` 走新装，
   * 这两条路上备份都不改变结论（有旧库就读旧库，不去恢复一份更旧的备份）。
   */
  readonly backup?: LegacyBackupState | null
}

const targetStatusOf = (target: TargetDatabaseState | null | undefined): TargetDatabaseStatus =>
  target === null || target === undefined ? 'unknown' : target.status

const openDecision = (input: {
  readonly situation: BootSituation
  readonly action: FirstRunBootAction
  readonly requiresLegacyCheck?: boolean
  readonly writeFreshInstallRecord?: boolean
  readonly causedByLegacyMarker?: boolean
  readonly reason: string
}): FirstRunBootDecision => ({
  situation: input.situation,
  action: input.action,
  requiresLegacyCheck: input.requiresLegacyCheck ?? false,
  writeFreshInstallRecord: input.writeFreshInstallRecord ?? false,
  causedByLegacyMarker: input.causedByLegacyMarker ?? false,
  code: null,
  reason: input.reason,
  backupCapturedAt: null,
})

const refuseDecision = (input: {
  readonly situation: BootSituation
  readonly code: string
  readonly reason: string
}): FirstRunBootDecision => ({
  situation: input.situation,
  action: 'preserve-and-retry',
  requiresLegacyCheck: false,
  writeFreshInstallRecord: false,
  causedByLegacyMarker: false,
  code: input.code,
  reason: input.reason,
  backupCapturedAt: null,
})

/**
 * 「有一份带时间的备份 ⇒ 让用户选」那一行。**不是** `preserve-and-retry`（用户并非只能重试），
 * 也**不是**任何允许开库的动作（用户没选之前一个字节都不写）。`code` 如实记下拒绝开库的原因。
 */
const offerRestoreDecision = (input: {
  readonly situation: BootSituation
  readonly code: string
  readonly reason: string
  readonly backupCapturedAt: number
}): FirstRunBootDecision => ({
  situation: input.situation,
  action: 'offer-restore-from-backup',
  requiresLegacyCheck: false,
  writeFreshInstallRecord: false,
  causedByLegacyMarker: false,
  code: input.code,
  reason: input.reason,
  backupCapturedAt: input.backupCapturedAt,
})

/**
 * **纯判定**：把「记录 + 这一次的旧库结论 + 主库状态 + 迁移进度」映射成判定表的一行。**不做任何 IO**
 * （所以每一行都能用内存替身逐条钉住）。
 *
 * 优先级（顺序即语义）：迁移中断 > 可复核迁移记录 > 旧库结论 > 无结论（要求检查）。
 * 没有任何一条路会把「读不到」洗成「新装」：`unknown` 只有 `preserve-and-retry` 一个出口。
 */
export const decideFirstRunBoot = (input: BootDecisionInput): FirstRunBootDecision => {
  const migrationRun = input.migrationRun ?? null
  const migrationRecord = input.migrationRecord ?? null
  const freshInstall = input.freshInstall ?? null
  // 归一化：`available` 必须带合法时间点，否则降级成 `unknown`（见 normalizeLegacyBackupState）。
  const backup = normalizeLegacyBackupState(input.backup ?? null)

  // ① 迁移中断：既不是「已迁移」也不是「新装」。有可用备份时多给一条路（用户选），否则只保留 + 重试。
  if (migrationRun !== null && migrationRun.status === 'interrupted') {
    if (backup !== null && backup.status === 'available' && backup.capturedAt !== null) {
      return offerRestoreDecision({
        situation: 'migration-interrupted-backup-available',
        code: 'legacy-migration-interrupted-backup-available',
        backupCapturedAt: backup.capturedAt,
        reason:
          `上次的数据迁移没有跑完，手机里另有一份 ${new Date(backup.capturedAt).toISOString()} 的自动备份：` +
          '可以先重试接着迁移，也可以选择恢复到那份备份（该时间之后的聊天不在备份里）；' +
          '在用户选择之前不开库、不写任何完成记录',
      })
    }
    return refuseDecision({
      situation: 'migration-interrupted',
      code: 'legacy-migration-interrupted',
      reason: FIRST_RUN_INTERRUPTED_MESSAGE,
    })
  }

  // A trusted receipt can skip the legacy probe, but cannot establish that SQLite still exists.
  const migrated = migrationRecord?.status === 'migrated'
  const pendingInitialization = freshInstall?.marker?.initializationPending === true
  const freshShortcut = input.legacy == null && freshInstall?.status === 'confirmed' &&
    freshInstall.marker !== undefined && !pendingInitialization
  if ((migrated || freshShortcut) &&
      input.target?.status !== 'empty' && input.target?.status !== 'has-sessions') {
    return refuseDecision({
      situation: 'marker-target-unverified',
      code: 'main-database-unverified',
      reason: '本机有启动记录，但无法核验对应的聊天数据库。本次没有初始化空白记录，请先不要卸载应用。' +
        (input.target == null ? '' : `（${input.target.detail}）`),
    })
  }

  if (migrated) {
    const detail = migrationRecord.marker === undefined ? migrationRecord.detail : `（${migrationRecord.detail}）`
    return openDecision({
      situation: 'migration-record-verified',
      action: 'open-and-init',
      reason:
        `主库有可复核的迁移完成记录${detail}：这台机器已经迁到当前结构 ⇒ 跳过旧库检查，直接打开新库` +
        (migrationRun !== null && migrationRun.status === 'committed' ? '（迁移进度同为 committed）' : ''),
    })
  }

  // ③ 已核验记录里带出来的结论（早先检查过，本轮不再检查 —— 凭的是**证据**，不是旧标记）。
  const recorded =
    input.legacy === undefined || input.legacy === null
      ? freshShortcut && freshInstall?.marker !== undefined
        ? {
            status: 'absent' as const,
            sourceVersion: null,
            recordCount: 0,
            reason: null,
            detail: `早先核验过：${freshInstall.marker.verification.source}#${freshInstall.marker.verification.sourceVersion} 确认本机没有旧库`,
            via: 'record' as const,
          }
        : null
      : input.legacy
  const conclusion = recorded

  if (conclusion !== null) {
    const targetStatus = targetStatusOf(input.target)
    if (conclusion.status === 'found') {
      if (targetStatus === 'has-sessions') {
        return openDecision({
          situation: 'legacy-found-target-has-sessions',
          action: 'merge-then-open',
          reason:
            '找到旧库，且主库已经有会话：走合并流程，旧库与新库的记录都保留（不覆盖、不清空任何一边）',
        })
      }
      if (targetStatus === 'absent' || targetStatus === 'empty') {
        return openDecision({
          situation: 'legacy-found-target-empty',
          action: 'migrate-then-open',
          reason: '找到旧库，且主库为空：走迁移流程，核对通过后进聊天（绝不初始化空库把旧数据顶掉）',
        })
      }
      return openDecision({
        situation: 'legacy-found-target-unknown',
        action: 'merge-then-open',
        reason:
          '找到旧库，但主库状态说不清（读不到主库 / 没接主库状态端口）：按合并处理 —— ' +
          '合并从不丢弃任何一边，比「按空库迁移」安全',
      })
    }
    if (conclusion.status === 'absent') {
      const live = conclusion.via === 'live'
      const writeFreshInstallRecord = live && (freshInstall === null || freshInstall.status !== 'confirmed')
      const recordNote = writeFreshInstallRecord
        ? '；本次会把「核验结论 + 来源版本」写成新版记录'
        : live
          ? ''
          : '（放行依据是已核验记录里的证据，本轮零旧库探测）'
      if (targetStatus === 'absent') {
        return openDecision({
          situation: 'legacy-absent-target-absent',
          action: 'init-empty-database',
          requiresLegacyCheck: false,
          writeFreshInstallRecord,
          reason:
            `已可靠确认本机没有旧库，且主库文件不存在：确实新装 ⇒ 初始化空库${recordNote}`,
        })
      }
      if (targetStatus === 'unknown') {
        if (pendingInitialization) {
          return refuseDecision({
            situation: 'marker-target-unverified',
            code: 'main-database-unverified',
            reason: '上次的首启初始化尚未完成，本次无法核验聊天数据库。请先不要卸载应用。',
          })
        }
        return openDecision({
          situation: 'legacy-absent-target-unknown',
          action: 'open-and-init',
          writeFreshInstallRecord,
          reason:
            `已可靠确认本机没有旧库；主库状态说不清 ⇒ 正常打开（schema 初始化是增量的，不会删已有记录）${recordNote}`,
        })
      }
      return openDecision({
        situation: 'legacy-absent-target-present',
        action: 'open-and-init',
        writeFreshInstallRecord,
        reason: `已可靠确认本机没有旧库，主库存在 ⇒ 正常打开现有库，不动其中记录${recordNote}`,
      })
    }
    // ③c 暂时读不到：唯一出口是失败关闭；如果还接了一条「旧版自动备份」，结论再细分三档
    //     （有备份 / 确实没备份 / 备份说不清）—— 但它们都**不开库、不写记录**。
    const machineReason = conclusion.reason === null || conclusion.reason === '' ? 'unknown' : conclusion.reason
    if (backup !== null && backup.status === 'available' && backup.capturedAt !== null) {
      return offerRestoreDecision({
        situation: 'legacy-unknown-backup-available',
        code: `legacy-store-${machineReason}-backup-available`,
        backupCapturedAt: backup.capturedAt,
        reason:
          `暂时读不到旧库（原因 ${machineReason}），但手机里有一份 ${new Date(backup.capturedAt).toISOString()} 的自动备份：` +
          '让用户选择「恢复到那份备份」或「先重试」；备份只到那个时间点，之后的聊天不在里面 —— ' +
          '这不是「迁移完成」，在用户选择之前不开库、不写记录',
      })
    }
    if (backup !== null && backup.status === 'absent') {
      return refuseDecision({
        situation: 'legacy-unknown-backup-absent',
        code: `legacy-store-${machineReason}`,
        reason: FIRST_RUN_UNSURE_BACKUP_ABSENT_MESSAGE,
      })
    }
    if (backup !== null && backup.status === 'unknown') {
      return refuseDecision({
        situation: 'legacy-unknown-backup-unknown',
        code: `legacy-store-${machineReason}-backup-unknown`,
        reason: FIRST_RUN_UNSURE_BACKUP_UNKNOWN_MESSAGE,
      })
    }
    return refuseDecision({
      situation: 'legacy-unknown',
      code: `legacy-store-${machineReason}`,
      reason: FIRST_RUN_UNSURE_MESSAGE,
    })
  }

  // ④ 还没有结论：必须检查，**旧标记不许跳过**。
  if (freshInstall !== null && freshInstall.status === 'legacy-unverified') {
    return openDecision({
      situation: 'fresh-install-marker-unverified',
      action: 'recheck-legacy-store',
      requiresLegacyCheck: true,
      causedByLegacyMarker: true,
      reason:
        '只有 2.0.3 写过的「全新安装」标记（布尔/枚举，没有核验证据）：保留现有主库不动，' +
        '先按新版做一次只读检查再决定 —— 旧标记不再是跳过检查的理由',
    })
  }
  return openDecision({
    situation: 'legacy-not-checked',
    action: 'recheck-legacy-store',
    requiresLegacyCheck: true,
    reason:
      `还没有这一次的旧库检查结论（${freshInstall === null ? '未接记录存储' : `记录状态 ${freshInstall.status}`}）：` +
      '先做一次只读检查再决定；检查没做成就是「不知道」，不是「新装」',
  })
}

// ───────────────────── 闭环：读记录 → （必要时）只读检查 → 判定 → 写记录 → 开库 ─────────────────────

/**
 * 这一次启动实际走过的步骤（顺序即事实）。**就是** `BOOT_DATABASE_STEPS` ——
 * 首启闭环不自己造一套词汇，否则「trace 里为什么少了这一步」又要重新对表。
 */
export type FirstRunBootTraceStep = BootDatabaseStep

/** 允许开库时走到哪条路（沿用旧词汇 + 两条新词；`_layout` 只按 `legacy-data-found` 分流）。 */
export type FirstRunOpenPath =
  /** 可复核迁移记录命中：零探测直接开库。 */
  | 'already-migrated'
  /** 找到旧库：迁移（目标空）或合并（目标有会话）。 */
  | 'legacy-data-found'
  /** 这一次真的只读检查过，结论是 absent。 */
  | 'legacy-absent-verified'
  /** 已核验记录命中（带证据），本轮零旧库探测。 */
  | 'fresh-install-record'
  | 'restored-from-backup'

export type FirstRunBootOutcome<Driver> =
  | {
      readonly kind: 'opened'
      readonly driver: Driver
      readonly decision: FirstRunBootDecision
      readonly preflight: LegacyPreflight
      readonly path: FirstRunOpenPath
      readonly trace: readonly FirstRunBootTraceStep[]
    }
  | {
      readonly kind: 'refused'
      readonly code: string
      readonly reason: string
      readonly decision: FirstRunBootDecision
      readonly preflight: LegacyPreflight
      readonly trace: readonly FirstRunBootTraceStep[]
      /** 可以重试（都是「暂时读不到」，不是永久结论）。 */
      readonly retryable: boolean
      /** 主库已有新会话：允许以只读方式查看（不写、不建）。 */
      readonly readOnlySessions: boolean
      /** Null means not inspected; unknown means inspected but inconclusive. */
      readonly targetStatus: TargetDatabaseStatus | null
      readonly backupStatus: LegacyBackupState['status'] | null
      /** 这次还有一条「恢复到某次备份」的路可选（界面据此多给一个按钮）。 */
      readonly offersBackupRestore: boolean
      /** 那份可恢复备份的时间点（`offersBackupRestore` 为 true 时必有值，界面必须显示）。 */
      readonly backupCapturedAt: number | null
      readonly restoreBackup?: () => Promise<BackupRestoreOutcome>
    }

/** 拒绝那一条的别名（表现层只需要这个形状做「能不能只读查看 / 要不要显示备份恢复」）。 */
export type FirstRunBootRefused = Extract<FirstRunBootOutcome<unknown>, { kind: 'refused' }>

export type FirstRunBootInput<Driver> = {
  /** 旧库只读检查口（A 线的三态契约）。**必须是只读实现**。 */
  readonly legacyProbe: LegacyPresenceProbePort
  /** 主库状态（决定迁移 / 合并 / 初始化空库）。不给 = 一律按「说不清」处理。 */
  readonly target?: TargetDatabasePort
  /** 迁移完成记录（S01-3）。接了才可能「零旧库探测直达 ready」。 */
  readonly migrationRecord?: LegacyMigrationMarkerStore
  /** 迁移进度（中断态）。接了才能把「迁移中断」与「新装」区分开。 */
  readonly migrationRun?: MigrationRunStatePort
  /**
   * 旧版自动备份（C 线：三态 + 时间）。**不接也能跑**，此时「读不到旧库」只有重试一条路
   * （修前行为）；接上之后才可能出现 `offer-restore-from-backup`，用户才有第二个选择。
   */
  readonly backup?: LegacyBackupPort
  /** 「全新安装」记录（旧标记照读，新记录带核验证据）。 */
  readonly freshInstall: FreshInstallMarkerStore
  /** 打开 / 初始化数据库的两个动作（**只有判定允许时才被调用**）。 */
  readonly io: BootDatabaseIo<Driver>
  readonly now?: () => number
}

const PREFLIGHT_STATUSES: readonly LegacyPreflightStatus[] = [
  'ok',
  'not-found',
  'unreadable',
  'version-unknown',
  'capability-blocked',
  'probe-failed',
  'not-probed',
  'already-migrated',
  'fresh-install-confirmed',
]

const asPreflightStatus = (value: string | null): LegacyPreflightStatus =>
  value !== null && (PREFLIGHT_STATUSES as readonly string[]).includes(value)
    ? (value as LegacyPreflightStatus)
    : 'not-probed'

/**
 * 判定表 → `LegacyPreflight`（旧形状，供 `_layout` / 救援页 / 诊断继续读）。
 * **不新增第二套词汇**：`status` 仍取自 `LEGACY_PREFLIGHT_STATUSES`，
 * 只是取值规则改成由判定表决定，而不是由状态字符串互相推断。
 */
const toPreflight = (input: {
  readonly decision: FirstRunBootDecision
  readonly legacy: LegacyPresenceOutcome | null
  readonly migrationRecord: LegacyMigrationMarkerRead | null
  readonly target: TargetDatabaseState | null
}): LegacyPreflight => {
  const { decision, legacy } = input
  const base = {
    version: legacy === null ? null : legacy.sourceVersion,
    recordCount: legacy === null ? null : legacy.recordCount,
    reason: legacy === null ? null : legacy.reason,
    marker: input.migrationRecord,
    detail: decision.reason,
  }
  if (decision.situation === 'migration-record-verified') {
    return { status: 'already-migrated', mayOpenDatabase: true, mustMigrate: false, probeSkipped: true, ...base }
  }
  if (decision.situation === 'marker-target-unverified') {
    return { ...base, status: 'not-probed', mayOpenDatabase: false, mustMigrate: false, probeSkipped: true, reason: decision.code }
  }
  if (decision.action === 'migrate-then-open' || decision.action === 'merge-then-open') {
    return { status: 'ok', mayOpenDatabase: true, mustMigrate: true, probeSkipped: false, ...base }
  }
  if (decision.action === 'init-empty-database' || decision.action === 'open-and-init') {
    // 走到这里的只可能是 `legacy-absent-*`；`legacy === null` 说明这一轮的结论来自已核验记录。
    const fromRecord = legacy === null || legacy.via === 'record'
    return {
      status: fromRecord ? 'fresh-install-confirmed' : 'not-found',
      mayOpenDatabase: true,
      mustMigrate: false,
      probeSkipped: fromRecord,
      ...base,
    }
  }
  return {
    status:
      decision.situation.startsWith('migration-interrupted')
        ? 'not-probed'
        : asPreflightStatus(legacy === null ? null : legacy.reason),
    mayOpenDatabase: false,
    mustMigrate: false,
    probeSkipped: false,
    ...base,
  }
}

const safeReadMigrationRecord = async (
  store: LegacyMigrationMarkerStore | undefined,
): Promise<LegacyMigrationMarkerRead | null> => {
  if (store === undefined) {
    return null
  }
  try {
    return await store.read()
  } catch (error) {
    // 读不出来 = 读不出证据，不是「没有迁过」：如实标 read-failed（判定表不会据此放行）。
    return { status: 'read-failed', detail: `迁移标记读口抛错：${reasonOf(error)}` }
  }
}

const safeReadMigrationRun = async (
  port: MigrationRunStatePort | undefined,
): Promise<MigrationRunState | null> => {
  if (port === undefined) {
    return null
  }
  try {
    return await port.read()
  } catch (error) {
    return { status: 'unknown', attemptId: null, detail: `迁移进度读口抛错：${reasonOf(error)}` }
  }
}

const safeInspectTarget = async (port: TargetDatabasePort | undefined): Promise<TargetDatabaseState | null> => {
  if (port === undefined) {
    return null
  }
  try {
    return await port.inspect()
  } catch (error) {
    return { status: 'unknown', sessionCount: null, detail: `主库状态读不出来：${reasonOf(error)}` }
  }
}

/**
 * 读备份结论。端口自己该吞错；万一抛了也**只**记 `unknown` ——
 * 绝不当成 `absent`（那会让界面说「没有备份」，而我们其实什么都没查成）。
 */
const safeInspectBackup = async (port: LegacyBackupPort): Promise<LegacyBackupState> => {
  let raw: LegacyBackupState
  try {
    raw = await port.inspect()
  } catch (error) {
    return { status: 'unknown', capturedAt: null, detail: `备份检查抛错：${reasonOf(error)}`, source: null }
  }
  return normalizeLegacyBackupState(raw) ?? { status: 'unknown', capturedAt: null, detail: '备份检查没给结论', source: null }
}

const readProbeSource = (probe: LegacyPresenceProbePort): LegacyPresenceSource => {
  try {
    const source = probe.describe()
    if (typeof source.source === 'string' && source.source !== '' && isSafeCountOf(source.sourceVersion)) {
      return source
    }
    return { source: 'unspecified', sourceVersion: 0 }
  } catch {
    return { source: 'unspecified', sourceVersion: 0 }
  }
}

const pathOf = (decision: FirstRunBootDecision, legacy: LegacyPresenceOutcome | null): FirstRunOpenPath => {
  if (decision.situation === 'migration-record-verified') {
    return 'already-migrated'
  }
  if (decision.action === 'migrate-then-open' || decision.action === 'merge-then-open') {
    return 'legacy-data-found'
  }
  // `legacy === null`：这一轮没做检查，结论来自已核验记录的证据。
  return legacy === null || legacy.via === 'record' ? 'fresh-install-record' : 'legacy-absent-verified'
}

/**
 * 跑一遍首启闭环（**顺序写死**）：
 *   读迁移记录 / 迁移进度 / 「全新安装」记录 → 纯判定 →（判定要求时）只读检查旧库 → 纯判定 →
 *   （结论为 absent 且需要升级记录时）先写记录再开库 → `io.open` + `io.initSchema`。
 *
 * 三条结构性保证见文件头。
 */
export const runFirstRunBootGated = async <Driver>(
  input: FirstRunBootInput<Driver>,
): Promise<FirstRunBootOutcome<Driver>> => {
  const now = input.now ?? (() => Date.now())
  const trace: FirstRunBootTraceStep[] = []

  const migrationRecord = await safeReadMigrationRecord(input.migrationRecord)
  if (input.migrationRecord !== undefined) {
    trace.push('check-migration-marker')
  }
  const migrationRun = await safeReadMigrationRun(input.migrationRun)

  trace.push('check-fresh-install-marker')
  let freshInstall: FreshInstallMarkerPin
  try {
    freshInstall = await input.freshInstall.read()
  } catch (error) {
    freshInstall = { status: 'read-failed', detail: `「全新安装」记录读口抛错：${reasonOf(error)}` }
  }

  if (freshInstall.status === 'confirmed' && freshInstall.marker !== undefined) {
    const recorded = freshInstall.marker.verification
    const current = readProbeSource(input.legacyProbe)
    if (current.source !== recorded.source || current.sourceVersion !== recorded.sourceVersion) {
      // 不删除旧收据。新版先实际读一遍；如果仍无法确认，不写标记，也不碰主库。
      freshInstall = { ...freshInstall, status: 'legacy-unverified', detail: '旧收据不是由本版读取器核验的，必须重新检查旧库' }
    }
  }
  const target = await safeInspectTarget(input.target)
  if (target?.backupRecovery !== undefined || target?.backupRecoveryInvalid === true) {
    const verified = target.backupRecovery !== undefined && target.backupRecoveryInvalid !== true &&
      (target.status === 'empty' || target.status === 'has-sessions')
    const decision = verified
      ? openDecision({ situation: 'backup-recovery-verified', action: 'open-and-init', reason: '已核验备份恢复记录' })
      : refuseDecision({ situation: 'backup-recovery-unverified', code: 'backup-recovery-unverified', reason: '无法核验备份恢复记录，请勿卸载应用。' })
    const preflight: LegacyPreflight = {
      status: 'not-probed', version: null, recordCount: null, reason: decision.code, marker: null,
      detail: decision.reason, mayOpenDatabase: verified, mustMigrate: false, probeSkipped: true,
    }
    if (!verified) {
      return { kind: 'refused', code: 'backup-recovery-unverified', reason: decision.reason, decision, preflight, trace,
        retryable: true, readOnlySessions: false, targetStatus: target.status, backupStatus: null,
        offersBackupRestore: false, backupCapturedAt: null }
    }
    trace.push('open-sqlite')
    const driver = await input.io.open({ expectInitialized: true })
    trace.push('init-schema')
    await input.io.initSchema(driver)
    return { kind: 'opened', driver, decision, preflight, path: 'restored-from-backup', trace }
  }

  const first = decideFirstRunBoot({ migrationRecord, migrationRun, freshInstall, legacy: null })
  let legacy: LegacyPresenceOutcome | null = null
  if (first.requiresLegacyCheck) {
    trace.push('probe-legacy-store')
    try {
      legacy = await input.legacyProbe.check()
    } catch (error) {
      // 端口自己应该吞错；万一抛了，也绝不当成 absent。
      legacy = unknownOutcome('probe-failed', `只读检查抛错（不是「没有旧库」）：${reasonOf(error)}`)
    }
  }

  // 备份这条输入**只在这两处有意义**：读不到旧库、或迁移中断。其余路上连问都不问
  // （找到旧库就读旧库 / 确认没有旧库就建空库，都不该去翻一份更旧的备份）。
  const needsBackup =
    (migrationRun !== null && migrationRun.status === 'interrupted') ||
    (legacy !== null && legacy.status === 'unknown')
  const backup: LegacyBackupState | null =
    needsBackup && input.backup !== undefined ? await safeInspectBackup(input.backup) : null
  const decision = decideFirstRunBoot({ migrationRecord, migrationRun, freshInstall, legacy, target, backup })
  const preflight = toPreflight({ decision, legacy, migrationRecord, target })

  if (decision.action === 'preserve-and-retry' || decision.action === 'offer-restore-from-backup') {
    const restore = target?.status === 'absent' && decision.action === 'offer-restore-from-backup' ? backup?.restore : undefined
    return {
      kind: 'refused',
      code: decision.code ?? `legacy-store-${first.situation}`,
      reason: decision.reason,
      decision,
      preflight,
      trace,
      retryable: true,
      readOnlySessions: target !== null && target.status === 'has-sessions',
      targetStatus: target?.status ?? null,
      backupStatus: backup?.status ?? null,
      offersBackupRestore: decision.action === 'offer-restore-from-backup' && decision.backupCapturedAt !== null,
      backupCapturedAt: decision.backupCapturedAt,
      ...(restore !== undefined
        ? { restoreBackup: (() => {
            let pending: Promise<BackupRestoreOutcome> | undefined
            return () => pending ??= runBackupRestoreBoot({ decision, restore }).then((result) => {
              if (result.kind === 'refused') pending = undefined
              return result
            })
          })() }
        : {}),
    }
  }

  let pendingMarker = freshInstall.marker?.initializationPending === true ? freshInstall.marker : undefined
  if (decision.writeFreshInstallRecord) {
    trace.push('write-fresh-install-marker')
    const source = readProbeSource(input.legacyProbe)
    const committed = await input.freshInstall.commit({
      confirmedAt: now(),
      ...(target?.status === 'absent' ? { initializationPending: true } : {}),
      verification: {
        conclusion: 'absent',
        source: source.source,
        sourceVersion: source.sourceVersion,
        legacyAppVersion: null,
        checkedAt: now(),
      },
    })
    if (committed.status !== 'confirmed' ||
        (target?.status === 'absent' && committed.marker?.initializationPending !== true)) {
      return {
        kind: 'refused',
        code: FIRST_RUN_MARKER_WRITE_FAILED_CODE,
        reason:
          `「全新安装」记录没写成功（${committed.detail}）：本次不建库 —— ` +
          '否则会留下「库已建、记录没有」的半成品，下次启动无法确认本机状态',
        decision,
        preflight,
        trace,
        retryable: true,
        readOnlySessions: target !== null && target.status === 'has-sessions',
        targetStatus: target?.status ?? null,
        backupStatus: backup?.status ?? null,
        offersBackupRestore: false,
        backupCapturedAt: null,
      }
    }
    pendingMarker = committed.marker?.initializationPending === true ? committed.marker : undefined
  }

  const path = pathOf(decision, legacy)
  const expectInitialized = path === 'already-migrated' || path === 'fresh-install-record' ||
    (pendingMarker !== undefined && (target?.status === 'empty' || target?.status === 'has-sessions'))
  trace.push('open-sqlite')
  const driver = await input.io.open({ expectInitialized })
  trace.push('init-schema')
  await input.io.initSchema(driver)

  if (pendingMarker !== undefined && legacy?.status === 'absent') {
    const completed = await input.freshInstall.commit({
      confirmedAt: pendingMarker.confirmedAt,
      verification: pendingMarker.verification,
    })
    if (completed.status !== 'confirmed' || completed.marker?.initializationPending === true) {
      throw new Error(`${FIRST_RUN_MARKER_WRITE_FAILED_CODE}: ${completed.detail}`)
    }
  }

  return {
    kind: 'opened',
    driver,
    decision,
    preflight,
    path,
    trace,
  }
}

// ───────────────── 用户选了「恢复到某次备份」之后：这条路**不是**「迁移完成」 ─────────────────

/**
 * 恢复实现（C 线 `legacyBackupArchive*` / 备份包恢复落地后由装配层注入）。
 *
 * 契约要点（写在这里，因为这是唯一会被 D 线/C 线实现读到的地方）：
 *   · `restore` 只做「把那份备份里的记录搬进主库」，**不许**写「全新安装」记录、不许写迁移完成记录；
 *   · 失败必须回滚到调用前的样子（原数据一个字节都不改），并返回 `failed` + 可重试标记；
 *   · `capturedAt` 原样带回来：界面要显示「恢复到 <时间>」，而且备份之后的新聊天不在这份备份里。
 */
export type LegacyBackupRestorePort = {
  readonly describe: () => { readonly source: string; readonly sourceVersion: number }
  readonly restore: (input: { readonly capturedAt: number }) => Promise<
    | {
        readonly status: 'restored'
        readonly capturedAt: number
        readonly sessionCount: number | null
        /** 备份生成之后又存在过的会话数（能算出来就报，算不出写 null）：**这些不在这份备份里**。 */
        readonly omittedAfterBackup: number | null
      }
    | { readonly status: 'failed'; readonly reason: string }
  >
}

/** 恢复这条路的结论词汇。`restored-from-backup` **不等于** `migrated`（语义必须分开）。 */
export type BackupRestorePath = 'restored-from-backup'

export type BackupRestoreOutcome =
  | {
      readonly kind: 'restored'
      readonly path: BackupRestorePath
      /** 这份备份的时间点（界面逐字显示）。 */
      readonly capturedAt: number
      readonly sessionCount: number | null
      /** 备份之后有过的会话数（null = 算不出来，界面不许编一个数）。 */
      readonly omittedAfterBackup: number | null
      /** 永远是 false：恢复到备份不是「旧聊天全部搬完」，备份之后的聊天不在里面。 */
      readonly claimsFullMigration: false
      readonly decision: FirstRunBootDecision
    }
  | {
      readonly kind: 'refused'
      readonly code: string
      readonly detailCode?: string
      readonly reason: string
      readonly retryable: boolean
      readonly decision: FirstRunBootDecision
    }

/** 用户没选就调恢复（判定表没给这一项）时的拒绝原因。 */
export const BACKUP_RESTORE_NOT_OFFERED_MESSAGE =
  '这一次并没有「恢复到备份」这个选项，所以什么都没有做：没有读取备份、也没有改动任何记录。'

/** 恢复失败时给用户看的话：**原数据没动**、可以重试、不要卸载。 */
export const BACKUP_RESTORE_FAILED_MESSAGE =
  '这次没能把备份里的聊天记录恢复过来，你原来的记录一点都没有改动。可以重试；请不要卸载应用，卸载会清除本机聊天记录。'

/**
 * 走「恢复到某次备份」。
 *
 * 三条结构性保证（与首启闭环同一口径，单测逐条钉住）：
 *   1. 判定表没给 `offer-restore-from-backup`（或没有时间点）⇒ **一次都不碰备份**，直接拒绝；
 *   2. 这条路**不接**「全新安装」记录存储，也没有任何写完成记录的代码 —— 恢复成功也不会留下
 *      「已迁移」的假结论（备份之后的新聊天不在这份备份里，那叫「只恢复到某次备份」）；
 *   3. 失败 ⇒ `restored` 一个字段都不返回，只给 `refused` + 原数据未改动的原话。
 */
export const runBackupRestoreBoot = async (input: {
  readonly decision: FirstRunBootDecision
  readonly restore: LegacyBackupRestorePort
  readonly now?: () => number
}): Promise<BackupRestoreOutcome> => {
  const decision = input.decision
  if (decision.action !== 'offer-restore-from-backup' || decision.backupCapturedAt === null) {
    return {
      kind: 'refused',
      code: BACKUP_RESTORE_NOT_OFFERED_CODE,
      reason: BACKUP_RESTORE_NOT_OFFERED_MESSAGE,
      retryable: true,
      decision,
    }
  }
  const capturedAt = decision.backupCapturedAt
  let result: Awaited<ReturnType<LegacyBackupRestorePort['restore']>>
  try {
    result = await input.restore.restore({ capturedAt })
  } catch {
    // 抛错也算失败：不编造条数、不写任何记录，原话只说「原数据没动、可以重试」。
    return {
      kind: 'refused',
      code: 'backup-restore-failed',
      detailCode: 'backup-restore-threw',
      reason: BACKUP_RESTORE_FAILED_MESSAGE,
      retryable: true,
      decision,
    }
  }
  if (result.status !== 'restored' || result.capturedAt !== capturedAt) {
    const detailCode =
      result.status === 'failed' && result.reason.trim().length > 0
        ? result.reason.trim()
        : 'backup-captured-at-mismatch'
    return {
      kind: 'refused',
      code: 'backup-restore-failed',
      detailCode,
      reason: BACKUP_RESTORE_FAILED_MESSAGE,
      retryable: true,
      decision,
    }
  }
  return {
    kind: 'restored',
    path: 'restored-from-backup',
    capturedAt: result.capturedAt,
    sessionCount: result.sessionCount,
    omittedAfterBackup: result.omittedAfterBackup,
    claimsFullMigration: false,
    decision,
  }
}


// ───────────── 兼容入口：`_layout.tsx` 现在调的就是它（旧入参、旧结论形状） ─────────────

export type FirstRunBootCompatPath = FirstRunOpenPath

/**
 * **兼容包装**：保持 `_layout.tsx` 现有调用形状不变，内部改走新判定表。
 *
 * 入参仍是旧的 `{ probe, marker, freshInstall, io, now }`（六态探测口在这里被
 * {@link adaptLegacyIdbProbePort} 翻成三态）—— 于是：
 *   · 可信记录只跳过旧库探测；主库缺失、无法读取或无法核验则走救援，不开库；
 *   · **没有探测能力（`capability-blocked`）不再自动建库**：它变成 `unknown` ⇒ 拒绝（保留数据 + 重试）；
 *   · 旧标记不再跳过检查。
 *
 * 新增的 `target` / `migrationRun` / `backup` 是可选入参：接上之后「迁移还是合并」「迁移中断」
 * 「有一份以前的自动备份可选」才分得清；不接也能跑，此时主库状态按「说不清」处理
 * （迁移到合并之间选安全的合并），备份按「没接这条存储」处理（读不到旧库仍然只有重试）。
 *
 * 集成人请改用 {@link runFirstRunBootGated}（入参换成三态端口），本函数只用于过渡期。
 */
export const runFirstRunGatedBoot = async <Driver>(input: {
  readonly probe: LegacyIdbProbePort
  readonly marker?: LegacyMigrationMarkerStore
  readonly freshInstall: FreshInstallMarkerStore
  readonly io: BootDatabaseIo<Driver>
  readonly now?: () => number
  readonly target?: TargetDatabasePort
  readonly migrationRun?: MigrationRunStatePort
  readonly backup?: LegacyBackupPort
}): Promise<FirstRunBootOutcome<Driver>> =>
  runFirstRunBootGated({
    legacyProbe: adaptLegacyIdbProbePort(input.probe),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.marker === undefined ? {} : { migrationRecord: input.marker }),
    ...(input.migrationRun === undefined ? {} : { migrationRun: input.migrationRun }),
    ...(input.backup === undefined ? {} : { backup: input.backup }),
    freshInstall: input.freshInstall,
    io: input.io,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
