/**
 * P3-b：迁移 journal 与启动状态机（F15）的类型与常量。
 *
 * 依据：08 数据迁移 §5.1（`migration_journal` 表：sourceFingerprint / 阶段 / 计数 / 校验 /
 * schemaVersion / 最后完成步骤）、§5.2 第 3–5 步（校验后「原子切换或提交持久化 journal」、
 * 「不得半迁移即标完成」、「重启或断电时从 journal 恢复，重复运行不产生重复记录」）；
 * 10 恢复安全 §5.8（发现迁移不完整：保护现状，禁止自动清库/建空库冒充旧库）；
 * §5.9 DS01（未提交写入不得伪称保存）/ DS02（没有验证通过的操作前快照不得做破坏性迁移）/ DS03（单一权威）。
 *
 * **本文件不含实现**，只有类型与取值清单，便于独立审阅状态/阶段/失败码的口径。
 * 时间、随机、存储、校验均由端口注入（见 ports.ts），本目录不读 Date / Math.random / 全局存储。
 */

/** 迁移引擎自身的版本号，写进 journal 与状态文件；引擎语义变了就 +1。 */
/** 六态状态机的词汇（类型侧只在 `LaunchDecision.bootState` 里用到；词汇放在叶子文件里，避免与 bootStates.ts 互相 import） */
import type { BootStateOrSteady } from './bootStateVocab.js'

export const MIGRATION_ENGINE_VERSION = 1

/** journal / 状态文件的磁盘格式版本（解析器只认这一个值，别的值按「读不懂」失败关闭）。 */
export const JOURNAL_SCHEMA_VERSION = 1
export const STATE_SCHEMA_VERSION = 1

/**
 * 演练与真实迁移的版本边界：源 v12/v13/v14/v15 → 目标 v15（08 §5.2「至少覆盖 v12–v15 的支持路径」）。
 *
 * v15 必须在内：目标库自己也是 v15，所以「已经在 v15 结构上的库」（上一版本装过、且迁移已完成）
 * 走启动判定时读到的源版本就是 15。漏掉它，第二次启动就会被判成「版本不支持 ⇒ 拒启动」，
 * 已迁完的用户开不了机 —— 这正是 w5-boot-migration 那条红。
 */
export const TARGET_SCHEMA_VERSION = 15
export const SUPPORTED_SOURCE_VERSIONS: readonly number[] = [12, 13, 14, 15]

/**
 * 每份 journal 保留的最近尝试条数（有界）。
 * 08 §5.1 要求 journal 可读但不是无限增长的历史库；超出的旧尝试在写入新尝试时丢弃最旧的那条。
 */
export const JOURNAL_RETENTION = 32

/** 迁移阶段。`idle` = 还没有任何尝试；`failed` 是终态，重试会开一条新尝试而不是改旧记录。 */
export const PHASES = [
  'idle',
  'preflight',
  'backing-up',
  'backup-verified',
  'copying',
  'verifying',
  'verified',
  'committed',
  'failed',
] as const
export type MigrationPhase = (typeof PHASES)[number]

/**
 * 失败码。`interrupted` 专指「没写成功就没了」的那一类（进程被杀、掉电），
 * 由下一次启动的重入逻辑补写，普通异常不得用它替自己开脱。
 */
export const FAILURE_CODES = [
  'insufficient-space',
  'backup-failed',
  'copy-failed',
  'verify-failed',
  'source-changed',
  'source-unavailable',
  'unsupported-version',
  'journal-corrupt',
  'state-corrupt',
  'metadata-mismatch',
  'interrupted',
  'unknown',
] as const
export type MigrationFailureCode = (typeof FAILURE_CODES)[number]

export type MigrationFailure = {
  readonly code: MigrationFailureCode
  readonly message: string
  /** 失败时刻（注入时钟的毫秒数）。 */
  readonly at: number
}

/** 一条尝试的结局。`running` = 已经开始但没有写成功结局（下一次启动要认领它）。 */
export type JournalOutcome = 'running' | 'succeeded' | 'failed'

/**
 * 一次迁移尝试**一条**可读记录（08 §5.1「每次迁移尝试落一条可读记录」）：
 * 起止时间、from→to 版本、结果、失败原因。
 */
export type JournalEntry = {
  readonly attemptId: string
  /** 单调递增序号（同一份 journal 内），用来判断顺序与「有没有被截断插队」。 */
  readonly seq: number
  readonly fromVersion: number
  readonly toVersion: number
  readonly startedAt: number
  /** `running` 时没有结束时间。 */
  readonly endedAt?: number
  readonly outcome: JournalOutcome
  /** 记录时的最后一个已完成阶段（`running` 记录里是「走到哪一步」）。 */
  readonly phase: MigrationPhase
  readonly failure?: MigrationFailure
}

/** journal 文件（JSONL，一行一条尝试；整体另有一份 schemaVersion/engineVersion 头行）。 */
export type Journal = {
  readonly schemaVersion: number
  readonly engineVersion: number
  readonly entries: readonly JournalEntry[]
}

/**
 * 状态文件：**最后完成步骤** + 当前阶段（08 §5.1）。它比 journal 更粗（只留最后一步），
 * 作用是让启动时不必回放整个 journal 就能回答「上次迁移是否完成」。
 */
export type MigrationStateFile = {
  readonly schemaVersion: number
  readonly engineVersion: number
  readonly phase: MigrationPhase
  /** 每次改写 +1，用于识别「文件没换过」（并发写/回滚覆盖）。 */
  readonly seq: number
  readonly attemptId?: string
  readonly fromVersion?: number
  readonly toVersion?: number
  readonly updatedAt: number
  /** 源数据指纹（08 §5.1 sourceFingerprint）：迁移前算出的稳定哈希，用来核对「是不是同一批源数据」。 */
  readonly sourceFingerprint?: string
  readonly failure?: MigrationFailure
  /** 除本字段外全部字段的规范化 JSON 的哈希；缺了或对不上 = 文件损坏。 */
  readonly checksum: string
}

/** F15 四分类（另有第 5 行的稳态「已迁移完成」作对照，见 launch.ts 的 STATE_MATRIX）。
 *
 * P0-06（fix-D）起它只是**历史投影**：规范判定是 `LaunchDecision.bootState` 的六态
 * （见 bootStates.ts 的 `BOOT_STATES` / `BOOT_STATE_POLICY`）。保留这份投影只为不打断
 * 还在读 `decision.state` 的老调用方（src/main.tsx、src/services/chat/db.ts、
 * apps/mobile/src/shell/bootstrap.ts）；新代码一律读 `bootState`。
 */
export const INSTALL_STATES = ['fresh-install', 'legacy-data-found', 'state-unknown', 'migration-failed'] as const
export type InstallState = (typeof INSTALL_STATES)[number]

/** 已迁移完成、四项一致 → 正常启动。它不属于 F15 四分类，只是四分类之外的稳态。 */
export const STEADY_STATE = 'migrated' as const


/** 启动动作。`refuse` = 宁可拒启动（10 §5.8），不是「先建个空库再提示」。 */
export const LAUNCH_ACTIONS = ['initialize', 'migrate', 'resume', 'open', 'refuse'] as const
export type LaunchAction = (typeof LAUNCH_ACTIONS)[number]

/** 拒启动/失败时给用户的恢复路径（10 §5.8「提供恢复入口」）。 */
export const RECOVERY_OPTIONS = [
  'restore-verified-snapshot',
  'retry-migration',
  'read-only-mode',
  'export-and-contact-support',
] as const
export type RecoveryOption = (typeof RECOVERY_OPTIONS)[number]

/**
 * 启动判定结果。
 *
 * `mayInitializeEmptyDatabase` 是**唯一**可能写空库的开关，只有「首次安装」能让它为 true；
 * 状态未知、迁移失败一律 false（08 §5.8 / 10 DS02 的硬要求）。
 * `mayClearExistingData` 的类型是字面量 `false`：本模块没有任何清库分支，类型层面就写不出来。
 */
export type LaunchDecision = {
  /**
   * 规范判定：六态之一（或稳态 `migrated`）。
   *
   * 为什么要有它：老四态把「确认全新装」「有旧库」「无法确认」压成了两个名字，
   * 「无法确认」和「确认没有」于是长得一模一样 —— 收紧 `mayInitializeEmptyDatabase`
   * 必须先有一个能把两者分开的字段。`state` 是它的历史投影（`legacyStateOf`），
   * 这里才是判定本身（矩阵见 bootStates.ts 的 `BOOT_STATE_POLICY`）。
   *
   * 可选是为了容忍「上游伪造的老决策对象」（只塞了 state/action 的开关替身）：缺了它时
   * `mayInitializeEmptyDatabase` 退回严格的老口径（仍要求 state 恰是 `fresh-install`），
   * 不会因为字段缺失而放宽。
   */
  readonly bootState?: BootStateOrSteady
  readonly state: InstallState | typeof STEADY_STATE
  readonly action: LaunchAction
  readonly mayInitializeEmptyDatabase: boolean
  readonly mayClearExistingData: false
  readonly reasons: readonly string[]
  readonly recovery: {
    readonly readOnly: boolean
    readonly options: readonly RecoveryOption[]
  }
}
